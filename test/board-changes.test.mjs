import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createBoardChanges } from '../src/board-changes.js';

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-board-changes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  await mkdir(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, windowsHide: true, encoding: 'utf8' }).trim();
  git('init', '--initial-branch=main', '-q');
  git('config', 'user.name', 'Board fixture');
  git('config', 'user.email', 'board@example.invalid');
  git('config', 'core.autocrlf', 'false');
  const write = (name, value) => writeFile(path.join(repo, name), value, 'utf8');
  return { root, repo, git, write, changes: createBoardChanges() };
}

test('board Git changes keep the staged index separate, use literal paths and retain both rename paths', async t => {
  const { repo, git, write, changes } = await fixture(t);
  await write('mixed.txt', 'base\n');
  await write('old [name].txt', 'rename me\n');
  await write('keep.txt', 'untouched\n');
  git('add', '--all');
  git('commit', '-qm', 'base');
  await write('mixed.txt', 'base\nstaged marker\n');
  git('add', '--', 'mixed.txt');
  await write('mixed.txt', 'base\nstaged marker\nworking marker\n');
  git('mv', '--', 'old [name].txt', 'new 名字.txt');
  await write('keep.txt', 'working file\n');
  await write('--new file.txt', 'added from worktree\n');

  const before = await readFile(path.join(repo, '.git', 'index'));
  const status = await changes.status(repo);
  assert.equal(status.branch, 'main');
  assert.equal(status.head, git('rev-parse', 'HEAD'));
  assert.equal(status.truncated, false);
  assert.deepEqual(new Map(status.files.map(row => [row.path, row])), new Map([
    ['mixed.txt', { path: 'mixed.txt', staged: 'M', unstaged: 'M', untracked: false, conflicted: false }],
    ['new 名字.txt', { path: 'new 名字.txt', previousPath: 'old [name].txt', staged: 'R', unstaged: '', untracked: false, conflicted: false }],
    ['keep.txt', { path: 'keep.txt', staged: '', unstaged: 'M', untracked: false, conflicted: false }],
    ['--new file.txt', { path: '--new file.txt', staged: '', unstaged: '', untracked: true, conflicted: false }],
  ]));
  const staged = await changes.diff(repo, 'mixed.txt', 'staged');
  assert.match(staged.patch, /^\+staged marker$/m);
  assert.doesNotMatch(staged.patch, /working marker/);
  assert.equal(staged.truncated, false);
  assert.match((await changes.diff(repo, 'mixed.txt', 'unstaged')).patch, /^\+working marker$/m);
  const renamed = (await changes.diff(repo, 'new 名字.txt', 'staged')).patch;
  assert.match(renamed, /similarity index 100%/);
  assert.match(renamed, /rename from old \[name\]\.txt/);
  assert.match(renamed, /rename to /);
  assert.match((await changes.diff(repo, '--new file.txt', 'unstaged')).patch, /^\+added from worktree$/m);
  assert.deepEqual(await readFile(path.join(repo, '.git', 'index')), before);
  await assert.rejects(changes.diff(repo, '../outside.txt', 'unstaged'), { code: 'AGENT_HUB_INVALID' });
  await assert.rejects(changes.diff(repo, 'old [name].txt', 'staged'), { code: 'AGENT_HUB_CONFLICT' });
  await assert.rejects(changes.diff(repo, 'keep.txt', 'staged'), { code: 'AGENT_HUB_CONFLICT' });
});

