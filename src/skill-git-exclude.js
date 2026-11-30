import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const git = promisify(execFile);
const MAX_EXCLUDE_BYTES = 1024 * 1024;
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const MARKER = '# dsh-agent-deck skill exclude ';
const LOCK_OWNER = 'dsh-agent-deck skill exclude lock';
const markerPattern = /^# dsh-agent-deck skill exclude [a-f0-9]{64}$/;
const samePath = (left, right) => path.relative(left, right) === '';
const deploymentKey = value => process.platform === 'win32' ? value.toLowerCase() : value;

async function exists(file) {
  return fs.lstat(file, { bigint: true }).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

function sameIdentity(first, second) {
  return first && second && first.dev === second.dev && first.ino === second.ino;
}

function sameVersion(first, second) {
  return sameIdentity(first, second) && first.size === second.size
    && first.mtimeNs === second.mtimeNs && first.ctimeNs === second.ctimeNs;
}

async function excludeLocation(target, signal) {
  const { boundary, root } = target;
  if (!path.isAbsolute(boundary ?? '') || !path.isAbsolute(root ?? '')) return null;
  const relative = path.relative(boundary, root).split(path.sep).join('/');
  const ruleFile = target.kind === 'rule';
  if (ruleFile ? !['AGENTS.md', 'CLAUDE.md'].includes(relative)
    : !/^(?:\.agents|\.claude)\/skills\/[^/\\\r\n\0]+$/.test(relative)) return null;

  // Ignore Git variables inherited from a CLI or a shell in another repository.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  let stdout;
  try {
    ({ stdout } = await git('git', ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--git-path', 'info/exclude'], {
      cwd: boundary, encoding: 'utf8', env, maxBuffer: 16384, timeout: 5000, windowsHide: true, signal,
    }));
  } catch (error) {
    signal?.throwIfAborted();
    if (error.code === 128 && /not a git repository/i.test(error.stderr)) return null;
    throw error;
  }
  const [checkout, common, file, rest] = stdout.replace(/\r?\n$/, '').split(/\r?\n/);
  if (rest !== undefined || ![checkout, common, file].every(value => value && path.isAbsolute(value))) {
    throw new Error('Git returned an invalid metadata location');
  }
  if (!samePath(checkout, boundary)) return null;
  if (!samePath(path.join(common, 'info', 'exclude'), file) || !samePath(await fs.realpath(common), common)) {
    throw new Error('Git metadata directory points to another location');
  }

  const literal = relative.replace(/[\\*?\[\]]/g, '\\$&');
  const claim = createHash('sha256').update(JSON.stringify([path.resolve(checkout), relative].map(deploymentKey))).digest('hex');
  return { file, marker: MARKER + claim, rule: Buffer.from(`/${literal}${ruleFile ? '' : '/'}`).toString('latin1'),
    ...(ruleFile ? { ruleFile: root } : {}) };
}

async function verifyDirectory(directory) {
  const stat = await exists(directory);
  if (!stat?.isDirectory() || !samePath(await fs.realpath(directory), directory)) {
    throw new Error('Git exclude directory points to another location');
  }
}

async function readRegular(file, limit) {
  const stat = await exists(file);
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(limit)) throw new Error('Git exclude file is not a bounded regular file');
  const handle = await fs.open(file, READ_FLAGS);
  try {
    const opened = await handle.stat({ bigint: true });
    if (!sameVersion(stat, opened)) throw new Error('Git exclude file changed before reading');
    const bytes = Buffer.alloc(Number(opened.size) + 1);
    let used = 0;
    while (used < bytes.length) {
      const { bytesRead } = await handle.read(bytes, used, bytes.length - used, used);
      if (!bytesRead) break;
      used += bytesRead;
    }
    if (used !== Number(opened.size) || !sameVersion(await exists(file), opened)) throw new Error('Git exclude file changed during reading');
    return { stat: opened, bytes: bytes.subarray(0, used) };
  } finally {
    await handle.close();
  }
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

async function release(file, identity) {
  if (sameIdentity(await exists(file), identity)) await fs.unlink(file);
}

