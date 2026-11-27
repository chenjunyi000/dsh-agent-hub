import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { createCodexMetadata } from '../src/codex-metadata.js';

const section = 'codexThreadMetadata';
const sessionId = 'session-metadata-test';
const threadId = '01aa0000-0000-7000-9000-0123456789ab';
const key = 'a'.repeat(64);
const cwd = path.resolve('metadata project');
const connection = { id: 'named Codex', env: { CODEX_HOME: path.resolve('metadata home') } };
const commit = archivedSessionIds => ({ domain: 'workspace', table: '', operation: 'put', value: { archivedSessionIds } });
const titleEvent = (title, kind = 'user') => ({ type: 'session/title', data: { title, source: { kind } } });

function fixture(t, { rows = [] } = {}) {
  const services = [];
  const calls = [];
  const lookups = [];
  const errors = [];
  let saved = structuredClone(rows);
  const store = {
    getSection(name) {
      assert.equal(name, section);
      return structuredClone(saved);
    },
    setSection(name, value) {
      assert.equal(name, section);
      saved = structuredClone(value);
    },
  };
  const session = { id: sessionId, header: { cwd } };
  const current = { bound: { key, threadId, connection }, busy: false, live: null };
  const models = {
    renameSavedCodexThread(id, title, options) {
      calls.push({ operation: 'rename', id, title, ...options });
      return { ok: true };
    },
    setSavedCodexArchive(id, archived, options) {
      calls.push({ operation: 'archive', id, archived, ...options });
      return { ok: true };
    },
  };
  const query = {
    async readTitleSnapshot(id, signal) {
      assert.equal(id, sessionId);
      assert.ok(signal instanceof AbortSignal);
      lookups.push(id);
      return { session: { cwd } };
    },
  };
  const create = () => {
    const service = createCodexMetadata({
      ctx: { get: name => ({ sessions: { get: () => current.live }, sessionQuery: query }[name]) },
      store, models, target: id => {
        if (current.launchError) throw current.launchError;
        return id === sessionId ? current.bound : null;
      },
      busy: (_id, resuming) => current.busy && !resuming,
      onError: error => errors.push(error), retryMs: 60_000,
    });
    services.push(service);
    return service;
  };
  t.after(() => services.forEach(service => service.dispose()));
  return { create, current, models, query, calls, lookups, errors, session, pending: () => structuredClone(saved) };
}

const sent = calls => calls.map(({ signal, ...call }) => {
  assert.ok(signal instanceof AbortSignal);
  return call;
});

test('Codex metadata follows user titles only and preserves whole UTF-8 characters in the native title', async t => {
  const { calls, create, lookups, pending, session } = fixture(t);
  const service = create();
  service.titleChanged(session, titleEvent('Automatic title', 'assistant'));
  service.titleChanged(session, titleEvent('Automatic title', 'model'));
  service.titleChanged(session, titleEvent('   '));
  service.titleChanged(session, titleEvent('Embedded\ncontrol'));
  service.titleChanged({ ...session, id: 'invalid id' }, titleEvent('Unrelated'));
  await service.drain();
  assert.deepEqual(pending(), []);
  assert.deepEqual(calls, []);

  service.titleChanged(session, titleEvent(` ${'题'.repeat(84)}补🙂尾 `));
  assert.equal(pending()[0].title, `${'题'.repeat(84)}补`);
  await service.drain();
  assert.deepEqual(sent(calls), [{ operation: 'rename', id: threadId, title: `${'题'.repeat(84)}补`, cwd, connection }]);
  assert.deepEqual(lookups, [], 'a committed title already includes its workspace');
  assert.deepEqual(pending(), []);
});

test('committed archive changes wait for a busy session and read the unloaded workspace on idle', async t => {
  const { calls, create, current, lookups, pending } = fixture(t);
  const service = create();
  service.start({ archivedSessionIds: [] });
  current.busy = true;
  service.workspaceChanged({ ...commit([sessionId]), operation: 'delete' });
  service.workspaceChanged({ ...commit([sessionId]), table: 'unrelated' });
  service.workspaceChanged({ ...commit([sessionId]), value: { archivedSessionIds: null } });
  assert.deepEqual(pending(), []);

  service.workspaceChanged(commit([sessionId, 'unbound-session']));
  assert.equal(pending()[0].archived, true);
  await service.drain();
  assert.deepEqual(calls, []);
  assert.deepEqual(lookups, []);
  current.busy = false;
  await service.drain();
  assert.deepEqual(lookups, [sessionId]);
  assert.deepEqual(sent(calls), [{ operation: 'archive', id: threadId, archived: true, cwd, connection }]);
  assert.deepEqual(pending(), []);

  service.workspaceChanged(commit([sessionId]));
  await service.drain();
  assert.equal(calls.length, 1, 'unrelated archive-list writes do not repeat native changes');
});

test('a missing named connection secret does not propagate into the host rename observer', async t => {
  const { calls, create, current, errors, pending, session } = fixture(t);
  const service = create();
  const unavailable = new Error('Saved connection value is missing');
  current.launchError = unavailable;
  assert.doesNotThrow(() => service.titleChanged(session, titleEvent('Saved host title')));
  await service.drain();
  assert.deepEqual(errors, [unavailable]);
  assert.deepEqual(pending(), []);
  assert.deepEqual(calls, []);
});