test('board Git changes handle unborn repositories, linked worktrees and merge conflicts', async t => {
  const { root, repo, git, write, changes } = await fixture(t);
  assert.deepEqual(await changes.status(repo), { branch: 'main', head: '', files: [], truncated: false });
  await write('conflict.txt', 'base\n');
  git('add', '--', 'conflict.txt');
  git('commit', '-qm', 'base');
  const worktree = path.join(root, 'checkout');
  git('worktree', 'add', '-q', '-b', 'linked', worktree);
  await writeFile(path.join(worktree, 'from-worktree.txt'), 'one\n');
  assert.equal((await changes.status(worktree)).branch, 'linked');
  assert.deepEqual((await changes.status(worktree)).files.map(row => row.path), ['from-worktree.txt']);
  assert.equal((await changes.status(repo)).files.length, 0);
  const subfolder = await mkdir(path.join(repo, 'subfolder'), { recursive: true });
  await assert.rejects(changes.status(subfolder), { code: 'AGENT_HUB_INVALID' });

  git('checkout', '-qb', 'other');
  await write('conflict.txt', 'other\n');
  git('commit', '-qam', 'other');
  git('checkout', '-q', 'main');
  await write('conflict.txt', 'main\n');
  git('commit', '-qam', 'main');
  const merge = spawnSync('git', ['merge', 'other'], { cwd: repo, windowsHide: true });
  assert.equal(merge.status, 1);
  assert.deepEqual((await changes.status(repo)).files, [
    { path: 'conflict.txt', staged: 'U', unstaged: 'U', untracked: false, conflicted: true },
  ]);
  assert.match((await changes.diff(repo, 'conflict.txt', 'unstaged')).patch, /<<<<<<< HEAD/);
});

test('board Git changes cap patch output and suppress configured external helpers', async t => {
  const { root, repo, git, write, changes } = await fixture(t);
  await write('filtered.txt', 'before\n');
  await write('.gitattributes', 'filtered.txt filter=board-test diff=board-test\n');
  git('add', '--all');
  git('commit', '-qm', 'base');
  const marker = path.join(root, 'external-helper-called').replaceAll('\\', '/');
  const helper = 'echo ran > "' + marker + '"';
  git('config', 'filter.board-test.clean', helper);
  git('config', 'filter.board-test.required', 'true');
  git('config', 'diff.board-test.command', helper);
  await write('filtered.txt', 'after\n');
  await write('large.txt', ('大段补丁文本abcdefghijklmnopqrstuv\n').repeat(10000));
  assert.match((await changes.diff(repo, 'filtered.txt', 'unstaged')).patch, /^\+after$/m);
  await assert.rejects(access(marker));
  const large = await changes.diff(repo, 'large.txt', 'unstaged');
  assert.equal(large.truncated, true);
  assert.ok(Buffer.byteLength(large.patch) <= 256 * 1024);
  assert.match(large.patch, /^\+大段补丁文本/m);
  assert.doesNotMatch(large.patch, /\uFFFD/);
});

test('board Git changes keep submodule commit changes within the parent repository scope', async t => {
  const { root, repo, git, changes } = await fixture(t);
  const child = path.join(root, 'child');
  await mkdir(child);
  const childGit = (folder, ...args) => execFileSync('git', ['-c', 'user.name=Board fixture',
    '-c', 'user.email=board@example.invalid', '-c', 'core.autocrlf=false', ...args], { cwd: folder, windowsHide: true, encoding: 'utf8' }).trim();
  childGit(child, 'init', '--initial-branch=main', '-q');
  await writeFile(path.join(child, 'tracked.txt'), 'one\n');
  childGit(child, 'add', '--all');
  childGit(child, 'commit', '-qm', 'base');
  git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', '--', child.split(path.sep).join('/'), 'module');
  git('commit', '-qm', 'module');

  const checkout = path.join(repo, 'module');
  await writeFile(path.join(checkout, 'tracked.txt'), 'two\n');
  assert.deepEqual((await changes.status(repo)).files, []);
  childGit(checkout, 'add', '--all');
  childGit(checkout, 'commit', '-qm', 'change');
  assert.deepEqual((await changes.status(repo)).files, [
    { path: 'module', staged: '', unstaged: 'M', untracked: false, conflicted: false },
  ]);
  const patch = await changes.diff(repo, 'module', 'unstaged');
  assert.match(patch.patch, /^\+Subproject commit [a-f0-9]+$/m);
  assert.doesNotMatch(patch.patch, /^\+two$/m);
});

