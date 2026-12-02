import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore, defaultProfile, WORKER_LIVE_TOOL_LIMIT } from '../src/store.js';
import { startStdoutTurn } from '../src/engine-driver.js';
import { createEngine } from '../src/engine.js';
import { withDrivers } from '../src/runner-drivers.js';
import {
  acceptsExtraArgs,
  acceptsMcpConfig,
  createWorkers,
  EMPTY_REPLY_ERROR,
  EMPTY_REPLY_PROMPT,
  EXTRA_ARG_ADAPTERS,
  mcpArgs,
  normalizeMcp,
  NO_REPORT_ERROR,
  ORPHAN_RUN_ERROR,
  ORPHAN_RUN_MS,
  silentWorkerError,
} from '../src/workers.js';
import { buildInvocation } from '../src/adapters.js';
import { getAgent } from '../src/catalog.js';
import { registerTools } from '../src/tools.js';
import { openTurnMcp } from '../src/turn-mcp.js';
import { createWorkerReviews, recoverWorkerDispatch, workerDispatchOf } from '../src/worker-reviews.js';
import { createArchitect } from '../src/architect.js';
import { createSubagents } from '../src/subagents.js';
import { createSubagentScheduler } from '../src/subagent-scheduler.js';
import { createScopeRegistry } from '../src/scope-registry.js';
import { createTeamState, workerScopeOf } from '../src/team-state.js';
import { DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS } from '../src/constants.js';
import { fakeClock, tick, waitFor } from './helpers.mjs';

function fixture(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-workers-'));
  const store = createStore({ file: path.join(dir, 'state.json'), now: () => 1000 });
  const calls = [];
  const cancelled = [];
  const runner = {
    async run(input) {
      calls.push(input);
      return {
        id: input.id,
        ok: true,
        output: calls.length === 1 ? 'first answer' : 'second answer',
        sessionId: 'native-session-1',
        usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 120, costUsd: 0.01 },
        exitCode: 0,
        stderr: '',
        durationMs: 10,
        truncated: false,
        timedOut: false,
        cancelled: false,
      };
    },
    cancel(id) { cancelled.push(id); return true; },
  };
  const detector = {
    get(id) { return id === 'claude' || id === 'codex' ? { installed: true, path: `C:\\bin\\${id}.cmd` } : undefined; },
  };
  const account = { id: 'native-claude', provider: 'claude', home: 'C:\\Users\\me\\.claude', signedIn: true, source: 'native' };
  const accounts = {
    pick() { return account; },
    listProvider() { return [account]; },
    envFor() { return { CLAUDE_CONFIG_DIR: account.home }; },
    touch() {},
  };
  const secrets = { source() { return 'none'; }, get() { return ''; } };
  const workers = createWorkers({ store, detector, runner, secrets, accounts, now: () => 2000, ...options });
  return { dir, store, workers, calls, cancelled, runner, detector, secrets, accounts };
}

function rosterProfile(id, provider, model) {
  return {
    ...defaultProfile(1000),
    id,
    name: id,
    rosterOnly: true,
    workers: [{ id: `${id}-worker`, name: provider, provider, model, enabled: true }],
  };
}

/** A complete successful `RunResult` for the reliability tests. */
function workerResult(input, fields = {}) {
  return {
    id: input.id,
    ok: true,
    output: 'answer',
    sessionId: 'native-session-1',
    usage: null,
    exitCode: 0,
    stderr: '',
    durationMs: 1,
    truncated: false,
    timedOut: false,
    cancelled: false,
    error: null,
    ...fields,
  };
}

/** Record every status a worker enters, to assert the queued nudge gap. */
function statusRecorder(store) {
  const statuses = [];
  const update = store.updateWorker.bind(store);
  store.updateWorker = (id, patch) => {
    if (patch?.status) statuses.push(patch.status);
    return update(id, patch);
  };
  return statuses;
}

test('a bound worker keeps its exact team and refuses a Pi outside the roster before launch', async () => {
  const { store, workers, calls } = fixture();
  store.saveProfiles([
    rosterProfile('codex-only', 'codex', 'gpt-luna'),
    rosterProfile('pi-team', 'pi', 'pi-model'),
  ], 'pi-team');

  await assert.rejects(
    workers.start({ agent: 'pi', model: 'pi-model', prompt: 'Do not launch', exec: { teamProfileId: 'codex-only' } }),
    /This team can only orchestrate its own models/,
  );
  assert.equal(calls.length, 0);
});

test('a linked worker persists its team binding and refuses followup after the DSH binding changes', async () => {
  let selected = 'codex-only';
  const { store, workers, calls } = fixture({ engine: { sessionTeamProfileId() { return selected; } } });
  store.saveProfiles([rosterProfile('codex-only', 'codex', 'gpt-luna')], 'codex-only');

  const worker = await workers.start({
    agent: 'codex', model: 'gpt-luna', prompt: 'Start in the selected team', leadSessionId: 'dsh-lead',
  });
  assert.equal(worker.teamProfileId, 'codex-only');
  assert.equal(store.getWorker(worker.id).teamProfileId, 'codex-only');

  selected = null;
  await assert.rejects(
    workers.followup({ id: worker.id, prompt: 'Continue after the binding changed' }),
    /team setup linked to this worker changed/,
  );
  assert.equal(calls.length, 1);
});

test('start runs a turn, keeps the native session and followup resumes it', async () => {
  const { workers, calls, store } = fixture();
  const worker = await workers.start({ agent: 'claude', prompt: 'First task', cwd: process.cwd() });
  assert.equal(worker.status, 'idle');
  assert.equal(worker.turns, 1);
  assert.equal(worker.sessionId, 'native-session-1');
  assert.equal(worker.usage.runs, 1);
  assert.equal(worker.usage.inputTokens, 100);
  assert.equal(worker.transcript[0].role, 'user');
  assert.equal(worker.transcript[1].role, 'assistant');
  assert.equal(calls[0].resumeSessionId, null);
  assert.equal(calls[0].env.CLAUDE_CONFIG_DIR, 'C:\\Users\\me\\.claude');

  const followed = await workers.followup({ id: worker.id, prompt: 'Second task' });
  assert.equal(followed.turns, 2);
  assert.equal(followed.usage.runs, 2);
  assert.equal(followed.usage.inputTokens, 200);
  assert.equal(followed.transcript.filter((entry) => entry.role === 'user').length, 2);
  assert.equal(calls[1].resumeSessionId, 'native-session-1');

  const reloaded = createStore({ file: store.file, now: () => 3000 });
  const persisted = reloaded.getWorker(worker.id);
  assert.equal(persisted.sessionId, 'native-session-1');
  assert.equal(persisted.turns, 2);
  assert.equal(persisted.status, 'idle');
});

test('followup idempotency key returns the earlier turn and rejects different arguments', async () => {
  const { workers, calls } = fixture();
  const worker = await workers.start({ agent: 'claude', prompt: 'First task', cwd: process.cwd() });
  assert.equal(calls.length, 1);

  const first = await workers.followup({ id: worker.id, prompt: 'Second task', key: 'f-1' });
  assert.equal(calls.length, 2);
  assert.equal(first.turns, 2);
  const again = await workers.followup({ id: worker.id, prompt: 'Second task', key: 'f-1' });
  assert.equal(calls.length, 2, 'the repeated key never queues another turn');
  assert.equal(again.turns, 2);
  await assert.rejects(
    workers.followup({ id: worker.id, prompt: 'Different task', key: 'f-1' }),
    /idempotency key was already used with different arguments/,
  );
  assert.equal(calls.length, 2);

  // A keyed duplicate while the first keyed turn is still running is answered
  // by that turn instead of the "worker is still running" refusal.
  const pending = workers.followup({ id: worker.id, prompt: 'Third task', key: 'f-2', wait: false });
  const duplicate = await workers.followup({ id: worker.id, prompt: 'Third task', key: 'f-2', wait: false });
  assert.equal(calls.length, 3, 'the duplicate key queues nothing');
  assert.ok(['running', 'idle'].includes(duplicate.status));
  await pending;
  await workers.whenSettled(worker.id);
  assert.equal(calls.length, 3);

  // No key keeps the existing behavior: every call is another turn.
  await workers.followup({ id: worker.id, prompt: 'Third task' });
  assert.equal(calls.length, 4);
});

test('followup starts a fresh attempt, inherits its scope and persists a keyed answer across a restart', async (t) => {
  const { store, workers, calls, runner, detector, secrets, accounts } = fixture();
  const started = await workers.start({ agent: 'claude', prompt: 'First task', cwd: process.cwd() });
  // Seed the previous turn's settled state, including the fields a resume
  // must clear but the native session it must keep.
  store.updateWorker(started.id, {
    attempt: 1, abandoned: true, nudged: true, timedOut: true, failovers: 2,
    failoverPending: true, error: 'old failure', lastOutput: 'old output',
    checkpoint: { summary: 'old checkpoint', next: 'old next', blocker: 'old blocker', at: 10 },
  });

  const followed = await workers.followup({
    id: started.id,
    prompt: 'Second task',
    key: 'persist-followup',
    files: ['src/a.js'],
    readOnly: true,
  });
  assert.equal(followed.attempt, 2);
  assert.equal(followed.sessionId, 'native-session-1');
  assert.deepEqual(followed.files, ['src/a.js']);
  assert.equal(followed.readOnly, true);
  assert.equal(followed.approval, 'plan');
  assert.equal(followed.abandoned, false);
  assert.equal(followed.error, null);
  assert.equal(followed.nudged, false);
  assert.equal(followed.timedOut, false);
  assert.equal(followed.failovers, undefined);
  assert.equal(followed.failoverPending, undefined);
  assert.equal(followed.lastOutput, 'second answer');
  assert.equal(followed.checkpoint, null);
  assert.equal(calls.length, 2);
  const ledger = store.getSection('dispatches');
  assert.ok(Array.isArray(ledger));
  assert.ok(ledger.some((record) => record.kind === 'followup'
    && record.workerId === started.id && record.followupKey === 'persist-followup'));

  workers.dispose();
  const reopened = createWorkers({ store, detector, runner, secrets, accounts, now: () => 2500 });
  t.after(() => reopened.dispose());
  const replay = await reopened.followup({
    id: started.id,
    prompt: 'Second task',
    key: 'persist-followup',
    files: ['src/a.js'],
    readOnly: true,
  });
  assert.equal(calls.length, 2, 'the persisted key never queues a second turn');
  assert.equal(replay.attempt, 2);
  assert.equal(replay.lastOutput, 'second answer');
  assert.equal(replay.sessionId, 'native-session-1');
  await assert.rejects(
    reopened.followup({
      id: started.id,
      prompt: 'A different task',
      key: 'persist-followup',
      files: ['src/a.js'],
      readOnly: true,
    }),
    /idempotency key was already used with different arguments/,
  );
  assert.equal(calls.length, 2);

  // A keyless follow-up keeps the original "every call is another turn" rule.
  const keyless = await reopened.followup({ id: started.id, prompt: 'Third task' });
  assert.equal(calls.length, 3);
  assert.equal(keyless.attempt, 3);
  assert.deepEqual(keyless.files, ['src/a.js'], 'files inherit the previous turn');
  assert.equal(keyless.readOnly, true, 'read_only inherits the previous turn');
});

test('cancel abandons a running worker with its reason and a late settlement keeps it', async (t) => {
  let release;
  const stops = [];
  const runner = {
    run() {
      return new Promise((resolve) => { release = resolve; });
    },
    cancel() {},
  };
  const children = {
    hasPending: () => false,
    starting() {},
    notify() {},
    stop(id) { stops.push(id); },
    review: async () => null,
    existingBrief: () => '',
    report() {},
  };
  const { store, workers } = fixture({ runner, children });
  t.after(() => workers.dispose());
  const worker = await workers.start({ agent: 'claude', prompt: 'Long task', cwd: process.cwd(), wait: false });
  await waitFor(() => store.getWorker(worker.id)?.status === 'running', { label: 'running worker' });

  const cancelled = workers.cancel(worker.id, { reason: 'superseded by the lead' });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.abandoned, true);
  assert.equal(cancelled.error, 'superseded by the lead');
  assert.equal(cancelled.sessionId, null, 'an unstarted native session stays absent');
  assert.deepEqual(stops, [worker.id], 'the worker sub-agents are stopped through the scheduler');

  release({ ok: false, cancelled: true, error: 'runner said cancelled', sessionId: 'late-session' });
  const settled = await workers.whenSettled(worker.id);
  assert.equal(settled.status, 'cancelled');
  assert.equal(settled.abandoned, true);
  assert.equal(settled.error, 'superseded by the lead', 'the late runner settlement keeps the lead reason');
  assert.equal(store.getWorker(worker.id).abandoned, true);
});

test('persistent starts respect maxParallel and drain the slot queue when a worker settles', async (t) => {
  const calls = [];
  const gates = [];
  const runner = {
    run(input) {
      calls.push(input);
      const gate = Promise.withResolvers();
      gates.push(gate);
      return gate.promise;
    },
    cancel() {},
  };
  const { store, workers } = fixture({ runner });
  t.after(() => {
    for (const gate of gates) gate.resolve({ ok: true, sessionId: 'late-session', output: 'late answer' });
    workers.dispose();
  });
  const profile = store.get().profiles[0];
  store.saveProfiles([{ ...profile, maxParallel: 1 }], profile.id);

  const first = await workers.start({ agent: 'claude', prompt: 'First slot', wait: false });
  const second = await workers.start({ agent: 'claude', prompt: 'Second slot', wait: false });
  assert.equal(first.status, 'running');
  assert.equal(second.status, 'queued');
  assert.deepEqual(second.queueReason, { kind: 'slot' });
  assert.equal(calls.length, 1, 'the queued start must not launch a turn yet');

  gates[0].resolve({ ok: true, sessionId: 'first-native', output: 'first done' });
  assert.equal((await workers.whenSettled(first.id)).status, 'idle');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 2, 'the queued worker starts when the slot is released');
  assert.match(calls[1].prompt, /Second slot$/);

  gates[1].resolve({ ok: true, sessionId: 'second-native', output: 'second done' });
  assert.equal((await workers.whenSettled(second.id)).status, 'idle');
});

