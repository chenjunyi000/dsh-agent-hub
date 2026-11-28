import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { pathDirectories } from './detect.js';
import { findInDirectories } from './launch.js';

const MAX_FILES = 20_000;
const MAX_ENTRIES = 80_000;
const MIN_SCAN_READS = 64;
const SCAN_BUDGET_MS = 500;
const MAX_PATH_BYTES = 2 * 1024 * 1024;
const CACHE_TTL = 3000;
const MAX_ROOTS = 3;
const VCS = new Set(['.git', '.hg', '.svn']);
const GENERATED = new Set([
  'node_modules', 'target', 'dist', 'build', 'coverage', '.next', '.nuxt', '.svelte-kit',
  '.venv', 'venv', '__pycache__', '.turbo', '.cache', '.parcel-cache', '.gradle', 'Pods', 'DerivedData',
]);
const cache = new Map();

const lastPart = value => value.slice(value.lastIndexOf('/') + 1);
const relativePath = value => value.split('/').filter(Boolean);
const samePath = (left, right) => process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;

const STAR = Symbol('star');
const GLOBSTAR = Symbol('globstar');
const ANY = Symbol('any');

function globSegment(pattern) {
  const tokens = [];
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\' && i + 1 < pattern.length) tokens.push(pattern[++i]);
    else if (ch === '*') tokens.push(STAR);
    else if (ch === '?') tokens.push(ANY);
    else if (ch === '[' && pattern.indexOf(']', i + 1) > i + 1) {
      const end = pattern.indexOf(']', i + 1);
      tokens.push(new RegExp('[' + pattern.slice(i + 1, end).replace(/^!/, '^') + ']'));
      i = end;
    } else tokens.push(ch);
  }
  return tokens;
}

// Retry only from the most recent wildcard. Ignore patterns can come from the
// checkout, so compiling a whole chain of stars into a regex is unsafe.
function matchSequence(tokens, values, wildcard, matches) {
  let index = 0;
  let cursor = 0;
  let star = -1;
  let retry = 0;
  while (cursor < values.length) {
    if (tokens[index] === wildcard) {
      star = index++;
      retry = cursor;
    } else if (index < tokens.length && matches(tokens[index], values[cursor])) {
      index++;
      cursor++;
    } else if (star >= 0) {
      index = star + 1;
      cursor = ++retry;
    } else return false;
  }
  while (tokens[index] === wildcard) index++;
  return index === tokens.length;
}

const matchSegment = (tokens, text) => matchSequence(tokens, text, STAR,
  (token, char) => token === ANY || (token instanceof RegExp ? token.test(char) : token === char));

async function localRules(root, prefix, file) {
  const source = path.join(root, ...relativePath(prefix), file);
  let handle;
  try {
    if (!(await lstat(source)).isFile()) return [];
    handle = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const buffer = Buffer.allocUnsafe(64 * 1024 + 1);
    const { bytesRead } = await handle.read(buffer);
    if (bytesRead >= buffer.length) return [];
    const found = [];
    for (const row of buffer.toString('utf8', 0, bytesRead).split(/\r?\n/)) {
      const line = row.replace(/(?<!\\) +$/, '');
      if (!line || line.startsWith('#') || line.length > 512) continue;
      const negated = line.startsWith('!');
      let pattern = negated ? line.slice(1) : line;
      const onlyFolder = pattern.endsWith('/');
      if (onlyFolder) pattern = pattern.slice(0, -1);
      const anchored = pattern.includes('/');
      if (pattern.startsWith('/')) pattern = pattern.slice(1);
      if (!pattern) continue;
      try {
        const segments = pattern.split('/').map(segment => segment === '**' && anchored ? GLOBSTAR : globSegment(segment));
        // A terminal /** matches the contents, rather than the directory itself.
        if (segments.at(-1) === GLOBSTAR) segments.push([STAR]);
        found.push({ prefix, negated, onlyFolder, anchored, segments });
      } catch { /* an invalid range is not a rule */ }
      if (found.length >= 1024) break;
    }
    return found;
  } catch {
    return [];
  } finally {
    await handle?.close().catch(() => {});
  }
}

function ignored(relative, folder, rules) {
  for (let i = rules.length - 1; i >= 0; i--) {
    const { prefix, negated, onlyFolder, anchored, segments } = rules[i];
    if (onlyFolder && !folder) continue;
    const parts = anchored ? relative.slice(prefix.length).split('/') : [lastPart(relative)];
    if (matchSequence(segments, parts, GLOBSTAR, matchSegment)) return !negated;
  }
  return false;
}

async function isInRepository(root) {
  let folder = root;
  for (;;) {
    const marker = await lstat(path.join(folder, '.git')).catch(() => null);
    if (marker?.isDirectory() || marker?.isFile()) return true;
    const parent = path.dirname(folder);
    if (parent === folder) return false;
    folder = parent;
  }
}

/** Ask Git for repository-wide rules, including shared excludes of a linked checkout. */
async function gitIgnored(root, index) {
  if (index.length === 0 || !(await isInRepository(root))) return new Set();
  const git = findInDirectories('git', pathDirectories().filter(directory => path.isAbsolute(directory)));
  if (!git || (process.platform === 'win32' && !/\.(?:exe|com)$/i.test(git))) return new Set();
  const input = index.map(entry => entry.path).join('\0') + '\0';
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE)$/i.test(key)));
  for (const timeout of [1000, 3000]) {
    const { error, output } = await new Promise(resolve => {
      const child = execFile(git, ['check-ignore', '--no-index', '-z', '--stdin'], {
        cwd: root, timeout, maxBuffer: MAX_PATH_BYTES, windowsHide: true, env,
      }, (error, output) => resolve({ error, output }));
      child.stdin?.on('error', () => {});
      child.stdin?.end(input);
    });
    // Git exits with 1 when none of the paths are ignored.
    if (!error || error.code === 1) return new Set(output.split('\0').filter(Boolean));
    if (!error.killed) break;
  }
  return null;
}

