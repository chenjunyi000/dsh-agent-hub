import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { renameSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTurnChanges } from '../src/turn-changes.js';

async function fixture(t) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'turn-changes-'));
  const cwd = path.join(tmp, 'checkout'), directory = path.join(tmp, 'records');
  await fs.mkdir(cwd);
  const store = createTurnChanges({ directory });
  t.after(async () => { await store.close(); await fs.rm(tmp, { recursive: true, force: true }); });
  const write = (name, bytes) => fs.writeFile(path.join(cwd, name), bytes);
  const turn = (sessionId, index = 1) => ({ sessionId, turn: index, cwd });
  const edit = async (identity, name, after) => {
    const batch = { ...identity, paths: [name] };
    const captureId = await store.begin(batch);
    await write(name, after);
    await store.complete({ ...batch, captureId });
  };
  return { store, cwd, directory, write, turn, edit };
}

test('tracks only completed declared files, preserves dirty baselines and serves immutable saved patches', async (t) => {
  const { store, directory, write, turn } = await fixture(t);
  const identity = turn('session');
  await write('feature.ts', 'existing working edit\nold\n');
  await write('unrelated.txt', 'old');
  const captureId = await store.begin({ ...identity, paths: ['feature.ts', 'unrelated.txt'] });
  await write('feature.ts', 'existing working edit\nnew\n');
  await write('unrelated.txt', 'external');
  await assert.rejects(store.complete({ ...turn('other'), captureId, paths: ['feature.ts'] }), /Unknown capture/);
  await assert.rejects(store.complete({ ...identity, captureId, paths: ['extra'] }), /outside/);
  await store.complete({ ...identity, captureId, paths: ['feature.ts'] });
  await write('feature.ts', 'later external edit');
  const result = await store.finish(identity);
  assert.equal(result.attributed, true);
  assert.deepEqual(result.files.map((f) => [f.path, f.status, f.additions, f.deletions]), [['feature.ts','modified',1,1]]);
  assert.deepEqual(await store.finish(identity), result);
  const reopened = createTurnChanges({ directory });
  try {
    assert.deepEqual(await reopened.list(identity), [result]);
    const request = { sessionId: 'session', id: result.id, path: 'feature.ts' };
    const saved = await reopened.detail(request);
    assert.match(saved.patch, /^diff --git a\/feature\.ts b\/feature\.ts\n--- a\/feature\.ts\n/);
    assert.match(saved.patch, / existing working edit\n-old\n\+new\n/);
    assert.doesNotMatch(saved.patch, /later external/);
    assert.equal(await reopened.detail({ ...request, sessionId: 'another' }), null);
    assert.equal(await reopened.detail({ ...request, path: 'unrelated.txt' }), null);
  } finally { await reopened.close(); }
});

test('overlapping open captures, incomplete writes and external gaps are excluded', async (t) => {
  const { store, write, turn, edit } = await fixture(t);
  const first = turn('a'), second = turn('b');
  const start = (id) => store.begin({ ...id, paths: ['shared'] });
  const finish = (id, captureId) => store.complete({ ...id, captureId, paths: ['shared'] });
  const [a, b] = await Promise.all([start(first), start(second)]);
  await write('shared', 'uncertain');
  await Promise.all([finish(first,a), finish(second,b)]);
  await edit(first, 'separate', 'mine');
  await edit(first, 'gap', 'first edit');
  await write('gap', 'outside change');
  await edit(first, 'gap', 'second edit');
  await store.begin({ ...first, paths: ['unconfirmed'] });
  await write('unconfirmed', 'not finished');
  const summary = await store.finish(first);
  assert.deepEqual(summary.files.map((f) => f.path), ['separate']);
  assert.ok(summary.concurrent && summary.truncated);
  const omitted = await store.finish(second);
  assert.deepEqual(omitted.files, []);
  assert.ok(omitted.concurrent && omitted.truncated);
});

test('reports addition, exact rename, deletion, binary and oversized changes without reading unsafe paths', async (t) => {
  const { store, cwd, write, turn } = await fixture(t);
  const id = turn('r');
  await write('old name', 'move me\n');
  await write('gone', 'delete me\n');
  for (const p of ['../secret', '.git/config', 'C:\\windows', 'base:stream', 'a/../../outside']) {
    await assert.rejects(store.begin({ ...id, paths: [p] }), /relative/);
  }
  const elsewhere = path.join(cwd, '..', 'outside');
  await fs.mkdir(elsewhere);
  await fs.writeFile(path.join(elsewhere, 'private'), 'external');
  await fs.symlink(elsewhere, path.join(cwd, 'alias'), 'junction');
  await assert.rejects(store.begin({ ...id, paths: ['alias/private'] }), /safely capture/);
  const names = ['old name','new name','gone','binary','huge','text'];
  const captureId = await store.begin({ ...id, paths: names });
  await fs.rename(path.join(cwd, 'old name'), path.join(cwd, 'new name'));
  await fs.unlink(path.join(cwd, 'gone'));
  await write('binary', Buffer.from([0,2,1]));
  await write('huge', Buffer.alloc(1024*1024+1));
  await write('text', 'abc');
  await fs.writeFile(path.join(elsewhere, 'private'), 'someone else');
  await store.complete({ ...id, captureId, paths: names });
  const summary = await store.finish(id);
  const files = new Map(summary.files.map((f) => [f.path,f]));
  assert.equal(files.get('new name').status, 'renamed');
  assert.equal(files.get('new name').oldPath, 'old name');
  assert.equal(files.get('gone').status, 'deleted');
  assert.equal(files.get('binary').binary, true);
  assert.equal(files.get('binary').additions, null);
  assert.equal(files.get('huge').truncated, true);
  assert.ok(!files.has('alias/private'));
  assert.equal(files.get('text').status, 'added');
  assert.match((await store.detail({ ...id, id: summary.id, path: 'text' })).patch, /No newline at end of file/);
});