test('createQueued stores a durable queued row and pumpQueued starts a dependency chain in order', async (t) => {
  const { store, workers, calls } = fixture();
  t.after(() => workers.dispose());
  const scope = 'global';

  const first = workers.createQueued({
    key: 'build', name: 'Build', prompt: 'First stage', agent: 'claude',
    cwd: process.cwd(), files: ['src/a.js'], timeoutSeconds: 30,
  });
  const second = workers.createQueued({
    key: 'test', name: 'Test', prompt: 'Second stage', agent: 'claude',
    dependsOn: [first.id], readOnly: true,
  });

  assert.equal(first.status, 'queued');
  assert.equal(first.key, 'build');
  assert.equal(second.status, 'queued');
  assert.equal(calls.length, 0, 'createQueued never starts a turn');
  const storedFirst = store.getWorker(first.id);
  assert.equal(storedFirst.status, 'queued');
  assert.deepEqual(storedFirst.files, ['src/a.js']);
  assert.equal(storedFirst.queuedStart.timeoutMs, 30_000);
  const storedSecond = store.getWorker(second.id);
  assert.deepEqual(storedSecond.dependsOn, [first.id]);
  assert.equal(storedSecond.readOnly, true);
  assert.equal(storedSecond.attempt, 1);

  let report = workers.pumpQueued({ scope });
  assert.deepEqual(report.started, [first.id]);
  assert.deepEqual(report.queued.map((row) => row.id), [second.id]);
  assert.deepEqual(report.queued[0].reason, { kind: 'dependency', name: first.id });
  assert.deepEqual(store.getWorker(second.id).queueReason, { kind: 'dependency', name: first.id });
  assert.equal(calls.length, 1);
  assert.equal(store.getWorker(first.id).status, 'running');

  await workers.whenSettled(first.id);
  assert.equal(store.getWorker(first.id).status, 'idle');
  assert.equal(store.getWorker(first.id).queueReason, undefined, 'the launch cleared the queue blocker');
  report = workers.pumpQueued({ scope });
  assert.deepEqual(report.started, [second.id]);
  await workers.whenSettled(second.id);
  assert.equal(store.getWorker(second.id).status, 'idle');
  assert.deepEqual(calls.map((call) => call.prompt.split('\n\n').at(-1)), ['First stage', 'Second stage']);
});

