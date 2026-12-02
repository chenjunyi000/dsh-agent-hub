import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEngineEventParser, ENGINE_ADAPTERS } from '../src/engine-events.js';
import { ACP_LAUNCH } from '../src/acp-harnesses.js';
import { skillHash } from '../src/codex-skills.js';
import { createCodexProtocol } from '../src/codex-appserver-driver.js';
import { createConnectionPool } from '../src/connection-pool.js';
import { createConnections } from '../src/connections.js';
import { createSecrets } from '../src/secrets.js';
import { createStore } from '../src/store.js';
import { createTaskLimits } from '../src/task-limits.js';
import { createRouteHandler } from '../src/routes.js';
import {
  activeStep,
  auxiliaryPrompt,
  canonicalToolName,
  createEngine,
  engineAdapterOf,
  engineHarnessOf,
  enginePrompt,
  engineProviderId,
  projectToolCall,
  toolResultMeta,
  turnInput,
  turnPermissions,
} from '../src/engine.js';

/* ------------------------------------------------------------------ helpers */

/** Lines of one CLI stream, split across chunks as a pipe would deliver them. */
function feed(parser, lines, cut = 7) {
  const out = [];
  const stream = lines.join('\n') + '\n';
  for (let index = 0; index < stream.length; index += cut) {
    out.push(...parser.push(stream.slice(index, index + cut)));
  }
  out.push(...parser.flush());
  // A reader that fails on an event would drop it silently; the count keeps that visible.
  assert.equal(parser.state.readerErrors, 0, 'every event decoded without a reader failure');
  return out;
}

const byType = (events, type) => events.filter((event) => event.type === type);
const joined = (events, type) => byType(events, type).map((event) => event.text).join('');

function fakeRunner(answer) {
  const runs = [];
  const cancels = [];
  return {
    runs,
    cancels,
    async run(options) {
      runs.push(options);
      const chunks = await answer(options, runs.length);
      // A pipe delivers whole lines; the stream decoders read one event per line.
      for (const chunk of chunks) options.onEvent?.({ type: 'stdout', text: chunk.endsWith('\n') ? chunk : `${chunk}\n` });
      return { id: options.id, ok: true, output: '', error: null, cancelled: false, timedOut: false };
    },
    cancel(id) {
      cancels.push(id);
      return true;
    },
  };
}

function fakeDetector(installed = ['claude', 'codex', 'opencode', 'pi']) {
  return {
    get(id) {
      return installed.includes(id) ? { installed: true, path: id, version: '2.1.325' } : { installed: false, path: null, version: null };
    },
    async snapshot() { return {}; },
  };
}

function fakeModels() {
  return {
    list() {
      return {
        updatedAt: 1,
        providers: {},
        agents: {
          claude: {
            ok: true,
            models: [
              { id: 'default', name: 'Default · Claude Opus' },
              { id: 'opus', name: 'Claude Opus', description: 'flagship', reasoningEfforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }, { id: 'ultra' }] },
              { id: 'opus', name: 'Claude Opus again' },
              { id: '', name: 'broken' },
            ],
          },
          codex: { ok: true, models: [{ id: 'gpt', name: 'GPT', reasoningEfforts: [{ id: 'minimal' }, { id: 'high' }] }] },
          pi: { ok: true, models: [{ id: 'pi-model', name: 'Pi Model' }] },
          grok: { ok: false, models: [], error: 'not installed' },
        },
      };
    },
    async discoverAgent() {},
  };
}

/** A DSH session as the engine reads and writes it: a log plus `header.cwd`. */
function fakeSession() {
  const log = [{ seq: 0, type: 'user/message', data: {} }, { seq: 1, type: 'turn/start', data: { turn: 1 } }, { seq: 2, type: 'step/start', data: { turn: 1, step: 1 } }];
  return {
    log,
    header: { cwd: 'D:/work/project' },
    snapshotEvents: () => log,
    append(type, data, options) {
      const event = { seq: log.length, type, data, ...(options ?? {}) };
      log.push(event);
      return event;
    },
  };
}

function makeEngine({ runner = fakeRunner(async () => []), installed, session, sandbox, turnChanges, mcp, models = fakeModels(), store, drivers, harnesses, connections, connectionPool, taskLimits, beforeCodexResume, environmentFor, now, services: extra } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-engine-'));
  const state = store ?? (() => {
    // Only `get()` and `file` are read; a tiny stand-in keeps the test independent of the store.
    const file = path.join(dir, 'state.json');
    fs.writeFileSync(file, '{}');
    return { file, get: () => ({ profiles: [{ id: 'default', name: 'Core', maxParallel: 2, workers: [{ name: 'Reviewer', provider: 'codex', model: 'gpt' }] }], activeProfileId: 'default' }) };
  })();
  const engine = createEngine({ store: state, detector: fakeDetector(installed), runner, models, drivers, harnesses, connections, connectionPool, taskLimits, beforeCodexResume, environmentFor, turnChanges, mcp, sessionFile: path.join(dir, 'engine-sessions.json'), ...(now ? { now } : {}) });
  const services = { sessions: session ? { get: (id) => (id === 'sess-1' ? session : undefined) } : undefined };
  if (sandbox) services.sandboxPolicy = { resolve: () => ({ mode: sandbox }) };
  // Any other host service a test stands in (`agents`, `userQuestions`, …).
  Object.assign(services, extra);
  engine.attach({ get: (name) => services[name] });
  return { engine, dir, state };
}

test('Token Saver notices reach only their associated fresh native CLI prompt', () => {
  const previous = user('u1', 'Prior question');
  const current = user('u2', 'Current question');
  const notice = (id, messageId, text) => ({
    id, role: 'user', source: { kind: 'token-saver', form: 'notice', messageId }, content: [{ type: 'text', text }],
  });
  const messages = [previous, notice('n1', 'u1', 'Old guidance'), current, notice('n2', 'u2', 'Fresh guidance')];
  const turn = turnInput(messages, { lastMessageId: 'u1' });
  assert.equal(turn.lastMessageId, 'u2');
  assert.equal(turn.fresh.length, 1);
  assert.match(enginePrompt(turn), /Current question\n\nFresh guidance$/);
  assert.doesNotMatch(turn.transcript, /Old guidance/);
  assert.equal(current.content.length, 1);
  assert.equal(turnInput([previous, notice('loose', 'other', 'Unpaired guidance')]).lastMessageId, 'u1');
});

test('native context pressure stays scoped to its sampled model and selection', async () => {
  const session = fakeSession();
  session.seq = 4;
  const journal = [];
  session.snapshotEvents = () => journal;
  const contextUsage = { usedTokens: 72000, contextWindow: 95000 };
  const codex = () => ({
    state: { decoded: 1, sessionId: 'native', contextUsage },
    events: (async function* () { return { result: { ok: true } }; })(),
    stdout: () => '',
    cancel() {},
  });
  const { engine } = makeEngine({ session, drivers: { codex }, installed: ['codex'] });
  const options = { provider: 'agent-hub:codex', model: 'selected', sessionId: 'sess-1', messages: [user('u1', 'One')] };
  assert.deepEqual(finishOf(await collect(engine.stream(options))), { kind: 'stop' });
  const agent = { session, options: { provider: options.provider, model: options.model } };
  assert.deepEqual(engine.contextPressure(options.sessionId, agent), { ...contextUsage, seq: 4 });
  assert.equal(engine.contextPressure('another', agent), null);
  agent.options.model = 'other';
  assert.equal(engine.contextPressure(options.sessionId, agent), null);
  agent.options.model = 'selected';
  journal.push({ type: 'model/selection', seq: 5 });
  assert.equal(engine.contextPressure(options.sessionId, agent), null);
});

test('Pi session model discovery isolates the assignment and discards a result after reassignment', async () => {
  const named = { id: 'named', revision: 1 };
  const connection = { executable: 'configured-pi', args: ['--profile'], env: { PI_CODING_AGENT_DIR: 'private' } };
  let assigned = named;
  const pending = Promise.withResolvers();
  const probes = [];
  const { engine } = makeEngine({
    session: fakeSession(),
    connections: {
      find: (sessionId, harness) => sessionId === 'sess-1' && harness === 'pi' ? assigned : null,
      launch: () => connection,
    },
    models: { async readPiAvailableModels(options) { probes.push(options); return pending.promise; } },
  });
  assert.equal(await engine.scopedModels('another-session'), null);
  const result = engine.scopedModels('sess-1');
  assert.deepEqual(probes, [{ cwd: 'D:/work/project', connection }]);
  assigned = null;
  pending.resolve({ ok: true, models: [{ id: 'named-only' }] });
  await assert.rejects(result, /connection changed/);
  assigned = named;
  assert.deepEqual(await engine.scopedModels('sess-1'), { ok: true, models: [{ id: 'named-only' }] });
});

test('host validation of a named-only Pi model sees it only within the selection request', async () => {
  const pending = Promise.withResolvers();
  const validated = Promise.withResolvers();
  const { engine } = makeEngine({
    session: fakeSession(),
    drivers: { pi() {} },
    models: { ...fakeModels(), readPiAvailableModels: async () => ({ ok: true, models: [{ id: 'named-only', reasoningEfforts: [{ id: 'high' }] }] }) },
    connections: { find: (id) => id === 'sess-1' ? { id: 'named', revision: 1 } : null, launch: () => ({}) },
    services: { sessionController: { async selectModel(request) {
      validated.resolve();
      await pending.promise;
      assert.deepEqual((await engine.adapter.listModels('agent-hub:pi')).map((row) => row.id), ['named-only']);
      return { selected: request };
    } } },
  });
  const result = engine.selectScopedPi('sess-1', { model: 'named-only' });
  await validated.promise;
  assert.deepEqual((await engine.adapter.listModels('agent-hub:pi')).map((row) => row.id), ['pi-model']);
  const { signal } = new AbortController();
  const original = await engine.trackModelRequest({ signal, agent: { id: 'sess-1' } }, () => 'original');
  assert.equal(original, 'original');
  const prepared = await engine.adapter.prepareCall('agent-hub:pi', 'named-only', signal);
  assert.equal(prepared.model.reasoning.efforts[0].id, 'high');
  assert.equal((await engine.adapter.prepareCall('agent-hub:pi', 'named-only')).model.reasoning, undefined);
  pending.resolve();
  assert.deepEqual((await result).selected, { sessionId: 'sess-1', provider: 'agent-hub:pi', model: 'named-only' });
  await assert.rejects(engine.selectScopedPi('sess-1', { model: 'pi-model' }), /unavailable/);
});

test('named model selection previews a Pi connection without assigning it and commits only after host validation', async (t) => {
  const name = '5adf3788-7b53-48fc-a7b2-d9f6a3f63cfb';
  const previous = { provider: 'agent-hub:codex', model: 'old-model' };
  const session = fakeSession();
  session.id = 'sess-1';
  let withinMaintenance = false;
  let activeSelection = previous;
  let assigned = null;
  let writerHeld = false;
  let refuse = false;
  let refuseRollback = false;
  let failWrite = false;
  let invalidations = 0;
  let compact = null;
  const hostGoal = { id: 'host-goal', revision: 3, objective: 'Finish validation', phase: 'active', activation: 'disarmed' };
  const hostGoalDisarms = [];
  const pending = Promise.withResolvers();
  const validating = Promise.withResolvers();
  const agent = {
    id: session.id, session, status: 'idle',
    get options() { return activeSelection; },
    ctx: {
      inject(_dependencies, register) {
        register({ commands: { register(definition) {
          compact = definition;
          return () => { compact = null; };
        } } });
        return { dispose() {} };
      },
    },
    async runMaintenance(operation) {
      withinMaintenance = true;
      try {
        return await operation(new AbortController().signal);
      } finally {
        withinMaintenance = false;
      }
    },
  };
  const named = { id: name, provider: 'pi', revision: 1 };
  const catalog = { ok: true, models: [{ id: 'named-only' }] };
  const rows = new Map([['codexSettings', { 'sess-1': { fast: true } }]]);
  const store = { get: () => ({}), getSection: key => rows.get(key), setSection: (key, value) => rows.set(key, value) };
  const connections = {
    list: () => ({ connections: [named], tasks: assigned ? { 'sess-1': assigned } : {} }),
    find: (id, harness) => id === 'sess-1' && harness === 'pi' && assigned === name ? named : null,
    launch: (row) => ({ id: row.id }),
    contextEpoch: () => null,
    invalidateContext() { invalidations++; },
    assign(sessionId, next) {
      assert.equal(sessionId, 'sess-1');
      assert.equal(withinMaintenance, true);
      assigned = next;
      if (failWrite) throw new Error('disk full');
    },
  };
  const taskLimits = createTaskLimits({ store, connections, ctx: { get: key => key === 'agents' ? { get: () => agent } : null },
    isSelectingModel: id => engine.isSelectingConnection(id) });
  t.after(() => taskLimits.dispose());
  const { engine, dir } = makeEngine({
    session, drivers: { pi() {} }, store, connections, taskLimits,
    models: { ...fakeModels(), async readPiAvailableModels({ connection }) {
      return connection ? catalog : { ok: true, models: [{ id: 'pi-model' }] };
    } },
    services: { agents: { get: () => agent, list: () => [agent] }, goals: {
      get(candidate) { assert.equal(candidate, agent); return { ...hostGoal }; },
      disarm(candidate) { assert.equal(candidate, agent); hostGoalDisarms.push(candidate.id); hostGoal.activation = 'disarmed'; return { ...hostGoal }; },
    }, sessionController: {
      resolveAgent: async () => writerHeld
        ? { error: { code: 'session/writer-held', message: 'Another host owns the session.' } }
        : { agent },
      async selectModel(request) {
        assert.equal(withinMaintenance, true);
        if (request.provider === 'agent-hub:pi') {
          assert.deepEqual((await engine.adapter.listModels(request.provider)).map(({ id }) => id), ['named-only']);
          if (refuse) throw new Error('host rejected model');
          validating.resolve();
          await pending.promise;
        }
        if (refuseRollback && request.provider === previous.provider) throw new Error('host rejected rollback');
        activeSelection = request;
        const event = session.append('model/selection', request);
        if (!engine.observeModelSelection(session, event)) taskLimits.event(session, event);
        assert.equal(taskLimits.get(session.id)?.busy, true);
        return { selected: request };
      },
    } },
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(engine.register({ registerAdapter() { return () => {}; } }), true);
  hostGoal.activation = 'armed';
  taskLimits.record(session.id, 'codex', previous.model, null, null, Date.now() + 60_000, 0);
  const limit = taskLimits.get(session.id);
  await taskLimits.act(session.id, { id: limit.id, action: 'schedule', enabled: true });

  assert.deepEqual(await engine.scopedModels('sess-1', name), catalog);
  assert.equal(assigned, null);
  const pick = { provider: 'agent-hub:pi', model: 'named-only', connectionId: name };
  writerHeld = true;
  await assert.rejects(engine.selectConnectionModel('sess-1', pick), {
    code: 'AGENT_HUB_CONFLICT', message: 'Another host owns the session.',
  });
  assert.equal(assigned, null);
  writerHeld = false;
  refuse = true;
  await assert.rejects(engine.selectConnectionModel('sess-1', pick), /host rejected model/);
  assert.equal(assigned, null);
  assert.deepEqual(activeSelection, previous);

  refuse = false;
  failWrite = true;
  const selected = engine.selectConnectionModel('sess-1', pick);
  await validating.promise;
  assert.equal(hostGoal.activation, 'armed', 'the candidate route does not disarm during provisional host validation');
  assert.equal(assigned, null);
  await assert.rejects(engine.selectConnectionModel('sess-1', pick), /current operation/);
  assert.deepEqual((await engine.adapter.listModels(pick.provider)).map(({ id }) => id), ['pi-model']);
  pending.resolve();
  await assert.rejects(selected, /previous model was restored/);
  assert.equal(assigned, null);
  assert.equal(activeSelection.provider, previous.provider);
  assert.equal(activeSelection.model, previous.model);
  assert.equal(hostGoal.activation, 'armed', 'a failed selection leaves the host scheduler unchanged');
  assert.equal(invalidations, 0, 'provisional host selections leave the old Codex context alone');
  assert.equal(taskLimits.get(session.id).id, limit.id);
  assert.equal(taskLimits.get(session.id).resumeAtReset, true);

  failWrite = false;
  assert.equal((await engine.selectConnectionModel('sess-1', pick)).connectionId, name);
  assert.equal(assigned, name);
  assert.equal(activeSelection.model, pick.model);
  assert.equal(hostGoal.activation, 'disarmed', 'only the committed external selection hands off host goal continuation');
  assert.deepEqual(hostGoalDisarms, ['sess-1']);
  assert.deepEqual({ id: hostGoal.id, revision: hostGoal.revision, objective: hostGoal.objective, phase: hostGoal.phase }, {
    id: 'host-goal', revision: 3, objective: 'Finish validation', phase: 'active',
  });
  assert.equal(taskLimits.get(session.id), null);

  hostGoal.activation = 'armed';
  activeSelection = previous;
  assigned = null;
  failWrite = true;
  refuseRollback = true;
  taskLimits.record(session.id, 'codex', previous.model, null, null, Date.now() + 60_000, 0);
  const retryLimit = taskLimits.get(session.id);
  await taskLimits.act(session.id, { id: retryLimit.id, action: 'schedule', enabled: true });
  await assert.rejects(engine.selectConnectionModel('sess-1', pick), /Could not finish changing the connection or restore the model/);
  assert.equal(assigned, null);
  assert.equal(activeSelection.provider, pick.provider, 'failed rollback leaves the external provider selected');
  assert.equal(hostGoal.activation, 'disarmed', 'the effective external route is handed off even when persistence and rollback both fail');
  assert.deepEqual(hostGoalDisarms, ['sess-1', 'sess-1']);
});

test('host goal continuation is disarmed only for a registered external route and exact live agent', async (t) => {
  const agents = new Map();
  const goals = new Map();
  const disarms = [];
  const cancelled = [];
  const followups = [];
  const open = (id, provider) => {
    const session = Object.assign(fakeSession(), { id });
    const pendingTurn = user(`${id}-pending`, 'Keep this ordinary user turn');
    const pendingStep = user(`${id}-step`, 'Keep this ordinary user step');
    const agent = {
      id, session, options: { provider }, status: 'running',
      inbox: { nextTurn: [pendingTurn], nextStep: [pendingStep] }, currentTurn: { id: `${id}-current` },
      cancel: (...args) => cancelled.push([id, ...args]),
      followup: message => followups.push([id, message]),
    };
    agents.set(id, agent);
    goals.set(agent, {
      id: `${id}-goal`, revision: 4, objective: `Complete ${id}`, phase: 'active', activation: 'armed',
    });
    return agent;
  };
  const first = open('session-one', 'deepseek');
  const second = open('session-two', 'deepseek');
  const preexisting = open('session-three', engineProviderId('opencode'));
  const services = {
    agents: { get: id => agents.get(id), list: () => [...agents.values()] },
    goals: {
      get(agent) {
        assert.equal(agents.get(agent?.id), agent, 'goal reads use the exact live agent');
        return goals.get(agent) ? { ...goals.get(agent) } : undefined;
      },
      disarm(agent) {
        assert.equal(agents.get(agent?.id), agent, 'disarm uses the exact live agent');
        disarms.push(agent.id);
        const current = goals.get(agent);
        current.activation = 'disarmed';
        return { ...current };
      },
    },
  };
  const { engine, dir } = makeEngine({ services });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(engine.register({ registerAdapter: () => () => {} }), true);

  assert.deepEqual(disarms, ['session-three'], 'startup catches an already selected external route');
  assert.equal(goals.get(preexisting).activation, 'disarmed');
  assert.equal(goals.get(first).activation, 'armed');
  assert.equal(goals.get(second).activation, 'armed');

  const inboxBefore = new Map([first, second, preexisting].map(agent => [agent, {
    nextTurn: agent.inbox.nextTurn,
    nextStep: agent.inbox.nextStep,
    currentTurn: agent.currentTurn,
    events: agent.session.log.length,
  }]));
  const external = engineProviderId('codex');
  first.options.provider = external;
  assert.equal(engine.observeModelSelection(first.session, { type: 'model/selection', data: { provider: external } }), false);
  assert.equal(goals.get(first).activation, 'disarmed');
  assert.equal(goals.get(second).activation, 'armed', 'a different session keeps its own host continuation');
  assert.equal(engine.observeGoalChange({ agent: { ...first }, change: { operation: 'create' } }), false);
  assert.deepEqual(disarms, ['session-three', 'session-one'], 'a stale same-id agent cannot disarm the live goal');

  goals.set(first, { ...goals.get(first), id: 'session-one-next-goal', revision: 1, objective: 'New host goal', activation: 'armed' });
  const staleSession = Object.assign(fakeSession(), { id: first.id });
  const beforeStaleEvent = disarms.length;
  assert.equal(engine.observeModelSelection(staleSession, { type: 'model/selection', data: { provider: external } }), false);
  assert.equal(goals.get(first).activation, 'armed', 'a stale same-ID session event cannot disarm the replacement agent');
  assert.equal(disarms.length, beforeStaleEvent);
  assert.equal(engine.observeGoalChange({ agent: first, change: { operation: 'create' } }), true);
  assert.equal(goals.get(first).activation, 'disarmed', 'a host goal created while an external route is selected is not host-scheduled');

  const requested = await engine.trackModelRequest({ agent: second, signal: new AbortController().signal }, async () => ({
    provider: engineProviderId('claude'), model: 'sonnet',
  }));
  assert.deepEqual(requested, { provider: engineProviderId('claude'), model: 'sonnet' });
  assert.equal(goals.get(second).activation, 'disarmed', 'the resolved request route is a fallback handoff');

  first.options.provider = 'deepseek';
  const countBeforeBuiltin = disarms.length;
  engine.observeModelSelection(first.session, { type: 'model/selection', data: { provider: 'deepseek' } });
  assert.equal(goals.get(first).activation, 'disarmed', 'switching back does not silently rearm a host goal');
  assert.equal(disarms.length, countBeforeBuiltin, 'a built-in route does not disarm');
  assert.deepEqual(disarms, ['session-three', 'session-one', 'session-one', 'session-two']);

  for (const agent of [first, second, preexisting]) {
    const before = inboxBefore.get(agent);
    assert.equal(agent.inbox.nextTurn, before.nextTurn);
    assert.equal(agent.inbox.nextStep, before.nextStep);
    assert.equal(agent.currentTurn, before.currentTurn);
    assert.equal(agent.session.log.length, before.events, 'handoff leaves durable goal history untouched');
  }
  assert.deepEqual(cancelled, [], 'handoff does not cancel an in-flight user turn');
  assert.deepEqual(followups, [], 'handoff does not enqueue or rewrite a user message');
});

test('host goal handoff tolerates an absent or failing optional goal service', async (t) => {
  for (const mode of ['absent', 'read throws', 'disarm throws']) {
    const session = Object.assign(fakeSession(), { id: `session-${mode}` });
    const agent = { id: session.id, session, options: { provider: 'deepseek' } };
    const services = { agents: { get: id => id === agent.id ? agent : undefined, list: () => [agent] } };
    if (mode === 'read throws') services.goals = { get() { throw new Error('optional goal service unavailable'); } };
    if (mode === 'disarm throws') services.goals = {
      get() { return { phase: 'active', activation: 'armed' }; },
      disarm() { throw new Error('optional goal service unavailable'); },
    };
    const { engine, dir } = makeEngine({ session, services });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    assert.equal(engine.register({ registerAdapter: () => () => {} }), true);
    const result = engine.observeModelSelection(session, {
      type: 'model/selection', data: { provider: engineProviderId('codex') },
    });
    assert.equal(result, false);
    const request = await engine.trackModelRequest({ agent }, async () => ({ provider: engineProviderId('codex'), model: 'gpt' }));
    assert.deepEqual(request, { provider: engineProviderId('codex'), model: 'gpt' });
  }
});

async function collect(iterable) {
  const chunks = [];
  for await (const chunk of iterable) chunks.push(chunk);
  return chunks;
}

const finishOf = (chunks) => chunks.find((chunk) => chunk.type === 'finish')?.reason ?? null;
const message = (id, role, content, source) => ({ id, role, content, source });
const user = (id, content) => message(id, 'user', [{ type: 'text', text: content }], { kind: 'user' });
const assistant = (id, content) => message(id, 'assistant', [{ type: 'text', text: content }], { kind: 'model', provider: 'p', model: 'm' });

test('a private CLI question waits for its own session, accepts the complete form, and leaves no transcript answer', async (t) => {
  const session = fakeSession();
  const answers = [];
  let started;
  let ready = new Promise((resolve) => { started = resolve; });
  const { engine, state, dir } = makeEngine({ session, drivers: {
    codex(options) {
      const reply = options.askQuestions([
        { id: 'private', question: 'Test value?', isSecret: true, options: [{ label: 'hidden' }] },
        { id: 'choice', question: 'Choose one.', options: [{ label: 'A' }, { label: 'B' }] },
      ]);
      started();
      return {
        state: { decoded: 1, sessionId: 'private-native' }, stdout: () => '', cancel() {},
        events: (async function* () { answers.push(await reply); yield { type: 'text', text: 'received' }; return { result: { ok: true } }; })(),
      };
    },
  } });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const route = createRouteHandler({ store: state, detector: {}, runner: {}, engine });
  const endpoint = '/private-questions';
  const get = (sessionId = 'sess-1') => route({ pathname: endpoint, query: new URLSearchParams({ sessionId }) });
  const send = (body) => route({ pathname: endpoint, method: 'POST', body: { sessionId: 'sess-1', ...body } });
  const request = (signal) => ({ provider: 'agent-hub:codex', model: 'gpt', sessionId: 'sess-1', messages: [user('q1', 'go')], signal });
  const running = collect(engine.stream(request()));
  await ready;
  const { request: form } = (await get()).body;
  assert.equal((await get('other')).body.request, null);
  assert.equal(form.items[0].isSecret, true);
  assert.equal(form.items[0].options, undefined);
  assert.equal((await send({ sessionId: 'other', id: form.id, cancelled: true })).status, 409);
  assert.equal((await send({ id: form.id, answers: [{ id: 'private', custom: 'partial' }] })).status, 400);
  assert.equal((await get()).body.request.id, form.id);
  const fixture = 'PORT-FIXTURE-3241';
  assert.deepEqual((await send({ id: form.id, answers: [{ id: 'choice', selected: ['A'] }, { id: 'private', custom: fixture }] })).body, { ok: true });
  const chunks = await running;
  assert.deepEqual(answers, [{ answers: { private: [fixture], choice: ['A'] } }]);
  assert.equal((await get()).body.request, null);
  assert.equal(JSON.stringify({ chunks, events: session.log, binding: engine.bindingOf('sess-1') }).includes(fixture), false);

  const stop = new AbortController();
  ready = new Promise((resolve) => { started = resolve; });
  const cancelled = collect(engine.stream(request(stop.signal)));
  await ready;
  assert.ok((await get()).body.request);
  stop.abort();
  assert.equal(finishOf(await cancelled).kind, 'aborted');
  assert.equal((await get()).body.request, null);
});

test('a Codex usage limit carries the transcript, persists the new account and resumes the same DSH turn', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-pool-turn-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'state.json');
  const store = createStore({ file: stateFile });
  const secrets = createSecrets({ file: path.join(dir, 'secrets.json') });
  const connections = createConnections({ store, secrets });
  const native = path.join(dir, 'native');
  const backup = path.join(dir, 'backup');
  fs.mkdirSync(backup);
  fs.writeFileSync(path.join(backup, 'auth.json'), '{}');
  const nativeId = 'native-thread';
  const relative = path.join('sessions', '2026', '11', '26', `rollout-fixture-${nativeId}.jsonl`);
  const source = path.join(native, relative);
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, 'fixture transcript');
  const { connections: [next] } = connections.save({ provider: 'codex', name: 'Backup account', configDir: backup });
  connections.setPool('codex', true);
  const tick = 100_000;
  const connectionPool = createConnectionPool({ connections, environmentFor: () => ({ CODEX_HOME: native }), now: () => tick });
  const queue = [];
  const calls = [];
  const { engine } = makeEngine({ store, connections, connectionPool, drivers: {
    codex(options) {
      calls.push(options);
      if (calls.length === 1 || calls.length === 3) {
        queue.push({ done: false, value: { type: 'account-limit', window: null, resetsAt: tick + 15_000 } });
        queue.push({ done: true, value: { result: { ok: false, error: 'quota reached' } } });
      } else {
        queue.push({ done: false, value: { type: 'text', text: 'continued' } });
        queue.push({ done: true, value: { result: { ok: true } } });
      }
      return {
        state: { decoded: 1, sessionId: nativeId }, events: { next: async () => queue.shift() },
        stdout: () => '', cancel() {},
      };
    },
  } });
  const chunks = await collect(engine.stream({ provider: 'agent-hub:codex', model: 'gpt', sessionId: 'sess-1', messages: [user('q1', 'go')] }));
  assert.deepEqual(finishOf(chunks), { kind: 'stop' });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].resumeSessionId, nativeId);
  assert.equal(calls[1].prompt, 'Continue where you left off.');
  assert.equal(calls[1].env.CODEX_HOME, backup);
  assert.match(joined(chunks, 'text-delta'), /Backup account.*continued/s);
  assert.equal(fs.readFileSync(path.join(backup, relative), 'utf8'), 'fixture transcript');
  assert.equal(fs.readFileSync(path.join(backup, 'auth.json'), 'utf8'), '{}');
  assert.equal(connections.find('sess-1', 'codex').id, next.id);
  assert.equal(engine.bindingOf('sess-1').lastMessageId, 'q1');
  const persisted = createConnections({ store: createStore({ file: stateFile }), secrets });
  assert.equal(persisted.list().poolHolds['codex/'], tick + 15_000);
  assert.equal(connectionPool.status('codex').some(({ active }) => active > 0), false);

  connectionPool.clear('codex', '');
  const handBack = await collect(engine.stream({ provider: 'agent-hub:codex', model: 'gpt', sessionId: 'sess-1',
    messages: [user('q1', 'go'), user('q2', 'continue')] }));
  assert.deepEqual(finishOf(handBack), { kind: 'stop' });
  assert.equal(calls[3].resumeSessionId, nativeId);
  assert.equal(connections.find('sess-1', 'codex'), null);
  assert.equal(engine.bindingOf('sess-1').connectionKey, null);
  assert.equal(engine.bindingOf('sess-1').lastMessageId, 'q2');
});

test('Codex workspace credit failures only switch to a distinct authenticated workspace with safe input recovery', async (t) => {
  const message = 'Your workspace is out of credits. Ask your workspace owner to refill in order to continue.';
  const code = 'CODEX_WORKSPACE_CREDITS_EXHAUSTED';
  for (const scenario of [
    { name: 'rejected opening input is resent without carrying an unused thread', acceptance: 'not-accepted', switch: 'replay' },
    { name: 'rejected input to an existing thread is resent after carrying its history', acceptance: 'not-accepted', prior: true, switch: 'replay' },
    { name: 'accepted input and a completed action are continued without replay', acceptance: 'accepted', action: 'completed', switch: 'continue' },
    { name: 'a backup rejection only resends the continuation to a third workspace', acceptance: 'accepted', action: 'completed', switch: 'continue', third: true },
    { name: 'the legacy pool tries each workspace once with the named pool disabled', acceptance: 'accepted', switch: 'continue', legacy: true, third: true },
    { name: 'terminal backup failure leaves a fresh default session unbound', acceptance: 'not-accepted', terminalBackup: 'accepted' },
    { name: 'terminal backup failure restores the explicit source and its earlier history', acceptance: 'not-accepted', terminalBackup: 'not-accepted', prior: true, namedSource: true },
    { name: 'terminal backup failure preserves accepted original input on the default source', acceptance: 'accepted', terminalBackup: 'not-accepted', prior: true },
    { name: 'terminal backup failure respects a concurrent manual selection', acceptance: 'accepted', terminalBackup: 'accepted', concurrent: 'selection' },
    { name: 'terminal backup failure respects a concurrent connection revision', acceptance: 'accepted', terminalBackup: 'accepted', concurrent: 'revision' },
    { name: 'a workspace credit event supersedes an earlier usage signal', acceptance: 'not-accepted', usageFirst: true, noCandidate: true },
    { name: 'ambiguous input is never resent', acceptance: 'unknown' },
    { name: 'a tool still in progress prevents an automatic continuation', acceptance: 'accepted', action: 'running' },
    { name: 'accepted input without a migratable transcript fails', acceptance: 'accepted', noTranscript: true },
    { name: 'only unsigned, held, excluded and duplicate alternatives remain', acceptance: 'not-accepted', noCandidate: true },
    { name: 'a signed-out default is ineligible', acceptance: 'not-accepted', noCandidate: true, namedSource: true },
  ]) {
    await t.test(scenario.name, async (t) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-workspace-credits-'));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const store = createStore({ file: path.join(dir, 'state.json') });
      const connections = createConnections({ store, secrets: createSecrets({ file: path.join(dir, 'secrets.json') }) });
      const writeLogin = (home, workspace) => {
        fs.mkdirSync(home);
        fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({
          auth_mode: 'chatgpt', tokens: { account_id: workspace, access_token: 'fake-fixture-token' },
        }));
      };
      const native = path.join(dir, 'native');
      if (!scenario.namedSource) writeLogin(native, 'original-workspace');
      const add = (name, workspace) => {
        const home = path.join(dir, name);
        if (workspace) writeLogin(home, workspace);
        else {
          fs.mkdirSync(home);
          fs.writeFileSync(path.join(home, 'auth.json'), '{}');
        }
        return connections.save({ provider: 'codex', name, configDir: home }).connections.at(-1);
      };
      const namedSource = scenario.namedSource && add('source', 'original-workspace');
      if (namedSource) connections.assign('sess-1', namedSource.id);
      add('duplicate', 'original-workspace');
      add('unsigned', null);
      const held = add('held', 'held-workspace');
      const excluded = add('excluded', 'excluded-workspace');
      const backup = !scenario.noCandidate && add('backup', 'backup-workspace');
      const third = scenario.third && add('third', 'third-workspace');
      const tick = 100_000;
      connections.setPoolHold('codex', held.id, tick + 60_000, tick);
      connections.setPoolMember('codex', excluded.id, false);
      if (scenario.legacy) connections.legacyWorkspaceCredits = () => ({ enabled: true, candidates: [backup, third] });
      else connections.setPool('codex', true);
      const connectionPool = createConnectionPool({ connections, environmentFor: () => ({ CODEX_HOME: native }), now: () => tick });
      assert.equal(connectionPool.enabled('codex'), !scenario.legacy);
      const nativeId = 'credit-thread';
      const relative = path.join('sessions', '2026', '11', '26', `rollout-fixture-${nativeId}.jsonl`);
      const transcript = path.join(namedSource?.configDir ?? native, relative);
      if (scenario.prior || (scenario.acceptance === 'accepted' && !scenario.noTranscript)) {
        fs.mkdirSync(path.dirname(transcript), { recursive: true });
        fs.writeFileSync(transcript, 'fixture checkpoint with original input and any finished action');
      }
      const calls = [];
      const records = [];
      let bindingBeforeConcurrentEdit;
      let executed = 0;
      const fixtureSession = fakeSession();
      const { engine, dir: engineDir } = makeEngine({
        store, connections, connectionPool, session: fixtureSession,
        taskLimits: { record: (...args) => {
          const selected = connections.find('sess-1', 'codex');
          assert.equal(args[3], selected?.id ?? null);
          assert.equal(args[4], connections.contextEpoch('sess-1'));
          assert.equal(args[7], selected?.revision ?? null);
          records.push(args);
        } },
        drivers: { codex(options) {
          calls.push(options);
          const prior = scenario.prior && calls.length === 1;
          const firstFailure = calls.length === (scenario.prior ? 2 : 1);
          const secondFailure = scenario.third && calls.length === 2;
          const terminalBackup = scenario.terminalBackup && calls.length === (scenario.prior ? 3 : 2);
          const failed = firstFailure || secondFailure || terminalBackup;
          if (terminalBackup && scenario.concurrent) {
            bindingBeforeConcurrentEdit = engine.bindingOf('sess-1');
            if (scenario.concurrent === 'selection') connections.assign('sess-1', excluded.id);
            else connections.save({ id: backup.id, provider: backup.provider, configDir: backup.configDir, name: 'Updated backup' });
          }
          const events = [];
          if (firstFailure && scenario.action) {
            executed += 1;
            events.push({ type: 'tool-start', callId: 'run-once', name: 'Bash', input: '{"command":"fixture"}' });
            if (scenario.action === 'completed') events.push({ type: 'tool-end', callId: 'run-once', output: 'finished' });
          }
          if (failed && scenario.usageFirst) events.push({ type: 'account-limit', resetsAt: null, window: null });
          if (failed) events.push({
            type: 'account-limit', limitKind: 'workspace-credits',
            inputAcceptance: terminalBackup ? scenario.terminalBackup : secondFailure ? 'not-accepted' : scenario.acceptance,
            resetsAt: null, window: null,
          }, { type: 'error', message });
          else events.push({ type: 'text', text: prior ? 'earlier response' : 'finished the turn' });
          return {
            state: { decoded: 1, sessionId: terminalBackup ? 'other-backup-thread' : nativeId },
            events: { next: async () => events.length
              ? { done: false, value: events.shift() }
              : { done: true, value: { result: { ok: !failed, error: failed ? message : null } } } },
            stdout: () => '', cancel() {},
          };
        } },
      });
      t.after(() => fs.rmSync(engineDir, { recursive: true, force: true }));
      const request = (...messages) => ({ provider: 'agent-hub:codex', model: 'gpt', sessionId: 'sess-1', messages });
      const earlier = [user('earlier', 'Earlier request')];
      if (scenario.prior) assert.equal(finishOf(await collect(engine.stream(request(...earlier)))).kind, 'stop');
      const originalEpoch = connections.contextEpoch('sess-1');
      const original = user('credits', 'Run the fixture action exactly once');
      const chunks = await collect(engine.stream(request(...(scenario.prior ? earlier : []), original)));
      assert.equal(executed, scenario.action ? 1 : 0);
      assert.equal(connections.list().poolHolds[`codex/${namedSource?.id ?? ''}`], undefined);
      if (scenario.terminalBackup) {
        assert.equal(calls.length, scenario.prior ? 3 : 2);
        assert.equal(calls.at(-1).env.CODEX_HOME, backup.configDir);
        assert.deepEqual(byType(chunks, 'finish').map(({ reason }) => reason), [{ kind: 'error', failure: { message, code } }]);
        const assigned = connections.find('sess-1', 'codex');
        const binding = engine.bindingOf('sess-1');
        if (scenario.concurrent) {
          assert.equal(assigned.id, scenario.concurrent === 'selection' ? excluded.id : backup.id);
          if (scenario.concurrent === 'revision') assert.equal(assigned.revision, backup.revision + 1);
          assert.equal(engine.bindingOf('sess-1'), bindingBeforeConcurrentEdit);
          assert.equal(records.length, 0);
          return;
        }
        assert.equal(connections.contextEpoch('sess-1'), originalEpoch);
        assert.equal(assigned?.id ?? null, namedSource?.id ?? null);
        assert.deepEqual(records.map(args => [args[3], args[4], args[5], args[7], args[8]]), [
          [namedSource?.id ?? null, originalEpoch, null, namedSource?.revision ?? null, 'workspace-credits'],
        ]);
        if (scenario.prior) {
          assert.equal(binding.cliSessionId, nativeId);
          assert.equal(binding.connectionKey, namedSource ? `${namedSource.id}#${namedSource.revision}` : null);
          assert.equal(binding.connectionEpoch, originalEpoch);
          assert.equal(binding.lastMessageId, scenario.acceptance === 'accepted' ? 'credits' : 'earlier');
        } else {
          assert.equal(binding, null);
        }
        return;
      }
      if (!scenario.switch) {
        assert.equal(calls.length, 1);
        assert.deepEqual(finishOf(chunks), { kind: 'error', failure: { message, code } });
        assert.equal(connections.find('sess-1', 'codex')?.id ?? null, namedSource?.id ?? null);
        assert.equal(records.length, 1);
        assert.equal(records[0][5], null);
        assert.equal(records[0][8], 'workspace-credits');
        return;
      }
      assert.deepEqual(finishOf(chunks), { kind: 'stop' });
      assert.equal(records.length, 0);
      assert.equal(calls.length, scenario.prior || third ? 3 : 2);
      assert.equal(calls.at(-1).env.CODEX_HOME, (third || backup).configDir);
      assert.equal(connections.find('sess-1', 'codex').id, (third || backup).id);
      assert.equal(engine.bindingOf('sess-1').lastMessageId, 'credits');
      if (scenario.switch === 'replay') {
        assert.equal(calls.at(-1).prompt, calls.at(-2).prompt);
        assert.equal(calls.at(-1).resumeSessionId, scenario.prior ? nativeId : null);
      } else {
        assert.equal(calls.at(-1).prompt, 'Continue where you left off.');
        assert.equal(calls.at(-1).resumeSessionId, nativeId);
        assert.equal(byType(fixtureSession.log, 'tool/result').length, scenario.action ? 1 : 0);
        if (third) {
          assert.equal(calls[1].env.CODEX_HOME, backup.configDir);
          assert.equal(calls[1].prompt, 'Continue where you left off.');
          assert.equal(calls[1].resumeSessionId, nativeId);
        }
      }
      if (scenario.prior || scenario.switch === 'continue') {
        assert.equal(fs.readFileSync(path.join((third || backup).configDir, relative), 'utf8'), fs.readFileSync(transcript, 'utf8'));
      }
    });
  }
});

