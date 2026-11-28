import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { searchTaskFiles } from '../src/task-file-search.js';

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-board-file-search-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return {
    root,
    async add(file, data = 'Contents must never appear in search results.') {
      const dest = path.join(root, ...file.split('/'));
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, data);
    },
    find: (query, options) => searchTaskFiles(root, query, options),
  };
}

test('board file search ranks literal names and paths and returns folders only for typed queries', async t => {
  const f = await fixture(t);
  await f.add('z/main.rs');
  await f.add('a/main.rs.bak');
  await f.add('main.rs/other.txt');
  await f.add("src/components/Author's notes.md");
  assert.deepEqual(await f.find('MAIN.RS', { limit: 3 }), [
    { name: 'main.rs', path: 'z/main.rs', isDir: false },
    { name: 'main.rs', path: 'main.rs', isDir: true },
    { name: 'main.rs.bak', path: 'a/main.rs.bak', isDir: false },
  ]);
  assert.deepEqual(await f.find('./src/components/'), [
    { name: "Author's notes.md", path: "src/components/Author's notes.md", isDir: false },
    { name: 'components', path: 'src/components', isDir: true },
  ]);
  assert.equal((await f.find('', { limit: 2 })).length, 2);
  assert.ok((await f.find('')).every(entry => !entry.isDir));
  assert.deepEqual(await f.find('', { limit: 0 }), []);
  for (const invalid of ['界'.repeat(171), 'a\0b']) await assert.rejects(f.find(invalid), /at most 512 bytes/);
  assert.deepEqual(await f.find('../../outside'), []);
});

test('board file search respects nested local ignores and standard Git ignores without hiding ordinary dotfiles', async t => {
  const f = await fixture(t);
  await f.add('.gitignore', 'ignored/\n*.log\n!keep.log\n/private.txt\n**/generated/*.txt\n');
  await f.add('src/.gitignore', 'private.ts\n');
  await f.add('ignored/secret.ts');
  await f.add('error.log');
  await f.add('keep.log');
  await f.add('private.txt');
  await f.add('src/private.txt');
  await f.add('src/private.ts');
  await f.add('a/b/generated/report.txt');
  await f.add('dist/build.js');
  await f.add('.env.example');
  await f.add('.github/workflows/build.yml');
  const paths = async () => (await f.find('')).map(entry => entry.path);
  assert.deepEqual(await paths(), ['.env.example', '.github/workflows/build.yml', '.gitignore', 'keep.log', 'src/.gitignore', 'src/private.txt']);

  const gitRoot = await fixture(t);
  execFileSync('git', ['init', '-q'], { cwd: gitRoot.root, windowsHide: true });
  await gitRoot.add('.git/info/exclude', 'secrets/\n');
  await gitRoot.add('secrets/private.txt');
  await gitRoot.add('visible.txt');
  assert.deepEqual((await gitRoot.find('')).map(entry => entry.path), ['visible.txt']);

  const checkout = await fixture(t);
  const git = args => execFileSync('git', args, { cwd: gitRoot.root, windowsHide: true });
  git(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false',
    '-c', `core.hooksPath=${path.join(gitRoot.root, '.git', 'no-test-hooks')}`, 'commit', '--allow-empty', '-qm', 'Initial']);
  git(['worktree', 'add', '-qb', 'mention-checkout', checkout.root]);
  await checkout.add('secrets/linked-private.txt');
  await checkout.add('linked-visible.txt');
  assert.deepEqual((await checkout.find('')).map(entry => entry.path), ['linked-visible.txt']);
});

test('board file search retries Git ignore timeouts and hides results when checks keep timing out', async t => {
  const recovering = await fixture(t);
  const stalled = await fixture(t);
  for (const f of [recovering, stalled]) {
    execFileSync('git', ['init', '-q'], { cwd: f.root, windowsHide: true });
    await f.add('.git/info/exclude', 'secrets/\n');
    await f.add('secrets/private.txt');
    await f.add('visible.txt');
  }

  const execFile = childProcess.execFile;
  let calls = 0;
  const mocked = t.mock.method(childProcess, 'execFile', (file, args, options, callback) => {
    if (++calls === 2) return execFile(file, args, options, callback);
    const error = Object.assign(new Error('Git timed out'), { killed: true, signal: 'SIGTERM', code: null });
    queueMicrotask(() => callback(error, ''));
    return {};
  });
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });

  assert.deepEqual((await recovering.find('')).map(entry => entry.path), ['visible.txt']);
  assert.deepEqual(await stalled.find(''), []);
  assert.equal(calls, 4);
});

test('board file search completes a small checkout even when the scan is delayed', async t => {
  const f = await fixture(t);
  await f.add('.gitignore', '*.log\n!keep.log\n');
  await f.add('error.log');
  await f.add('keep.log');
  await f.add('src/main.rs');
  const started = Date.now();
  const clock = t.mock.method(Date, 'now', () => started + 1000);
  clock.mock.mockImplementationOnce(() => started);
  assert.deepEqual((await f.find('')).map(entry => entry.path), ['.gitignore', 'keep.log', 'src/main.rs']);
});

test('board file search skips links and rejects deleted or replaced cached paths', async t => {
  const f = await fixture(t);
  const outside = await fixture(t);
  await outside.add('secret.txt');
  await f.add('src/secret.txt');
  await symlink(outside.root, path.join(f.root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual((await f.find('secret')).map(entry => entry.path), ['src/secret.txt']);
  await rename(path.join(f.root, 'src'), path.join(f.root, 'renamed'));
  await symlink(outside.root, path.join(f.root, 'src'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(await f.find('secret'), []);
  await assert.rejects(searchTaskFiles(path.join(f.root, 'escape'), 'secret'), /Project folder is unavailable/);
});
