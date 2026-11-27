import { constants } from 'node:fs';
import { lstat, open, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

const FILE_NAME = 'pandacode-run.sh';
const PREVIEW_HEADER = '# pandacode-preview:';
const SCRIPT_LIMIT = 64 * 1024;
const invalid = message => Object.assign(new Error(message), { code: 'AGENT_HUB_INVALID' });

function isInside(root, destination) {
  const relative = path.relative(root, destination);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

async function workspaceRoot(cwd) {
  const root = await realpath(cwd).catch(() => null);
  if (!root || !(await stat(root).catch(() => null))?.isDirectory()) throw invalid('工作区目录不可用。');
  return root;
}

async function previewPath(root, value) {
  const parts = value.split('/').filter(part => part && part !== '.');
  const error = () => invalid('运行预览必须是工作区内的相对 HTML 或 SVG 路径。');
  if (value.startsWith('/') || /[\\:]/.test(value) || parts.some(part => part.startsWith('.'))
    || !/\.(html?|svg)$/i.test(parts.at(-1) ?? '')) throw error();
  const candidates = [root];
  for (const part of parts) candidates.push(path.join(candidates.at(-1), part));
  const destination = candidates.at(-1);
  for (const candidate of candidates.reverse()) {
    try { await lstat(candidate); }
    catch (failure) {
      if (failure.code === 'ENOENT') continue;
      throw error();
    }
    const resolved = await realpath(candidate).catch(() => null);
    if (!resolved || !isInside(root, resolved)
      || path.relative(root, resolved).split(path.sep).some(part => part.startsWith('.'))) throw error();
    const info = await stat(resolved).catch(() => null);
    if (candidate === destination ? !info?.isFile() : !info?.isDirectory()) throw error();
    break;
  }
  return parts.join('/');
}

async function readScript(root, candidate) {
  const resolved = await realpath(candidate).catch(() => null);
  const unavailable = () => invalid('运行脚本必须是工作区内的普通文件。');
  if (!resolved || !isInside(root, resolved)) throw unavailable();
  const expected = await stat(resolved).catch(() => null);
  if (!expected?.isFile()) throw unavailable();
  const file = await open(resolved, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW).catch(() => null);
  if (!file) throw invalid('无法读取 pandacode-run.sh。');
  try {
    const info = await file.stat();
    if (!info.isFile() || info.dev !== expected.dev || info.ino !== expected.ino
      || await realpath(candidate).catch(() => null) !== resolved) throw unavailable();
    const tooLarge = () => invalid('运行脚本不得超过 64 KiB。');
    if (info.size > SCRIPT_LIMIT) throw tooLarge();
    const data = Buffer.alloc(SCRIPT_LIMIT + 1);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > SCRIPT_LIMIT) throw tooLarge();
    try { return new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, offset)); }
    catch { throw invalid('运行脚本必须使用 UTF-8 编码。'); }
  } catch (error) {
    if (error.code === 'AGENT_HUB_INVALID') throw error;
    throw invalid('无法读取 pandacode-run.sh。');
  } finally {
    await file.close();
  }
}

export async function inspectBoardRunScript(cwd) {
  const root = await workspaceRoot(cwd);
  const candidate = path.join(root, FILE_NAME);
  try { await lstat(candidate); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw invalid('无法检查 pandacode-run.sh。');
  }
  const content = await readScript(root, candidate);
  if (!content.trim() || content.includes('\0')) throw invalid('运行脚本必须包含有效的脚本文本。');
  const result = { path: FILE_NAME };
  const headers = content.split(/\r?\n/).map(line => line.trimStart()).filter(line => line.startsWith(PREVIEW_HEADER));
  if (headers.length > 1) throw invalid('运行脚本只允许声明一个 pandacode-preview。');
  if (headers.length === 0) return result;
  const value = headers[0].slice(PREVIEW_HEADER.length).trim();
  if (!value || Buffer.byteLength(value) > 4096 || /\p{Cc}/u.test(value)) throw invalid('运行预览地址无效。');
  if (!value.includes('://')) return { ...result, previewPath: await previewPath(root, value) };
  const url = URL.parse(value);
  if (!url || !['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) {
    throw invalid('运行预览仅支持不含凭据的 HTTP 或 HTTPS 地址。');
  }
  return { ...result, previewUrl: url.href };
}

function nativeWindowsBash(executable) {
  if (typeof executable !== 'string' || !path.win32.isAbsolute(executable)
    || path.win32.basename(executable).toLowerCase() !== 'bash.exe') return false;
  const normalized = executable.replaceAll('\\', '/').toLowerCase();
  return !/\/(system32|syswow64|sysnative|microsoft\/windowsapps)\//.test(normalized);
}

async function findWindowsBash(subprocess, signal) {
  const locate = async (name) => {
    signal?.throwIfAborted();
    try { return await subprocess.resolveExecutable(name, undefined, signal); }
    catch { signal?.throwIfAborted(); return null; }
  };
  const onPath = await locate('bash.exe');
  if (nativeWindowsBash(onPath)) return onPath;
  for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]) {
    if (!path.win32.isAbsolute(base ?? '')) continue;
    for (const prefix of ['', 'Programs']) {
      const executable = await locate(path.win32.join(base, prefix, 'Git', 'bin', 'bash.exe'));
      if (nativeWindowsBash(executable)) return executable;
    }
  }
  throw invalid('在 Windows 上运行此脚本需要 Git Bash。请安装 Git for Windows。');
}

export async function createBoardRunArgv(cwd, subprocess, signal) {
  signal?.throwIfAborted();
  if (!await inspectBoardRunScript(cwd)) throw invalid('请先在当前工作区添加 pandacode-run.sh。');
  signal?.throwIfAborted();
  const environment = await subprocess.terminalEnvironment(signal);
  signal?.throwIfAborted();
  const script = './' + FILE_NAME;
  if (environment.platform !== 'windows' && environment.platform !== 'win32') return ['/bin/sh', script];
  const bash = await findWindowsBash(subprocess, signal);
  signal?.throwIfAborted();
  return [bash, '--noprofile', '--norc', '--posix', '--', script];
}
