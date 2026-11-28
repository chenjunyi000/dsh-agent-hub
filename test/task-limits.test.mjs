import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { createConnectionPool } from '../src/connection-pool.js';
import { createTaskLimits } from '../src/task-limits.js';

function fixture(t, { isSelectingModel, connectionPool, onError } = {}) {
  const id = 'conversation';
  const workspace = { archivedSessionIds: [] };
  let rows = [];
  const log = [];
  const agent = {
    status: 'idle', options: { provider: 'agent-hub:codex', model: 'test-model' },
    session: { id, header: {}, snapshotEvents: (seq) => log.filter((entry) => entry.seq >= seq) },
  };
  const connections = { list: () => ({ connections: [] }), find: () => null, contextEpoch: () => null };
  function start() {
    const manager = createTaskLimits({
      ctx: { get: (name) => ({ agents: { get: () => agent }, workspaceRegistry: workspace })[name] },
      store: { getSection: () => structuredClone(rows), setSection: (_section, value) => { rows = structuredClone(value); } },
      connections, connectionPool, isSelectingModel, onError,
    });
    t.after(() => manager.dispose());
    return manager;
  }
  const manager = start();
  const record = (until, limitKind) => {
    const current = connections.find();
    manager.record(id, 'codex', 'test-model', current?.id ?? null, connections.contextEpoch(), until, 10,
      current?.revision ?? null, limitKind);
    return manager.get(id);
  };
  return { id, agent, log, manager, record, workspace, connections, start, stored: () => structuredClone(rows),
    restore: (value) => { rows = structuredClone(value); } };
}

function workspaceFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-task-limits-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const errors = [];
  const harness = fixture(t, {
    connectionPool: { workspaceCreditAlternatives: (...args) => pool.workspaceCreditAlternatives(...args) },
    onError: (error) => errors.push(error),
  });
  const { agent, connections } = harness;
  const rows = [];
  const assignments = [];
  let selected = null;
  let epoch = 0;
  function add(id, workspace, env = {}) {
    const configDir = path.join(root, id);
    fs.mkdirSync(configDir);
    if (workspace) fs.writeFileSync(path.join(configDir, 'auth.json'), JSON.stringify({
      auth_mode: 'chatgpt', tokens: { account_id: workspace, access_token: 'synthetic' },
    }));
    const row = { id, name: id, provider: 'codex', configDir, env, secretEnv: [], revision: 1 };
    if (id !== 'default') rows.push(row);
    return row;
  }
  const defaultHome = add('default', 'source').configDir;
  connections.list = () => ({ connections: rows });
  connections.find = () => rows.find(({ id }) => id === selected) ?? null;
  connections.contextEpoch = () => epoch;
  connections.launch = () => {};
  connections.assign = (_id, target) => {
    assignments.push(target);
    selected = target;
    epoch += 1;
  };
  const pool = createConnectionPool({ connections, environmentFor: () => ({ CODEX_HOME: defaultHome }) });
  const delivered = [];
  agent.inbox = { nextTurn: [], remove(id) { this.nextTurn = this.nextTurn.filter((item) => item.id !== id); } };
  agent.followup = (message) => {
    delivered.push(message);
    agent.inbox.nextTurn.push(message);
  };
  agent.runMaintenance = async (run) => run();
  return { ...harness, add, assignments, delivered, errors };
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

test('a failed model selection can leave durable intermediate events while the same recovery remains scheduled', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  let selecting = false;
  const { id, agent, manager, record, log, stored } = fixture(t, { isSelectingModel: () => selecting });
  const original = record(Date.now() + 60_000);
  await manager.act(id, { id: original.id, action: 'schedule', enabled: true });
  const scheduled = stored();
  const previous = agent.options;

  selecting = true;
  agent.options = { provider: 'agent-hub:pi', model: 'temporary' };
  log.push({ seq: 11, type: 'model/selection', data: agent.options });
  assert.equal(manager.get(id).busy, true);
  await assert.rejects(manager.act(id, { id: original.id, action: 'continue' }), /Wait for the current turn/);
  assert.deepEqual(stored(), scheduled);

  agent.options = previous;
  log.push({ seq: 12, type: 'model/selection', data: previous });
  selecting = false;
  assert.equal(manager.get(id).resumeAtReset, true);
  assert.deepEqual(stored(), scheduled);

  const delivered = [];
  agent.inbox = { nextTurn: [] };
  agent.runMaintenance = async run => run();
  agent.followup = message => {
    delivered.push(message);
    agent.inbox.nextTurn.push(message);
    manager.event(agent.session, { seq: 13, type: 'user/message', data: message });
  };
  t.mock.timers.tick(60_000);
  await Promise.resolve();
  assert.deepEqual(delivered.map(message => message.id), ['agent-hub-limit-' + original.id]);
  t.mock.timers.tick(60_000);
  assert.equal(delivered.length, 1);
  assert.equal(manager.get(id), null);
});

