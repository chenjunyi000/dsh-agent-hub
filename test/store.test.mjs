import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createStore, defaultProfile, defaultState, normalizeProfile, normalizeState, WORKER_LIVE_TOOL_LIMIT,
} from '../src/store.js';
import { MAX_TIMEOUT_MS } from '../src/constants.js';
import { MAX_TEAMS, MIN_WORKER_TIMEOUT_MS, TEAM_SECTION } from '../src/team-state.js';
import { DEFAULT_PROVIDERS } from '../src/providers.js';

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-store-'));
  return path.join(dir, 'state.json');
}

function sampleProfile(id = 'default') {
  return {
    ...defaultProfile(1000),
    id,
    name: 'Test setup',
    workers: [
      { id: 'worker-1', name: 'Builder', provider: 'claude', model: 'default', enabled: true },
      { id: 'worker-2', name: 'Reviewer', provider: 'codex', model: 'gpt-5.4', enabled: true },
    ],
    leadGuidance: 'Only review, do not edit.',
    maxParallel: 2,
  };
}

test('a missing state file starts from defaults', () => {
  const store = createStore({ file: tempFile(), now: () => 100 });
  const state = store.get();
  assert.equal(state.version, 1);
  assert.equal(state.defaults.agent, 'claude');
  assert.equal(state.profiles.length, 1);
  assert.equal(state.activeProfileId, 'default');
  assert.equal(state.runs.length, 0);
  assert.equal(store.activeProfile().id, 'default');
});

test('worker tool progress is bounded and sanitized, and recovery closes unfinished tools', (t) => {
  const file = tempFile();
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const store = createStore({ file });
  assert.deepEqual(store.upsertWorker({ id: 'legacy' }).liveTools, []);
  const oldTools = Array.from({ length: WORKER_LIVE_TOOL_LIMIT }, () => ({
    id: 'tool-' + randomUUID(), name: 'Read', status: 'done',
  }));
  const finished = { id: 'tool-' + randomUUID(), name: 'Bash', status: 'done' };
  const unfinished = { id: 'tool-' + randomUUID(), name: 'Tool', status: 'running' };
  const row = store.upsertWorker({
    id: 'worker', status: 'running', runId: 'active-run', resultRevision: 7,
    childReviewPending: ['child'],
    liveTools: [
      ...oldTools,
      { ...finished, output: 'secret-output' },
      { ...unfinished, name: 'secret-name', input: 'secret-argument', bearer: 'secret-bearer' },
      { ...unfinished, id: 'raw-secret-id' },
      { ...unfinished, status: 'waiting-for-approval' },
    ],
  });
  assert.deepEqual(row.liveTools, [...oldTools.slice(4), finished, unfinished]);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /secret/);

  const recovered = createStore({ file }).getWorker('worker');
  assert.equal(recovered.status, 'parked');
  assert.equal(recovered.resultRevision, 7);
  assert.deepEqual(recovered.childReviewPending, ['child']);
  assert.deepEqual(recovered.liveTools, [...row.liveTools.slice(0, -1), { ...unfinished, status: 'failed' }]);
});

test('persistent writes wake revision waiters only for changed commits, and reopening gives a new revision', async (t) => {
  const file = tempFile();
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const store = createStore({ file, now: () => 100 });
  const initial = store.getRevision();
  const controller = new AbortController();
  const waiting = store.waitForRevision(initial, { signal: controller.signal });
  const alsoWaiting = store.waitForRevision(initial);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 1);

  store.setSection('tasks', []);
  store.get();
  assert.equal(store.getRevision(), initial);
  store.upsertWorker({ id: 'changed', name: 'Worker', agent: 'claude', status: 'idle' });
  const changed = store.getRevision();
  assert.notEqual(changed, initial);
  assert.deepEqual(await Promise.all([waiting, alsoWaiting]), [changed, changed]);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  assert.equal(await store.waitForRevision(initial), changed);

  const reopened = createStore({ file, now: () => 100 });
  assert.equal(reopened.getWorker('changed').status, 'idle');
  assert.notEqual(reopened.getRevision(), changed);
});

test('runtime invalidation wakes revision waiters without accessing the state file', async (t) => {
  const file = tempFile();
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const store = createStore({ file, now: () => 100 });
  const state = store.get();
  const initial = store.getRevision();
  const controller = new AbortController();
  const waiting = store.waitForRevision(initial, { signal: controller.signal });

  store.invalidateRuntimeRevision();
  const changed = store.getRevision();
  assert.notEqual(changed, initial);
  assert.equal(await waiting, changed);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(store.get(), state);
  store.setSection('tasks', []);
  assert.equal(store.getRevision(), changed);

  store.dispose();
  store.invalidateRuntimeRevision();
  assert.equal(store.getRevision(), changed);
});

