/**
 * Unit tests for src/worktrees.js.
 *
 * No real git and no network: `runGit` is scripted by argv, and the only
 * filesystem touches are throw-away temp folders used as worktree paths so the
 * "path exists / is missing" branches are real.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import * as module from '../src/worktrees.js';

const { createWorktrees } = module;

/* ------------------------------------------------------------------ fakes */

function makeStore(initial = {}) {
  const state = new Map();
  for (const [name, value] of Object.entries(initial)) state.set(name, JSON.parse(JSON.stringify(value)));
  return {
    getSection(name) {
      return state.has(name) ? JSON.parse(JSON.stringify(state.get(name))) : undefined;
    },
    setSection(name, value) {
      const copy = JSON.parse(JSON.stringify(value));
      state.set(name, copy);
      return JSON.parse(JSON.stringify(copy));
    },
    section(name) {
      return state.has(name) ? JSON.parse(JSON.stringify(state.get(name))) : undefined;
    },
  };
}

/** runGit fake: responses are keyed by `argv.join(' ')`. */
function makeGit(script = {}) {
  const calls = [];
  const runGit = async (args, options = {}) => {
    calls.push({ args: [...args], options: { ...options } });
    const entry = script[args.join(' ')];
    const value = typeof entry === 'function' ? entry(args, options) : entry;
    return value === undefined ? { code: 0, stdout: '', stderr: '' } : value;
  };
  return {
    runGit,
    calls,
    matching(...prefix) {
      const wanted = prefix.join(' ');
      return calls.filter((call) => call.args.join(' ').startsWith(wanted));
    },
    args() {
      return calls.map((call) => call.args.join(' '));
    },
  };
}

const out = (stdout = '', code = 0) => ({ code, stdout, stderr: '' });
const bad = (stderr, code = 128) => ({ code, stdout: '', stderr });

const detectScript = (root, branch = 'main') => ({
  'rev-parse --show-toplevel': out(`${root}\n`),
  'rev-parse --abbrev-ref HEAD': out(`${branch}\n`),
});

/** A temp base folder plus a repo root inside it that never exists on disk. */
function fixtureRoot(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ah-wt-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return { base, root: path.join(base, 'myrepo') };
}

const wtPathFor = (root, branch) =>
  path.join(path.dirname(root), `${path.basename(root)}-worktrees`, branch.replaceAll('/', '-'));

const porcelain = (...entries) => `${entries.flat().join('\n')}\n`;

function seed(store, records) {
  const list = records.map((record, index) => ({
    id: `wt-seed${String(index).padStart(4, '0')}`,
    repo: '',
    path: path.join(os.tmpdir(), 'ah-missing', `gone-${index}`),
    branch: `agent-hub/seed-${index}`,
    base: 'HEAD',
    taskId: null,
    createdAt: 1_700_000_000_000 + index,
    status: 'active',
    ...record,
  }));
  store.setSection('worktrees', list);
  return list;
}

/* ------------------------------------------------------------------ shape */

test('exports only createWorktrees', () => {
  assert.deepEqual(Object.keys(module), ['createWorktrees']);
  assert.equal(typeof createWorktrees, 'function');
});

test('createWorktrees validates its dependencies', () => {
  assert.throws(() => createWorktrees(), /store must provide getSection and setSection/);
  assert.throws(() => createWorktrees({ store: { getSection() {}, setSection() {} }, runGit: 7 }), /runGit must be a function/);
  assert.throws(() => createWorktrees({ store: { getSection() {}, setSection() {} }, now: 1 }), /now must be a function/);
});

test('accepts undefined getSection (empty section) and a throwing runGit', async () => {
  const store = makeStore();
  assert.equal(store.getSection('worktrees'), undefined);
  const wt = createWorktrees({ store, runGit: () => { throw new Error('spawn git ENOENT'); } });
  await assert.rejects(() => wt.detect(os.tmpdir()), (error) => {
    assert.equal(error.message, 'not a git repository');
    return true;
  });
});

/* ----------------------------------------------------------------- detect */

