import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createTeamSessions, projectSessionWorkers } from '../src/team-sessions.js';

const dsh = process.env.DSH_AGENT_HUB_DSH_ROOT ?? path.join(homedir(), 'AppData', 'Roaming', 'npm',
  'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai');
const sessionModule = path.join(dsh, 'dsh-session', 'lib', 'index.js');
const timingModule = path.join(dsh, 'dsh-subagent', 'lib', 'types', 'projection.js');
const usageModule = path.join(dsh, 'dsh-token-meter', 'lib', 'types', 'usage-projection.js');

async function nativeSessionFixture(engine = {}) {
  const { Session } = await import(pathToFileURL(sessionModule).href);
  const sessions = new Map();
  const saved = new Map();
  const makeSession = (id, meta = {}, seed) => Session.create(id, seed,
    { version: 4, id, createdAt: 1000, isSeeded: false, ...meta });
  const root = makeSession('main', { cwd: process.cwd() });
  const other = makeSession('other', { cwd: process.cwd() });
  sessions.set(root.id, root);
  sessions.set(other.id, other);
  const agents = {
    async create({ sessionId, meta, setup }) {
      assert.equal(sessions.has(sessionId), false);
      const session = makeSession(sessionId, meta);
      setup(null, { session });
      sessions.set(sessionId, session);
      return { agent: { session } };
    },
    async resume({ resumeSessionId: id }) {
      const old = saved.get(id);
      const session = makeSession(id, old.header, old.snapshotEvents());
      sessions.set(id, session);
      return { agent: { session } };
    },
  };
  const ctx = { get: key => ({ sessions, agents, subagents: true })[key] };
  const sync = createTeamSessions({ ctx, engine, onError: error => { throw error; } });
  return { root, other, saved, sessions, agents, sync };
}

const nativeSessionTest = {
  skip: !existsSync(sessionModule) && 'DSH Session is required to validate the native event log',
};

test('an in-flight projection replays the latest request and lets another root finish independently', nativeSessionTest, async () => {
  const { root, other, sessions, agents, sync } = await nativeSessionFixture();
  const started = Promise.withResolvers();
  const unblock = Promise.withResolvers();
  const create = agents.create;
  agents.create = async options => {
    if (options.meta.parentSession === root.id) {
      started.resolve();
      await unblock.promise;
    }
    return create(options);
  };
  const worker = { id: 'shared-worker-id', leadSessionId: root.id, status: 'running',
    transcript: [{ role: 'user', text: 'Run', at: 1 }] };
  const first = sync(root.id, [worker], []);
  await started.promise;
  let reads = 0;
  const superseded = sync(root.id, () => { assert.fail('a superseded snapshot was read'); });
  let latest = { ...worker, status: 'failed' };
  const last = sync(root.id, () => { reads += 1; return [[latest], []]; });
  try {
    const independent = await sync(other.id, [{ ...worker, leadSessionId: other.id }], []);
    assert.ok(independent.addresses[worker.id]);
    assert.equal(reads, 0);
    latest = { ...worker, status: 'idle', usage: { inputTokens: 12, outputTokens: 4 },
      transcript: [...worker.transcript, { role: 'assistant', text: 'Finished while blocked', at: 2 }] };
  } finally {
    unblock.resolve();
  }
  const [firstResult, , result] = await Promise.all([first, superseded, last]);
  assert.equal(reads, 1);
  assert.equal(firstResult.sessionWorkers[0].summary, 'Finished while blocked');
  assert.deepEqual(result.changedParents, [root.id]);
  const child = sessions.get(result.addresses[worker.id].childSessionId);
  const answers = child.snapshotEvents().filter(event => event.type === 'assistant/message');
  assert.equal(answers.length, 1);
  assert.equal(answers[0].data.usage.inputTokens, 12);
  assert.equal(child.snapshotEvents().at(-1).data.reason.kind, 'completed');
});

