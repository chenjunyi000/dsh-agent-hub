import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore, defaultState, normalizeState, normalizeUpdates, SECTION_CAPS, SECTION_NAMES } from '../src/store.js';

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-store-p5-'));
  return path.join(dir, 'state.json');
}

const task = (id) => ({ id, title: `Task ${id}`, stage: 'pending' });
const worktree = (id) => ({ id, path: `/tmp/wt-${id}`, branch: `hub/${id}` });
const approval = (id, status = 'pending') => ({ id, kind: 'task.full', status, summary: `Approval ${id}` });

test('defaultState carries every P5 section', () => {
  const state = defaultState(1000);
  assert.deepEqual(state.tasks, []);
  assert.deepEqual(state.worktrees, []);
  assert.deepEqual(state.approvals, []);
  assert.deepEqual(state.teamNotes, []);
  assert.deepEqual(state.teamMessages, []);
  assert.deepEqual(state.subagents, []);
  assert.deepEqual(state.dispatches, []);
  assert.deepEqual(state.modelCatalog, { updatedAt: 0, providers: {}, agents: {} });
  assert.deepEqual(state.updates, { checkedAt: 0, agents: {} }, 'updates is an object section, not a list');
  assert.deepEqual(SECTION_NAMES, ['tasks', 'worktrees', 'approvals', 'teamNotes', 'teamMessages', 'subagents', 'dispatches', 'modelCatalog', 'updates', 'harnessSettings', 'connections', 'codexSettings', 'codexThreadMetadata', 'btwLinks', 'workerReviewBatches', 'taskLimits', 'tokenSaver']);
  // The per-harness settings (`src/harness-settings.js`) are kept as written: it validates them as it reads.
  assert.equal(state.harnessSettings, undefined, 'nothing saved yet');
  const kept = normalizeState({ harnessSettings: { executablePaths: { zcode: 'C:/Apps/ZCode/resources/glm/zcode.cjs' } } });
  assert.deepEqual(kept.harnessSettings, { executablePaths: { zcode: 'C:/Apps/ZCode/resources/glm/zcode.cjs' } });
});

test('written sections survive a fresh store instance', () => {
  const file = tempFile();
  const store = createStore({ file, now: () => 100 });
  store.setSection('tasks', [task('task-1')]);
  store.setSection('worktrees', [worktree('wt-1')]);
  store.setSection('approvals', [approval('ap-1')]);
  store.setSection('teamNotes', [{ key: 'goal', value: 'ship P5', at: 100 }]);
  store.setSection('teamMessages', [{ id: 'msg-1', from: 'a', to: 'b', text: 'hi', at: 100 }]);
  store.setSection('modelCatalog', { updatedAt: 100, providers: { claude: { models: ['opus'] } }, agents: { codex: {} } });

  const reloaded = createStore({ file, now: () => 200 });
  assert.equal(reloaded.getSection('tasks')[0].id, 'task-1');
  assert.equal(reloaded.getSection('worktrees')[0].path, '/tmp/wt-wt-1');
  assert.equal(reloaded.getSection('approvals')[0].kind, 'task.full');
  assert.equal(reloaded.getSection('teamNotes')[0].value, 'ship P5');
  assert.equal(reloaded.getSection('teamMessages')[0].text, 'hi');
  assert.equal(reloaded.getSection('modelCatalog').providers.claude.models[0], 'opus');
  assert.equal(reloaded.get().tasks.length, 1, 'sections are part of the whole state too');
});

test('getSection and setSection deep clone their values', () => {
  const store = createStore({ file: tempFile(), now: () => 100 });
  const input = [{ id: 'task-1', title: 'original', files: ['a.js'] }];
  const returned = store.setSection('tasks', input);
  input[0].title = 'mutated after set';
  input[0].files.push('b.js');
  assert.equal(returned[0].title, 'original', 'setSection returns a clone');

  returned[0].title = 'mutated clone';
  const read = store.getSection('tasks');
  assert.equal(read[0].title, 'original', 'the stored value is isolated');
  read[0].files.push('c.js');
  assert.deepEqual(store.getSection('tasks')[0].files, ['a.js']);
  assert.deepEqual(store.get().tasks[0].files, ['a.js']);
});

test('sections are allowlisted and unknown names stay inert', () => {
  const store = createStore({ file: tempFile(), now: () => 100 });
  for (const name of ['defaults', 'profiles', 'runs', 'workers', 'notReal', '', '__proto__']) {
    assert.equal(store.getSection(name), undefined, `${name} is not readable`);
    assert.throws(() => store.setSection(name, []), /unknown state section/);
  }
  assert.equal(store.getSection('constructor'), undefined);
  assert.equal(store.get().defaults.agent, 'claude', 'rejected writes left the state alone');
});