async function acquire(lockFile, signal) {
  for (let attempt = 0; attempt < 31; attempt++) {
    signal?.throwIfAborted();
    const handle = await fs.open(lockFile, 'wx', 0o600).catch(error => {
      if (error.code === 'EEXIST') return null;
      throw error;
    });
    if (handle) {
      const identity = await handle.stat({ bigint: true });
      try {
        await handle.writeFile(`${LOCK_OWNER}\n${process.pid}\n`);
        return identity;
      } catch (error) {
        await handle.close();
        await release(lockFile, identity);
        throw error;
      } finally {
        await handle.close();
      }
    }
    const prior = await readRegular(lockFile, 256).catch(() => null);
    const [marker, pid, end] = prior?.bytes.toString().split('\n') ?? [];
    if (marker === LOCK_OWNER && end === '' && /^[1-9]\d{0,9}$/.test(pid) && !processIsAlive(Number(pid))) {
      if (sameVersion(await exists(lockFile), prior.stat)) await release(lockFile, prior.stat);
      continue;
    }
    await delay(25, undefined, { signal });
  }
  throw new Error('Git exclude update is busy');
}

function newContents(contents, marker, rule, operation) {
  const rows = (contents.match(/[^\n]*\n|[^\n]+$/g) ?? []).map(raw => ({ raw, text: raw.replace(/\r?\n$/, '') }));
  const sameRule = text => text === rule || (process.platform === 'win32' && text !== undefined
    && Buffer.from(text, 'latin1').toString('utf8').toLowerCase() === Buffer.from(rule, 'latin1').toString('utf8').toLowerCase());
  const ownRule = index => rows[index]?.text === marker && sameRule(rows[index + 1]?.text);
  if (operation === 'add') {
    if (rows.some((_, index) => ownRule(index))) return { status: 'owned' };
    const existing = rows.some(({ text }, index) => text.replace(/ +$/, '') === rule
      && !markerPattern.test(rows[index - 1]?.text ?? ''));
    if (existing) return { status: 'existing' };
    const eol = contents.match(/\r?\n/)?.[0] ?? '\n';
    const end = contents.endsWith('\n');
    return {
      status: 'owned',
      contents: contents + (contents && !end ? eol : '') + marker + eol + rule + (!contents || end ? eol : ''),
    };
  }
  const remaining = rows.filter((_, index) => !ownRule(index) && (index === 0 || !ownRule(index - 1)));
  if (remaining.length === rows.length) return { status: 'unchanged' };
  let next = remaining.map(row => row.raw).join('');
  if (!contents.endsWith('\n') && next.endsWith('\n')) next = next.replace(/\r?\n$/, '');
  return { status: 'removed', contents: next };
}

async function updateExclude(location, operation, signal) {
  const { file, marker, rule, ruleFile } = location;
  const directory = path.dirname(file);
  if (!await exists(directory)) {
    if (operation === 'remove') return 'unchanged';
    await fs.mkdir(directory, { mode: 0o755 }).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
  }
  await verifyDirectory(directory);
  const lock = `${file}.lock`;
  const owner = await acquire(lock, signal);
  const staged = path.join(directory, `.exclude-agent-hub-${randomUUID()}.tmp`);
  let stageIdentity;
  try {
    await verifyDirectory(directory);
    if (ruleFile) {
      const target = await exists(ruleFile);
      if (operation === 'add' ? !target?.isFile() : target !== null) return 'unchanged';
    }
    const original = await readRegular(file, MAX_EXCLUDE_BYTES);
    const result = newContents(original?.bytes.toString('latin1') ?? '', marker, rule, operation);
    if (result.contents === undefined) return result.status;
    if (result.contents.length > MAX_EXCLUDE_BYTES) throw new Error('Git exclude file reached its size limit');
    const handle = await fs.open(staged, 'wx', original ? Number(original.stat.mode & 0o777n) : 0o644);
    try {
      stageIdentity = await handle.stat({ bigint: true });
      await handle.writeFile(Buffer.from(result.contents, 'latin1'));
      await handle.sync();
    } finally {
      await handle.close();
    }
    signal?.throwIfAborted();
    await verifyDirectory(directory);
    const current = await exists(file);
    if ((original ? !sameVersion(original.stat, current) : current !== null)
      || !sameIdentity(await exists(staged), stageIdentity) || !sameIdentity(await exists(lock), owner)) {
      throw new Error('Git exclude file changed before writing');
    }
    await fs.rename(staged, file);
    return result.status;
  } finally {
    await verifyDirectory(directory);
    if (stageIdentity) await release(staged, stageIdentity);
    await release(lock, owner);
  }
}

/** Manage this checkout's claim on the Git info/exclude pattern. */
export async function syncSkillGitExclude(target, operation, { signal } = {}) {
  if (target?.scope !== 'project' || !['add', 'remove'].includes(operation)) return 'unchanged';
  try {
    signal?.throwIfAborted();
    const location = await excludeLocation(target, signal);
    return location ? await updateExclude(location, operation, signal) : 'unchanged';
  } catch {
    signal?.throwIfAborted();
    return 'unavailable';
  }
}