test('detect returns the repo root and current branch', async () => {
  const { root } = fixtureRoot(test);
  const git = makeGit(detectScript(root));
  const wt = createWorktrees({ store: makeStore(), runGit: git.runGit });

  assert.deepEqual(await wt.detect(root), { ok: true, root, branch: 'main' });
  assert.equal(git.calls[0].args.join(' '), 'rev-parse --show-toplevel');
  assert.equal(git.calls[0].options.cwd, root);
  assert.equal(git.calls[0].options.timeoutMs, 15_000);
});

test('detect throws "not a git repository" when rev-parse fails', async () => {
  const git = makeGit({ 'rev-parse --show-toplevel': bad('fatal: not a git repository (or any of the parent directories): .git') });
  const wt = createWorktrees({ store: makeStore(), runGit: git.runGit });
  await assert.rejects(() => wt.detect(os.tmpdir()), (error) => {
    assert.equal(error.message, 'not a git repository');
    return true;
  });
  assert.equal(git.calls.length, 1);
});

/* ------------------------------------------------------------- validation */

test('create rejects invalid branch suggestions before touching git', async () => {
  const git = makeGit({});
  const wt = createWorktrees({ store: makeStore(), runGit: git.runGit });
  const invalid = ['', '   ', 'a'.repeat(82), '../evil', 'a//b', 'x/', '-flag', 'bad name', 'a:b', 'a$b', 'x/../y'];
  for (const name of invalid) {
    await assert.rejects(() => wt.create({ repo: os.tmpdir(), name }), Error, `expected ${JSON.stringify(name)} to be rejected`);
  }
  await assert.rejects(() => wt.create({ repo: os.tmpdir(), name: 42 }), /name must be a string/);
  await assert.rejects(() => wt.create({ repo: '', name: 'ok' }), /repo is required/);
  assert.equal(git.calls.length, 0);
});

test('create refuses a start point that looks like a flag', async () => {
  const git = makeGit({});
  const wt = createWorktrees({ store: makeStore(), runGit: git.runGit });
  await assert.rejects(() => wt.create({ repo: os.tmpdir(), name: 'x', startPoint: '--force' }), /start point must not start with "-"/);
  assert.equal(git.calls.length, 0);
});

/* ----------------------------------------------------------------- create */

test('create makes agent-hub/<slug> in a sibling folder for a new branch', async (t) => {
  const { root } = fixtureRoot(t);
  const target = wtPathFor(root, 'agent-hub/my-feature');
  const store = makeStore();
  const git = makeGit({
    ...detectScript(root),
    'worktree list --porcelain': out(porcelain(`worktree ${root}`, 'HEAD 1111111', 'branch refs/heads/main')),
    'show-ref --verify --quiet refs/heads/agent-hub/my-feature': { code: 1, stdout: '', stderr: '' },
    [`worktree add -b agent-hub/my-feature ${target} HEAD`]: out(''),
  });
  const wt = createWorktrees({ store, runGit: git.runGit, now: () => 1_700_000_000_123 });

  const record = await wt.create({ repo: root, name: 'my.feature', taskId: 'task-12345678' });

  assert.match(record.id, /^wt-[0-9a-f]{8}$/);
  assert.equal(record.repo, root);
  assert.equal(record.branch, 'agent-hub/my-feature');
  assert.equal(record.path, target);
  assert.equal(record.base, 'HEAD');
  assert.equal(record.taskId, 'task-12345678');
  assert.equal(record.status, 'active');
  assert.equal(record.createdAt, 1_700_000_000_123);
  assert.deepEqual(git.calls.at(-1).args, ['worktree', 'add', '-b', 'agent-hub/my-feature', target, 'HEAD']);
  assert.equal(git.calls.at(-1).options.cwd, root);
  assert.equal(store.section('worktrees').length, 1);
  assert.equal(store.section('worktrees')[0].id, record.id);
});

