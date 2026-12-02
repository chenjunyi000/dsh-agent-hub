import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  createTeamPump,
  PENDING_TURN_TTL_MS,
  resumeArchitectRun,
  TEAM_PUMP_COOLDOWN_MS,
  TEAM_PUMP_INTERVAL_MS,
} from '../src/team-pump.js';

const SCOPE = 'team:demo/architect:architect:0123456789abcdef';

function defaultTeam(scope, overrides = {}) {
  return {
    scope,
    sessionId: 'arch-session',
    objective: 'ship it',
    status: 'waiting',
    generation: 1,
    dispatchRevision: 2,
    reviewedRevision: 0,
    pendingTurn: null,
    stalledWakes: 0,
    workers: [
      { id: 'work-a', status: 'idle' },
      { id: 'work-b', status: 'cancelled' },
      { id: 'work-c', status: 'failed' },
    ],
    ...overrides,
  };
}

function fakeTimer() {
  const state = { handler: null, intervalMs: null, cleared: 0, timeout: null };
  return {
    setInterval(callback, ms) {
      state.handler = callback;
      state.intervalMs = ms;
      const timeout = { unrefed: false, unref() { this.unrefed = true; return this; } };
      state.timeout = timeout;
      return timeout;
    },
    clearInterval(handle) {
      state.cleared += 1;
      if (state.timeout === handle) {
        state.handler = null;
        state.timeout = null;
      }
    },
    get handler() { return state.handler; },
    get intervalMs() { return state.intervalMs; },
    get cleared() { return state.cleared; },
    get timeout() { return state.timeout; },
    get armed() { return state.handler !== null; },
  };
}

/**
 * A store/team-state double: snapshots live in one Map, the store exposes them
 * through `teams` (the same section `createTeamState` writes) and keeps the
 * architect runs the pump selects `previousRun` from.
 */
function makeHarness(options = {}) {
  const scope = options.scope ?? SCOPE;
  const seed = options.teams ?? [[scope, defaultTeam(scope, options.team)]];
  const teams = new Map(seed.map(([key, value]) => [key, {
    config: {},
    ...value,
    scope: key,
  }]));
  const updates = [];
  const runs = options.runs ? [...options.runs] : [];
  const calls = [];
  const liveWorkers = options.liveWorkers ? [...options.liveWorkers] : [];
  const running = new Set(options.running ?? []);
  const reviews = new Set(options.reviews ?? []);
  const teamState = {
    getTeam(key) {
      return teams.get(key) ?? null;
    },
    updateTeam(key, patch) {
      const current = teams.get(key);
      if (!current) return null;
      const next = { ...current, ...patch, scope: key };
      teams.set(key, next);
      updates.push({ scope: key, patch: { ...patch }, before: current, after: next });
      return next;
    },
  };
  let startImpl = async () => ({ ok: true, output: 'reviewed' });
  const architect = {
    calls,
    running,
    reviews,
    isRunning(key) { return running.has(key); },
    activeScopes() { return [...running]; },
    hasPendingReview(key) { return reviews.has(key); },
    async start(launch, previous) {
      calls.push({ launch, previous });
      return startImpl(launch, previous, calls);
    },
  };
  const store = {
    getSection(section) {
      if (section === 'teams') return Object.fromEntries(teams);
      return undefined;
    },
    listWorkers(limit = 60) {
      return liveWorkers.slice(-Math.max(1, Number(limit) || 60)).reverse();
    },
    recordArchitectRun(run) { runs.push({ ...run }); },
    listArchitectRuns() { return runs.slice(); },
  };
  const timer = fakeTimer();
  let clock = 1_000_000;
  const pump = createTeamPump({
    architect,
    teamState,
    store,
    timer,
    now: () => clock,
    intervalMs: options.intervalMs ?? TEAM_PUMP_INTERVAL_MS,
    cooldownMs: options.cooldownMs ?? TEAM_PUMP_COOLDOWN_MS,
    ...(typeof options.isCrossTeamBlocked === 'function'
      ? { isCrossTeamBlocked: options.isCrossTeamBlocked }
      : {}),
    ...(typeof options.reconcileOrphans === 'function'
      ? { reconcileOrphans: options.reconcileOrphans }
      : {}),
    ...(typeof options.pumpQueued === 'function'
      ? { pumpQueued: options.pumpQueued }
      : {}),
  });
  return {
    pump,
    architect,
    teamState,
    store,
    timer,
    teams,
    updates,
    runs,
    calls,
    scope,
    advance(ms) { clock += ms; },
    setStart(fn) { startImpl = fn; },
    teamNow() { return teams.get(scope); },
  };
}