test('an absent section reads as undefined and can be replaced', () => {
  const store = createStore({ file: tempFile(), now: () => 100 });
  store.setSection('teamMessages', undefined);
  assert.equal(store.getSection('teamMessages'), undefined);
  store.setSection('teamMessages', [{ id: 'msg-1', text: 'back', at: 100 }]);
  assert.equal(store.getSection('teamMessages').length, 1);
});

test('worker records normalize approval, taskId and checkpoint', () => {
  const store = createStore({ file: tempFile(), now: () => 500 });
  const plain = store.upsertWorker({ id: 'worker-1', name: 'Builder', agent: 'claude' });
  assert.equal(plain.approval, 'ask', 'approval defaults to ask');
  assert.equal(plain.taskId, null);
  assert.equal(plain.checkpoint, null);

  const full = store.upsertWorker({
    id: 'worker-2',
    name: 'Full access',
    agent: 'codex',
    approval: 'full',
    taskId: 'task-9',
    checkpoint: { summary: 'half done', next: 'run tests', blocker: 'none', at: 1234 },
  });
  assert.equal(full.approval, 'full');
  assert.equal(full.taskId, 'task-9');
  assert.deepEqual(full.checkpoint, { summary: 'half done', next: 'run tests', blocker: 'none', at: 1234 });

  const bad = store.upsertWorker({ id: 'worker-3', agent: 'claude', approval: 'yolo', checkpoint: { summary: 'x' } });
  assert.equal(bad.approval, 'ask');
  assert.equal(bad.checkpoint.at, 500, 'a checkpoint without `at` is stamped with now');
  assert.equal(bad.checkpoint.next, '');

  const truncated = store.upsertWorker({
    id: 'worker-4',
    agent: 'claude',
    taskId: 't'.repeat(300),
    checkpoint: { summary: 's'.repeat(5000), next: 'n'.repeat(3000), blocker: 'b'.repeat(1500) },
  });
  assert.equal(truncated.taskId.length, 200);
  assert.equal(truncated.checkpoint.summary.length, 4000);
  assert.equal(truncated.checkpoint.next.length, 2000);
  assert.equal(truncated.checkpoint.blocker.length, 1000);
});

test('worker approval, taskId and checkpoint persist and can be patched', () => {
  const file = tempFile();
  const store = createStore({ file, now: () => 700 });
  store.upsertWorker({ id: 'worker-1', agent: 'claude', approval: 'plan', taskId: 'task-1' });
  const reloaded = createStore({ file, now: () => 800 });
  assert.equal(reloaded.getWorker('worker-1').approval, 'plan');
  assert.equal(reloaded.getWorker('worker-1').taskId, 'task-1');

  const patched = reloaded.updateWorker('worker-1', {
    approval: 'auto',
    checkpoint: { summary: 'checkpointed', next: 'continue' },
  });
  assert.equal(patched.approval, 'auto');
  assert.equal(patched.taskId, 'task-1', 'patch keeps stored fields');
  assert.deepEqual(patched.checkpoint, { summary: 'checkpointed', next: 'continue', blocker: '', at: 800 });
});

test('stats count the new sections and pending approvals', () => {
  const store = createStore({ file: tempFile(), now: () => 100 });
  let stats = store.stats();
  assert.equal(stats.tasks, 0);
  assert.equal(stats.worktrees, 0);
  assert.equal(stats.pendingApprovals, 0);
  assert.equal(stats.teamNotes, 0);
  assert.equal(stats.teamMessages, 0);

  store.setSection('tasks', [task('task-1'), task('task-2')]);
  store.setSection('worktrees', [worktree('wt-1')]);
  store.setSection('approvals', [approval('ap-1'), approval('ap-2', 'approved'), approval('ap-3', 'denied')]);
  store.setSection('teamNotes', [{ key: 'a', value: '1' }, { key: 'b', value: '2' }]);
  store.setSection('teamMessages', [{ id: 'msg-1', text: 'hi', at: 1 }, { id: 'msg-2', text: 'yo', at: 2 }]);

  stats = store.stats();
  assert.equal(stats.tasks, 2);
  assert.equal(stats.worktrees, 1);
  assert.equal(stats.pendingApprovals, 1);
  assert.equal(stats.teamNotes, 2);
  assert.equal(stats.teamMessages, 2);
  assert.equal(stats.workerSessions, 0, 'existing counters are untouched');
});

