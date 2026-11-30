import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { TASK_STAGES, TASK_APPROVALS, normalizeTask, createTasks } from '../src/tasks.js';

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

/** Map-backed stand-in for the integration store's generic section methods. */
function makeStore({ defaults = { agent: 'claude', model: 'claude-sonnet-4-5' }, sections, state } = {}) {
  const map = new Map(Object.entries(sections ?? {}));
  const writes = [];
  return {
    map,
    writes,
    get() {
      return state ? clone(state) : { defaults: { ...defaults } };
    },
    getSection(name) {
      return clone(map.get(name));
    },
    setSection(name, value) {
      writes.push(name);
      map.set(name, clone(value));
      return clone(value);
    },
  };
}

/** Scriptable fake worker layer: start / followup / read / cancel. */
function makeWorkers() {
  const calls = { start: [], followup: [], read: [], cancel: [] };
  const state = {
    status: 'idle',
    output: '',
    error: null,
    sessionId: 'sess-1',
    throwStart: null,
    gate: null,
    records: new Map(),
  };
  let counter = 0;

  const outcome = (input, record) => ({
    ...record,
    status: input.wait === false ? 'running' : state.status,
    lastOutput: input.wait === false ? '' : state.output,
    error: input.wait === false ? null : state.error,
    sessionId: state.sessionId,
  });

  const workers = {
    async start(input) {
      calls.start.push(input);
      if (state.throwStart) throw new Error(state.throwStart);
      if (state.gate) await state.gate;
      counter += 1;
      const record = outcome(input, {
        id: `worker-${counter}`, agent: input.agent, model: input.model, approval: input.approval,
        cwd: input.cwd, status: 'running', lastOutput: '', error: null, sessionId: null,
      });
      state.records.set(record.id, record);
      return { ...record };
    },
    async followup(input) {
      calls.followup.push(input);
      if (state.gate) await state.gate;
      const previous = state.records.get(input.id) ?? { id: input.id, status: 'idle', lastOutput: '', error: null, sessionId: null };
      const record = outcome(input, previous);
      state.records.set(input.id, record);
      return { ...record };
    },
    read(id) {
      calls.read.push(id);
      const record = state.records.get(id);
      return record ? { ...record } : null;
    },
    cancel(id) {
      calls.cancel.push(id);
      const record = state.records.get(id) ?? { id, status: 'running', lastOutput: '', error: null, sessionId: null };
      const next = { ...record, status: 'cancelled' };
      state.records.set(id, next);
      return { ...next };
    },
  };

  return { workers, calls, state };
}

const START = 1_700_000_000_000;

function fixture(options = {}) {
  const store = makeStore(options);
  const { workers, calls, state } = makeWorkers();
  let current = options.now ?? START;
  const clock = {
    now: () => current,
    advance(ms) {
      current += ms;
      return current;
    },
    set(value) {
      current = value;
      return current;
    },
  };
  const tasks = createTasks({ store, workers, worktrees: options.worktrees, github: options.github, now: clock.now });
  return { store, workers, calls, state, clock, tasks };
}

test('exports the panda stages, approvals and normalizes a task', () => {
  assert.deepEqual(TASK_STAGES, ['pending', 'in_progress', 'review', 'completed']);
  assert.deepEqual(TASK_APPROVALS, ['ask', 'auto', 'review', 'plan', 'full']);

  const task = normalizeTask({ title: '  Build board  ', agent: 'codex', approval: 'auto', files: ['src/a.js'] }, 500);
  assert.equal(task.id.startsWith('task-'), true);
  assert.equal(task.title, 'Build board');
  assert.equal(task.description, '');
  assert.equal(task.stage, 'pending');
  assert.equal(task.approval, 'auto');
  assert.equal(task.effort, null);
  assert.equal(task.agent, 'codex');
  assert.equal(task.model, 'default');
  assert.deepEqual(task.files, ['src/a.js']);
  assert.equal(task.worktreeId, null);
  assert.equal(task.workerId, null);
  assert.equal(task.sessionId, null);
  assert.equal(task.error, null);
  assert.equal(task.createdAt, 500);
  assert.equal(task.updatedAt, 500);
  assert.equal(task.startedAt, null);
  assert.equal(task.completedAt, null);
  assert.deepEqual(task.runs, []);

  assert.throws(() => normalizeTask({ title: '' }), /title is required/);
  assert.throws(() => normalizeTask({ title: 'x', agent: 'harbor' }), /cannot run/);
  assert.throws(() => normalizeTask({ title: 'x', effort: 'turbo' }), /effort must be one of/);

  const withEffort = normalizeTask({ title: 'Deep', effort: ' XHigh ' }, 600);
  assert.equal(withEffort.effort, 'xhigh');
  assert.equal(withEffort.createdAt, 600);
});

test('effort is optional, validated and persisted on create and update', () => {
  const { tasks } = fixture();
  const plain = tasks.create({ title: 'Plain' });
  assert.equal(plain.effort, null);

  const raised = tasks.create({ title: 'Raised', effort: ' HIGH ' });
  assert.equal(raised.effort, 'high');
  assert.equal(tasks.get(raised.id).effort, 'high');
  assert.equal(tasks.create({ title: 'Blank', effort: '' }).effort, null);

  assert.throws(() => tasks.create({ title: 'x', effort: 'turbo' }), /effort must be one of low, medium, high, xhigh, max or null/);
  assert.throws(() => tasks.create({ title: 'x', effort: 7 }), /effort must be a string or null/);

  assert.equal(tasks.update(raised.id, { effort: 'max' }).effort, 'max');
  // A patch without effort keeps the stored level.
  assert.equal(tasks.update(raised.id, { title: 'Renamed' }).effort, 'max');
  // An explicit null clears it back to the CLI default.
  assert.equal(tasks.update(raised.id, { effort: null }).effort, null);
  assert.equal(tasks.get(raised.id).effort, null);
  assert.throws(() => tasks.update(raised.id, { effort: 'ultra' }), /effort must be one of/);
  assert.equal(tasks.get(raised.id).effort, null, 'a rejected update writes nothing');
});

test('a board task retains its exact effort and clears an incompatible effort when changing CLI', () => {
  const { tasks } = fixture();
  const task = tasks.create({ title: 'Native effort', agent: 'opencode', effort: 'Vendor_Turbo' });
  assert.equal(tasks.get(task.id).effort, 'Vendor_Turbo');
  assert.equal(tasks.update(task.id, { title: 'Renamed' }).effort, 'Vendor_Turbo');
  assert.equal(tasks.update(task.id, { agent: 'claude' }).effort, null);
  assert.equal(tasks.update(task.id, { agent: 'pi', effort: 'off' }).effort, 'off');
});