/**
 * A team whose durable queue would visibly start. The injected drain flips the
 * queued row to `running`, exactly as `workers.pumpQueued` does after a real
 * launch, so the row itself is the assertion surface for the pump's gate.
 */
function drainHarness(status) {
  const queued = { id: 'worker-queued', status: 'queued' };
  const drained = [];
  const harness = makeHarness({
    team: { status, workers: [queued, { id: 'work-a', status: 'idle' }] },
    pumpQueued: ({ scope }) => {
      drained.push(scope);
      queued.status = 'running';
      return { started: [queued.id], queued: [], failed: [], reasons: {} };
    },
  });
  return {
    harness,
    drained,
    queuedStatus: () => (harness.teamNow()?.workers ?? [])
      .find((worker) => worker.id === queued.id)?.status ?? null,
  };
}

test('settled workers wake the waiting architect once through the shared resume path', async () => {
  const harness = makeHarness({
    runs: [{
      id: 'run-1', goal: 'ship it', sessionId: 'arch-session', agent: 'codex',
      model: 'gpt', cwd: 'C:\\work', paused: true,
    }],
  });
  let reservedDuringRun = null;
  harness.setStart(async () => {
    reservedDuringRun = harness.teamNow().pendingTurn;
    return { ok: true, output: 'reviewed' };
  });

  const first = await harness.pump.tick();
  assert.deepEqual(first.started, [harness.scope]);
  assert.equal(harness.calls.length, 1);
  assert.equal(harness.calls[0].launch.goal, 'ship it');
  assert.equal(harness.calls[0].launch.force, true);
  assert.equal(harness.calls[0].launch.agent, 'codex');
  assert.equal(harness.calls[0].previous?.id, 'run-1');

  // The scheduler's reservation is persisted before the launch.
  assert.equal(reservedDuringRun.reserved, true);
  assert.equal(reservedDuringRun.kind, 'review');
  assert.match(reservedDuringRun.prompt, /ship it/);
  assert.match(reservedDuringRun.prompt, /untrusted data/);

  // Success consumes it, records the review turn, and advances the watermark.
  const after = harness.teamNow();
  assert.equal(after.pendingTurn, null);
  assert.equal(after.lastTurnKind, 'review');
  assert.equal(after.reviewedRevision, 2);
  assert.equal(after.stalledWakes, 1);
  assert.equal(harness.runs.at(-1).goal, 'ship it');
  assert.equal(harness.pump.lastWakeError(harness.scope), null);

  // Inside the wake cooldown the same snapshot is not re-entered.
  const second = await harness.pump.tick();
  assert.deepEqual(second.started, []);
  assert.equal(harness.calls.length, 1);
});

test('automatic review keeps the missing-history team bound to its own native session', async () => {
  const scope = 'team:demo/architect:architect:' + 'a'.repeat(64);
  const otherScope = 'team:demo/architect:architect:' + 'b'.repeat(64);
  const foreign = {
    id: 'other-run', goal: 'ship it', sessionId: 'other-session', profileId: 'demo',
    agent: 'codex', model: 'gpt', cwd: process.cwd(),
  };
  const harness = makeHarness({
    teams: [[scope, defaultTeam(scope)], [otherScope, defaultTeam(otherScope, { sessionId: foreign.sessionId })]],
    runs: [foreign],
  });

  const outcome = await harness.pump.tick();
  assert.deepEqual(new Set(outcome.started), new Set([scope, otherScope]));
  const own = harness.calls.find(({ previous }) => previous?.sessionId === 'arch-session');
  assert.deepEqual(own?.previous, { goal: 'ship it', sessionId: 'arch-session', profileId: 'demo' });
  assert.equal(own.launch.cwd, undefined);
  assert.equal(own.launch.expectedTeamScope, scope);
  const other = harness.calls.find(({ previous }) => previous?.sessionId === foreign.sessionId);
  assert.equal(other?.previous, foreign);
  assert.equal(other.launch.expectedTeamScope, otherScope);
});

