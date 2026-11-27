import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, open, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { pathDirectories } from './detect.js';
import { findInDirectories } from './launch.js';

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * MAX_FILE_BYTES;
const MAX_BATCH_BYTES = 4 * MAX_FILE_BYTES;
const MAX_FILES = 50_000;
const MAX_PATH_OUTPUT = 16 * MAX_FILE_BYTES;
const MAX_MATCHES = 2_000;
const DEADLINE_MS = 5_000;
const VCS = ['.git', '.hg', '.svn'];
const IGNORED_DIRS = [
  'node_modules', 'target', 'dist', 'build', 'coverage', '.next', '.nuxt', '.svelte-kit',
  '.venv', 'venv', '__pycache__', '.turbo', '.cache', '.parcel-cache', '.gradle', 'Pods', 'DerivedData',
];
const decodeUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const searchError = (message, code = 'AGENT_HUB_INVALID') => Object.assign(new Error(message), { code });

async function defaultRgPath() {
  const fromPlugin = createRequire(import.meta.url);
  const fromHostEntry = process.argv[1] && path.isAbsolute(process.argv[1]) ? createRequire(process.argv[1]) : fromPlugin;
  for (const lookup of [fromHostEntry, fromPlugin]) {
    try {
      const module = lookup.resolve('@deepseek-ai/dsh-tool-fs-search');
      const binary = await (await import(pathToFileURL(module).href)).resolveRgPath();
      const unpacked = binary.replace(/\.asar([\\/])/, '.asar.unpacked$1');
      // spawn needs a real filesystem path inside a packaged Electron host.
      if (unpacked !== binary && await access(unpacked).then(() => true, () => false)) return unpacked;
      return binary;
    } catch { /* A host that doesn't ship the search package can use PATH. */ }
  }
  return findInDirectories('rg', pathDirectories().filter(folder => path.isAbsolute(folder)));
}

function patternOf(query, wholeWord, regex) {
  let depth = 0;
  // PandaCode treats each source line as a separate haystack. Ripgrep sees
  // the entire batch on stdin, so absolute anchors must use line boundaries.
  const pattern = regex ? query.replace(/\\[\s\S]|[[\]]/g, token => {
    if (token === '[') depth++;
    if (token === ']' && depth) depth--;
    if (!depth && token === '\\A') return '(?m:^)';
    if (!depth && token === '\\z') return '(?m:$)';
    return token;
  }) : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!wholeWord) return pattern;
  if (regex) return `\\b(?:${pattern})\\b`;
  const before = /^[\p{L}\p{N}_]/u.test(query) ? '\\b' : '';
  const after = /[\p{L}\p{N}_]$/u.test(query) ? '\\b' : '';
  return `${before}${pattern}${after}`;
}