test('disposing the projector releases owned children and discards queued and late writes', nativeSessionTest, async () => {
  const { root, sessions, agents, sync } = await nativeSessionFixture();
  const started = Promise.withResolvers();
  const unblock = Promise.withResolvers();
  const released = [];
  const create = agents.create;
  let creates = 0;
  agents.create = async options => {
    const handle = await create(options);
    if (++creates === 2) {
      started.resolve(options.signal);
      await unblock.promise;
    }
    const { id } = handle.agent.session;
    return { ...handle, dispose() { released.push(id); sessions.delete(id); } };
  };
  const worker = { id: 'first', leadSessionId: root.id, status: 'idle',
    transcript: [{ role: 'assistant', text: 'First answer', at: 1 }] };
  const { addresses } = await sync(root.id, [worker], []);
  const active = sync(root.id, [worker, { ...worker, id: 'late' }], []);
  const signal = await started.promise;
  const queued = sync(root.id, () => { assert.fail('disposed input was read'); });
  try {
    await sync.dispose();
    assert.equal(signal.aborted, true);
    assert.deepEqual(released, [addresses.first.childSessionId]);
  } finally {
    unblock.resolve();
  }
  assert.deepEqual(await active, {});
  assert.deepEqual(await queued, {});
  assert.deepEqual(await sync(root.id, [worker], []), {});
  assert.equal(released.length, 2);
  assert.deepEqual([...sessions.keys()], ['main', 'other']);
  assert.equal(root.snapshotEvents().filter(event => event.type === 'subagent/catalog').length, 1);
});

test('workers and Codex threads publish native child addresses and append their conversation once', nativeSessionTest, async () => {
  const child = { id: 'codex-child', name: 'Codex delegate', status: 'running', number: 1, parent: 'codex-root' };
  const engine = { codexTaskState(id, detailId) {
    if (id !== root.id) return {};
    if (detailId) return { prompt: 'Check the build', response: 'Build checked' };
    return { childThreads: [child] };
  } };
  const { root, other, saved, sessions, sync } = await nativeSessionFixture(engine);
  const worker = { id: 'worker-1', name: 'Worker', status: 'running', runId: 'wrun-1', leadSessionId: root.id,
    transcript: [{ role: 'user', text: 'Run the tests', at: 1 }] };
  const roster = [{ id: 'sub-1', parentId: worker.id, name: 'Queued child', task: 'Check a file', status: 'idle', createdAt: 2 }];
  const [{ addresses }] = await Promise.all([sync(root.id, [worker], roster), sync(root.id, [worker], roster)]);
  assert.equal(root.snapshotEvents().filter(event => event.type === 'subagent/catalog').length, 2);
  assert.equal(addresses['sub-1'].parentSessionId, addresses[worker.id].childSessionId);
  const codexAddress = addresses['codex:codex-child'];
  const codex = sessions.get(codexAddress.childSessionId);
  assert.equal(codex.header.parentSession, root.id);
  assert.equal(codex.snapshotEvents().find(event => event.type === 'subagent/descriptor').data.mode, 'one-shot');
  assert.deepEqual(codex.deriveMessages().filter(row => row.role !== 'system').map(row => row.content[0].text), ['Check the build']);
  const initialRows = (await sync(root.id, [worker], roster)).sessionWorkers;
  assert.deepEqual(initialRows.map(row => row.id), ['worker-1', 'sub-1', 'codex:codex-child']);
  assert.deepEqual(initialRows.map(row => row.source), ['worker', 'subagent', 'codex']);
  assert.equal(initialRows[0].address.childSessionId, addresses[worker.id].childSessionId);
  assert.equal(initialRows[1].address.parentSessionId, addresses[worker.id].childSessionId);
  assert.deepEqual((await sync(other.id, [], [])).addresses, {});

  child.status = 'completed';
  worker.status = 'failed';
  worker.transcript.push({ role: 'assistant', text: 'Test output', at: 3 });
  const completed = await sync(root.id, [worker], roster);
  await sync(root.id, [worker], roster);
  assert.deepEqual(completed.sessionWorkers.find(row => row.id === 'worker-1').status, 'failed');
  assert.deepEqual(completed.sessionWorkers.find(row => row.id === 'worker-1').summary, 'Test output');
  assert.deepEqual(completed.sessionWorkers.find(row => row.id === 'codex:codex-child').status, 'completed');
  assert.deepEqual(completed.sessionWorkers.find(row => row.id === 'codex:codex-child').summary, 'Build checked');
  assert.deepEqual(codex.deriveMessages().filter(row => row.role !== 'system').map(row => row.content[0].text),
    ['Check the build', 'Build checked']);
  const workerSession = sessions.get(addresses[worker.id].childSessionId);
  assert.deepEqual(workerSession.snapshotEvents().at(-1).data.reason,
    { kind: 'error', error: { code: 'UNKNOWN', message: 'The delegated agent failed.' } });
  saved.set(codex.id, codex);
  sessions.delete(codex.id);
  assert.deepEqual((await sync(root.id, [worker], roster)).addresses['codex:codex-child'], codexAddress);
  assert.deepEqual(sessions.get(codex.id).deriveMessages(), codex.deriveMessages());
});