test('board Git writes stage and unstage selected files and commit only the Git index', async t => {
  const { repo, git, write, changes } = await fixture(t);
  await write('mixed.txt', 'base\n');
  await write('old [name].txt', 'rename me\n');
  git('add', '--all');
  git('commit', '-qm', 'base');
  const expected = { expectedHead: git('rev-parse', 'HEAD'), expectedBranch: 'main' };
  await write('mixed.txt', 'staged layer\n');
  await write('--new [file].txt', 'literal path\n');
  git('mv', '--', 'old [name].txt', 'new 名字.txt');
  let callbacks = 0;
  const assertCheckout = () => { callbacks++; };

  await assert.rejects(changes.stage(repo, { ...expected, staged: true, paths: ['../outside'] }), { code: 'AGENT_HUB_INVALID' });
  await assert.rejects(changes.stage(repo, { ...expected, staged: true, paths: ['mixed.txt', 'missing.txt'] }), { code: 'AGENT_HUB_CONFLICT' });
  await assert.rejects(changes.stage(repo, { ...expected, expectedBranch: 'older', staged: true, all: true }), { code: 'AGENT_HUB_CONFLICT' });
  assert.match(git('diff', '--cached', '--name-status'), /^R100\told \[name\]\.txt\t/m);

  const unstaged = await changes.stage(repo, { ...expected, paths: ['new 名字.txt'], staged: false, assertCheckout });
  assert.equal(git('diff', '--cached', '--name-only'), '');
  assert.equal(unstaged.changes.files.find(item => item.path === 'old [name].txt').unstaged, 'D');
  assert.equal(unstaged.changes.files.find(item => item.path === 'new 名字.txt').untracked, true);
  assert.equal(await readFile(path.join(repo, 'new 名字.txt'), 'utf8'), 'rename me\n');

  const all = await changes.stage(repo, { ...expected, all: true, staged: true, assertCheckout });
  assert.equal(all.changes.files.find(item => item.path === '--new [file].txt').staged, 'A');
  await changes.stage(repo, { ...expected, all: true, staged: false, assertCheckout });
  assert.equal(git('diff', '--cached', '--name-only'), '');
  await changes.stage(repo, { ...expected, staged: true, paths: ['mixed.txt', '--new [file].txt'], assertCheckout });
  await write('mixed.txt', 'worktree layer\n');
  const committed = await changes.commit(repo, { ...expected, message: 'snapshot\n\nsecond line', assertCheckout });
  assert.notEqual(committed.head, expected.expectedHead);
  assert.equal(committed.head, committed.changes.head);
  assert.equal(git('show', 'HEAD:mixed.txt'), 'staged layer');
  assert.equal(git('show', 'HEAD:--new [file].txt'), 'literal path');
  assert.equal(git('log', '-1', '--format=%B'), 'snapshot\n\nsecond line');
  assert.equal(committed.changes.files.find(item => item.path === 'mixed.txt').unstaged, 'M');
  assert.equal(git('remote'), '');
  assert.equal(callbacks, 5);
  await assert.rejects(changes.commit(repo, { ...expected, message: 'do not repeat' }), { code: 'AGENT_HUB_CONFLICT' });
});

test('board Git writes support an unborn branch and serialize writes to the same checkout', async t => {
  const { repo, git, write, changes } = await fixture(t);
  await write('first.txt', 'first index content\n');
  const expected = { expectedHead: '', expectedBranch: 'main' };
  const entering = Promise.withResolvers();
  const release = Promise.withResolvers();
  const first = changes.stage(repo, { ...expected, staged: true, paths: ['first.txt'], assertCheckout() {
    entering.resolve();
    return release.promise;
  } });
  try {
    await entering.promise;
    await assert.rejects(changes.stage(repo, { ...expected, staged: true, paths: ['first.txt'] }), { code: 'AGENT_HUB_CONFLICT' });
  } finally {
    release.resolve();
  }
  await first;
  await write('first.txt', 'new unstaged content\n');
  const unstaged = await changes.stage(repo, { ...expected, staged: false, paths: ['first.txt'] });
  assert.equal(unstaged.changes.files[0].untracked, true);
  assert.equal(await readFile(path.join(repo, 'first.txt'), 'utf8'), 'new unstaged content\n');
  await assert.rejects(changes.commit(repo, { ...expected, message: 'empty index' }), { code: 'AGENT_HUB_INVALID' });
  await changes.stage(repo, { ...expected, staged: true, paths: ['first.txt'] });
  const committed = await changes.commit(repo, { ...expected, message: 'first commit' });
  assert.equal(git('rev-parse', 'HEAD'), committed.head);
  assert.deepEqual(committed.changes.files, []);
  assert.equal(git('show', 'HEAD:first.txt'), 'new unstaged content');
});