test('create uses the name as branch when it contains a slash', async (t) => {
  const { root } = fixtureRoot(t);
  const target = wtPathFor(root, 'feat/Thing');
  const git = makeGit({
    ...detectScript(root),
    'worktree list --porcelain': out(porcelain(`worktree ${root}`, 'branch refs/heads/main')),
    'show-ref --verify --quiet refs/heads/feat/Thing': out(''),
    [`worktree add ${target} feat/Thing`]: out(''),
  });
  const store = makeStore();
  const wt = createWorktrees({ store, runGit: git.runGit });

  const record = await wt.create({ repo: root, name: 'feat/Thing' });

  assert.equal(record.branch, 'feat/Thing');
  assert.equal(record.path, target);
  assert.deepEqual(git.calls.at(-1).args, ['worktree', 'add', target, 'feat/Thing']);
  assert.ok(!git.args().some((line) => line.startsWith('worktree add -b')), 'existing ref must not use -b');
});

test('create passes the start point through', async (t) => {
  const { root } = fixtureRoot(t);
  const target = wtPathFor(root, 'agent-hub/work');
  const git = makeGit({
    ...detectScript(root),
    'worktree list --porcelain': out(porcelain(`worktree ${root}`, 'branch refs/heads/main')),
    'show-ref --verify --quiet refs/heads/agent-hub/work': { code: 1, stdout: '', stderr: '' },
    [`worktree add -b agent-hub/work ${target} origin/main`]: out(''),
  });
  const wt = createWorktrees({ store: makeStore(), runGit: git.runGit });
  const record = await wt.create({ repo: root, name: 'work', startPoint: 'origin/main' });
  assert.equal(record.base, 'origin/main');
  assert.deepEqual(git.calls.at(-1).args, ['worktree', 'add', '-b', 'agent-hub/work', target, 'origin/main']);
});

test('create refuses an existing path', async (t) => {
  const { root } = fixtureRoot(t);
  const target = wtPathFor(root, 'agent-hub/taken');
  fs.mkdirSync(target, { recursive: true });
  const git = makeGit({ ...detectScript(root) });
  const store = makeStore();
  const wt = createWorktrees({ store, runGit: git.runGit });

  await assert.rejects(() => wt.create({ repo: root, name: 'taken' }), /worktree path already exists/);
  assert.equal(git.matching('worktree', 'add').length, 0);
  assert.equal(store.section('worktrees'), undefined);
});

test('create refuses a path already registered as a worktree', async (t) => {
  const { root } = fixtureRoot(t);
  const target = wtPathFor(root, 'agent-hub/registered');
  const git = makeGit({
    ...detectScript(root),
    'worktree list --porcelain': out(porcelain(
      `worktree ${root}`,
      'branch refs/heads/main',
      `worktree ${target}`,
      'branch refs/heads/agent-hub/registered',
    )),
  });
  const wt = createWorktrees({ store: makeStore(), runGit: git.runGit });

  await assert.rejects(() => wt.create({ repo: root, name: 'registered' }), /already registered/);
  assert.equal(git.matching('worktree', 'add').length, 0);
});

test('create refuses a branch checked out in another worktree', async (t) => {
  const { base, root } = fixtureRoot(t);
  const other = path.join(base, 'elsewhere');
  const git = makeGit({
    ...detectScript(root),
    'worktree list --porcelain': out(porcelain(
      `worktree ${root}`,
      'branch refs/heads/main',
      `worktree ${other}`,
      'branch refs/heads/agent-hub/busy',
    )),
  });
  const wt = createWorktrees({ store: makeStore(), runGit: git.runGit });

  await assert.rejects(() => wt.create({ repo: root, name: 'busy' }), /already checked out in another worktree/);
  assert.equal(git.matching('worktree', 'add').length, 0);
});

test('create surfaces git stderr and records nothing on failure', async (t) => {
  const { root } = fixtureRoot(t);
  const target = wtPathFor(root, 'agent-hub/broken');
  const git = makeGit({
    ...detectScript(root),
    'worktree list --porcelain': out(porcelain(`worktree ${root}`, 'branch refs/heads/main')),
    'show-ref --verify --quiet refs/heads/agent-hub/broken': { code: 1, stdout: '', stderr: '' },
    [`worktree add -b agent-hub/broken ${target} HEAD`]: bad('fatal: could not create work tree dir\n'),
  });
  const store = makeStore();
  const wt = createWorktrees({ store, runGit: git.runGit });

  await assert.rejects(() => wt.create({ repo: root, name: 'broken' }), /could not create work tree dir/);
  assert.equal(store.section('worktrees'), undefined);
});