test('managed worker projection keeps a same-prompt restart distinct and accounts for settled usage once', {
  skip: ![sessionModule, timingModule, usageModule].every(existsSync) && 'DSH Session and projections are required',
}, async t => {
  const { root, saved, sessions, sync } = await nativeSessionFixture();
  // The host stamps events as they are appended. Control poll time while
  // exercising the actual installed Session and projection implementations.
  let pollTime = 1000;
  t.mock.method(Date, 'now', () => pollTime);
  const worker = { id: 'worker-1', leadSessionId: root.id, status: 'queued', runId: null,
    transcript: [{ role: 'user', text: 'Original assignment', at: 10 }] };
  const roster = [{ id: 'roster-worker', parentId: `session:${root.id}`, status: 'idle' },
    { id: 'blocked-child', parentId: `session:${root.id}`, status: 'blocked', task: 'Check later' }];
  worker.taskId = roster[0].id;
  const publish = () => sync(root.id, [worker], roster);
  const { addresses } = await publish();
  const address = addresses[worker.id];
  let session = sessions.get(address.childSessionId);
  const events = () => session.snapshotEvents();
  const boundaries = () => events().filter(event => event.type === 'turn/start' || event.type === 'turn/end')
    .map(event => [event.type, event.data.turn, event.data.reason?.kind, event.time]);
  assert.deepEqual(boundaries(), []);
  assert.equal(sessions.get(addresses['blocked-child'].childSessionId).snapshotEvents()
    .some(event => event.type === 'turn/start'), false);

  pollTime = 2000;
  worker.status = 'running'; // Follow-up admission alone has no live process.
  await publish();
  assert.deepEqual(boundaries(), []);
  worker.runId = 'wrun-1';
  await publish();
  assert.deepEqual(boundaries(), []);
  worker.status = 'cancelled';
  worker.runId = null;
  await publish(); // Cancellation leads the runner's transcript settlement.
  assert.deepEqual(boundaries(), []);

  pollTime = 3300;
  worker.transcript.push({ role: 'assistant', text: 'Cancelled by the lead.', at: 3200 });
  worker.usage = { inputTokens: 20, outputTokens: 4, cacheReadTokens: 2, cacheWriteTokens: 1 };
  // The worker is already running again at the next poll, with no new prompt.
  worker.status = 'running';
  worker.runId = 'wrun-2';
  await publish();
  assert.deepEqual(boundaries(), [
    ['turn/start', 1, undefined, 3300], ['turn/end', 1, 'aborted', 3300],
  ]);
  saved.set(session.id, session);
  sessions.delete(session.id);
  assert.deepEqual((await publish()).addresses[worker.id], address);
  session = sessions.get(address.childSessionId);

  pollTime = 5300;
  worker.status = 'parked'; // The run finished while its own children are pending.
  worker.runId = null;
  worker.transcript.push({ role: 'assistant', text: 'Work results', at: 5200 });
  worker.usage = { inputTokens: 100, outputTokens: 15, cacheReadTokens: 9, cacheWriteTokens: 4 };
  await publish();
  await publish();
  assert.deepEqual(boundaries(), [
    ['turn/start', 1, undefined, 3300], ['turn/end', 1, 'aborted', 3300],
    ['turn/start', 2, undefined, 5300], ['turn/end', 2, 'completed', 5300],
  ]);
  assert.deepEqual(session.deriveMessages().map(message => message.content[0].text),
    ['Original assignment', 'Cancelled by the lead.', 'Work results']);
  const assistants = events().filter(event => event.type === 'assistant/message');
  assert.deepEqual(assistants.map(event => [event.data.turn, event.data.usage]), [
    [1, { inputTokens: 20, outputTokens: 4, cacheReadTokens: 2, cacheWriteTokens: 1 }],
    [2, { inputTokens: 80, outputTokens: 11, cacheReadTokens: 7, cacheWriteTokens: 3 }],
  ]);
  const { subagentTimingProjectionDefinition } = await import(pathToFileURL(timingModule).href);
  const { tokenUsageProjectionDefinition } = await import(pathToFileURL(usageModule).href);
  const fold = definition => definition.wire.view(events().reduce(definition.apply, definition.init()));
  assert.deepEqual(fold(subagentTimingProjectionDefinition), { lastTurnCompleted: true, settledMs: 0 });
  assert.deepEqual(fold(tokenUsageProjectionDefinition),
    { uncachedInputTokens: 100, outputTokens: 15, cacheReadTokens: 9, cacheWriteTokens: 4 });
});