test('a native scope conflict leaves the automatic review due for retry', async () => {
  const scope = 'architect:architect:' + 'a'.repeat(64);
  const harness = makeHarness({ scope });
  const conflict = Object.assign(new Error('The architect workspace does not match the expected team scope.'), {
    code: 'AGENT_HUB_CONFLICT',
  });
  harness.setStart(async () => { throw conflict; });

  const outcome = await harness.pump.tick();
  assert.deepEqual(outcome.started, []);
  assert.deepEqual(outcome.skipped.find((row) => row.scope === scope), { scope, skipped: 'failed', error: conflict.message });
  assert.equal(harness.calls[0].launch.expectedTeamScope, scope);
  assert.equal(harness.pump.lastWakeError(scope), conflict.message);
  assert.equal(harness.teamNow().pendingTurn, null);
  assert.equal(harness.teamNow().reviewedRevision, 0);
  assert.deepEqual(harness.runs, []);
});

test('automatic review rejects saved runs that conflict with the team profile', async () => {
  const harness = makeHarness({
    runs: [{ id: 'wrong-profile', sessionId: 'arch-session', goal: 'ship it', profileId: 'other' }],
    reviews: [SCOPE],
  });
  const outcome = await harness.pump.tick();
  assert.equal(outcome.skipped.find(({ scope }) => scope === SCOPE)?.skipped, 'no-architect-run');
  assert.deepEqual(harness.calls, []);
  assert.equal(harness.teamNow().reviewedRevision, 0);
  assert.equal(harness.teamNow().pendingTurn, null);
});

test('sessionless snapshots only recover a saved run tied to their scoped review', async () => {
  const own = { id: 'own-run', goal: 'ship it', sessionId: 'own-session', profileId: 'demo' };
  const foreign = { ...own, id: 'other-run', sessionId: 'other-session' };
  const harness = makeHarness({ team: { sessionId: null }, runs: [foreign, own] });
  const first = await harness.pump.tick();
  assert.equal(first.skipped.find(({ scope }) => scope === SCOPE)?.skipped, 'no-architect-run');
  assert.deepEqual(harness.calls, []);

  harness.architect.hasPendingReview = (scope, sessionId) => scope === SCOPE && sessionId === own.sessionId;
  const second = await harness.pump.tick();
  assert.deepEqual(second.started, [SCOPE]);
  assert.equal(harness.calls[0].previous, own);
});

test('automatic review refuses an ambiguous native id recorded in two workspaces', async () => {
  const run = { goal: 'ship it', sessionId: 'arch-session', profileId: 'demo' };
  const harness = makeHarness({ runs: [
    { ...run, id: 'project-a-run', cwd: path.join(process.cwd(), 'project-a') },
    { ...run, id: 'project-b-run', cwd: path.join(process.cwd(), 'project-b') },
  ] });

  const outcome = await harness.pump.tick();
  assert.equal(outcome.skipped.find(({ scope }) => scope === SCOPE)?.skipped, 'no-architect-run');
  assert.deepEqual(harness.calls, []);
});

test('live workers block the wake and launches stay with the dispatch path', async () => {
  for (const status of ['running', 'waiting']) {
    const harness = makeHarness({
      team: { workers: [{ id: 'live', status }, { id: 'done', status: 'idle' }] },
    });
    const outcome = await harness.pump.tick();
    assert.equal(harness.calls.length, 0, `${status} must not wake`);
    assert.equal(outcome.skipped.find((row) => row.scope === harness.scope)?.skipped, 'workers-live');
  }
  for (const status of ['queued', 'parked']) {
    const harness = makeHarness({
      team: { workers: [{ id: 'pending', status }, { id: 'done', status: 'idle' }] },
    });
    const outcome = await harness.pump.tick();
    assert.equal(harness.calls.length, 0, `${status} is started by the dispatch path, not the pump`);
    assert.equal(outcome.skipped.find((row) => row.scope === harness.scope)?.skipped, 'launch');
  }
  const abandonedLive = makeHarness({
    team: { workers: [{ id: 'live', status: 'running', abandoned: true }] },
  });
  await abandonedLive.pump.tick();
  assert.equal(abandonedLive.calls.length, 0, 'an abandoned row still running is not settled');
  const settled = makeHarness({
    team: { workers: [{ id: 'a', status: 'idle' }, { id: 'b', status: 'cancelled' }, { id: 'c', status: 'failed' }] },
  });
  await settled.pump.tick();
  assert.equal(settled.calls.length, 1);
});

test('an interrupted or unknown worker becomes a failed review, not a silent skip', async () => {
  for (const status of ['interrupted', 'unknown']) {
    const harness = makeHarness({ team: { workers: [{ id: 'dead', status }] } });
    const outcome = await harness.pump.tick();
    assert.deepEqual(outcome.started, [harness.scope], `${status} needs a lead review`);
    assert.equal(harness.calls.length, 1);
    assert.equal(harness.teamNow().lastTurnKind, 'review');
  }
});