test('normalizeState keeps sections light, capped and non-throwing', () => {
  const state = normalizeState({
    tasks: Array.from({ length: 260 }, (unused, index) => task(`task-${index}`)),
    worktrees: Array.from({ length: 70 }, (unused, index) => worktree(`wt-${index}`)),
    approvals: Array.from({ length: 140 }, (unused, index) => approval(`ap-${index}`)),
    teamNotes: Array.from({ length: 140 }, (unused, index) => ({ key: `note-${index}`, value: 'v' })),
    teamMessages: Array.from({ length: 260 }, (unused, index) => ({ id: `msg-${index}`, text: 'hi', at: index })),
  }, 1000);

  assert.equal(state.tasks.length, 200);
  assert.equal(state.tasks[199].id, 'task-259', 'the newest records are kept');
  assert.equal(state.worktrees.length, 50);
  assert.equal(state.approvals.length, 100);
  assert.equal(state.teamNotes.length, 100);
  assert.equal(state.teamMessages.length, 200);
});

test('normalizeState drops junk sections instead of throwing', () => {
  const state = normalizeState({
    tasks: [null, 'nope', 42, [], { id: 7 }, { title: 'no id' }, { id: '' }, task('keep-1')],
    worktrees: [null, { id: 'wt-1' }, { id: 'wt-2', path: '/tmp/wt-2' }, { path: '/tmp/only-path' }],
    approvals: 'not an array',
    teamNotes: [{ value: 'no key' }, { key: 'keep' }],
    teamMessages: { nope: true },
    modelCatalog: { updatedAt: 'soon', providers: [], agents: null },
  }, 1000);

  assert.deepEqual(state.tasks.map((entry) => entry.id), ['keep-1']);
  assert.deepEqual(state.worktrees.map((entry) => entry.id), ['wt-2']);
  assert.deepEqual(state.approvals, []);
  assert.deepEqual(state.teamNotes.map((entry) => entry.key), ['keep']);
  assert.deepEqual(state.teamMessages, []);
  assert.deepEqual(state.modelCatalog, { updatedAt: 0, providers: {}, agents: {} });
});

test('normalizeState does not normalizeTask or rewrite task fields', () => {
  const raw = { id: 'task-1', stage: 'bogus-stage', approval: 'nonsense', files: 'not-an-array', extra: { nested: true } };
  const state = normalizeState({ tasks: [raw] }, 1000);
  assert.deepEqual(state.tasks[0], raw, 'records are kept verbatim; task normalization is the manager’s job');

  const catalog = normalizeState({ modelCatalog: { updatedAt: 55, providers: { p: { models: [] } }, agents: {} } }, 1000);
  assert.equal(catalog.modelCatalog.updatedAt, 55);
  assert.deepEqual(catalog.modelCatalog.providers, { p: { models: [] } });
});

test('a store built from a legacy file still exposes the P5 sections', () => {
  const file = tempFile();
  fs.writeFileSync(file, JSON.stringify({ version: 1, workers: [] }), 'utf8');
  const store = createStore({ file, now: () => 100 });
  assert.deepEqual(store.getSection('tasks'), []);
  assert.deepEqual(store.getSection('worktrees'), []);
  assert.deepEqual(store.getSection('approvals'), []);
  assert.deepEqual(store.getSection('teamNotes'), []);
  assert.deepEqual(store.getSection('teamMessages'), []);
  assert.deepEqual(store.getSection('subagents'), []);
  assert.deepEqual(store.getSection('dispatches'), [], 'a legacy file gains the empty dispatch ledger');
  assert.deepEqual(store.getSection('modelCatalog'), { updatedAt: 0, providers: {}, agents: {} });
  assert.deepEqual(store.getSection('updates'), { checkedAt: 0, agents: {} }, 'a legacy file gains the empty release snapshot');
});

/* ------------------------------------------------------- sub-worker roster */

const subagent = (id, parentId = 'worker-1', status = 'idle') => ({
  id,
  parentId,
  name: `Sub ${id}`,
  provider: 'claude',
  providerId: null,
  model: 'default',
  effort: null,
  status,
  task: '',
  reason: null,
  dependsOn: [],
  checkpoint: null,
  createdAt: 1,
  updatedAt: 1,
});