test('create applies store defaults and persists the board', () => {
  const { store, tasks } = fixture();
  assert.equal(store.getSection('tasks'), undefined);

  const task = tasks.create({ title: 'First task' });
  assert.equal(task.stage, 'pending');
  assert.equal(task.approval, 'ask');
  assert.equal(task.agent, 'claude');
  assert.equal(task.model, 'claude-sonnet-4-5');
  assert.equal(task.description, '');
  assert.equal(task.cwd, '');
  assert.deepEqual(task.files, []);
  assert.equal(task.worktreeId, null);
  assert.equal(task.workerId, null);
  assert.equal(task.sessionId, null);
  assert.equal(task.error, null);
  assert.equal(task.startedAt, null);
  assert.equal(task.completedAt, null);
  assert.deepEqual(task.runs, []);

  const persisted = store.getSection('tasks');
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].id, task.id);
  assert.deepEqual(store.writes, ['tasks']);

  const other = tasks.create({ title: 'Codex task', agent: 'codex' });
  assert.equal(other.model, 'default');
});

test('create and update validate caps and reject unknown fields', () => {
  const { store, tasks } = fixture();
  assert.throws(() => tasks.create(), /task must be an object/);
  assert.throws(() => tasks.create({}), /title is required/);
  assert.throws(() => tasks.create({ title: 'x'.repeat(201) }), /at most 200/);
  assert.throws(() => tasks.create({ title: 'x', description: 'y'.repeat(20_001) }), /at most 20000/);
  assert.throws(() => tasks.create({ title: 'x', approval: 'yolo' }), /approval must be one of/);
  assert.throws(() => tasks.create({ title: 'x', agent: 'nope' }), /unknown agent/);
  assert.throws(() => tasks.create({ title: 'x', files: new Array(33).fill('a.js') }), /at most 32 files/);
  assert.throws(() => tasks.create({ title: 'x', files: ['a'.repeat(501)] }), /at most 500/);
  assert.throws(() => tasks.create({ title: 'x', cwd: 'c'.repeat(1_001) }), /at most 1000/);
  assert.throws(() => tasks.create({ title: 'x', worktreeId: 5 }), /worktreeId/);
  assert.throws(() => tasks.create({ title: 'x', stage: 'review' }), /unknown field stage/);
  assert.equal(store.getSection('tasks'), undefined);

  const task = tasks.create({ title: 'Real', description: 'Do work' });
  assert.throws(() => tasks.update(task.id, { stage: 'completed' }), /unknown field stage/);
  assert.throws(() => tasks.update(task.id, { workerId: 'worker-9' }), /unknown field workerId/);
  assert.equal(tasks.update('task-missing', { title: 'nope' }), null);
  assert.equal(tasks.get('task-missing'), null);

  const updated = tasks.update(task.id, { title: 'Renamed', approval: 'plan', agent: 'codex', files: ['b.js'] });
  assert.equal(updated.title, 'Renamed');
  assert.equal(updated.approval, 'plan');
  assert.equal(updated.agent, 'codex');
  assert.equal(updated.model, 'default');
  assert.equal(updated.stage, 'pending');
  assert.deepEqual(updated.files, ['b.js']);
});

test('list returns newest first, filters by stage and validates the limit', () => {
  const { tasks, clock } = fixture();
  const a = tasks.create({ title: 'A' });
  clock.advance(1_000);
  const b = tasks.create({ title: 'B' });
  clock.advance(1_000);
  const c = tasks.create({ title: 'C' });

  assert.deepEqual(tasks.list().map((task) => task.id), [c.id, b.id, a.id]);
  assert.equal(tasks.list()[0].title, 'C');

  tasks.settle(a.id);
  assert.deepEqual(tasks.list({ stage: 'pending' }).map((task) => task.id), [c.id, b.id]);
  assert.deepEqual(tasks.list({ stage: 'completed' }).map((task) => task.id), [a.id]);

  assert.equal(tasks.list({ limit: 2 }).length, 2);
  assert.throws(() => tasks.list({ stage: 'archived' }), /stage must be one of/);
  assert.throws(() => tasks.list({ limit: 0 }), /limit must be an integer/);
  assert.throws(() => tasks.list({ limit: 201 }), /limit must be an integer/);
});

test('start refuses an approval mode the harness cannot map', async () => {
  const { tasks, calls } = fixture();
  const task = tasks.create({ title: 'Plan it', description: 'Do not write', agent: 'opencode', approval: 'plan' });

  await assert.rejects(() => tasks.start(task.id), /does not support approval mode "plan"/);
  assert.equal(calls.start.length, 0);
  assert.equal(calls.followup.length, 0);
  assert.equal(tasks.get(task.id).stage, 'pending');
});

test('start with wait=true moves a fresh task to review and records the run', async () => {  const { tasks, workers, calls, state } = fixture();
  const task = tasks.create({ title: 'Board', description: 'Build the kanban', cwd: 'C:\\work', approval: 'auto' });
  state.output = 'done building';

  const started = await tasks.start(task.id);
  assert.equal(calls.start.length, 1);
  assert.equal(calls.followup.length, 0);

  const call = calls.start[0];
  assert.equal(call.agent, 'claude');
  assert.equal(call.model, 'claude-sonnet-4-5');
  assert.equal(call.name, 'Board');
  assert.equal(call.cwd, 'C:\\work');
  assert.equal(call.approval, 'auto');
  assert.equal(call.wait, true);
  assert.equal(call.timeoutSeconds, undefined);
  assert.equal(call.prompt, '# Board\n\nBuild the kanban');

  assert.equal(started.stage, 'review');
  assert.equal(started.error, null);
  assert.equal(started.workerId, 'worker-1');
  assert.equal(started.sessionId, 'sess-1');
  assert.equal(started.startedAt, START);
  assert.equal(started.runs.length, 1);
  assert.equal(started.runs[0].workerId, 'worker-1');
  assert.equal(started.runs[0].status, 'done');
  assert.equal(started.runs[0].outputPreview, 'done building');
  assert.equal(started.runs[0].endedAt, START);
  assert.equal(started.runs[0].error, null);
  assert.equal(tasks.get(task.id).stage, 'review');
});

test('successful board turns detect PRs from assistant output once and keep task review independent of GitHub', async () => {
  const repo = path.resolve('project-fixture');
  const tree = path.resolve('worktree-fixture');
  const pull = { number: 71, title: 'Changes', state: 'open', url: 'https://github.com/local/board/pull/71', updatedAt: '' };
  const output = 'Opened ' + pull.url;
  const pending = Promise.withResolvers();
  const checks = [];
  const { tasks, state, clock } = fixture({
    worktrees: { get: id => id === 'tree' ? { path: tree, repo, status: 'active' } : null },
    github: {
      checkout: task => task.worktreeId === 'tree' ? tree : task.cwd,
      detect(cwd, turn) { checks.push({ cwd, turn }); return pending.promise; },
    },
  });
  const task = tasks.create({ title: 'Board', cwd: repo, worktreeId: 'tree',
    description: 'Prompt only https://github.com/local/board/pull/99' });
  assert.equal((await tasks.start(task.id, { wait: false })).stage, 'in_progress');
  const record = state.records.get('worker-1');
  clock.advance(2000);
  Object.assign(record, { status: 'idle', lastOutput: output });
  assert.equal(tasks.sync(task.id).stage, 'review');
  tasks.sync(task.id);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(checks, [{ cwd: tree, turn: { messages: [output], startedAt: START } }]);
  assert.equal(tasks.get(task.id).githubPullRequest, undefined);
  pending.resolve(pull);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(tasks.get(task.id).githubPullRequest, pull);
  state.output = 'Another ' + pull.url;
  await tasks.followup(task.id, 'Keep working');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(checks.length, 1, 'a linked open PR is preserved');
});

