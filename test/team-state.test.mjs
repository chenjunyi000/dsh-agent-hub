/**
 * Team snapshot, explicit finish and restart-recovery tests.
 *
 * The finish invariant is PandaCode's `finish_team` as encoded by
 * `src/orchestrator/model.js`: every worker is completed or explicitly
 * abandoned, and a cancelled worker whose turn is still stopping gets its own
 * refusal.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../src/store.js';
import { DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS } from '../src/constants.js';
import {
  FINISH_STOPPING_ERROR,
  FINISH_UNSETTLED_ERROR,
  MAX_TEAMS,
  MIN_WORKER_TIMEOUT_MS,
  PAUSE_REASON,
  RESTART_ERROR,
  STOP_REASON,
  TEAM_SECTION,
  createTeamState,
  mapWorkerForFinish,
  normalizeTeams,
  projectTurnEnd,
  projectTurnStart,
  selectTeamWorkers,
  teamScopeOwner,
  workerScopeOf,
} from '../src/team-state.js';

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-team-state-'));
  return path.join(dir, 'state.json');
}

function fixture(start = 1000) {
  let clock = start;
  const file = tempFile();
  const store = createStore({ file, now: () => clock });
  const state = createTeamState({ store, now: () => clock });
  return {
    store,
    state,
    file,
    tick(value) { clock = value; },
  };
}

test('ensureTeam creates the snapshot shape and getTeam returns a copy', () => {
  const f = fixture(1000);
  const scope = 'team:default/lead:session-1';
  const team = f.state.ensureTeam(scope, {
    sessionId: 'session-1',
    objective: 'ship the hub',
    config: { maxParallel: 2 },
  });

  assert.equal(team.scope, scope);
  assert.equal(team.status, 'running');
  assert.equal(team.sessionId, 'session-1');
  assert.equal(team.objective, 'ship the hub');
  assert.deepEqual(team.config, { maxParallel: 2 });
  assert.equal(team.round, 1);
  assert.equal(team.generation, 0);
  assert.equal(team.dispatchRevision, 0);
  assert.equal(team.reviewedRevision, 0);
  assert.equal(team.pendingTurn, null);
  assert.equal(team.summary, null);
  assert.equal(team.error, null);
  assert.equal(team.createdAt, 1000);
  assert.equal(team.updatedAt, 1000);

  assert.deepEqual(f.state.getTeam(scope), team);
  team.objective = 'mutated by the caller';
  assert.equal(f.state.getTeam(scope).objective, 'ship the hub', 'getTeam is isolated from callers');
  assert.equal(f.state.getTeam('team:missing'), null);
  assert.equal(f.state.getTeam(42), null, 'an unusable scope reads as no team');
});

test('ensureTeam refreshes supplied fields without resetting revisions or createdAt', () => {
  const f = fixture(1000);
  const scope = 'team:default/lead:session-1';
  f.state.ensureTeam(scope, { sessionId: 'session-1', objective: 'first' });
  f.state.updateTeam(scope, { dispatchRevision: 3, reviewedRevision: 2, round: 4 });

  f.tick(2000);
  const untouched = f.state.ensureTeam(scope, {});
  assert.equal(untouched.updatedAt, 1000, 'an empty ensure does not touch the snapshot');
  assert.equal(untouched.objective, 'first');

  const next = f.state.ensureTeam(scope, { objective: 'second' });
  assert.equal(next.objective, 'second');
  assert.equal(next.createdAt, 1000);
  assert.equal(next.updatedAt, 2000);
  assert.equal(next.dispatchRevision, 3, 'ensure keeps the revision counters');
  assert.equal(next.round, 4);
  assert.equal(f.state.getTeam(scope).objective, 'second', 'the change was persisted');
});

test('startObjective resets a completed snapshot into a fresh objective', () => {
  const f = fixture(1000);
  const scope = 'team:default/lead:session-1';
  f.state.ensureTeam(scope, { sessionId: 'session-1', objective: 'first' });
  f.state.updateTeam(scope, {
    generation: 2,
    round: 3,
    dispatchRevision: 4,
    reviewedRevision: 3,
    pendingTurn: { turn: 1 },
    stalledWakes: 2,
    continuedRevision: 1,
    leadFailure: { message: 'previous turn failed' },
  });
  const finished = f.state.finishTeam(scope, 'first shipped', []);
  assert.equal(finished.ok, true);
  const completed = f.state.getTeam(scope);
  assert.equal(completed.status, 'completed');

  f.tick(2000);
  const started = f.state.startObjective(scope, { sessionId: 'session-2', objective: 'second' });
  assert.equal(started.status, 'running');
  assert.equal(started.generation, completed.generation + 1);
  assert.equal(started.round, completed.round + 1);
  assert.equal(started.objective, 'second');
  assert.equal(started.sessionId, 'session-2');
  assert.equal(started.summary, null, 'the previous objective\'s settlement is cleared');
  assert.equal(started.error, null);
  assert.equal(started.dispatchRevision, completed.dispatchRevision + 1);
  assert.equal(started.reviewedRevision, started.dispatchRevision,
    'the old results are marked reviewed so the pump does not wake for them');
  assert.equal(started.pendingTurn, null);
  assert.equal(started.stalledWakes, 0);
  assert.equal(started.continuedRevision, null);
  assert.equal(started.leadFailure, null);
  assert.equal(started.createdAt, completed.createdAt);
  assert.equal(started.updatedAt, 2000);
  assert.deepEqual(f.state.getTeam(scope), started);
});

test('startObjective continues an unfinished snapshot as a new round without bumping revisions', () => {
  const f = fixture(1000);
  const scope = 'team:default/lead:session-1';
  const created = f.state.startObjective(scope, { sessionId: 'session-1', objective: 'first' });
  assert.equal(created.status, 'running');
  assert.equal(created.round, 1);
  assert.equal(created.generation, 0);
  assert.equal(created.dispatchRevision, 0);
  assert.equal(created.error, null);

  f.state.updateTeam(scope, {
    status: 'waiting',
    dispatchRevision: 2,
    reviewedRevision: 1,
    error: 'a previous error',
    pendingTurn: { turn: 1 },
  });
  f.tick(2000);
  const again = f.state.startObjective(scope, { objective: 'next' });
  assert.equal(again.status, 'running');
  assert.equal(again.round, 2);
  assert.equal(again.generation, 0);
  assert.equal(again.dispatchRevision, 2, 'a continuation is not a new dispatch');
  assert.equal(again.reviewedRevision, 1);
  assert.equal(again.objective, 'next');
  assert.equal(again.sessionId, 'session-1', 'an omitted session keeps the stored one');
  assert.equal(again.error, null);
  assert.equal(again.createdAt, 1000);
  assert.equal(again.updatedAt, 2000);
  assert.throws(() => f.state.startObjective(''), /team scope must be a non-empty string/);
});

test('finishTeam refuses an already completed snapshot without rewriting it', () => {
  const f = fixture(1000);
  const scope = 'team:default/lead:session-1';
  f.state.ensureTeam(scope, { sessionId: 'session-1', objective: 'ship' });
  const finished = f.state.finishTeam(scope, 'shipped', []);
  assert.equal(finished.ok, true);
  const before = f.state.getTeam(scope);

  f.tick(2000);
  const again = f.state.finishTeam(scope, 'rewritten', []);
  assert.equal(again.ok, false);
  assert.equal(again.alreadyCompleted, true);
  assert.deepEqual(again.errors, ['team team:default/lead:session-1 is already completed']);
  assert.deepEqual(f.state.getTeam(scope), before, 'the completed snapshot is byte-identical');
});

test('the snapshot survives a fresh store and team-state instance', () => {
  const f = fixture(1000);
  const scope = 'team:default/lead:session-1';
  f.state.ensureTeam(scope, { sessionId: 'session-1', objective: 'persist me' });

  const reloadedStore = createStore({ file: f.file, now: () => 5000 });
  const reloaded = createTeamState({ store: reloadedStore, now: () => 5000 });
  const team = reloaded.getTeam(scope);
  assert.equal(team.objective, 'persist me');
  assert.equal(team.createdAt, 1000);
  assert.equal(team.updatedAt, 1000);
  assert.deepEqual(Object.keys(reloadedStore.get()[TEAM_SECTION]), [scope]);
});

test('finishTeam completes an empty team and advances dispatchRevision', () => {
  const f = fixture(1000);
  const scope = 'team:default/lead:session-1';
  f.state.ensureTeam(scope, { sessionId: 'session-1', objective: 'ship' });
  f.tick(2000);

  const result = f.state.finishTeam(scope, '  shipped and tested  ', []);
  assert.equal(result.ok, true);
  assert.equal(result.team.status, 'completed');
  assert.equal(result.team.summary, 'shipped and tested');
  assert.equal(result.team.error, null);
  assert.equal(result.team.dispatchRevision, 1);
  assert.equal(result.team.updatedAt, 2000);
  assert.equal(result.team.generation, 0, 'finish is not a new generation');
  assert.equal(f.state.getTeam(scope).status, 'completed');
  assert.equal(f.state.getTeam(scope).summary, 'shipped and tested');
});

test('finishTeam creates the snapshot when the scope was never ensured', () => {
  const f = fixture(4000);
  const result = f.state.finishTeam('team:new/lead:session-2', 'done', [], { sessionId: 'session-2' });
  assert.equal(result.ok, true);
  assert.equal(result.team.scope, 'team:new/lead:session-2');
  assert.equal(result.team.sessionId, 'session-2');
  assert.equal(result.team.createdAt, 4000);
  assert.equal(result.team.dispatchRevision, 1);
});

test('finishTeam refuses every unsettled hub status and names the workers', () => {
  for (const status of ['running', 'queued', 'parked', 'failed', 'interrupted', 'weird']) {
    const f = fixture(1000);
    const scope = `team:default/lead:${status}`;
    f.state.ensureTeam(scope, { sessionId: status });
    const result = f.state.finishTeam(scope, 'done', [{ id: 'worker-a', name: 'Builder', status }]);

    assert.equal(result.ok, false, status);
    assert.equal(result.errors[0], FINISH_UNSETTLED_ERROR, status);
    assert.match(result.errors.join(' '), /Still unsettled: Builder \(worker-a\): (running|queued|parked|failed|interrupted)/, status);
    assert.equal(result.unsettled[0].id, 'worker-a', status);
    assert.equal(f.state.getTeam(scope).status, 'running', `${status} leaves the team unfinished`);
    assert.equal(f.state.getTeam(scope).summary, null);
  }
});

test('finishTeam treats idle as completed, cancelled as abandoned and keeps a failed worker blocking', () => {
  const f = fixture(1000);
  const scope = 'team:default/lead:session-1';
  f.state.ensureTeam(scope, { sessionId: 'session-1' });

  const blocked = f.state.finishTeam(scope, 'done', [
    { id: 'done', status: 'idle' },
    { id: 'cancelled', status: 'cancelled' },
    { id: 'failed', status: 'failed' },
  ]);
  assert.equal(blocked.ok, false);
  assert.deepEqual(blocked.unsettled.map((worker) => worker.id), ['failed']);

  const abandoned = f.state.finishTeam(scope, 'done', [
    { id: 'done', status: 'idle' },
    { id: 'cancelled', status: 'cancelled' },
    { id: 'failed', status: 'failed', abandoned: true },
  ]);
  assert.equal(abandoned.ok, true);
  assert.deepEqual(abandoned.team.workers.map((worker) => [worker.id, worker.status, worker.abandoned]), [
    ['done', 'completed', false],
    ['cancelled', 'stopped', true],
    ['failed', 'failed', true],
  ]);
});

test('finishTeam refuses a cancelled worker whose session is still stopping', () => {
  const f = fixture(1000);
  const scope = 'team:default/lead:session-1';
  f.state.ensureTeam(scope, { sessionId: 'session-1' });

  const result = f.state.finishTeam(scope, 'done', [
    { id: 'worker-a', status: 'cancelled', sessionId: 'worker-session' },
  ], { runningSessionIds: new Set(['worker-session']) });
  assert.equal(result.ok, false);
  assert.equal(result.errors[0], FINISH_STOPPING_ERROR);
  assert.match(result.errors.join(' '), /Still stopping: worker-a: stopped/);
  assert.equal(f.state.getTeam(scope).status, 'running');

  // Once the live session is gone the explicit cancel is a finishable abandonment.
  const settled = f.state.finishTeam(scope, 'done', [
    { id: 'worker-a', status: 'cancelled', sessionId: 'worker-session' },
  ], { runningSessionIds: new Set() });
  assert.equal(settled.ok, true);
});

test('finishTeam refuses a running worker in the stopping-turn set', () => {
  const f = fixture(1000);
  const scope = 'team:default/lead:session-1';
  f.state.ensureTeam(scope, { sessionId: 'session-1' });

  const result = f.state.finishTeam(scope, 'done', [{ id: 'worker-a', status: 'running' }], {
    stoppingTurns: new Set(['worker-a']),
  });
  assert.equal(result.ok, false);
  assert.equal(result.errors[0], FINISH_STOPPING_ERROR);
});

test('finishTeam uses the live-turn callback for a cancelled worker still winding down', () => {
  const f = fixture(1000);
  const scope = 'team:default/lead:session-1';
  f.state.ensureTeam(scope, { sessionId: 'session-1' });
  const running = [{ id: 'worker-a', status: 'cancelled' }];

  const stopping = f.state.finishTeam(scope, 'done', running, { hasRunningTurn: (worker) => worker.id === 'worker-a' });
  assert.equal(stopping.ok, false);
  assert.equal(stopping.errors[0], FINISH_STOPPING_ERROR);

  const stopped = f.state.finishTeam(scope, 'done', running, { hasRunningTurn: () => false });
  assert.equal(stopped.ok, true);
});

test('finishTeam requires a non-empty summary and a usable scope', () => {
  const f = fixture(1000);
  const scope = 'team:default/lead:session-1';
  f.state.ensureTeam(scope, { sessionId: 'session-1' });

  assert.deepEqual(f.state.finishTeam(scope, '   ', []), {
    ok: false,
    errors: ['summary must be a non-empty string'],
    unsettled: [],
  });
  assert.deepEqual(f.state.finishTeam('', 'done', []), {
    ok: false,
    errors: ['team scope must be a non-empty string'],
    unsettled: [],
  });
  assert.equal(f.state.getTeam(scope).status, 'running', 'a refused finish does not complete the team');
});

test('mapWorkerForFinish states the hub-to-model invariant explicitly', () => {
  const mapped = (status, patch = {}) => mapWorkerForFinish({ id: 'w', name: 'Worker', status, ...patch });
  assert.equal(mapped('idle').status, 'completed');
  assert.equal(mapped('completed').status, 'completed');
  assert.deepEqual(
    (({ status, abandoned }) => ({ status, abandoned }))(mapped('cancelled')),
    { status: 'stopped', abandoned: true },
  );
  assert.equal(mapped('failed').status, 'failed');
  assert.equal(mapped('failed', { abandoned: true }).abandoned, true);
  assert.equal(mapped('running').status, 'running');
  assert.equal(mapped('queued').status, 'queued');
  assert.equal(mapped('parked').status, 'parked');
  assert.equal(mapped('interrupted').status, 'failed');
  assert.equal(mapped('weird').status, 'failed');
  assert.equal(mapped('idle', { sessionId: 'session-9' }).sessionId, 'session-9');
  assert.equal(mapped('idle', { session_id: 'legacy' }).sessionId, 'legacy');
});

test('markDispatch raises the scope watermark and creates a missing lead snapshot', () => {
  const f = fixture(1000);
  const scope = 'team:default/lead:session-9';

  f.state.markDispatch(scope, { count: 2 });
  let team = f.state.getTeam(scope);
  assert.equal(team.status, 'running');
  assert.equal(team.sessionId, 'session-9', 'the lead part of the scope names the session');
  assert.equal(team.dispatchRevision, 2);
  assert.equal(team.round, 1);
  assert.equal(team.updatedAt, 1000);

  f.tick(2000);
  f.state.markDispatch(scope);
  assert.equal(f.state.getTeam(scope).dispatchRevision, 3, 'a default count is one dispatch');
  assert.equal(f.state.getTeam(scope).updatedAt, 2000);

  const existing = f.state.ensureTeam('team:default/lead:kept', { sessionId: 'kept' });
  f.state.updateTeam(existing.scope, { status: 'waiting', objective: 'still working' });
  f.state.markDispatch(existing.scope, { count: 4 });
  const kept = f.state.getTeam(existing.scope);
  assert.equal(kept.dispatchRevision, 4);
  assert.equal(kept.status, 'running', 'a dispatch restarts a waiting team');
  assert.equal(kept.objective, 'still working');
  assert.equal(kept.round, 1, 'a dispatch is not a new round');
  assert.equal(kept.generation, 0, 'a dispatch is not a control transition');

  // Only `waiting` is restarted; every decided status keeps its value.
  for (const status of ['completed', 'paused', 'failed', 'interrupted', 'ready']) {
    const scope = `team:default/lead:${status}`;
    f.state.ensureTeam(scope, { sessionId: status });
    f.state.updateTeam(scope, { status });
    f.state.markDispatch(scope);
    assert.equal(f.state.getTeam(scope).status, status, `a dispatch leaves ${status} alone`);
  }

  assert.equal(f.state.markDispatch(''), null, 'an unusable scope records nothing');
  assert.equal(f.state.markDispatch('lead:zero', { count: 0 }), null, 'zero does not create a snapshot');
  assert.equal(f.state.getTeam('lead:zero'), null);
});

test('pauseTeam, stopTeam and resumeTeam advance one generation each and a resume bumps the dispatch watermark', () => {
  const f = fixture(1000);
  const scope = 'team:default/lead:session-1';
  f.state.ensureTeam(scope, { sessionId: 'session-1', objective: 'ship' });
  f.state.updateTeam(scope, {
    status: 'waiting', round: 3, dispatchRevision: 4, reviewedRevision: 2, summary: 'old result',
    pendingTurn: { prompt: 'review the workers', reservedAt: 999 },
  });

  f.tick(2000);
  const paused = f.state.pauseTeam(scope, '  hold the line  ');
  assert.equal(paused.status, 'paused');
  assert.equal(paused.generation, 1);
  assert.equal(paused.pendingTurn, null, 'a pause drops the reserved lead turn');
  assert.equal(paused.error, 'hold the line');
  assert.equal(paused.dispatchRevision, 4, 'a pause is not a dispatch');
  assert.equal(paused.round, 3);
  assert.equal(paused.updatedAt, 2000);

  f.tick(3000);
  const pausedAgain = f.state.pauseTeam(scope);
  assert.equal(pausedAgain.status, 'paused', 'a paused team can be paused again');
  assert.equal(pausedAgain.generation, 2);
  assert.equal(pausedAgain.error, PAUSE_REASON, 'the pause reason has a default sentence');
  assert.equal(pausedAgain.dispatchRevision, 4);

  f.tick(4000);
  const stopped = f.state.stopTeam(scope);
  assert.equal(stopped.status, 'paused', 'the stop state is the pause state');
  assert.equal(stopped.generation, 3);
  assert.equal(stopped.error, STOP_REASON, 'the stop reason has its own sentence');
  assert.equal(stopped.pendingTurn, null);
  assert.equal(stopped.updatedAt, 4000);

  f.tick(5000);
  const resumed = f.state.resumeTeam(scope);
  assert.equal(resumed.status, 'running');
  assert.equal(resumed.generation, 4);
  assert.equal(resumed.error, null);
  assert.equal(resumed.summary, null, 'a resume clears the stopped round summary');
  assert.equal(resumed.dispatchRevision, 5, 'a resume opens a new dispatch watermark so the pump reviews');
  assert.equal(resumed.reviewedRevision, 2, 'reviewedRevision is kept, so the new dispatch is due exactly once');
  assert.equal(resumed.pendingTurn, null);
  assert.equal(resumed.updatedAt, 5000);

  const stored = f.state.getTeam(scope);
  assert.equal(stored.status, 'running');
  assert.equal(stored.generation, 4);
  assert.equal(stored.error, null);
  assert.equal(stored.dispatchRevision, 5);
});

test('a completed team ignores pause, stop and resume; missing scopes have no transition', () => {
  const f = fixture(1000);
  const scope = 'team:default/lead:session-1';
  f.state.ensureTeam(scope, { sessionId: 'session-1' });
  const finished = f.state.finishTeam(scope, 'shipped', []);
  assert.equal(finished.ok, true);
  const before = f.state.getTeam(scope);

  f.tick(3000);
  assert.equal(f.state.pauseTeam(scope, 'stop it'), null);
  assert.equal(f.state.stopTeam(scope, 'stop it'), null);
  assert.equal(f.state.resumeTeam(scope), null);
  assert.deepEqual(f.state.getTeam(scope), before, 'the completed snapshot stays byte-identical');

  assert.equal(f.state.pauseTeam('team:missing', 'x'), null);
  assert.equal(f.state.stopTeam('team:missing', 'x'), null);
  assert.equal(f.state.resumeTeam('team:missing'), null);
  assert.equal(f.state.resumeTeam(''), null);
  assert.equal(f.state.getTeam('team:missing'), null);
});

test('a failed or interrupted team can still be paused and resumed', () => {
  const f = fixture(1000);
  const scope = 'team:default/lead:session-1';
  f.state.ensureTeam(scope, { sessionId: 'session-1' });
  f.state.updateTeam(scope, { status: 'failed', error: 'boom' });

  f.tick(2000);
  const paused = f.state.stopTeam(scope, 'user stopped it');
  assert.equal(paused.status, 'paused');
  assert.equal(paused.error, 'user stopped it');

  f.tick(3000);
  const resumed = f.state.resumeTeam(scope);
  assert.equal(resumed.status, 'running');
  assert.equal(resumed.error, null);
  assert.equal(resumed.generation, 2);
});

test('resumeTeam requeues the scope workers and clears their settled state', () => {
  const f = fixture(1000);
  const scope = 'team:default/lead:session-1';
  const other = 'team:default/lead:session-2';
  f.state.ensureTeam(scope, { sessionId: 'session-1', objective: 'ship' });
  f.state.updateTeam(scope, {
    status: 'paused',
    dispatchRevision: 4,
    reviewedRevision: 4,
    coordinationRevision: 2,
    reviewedCoordinationRevision: 1,
    pendingTurn: { prompt: 'stale', reservedAt: 999 },
    stalledWakes: 3,
    continuedRevision: 2,
    leadFailure: { error: 'lead failed' },
    error: 'paused',
    summary: 'old summary',
  });
  const seed = (id, status, extra = {}) => f.store.upsertWorker({
    id,
    name: id,
    agent: 'claude',
    model: 'default',
    cwd: 'C:\\work',
    status,
    leadSessionId: 'session-1',
    teamProfileId: 'default',
    transcript: [{ role: 'user', text: `do ${id}`, at: 1 }],
    ...extra,
  });
  seed('worker-failed', 'failed', {
    attempt: 2, error: 'boom', nudged: true, timedOut: true, failovers: 2, resultRevision: 3,
    files: ['src/a.js'], dependsOn: ['worker-base'],
  });
  seed('worker-cancelled', 'cancelled', { attempt: 4, error: 'stopped by user' });
  const abandoned = seed('worker-abandoned', 'cancelled', { abandoned: true, error: 'replaced' });
  seed('worker-interrupted', 'interrupted', { error: 'connection changed' });
  seed('worker-idle', 'idle');
  f.store.upsertWorker({
    id: 'worker-foreign', name: 'foreign', agent: 'claude', model: 'default', cwd: 'C:\\other',
    status: 'failed', leadSessionId: 'session-2', teamProfileId: 'default',
  });

  f.tick(2000);
  const resumed = f.state.resumeTeam(scope);
  assert.equal(resumed.status, 'running');
  assert.equal(resumed.generation, 1);
  assert.equal(resumed.dispatchRevision, 5);
  assert.equal(resumed.reviewedRevision, 4, 'the review watermark stays put');
  assert.equal(resumed.summary, null);
  assert.equal(resumed.error, null);
  assert.equal(resumed.pendingTurn, null);
  assert.equal(resumed.stalledWakes, 0);
  assert.equal(resumed.continuedRevision, null);
  assert.equal(resumed.leadFailure, null);
  assert.equal(resumed.updatedAt, 2000);

  const failed = f.store.getWorker('worker-failed');
  assert.equal(failed.status, 'queued');
  assert.equal(failed.attempt, 3, 'a failed turn consumes one attempt');
  assert.equal(failed.abandoned, false);
  assert.equal(failed.error, null);
  assert.equal(failed.nudged, false);
  assert.equal(failed.timedOut, false);
  assert.equal(failed.runId, null);
  assert.equal('failoverPending' in failed, false, 'a requeued row is not a pending failover');
  assert.equal('failovers' in failed, false, 'a fresh retry starts without a failover count');
  assert.equal(failed.queuedStart.timeoutMs, 10 * 60 * 1000);
  assert.deepEqual(failed.files, ['src/a.js'], 'the file scope is kept for the retry');
  assert.deepEqual(failed.dependsOn, ['worker-base']);
  assert.equal(failed.updatedAt, 2000);
  assert.equal(failed.resultRevision, 3, 'a requeue is not a result');
  assert.equal(failed.lastOutput, '', 'no stale report survives a requeue');

  const cancelled = f.store.getWorker('worker-cancelled');
  assert.equal(cancelled.status, 'queued');
  assert.equal(cancelled.attempt, 4, 'an explicit cancel does not consume an attempt');
  assert.equal(cancelled.error, null);
  assert.deepEqual(f.store.getWorker('worker-abandoned'), abandoned, 'resume preserves abandoned rows');
  assert.equal(f.store.getWorker('worker-interrupted').attempt, 2, 'an interrupted run is retried once');
  assert.equal(f.store.getWorker('worker-interrupted').status, 'queued');
  assert.equal(f.store.getWorker('worker-idle').status, 'idle', 'settled work is not requeued');
  assert.equal(f.store.getWorker('worker-foreign').status, 'failed', 'another lead row is untouched');
  assert.equal(f.state.getTeam(other), null);

  // A completed team is frozen and never requeues anything.
  f.state.ensureTeam(other, { sessionId: 'session-2' });
  f.state.finishTeam(other, 'done', [], { sessionId: 'session-2' });
  f.store.updateWorker('worker-foreign', { status: 'failed' });
  assert.equal(f.state.resumeTeam(other), null);
  assert.equal(f.store.getWorker('worker-foreign').status, 'failed');
});

test('resume keeps the last real turn timeout after cancel (60 s and 180 s)', () => {
  const f = fixture(1000);
  const scope = 'team:default/lead:session-1';
  f.state.ensureTeam(scope, { sessionId: 'session-1', objective: 'ship' });
  const seed = (id, seconds, attempt) => f.store.upsertWorker({
    id,
    name: id,
    agent: 'claude',
    model: 'default',
    cwd: 'C:\\work',
    status: 'cancelled',
    error: 'team stopped',
    attempt,
    leadSessionId: 'session-1',
    teamProfileId: 'default',
    lastTimeoutMs: seconds * 1000,
    transcript: [{ role: 'user', text: `do ${id}`, at: 1 }],
  });
  const sixty = seed('worker-60', 60, 2);
  const oneEighty = seed('worker-180', 180, 1);

  f.tick(2000);
  assert.equal(f.state.resumeTeam(scope).status, 'running');

  const after60 = f.store.getWorker(sixty.id);
  assert.equal(after60.status, 'queued');
  assert.equal(after60.queuedStart.timeoutMs, 60_000, 'a 60 s turn is not widened to the 10 minute default');
  assert.equal(after60.queuedStart.needsOriginalArgs, false);
  assert.equal(after60.lastTimeoutMs, 60_000);
  assert.equal(after60.attempt, 2, 'an explicit cancel still does not consume an attempt');

  const after180 = f.store.getWorker(oneEighty.id);
  assert.equal(after180.status, 'queued');
  assert.equal(after180.queuedStart.timeoutMs, 180_000, 'a 180 s turn keeps its own bound');
  assert.equal(after180.attempt, 1);
});

test('requeue timeout prefers queuedStart, then lastTimeout, and clamps both', () => {
  const scope = 'team:default/lead:session-1';
  const rows = [
    // A queuedStart left by a race/custom store wins over a newer history.
    { id: 'from-start', status: 'cancelled', attempt: 1, leadSessionId: 'session-1', teamProfileId: 'default',
      queuedStart: { timeoutMs: 60_000, needsOriginalArgs: true }, lastTimeoutMs: 180_000 },
    { id: 'from-history', status: 'failed', attempt: 1, leadSessionId: 'session-1', teamProfileId: 'default',
      lastTimeoutMs: MAX_TIMEOUT_MS + 1 },
    { id: 'too-small', status: 'cancelled', attempt: 1, leadSessionId: 'session-1', teamProfileId: 'default',
      lastTimeoutMs: 1 },
    { id: 'illegal', status: 'interrupted', attempt: 1, leadSessionId: 'session-1', teamProfileId: 'default',
      lastTimeoutMs: 'not-a-number' },
    { id: 'illegal-boolean', status: 'cancelled', attempt: 1, leadSessionId: 'session-1', teamProfileId: 'default',
      lastTimeoutMs: true },
    { id: 'illegal-array', status: 'cancelled', attempt: 1, leadSessionId: 'session-1', teamProfileId: 'default',
      lastTimeoutMs: [60_000] },
    { id: 'legacy', status: 'cancelled', attempt: 1, leadSessionId: 'session-1', teamProfileId: 'default' },
    { id: 'queued-small', status: 'cancelled', attempt: 1, leadSessionId: 'session-1', teamProfileId: 'default',
      queuedStart: { timeoutMs: 1 } },
    { id: 'queued-big', status: 'cancelled', attempt: 1, leadSessionId: 'session-1', teamProfileId: 'default',
      queuedStart: { timeoutMs: MAX_TIMEOUT_MS + 1 } },
    { id: 'foreign', status: 'cancelled', attempt: 1, leadSessionId: 'session-2', teamProfileId: 'default' },
    { id: 'settled', status: 'idle', attempt: 1, leadSessionId: 'session-1', teamProfileId: 'default' },
  ];
  const store = {
    getSection(name) {
      if (name !== TEAM_SECTION) return undefined;
      return { [scope]: { sessionId: 'session-1', status: 'paused', createdAt: 1, updatedAt: 1 } };
    },
    setSection() { return true; },
    listWorkers() { return rows; },
    updateWorker(id, patch) {
      const row = rows.find((candidate) => candidate.id === id);
      if (!row) return null;
      Object.assign(row, patch);
      return { ...row };
    },
  };
  const state = createTeamState({ store, now: () => 2000 });
  assert.equal(state.resumeTeam(scope).status, 'running');

  const timeoutOf = (id) => rows.find((row) => row.id === id).queuedStart.timeoutMs;
  assert.equal(timeoutOf('from-start'), 60_000, 'queuedStart is the first source');
  assert.equal(timeoutOf('from-history'), MAX_TIMEOUT_MS, 'an oversized history clamps down');
  assert.equal(timeoutOf('too-small'), MIN_WORKER_TIMEOUT_MS, 'a sub-second history clamps up');
  assert.equal(timeoutOf('illegal'), DEFAULT_TIMEOUT_MS, 'a non-numeric history falls back');
  assert.equal(timeoutOf('illegal-boolean'), DEFAULT_TIMEOUT_MS, 'a boolean is not a timeout');
  assert.equal(timeoutOf('illegal-array'), DEFAULT_TIMEOUT_MS, 'a one-element array is not a timeout');
  assert.equal(timeoutOf('legacy'), DEFAULT_TIMEOUT_MS, 'a row with no history falls back');
  assert.equal(timeoutOf('queued-small'), MIN_WORKER_TIMEOUT_MS);
  assert.equal(timeoutOf('queued-big'), MAX_TIMEOUT_MS);
  assert.equal(rows.find((row) => row.id === 'from-start').queuedStart.needsOriginalArgs, false,
    'a requeue still never replays per-turn argv');
  assert.equal(rows.find((row) => row.id === 'from-history').attempt, 2, 'a failed turn consumes one attempt');
  assert.equal(rows.find((row) => row.id === 'illegal').attempt, 2, 'an interrupted turn consumes one attempt');
  assert.equal(rows.find((row) => row.id === 'from-start').attempt, 1, 'a cancel does not');
  assert.equal(rows.find((row) => row.id === 'foreign').status, 'cancelled', 'another lead row is untouched');
  assert.equal(rows.find((row) => row.id === 'settled').status, 'idle', 'settled work is not requeued');
  for (const id of ['from-start', 'from-history', 'too-small', 'illegal', 'illegal-boolean', 'illegal-array', 'legacy']) {
    const row = rows.find((candidate) => candidate.id === id);
    assert.equal(row.status, 'queued');
    assert.equal(row.lastTimeoutMs, row.queuedStart.timeoutMs, 'the requeue writes the same history forward');
  }
});

test('markWorkerResult and markCoordination advance only their own watermarks', () => {
  const f = fixture(1000);
  const scope = 'team:default/lead:session-1';
  f.state.ensureTeam(scope, { sessionId: 'session-1', objective: 'ship' });
  f.state.updateTeam(scope, {
    status: 'waiting', dispatchRevision: 2, reviewedRevision: 2,
    coordinationRevision: 1, reviewedCoordinationRevision: 0,
  });

  f.tick(2000);
  const result = f.state.markWorkerResult(scope);
  assert.equal(result.dispatchRevision, 3);
  assert.equal(result.reviewedRevision, 2, 'the pump still has to review the new result');
  assert.equal(result.lastResultAt, 2000);
  assert.equal(result.coordinationRevision, 1);
  assert.equal(result.status, 'waiting');
  assert.equal(result.updatedAt, 2000);

  f.tick(3000);
  const coordination = f.state.markCoordination(scope);
  assert.equal(coordination.coordinationRevision, 2);
  assert.equal(coordination.dispatchRevision, 3, 'coordination is not a dispatch');
  assert.equal(coordination.updatedAt, 3000);
  assert.equal(f.state.markCoordination(scope, { delta: 3 }).coordinationRevision, 5);
  assert.equal(f.state.markCoordination(scope, { delta: 0 }).coordinationRevision, 5, 'zero writes nothing');
  assert.equal(f.state.markCoordination(scope, { delta: -2 }).coordinationRevision, 5);

  assert.equal(f.state.markWorkerResult('team:missing'), null);
  assert.equal(f.state.markCoordination('team:missing'), null);
  assert.equal(f.state.markWorkerResult(''), null);
  assert.equal(f.state.markCoordination(''), null);

  f.state.updateTeam(scope, { status: 'completed', reviewedRevision: 5, reviewedCoordinationRevision: 5 });
  assert.equal(f.state.markWorkerResult(scope), null, 'a completed snapshot stays frozen');
  assert.equal(f.state.markCoordination(scope), null);
});

test('workerScopeOf derives the dispatch scope and never invents one', () => {
  assert.equal(workerScopeOf({ teamProfileId: 'default', leadSessionId: 'lead-1' }), 'team:default/lead:lead-1');
  assert.equal(workerScopeOf({ teamProfileId: 'default', architectScope: 'arch-1', leadSessionId: 'lead-1' }),
    'team:default/architect:arch-1', 'the architect scope wins over the lead session');
  assert.equal(workerScopeOf({ leadSessionId: 'lead-1' }), 'lead:lead-1');
  assert.equal(workerScopeOf({ teamProfileId: 'default' }), 'team:default');
  assert.equal(workerScopeOf({ architectScope: 'arch-1' }), 'architect:arch-1');
  assert.equal(workerScopeOf({ id: 'worker-only', cwd: 'C:\\work' }), null, 'a worker id is not a scope');
  assert.equal(workerScopeOf({ teamProfileId: '   ', leadSessionId: '' }), null);
  assert.equal(workerScopeOf(null), null);
  assert.equal(workerScopeOf('junk'), null);
});

test('recoverTeams interrupts only running and waiting teams and bumps generation', () => {
  const f = fixture(1000);
  const scopes = {
    running: 'team:default/lead:running',
    waiting: 'team:default/lead:waiting',
    ready: 'team:default/lead:ready',
    paused: 'team:default/lead:paused',
    completed: 'team:default/lead:completed',
    failed: 'team:default/lead:failed',
  };
  for (const [key, scope] of Object.entries(scopes)) {
    f.state.ensureTeam(scope, { sessionId: key, objective: key });
    if (key !== 'running') f.state.updateTeam(scope, { status: key });
  }
  f.state.updateTeam(scopes.waiting, { pendingTurn: { prompt: 'continue', reserved: true } });

  f.tick(5000);
  const result = f.state.recoverTeams(5000);
  assert.equal(result.count, 2);
  assert.deepEqual(result.scopes.sort(), [scopes.running, scopes.waiting].sort());

  for (const scope of [scopes.running, scopes.waiting]) {
    const team = f.state.getTeam(scope);
    assert.equal(team.status, 'interrupted', scope);
    assert.equal(team.generation, 1, scope);
    assert.equal(team.pendingTurn, null, scope);
    assert.equal(team.error, RESTART_ERROR, scope);
    assert.equal(team.updatedAt, 5000, scope);
  }
  for (const [key, scope] of Object.entries(scopes)) {
    if (key === 'running' || key === 'waiting') continue;
    const team = f.state.getTeam(scope);
    assert.equal(team.status, key, `${scope} keeps its status`);
    assert.equal(team.generation, 0, `${scope} keeps its generation`);
    assert.equal(team.updatedAt, 1000, `${scope} was not touched`);
  }

  const second = f.state.recoverTeams(6000);
  assert.equal(second.count, 0, 'an interrupted team is not interrupted twice');
  assert.equal(f.state.getTeam(scopes.running).generation, 1);
});

test('recoverTeams defaults to the injected clock', () => {
  const f = fixture(1000);
  f.state.ensureTeam('team:default/lead:s', { sessionId: 's' });
  f.tick(3000);
  const result = f.state.recoverTeams();
  assert.equal(result.count, 1);
  assert.equal(f.state.getTeam('team:default/lead:s').updatedAt, 3000);
});

test('clearTeam drops one snapshot and reports whether it existed', () => {
  const f = fixture(1000);
  f.state.ensureTeam('team:default/lead:s', { sessionId: 's' });
  assert.equal(f.state.clearTeam('team:default/lead:s'), true);
  assert.equal(f.state.getTeam('team:default/lead:s'), null);
  assert.equal(f.state.clearTeam('team:default/lead:s'), false);
  assert.equal(f.state.clearTeam(''), false);
});

test('selectTeamWorkers matches the lead/architect owner and the team binding', () => {
  const workers = [
    { id: 'a', leadSessionId: 'lead-1', teamProfileId: 'team-1' },
    { id: 'b', leadSessionId: 'lead-2', teamProfileId: 'team-1' },
    { id: 'c', architectScope: 'arch-1', teamProfileId: 'team-1' },
    { id: 'd', leadSessionId: 'lead-1', teamProfileId: 'team-2' },
    { id: 'e' },
    { id: 'f', leadSessionId: 'lead-1' },
    null,
    'junk',
  ];
  const ids = (scope) => selectTeamWorkers(workers, scope).map((worker) => worker.id);

  assert.deepEqual(ids('team:team-1/lead:lead-1'), ['a', 'f']);
  assert.deepEqual(ids('team:team-1/architect:arch-1'), ['c']);
  assert.deepEqual(ids('lead:lead-1'), ['a', 'd', 'f']);
  assert.deepEqual(ids('global'), ['e'], 'a global scope only sees unowned rows');
  assert.deepEqual(ids('team:team-1'), ['a', 'b', 'c', 'f']);
  assert.deepEqual(teamScopeOwner('team:t/architect:a'), { teamProfileId: 't', architectScope: 'a', leadSessionId: null });
  assert.deepEqual(teamScopeOwner('global'), { teamProfileId: null, architectScope: null, leadSessionId: null });
});

test('normalizeTeams tolerates unknown shapes and caps the map', () => {
  const many = {};
  for (let index = 0; index < MAX_TEAMS + 3; index += 1) {
    many[`team:${index}`] = { status: 'completed', updatedAt: 100 + index };
  }
  const capped = normalizeTeams(many, 42);
  assert.equal(Object.keys(capped).length, MAX_TEAMS);
  assert.equal(capped['team:0'], undefined, 'the oldest snapshot is evicted');
  assert.ok(capped[`team:${MAX_TEAMS + 2}`], 'the newest snapshot is kept');

  const junk = normalizeTeams({
    'team:ok': { status: 'weird', round: -4, generation: 'nope', createdAt: 'bad' },
    bad: null,
    'team:empty': {},
  }, 42);
  assert.deepEqual(Object.keys(junk).sort(), ['team:empty', 'team:ok']);
  assert.equal(junk['team:ok'].status, 'running', 'an unknown status keeps createTeam\'s running default');
  assert.equal(junk['team:ok'].round, 1);
  assert.equal(junk['team:ok'].generation, 0);
  assert.equal(junk['team:ok'].createdAt, 42);
  assert.equal(junk['team:empty'].status, 'running');
  assert.equal(junk['team:empty'].createdAt, 42);
  assert.deepEqual(normalizeTeams(null, 42), {});
  assert.deepEqual(normalizeTeams('not a map', 42), {});
});

test('projectTurnEnd and projectTurnStart are pure, status-only and idempotent', () => {
  const running = { scope: 's', status: 'running', round: 3, generation: 2, dispatchRevision: 5, summary: null };
  assert.deepEqual(projectTurnEnd(running, { hasUnsettled: true }), { ...running, status: 'waiting' });
  assert.equal(running.status, 'running', 'the input snapshot is not mutated');
  assert.equal(projectTurnEnd(running, { hasUnsettled: false }), null, 'settled work does not fake a wait');
  assert.equal(projectTurnEnd(running), null, 'the unsettled flag defaults to false');

  const waiting = { ...running, status: 'waiting' };
  assert.equal(projectTurnEnd(waiting, { hasUnsettled: true }), null, 'a second end is a no-op');
  assert.deepEqual(projectTurnStart(waiting), { ...waiting, status: 'running' });
  assert.equal(projectTurnStart({ ...running }), null, 'an already running team needs no projection');

  for (const status of ['completed', 'paused', 'failed', 'interrupted', 'ready']) {
    const team = { ...running, status };
    assert.equal(projectTurnEnd(team, { hasUnsettled: true }), null, `turn end leaves ${status} alone`);
    assert.equal(projectTurnStart(team), null, `turn start leaves ${status} alone`);
  }
  for (const value of [null, undefined, 'junk', 42, []]) {
    assert.equal(projectTurnEnd(value, { hasUnsettled: true }), null);
    assert.equal(projectTurnStart(value), null);
  }
});

test('markTurnEnd writes waiting only for a running team with unsettled members', () => {
  const f = fixture(1000);
  const scope = 'team:default/lead:session-1';
  f.state.ensureTeam(scope, { sessionId: 'session-1', objective: 'ship' });
  f.state.updateTeam(scope, {
    round: 3, generation: 2, dispatchRevision: 4, reviewedRevision: 2, summary: 'old summary',
  });
  const seed = (id, status, extra = {}) => f.store.upsertWorker({
    id, name: id, agent: 'claude', model: 'default', cwd: 'C:\work', status,
    leadSessionId: 'session-1', teamProfileId: 'default', ...extra,
  });

  // No worker rows at all: nothing is unsettled, so the status is not faked.
  f.tick(1100);
  assert.equal(f.state.markTurnEnd(scope), null);
  assert.equal(f.state.getTeam(scope).status, 'running');
  assert.equal(f.state.getTeam(scope).updatedAt, 1000, 'a no-op does not touch the snapshot');

  // Each of these still needs a lead decision: they block `finish_team`.
  for (const status of ['running', 'queued', 'parked', 'failed', 'interrupted']) {
    seed(`worker-${status}`, status);
    f.tick(2000);
    const saved = f.state.markTurnEnd(scope);
    assert.equal(saved.status, 'waiting', `${status} keeps the team awake`);
    assert.equal(saved.dispatchRevision, 4, 'the turn boundary is not a dispatch');
    assert.equal(saved.reviewedRevision, 2);
    assert.equal(saved.round, 3, 'the round is unchanged');
    assert.equal(saved.generation, 2, 'the generation is unchanged');
    assert.equal(saved.summary, 'old summary', 'the summary is unchanged');
    assert.equal(saved.updatedAt, 2000);
    assert.equal(f.state.markTurnEnd(scope), null, 'a second end of the same turn is a no-op');
    f.state.updateTeam(scope, { status: 'running' });
  }

  // Settled rows (idle, explicitly cancelled/abandoned) do not fake a wait.
  f.store.updateWorker('worker-running', { status: 'idle' });
  f.store.updateWorker('worker-queued', { status: 'idle' });
  f.store.updateWorker('worker-parked', { status: 'idle' });
  f.store.updateWorker('worker-failed', { status: 'cancelled' });
  f.store.updateWorker('worker-interrupted', { status: 'cancelled', abandoned: true });
  f.tick(3000);
  assert.equal(f.state.markTurnEnd(scope), null, 'all members settled: the status keeps its value');
  assert.equal(f.state.getTeam(scope).status, 'running');
  assert.equal(f.state.getTeam(scope).updatedAt, 2000);

  assert.equal(f.state.markTurnEnd(''), null, 'an unusable scope records nothing');
  assert.equal(f.state.markTurnEnd('team:missing'), null, 'a scope without a snapshot is not created');
  assert.equal(f.state.getTeam('team:missing'), null);
});

test('markTurnEnd and markTurnStart never rewrite completed, paused or unknown scopes', () => {
  const f = fixture(1000);
  const scope = 'team:default/lead:session-2';
  const seed = (id, status) => f.store.upsertWorker({
    id, name: id, agent: 'claude', model: 'default', cwd: 'C:\work', status,
    leadSessionId: 'session-2', teamProfileId: 'default',
  });
  seed('live', 'running');

  for (const status of ['completed', 'paused', 'failed', 'interrupted', 'ready']) {
    f.state.ensureTeam(scope, { sessionId: 'session-2' });
    f.tick(2000);
    f.state.updateTeam(scope, { status, summary: status, error: null, generation: 4 });
    const before = f.state.getTeam(scope);
    assert.equal(before.updatedAt, 2000);
    assert.equal(f.state.markTurnEnd(scope), null, `${status} keeps its status on a turn end`);
    assert.equal(f.state.markTurnStart(scope), null, `${status} keeps its status on a turn start`);
    const team = f.state.getTeam(scope);
    assert.equal(team.status, status);
    assert.equal(team.updatedAt, before.updatedAt, `${status} was not rewritten`);
    assert.equal(team.generation, 4);
    assert.equal(team.summary, status);
  }

  // A dispatch only restarts `waiting`, never a decided status.
  f.state.updateTeam(scope, { status: 'paused' });
  f.state.markDispatch(scope);
  assert.equal(f.state.getTeam(scope).status, 'paused');
});