test('the subagents section persists a real roster across store instances', () => {
  const file = tempFile();
  const store = createStore({ file, now: () => 100 });
  assert.deepEqual(store.getSection('subagents'), [], 'a fresh store owns the section');

  store.setSection('subagents', [subagent('sub-a'), subagent('sub-b', 'worker-2', 'done')]);
  const reloaded = createStore({ file, now: () => 200 });
  const rows = reloaded.getSection('subagents');
  assert.deepEqual(rows.map((row) => row.id), ['sub-a', 'sub-b']);
  assert.equal(rows[1].parentId, 'worker-2');
  assert.equal(rows[1].status, 'done');
  assert.equal(reloaded.get().subagents.length, 2, 'the roster is part of the whole state too');
});

test('the subagents section is capped, tolerant and never throws', () => {
  const state = normalizeState({
    subagents: Array.from({ length: 260 }, (unused, index) => subagent(`sub-${index}`)),
  }, 1000);
  assert.equal(state.subagents.length, 200);
  assert.equal(state.subagents[199].id, 'sub-259', 'the newest rows are kept');

  const junk = normalizeState({
    subagents: [
      null,
      'nope',
      42,
      [],
      { id: 7 },
      { name: 'no id' },
      { id: '' },
      // A legacy row without parentId loads under the empty parent instead of
      // disappearing: src/subagents.js owns the rest of the clamping.
      { id: 'sub-legacy', name: 'Legacy', status: 'running' },
      subagent('keep-1'),
    ],
  }, 1000);
  assert.deepEqual(junk.subagents.map((row) => row.id), ['sub-legacy', 'keep-1']);
  assert.equal(junk.subagents[0].parentId, '');
  assert.equal(junk.subagents[1].parentId, 'worker-1');

  const notAnArray = normalizeState({ subagents: { nope: true } }, 1000);
  assert.deepEqual(notAnArray.subagents, []);

  // Only the id and parentId shape is enforced; the module clamps the rest.
  const verbatim = { id: 'sub-raw', parentId: 'worker-1', status: 'bogus', dependsOn: 'nope', extra: 1 };
  assert.deepEqual(normalizeState({ subagents: [verbatim] }, 1000).subagents[0], verbatim);
});

test('the real roster writes through the shipped store section', () => {
  const file = tempFile();
  const store = createStore({ file, now: () => 100 });
  // The wiring wave contract: setSection('subagents') is accepted, not refused.
  const written = store.setSection('subagents', [subagent('sub-1')]);
  assert.equal(written.length, 1);
  assert.equal(createStore({ file, now: () => 200 }).getSection('subagents')[0].id, 'sub-1');
});

/* ------------------------------------------------------ agent release slot */

const releaseRow = (id, extra = {}) => ({
  id,
  current: '1.0.0',
  latest: '1.1.0',
  updateAvailable: true,
  kind: 'npm',
  checkedAt: 900,
  error: null,
  ...extra,
});

test('the updates section round-trips as an object and survives reload', () => {
  const file = tempFile();
  const store = createStore({ file, now: () => 100 });
  assert.deepEqual(store.getSection('updates'), { checkedAt: 0, agents: {} }, 'a fresh store owns the slot');

  const written = store.setSection('updates', {
    checkedAt: 900,
    agents: {
      claude: releaseRow('claude'),
      codex: releaseRow('codex', { kind: 'native', updateAvailable: false, current: '2.0.0', latest: '2.0.0' }),
    },
  });
  assert.equal(written.checkedAt, 900, 'setSection returns a clone');

  const reloaded = createStore({ file, now: () => 200 });
  const slot = reloaded.getSection('updates');
  assert.equal(slot.checkedAt, 900);
  assert.deepEqual(Object.keys(slot.agents).sort(), ['claude', 'codex']);
  assert.equal(slot.agents.claude.latest, '1.1.0');
  assert.equal(slot.agents.codex.kind, 'native');
  assert.deepEqual(reloaded.get().updates.agents.claude.id, 'claude', 'the section is part of the whole state too');
  assert.ok(Array.isArray(slot) === false, 'the release snapshot is never an array');
});