test('create caps the section at 50 records and keeps newest last', async (t) => {
  const { root } = fixtureRoot(t);
  const target = wtPathFor(root, 'agent-hub/newest');
  const store = makeStore();
  seed(store, Array.from({ length: 50 }, (_, index) => ({ repo: root, branch: `agent-hub/old-${index}` })));
  const git = makeGit({
    ...detectScript(root),
    'worktree list --porcelain': out(porcelain(`worktree ${root}`, 'branch refs/heads/main')),
    'show-ref --verify --quiet refs/heads/agent-hub/newest': { code: 1, stdout: '', stderr: '' },
    [`worktree add -b agent-hub/newest ${target} HEAD`]: out(''),
  });
  const wt = createWorktrees({ store, runGit: git.runGit });

  const record = await wt.create({ repo: root, name: 'newest' });

  const stored = store.section('worktrees');
  assert.equal(stored.length, 50);
  assert.equal(stored[0].id, 'wt-seed0001');
  assert.equal(stored.at(-1).id, record.id);
  assert.equal(wt.list({ repo: root })[0].id, record.id);
});

/* ----------------------------------------------------------------- status */

test('status parses dirty state, changes, ahead and merged', async (t) => {
  const { base, root } = fixtureRoot(t);
  const dir = path.join(base, 'myrepo-worktrees', 'agent-hub-x');
  fs.mkdirSync(dir, { recursive: true });
  const store = makeStore();
  const [record] = seed(store, [{ repo: root, path: dir, branch: 'agent-hub/x' }]);
  const git = makeGit({
    'status --porcelain': out(' M src/a.js\n?? src/b.js\n'),
    'rev-list --count @{u}..HEAD': out('3\n'),
    'branch --merged HEAD': out('  main\n* agent-hub/x\n'),
  });
  const wt = createWorktrees({ store, runGit: git.runGit });

  const state = await wt.status(record.id);

  assert.deepEqual(state, {
    ok: true,
    id: record.id,
    path: dir,
    branch: 'agent-hub/x',
    exists: true,
    dirty: true,
    changes: 2,
    ahead: 3,
    merged: true,
    missing: false,
  });
  assert.equal(git.calls[0].options.cwd, dir);
  assert.equal(git.calls[2].options.cwd, root);
  assert.equal(store.section('worktrees')[0].status, 'active');
});

test('status tolerates a failed upstream check and a failed merge check', async (t) => {
  const { base, root } = fixtureRoot(t);
  const dir = path.join(base, 'myrepo-worktrees', 'agent-hub-y');
  fs.mkdirSync(dir, { recursive: true });
  const store = makeStore();
  const [record] = seed(store, [{ repo: root, path: dir, branch: 'agent-hub/y' }]);
  const git = makeGit({
    'status --porcelain': out(''),
    'rev-list --count @{u}..HEAD': bad('fatal: no upstream configured'),
    'branch --merged HEAD': bad('fatal: bad revision', 1),
  });
  const wt = createWorktrees({ store, runGit: git.runGit });

  const state = await wt.status(record.id);

  assert.equal(state.ok, true);
  assert.equal(state.dirty, false);
  assert.equal(state.changes, 0);
  assert.equal(state.ahead, null);
  assert.equal(state.merged, null);
});

test('status reports a missing worktree without calling git and marks the record', async (t) => {
  const { base, root } = fixtureRoot(t);
  const dir = path.join(base, 'myrepo-worktrees', 'agent-hub-gone');
  const store = makeStore();
  const [record] = seed(store, [{ repo: root, path: dir, branch: 'agent-hub/gone' }]);
  const git = makeGit({});
  const wt = createWorktrees({ store, runGit: git.runGit });

  const state = await wt.status(record.id);

  assert.equal(git.calls.length, 0);
  assert.equal(state.ok, false);
  assert.equal(state.exists, false);
  assert.equal(state.missing, true);
  assert.equal(state.dirty, false);
  assert.equal(state.changes, 0);
  assert.equal(state.ahead, null);
  assert.equal(state.merged, null);
  assert.equal(store.section('worktrees')[0].status, 'missing');
  assert.equal(wt.list({ repo: root })[0].status, 'missing');
});