test('pending native metadata replays after restart against the latest durable host archive state', async t => {
  const { calls, create, current, lookups, pending, session } = fixture(t);
  const old = create();
  old.start({ archivedSessionIds: [] });
  current.busy = true;
  old.titleChanged(session, titleEvent('Saved human title'));
  old.workspaceChanged(commit([sessionId]));
  await old.drain();
  assert.equal(pending()[0].archived, true);
  assert.equal(pending()[0].title, 'Saved human title');
  assert.deepEqual(calls, []);
  old.dispose();

  const reopened = create();
  current.busy = false;
  reopened.start({ archivedSessionIds: [] });
  assert.equal(pending()[0].archived, false, 'host restoration leads the pending native archive transition');
  await reopened.drain();
  assert.deepEqual(sent(calls), [
    { operation: 'archive', id: threadId, archived: false, cwd, connection },
    { operation: 'rename', id: threadId, title: 'Saved human title', cwd, connection },
  ]);
  assert.deepEqual(lookups, []);
  assert.deepEqual(pending(), []);
});

test('stale native binding keys suppress replay before and after the workspace lookup', async t => {
  const { calls, create, current, lookups, pending, query } = fixture(t, {
    rows: [{ id: sessionId, key: 'b'.repeat(64), archived: true }],
  });
  const service = create();
  service.start({ archivedSessionIds: [sessionId] });
  await service.drain();
  assert.deepEqual(calls, []);
  assert.deepEqual(lookups, []);
  assert.deepEqual(pending(), []);

  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  query.readTitleSnapshot = async () => {
    entered.resolve();
    await release.promise;
    return { session: { cwd } };
  };
  service.workspaceChanged(commit([]));
  const operation = service.drain();
  await entered.promise;
  current.bound = { ...current.bound, key: 'c'.repeat(64), threadId: '01aa0001-0000-7000-9000-0123456789ab' };
  release.resolve();
  await operation;
  assert.deepEqual(calls, []);
  assert.deepEqual(pending(), []);
});

test('a Codex follow-up requires its host archive to be lifted and its native restoration to succeed', async t => {
  const { calls, create, current, errors, models, pending } = fixture(t);
  const service = create();
  service.start({ archivedSessionIds: [] });
  current.busy = true;
  service.workspaceChanged(commit([sessionId]));
  assert.match(await service.beforeResume(sessionId), /已归档/);
  assert.deepEqual(calls, []);

  service.workspaceChanged(commit([]));
  const restore = models.setSavedCodexArchive;
  models.setSavedCodexArchive = (...args) => {
    restore(...args);
    return { ok: false, error: 'Synthetic temporary problem' };
  };
  assert.match(await service.beforeResume(sessionId), /尚未恢复/);
  assert.equal(pending()[0].archived, false);
  models.setSavedCodexArchive = restore;
  assert.equal(await service.beforeResume(sessionId), null);
  assert.deepEqual(sent(calls), [false, false].map(archived => ({ operation: 'archive', id: threadId, archived, cwd, connection })));
  assert.deepEqual(errors, []);
  assert.deepEqual(pending(), []);
});

test('an older in-flight native title acknowledgement preserves the newer pending title', async t => {
  const { calls, create, models, pending, session } = fixture(t);
  const service = create();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const rename = models.renameSavedCodexThread;
  models.renameSavedCodexThread = async (...args) => {
    if (args[1] !== 'First human title') return rename(...args);
    rename(...args);
    entered.resolve();
    return release.promise;
  };
  service.titleChanged(session, titleEvent('First human title'));
  const initial = service.drain();
  await entered.promise;
  service.titleChanged(session, titleEvent('Latest title'));
  await service.drain();
  assert.deepEqual(calls.map(call => call.title), ['First human title']);
  release.resolve({ ok: true });
  await initial;
  assert.equal(pending()[0].title, 'Latest title');
  await service.drain();
  assert.deepEqual(calls.map(call => call.title), ['First human title', 'Latest title']);
  assert.deepEqual(pending(), []);
});

test('restoring during native archive waits for the old operation before unarchiving and allowing a follow-up', async t => {
  const { calls, create, models, pending } = fixture(t);
  const service = create();
  service.start({ archivedSessionIds: [] });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const updateArchive = models.setSavedCodexArchive;
  models.setSavedCodexArchive = async (...args) => {
    if (!args[1]) return updateArchive(...args);
    updateArchive(...args);
    entered.resolve();
    return release.promise;
  };
  service.workspaceChanged(commit([sessionId]));
  const archiving = service.drain();
  await entered.promise;
  service.workspaceChanged(commit([]));
  const continuation = service.beforeResume(sessionId);
  await Promise.resolve();
  assert.deepEqual(calls.map(call => call.archived), [true]);
  release.resolve({ ok: true });
  await archiving;
  assert.equal(await continuation, null);
  assert.deepEqual(calls.map(call => call.archived), [true, false]);
  assert.deepEqual(pending(), []);
});