/** Stream separate ripgrep records until the shared deadline or the consumer's limit. */
async function scanRg(command, arguments_, { cwd, signal, deadline, input, separator = 10, record }) {
  signal?.throwIfAborted();
  if (Date.now() >= deadline) return { truncated: true };
  const child = spawn(command, ['--no-config', ...arguments_], {
    cwd, windowsHide: true, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  const completion = new Promise(resolve => {
    child.once('error', error => resolve({ error }));
    child.once('close', code => resolve({ code }));
  });
  const stop = () => child.kill();
  let truncated = false;
  let stderr = '';
  let pending = Buffer.alloc(0);
  const timeout = setTimeout(() => { truncated = true; stop(); }, Math.max(0, deadline - Date.now()));
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  child.stderr.on('data', chunk => {
    if (stderr.length < 4096) stderr += chunk.toString('utf8').slice(0, 4096 - stderr.length);
  });
  if (input) {
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  }
  try {
    for await (let chunk of child.stdout) {
      if (truncated) continue;
      if (pending.length) chunk = Buffer.concat([pending, chunk]);
      let start = 0;
      for (let index; (index = chunk.indexOf(separator, start)) >= 0; start = index + 1) {
        if (record(chunk.subarray(start, index)) === false) {
          truncated = true;
          stop();
          break;
        }
      }
      pending = chunk.subarray(start);
      if (pending.length > MAX_BATCH_BYTES) {
        truncated = true;
        stop();
      }
    }
    const { error, code } = await completion;
    signal?.throwIfAborted();
    if (!truncated && error) throw searchError('无法启动 ripgrep。', 'AGENT_HUB_SEARCH_UNAVAILABLE');
    if (!truncated && code !== 0 && code !== 1) return { stderr, truncated };
    return { truncated };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', stop);
    if (child.exitCode === null && child.signalCode === null) stop();
    await completion;
  }
}

function projectPath(root, record) {
  let name;
  try { name = decodeUtf8.decode(record); } catch { return null; }
  const resolved = path.resolve(root, name);
  const relative = path.relative(root, resolved);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  if (Buffer.byteLength(relative) > 4096) return null;
  return { resolved, relative: relative.split(path.sep).join('/') };
}

async function readSource({ resolved }, budget) {
  let handle;
  try {
    const stat = await lstat(resolved, { bigint: true });
    if (!stat.isFile() || stat.size > BigInt(MAX_FILE_BYTES)) return null;
    if (stat.size > BigInt(budget)) return { limit: true };
    handle = await open(resolved, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const opened = await handle.stat({ bigint: true });
    const target = await realpath(resolved);
    const current = await lstat(resolved, { bigint: true });
    if (path.relative(target, resolved) || !current.isFile() || !opened.isFile() || opened.ino !== current.ino || opened.dev !== current.dev) return null;
    if (opened.size > BigInt(MAX_FILE_BYTES)) return null;
    if (opened.size > BigInt(budget)) return { limit: true };
    const buffer = Buffer.allocUnsafe(Number(opened.size) + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const chunk = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
      if (!chunk.bytesRead) break;
      bytesRead += chunk.bytesRead;
    }
    if (bytesRead !== Number(opened.size)) return null;
    const bytes = buffer.subarray(0, bytesRead);
    if (bytes.subarray(0, 8192).includes(0)) return { bytesRead };
    let text;
    try { text = decodeUtf8.decode(bytes); } catch { return { bytesRead }; }
    return { text: text.replace(/\r(?=\n|$)/g, ''), bytesRead };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function preview(text, line, spans) {
  const first = spans[0][0];
  let start = Math.min(first, text.length - text.trimStart().length);
  const prefix = Array.from(text.slice(start, first));
  if (prefix.length > 80) start = first - prefix.slice(-40).join('').length;
  let end = start;
  let count = 0;
  while (end < text.length && count++ < 300) end += text.codePointAt(end) > 0xffff ? 2 : 1;
  const ranges = spans.filter(([left]) => left >= start && left < end)
    .map(([left, right]) => [left - start, Math.min(end, right) - start]);
  return { line, text: text.slice(start, end), ranges };
}

/** Translate ordered stdin match rows back to the file and line that supplied them. */
function matchRows(batch, files, remaining) {
  let source = 0;
  let offset = 0;
  let row = batch[0].firstLine;
  let matches = 0;
  let active;
  function flush() {
    if (!active) return;
    const { file, line, text, spans } = active;
    if (!files.has(file)) files.set(file, []);
    files.get(file).push(preview(text, line, spans));
  }
  return {
    record(bytes) {
      const separator = bytes.indexOf(58);
      const endColumn = bytes.indexOf(58, separator + 1);
      if (separator < 1 || endColumn < 0 || endColumn + 1 === bytes.length) return;
      const line = Number(bytes.subarray(0, separator).toString('ascii'));
      const byteColumn = Number(bytes.subarray(separator + 1, endColumn).toString('ascii')) - 1;
      if (!Number.isSafeInteger(line) || !Number.isSafeInteger(byteColumn) || byteColumn < 0) return;
      if (line !== active?.absoluteLine) {
        flush();
        while (batch[source + 1]?.firstLine <= line) {
          source++;
          offset = 0;
          row = batch[source].firstLine;
        }
        const file = batch[source];
        while (row < line) {
          const next = file.text.indexOf('\n', offset);
          if (next < 0) return;
          offset = next + 1;
          row++;
        }
        const end = file.text.indexOf('\n', offset);
        const text = end < 0 ? file.text.slice(offset) : file.text.slice(offset, end);
        active = { file: file.relative, line: line - file.firstLine + 1, absoluteLine: line,
          text, bytes: Buffer.from(text), spans: [], lastByte: 0, lastIndex: 0 };
      }
      const matched = bytes.subarray(endColumn + 1);
      if (byteColumn < active.lastByte || byteColumn + matched.length > active.bytes.length) return;
      const start = active.lastIndex + active.bytes.subarray(active.lastByte, byteColumn).toString('utf8').length;
      const end = start + matched.toString('utf8').length;
      active.spans.push([start, end]);
      active.lastByte = byteColumn + matched.length;
      active.lastIndex = end;
      return ++matches < remaining;
    },
    finish() { flush(); return matches; },
  };
}

/**
 * Find matching lines in one authorized project directory. The injected resolver can
 * use the host's packaged ripgrep independent of the plugin's package resolution.
 */
export async function searchProjectContent(root, query, {
  matchCase = false, wholeWord = false, regex = false, signal, resolveRgPath = defaultRgPath,
} = {}) {
  if (typeof query !== 'string' || !query.length || Buffer.byteLength(query) > 512 || query.includes('\0')) {
    throw searchError('搜索文字须为 1 至 512 字节，且不能包含空字符。');
  }
  signal?.throwIfAborted();
  const cwd = typeof root === 'string' && path.isAbsolute(root) ? await realpath(root).catch(() => null) : null;
  if (!cwd || !(await lstat(cwd).catch(() => null))?.isDirectory()) throw searchError('项目目录不可用。');
  const command = await resolveRgPath();
  if (typeof command !== 'string' || !path.isAbsolute(command) || (process.platform === 'win32' && !/\.exe$/i.test(command))) {
    throw searchError('当前宿主没有可用的 ripgrep。', 'AGENT_HUB_SEARCH_UNAVAILABLE');
  }
  const deadline = Date.now() + DEADLINE_MS;
  const pattern = patternOf(query, wholeWord, regex);
  const matchArgs = ['--vimgrep', '--only-matching', '--no-heading', '--no-filename', '--color=never', '--regex-size-limit=1M',
    '--line-number', '--column', '--encoding=none', '--text', matchCase ? '--case-sensitive' : '--ignore-case', '-e', pattern, '--', '-'];
  const paths = [];
  let pathBytes = 0;
  const discovered = await scanRg(command, ['--files', '--null', '--hidden', '--no-follow', '--no-require-git',
    '--max-depth=48', '--max-filesize=1M', ...VCS.flatMap(name => ['-g', `!**/${name}`]),
    ...IGNORED_DIRS.flatMap(name => ['-g', `!**/${name}/**`]), '--', '.'], {
    cwd, signal, deadline, separator: 0,
    record(record) {
      pathBytes += record.length + 1;
      const file = projectPath(cwd, record);
      if (file) paths.push(file);
      return paths.length < MAX_FILES && pathBytes < MAX_PATH_OUTPUT;
    },
  });
  if (discovered.stderr !== undefined && !paths.length) throw searchError('无法扫描项目文件。', 'AGENT_HUB_SEARCH_UNAVAILABLE');

  const files = new Map();
  let matches = 0;
  let bytesRead = 0;
  let truncated = discovered.truncated;
  let batch = [];
  let batchBytes = 0;
  let nextLine = 1;
  let didSearch = false;
  async function searchBatch() {
    didSearch = true;
    const rows = matchRows(batch, files, MAX_MATCHES - matches);
    const answer = await scanRg(command, matchArgs, {
      cwd, signal, deadline, input: batch.map(({ text }) => `${text}\n`).join(''), record: rows.record,
    });
    if (answer.stderr !== undefined) {
      if (/regex parse error|error parsing|regex could not|pattern can match|literal.*not allowed/i.test(answer.stderr)) {
        throw searchError('正则表达式无效或超出支持范围。');
      }
      throw searchError('ripgrep 搜索失败。', 'AGENT_HUB_SEARCH_UNAVAILABLE');
    }
    matches += rows.finish();
    truncated ||= answer.truncated;
    batch = [];
    batchBytes = 0;
    nextLine = 1;
    return answer.truncated;
  }
  for (const file of paths) {
    signal?.throwIfAborted();
    if (Date.now() >= deadline) { truncated = true; break; }
    const source = await readSource(file, MAX_TOTAL_BYTES - bytesRead);
    if (!source) continue;
    if (source.limit) { truncated = true; break; }
    bytesRead += source.bytesRead;
    if (!source.text) continue;
    if (batchBytes + source.bytesRead > MAX_BATCH_BYTES && await searchBatch()) break;
    const lines = source.text.match(/\n/g)?.length ?? 0;
    batch.push({ relative: file.relative, text: source.text, firstLine: nextLine });
    nextLine += lines + 1;
    batchBytes += source.bytesRead;
  }
  if (batch.length) await searchBatch();
  else if (!didSearch && regex && !truncated) {
    // Compile the expression even when no searchable text was found.
    batch.push({ relative: '', text: '', firstLine: 1 });
    await searchBatch();
  }
  return {
    files: [...files].sort(([left], [right]) => Buffer.compare(Buffer.from(left), Buffer.from(right)))
      .map(([file, rows]) => ({ path: file, matches: rows })),
    truncated,
  };
}