test('status rejects unknown ids and malformed records', async () => {
  const wt = createWorktrees({ store: makeStore(), runGit: makeGit({}).runGit });
  await assert.rejects(() => wt.status('wt-nope'), /unknown worktree: wt-nope/);
  await assert.rejects(() => wt.status({ path: '' }), /worktree record needs a path/);
});

/* ----------------------------------------------------------------- remove */

test('remove refuses a dirty worktree unless force is true', async (t) => {
  const { base, root } = fixtureRoot(t);
  const dir = path.join(base, 'myrepo-worktrees', 'agent-hub-dirty');
  fs.mkdirSync(dir, { recursive: true });
  const store = makeStore();
  const [record] = seed(store, [{ repo: root, path: dir, branch: 'agent-hub/dirty' }]);
  const git = makeGit({
    'status --porcelain': out(' M src/a.js\n'),
    'rev-list --count @{u}..HEAD': out('0\n'),
    'branch --merged HEAD': out('  main\n'),
  });
  const wt = createWorktrees({ store, runGit: git.runGit });

  await assert.rejects(() => wt.remove({ id: record.id }), /worktree has uncommitted changes/);
  assert.equal(git.matching('worktree', 'remove').length, 0);
  assert.equal(store.section('worktrees')[0].status, 'active');

  const forcedGit = makeGit({
    'status --porcelain': out(' M src/a.js\n'),
    'rev-list --count @{u}..HEAD': out('0\n'),
    'branch --merged HEAD': out('  main\n'),
    [`worktree remove --force ${dir}`]: out(''),
    'worktree prune': out(''),
  });
  const forced = createWorktrees({ store, runGit: forcedGit.runGit });
  const result = await forced.remove({ id: record.id, force: true });

  assert.equal(result.ok, true);
  assert.equal(result.removed, true);
  assert.equal(result.branchDeleted, false);
  assert.match(result.reason, /kept/);
  assert.match(result.reason, /forced/);
  assert.deepEqual(forcedGit.matching('worktree', 'remove')[0].args, ['worktree', 'remove', '--force', dir]);
});

test('remove refuses to act when the worktree cannot be inspected', async (t) => {
  const { base, root } = fixtureRoot(t);
  const dir = path.join(base, 'myrepo-worktrees', 'agent-hub-unknown');
  fs.mkdirSync(dir, { recursive: true });
  const store = makeStore();
  const [record] = seed(store, [{ repo: root, path: dir, branch: 'agent-hub/unknown' }]);
  const wt = createWorktrees({
    store,
    runGit: makeGit({ 'status --porcelain': bad('fatal: index corrupt', 128) }).runGit,
  });
  await assert.rejects(() => wt.remove({ id: record.id }), /cannot inspect worktree status/);
});

test('remove a clean worktree prunes and keeps the branch by default', async (t) => {
  const { base, root } = fixtureRoot(t);
  const dir = path.join(base, 'myrepo-worktrees', 'agent-hub-clean');
  fs.mkdirSync(dir, { recursive: true });
  const store = makeStore();
  const [record] = seed(store, [{ repo: root, path: dir, branch: 'agent-hub/clean' }]);
  const git = makeGit({
    'status --porcelain': out(''),
    'rev-list --count @{u}..HEAD': out('0\n'),
    'branch --merged HEAD': out('  main\n'),
    [`worktree remove ${dir}`]: out(''),
    'worktree prune': out(''),
  });
  const wt = createWorktrees({ store, runGit: git.runGit });

  const result = await wt.remove({ id: record.id });

  assert.deepEqual(result, {
    ok: true,
    removed: true,
    branchDeleted: false,
    reason: 'worktree removed; branch kept (deleteBranch not requested)',
  });
  assert.deepEqual(git.matching('worktree', 'remove')[0].args, ['worktree', 'remove', dir]);
  assert.equal(git.matching('worktree', 'prune').length, 1);
  assert.equal(git.matching('worktree', 'prune')[0].options.cwd, root);
  assert.equal(git.matching('branch', '-d').length, 0);
  assert.equal(store.section('worktrees')[0].status, 'removed');
});