test('nextAction lead actions wake once with the matching turn kind and prompt', async () => {
  const cases = [
    { name: 'review', team: {}, prompt: /Review the settled workers/ },
    {
      name: 'failed',
      team: {
        workers: [
          { id: 'work-a', status: 'running', sessionId: 'worker-session' },
          { id: 'work-b', status: 'failed', resultRevision: 2 },
        ],
      },
      prompt: /failed work/,
    },
    {
      name: 'continue',
      team: {
        reviewedRevision: 2,
        lastTurnKind: 'review',
        continuedRevision: null,
      },
      prompt: /Continue the team's work/,
    },
  ];
  for (const entry of cases) {
    const harness = makeHarness({ team: entry.team });
    let reserved = null;
    harness.setStart(async () => {
      reserved = harness.teamNow().pendingTurn;
      return { ok: true, output: 'done' };
    });
    const outcome = await harness.pump.tick();
    assert.deepEqual(outcome.started, [harness.scope], entry.name);
    assert.equal(harness.calls.length, 1, entry.name);
    assert.equal(reserved.kind, entry.name, entry.name);
    assert.match(reserved.prompt, entry.prompt, entry.name);
    assert.equal(harness.teamNow().lastTurnKind, entry.name, entry.name);
  }
});

test('a coordination lead action wakes with the update kind and moves its watermark', async () => {
  const harness = makeHarness({
    team: {
      workers: [{ id: 'work-a', status: 'running', sessionId: 'worker-session' }],
      coordinationRevision: 3,
      reviewedCoordinationRevision: 2,
      lastWakeAt: 0,
    },
  });
  let reserved = null;
  harness.setStart(async () => {
    reserved = harness.teamNow().pendingTurn;
    return { ok: true, output: 'steered' };
  });
  const outcome = await harness.pump.tick();
  assert.deepEqual(outcome.started, [harness.scope]);
  assert.equal(reserved.kind, 'update');
  assert.match(reserved.prompt, /team update/);
  const after = harness.teamNow();
  assert.equal(after.lastTurnKind, 'update');
  assert.equal(after.lastWakeAt, 1_000_000);
  assert.equal(after.reviewedCoordinationRevision, 3);
});

test('the optional cross-team guard is passed to nextAction only when supplied', async () => {
  const open = makeHarness({ team: { workers: [{ id: 'queued', status: 'queued' }] } });
  let outcome = await open.pump.tick();
  assert.equal(outcome.skipped.find((row) => row.scope === open.scope)?.skipped, 'launch');

  const probed = [];
  const blocked = makeHarness({
    team: { workers: [{ id: 'queued', status: 'queued' }] },
    isCrossTeamBlocked(worker) {
      probed.push(worker.id);
      return true;
    },
  });
  outcome = await blocked.pump.tick();
  assert.deepEqual(probed, ['queued']);
  assert.equal(blocked.calls.length, 0);
  assert.equal(outcome.skipped.find((row) => row.scope === blocked.scope)?.skipped, 'workers-live');
});

test('hold, paused, ready and launch decisions never wake the architect', async () => {
  const hold = makeHarness({
    team: { workers: [{ id: 'live', status: 'running' }], stalledWakes: 8 },
  });
  let outcome = await hold.pump.tick();
  assert.equal(hold.calls.length, 0);
  assert.equal(outcome.skipped.find((row) => row.scope === hold.scope)?.skipped, 'hold');
  assert.match(hold.pump.lastWakeError(hold.scope), /stalled/);

  const paused = makeHarness({
    team: {
      workers: [{ id: 'done', status: 'idle' }],
      reviewedRevision: 2,
      lastTurnKind: 'continue',
      continuedRevision: 2,
    },
  });
  outcome = await paused.pump.tick();
  assert.equal(paused.calls.length, 0);
  assert.equal(outcome.skipped.find((row) => row.scope === paused.scope)?.skipped, 'paused');
  assert.equal(paused.teamNow().status, 'paused');
  assert.equal(paused.teamNow().generation, 1);

  const ready = makeHarness({
    team: { workers: [], dispatchRevision: 0, reviewedRevision: 0 },
  });
  outcome = await ready.pump.tick();
  assert.equal(ready.calls.length, 0);
  assert.equal(outcome.skipped.find((row) => row.scope === ready.scope)?.skipped, 'ready');
  assert.equal(ready.teamNow().status, 'waiting');

  const launch = makeHarness({
    team: { workers: [{ id: 'queued', status: 'queued' }] },
  });
  outcome = await launch.pump.tick();
  assert.equal(launch.calls.length, 0);
  assert.equal(outcome.skipped.find((row) => row.scope === launch.scope)?.skipped, 'launch');
  assert.equal(launch.teamNow().pendingTurn, null);
});