test('a quota switch during connection recovery resumes the new transcript and preserves delivery of steers', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-pool-recovery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore({ file: path.join(dir, 'state.json') });
  const connections = createConnections({ store, secrets: createSecrets({ file: path.join(dir, 'secrets.json') }) });
  const defaultHome = path.join(dir, 'default');
  const namedHome = path.join(dir, 'named');
  for (const home of [defaultHome, namedHome]) {
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, 'auth.json'), '{}');
  }
  const nativeId = 'recovered-thread';
  const relative = path.join('sessions', '2026', '11', '26', `rollout-fixture-${nativeId}.jsonl`);
  const source = path.join(namedHome, relative);
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, 'recovered history and delivered steer');
  const [named] = connections.save({ provider: 'codex', name: 'Named account', configDir: namedHome }).connections;
  connections.setPool('codex', true);
  const connectionPool = createConnectionPool({ connections, environmentFor: () => ({ CODEX_HOME: defaultHome }) });
  const agent = { inbox: { nextStep: [] } };
  const calls = [];
  const { engine } = makeEngine({
    store, connections, connectionPool, services: { agents: new Map([['sess-1', agent]]) },
    drivers: {
      codex(options) {
        const steers = [];
        const attempt = calls.push({ options, steers });
        const queued = [];
        return {
          state: { decoded: 1, sessionId: attempt === 1 ? 'original-thread' : nativeId },
          events: {
            next: async () => queued.shift() ?? { done: true, value: { result: { ok: attempt !== 2, error: 'quota reached' } } },
          },
          stdout: () => '',
          cancel() {},
          steer({ id }) {
            steers.push(id);
            if (attempt !== 2 || id === 'sent') {
              queued.push({ done: false, value: { type: 'steer', id, status: 'delivered' } });
            }
            if (attempt === 2 && id === 'waiting') {
              queued.push({ done: false, value: { type: 'account-limit', resetsAt: Date.now() + 60_000 } });
            }
            return { ok: true };
          },
        };
      },
    },
  });
  const request = (messages) => ({ provider: 'agent-hub:codex', model: 'gpt', sessionId: 'sess-1', messages });
  const history = [user('q1', 'Original question'), assistant('a1', 'Saved answer'), user('q2', 'Please continue')];
  await collect(engine.stream(request(history.slice(0, 1))));
  connections.assign('sess-1', named.id);
  agent.inbox.nextStep = [user('sent', 'Already delivered'), user('waiting', 'Still waiting')];
  assert.equal(finishOf(await collect(engine.stream(request(history)))).kind, 'stop');
  assert.equal(calls.length, 3);
  assert.equal(calls[1].options.resumeSessionId, null);
  assert.match(calls[1].options.prompt, /Saved answer/);
  assert.equal(calls[2].options.resumeSessionId, nativeId);
  assert.equal(calls[2].options.prompt, 'Continue where you left off.');
  assert.deepEqual(calls.map(({ steers }) => steers), [[], ['sent', 'waiting'], ['waiting']]);
  assert.equal(fs.readFileSync(path.join(defaultHome, relative), 'utf8'), 'recovered history and delivered steer');
  assert.equal(connections.find('sess-1', 'codex'), null);
  assert.deepEqual(engine.bindingOf('sess-1').steered, ['sent', 'waiting']);
  await collect(engine.stream(request([...history, ...agent.inbox.nextStep])));
  assert.equal(calls.length, 3, 'the host step does not send the steers again');
});

test('changing the named connection starts a fresh native thread and sends the previous chat as context', async () => {
  let selection = null;
  const calls = [];
  const launch = { executable: process.execPath, args: ['--fixture'], env: { CODEX_HOME: 'D:/named' }, secrets: [] };
  const connections = {
    find: () => selection,
    launch: (row) => row ? launch : null,
  };
  const { engine } = makeEngine({
    connections,
    drivers: {
      codex(options) {
        calls.push(options);
        return {
          state: { decoded: 1, sessionId: options.resumeSessionId ?? `native-${calls.length}` },
          events: { next: async () => ({ done: true, value: { result: { ok: true } } }) },
          stdout: () => '',
          cancel() {},
        };
      },
    },
  });
  const request = (messages) => ({ provider: 'agent-hub:codex', model: 'gpt', sessionId: 'sess-1', messages });
  const history = [user('q1', 'original question'), assistant('a1', 'original answer')];
  await collect(engine.stream(request(history.slice(0, 1))));
  selection = { id: 'work', revision: 1 };
  const second = user('q2', 'next question');
  await collect(engine.stream(request([...history, second])));
  await collect(engine.stream(request([...history, second, user('q3', 'same connection')])));
  assert.equal(calls[1].resumeSessionId, null);
  assert.equal(calls[1].entry.command, process.execPath);
  assert.ok(calls[1].extraArgs.includes('--fixture'));
  assert.equal(calls[1].env.CODEX_HOME, 'D:/named');
  assert.match(calls[1].prompt, /original answer/);
  assert.equal(calls[2].resumeSessionId, 'native-2');
  assert.doesNotMatch(calls[2].prompt, /original answer/);
});

test('Claude recipe commands belong to one session, harness, project, program and connection revision', async () => {
  const session = fakeSession();
  let connection = null;
  const connections = { find: () => connection, contextEpoch: () => null, launch: () => null };
  const { engine, state } = makeEngine({ session, connections, drivers: { claude() { return {
    state: { decoded: 1, sessionId: 'native', slashCommands: ['/project:build'] },
    events: { next: async () => ({ done: true, value: { result: { ok: true } } }) },
    stdout: () => '', cancel() {},
  }; } } });
  await collect(engine.stream({ provider: 'agent-hub:claude', model: 'sonnet', sessionId: 'sess-1', messages: [user('q', 'test')] }));
  assert.deepEqual(engine.recipeSlashCommands('sess-1', 'claude'), ['/project:build']);
  assert.equal(engine.recipeSlashCommands('other', 'claude'), null);
  assert.equal(engine.recipeSlashCommands('sess-1', 'glm'), null);
  connection = { id: 'another', revision: 2 };
  assert.equal(engine.recipeSlashCommands('sess-1', 'claude'), null);
  connection = null;
  // The catalogue came from one program: another executable is another context.
  state.getSection = () => ({ executablePaths: { claude: 'D:/other/claude' } });
  assert.equal(engine.recipeSlashCommands('sess-1', 'claude'), null);
  delete state.getSection;
  session.header.cwd += '-changed';
  assert.equal(engine.recipeSlashCommands('sess-1', 'claude'), null);
});

test('concurrent recipe checks share a pending probe only in the same session context', async () => {
  const session = fakeSession();
  const attempts = [];
  const { engine } = makeEngine({ session, models: { readAcpCommands() {
    return new Promise((resolve, reject) => attempts.push({ resolve, reject }));
  } } });
  const get = () => engine.recipeSlashCommands('sess-1', 'opencode');
  const first = get();
  assert.equal(get(), first);
  session.header.cwd += '-new';
  const second = get();
  assert.notEqual(second, first);
  attempts[0].resolve(['/old']);
  assert.equal(await first, null);
  attempts[1].reject(new Error('probe stopped'));
  await assert.rejects(second, /probe stopped/);
  const retry = get();
  attempts[2].resolve(['/fresh']);
  assert.deepEqual(await retry, ['/fresh']);
});