test('the updates section normalizes junk without throwing', () => {
  // Anything that is not an object is the empty snapshot (arrays included).
  assert.deepEqual(normalizeState({ updates: 'nope' }, 1000).updates, { checkedAt: 0, agents: {} });
  assert.deepEqual(normalizeState({ updates: [releaseRow('claude')] }, 1000).updates, { checkedAt: 0, agents: {} });
  assert.deepEqual(normalizeState({ updates: null }, 1000).updates, { checkedAt: 0, agents: {} });
  assert.deepEqual(normalizeState({}, 1000).updates, { checkedAt: 0, agents: {} }, 'a legacy state gains the slot');

  const state = normalizeState({
    updates: {
      checkedAt: 'soon',
      agents: {
        claude: releaseRow('claude', { error: 'e'.repeat(400), extra: { keep: true } }),
        // A row without its own id is repaired from the map key, like updates.js.
        codex: { current: '2.0.0', latest: null },
        broken: 'nope',
        nulled: null,
        '': releaseRow(''),
      },
    },
  }, 1000);
  assert.equal(state.updates.checkedAt, 0, 'a non-numeric stamp falls back to 0');
  assert.deepEqual(Object.keys(state.updates.agents).sort(), ['claude', 'codex']);
  assert.equal(state.updates.agents.claude.error.length, 200, 'error strings are bounded');
  assert.deepEqual(state.updates.agents.claude.extra, { keep: true }, 'unknown row fields are kept');
  assert.equal(state.updates.agents.codex.id, 'codex', 'the map key is the id');

  const stamped = normalizeState({ updates: { checkedAt: 1234.9, agents: {} } }, 1000);
  assert.equal(stamped.updates.checkedAt, 1234, 'a real stamp is kept as an integer');
});

test('normalizeUpdates is exported and tolerant on its own', () => {
  assert.deepEqual(normalizeUpdates(undefined), { checkedAt: 0, agents: {} });
  assert.deepEqual(normalizeUpdates(7), { checkedAt: 0, agents: {} });
  assert.deepEqual(normalizeUpdates({ agents: [] }), { checkedAt: 0, agents: {} });
  assert.deepEqual(normalizeUpdates({ checkedAt: -5, agents: { x: { id: 'x', error: '' } } }), {
    checkedAt: 0,
    agents: { x: { id: 'x', error: null } },
  });
  assert.deepEqual(normalizeUpdates({ checkedAt: 10, agents: { x: { id: 'x', error: 'boom' } } }), {
    checkedAt: 10,
    agents: { x: { id: 'x', error: 'boom' } },
  });
});

/* --------------------------------------------------------- dispatch ledger */

/**
 * The exact record `src/tools.js` `recordDispatches` writes per assignment key,
 * including the bounded `result` sub-object it reads back on a repeated call.
 */
const dispatchRecord = (key, extra = {}) => ({
  key,
  id: `worker-${key}`,
  name: `Work ${key}`,
  readOnly: false,
  dependsOn: [],
  status: 'done',
  ok: true,
  error: null,
  attempts: 1,
  root: false,
  replaces: null,
  replacedBy: null,
  at: 100,
  result: { ok: true, id: `worker-${key}`, worktree: null, output: 'done', files: [], scope: [] },
  ...extra,
});

test('the dispatches section is an owned array section with the tools cap', () => {
  const state = defaultState(1000);
  assert.deepEqual(state.dispatches, [], 'a fresh state owns an empty ledger');
  assert.ok(Array.isArray(state.dispatches), 'the ledger is an array section, not an object one');
  assert.ok(SECTION_NAMES.includes('dispatches'), 'getSection/setSection accept the name');
  // src/tools.js `DISPATCH_MAX_RECORDS` is the same 200.
  assert.equal(SECTION_CAPS.dispatches, 200);

  const store = createStore({ file: tempFile(), now: () => 100 });
  assert.deepEqual(store.getSection('dispatches'), [], 'no section reads as the empty ledger, not undefined');
});

test('the dispatches section round-trips every field and survives reload', () => {
  const file = tempFile();
  const store = createStore({ file, now: () => 100 });
  const records = [
    dispatchRecord('child', { dependsOn: ['base'], attempts: 2 }),
    dispatchRecord('base', { replaces: 'older', at: 200 }),
  ];

  const written = store.setSection('dispatches', records);
  assert.equal(written.length, 2, 'setSection returns a clone');
  written[0].name = 'mutated clone';
  assert.equal(store.getSection('dispatches')[0].name, 'Work child', 'the stored ledger is isolated');

  const reloaded = createStore({ file, now: () => 200 });
  const ledger = reloaded.getSection('dispatches');
  assert.deepEqual(ledger.map((record) => record.key), ['child', 'base']);
  assert.deepEqual(ledger[0].dependsOn, ['base'], 'dependsOn survives as an array');
  assert.equal(ledger[0].attempts, 2);
  assert.equal(ledger[1].replaces, 'older');
  assert.equal(ledger[1].at, 200);
  assert.deepEqual(ledger[0].result, records[0].result, 'the bounded result comes back verbatim');
  assert.deepEqual(reloaded.get().dispatches, ledger, 'the ledger is part of the whole state too');
});

