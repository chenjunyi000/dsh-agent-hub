/**
 * Git worktree isolation.
 *
 * A task that needs to touch files runs in its own checkout so two agents never
 * fight over one working tree. Like PandaCode we put the checkout beside the
 * repository (`<project>-worktrees/<branch-with-dashes>`) and we never remove a
 * dirty tree on our own: `remove()` refuses unless `force === true`.
 *
 * All git access goes through an injected `runGit(args, { cwd, timeoutMs })`
 * that resolves `{ code, stdout, stderr }` and never throws on a non-zero exit,
 * so the module is unit-testable without a real repository.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const SECTION = 'worktrees';
const MAX_RECORDS = 50;
const MAX_ERROR = 1_000;
const GIT_TIMEOUT = 15_000;
const WORKTREES_SUFFIX = '-worktrees';
const DEFAULT_PREFIX = 'agent-hub';
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,80}$/;

function fail(message) {
  const error = new Error(message);
  error.code = 'AGENT_HUB_INVALID';
  return error;
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/** Trimmed string with a hard cap; `undefined`/`null` become ''. */
function text(value, label, max) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw fail(`${label} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw fail(`${label} must be at most ${max} characters`);
  if (trimmed.includes('\0')) throw fail(`${label} must not contain NUL`);
  return trimmed;
}

function newId() {
  return `wt-${randomBytes(4).toString('hex')}`;
}

function splitLines(output) {
  if (typeof output !== 'string' || output.length === 0) return [];
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function samePath(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isDirectory(target) {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function pathExists(target) {
  try {
    fs.accessSync(target);
    return true;
  } catch {
    return false;
  }
}

/** `git <argv>` default runner: no shell, null stdin, bounded output. */
function defaultRunGit(args, { cwd, timeoutMs = GIT_TIMEOUT, env = process.env } = {}) {
  return new Promise((resolve) => {
    const options = {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
      shell: false,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    };
    if (env && typeof env === 'object') options.env = env;
    try {
      execFile('git', args, options, (error, stdout, stderr) => {
        let code = 0;
        if (error) code = typeof error.code === 'number' ? error.code : 1;
        resolve({
          code,
          stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
          stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
        });
      });
    } catch (error) {
      resolve({ code: 1, stdout: '', stderr: error?.message ?? String(error) });
    }
  });
}

function gitError(result, fallback) {
  const stderr = typeof result?.stderr === 'string' ? result.stderr.trim() : '';
  const stdout = typeof result?.stdout === 'string' ? result.stdout.trim() : '';
  const message = (stderr || stdout).slice(0, MAX_ERROR).trim();
  return message || fallback;
}

/**
 * `git branch --merged` lists entry names; drop the `*`/`+` markers and the
 * worktree annotation (`(detached from ...)`).
 */
function branchListed(output, branch) {
  return splitLines(output).some((line) => {
    const name = line.replace(/^[*+]\s+/, '').split(/\s+/)[0];
    return name === branch;
  });
}

/**
 * `git worktree list --porcelain` into
 * `[{ path, branch }]`; `branch` is the short name or null (detached).
 */
function parseWorktreeList(output) {
  const entries = [];
  let current = null;
  const lines = typeof output === 'string' ? output.split(/\r?\n/) : [];
  for (const raw of lines) {
    const line = raw.trim();
    if (line.length === 0) {
      current = null;
      continue;
    }
    if (line.startsWith('worktree ')) {
      current = { path: line.slice('worktree '.length).trim(), branch: null };
      entries.push(current);
      continue;
    }
    if (current && line.startsWith('branch refs/heads/')) {
      current.branch = line.slice('branch refs/heads/'.length).trim();
    }
  }
  return entries.filter((entry) => entry.path.length > 0);
}

/** Validate a branch suggestion and return the concrete branch name. */
function branchFor(name) {
  const value = text(name, 'worktree name', 200);
  if (value.length === 0) throw fail('worktree name is required');
  if (!NAME_PATTERN.test(value)) throw fail('worktree name must be 1-81 characters of letters, digits, dot, underscore, slash or dash');
  if (value.includes('..')) throw fail('worktree name must not contain ".."');
  if (value.includes('//')) throw fail('worktree name must not contain "//"');
  if (value.endsWith('/')) throw fail('worktree name must not end with "/"');
  if (value.startsWith('-')) throw fail('worktree name must not start with "-"');
  if (value.includes('/')) return value;
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
  return `${DEFAULT_PREFIX}/${slug || 'task'}`;
}

/** `<parent(root)>/<basename(root)>-worktrees/<branch with / -> ->`. */
function worktreePath(root, branch) {
  const parent = path.dirname(root);
  const base = path.basename(root);
  const folder = `${base}${WORKTREES_SUFFIX}`;
  const leaf = branch.replaceAll('/', '-');
  return path.join(parent, folder, leaf);
}

export function createWorktrees({ store, runGit, now = () => Date.now(), env = process.env } = {}) {
  if (!store || typeof store.getSection !== 'function' || typeof store.setSection !== 'function') {
    throw fail('store must provide getSection and setSection');
  }
  if (runGit !== undefined && runGit !== null && typeof runGit !== 'function') {
    throw fail('runGit must be a function');
  }
  if (typeof now !== 'function') throw fail('now must be a function');

  const gitBinary = runGit
    ? runGit
    : (args, options = {}) => defaultRunGit(args, { ...options, env });

  /** Call git; a throwing injected runner is normalised to a failed result. */
  async function git(args, options = {}) {
    const opts = { cwd: options.cwd, timeoutMs: options.timeoutMs ?? GIT_TIMEOUT };
    let result;
    try {
      result = await gitBinary(args, opts);
    } catch (error) {
      return { code: 1, stdout: '', stderr: error?.message ?? String(error) };
    }
    if (!result || typeof result !== 'object') return { code: 1, stdout: '', stderr: 'git returned no result' };
    return {
      code: typeof result.code === 'number' ? result.code : result.code ? 1 : 0,
      stdout: typeof result.stdout === 'string' ? result.stdout : String(result.stdout ?? ''),
      stderr: typeof result.stderr === 'string' ? result.stderr : String(result.stderr ?? ''),
    };
  }

  function readRecords() {
    const raw = store.getSection(SECTION);
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((record) => record && typeof record === 'object' && !Array.isArray(record))
      .filter((record) => typeof record.id === 'string' && record.id.length > 0)
      .filter((record) => typeof record.path === 'string' && record.path.length > 0)
      .map((record) => clone(record));
  }

  function writeRecords(records) {
    const capped = records.slice(-MAX_RECORDS);
    store.setSection(SECTION, capped);
    return capped;
  }

  function setStoredStatus(record, status) {
    if (!record || typeof record.id !== 'string') return;
    const records = readRecords();
    const index = records.findIndex((item) => item.id === record.id);
    if (index === -1) return;
    if (records[index].status === status) return;
    records[index] = { ...records[index], status };
    writeRecords(records);
  }

  function get(id) {
    const key = text(id, 'worktree id', 200);
    if (key.length === 0) return null;
    const record = readRecords().find((item) => item.id === key);
    return record ? clone(record) : null;
  }

  function resolveRecord(idOrRecord) {
    if (typeof idOrRecord === 'string' || idOrRecord === null || idOrRecord === undefined) {
      if (typeof idOrRecord !== 'string' || idOrRecord.trim().length === 0) throw fail('worktree id is required');
      const record = get(idOrRecord);
      if (!record) throw fail(`unknown worktree: ${idOrRecord.trim().slice(0, 200)}`);
      return record;
    }
    if (typeof idOrRecord !== 'object' || Array.isArray(idOrRecord)) throw fail('worktree record must be an object');
    if (typeof idOrRecord.path !== 'string' || idOrRecord.path.trim().length === 0) {
      throw fail('worktree record needs a path');
    }
    if (typeof idOrRecord.branch !== 'string' || idOrRecord.branch.trim().length === 0) {
      throw fail('worktree record needs a branch');
    }
    return clone(idOrRecord);
  }

  async function detect(repo) {
    const cwd = text(repo, 'repo', 1_000);
    if (cwd.length === 0) throw fail('repo is required');
    const top = await git(['rev-parse', '--show-toplevel'], { cwd });
    const root = top.code === 0 ? top.stdout.trim() : '';
    if (root.length === 0) throw fail('not a git repository');
    const head = await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root });
    const branch = head.code === 0 ? head.stdout.trim() : '';
    return { ok: true, root, branch };
  }

  async function create({ repo, name, startPoint, taskId } = {}) {
    const cwd = text(repo, 'repo', 1_000);
    if (cwd.length === 0) throw fail('repo is required');
    const branch = branchFor(name);
    const start = text(startPoint, 'start point', 500);
    if (start.startsWith('-')) throw fail('start point must not start with "-"');
    const link = text(taskId, 'taskId', 200) || null;

    const { root } = await detect(cwd);
    const target = worktreePath(root, branch);

    if (pathExists(target)) throw fail(`worktree path already exists: ${target}`);

    const listed = await git(['worktree', 'list', '--porcelain'], { cwd: root });
    if (listed.code !== 0) throw fail(gitError(listed, 'git worktree list failed'));
    const entries = parseWorktreeList(listed.stdout);
    if (entries.some((entry) => samePath(entry.path, target))) {
      throw fail(`worktree path already registered: ${target}`);
    }
    if (entries.some((entry) => entry.branch === branch)) {
      throw fail(`branch already checked out in another worktree: ${branch}`);
    }

    const base = start || 'HEAD';
    const existing = await git(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: root });
    const args = existing.code === 0
      ? ['worktree', 'add', target, branch]
      : ['worktree', 'add', '-b', branch, target, base];
    const added = await git(args, { cwd: root });
    if (added.code !== 0) throw fail(gitError(added, 'git worktree add failed'));

    const record = {
      id: newId(),
      repo: root,
      path: target,
      branch,
      base,
      taskId: link,
      createdAt: now(),
      status: 'active',
    };
    const records = readRecords();
    records.push(record);
    writeRecords(records);
    return clone(record);
  }

  async function status(idOrRecord) {
    const record = resolveRecord(idOrRecord);
    const exists = isDirectory(record.path);
    const state = {
      ok: false,
      id: typeof record.id === 'string' ? record.id : null,
      path: record.path,
      branch: record.branch,
      exists,
      dirty: false,
      changes: 0,
      ahead: null,
      merged: null,
      missing: !exists,
    };
    if (!exists) {
      setStoredStatus(record, 'missing');
      return state;
    }

    const porcelain = await git(['status', '--porcelain'], { cwd: record.path });
    if (porcelain.code !== 0) {
      setStoredStatus(record, 'active');
      return state;
    }
    const changes = splitLines(porcelain.stdout).length;

    let ahead = null;
    const upstream = await git(['rev-list', '--count', '@{u}..HEAD'], { cwd: record.path });
    if (upstream.code === 0) {
      const count = Number.parseInt(upstream.stdout.trim(), 10);
      ahead = Number.isFinite(count) && count >= 0 ? count : null;
    }

    let merged = null;
    const root = typeof record.repo === 'string' && record.repo.trim().length > 0 ? record.repo : null;
    if (root) {
      const base = typeof record.base === 'string' && record.base.trim().length > 0 ? record.base.trim() : 'HEAD';
      const branches = await git(['branch', '--merged', base], { cwd: root });
      if (branches.code === 0) merged = branchListed(branches.stdout, record.branch);
    }

    setStoredStatus(record, 'active');
    return {
      ok: true,
      id: state.id,
      path: record.path,
      branch: record.branch,
      exists: true,
      dirty: changes > 0,
      changes,
      ahead,
      merged,
      missing: false,
    };
  }

  async function remove({ id, force = false, deleteBranch = false } = {}) {
    const record = resolveRecord(id);
    const current = await status(record);
    if (current.exists && !current.ok) throw fail('cannot inspect worktree status');
    if (current.dirty && force !== true) throw fail('worktree has uncommitted changes');

    if (current.exists) {
      const args = ['worktree', 'remove'];
      if (force === true) args.push('--force');
      args.push(record.path);
      const removed = await git(args, { cwd: record.repo });
      if (removed.code !== 0) throw fail(gitError(removed, 'git worktree remove failed'));
    }

    const pruned = await git(['worktree', 'prune'], { cwd: record.repo });
    const pruneOk = pruned.code === 0;

    let branchDeleted = false;
    let reason;
    if (deleteBranch === true && current.merged === true) {
      const deleted = await git(['branch', '-d', record.branch], { cwd: record.repo });
      branchDeleted = deleted.code === 0;
      reason = branchDeleted
        ? `worktree removed; merged branch ${record.branch} deleted`
        : `worktree removed; branch kept (git branch -d failed: ${gitError(deleted, 'unknown error')})`;
    } else if (deleteBranch === true) {
      reason = `worktree removed; branch kept (not merged into ${record.base || 'HEAD'})`;
    } else {
      reason = 'worktree removed; branch kept (deleteBranch not requested)';
    }
    if (force === true && current.dirty) reason = `forced ${reason}`;
    if (!pruneOk) reason = `${reason}; git worktree prune failed: ${gitError(pruned, 'unknown error')}`;

    const records = readRecords();
    const index = records.findIndex((item) => item.id === record.id);
    if (index !== -1) {
      records[index] = { ...records[index], status: 'removed' };
      writeRecords(records);
    } else if (typeof record.id === 'string' && record.id.length > 0) {
      records.push({ ...record, status: 'removed' });
      writeRecords(records);
    }

    return { ok: true, removed: true, branchDeleted, reason };
  }

  async function prune(repo) {
    const cwd = text(repo, 'repo', 1_000);
    if (cwd.length === 0) throw fail('repo is required');
    const result = await git(['worktree', 'prune'], { cwd });
    if (result.code !== 0) throw fail(gitError(result, 'git worktree prune failed'));

    const records = readRecords();
    const missing = [];
    const restored = [];
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index];
      if (typeof record.repo !== 'string' || !samePath(record.repo, cwd)) continue;
      if (record.status === 'removed') continue;
      const exists = isDirectory(record.path);
      if (!exists && record.status !== 'missing') {
        records[index] = { ...record, status: 'missing' };
        missing.push(record.id);
      } else if (exists && record.status === 'missing') {
        records[index] = { ...record, status: 'active' };
        restored.push(record.id);
      }
    }
    if (missing.length > 0 || restored.length > 0) writeRecords(records);
    return { ok: true, repo: cwd, pruned: true, missing, restored };
  }

  function list({ repo } = {}) {
    const wanted = text(repo, 'repo', 1_000);
    const records = readRecords().reverse();
    if (wanted.length === 0) return records;
    return records.filter((record) => typeof record.repo === 'string' && samePath(record.repo, wanted));
  }

  function attach({ id, taskId } = {}) {
    const key = text(id, 'worktree id', 200);
    if (key.length === 0) throw fail('worktree id is required');
    const link = text(taskId, 'taskId', 200) || null;
    const records = readRecords();
    const index = records.findIndex((item) => item.id === key);
    if (index === -1) throw fail(`unknown worktree: ${key}`);
    records[index] = { ...records[index], taskId: link };
    writeRecords(records);
    return clone(records[index]);
  }

  return { detect, create, status, remove, prune, list, get, attach };
}