test('remove deletes the branch only when it is merged and requested', async (t) => {
  const scenario = async ({ mergedLine, deleteBranch, branchCode = 0, branchStderr = '' }) => {
    const { base, root } = fixtureRoot(t);
    const dir = path.join(base, 'myrepo-worktrees', 'agent-hub-merge');
    fs.mkdirSync(dir, { recursive: true });
    const store = makeStore();
    const [record] = seed(store, [{ repo: root, path: dir, branch: 'agent-hub/merge' }]);
    const git = makeGit({
      'status --porcelain': out(''),
      'rev-list --count @{u}..HEAD': out('2\n'),
      'branch --merged HEAD': out(mergedLine),
      [`worktree remove ${dir}`]: out(''),
      'worktree prune': out(''),
      'branch -d agent-hub/merge': { code: branchCode, stdout: '', stderr: branchStderr },
    });
    const wt = createWorktrees({ store, runGit: git.runGit });
    const result = await wt.remove({ id: record.id, deleteBranch });
    return { result, git };
  };

  const merged = await scenario({ mergedLine: '  main\n* agent-hub/merge\n', deleteBranch: true });
  assert.equal(merged.result.branchDeleted, true);
  assert.match(merged.result.reason, /deleted/);
  assert.deepEqual(merged.git.matching('branch', '-d')[0].args, ['branch', '-d', 'agent-hub/merge']);

  const mergedKeep = await scenario({ mergedLine: '  main\n* agent-hub/merge\n', deleteBranch: false });
  assert.equal(mergedKeep.result.branchDeleted, false);
  assert.match(mergedKeep.result.reason, /kept/);
  assert.equal(mergedKeep.git.matching('branch', '-d').length, 0);

  const unmerged = await scenario({ mergedLine: '  main\n', deleteBranch: true });
  assert.equal(unmerged.result.branchDeleted, false);
  assert.match(unmerged.result.reason, /not merged/);
  assert.equal(unmerged.git.matching('branch', '-d').length, 0);

  const failed = await scenario({
    mergedLine: '  main\n* agent-hub/merge\n',
    deleteBranch: true,
    branchCode: 1,
    branchStderr: 'error: the branch is not fully merged',
  });
  assert.equal(failed.result.branchDeleted, false);
  assert.match(failed.result.reason, /branch -d failed/);
});

test('remove a missing worktree still prunes and drops the record', async (t) => {
  const { base, root } = fixtureRoot(t);
  const dir = path.join(base, 'myrepo-worktrees', 'agent-hub-vanished');
  const store = makeStore();
  const [record] = seed(store, [{ repo: root, path: dir, branch: 'agent-hub/vanished' }]);
  const git = makeGit({ 'worktree prune': out('') });
  const wt = createWorktrees({ store, runGit: git.runGit });

  const result = await wt.remove({ id: record.id });

  assert.deepEqual(git.args(), ['worktree prune']);
  assert.equal(result.removed, true);
  assert.equal(result.branchDeleted, false);
  assert.equal(store.section('worktrees')[0].status, 'removed');
});

test('remove surfaces a failed git worktree remove', async (t) => {
  const { base, root } = fixtureRoot(t);
  const dir = path.join(base, 'myrepo-worktrees', 'agent-hub-locked');
  fs.mkdirSync(dir, { recursive: true });
  const store = makeStore();
  const [record] = seed(store, [{ repo: root, path: dir, branch: 'agent-hub/locked' }]);
  const wt = createWorktrees({
    store,
    runGit: makeGit({
      'status --porcelain': out(''),
      'rev-list --count @{u}..HEAD': out('0\n'),
      'branch --merged HEAD': out('  main\n'),
      [`worktree remove ${dir}`]: bad('fatal: working trees containing submodules cannot be moved or removed'),
    }).runGit,
  });
  await assert.rejects(() => wt.remove({ id: record.id }), /submodules cannot be moved or removed/);
  assert.equal(store.section('worktrees')[0].status, 'active');
});