async function scan(root) {
  const index = [];
  const stack = [];
  const deadline = Date.now() + SCAN_BUDGET_MS;
  let bytes = 0;
  let files = 0;

  async function descend(prefix, rules) {
    const folder = path.join(root, ...relativePath(prefix));
    try {
      if (!samePath(await realpath(folder), folder)) return;
      const git = await localRules(root, prefix, '.gitignore');
      const local = await localRules(root, prefix, '.ignore');
      stack.push({ prefix, rules: [...rules, ...git, ...local], directory: await opendir(folder) });
    } catch { /* unreadable directories do not provide suggestions */ }
  }

  await descend('', []);
  try {
    for (let count = 0; stack.length && count < MAX_ENTRIES && files < MAX_FILES; count++) {
      // Let small trees finish even when a busy filesystem delays the first reads.
      if (count >= MIN_SCAN_READS && Date.now() >= deadline) break;
      const { directory, prefix, rules } = stack.at(-1);
      const entry = await directory.read().catch(() => null);
      if (!entry) { stack.pop(); await directory.close().catch(() => {}); continue; }
      const isDir = entry.isDirectory();
      if ((!isDir && !entry.isFile()) || VCS.has(entry.name) || (isDir && GENERATED.has(entry.name))) continue;
      const relative = prefix + entry.name;
      if (Buffer.byteLength(relative) > 4096 || ignored(relative, isDir, rules)) continue;
      const folded = relative.toLowerCase();
      bytes += Buffer.byteLength(relative) + Buffer.byteLength(folded);
      if (bytes > MAX_PATH_BYTES) break;
      index.push({ path: relative, folded, isDir });
      if (!isDir) files++;
      else if (stack.length < 48) await descend(relative + '/', rules);
    }
  } finally {
    await Promise.all(stack.map(({ directory }) => directory.close().catch(() => {})));
  }
  const excluded = await gitIgnored(root, index);
  return excluded ? index.filter(entry => !excluded.has(entry.path)) : [];
}

function indexFor(root) {
  const entry = cache.get(root);
  cache.delete(root);
  if (entry && (entry.built === null || Date.now() - entry.built < CACHE_TTL)) {
    cache.set(root, entry);
    return entry.result;
  }
  const fresh = { built: null, result: scan(root).then(index => { fresh.built = Date.now(); return index; }) };
  cache.set(root, fresh);
  if (cache.size > MAX_ROOTS) cache.delete(cache.keys().next().value);
  return fresh.result;
}

function score(entry, query) {
  const name = lastPart(entry.folded);
  if (!query || name === query) return 0;
  if (name.startsWith(query)) return 1;
  if (name.includes(query)) return 2;
  return entry.folded.includes(query) ? 3 : -1;
}

async function isLive(root, entry) {
  const fullPath = path.join(root, ...relativePath(entry.path));
  try {
    if (!samePath(await realpath(fullPath), fullPath)) return false;
    const stat = await lstat(fullPath);
    return entry.isDir ? stat.isDirectory() : stat.isFile();
  } catch {
    return false;
  }
}

/** Filename and directory suggestions for a board task's authorized checkout. */
export async function searchTaskFiles(root, query, { limit = 40 } = {}) {
  if (typeof query !== 'string' || Buffer.byteLength(query) > 512 || query.includes('\0')) {
    throw new TypeError('File search queries must be at most 512 bytes and contain no null characters.');
  }
  if (!Number.isSafeInteger(limit) || limit < 0) throw new TypeError('File search limit must be a non-negative integer.');
  if (typeof root !== 'string' || !path.isAbsolute(root) || !(await lstat(root).catch(() => null))?.isDirectory()) {
    throw new TypeError('Project folder is unavailable.');
  }
  if (limit === 0) return [];
  const canonical = await realpath(root).catch(() => null);
  if (!canonical) throw new TypeError('Project folder is unavailable.');
  const wanted = query.trim().replace(/^\.\//, '').replace(/\/$/, '').toLowerCase();
  const matches = (await indexFor(canonical))
    .filter(entry => wanted || !entry.isDir)
    .map(entry => ({ entry, rank: score(entry, wanted) }))
    .filter(match => match.rank >= 0)
    .sort((left, right) => left.rank - right.rank || Number(left.entry.isDir) - Number(right.entry.isDir)
      || (left.entry.folded < right.entry.folded ? -1 : left.entry.folded > right.entry.folded ? 1 : 0)
      || (left.entry.path < right.entry.path ? -1 : left.entry.path > right.entry.path ? 1 : 0));
  const result = [];
  let directories = 0;
  for (const { entry } of matches) {
    if (entry.isDir && directories >= 6) continue;
    if (!(await isLive(canonical, entry))) continue;
    if (entry.isDir) directories++;
    result.push({ name: lastPart(entry.path), path: entry.path, isDir: entry.isDir });
    if (result.length >= Math.min(limit, 100)) break;
  }
  return result;
}