test('automatic PR association is discarded after manual re-link, checkout changes or failed turns', async () => {
  const repo = path.resolve('project-fixture');
  const other = path.resolve('other-fixture');
  const pull = { number: 71, title: 'Changes', state: 'open', url: 'https://github.com/local/board/pull/71', updatedAt: '' };
  const manual = { ...pull, number: 42, url: 'https://github.com/local/board/pull/42' };
  let lookup = Promise.withResolvers();
  let calls = 0;
  const { tasks, store, state } = fixture({ github: {
    checkout: task => task.cwd,
    detect: () => { calls += 1; return lookup.promise; },
  } });
  const task = tasks.create({ title: 'Board', description: 'Run the work', cwd: repo });
  state.output = pull.url;
  assert.equal((await tasks.start(task.id)).stage, 'review');
  assert.equal(calls, 1);
  tasks.linkGithubPull(task.id, manual);
  tasks.unlinkGithubPull(task.id, manual.url);
  lookup.resolve(pull);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(tasks.get(task.id).githubPullRequest, undefined, 'manual link and unlink invalidate a pending lookup');

  lookup = Promise.withResolvers();
  await tasks.followup(task.id, 'Try again');
  assert.equal(calls, 2);
  store.setSection('tasks', store.getSection('tasks').map(row => ({ ...row, cwd: other })));
  lookup.resolve(pull);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(tasks.get(task.id).githubPullRequest, undefined);
  await assert.rejects(tasks.followup(task.id, 'Stale checkout'), /original checkout/);
  assert.equal(calls, 2);

  tasks.update(task.id, { cwd: repo });
  state.status = 'failed';
  await tasks.followup(task.id, 'Do not detect from a failed run');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 2);
  assert.equal(tasks.get(task.id).githubPullRequest, undefined);
});

test('start reuses an idle linked worker through followup', async () => {
  const { tasks, calls, state } = fixture();
  const task = tasks.create({ title: 'Two turns', description: 'Two turns: keep going' });

  const first = await tasks.start(task.id);
  assert.equal(first.workerId, 'worker-1');
  assert.equal(calls.start[0].prompt, 'Two turns: keep going');

  const record = state.records.get('worker-1');
  record.status = 'idle';
  record.sessionId = 'sess-1';
  state.output = 'second answer';

  const second = await tasks.start(task.id);
  assert.equal(calls.start.length, 1);
  assert.equal(calls.followup.length, 1);
  assert.equal(calls.followup[0].id, 'worker-1');
  assert.equal(calls.followup[0].wait, true);
  assert.equal(calls.followup[0].prompt, 'Two turns: keep going');
  assert.equal(second.stage, 'review');
  assert.equal(second.workerId, 'worker-1');
  assert.deepEqual(second.runs.map((run) => run.status), ['done', 'done']);
  assert.equal(second.runs[1].outputPreview, 'second answer');
});

test('start forwards the task effort to a fresh worker only', async () => {
  const { tasks, calls, state } = fixture();
  const task = tasks.create({ title: 'Deep work', description: 'Deep work: think', effort: 'xhigh' });

  await tasks.start(task.id);
  assert.equal(calls.start.length, 1);
  assert.equal(calls.start[0].effort, 'xhigh');
  assert.equal(calls.followup.length, 0);

  // A resume keeps the effort stored on the worker, so no flag is re-sent.
  const record = state.records.get('worker-1');
  record.status = 'idle';
  record.sessionId = 'sess-1';
  await tasks.start(task.id);
  assert.equal(calls.start.length, 1);
  assert.equal(calls.followup.length, 1);
  assert.equal('effort' in calls.followup[0], false);

  // A task without an effort sends null, so the CLI default applies.
  const plain = tasks.create({ title: 'Plain', description: 'Plain work' });
  await tasks.start(plain.id);
  assert.equal(calls.start.at(-1).effort, null);
});

test('start with wait=false stays in_progress and sync is idempotent', async () => {
  const { tasks, calls, state, store, clock } = fixture();
  const task = tasks.create({ title: 'Async', description: 'Run later' });

  const started = await tasks.start(task.id, { wait: false, timeoutSeconds: 30 });
  assert.equal(calls.start[0].wait, false);
  assert.equal(calls.start[0].timeoutSeconds, 30);
  assert.equal(started.stage, 'in_progress');
  assert.equal(started.workerId, 'worker-1');
  assert.equal(started.runs[0].status, 'running');
  assert.equal(started.runs[0].endedAt, null);

  const pending = tasks.sync(task.id);
  assert.equal(pending.stage, 'in_progress');
  assert.equal(pending.runs[0].status, 'running');

  const record = state.records.get('worker-1');
  record.status = 'idle';
  record.lastOutput = 'finished';
  record.sessionId = 'sess-9';
  clock.advance(5_000);

  const synced = tasks.sync(task.id);
  assert.equal(synced.stage, 'review');
  assert.equal(synced.sessionId, 'sess-9');
  assert.equal(synced.runs[0].status, 'done');
  assert.equal(synced.runs[0].outputPreview, 'finished');
  assert.equal(synced.runs[0].endedAt, clock.now());

  const writes = store.writes.length;
  const again = tasks.sync(task.id);
  assert.deepEqual(again, synced);
  assert.equal(store.writes.length, writes);
  assert.equal(tasks.sync('task-missing'), null);
});

test('sync applies a failed wait=false turn only once', async () => {
  const { tasks, state, store } = fixture();
  const task = tasks.create({ title: 'Late fail', description: 'Nope' });
  await tasks.start(task.id, { wait: false });

  const record = state.records.get('worker-1');
  record.status = 'failed';
  record.error = 'boom';

  const synced = tasks.sync(task.id);
  assert.equal(synced.stage, 'in_progress');
  assert.equal(synced.error, 'boom');
  assert.equal(synced.runs[0].status, 'failed');
  assert.equal(synced.runs[0].error, 'boom');

  const writes = store.writes.length;
  assert.deepEqual(tasks.sync(task.id), synced);
  assert.equal(store.writes.length, writes);
});

test('a failed worker keeps the task in_progress with an error and can be retried', async () => {
  const { tasks, calls, state } = fixture();
  const task = tasks.create({ title: 'Fails', description: 'Try' });
  state.status = 'failed';
  state.error = 'exit code 1';

  const failed = await tasks.start(task.id);
  assert.equal(failed.stage, 'in_progress');
  assert.equal(failed.error, 'exit code 1');
  assert.equal(failed.runs[0].status, 'failed');
  assert.equal(failed.runs[0].error, 'exit code 1');
  assert.equal(failed.runs[0].outputPreview, '');

  state.status = 'idle';
  state.error = null;
  const retried = await tasks.start(task.id);
  assert.equal(calls.start.length, 2);
  assert.equal(retried.stage, 'review');
  assert.equal(retried.error, null);
  assert.deepEqual(retried.runs.map((run) => run.status), ['failed', 'done']);
});