test('managed worker projection closes a legacy open cancellation without duplicating transcript or catalog links', nativeSessionTest, async () => {
  const { root, sessions, sync } = await nativeSessionFixture();
  const worker = { id: 'worker-1', leadSessionId: root.id, status: 'queued',
    transcript: [{ role: 'user', text: 'Original assignment', at: 1 }] };
  const publish = () => sync(root.id, [worker], []);
  const initial = await publish();
  const address = initial.addresses[worker.id];
  const session = sessions.get(address.childSessionId);
  const cancelled = { role: 'assistant', text: 'Cancelled by the lead.', at: 2 };
  const digest = createHash('sha256').update(JSON.stringify([cancelled.role, cancelled.at, cancelled.text])).digest('hex');
  session.append('turn/start', { turn: 1 });
  session.append('step/start', { turn: 1, step: 1 });
  session.append('assistant/message', { turn: 1, step: 1, stream: [], message: {
    id: `agent-hub-child-${digest}`, role: 'assistant',
    content: [{ type: 'text', text: cancelled.text }], source: { kind: 'model', provider: 'agent-hub', model: 'default' },
  } }, { surfaceOp: 'append' });
  worker.status = 'running';
  worker.runId = 'wrun-2';
  worker.transcript.push(cancelled);
  assert.deepEqual((await publish()).addresses[worker.id], address);
  await publish();
  const events = session.snapshotEvents();
  assert.deepEqual(events.filter(event => event.type === 'turn/end').map(event => event.data), [
    { turn: 1, reason: { kind: 'aborted', reason: { kind: 'legacy' } } },
  ]);
  assert.equal(events.filter(event => event.type === 'turn/start').length, 1);
  assert.equal(events.filter(event => event.type === 'assistant/message').length, 1);
  assert.equal(root.snapshotEvents().filter(event => event.type === 'subagent/catalog').length, 1);
});