test('a stalled hold records lastWakeError and waits out the cooldown', async () => {
  const harness = makeHarness({
    team: { workers: [{ id: 'live', status: 'running' }], stalledWakes: 8 },
  });
  await harness.pump.tick();
  assert.equal(harness.calls.length, 0);
  assert.match(harness.pump.lastWakeError(harness.scope), /stalled/);
  assert.equal(harness.pump.lastAttemptAt(harness.scope), 1_000_000);

  harness.advance(TEAM_PUMP_COOLDOWN_MS - 1);
  let outcome = await harness.pump.tick();
  assert.equal(outcome.skipped.find((row) => row.scope === harness.scope)?.skipped, 'cooldown');
  assert.equal(harness.calls.length, 0);

  harness.advance(1);
  outcome = await harness.pump.tick();
  assert.equal(outcome.skipped.find((row) => row.scope === harness.scope)?.skipped, 'hold');
  assert.equal(harness.pump.lastAttemptAt(harness.scope), 1_030_000);
  assert.equal(harness.calls.length, 0);
});

test('a paused decision does not overwrite a changed generation', async () => {
  const harness = makeHarness({
    team: {
      workers: [{ id: 'done', status: 'idle' }],
      reviewedRevision: 2,
      lastTurnKind: 'continue',
      continuedRevision: 2,
    },
  });
  const getTeam = harness.teamState.getTeam.bind(harness.teamState);
  let reads = 0;
  harness.teamState.getTeam = (scope) => {
    reads += 1;
    if (reads === 2) {
      const row = harness.teams.get(scope);
      row.generation = 9;
    }
    return getTeam(scope);
  };
  const outcome = await harness.pump.tick();
  assert.equal(harness.calls.length, 0);
  assert.equal(outcome.skipped.find((row) => row.scope === harness.scope)?.skipped, 'paused');
  assert.equal(harness.teamNow().status, 'waiting');
  assert.equal(harness.teamNow().generation, 9);
  assert.equal(harness.updates.length, 0);
});

test('live store workers block the wake even when the snapshot has no member rows', async () => {
  // A dispatch only raises the revision; the snapshot's `workers` list is
  // written by finish_team. The pump has to see the running store row.
  const worker = { id: 'live-worker', status: 'running', architectScope: 'architect:0123456789abcdef' };
  const harness = makeHarness({ liveWorkers: [worker] });
  let outcome = await harness.pump.tick();
  assert.equal(harness.calls.length, 0);
  assert.equal(outcome.skipped.find((row) => row.scope === harness.scope)?.skipped, 'workers-live');

  worker.status = 'idle';
  outcome = await harness.pump.tick();
  assert.equal(harness.calls.length, 1);
  assert.deepEqual(outcome.started, [harness.scope]);
});

test('completed, paused, failed and interrupted teams are never woken', async () => {
  for (const status of ['completed', 'paused', 'failed', 'interrupted']) {
    const harness = makeHarness({ team: { status } });
    const outcome = await harness.pump.tick();
    assert.equal(harness.calls.length, 0, status);
    assert.equal(outcome.skipped.find((row) => row.scope === harness.scope)?.skipped, `status:${status}`);
  }
});

test('a due team without any goal is skipped instead of failing every cooldown', async () => {
  const harness = makeHarness({ team: { objective: '' } });
  const outcome = await harness.pump.tick();
  assert.equal(harness.calls.length, 0);
  assert.equal(outcome.skipped.find((row) => row.scope === harness.scope)?.skipped, 'no-objective');
  assert.equal(harness.pump.lastAttemptAt(harness.scope), null);
});