test('a cancelled worker stays in_progress with error cancelled', async () => {
  const { tasks, state } = fixture();
  const task = tasks.create({ title: 'Cancel me', description: 'Work' });
  state.status = 'cancelled';

  const result = await tasks.start(task.id);
  assert.equal(result.stage, 'in_progress');
  assert.equal(result.error, 'cancelled');
  assert.equal(result.runs[0].status, 'cancelled');
  assert.equal(result.runs[0].error, 'cancelled');

  const stamp = result.updatedAt;
  const synced = tasks.sync(task.id);
  assert.equal(synced.stage, 'in_progress');
  assert.equal(synced.updatedAt, stamp);
  assert.equal(synced.runs[0].status, 'cancelled');
});

test('a start that throws leaves the task in_progress and rethrows', async () => {
  const { tasks, state } = fixture();
  const task = tasks.create({ title: 'Boom', description: 'Explode' });
  state.throwStart = 'spawn failed';

  await assert.rejects(tasks.start(task.id), /spawn failed/);
  const after = tasks.get(task.id);
  assert.equal(after.stage, 'in_progress');
  assert.equal(after.error, 'spawn failed');
  assert.equal(after.workerId, null);
  assert.equal(after.runs[0].status, 'failed');
  assert.equal(after.runs[0].error, 'spawn failed');

  state.throwStart = null;
  const ok = await tasks.start(task.id);
  assert.equal(ok.stage, 'review');
  assert.equal(ok.error, null);
});

test('start persists the running state before awaiting the worker turn', async () => {
  const { tasks, store, state } = fixture();
  const task = tasks.create({ title: 'Slow', description: 'Take your time' });
  let release;
  state.gate = new Promise((resolve) => {
    release = resolve;
  });

  const promise = tasks.start(task.id, { wait: true });
  const persisted = store.getSection('tasks').find((item) => item.id === task.id);
  assert.equal(persisted.stage, 'in_progress');
  assert.equal(persisted.runs[0].status, 'running');
  assert.equal(persisted.updatedAt, persisted.startedAt);

  release();
  const settled = await promise;
  assert.equal(settled.stage, 'review');
  assert.equal(settled.runs[0].status, 'done');
});

test('task details are captured for the next run and immutable while it is running', async () => {
  const { tasks, store, calls, state } = fixture();
  const task = tasks.create({ title: 'Queued', description: 'Original prompt' });
  const { runs, ...legacy } = store.getSection('tasks')[0];
  store.setSection('tasks', [legacy]);
  const saved = tasks.update(task.id, { title: 'Updated title', description: 'Use the updated prompt' });
  assert.equal(saved.stage, 'pending');
  assert.equal(saved.model, task.model);

  const started = await tasks.start(task.id, { wait: false });
  assert.match(calls.start[0].prompt, /Use the updated prompt/);
  assert.doesNotMatch(calls.start[0].prompt, /Original prompt/);
  assert.throws(() => tasks.update(task.id, { description: 'A racing write' }), /Stop the agent/);
  assert.equal(tasks.get(task.id).description, saved.description);

  state.records.get(started.workerId).status = 'idle';
  assert.equal(tasks.sync(task.id).stage, 'review');
  assert.equal(tasks.update(task.id, { description: '' }).description, '');
});

test('task replies preserve the worker and wait for admission before settling', async () => {
  const { tasks, calls, state } = fixture();
  const task = tasks.create({ title: 'Board comments', description: 'Original task description' });
  state.output = 'Prior output';
  const first = await tasks.followup(task.id, ' Custom first message ');
  assert.equal(first.stage, 'review');
  assert.equal(first.description, task.description);
  assert.equal(calls.start[0].prompt, 'Custom first message');

  const gate = Promise.withResolvers();
  state.gate = gate.promise;
  const pending = tasks.followup(task.id, ' Next message ', { wait: false });
  try {
    const interim = tasks.sync(task.id);
    assert.equal(interim.stage, 'in_progress');
    assert.equal(interim.runs.at(-1).status, 'running');
    assert.equal(interim.runs.at(-1).outputPreview, '');
    await assert.rejects(tasks.followup(task.id, 'Duplicate message'), /already running/);
  } finally {
    gate.resolve();
  }
  const admitted = await pending;
  assert.equal(admitted.workerId, first.workerId);
  assert.equal(admitted.sessionId, first.sessionId);
  assert.equal(calls.followup.length, 1);
  assert.equal(calls.followup[0].prompt, 'Next message');

  Object.assign(state.records.get(first.workerId), { status: 'idle', lastOutput: 'Reply output' });
  const finished = tasks.sync(task.id);
  assert.equal(finished.stage, 'review');
  assert.deepEqual(finished.runs.map(run => run.outputPreview), ['Prior output', 'Reply output']);
  tasks.settle(task.id);
  await assert.rejects(tasks.followup(task.id, 'Too late'), /Reopen the task/);
  assert.equal(calls.followup.length, 1);
});

test('queued replies wait for worker binding and drain FIFO once across simultaneous polls', async () => {
  const { tasks, calls, state } = fixture();
  const task = tasks.create({ title: 'Queue', description: 'Initial turn' });
  const startGate = Promise.withResolvers();
  state.gate = startGate.promise;
  const starting = tasks.start(task.id, { wait: false });
  tasks.queueReply(task.id, 'First queued reply');
  const enqueued = tasks.queueReply(task.id, 'Second queued reply');
  assert.equal(enqueued.workerId, null, 'a reply can wait for first-worker admission');
  await tasks.drainQueuedReplies();
  assert.deepEqual(calls.followup, []);
  startGate.resolve();
  const started = await starting;

  const worker = state.records.get(started.workerId);
  worker.status = 'idle';
  tasks.sync(task.id);
  await assert.rejects(tasks.followup(task.id, 'Do not overtake'), /queued replies first/);
  const followupGate = Promise.withResolvers();
  state.gate = followupGate.promise;
  const draining = tasks.drainQueuedReplies();
  try {
    assert.equal(tasks.get(task.id).queueClaim, enqueued.queue[0].id);
    assert.throws(() => tasks.removeQueuedReply(task.id, enqueued.queue[0].id), /being sent/);
    await tasks.drainQueuedReplies();
    assert.deepEqual(calls.followup.map(call => call.prompt), ['First queued reply']);
  } finally { followupGate.resolve(); }
  await draining;
  assert.deepEqual(tasks.get(task.id).queue, [enqueued.queue[1]]);
  await tasks.drainQueuedReplies();
  assert.equal(calls.followup.length, 1);

  state.gate = null;
  state.records.get(started.workerId).status = 'idle';
  await tasks.drainQueuedReplies();
  assert.deepEqual(calls.followup.map(({ id, prompt }) => [id, prompt]), [
    [started.workerId, 'First queued reply'], [started.workerId, 'Second queued reply'],
  ]);
  assert.deepEqual(tasks.get(task.id).queue, []);
  assert.equal(tasks.get(task.id).runs.length, 3);
  Object.assign(state.records.get(started.workerId), { status: 'idle', lastOutput: 'Last queued reply completed' });
  await tasks.drainQueuedReplies();
  const completed = tasks.get(task.id);
  assert.equal(completed.stage, 'review');
  assert.equal(completed.runs.at(-1).outputPreview, 'Last queued reply completed');
  assert.equal(calls.followup.length, 2);
});