test('command inventory reads the authorized checkout and connection and exposes safe command names only', async t => {
  const cwd = path.resolve('first-checkout');
  const named = { id: 'named', revision: 1, name: 'Pi work account' };
  const launches = [];
  const { engine, dir } = makeEngine({
    installed: ['codex', 'pi', 'opencode', 'zcode'],
    connections: {
      find: (sessionId, harness) => sessionId === 'saved-session' && harness === 'pi' ? named : null,
      launch: row => row ? { env: { PI_CODING_AGENT_DIR: '/fixture/private' } } : null,
    },
    models: {
      readCodexSkills(options) {
        assert.equal(options.cwd, cwd);
        return [{ command: '/team-check', path: '/fixture/secret.md' }, { command: '/review' }];
      },
      readPiCommands(id, options) {
        launches.push([id, options]);
        return ['/team-check', 'daily', '/ghp_example', '/absolute/path', '/shell --password'];
      },
      readAcpCommands() { throw Error('Catalog unavailable'); },
    },
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const matrix = await engine.commandInventory('saved-session', { cwd });
  assert.deepEqual(matrix.harnesses, [
    { id: 'codex', name: 'Codex', status: 'ready' },
    { id: 'opencode', name: 'OpenCode', status: 'pending' },
    { id: 'pi', name: 'Pi', status: 'ready', connection: 'Pi work account' },
    { id: 'zcode', name: 'ZCode', status: 'unsupported' },
  ]);
  assert.deepEqual(matrix.rows, [
    { name: '/compact', states: { codex: 'native' } },
    { name: '/daily', states: { pi: 'discovered' } },
    { name: '/goal', states: { codex: 'native' } },
    { name: '/review', states: { codex: 'native' } },
    { name: '/team-check', states: { codex: 'discovered', pi: 'discovered' } },
  ]);
  assert.equal(matrix.truncated, false);
  assert.deepEqual(launches, [['pi', { cwd, connection: { env: { PI_CODING_AGENT_DIR: '/fixture/private' } } }]]);
  assert.doesNotMatch(JSON.stringify(matrix), /fixture|ghp_example|password|absolute/);
});

test('command inventory discards metadata and connection label changed during its probe', async t => {
  const started = Promise.withResolvers();
  const result = Promise.withResolvers();
  const cwd = path.resolve('second-checkout');
  let current = { id: 'old', revision: 1, name: 'Old account' };
  const { engine, dir } = makeEngine({
    installed: ['pi', 'codex'],
    connections: { find: (_session, id) => id === 'pi' ? current : null, launch: row => row },
    models: { readPiCommands() { started.resolve(); return result.promise; } },
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pending = engine.commandInventory('saved-session', { cwd, onlyHarness: 'pi' });
  await started.promise;
  current = { id: 'new', revision: 1, name: 'New account' };
  result.resolve(['/old-private-command']);
  assert.deepEqual(await pending, {
    harnesses: [{ id: 'pi', name: 'Pi', status: 'pending' }], rows: [], truncated: false,
  });
});

test('Codex completion is scoped, deduplicated against host commands, and shares discovery across keystrokes', async () => {
  const session = fakeSession();
  const agent = { session, options: { provider: 'agent-hub:codex' } };
  const pending = [];
  let authorized = true;
  let revision = 1;
  const { engine } = makeEngine({
    session,
    connections: {
      find: () => ({ id: 'named', revision }), launch: row => row,
    },
    services: {
      agents: { get: () => agent },
      commands: { list: actual => {
        assert.equal(actual, agent);
        return [{ name: 'goal' }, { name: 'recipes' }];
      } },
      sessionSkillCatalog: { list: ({ sessionId }) => {
        assert.equal(sessionId, 'sess-1');
        return { skills: [{ name: 'shared-skill' }] };
      } },
      remoteAccess: { allows: () => authorized },
    },
    models: { readCodexSkills(options) {
      assert.equal(options.includeDescriptions, true);
      assert.equal(options.cwd, session.header.cwd);
      const deferred = Promise.withResolvers();
      pending.push(deferred);
      return deferred.promise;
    } },
  });
  const read = () => engine.codexCompletions('sess-1');
  const first = read();
  const concurrent = read();
  await Promise.resolve();
  assert.equal(pending.length, 1);
  pending[0].resolve([
    { command: '/project-note', name: 'project-note', description: 'Write a note', path: '/private/path/SKILL.md' },
    { command: '/recipes', name: 'recipes' },
    { command: '/shared-skill', name: 'shared-skill' },
    { command: '/cli-only', name: 'cli-only' },
  ]);
  const rows = await first;
  assert.deepEqual(await concurrent, rows);
  assert.deepEqual(await read(), rows);
  assert.deepEqual(rows.map(row => row.name), ['compact', 'review', 'project-note', 'cli-only']);
  assert.deepEqual(rows[2], { name: 'project-note', description: 'Write a note', skill: true });
  revision++;
  const changed = read();
  await Promise.resolve();
  assert.equal(pending.length, 2);
  agent.options = { provider: 'agent-hub:pi' };
  pending[1].resolve([{ command: '/stale', name: 'stale' }]);
  assert.deepEqual(await changed, []);
  assert.deepEqual(await read(), []);
  authorized = false;
  await assert.rejects(read, { code: 'AGENT_HUB_NOT_FOUND' });
});

test('Pi and Oh My Pi pass published slash prompts unchanged and guard history recovery', async () => {
  for (const harness of ['pi', 'omp']) {
    const session = fakeSession();
    const calls = [];
    const agent = { session, options: { provider: engineProviderId(harness) } };
    const { engine } = makeEngine({ session, installed: [harness], services: {
      agents: { get: () => agent }, commands: { list: () => [{ name: 'model' }] },
    }, models: { ...fakeModels(), async readPiCommands(id, options) {
      assert.equal(id, harness);
      assert.equal(options.cwd, session.header.cwd);
      assert.equal(options.forCompletion, true);
      return [{ name: 'local-brief', description: 'Project brief', skill: false }];
    } }, drivers: { [harness](options) {
      calls.push(options);
      return {
        state: { decoded: 1, sessionId: `${harness}-native` },
        events: (async function* () { yield { type: 'text', text: 'ok' }; return { result: { ok: true } }; })(),
        stdout: () => '', cancel() {},
      };
    } } });
    assert.deepEqual(await engine.slashCompletions('sess-1'), {
      harness, commands: [{ name: 'local-brief', description: 'Project brief', skill: false }],
    });
    const run = (...messages) => collect(engine.stream({ provider: engineProviderId(harness), model: 'default', sessionId: 'sess-1', messages }));
    const old = user('old', 'Earlier question');
    const answer = assistant('response', 'Earlier reply');
    const blocked = await run(old, answer, user('slash-cold', '/local-brief ARG'));
    assert.equal(finishOf(blocked).failure.code, 'AGENT_HUB_ENGINE_CONNECTION');
    assert.equal(calls.length, 0);
    const restoration = user('restore', 'Continue normally');
    assert.equal(finishOf(await run(old, answer, restoration)).kind, 'stop');
    assert.match(calls[0].prompt, /Earlier reply/);
    const allowed = await run(old, answer, restoration, user('slash-ready', '/local-brief\tARG  with spaces\nand lines'));
    assert.equal(finishOf(allowed).kind, 'stop');
    assert.equal(calls[1].resumeSessionId, `${harness}-native`);
    assert.equal(calls[1].prompt, '/local-brief ARG  with spaces\nand lines');
  }
});

test('ZCode sends a native command as the app-server prompt, never wrapped, and refuses images', async (t) => {
  // `zcode.rs::zcode_prompt`: the prompt is `session/send.content`, unchanged,
  // and the app-server resolves a leading custom command itself. Wrapping the
  // line in `<user_message>` with the transcript is what loses the command.
  const session = fakeSession();
  const agent = { session, options: { provider: engineProviderId('zcode') } };
  const calls = [];
  const probes = [];
  const { engine, dir } = makeEngine({
    session, installed: ['zcode'], sandbox: 'read-only',
    services: { agents: { get: () => agent }, commands: { list: () => [] } },
    models: {
      ...fakeModels(),
      readPiCommands(id) { probes.push(['pi', id]); return null; },
      readAcpCommands(id) { probes.push(['acp', id]); return null; },
    },
    drivers: { zcode(options) {
      calls.push(options);
      return {
        state: { decoded: 1, sessionId: 'zcode-native' },
        events: (async function* () { yield { type: 'text', text: 'ok' }; return { result: { ok: true } }; })(),
        stdout: () => '', cancel() {},
      };
    } },
  });
  t.after(() => { engine.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  const run = (...messages) => collect(engine.stream({
    provider: engineProviderId('zcode'), model: 'default', sessionId: 'sess-1', messages,
  }));
  const history = [user('old', 'Earlier question'), assistant('reply', 'Earlier reply')];
  // A command cannot carry the recovered transcript: refuse it before startup
  // instead of merging the history into the command's prompt.
  const cold = await run(...history, user('cold', '/local-brief ARG'));
  assert.equal(finishOf(cold).failure.code, 'AGENT_HUB_ENGINE_CONNECTION');
  assert.equal(calls.length, 0);
  const restore = user('restore', 'Continue normally');
  assert.equal(finishOf(await run(...history, restore)).kind, 'stop');
  assert.equal(calls[0].sandbox, 'read-only', 'the read-only mode travels to the app-server');
  assert.match(calls[0].prompt, /Earlier reply/);
  // The command is the whole prompt: no briefing, transcript or `<user_message>`,
  // and no side field carries the name.
  const command = user('command', '/local-brief\tARG  with spaces\nand lines');
  assert.equal(finishOf(await run(...history, restore, command)).kind, 'stop');
  assert.equal(calls[1].prompt, '/local-brief ARG  with spaces\nand lines');
  assert.doesNotMatch(calls[1].prompt, /user_message|Earlier reply/);
  assert.equal(calls[1].slashName, undefined, 'the app-server reads the prompt text');
  assert.deepEqual(probes, [], 'ZCode publishes no slash catalogue to probe');
  // A merged batch cannot dispatch the command either: refuse it instead of
  // wrapping both messages into one ordinary prompt.
  const merged = await run(...history, restore, command,
    user('plain', 'an ordinary message'), user('second', '/local-brief TWO'));
  assert.equal(finishOf(merged).failure.code, 'AGENT_HUB_ENGINE_COMMAND');
  assert.match(finishOf(merged).failure.message, /单独发送/);
  assert.equal(calls.length, 2);
  // ZCode is text-only: an image never reaches the app-server.
  const attached = user('attached', '/local-brief ARG');
  attached.content.push({ type: 'image', attachment: { attachmentId: 'none' } });
  assert.deepEqual(finishOf(await run(...history, restore, command, attached)), {
    kind: 'error',
    failure: { message: 'This provider does not support image attachments', code: 'AGENT_HUB_ENGINE_IMAGE' },
  });
  assert.equal(calls.length, 2, 'the image was rejected before the app-server');
});

test('Claude native slash turns keep team guidance outside the user text and reject maintenance attachments', async () => {
  const session = fakeSession();
  const agent = { session, options: { provider: engineProviderId('claude') } };
  const calls = [];
  const mcp = { tools: new Map([['agent_hub_worker_start', { name: 'agent_hub_worker_start' }]]) };
  const catalog = [{ name: 'brief', description: 'Project brief', skill: true }, { name: 'usage', maintenance: true }];
  const { engine } = makeEngine({ session, installed: ['claude'], sandbox: 'workspace-write', mcp,
    services: { agents: { get: () => agent }, commands: { list: () => [] } },
    models: { ...fakeModels(), async readClaudeCommands(options, harness) {
      assert.equal(harness, 'claude');
      assert.equal(options.cwd, session.header.cwd);
      assert.equal(options.forCompletion, true);
      return catalog;
    } }, drivers: { claude(options) {
      const file = options.extraArgs[options.extraArgs.indexOf('--append-system-prompt-file') + 1];
      calls.push({ prompt: options.prompt, slashName: options.slashName, instructions: fs.readFileSync(file, 'utf8'), file });
      return {
        state: { decoded: 1, sessionId: 'claude-native' },
        events: (async function* () { yield { type: 'text', text: 'ok' }; return { result: { ok: true } }; })(),
        stdout: () => '', cancel() {},
      };
    } },
  });
  engine.setSessionTeamProfileId('sess-1', 'default');
  assert.deepEqual(await engine.slashCompletions('sess-1'), { harness: 'claude', commands: catalog });
  const run = message => collect(engine.stream({ provider: engineProviderId('claude'), model: 'default', sessionId: 'sess-1', messages: [message] }));
  const usage = user('usage', '/usage');
  usage.content.push({ type: 'image', attachment: { attachmentId: 'none' } });
  assert.match(finishOf(await run(usage)).failure.message, /移除附件/);
  // The app controls (and Claude's terminal-only commands) own these names:
  // DSH's dispatcher runs the control, so the turn says where the CLI command
  // lives instead of quietly turning `/model`, `/clear` or `/help` into text.
  for (const name of ['focus', 'model', 'clear', 'help']) {
    assert.match(finishOf(await run(user(`control-${name}`, `/${name}`))).failure.message, /终端处理/, name);
  }
  assert.equal(calls.length, 0);
  assert.equal(finishOf(await run(user('brief', '/brief ARG'))).kind, 'stop');
  assert.equal(calls[0].prompt, '/brief ARG');
  assert.equal(calls[0].slashName, 'brief');
  assert.match(calls[0].instructions, /You are the lead of this DSH Agent Hub team/);
  assert.equal(fs.existsSync(calls[0].file), false);
});

test('ACP slash commands use a single text request and enforce each CLI input constraint', async () => {
  for (const harness of ['opencode', 'kilo', 'kimi', 'commandcode']) {
    const session = fakeSession();
    const calls = [];
    const agent = { session, options: { provider: engineProviderId(harness) } };
    const commands = [{ name: 'project-brief', description: 'Brief the project', skill: false }];
    const { engine } = makeEngine({ session, installed: [harness],
      services: { agents: { get: () => agent }, commands: { list: () => [] } },
      models: { ...fakeModels(), async readAcpCommands(name, options) {
        assert.equal(name, harness);
        assert.equal(options.cwd, session.header.cwd);
        assert.equal(options.forCompletion, true);
        return commands;
      } }, drivers: { [harness](options) {
        calls.push(options);
        return {
          state: { decoded: 1, sessionId: `${harness}-native` },
          events: (async function* () { yield { type: 'text', text: 'ok' }; return { result: { ok: true } }; })(),
          stdout: () => '', cancel() {},
        };
      } },
    });
    assert.deepEqual(await engine.slashCompletions('sess-1'), { harness, commands });
    const run = message => collect(engine.stream({ provider: engineProviderId(harness), model: 'default', sessionId: 'sess-1', messages: [message] }));
    const attached = user('attached', '/project-brief ARG');
    attached.content.push({ type: 'image', attachment: { attachmentId: 'none' } });
    assert.match(finishOf(await run(attached)).failure.message, /移除附件/);
    assert.equal(calls.length, 0);
    const multiline = await run(user('plain', '/project-brief\tARG\nline  two'));
    if (harness === 'commandcode') {
      assert.match(finishOf(multiline).failure.message, /同一行/);
      assert.equal(calls.length, 0);
      assert.equal(finishOf(await run(user('single', '/project-brief\tARG  more'))).kind, 'stop');
      assert.equal(calls[0].prompt, '/project-brief ARG  more');
    } else {
      assert.equal(finishOf(multiline).kind, 'stop');
      assert.equal(calls[0].prompt, '/project-brief ARG\nline  two');
    }
    assert.equal(calls[0].slashName, 'project-brief');
  }
});

test('every ACP harness except DeepSeek opens its turn on the native slash channel', async () => {
  // `ACP_HARNESSES` is `Object.keys(ACP_LAUNCH)`, and the engine derives its
  // slash set from the same table: a new ACP harness cannot be forgotten.
  assert.deepEqual(Object.keys(ACP_LAUNCH), [
    'opencode', 'antigravity', 'grok', 'deepseek', 'commandcode', 'cline',
    'kilo', 'github-copilot', 'devin', 'hermes', 'kimi', 'minimax',
  ]);
  for (const harness of Object.keys(ACP_LAUNCH)) {
    const session = fakeSession();
    const agent = { session, options: { provider: engineProviderId(harness) } };
    const calls = [];
    const probes = [];
    const { engine, dir } = makeEngine({
      session, installed: [harness], sandbox: 'workspace-write',
      services: { agents: { get: () => agent }, commands: { list: () => [] } },
      models: { ...fakeModels(), readAcpCommands(name, options) {
        assert.equal(options.forCompletion, true);
        probes.push(name);
        return [{ name: 'fixture-command', description: 'Fixture command' }];
      } },
      drivers: { [harness](options) {
        calls.push(options);
        return {
          state: { decoded: 1, sessionId: 'native' },
          events: (async function* () { yield { type: 'text', text: 'ok' }; return { result: { ok: true } }; })(),
          stdout: () => '', cancel() {},
        };
      } },
    });
    const finished = finishOf(await collect(engine.stream({
      provider: engineProviderId(harness), model: 'default', sessionId: 'sess-1',
      messages: [user('cmd', '/fixture-command\tARG one')],
    })));
    assert.equal(finished.kind, 'stop', `${harness}: ${JSON.stringify(finished)}`);
    assert.equal(calls.length, 1, harness);
    if (harness === 'deepseek') {
      // DeepSeek scans skill markers from the whole prompt (team guidance and a
      // read-only prefix ride along), so the engine keeps it off the ACP slash
      // path and lets its own skill catalogue drive. The text is untouched,
      // tabs included, because nothing rebuilds it as a command line.
      assert.equal(calls[0].prompt, '/fixture-command\tARG one', harness);
      assert.equal(calls[0].slashName, undefined);
      assert.deepEqual(probes, [], 'DeepSeek reads its skill directories, not the ACP command catalogue');
    } else {
      assert.equal(calls[0].prompt, '/fixture-command ARG one', harness);
      assert.equal(calls[0].slashName, 'fixture-command', harness);
      assert.deepEqual(probes, [harness], harness);
    }
    engine.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('native terminal entries follow the current console scope, preserve ACP and host precedence, and never start a turn', async t => {
  for (const harness of ['kimi', 'claude']) {
    const session = fakeSession();
    const messages = [];
    session.deriveMessages = () => messages;
    const provider = engineProviderId(harness);
    const agent = { session, options: { provider, model: 'default' } };
    const native = { name: 'status', description: 'Current status' };
    const terminal = harness === 'kimi' ? 'editor' : 'terminal-brief';
    const catalog = [native, { name: 'help', description: 'CLI help' }];
    if (harness === 'claude') catalog.push({ name: terminal, description: 'Interactive only', terminalOnly: true });
    let launches = 0;
    let probes = 0;
    const read = async options => {
      probes++;
      return options.forCompletion ? catalog : ['/status'];
    };
    const { engine, dir } = makeEngine({ session, installed: [harness], sandbox: 'workspace-write',
      services: { agents: { get: () => agent }, commands: { list: () => [{ name: 'console' }, { name: 'help' }] } },
      models: { ...fakeModels(), readAcpCommands: (_id, options) => read(options), readClaudeCommands: read },
      drivers: { [harness]() { launches++; throw new Error('No native turn expected'); } },
    });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const listed = (await engine.slashCompletions('sess-1')).commands;
    assert.deepEqual(listed.filter(row => !row.terminalOnly), [native]);
    assert.ok(listed.some(row => row.name === terminal && row.terminalOnly));
    assert.equal(listed.some(row => row.name === 'help' || row.name === 'console'), false);
    const onlyTerminal = { terminalOnly: true };
    assert.deepEqual((await engine.slashCompletions('sess-1', null, onlyTerminal)).commands, listed.filter(row => row.terminalOnly));
    assert.deepEqual(await engine.recipeSlashCommands('sess-1', harness), ['/status']);
    const run = await collect(engine.stream({ provider, model: 'default', sessionId: 'sess-1', messages: [user('x', '/' + terminal)] }));
    assert.match(finishOf(run).failure.message, new RegExp('/console /' + terminal));
    assert.equal(launches, 0);
    messages.push(user('prior', 'Unavailable history'));
    const before = probes;
    assert.deepEqual((await engine.slashCompletions('sess-1', null, onlyTerminal)).commands, []);
    assert.equal(probes, before);
  }
});

test('Muse completion dispatches a skill with exact arguments after recovering the conversation', async () => {
  const session = fakeSession();
  const agent = { session, options: { provider: engineProviderId('muse') } };
  const command = { name: 'project-note', description: 'Write notes', skill: true };
  const calls = [];
  const { engine } = makeEngine({ session, installed: ['muse'],
    services: { agents: { get: () => agent }, commands: { list: () => [] } },
    models: { ...fakeModels(), async readMuseCommands(options) {
      assert.equal(options.cwd, session.header.cwd);
      assert.equal(options.forCompletion, true);
      return [command];
    } }, drivers: { muse(options) {
      calls.push(options);
      return {
        state: { decoded: 1, sessionId: 'muse-native' },
        events: (async function* () { yield { type: 'text', text: 'ok' }; return { result: { ok: true } }; })(),
        stdout: () => '', cancel() {},
      };
    } },
  });
  assert.deepEqual(await engine.slashCompletions('sess-1'), { harness: 'muse', commands: [command] });
  const run = (...messages) => collect(engine.stream({ provider: engineProviderId('muse'), model: 'default', sessionId: 'sess-1', messages }));
  const history = [user('old', 'Previous question'), assistant('answer', 'Previous answer')];
  const slash = user('slash', '/project-note\tARG  followed\nby a line');
  assert.equal(finishOf(await run(...history, slash)).failure.code, 'AGENT_HUB_ENGINE_CONNECTION');
  assert.equal(calls.length, 0);
  const ordinary = user('ordinary', 'Restore this project conversation');
  await run(...history, ordinary);
  assert.match(calls[0].prompt, /Previous answer/);
  assert.equal(finishOf(await run(...history, ordinary, slash)).kind, 'stop');
  assert.equal(calls[1].resumeSessionId, 'muse-native');
  assert.equal(calls[1].prompt, '');
  assert.deepEqual(calls[1].museSkill, { selector: 'project-note', arguments: 'ARG  followed\nby a line' });
});

test('a native command the cached catalogue does not list still opens the CLI slash channel', async () => {
  // The catalogue is a completion aid, not the dispatcher: a CLI resolves a
  // leading `/name` itself. Wrapping the line in `<user_message>` with the team
  // briefing (or a recovered transcript) is exactly what no CLI dispatcher can
  // see, so an unlisted/unavailable command must keep its native shape.
  for (const harness of ['claude', 'pi', 'opencode', 'muse']) {
    const session = fakeSession();
    const agent = { session, options: { provider: engineProviderId(harness) } };
    const calls = [];
    const empty = [];
    const mcp = { tools: new Map([['agent_hub_worker_start', { name: 'agent_hub_worker_start' }]]) };
    const { engine, dir } = makeEngine({
      session, installed: [harness], sandbox: 'workspace-write', mcp,
      services: { agents: { get: () => agent }, commands: { list: () => [] } },
      models: {
        ...fakeModels(),
        async readClaudeCommands() { return empty; },
        async readPiCommands() { return empty; },
        async readAcpCommands() { return empty; },
        async readMuseCommands() { return empty; },
      },
      drivers: { [harness](options) {
        // The scratch prompt files live only for the turn: read them now.
        const promptFlag = options.extraArgs?.indexOf('--append-system-prompt-file') ?? -1;
        const file = promptFlag === -1 ? '' : options.extraArgs[promptFlag + 1];
        calls.push({ ...options, instructionsText: options.instructions ? fs.readFileSync(options.instructions, 'utf8') : '',
          briefingText: file ? fs.readFileSync(file, 'utf8') : '' });
        return {
          state: { decoded: 1, sessionId: `${harness}-native` },
          events: (async function* () { yield { type: 'text', text: 'ok' }; return { result: { ok: true } }; })(),
          stdout: () => '', cancel() {},
        };
      } },
    });
    try {
      engine.setSessionTeamProfileId('sess-1', 'default');
      const run = message => collect(engine.stream({ provider: engineProviderId(harness), model: 'default', sessionId: 'sess-1', messages: [message] }));
      const finished = finishOf(await run(user('command', '/custom-skill\tARG  two\nline')));
      assert.equal(finished.kind, 'stop', `${harness}: ${JSON.stringify(finished)}`);
      assert.equal(calls.length, 1, harness);
      assert.equal(calls[0].prompt, '/custom-skill ARG  two\nline', `${harness}: the command opens the prompt`);
      assert.doesNotMatch(calls[0].prompt, /user_message|lead of this DSH/, `${harness}: the briefing never wraps a command`);
      if (harness === 'claude' || harness === 'opencode') assert.equal(calls[0].slashName, 'custom-skill', harness);
      if (harness === 'claude') assert.match(calls[0].briefingText, /lead of this DSH Agent Hub team/, 'Claude keeps the briefing in its side channel');
      if (harness === 'pi') assert.match(calls[0].instructionsText, /lead of this DSH Agent Hub team/, 'Pi keeps the briefing in its side channel');
      if (harness === 'muse') assert.equal(calls[0].museSkill, undefined, 'Muse resolves the leading skill against its own catalogue');
    } finally {
      engine.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('a Codex native command queued while a turn runs is held for its own turn, never steered as text', async (t) => {
  const session = fakeSession();
  const opening = user('opening', 'Start.');
  const command = user('queued-command', '/compact');
  const agent = { inbox: { nextStep: [command] } };
  const steers = [];
  const calls = [];
  const { engine, dir } = makeEngine({
    session, installed: ['codex'], services: { agents: { get: () => agent } },
    drivers: { codex(options) {
      calls.push(options);
      return {
        state: { decoded: 1, sessionId: 'codex-native' }, stdout: () => '', cancel() {},
        steer(input) { steers.push(input); return { ok: true }; },
        events: (async function* () { yield { type: 'text', text: 'Running.' }; return { result: { ok: true } }; })(),
      };
    } },
  });
  t.after(() => { engine.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  const call = messages => ({ provider: engineProviderId('codex'), model: 'gpt', sessionId: 'sess-1', messages });
  assert.deepEqual(finishOf(await collect(engine.stream(call([opening])))), { kind: 'stop' });
  assert.deepEqual(steers, [], 'the command was not injected into the running model turn');
  assert.deepEqual(engine.bindingOf('sess-1').steered, [], 'nothing was claimed as delivered');
  assert.deepEqual(agent.inbox.nextStep.map(message => message.id), [command.id], 'it stays queued for its own turn');

  // DSH opens that step after the turn: the command is then its turn's opening text.
  session.append('step/end', { turn: 1, step: 1 });
  session.append('user/message', { id: command.id, content: command.content });
  session.append('step/start', { turn: 1, step: 2 });
  assert.deepEqual(finishOf(await collect(engine.stream(call([opening, assistant('a1', 'Running.'), command])))), { kind: 'stop' });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].prompt, '/compact', 'the native command opens the next turn');
  assert.deepEqual(steers, []);

  // Prose that merely starts with a single slash segment is still an ordinary steer.
  agent.inbox.nextStep.splice(0); // DSH claimed the command at its step boundary
  const prose = user('prose', '/tmp/notes are not a command');
  agent.inbox.nextStep.push(prose);
  const proseTurn = finishOf(await collect(engine.stream(call([opening, assistant('a1', 'Running.'), command]))));
  assert.deepEqual(proseTurn, { kind: 'stop' });
  assert.equal(calls.length, 3);
  assert.deepEqual(steers, [{ id: prose.id, text: '/tmp/notes are not a command' }]);
});

test('a native command merged with another fresh message is refused instead of becoming a prompt', async () => {
  for (const harness of ['pi', 'claude']) {
    const session = fakeSession();
    const calls = [];
    const agent = { session, options: { provider: engineProviderId(harness) } };
    const catalog = [{ name: 'local-brief', description: 'Brief' }];
    const { engine, dir } = makeEngine({
      session, installed: [harness], services: { agents: { get: () => agent }, commands: { list: () => [] } },
      models: {
        ...fakeModels(),
        readPiCommands() { return catalog; },
        readClaudeCommands() { return catalog; },
      },
      drivers: { [harness](options) {
        calls.push(options);
        return {
          state: { decoded: 1, sessionId: `${harness}-native` },
          events: (async function* () { yield { type: 'text', text: 'ok' }; return { result: { ok: true } }; })(),
          stdout: () => '', cancel() {},
        };
      } },
    });
    const call = messages => ({ provider: engineProviderId(harness), model: 'm', sessionId: 'sess-1', messages });
    assert.deepEqual(finishOf(await collect(engine.stream(call([user('q1', 'hello')])))), { kind: 'stop' }, harness);
    const reply = assistant('a1', 'hi');
    const finished = finishOf(await collect(engine.stream(call([
      user('q1', 'hello'), reply, user('p1', 'an ordinary message'), user('p2', '/local-brief ARG'),
    ]))));
    assert.equal(finished.kind, 'error', harness);
    assert.equal(finished.failure.code, 'AGENT_HUB_ENGINE_COMMAND', harness);
    assert.match(finished.failure.message, /单独发送/, harness);
    assert.equal(calls.length, 1, `${harness}: the merged command started no second CLI turn`);
    engine.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the menu keeps a host command name, while a host skill does not stop the CLI command', async (t) => {
  const session = fakeSession();
  const agent = { session, options: { provider: engineProviderId('pi') } };
  const calls = [];
  const { engine, dir } = makeEngine({
    session, installed: ['pi'],
    services: {
      agents: { get: () => agent },
      commands: { list: () => [{ name: 'model' }, { name: 'shared' }] },
      sessionSkillCatalog: { list: () => ({ skills: [{ name: 'brief' }] }) },
    },
    models: { ...fakeModels(), async readPiCommands() {
      return [{ name: 'brief', description: 'Brief' }, { name: 'shared', description: 'Shared' }, { name: 'cli-only', description: 'Only' }];
    } },
    drivers: { pi(options) {
      calls.push(options);
      return {
        state: { decoded: 1, sessionId: 'pi-native' },
        events: (async function* () { yield { type: 'text', text: 'ok' }; return { result: { ok: true } }; })(),
        stdout: () => '', cancel() {},
      };
    } },
  });
  t.after(() => { engine.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  // A registered host command runs before the prompt exists, so the CLI's
  // same-named command cannot be offered. A host skill dispatches nothing.
  assert.deepEqual((await engine.slashCompletions('sess-1')).commands.map(row => row.name), ['cli-only']);
  const sent = await collect(engine.stream({ provider: engineProviderId('pi'), model: 'm', sessionId: 'sess-1', messages: [user('cmd', '/brief ARG')] }));
  assert.deepEqual(finishOf(sent), { kind: 'stop' });
  assert.equal(calls[0].prompt, '/brief ARG', 'the CLI catalogue owns the name in execution');
  assert.equal(calls[0].slashName, undefined, 'Pi dispatches the command from the prompt text');
});

test('a failed completion probe is retried after its short expiry, not pinned as an empty menu', async (t) => {
  const session = fakeSession();
  const agent = { session, options: { provider: engineProviderId('opencode') } };
  let clock = 1_000_000;
  let probes = 0;
  const { engine, dir } = makeEngine({
    session, installed: ['opencode'], now: () => clock,
    services: { agents: { get: () => agent }, commands: { list: () => [] } },
    models: { ...fakeModels(), readAcpCommands() {
      probes += 1;
      return probes === 1 ? null : [{ name: 'brief', description: 'Brief' }];
    } },
  });
  t.after(() => { engine.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  assert.deepEqual(await engine.slashCompletions('sess-1'), { harness: 'opencode', commands: [] });
  clock += 1_999;
  assert.deepEqual(await engine.slashCompletions('sess-1'), { harness: 'opencode', commands: [] });
  assert.equal(probes, 1, 'the failed read is shared until its 2 s expiry');
  clock += 2;
  assert.deepEqual((await engine.slashCompletions('sess-1')).commands.map(row => row.name), ['brief']);
  assert.equal(probes, 2, 'the menu recovers without waiting for the 30 s success lifetime');
  clock += 29_000;
  assert.deepEqual((await engine.slashCompletions('sess-1')).commands.map(row => row.name), ['brief']);
  assert.equal(probes, 2, 'a successful read is shared for 30 s');
  clock += 1_001;
  await engine.slashCompletions('sess-1');
  assert.equal(probes, 3);
});

test('a native catalogue update reported by the driver invalidates the completion menu', async (t) => {
  const session = fakeSession();
  const agent = { session, options: { provider: engineProviderId('opencode') } };
  const catalogs = [[{ name: 'brief', description: 'Brief' }], [{ name: 'brief', description: 'Brief' }, { name: 'fresh', description: 'Fresh' }]];
  let probes = 0;
  const { engine, dir } = makeEngine({
    session, installed: ['opencode'],
    services: { agents: { get: () => agent }, commands: { list: () => [] } },
    models: { ...fakeModels(), readAcpCommands() {
      const value = catalogs[Math.min(probes, catalogs.length - 1)];
      probes += 1;
      return value;
    } },
    drivers: { opencode(options) {
      // The conversation's own native session reports `commands_changed`.
      return {
        state: { decoded: 1, sessionId: 'native', slashCommands: options.prompt === 'first' ? ['/brief'] : ['/brief', '/fresh'] },
        events: (async function* () { yield { type: 'text', text: 'ok' }; return { result: { ok: true } }; })(),
        stdout: () => '', cancel() {},
      };
    } },
  });
  t.after(() => { engine.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  const call = messages => ({ provider: engineProviderId('opencode'), model: 'm', sessionId: 'sess-1', messages });
  const first = user('first', 'first');
  await collect(engine.stream(call([first])));
  assert.deepEqual((await engine.slashCompletions('sess-1')).commands.map(row => row.name), ['brief']);
  assert.equal(probes, 1);
  await collect(engine.stream(call([first, assistant('a1', 'ok'), user('second', 'second')])));
  assert.deepEqual((await engine.slashCompletions('sess-1')).commands.map(row => row.name), ['brief', 'fresh'],
    'the changed native catalogue is not served from the 30 s cache');
  assert.equal(probes, 2);
});

test('DeepSeek completion uses its named skill directory and only fresh user text can activate skills', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-deepseek-slash-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const named = path.join(dir, 'named-agents');
  const command = path.join(named, 'skills', 'local-brief', 'SKILL.md');
  fs.mkdirSync(path.dirname(command), { recursive: true });
  fs.writeFileSync(command, '---\nname: local-brief\ndescription: Write a local brief\n---\nSKILL BODY');
  const env = { DSH_HOME: path.join(dir, 'empty'), DSH_AGENTS_HOME: named };
  const session = fakeSession();
  session.header.cwd = dir;
  const agent = { session, options: { provider: engineProviderId('deepseek') } };
  const launches = [];
  const { engine } = makeEngine({ session, installed: ['deepseek'],
    connections: { find: () => ({ id: 'named', revision: 1 }), launch: () => ({ env, args: [] }) },
    services: { agents: { get: () => agent }, commands: { list: () => [] } },
    drivers: { deepseek(options) {
      launches.push(options);
      return {
        state: { decoded: 1, sessionId: 'deepseek-native' },
        events: (async function* () { yield { type: 'text', text: 'ok' }; return { result: { ok: true } }; })(),
        stdout: () => '', cancel() {},
      };
    } },
  });
  assert.deepEqual(await engine.slashCompletions('sess-1'), {
    harness: 'deepseek', commands: [{ name: 'local-brief', description: 'Write a local brief', skill: true }],
  });
  const messages = [user('old', 'Earlier /old-skill example'), assistant('reply', 'Done'), user('active', '/local-brief ARG')];
  const options = { provider: engineProviderId('deepseek'), model: 'default', sessionId: 'sess-1', messages };
  assert.equal(finishOf(await collect(engine.stream(options))).kind, 'stop');
  assert.ok(launches[0].prompt.includes('Earlier \\/old-skill example'));
  assert.ok(launches[0].prompt.includes('\n/local-brief ARG\n'));
  assert.equal(finishOf(await collect(engine.stream({ ...options, purpose: 'session-title' }))).kind, 'stop');
  assert.ok(launches[1].prompt.includes('Earlier \\/old-skill example'));
  assert.doesNotMatch(launches[1].prompt, /(^|\s)\/local-brief(?=\s|$)/);
});

test('DeepSeek replaces an older named binding and carries history across permission changes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-deepseek-policy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessionFile = path.join(dir, 'engine-sessions.json');
  fs.writeFileSync(sessionFile, JSON.stringify({ sessions: { 'sess-1': {
    adapter: 'deepseek', cliSessionId: 'legacy#workspace-write',
    connectionKey: 'named#1', connectionEpoch: 'named-context', lastMessageId: 'old',
  } } }));
  let sandbox = 'workspace-write';
  let fail = true;
  const launches = [];
  const engine = createEngine({
    sessionFile, store: { file: path.join(dir, 'state.json'), get: () => ({}) },
    detector: fakeDetector(['deepseek']), models: fakeModels(), runner: fakeRunner(async () => []),
    connections: {
      find: () => ({ id: 'named', revision: 1 }), contextEpoch: () => 'named-context',
      launch: () => ({ env: { DSH_PERMISSION_MODE: 'danger-full-access' }, args: [] }),
    },
    drivers: { deepseek(options) {
      launches.push(options);
      return {
        state: { decoded: 1, sessionId: sandbox === 'read-only' ? 'new-plan#read-only' : 'new-edit#workspace-write' },
        events: (async function* () { return { result: { ok: !fail, error: fail ? 'stopped' : null } }; })(),
        stdout: () => '', cancel() {},
      };
    } },
  });
  const session = fakeSession();
  const services = { sessions: { get: () => session }, sandboxPolicy: { resolve: () => ({ mode: sandbox }) } };
  engine.attach({ get: name => services[name] });
  const run = (...messages) => collect(engine.stream({ provider: engineProviderId('deepseek'), model: 'default', sessionId: 'sess-1', messages }));
  const history = [user('old', 'Past user request'), assistant('reply', 'Past response')];
  const current = user('current', 'Current question');
  assert.equal(finishOf(await run(...history, current)).kind, 'error');
  assert.equal(engine.bindingOf('sess-1').cliSessionId, 'legacy#workspace-write');
  assert.equal(launches[0].resumeSessionId, null);
  fail = false;
  assert.equal(finishOf(await run(...history, current)).kind, 'stop');
  assert.match(launches[1].prompt, /Past response/);
  assert.equal(launches[1].resumeSessionId, null);
  assert.equal(engine.bindingOf('sess-1').deepseekSandboxVerified, true);
  const next = user('next', 'Follow-up');
  await run(...history, current, next);
  assert.equal(launches[2].resumeSessionId, 'new-edit#workspace-write');
  sandbox = 'read-only';
  const plan = user('plan', 'Plan this');
  await run(...history, current, next, plan);
  assert.equal(launches[3].resumeSessionId, null);
  assert.match(launches[3].prompt, /Past response/);
  assert.match(launches[3].prompt, /Follow-up/);
  await run(...history, current, next, plan, user('later', 'Keep planning'));
  assert.equal(launches[4].resumeSessionId, 'new-plan#read-only');
});

test('deleting an assigned connection invalidates even a cached default thread and retries recovery after failure', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-connection-reset-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore({ file: path.join(dir, 'state.json') });
  const connections = createConnections({ store, secrets: createSecrets({ file: path.join(dir, 'secrets.json') }) });
  const [connection] = connections.save({ provider: 'codex', name: 'Temporary' }).connections;
  const calls = [];
  const { engine } = makeEngine({ store, connections, drivers: {
    codex(options) {
      const index = calls.push(options);
      return {
        state: { decoded: 1, sessionId: options.resumeSessionId ?? `native-${index}` },
        events: { next: async () => ({ done: true, value: { result: { ok: index !== 2, error: index === 2 ? 'startup failed' : null } } }) },
        stdout: () => '', cancel() {},
      };
    },
  } });
  const request = (messages) => ({ provider: 'agent-hub:codex', model: 'gpt', sessionId: 'sess-1', messages });
  const history = [user('q1', 'Original question'), assistant('a1', 'Saved answer')];
  await collect(engine.stream(request(history.slice(0, 1))));
  connections.assign('sess-1', connection.id);
  connections.remove(connection.id);
  assert.match(engine.codexCommand('sess-1', 'compact').error, /restore the conversation/);
  const blocked = await collect(engine.stream(request([...history, user('cmd', '/compact')])));
  assert.equal(finishOf(blocked).kind, 'error');
  assert.equal(calls.length, 1);
  const failed = user('q2', 'Please continue');
  await collect(engine.stream(request([...history, failed])));
  assert.equal(engine.bindingOf('sess-1').cliSessionId, 'native-1');
  const latest = user('q3', 'Try again');
  await collect(engine.stream(request([...history, failed, latest])));
  await collect(engine.stream(request([...history, failed, latest, user('q4', 'Next')])));
  assert.deepEqual(calls.map(({ resumeSessionId }) => resumeSessionId), [null, null, null, 'native-3']);
  assert.match(calls[1].prompt, /Saved answer/);
  assert.match(calls[2].prompt, /Saved answer.*Please continue.*Try again/s);
  assert.doesNotMatch(calls[3].prompt, /Saved answer/);
});

test('cross-CLI model selections invalidate Codex context before a send and keep history for recovery', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-provider-context-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = createStore({ file: path.join(root, 'state.json') });
  const secrets = createSecrets({ file: path.join(root, 'secrets.json') });
  const connections = createConnections({ store, secrets });
  const sessionId = 'sess-1';
  const session = Object.assign(fakeSession(), { id: sessionId });
  const codexProvider = engineProviderId('codex');
  const piProvider = engineProviderId('pi');
  const [named] = connections.save({ provider: 'codex', name: 'Saved Codex' }).connections;
  connections.assign(sessionId, named.id);
  const epoch = connections.contextEpoch(sessionId);
  store.setSection('codexSettings', { [sessionId]: { plan: true, fast: true, connectionEpoch: epoch } });
  const goal = { objective: 'Original objective', status: 'paused', tokensUsed: 3 };
  const calls = [];
  const drivers = {
    codex(options) {
      calls.push(options);
      return {
        state: { decoded: 1, sessionId: options.resumeSessionId ?? `native-${calls.length}`, goal: calls.length === 1 ? goal : null },
        events: (async function* () { return { result: { ok: true } }; })(),
        stdout: () => '', cancel() {},
      };
    },
  };
  const history = [user('q1', 'Original prompt'), assistant('a1', 'Recovered answer')];
  const request = (messages, model = 'gpt') => ({ provider: codexProvider, model, sessionId, messages });
  const { engine, dir } = makeEngine({ session, store, connections, drivers });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await collect(engine.stream(request(history.slice(0, 1))));
  assert.equal(calls[0].codexSettings.fast, true);

  const observe = (type, provider, model) => engine.observeModelSelection(session, session.append(type, { provider, model }));
  observe('request/header', piProvider, 'suggestion');
  observe('model/selection', codexProvider, 'gpt-alt');
  assert.equal(connections.contextEpoch(sessionId), epoch);
  assert.deepEqual(engine.codexTaskState(sessionId).goal, goal);

  observe('model/selection', piProvider, 'pi-model');
  assert.equal(engine.codexTaskState(sessionId).goal, null);
  observe('model/selection', codexProvider, 'gpt-alt');
  assert.notEqual(connections.contextEpoch(sessionId), epoch);
  assert.equal(connections.find(sessionId, 'codex').id, named.id);
  assert.match(engine.codexCommand(sessionId, 'compact').error, /restore the conversation/);

  const reopenedStore = createStore({ file: store.file });
  const reopenedConnections = createConnections({ store: reopenedStore, secrets });
  const reopened = createEngine({
    store: reopenedStore, connections: reopenedConnections, detector: fakeDetector(),
    runner: fakeRunner(async () => []), models: fakeModels(), drivers,
    sessionFile: path.join(dir, 'engine-sessions.json'),
  });
  assert.equal(reopened.codexTaskState(sessionId).goal, null);
  const followup = user('q2', 'First send after switching back');
  await collect(reopened.stream(request([...history, followup], 'gpt-alt')));
  assert.equal(calls[1].resumeSessionId, null);
  assert.equal(calls[1].codexSettings, undefined);
  assert.match(calls[1].prompt, /Recovered answer/);
  await collect(reopened.stream(request([...history, followup, user('q3', 'Next prompt')], 'gpt-alt')));
  assert.equal(calls[2].resumeSessionId, 'native-2');
  assert.doesNotMatch(calls[2].prompt, /Recovered answer/);
});

test('Codex child details stay in the owning session and survive reloading its binding', async () => {
  const child = {
    id: 'child', name: 'Check version', parent: 'native', status: 'completed',
    prompt: 'Check Node', response: 'Version confirmed.',
    tools: [{ id: 'command', name: 'Bash', status: 'completed', input: 'node --version', output: 'v22.19.0' }],
  };
  const unfinishedTool = { id: 'pending', name: 'Bash', status: 'running', input: 'node --version', output: '' };
  const waiting = { id: 'waiting', name: 'Pending check', parent: 'native', status: 'waiting', response: '', tools: [unfinishedTool] };
  const finishedWithOpenTool = { ...child, tools: [...child.tools, unfinishedTool] };
  let reportedChildren = [finishedWithOpenTool, waiting];
  let result = { ok: true };
  const { engine, dir, state } = makeEngine({
    drivers: { codex: () => ({
      state: { decoded: 1, sessionId: 'native', children: new Map(reportedChildren.map((row) => [row.id, row])) },
      events: { next: async () => ({ done: true, value: { result } }) },
      stdout: () => '',
      cancel() {},
    }) },
  });
  const request = (messages) => ({ provider: 'agent-hub:codex', model: 'gpt', sessionId: 'sess-1', messages });
  await collect(engine.stream(request([user('q1', 'go')])));
  const summary = { id: child.id, name: child.name, number: 1, status: child.status, parent: child.parent };
  const stopped = { id: waiting.id, name: waiting.name, number: 2, status: 'stopped', parent: waiting.parent };
  assert.deepEqual(engine.codexTaskState('sess-1').childThreads, [summary, stopped]);
  const reopened = createEngine({
    store: state, detector: fakeDetector(), runner: fakeRunner(async () => []), models: fakeModels(),
    sessionFile: path.join(dir, 'engine-sessions.json'),
  });
  const failedTool = { ...unfinishedTool, status: 'failed' };
  assert.deepEqual(reopened.codexTaskState('sess-1', child.id).tools, [...child.tools, failedTool]);
  assert.deepEqual(reopened.codexTaskState('sess-1', waiting.id).tools, [failedTool]);
  assert.equal(reopened.codexTaskState('sess-1', waiting.id).status, 'stopped');
  assert.equal(reopened.codexTaskState('sess-1', waiting.id).number, 2);
  assert.equal(reopened.codexTaskState('different-session', child.id), null);
  reportedChildren = [waiting, finishedWithOpenTool];
  result = { ok: false, error: 'parent failed' };
  const failed = await collect(engine.stream(request([user('q1', 'go'), user('q2', 'fail')])));
  assert.equal(finishOf(failed).kind, 'error');
  assert.equal(engine.codexTaskState('sess-1', waiting.id).status, 'failed');
  assert.equal(engine.codexTaskState('sess-1', waiting.id).number, 2);
  assert.equal(engine.codexTaskState('sess-1', child.id).number, 1);
  assert.equal(engine.codexTaskState('sess-1', child.id).status, 'completed');
  result = { ok: false, cancelled: true };
  const aborted = await collect(engine.stream(request([user('q1', 'go'), user('q2', 'fail'), user('q3', 'cancel')])));
  assert.equal(finishOf(aborted).kind, 'aborted');
  assert.equal(engine.codexTaskState('sess-1', waiting.id).status, 'stopped');
});

test('Idle Codex goal controls preserve a literal budget option in the objective', async () => {
  const queued = [];
  const { engine } = makeEngine({ services: {
    agents: { get: () => ({ options: { provider: engineProviderId('codex') }, followup: (message) => queued.push(message) }) },
  } });
  const objective = '--tokens=17 keep this literal\nSecond line';
  for (const tokenBudget of [null, 500]) {
    const answer = await engine.codexGoalAction('sess-1', 'set', objective, tokenBudget);
    assert.equal(answer.queued, true);
    const protocol = createCodexProtocol({ prompt: queued.shift().content[0].text });
    const request = protocol.receive({ id: 2, result: { thread: { id: 'thread' } } }).write[0];
    assert.equal(request.method, 'thread/goal/set');
    assert.deepEqual(request.params, { threadId: 'thread', objective, tokenBudget, status: 'active' });
  }
});

test('Codex review controls queue the two native review targets with multiline instructions intact', async () => {
  const queued = [];
  const { engine, state } = makeEngine({ services: {
    agents: { get: () => ({ options: { provider: engineProviderId('codex') }, followup: (message) => queued.push(message) }) },
  } });
  const handle = createRouteHandler({ store: state, detector: {}, runner: {}, engine });
  const command = (action, instructions) => handle({ method: 'PUT', pathname: '/codex-command', body: { sessionId: 'sess-1', action, instructions } });
  assert.equal((await command('review')).body.queued, true);
  assert.equal((await command('review', '  Review the diff for regressions.\nCheck error paths.  ')).body.queued, true);
  assert.equal((await command('review', {})).status, 400);
  assert.equal((await command('compact', 'extra')).status, 400);
  assert.deepEqual(queued.map(({ content }) => content[0].text), ['/review', '/review Review the diff for regressions.\nCheck error paths.']);
});

test('The composer compact command follows the selected model and uses the native Codex turn', async () => {
  const codex = engineProviderId('codex');
  const agents = new Map();
  const listeners = new Map();
  const commands = new Map();
  const sessions = new Map();
  const queued = [];
  const methods = [];
  const { engine } = makeEngine({ drivers: {
    codex(options) {
      const protocol = createCodexProtocol({ prompt: options.prompt });
      methods.push(...protocol.receive({ id: 2, result: { thread: { id: 'thread' } } }).write.map(row => row.method));
      return {
        state: { sessionId: 'thread' },
        stdout: () => '',
        cancel() {},
        events: (async function* () {
          if (methods.at(-1) === 'turn/start') yield { type: 'text', text: 'Done.' };
          return { result: { ok: true } };
        })(),
      };
    },
  } });
  const open = (id, provider) => {
    const agent = {
      id, session: { id }, status: 'idle', options: { provider },
      inbox: { nextStep: [] },
      followup: message => queued.push(message),
      ctx: {
        inject(dependencies, register) {
          assert.deepEqual(dependencies, ['commands']);
          register({ commands: { register(definition) { commands.set(agent, definition); } } });
          return { dispose() { commands.delete(agent); } };
        },
      },
    };
    agents.set(id, agent);
    return agent;
  };
  const first = open('sess-1', codex);
  const second = open('sess-2', 'deepseek');
  const emit = (event, agent) => listeners.get(event)({ agent });
  const select = (agent, provider) => {
    agent.options.provider = provider;
    engine.observeModelSelection(agent.session, { type: 'model/selection', data: { provider } });
  };
  engine.attach({
    get(name) {
      if (name === 'sessions') return sessions;
      if (name === 'agents') return { get: id => agents.get(id), list: () => [...agents.values()] };
    },
    on(event, listener) {
      listeners.set(event, listener);
      return () => listeners.delete(event);
    },
  });
  assert.deepEqual([...commands.keys()], [first]);
  const handler = commands.get(first).handler;
  const invoke = (rawInput = '', signal = new AbortController().signal) => handler({ agent: first, rawInput, signal });
  assert.equal(commands.get(first).input?.attachments, undefined);
  assert.match(invoke(' extra ').text, /does not accept arguments/);
  assert.throws(() => invoke('', AbortSignal.abort()), { name: 'AbortError' });
  first.status = 'running';
  assert.equal(invoke().kind, 'error');
  first.status = 'idle';
  first.inbox.nextStep = [user('steer', 'steer')];
  assert.equal(invoke().kind, 'error');
  first.inbox.nextStep = [];
  assert.equal(queued.length, 0);

  assert.deepEqual(invoke(), { kind: 'success' });
  assert.equal(queued.length, 1);
  const request = messages => engine.stream({ provider: codex, model: 'gpt', sessionId: first.id, messages });
  const completed = queued.shift();
  const log = [
    { type: 'step/start', data: { turn: 1, step: 1 } },
    { type: 'user/message', data: completed },
  ];
  sessions.set(first.id, { snapshotEvents: () => log });
  const result = await collect(request([completed]));
  assert.equal(finishOf(result).kind, 'stop', finishOf(result).failure?.message);
  assert.deepEqual(methods, ['thread/compact/start']);

  const admitStep = (turn, ...messages) => log.push(
    { type: 'step/end', data: { turn: turn - 1, step: 1 } },
    { type: 'step/start', data: { turn, step: 1 } },
    ...messages.map(data => ({ type: 'user/message', data })),
  );
  assert.deepEqual(invoke(), { kind: 'success' });
  const switched = queued.shift();
  select(second, codex);
  select(first, 'deepseek');
  assert.deepEqual([...commands.keys()], [second]);
  assert.equal(invoke().kind, 'error');
  const normal = user('new-message', '继续普通对话');
  admitStep(2, switched, normal);
  let hostCalls = 0;
  const hostRequest = (messages, purpose) => engine.stream({
    provider: 'deepseek', model: 'deepseek-chat', sessionId: first.id, messages, purpose,
  }, async function* () {
    hostCalls += 1;
    yield { type: 'finish', reason: { kind: 'stop' } };
  });
  const messages = [completed, switched, normal];
  const blocked = await collect(hostRequest(messages));
  assert.match(finishOf(blocked).failure.message, /model changed while \/compact was queued/);
  const otherCli = await collect(engine.stream({
    provider: engineProviderId('pi'), model: 'pi', sessionId: first.id, messages,
  }));
  assert.equal(finishOf(otherCli).failure.code, 'AGENT_HUB_ENGINE_COMMAND');
  assert.equal(hostCalls, 0);
  assert.equal(finishOf(await collect(hostRequest(messages, 'compaction'))).kind, 'stop');

  const following = user('following', '继续这次对话');
  admitStep(3, following);
  assert.equal(finishOf(await collect(hostRequest([...messages, following]))).kind, 'stop');
  assert.equal(hostCalls, 2);

  const reopened = open(first.id, codex);
  emit('agent/created', reopened);
  emit('agent/disposed', first);
  assert.deepEqual([...commands.keys()], [second, reopened]);
  assert.equal(invoke().kind, 'error');
  const later = user('back-on-codex', '继续 Codex 对话');
  admitStep(4, later);
  const resumed = await collect(request([...messages, following, later]));
  assert.equal(finishOf(resumed).kind, 'stop', finishOf(resumed).failure?.message);
  assert.deepEqual(methods, ['thread/compact/start', 'turn/start']);

  const review = engine.codexCommand(first.id, 'review', 'Check the error paths.');
  assert.equal(review.queued, true);
  const reviewMessage = queued.shift();
  const goal = await engine.codexGoalAction(first.id, 'set', 'Finish validation', 300);
  assert.equal(goal.queued, true);
  const goalMessage = queued.shift();
  const laterHistory = [...messages, following, later];
  admitStep(5, reviewMessage, normal);
  const mixed = await collect(request([...laterHistory, reviewMessage, normal]));
  assert.match(finishOf(mixed).failure.message, /Send \/review separately/);

  select(reopened, 'deepseek');
  for (const [index, [name, message]] of [['review', reviewMessage], ['goal', goalMessage]].entries()) {
    admitStep(6 + index, message);
    const wrongProvider = await collect(hostRequest([...laterHistory, message]));
    assert.ok(finishOf(wrongProvider).failure.message.includes(`model changed while /${name} was queued`));
  }
  assert.equal(hostCalls, 2);
  assert.deepEqual(methods, ['thread/compact/start', 'turn/start']);

  const afterCommands = user('after-native-commands', '继续普通对话');
  admitStep(8, afterCommands);
  const continued = await collect(hostRequest([...laterHistory, reviewMessage, goalMessage, afterCommands]));
  assert.equal(finishOf(continued).kind, 'stop');
  assert.equal(hostCalls, 3);
  engine.dispose();
  assert.equal(commands.size, 0);
  assert.equal(listeners.size, 0);
});

test('Invalid Codex native commands fail before reading screenshots or starting the CLI', async () => {
  let imageReads = 0;
  let driverStarts = 0;
  const { engine } = makeEngine({ services: {
    attachments: { readImage() { imageReads += 1; throw new Error('attachment should not be read'); } },
  }, drivers: { codex() { driverStarts += 1; throw new Error('driver should not be started'); } } });
  const screenshot = { type: 'image', attachment: { attachmentId: 'screen' } };
  for (const [prompt, hasImage, expected] of [
    ['/compact extra', false, /does not accept arguments/],
    ['/compact', true, /do not accept screenshot attachments/],
    ['/review Check error paths.', true, /do not accept screenshot attachments/],
    ['/goal', true, /cannot include attachments/],
  ]) {
    const input = user('prompt', prompt);
    if (hasImage) input.content.push(screenshot);
    const chunks = await collect(engine.stream({ provider: engineProviderId('codex'), model: 'gpt', sessionId: 'sess-1', messages: [input] }));
    const reason = finishOf(chunks);
    assert.equal(reason.kind, 'error');
    assert.equal(reason.failure.code, 'AGENT_HUB_ENGINE_COMMAND');
    assert.match(reason.failure.message, expected);
  }
  assert.equal(imageReads, 0);
  assert.equal(driverStarts, 0);
});

test('host turn exposes a scoped capture before a write and rejects late calls', async t => {
  const { createTurnChanges } = await import('../src/turn-changes.js');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-engine-capture-'));
  const changes = createTurnChanges({ directory });
  t.after(async () => { await changes.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const session = fakeSession();
  session.header.cwd = directory;
  let report;
  const { engine } = makeEngine({
    session, sandbox: 'workspace-write', turnChanges: changes, mcp: { tools: new Map() },
    drivers: { codex(options) {
      report = (args, callId) => options.mcpServer.call({ tool: 'pandacode_track_files', arguments: args, callId });
      return { state: { decoded: 1 }, stdout: () => '', cancel() {}, events: (async function* () {
        const { captureId } = await report({ action: 'begin', paths: ['lead.txt'] }, 'begin');
        fs.writeFileSync(path.join(directory, 'lead.txt'), 'lead change\n');
        await report({ action: 'complete', captureId, paths: ['lead.txt'] }, 'complete');
        return { result: { ok: true } };
      })() };
    } },
  });
  const response = await collect(engine.stream({ provider: engineProviderId('codex'), model: 'gpt', sessionId: 'sess-1', messages: [user('change', 'edit')] }));
  assert.equal(finishOf(response).kind, 'stop');
  await changes.finish({ sessionId: 'sess-1', turn: 1 });
  const [summary] = await changes.list({ sessionId: 'sess-1' });
  assert.deepEqual(summary.files.map(file => file.path), ['lead.txt']);
  await assert.rejects(report({ action: 'begin', paths: ['late.txt'] }, 'late'), /ended|closed/i);
});

test('manual Codex skill commands dispatch a typed skill while unknown slash commands remain ordinary prompts', async () => {
  const skill = { name: 'demo', path: '/repo/demo/SKILL.md' };
  const calls = [];
  const { engine } = makeEngine({
    session: fakeSession(),
    models: { ...fakeModels(), async readCodexSkills() { return [{ command: '/demo', ...skill }]; } },
    drivers: { codex(options) {
      calls.push(options);
      return {
        state: { decoded: 1, sessionId: 'native' },
        events: { next: async () => ({ done: true, value: { result: { ok: true } } }) },
        stdout: () => '', cancel() {},
      };
    } },
  });
  const send = (messages) => collect(engine.stream({ provider: engineProviderId('codex'), model: 'gpt', sessionId: 'sess-1', messages }));
  const first = user('q1', '/demo extra');
  await send([first]);
  await send([first, assistant('a1', 'done'), user('q2', '/unknown extra')]);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].skill, skill);
  assert.ok(calls[0].prompt.includes('$demo extra'));
  assert.equal(calls[1].skill ?? null, null);
  assert.ok(calls[1].prompt.includes('/unknown extra'));
});

test('queued recipe skill fails before dispatch when its reviewed identity changes or disappears', async () => {
  let catalog = [{ command: '/demo', name: 'demo', path: '/new/SKILL.md' }];
  let driverStarts = 0;
  const { engine } = makeEngine({
    session: fakeSession(),
    models: { ...fakeModels(), async readCodexSkills() { return catalog; } },
    drivers: { codex() { driverStarts += 1; throw new Error('unexpected dispatch'); } },
  });
  const id = 'agent-hub-recipe-test-1~skill-' + skillHash('demo', '/old/SKILL.md');
  const send = () => collect(engine.stream({
    provider: engineProviderId('codex'), model: 'gpt', sessionId: 'sess-1', messages: [user(id, '/demo arg')],
  }));
  for (const inventory of [catalog, []]) {
    catalog = inventory;
    const reason = finishOf(await send());
    assert.equal(reason.failure.code, 'AGENT_HUB_ENGINE_COMMAND');
    assert.match(reason.failure.message, /重新预检/);
  }
  assert.equal(driverStarts, 0);
});

async function codexForkFixture() {
  const provider = engineProviderId('codex');
  const parentId = 'sess-1';
  const childId = 'child-session';
  const nativeParent = '019a0000-0000-7000-8000-000000000001';
  const nativeChild = '019a0000-0000-7000-8000-000000000002';
  const goal = { threadId: nativeChild, objective: 'Inherited goal', status: 'active', tokenBudget: 1080 };
  const first = user('source-user', 'Initial request');
  const session = fakeSession();
  session.log[0].data = first;
  const end = session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  const choice = { provider, model: 'gpt', reasoningEffort: 'high' };
  const parent = { status: 'idle', options: choice, session,
    runMaintenance: operation => operation(new AbortController().signal) };
  const calls = [];
  const child = { session: { append: (...args) => calls.push(['sandbox', ...args]), deriveMessages: () => [first] },
    inbox: { clear: () => calls.push(['clear inbox']) } };
  const connection = { id: 'account', revision: 2 };
  const assignments = new Set([parentId]);
  const launch = { executable: 'named-codex', args: [], env: { CODEX_HOME: 'isolated' }, secrets: [] };
  const connections = {
    find: id => assignments.has(id) ? connection : null,
    contextEpoch: id => assignments.has(id) ? `${id}-epoch` : null,
    launch: row => row ? launch : null,
    assign(id, namedId) { assert.equal(namedId, connection.id); assignments.add(id); },
  };
  const preferences = { [parentId]: { plan: true, fast: false, connectionEpoch: `${parentId}-epoch` } };
  const store = { get: () => ({}), getSection: name => name === 'codexSettings' ? preferences : undefined,
    setSection(name, value) { assert.equal(name, 'codexSettings'); Object.assign(preferences, value); } };
  const models = { ...fakeModels(), async forkSavedCodexThread(id, options) {
    calls.push(['native fork', id, options.cwd, options.connection]);
    return { ok: true, threadId: nativeChild, goal };
  }, async archiveForkedCodexThread(id, options) {
    calls.push(['native cleanup', id, options.connection]);
    return { ok: true };
  } };
  const controller = {
    async resolveAgent(id) { return { agent: id === parentId ? parent : child }; },
    async fork(request) { calls.push(['host fork', request]); return { sessionId: childId }; },
    async rename(request) { calls.push(['rename', request]); },
    agents: { selectForNextRequest(agent, selection) { assert.equal(agent, child); calls.push(['model', selection]); } },
  };
  const { engine, dir } = makeEngine({ session, store, models, connections, sandbox: 'read-only', services: {
    agents: { get: id => id === parentId ? parent : child }, sessionController: controller,
    workspaceRegistry: { archiveSession: id => calls.push(['host cleanup', id]) },
    sessionTitle: { get: () => ({ title: 'Source chat' }) },
  }, drivers: { codex: () => ({
    state: { decoded: 1, sessionId: nativeParent }, stdout: () => '', cancel() {},
    events: { next: async () => ({ done: true, value: { result: { ok: true } } }) },
  }) } });
  const chunks = await collect(engine.stream({ provider, model: choice.model, sessionId: parentId, messages: [first] }));
  assert.equal(chunks.find(chunk => chunk.type === 'finish')?.reason.kind, 'stop', JSON.stringify(chunks));
  return { engine, dir, calls, parentId, childId, nativeParent, nativeChild, end, choice, session, connection,
    launch, goal, preferences, models, controller, parent, first };
}

test('Codex native fork attaches the completed prefix and persists a separate continuation with source preferences', async () => {
  const { engine, dir, calls, parentId, childId, nativeParent, nativeChild, end, choice, session, launch, goal, preferences, first } = await codexForkFixture();
  assert.equal(engine.codexTaskState(parentId).forkAvailable, true);
  assert.deepEqual(await engine.forkCodex(parentId), { sessionId: childId });
  assert.deepEqual(calls, [
    ['native fork', nativeParent, session.header.cwd, launch], ['host fork', { sessionId: parentId, atSeq: end.seq }],
    ['clear inbox'], ['model', choice], ['sandbox', 'sandbox/mode', { mode: 'read-only' }],
    ['rename', { sessionId: childId, title: 'Source chat（派生）' }],
  ]);
  assert.deepEqual(preferences[childId], { plan: true, fast: false, connectionEpoch: `${childId}-epoch` });
  const { sessions } = JSON.parse(fs.readFileSync(path.join(dir, 'engine-sessions.json'), 'utf8'));
  assert.equal(sessions[parentId].cliSessionId, nativeParent);
  assert.equal(sessions[childId].cliSessionId, nativeChild);
  assert.equal(sessions[childId].connectionEpoch, `${childId}-epoch`);
  assert.equal(sessions[childId].connectionKey, 'account#2');
  assert.deepEqual(sessions[childId].goal, goal);
  const next = turnInput([first, user('child-user', 'New prompt')], sessions[childId]);
  assert.deepEqual(next.fresh.map(message => message.id), ['child-user']);
  assert.equal(next.needsTranscript, false);
});

test('Codex native fork rejects an unsettled prefix and cleans up only the new thread if the source changes', async () => {
  const { engine, calls, parentId, nativeParent, nativeChild, end, session, connection, launch, models } = await codexForkFixture();
  end.data.reason.kind = 'aborted';
  assert.equal(engine.codexTaskState(parentId).forkAvailable, false);
  await assert.rejects(engine.forkCodex(parentId), { code: 'AGENT_HUB_CONFLICT' });
  assert.deepEqual(calls, []);
  end.data.reason.kind = 'completed';
  const forkThread = models.forkSavedCodexThread;
  models.forkSavedCodexThread = async (...args) => {
    const answer = await forkThread(...args);
    connection.revision += 1;
    return answer;
  };
  await assert.rejects(engine.forkCodex(parentId), { code: 'AGENT_HUB_CONFLICT' });
  assert.deepEqual(calls, [['native fork', nativeParent, session.header.cwd, launch], ['native cleanup', nativeChild, launch]]);
  assert.equal(engine.bindingOf(parentId).cliSessionId, nativeParent);
});

test('Codex native fork archives the created child if configuring its host branch fails', async () => {
  const { engine, calls, parentId, childId, nativeChild, launch, controller } = await codexForkFixture();
  controller.rename = async () => { throw new Error('host rename failed'); };
  await assert.rejects(engine.forkCodex(parentId), /host rename failed/);
  assert.deepEqual(calls.slice(-2), [['host cleanup', childId], ['native cleanup', nativeChild, launch]]);
  assert.equal(engine.bindingOf(childId), null);
});

test('Codex refuses a resume before the native restore acknowledgement and keeps its saved history', async () => {
  const sessionId = 'sess-1';
  const nativeId = '019a0000-0000-7000-8000-000000000001';
  const blocked = 'Codex 原生会话尚未恢复，请稍后重试。';
  let pending = blocked;
  const probes = [];
  const launches = [];
  const { engine } = makeEngine({ session: fakeSession(), beforeCodexResume(id, signal) {
    probes.push([id, signal]);
    return pending;
  }, drivers: { codex(options) {
    launches.push(options);
    return { state: { decoded: 1, sessionId: nativeId }, stdout: () => '', cancel() {},
      events: { next: async () => ({ done: true, value: { result: { ok: true } } }) } };
  } } });
  engine.adoptImportedConversation(sessionId, { harness: 'codex', cliSessionId: nativeId, model: 'gpt', lastMessageId: 'old' });
  const signal = new AbortController().signal;
  const input = { provider: engineProviderId('codex'), model: 'gpt', sessionId, signal,
    messages: [user('old', 'Former prompt'), user('new', 'Continue')] };
  const refused = (await collect(engine.stream(input))).at(-1).reason;
  assert.equal(refused.failure.message, blocked);
  assert.deepEqual(launches, []);
  assert.equal(engine.bindingOf(sessionId).lastMessageId, 'old');
  pending = null;
  assert.equal((await collect(engine.stream(input))).at(-1).reason.kind, 'stop');
  assert.deepEqual(probes, [[sessionId, signal], [sessionId, signal]]);
  assert.equal(launches.length, 1);
  assert.equal(launches[0].resumeSessionId, nativeId);
  assert.equal(launches[0].prompt, 'Continue');
});

test('Codex metadata stays on the profile that owns the bound thread', () => {
  const sessionId = 'sess-1';
  const threadId = '019a0000-0000-7000-8000-000000000001';
  const original = path.join(os.tmpdir(), 'codex-primary-profile');
  const other = path.join(os.tmpdir(), 'codex-other-profile');
  let home = original;
  const { engine } = makeEngine({ environmentFor: () => ({ CODEX_HOME: home }) });
  engine.adoptImportedConversation(sessionId, { harness: 'codex', cliSessionId: threadId, model: 'gpt', lastMessageId: 'old' });
  const first = engine.codexMetadataTarget(sessionId);
  assert.equal(first.threadId, threadId);
  home = other;
  assert.equal(engine.codexMetadataTarget(sessionId), null);
  assert.equal(engine.bindingOf(sessionId).cliSessionId, threadId);
  home = original;
  assert.deepEqual(engine.codexMetadataTarget(sessionId), first);
});

test('only a blank Codex conversation without a saved binding can open a fresh terminal', t => {
  const sessionId = 'sess-1';
  const session = fakeSession();
  const messages = [];
  session.deriveMessages = () => messages;
  const agent = { session, options: { provider: engineProviderId('codex'), model: 'gpt', reasoningEffort: 'high' } };
  const { engine, dir } = makeEngine({
    session, sandbox: 'workspace-write', services: { agents: { get: () => agent } },
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fresh = engine.nativeConsoleSource(sessionId);
  assert.equal(fresh.fresh, true);
  assert.equal(fresh.scope.fresh, true);
  assert.equal(fresh.launch.threadId, undefined);
  assert.equal(fresh.launch.sandbox, 'workspace-write');
  assert.equal(fresh.launch.effort, 'high');
  assert.equal(fresh.readGoal, undefined);
  assert.equal(engine.codexTaskState(sessionId).consoleFresh, true);
  for (const message of [
    user('earlier', 'Prior visible request'),
    { ...user('image', ''), content: [{ type: 'image', mimeType: 'image/png' }] },
    { role: 'assistant', content: 'Prior visible reply' },
    { role: 'user', source: { kind: 'compact-checkpoint' }, content: 'Condensed conversation' },
  ]) {
    messages.push(message);
    assert.equal(engine.nativeConsoleSource(sessionId), null);
    messages.pop();
  }
  session.header.isSeeded = true;
  assert.equal(engine.nativeConsoleSource(sessionId), null);
  session.header.isSeeded = false;
  engine.adoptImportedConversation(sessionId, { harness: 'claude', cliSessionId: 'old-claude', model: 'sonnet', lastMessageId: 'earlier' });
  assert.equal(engine.nativeConsoleSource(sessionId), null);
  engine.adoptImportedConversation(sessionId, { harness: 'codex', cliSessionId: 'old-codex', model: 'gpt', lastMessageId: 'earlier' });
  assert.equal(engine.nativeConsoleSource(sessionId).launch.threadId, 'old-codex');
  assert.equal(engine.codexTaskState(sessionId).consoleFresh, false);
});

test('blank CLI consoles share the history guard and keep provider permission requirements', t => {
  const session = fakeSession();
  const messages = [];
  const sessionId = 'sess-1';
  session.deriveMessages = () => messages;
  const agent = { session, options: {} };
  let sandbox = 'workspace-write';
  const { engine, dir } = makeEngine({ session, services: {
    agents: { get: () => agent }, sandboxPolicy: { resolve: () => ({ mode: sandbox }) },
  } });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const harness of ['claude', 'kimi', 'opencode', 'muse', 'grok', 'cline']) {
    agent.options = { provider: engineProviderId(harness), model: 'fixture' };
    const source = engine.nativeConsoleSource(sessionId);
    assert.equal(source.launch.harness, harness);
    assert.equal(source.launch.fresh, true);
    assert.equal(source.launch.threadId, undefined);
    assert.equal(engine.nativeConsoleState(sessionId).fresh, true);
    messages.push(user('prior', 'Recover this conversation'));
    assert.equal(engine.nativeConsoleSource(sessionId), null);
    messages.pop();
  }
  for (const harness of ['pi', 'omp', 'hermes']) {
    agent.options = { provider: engineProviderId(harness), model: 'fixture' };
    sandbox = 'workspace-write';
    assert.equal(engine.nativeConsoleSource(sessionId), null);
    sandbox = 'danger-full-access';
    assert.equal(engine.nativeConsoleSource(sessionId).fresh, true);
  }
});

test('Copilot exposes fresh Standard and Plan consoles and resumes a matching ACP binding in Plan mode', async t => {
  const sessionId = 'sess-1';
  const session = fakeSession();
  const messages = [];
  session.deriveMessages = () => messages;
  const provider = engineProviderId('github-copilot');
  const agent = { session, options: { provider, model: 'gpt-5-mini' } };
  const threadId = '0446e5ac-6d48-4935-892c-b2bc5a3a9d18';
  let sandbox = 'workspace-write';
  let profile = 'D:/fixtures/copilot';
  const { engine, dir } = makeEngine({
    session, installed: ['github-copilot'], environmentFor: () => ({ COPILOT_HOME: profile }),
    services: { agents: { get: () => agent }, sandboxPolicy: { resolve: () => ({ mode: sandbox }) } },
    drivers: { 'github-copilot'() {
      return { state: { decoded: 1, sessionId: threadId }, stdout: () => '', cancel() {},
        events: { next: async () => ({ done: true, value: { result: { ok: true } } }) } };
    } },
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.match(engine.nativeConsoleState(sessionId).notice, /Standard/);
  assert.equal(engine.nativeConsoleSource(sessionId).launch.fresh, true);
  sandbox = 'danger-full-access';
  assert.equal(engine.nativeConsoleSource(sessionId), null);
  sandbox = 'read-only';
  assert.match(engine.nativeConsoleState(sessionId).notice, /Plan/);
  assert.equal(engine.nativeConsoleSource(sessionId).launch.fresh, true);
  agent.options.reasoningEffort = 'high';
  assert.equal(engine.nativeConsoleSource(sessionId), null);
  delete agent.options.reasoningEffort;
  messages.push(user('copilot-turn', 'Start this session'));
  await collect(engine.stream({ ...agent.options, sessionId, messages }));
  const source = engine.nativeConsoleSource(sessionId);
  assert.equal(source.launch.threadId, threadId);
  assert.equal(source.scope.cwd, session.header.cwd);
  assert.equal(engine.nativeConsoleState(sessionId).fresh, false);
  assert.equal(engine.nativeConsoleState(sessionId).notice, source.scope.notice);
  sandbox = 'workspace-write';
  assert.equal(engine.nativeConsoleSource(sessionId), null);
  sandbox = 'read-only';
  profile = 'D:/fixtures/other-copilot';
  assert.equal(engine.nativeConsoleSource(sessionId), null);
});

test('native console uses the successful CLI turn binding, workspace and launch settings', async t => {
  const sessionId = 'sess-1';
  const session = fakeSession();
  const selection = { provider: engineProviderId('claude'), model: 'sonnet', reasoningEffort: 'high' };
  const agent = { session, options: selection };
  let profile = '/isolated-claude';
  let authorized = true;
  const { engine, dir } = makeEngine({
    session, sandbox: 'workspace-write', environmentFor: () => ({ CLAUDE_CONFIG_DIR: profile }),
    services: { agents: { get: () => agent }, remoteAccess: { allows: () => authorized } },
    drivers: { claude() {
      return { state: { decoded: 1, sessionId: 'claude-thread-1' }, stdout: () => '', cancel() {},
        events: { next: async () => ({ done: true, value: { result: { ok: true } } }) } };
    } },
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(engine.nativeConsoleSource(sessionId), null);
  await collect(engine.stream({ ...selection, sessionId, messages: [user('request-1', 'Start the session')] }));
  const opened = engine.nativeConsoleSource(sessionId);
  assert.equal(opened.harness, 'claude');
  assert.equal(opened.scope.cwd, session.header.cwd);
  assert.equal(opened.launch.threadId, 'claude-thread-1');
  assert.equal(opened.launch.env.CLAUDE_CONFIG_DIR, profile);
  assert.equal(opened.launch.sandbox, 'workspace-write');
  assert.equal(opened.readGoal, undefined);
  assert.deepEqual(engine.nativeConsoleState(sessionId), { available: true, active: false, harness: 'claude', fresh: false });
  profile = '/other-claude';
  assert.equal(engine.nativeConsoleSource(sessionId), null);
  profile = '/isolated-claude';
  assert.equal(engine.nativeConsoleSource(sessionId).scope.nativeKey, opened.scope.nativeKey);
  session.header.cwd = 'D:/work/another-checkout';
  assert.equal(engine.nativeConsoleSource(sessionId), null);
  authorized = false;
  assert.throws(() => engine.checkNativeConsoleAccess(sessionId), { code: 'AGENT_HUB_NOT_FOUND' });
});

test('Codex background jobs only use the requesting session’s current driver', async () => {
  let authorized = true;
  let finishTurn;
  let driverEntered;
  let completeList;
  const entered = new Promise(resolve => { driverEntered = resolve; });
  const sessionId = 'sess-1';
  const { engine } = makeEngine({ services: {
    remoteAccess: { allows: ({ id }) => id !== sessionId || authorized },
  }, drivers: {
    codex() {
      driverEntered();
      return {
        state: { decoded: 1, sessionId: 'native' },
        events: { next: () => new Promise(resolve => {
          finishTurn = () => resolve({ done: true, value: { result: { ok: true } } });
        }) },
        stdout: () => '',
        cancel() {},
        backgroundJobs(jobId, isCurrent) {
          return new Promise(resolve => {
            completeList = () => resolve({ ok: isCurrent(), jobs: [{ id: jobId, title: 'verify', canStop: true }] });
          });
        },
      };
    },
  } });
  const idle = { ok: true, active: false, supported: true, jobs: [] };
  assert.deepEqual(await engine.codexJobs(sessionId), idle);
  assert.equal((await engine.codexJobs(sessionId, 'dead-job')).ok, false);

  const turn = collect(engine.stream({
    provider: engineProviderId('codex'), model: 'gpt', sessionId, messages: [user('jobs-prompt', 'go')],
  }));
  await entered;
  assert.deepEqual(await engine.codexJobs('different-session'), idle);
  const jobId = '0'.repeat(64);
  const scopedList = engine.codexJobs(sessionId, jobId);
  completeList();
  assert.deepEqual(await scopedList, { ok: true, active: true, supported: true, jobs: [{ id: jobId, title: 'verify', canStop: true }] });

  const revoked = engine.codexJobs(sessionId);
  authorized = false;
  completeList();
  await assert.rejects(revoked, { code: 'AGENT_HUB_NOT_FOUND' });
  authorized = true;

  const stale = engine.codexJobs(sessionId);
  finishTurn();
  await turn;
  completeList();
  const answer = await stale;
  assert.equal(answer.ok, false);
  assert.equal(answer.active, false);
  assert.deepEqual(answer.jobs, []);
});

test('Codex goal refresh reads and persists the saved thread without queuing another turn', async () => {
  const session = fakeSession();
  const goal = { threadId: 'native', objective: 'Detached goal', status: 'paused' };
  const liveGoal = { ...goal, status: 'active' };
  const queued = [];
  const reads = [];
  const commands = [];
  let provider = engineProviderId('codex');
  let releaseRead;
  let releaseTurn;
  let turnStarted;
  let driverRuns = 0;
  const enteredSecondTurn = new Promise((resolve) => { turnStarted = resolve; });
  const models = { ...fakeModels(), readSavedCodexGoal(threadId, options) {
    reads.push({ threadId, cwd: options.cwd });
    return new Promise((resolve) => { releaseRead = resolve; });
  } };
  const agent = { session, followup: (message) => queued.push(message) };
  const { engine, dir } = makeEngine({ session, models, services: {
    agents: { get: (id) => id === 'sess-1' ? agent : null },
    sessionProjections: { stateOf: () => ({ pending: { provider, model: 'gpt' } }) },
  }, drivers: {
    codex() {
      const firstTurn = driverRuns++ === 0;
      if (!firstTurn) turnStarted();
      return {
        state: { decoded: 1, sessionId: 'native' },
        events: { next: () => firstTurn ? Promise.resolve({ done: true, value: { result: { ok: true } } })
          : new Promise((resolve) => { releaseTurn = () => resolve({ done: true, value: { result: { ok: true } } }); }) },
        stdout: () => '', cancel() {},
        controlGoal(action) { commands.push(action); return { ok: true, goal: liveGoal }; },
      };
    },
  } });
  const request = (messages) => ({ provider: engineProviderId('codex'), model: 'gpt', sessionId: 'sess-1', messages });
  assert.deepEqual(await engine.codexGoalAction('sess-1', 'get'), { ok: true, goal: null });
  assert.equal(reads.length, 0);
  const first = user('q1', 'go');
  await collect(engine.stream(request([first])));

  const saved = engine.codexGoalAction('sess-1', 'get');
  assert.equal(engine.isActive('sess-1'), false);
  releaseRead({ ok: true, goal });
  assert.deepEqual(await saved, { ok: true, goal });
  assert.deepEqual(reads[0], { threadId: 'native', cwd: session.header.cwd });
  const book = JSON.parse(fs.readFileSync(path.join(dir, 'engine-sessions.json'), 'utf8'));
  assert.deepEqual(book.sessions['sess-1'].goal, goal);

  const stale = engine.codexGoalAction('sess-1', 'get');
  provider = engineProviderId('claude');
  releaseRead({ ok: true, goal: null });
  assert.match((await stale).error, /changed while its goal was being refreshed/);
  assert.deepEqual(engine.bindingOf('sess-1').goal, goal);

  provider = engineProviderId('codex');
  const pending = engine.codexGoalAction('sess-1', 'get');
  const live = collect(engine.stream(request([first, user('q2', 'continue')])));
  await enteredSecondTurn;
  releaseRead({ ok: true, goal: null });
  assert.deepEqual(await pending, { ok: true, goal: liveGoal });
  assert.deepEqual(commands, ['get']);
  assert.deepEqual(engine.bindingOf('sess-1').goal, goal);
  assert.equal((await engine.codexGoalAction('sess-1', 'pause')).ok, true);
  assert.equal(engine.codexTaskState('sess-1').pauseSettling, true);
  assert.equal((await engine.codexGoalAction('sess-1', 'resume')).ok, false);
  assert.deepEqual(commands, ['get', 'pause']);
  releaseTurn();
  await live;
  assert.equal(engine.codexTaskState('sess-1').pauseSettling, false);
  assert.deepEqual(queued, []);
});

const CLAUDE_TURN = [
  '{"type":"system","subtype":"init","session_id":"ses_abc","model":"opus"}',
  '{"type":"stream_event","event":{"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}}',
  '{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}}',
  '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Let me "}}}',
  '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"look."}}}',
  '{"type":"stream_event","event":{"type":"content_block_stop","index":0}}',
  '{"type":"stream_event","event":{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"Read","input":{}}}}',
  '{"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"file_path\\":"}}}',
  '{"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"\\"src/a.ts\\"}"}}}',
  '{"type":"stream_event","event":{"type":"content_block_stop","index":1}}',
  '{"type":"assistant","message":{"role":"assistant","content":[{"type":"thinking","thinking":"Let me look."},{"type":"tool_use","id":"toolu_1","name":"Read","input":{"file_path":"src/a.ts"}}],"usage":{"input_tokens":12,"output_tokens":5}}}',
  '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_1","content":"export const a = 1;","is_error":false}]}}',
  '{"type":"stream_event","event":{"type":"message_start","message":{}}}',
  '{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}}',
  '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"The file "}}}',
  '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"exports `a`."}}}',
  '{"type":"stream_event","event":{"type":"content_block_stop","index":0}}',
  '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"The file exports `a`."}],"usage":{"input_tokens":30,"output_tokens":6}}}',
  '{"type":"result","subtype":"success","is_error":false,"result":"The file exports `a`.","session_id":"ses_abc","usage":{"input_tokens":42,"output_tokens":11,"cache_read_input_tokens":100,"cache_creation_input_tokens":4}}',
];

const provider = 'agent-hub:claude';
const request = (messages, extra = {}) => ({ provider, model: 'opus', messages, sessionId: 'sess-1', ...extra });

/* ------------------------------------------------------------------ parser */

test('Claude stream: thinking, one tool, text once, usage and the session id', () => {
  const parser = createEngineEventParser('claude');
  const events = feed(parser, CLAUDE_TURN);
  assert.equal(joined(events, 'reasoning'), 'Let me look.', 'thinking comes from the deltas only');
  assert.equal(joined(events, 'text'), 'The file exports `a`.', 'the complete message and the result repeat text that already streamed');
  assert.deepEqual(byType(events, 'tool-start'), [{ type: 'tool-start', callId: 'toolu_1', name: 'Read', input: '{"file_path":"src/a.ts"}' }]);
  assert.deepEqual(byType(events, 'tool-end'), [{ type: 'tool-end', callId: 'toolu_1', name: 'Read', output: 'export const a = 1;', isError: false, error: '' }]);
  assert.deepEqual(byType(events, 'session'), [{ type: 'session', id: 'ses_abc' }]);
  // The result's usage is the whole turn and wins over the per-message sums.
  assert.deepEqual(byType(events, 'usage').at(-1).usage, { inputTokens: 42, outputTokens: 11, cacheReadTokens: 100, cacheWriteTokens: 4 });
  assert.equal(parser.state.error, null);
});

test('Claude stream without partial messages: text comes from the complete messages', () => {
  const lines = [
    '{"type":"system","subtype":"init","session_id":"s"}',
    '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Plain reply."}],"usage":{"input_tokens":3,"output_tokens":2}}}',
    '{"type":"result","subtype":"success","is_error":false,"result":"Plain reply.","session_id":"s","usage":{"input_tokens":3,"output_tokens":2}}',
  ];
  const events = feed(createEngineEventParser('claude'), lines);
  assert.equal(joined(events, 'text'), 'Plain reply.');
});

test('Claude keeps a completed tool closed when its snapshot arrives after the result', () => {
  const rows = [
    { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'first', name: 'Bash' } } },
    { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'first', content: '15737155' }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'first', name: 'Bash', input: { command: 'node -e "console.log(925715 * 17)"' } }] } },
    { type: 'stream_event', event: { type: 'message_start' } },
    { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'next', name: 'Read' } } },
    { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'next', content: 'denied', is_error: true }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'next', name: 'Read', input: {} }] } },
  ];
  const events = feed(createEngineEventParser('claude'), rows.map((row) => JSON.stringify(row)));
  assert.deepEqual(byType(events, 'tool-start').map(({ callId }) => callId), ['first', 'next']);
  assert.deepEqual(byType(events, 'tool-end').map(({ callId, output, isError }) => [callId, output, isError]), [
    ['first', '15737155', false], ['next', 'denied', true],
  ]);
});

test('Claude stream: a failed result is an error, and its text is kept when nothing streamed', () => {
  const lines = [
    '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"Execution error: rate limited","session_id":"s","usage":{"input_tokens":5,"output_tokens":0}}',
  ];
  const parser = createEngineEventParser('claude');
  const events = feed(parser, lines);
  assert.deepEqual(byType(events, 'error'), [{ type: 'error', message: 'Execution error: rate limited' }]);
  assert.equal(parser.state.error, 'Execution error: rate limited');
  assert.equal(joined(events, 'text'), 'Execution error: rate limited');
});

test('Codex stream: the item events of 0.16x', () => {
  const lines = [
    '{"id":"0","type":"thread.started","thread_id":"th_1"}',
    '{"id":"1","type":"turn.started"}',
    '{"id":"2","type":"item.started","item":{"id":"item_0","type":"command_execution","command":"ls","aggregated_output":"","exit_code":null,"status":"in_progress"}}',
    '{"id":"3","type":"item.completed","item":{"id":"item_0","type":"command_execution","command":"ls","aggregated_output":"a.ts\\nb.ts","exit_code":0,"status":"completed"}}',
    '{"id":"4","type":"item.updated","item":{"id":"item_1","type":"reasoning","text":"List"}}',
    '{"id":"5","type":"item.updated","item":{"id":"item_1","type":"reasoning","text":"Listing files"}}',
    '{"id":"6","type":"item.completed","item":{"id":"item_1","type":"reasoning","text":"Listing files"}}',
    '{"id":"7","type":"item.completed","item":{"id":"item_2","type":"agent_message","text":"Two files."}}',
    '{"id":"8","type":"turn.completed","usage":{"input_tokens":120,"cached_input_tokens":100,"output_tokens":8}}',
  ];
  const parser = createEngineEventParser('codex');
  const events = feed(parser, lines);
  assert.deepEqual(byType(events, 'session'), [{ type: 'session', id: 'th_1' }]);
  assert.equal(joined(events, 'reasoning'), 'Listing files', 'a growing snapshot reports only its new part');
  assert.equal(joined(events, 'text'), 'Two files.');
  assert.deepEqual(byType(events, 'tool-start'), [{ type: 'tool-start', callId: 'item_0', name: 'Bash', input: '{"command":"ls"}' }]);
  assert.deepEqual(byType(events, 'tool-end'), [{ type: 'tool-end', callId: 'item_0', name: 'Bash', output: 'a.ts\nb.ts', isError: false, error: '' }]);
  // Codex folds cached reads into its input total; DSH counts them separately.
  assert.deepEqual(byType(events, 'usage').at(-1).usage, { inputTokens: 20, outputTokens: 8, cacheReadTokens: 100, totalTokens: 128 });
});

test('Codex stream: the older msg events, a failing command and an error', () => {
  const lines = [
    '{"id":"0","msg":{"type":"task_started"}}',
    '{"msg":{"type":"agent_reasoning_delta","delta":"Hmm"}}',
    '{"msg":{"type":"agent_message_delta","delta":"Hi"}}',
    '{"msg":{"type":"exec_command_begin","call_id":"c1","command":["npm","test"],"cwd":"/x"}}',
    '{"msg":{"type":"exec_command_end","call_id":"c1","formatted_output":"1 failing","stderr":"assert","exit_code":1}}',
    '{"msg":{"type":"token_count","info":{"total_token_usage":{"input_tokens":50,"cached_input_tokens":10,"output_tokens":5}}}}',
    '{"msg":{"type":"task_complete","last_agent_message":"Hi"}}',
  ];
  const parser = createEngineEventParser('codex');
  const events = feed(parser, lines);
  assert.equal(joined(events, 'reasoning'), 'Hmm');
  assert.equal(joined(events, 'text'), 'Hi', 'task_complete repeats the message');
  assert.deepEqual(byType(events, 'tool-start'), [{ type: 'tool-start', callId: 'c1', name: 'Bash', input: '{"command":"npm test"}' }]);
  assert.equal(byType(events, 'tool-end')[0].isError, true, 'a non-zero exit is a failed tool');
  assert.deepEqual(byType(events, 'usage').at(-1).usage, { inputTokens: 40, outputTokens: 5, cacheReadTokens: 10, totalTokens: 55 });
  const failed = feed(createEngineEventParser('codex'), ['{"type":"error","message":"unauthorized"}']);
  assert.deepEqual(byType(failed, 'error'), [{ type: 'error', message: 'unauthorized' }]);
});

test('OpenCode stream: finished parts, usage with cache, and an error line', () => {
  const lines = [
    '{"type":"step_start","timestamp":1,"sessionID":"ses_1","part":{"type":"step-start","id":"st_1"}}',
    '{"type":"tool_use","timestamp":2,"sessionID":"ses_1","part":{"type":"tool","id":"prt_1","callID":"call_1","tool":"read","state":{"status":"completed","input":{"filePath":"x.ts"},"output":"contents","time":{"start":1,"end":2}}}}',
    '{"type":"text","timestamp":3,"sessionID":"ses_1","part":{"type":"text","id":"prt_2","text":"Hello","time":{"start":2,"end":3}}}',
    '{"type":"text","timestamp":3,"sessionID":"ses_1","part":{"type":"text","id":"prt_3","text":" again","time":{"start":2,"end":3}}}',
    '{"type":"step_finish","timestamp":4,"sessionID":"ses_1","part":{"type":"step-finish","id":"st_2","tokens":{"input":100,"output":20,"reasoning":5,"cache":{"read":60,"write":10}}}}',
  ];
  const parser = createEngineEventParser('opencode');
  const events = feed(parser, lines);
  assert.deepEqual(byType(events, 'session'), [{ type: 'session', id: 'ses_1' }]);
  assert.equal(joined(events, 'text'), 'Hello again');
  assert.deepEqual(byType(events, 'tool-start'), [{ type: 'tool-start', callId: 'call_1', name: 'read', input: '{"filePath":"x.ts"}' }]);
  assert.deepEqual(byType(events, 'tool-end')[0], { type: 'tool-end', callId: 'call_1', name: 'read', output: 'contents', isError: false, error: '' });
  assert.deepEqual(byType(events, 'usage').at(-1).usage, { inputTokens: 30, outputTokens: 20, cacheReadTokens: 60, cacheWriteTokens: 10, totalTokens: 120 });
  const failed = feed(createEngineEventParser('opencode'), [
    '{"type":"tool_use","timestamp":2,"sessionID":"ses_1","part":{"type":"tool","id":"p","callID":"c","tool":"bash","state":{"status":"error","input":{"command":"ls"},"error":"denied"}}}',
    '{"type":"error","timestamp":5,"sessionID":"ses_1","error":{"name":"APIError","data":{"message":"rate limited"}}}',
  ]);
  assert.equal(byType(failed, 'tool-end')[0].isError, true);
  assert.equal(byType(failed, 'tool-end')[0].output, '', 'a tool that did not run has no output');
  assert.equal(byType(failed, 'error')[0].message, 'rate limited');
});

test('Pi stream: the agent session events', () => {
  const usage = { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1 };
  const lines = [
    '{"type":"session","id":"pi_1","cwd":"/x"}',
    '{"type":"message_start","message":{"role":"assistant"}}',
    `{"type":"message_update","usage":${JSON.stringify(usage)},"assistantMessageEvent":{"type":"thinking_delta","contentIndex":0,"delta":"Hmm"}}`,
    `{"type":"message_update","usage":${JSON.stringify(usage)},"assistantMessageEvent":{"type":"toolcall_end","contentIndex":1,"toolCall":{"id":"tc_1","name":"edit","arguments":{"path":"a.ts","oldText":"x","newText":"y"}}}}`,
    '{"type":"tool_execution_start","toolCallId":"tc_1","toolName":"edit","args":{"path":"a.ts","oldText":"x","newText":"y"}}',
    '{"type":"tool_execution_end","toolCallId":"tc_1","toolName":"edit","result":{"content":[{"type":"text","text":"ok"}]},"isError":false}',
    `{"type":"message_update","usage":${JSON.stringify(usage)},"assistantMessageEvent":{"type":"text_delta","contentIndex":2,"delta":"Done"}}`,
    '{"type":"message_end","message":{"role":"assistant","usage":{"input":10,"output":4,"cacheRead":2,"cacheWrite":1,"totalTokens":14},"stopReason":"stop"}}',
    '{"type":"agent_end","messages":[]}',
  ];
  const parser = createEngineEventParser('pi');
  const events = feed(parser, lines);
  assert.deepEqual(byType(events, 'session'), [{ type: 'session', id: 'pi_1' }]);
  assert.equal(joined(events, 'reasoning'), 'Hmm');
  assert.equal(joined(events, 'text'), 'Done');
  assert.equal(byType(events, 'tool-start').length, 1, 'tool_execution_start does not start the call twice');
  assert.deepEqual(byType(events, 'tool-start')[0], { type: 'tool-start', callId: 'tc_1', name: 'edit', input: '{"path":"a.ts","oldText":"x","newText":"y"}' });
  assert.deepEqual(byType(events, 'tool-end')[0], { type: 'tool-end', callId: 'tc_1', name: 'edit', output: 'ok', isError: false, error: '' });
  assert.deepEqual(byType(events, 'usage').at(-1).usage, { inputTokens: 10, outputTokens: 4, cacheReadTokens: 2, cacheWriteTokens: 1, totalTokens: 14 });
});

test('A parser survives what a CLI may print around its events', () => {
  const parser = createEngineEventParser('claude');
  assert.deepEqual(parser.push(''), []);
  assert.deepEqual(parser.push('not json at all\n[1,2,3]\n{"broken":\n'), []);
  assert.deepEqual(parser.push('\u001B[32m{"type":"result","subtype":"success","result":"ok"}\u001B[0m'), []);
  // A line without a newline is decoded by flush().
  const events = parser.flush();
  assert.equal(joined(events, 'text'), 'ok');
  assert.deepEqual(parser.flush(), []);
  // A harness without a reader decodes nothing; the engine keeps its raw-text fallback.
  assert.deepEqual(feed(createEngineEventParser('zcode'), CLAUDE_TURN), []);
  assert.deepEqual(feed(createEngineEventParser('nope'), CLAUDE_TURN), []);
});

test('A snapshot part that is a delta, or that loses its prefix, is still read without loss', () => {
  const parser = createEngineEventParser('codex');
  const events = feed(parser, [
    '{"type":"item.started","item":{"id":"i","type":"agent_message","text":""}}',
    '{"type":"item.updated","id":"i","delta":"He"}',
    '{"type":"item.updated","id":"i","delta":"llo"}',
    '{"type":"item.updated","id":"i","delta":" world"}',
  ]);
  assert.equal(joined(events, 'text'), 'Hello world');
});

/* ------------------------------------------------------------ tool projection */

test('Tool names and arguments are written in DSH vocabulary', () => {
  assert.equal(canonicalToolName('Read'), 'read');
  assert.equal(canonicalToolName('read_file'), 'read');
  assert.equal(canonicalToolName('Write'), 'write');
  assert.equal(canonicalToolName('str_replace'), 'edit');
  assert.equal(canonicalToolName('str_replace_based_edit_tool'), 'str_replace_based_edit_tool', 'a name the table does not know is kept');
  assert.equal(canonicalToolName('Bash'), 'bash');
  assert.equal(canonicalToolName('run_terminal_command'), 'bash');
  assert.equal(canonicalToolName('mcp__agent-hub__agent_hub_agents'), 'mcp__agent-hub__agent_hub_agents');
  assert.equal(canonicalToolName(''), 'tool');

  const edit = projectToolCall('Edit', '{"path":"a.ts","oldString":"x","newString":"y"}');
  assert.deepEqual(edit, { name: 'edit', arguments: '{"file_path":"a.ts","old_string":"x","new_string":"y"}' });
  assert.deepEqual(toolResultMeta(edit), { meta: { diffs: [{ path: 'a.ts', oldText: 'x', newText: 'y' }] } });

  const write = projectToolCall('Write', { file_path: 'b.ts', content: 'new' });
  assert.deepEqual(write, { name: 'write', arguments: '{"file_path":"b.ts","content":"new"}' });
  assert.deepEqual(toolResultMeta(write), { meta: { diffs: [{ path: 'b.ts', oldText: null, newText: 'new' }] } });

  assert.deepEqual(projectToolCall('Bash', { command: ['npm', 'test'] }), { name: 'bash', arguments: '{"command":"npm test"}' });
  assert.deepEqual(projectToolCall('Bash', 'ls -la'), { name: 'bash', arguments: '{"command":"ls -la"}' }, 'a bare command string is kept as the command');
  assert.deepEqual(projectToolCall('Custom', 'not json'), { name: 'Custom', arguments: '{"input":"not json"}' });
  assert.deepEqual(projectToolCall('Custom', undefined), { name: 'Custom', arguments: '{"input":""}' });
  // An MCP tool's arguments object is kept as it is.
  assert.deepEqual(projectToolCall('mcp__s__t', '{"x":1}'), { name: 'mcp__s__t', arguments: '{"x":1}' });
  assert.deepEqual(toolResultMeta({ name: 'read', arguments: '{}' }), {}, 'only edits and writes carry a diff');
  // A field is bounded before it enters the session log.
  assert.ok(projectToolCall('Read', { file_path: 'x'.repeat(40_000) }).arguments.length < 33_000);
});

/* --------------------------------------------------------------- permissions */

test('The DSH sandbox mode decides what the CLI may do, and never grants more', () => {
  for (const harness of ['claude', 'codex', 'opencode', 'pi']) {
    assert.equal(turnPermissions(harness, 'read-only').approval, 'plan', `${harness}: read-only`);
    assert.equal(turnPermissions(harness, null).approval, 'plan', `${harness}: an unknown mode is read-only`);
    assert.equal(turnPermissions(harness, 'something-new').approval, 'plan');
    assert.equal(turnPermissions(harness, 'danger-full-access').approval, 'full');
    assert.equal(turnPermissions(harness, 'read-only').refused, '');
  }
  assert.deepEqual(turnPermissions('opencode', 'read-only').extraArgs, ['--agent', 'plan']);
  assert.deepEqual(turnPermissions('pi', 'read-only').extraArgs, ['--tools', 'read,grep,find,ls']);
  assert.deepEqual(turnPermissions('opencode', 'danger-full-access').extraArgs, ['--auto']);
  assert.equal(turnPermissions('codex', 'workspace-write').approval, 'ask', 'codex: the workspace-write sandbox, not approve-for-me');
  assert.equal(turnPermissions('claude', 'workspace-write').approval, 'auto');
  // A harness with no read-only form is refused instead of running unrestricted.
  assert.match(turnPermissions('grok', 'read-only').refused, /Grok Build has no read-only form/);
  assert.equal(turnPermissions('grok', 'workspace-write').refused, '');
  assert.match(turnPermissions('zcode', null).refused, /ZCode has no read-only form/, 'an unknown mode is read-only, and ZCode cannot be held to it');
  assert.match(turnPermissions('deepseek', 'read-only').refused, /DeepSeek has no read-only form/);
  assert.equal(turnPermissions('zcode', 'workspace-write').refused, '');
  // The model rows of a provider-only harness (DeepSeek) are read from the `providers` side of the catalog.
});

/* -------------------------------------------------------------------- input */

test('turnInput sends only what the CLI has not been given', () => {
  const log = [user('u1', 'first'), assistant('a1', 'answer'), user('u2', 'second'), assistant('a2', 'reply'), user('u3', 'third')];
  const first = turnInput(log, null);
  assert.deepEqual(first.fresh.map((row) => row.id), ['u3'], 'the first turn sends the last message');
  assert.equal(first.needsTranscript, true);
  assert.equal(first.transcript, '用户：first\n助手：answer\n用户：second\n助手：reply');
  assert.equal(first.lastMessageId, 'u3');

  const later = turnInput(log, { lastMessageId: 'u1' });
  assert.deepEqual(later.fresh.map((row) => row.id), ['u2', 'u3'], 'both undelivered messages go together');
  assert.equal(later.needsTranscript, false, 'the CLI already has the earlier turns in its own session');
  assert.equal(later.first, false);

  const settled = turnInput(log, { lastMessageId: 'u3' });
  assert.deepEqual(settled.fresh, [], 'a re-run of a delivered step has nothing new to send');
  assert.equal(settled.lastMessageId, 'u3');

  // The known message left the log (DSH compacted it): the last message is
  // taken as new, and the rest is context again.
  const compacted = turnInput([user('summary', 'earlier…'), user('u9', 'new')], { lastMessageId: 'u3' });
  assert.deepEqual(compacted.fresh.map((row) => row.id), ['u9']);
  assert.equal(compacted.needsTranscript, true);

  // A sub-agent session has no human message: every user-role message is input.
  const relay = message('r1', 'user', [{ type: 'text', text: 'task' }], { kind: 'relay' });
  assert.deepEqual(turnInput([relay], null).fresh.map((row) => row.id), ['r1']);
  assert.deepEqual(turnInput([], null).fresh, []);
  assert.deepEqual(turnInput('nope', null).fresh, []);
});

test('legacy DSH goal rounds never dispatch while an explicit Codex goal command still runs', async () => {
  const calls = [];
  const { engine } = makeEngine({
    drivers: {
      codex(options) {
        calls.push(options);
        return {
          state: { decoded: 1, sessionId: 'native-goal-thread' },
          events: { next: async () => ({ done: true, value: { result: { ok: true } } }) },
          stdout: () => '',
          cancel() {},
        };
      },
    },
  });
  const run = (...messages) => collect(engine.stream({
    provider: 'agent-hub:codex', model: 'gpt', sessionId: 'sess-1', messages,
  }));
  const goalRound = (id, revision, round, objective) => message(id, 'user', [{
    type: 'text', text: `<goal_round>\nObjective: ${JSON.stringify(objective)}\nRound: ${round}/10\n</goal_round>`,
  }], { kind: 'goal', goalId: 'goal-1', revision, round });

  const initial = user('u1', 'Check the workspace.');
  const reply = assistant('a1', 'Ready.');
  const stale = goalRound('g1', 1, 1, 'Old objective');
  const current = goalRound('g2', 2, 2, 'Verify the plugin build');
  await run(stale, current);
  assert.equal(calls.length, 0, 'legacy rounds without a native binding do not launch a driver');
  await run(initial);
  await run(initial, reply, stale, current);
  const next = goalRound('g3', 2, 3, 'Verify the plugin build');
  await run(initial, reply, stale, current, next);
  assert.equal(calls.length, 1, 'round notifications do not dispatch after a native binding exists');
  await run(initial, reply, stale, current, next);
  assert.equal(calls.length, 1, 'replayed round notifications remain inert');

  await run(initial, reply, stale, current, next, user('resume', '/goal resume'));
  assert.equal(calls[1].resumeSessionId, 'native-goal-thread');
  assert.equal(calls[1].prompt, '/goal resume');
  assert.doesNotMatch(calls[1].prompt, /Verify the plugin build|Old objective/);

  await run(initial, reply, stale, current, next, user('u2', 'Check a different issue.'));
  assert.match(calls[2].prompt, /Check a different issue\./);
  assert.doesNotMatch(calls[2].prompt, /Old objective|Verify the plugin build/);
  assert.deepEqual(turnInput([initial, reply, stale, current], { lastMessageId: 'u1' }).fresh, []);
  assert.doesNotMatch(turnInput([initial, reply, stale, current]).transcript, /Old objective/);
});

test('unsupported CLI goal rounds stop before invoking a driver', async () => {
  const calls = [];
  const { engine } = makeEngine({ installed: ['pi'], drivers: {
    pi(options) {
      calls.push(options);
      return { state: { decoded: 1, sessionId: 'pi-thread' }, events: { next: async () => ({ done: true, value: { result: { ok: true } } }) }, stdout: () => '', cancel() {} };
    },
  } });
  const round = message('goal-1', 'user', [{ type: 'text', text: '<goal_round>Objective: "check"\nRound: 1/5\n</goal_round>' }],
    { kind: 'goal', goalId: 'legacy', revision: 1, round: 1 });
  const events = await collect(engine.stream({ provider: 'agent-hub:pi', model: 'pi-model', sessionId: 'sess-1', messages: [round] }));
  assert.equal(finishOf(events).kind, 'stop');
  assert.equal(calls.length, 0);
});

test('confirmed legacy goal migration is serialized and remains one-time after reopening', async () => {
  const session = fakeSession();
  const legacyRounds = [];
  session.deriveMessages = () => legacyRounds;
  const nativeGoals = new Map([['native-goal-thread', null]]);
  const writes = [];
  const objective = 'Finish the saved build verification\nCheck output after restart.';
  let hostGoal = { id: 'legacy-goal', revision: 2, phase: 'active', objective, roundsStarted: 0 };
  let pauseCount = 0;
  const pauseHistory = [];
  let rejectCreate = true;
  let onNativeRead;
  let access = true;
  const models = {
    ...fakeModels(),
    async readSavedCodexGoal(threadId) {
      onNativeRead?.();
      return { ok: true, goal: nativeGoals.get(threadId) ?? null };
    },
    async manageSavedCodexGoal(threadId, action, options) {
      writes.push({ threadId, action, options });
      if (action === 'create') {
        assert.equal(hostGoal.phase, 'paused');
        if (rejectCreate) return { ok: false, error: 'Native goal creation failed.' };
      }
      if (action === 'create' || action === 'budget' || action === 'pause' || action === 'resume') {
        const old = nativeGoals.get(threadId);
        const status = action === 'pause' ? 'paused' : action === 'resume' || action === 'create' ? 'active' : options.status;
        const goal = { threadId, objective: options.objective ?? old?.objective, status, tokensUsed: 0,
          timeUsedSeconds: 0, createdAt: 1, updatedAt: 2, tokenBudget: options.tokenBudget ?? null };
        nativeGoals.set(threadId, goal);
        return { ok: true, goal };
      }
      if (action === 'clear') nativeGoals.set(threadId, null);
      return { ok: true, goal: nativeGoals.get(threadId) ?? null };
    },
  };
  const firstUser = user('u1', 'Start Codex');
  let engineRef;
  const continuationRuns = [];
  const agent = { session, status: 'idle', options: { provider: engineProviderId('codex'), model: 'gpt' },
    followup(message) {
      session.append('user/message', message);
      const run = collect(engineRef.stream({ provider: engineProviderId('codex'), model: 'gpt', sessionId: 'sess-1', messages: [firstUser, message] }));
      continuationRuns.push(run);
      return run;
    } };
  const services = { agents: { get: id => id === 'sess-1' ? agent : null }, remoteAccess: { allows: () => access }, goals: {
    get(owner) { assert.equal(owner, agent); return hostGoal; },
    pause(owner, ref) {
      assert.equal(owner, agent);
      assert.deepEqual(ref, { id: hostGoal.id, revision: hostGoal.revision });
      pauseCount++;
      pauseHistory.push({ phase: hostGoal.phase, revision: hostGoal.revision });
      return hostGoal = { ...hostGoal, phase: 'paused', revision: hostGoal.revision + 1 };
    },
  } };
  const goalDriver = threadId => options => {
    const resumedThread = options.resumeSessionId ?? threadId;
    options.onTurnStarted?.({ threadId: resumedThread, turnId: 'goal-turn' });
    return { state: { decoded: 1, sessionId: resumedThread, goal: nativeGoals.get(resumedThread) ?? null },
      events: { next: async () => ({ done: true, value: { result: { ok: true } } }) }, stdout: () => '', cancel() {} };
  };
  const drivers = { codex: goalDriver('native-goal-thread') };
  const { engine, dir, state } = makeEngine({ session, models, drivers, services });
  engineRef = engine;
  await collect(engine.stream({ provider: engineProviderId('codex'), model: 'gpt', sessionId: 'sess-1', messages: [firstUser] }));
  access = false;
  await assert.rejects(engine.sessionGoalAction('sess-1', 'read'), { code: 'AGENT_HUB_NOT_FOUND' });
  await assert.rejects(engine.codexGoalAction('sess-1', 'get'), { code: 'AGENT_HUB_NOT_FOUND' });
  access = true;
  const beforeFirstRound = await engine.sessionGoalAction('sess-1', 'read');
  assert.equal(beforeFirstRound.legacyGoal.objective, objective);
  assert.equal(beforeFirstRound.legacyGoal.round, 0);
  assert.equal(beforeFirstRound.migration.status, 'available');
  assert.deepEqual(beforeFirstRound.legacyEvents, []);
  agent.options = { provider: engineProviderId('pi'), model: 'test' };
  const unsupported = await engine.sessionGoalAction('sess-1', 'read');
  assert.equal(unsupported.migration.status, 'read-only');
  assert.equal(unsupported.legacyGoal.objective, objective);
  agent.options = { provider: engineProviderId('codex'), model: 'gpt' };
  hostGoal.roundsStarted = 3;
  legacyRounds.push(message('legacy-round-1', 'user', [{ type: 'text', text:
    `<goal_round>\nObjective: ${JSON.stringify(objective)}\nRound: 3/8\n\nContinue working toward the objective in this same session.\n</goal_round>` }],
  { kind: 'goal', goalId: 'legacy-goal', revision: 2, round: 3 }));
  const previewMigration = async () => ({ confirmMigration: true,
    migrationToken: (await engine.sessionGoalAction('sess-1', 'read')).migration.token });
  const confirmation = await previewMigration();
  assert.match(confirmation.migrationToken, /^[a-f0-9]{64}$/);
  const rebound = makeEngine({ session, models, services, drivers: { codex: goalDriver('different-native-thread') } });
  await collect(rebound.engine.stream({ provider: engineProviderId('codex'), model: 'gpt', sessionId: 'sess-1', messages: [firstUser] }));
  const differentThread = await rebound.engine.sessionGoalAction('sess-1', 'read');
  assert.notEqual(differentThread.migration.token, confirmation.migrationToken);
  assert.match((await rebound.engine.sessionGoalAction('sess-1', 'create', confirmation)).error, /preview expired/);
  hostGoal.revision++;
  assert.match((await engine.sessionGoalAction('sess-1', 'create', confirmation)).error, /preview expired/);
  hostGoal.revision--;

  agent.status = 'running';
  assert.match((await engine.sessionGoalAction('sess-1', 'create', confirmation)).error, /session is idle/);
  agent.status = 'idle';
  onNativeRead = () => { hostGoal.revision++; };
  assert.match((await engine.sessionGoalAction('sess-1', 'create', confirmation)).error, /DSH goal changed/);
  onNativeRead = null;
  hostGoal.revision--;
  assert.equal(writes.length, 0);
  assert.equal(pauseCount, 0);
  const failed = await engine.sessionGoalAction('sess-1', 'create', confirmation);
  assert.equal(failed.ok, false);
  assert.match(failed.error, /DSH goal remains paused/);
  assert.equal(pauseCount, 1, JSON.stringify(pauseHistory));
  assert.equal(writes.length, 1);
  assert.equal(continuationRuns.length, 0, 'a failed native RPC does not queue a resume turn');
  rejectCreate = false;
  assert.equal((await engine.sessionGoalAction('sess-1', 'read')).legacyEvents[0].objective, objective);
  legacyRounds.length = 0;
  const retry = await previewMigration();
  assert.notEqual(retry.migrationToken, confirmation.migrationToken);

  const [migrated, concurrent] = await Promise.all([
    engine.sessionGoalAction('sess-1', 'create', retry),
    engine.sessionGoalAction('sess-1', 'create', retry),
  ]);
  assert.equal(migrated.ok, true);
  assert.equal(migrated.migrated, true);
  assert.equal(migrated.goal.objective, objective);
  assert.equal(migrated.harness, 'codex');
  assert.equal(migrated.agentId, engineProviderId('codex'));
  assert.equal(migrated.nativeSessionBound, true);
  assert.equal(migrated.migration.status, 'migrated');
  assert.equal(concurrent.ok, true, 'a repeated confirmed migration reuses the acknowledged continuation');
  assert.equal(concurrent.migrated, true);
  assert.equal(writes.filter(row => row.action === 'create').length, 2);
  assert.equal(pauseCount, 1, JSON.stringify(pauseHistory));
  assert.equal(continuationRuns.length, 1, 'the same native goal is resumed only once');
  await Promise.all(continuationRuns);
  assert.equal(writes[0].threadId, 'native-goal-thread');
  assert.equal((await engine.sessionGoalAction('sess-1', 'events')).events.length, 1);

  const reopened = createEngine({ store: state, detector: fakeDetector(), runner: fakeRunner(async () => []), models, drivers,
    sessionFile: path.join(dir, 'engine-sessions.json') });
  reopened.attach({ get: name => name === 'sessions' ? { get: id => id === 'sess-1' ? session : undefined } : services[name] });
  const reconnected = await reopened.sessionGoalAction('sess-1', 'read');
  assert.equal(reconnected.goal.threadId, 'native-goal-thread');
  assert.equal(reconnected.migration.status, 'migrated');
  await reopened.sessionGoalAction('sess-1', 'clear');
  const repeated = await reopened.sessionGoalAction('sess-1', 'create', { confirmMigration: true });
  assert.equal(repeated.ok, false);
  assert.match(repeated.error, /already migrated once/);
});

test('a legacy goal is read-only when the current Codex thread already has a native goal', async () => {
  const session = fakeSession();
  const legacyRounds = [];
  session.deriveMessages = () => legacyRounds;
  const existing = {
    threadId: 'native-goal-thread', objective: 'Old DSH objective', status: 'active',
    tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 2, tokenBudget: null,
  };
  const writes = [];
  const models = {
    ...fakeModels(),
    async readSavedCodexGoal() { return { ok: true, goal: existing }; },
    async manageSavedCodexGoal(...args) { writes.push(args); return { ok: true, goal: existing }; },
  };
  const agent = { session, options: { provider: engineProviderId('codex'), model: 'gpt' } };
  const services = { agents: { get: id => id === 'sess-1' ? agent : null } };
  const drivers = { codex: () => ({ state: { decoded: 1, sessionId: 'native-goal-thread', goal: null },
    events: { next: async () => ({ done: true, value: { result: { ok: true } } }) }, stdout: () => '', cancel() {} }) };
  const { engine } = makeEngine({ session, models, drivers, services });
  await collect(engine.stream({ provider: engineProviderId('codex'), model: 'gpt', sessionId: 'sess-1', messages: [user('u1', 'Start Codex')] }));
  legacyRounds.push(message('legacy-round-1', 'user', [{ type: 'text', text:
    `<goal_round>\nObjective: ${JSON.stringify('Old DSH objective')}\nRound: 1/5\n</goal_round>` }],
  { kind: 'goal', goalId: 'old-goal', revision: 1, round: 1 }));

  const snapshot = await engine.sessionGoalAction('sess-1', 'read');
  assert.equal(snapshot.goal.objective, 'Old DSH objective');
  assert.equal(snapshot.legacyGoal.objective, 'Old DSH objective');
  assert.equal(snapshot.migration.status, 'native-exists');
  const migration = await engine.sessionGoalAction('sess-1', 'create', {
    confirmMigration: true, migrationToken: snapshot.migration.token,
  });
  assert.equal(migration.ok, false);
  assert.match(migration.error, /native Codex goal already exists/);
  assert.equal(migration.migration.status, 'native-exists');
  assert.equal(writes.length, 0, 'the existing native goal is never overwritten');
});

test('idle Codex goal create and resume wait for the bound turn; a pause still settling blocks resume', async () => {
  const session = fakeSession();
  const firstUser = user('u1', 'Start Codex');
  const queued = [];
  const queuedWaiters = [];
  let goalStep = 1;
  let engine;
  const agent = { session, status: 'idle', options: { provider: engineProviderId('codex'), model: 'gpt' },
    followup(message) {
      session.append('step/end', { turn: goalStep, step: 1 });
      session.append('turn/end', { turn: goalStep });
      goalStep += 1;
      session.append('turn/start', { turn: goalStep });
      session.append('step/start', { turn: goalStep, step: 1 });
      session.append('user/message', message);
      queued.push(message);
      queuedWaiters.shift()?.(message);
    } };
  const nextQueued = () => new Promise(resolve => queuedWaiters.push(resolve));
  let nativeGoal = null;
  const directCalls = [];
  const liveCalls = [];
  const driverOptions = [];
  const firstTurnEntered = Promise.withResolvers();
  const allowFirstStart = Promise.withResolvers();
  const finishFirstTurn = Promise.withResolvers();
  const secondTurnEntered = Promise.withResolvers();
  const finishSecondTurn = Promise.withResolvers();
  let activeState;
  let continuationTurns = 0;
  const models = { ...fakeModels(),
    async readSavedCodexGoal(threadId, options) {
      assert.equal(threadId, 'native-bound-thread');
      assert.equal(options.cwd, session.header.cwd);
      return { ok: true, goal: nativeGoal };
    },
    async manageSavedCodexGoal(threadId, action, options) {
      directCalls.push({ threadId, action, options });
      if (action === 'create' || action === 'resume') {
        nativeGoal = { threadId, objective: options.objective ?? nativeGoal?.objective,
          status: 'active', tokensUsed: 0, timeUsedSeconds: 0, createdAt: nativeGoal?.createdAt ?? 1,
          updatedAt: (nativeGoal?.updatedAt ?? 1) + 1, tokenBudget: options.tokenBudget ?? nativeGoal?.tokenBudget ?? null };
      } else if (action === 'pause') nativeGoal = { ...nativeGoal, status: 'paused', updatedAt: nativeGoal.updatedAt + 1 };
      return { ok: true, goal: nativeGoal };
    },
  };
  const { engine: createdEngine } = makeEngine({ session, models, services: {
    agents: { get: id => id === 'sess-1' ? agent : null },
  }, drivers: {
    codex(options) {
      driverOptions.push(options);
      const threadId = options.resumeSessionId ?? 'native-bound-thread';
      const state = { decoded: 1, sessionId: threadId, goal: nativeGoal };
      activeState = state;
      return {
        state,
        events: { async next() {
          if (!options.onTurnStarted) return { done: true, value: { result: { ok: true } } };
          continuationTurns += 1;
          if (continuationTurns === 1) {
            firstTurnEntered.resolve();
            await allowFirstStart.promise;
            options.onTurnStarted({ threadId, turnId: 'goal-turn-first' });
            await finishFirstTurn.promise;
          } else {
            if (continuationTurns === 2) secondTurnEntered.resolve();
            options.onTurnStarted({ threadId, turnId: `goal-turn-${continuationTurns}` });
            if (continuationTurns === 2) await finishSecondTurn.promise;
          }
          return { done: true, value: { result: { ok: true } } };
        } },
        stdout: () => '', cancel() {},
        async controlGoal(action) {
          liveCalls.push(action);
          if (action === 'pause') nativeGoal = { ...nativeGoal, status: 'paused', updatedAt: nativeGoal.updatedAt + 1 };
          else if (action === 'resume') nativeGoal = { ...nativeGoal, status: 'active', updatedAt: nativeGoal.updatedAt + 1 };
          if (activeState) activeState.goal = nativeGoal;
          return { ok: true, goal: nativeGoal };
        },
      };
    },
  } });
  engine = createdEngine;
  const request = messages => ({ provider: engineProviderId('codex'), model: 'gpt', sessionId: 'sess-1', messages });
  await collect(engine.stream(request([firstUser])));

  const firstQueued = nextQueued();
  const create = engine.sessionGoalAction('sess-1', 'create', { objective: 'Finish the build' });
  const createCommand = await firstQueued;
  assert.equal(createCommand.content[0].text, '/goal resume');
  const createTurn = collect(engine.stream(request([firstUser, createCommand])));
  await firstTurnEntered.promise;
  let createSettled = false;
  create.then(() => { createSettled = true; });
  await Promise.resolve();
  assert.equal(createSettled, false, 'the panel does not acknowledge only the goal/set RPC');
  assert.equal(engine.bindingOf('sess-1').goal, null, 'the goal snapshot is not committed before its same-thread turn starts');
  allowFirstStart.resolve();
  const created = await create;
  assert.equal(created.ok, true);
  assert.equal(created.goal.threadId, 'native-bound-thread');
  assert.equal(driverOptions[1].resumeSessionId, 'native-bound-thread');
  assert.equal(driverOptions[1].cwd, session.header.cwd);
  assert.equal(driverOptions[1].prompt, '/goal resume');
  assert.equal(engine.bindingOf('sess-1').goal.status, 'active');
  assert.equal(engine.bindingOf('sess-1').legacyGoalMigration, undefined);
  assert.equal(liveCalls.length, 0);

  const paused = await engine.sessionGoalAction('sess-1', 'pause');
  assert.equal(paused.ok, true);
  assert.equal(engine.codexTaskState('sess-1').pauseSettling, true);
  const blockedResume = await engine.sessionGoalAction('sess-1', 'resume');
  assert.equal(blockedResume.ok, false);
  assert.match(blockedResume.error, /paused Codex turn to finish/);
  assert.equal(liveCalls.includes('resume'), false);
  finishFirstTurn.resolve();
  await createTurn;

  const secondQueued = nextQueued();
  const resume = engine.sessionGoalAction('sess-1', 'resume');
  const resumeCommand = await secondQueued;
  const resumeTurn = collect(engine.stream(request([firstUser, resumeCommand])));
  const resumed = await resume;
  assert.equal(resumed.ok, true);
  await secondTurnEntered.promise;
  const inFlightDuplicate = await engine.sessionGoalAction('sess-1', 'resume');
  assert.equal(inFlightDuplicate.ok, true);
  assert.equal(directCalls.length, 2, 'the exact active continuation is treated as the duplicate');
  assert.equal(queued.length, 2);
  finishSecondTurn.resolve();
  await resumeTurn;
  assert.deepEqual(directCalls.map(row => row.action), ['create', 'resume']);
  assert.deepEqual(queued.map(message => message.content[0].text), ['/goal resume', '/goal resume']);
  assert.deepEqual(liveCalls, ['read', 'pause', 'read', 'read']);
  assert.deepEqual(engine.bindingOf('sess-1').cliSessionId, 'native-bound-thread');
  assert.deepEqual(engine.bindingOf('sess-1').goal.status, 'active');
  assert.equal(engine.codexTaskState('sess-1').running, false);

  const retryQueued = nextQueued();
  const retryResume = engine.sessionGoalAction('sess-1', 'resume');
  const retryCommand = await retryQueued;
  const retryTurn = collect(engine.stream(request([firstUser, retryCommand])));
  assert.equal((await retryResume).ok, true);
  await retryTurn;
  assert.equal(directCalls.length, 3, 'an idle active goal gets a new continuation instead of being swallowed by an old receipt');
  assert.equal(queued.length, 3);
});

test('a changed Codex connection cannot confirm migration; retry resumes the already written goal', async () => {
  const session = fakeSession();
  const firstUser = user('u1', 'Start Codex');
  const objective = 'Finish the saved build';
  const legacyRounds = [];
  session.deriveMessages = () => legacyRounds;
  let hostGoal = { id: 'legacy', revision: 1, phase: 'active', objective, roundsStarted: 0 };
  let pauseCount = 0;
  let assigned = { id: 'account-a', revision: 1 };
  let epoch = 'epoch-a';
  let nativeGoal = null;
  const nativeCalls = [];
  const queued = [];
  const queuedWaiters = [];
  let goalStep = 1;
  const agent = { session, status: 'idle', options: { provider: engineProviderId('codex'), model: 'gpt' },
    followup(message) {
      session.append('step/end', { turn: goalStep, step: 1 });
      session.append('turn/end', { turn: goalStep });
      goalStep += 1;
      session.append('turn/start', { turn: goalStep });
      session.append('step/start', { turn: goalStep, step: 1 });
      session.append('user/message', message);
      queued.push(message);
      queuedWaiters.shift()?.(message);
    } };
  const nextQueued = () => new Promise(resolve => queuedWaiters.push(resolve));
  const models = { ...fakeModels(),
    async readSavedCodexGoal(threadId, { connection }) {
      assert.equal(threadId, 'native-migration-thread');
      return { ok: true, goal: nativeGoal };
    },
    async manageSavedCodexGoal(threadId, action, { connection, objective: requested }) {
      nativeCalls.push({ threadId, action, connection: connection?.id });
      if (action === 'create' || action === 'resume') nativeGoal = {
        threadId, objective: requested ?? nativeGoal?.objective, status: 'active', tokensUsed: 0, timeUsedSeconds: 0,
        createdAt: nativeGoal?.createdAt ?? 1, updatedAt: (nativeGoal?.updatedAt ?? 1) + 1, tokenBudget: null,
      };
      return { ok: true, goal: nativeGoal };
    },
  };
  const connections = {
    find(_sessionId, harness) { return harness === 'codex' ? assigned : null; },
    contextEpoch() { return epoch; },
    launch(connection) { return connection ? { id: connection.id, executable: `codex-${connection.id}`, args: [], env: {} } : null; },
  };
  let engine;
  const turnOptions = [];
  const hostServices = { agents: { get: id => id === 'sess-1' ? agent : null }, goals: {
    get(owner) { assert.equal(owner, agent); return hostGoal; },
    pause(owner, ref) {
      assert.equal(owner, agent);
      assert.deepEqual(ref, { id: hostGoal.id, revision: hostGoal.revision });
      pauseCount += 1;
      return hostGoal = { ...hostGoal, phase: 'paused', revision: hostGoal.revision + 1 };
    },
  } };
  const made = makeEngine({ session, models, connections, installed: ['codex'], services: hostServices, drivers: {
    codex(options) {
      turnOptions.push(options);
      const threadId = options.resumeSessionId ?? 'native-migration-thread';
      if (options.onTurnStarted) options.onTurnStarted({ threadId, turnId: `goal-turn-${turnOptions.length}` });
      return { state: { decoded: 1, sessionId: threadId, goal: nativeGoal },
        events: { next: async () => ({ done: true, value: { result: { ok: true } } }) }, stdout: () => '', cancel() {} };
    },
  } });
  engine = made.engine;
  const request = messages => ({ provider: engineProviderId('codex'), model: 'gpt', sessionId: 'sess-1', messages });
  await collect(engine.stream(request([firstUser])));
  const confirmation = { confirmMigration: true, migrationToken: (await engine.sessionGoalAction('sess-1', 'read')).migration.token };

  const firstQueued = nextQueued();
  const firstAttempt = engine.sessionGoalAction('sess-1', 'create', confirmation);
  const firstCommand = await firstQueued;
  assigned = { id: 'account-b', revision: 1 };
  epoch = 'epoch-b';
  await collect(engine.stream(request([firstUser, firstCommand])));
  const failed = await firstAttempt;
  assert.equal(failed.ok, false);
  assert.match(failed.error, /thread, connection, workspace, or permissions changed/);
  assert.equal(engine.bindingOf('sess-1').legacyGoalMigration, undefined);
  assert.equal(engine.bindingOf('sess-1').goal, null, 'the unconfirmed active RPC is not saved as a completed migration');
  assert.equal(turnOptions.length, 1, 'the changed connection never starts an app-server turn');
  assert.equal(pauseCount, 1);

  assigned = { id: 'account-a', revision: 1 };
  epoch = 'epoch-a';
  const retryToken = (await engine.sessionGoalAction('sess-1', 'read')).migration.token;
  const retryQueued = nextQueued();
  const retry = engine.sessionGoalAction('sess-1', 'create', { confirmMigration: true, migrationToken: retryToken });
  const retryCommand = await retryQueued;
  const retryTurn = collect(engine.stream(request([firstUser, retryCommand])));
  const migrated = await retry;
  assert.equal(migrated.ok, true);
  assert.equal(migrated.migrated, true);
  assert.equal(migrated.goal.threadId, 'native-migration-thread');
  assert.deepEqual(nativeCalls.map(({ action }) => action), ['create', 'resume']);
  assert.equal(nativeCalls[1].connection, 'account-a');
  assert.equal(pauseCount, 1, 'retry does not pause or rewrite the legacy goal twice');
  assert.ok(engine.bindingOf('sess-1').legacyGoalMigration);
  await retryTurn;
});

test('idle Codex goal operations pin cwd across a pending native read or write', async (t) => {
  for (const pendingPhase of ['read', 'write', 'permission', 'session']) await t.test(`${pendingPhase} snapshot changes during native RPC`, async () => {
    const session = fakeSession();
    const originalCwd = session.header.cwd;
    let permissionMode = 'workspace-write';
    const firstUser = user('u1', 'Start Codex');
    const agent = { session, status: 'idle', options: { provider: engineProviderId('codex'), model: 'gpt' } };
    const readEntered = Promise.withResolvers();
    const releaseRead = Promise.withResolvers();
    const writeEntered = Promise.withResolvers();
    const releaseWrite = Promise.withResolvers();
    const readCwds = [];
    const writeCwds = [];
    const followups = [];
    const runs = [];
    const driverOptions = [];
    let nativeGoal = null;
    let engine;
    const models = { ...fakeModels(),
      async readSavedCodexGoal(threadId, options) {
        readCwds.push(options.cwd);
        if (pendingPhase === 'read') {
          readEntered.resolve();
          await releaseRead.promise;
        }
        return { ok: true, goal: nativeGoal };
      },
      async manageSavedCodexGoal(threadId, action, options) {
        writeCwds.push(options.cwd);
        nativeGoal = { threadId, objective: options.objective, status: 'active', tokensUsed: 0,
          timeUsedSeconds: 0, createdAt: 1, updatedAt: 2, tokenBudget: null };
        if (pendingPhase !== 'read') {
          writeEntered.resolve();
          await releaseWrite.promise;
        }
        return { ok: true, goal: nativeGoal };
      },
    };
    agent.followup = (message) => {
      followups.push(message);
      session.append('step/end', { turn: 1, step: 1 });
      session.append('turn/end', { turn: 1 });
      session.append('turn/start', { turn: 2 });
      session.append('step/start', { turn: 2, step: 1 });
      session.append('user/message', message);
      const run = collect(engine.stream({ provider: engineProviderId('codex'), model: 'gpt', sessionId: 'sess-1', messages: [firstUser, message] }));
      runs.push(run);
      return run;
    };
    const made = makeEngine({ session, models, services: {
      agents: { get: id => id === 'sess-1' ? agent : null },
      sandboxPolicy: { resolve: () => ({ mode: permissionMode }) },
    }, drivers: {
      codex(options) {
        driverOptions.push(options);
        const threadId = options.resumeSessionId ?? 'native-cwd-thread';
        options.onTurnStarted?.({ threadId, turnId: `turn-${driverOptions.length}` });
        return { state: { decoded: 1, sessionId: threadId, goal: nativeGoal },
          events: { next: async () => ({ done: true, value: { result: { ok: true } } }) }, stdout: () => '', cancel() {} };
      },
    } });
    engine = made.engine;
    await collect(engine.stream({ provider: engineProviderId('codex'), model: 'gpt', sessionId: 'sess-1', messages: [firstUser] }));

    const pending = engine.sessionGoalAction('sess-1', 'create', { objective: 'Keep the original workspace' });
    const rpcEntered = pendingPhase === 'read' ? readEntered : writeEntered;
    const reachedRpc = await Promise.race([
      rpcEntered.promise.then(() => 'rpc'),
      pending.then(result => ({ early: result })),
    ]);
    assert.equal(reachedRpc, 'rpc', `operation returned before expected RPC: ${JSON.stringify(reachedRpc)}`);
    if (pendingPhase === 'read') {
      await readEntered.promise;
      session.header.cwd = 'D:/work/changed-during-rpc';
      releaseRead.resolve();
    } else {
      await writeEntered.promise;
      if (pendingPhase === 'write') session.header.cwd = 'D:/work/changed-during-rpc';
      else if (pendingPhase === 'permission') permissionMode = 'read-only';
      else agent.session = { ...session };
      releaseWrite.resolve();
    }
    const result = await pending;
    await Promise.all(runs);
    assert.equal(result.ok, false);
    assert.match(result.error, /changed while its native goal (?:was being read|operation was in progress)/);
    assert.deepEqual(readCwds, [originalCwd]);
    if (pendingPhase === 'read') assert.deepEqual(writeCwds, []);
    else assert.deepEqual(writeCwds, [originalCwd], 'the goal/set RPC uses the workspace captured at operation start');
    assert.deepEqual(followups, [], 'a changed workspace never queues the continuation');
    assert.equal(driverOptions.length, 1, 'no resumed native turn is started');
  });
});

test('an explicit pre-start followup refusal safely pauses the goal; an entered driver failure is not rolled back', async (t) => {
  for (const mode of ['refused', 'driver-failed']) await t.test(mode, async () => {
    const session = fakeSession();
    const firstUser = user('u1', 'Start Codex');
    const agent = { session, status: 'idle', options: { provider: engineProviderId('codex'), model: 'gpt' } };
    let nativeGoal = null;
    let engine;
    const nativeCalls = [];
    const models = { ...fakeModels(),
      async readSavedCodexGoal(threadId, options) { return { ok: true, goal: nativeGoal }; },
      async manageSavedCodexGoal(threadId, action, options) {
        nativeCalls.push({ action, cwd: options.cwd });
        if (action === 'create') nativeGoal = { threadId, objective: options.objective, status: 'active', tokensUsed: 0,
          timeUsedSeconds: 0, createdAt: 1, updatedAt: 2, tokenBudget: null };
        if (action === 'pause') nativeGoal = { ...nativeGoal, status: 'paused', updatedAt: nativeGoal.updatedAt + 1 };
        return { ok: true, goal: nativeGoal };
      },
    };
    const followupRuns = [];
    agent.followup = (message) => {
      if (mode === 'refused') throw new Error('host rejected followup');
      session.append('step/end', { turn: 1, step: 1 });
      session.append('turn/end', { turn: 1 });
      session.append('turn/start', { turn: 2 });
      session.append('step/start', { turn: 2, step: 1 });
      session.append('user/message', message);
      const run = collect(engine.stream({ provider: engineProviderId('codex'), model: 'gpt', sessionId: 'sess-1', messages: [firstUser, message] }));
      followupRuns.push(run);
      return run;
    };
    const { engine: createdEngine } = makeEngine({ session, models, services: {
      agents: { get: id => id === 'sess-1' ? agent : null },
    }, drivers: {
      codex(options) {
        const threadId = options.resumeSessionId ?? 'native-followup-thread';
        const started = Boolean(options.onTurnStarted);
        if (mode !== 'driver-failed') options.onTurnStarted?.({ threadId, turnId: 'goal-turn' });
        return { state: { decoded: 1, sessionId: threadId, goal: nativeGoal },
          events: { next: async () => ({ done: true, value: { result: started ? { ok: false, error: 'startup ended' } : { ok: true } } }) },
          stdout: () => '', cancel() {} };
      },
    } });
    engine = createdEngine;
    await collect(engine.stream({ provider: engineProviderId('codex'), model: 'gpt', sessionId: 'sess-1', messages: [firstUser] }));
    const result = await engine.sessionGoalAction('sess-1', 'create', { objective: 'Finish safely' });
    await Promise.all(followupRuns);
    assert.equal(result.ok, false);
    if (mode === 'refused') {
      assert.equal(nativeGoal.status, 'paused');
      assert.equal(result.goal.status, 'paused');
      assert.match(result.error, /safely paused/);
      assert.deepEqual(nativeCalls.map(({ action }) => action), ['create', 'pause']);
      assert.equal(engine.bindingOf('sess-1').goal.status, 'paused');
    } else {
      assert.equal(nativeGoal.status, 'active', 'a driver that entered the thread is not blindly rolled back');
      assert.deepEqual(nativeCalls.map(({ action }) => action), ['create']);
    }
    assert.ok(nativeCalls.every(({ cwd }) => cwd === session.header.cwd));
  });
});

test('Codex goal events stay with their native thread and connection', async () => {
  const session = fakeSession();
  const agent = { session, status: 'idle', options: { provider: engineProviderId('codex'), model: 'gpt' } };
  let engine;
  let goalStep = 1;
  const history = [];
  const continuationRuns = [];
  agent.followup = (message) => {
    session.append('step/end', { turn: goalStep, step: 1 });
    session.append('turn/end', { turn: goalStep });
    goalStep += 1;
    session.append('turn/start', { turn: goalStep });
    session.append('step/start', { turn: goalStep, step: 1 });
    session.append('user/message', message);
    const run = collect(engine.stream({ provider: engineProviderId('codex'), model: 'gpt', sessionId: 'sess-1', messages: [...history, message] }));
    continuationRuns.push(run);
    return run;
  };
  let assigned = { id: 'account-a', revision: 1 };
  let epoch = 'epoch-a';
  const nativeGoals = new Map();
  const goalKey = (connectionId, threadId) => `${connectionId}:${threadId}`;
  const threadIds = ['thread-a', 'thread-a', 'thread-a', 'thread-b', 'thread-b', 'thread-c'];
  let turns = 0;
  const models = {
    ...fakeModels(),
    async readSavedCodexGoal(threadId, { connection }) {
      return { ok: true, goal: nativeGoals.get(goalKey(connection.id, threadId)) ?? null };
    },
    async manageSavedCodexGoal(threadId, action, { connection, objective, tokenBudget }) {
      assert.equal(action, 'create');
      const key = goalKey(connection.id, threadId);
      const goal = { threadId, objective, status: 'active', tokensUsed: 0, timeUsedSeconds: 0,
        createdAt: 1, updatedAt: (nativeGoals.get(key)?.updatedAt ?? 1) + 1, tokenBudget: tokenBudget ?? null };
      nativeGoals.set(key, goal);
      return { ok: true, goal };
    },
  };
  const connections = {
    find(_sessionId, harness) { return harness === 'codex' ? assigned : null; },
    contextEpoch() { return epoch; },
    launch(connection) { return connection ? { id: connection.id, executable: `codex-${connection.id}`, args: [], env: {} } : null; },
  };
  ({ engine } = makeEngine({ session, models, connections, installed: ['codex'], services: {
    agents: { get: id => id === 'sess-1' ? agent : null },
  }, drivers: {
    codex(options) {
      const turn = turns++;
      const threadId = options.onTurnStarted ? options.resumeSessionId ?? threadIds[turn] : threadIds[turn];
      options.onTurnStarted?.({ threadId, turnId: `goal-turn-${turn}` });
      const connectionId = options.connection?.id ?? 'default';
      const state = { decoded: 1, sessionId: threadId };
      if (turn !== 3) state.goal = nativeGoals.get(goalKey(connectionId, threadId)) ?? null;
      return {
        state,
        events: (async function* () { return { result: { ok: true } }; })(),
        stdout: () => '', cancel() {},
      };
    },
  } }));
  const send = async (id) => {
    history.push(user(id, `Request ${id}`));
    const result = await collect(engine.stream({ provider: engineProviderId('codex'), model: 'gpt', sessionId: 'sess-1', messages: history }));
    assert.equal(finishOf(result).kind, 'stop', `${JSON.stringify(finishOf(result))} · driver turns: ${turns}`);
    history.push(assistant(`answer-${id}`, 'Done.'));
  };
  const events = async () => (await engine.sessionGoalAction('sess-1', 'events')).events;

  await send('u1');
  assert.equal((await engine.sessionGoalAction('sess-1', 'create', { objective: 'Goal on thread A' })).ok, true);
  await Promise.all(continuationRuns);
  const threadAEvents = await events();
  assert.equal(threadAEvents.length, 1);
  assert.equal(threadAEvents[0].goal.threadId, 'thread-a');

  await send('u2');
  assert.deepEqual(await events(), threadAEvents, 'refreshing the same bound thread keeps its observed history');

  await send('u3');
  const newThread = await engine.sessionGoalAction('sess-1', 'events');
  assert.deepEqual(newThread.events, [], 'a new native thread does not inherit the previous thread event history');
  assert.equal(newThread.goal, null, 'a missing snapshot on a new native thread does not retain the previous goal');
  assert.equal((await engine.sessionGoalAction('sess-1', 'create', { objective: 'Goal on thread B' })).ok, true);
  await Promise.all(continuationRuns);
  const threadBEvents = await events();
  assert.equal(threadBEvents.length, 1);
  assert.equal(threadBEvents[0].goal.threadId, 'thread-b');

  assigned = { id: 'account-b', revision: 1 };
  epoch = 'epoch-b';
  await send('u4');
  assert.deepEqual(await events(), [], 'the same native thread ID in another connection has separate goal events');
  engine.dispose();
});

test('enginePrompt carries the briefing, the earlier conversation and the new message', () => {
  const log = [user('u1', 'first'), assistant('a1', 'answer'), user('u2', 'second')];
  const prompt = enginePrompt({ ...turnInput(log, null), briefing: 'BRIEFING' });
  const briefing = prompt.indexOf('BRIEFING');
  const context = prompt.indexOf('<conversation>');
  const messageAt = prompt.indexOf('<user_message>');
  assert.ok(briefing >= 0 && briefing < context && context < messageAt, 'briefing, then context, then the message');
  assert.match(prompt, /用户：first\n助手：answer/);
  assert.match(prompt, /<user_message>\nsecond\n<\/user_message>/);

  // A later turn sends the message alone.
  const bare = enginePrompt(turnInput(log, { lastMessageId: 'u1' }));
  assert.equal(bare, 'second');

  // Nothing new to send: the CLI is asked to finish its answer.
  assert.equal(enginePrompt(turnInput(log, { lastMessageId: 'u2' })), 'Your previous reply may have been cut off before it was complete. Continue from where you stopped and finish the answer to my last message. If it was already complete, reply with exactly: 已完成。');

  // A long transcript keeps its newest part.
  const long = enginePrompt({
    fresh: [user('u', 'now')],
    transcript: new Array(80).fill('x'.repeat(1_500)).join('\n'),
    needsTranscript: true,
  });
  assert.ok(long.length < 20_000, `transcript stays bounded (${long.length})`);
});

test('auxiliaryPrompt states the request and the conversation', () => {
  const title = auxiliaryPrompt({ purpose: 'session-title', messages: [
    { role: 'system', content: [{ type: 'text', text: 'Title the conversation.' }] },
    user('u1', 'fix the login page'),
  ] });
  assert.match(title, /short title/);
  assert.match(title, /系统：Title the conversation\./);
  assert.match(title, /用户：fix the login page/);
  assert.match(auxiliaryPrompt({ purpose: 'compaction', messages: [] }), /summarize/);
});

/* ------------------------------------------------------------------- engine */

test('Provider routes: ids, the harness they name, and the models they advertise', async () => {
  assert.equal(engineProviderId('claude'), 'agent-hub:claude');
  assert.equal(engineAdapterOf('agent-hub:claude'), 'claude');
  assert.equal(engineAdapterOf('agent-hub:zcode'), null, 'only harnesses whose output can be read');
  assert.equal(engineAdapterOf('deepseek-account'), null);
  assert.equal(engineAdapterOf('agent-hub:'), null);
  assert.equal(engineAdapterOf(undefined), null);
  assert.deepEqual([...ENGINE_ADAPTERS], ['claude', 'codex', 'opencode', 'pi', 'grok']);

  const { engine } = makeEngine();
  const { adapter } = engine;
  assert.deepEqual(adapter.providerInfo('agent-hub:claude'), { id: 'agent-hub:claude', name: 'Claude Code' });

  const models = await adapter.listModels('agent-hub:claude');
  assert.deepEqual(models.map((model) => model.id), ['default', 'opus'], 'unique, non-empty ids');
  assert.deepEqual(models[1], { provider: 'agent-hub:claude', id: 'opus', name: 'Claude Opus', description: 'flagship', inputModalities: ['text', 'image'] });

  // DSH requires the exact id back, a non-empty name, and efforts the argv can carry.
  const opus = await adapter.resolveModel('agent-hub:claude', 'opus');
  assert.equal(opus.id, 'opus');
  assert.equal(opus.provider, 'agent-hub:claude');
  assert.deepEqual(opus.reasoning, { efforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }, { id: 'max', name: 'max' }] }, "'ultra' is not a level the CLI takes");
  const custom = await adapter.resolveModel('agent-hub:claude', 'some-unlisted-model');
  assert.equal(custom.name, 'some-unlisted-model', 'an unlisted id routes with its own name');
  assert.equal(custom.reasoning, undefined);
  const gpt = await adapter.resolveModel('agent-hub:codex', 'gpt');
  assert.deepEqual(gpt.reasoning, { efforts: [{ id: 'high', name: 'high' }] }, "'minimal' has no flag in this plugin, so it is not offered");
  assert.equal((await adapter.resolveModel('agent-hub:pi', 'pi-model')).reasoning, undefined, 'Pi has no effort flag here');
  // A route declares image input only where the harness takes images (`images.js`): DSH sends a model none otherwise.
  assert.deepEqual(gpt.inputModalities, ['text', 'image'], 'Codex takes images');
  assert.deepEqual(opus.inputModalities, ['text', 'image'], "the Claude family takes images on the stream input of a conversation turn");
  // A harness with no models stays out of DSH's catalog rather than failing it.
  assert.deepEqual(await adapter.listModels('agent-hub:grok'), []);
  await assert.rejects(adapter.listModels('other-provider'), /unknown agent-hub provider/);

  // A CLI turn is never re-run by the host on its own.
  const policy = adapter.providerRetryPolicy('agent-hub:claude');
  assert.equal(policy.maxRetries, 0);
  assert.equal(policy.retryableCodes.includes('RATE_LIMIT'), false);
  // The adapter's own stream is never the one that runs.
  await assert.rejects(collect(adapter.stream({})), /NOT_INTERCEPTED/);
});

test('A protocol driver offers the levels its harness listed; the family plans offer the levels of Claude\'s argv', async () => {
  // Each driver hands the effort to its harness and refuses one it does not take before anything
  // runs (`acp.rs::acp_effort`, `pi.rs`, `codex-appserver-driver.js`, `zcode.rs::listsLevel`), so what
  // the harness reported for the model can be offered as it is.
  const fakeDriver = () => ({
    state: {},
    events: { [Symbol.asyncIterator]() { return this; }, async next() { return { done: true, value: { result: { ok: true } } }; } },
    stdout: () => '',
    cancel() {},
  });
  const listing = () => ({
    updatedAt: 1,
    providers: {},
    agents: {
      pi: { ok: true, models: [{ id: 'pi-model', name: 'Pi Model', reasoningEfforts: [{ id: 'off' }, { id: 'high' }, { id: 'xhigh' }] }] },
      codex: { ok: true, models: [{ id: 'gpt', name: 'GPT', reasoningEfforts: [{ id: 'minimal' }, { id: 'high' }] }] },
      glm: { ok: true, models: [{ id: 'glm-5.3', name: 'GLM-5.3', reasoningEfforts: [{ id: 'low' }, { id: 'ultra' }] }] },
    },
  });
  const models = { list: listing, async discoverAgent() {} };
  const installed = ['claude', 'codex', 'pi', 'glm'];
  const start = () => () => fakeDriver();
  const { engine } = makeEngine({ models, installed, drivers: { pi: start(), codex: start(), glm: start() } });
  const efforts = async (provider, model) => (await engine.adapter.resolveModel(provider, model)).reasoning;
  assert.deepEqual(await efforts('agent-hub:pi', 'pi-model'), { efforts: [{ id: 'off', name: 'off' }, { id: 'high', name: 'high' }, { id: 'xhigh', name: 'xhigh' }] });
  assert.deepEqual(await efforts('agent-hub:codex', 'gpt'), { efforts: [{ id: 'minimal', name: 'minimal' }, { id: 'high', name: 'high' }] }, 'the app-server takes the level `model/list` reported');
  // GLM and MiMo run Claude's argv through a family driver: only the levels its `--effort` takes.
  assert.deepEqual(await efforts('agent-hub:glm', 'glm-5.3'), { efforts: [{ id: 'low', name: 'low' }] }, "'ultra' is not a level the CLI takes");

  // Without a driver the same lists offer only what an argv form can carry (the plugin's own stdout reader).
  const plain = makeEngine({ models, installed });
  assert.equal((await plain.engine.adapter.resolveModel('agent-hub:pi', 'pi-model')).reasoning, undefined);
  assert.equal((await plain.engine.adapter.resolveModel('agent-hub:codex', 'gpt')).reasoning.efforts.length, 1, "'minimal' has no flag in this plugin");
});

test('OpenCode keeps the selected native effort when switching models in a resumed session and in an auxiliary request', async () => {
  const runs = [];
  const driver = (options) => {
    runs.push(options);
    return {
      state: { sessionId: 'native-open-code' },
      events: (async function* () {
        yield { type: 'session', id: 'native-open-code' };
        yield { type: 'text', text: 'Done.' };
        return { result: { ok: true } };
      })(),
      stdout: () => '',
      cancel() {},
    };
  };
  const { engine } = makeEngine({
    installed: ['opencode'], drivers: { opencode: driver }, session: fakeSession(),
    models: { list: () => ({ agents: { opencode: { ok: true, models: [
      { id: 'vendor/second', reasoningEfforts: [{ id: 'boost' }, { id: 'Vendor_Turbo' }, { id: 'not valid' }] },
    ] } } }) },
  });
  assert.deepEqual((await engine.adapter.resolveModel('agent-hub:opencode', 'vendor/second')).reasoning.efforts.map(({ id }) => id),
    ['boost', 'Vendor_Turbo']);
  const send = (messages, extra) => collect(engine.stream(request(messages, { provider: 'agent-hub:opencode', ...extra })));
  const opening = user('u1', 'Open.');
  assert.deepEqual(finishOf(await send([opening], { model: 'vendor/first', reasoningEffort: 'low' })), { kind: 'stop' });
  assert.deepEqual(finishOf(await send([opening, user('u2', 'Continue.')], { model: 'vendor/second', reasoningEffort: 'Vendor_Turbo' })), { kind: 'stop' });
  assert.deepEqual(finishOf(await send([opening], { model: 'vendor/second', reasoningEffort: 'boost', purpose: 'session-title' })), { kind: 'stop' });
  assert.deepEqual(runs.map(({ model, effort, resumeSessionId }) => [model, effort, resumeSessionId]), [
    ['vendor/first', 'low', null],
    ['vendor/second', 'Vendor_Turbo', 'native-open-code'],
    ['vendor/second', 'boost', undefined],
  ]);
});

test('A request on another provider reaches the host adapter untouched', async () => {
  const { engine } = makeEngine();
  let passed = 0;
  const own = [{ type: 'finish', reason: { kind: 'stop' } }];
  const chunks = await collect(engine.stream({ provider: 'deepseek-account', model: 'x', messages: [] }, () => { passed += 1; return own; }));
  assert.equal(passed, 1);
  assert.deepEqual(chunks, own);
  assert.deepEqual(await collect(engine.stream({}, () => own)), own, 'a request without a provider passes through too');
});

test('A conversation turn: the CLI answers, its tools become session events, later turns resume', async () => {
  const runner = fakeRunner(async (options, count) => (count === 1 ? CLAUDE_TURN : ['{"type":"result","subtype":"success","result":"Second answer.","session_id":"ses_abc","usage":{"input_tokens":7,"output_tokens":2}}']));
  const session = fakeSession();
  const { engine, dir } = makeEngine({ runner, session, sandbox: 'workspace-write' });

  const chunks = await collect(engine.stream(request([user('u1', 'read a.ts')]), () => { throw new Error('next() must not be reached'); }));
  assert.deepEqual(chunks.map((chunk) => chunk.type), ['block-start', 'reasoning-delta', 'reasoning-delta', 'block-end', 'block-start', 'text-delta', 'text-delta', 'block-end', 'usage', 'finish']);
  assert.equal(chunks[1].text, 'Let me ');
  assert.equal(chunks[0].blockType, 'reasoning');
  assert.deepEqual(chunks[3].block, { type: 'reasoning', text: 'Let me look.' });
  assert.deepEqual(chunks[7].block, { type: 'text', text: 'The file exports `a`.' });
  assert.deepEqual(chunks[8], { type: 'usage', usage: { inputTokens: 42, outputTokens: 11, cacheReadTokens: 100, cacheWriteTokens: 4 } });
  assert.deepEqual(finishOf(chunks), { kind: 'stop' });
  assert.equal(chunks.filter((chunk) => chunk.type === 'finish').length, 1, 'finish is the one closing chunk');

  // The tool is in the session log as DSH's own events, inside the open step.
  const written = session.log.slice(3).map((event) => event.type);
  assert.deepEqual(written, ['assistant/message', 'tool/call', 'tool/result']);
  const [declaration, call, result] = session.log.slice(3);
  assert.deepEqual(declaration.data.message.content, [{ type: 'tool-call', id: 'toolu_1', name: 'read', arguments: '{"file_path":"src/a.ts"}' }]);
  assert.deepEqual(declaration.data.message.source, { kind: 'model', provider, model: 'opus' });
  assert.deepEqual([call.data.turn, call.data.step, call.data.callId, call.data.name], [1, 1, 'toolu_1', 'read']);
  assert.deepEqual(result, {
    seq: 5,
    type: 'tool/result',
    data: { turn: 1, step: 1, message: { id: 'toolu_1-result', role: 'tool', toolCallId: 'toolu_1', content: [{ type: 'text', text: 'export const a = 1;' }], source: { kind: 'tool', callId: 'toolu_1' } } },
    surfaceOp: 'append',
    sourceEventSeqs: [4],
  });

  // The invocation: the session's cwd, the sandbox's permission, streaming text.
  const first = runner.runs[0];
  assert.equal(first.cwd, 'D:/work/project');
  assert.equal(first.model, 'opus');
  assert.equal(first.approval, 'auto');
  assert.equal(first.resumeSessionId, null);
  assert.equal(first.timeoutMs, 30 * 60 * 1000);
  assert.ok(first.extraArgs.includes('--include-partial-messages'));
  assert.equal(first.prompt, 'read a.ts', 'the first turn sends the message; there is no earlier conversation');
  assert.equal(runner.runs[0].entry.command, 'claude');

  // The binding keeps the CLI's own session id and the delivered message.
  const binding = engine.bindingOf('sess-1');
  assert.equal(binding.adapter, 'claude');
  assert.equal(binding.cliSessionId, 'ses_abc');
  assert.equal(binding.lastMessageId, 'u1');
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'engine-sessions.json'), 'utf8'));
  assert.equal(saved.sessions['sess-1'].cliSessionId, 'ses_abc');

  // The second turn resumes the CLI session and sends only the new message.
  const second = await collect(engine.stream(request([user('u1', 'read a.ts'), assistant('a1', 'The file exports `a`.'), user('u2', 'now b.ts')])));
  assert.equal(joined(second, 'text-delta'), 'Second answer.');
  assert.deepEqual(finishOf(second), { kind: 'stop' });
  assert.equal(runner.runs[1].resumeSessionId, 'ses_abc');
  assert.equal(runner.runs[1].prompt, 'now b.ts');
  assert.equal(engine.bindingOf('sess-1').lastMessageId, 'u2');

  assert.deepEqual(runner.cancels, [], 'a turn that ends by itself is not cancelled');
});

test('A first turn after a model switch sends the earlier conversation as context', async () => {
  const runner = fakeRunner(async () => ['{"type":"result","subtype":"success","result":"ok","session_id":"s2","usage":{"input_tokens":1,"output_tokens":1}}']);
  const { engine } = makeEngine({ runner });
  const log = [user('u1', 'earlier question'), assistant('a1', 'earlier answer'), user('u2', 'new question')];
  await collect(engine.stream(request(log)));
  assert.equal(runner.runs[0].prompt, '下面是你接手之前这段对话里已有的内容，当时由另一个模型回答。只作为背景了解，不要复述，也不要单独回应：\n<conversation>\n用户：earlier question\n助手：earlier answer\n</conversation>\n\n<user_message>\nnew question\n</user_message>');
});

test('a harness switch keeps recovery pending until the new native thread accepts the bounded history', async () => {
  const calls = [];
  const runner = fakeRunner(async () => ['{"type":"result","subtype":"success","result":"ok","session_id":"original","usage":{"input_tokens":1,"output_tokens":1}}']);
  const { engine } = makeEngine({ runner, drivers: {
    codex(options) {
      const attempt = calls.push(options);
      return {
        state: { decoded: 1, sessionId: `codex-${attempt}` },
        events: { next: async () => ({ done: true, value: { result: { ok: attempt !== 1, error: 'startup failed' } } }) },
        stdout: () => '',
        cancel() {},
      };
    },
  } });
  const previous = Array.from({ length: 210 }, (_, index) => user(`user-${index}`, `History ${index}`));
  await collect(engine.stream(request(previous.slice(0, 1))));
  const originalBinding = engine.bindingOf('sess-1');
  assert.equal(originalBinding.cliSessionId, 'original');
  const code = `\n\n\`\`\`js\n${'console.log("你好😊");\n'.repeat(130)}\`\`\`\n`;
  const history = [...previous, assistant('a1', code), message('ctx', 'user', ['Injected context'], { kind: 'system' })];
  const codex = (messages) => ({ provider: 'agent-hub:codex', model: 'gpt', sessionId: 'sess-1', messages });
  const ask = user('q1', 'Current question');
  const again = user('q2', 'Try again');
  assert.equal(finishOf(await collect(engine.stream(codex([...history, ask])))).kind, 'error');
  assert.deepEqual(engine.bindingOf('sess-1'), originalBinding);
  assert.equal(finishOf(await collect(engine.stream(codex([...history, ask, again])))).kind, 'stop');
  assert.deepEqual(calls.map(({ resumeSessionId }) => resumeSessionId), [null, null]);
  for (const { prompt } of calls) {
    const encoded = prompt.split('历史对话（JSON）\n')[1].split('\n\n<user_message>')[0];
    const entries = JSON.parse(encoded);
    assert.equal(entries.length, 200);
    assert.ok(entries.some(({ role, content }) => role === 'assistant' && content === code));
    assert.doesNotMatch(encoded, /Injected context/);
    assert.match(prompt, /可能已省略或缩短/);
  }
  assert.match(calls[1].prompt, /Current question/);
  assert.equal(engine.bindingOf('sess-1').cliSessionId, 'codex-2');
});

test('a host fork restores saved conversation until its first native reply succeeds', async () => {
  const calls = [];
  const session = fakeSession();
  session.header.isSeeded = true;
  const { engine } = makeEngine({ session, drivers: {
    codex(options) {
      const attempt = calls.push(options);
      return {
        state: { decoded: 1, sessionId: attempt === 1 ? 'failed-native-child' : 'native-child' },
        events: { next: async () => ({ done: true, value: { result: { ok: attempt !== 1, error: 'startup failed' } } }) },
        stdout: () => '',
        cancel() {},
      };
    },
  } });
  const history = [
    user('first', 'Inherited question'),
    message('skills', 'user', ['Skill catalog entry\n'.repeat(32)], { kind: 'skill-catalog' }),
    assistant('first-answer', 'Inherited answer'),
  ];
  const edited = user('edited', 'Edited question');
  const followUp = user('follow-up', 'Follow up');
  const send = (messages) => collect(engine.stream(request(messages, { provider: 'agent-hub:codex', model: 'gpt' })));
  assert.equal(finishOf(await send([...history, edited])).kind, 'error');
  assert.equal(engine.bindingOf('sess-1'), null);
  assert.equal(finishOf(await send([...history, edited])).kind, 'stop');
  assert.equal(finishOf(await send([...history, edited, followUp])).kind, 'stop');
  assert.deepEqual(calls.map(({ resumeSessionId }) => resumeSessionId), [null, null, 'native-child']);
  for (const { prompt } of calls.slice(0, 2)) {
    const [encoded, current] = prompt.split('历史对话（JSON）\n')[1].split('\n\n<user_message>\n');
    assert.deepEqual(JSON.parse(encoded), [
      { role: 'user', content: 'Inherited question' },
      { role: 'assistant', content: 'Inherited answer' },
    ]);
    assert.equal(current.trim(), 'Edited question\n</user_message>');
  }
  assert.equal(calls[2].prompt, 'Follow up');
});

test('native usage links persist across failed recovery, connection changes and reload without seeding a fork', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-engine-usage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore({ file: path.join(dir, 'state.json') });
  const connections = createConnections({ store, secrets: createSecrets({ file: path.join(dir, 'secrets.json') }) });
  const home = path.join(dir, 'native-default');
  const oldHome = path.join(dir, 'native-discarded');
  const [oldConnection] = connections.save({ provider: 'codex', name: 'Discard later', configDir: oldHome }).connections;
  const sessionFile = path.join(dir, 'engine-sessions.json');
  fs.writeFileSync(sessionFile, JSON.stringify({ version: 1, sessions: {
    'sess-1': { adapter: 'glm', cliSessionId: 'former-claude', lastMessageId: 'u1' },
  } }));
  let attempts = 0;
  const build = () => createEngine({
    store, connections, sessionFile, detector: fakeDetector(), runner: fakeRunner(async () => []), models: fakeModels(),
    environmentFor: () => ({ CODEX_HOME: home }),
    drivers: { codex() {
      const attempt = ++attempts;
      const id = attempt === 1 ? 'failed-native' : 'continued-native';
      const events = [{ value: { type: 'session', id }, done: false }];
      return {
        state: { decoded: 1, sessionId: id },
        events: { next: async () => events.shift() ?? { done: true, value: { result: { ok: attempt !== 1 } } } },
        stdout: () => '', cancel() {},
      };
    } },
  });
  const engine = build();
  const sessionId = 'sess-1';
  assert.deepEqual(engine.usageLinksOf(sessionId), [{ provider: 'claude', id: 'former-claude' }]);
  assert.equal(engine.usageHistoryLimited(sessionId), true);
  connections.assign(sessionId, oldConnection.id);
  const selected = messages => request(messages, { provider: 'agent-hub:codex', model: 'gpt' });
  assert.equal(finishOf(await collect(engine.stream(selected([user('u2', 'first attempt')])))).kind, 'error');
  assert.equal(engine.bindingOf(sessionId).cliSessionId, 'former-claude');
  assert.deepEqual(engine.usageLinksOf(sessionId), [
    { provider: 'codex', id: 'failed-native', home: oldHome }, { provider: 'claude', id: 'former-claude' },
  ]);
  connections.remove(oldConnection.id);
  assert.equal(finishOf(await collect(engine.stream(selected([user('u2', 'first attempt'), user('u3', 'continue')])))).kind, 'stop');
  assert.equal(finishOf(await collect(engine.stream(selected([user('u4', 'resume same native')])))).kind, 'stop');
  const reloaded = build();
  const links = reloaded.usageLinksOf(sessionId);
  assert.deepEqual(links, [
    { provider: 'codex', id: 'failed-native', home: oldHome },
    { provider: 'codex', id: 'continued-native', home },
    { provider: 'claude', id: 'former-claude' },
  ]);
  links[0].id = 'changed by reader';
  assert.equal(reloaded.usageLinksOf(sessionId)[0].id, 'failed-native');
  assert.equal(reloaded.usageHistoryLimited(sessionId), true);
  assert.deepEqual(reloaded.usageLinksOf('sess-fork'), []);
  assert.equal(reloaded.usageHistoryLimited('sess-fork'), false);
});

test('recovery applies the JSON byte limit to escaped Unicode and keeps the latest entries', () => {
  const long = '"😊\\\n'.repeat(30_000);
  const log = [user('old', 'Older message'), assistant('large', long), user('recent', 'Recent message'), user('new', 'Next')];
  const { transcript } = turnInput(log, null, true);
  assert.ok(Buffer.byteLength(transcript.json) <= 64 * 1024);
  assert.equal(transcript.truncated, true);
  const entries = JSON.parse(transcript.json);
  assert.equal(entries.at(-1).content, 'Recent message');
  const shortened = entries.at(-2).content.replace(/\n\[Message shortened\]$/, '');
  assert.ok(shortened.length < long.length && long.startsWith(shortened));
  assert.ok(shortened.isWellFormed());
});

test('A failed turn is an error finish, and the message is sent again on retry', async () => {
  let attempt = 0;
  const runner = fakeRunner(async () => {
    attempt += 1;
    return attempt === 1
      ? ['{"type":"result","subtype":"error_during_execution","is_error":true,"result":"Execution error: not logged in","session_id":"s1"}']
      : ['{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Works now."}}}', '{"type":"result","subtype":"success","is_error":false,"result":"Works now.","session_id":"s1"}'];
  });
  const { engine } = makeEngine({ runner });
  const failed = await collect(engine.stream(request([user('u1', 'hello')])));
  assert.deepEqual(finishOf(failed), { kind: 'error', failure: { message: 'Execution error: not logged in', code: 'PROVIDER_ERROR' } });
  assert.equal(engine.bindingOf('sess-1').lastMessageId, null, 'a failed turn leaves the message undelivered');
  assert.equal(engine.bindingOf('sess-1').cliSessionId, 's1', 'but keeps the CLI session it opened');

  const retried = await collect(engine.stream(request([user('u1', 'hello')])));
  assert.deepEqual(finishOf(retried), { kind: 'stop' });
  assert.equal(runner.runs[1].resumeSessionId, 's1');
  assert.equal(runner.runs[1].prompt, 'hello');
  assert.equal(engine.bindingOf('sess-1').lastMessageId, 'u1');
});

test('A process that fails or prints nothing is reported, never silently empty', async () => {
  const runner = fakeRunner(async () => { throw new Error('spawn ENOENT'); });
  const { engine } = makeEngine({ runner });
  const thrown = await collect(engine.stream(request([user('u1', 'hello')])));
  assert.equal(finishOf(thrown).kind, 'error');
  assert.equal(finishOf(thrown).failure.message, 'spawn ENOENT');

  const failed = {
    async run(options) {
      options.onEvent({ type: 'stdout', text: 'plain text reply\n' });
      return { id: options.id, ok: false, error: 'exited with code 1: quota exceeded', cancelled: false };
    },
    cancel() { return true; },
  };
  const quota = makeEngine({ runner: failed });
  const chunks = await collect(quota.engine.stream(request([user('u1', 'hello')])));
  assert.deepEqual(finishOf(chunks), { kind: 'error', failure: { message: 'exited with code 1: quota exceeded', code: 'PROVIDER_ERROR' } });

  // A harness whose stream is not readable still gets its reply through the final-text parser
  // (Codex on its one-shot stdout here). A conversation turn of Claude runs on the stream
  // input, which carries frames only: a program that leaves without one ends the turn with the
  // reference's words.
  const textOnly = {
    async run(options) {
      options.onEvent({ type: 'stdout', text: 'A plain reply.\n' });
      return { id: options.id, ok: true, error: null, cancelled: false };
    },
    cancel() { return true; },
  };
  const plain = makeEngine({ runner: textOnly, installed: ['codex'] });
  const streamed = await collect(plain.engine.stream(request([user('u1', 'hello')], { provider: 'agent-hub:codex' })));
  assert.equal(joined(streamed, 'text-delta'), 'A plain reply.');
  assert.deepEqual(finishOf(streamed), { kind: 'stop' });
  const unframed = makeEngine({ runner: textOnly, installed: ['claude'] });
  const bare = await collect(unframed.engine.stream(request([user('u1', 'hello')])));
  assert.equal(joined(bare, 'text-delta'), 'A plain reply.', 'what was printed is shown, as the one-shot form shows it');
  assert.deepEqual(finishOf(bare), { kind: 'error', failure: { message: 'Agent exited before completing its response', code: 'PROVIDER_ERROR' } });

  const silent = makeEngine({ runner: fakeRunner(async () => ['{"type":"result","subtype":"success","is_error":false,"result":"","session_id":"s"}']) });
  const empty = await collect(silent.engine.stream(request([user('u1', 'hello')])));
  assert.equal(joined(empty, 'text-delta'), '（Claude Code 没有返回内容。）');
});

test('A silent OpenCode turn reports that the attempted tool failed or was denied', async () => {
  const session = fakeSession();
  const runner = fakeRunner(async () => [JSON.stringify({ type: 'tool_use', sessionID: 's', part: {
    type: 'tool', callID: 'denied', tool: 'bash', state: {
      status: 'error', input: { command: 'node -v' }, error: 'The user rejected permission to use this specific tool call.',
    },
  } })]);
  const { engine } = makeEngine({ runner, session, sandbox: 'workspace-write' });
  const events = await collect(engine.stream({ provider: 'agent-hub:opencode', model: 'test', sessionId: 'sess-1', messages: [user('ask', 'Run node -v')] }));
  assert.equal(finishOf(events).kind, 'stop');
  assert.equal(joined(events, 'text-delta'), '（OpenCode 发起了 1 次工具调用，其中 1 次失败或被拒绝，没有返回文本。）');
  const result = session.snapshotEvents().find(({ type }) => type === 'tool/result');
  assert.equal(result.data.message.isError, true);
});

test('Cancelling the turn ends it at once, stops the CLI and closes what it left open', async () => {
  const TOOL_START = [
    '{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"Bash","input":{}}}}',
    '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"command\\":\\"sleep 9\\"}"}}',
    '{"type":"stream_event","event":{"type":"content_block_stop","index":0}}',
  ].join('\n') + '\n';
  // A driver that does not settle when it is told to stop: the engine must
  // still end the turn, and must still tell it to stop.
  const stubborn = {
    runs: [],
    cancels: [],
    async run(options) {
      this.runs.push(options);
      options.onEvent({ type: 'stdout', text: TOOL_START });
      await new Promise(() => {});
    },
    cancel(id) { this.cancels.push(id); return true; },
  };
  const session = fakeSession();
  const { engine } = makeEngine({ runner: stubborn, session });
  const controller = new AbortController();
  const collected = collect(engine.stream(request([user('u1', 'go')], { signal: controller.signal })));
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  assert.ok(session.log.some((event) => event.type === 'tool/call'), 'the tool card was written while the CLI worked');

  controller.abort();
  const chunks = await collected;
  assert.deepEqual(finishOf(chunks), { kind: 'aborted', failure: { message: 'the turn was cancelled', code: 'ABORTED' } });
  assert.deepEqual(stubborn.cancels, [stubborn.runs[0].id], 'the CLI process is told to stop');
  const result = session.log.find((event) => event.type === 'tool/result');
  assert.equal(result.data.message.isError, true, 'a tool still running at the end is closed as failed');
  assert.equal(result.data.error.code, 'EXTERNAL_TOOL_FAILED');
  assert.equal(engine.status().active, 0);

  // A consumer that walks away without aborting must not leave the CLI running
  // either. The turn is paused at a chunk it just yielded when it is dropped.
  const pausing = fakeRunner(async (options) => {
    options.onEvent({ type: 'stdout', text: '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"start"}}}\n' });
    await new Promise((resolve) => { setTimeout(resolve, 60); });
    return ['{"type":"result","subtype":"success","result":"late","session_id":"s"}'];
  });
  const other = makeEngine({ runner: pausing });
  const iterator = other.engine.stream(request([user('u1', 'go')]));
  assert.equal((await iterator.next()).value.type, 'block-start', 'the turn started and yielded its first chunk');
  await iterator.return(undefined);
  await new Promise((resolve) => { setTimeout(resolve, 120); });
  assert.equal(pausing.cancels.length, 1, 'the run is cancelled when nobody listens any more');
  assert.equal(other.engine.status().active, 0);
});

test('The session sandbox reaches the CLI, and a turn that cannot be held to it is refused', async () => {
  const runner = fakeRunner(async () => ['{"type":"result","subtype":"success","result":"ok","session_id":"s","usage":{"input_tokens":1,"output_tokens":1}}']);
  const readOnly = makeEngine({ runner, sandbox: 'read-only' });
  await collect(readOnly.engine.stream(request([user('u1', 'go')])));
  assert.equal(runner.runs[0].approval, 'plan');

  const full = makeEngine({ runner, sandbox: 'danger-full-access' });
  await collect(full.engine.stream(request([user('u1', 'go')])));
  assert.equal(runner.runs[1].approval, 'full');

  const unknown = makeEngine({ runner });
  await collect(unknown.engine.stream(request([user('u1', 'go')])));
  assert.equal(runner.runs[2].approval, 'plan', 'an unreadable mode is the safe side');

  const grok = makeEngine({ runner, installed: ['claude', 'grok'] });
  const refused = await collect(grok.engine.stream(request([user('u1', 'go')], { provider: 'agent-hub:grok', model: 'x' })));
  assert.equal(finishOf(refused).kind, 'error');
  assert.equal(finishOf(refused).failure.code, 'AGENT_HUB_ENGINE_PERMISSION');
  assert.equal(runner.runs.length, 3, 'nothing was started');
});

test('A harness that is not installed, a busy session and an empty request end with a clear error', async () => {
  const runner = fakeRunner(async () => []);
  const { engine } = makeEngine({ runner, installed: ['codex'] });
  const missing = await collect(engine.stream(request([user('u1', 'go')])));
  assert.deepEqual(finishOf(missing), { kind: 'error', failure: { message: 'Claude Code is not installed', code: 'AGENT_HUB_ENGINE_UNAVAILABLE' } });

  // An engine where the harness is installed: a request with no user message.
  const ready = makeEngine({ runner });
  const noInput = await collect(ready.engine.stream(request([])));
  assert.equal(finishOf(noInput).failure.code, 'AGENT_HUB_ENGINE_NO_INPUT');

  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const slow = {
    async run(options) { await gate; return { id: options.id, ok: true, error: null, cancelled: false }; },
    cancel() { return true; },
  };
  const busy = makeEngine({ runner: slow });
  // The first turn is in flight (a generator runs once something reads it).
  const first = collect(busy.engine.stream(request([user('u1', 'one')])));
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  assert.equal(busy.engine.status().active, 1);
  const overlap = await collect(busy.engine.stream(request([user('u2', 'two')])));
  assert.equal(finishOf(overlap).failure.code, 'AGENT_HUB_ENGINE_BUSY');
  release();
  await first;
  assert.equal(busy.engine.status().active, 0);
});

test('A title or a summary is one turn with no tools, on a fresh CLI session', async () => {
  const runner = fakeRunner(async (options, count) => [`{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"${count === 1 ? 'Fix login page' : 'Summary of earlier work'}"}}}\n`, `{"type":"result","subtype":"success","is_error":false,"session_id":"aux-${count}","result":"same","usage":{"input_tokens":2,"output_tokens":1}}\n`]);
  const session = fakeSession();
  const { engine } = makeEngine({ runner, session, sandbox: 'workspace-write' });
  const messages = [{ role: 'system', content: [{ type: 'text', text: 'Title this.' }] }, user('u1', 'fix the login page')];

  const title = await collect(engine.stream(request(messages, { purpose: 'session-title' })));
  assert.equal(joined(title, 'text-delta'), 'Fix login page');
  assert.deepEqual(finishOf(title), { kind: 'stop' });
  assert.equal(runner.runs[0].resumeSessionId, null);
  assert.equal(runner.runs[0].extraArgs.includes('--tools'), true, 'Claude runs with no built-in tool');
  assert.equal(runner.runs[0].extraArgs.at(-1), '');
  assert.equal(runner.runs[0].approval, 'auto', 'an auxiliary turn follows the session sandbox like any other');
  assert.match(runner.runs[0].prompt, /short title/);

  await collect(engine.stream(request(messages, { purpose: 'compaction' })));
  assert.match(runner.runs[1].prompt, /summarize/);
  // An auxiliary turn never binds the session.
  assert.equal(engine.bindingOf('sess-1'), null);
  assert.deepEqual(session.log.slice(3), [], 'and writes no tool card');
});

test('The Claude lead gets scoped hub tools, a stable system policy, and the current briefing', async () => {
  const runner = fakeRunner(async ({ extraArgs }, run) => {
    if (run === 1) {
      const config = JSON.parse(fs.readFileSync(extraArgs[extraArgs.indexOf('--mcp-config') + 1], 'utf8'));
      assert.equal(config.mcpServers['agent-hub'].type, 'http');
    }
    return ['{"type":"result","subtype":"success","result":"ok","session_id":"s","usage":{"input_tokens":1,"output_tokens":1}}'];
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-engine-'));
  const file = path.join(dir, 'state.json');
  fs.writeFileSync(file, '{}');
  const mcp = { tools: new Map([['agent_hub_worker_start', { name: 'agent_hub_worker_start' }], ['agent_hub_architect_start', { name: 'agent_hub_architect_start' }]]) };
  const engine = createEngine({
    store: { file, get: () => ({ profiles: [{ id: 'default', name: 'Core', maxParallel: 0, workers: [{ name: 'Reviewer', provider: 'codex', model: 'gpt' }] }], activeProfileId: 'default' }) },
    detector: fakeDetector(),
    runner,
    models: fakeModels(),
    mcp,
    sessionFile: path.join(dir, 'engine-sessions.json'),
  });
  engine.setSessionTeamProfileId('sess-1', 'default');
  engine.attach({ get: (name) => name === 'sandboxPolicy' ? { resolve: () => ({ mode: 'workspace-write' }) } : undefined });
  await collect(engine.stream(request([user('u1', 'plan this')])));
  const args = runner.runs[0].extraArgs;
  assert.ok(args.includes('--mcp-config'), 'the hub MCP server is attached');
  assert.ok(args.includes('--strict-mcp-config'));
  const allowedAt = args.indexOf('--allowedTools');
  // `--allowedTools` is last, so it runs to the end of the argv.
  assert.ok(allowedAt > args.indexOf('--append-system-prompt'));
  assert.deepEqual(args.slice(allowedAt + 1), ['mcp__agent-hub__agent_hub_worker_start'], 'a lead never gets the tool that starts another lead');
  const promptAt = args.indexOf('--append-system-prompt');
  assert.match(args[promptAt + 1], /Earlier briefings expire/);
  const briefing = runner.runs[0].prompt;
  assert.match(briefing, /^<dsh-current-team-briefing>\nYou are the lead of this DSH Agent Hub team \(Core\), answering the user directly/);
  assert.match(briefing, /When you delegated work, end your reply with/);
  assert.match(briefing, /Maximum parallel workers: unlimited\./);
  assert.doesNotMatch(briefing, /^Goal:/m);
  assert.match(briefing, /<user_message>\nplan this\n<\/user_message>$/);

  // Without the hub tools a lead gets no briefing about them.
  const bare = makeEngine({ runner });
  await collect(bare.engine.stream(request([user('u1', 'plain')])));
  assert.equal(runner.runs[1].prompt, 'plain');
});

test('A live Claude team uses an owned per-turn MCP bridge and expires it after the turn', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-claude-team-test-'));
  const session = fakeSession();
  const agent = { session, followup() {} };
  const seen = [];
  const tools = new Map(['agent_hub_worker_start', 'agent_hub_worker_read'].map((name) => [name, { name,
    execute(_args, exec) {
      seen.push(exec.reviewAgent);
      assert.equal(exec.teamProfileId, 'team');
      assert.equal(exec.agent.session.header.cwd, session.header.cwd);
      return { marker: name };
    },
  }]));
  let mode = 'workspace-write';
  let hasAgent = true;
  const bridges = [];
  const runner = fakeRunner(async ({ extraArgs }) => {
    const configFile = extraArgs[extraArgs.indexOf('--mcp-config') + 1];
    const config = JSON.parse(fs.readFileSync(configFile, 'utf8')).mcpServers['agent-hub'];
    assert.equal(config.type, 'http');
    assert.equal(extraArgs.some((arg) => arg.includes(config.headers.Authorization)), false);
    const post = async (method, params) => (await fetch(config.url, {
      method: 'POST', headers: { ...config.headers, 'content-type': 'application/json' }, body: JSON.stringify({ id: 1, method, params }),
    })).json();
    assert.deepEqual((await post('tools/list')).result.tools.map(({ name }) => name), mode === 'workspace-write'
      ? ['agent_hub_worker_start', 'agent_hub_worker_read'] : ['agent_hub_worker_read']);
    const reply = await post('tools/call', { name: 'agent_hub_worker_start', arguments: {} });
    if (mode !== 'workspace-write') assert.match(reply.error.message, /not allowed/);
    else assert.equal(JSON.parse(reply.result.content[0].text).marker, 'agent_hub_worker_start');
    bridges.push({ configFile, post });
    return ['{"type":"result","subtype":"success","result":"ok","session_id":"s"}'];
  });
  const engine = createEngine({ store: { file: path.join(dir, 'state.json'), get: () => ({ profiles: [{ id: 'team', workers: [{ id: 'w', name: 'Worker', provider: 'codex', model: 'gpt' }] }] }) },
    detector: fakeDetector(), runner, models: fakeModels(), mcp: { tools } });
  engine.setSessionTeamProfileId('sess-1', 'team');
  const services = { agents: { get: () => hasAgent ? agent : undefined }, sessions: { get: () => session }, sandboxPolicy: { resolve: () => ({ mode }) } };
  engine.attach({ get: (name) => services[name] });
  const first = user('one', 'Dispatch verification');
  assert.equal(finishOf(await collect(engine.stream(request([first])))).kind, 'stop');
  assert.match(runner.runs[0].prompt, /background workers settle/);
  mode = 'read-only';
  assert.equal(finishOf(await collect(engine.stream(request([first, user('two', 'Plan only')])))).kind, 'stop');
  hasAgent = false;
  assert.equal(finishOf(await collect(engine.stream(request([first, user('three', 'Plan without a registered Agent')])))).kind, 'stop');
  mode = null;
  assert.equal(finishOf(await collect(engine.stream(request([first, user('four', 'Proceed without a reported workspace mode')])))).kind, 'stop');
  assert.deepEqual(seen, [agent]);
  assert.equal(new Set(bridges.map((bridge) => bridge.configFile)).size, 4);
  for (const bridge of bridges) {
    await assert.rejects(bridge.post('tools/list'));
    for (let attempts = 0; fs.existsSync(bridge.configFile) && attempts < 20; attempts++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(fs.existsSync(bridge.configFile), false);
  }
});

test('A task without a team gets no team tools; a named team\'s briefing names its own models and the guidance that applies', async () => {
  // architect.rs `rules` (`:702-741`) and `configure_state` with no config (`:877-902`); profiles.rs `set_lead_guidance` (`:337-376`).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-engine-'));
  const file = path.join(dir, 'state.json');
  fs.writeFileSync(file, '{}');
  const mcp = { ready: Promise.resolve(), file: path.join(dir, 'mcp.json'), tools: new Map([['agent_hub_worker_start', { name: 'agent_hub_worker_start' }]]) };
  const named = {
    id: 'review', name: 'Reviewers', rosterOnly: true, maxParallel: 2,
    architect: { mode: 'cli', agent: 'claude', providerId: 'claude', model: 'opus', effort: null },
    workers: [
      { id: 'w1', name: 'First', provider: 'codex', providerId: null, model: 'gpt', effort: null, enabled: true },
      { id: 'w2', name: 'Second', provider: 'claude', providerId: null, model: 'opus', effort: null, enabled: true },
    ],
  };
  const stateOf = (extra) => () => ({ profiles: [named], activeProfileId: 'review', ...extra });
  const runner = fakeRunner(async () => ['{"type":"result","subtype":"success","result":"ok","session_id":"s","usage":{"input_tokens":1,"output_tokens":1}}']);
  let instance = 0;
  const build = (state) => createEngine({ store: { file, get: state }, detector: fakeDetector(), runner, models: fakeModels(), mcp,
    sessionFile: path.join(dir, `engine-sessions-${instance++}.json`) });
  const briefingOf = async (engine, text, profileId = null) => {
    if (profileId) engine.setSessionTeamProfileId('sess-1', profileId);
    engine.attach({ get: (name) => name === 'sandboxPolicy' ? { resolve: () => ({ mode: 'workspace-write' }) } : undefined });
    await collect(engine.stream(request([user('u1', text)])));
    const { extraArgs: args, prompt } = runner.runs.at(-1);
    const briefing = /^<dsh-current-team-briefing>\n([\s\S]*?)\n<\/dsh-current-team-briefing>/.exec(prompt)?.[1] ?? '';
    return { args, briefing };
  };

  // "Use a single agent": the team is off, and with it the team's tools and rules.
  const single = await briefingOf(build(stateOf({ teamEnabled: false })), 'alone');
  assert.equal(single.briefing, '');
  assert.equal(single.args.includes('--mcp-config'), false, 'no team tools either');

  const unselected = await briefingOf(build(stateOf({ teamEnabled: true })), 'unselected');
  assert.equal(unselected.briefing, '', 'the globally active profile does not bind an ordinary session');
  assert.equal(unselected.args.includes('--mcp-config'), false);

  // A named team: led by its own model, using only the models it lists. With routing on and a rated
  // model in the team, the routing note follows that sentence and "omit them" is not said
  // (`architect.rs:712-714`, `routing.rs::prompt_note`). With no guidance saved, none is spoken of.
  const team = await briefingOf(build(stateOf({ teamEnabled: true })), 'review this', 'review');
  assert.match(team.briefing, /^You are the lead of this DSH Agent Hub team \(Reviewers\), answering the user directly/);
  assert.match(team.briefing, /You lead the Reviewers team with your own model \(opus via claude\)\. Use only these models for workers, never any other\. Router first: use model "auto" or omit agent, model and provider_id so Panda Router picks from this team's 1 rated models, /);
  assert.doesNotMatch(team.briefing, /or omit them to use your own model/);
  assert.match(team.briefing, /Maximum parallel workers: 2\./);
  assert.doesNotMatch(team.briefing, /Team guidance from the user/);

  // Routing off: no note, and assignments must name an enabled member.
  const unrouted = await briefingOf(build(stateOf({ teamEnabled: true, routing: { enabled: false } })), 'review this', 'review');
  assert.match(unrouted.briefing, /never any other\. To pick one, name the agent and model of an enabled entry\./);
  assert.doesNotMatch(unrouted.briefing, /Router first:/);

  // The guidance that applies: the team's own, else the app-wide one from Settings.
  const own = { ...named, leadGuidance: 'Review every change twice.' };
  const withOwn = await briefingOf(build(stateOf({ profiles: [own], defaults: { leadGuidance: 'GLOBAL' } })), 'review this', 'review');
  assert.match(withOwn.briefing, /\n\nTeam guidance from the user \(follow it alongside these rules, every turn\):\nReview every change twice\.$/);
  const global = await briefingOf(build(stateOf({ defaults: { leadGuidance: 'Prefer small diffs.' } })), 'review this', 'review');
  assert.match(global.briefing, /\n\nTeam guidance from the user \(follow it alongside these rules, every turn\):\nPrefer small diffs\.$/);
});

test('Claude migrates cached legacy guidance once, then refreshes team rules on the same native thread', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-claude-guidance-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessionFile = path.join(dir, 'engine-sessions.json');
  fs.writeFileSync(sessionFile, JSON.stringify({ sessions: { 'sess-1': {
    adapter: 'claude', cliSessionId: 'legacy', lastMessageId: 'old', steered: ['steer'],
  } } }));
  const team = { id: 'team', name: 'Reviewers', workers: [{ id: 'w', name: 'Worker', provider: 'codex', model: 'gpt' }] };
  const state = { profiles: [team], activeProfileId: 'team', teamEnabled: true, defaults: { leadGuidance: 'global rule' } };
  const runner = fakeRunner(async (_options, attempt) => [attempt === 1
    ? '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"retry","session_id":"failed"}'
    : '{"type":"result","subtype":"success","result":"ok","session_id":"current"}']);
  const build = () => {
    const engine = createEngine({ store: { file: path.join(dir, 'state.json'), get: () => state },
      detector: fakeDetector(), runner, models: fakeModels(), sessionFile,
      mcp: { tools: new Map([['agent_hub_worker_start', { name: 'agent_hub_worker_start' }]]) } });
    engine.setSessionTeamProfileId('sess-1', 'team');
    engine.attach({ get: (name) => name === 'sandboxPolicy' ? { resolve: () => ({ mode: 'workspace-write' }) } : undefined });
    return engine;
  };
  const log = [user('old', 'earlier question'), assistant('answer', 'earlier answer'), user('steer', 'already steered')];
  const ask = async (engine, id, body) => {
    if (id) log.push(user(id, body));
    return finishOf(await collect(engine.stream(request(log)))).kind;
  };
  let engine = build();
  assert.equal(await ask(engine), 'stop');
  assert.equal(runner.runs.length, 0, 'legacy steering still deduplicates before migration');
  assert.equal(await ask(engine, 'one', 'fresh question'), 'error');
  assert.equal(engine.bindingOf('sess-1').cliSessionId, 'legacy');
  assert.equal(await ask(engine), 'stop');
  assert.deepEqual(runner.runs.map(({ resumeSessionId }) => resumeSessionId), [null, null]);
  assert.match(runner.runs[1].prompt, /global rule[\s\S]*历史对话（JSON）[\s\S]*earlier answer[\s\S]*<user_message>\nfresh question/);

  engine = build();
  team.leadGuidance = 'team override';
  assert.equal(await ask(engine, 'two', 'second question'), 'stop');
  assert.match(runner.runs[2].prompt, /team override/);
  assert.doesNotMatch(runner.runs[2].prompt, /global rule/);
  engine.setSessionTeamProfileId('sess-1', null);
  state.teamEnabled = false;
  assert.equal(await ask(engine, 'three', 'third question'), 'stop');
  assert.match(runner.runs[3].prompt, /No team briefing applies to this turn/);
  assert.equal(runner.runs[3].extraArgs.includes('--mcp-config'), false);
  assert.equal(await ask(engine, 'four', 'fourth question'), 'stop');
  assert.equal(runner.runs[4].prompt, 'fourth question');
  assert.deepEqual(runner.runs.slice(2).map(({ resumeSessionId }) => resumeSessionId), ['current', 'current', 'current']);
  assert.equal(new Set(runner.runs.map(({ extraArgs }) => extraArgs[extraArgs.indexOf('--append-system-prompt') + 1])).size, 1);
});

test('Routes: register, refresh after a catalog change, status and dispose', async () => {
  const { engine } = makeEngine();
  assert.equal(engine.status().registered, false);
  assert.equal(engine.register({}), false, 'a host without registerAdapter registers nothing');
  const calls = [];
  const dispose = () => { calls.push('dispose'); };
  dispose.replace = (providers) => { calls.push(['replace', ...providers]); };
  assert.equal(engine.register({ registerAdapter(providers, adapter) { calls.push(['register', ...providers]); return dispose; } }), true);
  assert.equal(engine.register({ registerAdapter() { throw new Error('second'); } }), false, 'registered once');
  assert.deepEqual(calls[0], ['register', 'agent-hub:claude', 'agent-hub:codex', 'agent-hub:opencode', 'agent-hub:pi', 'agent-hub:grok']);
  assert.equal(engine.status().registered, true);
  engine.refresh();
  assert.equal(calls[1][0], 'replace');
  engine.refresh();
  assert.equal(calls.length, 3);

  const status = engine.status();
  assert.equal(status.prefix, 'agent-hub:');
  assert.deepEqual(status.providers.map((row) => [row.adapter, row.installed, row.models]), [
    ['claude', true, 2], ['codex', true, 2], ['opencode', true, 1], ['pi', true, 1], ['grok', false, 0],
  ]);
  assert.equal(status.sessions, 0);

  engine.dispose();
  assert.deepEqual(calls.at(-1), 'dispose');
  assert.equal(engine.status().registered, false);
  engine.refresh();
  assert.equal(calls.length, 4, 'nothing to announce once released');
});

test('the installed Codex default remains available before discovery and after a catalog failure', async () => {
  const provider = engineProviderId('codex');
  const known = { id: 'gpt', name: 'Known' };
  const nativeDefault = { id: 'default', name: 'Configured default' };
  let agents = {};
  const models = { list: () => ({ agents }) };
  const { engine } = makeEngine({ models, installed: ['codex'] });
  const ids = async () => (await engine.adapter.listModels(provider)).map(({ id }) => id);
  assert.deepEqual(await ids(), ['default']);
  let resolved = await engine.adapter.resolveModel(provider, 'default');
  assert.equal(resolved.name, 'Default');
  assert.equal(resolved.reasoning, undefined);

  agents = { codex: { ok: false, models: [nativeDefault, known] } };
  assert.deepEqual(await ids(), ['default']);
  agents = { codex: { ok: true, models: [nativeDefault, known] } };
  assert.deepEqual(await ids(), ['default', 'gpt']);
  resolved = await engine.adapter.resolveModel(provider, 'default');
  assert.equal(resolved.name, 'Configured default');

  agents = {};
  const absent = makeEngine({ models, installed: [] }).engine;
  assert.deepEqual(await absent.adapter.listModels(provider), []);
});

test('warm() lists the models of an installed harness that has none, then announces', async () => {
  const probed = [];
  const models = fakeModels();
  models.discoverAgent = async (id) => { probed.push(id); models.list = () => ({ agents: { ...fakeModels().list().agents, [id]: { ok: true, models: [{ id: 'found', name: 'Found' }] } } }); };
  const { engine } = makeEngine({ models, installed: ['claude', 'opencode'] });
  const calls = [];
  engine.register({ registerAdapter(providers) { calls.push(providers); const dispose = () => {}; dispose.replace = (next) => { calls.push(['replace', ...next]); }; return dispose; } });
  await engine.warm();
  assert.deepEqual(probed, ['opencode'], 'a harness that already lists its models is not probed');
  assert.equal(calls.length, 2, 'the catalog change is announced');
  assert.equal(engine.adapter.providerInfo('agent-hub:opencode').name, 'OpenCode');
  assert.deepEqual((await engine.adapter.listModels('agent-hub:opencode')).map((row) => row.id), ['default', 'found']);
});

test('warm() discovers explicitly configured CLI programs before programs found on PATH', async () => {
  const probes = [];
  const models = {
    list: () => ({ agents: {} }),
    async discoverAgent(harness) { probes.push(harness); },
  };
  const engine = createEngine({
    store: { file: '', get: () => ({}) },
    detector: fakeDetector(['claude', 'opencode', 'hermes']),
    runner: fakeRunner(async () => []),
    models,
    harnesses: ['hermes'],
    executableOverride: harness => harness === 'hermes' ? 'C:/tools/hermes.exe' : null,
  });
  await engine.warm();
  assert.equal(probes[0], 'hermes');
  assert.ok(probes.includes('claude') && probes.includes('opencode'));
});

test('A protocol driver adds its harness: a route, its own turns, the sandbox passed through', async () => {
  assert.equal(engineHarnessOf('agent-hub:kimi'), 'kimi', 'any catalog harness can be named by a route');
  assert.equal(engineHarnessOf('agent-hub:nope'), null);
  assert.equal(engineHarnessOf('deepseek-account'), null);
  assert.equal(engineHarnessOf('agent-hub:'), null);

  // A driver has the shape of `engine-driver.js`: engine events, then one result.
  const started = [];
  const fakeDriver = (options) => {
    started.push(options);
    const queue = [{ type: 'text', text: 'From ACP.' }, { type: 'session', id: 'acp-sess-1' }, { type: 'usage', usage: { inputTokens: 3, outputTokens: 2 } }];
    return {
      state: { decoded: 3, textEvents: 1, toolCalls: 0, usage: { inputTokens: 3, outputTokens: 2 }, sessionId: 'acp-sess-1', error: null, readerErrors: 0 },
      events: {
        next: async () => (queue.length > 0
          ? { done: false, value: queue.shift() }
          : { done: true, value: { result: { id: options.id, ok: true, error: null, cancelled: false } } }),
        [Symbol.asyncIterator]() { return this; },
      },
      stdout: () => '',
      cancel() { started.push('cancel'); return true; },
    };
  };
  const runner = fakeRunner(async () => []);
  const { engine } = makeEngine({ runner, installed: ['claude', 'kimi'], drivers: { kimi: fakeDriver } });
  const calls = [];
  engine.register({ registerAdapter(providers) { calls.push(providers); const dispose = () => {}; dispose.replace = () => {}; return dispose; } });
  assert.ok(calls[0].includes('agent-hub:kimi'), 'a harness with a driver gets a route without being in the stdout list');
  assert.equal(engine.adapter.providerInfo('agent-hub:kimi').name, 'Kimi Code');

  const kimi = { provider: 'agent-hub:kimi', model: 'kimi-k2', sessionId: 'sess-1', messages: [user('u1', 'hello')] };
  const chunks = await collect(engine.stream(kimi));
  assert.equal(joined(chunks, 'text-delta'), 'From ACP.');
  assert.deepEqual(chunks.find((chunk) => chunk.type === 'usage'), { type: 'usage', usage: { inputTokens: 3, outputTokens: 2 } });
  assert.deepEqual(finishOf(chunks), { kind: 'stop' });
  assert.equal(started.length, 1, 'the turn ran through the driver');
  assert.equal(runner.runs.length, 0, 'not through the stdout runner');
  // The driver holds the sandbox itself: it is handed the session's mode, not argv flags.
  assert.equal(started[0].sandbox, null, 'an unreadable mode is passed as read, for the driver to treat as read-only');
  assert.equal(started[0].approval, null);
  assert.deepEqual(started[0].extraArgs, []);
  assert.equal(started[0].prompt, 'hello');
  assert.equal(started[0].model, 'kimi-k2');
  assert.deepEqual(chunks[0].source, undefined, 'the chunks carry no source of their own');

  // The session id the driver reported is what the next turn resumes.
  assert.equal(engine.bindingOf('sess-1').cliSessionId, 'acp-sess-1');
  await collect(engine.stream({ ...kimi, messages: [user('u1', 'hello'), assistant('a1', 'From ACP.'), user('u2', 'more')] }));
  assert.equal(started[1].resumeSessionId, 'acp-sess-1');
  assert.equal(started[1].prompt, 'more');

  // A harness without a driver still runs through stdout.
  await collect(engine.stream(request([user('u1', 'hello')])));
  assert.equal(runner.runs.length, 1);

  // An explicit list adds to the harnesses whose stdout can be read; it never drops them.
  const wider = makeEngine({ runner, harnesses: ['claude', 'kimi'] });
  const seen = [];
  wider.engine.register({ registerAdapter(providers) { seen.push(providers); return () => {}; } });
  assert.deepEqual(seen[0], ['agent-hub:claude', 'agent-hub:codex', 'agent-hub:opencode', 'agent-hub:pi', 'agent-hub:grok', 'agent-hub:kimi']);
});

test('Native assistant items remain separate text blocks in the host stream', async () => {
  const start = () => ({
    state: { decoded: 3, error: null, sessionId: null, readerErrors: 0 },
    stdout: () => '',
    cancel: () => true,
    events: (async function* () {
      yield { type: 'text', text: 'First ', boundary: true };
      yield { type: 'text', text: 'reply.' };
      yield { type: 'text', text: 'Second reply.', boundary: true };
      return { result: { ok: true, error: null, cancelled: false } };
    })(),
  });
  const { engine } = makeEngine({ installed: ['codex'], drivers: { codex: start }, session: fakeSession() });
  const request = { provider: 'agent-hub:codex', model: 'gpt', sessionId: 'sess-1', messages: [user('u1', 'hello')] };
  for (const purpose of [undefined, 'session-title']) {
    const chunks = await collect(engine.stream({ ...request, purpose }));
    assert.deepEqual(chunks.filter(({ type }) => type === 'block-end'), [
      { type: 'block-end', index: 0, block: { type: 'text', text: 'First reply.' } },
      { type: 'block-end', index: 1, block: { type: 'text', text: 'Second reply.' } },
    ]);
    assert.deepEqual(finishOf(chunks), { kind: 'stop' });
  }
});

test('activeStep finds the open step of a session log', () => {
  const log = (steps) => steps.map(([type, step], seq) => ({ seq, type, data: { turn: 1, step } }));
  assert.deepEqual(activeStep({ snapshotEvents: () => log([['step/start', 1], ['step/end', 1], ['step/start', 2]]) }), { turn: 1, step: 2 });
  assert.equal(activeStep({ snapshotEvents: () => log([['step/start', 1], ['step/end', 1]]) }), null);
  assert.equal(activeStep({ snapshotEvents: () => log([]) }), null);
  assert.equal(activeStep(null), null);
  assert.equal(activeStep({ snapshotEvents: () => { throw new Error('cold'); } }), null);
  assert.equal(activeStep({}), null);
});

test('warm() lists the models of an installed harness that has none, aliases included', async () => {
  // The real detector reports GLM and MiMo as configuration aliases of Claude
  // Code (`installed: false`): what is installed for them is Claude Code itself.
  const probed = [];
  const publishedBeforeProbe = [];
  let published = 0;
  const models = fakeModels();
  models.discoverAgent = async (id) => {
    probed.push(id);
    publishedBeforeProbe.push(published);
    const { agents } = models.list();
    models.list = () => ({ agents: { ...agents, [id]: { ok: true, models: [{ id: 'found', name: 'Found' }] } } });
  };
  const detector = {
    get: (id) => (id === 'claude'
      ? { installed: true, path: 'claude', version: '2.1.325' }
      : { installed: false, path: null, version: null }),
    async snapshot() { return {}; },
  };
  const engine = createEngine({
    store: { file: '', get: () => ({}) },
    detector,
    runner: fakeRunner(async () => []),
    models,
    harnesses: ['glm', 'mimo', 'codex'],
    sessionFile: '',
  });
  engine.register({ registerAdapter() {
    const dispose = () => {};
    dispose.replace = () => { published += 1; };
    return dispose;
  } });
  await engine.warm();
  assert.ok(probed.includes('glm') && probed.includes('mimo'), `the aliases are probed through Claude Code: ${probed.join(',')}`);
  assert.equal(probed.includes('codex'), false, 'a harness whose program is not installed is not probed');
  assert.deepEqual(publishedBeforeProbe, [0, 1], 'the first directory is announced before the next probe starts');
  assert.equal(published, 2, 'each directory is announced once');
});

test('A question of a harness goes to DSH\'s question card for the session\'s agent, or is cancelled', async () => {
  // engine.js `hostQuestions` with `host-questions.js`: what the host adds for a CLI that asks the user
  // something, as `hostApproval` is for a CLI that asks to run a tool.
  const started = [];
  const fakeDriver = (options) => {
    started.push(options);
    return {
      state: { decoded: 0, textEvents: 0, toolCalls: 0, usage: null, sessionId: null, error: null, readerErrors: 0 },
      events: {
        next: async () => ({ done: true, value: { result: { id: options.id, ok: true, error: null, cancelled: false } } }),
        [Symbol.asyncIterator]() { return this; },
      },
      stdout: () => '',
      cancel() { return true; },
    };
  };
  const agent = {};
  const asked = [];
  let reply = { answers: [{ id: 'q', selected: ['A'] }] };
  const card = {
    async ask(request) {
      asked.push(request);
      if (reply instanceof Error) throw reply;
      return reply;
    },
  };
  const services = { agents: { get: (id) => (id === 'sess-1' ? agent : undefined) }, userQuestions: card };
  const make = (extra) => makeEngine({ installed: ['codex'], drivers: { codex: fakeDriver }, session: fakeSession(), services: { ...services, ...extra } }).engine;
  const engine = make();
  const call = { provider: 'agent-hub:codex', model: 'gpt', sessionId: 'sess-1', messages: [user('u1', 'hello')] };
  assert.deepEqual(finishOf(await collect(engine.stream(call))), { kind: 'stop' });
  const ask = started[0].askQuestions;
  assert.equal(typeof ask, 'function', 'the turn of a session can ask');
  const question = { id: 'q', header: 'Choice', question: 'Which?', isOther: false, isSecret: false, options: [{ label: 'A', description: 'First' }] };

  // The card is asked for the agent of the session, in the card's own questions; its answer comes back in the form.
  assert.deepEqual(await ask([question]), { answers: { q: ['A'] } });
  assert.equal(asked.length, 1);
  assert.equal(asked[0].agent, agent);
  assert.deepEqual(asked[0].questions, [{ id: 'q', question: 'Which?', header: 'Choice', options: [{ label: 'A', description: 'First' }] }]);
  assert.equal('signal' in asked[0], false, 'the stream gave the turn no signal to abort by');
  // The turn's own signal rides along: a turn cancelled while the card is open ends the question.
  const controller = new AbortController();
  assert.deepEqual(finishOf(await collect(engine.stream({ ...call, signal: controller.signal }))), { kind: 'stop' });
  await started.at(-1).askQuestions([question]);
  assert.equal(asked.at(-1).signal, controller.signal);

  // What the card throws (`@deepseek-ai/dsh-user-questions` `ask`): dismissed by the user, nobody to answer,
  // the turn already gone. Each is the cancel, the question never left open.
  for (const code of ['ASK_CANCELLED', 'NO_PROVIDER', 'ASK_ABORTED', 'DELEGATED_CALLER']) {
    reply = Object.assign(new Error(code), { code });
    assert.deepEqual(await ask([question]), { answers: {} }, code);
  }
  assert.equal(asked.length, 6, 'each was shown to the card once');
  // A request the card cannot show is not shown: a private question, no question at all.
  reply = { answers: [] };
  assert.deepEqual(await ask([{ ...question, isSecret: true }]), { answers: {} });
  assert.deepEqual(await ask([{ ...question, id: '__proto__' }]), { answers: {} });
  assert.deepEqual(await ask([]), { answers: {} });
  assert.equal(asked.length, 6, 'nothing was shown');
  // An answer that is not one of the form (a skipped question, a choice not offered) cancels the request.
  reply = { answers: [{ id: 'q', selected: [] }] };
  assert.deepEqual(await ask([question]), { answers: {} }, 'skipped on the card');
  reply = { answers: [{ id: 'q', selected: ['Z'] }] };
  assert.deepEqual(await ask([question]), { answers: {} }, 'not an offered choice');
  assert.equal(asked.length, 8);

  // Without the agent of the session, or without the card, nothing is asked and the question is cancelled.
  for (const missing of [{ agents: undefined }, { userQuestions: undefined }, { userQuestions: { ask: 'not a function' } }]) {
    const bare = make(missing);
    await collect(bare.stream(call));
    assert.deepEqual(await started.at(-1).askQuestions([question]), { answers: {} }, JSON.stringify(missing));
  }
  // A host service that throws is the same.
  const throwing = make({ userQuestions: { ask: () => { throw new TypeError('scope disposed'); } } });
  await collect(throwing.stream(call));
  assert.deepEqual(await started.at(-1).askQuestions([question]), { answers: {} });
  assert.equal(asked.length, 8, 'the card was not asked again');

  // A turn that is not a session's (a worker's) has nobody to ask.
  await collect(make().stream({ provider: 'agent-hub:codex', model: 'gpt', messages: [user('u1', 'hello')] }));
  assert.equal(started.at(-1).askQuestions, null);
});

test('worker question cards queue on the original lead, with individual answers and revocation', async (t) => {
  let lead = { id: 'lead' };
  const otherLead = { id: 'other' };
  let authorized = true;
  let disposeAgent;
  const cards = [];
  const arrivals = Array.from({ length: 4 }, () => Promise.withResolvers());
  const services = {
    agents: { get: (id) => id === 'lead' ? lead : id === 'other' ? otherLead : undefined },
    remoteAccess: { allows: ({ id }) => id !== 'lead' || authorized },
    userQuestions: { ask(card) {
      const answer = Promise.withResolvers();
      arrivals[cards.length].resolve({ ...card, answer });
      cards.push(card);
      return answer.promise;
    } },
  };
  const { engine, dir } = makeEngine({ installed: ['codex'] });
  t.after(() => { engine.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  engine.attach({
    get: (name) => services[name],
    on(event, handler) {
      if (event === 'agent/disposed') disposeAgent = handler;
      return () => {};
    },
  });
  const bind = (id) => {
    const controller = new AbortController();
    const waits = [];
    const ask = engine.workerQuestions(id, {
      signal: controller.signal, isCurrent: () => true, onWaiting: (open) => waits.push(open),
    });
    return { ask, controller, waits };
  };
  const question = (label) => [{ id: 'same-native-id', question: 'Which?', options: [{ label }] }];
  const response = (label) => ({ answers: [{ id: 'same-native-id', selected: [label] }] });
  const result = (label) => ({ answers: { 'same-native-id': [label] } });
  const cancel = { answers: {} };
  const a = bind('lead');
  const b = bind('lead');
  const queued = bind('lead');
  const c = bind('other');
  const first = a.ask(question('A'));
  const second = b.ask(question('B'));
  const skipped = queued.ask(question('queued'));
  const independent = c.ask(question('C'));
  const firstCard = await arrivals[0].promise;
  const otherCard = await arrivals[1].promise;
  assert.equal(firstCard.agent, lead);
  assert.equal(otherCard.agent, otherLead);
  assert.equal(cards.length, 2);
  queued.controller.abort();
  assert.deepEqual(await skipped, cancel);
  otherCard.answer.resolve(response('C'));
  assert.deepEqual(await independent, result('C'));

  a.controller.abort();
  assert.equal(firstCard.signal.aborted, true);
  assert.deepEqual(await first, cancel);
  assert.equal(cards.length, 2, 'the host has not yet released the first card');
  firstCard.answer.resolve(response('A'));
  const secondCard = await arrivals[2].promise;
  assert.deepEqual(secondCard.questions[0].options, [{ label: 'B' }]);
  secondCard.answer.resolve(response('B'));
  assert.deepEqual(await second, result('B'));
  for (const worker of [a, b, queued, c]) assert.deepEqual(worker.waits, [true, false]);

  const oldLead = bind('lead');
  const replacing = oldLead.ask(question('old'));
  const lastCard = await arrivals[3].promise;
  disposeAgent({ agent: lead });
  lead = { id: 'lead' };
  assert.equal(lastCard.signal.aborted, true);
  lastCard.answer.resolve(response('old'));
  assert.deepEqual(await replacing, cancel);
  assert.deepEqual(await oldLead.ask(question('stale')), cancel);
  authorized = false;
  assert.deepEqual(await bind('lead').ask(question('unauthorized')), cancel);
  assert.equal(cards.length, 4);
});

test('worker forms that the DSH question card cannot safely show cancel without entering the wait state', async (t) => {
  const agent = {};
  const waits = [];
  const services = { agents: { get: () => agent } };
  const { engine, dir } = makeEngine({ installed: ['codex'] });
  t.after(() => { engine.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  engine.attach({ get: (name) => services[name] });
  const ask = engine.workerQuestions('lead', {
    signal: new AbortController().signal, isCurrent: () => true, onWaiting: (open) => waits.push(open),
  });
  const q = { id: 'q', question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] };
  assert.deepEqual(await ask([q]), { answers: {} });
  let shown = 0;
  services.userQuestions = { ask: () => { shown += 1; } };
  for (const questions of [[], [{ ...q, id: '__proto__' }], [{ ...q, isSecret: true }], [{ ...q, multiSelect: true, minSelections: 2 }]]) {
    assert.deepEqual(await ask(questions), { answers: {} });
  }
  assert.deepEqual(waits, []);
  assert.equal(shown, 0);
  assert.equal(engine.privateQuestions.next('lead'), null);
  services.userQuestions = { ask: () => { throw Object.assign(new Error('no answerer'), { code: 'NO_PROVIDER' }); } };
  assert.deepEqual(await ask([q]), { answers: {} });
  assert.deepEqual(waits, [true, false]);
});

test('New images are delivered to supported harnesses and fail before startup otherwise', async (t) => {
  const imageDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-engine-images-'));
  t.after(() => fs.rmSync(imageDirectory, { recursive: true, force: true }));
  t.mock.method(os, 'tmpdir', () => imageDirectory);
  // engine.js `turnImages` with `images.js`: what DSH stored for a message (`ctx.attachments`) becomes the CLI's image
  // blocks, in the reference's shapes (`providers/attachments.rs` `load`).
  const started = [];
  const fakeDriver = (options) => {
    started.push(options);
    // Whether a file the harness is given was there while its turn ran.
    options.seen = (options.images ?? []).map((image) => (image.path ? fs.existsSync(image.path) : null));
    return {
      state: { decoded: 0, textEvents: 0, toolCalls: 0, usage: null, sessionId: null, error: null, readerErrors: 0 },
      events: {
        next: async () => ({ done: true, value: { result: { id: options.id, ok: true, error: null, cancelled: false } } }),
        [Symbol.asyncIterator]() { return this; },
      },
      stdout: () => '',
      cancel() { return true; },
    };
  };
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');
  const PNG = png.toString('base64');
  /** `ImageAttachmentRef`: the durable reference of the stored image. */
  const REF = Object.freeze({ attachmentId: 'img-1', mediaType: 'image/png', bytes: png.length, width: 1, height: 1 });
  /** A human message: its text (none with null), then the stored image. */
  const withImage = (id, text) => message(id, 'user', [...(text === null ? [] : [{ type: 'text', text }]), { type: 'image', attachment: REF }], { kind: 'user' });
  const reads = [];
  let hostPath = 'C:/store/9f/img-1.png';
  /** The host's attachment store, as `ctx.attachments` is: `readImage` verifies the bytes, `imageHostPath` locates the file. */
  const attachments = {
    // As the real store answers: a plain `Uint8Array`, not a Buffer (`StoredImageAttachment`).
    async readImage(ref, signal) { reads.push([ref, signal]); return { ref, data: new Uint8Array(png) }; },
    imageHostPath: (ref) => (typeof hostPath === 'function' ? hostPath(ref) : hostPath),
  };
  const make = (harness, extra = {}, options = {}) => makeEngine({
    installed: ['codex', 'opencode', 'claude', 'cline', 'zcode', 'harbor'],
    drivers: { [harness]: fakeDriver },
    session: fakeSession(),
    services: { attachments, ...extra },
    ...options,
  }).engine;
  const call = (harness, messages, extra = {}) => ({ provider: `agent-hub:${harness}`, model: 'm', sessionId: 'sess-1', messages, ...extra });
  const GONE = 'An image is no longer available. Attach it again.';
  const failed = (chunks, expected) => {
    assert.deepEqual(finishOf(chunks), { kind: 'error', failure: { message: expected, code: 'AGENT_HUB_ENGINE_IMAGE' } });
  };
  /** The private copies of stored images left in the system temp folder: none, once a turn is over. */
  const leftovers = () => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('agent-hub-image-'));

  // An ACP harness: the stored bytes, as an ACP image block, read from the store for the reference the message carries.
  const acp = make('opencode', {}, { harnesses: ['opencode'] });
  const first = await collect(acp.stream(call('opencode', [withImage('u1', 'What is in this picture?')])));
  assert.deepEqual(finishOf(first), { kind: 'stop' });
  assert.deepEqual(started[0].images, [{ type: 'image', mimeType: 'image/png', data: PNG }]);
  assert.equal(started[0].prompt, 'What is in this picture?', 'the prompt is the text alone: the image is not named');
  assert.deepEqual(reads[0], [REF, null]);
  // The turn's signal is the store's: a cancelled turn stops reading.
  const controller = new AbortController();
  await collect(acp.stream(call('opencode', [withImage('u2', 'and here?')], { signal: controller.signal })));
  assert.equal(reads.at(-1)[1], controller.signal);
  // An image went with the message it belongs to: a later turn does not send it again.
  await collect(acp.stream(call('opencode', [withImage('u2', 'and here?'), user('u3', 'thanks')])));
  assert.deepEqual(started.at(-1).images, [], 'only the new messages are read');
  assert.equal(reads.length, 2);
  // A message of images alone is a message: nothing tells the CLI to continue a reply.
  await collect(acp.stream(call('opencode', [withImage('u4', null)])));
  assert.equal(started.at(-1).prompt, '');
  assert.equal(started.at(-1).images.length, 1);

  // Codex names an image by its file: the one the host keeps.
  await collect(make('codex').stream(call('codex', [withImage('u1', 'look')])));
  assert.deepEqual(started.at(-1).images, [{ type: 'localImage', path: 'C:/store/9f/img-1.png' }]);
  // A host that keeps no file of it: a private copy, there while the turn runs and gone once it is over.
  for (const none of [undefined, () => undefined, () => { throw new Error('not host-file-backed'); }]) {
    hostPath = none;
    await collect(make('codex').stream(call('codex', [withImage('u1', 'look')])));
    const [block] = started.at(-1).images;
    assert.equal(block.type, 'localImage');
    assert.ok(block.path.startsWith(os.tmpdir()) && /agent-hub-image-[0-9a-f]{18}\.png$/.test(block.path), block.path);
    assert.deepEqual(started.at(-1).seen, [true], 'the file is there while the turn runs');
    assert.equal(fs.existsSync(block.path), false, 'and gone once the turn is over');
  }
  hostPath = 'C:/store/9f/img-1.png';
  // Cline is given the reference's text reference instead (`cline.rs` `image_reference`).
  await collect(make('cline', {}, { harnesses: ['cline'] }).stream(call('cline', [withImage('u1', 'look')])));
  assert.deepEqual(started.at(-1).images, [{ type: 'text', text: 'Attached image: C:/store/9f/img-1.png (open it with read_files to see it).\n\n' }]);

  hostPath = 'C:/store/9f/hash-without-a-suffix';
  await collect(make('cline', {}, { harnesses: ['cline'] }).stream(call('cline', [withImage('u2', 'look again')])));
  const clineCopy = /^Attached image: (.+\.png) \(open it with read_files/.exec(started.at(-1).images[0].text)?.[1];
  assert.ok(clineCopy && path.dirname(clineCopy) === os.tmpdir(), 'read_files receives a PNG filename even for a content-addressed host object');
  assert.equal(fs.existsSync(clineCopy), false, 'the private copy is removed after the turn');
  hostPath = 'C:/store/9f/img-1.png';

  // The Claude family takes them too: a conversation turn runs on Claude's stream input, where the
  // opening user message carries the images ahead of its text (`claude-driver.js`), and names no note.
  const claudeLines = [];
  const streamRunner = {
    runs: [],
    async run(options) {
      this.runs.push(options);
      options.input.onOpen({
        write: (line) => {
          claudeLines.push(JSON.parse(line));
          if (claudeLines.at(-1).type !== 'control_request') return;
          // The handshake answered, then a finished turn.
          for (const frame of [
            { type: 'control_response', response: { subtype: 'success', request_id: 'agent-hub-init', response: {} } },
            { type: 'result', subtype: 'success', is_error: false, result: 'Seen', num_turns: 1, session_id: 'ses_c' },
          ]) options.onEvent?.({ type: 'stdout', text: `${JSON.stringify(frame)}\n` });
        },
        end: () => {},
      });
      return { id: options.id, ok: true, output: '', error: null, cancelled: false, timedOut: false };
    },
    cancel() { return true; },
  };
  // A conversation turn of Claude Code runs on the stream input (`claude-driver.js`): the opening
  // user message carries the images. The stand-in detector says nothing of `--include-hook-events`,
  // so the flag is not passed.
  const claude = makeEngine({ runner: streamRunner, installed: ['claude'], session: fakeSession(), services: { attachments } }).engine;
  assert.deepEqual(finishOf(await collect(claude.stream(call('claude', [withImage('u1', 'look')])))), { kind: 'stop' });
  assert.deepEqual(streamRunner.runs[0].extraArgs.slice(0, -1), ['--input-format', 'stream-json', '--replay-user-messages', '--permission-prompt-tool', 'stdio', '--include-partial-messages', '--append-system-prompt'], 'the stream input flags precede the system policy');
  assert.equal(streamRunner.runs[0].input !== undefined, true, 'the run keeps its input open');
  assert.deepEqual(claudeLines[1], {
    type: 'user',
    message: { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }, { type: 'text', text: 'look' }] },
    parent_tool_use_id: null,
    session_id: '',
  });
  assert.equal(reads.length, 10, 'the image was read for the Claude family');

  // Over the reference's bounds (`attachments.rs`): the turn fails with its words, the count before anything is read.
  const before = started.length;
  for (const harness of ['zcode', 'harbor']) {
    failed(await collect(make(harness).stream(call(harness, [withImage('u1', 'look')]))), 'This provider does not support image attachments');
    failed(await collect(make(harness).stream(call(harness, [withImage('u1', null)]))), 'This provider does not support image attachments');
  }
  assert.equal(reads.length, 10, 'unsupported images are not read');
  assert.equal(started.length, before, 'unsupported images do not launch a CLI');
  const five = message('u1', 'user', [{ type: 'text', text: 'five' }, ...new Array(5).fill({ type: 'image', attachment: REF })], { kind: 'user' });
  failed(await collect(make('opencode').stream(call('opencode', [five]))), 'Attach up to 4 images per message');
  assert.equal(reads.length, 10, 'the count is checked before anything is read');
  // A stored image the host cannot hand over fails the turn too: it never quietly becomes text.
  for (const [store, expected] of [
    [undefined, GONE],
    [{ imageHostPath: () => 'C:/store/9f/img-1.png' }, GONE],
    [{ ...attachments, readImage: async () => ({ data: null }) }, GONE],
    [{ ...attachments, readImage: async () => { throw new Error('storage lost'); } }, 'storage lost'],
    [{ ...attachments, readImage: async (ref) => ({ data: Buffer.from('this is not an image') }) }, 'An attached image is not an image file. Attach it again.'],
  ]) {
    failed(await collect(make('opencode', { attachments: store }).stream(call('opencode', [withImage('u1', 'look')]))), expected);
  }
  // A block that names no stored image is one the host cannot hand over.
  failed(await collect(make('opencode').stream(call('opencode', [message('u1', 'user', [{ type: 'image' }, { type: 'text', text: 'look' }], { kind: 'user' })]))), GONE);
  assert.equal(started.length, before, 'no turn was started');
  // A private copy made before the failure goes with it: Codex, a host without files, and a second image that is gone.
  hostPath = undefined;
  failed(await collect(make('codex').stream(call('codex', [
    withImage('u1', 'look'), message('u2', 'user', [{ type: 'image' }, { type: 'text', text: 'and this' }], { kind: 'user' }),
  ]))), GONE);
  hostPath = 'C:/store/9f/img-1.png';
  assert.deepEqual(leftovers(), [], 'no copy outlives its turn');

  // The prompt on its own: images travel beside it.
  const only = [withImage('u1', null)];
  assert.equal(enginePrompt({ fresh: only, transcript: '', needsTranscript: false }), '', 'a message of images alone is not an empty turn');
});

test('Cline releases private suffixed attachments on cancellation and failed or successful retries', async () => {
  const data = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');
  const attachment = { attachmentId: 'hash', mediaType: 'image/png', bytes: data.length, width: 1, height: 1 };
  const files = [], controller = new AbortController();
  const { engine } = makeEngine({ installed: ['cline'], session: fakeSession(), services: { attachments: {
    readImage: async () => ({ data }), imageHostPath: () => '/storage/content-hash',
  } }, drivers: { cline({ images }) {
    const file = /^Attached image: (.+\.png) \(open it with read_files/.exec(images[0].text)[1];
    assert.deepEqual(fs.readFileSync(file), data);
    files.push(file);
    if (files.length === 2) throw new Error('failed to open the test session');
    if (files.length === 1) setImmediate(() => controller.abort());
    return { state: { decoded: 1 }, stdout: () => '', cancel() {},
      events: { next: () => files.length === 1 ? new Promise(() => {}) : Promise.resolve({ done: true, value: { result: { ok: true } } }) } };
  } } });
  const request = { provider: engineProviderId('cline'), model: 'test', sessionId: 'sess-1',
    messages: [message('image-user', 'user', [{ type: 'image', attachment }], { kind: 'user' })] };
  for (const [i, expected] of ['aborted', 'error', 'stop'].entries()) {
    assert.equal(finishOf(await collect(engine.stream(i ? request : { ...request, signal: controller.signal }))).kind, expected);
    assert.equal(fs.existsSync(files[i]), false);
  }
  assert.equal(new Set(files).size, 3);
});

test('a delivered steer opens the next host step after the final outstanding tool settles', async (t) => {
  const session = fakeSession();
  const opening = user('opening', 'Start the two reads.');
  const steer = user('steer', 'Answer with the summary.');
  const agent = { inbox: { nextStep: [] } };
  const handedOver = [];
  let starts = 0;
  const { engine, dir } = makeEngine({
    session, installed: ['opencode'], services: { agents: { get: () => agent } },
    drivers: {
      opencode() {
        starts += 1;
        const delivered = Promise.withResolvers();
        return {
          state: { decoded: 1, sessionId: 'shared-native-session' },
          stdout: () => '', cancel() {},
          steer(input) {
            handedOver.push(input.id);
            delivered.resolve();
            return { ok: true, mode: 'live' };
          },
          events: (async function* () {
            yield { type: 'text', text: 'Reading.' };
            for (const callId of ['first', 'second']) yield { type: 'tool-start', callId, name: 'Read', input: '{}' };
            agent.inbox.nextStep.push(steer);
            await delivered.promise;
            yield { type: 'steer', id: steer.id, status: 'delivered', mode: 'live', boundary: true };
            yield { type: 'tool-end', callId: 'first', output: 'first result' };
            yield { type: 'tool-end', callId: 'second', output: 'second result' };
            yield { type: 'text', text: 'Summary.' };
            return { result: { ok: true } };
          })(),
        };
      },
    },
  });
  t.after(() => {
    engine.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const call = (messages) => ({ provider: 'agent-hub:opencode', model: 'm', sessionId: 'sess-1', messages });
  const keepAlive = setInterval(() => {}, 1000);
  let first;
  try {
    first = await collect(engine.stream(call([opening])));
  } finally {
    clearInterval(keepAlive);
  }
  assert.equal(joined(first, 'text-delta'), 'Reading.');
  assert.deepEqual(finishOf(first), { kind: 'stop' });
  assert.deepEqual(session.log.filter(({ type }) => type === 'tool/result').map(({ data }) => [data.step, data.message.toolCallId]),
    [[1, 'first'], [1, 'second']]);

  const [claimed] = agent.inbox.nextStep.splice(0);
  session.append('step/end', { turn: 1, step: 1 });
  session.append('user/message', { id: claimed.id, content: claimed.content });
  session.append('step/start', { turn: 1, step: 2 });
  const second = await collect(engine.stream(call([opening, assistant('initial', 'Reading.'), claimed])));
  assert.equal(joined(second, 'text-delta'), 'Summary.');
  assert.deepEqual(finishOf(second), { kind: 'stop' });
  assert.equal(starts, 1);
  assert.deepEqual(handedOver, [steer.id]);
  assert.deepEqual(engine.bindingOf('sess-1').steered, [steer.id]);
});

test('a mixed steer batch keeps the image and later text together on the next normal request', async (t) => {
  const session = fakeSession();
  const first = user('opening', 'Start.');
  const before = user('before', 'Text before image.');
  const image = user('image', 'Look at this.');
  const tail = user('after', 'Answer in Chinese.');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');
  const ref = { attachmentId: 'img', mediaType: 'image/png', bytes: png.length, width: 1, height: 1 };
  image.content.push({ type: 'image', attachment: ref });
  const pending = [before, image, tail];
  const agent = { inbox: { nextStep: pending }, inject(notice) { pending.push(notice); } };
  const reads = [];
  const steers = [];
  const launches = [];
  const { engine, dir } = makeEngine({
    session, installed: ['opencode'],
    services: {
      agents: { get: () => agent },
      attachments: { async readImage(attachment) { reads.push(attachment); return { data: png }; } },
    },
    drivers: { opencode(options) {
      launches.push(options);
      const events = [{ type: 'text', text: launches.length === 1 ? 'Opening.' : 'Image received.' }];
      return {
        state: { sessionId: 'native', decoded: 1 }, cancel() {}, stdout: () => '',
        events: { async next() { return events.length ? { value: events.shift() } : { done: true, value: { result: { ok: true } } }; } },
        steer(input) {
          steers.push(input);
          events.push({ type: 'steer', id: input.id, status: 'delivered', boundary: true });
          events.push({ type: 'text', text: 'Plain steer acknowledged.' });
          return { ok: true };
        },
      };
    } },
  });
  t.after(() => { engine.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  const run = (messages) => collect(engine.stream({ provider: 'agent-hub:opencode', model: 'm', sessionId: 'sess-1', messages }));
  assert.equal(joined(await run([first]), 'text-delta'), 'Opening.');
  assert.deepEqual(steers, [{ id: before.id, text: before.content[0].text }]);
  assert.deepEqual(reads, []);
  const claimed = pending.splice(0);
  assert.deepEqual(claimed, [before, image, tail]);
  session.append('step/end', { turn: 1, step: 1 });
  session.append('step/start', { turn: 1, step: 2 });
  assert.equal(joined(await run([first, ...claimed]), 'text-delta'), 'Plain steer acknowledged.');
  assert.equal(pending.length, 1, 'the claimed image needs an ordinary request after the native turn');
  const [notice] = pending.splice(0);
  session.append('step/end', { turn: 1, step: 2 });
  session.append('step/start', { turn: 1, step: 3 });
  assert.equal(joined(await run([first, ...claimed, notice]), 'text-delta'), 'Image received.');
  assert.equal(launches.length, 2);
  assert.equal(launches[1].resumeSessionId, 'native');
  assert.equal(launches[1].prompt, 'Look at this.\n\nAnswer in Chinese.');
  assert.deepEqual(launches[1].images, [{ type: 'image', mimeType: 'image/png', data: png.toString('base64') }]);
  assert.deepEqual(reads, [ref]);
  assert.deepEqual(steers, [{ id: before.id, text: before.content[0].text }]);
});

test('A message DSH queues as a steer reaches the CLI inside the running turn, and the step DSH opens for it asks nothing', async () => {
  // engine.js `startSteerWatch`: what `agent.steer` put in the agent's `next-step` inbox goes to the driver while
  // the CLI runs, as the reference's run loop hands a steer to its protocol (`steering.rs`). The inbox is only read:
  // DSH takes the message at its next step boundary and opens a step for it, and that step finds nothing left to ask.
  const started = [];
  const steers = [];
  /**
   * A queue the test feeds, in the shape of `engine-driver.js`: an event is
   * `{ done: false, value }`, and the turn lasts until it is given its result.
   */
  const gated = () => {
    const queue = [];
    let wake = null;
    return {
      push: (value) => { queue.push(value); wake?.(); wake = null; },
      next: async () => {
        while (queue.length === 0) await new Promise((resolve) => { wake = resolve; });
        const item = queue.shift();
        return item.done ? item : { done: false, value: item };
      },
    };
  };
  const STATE = { decoded: 0, textEvents: 0, toolCalls: 0, usage: null, sessionId: 'cli-1', error: null, readerErrors: 0 };
  const OK = (options) => ({ done: true, value: { result: { id: options.id, ok: true, error: null, cancelled: false } } });
  /**
   * A driver with the ACP driver's `steer`: it reports each steer `pending`, then `report`, and the CLI's answer
   * to it arrives in the same turn. `answer` is what `steer` answers the engine.
   */
  const fakeDriver = (answer, report = 'delivered') => (options) => {
    const accept = answer ?? (() => ({ ok: true, mode: 'live' }));
    const queue = gated();
    const driver = {
      queue,
      state: { ...STATE },
      events: { next: () => queue.next(), [Symbol.asyncIterator]() { return this; } },
      stdout: () => '',
      cancel() { return true; },
      steer(steer) {
        steers.push(steer);
        const accepted = accept(steer);
        if (accepted.ok) {
          queue.push({ type: 'steer', id: steer.id, text: steer.text, status: 'pending', mode: accepted.mode });
          queue.push({ type: 'steer', id: steer.id, text: steer.text, status: report, mode: accepted.mode });
          queue.push({ type: 'text', text: ` [${steer.text}]` });
        }
        return accepted;
      },
    };
    started.push({ options, driver });
    return driver;
  };
  /** A driver that cannot steer at all. */
  const plainRuns = [];
  const plainDriver = (options) => {
    plainRuns.push(options);
    return { state: { ...STATE }, events: { next: async () => OK(options), [Symbol.asyncIterator]() { return this; } }, stdout: () => '', cancel() { return true; } };
  };
  const waitFor = async (predicate, message, limit = 4000) => {
    const deadline = Date.now() + limit;
    while (!predicate()) {
      if (Date.now() > deadline) assert.fail(message);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const queued = (id, text, kind = 'user') => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind, rpcId: 7 } });
  const steerMessage = (id, text) => message(id, 'user', [{ type: 'text', text }], { kind: 'user' });
  const reply = (id, text) => message(id, 'assistant', [{ type: 'text', text }], { kind: 'model', provider: 'agent-hub:opencode', model: 'm' });
  /** The agent as `scope.get('agents').get(sessionId)` gives it: its inbox is what DSH's loop owns. */
  const agent = { inbox: { nextStep: [], nextTurn: [] } };
  const services = { agents: { get: (id) => (id === 'sess-1' ? agent : undefined) } };
  const make = (override = {}, options = {}) => makeEngine({
    installed: ['codex', 'opencode'], drivers: { opencode: fakeDriver() }, session: fakeSession(), services: { ...services, ...override }, ...options,
  });
  const call = (messages) => ({ provider: 'agent-hub:opencode', model: 'm', sessionId: 'sess-1', messages });
  const shape = (binding) => (binding ? { cliSessionId: binding.cliSessionId, lastMessageId: binding.lastMessageId, steered: binding.steered ?? [] } : null);
  const first = user('u1', 'start');

  // The turn runs, and a steer arrives in the inbox while it does.
  const { engine, dir } = make();
  const running = collect(engine.stream(call([first])));
  await waitFor(() => started.length === 1, 'the turn did not start');
  agent.inbox.nextStep = [queued('ctx-1', 'injected context', 'system'), queued('s1', '  use the parser  ')];
  agent.inbox.nextTurn = [queued('f1', 'and then the tests')];
  await waitFor(() => steers.length === 1, 'the steer was not handed to the CLI');
  await pause(450);
  // Only what DSH marked as a steer, only a person's message, trimmed, and once.
  assert.deepEqual(steers, [{ id: 's1', text: 'use the parser' }]);
  assert.deepEqual(agent.inbox.nextStep.map((entry) => entry.id), ['ctx-1', 's1'], "the inbox is DSH's: the engine only reads it");
  assert.deepEqual(agent.inbox.nextTurn.map((entry) => entry.id), ['f1'], 'a message queued in follow-up mode is never steered');
  started[0].driver.queue.push(OK(started[0].options));
  const chunks = await running;
  assert.equal(joined(chunks, 'text-delta'), ' [use the parser]', 'the CLI answered the steer inside the turn');
  assert.deepEqual(finishOf(chunks), { kind: 'stop' });
  // The binding remembers the message as taken, and keeps it across a restart.
  assert.deepEqual(shape(engine.bindingOf('sess-1')), { cliSessionId: 'cli-1', lastMessageId: 'u1', steered: ['s1'] });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'engine-sessions.json'), 'utf8')).sessions['sess-1'].steered, ['s1']);

  // DSH takes the message at its step boundary and opens a step for it: no CLI is started, and nothing is said.
  const history = [first, reply('a1', 'start [use the parser]')];
  const opened = await collect(engine.stream(call([...history, steerMessage('s1', 'use the parser')])));
  assert.deepEqual(opened, [{ type: 'finish', reason: { kind: 'stop' } }], 'a step with nothing left to ask ends at once, without the no-content note');
  assert.equal(started.length, 1, 'no second CLI turn for a message the first turn already answered');
  assert.deepEqual(shape(engine.bindingOf('sess-1')), { cliSessionId: 'cli-1', lastMessageId: 's1', steered: ['s1'] }, 'the step moved past it');

  // The next turn takes a steer too; its step finds a new message beside it and sends only that one. The first
  // steer is still listed in the inbox (DSH claims at the step boundary; a host that claims late is no reason to say it twice).
  const later = [...history, steerMessage('s1', 'use the parser'), steerMessage('u2', 'now the tests')];
  agent.inbox.nextStep = [queued('ctx-1', 'injected context', 'system'), queued('s1', 'use the parser'), queued('s2', 'also the docs')];
  const second = collect(engine.stream(call(later)));
  await waitFor(() => started.length === 2, 'the second turn did not start');
  await waitFor(() => steers.length === 2, 'the second steer was not handed over');
  await pause(300);
  assert.deepEqual(steers.map((steer) => steer.id), ['s1', 's2'], 'a message remembered as taken is not handed over again');
  started[1].driver.queue.push(OK(started[1].options));
  assert.equal(joined(await second, 'text-delta'), ' [also the docs]');
  assert.deepEqual(shape(engine.bindingOf('sess-1')), { cliSessionId: 'cli-1', lastMessageId: 'u2', steered: ['s1', 's2'] });
  const mixedRun = collect(engine.stream(call([...later, reply('a2', 'now the tests [also the docs]'), steerMessage('s2', 'also the docs'), steerMessage('u3', 'ship it')])));
  await waitFor(() => started.length === 3, 'the third turn did not start');
  assert.equal(started[2].options.prompt, 'ship it', 'the steered message beside it is not sent again');
  await pause(300);
  assert.deepEqual(steers.map((steer) => steer.id), ['s1', 's2'], 'nothing of it is steered into this turn');
  started[2].driver.queue.push(OK(started[2].options));
  const mixed = await mixedRun;
  assert.doesNotMatch(joined(mixed, 'text-delta'), /\[/, 'nothing was steered into this turn');
  assert.deepEqual(shape(engine.bindingOf('sess-1')), { cliSessionId: 'cli-1', lastMessageId: 'u3', steered: ['s1', 's2'] });

  // A steer the driver does not take, or reports failed, is sent by its step as an ordinary turn.
  // DSH has claimed the inbox by now, as it does at each step boundary.
  agent.inbox.nextStep = [];
  agent.inbox.nextTurn = [];
  for (const [answer, report, why] of [
    [() => ({ ok: false, error: 'Too many steering messages are waiting; the message stays queued.' }), 'delivered', 'not taken'],
    [undefined, 'failed', 'reported failed'],
  ]) {
    const before = started.length;
    const offers = steers.length;
    const { engine: weak } = make({}, { drivers: { opencode: fakeDriver(answer, report) } });
    const run = collect(weak.stream(call([first])));
    await waitFor(() => started.length === before + 1, 'the turn did not start');
    agent.inbox.nextStep = [queued('x1', 'try me')];
    await waitFor(() => steers.length === offers + 1, `${why}: the steer was not offered`);
    started.at(-1).driver.queue.push(OK(started.at(-1).options));
    assert.deepEqual(finishOf(await run), { kind: 'stop' }, why);
    assert.deepEqual(shape(weak.bindingOf('sess-1')).steered, [], `${why}: nothing is remembered`);
    const again = collect(weak.stream(call([first, reply('a1', 'start [try me]'), steerMessage('x1', 'try me')])));
    await waitFor(() => started.length === before + 2, `${why}: its step sent it as an ordinary turn`);
    assert.equal(started.at(-1).options.prompt, 'try me', why);
    started.at(-1).driver.queue.push(OK(started.at(-1).options));
    await again;
  }

  // A turn that did not end well delivered nothing, whatever the driver had reported by then.
  const before = started.length;
  const offers = steers.length;
  const { engine: cut } = make();
  const failing = collect(cut.stream(call([first])));
  await waitFor(() => started.length === before + 1, 'the turn did not start');
  agent.inbox.nextStep = [queued('c1', 'cut short')];
  await waitFor(() => steers.length === offers + 1, 'the steer was not handed over');
  started.at(-1).driver.queue.push({ done: true, value: { result: { ok: false, error: 'Agent exited before completing its response' } } });
  assert.equal(finishOf(await failing).kind, 'error');
  assert.deepEqual(shape(cut.bindingOf('sess-1')).steered, [], 'a failed turn delivered nothing');
  const retried = collect(cut.stream(call([first, steerMessage('c1', 'cut short')])));
  await waitFor(() => started.length === before + 2, 'its step sent it as an ordinary turn');
  // That engine's first turn failed, so the step also carries the conversation before it, as any retry does.
  assert.ok(started.at(-1).options.prompt.endsWith('<user_message>\ncut short\n</user_message>'), started.at(-1).options.prompt);
  started.at(-1).driver.queue.push(OK(started.at(-1).options));
  assert.deepEqual(finishOf(await retried), { kind: 'stop' });
  agent.inbox.nextStep = [];

  // A driver that cannot steer leaves everything to DSH's step boundary, and an inbox that cannot be read steers nothing.
  const plain = makeEngine({ installed: ['codex', 'opencode'], drivers: { opencode: plainDriver }, session: fakeSession(), services }).engine;
  assert.deepEqual(finishOf(await collect(plain.stream(call([first])))), { kind: 'stop' });
  assert.equal(plainRuns.at(-1).prompt, 'start');
  const count = steers.length;
  agent.inbox.nextStep = [queued('p1', 'plain')];
  await collect(plain.stream(call([first, steerMessage('p1', 'plain')])));
  assert.equal(plainRuns.at(-1).prompt, 'plain', 'sent by its step, as before');
  const unreadable = make({ agents: { get: () => { throw new Error('agent gone'); } } });
  const quiet = collect(unreadable.engine.stream(call([first])));
  await waitFor(() => started.length === before + 3, 'the turn did not start');
  await pause(300);
  assert.equal(steers.length, count, 'an inbox that cannot be read hands nothing over');
  started.at(-1).driver.queue.push(OK(started.at(-1).options));
  assert.deepEqual(finishOf(await quiet), { kind: 'stop' });

  const imageSteer = message('image-steer', 'user', [{ type: 'text', text: 'look' }, { type: 'image' }], { kind: 'user' });
  agent.inbox.nextStep = [imageSteer];
  const { engine: zcode } = make({}, { installed: ['zcode'], drivers: { zcode: fakeDriver() } });
  const zcodeCall = (messages) => ({ ...call(messages), provider: 'agent-hub:zcode' });
  const zcodeRun = collect(zcode.stream(zcodeCall([first])));
  await waitFor(() => started.length === before + 4, 'the ZCode turn did not start');
  assert.equal(steers.length, count, 'ZCode never receives only the text of an image steer');
  started.at(-1).driver.queue.push(OK(started.at(-1).options));
  assert.deepEqual(finishOf(await zcodeRun), { kind: 'stop' });
  assert.deepEqual(finishOf(await collect(zcode.stream(zcodeCall([first, imageSteer])))), {
    kind: 'error',
    failure: { message: 'This provider does not support image attachments', code: 'AGENT_HUB_ENGINE_IMAGE' },
  });
  assert.equal(started.length, before + 4, 'the next step rejects the image without opening a native turn');
});