test('a failed wake clears its reservation, records the error and respects the cooldown', async () => {
  const harness = makeHarness();
  harness.setStart(async () => {
    if (harness.calls.length === 1) throw new Error('architect unavailable');
    return { ok: true, output: 'recovered' };
  });

  await harness.pump.tick();
  assert.equal(harness.calls.length, 1);
  assert.equal(harness.teamNow().pendingTurn, null);
  assert.match(harness.pump.lastWakeError(harness.scope), /architect unavailable/);
  assert.equal(harness.pump.lastAttemptAt(harness.scope), 1_000_000);

  harness.advance(TEAM_PUMP_COOLDOWN_MS - 1);
  await harness.pump.tick();
  assert.equal(harness.calls.length, 1, 'inside the cooldown nothing retries');

  harness.advance(1);
  await harness.pump.tick();
  assert.equal(harness.calls.length, 2, 'the next tick after the cooldown retries');
  assert.equal(harness.teamNow().pendingTurn, null);
  assert.equal(harness.teamNow().reviewedRevision, 2);
  assert.equal(harness.pump.lastWakeError(harness.scope), null);
});

test('inFlight keeps one resume per scope even with no cooldown', async () => {
  const harness = makeHarness({ cooldownMs: 0 });
  const gate = Promise.withResolvers();
  harness.setStart(() => gate.promise);

  const first = harness.pump.tick();
  assert.equal(harness.calls.length, 1);
  const second = await harness.pump.tick();
  assert.equal(harness.calls.length, 1, 'a second tick must not re-enter');
  assert.equal(second.skipped.find((row) => row.scope === harness.scope)?.skipped, 'inflight');
  assert.equal(harness.pump.isRunning(harness.scope), true);

  gate.resolve({ ok: true, output: 'reviewed' });
  await first;
  assert.equal(harness.pump.isRunning(harness.scope), false);
  assert.equal(harness.teamNow().reviewedRevision, 2);
});

test('a generation change during the wake means the old result is not written back', async () => {
  const harness = makeHarness();
  const gate = Promise.withResolvers();
  harness.setStart(() => gate.promise);

  const first = harness.pump.tick();
  assert.equal(harness.calls.length, 1);
  const replacement = {
    reserved: true, kind: 'user', prompt: 'new round', reservedAt: 1_000_000,
  };
  harness.teamState.updateTeam(harness.scope, { generation: 2, pendingTurn: replacement });

  gate.resolve({ ok: true, output: 'stale result' });
  const outcome = await first;
  assert.equal(outcome.skipped.find((row) => row.scope === harness.scope)?.skipped, 'generation');

  const after = harness.teamNow();
  assert.equal(after.generation, 2);
  assert.deepEqual(after.pendingTurn, replacement);
  assert.equal(after.reviewedRevision, 0);
  assert.notEqual(after.lastTurnKind, 'review');
});

test('a fresh pendingTurn is left alone; an expired one is replaced', async () => {
  const harness = makeHarness({
    team: { pendingTurn: { reserved: true, kind: 'user', prompt: 'queued', reservedAt: 1_000_000 - 1_000 } },
  });
  let outcome = await harness.pump.tick();
  assert.equal(harness.calls.length, 0);
  assert.equal(outcome.skipped.find((row) => row.scope === harness.scope)?.skipped, 'pending-turn');

  harness.teamState.updateTeam(harness.scope, {
    pendingTurn: { reserved: true, kind: 'user', prompt: 'stale', reservedAt: 1_000_000 - PENDING_TURN_TTL_MS },
  });
  outcome = await harness.pump.tick();
  assert.equal(harness.calls.length, 1, 'a reservation at the TTL boundary is expired');
  assert.equal(harness.teamNow().pendingTurn, null);
  assert.equal(harness.teamNow().lastTurnKind, 'review');
});

test('a tick reconciles orphans, then clears an expired turn, then decides', async () => {
  const order = [];
  const harness = makeHarness({
    team: { pendingTurn: { reserved: true, kind: 'user', prompt: 'stale', reservedAt: 1_000_000 - PENDING_TURN_TTL_MS } },
    reconcileOrphans: async () => {
      order.push('reconcile');
      return ['worker-orphan'];
    },
  });
  const update = harness.teamState.updateTeam.bind(harness.teamState);
  harness.teamState.updateTeam = (scope, patch) => {
    // The expiry sweep writes only `pendingTurn: null`; the later successful
    // wake writes the consumed turn plus its bookkeeping.
    if (patch?.pendingTurn === null && Object.keys(patch).length === 1) order.push('clear');
    return update(scope, patch);
  };
  harness.setStart(async () => {
    order.push('start');
    return { ok: true, output: 'reviewed' };
  });

  const outcome = await harness.pump.tick();
  assert.deepEqual(order, ['reconcile', 'clear', 'start']);
  assert.deepEqual(outcome.reconciled, ['worker-orphan']);
  assert.deepEqual(outcome.started, [harness.scope]);
  assert.equal(harness.teamNow().pendingTurn, null);
  assert.equal(harness.teamNow().lastTurnKind, 'review');
});