test('the editor pauses the matching queued reply and preserves its place on save', async () => {
  const { tasks, workers, state, calls } = fixture();
  const task = tasks.create({ title: 'Queue editor', description: 'Initial turn' });
  const started = await tasks.start(task.id, { wait: false });
  const first = tasks.queueReply(task.id, 'First draft').queue[0];
  const second = tasks.queueReply(task.id, 'Second draft').queue[1];
  assert.equal(tasks.beginQueuedEdit(task.id, first.id).queueEditing, first.id);
  assert.equal(tasks.beginQueuedEdit(task.id, first.id).queueEditing, first.id);
  assert.throws(() => tasks.beginQueuedEdit(task.id, second.id), /current queued reply/);
  workers.steerReply = () => assert.fail('an editing entry cannot be steered');
  assert.throws(() => tasks.steerReply(task.id, { entryId: first.id }), /Finish editing/);
  state.records.get(started.workerId).status = 'idle';
  await tasks.drainQueuedReplies();
  assert.deepEqual(calls.followup, []);
  await assert.rejects(tasks.sendQueuedReply(task.id, first.id), /Finish editing/);
  assert.equal(tasks.cancelQueuedEdit(task.id, second.id).queueEditing, first.id);

  const saved = tasks.updateQueuedReply(task.id, first.id, ' Edited first draft ');
  assert.deepEqual(saved.queue, [{ ...first, prompt: 'Edited first draft' }, second]);
  assert.equal(saved.queueEditing, null);
  await tasks.drainQueuedReplies();
  assert.equal(calls.followup[0].prompt, 'Edited first draft');
  assert.deepEqual(tasks.get(task.id).queue, [second]);
  tasks.beginQueuedEdit(task.id, second.id);
  assert.equal(tasks.removeQueuedReply(task.id, second.id).queueEditing, null);
});

test('board steering retains a durable claim until the existing worker confirms delivery', async () => {
  const { tasks, workers, state, calls } = fixture();
  const task = tasks.create({ title: 'Live reply', description: 'Initial turn' });
  const started = await tasks.start(task.id, { wait: false });
  const queued = tasks.queueReply(task.id, 'Already queued').queue[0];
  const admitted = [];
  workers.steerReply = (id, incoming) => {
    assert.equal(id, started.workerId);
    assert.ok(tasks.get(task.id).queueClaim);
    admitted.push(incoming);
    return true;
  };

  const direct = tasks.steerReply(task.id, { prompt: ' Live addition ' });
  assert.equal(direct.delivery, 'steering');
  assert.deepEqual(direct.task.queue.map(entry => entry.prompt), ['Already queued', 'Live addition']);
  assert.equal(direct.task.queueClaim, direct.task.queue[1].id);
  assert.throws(() => tasks.removeQueuedReply(task.id, direct.task.queueClaim), /being sent/);
  assert.equal(tasks.steerReply(task.id, { entryId: queued.id }).delivery, 'retained');
  admitted[0].onDelivered();
  admitted[0].onUncertain();
  assert.deepEqual(tasks.get(task.id).queue, [queued]);
  assert.equal(tasks.get(task.id).queueClaim, null);
  assert.equal(tasks.get(task.id).queueHold, null);

  assert.equal(tasks.steerReply(task.id, { entryId: queued.id }).delivery, 'steering');
  admitted[1].onRejected({ mode: 'next-turn' });
  assert.deepEqual(tasks.get(task.id).queue, [queued]);
  assert.equal(tasks.get(task.id).queueClaim, null);
  workers.steerReply = () => false;
  assert.equal(tasks.steerReply(task.id, { prompt: 'Keep after refusal' }).delivery, 'queued');
  assert.equal(tasks.get(task.id).queue.at(-1).prompt, 'Keep after refusal');

  workers.steerReply = (_id, incoming) => { admitted.push(incoming); return true; };
  assert.equal(tasks.steerReply(task.id, { entryId: queued.id }).delivery, 'steering');
  admitted[2].onRejected({ mode: 'live' });
  assert.equal(tasks.get(task.id).queueHold, 'uncertain');
  assert.equal(tasks.get(task.id).queueClaim, queued.id);
  state.records.get(started.workerId).status = 'idle';
  await tasks.drainQueuedReplies();
  assert.deepEqual(calls.followup, []);
  assert.equal(tasks.removeQueuedReply(task.id, queued.id).queueHold, 'restart');
});

test('a task can select a worktree before starting and keeps that checkout for its conversation', async () => {
  const repo = path.resolve('project');
  const first = path.resolve('checkout-a');
  const second = path.resolve('checkout-b');
  const worktrees = { get: id => ({ repo, path: id === 'a' ? first : second, status: 'active' }) };
  const { tasks, calls, state } = fixture({ worktrees });
  const task = tasks.create({ title: 'Worktree queue', description: 'First turn', cwd: repo, worktreeId: 'b' });
  assert.equal(tasks.update(task.id, { worktreeId: 'a' }).worktreeId, 'a');
  const launch = Promise.withResolvers();
  state.gate = launch.promise;
  const starting = tasks.start(task.id);
  assert.throws(() => tasks.update(task.id, { worktreeId: 'b' }), /original checkout/);
  launch.resolve();
  await starting;
  state.gate = null;
  const [entry] = tasks.queueReply(task.id, 'The next step').queue;

  assert.throws(() => tasks.update(task.id, { worktreeId: 'b' }), /original checkout/);
  assert.throws(() => tasks.update(task.id, { cwd: path.resolve('other-project') }), /original checkout/);
  assert.equal(tasks.update(task.id, { cwd: repo + path.sep, title: 'Updated title' }).worktreeId, 'a');
  await tasks.sendQueuedReply(task.id, entry.id, { wait: true });
  assert.equal(calls.start[0].cwd, first);
  assert.equal(calls.followup[0].prompt, entry.prompt);
  assert.equal(tasks.get(task.id).runs.length, 2);
});

