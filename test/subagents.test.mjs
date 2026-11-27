/**
 * Offline tests for the sub-worker roster and dependency graph.
 *
 * No CLI, no network, no disk (except the one test that proves the shipped
 * store tolerates a section it does not know yet).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSubagents } from '../src/subagents.js';
import { createStore } from '../src/store.js';

test('batch dispatch validates the parent scope and is atomic and idempotent after reloading', () => {
  const store = makeStore();
  store.getWorker = (id) => id === 'writer' ? { files: ['src'] } : { files: ['src'], approval: 'plan' };
  const roster = createSubagents({ store });
  const task = (key, files, options = {}) => ({ key, name: key, task: `Inspect ${key}`, files, ...options });
  for (const files of [undefined, [], ['SRC/app.js'], ['srcx/index.js'], ['src/../README'], ['src/*.js'], ['C:/src']]) {
    assert.throws(() => roster.dispatch('writer', [task('valid', ['src/routes/']), task('bad', files)]));
    assert.deepEqual(roster.roster('writer'), []);
  }
  assert.throws(() => roster.dispatch('reader', [task('write', ['src'])]), /read-only worker/);
  const valid = [task('valid', ['src/routes/[slug]/']), task('read', ['README.md'], { readOnly: true })];
  const first = roster.dispatch('writer', valid);
  assert.deepEqual(first.workers.map(({ files }) => files), [['src/routes/[slug]'], ['README.md']]);
  assert.equal(first.workers[1].readOnly, true);
  const reopened = createSubagents({ store });
  assert.deepEqual(reopened.dispatch('writer', valid).duplicates, first.workers.map(({ id }) => id));
  assert.throws(() => reopened.dispatch('writer', [task('new', ['src']), { ...valid[0], task: 'Changed task' }]), /different request/);
  assert.equal(reopened.roster('writer').length, 2);
  assert.equal(reopened.dispatch('reader', [valid[1]]).workers.length, 1, 'keys are per parent');
});

test('a queued writer waits for overlapping reservations while sibling readers stay eligible', () => {
  const store = makeStore();
  store.getWorker = () => ({ cwd: 'D:/workspace', files: [] });
  const roster = createSubagents({ store });
  const task = (key, files, options = {}) => ({ key, name: key, task: key, files, ...options });
  const [first, second, reader, independent] = roster.dispatch('worker', [
    task('first', ['src']), task('second', ['SRC/main.js']), task('reader', ['src'], { readOnly: true }),
    task('independent', ['srcx']),
  ]).workers;
  const dependent = roster.dispatch('worker', [task('dependent', ['docs'], { dependsOn: [second.id] })]).workers[0];
  roster.assign(first.id, first.task);
  assert.equal(roster.nextReady('worker').id, reader.id);
  roster.assign(reader.id, reader.task);
  assert.equal(roster.nextReady('worker').id, independent.id);
  assert.throws(() => roster.assign(second.id, second.task), /holds this file scope/);
  roster.complete(first.id);
  assert.equal(roster.nextReady('worker').id, second.id);
  roster.assign(second.id, second.task);
  assert.equal(roster.nextReady('worker').id, independent.id);
  roster.assign(independent.id, independent.task);
  roster.complete(second.id);
  assert.equal(roster.nextReady('worker').id, dependent.id);
});

test('replacements preserve results, reject stopped work, and cap each retry chain at three assignments', () => {
  const store = makeStore();
  const roster = createSubagents({ store });
  const task = (key, options = {}) => ({ key, name: key, task: key, files: [], ...options });
  const [initial, stopped, queued] = roster.dispatch('worker', [task('initial'), task('stopped'), task('queued')]).workers;
  const foreign = roster.dispatch('other', [task('foreign')]).workers[0];
  roster.cancel(stopped.id);
  roster.complete(initial.id);
  roster.complete(foreign.id);
  assert.throws(() => roster.dispatch('worker', [task('bad', { replaces: stopped.id })]), /cancelled/);
  assert.throws(() => roster.dispatch('worker', [task('bad', { replaces: queued.id })]), /failed worker or a completed result/);
  assert.throws(() => roster.dispatch('worker', [task('bad', { replaces: foreign.id })]), /this roster/);
  assert.throws(() => roster.dispatch('worker', [task('bad', { replaceReason: 'check failed' })]), /requires replaces/);
  const retry = task('retry', { replaces: initial.id, replaceReason: 'output missed the expected line' });
  assert.throws(() => roster.dispatch('worker', [retry, task('bad', { replaces: initial.id })]), /already replaced/);
  assert.equal(roster.roster('worker')[0].abandoned, undefined, 'a rejected batch preserves the old result');
  const second = roster.dispatch('worker', [retry]).workers[0];
  assert.equal(roster.roster('worker')[0].status, 'done');
  assert.equal(roster.roster('worker')[0].replacedBy, second.id);
  assert.equal(second.replaceReason, 'output missed the expected line');
  roster.complete(second.id, { ok: false, reason: 'checks failed' });

  const reopened = createSubagents({ store });
  assert.deepEqual(reopened.dispatch('worker', [retry]).duplicates, [second.id]);
  const third = reopened.dispatch('worker', [task('third', { replaces: second.id })]).workers[0];
  reopened.complete(third.id, { ok: false });
  assert.throws(() => reopened.dispatch('worker', [task('fourth', { replaces: third.id })]), /first try and two retries/);
  assert.throws(() => reopened.dispatch('worker', [task('fork', { replaces: initial.id })]), /already replaced/);
});

test('a replacement has its own dependency identity, preserving tasks that referred to the failed worker', () => {
  const roster = createSubagents({ store: makeStore() });
  const task = (key, options = {}) => ({ key, name: key, task: key, files: [], ...options });
  const original = roster.dispatch('worker', [task('original')]).workers[0];
  const dependent = roster.dispatch('worker', [task('dependent', { dependsOn: [original.id] })]).workers[0];
  roster.complete(original.id, { ok: false });
  const replacement = roster.dispatch('worker', [task('replacement', { replaces: original.id })]).workers[0];
  const newDependent = roster.dispatch('worker', [task('new-dependent', { dependsOn: [replacement.id] })]).workers[0];
  roster.complete(replacement.id);
  assert.equal(roster.roster('worker').find(({ id }) => id === dependent.id).status, 'blocked');
  assert.equal(roster.nextReady('worker').id, newDependent.id);
});

test('reloaded cross-harness attempts consume the same budget as explicit replacements', () => {
  const store = makeStore();
  const roster = createSubagents({ store });
  const assignment = { key: 'first', name: 'First', task: 'Run the check', files: [] };
  const first = roster.dispatch('worker', [assignment]).workers[0];
  roster.assign(first.id, first.task);
  assert.equal(roster.restaff(first.id, { provider: 'codex', model: 'shared' }, 'cannot start').failovers, 1);
  const reopened = createSubagents({ store });
  assert.equal(reopened.restaff(first.id, { provider: 'pi', model: 'shared' }, 'transport failed').failovers, 2);
  assert.equal(reopened.restaff(first.id, { provider: 'opencode', model: 'shared' }, 'transport failed'), null);
  reopened.complete(first.id, { ok: false });
  assert.throws(() => reopened.dispatch('worker', [{ ...assignment, key: 'retry', replaces: first.id }]), /first try and two retries/);
});

const ROW_KEYS = [
  'id', 'parentId', 'name', 'provider', 'providerId', 'model', 'effort', 'status',
  'dependsOn', 'task', 'reason', 'checkpoint', 'updatedAt',
];

/** Map-backed fake store: deep clones in and out, no disk. */
function makeStore(initial = {}, { defaults = null, providers = null } = {}) {
  const sections = new Map(Object.entries(structuredClone(initial)));
  return {
    sections,
    getSection(name) {
      return sections.has(name) ? structuredClone(sections.get(name)) : undefined;
    },
    setSection(name, value) {
      sections.set(name, structuredClone(value));
      return structuredClone(value);
    },
    get() {
      return {
        defaults: defaults ?? { agent: 'claude', model: 'default', providerId: null },
        providers: providers ?? [],
      };
    },
  };
}