test('confirming a different connection for the same model keeps the reset time and uses the new connection', async (t) => {
  const { id, agent, manager, record, connections, stored } = fixture(t);
  const original = record(Date.now() + 60_000);
  await manager.act(id, { id: original.id, action: 'schedule', enabled: true });
  const scheduled = stored()[0];
  connections.find = () => ({ id: 'new', revision: 2 });
  connections.contextEpoch = () => 'new-epoch';
  manager.selectionCommitted(id, agent.options, null);
  assert.deepEqual(stored(), [{ ...scheduled, connectionId: 'new', revision: 2, epoch: 'new-epoch' }]);
  assert.equal(manager.get(id).limitedUntil, original.limitedUntil);
  assert.equal(manager.get(id).resumeAtReset, true);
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

test('workspace credits expose only safe named choices and ignore saved reset guesses', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const { manager, id, record, add, stored, restore, start, assignments, delivered } = workspaceFixture(t);
  add('same', 'source');
  add('loopback', 'other', { OPENAI_BASE_URL: 'http://127.0.0.1:1234/v1' });
  add('signed-out', null);
  const spare = add('spare', 'other');
  const view = record(Date.now() + 10, 'workspace-credits');
  assert.equal(view.limitKind, 'workspace-credits');
  assert.equal(view.limitedUntil, null);
  assert.deepEqual(view.alternatives, [{ id: spare.id, name: spare.name }]);
  assert.equal(stored()[0].limitKind, 'workspace-credits');
  assert.equal(stored()[0].limitedUntil, null);
  for (const target of ['same', 'loopback', 'signed-out', 'unregistered']) {
    await assert.rejects(manager.act(id, { id: view.id, action: 'switch', connectionId: target }),
      { code: 'AGENT_HUB_INVALID' });
  }
  await assert.rejects(manager.act(id, { id: view.id, action: 'schedule', enabled: true }), { code: 'AGENT_HUB_INVALID' });
  manager.dispose();
  restore([{ ...stored()[0], limitedUntil: Date.now() + 10, resumeAtReset: true }]);
  fs.rmSync(path.join(spare.configDir, 'auth.json'));
  const restarted = start();
  assert.equal(restarted.get(id).limitedUntil, null);
  assert.equal(restarted.get(id).resumeAtReset, false);
  assert.deepEqual(restarted.get(id).alternatives, []);
  t.mock.timers.tick(1_000);
  assert.deepEqual(assignments, []);
  assert.deepEqual(delivered, []);
  await restarted.act(id, { id: view.id, action: 'continue' });
  assert.deepEqual(delivered.map(({ id }) => id), ['agent-hub-limit-' + view.id]);
});

test('workspace switch revalidates a new selection before committing it', async (t) => {
  const { manager, id, agent, record, add, stored, assignments, delivered } = workspaceFixture(t);
  const spare = add('spare', 'other');
  const view = record(null, 'workspace-credits');
  agent.runMaintenance = async (run) => {
    assert.equal(stored()[0].pending.target, spare.id);
    fs.writeFileSync(path.join(spare.configDir, 'config.toml'), 'openai_base_url = "http://localhost:1234/v1"');
    return run();
  };
  await assert.rejects(manager.act(id, { id: view.id, action: 'switch', connectionId: spare.id }),
    { code: 'AGENT_HUB_CONFLICT' });
  assert.equal(stored()[0].pending, null);
  assert.deepEqual(manager.get(id).alternatives, []);
  assert.deepEqual(assignments, []);
  assert.deepEqual(delivered, []);
});

test('workspace pending switch rechecks eligibility on restart, including after assignment', async (t) => {
  for (const alreadyAssigned of [false, true]) {
    for (const signedOut of [false, true]) {
      await t.test(JSON.stringify({ alreadyAssigned, signedOut }), async (t) => {
        t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
        const { manager, id, agent, record, add, connections, start, assignments, delivered, errors } = workspaceFixture(t);
        const source = add('original', 'source');
        const spare = add('spare', 'other');
        connections.assign(id, source.id);
        const view = record(null, 'workspace-credits');
        agent.runMaintenance = async (run) => {
          if (alreadyAssigned) connections.assign(id, spare.id);
          manager.dispose();
          return run();
        };
        await assert.rejects(manager.act(id, { id: view.id, action: 'switch', connectionId: spare.id }),
          { code: 'AGENT_HUB_CONFLICT' });
        if (signedOut) fs.rmSync(path.join(spare.configDir, 'auth.json'));
        agent.runMaintenance = async (run) => run();
        const restarted = start();
        t.mock.timers.tick(0);
        await setImmediate();
        assert.deepEqual(assignments, alreadyAssigned || !signedOut ? [source.id, spare.id] : [source.id]);
        assert.deepEqual(delivered.map(({ id }) => id), signedOut ? [] : ['agent-hub-limit-' + view.id]);
        assert.deepEqual(errors.map(({ code }) => code), signedOut ? ['AGENT_HUB_CONFLICT'] : []);
        if (alreadyAssigned && signedOut) assert.equal(restarted.get(id), null);
      });
    }
  }
});

test('restart removes the queued workspace continuation if its committed target signed out', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const { manager, id, agent, record, add, connections, stored, start, assignments, delivered } = workspaceFixture(t);
  const source = add('original', 'source');
  const spare = add('spare', 'other');
  connections.assign(id, source.id);
  const view = record(null, 'workspace-credits');
  await manager.act(id, { id: view.id, action: 'switch', connectionId: spare.id });
  assert.equal(stored()[0].connectionId, source.id);
  assert.equal(stored()[0].pending.epoch, connections.contextEpoch());
  agent.inbox.nextTurn.push({ id: 'other-user-work' });
  manager.dispose();
  fs.rmSync(path.join(spare.configDir, 'auth.json'));
  const restarted = start();
  t.mock.timers.tick(0);
  await setImmediate();
  assert.deepEqual(agent.inbox.nextTurn.map(({ id }) => id), ['other-user-work']);
  assert.deepEqual(assignments, [source.id, spare.id]);
  assert.deepEqual(delivered.map(({ id }) => id), ['agent-hub-limit-' + view.id]);
  assert.equal(restarted.get(id), null);
});