test('native host children use explicit parent links and expose only a bounded completion summary', async () => {
  class MemorySession {
    constructor(id, header = {}) { this.id = id; this.header = { id, ...header }; this.events = []; this.messages = []; }
    snapshotEvents() { return this.events; }
    append(type, data) { this.events.push({ type, data }); }
    deriveMessages() { return this.messages; }
  }
  const root = new MemorySession('root');
  const child = new MemorySession('host-child', { parentSession: root.id, origin: 'subagent' });
  child.events.push({ type: 'turn/start', data: { turn: 1 } }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  child.messages.push({ role: 'assistant', text: 'Host child finished the work.' });
  const unrelated = new MemorySession('unrelated-child', { parentSession: 'another-session', origin: 'subagent' });
  unrelated.events.push({ type: 'turn/start', data: { turn: 1 } });
  root.events.push(
    { type: 'subagent/catalog', data: { childId: child.id, label: 'Native child' } },
    { type: 'subagent/catalog', data: { childId: unrelated.id, label: 'Unrelated child' } },
  );
  const sessions = new Map([[root.id, root], [child.id, child], [unrelated.id, unrelated]]);
  const subagents = { async listDescendants(id) {
    assert.equal(id, root.id);
    return [
      { kind: 'child', id: child.id, parentId: root.id, depth: 1, mode: 'one-shot', label: 'Native child', activity: 'inactive', hasChildren: false },
      { kind: 'child', id: unrelated.id, parentId: 'another-session', depth: 1, mode: 'one-shot', label: 'Unrelated child', activity: 'running', hasChildren: false },
    ];
  } };
  const ctx = { get: key => ({ sessions, agents: { async create() { throw new Error('unexpected write'); } }, subagents })[key] };
  const sync = createTeamSessions({ ctx, engine: {} });
  const result = await sync(root.id, [], []);
  assert.deepEqual(result.sessionWorkers, [{
    id: child.id,
    name: 'Native child',
    status: 'completed',
    source: 'host',
    address: { parentSessionId: root.id, childSessionId: child.id, mode: 'one-shot' },
    summary: 'Host child finished the work.',
  }]);
});

test('unloaded native children project only parent-attributed settlement or verified read-only history', async () => {
  class MemorySession {
    constructor(id, header = {}) { this.id = id; this.header = { id, ...header }; this.events = []; this.messages = []; }
    snapshotEvents() { return this.events; }
    append(type, data) { this.events.push({ type, data }); }
    deriveMessages() { return this.messages; }
  }
  const root = new MemorySession('root');
  const running = new MemorySession('running-child', { parentSession: root.id, origin: 'subagent' });
  running.events.push({ type: 'turn/start', data: { turn: 1 } });
  running.messages.push({ role: 'assistant', content: [{ type: 'text', text: 'Current live output' }] });

  const statusText = (id, status) => ({
    completed: `Background subagent ${id} finished and will do no further work unless you send it more.`,
    failed: `Background subagent ${id} failed before it finished.`,
    cancelled: `Background subagent ${id} was stopped before it finished.`,
  })[status];
  const notice = (id, status, closingText) => ({
    type: 'user/message',
    data: {
      id: `notice-${id}-${root.events.length}`,
      role: 'user',
      content: [
        { type: 'text', text: statusText(id, status) },
        { type: 'text', text: 'Its closing message:' },
        { type: 'text', text: closingText },
      ],
      source: { kind: 'subagent-settled', form: 'notice', senderSessionId: id, summary: statusText(id, status) },
    },
  });
  root.events.push(
    notice('settled-child', 'failed', 'Earlier failure'),
    notice('settled-child', 'completed', 'Latest closing answer'),
    notice('failed-child', 'failed', 'Failed closing details'),
    notice('cancelled-child', 'cancelled', 'Cancelled closing details'),
    notice('running-child', 'completed', 'Stale completed answer'),
    notice('some-other-child', 'completed', 'Must not be attributed'),
  );

  const history = new Map([
    ['history-only-child', {
      session: { id: 'history-only-child', parentSession: root.id, origin: 'subagent' },
      events: [
        { type: 'turn/start', data: { turn: 1 } },
        { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'History-only one-shot result' }] } } },
        { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      ],
    }],
    ['unverified-child', {
      session: { id: 'unverified-child', parentSession: 'foreign-parent', origin: 'subagent' },
      events: [{ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Unverified private output' }] } } }],
    }],
  ]);
  const readCalls = [];
  const sessionQuery = { async readSession(id) {
    readCalls.push(id);
    return history.get(id) ?? { session: { id, parentSession: root.id, origin: 'subagent' }, events: [] };
  } };
  const sessions = new Map([[root.id, root], [running.id, running]]);
  let creates = 0;
  const subagents = { async listDescendants() {
    return [
      { kind: 'child', id: 'settled-child', parentId: root.id, depth: 1, mode: 'continuable', label: 'Settled', activity: 'inactive' },
      { kind: 'child', id: 'failed-child', parentId: root.id, depth: 1, mode: 'one-shot', label: 'Failed', activity: 'inactive' },
      { kind: 'child', id: 'cancelled-child', parentId: root.id, depth: 1, mode: 'continuable', label: 'Cancelled', activity: 'inactive' },
      { kind: 'child', id: 'history-only-child', parentId: root.id, depth: 1, mode: 'one-shot', label: 'History only', activity: 'inactive' },
      { kind: 'child', id: running.id, parentId: root.id, depth: 1, mode: 'continuable', label: 'Running', activity: 'running' },
      { kind: 'child', id: 'unverified-child', parentId: root.id, depth: 1, mode: 'one-shot', label: 'Unverified', activity: 'inactive' },
      { kind: 'child', id: 'foreign-child', parentId: 'foreign-parent', depth: 1, mode: 'one-shot', label: 'Foreign', activity: 'inactive' },
    ];
  } };
  const ctx = { get: key => ({ sessions, agents: { async create() { creates += 1; throw new Error('unexpected child write'); } }, subagents, sessionQuery })[key] };
  const sync = createTeamSessions({ ctx, engine: {} });
  const result = await sync(root.id, [], []);
  const byId = new Map(result.sessionWorkers.map(row => [row.id, row]));

  assert.equal(byId.get('settled-child').status, 'completed');
  assert.equal(byId.get('settled-child').summary, 'Latest closing answer');
  assert.equal(byId.get('failed-child').status, 'failed');
  assert.equal(byId.get('failed-child').summary, 'Failed closing details');
  assert.equal(byId.get('cancelled-child').status, 'cancelled');
  assert.equal(byId.get('cancelled-child').summary, 'Cancelled closing details');
  assert.equal(byId.get('history-only-child').status, 'completed');
  assert.equal(byId.get('history-only-child').summary, 'History-only one-shot result');
  assert.equal(byId.get(running.id).status, 'running');
  assert.equal(byId.get('unverified-child').status, 'waiting');
  assert.equal(byId.get('unverified-child').summary, undefined);
  assert.equal(byId.has('foreign-child'), false);
  assert.deepEqual(readCalls.sort(), ['history-only-child', 'unverified-child'].sort());
  assert.equal(creates, 0);
});