test('a failing orphan sweep does not stop the waiting team from waking', async () => {
  const harness = makeHarness({
    reconcileOrphans: () => { throw new Error('sweep failed'); },
  });
  const outcome = await harness.pump.tick();
  assert.deepEqual(outcome.started, [harness.scope]);
  assert.equal(harness.calls.length, 1);
  assert.equal(outcome.error, 'sweep failed', 'the sweep error stays visible on the tick');
  assert.equal(harness.pump.lastTickError(), 'sweep failed');
  assert.equal(Object.hasOwn(outcome, 'reconciled'), false, 'no ids are reported when the sweep failed');
});

test('a tick drains durable queued workers before deciding, then still wakes the lead', async () => {
  const drained = [];
  const harness = makeHarness({
    pumpQueued: ({ scope }) => {
      drained.push(scope);
      return { started: ['worker-queued'], queued: [], failed: [], reasons: {} };
    },
  });
  const order = [];
  harness.setStart(async () => {
    order.push('start');
    return { ok: true, output: 'reviewed' };
  });
  const outcome = await harness.pump.tick();
  assert.deepEqual(drained, [harness.scope]);
  assert.deepEqual(outcome.pumped, ['worker-queued']);
  assert.deepEqual(outcome.started, [harness.scope]);
  assert.deepEqual(order, ['start']);
});

test('the durable queue drain is gated by the team snapshot status', async () => {
  // A pause/stop/settlement can leave a queued row behind: the control route's
  // cancel sweep is best effort, and other writers can set the snapshot
  // directly. The pump must therefore gate the drain on the snapshot itself.
  for (const status of ['paused', 'completed', 'failed', 'interrupted', 'ready', undefined]) {
    const { harness, drained, queuedStatus } = drainHarness(status);
    const outcome = await harness.pump.tick();
    assert.deepEqual(drained, [], `${status} must not drain`);
    assert.deepEqual(outcome.pumped, [], `${status} reports no pumped worker`);
    assert.equal(queuedStatus(), 'queued', `${status} leaves the queued row untouched`);
    assert.equal(harness.calls.length, 0, `${status} wakes no lead`);
    // The existing `skipped` field carries the status that gated the drain.
    assert.equal(
      outcome.skipped.find((entry) => entry.scope === harness.scope)?.skipped,
      `status:${status ?? 'unknown'}`,
      `${status}`,
    );
  }

  // `running` is a live dispatch: queued work may start, but the pump still
  // never wakes the architect for it (that is the dispatch path's own turn).
  const running = drainHarness('running');
  let outcome = await running.harness.pump.tick();
  assert.deepEqual(running.drained, [running.harness.scope]);
  assert.deepEqual(outcome.pumped, ['worker-queued']);
  assert.equal(running.queuedStatus(), 'running');
  assert.equal(running.harness.calls.length, 0);
  assert.equal(
    outcome.skipped.find((entry) => entry.scope === running.harness.scope)?.skipped,
    'status:running',
  );

  // `waiting` is a lead between turns, not a stopped team: a row the lead
  // already dispatched must still be launched when a slot frees. The drain is
  // before the decision, so the now-live row is then seen as live work and no
  // duplicate lead turn is started.
  const waiting = drainHarness('waiting');
  outcome = await waiting.harness.pump.tick();
  assert.deepEqual(waiting.drained, [waiting.harness.scope]);
  assert.deepEqual(outcome.pumped, ['worker-queued']);
  assert.equal(waiting.queuedStatus(), 'running');
  assert.deepEqual(outcome.started, []);
  assert.equal(
    outcome.skipped.find((entry) => entry.scope === waiting.harness.scope)?.skipped,
    'workers-live',
  );
});

test('a failing queue drain does not block the waiting team from waking', async () => {
  const harness = makeHarness({
    pumpQueued: () => { throw new Error('drain failed'); },
  });
  const outcome = await harness.pump.tick();
  assert.deepEqual(outcome.started, [harness.scope]);
  assert.equal(harness.calls.length, 1);
  assert.equal(outcome.pumpError, 'drain failed');
  assert.equal(Object.hasOwn(outcome, 'pumped'), true);
  assert.deepEqual(outcome.pumped, []);
});

test('a fresh pending turn is never cleared by the sweep window', async () => {
  const harness = makeHarness({
    team: { pendingTurn: { reserved: true, kind: 'user', prompt: 'queued', reservedAt: 1_000_000 - 1_000 } },
  });
  await harness.pump.tick();
  assert.equal(harness.updates.length, 0, 'the fresh reservation stays persisted untouched');
  assert.equal(harness.teamNow().pendingTurn.prompt, 'queued');
});