test('a stale worktree binding holds its replies across dispatch, steering and restart', async () => {
  const repo = path.resolve('project');
  const first = path.resolve('checkout-a');
  const second = path.resolve('checkout-b');
  const worktrees = { get: id => ({ repo, path: id === 'a' ? first : second, status: 'active' }) };
  const { tasks, workers, store, calls, state } = fixture({ worktrees });
  const task = tasks.create({ title: 'Old checkout', description: 'First turn', cwd: repo, worktreeId: 'a' });
  const started = await tasks.start(task.id, { wait: false });
  const [entry] = tasks.queueReply(task.id, 'Keep this reply').queue;
  store.setSection('tasks', store.getSection('tasks').map(row => ({ ...row, worktreeId: 'b' })));
  workers.steerReply = () => assert.fail('the old worker must not receive live input');
  assert.equal(tasks.steerReply(task.id, { entryId: entry.id }).delivery, 'retained');
  assert.equal((await tasks.sendQueuedNow(task.id, entry.id)).delivery, 'retained');
  assert.deepEqual(calls.cancel, []);

  state.records.get(started.workerId).status = 'idle';
  await tasks.drainQueuedReplies();
  assert.equal(tasks.get(task.id).queueHold, 'unavailable');
  assert.deepEqual(calls.followup, []);
  assert.deepEqual(tasks.get(task.id).queue, [entry]);
  assert.equal(tasks.get(task.id).runs.length, 1);

  const reopened = createTasks({ store, workers, worktrees });
  await assert.rejects(reopened.sendQueuedReply(task.id, entry.id), /original checkout/);
  assert.equal((await reopened.resumeQueue(task.id)).queueHold, 'unavailable');
  assert.deepEqual(reopened.get(task.id).queue, [entry]);
  assert.deepEqual(calls.followup, []);
  assert.equal(reopened.update(task.id, { worktreeId: 'a' }).workerId, started.workerId);
  await reopened.resumeQueue(task.id);
  assert.equal(calls.followup.length, 1);
  assert.equal(calls.followup[0].prompt, entry.prompt);
  assert.deepEqual(reopened.get(task.id).queue, []);
  assert.equal(reopened.get(task.id).runs.length, 2);
});

test('stop, failure and restart hold queued replies until resume, while uncertain delivery is never replayed', async () => {
  const { tasks, store, workers, calls, state } = fixture();
  const task = tasks.create({ title: 'Queue recovery', description: 'Initial turn' });
  const started = await tasks.start(task.id, { wait: false });
  tasks.queueReply(task.id, 'Do this after resuming');
  tasks.stop(task.id);
  assert.equal(tasks.get(task.id).queueHold, 'stopped');
  await tasks.drainQueuedReplies();
  assert.equal(calls.followup.length, 0);
  await tasks.resumeQueue(task.id);
  assert.equal(calls.followup[0].prompt, 'Do this after resuming');

  tasks.queueReply(task.id, 'Survive failure');
  state.records.get(started.workerId).status = 'failed';
  await tasks.drainQueuedReplies();
  assert.equal(tasks.get(task.id).queueHold, 'failed');
  assert.equal(calls.followup.length, 1);

  const recovered = createTasks({ store, workers });
  assert.equal(recovered.get(task.id).queueHold, 'restart');
  await recovered.drainQueuedReplies();
  assert.equal(calls.followup.length, 1);
  const held = recovered.get(task.id);
  store.setSection('tasks', [{ ...held, queueClaim: held.queue[0].id }]);
  const uncertain = createTasks({ store, workers });
  assert.equal(uncertain.get(task.id).queueHold, 'uncertain');
  await assert.rejects(uncertain.resumeQueue(task.id), /uncertain delivery/);
  await assert.rejects(uncertain.sendQueuedReply(task.id, held.queue[0].id), /uncertain delivery/);
  assert.deepEqual(uncertain.removeQueuedReply(task.id, held.queue[0].id).queue, []);
  assert.equal(calls.followup.length, 1);

  // Stop can land while worker admission is still awaiting its MCP wrapper.
  // A late admission must remain stopped and its accepted message must not replay.
  state.records.get(started.workerId).status = 'idle';
  uncertain.queueReply(task.id, 'Stop during admission');
  uncertain.queueReply(task.id, 'Keep waiting');
  const gate = Promise.withResolvers();
  state.gate = gate.promise;
  const resume = uncertain.resumeQueue(task.id);
  try {
    assert.ok(uncertain.get(task.id).queueClaim);
    uncertain.stop(task.id);
  } finally { gate.resolve(); }
  await resume;
  assert.equal(uncertain.get(task.id).runs.at(-1).status, 'cancelled');
  assert.equal(uncertain.get(task.id).queueHold, 'stopped');
  assert.deepEqual(uncertain.get(task.id).queue.map(entry => entry.prompt), ['Keep waiting']);
  assert.equal(state.records.get(started.workerId).status, 'cancelled');
  assert.equal(calls.followup.filter(call => call.prompt === 'Stop during admission').length, 1);
});

test('queued full-access replies require approval even when the task setting differs from the bound worker', async () => {
  const { tasks, calls, state } = fixture();
  const task = tasks.create({ title: 'Approval', description: 'Initial turn' });
  const started = await tasks.start(task.id);
  state.records.get(started.workerId).approval = 'full';
  const queued = tasks.queueReply(task.id, 'Full-access reply');
  tasks.queueReply(task.id, 'Still gated');
  assert.equal(queued.queueHold, 'approval');
  assert.equal(tasks.queuedReplyRequiresApproval(task.id), true);
  await tasks.drainQueuedReplies();
  assert.equal((await tasks.resumeQueue(task.id)).queueHold, 'approval');
  await assert.rejects(tasks.sendQueuedReply(task.id, queued.queue[0].id), /requires approval/);
  assert.equal(calls.followup.length, 0);
  const sent = await tasks.sendQueuedReply(task.id, queued.queue[0].id, { approved: true });
  assert.deepEqual(calls.followup.map(call => call.prompt), ['Full-access reply']);
  assert.equal(sent.queueHold, 'approval');
  assert.deepEqual(sent.queue.map(entry => entry.prompt), ['Still gated']);
});

test('queue reorder validates an exact permutation and priority sends preserve other positions and holds', async () => {
  const { tasks, calls, state } = fixture();
  const task = tasks.create({ title: 'Queue order', description: 'Initial turn' });
  const started = await tasks.start(task.id);
  tasks.queueReply(task.id, 'First reply');
  tasks.queueReply(task.id, 'Second reply');
  const [first, second, third] = tasks.queueReply(task.id, 'Third reply').queue;
  assert.throws(() => tasks.reorderQueue(task.id, [third.id, first.id]), /exactly once/);
  assert.throws(() => tasks.reorderQueue(task.id, [third.id, first.id, first.id]), /exactly once/);
  assert.throws(() => tasks.reorderQueue(task.id, [third.id, first.id, 'stale']), /exactly once/);
  tasks.beginQueuedEdit(task.id, first.id);
  assert.throws(() => tasks.reorderQueue(task.id, [third.id, first.id, second.id]), /Finish sending or editing/);
  tasks.cancelQueuedEdit(task.id, first.id);
  assert.deepEqual(tasks.reorderQueue(task.id, [third.id, first.id, second.id]).queue, [third, first, second]);
  state.records.get(started.workerId).status = 'running';
  assert.equal((await tasks.sendQueuedNow(task.id, second.id)).delivery, 'retained');
  assert.deepEqual(calls.cancel, [], 'a worker turn outside this board run is not interrupted');
  state.records.get(started.workerId).status = 'idle';
  tasks.stop(task.id);
  const sent = await tasks.sendQueuedNow(task.id, second.id);
  assert.equal(sent.delivery, 'sent');
  assert.equal(sent.task.queuePriority, null);
  assert.equal(sent.task.queueHold, 'stopped');
  assert.deepEqual(sent.task.queue, [third, first]);
  assert.deepEqual(calls.followup.map(call => [call.id, call.prompt]), [[started.workerId, second.prompt]]);
  state.records.get(started.workerId).status = 'idle';
  await tasks.drainQueuedReplies();
  assert.equal(calls.followup.length, 1);
});