/* ------------------------------------------------------------------ prune */

test('prune runs git worktree prune and reconciles record state', async (t) => {
  const { base, root } = fixtureRoot(t);
  const dir = path.join(base, 'myrepo-worktrees', 'agent-hub-back');
  fs.mkdirSync(dir, { recursive: true });
  const store = makeStore();
  const gone = path.join(base, 'myrepo-worktrees', 'agent-hub-gone');
  const [missing, restored] = seed(store, [
    { repo: root, path: gone, branch: 'agent-hub/gone', status: 'active' },
    { repo: root, path: dir, branch: 'agent-hub/back', status: 'missing' },
  ]);
  const git = makeGit({ 'worktree prune': out('') });
  const wt = createWorktrees({ store, runGit: git.runGit });

  const result = await wt.prune(root);

  assert.deepEqual(git.args(), ['worktree prune']);
  assert.equal(git.calls[0].options.cwd, root);
  assert.deepEqual(result, { ok: true, repo: root, pruned: true, missing: [missing.id], restored: [restored.id] });
  const statuses = new Map(store.section('worktrees').map((record) => [record.id, record.status]));
  assert.equal(statuses.get(missing.id), 'missing');
  assert.equal(statuses.get(restored.id), 'active');
});

test('prune surfaces a failed git command', async () => {
  const wt = createWorktrees({ store: makeStore(), runGit: makeGit({ 'worktree prune': bad('fatal: boom', 1) }).runGit });
  await assert.rejects(() => wt.prune(os.tmpdir()), /fatal: boom/);
});

/* ------------------------------------------------------- get/list/attach */

test('get and list filter by repo and return newest first', async (t) => {
  const { root } = fixtureRoot(t);
  const store = makeStore();
  const seedRecords = seed(store, [
    { repo: root, branch: 'agent-hub/first' },
    { repo: path.join(os.tmpdir(), 'other-repo'), branch: 'agent-hub/other' },
    { repo: root, branch: 'agent-hub/second' },
  ]);
  const wt = createWorktrees({ store, runGit: makeGit({}).runGit });

  assert.equal(wt.list({ repo: root }).length, 2);
  assert.deepEqual(wt.list({ repo: root }).map((record) => record.id), [seedRecords[2].id, seedRecords[0].id]);
  assert.equal(wt.list().length, 3);
  assert.equal(wt.get(seedRecords[1].id).branch, 'agent-hub/other');
  assert.equal(wt.get('wt-missing'), null);

  const copy = wt.list({ repo: root })[0];
  copy.branch = 'mutated';
  assert.equal(wt.get(seedRecords[2].id).branch, 'agent-hub/second');
});

test('attach links a task and validates the target', async (t) => {
  const { root } = fixtureRoot(t);
  const store = makeStore();
  const [record] = seed(store, [{ repo: root }]);
  const wt = createWorktrees({ store, runGit: makeGit({}).runGit });

  assert.equal(wt.attach({ id: record.id, taskId: 'task-aaaaaaaa' }).taskId, 'task-aaaaaaaa');
  assert.equal(wt.get(record.id).taskId, 'task-aaaaaaaa');
  assert.equal(wt.attach({ id: record.id, taskId: null }).taskId, null);
  assert.throws(() => wt.attach({ id: 'wt-nope', taskId: 'x' }), /unknown worktree: wt-nope/);
  assert.throws(() => wt.attach({ taskId: 'x' }), /worktree id is required/);
});

test('remove/attach reject unknown ids', async () => {
  const wt = createWorktrees({ store: makeStore(), runGit: makeGit({}).runGit });
  await assert.rejects(() => wt.remove({ id: 'wt-nope' }), /unknown worktree: wt-nope/);
  assert.equal(wt.get('wt-nope'), null);
});