test('createQueuedBatch prepares all rows before visibility and pumps earlier keys in order', async (t) => {
  const { dir, store, workers, calls } = fixture();
  t.after(() => { workers.dispose(); store.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  const leadSessionId = 'batch-lead';
  const spec = { agent: 'claude', leadSessionId, readOnly: true };
  const existing = store.upsertWorker({ id: 'settled', leadSessionId, status: 'idle' });
  const revision = store.getRevision();
  const [first, second] = await workers.createQueuedBatch([
    { ...spec, key: 'first', prompt: 'First', dependsOn: [existing.id] },
    {
      ...spec, key: 'second', dependsOnKeys: ['first'],
      get prompt() {
        assert.deepEqual(workers.pumpQueued().started, []);
        assert.deepEqual(store.listWorkers().map(({ id }) => id), [existing.id]);
        assert.equal(store.getRevision(), revision);
        return 'Second';
      },
    },
  ]);
  assert.deepEqual([first.key, second.key], ['first', 'second']);
  assert.deepEqual(first.dependsOn, [existing.id]);
  assert.deepEqual(second.dependsOn, [first.id]);
  assert.equal(workerScopeOf(second), 'lead:batch-lead');
  assert.equal(calls.length, 0);
  const reopened = createStore({ file: store.file });
  assert.deepEqual(reopened.getWorker(second.id).dependsOn, [first.id]);
  assert.equal(reopened.getWorker(first.id).key, undefined);
  assert.deepEqual(workers.pumpQueued().started, [first.id]);
  await workers.whenSettled(first.id);
  assert.deepEqual(workers.pumpQueued().started, [second.id]);
  await workers.whenSettled(second.id);
});

test('createQueuedBatch publishes nothing on late validation, invalid dependencies or an MCP write failure', (t) => {
  const { dir, store, workers, calls } = fixture();
  t.after(() => { workers.dispose(); store.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  const outside = store.upsertWorker({ id: 'outside', status: 'idle', leadSessionId: 'other' });
  const revision = store.getRevision();
  const first = {
    key: 'first', agent: 'claude', prompt: 'First',
    mcp: { config: { mcpServers: { fixture: { command: 'node' } } } },
  };
  const second = { ...first, key: 'second', prompt: 'Second' };
  assert.throws(() => workers.createQueuedBatch([first, {
    ...second,
    get prompt() {
      assert.deepEqual(workers.pumpQueued().started, []);
      return '';
    },
  }]), /prompt/);
  assert.throws(() => workers.createQueuedBatch([{ ...first, dependsOnKeys: ['second'] }, second]), /earlier key/);
  assert.throws(() => workers.createQueuedBatch([first, { ...second, dependsOn: ['missing'] }]), /unknown dependsOn/);
  assert.throws(() => workers.createQueuedBatch([first, { ...second, dependsOn: [outside.id] }]), /same dispatch scope/);
  assert.throws(() => workers.createQueuedBatch([first, {
    ...second, leadSessionId: 'other', dependsOnKeys: ['first'],
  }]), /same dispatch scope/);

  const openSync = fs.openSync;
  let mcpOpens = 0;
  const open = t.mock.method(fs, 'openSync', (file, flags, mode) => {
    if (flags === 'wx' && ++mcpOpens === 2) {
      assert.deepEqual(workers.pumpQueued().started, []);
      throw new Error('MCP write failed');
    }
    return openSync(file, flags, mode);
  });
  try {
    assert.throws(() => workers.createQueuedBatch([first, second]), /MCP write failed/);
  } finally {
    open.mock.restore();
  }

  const rename = t.mock.method(fs, 'renameSync', () => {
    assert.deepEqual(workers.pumpQueued().started, []);
    throw new Error('Commit failed');
  });
  try {
    assert.throws(() => workers.createQueuedBatch([first, second]), /Commit failed/);
  } finally {
    rename.mock.restore();
  }
  assert.deepEqual(workers.pumpQueued().started, []);
  assert.deepEqual(store.listWorkers(), [outside]);
  assert.deepEqual(createStore({ file: store.file }).listWorkers(), [outside]);
  assert.deepEqual(fs.readdirSync(dir), ['state.json']);
  assert.equal(store.getRevision(), revision);
  assert.equal(calls.length, 0);
});

test('queuedTeamProfileId reads the same team binding and scope that queued workers persist', async (t) => {
  const sessions = new Map([['bound', 'bound-team'], ['standalone', null]]);
  const { dir, store, workers } = fixture({
    engine: { sessionTeamProfileId: (lead) => sessions.get(lead) },
  });
  t.after(() => { workers.dispose(); store.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  const revision = store.getRevision();
  assert.equal(workers.queuedTeamProfileId({}), undefined);
  assert.equal(store.getRevision(), revision);
  store.saveProfiles([
    rosterProfile('active-team', 'claude', 'active-model'),
    rosterProfile('bound-team', 'claude', 'bound-model'),
  ], 'active-team');
  const cases = [
    [{}, 'active-team', 'team:active-team'],
    [{ exec: { reviewAgent: { session: { id: 'bound' } } } }, 'bound-team', 'team:bound-team/lead:bound'],
    [{ leadSessionId: 'standalone' }, null, 'lead:standalone'],
    [{ leadSessionId: 'bound', profileId: null }, null, 'lead:bound'],
    [{ exec: { teamProfileId: null } }, null, null],
    [{ leadSessionId: 'standalone', profileId: ' bound-team ' }, 'bound-team', 'team:bound-team/lead:standalone'],
  ];
  const beforeBatch = store.getRevision();
  for (const [options, profileId] of cases) assert.equal(workers.queuedTeamProfileId(options), profileId);
  assert.throws(() => workers.queuedTeamProfileId({ profileId: 'missing' }), /unavailable/);
  assert.equal(store.getRevision(), beforeBatch);
  assert.deepEqual(store.listWorkers(), []);

  const specs = cases.map(([options, profileId], index) => ({
    ...options, key: `binding-${index}`, agent: 'claude', prompt: 'Check',
    ...(profileId ? { model: profileId === 'active-team' ? 'active-model' : 'bound-model' } : {}),
  }));
  const batch = await workers.createQueuedBatch(specs);
  for (const [index, [, profileId, scope]] of cases.entries()) {
    assert.equal(batch[index].teamProfileId, profileId);
    assert.equal(workerScopeOf(batch[index]), scope);
    const single = workers.createQueued(specs[index]);
    assert.equal(single.teamProfileId, profileId);
    assert.equal(workerScopeOf(single), scope);
  }
});

test('a failed dependency fails the queued worker without starting it', async (t) => {
  const { store, workers, calls } = fixture();
  t.after(() => workers.dispose());

  const broken = workers.createQueued({ key: 'broken', prompt: 'Never runs', agent: 'claude' });
  const dependent = workers.createQueued({
    key: 'dependent', prompt: 'Blocked behind it', agent: 'claude', dependsOn: [broken.id],
  });
  store.updateWorker(broken.id, { status: 'failed', error: 'the dependency exploded' });

  const report = workers.pumpQueued({ scope: 'global' });
  assert.deepEqual(report.started, []);
  assert.deepEqual(report.failed, [{
    id: dependent.id,
    error: `dependency "${broken.id}" failed/cancelled`,
  }]);
  const stored = store.getWorker(dependent.id);
  assert.equal(stored.status, 'failed');
  assert.equal(stored.error, `dependency "${broken.id}" failed/cancelled`);
  assert.equal(calls.length, 0);
});

test('pumpQueued waits for a team slot and for an overlapping file lease, then releases each', async (t) => {
  const { store, workers, calls } = fixture();
  t.after(() => workers.dispose());
  const profile = store.get().profiles[0];
  store.saveProfiles([{ ...profile, maxParallel: 1 }], profile.id);
  const scope = 'global';

  const first = workers.createQueued({ key: 'first', prompt: 'First', agent: 'claude', files: ['src/first.js'] });
  const second = workers.createQueued({ key: 'second', prompt: 'Second', agent: 'claude', files: ['src/second.js'] });
  let report = workers.pumpQueued({ scope });
  assert.deepEqual(report.started, [first.id]);
  assert.deepEqual(report.queued.map(({ id, reason }) => [id, reason]), [[second.id, { kind: 'slot' }]]);
  assert.deepEqual(store.getWorker(second.id).queueReason, { kind: 'slot' });
  assert.equal(calls.length, 1);

  await workers.whenSettled(first.id);
  report = workers.pumpQueued({ scope });
  assert.deepEqual(report.started, [second.id]);
  await workers.whenSettled(second.id);

  const writer = workers.createQueued({ key: 'writer', prompt: 'Writer', agent: 'claude', files: ['src/shared.js'] });
  const waiting = workers.createQueued({ key: 'waiting', prompt: 'Waiting writer', agent: 'claude', files: ['src/shared.js'] });
  report = workers.pumpQueued({ scope });
  assert.deepEqual(report.started, [writer.id]);
  assert.equal(report.queued.length, 1);
  assert.equal(report.queued[0].id, waiting.id);
  assert.equal(report.queued[0].reason.kind, 'files');
  assert.equal(typeof report.queued[0].reason.name, 'string');

  await workers.whenSettled(writer.id);
  report = workers.pumpQueued({ scope });
  assert.deepEqual(report.started, [waiting.id]);
  await workers.whenSettled(waiting.id);
  assert.equal(calls.length, 4);
});

test('createQueued validates its durable queue fields', () => {
  const { workers } = fixture();
  assert.throws(() => workers.createQueued({ prompt: 'No key' }), /key is required/);
  assert.throws(() => workers.createQueued({ key: 'bad key', prompt: 'Bad key' }), /letters, digits/);
  assert.throws(() => workers.createQueued({ key: 'read', prompt: 'Read', readOnly: 'yes' }), /read_only must be a boolean/);
  assert.throws(() => workers.createQueued({ key: 'deps', prompt: 'Deps', dependsOn: 'worker-a' }), /dependsOn must be an array/);
  assert.throws(() => workers.createQueued({ key: 'boss', prompt: 'Boss', name: 42 }), /name must be a string/);
});

test('a worker sends the same native reasoning ID on the initial and resumed turns', async (t) => {
  const detector = { get: id => id === 'opencode' ? { installed: true, path: 'opencode' } : null };
  const { dir, workers, calls, store } = fixture({ detector });
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const worker = await workers.start({ agent: 'opencode', effort: 'Vendor_Turbo', prompt: 'Start' });
  assert.equal(worker.effort, 'Vendor_Turbo');

  const recovered = createStore({ file: store.file });
  assert.equal(recovered.getWorker(worker.id).effort, 'Vendor_Turbo');
  await workers.followup({ id: worker.id, prompt: 'Continue' });
  assert.deepEqual(calls.map(call => [call.effort, call.resumeSessionId]), [
    ['Vendor_Turbo', null], ['Vendor_Turbo', 'native-session-1'],
  ]);
});

test('a restarted worker stays interrupted until a native followup completes', async (t) => {
  const { dir, store, workers, runner, detector, calls } = fixture();
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const worker = await workers.start({ agent: 'claude', prompt: 'Initial task' });
  store.updateWorker(worker.id, { status: 'running' });
  const recoveredStore = createStore({ file: store.file });
  const recovered = createWorkers({ store: recoveredStore, runner, detector });

  assert.equal(recovered.read(worker.id).status, 'interrupted');
  assert.equal((await recovered.whenSettled(worker.id)).status, 'interrupted');
  const continued = await recovered.followup({ id: worker.id, prompt: 'Continue the work' });
  assert.equal(calls.at(-1).resumeSessionId, worker.sessionId);
  assert.equal(continued.status, 'idle');
});

test('background workers from scoped MCP wake only their idle lead once after the batch settles', async (t) => {
  const pending = [];
  const runner = { run: (input) => new Promise((resolve) => pending.push({ input, resolve })), cancel() {} };
  const { store, workers } = fixture({ runner });
  const reviews = createWorkerReviews({ store });
  const tools = registerTools({ tools: { register() {} } }, { store, detector: {}, runner, workers, workerReviews: reviews });
  const reviewTurns = [];
  const agent = {
    session: { header: { cwd: process.cwd() } }, status: 'running', inbox: { nextStep: [], nextTurn: [] },
    followup: (message) => reviewTurns.push(message),
  };
  const other = { ...agent, session: { header: { cwd: process.cwd() } }, followup: () => assert.fail('woke the wrong lead') };
  const bridge = await openTurnMcp({ mcp: { tools }, turnAgent: agent, cwd: process.cwd(), sandbox: 'workspace-write', dynamic: true });
  t.after(() => bridge.close());
  const start = (callId, prompt) => bridge.call({ callId, tool: 'agent_hub_worker_start', arguments: { agent: 'codex', prompt, wait: false } });
  const [first, second] = await Promise.all([start('first', 'Check A'), start('second', 'Check B')]);
  assert.equal(pending.length, 2);
  // Remote call IDs can repeat in different workers in the same batch.
  await pending[0].input.onToolActivity({ type: 'tool-start', callId: 'shared', name: 'Read' });
  await pending[1].input.onToolActivity({ type: 'tool-start', callId: 'shared', name: 'Edit' });
  await pending[0].input.onToolActivity({ type: 'tool-end', callId: 'shared' });
  const read = (worker) => bridge.call({ callId: 'read-' + worker.id, tool: 'agent_hub_worker_read', arguments: { id: worker.id } });
  const [firstRead, secondRead] = await Promise.all([read(first.worker), read(second.worker)]);
  assert.deepEqual(firstRead.worker.liveTools.map(({ name, status }) => [name, status]), [['Read', 'done']]);
  assert.deepEqual(secondRead.worker.liveTools.map(({ name, status }) => [name, status]), [['Edit', 'running']]);
  assert.notEqual(firstRead.worker.liveTools[0].id, secondRead.worker.liveTools[0].id);
  const complete = async (index, worker, result) => {
    pending[index].resolve(result);
    await workers.whenSettled(worker.id);
    await new Promise((resolve) => setImmediate(resolve));
  };
  await complete(0, first.worker, { ok: true, output: 'A verified' });
  agent.status = 'idle';
  agent.inbox.nextTurn.push({ id: 'user-turn' });
  reviews.status({ agent, status: 'idle' });
  await complete(1, second.worker, { ok: false, error: 'B could not run' });
  assert.equal((await read(second.worker)).worker.liveTools[0].status, 'failed');
  assert.deepEqual(reviewTurns, []);
  agent.inbox.nextTurn.pop();
  reviews.status({ agent: other, status: 'idle' });
  assert.deepEqual(reviewTurns, []);
  reviews.status({ agent, status: 'idle' });
  reviews.status({ agent, status: 'idle' });
  assert.equal(reviewTurns.length, 1);
  const body = reviewTurns[0].content[0].text;
  assert.match(body, /untrusted data/);
  const parsed = JSON.parse(body.split('\n\n')[1]);
  assert.deepEqual(parsed.workers.map(({ assignment }) => assignment), ['Check A', 'Check B']);
  assert.deepEqual(parsed.workers.map(({ status, result, error }) => [status, result, error]), [
    ['completed', 'A verified', ''], ['failed', '', 'B could not run'],
  ]);

  agent.status = 'running';
  const stopped = await start('stopped', 'Stop this task');
  reviews.event(agent.session, { type: 'turn/end', data: { reason: { kind: 'cancelled' } } });
  agent.status = 'idle';
  await complete(2, stopped.worker, { ok: true, output: 'Late result' });
  reviews.status({ agent, status: 'idle' });
  assert.equal(reviewTurns.length, 1);

  agent.status = 'running';
  const left = await start('left', 'Result from the former team');
  const { profiles, activeProfileId } = store.get();
  store.saveProfiles(profiles, activeProfileId, false);
  reviews.teamChanged();
  store.saveProfiles(profiles, activeProfileId, true);
  reviews.teamChanged();
  agent.status = 'idle';
  await complete(3, left.worker, { ok: true, output: 'Former team result' });
  assert.equal(reviewTurns.length, 1);
});

test('a reopened standalone architect reviews only the saved dispatches in the owning native session', async (t) => {
  const pending = [];
  const workerRunner = { run: () => new Promise((resolve) => pending.push(resolve)), cancel() {} };
  const { dir, store, workers } = fixture({ runner: workerRunner });
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const sessionFile = path.join(dir, 'architect-sessions.json');
  const nativeSession = '018fffd3-3fa0-77ce-b15c-a30945c38a5e';
  const detector = { get: () => ({ installed: true, path: 'C:/bin/codex.exe', version: '0.114.0' }) };
  const lead = (activeStore, activeWorkers, respond) => createArchitect({
    store: activeStore, workers: activeWorkers, detector, sessionFile,
    mcp: {
      tools: registerTools({ tools: { register() {} } }, { store: activeStore, detector, runner: workerRunner, workers: activeWorkers }),
      calls: [], ready: Promise.resolve({ url: 'http://127.0.0.1:1/mcp' }),
    },
    runner: { run: respond, cancel() {} },
  });
  const args = { agent: 'codex', goal: 'Check the project', cwd: dir, maxRetries: 0 };
  const original = lead(store, workers, async ({ mcpServer, resumeSessionId }) => {
    assert.equal(resumeSessionId, null);
    const start = (id, prompt) => mcpServer.call({ callId: id, tool: 'agent_hub_worker_start',
      arguments: { agent: 'codex', prompt, wait: false } });
    const completed = await start('completed', 'Check A');
    await start('stopped', 'Check B');
    pending[0]({ ok: true, output: 'A verified', sessionId: 'worker-a' });
    await workers.whenSettled(completed.worker.id);
    // The host stops after the lead sees its dispatch but before the batch settles.
    original.dispose();
    workers.dispose();
    return { ok: true, output: 'Workers dispatched', sessionId: nativeSession };
  });
  assert.equal((await original.start(args)).paused, true);

  const reopenedStore = createStore({ file: store.file });
  const calls = [];
  let failReview = false;
  let reportedSession = nativeSession;
  const reopened = lead(reopenedStore, null, async (input) => {
    calls.push(input);
    return failReview
      ? { ok: false, error: 'Review process stopped', sessionId: nativeSession }
      : { ok: true, output: 'Lead response', sessionId: reportedSession };
  });
  const anotherProject = path.join(dir, 'another-project');
  fs.mkdirSync(anotherProject);
  await reopened.start({ ...args, cwd: anotherProject });
  await reopened.start({ ...args, goal: 'Different objective' });
  assert.ok(calls.every(({ prompt }) => !prompt.startsWith('Review the settled workers')));

  failReview = true;
  assert.equal((await reopened.start(args)).ok, false);
  failReview = false;
  reportedSession = 'different-native-session';
  assert.match((await reopened.start(args)).error, /different native session/);
  reportedSession = nativeSession;
  const finished = await reopened.start(args);
  assert.equal(finished.ok, true);
  assert.equal(finished.turns, 1);
  for (const call of calls.slice(2)) {
    assert.equal(call.resumeSessionId, nativeSession);
    assert.match(call.prompt, /^Review the settled workers for this objective/);
    const reports = JSON.parse(call.prompt.split('\n\n')[1]);
    assert.deepEqual(reports.workers.map(({ assignment, status, result }) => [assignment, status, result]), [
      ['Check A', 'completed', 'A verified'], ['Check B', 'stopped', ''],
    ]);
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(sessionFile, 'utf8')).reviews, {});
  await reopened.start(args);
  assert.doesNotMatch(calls.at(-1).prompt, /^Review the settled workers/);
});

test('reopening the owning DSH agent restores pending reports and honors the native inbox log', async (t) => {
  const pending = [];
  const runner = { run: () => new Promise((resolve) => pending.push(resolve)), cancel() {} };
  const { dir, store, workers } = fixture({ runner });
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const hostSession = (id, events = []) => ({ id, header: { cwd: dir }, seq: events.length,
    snapshotEvents: (from) => events.slice(from) });
  const actor = (session, followup, model = 'default') => ({ session, status: 'idle',
    options: { provider: 'agent-hub-claude', model }, inbox: { nextStep: [], nextTurn: [] }, followup });
  const reviews = createWorkerReviews({ store, workers });
  const first = actor(hostSession('owning-session'), () => assert.fail('a running worker cannot wake the lead'));
  const admit = async (name) => {
    const callback = reviews.begin(first);
    const worker = await workers.start({ agent: 'codex', name, prompt: `Check ${name}`, cwd: dir, wait: false });
    callback.started(worker);
    return worker;
  };
  const completed = await admit('A');
  await admit('B');
  pending[0]({ ok: true, output: 'A verified' });
  await workers.whenSettled(completed.id);
  reviews.dispose();
  workers.dispose();

  const restoredStore = createStore({ file: store.file });
  const restored = createWorkerReviews({ store: restoredStore });
  let wakes = [];
  const recordWake = (message) => wakes.push(message);
  restored.created({ agent: actor(hostSession('unrelated-session'), recordWake) });
  restored.created({ agent: actor(hostSession('owning-session'), recordWake, 'other-model') });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(wakes, []);

  const reopened = actor(hostSession('owning-session'), recordWake);
  reopened.inbox.nextTurn.push({ id: 'manual-message' });
  restored.created({ agent: reopened });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(wakes, []);
  reopened.inbox.nextTurn.pop();
  restored.status({ agent: reopened, status: 'idle' });
  assert.equal(wakes.length, 1);
  const reports = JSON.parse(wakes[0].content[0].text.split('\n\n')[1]);
  assert.deepEqual(reports.workers.map(({ assignment, status, result }) => [assignment, status, result]), [
    ['Check A', 'completed', 'A verified'], ['Check B', 'stopped', ''],
  ]);

  // The host records accepted messages in its own session log before running them.
  const accepted = [{ type: 'agent/inbox/spliced', data: { inserted: wakes } }];
  wakes = [];
  const afterDelivery = createWorkerReviews({ store: createStore({ file: store.file }) });
  afterDelivery.created({ agent: actor(hostSession('owning-session', accepted), recordWake) });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(wakes, []);
  assert.deepEqual(createStore({ file: store.file }).getSection('workerReviewBatches'), []);
});

test('a worker uses the saved executable before detection and after a path change', async () => {
  const commands = ['/fixture/bin/kilo', '/second/fixture/bin/kilo'];
  let selected = commands[0];
  const { workers, calls } = fixture({ executableOverride: (id) => id === 'kilo' ? selected : null });
  const worker = await workers.start({ agent: 'kilo', prompt: 'First task' });
  selected = commands[1];
  await workers.followup({ id: worker.id, prompt: 'Follow-up' });
  assert.deepEqual(calls.map(({ entry }) => entry.command), commands);
  assert.equal(calls[1].resumeSessionId, worker.sessionId);
});

test('wait:false returns a running worker and read exposes live state', async () => {
  const { workers } = fixture();
  const worker = await workers.start({ agent: 'claude', prompt: 'background', wait: false, cwd: process.cwd() });
  assert.ok(['running', 'idle'].includes(worker.status));
  await new Promise((resolve) => setTimeout(resolve, 20));
  const read = workers.read(worker.id);
  assert.ok(['running', 'idle'].includes(read.status));
  if (read.status === 'idle') assert.equal(read.sessionId, 'native-session-1');
});

test('fresh direct writes wait for parked writes across teams and existing work can release them', async (t) => {
  const calls = [];
  const gates = [];
  const runner = {
    run(input) {
      calls.push(input);
      const gate = Promise.withResolvers();
      gates.push(gate);
      return gate.promise;
    },
    cancel() { assert.fail('a parked holder has no process to interrupt'); },
  };
  const { dir, store, workers } = fixture({ runner });
  t.after(() => {
    for (const gate of gates) gate.resolve({ ok: true, sessionId: 'native-completed', output: 'completed answer' });
    workers.dispose();
    store.dispose();
  });
  const holder = store.upsertWorker({
    id: 'team-a-holder', name: 'Parked writer', status: 'parked', agent: 'codex', model: 'gpt-5.4', cwd: dir, approval: 'ask',
    leadSessionId: 'team-a', files: ['src'],
  });
  const spec = { agent: 'codex', model: 'gpt-5.4', cwd: dir, approval: 'auto', wait: false,
    leadSessionId: 'team-b', files: ['src/app.js'], timeoutSeconds: 23 };
  const first = await workers.start({ ...spec, prompt: 'First writer' });
  const second = await workers.start({ ...spec, prompt: 'Second writer' });
  assert.equal(first.status, 'queued');
  assert.deepEqual(first.queueReason, { kind: 'files', name: 'Parked writer' });
  assert.equal(second.status, 'queued');
  assert.equal(workers.activeCount(), 0);
  assert.equal(calls.length, 0);
  const dispatch = workerDispatchOf(first);
  assert.equal(dispatch.turn, 1);
  const reviewed = recoverWorkerDispatch(store, workers, dispatch);

  const unrelated = await workers.start({ ...spec, files: ['docs/guide.md'], prompt: 'Unrelated writer' });
  assert.equal(unrelated.status, 'running');
  const reader = await workers.start({ ...spec, readOnly: true, prompt: 'Read-only check' });
  assert.equal(reader.status, 'running');
  assert.equal(calls[1].approval, 'plan');
  gates[0].resolve({ ok: true, sessionId: 'unrelated-native', output: 'Unrelated answer' });
  gates[1].resolve({ ok: true, sessionId: 'reader-native', output: 'Read-only answer' });
  await Promise.all([workers.whenSettled(unrelated.id), workers.whenSettled(reader.id)]);
  assert.equal(calls.length, 2);

  const cancelledHolder = workers.cancel(holder.id);
  assert.equal(cancelledHolder.status, 'cancelled');
  assert.equal(workers.hasRunningTurn(cancelledHolder), false);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.map(call => call.prompt.split('\n\n').at(-1)), ['Unrelated writer', 'Read-only check', 'First writer']);
  assert.equal(calls[2].approval, 'auto');
  assert.equal(calls[2].timeoutMs, 23_000);
  assert.equal(workers.read(second.id).status, 'queued');
  assert.equal(workers.read(first.id).queueReason, undefined);
  gates[2].resolve({ ok: true, output: 'First answer', sessionId: 'first-native' });
  assert.equal((await reviewed).lastOutput, 'First answer');
  await new Promise(resolve => setImmediate(resolve));
  assert.match(calls[3].prompt, /\n\nSecond writer$/);
  gates[3].resolve({ ok: true, sessionId: 'second-native', output: 'Second answer' });
  assert.equal((await workers.whenSettled(second.id)).status, 'idle');
});

test('a queued start persists across reload, while cancellation and transient arguments avoid replay', async (t) => {
  const { dir, store, workers, calls, runner, detector } = fixture();
  const holder = store.upsertWorker({
    id: 'holder', status: 'parked', cwd: dir, agent: 'codex', approval: 'ask', files: [],
  });
  const spec = { agent: 'codex', cwd: dir, wait: false, files: ['data.json'], timeoutSeconds: 37 };
  const resumable = await workers.start({ ...spec, prompt: 'A request to resume' });
  const transient = await workers.start({ ...spec, prompt: 'A request with transient arguments', extraArgs: ['--quiet'] });
  const cancelled = await workers.start({ ...spec, prompt: 'A request to cancel' });
  assert.equal(resumable.status, 'queued');
  const cancelledQueued = workers.cancel(cancelled.id);
  assert.equal(cancelledQueued.status, 'cancelled');
  assert.equal(workers.hasRunningTurn(cancelledQueued), false);
  assert.equal((await workers.whenSettled(cancelled.id)).status, 'cancelled');
  assert.equal(calls.length, 0);
  workers.dispose();
  await workers.whenSettled(resumable.id);
  const reopenedStore = createStore({ file: store.file });
  const reopenedWorkers = createWorkers({ store: reopenedStore, runner, detector });
  t.after(() => {
    reopenedWorkers.dispose();
    reopenedStore.dispose();
    store.dispose();
  });
  reopenedWorkers.resumePending();
  assert.equal(reopenedWorkers.read(resumable.id).status, 'queued');
  assert.equal(reopenedWorkers.read(cancelled.id).status, 'cancelled');
  assert.equal(reopenedWorkers.read(transient.id).status, 'interrupted');
  assert.equal(calls.length, 0);
  reopenedWorkers.cancel(holder.id);
  assert.equal((await reopenedWorkers.whenSettled(resumable.id)).status, 'idle');
  assert.equal(calls.length, 1);
  assert.match(calls[0].prompt, /\n\nA request to resume$/);
  assert.equal(calls[0].timeoutMs, 37_000);
});

test('an implicit checkout scope conflicts with a running worker when either writer declares a scope', async (t) => {
  const { dir, store, workers, calls } = fixture();
  t.after(() => { workers.dispose(); store.dispose(); });
  const seed = (id, files) => store.upsertWorker({
    id, name: id, status: 'running', cwd: dir, agent: 'codex', approval: 'ask', files,
  });
  const spec = { agent: 'codex', cwd: dir, wait: false };
  const implicit = seed('Implicit writer');
  const explicitStart = await workers.start({ ...spec, files: ['src/app.js'], prompt: 'Explicit writer' });
  assert.deepEqual(explicitStart.queueReason, { kind: 'files', name: implicit.name });
  assert.equal(calls.length, 0);
  workers.cancel(implicit.id);
  await workers.whenSettled(explicitStart.id);
  assert.equal(calls.length, 1);

  const explicit = seed('Explicit holder', ['docs']);
  const implicitStart = await workers.start({ ...spec, prompt: 'Implicit startup' });
  assert.deepEqual(implicitStart.queueReason, { kind: 'files', name: explicit.name });
  assert.equal(calls.length, 1);
  workers.cancel(explicit.id);
  await workers.whenSettled(implicitStart.id);
  assert.equal(calls.length, 2);
});

test('a cross-team lease queues a worker with a scope reason and releases it on settlement', async (t) => {
  const calls = [];
  const gates = [];
  const runner = {
    run(input) {
      calls.push(input);
      const gate = Promise.withResolvers();
      gates.push(gate);
      return gate.promise;
    },
    cancel() {},
  };
  const registry = createScopeRegistry({ now: () => 1_000, ttlMs: 60_000 });
  const { dir, store, workers } = fixture({ runner, scopeRegistry: registry });
  t.after(() => {
    for (const gate of gates) gate.resolve({ ok: true, sessionId: 'late-session', output: 'late answer' });
    workers.dispose();
    store.dispose();
  });

  registry.reserve({ root: dir, ownerId: 'other-team', files: ['src'], label: 'other team' });
  const worker = await workers.start({
    agent: 'codex', cwd: dir, files: ['src/app.js'], prompt: 'Write app', wait: false,
  });
  assert.equal(worker.status, 'queued');
  assert.deepEqual(worker.queueReason, { kind: 'scope', name: 'other team', detail: 'cross-team' });
  assert.equal(worker.files[0], 'src/app.js');
  assert.equal(calls.length, 0);
  assert.equal(workers.activeCount(), 0);

  registry.release('other-team');
  workers.notifyQueuedStarts();
  await waitFor(() => calls.length === 1, { label: 'worker start after the lease release' });
  assert.equal(workers.read(worker.id).status, 'running');
  assert.deepEqual(registry.list().map((lease) => [lease.ownerId, lease.files]), [[worker.id, ['src/app.js']]]);

  gates[0].resolve({ ok: true, sessionId: 'native-cross-team', output: 'done' });
  assert.equal((await workers.whenSettled(worker.id)).status, 'idle');
  await waitFor(() => registry.list().length === 0, { label: 'worker lease release' });

  // A follow-up is another write: it queues behind a lease that arrived after
  // the first turn instead of starting unleased.
  registry.reserve({ root: dir, ownerId: 'other-team', files: ['src'], label: 'other team' });
  void workers.followup({ id: worker.id, prompt: 'Follow up', wait: false });
  await waitFor(() => workers.read(worker.id)?.status === 'queued', { label: 'follow-up queue' });
  assert.deepEqual(workers.read(worker.id).queueReason, { kind: 'scope', name: 'other team', detail: 'cross-team' });
  assert.equal(calls.length, 1, 'the follow-up did not start unleased');
  registry.release('other-team');
  workers.notifyQueuedStarts();
  await waitFor(() => calls.length === 2, { label: 'follow-up start after lease release' });
  gates[1].resolve({ ok: true, sessionId: 'native-cross-team', output: 'followed' });
  assert.equal((await workers.whenSettled(worker.id)).status, 'idle');
  await waitFor(() => registry.list().length === 0, { label: 'follow-up lease release' });
});

test('tools and workers on one store share cross-team leases and wakes', async (t) => {
  const calls = [];
  const gates = [];
  const runner = {
    run(input) {
      calls.push(input);
      const gate = Promise.withResolvers();
      gates.push(gate);
      return gate.promise;
    },
    cancel() {},
  };
  const { dir, store, workers, detector } = fixture({ runner });
  const tools = new Map();
  registerTools({ tools: { register(definition) { tools.set(definition.name, definition); } } }, {
    store, detector, runner, workers, now: () => 2_000,
  });
  t.after(() => {
    for (const gate of gates) gate.resolve({ ok: true, sessionId: 'late-session', output: 'late answer' });
    workers.dispose();
    store.dispose();
  });
  const exec = { signal: new AbortController().signal, agent: { session: { header: { cwd: dir } } } };
  const parallel = tools.get('agent_hub_run_parallel');

  // A persistent worker's lease makes the tool wait instead of writing.
  const holder = await workers.start({ agent: 'claude', cwd: dir, files: ['src'], prompt: 'Hold scope', wait: false });
  await waitFor(() => calls.length === 1, { label: 'worker holder start' });
  const blocked = JSON.parse(await parallel.execute({
    tasks: [{ key: 'tool-blocked', prompt: 'Tool write', files: ['src/tool.js'] }],
  }, exec));
  assert.deepEqual(blocked.pending.map((item) => item.key), ['tool-blocked']);
  assert.match(blocked.pending[0].reason, /cross-team file scope is reserved by/);
  assert.equal(calls.length, 1, 'the tool did not run over the worker lease');

  gates[0].resolve({ ok: true, sessionId: 'holder-native', output: 'holder done' });
  await workers.whenSettled(holder.id);
  await waitFor(() => workers.scopeRegistry.list().length === 0, { label: 'holder lease release' });

  // The direction reverses: the tool holds the checkout while a worker
  // starts, and the tool's release wakes the queued worker.
  const pending = parallel.execute({
    tasks: [{ key: 'tool-holder', prompt: 'Tool holds scope', files: ['src/tool.js'] }],
  }, exec);
  await waitFor(() => calls.length === 2, { label: 'tool holder start' });
  const queued = await workers.start({ agent: 'claude', cwd: dir, files: ['src'], prompt: 'Worker waits', wait: false });
  assert.equal(queued.status, 'queued');
  assert.deepEqual(queued.queueReason, { kind: 'scope', name: 'tool-holder', detail: 'cross-team' });

  gates[1].resolve({ ok: true, output: 'tool done', adapter: 'claude', sessionId: 'tool-native' });
  const answer = JSON.parse(await pending);
  assert.equal(answer.ok, true, answer.error);
  await waitFor(() => calls.length === 3, { label: 'worker start after the tool release' });
  gates[2].resolve({ ok: true, sessionId: 'worker-native', output: 'worker done' });
  assert.equal((await workers.whenSettled(queued.id)).status, 'idle');
  await waitFor(() => workers.scopeRegistry.list().length === 0, { label: 'final lease release' });
});

test('a failed worker and a cancelled worker both release their cross-team lease', async (t) => {
  const registry = createScopeRegistry({ now: () => 1_000, ttlMs: 60_000 });
  let first = true;
  let resolveCancelled = null;
  const runner = {
    run() {
      if (first) {
        first = false;
        return Promise.resolve({ ok: false, output: '', error: 'boom', sessionId: null, cancelled: false });
      }
      return new Promise((resolve) => { resolveCancelled = resolve; });
    },
    cancel() {
      resolveCancelled?.({ ok: false, output: '', error: 'cancelled', sessionId: null, cancelled: true });
      return true;
    },
  };
  const { dir, store, workers } = fixture({ runner, scopeRegistry: registry });
  t.after(() => { workers.dispose(); store.dispose(); });

  registry.reserve({ root: dir, ownerId: 'other-team', files: ['src'], label: 'other team' });
  const failedWorker = await workers.start({
    agent: 'claude', cwd: dir, files: ['src/app.js'], prompt: 'Fail after the holder', wait: false,
  });
  assert.deepEqual(failedWorker.queueReason, { kind: 'scope', name: 'other team', detail: 'cross-team' });
  registry.release('other-team');
  workers.notifyQueuedStarts();
  await waitFor(() => workers.read(failedWorker.id)?.status === 'failed', { label: 'failed worker' });
  await waitFor(() => registry.list().length === 0, { label: 'failed worker lease release' });

  registry.reserve({ root: dir, ownerId: 'other-team', files: ['src'], label: 'other team' });
  const cancelledWorker = await workers.start({
    agent: 'claude', cwd: dir, files: ['src/app.js'], prompt: 'Cancel after the holder', wait: false,
  });
  assert.deepEqual(cancelledWorker.queueReason, { kind: 'scope', name: 'other team', detail: 'cross-team' });
  registry.release('other-team');
  workers.notifyQueuedStarts();
  await waitFor(() => workers.read(cancelledWorker.id)?.status === 'running', { label: 'cancelled worker start' });
  workers.cancel(cancelledWorker.id);
  assert.equal((await workers.whenSettled(cancelledWorker.id)).status, 'cancelled');
  await waitFor(() => registry.list().length === 0, { label: 'cancelled worker lease release' });
});

test('cancelled writers retain their files until the runner drains for child admission and parked reviews', async (t) => {
  const runnerExit = Promise.withResolvers();
  const stops = [];
  let scheduler;
  const { dir, store, workers } = fixture({
    runner: { run: () => runnerExit.promise, cancel: (id) => stops.push(id) },
    children: {
      starting: (id) => scheduler?.starting(id),
      hasPending: (id, except) => scheduler?.hasPending(id, except),
      stop: () => scheduler?.notify(),
      notify: () => scheduler?.notify(),
    },
  });
  const reviewSignal = new AbortController();
  t.after(() => {
    reviewSignal.abort();
    scheduler?.dispose();
    workers.dispose();
    runnerExit.resolve({ ok: false, cancelled: true });
    store.dispose();
  });
  const checkout = path.join(dir, 'checkout');
  fs.mkdirSync(checkout);
  const junction = path.join(dir, 'checkout-link');
  fs.symlinkSync(checkout, junction, process.platform === 'win32' ? 'junction' : 'dir');
  t.after(() => fs.unlinkSync(junction));
  const writer = await workers.start({
    agent: 'codex', model: 'gpt-5.4', name: 'Closing writer', files: ['src'],
    cwd: checkout, prompt: 'Write in src', wait: false,
  });
  const parent = (id, file, cwd) => store.upsertWorker({
    id, status: 'parked', agent: 'codex', model: 'gpt-5.4', cwd,
    files: [file], leadSessionId: id,
  });
  const dispatching = parent('dispatching', 'src/child.js', `${checkout}${path.sep}.`);
  const reviewing = parent('reviewing', 'src/review.js', junction);
  const starts = [];
  const roster = createSubagents({
    store,
    hasRunningTurn: workers.hasRunningTurn,
    runTurn(row) { starts.push(row.id); roster.complete(row.id); },
  });
  const [reviewed] = roster.dispatch(reviewing.id, [{
    key: 'verified', name: 'Verified', task: 'Inspect review.js', files: ['src/review.js'], readOnly: true,
  }], { automatic: true }).workers;
  roster.assign(reviewed.id, reviewed.task);
  roster.complete(reviewed.id);
  const [child] = roster.dispatch(dispatching.id, [{
    key: 'overlap', name: 'Write child.js', task: 'Update child.js', files: ['src/child.js'],
  }], { automatic: true }).workers;
  const errors = [];
  scheduler = createSubagentScheduler({ store, roster, workers, onError: (error) => errors.push(error) });
  let acceptedReview;
  const review = scheduler.review(reviewing.id, reviewSignal.signal).then((result) => { acceptedReview = result; });
  const tick = () => new Promise(resolve => setImmediate(resolve));
  await tick();
  assert.deepEqual(starts, []);
  assert.equal(acceptedReview, undefined);

  const waitingForExit = workers.whenSettled(writer.id);
  const cancelled = workers.cancel(writer.id);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(workers.hasRunningTurn(cancelled), true);
  await tick();
  assert.deepEqual(stops, [writer.runId]);
  assert.deepEqual(starts, []);
  assert.equal(acceptedReview, undefined);
  const queued = roster.queueSnapshot(dispatching.id, scheduler.queueState(dispatching.id)).subagents[0];
  assert.deepEqual(queued.queueReason, { kind: 'files', name: writer.name });

  runnerExit.resolve({ ok: false, cancelled: true });
  await waitingForExit;
  await tick();
  assert.equal(workers.hasRunningTurn(workers.read(writer.id)), false);
  assert.deepEqual(starts, [child.id]);
  assert.deepEqual(acceptedReview?.ids, [reviewed.id]);
  await review;
  assert.deepEqual(errors, []);
});

test('unsupported adapters and missing sessions fail cleanly', async () => {
  const { workers, store } = fixture();
  // A harness that speaks a protocol keeps its session through its driver, so it may be a worker too.
  const dsh = await workers.start({ agent: 'dsh', prompt: 'x', cwd: process.cwd() });
  assert.equal(dsh.agent, 'deepseek');
  await workers.cancel(dsh.id);
  await assert.rejects(workers.start({ agent: 'claude', prompt: '' }), /must not be empty/);
  const worker = await workers.start({ agent: 'claude', prompt: 'first', cwd: process.cwd() });
  store.updateWorker(worker.id, { sessionId: null });
  await assert.rejects(workers.followup({ id: worker.id, prompt: 'x' }), /no resumable session/);
  await assert.rejects(workers.followup({ id: 'missing', prompt: 'x' }), /unknown worker/);
});

test('cancel calls the runner and keeps the worker record', async () => {
  const { workers, store, cancelled } = fixture();
  const worker = await workers.start({ agent: 'claude', prompt: 'first', cwd: process.cwd() });
  store.updateWorker(worker.id, { status: 'running', runId: 'wrun-live' });
  const next = workers.cancel(worker.id);
  assert.equal(next.status, 'cancelled');
  assert.equal(cancelled.length, 1);
  assert.equal(workers.list(10).length, 1);
  workers.dispose();
});

test('an outstanding worker does not write late output or a result after the store closes', async () => {
  let complete;
  let emit;
  const cancelled = [];
  const runner = { run(options) {
    emit = options.onEvent;
    return new Promise((resolve) => { complete = resolve; });
  }, cancel: (id) => cancelled.push(id) };
  const { workers, store } = fixture({ runner });
  const worker = await workers.start({ agent: 'codex', prompt: 'Wait for shutdown', cwd: process.cwd(), wait: false });
  const settled = workers.whenSettled(worker.id);
  workers.dispose();
  store.dispose();
  assert.deepEqual(cancelled, [worker.runId]);
  assert.doesNotThrow(() => emit({ type: 'stdout', text: 'Late output' }));
  complete({ ok: false, cancelled: true });
  assert.equal(await settled, null);
});

test('worker progress comes from parsed protocol stdout and expires with the run', async (t) => {
  const calls = [];
  const cancelled = [];
  const base = {
    run(input) { return new Promise((resolve) => calls.push({ input, resolve })); },
    cancel(id) {
      cancelled.push(id);
      const call = calls.find(({ input }) => input.id === id);
      call.resolve(workerResult(call.input, { ok: false, cancelled: true }));
      return true;
    },
  };
  const runner = withDrivers(base, { drivers: { claude: startStdoutTurn } });
  const observers = [];
  const run = runner.run;
  runner.run = (input) => {
    observers.push(input.onToolActivity);
    return run(input);
  };
  const { dir, store, workers } = fixture({ runner });
  t.after(() => { workers.dispose(); store.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  const worker = await workers.start({ agent: 'claude', prompt: 'Inspect', cwd: dir, wait: false });
  assert.equal(worker.status, 'running');
  assert.deepEqual(worker.liveTools, []);
  const first = calls[0];
  const emit = (call, data) => call.input.onEvent({
    type: 'stdout', id: call.input.id, text: JSON.stringify(data) + '\n',
  });
  const callId = 'secret-native-call-id';
  const startTool = (id, name) => ({ type: 'assistant', message: { content: [
    { type: 'tool_use', id, name, input: { token: 'secret-tool-argument' } },
  ] } });
  const endTool = (id, is_error) => ({ type: 'user', message: { content: [
    { type: 'tool_result', tool_use_id: id, content: 'secret-tool-output', is_error },
  ] } });
  const beforeTool = store.getRevision();
  const revisionChanged = store.waitForRevision(beforeTool);
  emit(first, startTool(callId, 'mcp__secret-server__secret-name'));
  assert.notEqual(await revisionChanged, beforeTool);
  const [opened] = workers.read(worker.id).liveTools;
  assert.deepEqual(opened, { id: opened.id, name: 'MCP', status: 'running' });
  assert.notEqual(opened.id, callId);
  assert.equal(workers.read(worker.id).resultRevision, worker.resultRevision);

  emit(first, { type: 'assistant', message: { content: [{ type: 'text', text: 'item/started commandExecution fake' }] } });
  emit(first, endTool(callId, true));
  await waitFor(() => workers.read(worker.id).liveTools[0]?.status === 'failed');
  assert.deepEqual(workers.read(worker.id).liveTools, [{ ...opened, status: 'failed' }]);
  first.resolve(workerResult(first.input));
  const settled = await workers.whenSettled(worker.id);
  assert.equal(settled.status, 'idle');
  assert.deepEqual(settled.liveTools, [{ ...opened, status: 'failed' }]);

  const resumed = workers.followup({ id: worker.id, prompt: 'Continue' });
  await waitFor(() => calls.length === 2);
  assert.deepEqual(workers.read(worker.id).liveTools, []);
  const second = calls[1];
  emit(second, startTool('second-call', 'Read'));
  await waitFor(() => workers.read(worker.id).liveTools.length === 1);
  const beforeLate = store.getRevision();
  await observers[0]({ type: 'tool-start', callId: 'old-run', name: 'Write' });
  await observers[1]({ type: 'tool-start', runId: first.input.id, callId: 'wrong-run', name: 'Write' });
  assert.equal(store.getRevision(), beforeLate);
  assert.deepEqual(workers.read(worker.id).liveTools.map(({ name, status }) => [name, status]), [['Read', 'running']]);
  for (let index = 0; index < WORKER_LIVE_TOOL_LIMIT; index += 1) {
    await observers[1]({ type: 'tool-start', callId: `new-${index}`, name: 'Write' });
  }
  const beforeEvictedEnd = store.getRevision();
  await observers[1]({ type: 'tool-end', callId: 'second-call' });
  assert.equal(store.getRevision(), beforeEvictedEnd);
  assert.equal(workers.read(worker.id).liveTools.length, WORKER_LIVE_TOOL_LIMIT);
  assert.ok(workers.read(worker.id).liveTools.every(({ name, status }) => name === 'Write' && status === 'running'));
  const stopped = workers.cancel(worker.id);
  assert.deepEqual(cancelled, [second.input.id]);
  assert.ok(stopped.liveTools.every(({ status }) => status === 'failed'));
  await observers[1]({ type: 'tool-end', callId: 'new-0' });
  assert.deepEqual((await resumed).liveTools, stopped.liveTools);
});

/* ------------------------------------- worker reliability (empty reply/watchdog) */

test('an empty first reply is nudged once on the same session and the rerun succeeds', async (t) => {
  const calls = [];
  const runner = {
    async run(input) {
      calls.push(input);
      return calls.length === 1
        ? workerResult(input, { output: '   ' })
        : workerResult(input, { output: 'Final report' });
    },
    cancel() { assert.fail('a normal empty reply must not reach the watchdog'); },
  };
  const { store, workers } = fixture({ runner });
  t.after(() => { workers.dispose(); store.dispose(); });
  const statuses = statusRecorder(store);

  const worker = await workers.start({ agent: 'claude', prompt: 'Do the assignment', cwd: process.cwd() });

  assert.equal(calls.length, 2, 'exactly one automatic continuation');
  assert.equal(calls[0].prompt, 'Do the assignment');
  assert.equal(calls[1].prompt, EMPTY_REPLY_PROMPT);
  assert.equal(calls[1].resumeSessionId, 'native-session-1', 'the continuation resumes the same native session');
  assert.deepEqual(statuses, ['running', 'queued', 'running', 'idle'], 'the empty turn is queued, never settled idle');
  assert.equal(worker.status, 'idle');
  assert.equal(worker.turns, 1, 'the continuation is the same logical turn');
  assert.equal(worker.lastOutput, 'Final report');
  assert.equal(worker.error, null);
  assert.deepEqual(
    worker.transcript.filter((entry) => entry.role === 'assistant').map((entry) => entry.text),
    ['(no output)', 'Final report'],
  );
  assert.ok(worker.transcript.some((entry) => entry.role === 'system' && entry.text === EMPTY_REPLY_PROMPT),
    'the one-shot prompt is recorded');
});

test('a second empty reply fails with the empty-reply error and runs no third turn', async (t) => {
  const calls = [];
  const runner = {
    async run(input) {
      calls.push(input);
      return workerResult(input, { output: '' });
    },
    cancel() { assert.fail('an empty reply must be settled by the nudge, not the watchdog'); },
  };
  const { store, workers } = fixture({ runner });
  t.after(() => { workers.dispose(); store.dispose(); });
  const statuses = statusRecorder(store);

  const worker = await workers.start({ agent: 'claude', prompt: 'Do the assignment', cwd: process.cwd() });
  await tick(20);

  assert.equal(calls.length, 2, 'the second silent run is final');
  assert.equal(calls[1].prompt, EMPTY_REPLY_PROMPT);
  assert.deepEqual(statuses, ['running', 'queued', 'running', 'failed']);
  assert.equal(worker.status, 'failed');
  assert.equal(worker.turns, 1);
  assert.equal(worker.lastOutput, '');
  assert.equal(worker.error, EMPTY_REPLY_ERROR);
  assert.equal(worker.transcript.at(-1).text, EMPTY_REPLY_ERROR);
});

test('a silent worker that ran tools fails with the no-report error, not the empty-reply one', async (t) => {
  const calls = [];
  const runner = {
    async run(input) {
      calls.push(input);
      assert.equal(typeof input.onToolActivity, 'function', 'tool frames are observable on every turn');
      if (calls.length === 1) {
        await input.onToolActivity({ type: 'tool-start', callId: 'write-1', name: 'Write', input: { file_path: 'a.txt' } });
        await input.onToolActivity({ type: 'tool-end', callId: 'write-1' });
      }
      return workerResult(input, { output: '' });
    },
    cancel() { assert.fail('tool activity must not trip the silence watchdog'); },
  };
  const { store, workers } = fixture({ runner });
  t.after(() => { workers.dispose(); store.dispose(); });

  const worker = await workers.start({ agent: 'claude', prompt: 'Write the file', cwd: process.cwd() });

  assert.equal(calls.length, 2);
  assert.equal(worker.status, 'failed');
  assert.equal(worker.error, NO_REPORT_ERROR);
  assert.notEqual(worker.error, EMPTY_REPLY_ERROR);
  assert.match(worker.error, /ran tools/);
  assert.match(worker.error, /no final report/);
});

test('a silent worker turn is cancelled by the watchdog and settles failed with timedOut', async (t) => {
  const calls = [];
  const cancelled = [];
  const clock = fakeClock();
  let gate = null;
  const runner = {
    run(input) {
      calls.push(input);
      gate = Promise.withResolvers();
      return gate.promise;
    },
    cancel(id) {
      cancelled.push(id);
      gate?.resolve({ id, ok: true, output: 'late success', sessionId: 'late-session', cancelled: true, timedOut: false });
      return true;
    },
  };
  const { store, workers } = fixture({
    runner, clock: clock.now, silenceMs: 100, silenceCheckMs: 5,
  });
  t.after(() => { workers.dispose(); store.dispose(); });

  const worker = await workers.start({ agent: 'claude', prompt: 'Hang forever', cwd: process.cwd(), wait: false });
  const settling = workers.whenSettled(worker.id);
  clock.advance(101);
  await waitFor(() => cancelled.length === 1, { timeoutMs: 1_000, label: 'silence watchdog cancel' });

  const settled = await settling;
  assert.equal(calls.length, 1);
  assert.deepEqual(cancelled, [calls[0].id], 'the live run id is the one cancelled');
  assert.equal(settled.status, 'failed', 'the late ok:true result must not settle the worker idle');
  assert.equal(settled.timedOut, true);
  assert.equal(settled.runId, null);
  assert.equal(settled.lastOutput, '', 'the late success text is not recorded');
  assert.equal(settled.turns, 1);
  assert.equal(settled.error, silentWorkerError(100));
  assert.match(settled.error, /No output for/);

  // The watchdog interval is cleared with the settlement: further clock jumps
  // cannot cancel the same run a second time.
  clock.advance(10_000);
  await tick(30);
  assert.deepEqual(cancelled, [calls[0].id]);
});

test('a persisted empty-reply handoff resumes its recorded prompt on startup', async (t) => {
  const { store, workers, calls } = fixture();
  t.after(() => { workers.dispose(); store.dispose(); });
  const seeded = store.upsertWorker({
    id: 'worker-nudged',
    name: 'Nudged',
    agent: 'claude',
    model: 'default',
    cwd: process.cwd(),
    status: 'queued',
    sessionId: 'native-old',
    approval: 'ask',
    transcript: [
      { role: 'user', text: 'Original task', at: 1 },
      { role: 'assistant', text: '(no output)', at: 2 },
      { role: 'system', text: EMPTY_REPLY_PROMPT, at: 3 },
    ],
    turns: 0,
  });

  workers.resumePending();
  await waitFor(() => calls.length === 1, { timeoutMs: 1_000, label: 'recovered nudge turn' });
  assert.equal(calls[0].prompt, EMPTY_REPLY_PROMPT);
  assert.equal(calls[0].resumeSessionId, 'native-old');
  const settled = await workers.whenSettled(seeded.id);
  assert.equal(settled.status, 'idle');
  assert.equal(settled.turns, 1);
  assert.equal(settled.lastOutput, 'first answer');
});

test('a watchdog failure keeps failed/timedOut across a store reload', async (t) => {
  const clock = fakeClock();
  const cancelled = [];
  let gate = null;
  const runner = {
    run() {
      gate = Promise.withResolvers();
      return gate.promise;
    },
    cancel(id) {
      cancelled.push(id);
      gate?.resolve({ ok: true, sessionId: 'late-session', cancelled: true });
      return true;
    },
  };
  const { store, workers, detector } = fixture({
    runner, clock: clock.now, silenceMs: 60, silenceCheckMs: 5,
  });
  const worker = await workers.start({ agent: 'claude', prompt: 'Reload the failure', cwd: process.cwd(), wait: false });
  const settling = workers.whenSettled(worker.id);
  clock.advance(61);
  await waitFor(() => cancelled.length === 1, { timeoutMs: 1_000, label: 'silence watchdog cancel' });
  assert.equal((await settling).status, 'failed');

  // `normalizeWorkerRecord` now persists `timedOut`, so the field survives the
  // JSON round trip itself; `read()` also reconstructs it from the error note.
  const reopenedStore = createStore({ file: store.file });
  const persistedRow = reopenedStore.getWorker(worker.id);
  assert.equal(persistedRow.timedOut, true, 'timedOut is persisted, not only in-process');
  assert.equal(persistedRow.error, silentWorkerError(60));
  const reopened = createWorkers({ store: reopenedStore, detector, runner, now: () => 3000 });
  t.after(() => {
    reopened.dispose();
    reopenedStore.dispose();
    workers.dispose();
    store.dispose();
  });
  const row = reopened.read(worker.id);
  assert.equal(row.status, 'failed');
  assert.equal(row.timedOut, true);
  assert.equal(row.error, silentWorkerError(60));
});

test('an open approval is not silence, and the watchdog resumes after it answers', async (t) => {
  const calls = [];
  const cancelled = [];
  const clock = fakeClock();
  const approval = Promise.withResolvers();
  const runner = {
    run(input) {
      calls.push(input);
      return (async () => {
        assert.equal(await input.approve({ toolName: 'Bash', title: 'Bash', reason: 'Bash' }), true);
        return workerResult(input, { output: 'Approved and done' });
      })();
    },
    cancel(id) { cancelled.push(id); return true; },
  };
  const { store, workers } = fixture({
    runner,
    // `workerApproval` returns the host card callback, not the answer itself.
    approveWorker: () => async () => approval.promise,
    clock: clock.now,
    silenceMs: 50,
    silenceCheckMs: 5,
  });
  t.after(() => { workers.dispose(); store.dispose(); });

  const worker = await workers.start({
    agent: 'claude', prompt: 'Ask before writing', cwd: process.cwd(), leadSessionId: 'lead-1', wait: false,
  });
  await waitFor(() => calls.length === 1 && typeof calls[0].approve === 'function',
    { timeoutMs: 500, label: 'approval callback' });
  // Far past the silence budget while the user decides: no watchdog stop.
  clock.advance(10_000);
  await tick(30);
  assert.deepEqual(cancelled, []);

  approval.resolve(true);
  const settled = await workers.whenSettled(worker.id);
  assert.equal(settled.status, 'idle');
  assert.equal(settled.lastOutput, 'Approved and done');
  assert.equal(settled.timedOut, false);
  assert.deepEqual(cancelled, []);
});

test('a Codex worker waits on the lead card and revokes input across timeout, settlement and followup', async (t) => {
  const clock = fakeClock();
  const runs = [];
  const cards = [];
  const cancelled = [];
  const agent = { id: 'lead-1' };
  const base = { run() { assert.fail('the Codex worker must use the driver'); } };
  const runner = withDrivers(base, {
    trustedWorkerQuestions: ['codex'],
    drivers: { codex(options) {
      const activity = Promise.withResolvers();
      let sent = false;
      runs.push({ options, activity });
      return {
        events: { async next() {
          await activity.promise;
          if (!sent) {
            sent = true;
            return { done: false, value: { type: 'text', text: 'worker report' } };
          }
          return { done: true, value: { result: { ok: true, sessionId: 'native-codex' } } };
        } },
        cancel() { cancelled.push(options.id); },
      };
    } },
  });
  let engine;
  const { dir, store, workers, detector } = fixture({
    runner, clock: clock.now, silenceMs: 50, silenceCheckMs: 5,
    askWorkerQuestions: (sessionId, turn) => engine.workerQuestions(sessionId, turn),
  });
  engine = createEngine({ store, detector, runner, models: {}, sessionFile: '' });
  t.after(() => { workers.dispose(); engine.dispose(); store.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  const services = {
    agents: { get: (id) => id === agent.id ? agent : undefined },
    userQuestions: { ask(request) {
      const reply = Promise.withResolvers();
      cards.push({ request, reply });
      return reply.promise;
    } },
  };
  engine.attach({ get: (name) => services[name] });
  const form = [{ id: 'q', question: 'Private workspace context', options: [{ label: 'A' }] }];
  const answer = { answers: [{ id: 'q', selected: ['A'] }] };
  const start = (prompt) => workers.start({ agent: 'codex', prompt, cwd: process.cwd(), leadSessionId: agent.id, wait: false });
  const scopedWorker = (id) => workers.listForSession(agent.id).find((worker) => worker.id === id);
  const waitForUpdate = () => {
    const revision = store.getRevision();
    const pending = store.waitForRevision(revision, { signal: AbortSignal.timeout(2_000) });
    return async () => assert.notEqual(await pending, revision);
  };

  const waiting = await start('Ask, then go silent');
  assert.equal(runs[0].options.approve, undefined);
  const diskBeforeQuestion = fs.readFileSync(store.file, 'utf8');
  const opened = waitForUpdate();
  const response = runs[0].options.askQuestions(form);
  await opened();
  assert.equal(cards.length, 1);
  assert.equal(cards[0].request.agent, agent);
  assert.equal(workers.read(waiting.id).waitingForInput, true);
  assert.equal(scopedWorker(waiting.id).waitingForInput, true);
  assert.equal(store.getWorker(waiting.id).waitingForInput, undefined);
  assert.equal(JSON.stringify(scopedWorker(waiting.id)).includes(form[0].question), false);
  assert.deepEqual(workers.listForSession('other-lead'), []);
  assert.equal(fs.readFileSync(store.file, 'utf8'), diskBeforeQuestion);
  clock.advance(1_000);
  await tick(30);
  assert.deepEqual(cancelled, []);
  const answered = waitForUpdate();
  cards[0].reply.resolve(answer);
  await answered();
  assert.deepEqual(await response, { answers: { q: ['A'] } });
  assert.equal(scopedWorker(waiting.id).waitingForInput, undefined);
  assert.equal(fs.readFileSync(store.file, 'utf8'), diskBeforeQuestion);
  clock.advance(51);
  await waitFor(() => cancelled.length === 1);
  assert.equal((await workers.whenSettled(waiting.id)).timedOut, true);

  const ending = await start('Finish while a question is open');
  const olderAsk = runs[1].options.askQuestions;
  const olderAnswer = olderAsk(form);
  await waitFor(() => cards.length === 2);
  const settled = waitForUpdate();
  runs[1].activity.resolve();
  await settled();
  assert.equal((await workers.whenSettled(ending.id)).status, 'idle');
  assert.equal(scopedWorker(ending.id).waitingForInput, undefined);
  assert.equal(cards[1].request.signal.aborted, true);
  assert.deepEqual(await olderAnswer, { answers: {} });
  assert.deepEqual(await olderAsk(form), { answers: {} });

  await workers.followup({ id: ending.id, prompt: 'Ask in the new turn', wait: false });
  const newerAnswer = runs[2].options.askQuestions(form);
  cards[1].reply.resolve(answer);
  await waitFor(() => cards.length === 3);
  assert.equal(scopedWorker(ending.id).waitingForInput, true);
  const stopped = waitForUpdate();
  workers.cancel(ending.id);
  await stopped();
  assert.equal(cards[2].request.signal.aborted, true);
  assert.equal(scopedWorker(ending.id).waitingForInput, undefined);
  cards[2].reply.resolve(answer);
  assert.deepEqual(await newerAnswer, { answers: {} });
  assert.equal((await workers.whenSettled(ending.id)).status, 'cancelled');

  const disposing = await start('Dispose while a question is open');
  const disposedAnswer = runs[3].options.askQuestions(form);
  await waitFor(() => cards.length === 4);
  assert.equal(scopedWorker(disposing.id).waitingForInput, true);
  const diskBeforeDisposal = fs.readFileSync(store.file, 'utf8');
  const disposed = waitForUpdate();
  workers.dispose();
  const disposalRevision = store.getRevision();
  await disposed();
  assert.equal(cards[3].request.signal.aborted, true);
  assert.equal(scopedWorker(disposing.id).waitingForInput, undefined);
  cards[3].reply.resolve(answer);
  assert.deepEqual(await disposedAnswer, { answers: {} });
  workers.dispose();
  assert.equal(store.getRevision(), disposalRevision);
  assert.equal(fs.readFileSync(store.file, 'utf8'), diskBeforeDisposal);
});

test('a normal worker turn and followup are unaffected by the reliability guards', async (t) => {
  const calls = [];
  const runner = {
    async run(input) {
      calls.push(input);
      return workerResult(input, { output: calls.length === 1 ? 'First report' : 'Second report' });
    },
    cancel() { assert.fail('a reported turn must not be cancelled'); },
  };
  const { store, workers } = fixture({ runner });
  t.after(() => { workers.dispose(); store.dispose(); });
  const statuses = statusRecorder(store);

  const worker = await workers.start({ agent: 'claude', prompt: 'Do the work', cwd: process.cwd() });
  assert.equal(calls.length, 1);
  assert.equal(worker.status, 'idle');
  assert.equal(worker.turns, 1);
  assert.equal(worker.lastOutput, 'First report');
  assert.equal(worker.error, null);
  assert.equal(worker.timedOut, false);
  assert.equal(worker.nudged, false);
  assert.equal(calls[0].prompt, 'Do the work');

  const followed = await workers.followup({ id: worker.id, prompt: 'Continue the work' });
  assert.equal(calls.length, 2);
  assert.equal(followed.status, 'idle');
  assert.equal(followed.turns, 2);
  assert.equal(followed.lastOutput, 'Second report');
  // A followup already marks the row running before runTurn persists `running`.
  assert.deepEqual(statuses, ['running', 'idle', 'running', 'running', 'idle']);
});

/* -------------------------------------------------- orphan reconciliation */

test('reconcileOrphans fails only stale rows with no live turn and reports the result', async (t) => {
  const clock = fakeClock();
  const calls = [];
  const released = [];
  const results = [];
  const runner = {
    run(input) {
      calls.push(input);
      return new Promise(() => {});
    },
    cancel() { return true; },
  };
  const scopeRegistry = {
    reserve({ ownerId }) { return { ownerId }; },
    release(id) { released.push(id); return true; },
    blockedBy() { return null; },
  };
  const { store, workers } = fixture({
    runner,
    clock: clock.now,
    scopeRegistry,
    onWorkerResult: (worker, info) => results.push([worker.id, info.reason, worker.status]),
  });
  t.after(() => { workers.dispose(); store.dispose(); });

  const live = await workers.start({
    agent: 'claude', prompt: 'Hang forever', cwd: process.cwd(), wait: false, files: ['src/live.js'],
  });
  await waitFor(() => calls.length === 1, { timeoutMs: 1_000, label: 'live worker run' });

  store.upsertWorker({
    id: 'worker-orphan', name: 'Orphan', agent: 'claude', model: 'default', cwd: process.cwd(),
    status: 'running', runId: 'wrun-gone', updatedAt: 1000, files: ['src/a.js'], leadSessionId: 'lead-1',
  });
  store.upsertWorker({
    id: 'worker-fresh', name: 'Fresh', agent: 'claude', model: 'default', cwd: process.cwd(),
    status: 'running', runId: 'wrun-fresh', updatedAt: clock.now(),
  });
  store.upsertWorker({
    id: 'worker-idle', name: 'Idle', agent: 'claude', model: 'default', cwd: process.cwd(), status: 'idle',
  });

  const handled = workers.reconcileOrphans({ now: clock.now() });
  assert.deepEqual(handled, ['worker-orphan'], 'only the stale row without a live turn is settled');
  const orphan = store.getWorker('worker-orphan');
  assert.equal(orphan.status, 'failed');
  assert.equal(orphan.error, ORPHAN_RUN_ERROR);
  assert.equal(orphan.runId, null);
  assert.equal(orphan.timedOut, false);
  assert.equal(orphan.resultRevision, 1);
  assert.equal(orphan.updatedAt, clock.now());
  assert.equal(orphan.transcript.at(-1).text, ORPHAN_RUN_ERROR);
  assert.ok(released.includes('worker-orphan'), 'the advisory file lease is released');
  assert.deepEqual(results, [['worker-orphan', 'orphaned', 'failed']]);
  assert.equal(store.getWorker('worker-fresh').status, 'running', 'a fresh stamp is not stale');
  assert.equal(store.getWorker('worker-idle').status, 'idle');
  assert.equal(workers.read(live.id).status, 'running', 'a live turn is never reconciled');
  assert.deepEqual(workers.reconcileOrphans({ now: clock.now() }), [], 'the orphan is settled once');

  // The stale window is honoured explicitly, including a zero budget.
  store.updateWorker('worker-fresh', { status: 'running', runId: 'wrun-fresh', updatedAt: clock.now() - ORPHAN_RUN_MS - 1 });
  assert.deepEqual(workers.reconcileOrphans({ now: clock.now(), staleMs: ORPHAN_RUN_MS }), ['worker-fresh']);
  assert.equal(store.getWorker('worker-fresh').status, 'failed');
});

test('worker settlements and cancels advance resultRevision and notify the host once', async (t) => {
  const results = [];
  const { store, workers } = fixture({
    onWorkerResult: (worker, info) => results.push([worker.id, info.reason, worker.resultRevision, worker.status]),
  });
  t.after(() => { workers.dispose(); store.dispose(); });

  const worker = await workers.start({ agent: 'claude', prompt: 'Do the work', cwd: process.cwd() });
  assert.equal(worker.resultRevision, 1, 'a settled turn is one result');
  assert.deepEqual(results.at(-1).slice(1), ['idle', 1, 'idle']);

  const followed = await workers.followup({ id: worker.id, prompt: 'Continue' });
  assert.equal(followed.resultRevision, 2);
  assert.deepEqual(results.at(-1).slice(1), ['idle', 2, 'idle']);

  const cancelled = workers.cancel(worker.id);
  assert.equal(cancelled.resultRevision, 3, 'an explicit cancel is a result too');
  assert.deepEqual(results.at(-1).slice(1), ['cancelled', 3, 'cancelled']);
  workers.cancel(worker.id);
  assert.equal(store.getWorker(worker.id).resultRevision, 3, 'repeating a cancel is not a second result');
  assert.equal(results.filter(([id, reason]) => id === worker.id && reason === 'cancelled').length, 1);
});

test('resumeQueued relaunches specific requeued rows through the normal turn path', async (t) => {
  const { store, workers, calls } = fixture();
  t.after(() => { workers.dispose(); store.dispose(); });
  store.upsertWorker({
    id: 'worker-requeued', name: 'Requeued', agent: 'claude', model: 'default', cwd: process.cwd(),
    status: 'queued', leadSessionId: 'lead-1', queuedStart: { timeoutMs: 5_000 },
    transcript: [{ role: 'user', text: 'Retry the failed assignment', at: 1 }],
  });
  store.upsertWorker({
    id: 'worker-other', name: 'Other', agent: 'claude', model: 'default', cwd: process.cwd(),
    status: 'queued', leadSessionId: 'lead-1',
    transcript: [{ role: 'user', text: 'Do not start me', at: 1 }],
  });

  const started = workers.resumeQueued(['worker-requeued']);
  assert.deepEqual(started, ['worker-requeued']);
  const settled = await workers.whenSettled('worker-requeued');
  assert.equal(settled.status, 'idle');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].prompt, 'Retry the failed assignment');
  assert.deepEqual(workers.resumeQueued(['missing']), [], 'an unknown id starts nothing');
  assert.equal(store.getWorker('worker-other').status, 'queued', 'only the named rows are relaunched');
});

test('cold start holds inactive teams and explicit resume admits dependencies and slots in order', async (t) => {
  const first = Promise.withResolvers();
  const taskOf = ({ prompt }) => prompt.split('\n\n').at(-1);
  const { store, workers, calls } = fixture({
    runner: {
      run(input) {
        calls.push(input);
        if (taskOf(input) === 'A') return first.promise.then(() => workerResult(input));
        return workerResult(input);
      },
      cancel() { return true; },
    },
  });
  t.after(() => { first.resolve(); workers.dispose(); store.dispose(); });
  store.saveProfiles([{ ...defaultProfile(1000), maxParallel: 1 }], 'default');
  const teams = createTeamState({ store });
  const scope = 'lead:chain';
  teams.ensureTeam(scope, { sessionId: 'chain' });

  const seed = (id, leadSessionId, fields = {}) => store.upsertWorker({
    id, name: id, agent: 'claude', model: 'default', cwd: process.cwd(),
    status: 'queued', readOnly: true, approval: 'plan',
    ...(leadSessionId && { leadSessionId }),
    queuedStart: { timeoutMs: 5_000 },
    transcript: [{ role: 'user', text: id, at: 1 }],
    ...fields,
  });
  seed('B', 'chain', { dependsOn: ['A'] });
  seed('A', 'chain');
  seed('C', 'chain');
  for (const status of ['paused', 'failed', 'completed']) {
    const inactiveScope = `lead:${status}`;
    teams.ensureTeam(inactiveScope, { sessionId: status });
    teams.updateTeam(inactiveScope, { status });
    seed(status, status);
  }
  seed('ordinary', null);
  teams.recoverTeams();
  assert.equal(teams.getTeam(scope).status, 'interrupted');
  workers.resumePending();
  await workers.whenSettled('ordinary');
  assert.deepEqual(calls.map(taskOf), ['ordinary']);
  assert.deepEqual(workers.pumpQueued().started, []);

  teams.resumeTeam(scope);
  assert.deepEqual(workers.resumeQueued(['B', 'A', 'C']), ['A']);
  await waitFor(() => calls.length === 2, { timeoutMs: 1_000, label: 'first resumed worker' });
  assert.equal(store.getWorker('B').queueReason.kind, 'dependency');
  assert.equal(store.getWorker('C').queueReason.kind, 'slot');
  first.resolve();
  await workers.whenSettled('A');
  assert.deepEqual(workers.pumpQueued({ scope }).started, ['B']);
  await workers.whenSettled('B');
  assert.deepEqual(workers.pumpQueued({ scope }).started, ['C']);
  await workers.whenSettled('C');
  assert.deepEqual(calls.map(taskOf), ['ordinary', 'A', 'B', 'C']);
});

test('pump resolves dependencies outside its list window and fails genuinely missing IDs', async (t) => {
  const { store, workers, calls } = fixture();
  t.after(() => { workers.dispose(); store.dispose(); });
  store.upsertWorker({ id: 'outside', status: 'idle' });
  for (const [id, dependency] of [['ready', 'outside'], ['missing', 'evicted']]) {
    store.upsertWorker({
      id, agent: 'claude', cwd: process.cwd(), status: 'queued', dependsOn: [dependency],
      queuedStart: { timeoutMs: 5_000 }, transcript: [{ role: 'user', text: id, at: 1 }],
    });
  }
  const list = store.listWorkers;
  store.listWorkers = (limit) => list(limit).filter((row) => row.id !== 'outside');
  const report = workers.pumpQueued();
  assert.deepEqual(report.started, ['ready']);
  assert.deepEqual(report.failed, [{ id: 'missing', error: 'dependency "evicted" is missing' }]);
  assert.equal(store.getWorker('missing').status, 'failed');
  assert.deepEqual(workers.pumpQueued().failed, []);
  await workers.whenSettled('ready');
  assert.deepEqual(calls.map(({ prompt }) => prompt), ['ready']);
});

test('resumeQueued waits out a stopping turn instead of losing the requeue', async (t) => {
  const calls = [];
  let gate = null;
  const runner = {
    run(input) {
      calls.push(input);
      if (calls.length === 1) {
        gate = Promise.withResolvers();
        return gate.promise;
      }
      return workerResult(input, { output: 'recovered' });
    },
    cancel(id) {
      gate?.resolve({ id, ok: false, cancelled: true, error: 'cancelled' });
      return true;
    },
  };
  const { store, workers } = fixture({ runner });
  t.after(() => { workers.dispose(); store.dispose(); });

  const worker = await workers.start({ agent: 'claude', prompt: 'First attempt', cwd: process.cwd(), wait: false });
  await waitFor(() => calls.length === 1, { timeoutMs: 1_000, label: 'first run' });
  workers.cancel(worker.id, { abandon: false });
  // The team resume requeues the row while the aborted turn is still stopping.
  store.updateWorker(worker.id, { status: 'queued', queuedStart: { timeoutMs: 5_000 } });
  assert.deepEqual(workers.resumeQueued([worker.id]), [worker.id], 'the intent is accepted while the turn stops');

  await waitFor(() => calls.length === 2, { timeoutMs: 2_000, label: 'relaunch after the stop' });
  const settled = await workers.whenSettled(worker.id);
  assert.equal(settled.status, 'idle', 'the late cancelled settlement did not overwrite the requeue');
  assert.equal(settled.lastOutput, 'recovered');
  assert.equal(settled.resultRevision, 3, 'the cancel, its late settlement and the retry are three results');
  assert.equal(calls[1].prompt, 'First attempt');
});

test('cancel then a team resume keeps the timeout team-control reads', async (t) => {
  const { store, workers } = fixture();
  t.after(() => { workers.dispose(); store.dispose(); });
  const teamState = createTeamState({ store });

  for (const seconds of [60, 180]) {
    const leadId = `lead-timeout-${seconds}`;
    const scope = `team:default/lead:${leadId}`;
    teamState.ensureTeam(scope, { sessionId: leadId });
    const worker = workers.createQueued({
      key: `timeout-${seconds}`,
      name: `Timeout ${seconds}`,
      agent: 'claude',
      prompt: 'Do the long task',
      cwd: process.cwd(),
      leadSessionId: leadId,
      teamProfileId: 'default',
      timeoutSeconds: seconds,
    });
    assert.equal(worker.lastTimeoutMs, seconds * 1000, 'the queued row stores its real bound');

    const cancelled = workers.cancel(worker.id, { reason: 'stop before launch', abandon: false });
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.queuedStart, undefined, 'cancel still clears queuedStart');
    assert.equal(cancelled.lastTimeoutMs, seconds * 1000, 'the bound outlives the settlement');

    assert.equal(teamState.resumeTeam(scope).status, 'running');
    const row = store.getWorker(worker.id);
    assert.equal(row.status, 'queued');
    assert.equal(row.attempt, worker.attempt, 'a cancel still does not consume an attempt');
    // Exactly the value tools/e2e/team-control.mjs compares after resume.
    assert.equal(workers.read(worker.id).queuedStart.timeoutMs, seconds * 1000);
    assert.equal(row.queuedStart.timeoutMs, seconds * 1000);
    assert.equal(row.queuedStart.needsOriginalArgs, false);
    workers.cancel(worker.id);
  }
});

test('a real turn records its bounded timeout and a settlement keeps it', async (t) => {
  const { store, workers } = fixture();
  t.after(() => { workers.dispose(); store.dispose(); });

  const worker = await workers.start({
    agent: 'claude', prompt: 'Bound the turn', cwd: process.cwd(), timeoutSeconds: 180,
  });
  assert.equal(worker.status, 'idle');
  assert.equal(store.getWorker(worker.id).lastTimeoutMs, 180_000);
  assert.equal(workers.cancel(worker.id).lastTimeoutMs, 180_000);

  // The launcher clamps an oversized request at the same upper bound the
  // requeue reader enforces.
  const oversized = await workers.start({
    agent: 'claude', prompt: 'Clamp the turn', cwd: process.cwd(), timeoutSeconds: 99_999,
  });
  assert.equal(store.getWorker(oversized.id).lastTimeoutMs, MAX_TIMEOUT_MS);
  workers.cancel(oversized.id);

  // A row with no timeout history still falls back to the default on requeue.
  store.upsertWorker({
    id: 'worker-legacy-timeout', name: 'Legacy', agent: 'claude', model: 'default', cwd: process.cwd(),
    status: 'cancelled', leadSessionId: 'lead-legacy', teamProfileId: 'default',
    transcript: [{ role: 'user', text: 'Legacy task', at: 1 }],
  });
  const teamState = createTeamState({ store });
  teamState.ensureTeam('team:default/lead:lead-legacy', { sessionId: 'lead-legacy' });
  teamState.resumeTeam('team:default/lead:lead-legacy');
  assert.equal(store.getWorker('worker-legacy-timeout').queuedStart.timeoutMs, DEFAULT_TIMEOUT_MS);
  assert.equal(store.getWorker('worker-legacy-timeout').lastTimeoutMs, DEFAULT_TIMEOUT_MS);
});

/* ----------------------------------------- P13: sub-tool plumbing (argv/MCP) */

test('extraArgs is bounded and refused with a short error', async () => {
  const { workers, calls, store } = fixture();
  const refuse = async (extraArgs, pattern) => {
    await assert.rejects(workers.start({ agent: 'claude', prompt: 'x', cwd: process.cwd(), extraArgs }), pattern);
  };
  await refuse('--add-dir', /extraArgs must be an array of strings/);
  await refuse(['--add-dir', 42], /extraArgs must be an array of strings/);
  await refuse(Array.from({ length: 33 }, () => '-a'), /at most 32 entries/);
  await refuse(['a'.repeat(2001)], /at most 2000 characters/);
  await refuse(['--a\n--b'], /NUL or newline/);
  await refuse(['a\rb'], /NUL or newline/);
  await refuse(['a\u0000b'], /NUL or newline/);
  // A refused call never starts a process and never persists a half worker.
  assert.equal(calls.length, 0);
  assert.equal(workers.list(10).length, 0);
  assert.equal(store.listWorkers(10).length, 0);
  // The bounds themselves are inclusive: 32 short entries are accepted.
  const worker = await workers.start({
    agent: 'claude',
    prompt: 'bounded',
    cwd: process.cwd(),
    extraArgs: Array.from({ length: 32 }, (_, index) => `--flag-${index}`),
  });
  assert.equal(calls[0].extraArgs.length, 32);
  assert.equal(worker.status, 'idle');
});

test('extraArgs passes through for claude and codex, and only those', async () => {
  const { workers, calls } = fixture();
  await workers.start({ agent: 'claude', prompt: 'first', cwd: process.cwd(), extraArgs: ['--add-dir', 'C:\\work'] });
  assert.deepEqual(calls[0].extraArgs, ['--add-dir', 'C:\\work']);

  await workers.start({ agent: 'codex', prompt: 'second', cwd: process.cwd(), extraArgs: ['-c', 'model_reasoning_effort="low"'] });
  assert.deepEqual(calls[1].extraArgs, ['-c', 'model_reasoning_effort="low"']);

  // The documented support list, not an implicit "every adapter".
  assert.deepEqual([...EXTRA_ARG_ADAPTERS], ['claude', 'codex']);
  for (const agent of ['opencode', 'pi', 'zcode', 'dsh', 'grok']) {
    assert.equal(acceptsExtraArgs({ adapter: agent }), false, `${agent} must not claim extraArgs support`);
  }
});

test('an adapter with no place for extra args ignores them with no argv change', async () => {
  const { workers, calls } = fixture();
  const worker = await workers.start({
    agent: 'opencode',
    prompt: 'do it',
    cwd: process.cwd(),
    extraArgs: ['--add-dir', 'C:\\work'],
  });
  assert.equal(worker.status, 'idle');
  // opencode's argv ends with the positional prompt, so nothing may be appended:
  // the runner is not even handed the option, and argv stays byte-identical.
  assert.equal('extraArgs' in calls[0], false);
  const entry = { ...getAgent('opencode'), command: 'opencode' };
  assert.deepEqual(buildInvocation(entry, { prompt: 'do it' }).args, ['run', '--format', 'json', 'do it']);
  assert.equal(buildInvocation(entry, { prompt: 'do it' }).args.includes('--add-dir'), false);
});

test('mcp normalizes to a path or a sanitized server definition and never throws', () => {
  assert.equal(normalizeMcp(undefined), null);
  assert.equal(normalizeMcp(null), null);
  assert.equal(normalizeMcp(42), null);
  assert.equal(normalizeMcp([]), null);
  assert.equal(normalizeMcp({}), null);
  assert.equal(normalizeMcp('   '), null);
  assert.equal(normalizeMcp('a\nb'), null);
  assert.deepEqual(normalizeMcp('C:\\cfg\\mcp.json'), { configPath: 'C:\\cfg\\mcp.json' });
  assert.deepEqual(normalizeMcp({ configPath: ' a.json ' }), { configPath: 'a.json' });
  assert.equal(normalizeMcp({ config: { mcpServers: {} } }), null);
  assert.equal(normalizeMcp({ config: { mcpServers: { 'bad name!': { command: 'node' } } } }), null);
  assert.equal(normalizeMcp({ config: { mcpServers: { 'agent-hub': { args: ['x'] } } } }), null);

  // The same JSON shape architect.js writes for Claude; `env` is where a token
  // lives, so it is dropped instead of being stored.
  const fromArchitect = normalizeMcp({
    mcpServers: {
      'agent-hub': {
        command: 'node.exe',
        args: ['bridge.mjs'],
        env: { DSH_AGENT_HUB_MCP_FILE: 'C:\\state.mcp.json', DSH_AGENT_HUB_MCP_TOKEN: 'sk-live-secret' },
      },
    },
    allowedTools: ['mcp__agent-hub__agent_hub_workers'],
  });
  assert.deepEqual(fromArchitect, {
    config: {
      mcpServers: { 'agent-hub': { command: 'node.exe', args: ['bridge.mjs'] } },
      allowedTools: ['mcp__agent-hub__agent_hub_workers'],
    },
  });
  assert.equal(JSON.stringify(fromArchitect).includes('sk-live-secret'), false);
});

test('mcpArgs reproduces the claude flag pair architect.js writes', () => {
  assert.deepEqual(mcpArgs(null), []);
  assert.deepEqual(mcpArgs({ configPath: 'C:\\mcp.json' }), ['--mcp-config', 'C:\\mcp.json', '--strict-mcp-config']);
  const inline = mcpArgs({ config: { mcpServers: { s: { command: 'node', args: [] } } } });
  assert.equal(inline[0], '--mcp-config');
  assert.deepEqual(JSON.parse(inline[1]), { mcpServers: { s: { command: 'node', args: [] } } });
  assert.equal(inline[2], '--strict-mcp-config');
  assert.deepEqual(
    mcpArgs({ config: { mcpServers: { s: { command: 'node' } }, allowedTools: ['mcp__s__t'] } }).slice(3),
    ['--allowedTools', 'mcp__s__t'],
  );
  // The allowlist survives being materialized to a path.
  assert.deepEqual(
    mcpArgs({ configPath: 'C:\mcp.json', allowedTools: ['mcp__s__t'] }).slice(3),
    ['--allowedTools', 'mcp__s__t'],
  );
  assert.equal(acceptsMcpConfig({ adapter: 'claude' }), true);
  // codex's verified form in this plugin carries no MCP flag: record only.
  for (const agent of ['codex', 'opencode', 'pi', 'zcode', 'dsh', 'grok']) {
    assert.equal(acceptsMcpConfig({ adapter: agent }), false, `${agent} must not claim MCP argv support`);
  }
});

test('mcp is stored as a config path, reused on followup and never leaks a secret', async () => {
  const { workers, calls, dir } = fixture();
  const secret = 'sk-live-secret-worker-token';
  const worker = await workers.start({
    agent: 'claude',
    prompt: 'dispatch your own children',
    cwd: process.cwd(),
    mcp: {
      config: {
        mcpServers: {
          'agent-hub': {
            command: process.execPath,
            args: ['bin/agent-hub-mcp.mjs'],
            env: { DSH_AGENT_HUB_MCP_TOKEN: secret },
          },
        },
        allowedTools: ['mcp__agent-hub__agent_hub_workers'],
      },
    },
  });

  const argv = calls[0].extraArgs;
  assert.equal(argv[0], '--mcp-config');
  assert.equal(argv[2], '--strict-mcp-config');
  assert.deepEqual(argv.slice(3), ['--allowedTools', 'mcp__agent-hub__agent_hub_workers']);
  const configPath = argv[1];
  assert.equal(path.isAbsolute(configPath), true);
  // Materialized beside state.json, so the record only holds a path.
  assert.equal(path.dirname(configPath), dir);
  assert.equal(JSON.stringify(argv).includes(secret), false);

  const written = fs.readFileSync(configPath, 'utf8');
  assert.deepEqual(JSON.parse(written).mcpServers['agent-hub'], { command: process.execPath, args: ['bin/agent-hub-mcp.mjs'] });
  assert.equal(written.includes(secret), false);

  // The record keeps `mcp` (path + allowlist, never env) and read()/list()/
  // start() all expose it.
  const stored = { configPath, allowedTools: ['mcp__agent-hub__agent_hub_workers'] };
  assert.deepEqual(worker.mcp, stored);
  assert.deepEqual(workers.read(worker.id).mcp, stored);
  assert.deepEqual(workers.list(10)[0].mcp, stored);
  for (const record of [worker, workers.read(worker.id), ...workers.list(10)]) {
    assert.equal(JSON.stringify(record).includes(secret), false);
  }

  // A followup reuses the stored config without being handed it again.
  const followed = await workers.followup({ id: worker.id, prompt: 'second turn' });
  assert.deepEqual(calls[1].extraArgs, argv);
  assert.deepEqual(followed.mcp, stored);

  // An explicit path is stored verbatim and never rewritten.
  const given = { configPath: path.join(dir, 'given.json') };
  const second = await workers.start({ agent: 'claude', prompt: 'explicit', cwd: process.cwd(), mcp: given });
  assert.deepEqual(second.mcp, given);
  assert.deepEqual(calls[2].extraArgs, ['--mcp-config', given.configPath, '--strict-mcp-config']);
});

test('a codex worker records mcp but forwards no flag', async () => {
  const { workers, calls } = fixture();
  const worker = await workers.start({
    agent: 'codex',
    prompt: 'no mcp flag here',
    cwd: process.cwd(),
    mcp: { configPath: 'C:\\mcp.json' },
  });
  assert.equal('extraArgs' in calls[0], false);
  assert.deepEqual(workers.read(worker.id).mcp, { configPath: 'C:\\mcp.json' });
});

test('a legacy worker record without mcp/extraArgs loads and runs byte-identically', async () => {
  const { workers, store, calls } = fixture();
  const legacy = store.upsertWorker({
    id: 'worker-legacy',
    name: 'Legacy',
    agent: 'claude',
    model: 'default',
    cwd: process.cwd(),
    status: 'idle',
    sessionId: 'native-old',
    approval: 'ask',
    transcript: [{ role: 'user', text: 'old task', at: 1 }],
    turns: 1,
  });
  const read = workers.read(legacy.id);
  assert.equal('mcp' in read, false);
  assert.equal(read.sessionId, 'native-old');

  await workers.followup({ id: legacy.id, prompt: 'continue' });
  // No extra argv at all: the invocation is the pre-P13 one.
  assert.equal('extraArgs' in calls[0], false);
  const entry = { ...getAgent('claude'), command: 'claude' };
  assert.deepEqual(
    buildInvocation(entry, {
      prompt: 'continue',
      model: 'default',
      cwd: process.cwd(),
      approval: 'ask',
      resumeSessionId: 'native-old',
    }).args,
    ['-p', '--output-format', 'stream-json', '--verbose', '--resume', 'native-old', '--permission-mode', 'manual'],
  );

  // The same holds for a start that passes none of the new options.
  await workers.start({ agent: 'claude', prompt: 'plain', cwd: process.cwd() });
  assert.equal('extraArgs' in calls[1], false);
  assert.equal('mcp' in workers.read(legacy.id), false);
});

test('worker reports pre-write batches over its scoped bridge and captures independent native file edits', async t => {
  const { createTurnChanges } = await import('../src/turn-changes.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-worker-capture-'));
  const changes = createTurnChanges({ directory: dir });
  t.after(async () => { await changes.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const cwd = path.join(dir, 'project');
  fs.mkdirSync(cwd);
  const write = (file, value) => fs.writeFileSync(path.join(cwd, file), value);
  write('before.txt', 'before\n');
  const { workers } = fixture({
    turnChanges: changes,
    openHostTools: (_entry, worker, _record, _runId, tracking) => openTurnMcp({
      mcp: { tools: new Map() }, cwd: worker.cwd, sandbox: 'workspace-write', dynamic: true, tracking,
    }),
    runner: { async run(input) {
      const report = (args, callId) => input.mcpServer.call({ tool: 'pandacode_track_files', arguments: args, callId });
      const { captureId } = await report({ action: 'begin', paths: ['before.txt'] }, 'first');
      await input.onToolActivity({ type: 'tool-start', callId: 'covered', name: 'Write', input: { file_path: 'before.txt' } });
      write('before.txt', 'after\n');
      await input.onToolActivity({ type: 'tool-end', callId: 'covered' });
      await report({ action: 'complete', paths: ['before.txt'], captureId }, 'second');
      await input.onToolActivity({ type: 'tool-start', callId: 'native', name: 'Edit', input: {
        type: 'fileChange', changes: [{ path: 'native.txt', kind: { type: 'add' } }],
      } });
      write('native.txt', 'native\n');
      write('unreported.txt', 'unrelated\n');
      await input.onToolActivity({ type: 'tool-end', callId: 'native' });
      return { ok: true, output: 'done', sessionId: 'native-id' };
    } },
  });
  const worker = await workers.start({ agent: 'codex', cwd, prompt: 'edit files', approval: 'auto', leadSessionId: 'lead' });
  assert.equal(worker.status, 'idle', worker.lastOutput);
  const [summary] = await changes.list({ sessionId: worker.id });
  assert.equal(summary.concurrent, false);
  assert.deepEqual(summary.files.map(file => file.path).sort(), ['before.txt', 'native.txt']);
  const diff = await changes.detail({ sessionId: worker.id, id: summary.id, path: 'before.txt' });
  assert.match(diff.patch, /-before/);
  assert.match(diff.patch, /\+after/);
});