test('send now tries steering, waits for cancellation to settle after refusal, and sends the selected reply once', async () => {
  const { tasks, workers, calls, state } = fixture();
  const task = tasks.create({ title: 'Priority', description: 'Initial turn' });
  const started = await tasks.start(task.id, { wait: false });
  tasks.queueReply(task.id, 'Ordinary next');
  const [first, second] = tasks.queueReply(task.id, 'Priority next').queue;
  const settling = Promise.withResolvers();
  workers.whenSettled = () => settling.promise;
  const receipts = [];
  workers.steerReply = (_id, receipt) => { receipts.push(receipt); return true; };
  assert.equal((await tasks.sendQueuedNow(task.id, second.id)).delivery, 'steering');
  assert.equal(tasks.get(task.id).queueClaim, second.id);
  assert.throws(() => tasks.reorderQueue(task.id, [second.id, first.id]), /Finish sending or editing/);
  receipts[0].onRejected({ mode: 'next-turn' });
  assert.equal(tasks.get(task.id).queuePriority.id, second.id);
  assert.equal(tasks.get(task.id).runs.at(-1).status, 'cancelled');
  await tasks.drainQueuedReplies();
  assert.deepEqual(calls.followup, []);
  assert.deepEqual(calls.cancel, [started.workerId]);
  settling.resolve();
  await new Promise(resolve => setImmediate(resolve));
  await tasks.drainQueuedReplies();
  await tasks.drainQueuedReplies();
  assert.deepEqual(calls.followup.map(call => [call.id, call.prompt]), [[started.workerId, second.prompt]]);
  assert.deepEqual(tasks.get(task.id).queue, [first]);
  assert.equal(tasks.get(task.id).queueHold, null);
});

test('priority steering never stops on uncertain or confirmed delivery, and a fresh full turn needs approval', async () => {
  const { tasks, store, workers, calls, state } = fixture();
  const task = tasks.create({ title: 'Priority approval', description: 'Initial turn' });
  const started = await tasks.start(task.id, { wait: false });
  state.records.get(started.workerId).approval = 'full';
  tasks.queueReply(task.id, 'Keep queued');
  const [first, live] = tasks.queueReply(task.id, 'Live reply').queue;
  let receipt;
  workers.steerReply = (_id, request) => { receipt = request; return true; };
  assert.equal((await tasks.sendQueuedNow(task.id, live.id)).delivery, 'steering');
  receipt.onDelivered();
  assert.deepEqual(tasks.get(task.id).queue, [first]);
  assert.equal((await tasks.sendQueuedNow(task.id, first.id)).delivery, 'steering');
  receipt.onUncertain();
  assert.equal(tasks.get(task.id).queueHold, 'uncertain');
  assert.equal((await tasks.sendQueuedNow(task.id, first.id, { approved: true })).delivery, 'retained');
  assert.deepEqual(calls.cancel, []);
  tasks.removeQueuedReply(task.id, first.id);
  const queued = tasks.queueReply(task.id, 'Authorized priority').queue[0];
  workers.steerReply = () => false;
  assert.equal((await tasks.sendQueuedNow(task.id, queued.id)).delivery, 'approval');
  assert.deepEqual(calls.cancel, []);
  const stopping = await tasks.sendQueuedNow(task.id, queued.id, { approved: true });
  assert.equal(stopping.delivery, 'stopping');
  assert.equal(stopping.task.queuePriority.approved, true);
  const recovered = createTasks({ store, workers });
  assert.equal(recovered.get(task.id).queuePriority, null);
  assert.equal(recovered.get(task.id).queueHold, 'restart');
  await recovered.drainQueuedReplies();
  assert.deepEqual(calls.followup, []);
  assert.equal((await recovered.sendQueuedNow(task.id, queued.id)).delivery, 'approval');
  assert.equal((await recovered.sendQueuedNow(task.id, queued.id, { approved: true })).delivery, 'sent');
  assert.deepEqual(calls.followup.map(call => call.prompt), [queued.prompt]);
});

test('priority stop timeout holds the reply without retry, even after native shutdown later completes', async () => {
  const { tasks, workers, clock, calls } = fixture();
  const task = tasks.create({ title: 'Slow stop', description: 'Original turn' });
  await tasks.start(task.id, { wait: false });
  const [entry] = tasks.queueReply(task.id, 'Keep this reply').queue;
  const settling = Promise.withResolvers();
  workers.whenSettled = () => settling.promise;
  assert.equal((await tasks.sendQueuedNow(task.id, entry.id)).delivery, 'stopping');
  clock.advance(10_001);
  await tasks.drainQueuedReplies();
  const held = tasks.get(task.id);
  assert.equal(held.queuePriority, null);
  assert.equal(held.queueHold, 'unavailable');
  assert.deepEqual(held.queue, [entry]);
  await assert.rejects(tasks.resumeQueue(task.id), /still shutting down/);
  assert.deepEqual(calls.followup, []);
  settling.resolve();
  await new Promise(resolve => setImmediate(resolve));
  await tasks.drainQueuedReplies();
  assert.deepEqual(calls.followup, []);
  assert.equal((await tasks.sendQueuedNow(task.id, entry.id)).delivery, 'sent');
  assert.deepEqual(calls.followup.map(call => call.prompt), [entry.prompt]);
});

test('start refuses empty descriptions and concurrent runs', async () => {
  const { tasks, calls, state } = fixture();
  const blank = tasks.create({ title: 'Blank' });
  await assert.rejects(tasks.start(blank.id), /description/);
  assert.equal(calls.start.length, 0);

  const task = tasks.create({ title: 'Busy', description: 'Work work' });
  const first = tasks.start(task.id, { wait: false });
  await assert.rejects(tasks.start(task.id, { wait: false }), /already running/);
  await first;

  await assert.rejects(tasks.start(task.id, { wait: false }), /already running/);
  state.records.get('worker-1').status = 'idle';

  const third = await tasks.start(task.id, { wait: false });
  assert.equal(third.stage, 'in_progress');
  assert.equal(third.workerId, 'worker-1');
  assert.equal(calls.followup.length, 1);
  assert.equal(calls.followup[0].wait, false);
});