test('a throwing host catalog falls back to read-only headers and reports a bounded reason', async () => {
  class MemorySession {
    constructor(id, header = {}) { this.id = id; this.header = { id, ...header }; this.events = []; this.messages = []; }
    snapshotEvents() { return this.events; }
    append(type, data) { this.events.push({ type, data }); }
    deriveMessages() { return this.messages; }
  }
  const root = new MemorySession('root');
  const live = new MemorySession('live-child', { parentSession: root.id, origin: 'subagent' });
  live.events.push({ type: 'turn/start', data: { turn: 1 } });
  live.messages.push({ role: 'assistant', text: 'Live child output.' });
  const sessions = new Map([[root.id, root], [live.id, live]]);
  const storedHeaders = new Map([
    ['cold-child', { id: 'cold-child', parentSession: root.id, origin: 'subagent' }],
    ['header-only-child', { id: 'header-only-child', parentSession: root.id, origin: 'subagent' }],
    ['foreign-child', { id: 'foreign-child', parentSession: 'another-session', origin: 'subagent' }],
    ['worker-origin-child', { id: 'worker-origin-child', parentSession: root.id, origin: 'worker' }],
  ]);
  const settled = 'Background subagent header-only-child finished and will do no further work unless you send it more.';
  root.events.push(
    { type: 'subagent/catalog', data: { childId: 'cold-child', label: 'Cold child' } },
    { type: 'subagent/catalog', data: { childId: live.id, label: 'Live child' } },
    { type: 'subagent/catalog', data: { childId: 'header-only-child', label: 'Header only' } },
    { type: 'subagent/catalog', data: { childId: 'foreign-child', label: 'Foreign child' } },
    { type: 'subagent/catalog', data: { childId: 'worker-origin-child', label: 'Worker origin' } },
    { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: settled }],
      source: { kind: 'subagent-settled', form: 'notice', senderSessionId: 'header-only-child', summary: settled } } },
  );
  const reads = [];
  const sessionQuery = {
    async listSessions() {
      return [...storedHeaders.values()].map(header => ({ header, live: sessions.has(header.id), persisted: true }));
    },
    async readSession(id) {
      reads.push(id);
      if (id === 'cold-child') {
        return { session: storedHeaders.get(id), events: [
          { type: 'turn/start', data: { turn: 1 } },
          { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Cold child finished the work.' }] } } },
          { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
        ] };
      }
      throw Object.assign(new Error(`unreadable ${id}`), { code: 'ENOENT' });
    },
  };
  let broken = false;
  const subagents = { async listDescendants() {
    if (broken) throw Object.assign(new Error(`catalog exploded\n  at ${'x'.repeat(400)}`), { code: 'SUBAGENTS_BROKEN' });
    return [];
  } };
  const agents = { async create({ sessionId, meta, setup }) {
    const session = new MemorySession(sessionId, { ...meta, createdAt: 1 });
    setup(null, { session });
    sessions.set(sessionId, session);
    return { agent: { session } };
  } };
  const ctx = { get: key => ({ sessions, agents, subagents, sessionQuery })[key] };
  const sync = createTeamSessions({ ctx, engine: {} });
  const worker = { id: 'worker-1', name: 'Worker', leadSessionId: root.id, taskId: 'task-1', status: 'idle',
    transcript: [{ role: 'user', text: 'Run the check', at: 1 }] };

  const healthy = await sync(root.id, [worker], []);
  assert.deepEqual([healthy.hostSource, healthy.hostDiagnostic, healthy.hosts], ['catalog', '', []]);

  broken = true;
  reads.length = 0;
  const result = await sync(root.id, [worker], []);
  assert.equal(result.hostSource, 'sessions');
  assert.match(result.hostDiagnostic, /SUBAGENTS_BROKEN/);
  assert.ok(result.hostDiagnostic.length <= 240);
  assert.equal(result.hostDiagnostic.includes('\n'), false);
  assert.ok(result.hostDiagnostic.endsWith('…'));
  assert.deepEqual(reads.sort(), ['cold-child', 'header-only-child']);

  const hosts = new Map(result.sessionWorkers.filter(row => row.source === 'host').map(row => [row.id, row]));
  assert.deepEqual([...hosts.keys()].sort(), ['cold-child', 'header-only-child', live.id]);
  assert.deepEqual(hosts.get('cold-child'), {
    id: 'cold-child',
    name: 'Cold child',
    status: 'completed',
    source: 'host',
    address: { parentSessionId: root.id, childSessionId: 'cold-child', mode: 'one-shot' },
    summary: 'Cold child finished the work.',
  });
  assert.equal(hosts.get('header-only-child').status, 'completed');
  assert.equal(hosts.get(live.id).status, 'running');
  assert.equal(hosts.get(live.id).summary, 'Live child output.');
  // The plugin's own worker child is already addressed, so it must not reappear as a Host row.
  assert.equal(hosts.has(result.addresses['worker-1'].childSessionId), false);
  assert.deepEqual(result.hosts.map(row => row.id).sort(), [...hosts.keys()].sort());
});