/** A store whose section list is fixed, like the shipped store.js (unknown → throws). */
function makeStrictStore() {
  return {
    getSection() {
      return undefined;
    },
    setSection(name) {
      throw new Error(`unknown state section "${name}"`);
    },
  };
}

function makeClock(start = 1_700_000_000_000) {
  let value = start;
  return {
    now: () => value,
    advance(ms = 1_000) {
      value += ms;
      return value;
    },
  };
}

function legacyRow(overrides = {}) {
  return {
    id: 'sub-legacy0001',
    parentId: 'worker-1',
    name: 'Legacy',
    provider: 'claude',
    providerId: null,
    model: 'default',
    effort: null,
    status: 'idle',
    task: '',
    reason: null,
    dependsOn: [],
    checkpoint: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

test('spawn records an idle row, persists it and returns the documented view', () => {
  const store = makeStore();
  const clock = makeClock();
  const sub = createSubagents({ store, now: clock.now });

  const row = sub.spawn('worker-1', { name: 'Docs', agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' });
  assert.deepEqual(Object.keys(row).sort(), [...ROW_KEYS].sort());
  assert.match(row.id, /^sub-[A-Za-z0-9]{10}$/);
  assert.equal(row.parentId, 'worker-1');
  assert.equal(row.name, 'Docs');
  assert.equal(row.provider, 'codex');
  assert.equal(row.providerId, null);
  assert.equal(row.model, 'gpt-6.2-sol');
  assert.equal(row.effort, 'high');
  assert.equal(row.status, 'idle');
  assert.deepEqual(row.dependsOn, []);
  assert.equal(row.task, '');
  assert.equal(row.reason, null);
  assert.equal(row.checkpoint, null);
  assert.equal(row.updatedAt, clock.now());

  const persisted = store.getSection('subagents');
  assert.equal(persisted.length, 1);
  assert.deepEqual(persisted[0], {
    id: row.id,
    parentId: 'worker-1',
    name: 'Docs',
    provider: 'codex',
    providerId: null,
    model: 'gpt-6.2-sol',
    effort: 'high',
    status: 'idle',
    task: '',
    reason: null,
    dependsOn: [],
    checkpoint: null,
    createdAt: clock.now(),
    updatedAt: clock.now(),
  });
  assert.deepEqual(sub.roster('worker-1'), [row]);
  assert.deepEqual(sub.roster('worker-2'), []);
});

test('spawn resolves the harness behind a GLM/MiMo row and the saved default', () => {
  const store = makeStore({}, {
    defaults: { agent: 'claude', model: 'claude-opus-5', providerId: null },
  });
  const sub = createSubagents({ store, now: makeClock().now });

  // Agent 'glm' is an alias row of the Claude harness: provider stays claude.
  const glm = sub.spawn('worker-1', { name: 'GLM worker', agent: 'glm' });
  assert.equal(glm.provider, 'claude');
  assert.equal(glm.providerId, 'glm');
  assert.equal(glm.model, 'claude-opus-5');

  // An explicit providerId wins when it belongs to the harness.
  assert.equal(sub.spawn('worker-1', { name: 'MiMo', providerId: 'mimo' }).providerId, 'mimo');
  // An unknown or mismatched row is nulled, never an error.
  assert.equal(sub.spawn('worker-1', { name: 'Bad row', providerId: 'kimi' }).providerId, null);
});

test('subagent reasoning IDs remain exact after reloading the roster', () => {
  const store = makeStore();
  const sub = createSubagents({ store });
  const row = sub.spawn('worker-1', { name: 'Native', agent: 'opencode', effort: 'Vendor_Turbo' });
  assert.equal(row.effort, 'Vendor_Turbo');
  const padded = sub.spawn('worker-1', { name: 'Invalid', agent: 'opencode', effort: ' Vendor_Turbo ' });
  assert.equal(padded.effort, null);
  assert.deepEqual(createSubagents({ store }).roster('worker-1').map(worker => worker.effort), ['Vendor_Turbo', null]);
});

test('spawn validates the spec: name, agent, harness, deps, depth and caps', () => {
  const sub = createSubagents({ store: makeStore(), now: makeClock().now });

  assert.throws(() => sub.spawn('', { name: 'x' }), /parentId must not be empty/);
  assert.throws(() => sub.spawn('worker-1', {}), /name is required/);
  assert.throws(() => sub.spawn('worker-1', { name: '   ' }), /name must not be empty/);
  assert.throws(() => sub.spawn('worker-1', { name: 'N'.repeat(81) }), /name must be at most 80/);
  assert.throws(() => sub.spawn('worker-1', { name: 'x', agent: 'nope' }), /unknown agent/);
  assert.throws(() => sub.spawn('worker-1', { name: 'x', agent: 'harbor' }), /no verified headless adapter/);
  assert.throws(() => sub.spawn('worker-1', { name: 'x', dependsOn: 'a' }), /dependsOn must be an array/);
  assert.throws(() => sub.spawn('worker-1', { name: 'x', dependsOn: ['ghost'] }), /unknown dependency/);

  const other = sub.spawn('worker-2', { name: 'Other parent' });
  assert.throws(() => sub.spawn('worker-1', { name: 'x', dependsOn: [other.id] }), /belongs to another parent/);

  // One level deep: a sub-worker cannot start sub-workers.
  const child = sub.spawn('worker-1', { name: 'Child' });
  assert.throws(() => sub.spawn(child.id, { name: 'Grandchild' }), /cannot start sub-workers/);

  // At most 8 per parent.
  for (let index = 1; index < 8; index += 1) {
    sub.spawn('worker-1', { name: `Extra ${index}` });
  }
  assert.equal(sub.roster('worker-1').length, 8);
  assert.throws(() => sub.spawn('worker-1', { name: 'One too many' }), /at most 8 sub-workers/);
});

test('spawn refuses past 200 rows and trims a legacy section that grew larger', () => {
  const rows = [];
  for (let index = 0; index < 210; index += 1) {
    rows.push(legacyRow({ id: `sub-legacy${String(index).padStart(4, '0')}`, parentId: `worker-${index % 40}` }));
  }
  const store = makeStore({ subagents: rows });
  const sub = createSubagents({ store, now: makeClock().now });

  const kept = sub.roster();
  assert.equal(kept.length, 200);
  assert.equal(kept[0].id, 'sub-legacy0010', 'the oldest rows are the ones dropped');
  assert.throws(() => sub.spawn('worker-new', { name: 'x' }), /at most 200 sub-workers are stored/);
});

test('dependencies gate work, unblock on completion and stay blocked on failure', () => {
  const clock = makeClock();
  const sub = createSubagents({ store: makeStore(), now: clock.now });

  const lexer = sub.spawn('worker-1', { name: 'Lexer' });
  const parser = sub.spawn('worker-1', { name: 'Parser', dependsOn: [lexer.id] });

  const blocked = sub.assign(parser.id, 'Parse the tokens');
  assert.equal(blocked.status, 'blocked');
  assert.match(blocked.reason, new RegExp(`waiting for dependency .*${lexer.id}`));
  assert.equal(blocked.task, 'Parse the tokens', 'the task is kept for when it is ready');
  assert.equal(sub.nextReady('worker-1').id, lexer.id, 'a blocked row is never ready');

  assert.equal(sub.assign(lexer.id, 'Build the lexer').status, 'running');
  assert.equal(sub.complete(lexer.id).status, 'done');

  const unblocked = sub.roster('worker-1').find((row) => row.id === parser.id);
  assert.equal(unblocked.status, 'idle');
  assert.equal(unblocked.reason, null);
  assert.equal(sub.nextReady('worker-1').id, parser.id);

  assert.equal(sub.assign(parser.id, 'Parse the tokens').status, 'running');
  assert.equal(sub.complete(parser.id, { ok: false }).status, 'failed');

  // A dependent of a failed row can never run: it is blocked with the reason.
  const after = sub.spawn('worker-1', { name: 'After', dependsOn: [sub.roster('worker-1').find((row) => row.id === parser.id).id] });
  assert.match(sub.assign(after.id, 'Ship it').reason, /dependency .* failed/);
});

test('a failure blocks its dependents; terminal rows refuse assign and complete is idempotent', () => {
  const sub = createSubagents({ store: makeStore(), now: makeClock().now });
  const first = sub.spawn('worker-1', { name: 'First' });
  const second = sub.spawn('worker-1', { name: 'Second', dependsOn: [first.id] });
  sub.assign(second.id, 'Later');

  assert.equal(sub.complete(first.id, { ok: false }).status, 'failed');
  const waiting = sub.roster('worker-1').find((row) => row.id === second.id);
  assert.equal(waiting.status, 'blocked');
  assert.match(waiting.reason, /dependency .* failed/);

  assert.throws(() => sub.assign(first.id, 'again'), /is failed; spawn a new one/);
  // Repeating a terminal transition changes nothing and does not throw.
  assert.equal(sub.complete(first.id).status, 'failed');
  assert.throws(() => sub.complete(first.id, { ok: 'yes' }), /ok must be a boolean/);
});

test('cancelling a dependency blocks its dependents with a reason', () => {
  const sub = createSubagents({ store: makeStore(), now: makeClock().now });
  const docs = sub.spawn('worker-1', { name: 'Docs' });
  const tests = sub.spawn('worker-1', { name: 'Tests', dependsOn: [docs.id] });
  const free = sub.spawn('worker-1', { name: 'Free' });

  const cancelled = sub.cancel(docs.id, { reason: 'the plan changed' });
  assert.equal(cancelled.status, 'failed');
  assert.equal(cancelled.reason, 'cancelled: the plan changed');

  const blocked = sub.roster('worker-1').find((row) => row.id === tests.id);
  assert.equal(blocked.status, 'blocked');
  assert.match(blocked.reason, /dependency .* was cancelled/);
  assert.equal(sub.roster('worker-1').find((row) => row.id === free.id).status, 'idle');
  assert.equal(sub.nextReady('worker-1').id, free.id);

  // Cancelling an unknown id is an error; a completed row is not cancellable.
  assert.throws(() => sub.cancel('sub-missing', {}), /unknown sub-worker/);
  sub.complete(free.id);
  assert.throws(() => sub.cancel(free.id), /completed sub-worker cannot be cancelled/);
});

test('checkpoints are bounded, never complete work and flip blocked/idle on the blocker', () => {
  const clock = makeClock();
  const sub = createSubagents({ store: makeStore(), now: clock.now });
  const row = sub.spawn('worker-1', { name: 'Worker' });
  sub.assign(row.id, 'Do it');

  const saved = sub.checkpoint(row.id, { summary: 'Halfway', nextSteps: 'Run the tests' });
  assert.deepEqual(saved.checkpoint, { summary: 'Halfway', nextSteps: 'Run the tests', blocker: null });
  assert.equal(saved.status, 'running', 'a checkpoint reports progress, it does not end the turn');

  const blocked = sub.checkpoint(row.id, {
    summary: 'Halfway',
    nextSteps: 'Need a key',
    blocker: 'No API key',
  });
  assert.equal(blocked.status, 'blocked');
  assert.match(blocked.reason, /blocker: No API key/);
  assert.ok(blocked.updatedAt >= saved.updatedAt);

  clock.advance();
  const cleared = sub.checkpoint(row.id, { summary: 'Unblocked', nextSteps: 'Run the tests', blocker: null });
  assert.equal(cleared.status, 'idle');
  assert.equal(cleared.reason, null);
  assert.equal(cleared.checkpoint.blocker, null);

  assert.throws(() => sub.checkpoint(row.id, { nextSteps: 'x' }), /summary is required/);
  assert.throws(() => sub.checkpoint(row.id, { summary: 'x' }), /nextSteps is required/);
  assert.throws(() => sub.checkpoint(row.id, { summary: 'S'.repeat(4_001), nextSteps: 'x' }), /summary must be at most 4000/);
  assert.throws(() => sub.checkpoint(row.id, { summary: 'x', nextSteps: 'N'.repeat(2_001) }), /nextSteps must be at most 2000/);
  assert.throws(() => sub.checkpoint(row.id, { summary: 'x', nextSteps: 'y', blocker: 'B'.repeat(1_001) }), /blocker must be at most 1000/);
  clock.advance();
  assert.ok(sub.checkpoint(row.id, { summary: 'Replaced', nextSteps: 'Next' }).updatedAt > cleared.updatedAt);

  // A checkpoint on a terminal row never reopens it.
  sub.complete(row.id);
  const done = sub.checkpoint(row.id, { summary: 'Final', nextSteps: 'Nothing left' });
  assert.equal(done.status, 'done');
  assert.equal(done.checkpoint.summary, 'Final');
});

test('dependency cycles are refused, including transitive ones, without refusing diamonds', () => {
  // A legacy graph that already loops: a → b → c → a.
  const store = makeStore({
    subagents: [
      legacyRow({ id: 'sub-a', dependsOn: ['sub-b'] }),
      legacyRow({ id: 'sub-b', dependsOn: ['sub-c'] }),
      legacyRow({ id: 'sub-c', dependsOn: ['sub-a'] }),
    ],
  });
  const sub = createSubagents({ store, now: makeClock().now });
  assert.throws(
    () => sub.spawn('worker-1', { name: 'Dependent', dependsOn: ['sub-a'] }),
    /dependency cycle/,
  );

  // A self-dependency is refused before anything is written.
  assert.throws(
    () => sub.spawn('worker-1', { name: 'Selfish', id: 'sub-self', dependsOn: ['sub-self'] }),
    /cannot depend on itself/,
  );

  // A diamond is not a cycle: A → B, A → C, then D needs B and C.
  const clean = createSubagents({ store: makeStore(), now: makeClock().now });
  const a = clean.spawn('worker-1', { name: 'A' });
  const b = clean.spawn('worker-1', { name: 'B', dependsOn: [a.id] });
  const c = clean.spawn('worker-1', { name: 'C', dependsOn: [a.id] });
  const d = clean.spawn('worker-1', { name: 'D', dependsOn: [b.id, c.id] });
  assert.deepEqual(d.dependsOn, [b.id, c.id]);
  assert.equal(clean.roster('worker-1').length, 4);
});

test('nextReady is deterministic: lowest creation order among dependency-satisfied rows', () => {
  const sub = createSubagents({ store: makeStore(), now: makeClock().now });
  const first = sub.spawn('worker-1', { name: 'First' });
  const second = sub.spawn('worker-1', { name: 'Second' });
  const third = sub.spawn('worker-1', { name: 'Third', dependsOn: [second.id] });
  sub.spawn('worker-2', { name: 'Other parent' });

  assert.equal(sub.nextReady('worker-1').id, first.id);
  sub.assign(first.id, 'Go');
  assert.equal(sub.nextReady('worker-1').id, second.id);
  sub.assign(second.id, 'Go');
  assert.equal(sub.nextReady('worker-1'), null, 'third still waits for second to finish');
  sub.complete(second.id);
  assert.equal(sub.nextReady('worker-1').id, third.id, 'a satisfied dependent becomes ready');
  sub.assign(third.id, 'Go');
  assert.equal(sub.nextReady('worker-1'), null);
  assert.equal(sub.nextReady('worker-2').name, 'Other parent');
  assert.throws(() => sub.nextReady(), /parentId is required/);

  // Legacy rows keep file order, so the same state always answers the same id.
  const legacy = createSubagents({
    store: makeStore({
      subagents: [legacyRow({ id: 'sub-z', name: 'Z' }), legacyRow({ id: 'sub-y', name: 'Y' })],
    }),
    now: makeClock().now,
  });
  assert.equal(legacy.nextReady('worker-1').id, 'sub-z');
});

test('digest counts every row exactly once', () => {
  const sub = createSubagents({ store: makeStore(), now: makeClock().now });
  const running = sub.spawn('worker-1', { name: 'Running' });
  sub.spawn('worker-1', { name: 'Ready' });
  const gate = sub.spawn('worker-1', { name: 'Gate' });
  const blocked = sub.spawn('worker-1', { name: 'Blocked', dependsOn: [gate.id] });
  sub.assign(blocked.id, 'Wait');
  const done = sub.spawn('worker-1', { name: 'Done' });
  const failed = sub.spawn('worker-1', { name: 'Failed' });
  sub.spawn('worker-2', { name: 'Other parent' });
  sub.assign(running.id, 'Go');
  sub.complete(done.id);
  sub.complete(failed.id, { ok: false });

  const digest = sub.digest('worker-1');
  assert.deepEqual(digest, { total: 6, running: 1, ready: 2, blocked: 1, done: 1, failed: 1 });
  const sum = digest.running + digest.ready + digest.blocked + digest.done + digest.failed;
  assert.equal(sum, digest.total);
  assert.deepEqual(sub.digest('worker-2'), { total: 1, running: 0, ready: 1, blocked: 0, done: 0, failed: 0 });
});

test('roster and checkpoints are deep copies, not the stored objects', () => {
  const store = makeStore();
  const sub = createSubagents({ store, now: makeClock().now });
  const row = sub.spawn('worker-1', { name: 'Copy' });
  sub.checkpoint(row.id, { summary: 'Kept', nextSteps: 'Next' });

  const first = sub.roster('worker-1');
  first[0].name = 'Mutated';
  first[0].dependsOn.push('ghost');
  first[0].checkpoint.summary = 'Mutated';
  const second = sub.roster('worker-1');
  assert.equal(second[0].name, 'Copy');
  assert.deepEqual(second[0].dependsOn, []);
  assert.equal(second[0].checkpoint.summary, 'Kept');
  assert.notEqual(first[0], second[0]);

  // Reading the section straight from the store is a copy too.
  const persisted = store.getSection('subagents');
  persisted[0].name = 'Tampered';
  assert.equal(sub.roster('worker-1')[0].name, 'Copy');
});

test('legacy and partial persisted state loads without throwing', () => {
  const store = makeStore({
    subagents: [
      null,
      'not a row',
      { id: '' },
      { id: 'sub-loose', parentId: 'worker-1', status: 'inflight', name: 42, model: 7, effort: 'ULTRA', dependsOn: 'nope', checkpoint: {} },
      legacyRow({
        id: 'sub-self',
        dependsOn: ['sub-self', 'sub-loose'],
        checkpoint: { summary: 'S'.repeat(9_000), nextSteps: 'N'.repeat(9_000), blocker: 'B'.repeat(9_000) },
      }),
      legacyRow({ id: 'sub-noparent', parentId: undefined }),
      legacyRow({ id: 'sub-negative', createdAt: -5, updatedAt: 'later' }),
    ],
  });
  const sub = createSubagents({ store, now: makeClock().now });

  const rows = sub.roster();
  assert.equal(rows.length, 4, 'unusable entries are dropped, the rest load');
  const loose = rows.find((row) => row.id === 'sub-loose');
  assert.equal(loose.status, 'idle');
  assert.equal(loose.name, 'Sub-worker');
  assert.equal(loose.model, 'default');
  assert.equal(loose.effort, null);
  assert.deepEqual(loose.dependsOn, []);
  assert.equal(loose.checkpoint, null);

  const self = rows.find((row) => row.id === 'sub-self');
  assert.deepEqual(self.dependsOn, ['sub-loose'], 'a legacy self-dependency is dropped, not looped on');
  assert.equal(self.checkpoint.summary.length, 4_000);
  assert.equal(self.checkpoint.nextSteps.length, 2_000);
  assert.equal(self.checkpoint.blocker.length, 1_000);

  assert.equal(rows.find((row) => row.id === 'sub-noparent').parentId, '');
  const negative = rows.find((row) => row.id === 'sub-negative');
  assert.equal(negative.updatedAt, 0);
  const persisted = store.getSection('subagents').find((entry) => entry && entry.id === 'sub-negative');
  assert.equal(persisted.createdAt, -5, 'a read normalizes in memory without rewriting the section');
  assert.equal(persisted.updatedAt, 'later');

  // A broken section is replaced by usable rows on the next write.
  const spawned = sub.spawn('worker-1', { name: 'Fresh', dependsOn: ['sub-loose'] });
  assert.deepEqual(spawned.dependsOn, ['sub-loose']);
  assert.equal(sub.digest('worker-1').blocked, 2, 'both rows waiting on a dependency that is only idle count as blocked');
});

test('works without a store and against a store that refuses the section', () => {
  const memoryOnly = createSubagents({ now: makeClock().now });
  const row = memoryOnly.spawn('worker-1', { name: 'In memory' });
  assert.equal(memoryOnly.assign(row.id, 'Go').status, 'running');
  assert.equal(memoryOnly.roster('worker-1').length, 1);
  assert.equal(memoryOnly.nextReady('worker-1'), null);
  // Two instances share nothing.
  const other = createSubagents({});
  assert.deepEqual(other.roster(), []);

  // The shipped store only knows its own SECTION_NAMES: writes are ignored, not fatal.
  const strict = createSubagents({ store: makeStrictStore(), now: makeClock().now });
  const strictRow = strict.spawn('worker-1', { name: 'No slot' });
  assert.equal(strict.roster('worker-1')[0].id, strictRow.id);
  assert.equal(strict.complete(strictRow.id).status, 'done');
  assert.equal(strict.digest('worker-1').done, 1);

  // The real store tolerates it the same way, and nothing lands in state.json.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-subagents-'));
  try {
    const store = createStore({ file: path.join(home, 'state.json') });
    const sub = createSubagents({ store, now: makeClock().now });
    const spawned = sub.spawn('worker-1', { name: 'Real store' });
    assert.equal(spawned.status, 'idle');
    // The store now owns the section: the roster is persisted, not memory-only.
    const persisted = store.getSection('subagents');
    assert.equal(Array.isArray(persisted), true);
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].id, spawned.id);
    // A fresh manager over the same store sees the same row.
    const reread = createSubagents({ store, now: makeClock().now });
    assert.equal(reread.roster('worker-1').length, 1);
    assert.equal(reread.roster('worker-1')[0].id, spawned.id);
    store.dispose();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('the injected runTurn is documented, stored and never called', async () => {
  const calls = [];
  const runTurn = (...args) => {
    calls.push(args);
    return { ok: true };
  };
  const sub = createSubagents({ store: makeStore(), now: makeClock().now, runTurn });
  assert.equal(sub.runTurn, runTurn);

  const row = sub.spawn('worker-1', { name: 'Runner' });
  sub.assign(row.id, 'Read the docs');
  sub.checkpoint(row.id, { summary: 'Reading', nextSteps: 'Report' });
  sub.complete(row.id);

  const input = sub.turnInput(row.id);
  assert.deepEqual(input.args, { task: 'Read the docs', dependsOn: [], parentId: 'worker-1' });
  assert.deepEqual(input.worker, sub.roster('worker-1')[0]);
  assert.deepEqual(calls, [], 'nothing in this module starts a turn');
  assert.throws(() => sub.turnInput('sub-missing'), /unknown sub-worker/);
  assert.equal(createSubagents({}).runTurn, null);
});