test('aborting a revision wait detaches its listener and disposing releases remaining waiters', async (t) => {
  const file = tempFile();
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const store = createStore({ file });
  const revision = store.getRevision();
  const controller = new AbortController();
  const wait = store.waitForRevision(revision, { signal: controller.signal });
  controller.abort();
  await assert.rejects(wait, { name: 'AbortError' });
  await assert.rejects(store.waitForRevision(revision, { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);

  const shutdown = new AbortController();
  const pending = store.waitForRevision(revision, { signal: shutdown.signal });
  store.dispose();
  assert.equal(await pending, revision);
  assert.equal(getEventListeners(shutdown.signal, 'abort').length, 0);
});

test('a failed section write keeps the previous connection assignment and context in memory and on disk', (t) => {
  const file = tempFile();
  t.after(() => {
    fs.rmSync(file, { force: true });
    fs.rmdirSync(path.dirname(file));
  });
  const store = createStore({ file });
  const previous = { tasks: { task: 'old' }, contextEpochs: { task: 'old-epoch' } };
  const next = { tasks: { task: 'new' }, contextEpochs: { task: 'new-epoch' } };
  store.setSection('connections', previous);
  const revision = store.getRevision();

  const write = t.mock.method(fs, 'writeFileSync', () => {
    throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' });
  });
  try {
    assert.throws(() => store.setSection('connections', next), { code: 'ENOSPC' });
  } finally {
    write.mock.restore();
  }

  assert.equal(store.getRevision(), revision);
  assert.deepEqual(store.getSection('connections'), previous);
  assert.deepEqual(createStore({ file }).getSection('connections'), previous);
  store.setDefaults({ agent: 'codex' });
  assert.deepEqual(createStore({ file }).getSection('connections'), previous);
  assert.deepEqual(store.setSection('connections', next), next);
  assert.deepEqual(createStore({ file }).getSection('connections'), next);
});

test('insertQueuedWorkers publishes one revision and preserves dependencies at capacity', async (t) => {
  const file = tempFile();
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const store = createStore({ file });
  store.upsertWorker({ id: 'dependency' });
  store.upsertWorker({ id: 'evict-first' });
  store.upsertWorker({ id: 'evict-second' });
  for (let i = 0; i < 57; i += 1) store.upsertWorker({ id: `running-${i}`, status: 'running' });
  const revision = store.getRevision();
  const wait = store.waitForRevision(revision);

  let writes = 0;
  const renameSync = fs.renameSync;
  const rename = t.mock.method(fs, 'renameSync', (source, target) => {
    writes += 1;
    assert.equal(store.getRevision(), revision);
    assert.equal(store.getWorker('A'), null);
    assert.equal(store.getWorker('B'), null);
    renameSync(source, target);
  });
  let created;
  try {
    created = store.insertQueuedWorkers([
      { id: 'A', status: 'queued', dependsOn: ['dependency'] },
      { id: 'B', status: 'queued', dependsOn: ['A'] },
    ]);
  } finally {
    rename.mock.restore();
  }
  assert.equal(writes, 1);
  assert.deepEqual(created.map(({ id }) => id), ['A', 'B']);
  assert.notEqual(await wait, revision);
  assert.equal(store.listWorkers(60).length, 60);
  assert.equal(store.getWorker('evict-first'), null);
  assert.equal(store.getWorker('evict-second'), null);
  assert.notEqual(store.getWorker('dependency'), null);
  assert.deepEqual(createStore({ file }).getWorker('B').dependsOn, ['A']);
});

test('insertQueuedWorkers rejects an oversized batch without evicting any rows', (t) => {
  const file = tempFile();
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const store = createStore({ file });
  store.upsertWorker({ id: 'settled' });
  for (let i = 0; i < 59; i += 1) store.upsertWorker({ id: `queued-${i}`, status: 'queued' });
  const revision = store.getRevision();
  assert.throws(() => store.insertQueuedWorkers([
    { id: 'A', status: 'queued' },
    { id: 'B', status: 'queued' },
  ]), /Too many active or queued workers/);
  assert.equal(store.getRevision(), revision);
  assert.equal(store.getWorker('A'), null);
  assert.equal(store.getWorker('B'), null);
  assert.notEqual(store.getWorker('settled'), null);
  assert.deepEqual(createStore({ file }).listWorkers(60), store.listWorkers(60));
});

test('setDefaults validates and persists', () => {
  const file = tempFile();
  const store = createStore({ file, now: () => 100 });
  const defaults = store.setDefaults({ agent: 'codex', model: 'gpt-5.4', checkAfterEachRound: true });
  assert.equal(defaults.agent, 'codex');
  assert.equal(defaults.model, 'gpt-5.4');
  assert.equal(defaults.checkAfterEachRound, true);
  assert.equal(defaults.classicTeamSetup, false, 'classic team setup defaults to off');

  const reloaded = createStore({ file, now: () => 200 });
  assert.equal(reloaded.get().defaults.agent, 'codex');
  assert.equal(reloaded.get().defaults.model, 'gpt-5.4');
  assert.throws(() => store.setDefaults({ agent: 'not-real' }), /default agent is not runnable/);
});

test('classicTeamSetup is a boolean default and survives a reload', () => {
  const file = tempFile();
  const store = createStore({ file, now: () => 100 });
  assert.equal(store.get().defaults.classicTeamSetup, false);
  assert.equal(defaultState(5).defaults.classicTeamSetup, false);

  const turnedOn = store.setDefaults({ classicTeamSetup: true });
  assert.equal(turnedOn.classicTeamSetup, true);
  assert.equal(turnedOn.agent, 'claude', 'one patch field leaves the rest alone');

  const reloaded = createStore({ file, now: () => 200 });
  assert.equal(reloaded.get().defaults.classicTeamSetup, true);

  const coerced = store.setDefaults({ classicTeamSetup: 'yes' });
  assert.equal(typeof coerced.classicTeamSetup, 'boolean');
  assert.equal(coerced.classicTeamSetup, false, 'non-boolean input is normalized to a boolean, not stored as-is');
  assert.equal(store.setDefaults({ classicTeamSetup: null }).classicTeamSetup, false);
});

test('defaults.effort is null, normalized and persisted', () => {
  const file = tempFile();
  const store = createStore({ file, now: () => 100 });
  assert.equal(store.get().defaults.effort, null, 'no effort means let the CLI decide');
  assert.equal(defaultState(5).defaults.effort, null);

  assert.equal(store.setDefaults({ effort: ' high ' }).effort, 'high');
  assert.equal(store.setDefaults({}).effort, 'high', 'a patch without effort keeps the stored one');

  const reloaded = createStore({ file, now: () => 200 });
  assert.equal(reloaded.get().defaults.effort, 'high');

  for (const value of ['turbo', 'highest', '', '   ', 3, {}, ['low'], true]) {
    assert.equal(store.setDefaults({ effort: value }).effort, null, JSON.stringify(value));
  }
  assert.equal(store.setDefaults({ effort: null }).effort, null);

  for (const level of ['low', 'medium', 'high', 'xhigh', 'max']) {
    assert.equal(store.setDefaults({ effort: level }).effort, level);
  }
  assert.equal(createStore({ file, now: () => 300 }).get().defaults.effort, 'max');
});

test('worker records carry an optional normalized effort', () => {
  const store = createStore({ file: tempFile(), now: () => 100 });
  const base = {
    id: 'worker-a',
    name: 'Builder',
    agent: 'claude',
    model: 'default',
    status: 'idle',
  };
  assert.equal(store.upsertWorker(base).effort, null);
  assert.equal(store.upsertWorker({ ...base, id: 'worker-b', effort: '  XHIGH ' }).effort, 'xhigh');
  assert.equal(store.upsertWorker({ ...base, id: 'worker-c', effort: 'turbo' }).effort, null);
  assert.equal(store.getWorker('worker-b').effort, 'xhigh', 'persisted, not just returned');
  assert.equal(store.updateWorker('worker-b', { effort: 'medium' }).effort, 'medium');
  assert.equal(store.updateWorker('worker-b', { effort: 'nope' }).effort, null);
  assert.equal(store.getWorker('worker-b').effort, null);
  assert.equal(store.listWorkers(10).find((row) => row.id === 'worker-c').effort, null);
});

test('worker retry/settlement fields normalize, persist and tolerate old records', () => {
  const file = tempFile();
  const store = createStore({ file, now: () => 1000 });
  const saved = store.upsertWorker({
    id: 'worker-meta',
    name: 'Builder',
    agent: 'claude',
    model: 'default',
    status: 'failed',
    attempt: 4,
    abandoned: true,
    parentWorker: 'P'.repeat(120),
    resultRevision: 7,
    timedOut: true,
    nudged: true,
    files: ['src/a.js'],
    readOnly: false,
    dependsOn: ['worker-a', 7, 'worker-b'],
  });
  assert.equal(saved.attempt, 4);
  assert.equal(saved.abandoned, true);
  assert.equal(saved.parentWorker.length, 80);
  assert.equal(saved.resultRevision, 7);
  assert.equal(saved.timedOut, true);
  assert.equal(saved.nudged, true);
  assert.deepEqual(saved.files, ['src/a.js']);
  assert.deepEqual(saved.dependsOn, ['worker-a', 'worker-b']);
  assert.equal(saved.readOnly, undefined, 'readOnly is kept only when true');

  const reloaded = createStore({ file, now: () => 2000 }).getWorker('worker-meta');
  assert.equal(reloaded.attempt, 4);
  assert.equal(reloaded.abandoned, true);
  assert.equal(reloaded.parentWorker.length, 80);
  assert.equal(reloaded.resultRevision, 7);
  assert.equal(reloaded.timedOut, true);
  assert.equal(reloaded.nudged, true);
  assert.deepEqual(reloaded.dependsOn, ['worker-a', 'worker-b']);

  // An old record with none of the fields gains neutral defaults instead of
  // failing to load.
  const legacy = store.upsertWorker({ id: 'worker-legacy', name: 'Old', agent: 'claude', status: 'idle' });
  assert.equal(legacy.attempt, 1);
  assert.equal(legacy.abandoned, false);
  assert.equal(legacy.parentWorker, null);
  assert.equal(legacy.resultRevision, 0);
  assert.equal(legacy.timedOut, false);
  assert.equal(legacy.nudged, false);
  assert.equal(legacy.dependsOn, undefined);

  const clamped = store.updateWorker('worker-legacy', {
    attempt: -3, resultRevision: -1, parentWorker: 7, abandoned: 'yes', timedOut: 'yes', nudged: 1,
  });
  assert.equal(clamped.attempt, 1, 'attempt is never below one');
  assert.equal(clamped.resultRevision, 0);
  assert.equal(clamped.parentWorker, null);
  assert.equal(clamped.abandoned, false, 'only a real boolean true marks abandonment');
  assert.equal(clamped.timedOut, false);
  assert.equal(clamped.nudged, false);
});

test('a worker keeps its last real turn timeout through settle and reload', () => {
  const file = tempFile();
  const store = createStore({ file, now: () => 1000 });
  const saved = store.upsertWorker({
    id: 'worker-timeout',
    name: 'Timeout worker',
    agent: 'claude',
    status: 'cancelled',
    abandoned: true,
    attempt: 2,
    lastTimeoutMs: 60_000,
  });
  assert.equal(saved.lastTimeoutMs, 60_000, 'the bound is visible on the row');
  assert.equal(saved.queuedStart, undefined, 'a settled row still has no queuedStart');

  const cancelled = store.updateWorker('worker-timeout', {
    status: 'cancelled', queuedStart: null, error: 'stopped by the lead',
  });
  assert.equal(cancelled.lastTimeoutMs, 60_000, 'cancel does not erase the history');
  assert.equal(cancelled.queuedStart, undefined);

  const reloaded = createStore({ file, now: () => 2000 }).getWorker('worker-timeout');
  assert.equal(reloaded.lastTimeoutMs, 60_000, 'the field survives a restart');
  assert.equal(reloaded.queuedStart, undefined);

  // Every settlement that can precede a team resume keeps the history.
  for (const status of ['failed', 'interrupted']) {
    const settled = store.updateWorker('worker-timeout', { status, queuedStart: null, error: `${status} turn` });
    assert.equal(settled.lastTimeoutMs, 60_000, `${status} does not erase the history`);
  }

  // A queued row still keeps `queuedStart` under the existing rules, and a
  // settlement drops it while the timeout history stays.
  const queued = store.upsertWorker({
    id: 'worker-queued-timeout',
    name: 'Queued',
    agent: 'claude',
    status: 'queued',
    lastTimeoutMs: 180_000,
    queuedStart: { timeoutMs: 180_000, needsOriginalArgs: true },
  });
  assert.deepEqual(queued.queuedStart, { timeoutMs: 180_000, needsOriginalArgs: true });
  const settled = store.updateWorker('worker-queued-timeout', { status: 'failed' });
  assert.equal(settled.queuedStart, undefined, 'the queuedStart rule is unchanged');
  assert.equal(settled.lastTimeoutMs, 180_000);

  // Only a value the launcher could have produced is history. Invalid values
  // are omitted, not clamped here; readers clamp, and an old row without the
  // field keeps its previous fallback.
  const invalid = [0, -1, 999, 1.5, '60000', 'not-a-number', MAX_TIMEOUT_MS + 1, NaN];
  for (const [index, value] of invalid.entries()) {
    const id = `worker-invalid-timeout-${index}`;
    const row = store.upsertWorker({
      id, name: id, agent: 'claude', status: 'failed', lastTimeoutMs: value,
    });
    assert.equal(Object.hasOwn(row, 'lastTimeoutMs'), false, `${String(value)} is not persisted`);
    assert.equal(Object.hasOwn(store.getWorker(id), 'lastTimeoutMs'), false);
  }
  const legacy = store.upsertWorker({
    id: 'worker-legacy-timeout', name: 'Legacy', agent: 'claude', status: 'cancelled',
  });
  assert.equal(Object.hasOwn(legacy, 'lastTimeoutMs'), false, 'an old row gains no field');
  assert.equal(Object.hasOwn(createStore({ file, now: () => 3000 }).getWorker('worker-legacy-timeout'), 'lastTimeoutMs'), false);

  // The lower bound is inclusive and is the same source as the requeue clamp.
  assert.equal(store.updateWorker('worker-legacy-timeout', { lastTimeoutMs: MIN_WORKER_TIMEOUT_MS }).lastTimeoutMs, 1_000);
});

test('session architect keeps optional agent, model and effort metadata', () => {
  const base = sampleProfile();
  const kept = normalizeProfile({
    ...base,
    architect: { mode: 'session', agent: 'codex', model: 'gpt-5.4', effort: ' high ' },
  });
  assert.deepEqual(kept.architect, { mode: 'session', agent: 'codex', providerId: null, model: 'gpt-5.4', effort: 'high' });

  const blank = normalizeProfile({ ...base, architect: { mode: 'session' } });
  assert.deepEqual(blank.architect, { mode: 'session', agent: null, providerId: null, model: null, effort: null });
  assert.deepEqual(normalizeProfile({ ...base, architect: { mode: 'session', model: '   ' } }).architect.model, null);

  const unknown = normalizeProfile({
    ...base,
    architect: { mode: 'session', agent: 'not-real', model: 'gpt-5.4' },
  });
  assert.equal(unknown.architect.agent, null, 'an unknown agent becomes null instead of throwing');
  assert.equal(unknown.architect.model, 'gpt-5.4', 'metadata survives an unusable agent');

  const detectOnly = normalizeProfile({ ...base, architect: { mode: 'session', agent: 'kimi' } });
  assert.equal(detectOnly.architect.agent, 'kimi', 'session mode needs no runnable adapter');

  const cli = normalizeProfile({ ...base, architect: { mode: 'cli', agent: 'claude', model: 'default', effort: 'low' } });
  assert.deepEqual(cli.architect, { mode: 'cli', agent: 'claude', providerId: null, model: 'default', effort: 'low' });
  assert.throws(() => normalizeProfile({ ...base, architect: { mode: 'cli', agent: 'harbor' } }), /not runnable/);
  // A harness whose turn runs through a protocol driver may lead (the reference's `HARNESSES`).
  assert.equal(normalizeProfile({ ...base, architect: { mode: 'cli', agent: 'kimi' } }).architect.agent, 'kimi');
  assert.throws(() => normalizeProfile({ ...base, architect: { mode: 'cli' } }), /not runnable/);
});

test('saveProfiles normalizes, activates and survives a reload', () => {
  const file = tempFile();
  const store = createStore({ file, now: () => 100 });
  const state = store.saveProfiles([
    sampleProfile('default'),
    { ...sampleProfile('review'), name: 'Review team', workers: [{ name: 'Reviewer', provider: 'codex', model: 'default' }] },
  ], 'review');
  assert.equal(state.profiles.length, 2);
  assert.equal(state.activeProfileId, 'review');
  assert.equal(state.profiles[0].workers[0].provider, 'claude');
  assert.equal(state.profiles[1].workers[0].name, 'Reviewer');

  const reloaded = createStore({ file, now: () => 200 });
  assert.equal(reloaded.get().profiles.length, 2);
  assert.equal(reloaded.activeProfile().name, 'Review team');
  assert.throws(() => store.saveProfiles([], 'x'), /at least one/);
});

test('profiles, defaults and architect history retain their native reasoning IDs', () => {
  const file = tempFile();
  const store = createStore({ file, now: () => 100 });
  const leadEffort = 'Vendor_Turbo_' + 'A'.repeat(51);
  store.saveProfiles([{
    ...sampleProfile(),
    architect: { mode: 'cli', agent: 'opencode', model: 'vendor/lead', effort: leadEffort },
    workers: [
      { provider: 'codex', model: 'default', effort: 'Custom_Max' },
      { provider: 'pi', model: 'default', effort: 'off' },
    ],
  }], 'default');
  store.setDefaults({ agent: 'opencode', effort: 'Vendor_Standard' });
  store.recordArchitectRun({ goal: 'Preserve the previous selection', agent: 'opencode', effort: leadEffort, ok: true });

  const loaded = createStore({ file, now: () => 200 });
  assert.equal(loaded.get().defaults.effort, 'Vendor_Standard');
  assert.equal(loaded.activeProfile().architect.effort, leadEffort);
  assert.deepEqual(loaded.activeProfile().workers.map(worker => worker.effort), ['Custom_Max', 'off']);
  assert.equal(loaded.get().architectRuns.at(-1).effort, leadEffort);
  assert.equal(normalizeProfile({
    architect: { mode: 'cli', agent: 'opencode', effort: ' Vendor_Turbo ' },
  }).architect.effort, null);
});

test('normalizeProfile rejects unknown or detect-only workers and caps fields', () => {
  const base = sampleProfile();
  assert.throws(() => normalizeProfile({ ...base, workers: [{ provider: 'not-real' }] }), /unknown agent/);
  assert.throws(() => normalizeProfile({ ...base, workers: [{ provider: 'harbor' }] }), /cannot run as a worker/);
  assert.deepEqual(normalizeProfile({ ...base, workers: [{ provider: 'kimi' }] }).workers.map((worker) => worker.provider), ['kimi']);
  assert.throws(() => normalizeProfile({ ...base, workers: Array.from({ length: 25 }, () => ({ provider: 'claude' })) }), /at most 24/);
  const normalized = normalizeProfile({
    ...base,
    id: undefined,
    workers: [],
    leadGuidance: '   ',
  }, 500);
  assert.equal(normalized.leadGuidance, '');
  assert.equal(normalized.updatedAt, 1000);
  assert.ok(normalized.id.startsWith('profile-'));
});

test('profile workers carry an optional normalized effort', () => {
  const base = sampleProfile();
  const normalized = normalizeProfile({
    ...base,
    workers: [
      { provider: 'claude', model: 'default', effort: '  XHIGH ' },
      { provider: 'codex', model: 'gpt-5.4', effort: 'turbo!' },
    ],
  }, 500);
  assert.equal(normalized.workers[0].effort, 'xhigh');
  assert.equal(normalized.workers[1].effort, null);
  const reloaded = normalizeProfile(JSON.parse(JSON.stringify(normalized)), 500);
  assert.equal(reloaded.workers[0].effort, 'xhigh', 'effort survives a profile round trip');
});

test('profiles can be upserted, activated and deleted', () => {
  const store = createStore({ file: tempFile(), now: () => 100 });
  store.saveProfiles([sampleProfile()], 'default');
  const next = store.upsertProfile({ ...sampleProfile('extra'), name: 'Extra' });
  assert.equal(next.id, 'extra');
  assert.equal(store.get().activeProfileId, 'extra');
  store.activateProfile('default');
  assert.equal(store.activeProfile().id, 'default');
  const afterDelete = store.deleteProfile('extra');
  assert.equal(afterDelete.profiles.length, 1);
  assert.throws(() => store.deleteProfile('default'), /last team profile/);
});

test('runs are recorded, updated, listed and persist', () => {
  const file = tempFile();
  const store = createStore({ file, now: () => 100 });
  const run = store.recordRun({ id: 'run-1', agent: 'claude', promptPreview: 'hello', status: 'running' });
  assert.equal(run.id, 'run-1');
  assert.equal(store.listRuns(10)[0].status, 'running');
  store.updateRun('run-1', { status: 'done', outputPreview: 'ok' });
  assert.equal(store.listRuns(10)[0].status, 'done');
  assert.equal(store.updateRun('missing', { status: 'done' }), null);

  const reloaded = createStore({ file, now: () => 200 });
  assert.equal(reloaded.listRuns(10)[0].outputPreview, 'ok');
});

test('a corrupt file is backed up and replaced by defaults', () => {
  const file = tempFile();
  fs.writeFileSync(file, '{not json', 'utf8');
  const store = createStore({ file, now: () => 100 });
  assert.equal(store.get().defaults.agent, 'claude');
  const backups = fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith('state.json.bad-'));
  assert.equal(backups.length, 1);
});

test('defaultState and stats expose the expected shape', () => {
  const store = createStore({ file: tempFile(), now: () => 100 });
  const stats = store.stats();
  assert.equal(stats.profiles, 1);
  assert.equal(stats.workers, 2);
  assert.equal(stats.catalog, 21);
  assert.ok(stats.runnable >= 7);
  assert.equal(defaultState(5).runs.length, 0);
});

test('normalizeState appends a provider added after the state was saved', () => {
  const saved = defaultState(100).providers.filter((row) => row.id !== 'minimax');
  const state = normalizeState({ version: 1, providers: saved }, 100);
  assert.deepEqual(state.providers.slice(0, saved.length).map((row) => row.id), saved.map((row) => row.id));
  assert.equal(state.providers.length, DEFAULT_PROVIDERS.length);
  assert.ok(state.providers.some((row) => row.id === 'minimax'));
  assert.equal(state.providers.at(-1).id, 'minimax');
});

test('defaults.providerId is null for legacy states, validated and persisted', () => {
  const file = tempFile();
  fs.writeFileSync(file, JSON.stringify({ version: 1, defaults: { agent: 'claude', model: 'claude-sonnet-4-5' } }), 'utf8');
  const legacy = createStore({ file, now: () => 100 });
  assert.equal(legacy.get().defaults.providerId, null, 'a legacy state file loads without the provider dimension');
  assert.equal(defaultState(1).defaults.providerId, null);

  const chosen = legacy.setDefaults({ providerId: ' glm ' });
  assert.equal(chosen.providerId, 'glm', 'a row owned by the default harness is kept');
  assert.equal(chosen.agent, 'claude', 'one patch field leaves the rest alone');
  assert.equal(createStore({ file, now: () => 200 }).get().defaults.providerId, 'glm', 'persisted');

  // A row owned by another harness, or an unknown id, is cleared instead of throwing.
  assert.equal(legacy.setDefaults({ agent: 'codex' }).providerId, null, 'switching the agent clears it');
  assert.equal(legacy.setDefaults({ providerId: 'glm' }).providerId, null, 'glm belongs to claude, not codex');
  assert.equal(legacy.setDefaults({ providerId: 'not-a-provider' }).providerId, null);
  assert.equal(legacy.setDefaults({ providerId: 7 }).providerId, null);
  assert.equal(legacy.setDefaults({ agent: 'claude', providerId: 'mimo' }).providerId, 'mimo');
  assert.equal(legacy.setDefaults({ providerId: null }).providerId, null);
  assert.equal(legacy.setDefaults({}).providerId, null, 'a patch without providerId keeps the stored null');

  // Disabling the row keeps the saved choice; env selection is what skips it.
  legacy.saveProviders(legacy.getProviders().map((row) => (row.id === 'mimo' ? { ...row, enabled: false } : row)));
  assert.equal(legacy.setDefaults({ providerId: 'mimo' }).providerId, 'mimo');
});

test('profile architect and workers carry a validated providerId', () => {
  const base = defaultProfile(1000);
  const cli = normalizeProfile({ ...base, architect: { mode: 'cli', agent: 'claude', providerId: 'glm' } });
  assert.equal(cli.architect.providerId, 'glm');
  assert.equal(cli.architect.agent, 'claude');
  assert.equal(
    normalizeProfile({ ...base, architect: { mode: 'cli', agent: 'codex', providerId: 'glm' } }).architect.providerId,
    null,
    'codex does not own the GLM row',
  );
  assert.equal(
    normalizeProfile({ ...base, architect: { mode: 'cli', agent: 'claude', providerId: 'not-a-provider' } }).architect.providerId,
    null,
  );

  const workers = normalizeProfile({
    ...base,
    workers: [
      { provider: 'claude', model: 'default', providerId: 'glm' },
      { provider: 'codex', model: 'default', providerId: 'glm' },
      { provider: 'claude', model: 'default' },
    ],
  }).workers;
  assert.equal(workers[0].providerId, 'glm', '`provider` stays the agent, `providerId` is the row');
  assert.equal(workers[0].provider, 'claude');
  assert.equal(workers[1].providerId, null);
  assert.equal(workers[2].providerId, null);

  const file = tempFile();
  const store = createStore({ file, now: () => 100 });
  const saved = store.saveProfiles([{
    ...base,
    architect: { mode: 'cli', agent: 'claude', providerId: 'glm' },
    workers: [{ provider: 'claude', providerId: 'mimo' }],
  }], 'default');
  assert.equal(saved.profiles[0].architect.providerId, 'glm');
  assert.equal(saved.profiles[0].workers[0].providerId, 'mimo');

  const reloaded = createStore({ file, now: () => 200 });
  assert.equal(reloaded.activeProfile().architect.providerId, 'glm');
  assert.equal(reloaded.activeProfile().workers[0].providerId, 'mimo', 'survives a reload');
});

/* ------------------------------------------------------------ team snapshots */

test('the teams section defaults to an empty map and normalizes snapshots', () => {
  const store = createStore({ file: tempFile(), now: () => 1000 });
  assert.deepEqual(store.getSection(TEAM_SECTION), {});
  assert.deepEqual(store.get().teams, {}, 'defaultState carries the section');

  const scope = 'team:default/lead:session-1';
  const saved = store.setSection(TEAM_SECTION, {
    [scope]: {
      sessionId: 'session-1',
      status: 'running',
      objective: 'ship it',
      round: 2,
      generation: 1,
      dispatchRevision: 4,
      reviewedRevision: 3,
    },
    junk: 'not a team',
    orphan: null,
  });
  assert.deepEqual(Object.keys(saved), [scope], 'unknown rows are dropped');
  assert.equal(saved[scope].scope, scope);
  assert.equal(saved[scope].status, 'running');
  assert.equal(saved[scope].summary, null);
  assert.equal(saved[scope].error, null);
  assert.equal(saved[scope].createdAt, 1000);
  assert.equal(saved[scope].updatedAt, 1000);
  assert.equal(saved[scope].round, 2);
  assert.equal(saved[scope].generation, 1);
  assert.equal(saved[scope].dispatchRevision, 4);
  assert.equal(saved[scope].reviewedRevision, 3);
  assert.deepEqual(saved[scope].config, {});
  assert.equal(saved[scope].pendingTurn, null);
});

test('a legacy state gains the teams section and snapshots survive a reload', () => {
  const file = tempFile();
  fs.writeFileSync(file, JSON.stringify({ version: 1, workers: [] }), 'utf8');
  const legacy = createStore({ file, now: () => 100 });
  assert.deepEqual(legacy.getSection(TEAM_SECTION), {}, 'a legacy file gains the empty map');

  const scope = 'team:default/lead:session-1';
  legacy.setSection(TEAM_SECTION, { [scope]: { status: 'completed', summary: 'done', dispatchRevision: 2 } });
  const reloaded = createStore({ file, now: () => 200 });
  const team = reloaded.getSection(TEAM_SECTION)[scope];
  assert.equal(team.status, 'completed');
  assert.equal(team.summary, 'done');
  assert.equal(team.dispatchRevision, 2);
  assert.equal(team.round, 1, 'createTeam defaults fill a sparse stored row');
  assert.equal(team.createdAt, 100, 'the write clock stamped the sparse row');

  // A hand-written row with no timestamps is stamped by the load clock.
  const rawFile = tempFile();
  fs.writeFileSync(rawFile, JSON.stringify({
    version: 1,
    workers: [],
    teams: { [scope]: { status: 'completed', summary: 'legacy', dispatchRevision: 2 } },
  }), 'utf8');
  const stamped = createStore({ file: rawFile, now: () => 300 });
  assert.equal(stamped.getSection(TEAM_SECTION)[scope].createdAt, 300);
  assert.equal(stamped.getSection(TEAM_SECTION)[scope].updatedAt, 300);
});

test('the teams section is capped, tolerant and never throws', () => {
  const many = {};
  for (let index = 0; index < MAX_TEAMS + 10; index += 1) {
    many[`team:${index}/lead:s`] = { status: 'completed', updatedAt: index };
  }
  const normalized = normalizeState({ teams: many }, 1000);
  assert.equal(Object.keys(normalized.teams).length, MAX_TEAMS);
  assert.equal(normalized.teams['team:0/lead:s'], undefined, 'the oldest snapshots are evicted');
  assert.ok(normalized.teams[`team:${MAX_TEAMS + 9}/lead:s`], 'the newest snapshots are kept');

  const garbage = normalizeState({ teams: { good: { status: 'weird', round: -2 }, bad: 7, other: [] } }, 1000);
  assert.deepEqual(Object.keys(garbage.teams), ['good']);
  assert.equal(garbage.teams.good.status, 'running');
  assert.equal(garbage.teams.good.round, 1);
  assert.deepEqual(normalizeState({ teams: 'nope' }, 1000).teams, {});
  assert.deepEqual(normalizeState({}, 1000).teams, {});
});

test('a keyed checkpoint keeps its key across a reload', () => {
  const file = tempFile();
  const store = createStore({ file, now: () => 1000 });
  store.upsertWorker({ id: 'worker-1', name: 'Builder', status: 'idle', provider: 'claude', model: 'default' });
  store.updateWorker('worker-1', {
    checkpoint: { summary: 's', next: 'n', blocker: '', at: 1000, key: 'k1' },
  });
  const reopened = createStore({ file, now: () => 2000 });
  assert.equal(reopened.getWorker('worker-1').checkpoint.key, 'k1');
  assert.equal(reopened.getWorker('worker-1').checkpoint.summary, 's');

  reopened.updateWorker('worker-1', {
    checkpoint: { summary: 's', next: 'n', blocker: '', at: 2000 },
  });
  assert.equal('key' in reopened.getWorker('worker-1').checkpoint, false);
});