test('late settled workers extend only their parent turn; old detail survives and retries do not double-count', async (t) => {
  const { store, turn, edit } = await fixture(t);
  const parent = turn('parent');
  await edit(parent,'lead.txt','lead\n');
  const first = await store.finish(parent);
  await edit(turn('w1'),'worker.txt','one\n');
  const worker = await store.finish(turn('w1'));
  const withWorker = (identity, status) => ({ ...identity, workers: [{ sessionId: 'w1', status }] });
  assert.deepEqual(await store.finish(withWorker(parent,'running')), first);
  const combined = await store.finish(withWorker(parent,'failed'));
  assert.notEqual(combined.id, first.id);
  assert.deepEqual(combined.teamSources, [worker.id]);
  assert.equal(combined.additions, 2);
  assert.deepEqual(await store.list(parent), [combined]);
  assert.deepEqual(await store.finish(withWorker(parent,'completed')), combined);
  assert.equal(await store.finish(withWorker(turn('parent',2),'stopped')), null);
  assert.equal(await store.detail({ ...parent, id: first.id, path:'worker.txt' }), null);
  assert.match((await store.detail({ ...parent, id: combined.id, path:'worker.txt' })).patch,/\+one/);
  const grandparent = await store.finish({ ...turn('grandparent'), workers: [{sessionId:'parent',status:'stopped'}] });
  assert.equal(grandparent.additions, 2);
  assert.deepEqual(new Set(grandparent.teamSources), new Set([first.id, worker.id]));
});

test('a previously empty parent turn accepts a later worker and same-path patches retain both batches', async (t) => {
  const { store, turn, edit } = await fixture(t);
  const parent = turn('parent');
  assert.equal(await store.finish(parent), null);
  const workers = [];
  for (const [id,line] of [['w1','one'],['w2','two']]) {
    await edit(turn(id),'work',line+'\n');
    await store.finish(turn(id));
    workers.push({ sessionId:id, workerId:id, name:'Worker '+id, status:'completed' });
  }
  const result = await store.finish({ ...parent, workers });
  assert.deepEqual([result.files.length,result.additions,result.deletions], [1,2,1]);
  const detail = await store.detail({ ...parent,id:result.id,path:'work' });
  assert.equal(detail.patch.match(/diff --git/g).length,2);
  assert.deepEqual(result.files[0].authors, [
    { sessionId:'w1', workerId:'w1', name:'Worker w1' },
    { sessionId:'w2', workerId:'w2', name:'Worker w2' },
  ]);
});

test('large text has bounded patch output and a rejected pre-write baseline can be retried safely', async (t) => {
  const { store, cwd, write, turn, edit } = await fixture(t);
  const identity = turn('retry');
  await fs.mkdir(path.join(cwd, 'mistaken-directory'));
  const batch = { ...identity, paths: ['mistaken-directory'] };
  await assert.rejects(store.begin(batch), /baseline/);
  await fs.rmdir(path.join(cwd, 'mistaken-directory'));
  await edit(identity, 'mistaken-directory', 'retry succeeded\n');
  await write('large.txt', 'before\n');
  await edit(identity, 'large.txt', 'a'.repeat(300_000) + '\n');
  const summary = await store.finish(identity);
  assert.equal(summary.files.length, 2);
  const saved = await store.detail({ ...identity, id:summary.id, path:'large.txt' });
  assert.equal(saved.truncated, true);
  assert.ok(Buffer.byteLength(saved.patch) <= 256 * 1024);
  const retry = await store.detail({ ...identity, id:summary.id, path:'mistaken-directory' });
  assert.match(retry.patch, /\+retry succeeded/);
});


test('empty turns, unchanged captures and reads leave no database on disk', async (t) => {
  const { store, directory, turn, edit, write } = await fixture(t);
  const filename = path.join(directory, 'turn-changes.sqlite');
  assert.deepEqual(await store.list(turn('no-history')), []);
  assert.equal(await store.detail({ sessionId: 'no-history', id: 'absent', path: 'file' }), null);
  assert.equal(await store.finish(turn('quiet')), null);
  await write('unchanged', 'same bytes');
  await edit(turn('no-op'), 'unchanged', 'same bytes');
  assert.equal(await store.finish(turn('no-op')), null);
  await assert.rejects(fs.access(filename), { code: 'ENOENT' });
});

test('synchronous disposal releases SQLite immediately and queued calls cannot reopen it', async (t) => {
  const { store, directory, turn, edit } = await fixture(t);
  const identity = turn('has-changes');
  await edit(identity, 'written', 'new');
  await store.finish(identity);
  const pending = store.list(identity);
  const done = store.close();
  const filename = path.join(directory, 'turn-changes.sqlite');
  // Rename before yielding even a single microtask: an open SQLite handle on
  // Windows prevents this just as it prevents a synchronous profile cleanup.
  renameSync(filename, path.join(directory, 'closed.sqlite'));
  await assert.rejects(pending, /store is closed/);
  await done;
  await store.close();
  await assert.rejects(store.finish(turn('after-disposal')), /store is closed/);
  await assert.rejects(fs.access(filename), { code: 'ENOENT' });
});