test('a missing host subagent service yields an empty, explained host projection', async () => {
  class MemorySession {
    constructor(id, header = {}) { this.id = id; this.header = { id, ...header }; this.events = []; }
    snapshotEvents() { return this.events; }
    append(type, data) { this.events.push({ type, data }); }
    deriveMessages() { return []; }
  }
  const root = new MemorySession('root');
  const sessions = new Map([[root.id, root]]);
  const agents = { async create({ sessionId, meta, setup }) {
    const session = new MemorySession(sessionId, { ...meta, createdAt: 1 });
    setup(null, { session });
    sessions.set(sessionId, session);
    return { agent: { session } };
  } };
  const ctx = { get: key => ({ sessions, agents })[key] }; // no `subagents`, no `sessionQuery`
  const sync = createTeamSessions({ ctx, engine: {} });
  const worker = { id: 'worker-1', leadSessionId: root.id, status: 'idle',
    transcript: [{ role: 'user', text: 'Do the work', at: 1 }] };

  const result = await sync(root.id, [worker], []);
  assert.deepEqual(result.sessionWorkers.map(row => row.id), ['worker-1']);
  assert.deepEqual(result.hosts, []);
  assert.equal(result.hostSource, 'unavailable');
  assert.match(result.hostDiagnostic, /subagent service is unavailable/i);
});