test('a scope already running in the architect is skipped, then wakes after it stops', async () => {
  const harness = makeHarness({ running: new Set([SCOPE]) });
  let outcome = await harness.pump.tick();
  assert.equal(harness.calls.length, 0);
  assert.equal(outcome.skipped.find((row) => row.scope === SCOPE)?.skipped, 'architect-running');

  harness.architect.running.delete(SCOPE);
  outcome = await harness.pump.tick();
  assert.equal(harness.calls.length, 1);
  assert.deepEqual(outcome.started, [SCOPE]);
});

test('a saved review batch wakes even when the dispatch watermark is already reviewed', async () => {
  const harness = makeHarness({
    reviews: new Set([SCOPE]),
    team: { dispatchRevision: 3, reviewedRevision: 3 },
  });
  const outcome = await harness.pump.tick();
  assert.deepEqual(outcome.started, [SCOPE]);
  assert.equal(harness.calls.length, 1);
  assert.equal(harness.teamNow().pendingTurn, null);
  assert.equal(harness.teamNow().reviewedRevision, 3);
});

test('dispose stops the interval and makes a late result unable to write back', async () => {
  const harness = makeHarness();
  assert.equal(harness.pump.start(), true);
  assert.equal(harness.pump.start(), false, 'start is idempotent');
  assert.equal(harness.timer.intervalMs, TEAM_PUMP_INTERVAL_MS);
  assert.equal(harness.timer.timeout.unrefed, true, 'the interval handle is unrefed');
  assert.equal(harness.timer.armed, true);

  const gate = Promise.withResolvers();
  harness.setStart(() => gate.promise);
  const inFlight = harness.pump.tick();
  assert.equal(harness.calls.length, 1);
  const reserved = harness.teamNow().pendingTurn;

  harness.pump.dispose();
  assert.equal(harness.timer.cleared, 1);
  assert.equal(harness.timer.armed, false);
  assert.equal(harness.pump.started(), false);
  assert.equal(harness.pump.start(), false, 'a disposed pump never restarts');

  gate.resolve({ ok: true, output: 'late' });
  await inFlight;
  const after = harness.teamNow();
  assert.deepEqual(after.pendingTurn, reserved, 'the late callback left the reservation for the next process');
  assert.equal(after.reviewedRevision, 0);
  assert.deepEqual(await harness.pump.tick(), { checked: 0, started: [], skipped: [], error: null });
  assert.equal(harness.calls.length, 1);
});

test('the timer callback can run a tick and stop clears it', async () => {
  const harness = makeHarness();
  assert.equal(harness.pump.start(), true);
  await harness.timer.handler();
  assert.equal(harness.calls.length, 1);
  assert.equal(harness.pump.stop(), true);
  assert.equal(harness.timer.cleared, 1);
  assert.equal(harness.pump.stop(), false, 'stop is idempotent');
});

test('resumeArchitectRun is the previousRun + force launch path shared with the route', async () => {
  const launches = [];
  const recorded = [];
  const run = { id: 'saved', goal: 'resume me', agent: 'codex', model: 'gpt', cwd: 'C:\\project' };
  const architect = {
    async start(options, previous) {
      launches.push({ options, previous });
      return { ok: true, output: 'done' };
    },
  };
  const answer = await resumeArchitectRun({
    store: { recordArchitectRun(value) { recorded.push(value); } },
    architect,
    run,
  });
  assert.deepEqual(answer, { ok: true, output: 'done' });
  assert.equal(launches.length, 1);
  assert.deepEqual(launches[0].options, {
    goal: 'resume me', agent: 'codex', model: 'gpt', cwd: 'C:\\project', force: true,
  });
  assert.equal(launches[0].previous, run);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].goal, 'resume me');

  for (const scope of [SCOPE, 'team:demo/lead:conversation', 'global']) {
    await resumeArchitectRun({ architect, scope, run });
    assert.equal(Object.hasOwn(launches.at(-1).options, 'expectedTeamScope'), false);
  }

  architect.isRunning = () => true;
  await assert.rejects(
    resumeArchitectRun({ architect, scope: SCOPE, run }),
    /already in progress/,
  );
  await assert.rejects(
    resumeArchitectRun({ architect: { async start() {} }, goal: '' }),
    /goal is required/,
  );
});