test('settle completes, reopen returns to review and stop cancels the worker', async () => {
  const { tasks, calls, state, clock } = fixture();
  const task = tasks.create({ title: 'Flow', description: 'Ship it' });
  await tasks.start(task.id, { wait: false });

  clock.advance(1_000);
  const stopped = tasks.stop(task.id);
  assert.equal(stopped.stage, 'in_progress');
  assert.equal(stopped.error, 'stopped');
  assert.equal(stopped.runs[0].status, 'cancelled');
  assert.equal(stopped.runs[0].endedAt, clock.now());
  assert.deepEqual(calls.cancel, ['worker-1']);
  assert.equal(state.records.get('worker-1').status, 'cancelled');

  clock.advance(1_000);
  const settled = tasks.settle(task.id);
  assert.equal(settled.stage, 'completed');
  assert.equal(settled.completedAt, clock.now());

  const reopened = tasks.reopen(task.id);
  assert.equal(reopened.stage, 'review');
  assert.equal(reopened.completedAt, null);
  assert.equal(reopened.workerId, 'worker-1');

  assert.throws(() => tasks.settle('task-missing'), /unknown task/);
  assert.throws(() => tasks.stop('task-missing'), /unknown task/);

  const idle = tasks.create({ title: 'Idle' });
  assert.equal(tasks.stop(idle.id).error, 'stopped');
  assert.equal(tasks.stop(idle.id).runs.length, 0);
});

test('remove refuses while the linked worker is running', async () => {
  const { tasks, state } = fixture();
  const task = tasks.create({ title: 'Keep', description: 'Run' });
  await tasks.start(task.id, { wait: false });

  assert.throws(() => tasks.remove(task.id), /running worker/);
  assert.equal(tasks.get(task.id).id, task.id);

  state.records.get('worker-1').status = 'idle';
  assert.equal(tasks.remove(task.id), true);
  assert.equal(tasks.get(task.id), null);
  assert.equal(tasks.remove('task-missing'), false);
  assert.deepEqual(tasks.list(), []);
});

test('run output preview is capped at 2000 characters', async () => {
  const { tasks, state } = fixture();
  const task = tasks.create({ title: 'Long', description: 'Talk a lot' });
  state.output = 'z'.repeat(3_000);

  const started = await tasks.start(task.id);
  assert.equal(started.runs[0].outputPreview.length, 2_000);
  assert.equal(started.runs.length, 1);
});

test('the board is capped at 200 tasks, dropping the oldest', () => {
  const { tasks } = fixture();
  for (let index = 0; index < 201; index += 1) tasks.create({ title: `Task ${index}` });
  const list = tasks.list({ limit: 200 });
  assert.equal(list.length, 200);
  assert.equal(list[0].title, 'Task 200');
  assert.equal(list[list.length - 1].title, 'Task 1');
});

test('providerId is optional, validated against the agent and persisted', () => {
  const { tasks, store } = fixture();
  const plain = tasks.create({ title: 'Plain' });
  assert.equal(plain.providerId, null, 'no saved default, no row');

  const glm = tasks.create({ title: 'GLM work', agent: 'claude', providerId: ' glm ' });
  assert.equal(glm.providerId, 'glm');
  assert.equal(tasks.get(glm.id).providerId, 'glm');
  assert.equal(store.getSection('tasks').find((task) => task.id === glm.id).providerId, 'glm');

  // A row owned by another harness, an unknown id or a blank string is null.
  assert.equal(tasks.create({ title: 'x', agent: 'codex', providerId: 'glm' }).providerId, null);
  assert.equal(tasks.create({ title: 'x', providerId: 'not-a-provider' }).providerId, null);
  assert.equal(tasks.create({ title: 'x', providerId: '' }).providerId, null);
  assert.throws(() => tasks.create({ title: 'x', providerId: 7 }), /providerId must be a string or null/);

  assert.equal(tasks.update(glm.id, { providerId: 'mimo' }).providerId, 'mimo');
  assert.equal(tasks.update(glm.id, { title: 'Renamed' }).providerId, 'mimo', 'a patch without providerId keeps it');
  assert.equal(tasks.update(glm.id, { providerId: null }).providerId, null, 'an explicit null clears it');
  assert.equal(tasks.update(glm.id, { providerId: 'glm' }).providerId, 'glm');
  // Switching the agent re-resolves the provider row for that agent.
  assert.equal(tasks.update(glm.id, { agent: 'codex' }).providerId, null);
  assert.equal(tasks.get(glm.id).providerId, null);
});

test('the saved default providerId is applied only when it fits the task agent', () => {
  const { tasks } = fixture({
    defaults: { agent: 'claude', model: 'claude-sonnet-4-5', providerId: 'glm' },
  });
  assert.equal(tasks.create({ title: 'default claude' }).providerId, 'glm');
  assert.equal(tasks.create({ title: 'explicit claude', agent: 'claude', providerId: 'mimo' }).providerId, 'mimo');
  assert.equal(tasks.create({ title: 'codex work', agent: 'codex' }).providerId, null, 'glm belongs to claude');
});

test('a named task keeps the roster default provider and requests exact-provider launch validation', async () => {
  const state = {
    defaults: { agent: 'claude', model: 'fallback-model', providerId: 'glm' },
    activeProfileId: 'reviewers',
    teamEnabled: true,
    profiles: [{
      id: 'reviewers',
      name: 'Reviewers',
      rosterOnly: true,
      workers: [{ id: 'claude-default', name: 'Claude', provider: 'claude', model: 'approved-model', providerId: null, enabled: true }],
    }],
    providers: [{ id: 'glm', agent: 'claude', name: 'GLM', protocol: 'anthropic', keyEnv: 'ZAI_API_KEY', models: [], enabled: true }],
  };
  const { tasks, calls } = fixture({ state });
  const task = tasks.create({ title: 'Bound task', description: 'Keep this assignment on its roster row', agent: 'claude', model: 'approved-model' }, {
    teamProfileId: 'reviewers',
  });

  assert.equal(task.providerId, null, 'a global GLM default must not replace the roster entry’s default provider');
  assert.equal(task.teamProfileId, 'reviewers');
  await tasks.start(task.id);
  assert.equal(calls.start.length, 1);
  assert.equal(calls.start[0].providerId, null);
  assert.equal(calls.start[0].exactProvider, true, 'the persisted named-team provider choice is rechecked at launch');
  assert.equal(calls.start[0].exec.teamProfileId, 'reviewers');
});

test('start forwards the task providerId to a fresh worker', async () => {
  const { tasks, calls } = fixture();
  const task = tasks.create({ title: 'GLM work', description: 'Do GLM work', providerId: 'glm' });

  await tasks.start(task.id);
  assert.equal(calls.start.length, 1);
  assert.equal(calls.start[0].providerId, 'glm');
  assert.equal(calls.start[0].agent, 'claude');

  const plain = tasks.create({ title: 'Plain', description: 'Plain work' });
  await tasks.start(plain.id);
  assert.equal(calls.start.at(-1).providerId, null);

  // A resume reuses the worker record, so no provider is re-sent.
  assert.equal(calls.followup.length, 0);
});

test('an explicit blank providerId clears instead of inheriting the saved default', () => {
  const { tasks } = fixture({ defaults: { agent: 'claude', model: 'claude-sonnet-4-5', providerId: 'glm' } });
  assert.equal(tasks.create({ title: 'inherit' }).providerId, 'glm');
  assert.equal(tasks.create({ title: 'blank', providerId: '   ' }).providerId, null);
  const task = tasks.create({ title: 'clear later' });
  assert.equal(task.providerId, 'glm');
  assert.equal(tasks.update(task.id, { providerId: '' }).providerId, null);
});