test('worker summaries use only a uniquely owned child on the current roster parent chain', () => {
  const worker = { id: 'worker-a', leadSessionId: 'root-a', taskId: 'child-a', status: 'idle' };
  const child = { id: 'child-a', parentId: 'worker-a', status: 'done', checkpoint: { summary: 'child checkpoint' } };
  const current = projectSessionWorkers({ rootId: 'root-a', workers: [worker], ownershipWorkers: [worker], roster: [child] });
  assert.deepEqual(current.map(row => row.id), ['worker-a']);
  assert.equal(current[0].summary, 'child checkpoint');

  const foreignParent = projectSessionWorkers({ rootId: 'root-a', workers: [worker], ownershipWorkers: [worker],
    roster: [{ ...child, parentId: 'session:root-b', checkpoint: { summary: 'foreign checkpoint' } }] });
  assert.deepEqual(foreignParent.map(row => row.id), ['worker-a']);
  assert.equal(foreignParent[0].summary, undefined);

  const conflictingOwner = projectSessionWorkers({ rootId: 'root-a', workers: [worker],
    ownershipWorkers: [worker, { id: 'worker-b', leadSessionId: 'root-b', taskId: 'child-a' }], roster: [child] });
  assert.deepEqual(conflictingOwner.map(row => row.id), ['worker-a', 'child-a']);
  assert.equal(conflictingOwner[0].summary, undefined);
  assert.equal(conflictingOwner[1].summary, 'child checkpoint');

  const duplicateChild = projectSessionWorkers({ rootId: 'root-a', workers: [worker], ownershipWorkers: [worker],
    roster: [child, { ...child, parentId: 'session:root-b', checkpoint: { summary: 'ambiguous checkpoint' } }] });
  assert.deepEqual(duplicateChild.map(row => row.id), ['worker-a']);
  assert.equal(duplicateChild[0].summary, undefined);
});

test('native sync does not publish a worker transcript through an ambiguously owned roster child', async () => {
  class MemorySession {
    constructor(id, header = {}) { this.id = id; this.header = { id, ...header }; this.events = []; }
    snapshotEvents() { return this.events; }
    append(type, data) { this.events.push({ type, data }); }
    deriveMessages() { return []; }
  }
  const root = new MemorySession('root-a');
  const sessions = new Map([[root.id, root]]);
  const agents = {
    async create({ sessionId, meta, setup }) {
      const session = new MemorySession(sessionId, { ...meta, createdAt: 1 });
      setup(null, { session });
      sessions.set(sessionId, session);
      return { agent: { session } };
    },
  };
  const currentWorker = { id: 'worker-a', leadSessionId: root.id, taskId: 'child-a', status: 'idle',
    transcript: [{ role: 'user', text: 'Worker prompt', at: 1 }, { role: 'assistant', text: 'Worker private report', at: 2 }] };
  const foreignWorker = { id: 'worker-b', leadSessionId: 'root-b', taskId: 'child-a', status: 'idle' };
  const child = { id: 'child-a', parentId: `session:${root.id}`, name: 'Child', task: 'Do child work', status: 'done',
    checkpoint: { summary: 'Child checkpoint' } };
  const subagents = { async listDescendants() { return []; } };
  const ctx = { get: key => ({ sessions, agents, subagents })[key] };
  const sync = createTeamSessions({ ctx, engine: { codexTaskState: () => ({ childThreads: [] }) } });
  const result = await sync(root.id, [currentWorker], [child], [currentWorker, foreignWorker]);

  assert.deepEqual(result.sessionWorkers.map(row => row.id), ['worker-a', 'child-a']);
  assert.equal(result.sessionWorkers.find(row => row.id === 'child-a').summary, 'Child checkpoint');
  const childSession = sessions.get(result.addresses['child-a'].childSessionId);
  const userTexts = childSession.snapshotEvents().filter(event => event.type === 'user/message')
    .flatMap(event => event.data.content.filter(part => part.type === 'text').map(part => part.text));
  assert.deepEqual(userTexts, ['Do child work']);
  assert.equal(childSession.snapshotEvents().some(event => event.type === 'assistant/message'), false);
});
