import test from 'node:test';
import assert from 'node:assert/strict';
import { createTaskLimits } from '../src/task-limits.js';

function fixture(t) {
  const id = 'conversation';
  const workspace = { archivedSessionIds: [] };
  let rows = [];
  const log = [];
  const agent = {
    status: 'idle', options: { provider: 'agent-hub:codex', model: 'test-model' },
    session: { id, header: {}, snapshotEvents: (seq) => log.filter((entry) => entry.seq >= seq) },
  };
  const connections = { list: () => ({ connections: [] }), find: () => null, contextEpoch: () => null };
  const manager = createTaskLimits({
    ctx: { get: (name) => ({ agents: { get: () => agent }, workspaceRegistry: workspace })[name] },
    store: { getSection: () => structuredClone(rows), setSection: (_section, value) => { rows = structuredClone(value); } },
    connections,
  });
  t.after(() => manager.dispose());
  const record = (until) => {
    manager.record(id, 'codex', 'test-model', null, null, until, 10);
    return manager.get(id);
  };
  return { id, agent, log, manager, record, workspace, stored: () => structuredClone(rows) };
}

test('a past limit action cannot clear a newer failure in the same conversation', async (t) => {
  const { manager, id, record } = fixture(t);
  const previous = record(null);
  const current = record(null);
  await assert.rejects(manager.act(id, { id: previous.id, action: 'dismiss' }), { code: 'AGENT_HUB_CONFLICT' });
  assert.equal(manager.get(id).id, current.id);
  await assert.rejects(manager.act(id, { id: current.id, action: 'schedule', enabled: true }), { code: 'AGENT_HUB_INVALID' });
  assert.equal(await manager.act(id, { id: current.id, action: 'dismiss' }), null);
  assert.equal(manager.get(id), null);
});

test('a scheduled limit is superseded by new user work, including work logged while offline', async (t) => {
  const { manager, id, record, log } = fixture(t);
  const current = record(Date.now() + 60_000);
  const scheduled = await manager.act(id, { id: current.id, action: 'schedule', enabled: true });
  assert.equal(scheduled.resumeAtReset, true);
  log.push({ seq: 9, type: 'user/message', data: { source: { kind: 'user' } } });
  assert.equal(manager.get(id).id, current.id);
  log.push({ seq: 11, type: 'user/message', data: { source: { kind: 'user' } } });
  assert.equal(manager.get(id), null);
});

test('an archived conversation keeps its scheduled recovery until restored', async (t) => {
  const { id, manager, record, workspace, agent } = fixture(t);
  let attempts = 0;
  agent.runMaintenance = () => { attempts += 1; };
  const limit = record(Date.now() + 40);
  await manager.act(id, { id: limit.id, action: 'schedule', enabled: true });
  workspace.archivedSessionIds.push(id);
  assert.equal(manager.get(id), null);
  await new Promise(resolve => setTimeout(resolve, 75));
  assert.equal(attempts, 0);
  await assert.rejects(manager.act(id, { id: limit.id, action: 'continue' }), { code: 'AGENT_HUB_CONFLICT' });
  workspace.archivedSessionIds.pop();
  const restored = manager.get(id);
  assert.equal(restored.id, limit.id);
  assert.equal(restored.resumeAtReset, true);
});

test('callbacks from a disposed manager cannot clear or replace the recovery saved for restart', async (t) => {
  const { manager, id, record, stored } = fixture(t);
  const original = record(Date.now() + 60_000);
  await manager.act(id, { id: original.id, action: 'schedule', enabled: true });
  const scheduled = stored();
  manager.dispose();
  manager.event({ id }, { seq: 12, type: 'user/message', data: { source: { kind: 'user' } } });
  manager.record(id, 'codex', 'another-model', null, null, null, 13);
  await assert.rejects(manager.act(id, { id: original.id, action: 'dismiss' }), { code: 'AGENT_HUB_CONFLICT' });
  assert.deepEqual(stored(), scheduled);
});

test('unloading while maintenance waits preserves the intent without submitting the continuation', async (t) => {
  const { manager, id, agent, record, stored } = fixture(t);
  const limit = record(null);
  const ready = Promise.withResolvers();
  const release = Promise.withResolvers();
  let sends = 0;
  agent.followup = () => { sends += 1; };
  agent.runMaintenance = async (run) => {
    ready.resolve();
    await release.promise;
    return run();
  };
  const request = manager.act(id, { id: limit.id, action: 'continue' });
  await ready.promise;
  const beforeUnload = stored();
  assert.equal(beforeUnload[0].pending.text, 'Continue where you left off.');
  manager.dispose();
  release.resolve();
  await assert.rejects(request, { code: 'AGENT_HUB_CONFLICT' });
  assert.deepEqual(stored(), beforeUnload);
  assert.equal(sends, 0);
});