test('the idempotency ledger keeps working across process restarts', () => {
  const file = tempFile();
  // Exactly what src/tools.js does: read the section, merge the batch, write it
  // back (a repeated key replaces instead of appending).
  const dispatchInto = (store, unit) => {
    const ledger = store.getSection('dispatches') ?? [];
    const merged = new Map(ledger.map((record) => [record.key, record]));
    merged.set(unit.key, { ...unit, replacedBy: null });
    if (unit.replaces) {
      const target = merged.get(unit.replaces);
      if (target) merged.set(unit.replaces, { ...target, replacedBy: unit.key });
    }
    return store.setSection('dispatches', [...merged.values()]);
  };

  const first = createStore({ file, now: () => 100 });
  dispatchInto(first, dispatchRecord('base'));
  dispatchInto(first, dispatchRecord('child', { dependsOn: ['base'] }));

  // A restart (a second store over the same file) still sees the earlier keys,
  // so `agent_hub_run_parallel` returns the earlier worker instead of re-running.
  const second = createStore({ file, now: () => 300 });
  const before = second.getSection('dispatches');
  assert.deepEqual(before.map((record) => record.key), ['base', 'child']);
  assert.equal(before.find((record) => record.key === 'child')?.ok, true);

  dispatchInto(second, dispatchRecord('child', { replaces: 'base', at: 400 }));
  const third = createStore({ file, now: () => 500 });
  const after = third.getSection('dispatches');
  assert.deepEqual(after.map((record) => record.key), ['base', 'child'], 'a repeated key replaces, never duplicates');
  assert.equal(after.find((record) => record.key === 'child')?.at, 400, 'the newest outcome wins');
  assert.equal(after.find((record) => record.key === 'base')?.replacedBy, 'child');
});

test('the dispatches section is capped at the newest 200 records', () => {
  assert.equal(SECTION_CAPS.dispatches, 200);
  const state = normalizeState({
    dispatches: Array.from({ length: 260 }, (unused, index) => dispatchRecord(`key-${index}`, { at: index })),
  }, 1000);
  assert.equal(state.dispatches.length, 200);
  assert.equal(state.dispatches[0].key, 'key-60', 'the oldest records are dropped');
  assert.equal(state.dispatches[199].key, 'key-259', 'the newest record is kept');

  const file = tempFile();
  const store = createStore({ file, now: () => 100 });
  store.setSection('dispatches', Array.from({ length: 260 }, (unused, index) => dispatchRecord(`key-${index}`)));
  assert.equal(createStore({ file, now: () => 200 }).getSection('dispatches').length, 200, 'the cap holds after a reload');
});

test('the dispatches normalizer drops junk, keeps records verbatim and never throws', () => {
  // Absent, legacy and non-array values read as the empty ledger.
  assert.deepEqual(normalizeState({}, 1000).dispatches, []);
  assert.deepEqual(normalizeState({ dispatches: undefined }, 1000).dispatches, []);
  assert.deepEqual(normalizeState({ dispatches: null }, 1000).dispatches, []);
  assert.deepEqual(normalizeState({ dispatches: 'nope' }, 1000).dispatches, []);
  assert.deepEqual(normalizeState({ dispatches: { key: 'x' } }, 1000).dispatches, []);

  const junk = normalizeState({
    dispatches: [
      null,
      'nope',
      42,
      [],
      { key: 7 },
      { key: '' },
      { name: 'no key' },
      dispatchRecord('keep-1'),
      { key: 'keep-2', status: 'failed', ok: false, extra: { nested: true } },
    ],
  }, 1000);
  assert.deepEqual(junk.dispatches.map((record) => record.key), ['keep-1', 'keep-2'], 'only a string key makes a record usable');
  assert.deepEqual(junk.dispatches[1], { key: 'keep-2', status: 'failed', ok: false, extra: { nested: true } }, 'the rest of a record is kept verbatim');

  // A hand-edited state file with a broken ledger opens as an empty ledger.
  const file = tempFile();
  fs.writeFileSync(file, JSON.stringify({ version: 1, workers: [], dispatches: 'nope' }), 'utf8');
  const store = createStore({ file, now: () => 100 });
  assert.deepEqual(store.getSection('dispatches'), []);
});
