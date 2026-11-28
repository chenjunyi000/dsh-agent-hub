/**
 * workers.js permission mode + task linkage — offline, no child processes.
 *
 * The store is an in-memory stand-in that keeps every field it is given (the
 * shipped store persists `approval`/`taskId` per docs/p5-integration.md §1), so
 * these tests pin workers.js' own contract: what it records and what it hands
 * to `runner.run`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkers } from '../src/workers.js';
import { withDrivers } from '../src/runner-drivers.js';

function memoryStore() {
  const state = {
    defaults: { agent: 'claude', model: 'default' },
    providers: [],
  };
  const records = new Map();
  const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
  const put = (record) => {
    records.set(record.id, clone(record));
    return clone(record);
  };
  return {
    records,
    get() { return clone(state); },
    upsertWorker(input) { return put(input); },
    updateWorker(id, patch) {
      const current = records.get(id);
      if (!current) return null;
      return put({ ...current, ...clone(patch ?? {}) });
    },
    getWorker(id) { return clone(records.get(id) ?? null); },
    listWorkers(limit = 30) {
      return [...records.values()].slice(-limit).reverse().map(clone);
    },
  };
}

function okResult(id, index) {
  return {
    id,
    ok: true,
    output: `answer ${index}`,
    sessionId: 'native-session-1',
    usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 12, costUsd: 0 },
    exitCode: 0,
    stderr: '',
    durationMs: 5,
    truncated: false,
    timedOut: false,
    cancelled: false,
    error: null,
  };
}

function failedResult(id) {
  return {
    id,
    ok: false,
    output: '',
    sessionId: null,
    usage: null,
    exitCode: 2,
    stderr: 'boom',
    durationMs: 5,
    truncated: false,
    timedOut: false,
    cancelled: false,
    error: 'exited with code 2: boom',
  };
}

function fixture({ fail = false, driverOptions = null } = {}) {
  const store = memoryStore();
  const calls = [];
  const cancelled = [];
  const runner = {
    async run(input) {
      calls.push(input);
      return fail ? failedResult(input.id) : okResult(input.id, calls.length);
    },
    cancel(id) { cancelled.push(id); return true; },
  };
  const detector = {
    get(id) { return { installed: true, path: `C:\\bin\\${id}.cmd` }; },
  };
  const secrets = { source() { return 'none'; }, get() { return ''; } };
  const workers = createWorkers({
    store, detector, runner: driverOptions ? withDrivers(runner, driverOptions) : runner, secrets, now: () => 2000,
  });
  return { store, workers, calls, cancelled };
}

test('start stores approval + taskId and forwards approval to the runner', async () => {
  const { workers, calls, store } = fixture();
  const worker = await workers.start({
    agent: 'claude',
    prompt: 'do the task',
    approval: 'plan',
    taskId: 'task-42',
    cwd: process.cwd(),
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].approval, 'plan');
  assert.equal(calls[0].resumeSessionId ?? null, null);

  assert.equal(worker.approval, 'plan');
  assert.equal(worker.taskId, 'task-42');
  assert.equal(worker.status, 'idle');

  // Persisted, not just returned: read() re-reads the store.
  const stored = workers.read(worker.id);
  assert.equal(stored.approval, 'plan');
  assert.equal(stored.taskId, 'task-42');
  assert.equal(store.records.get(worker.id).approval, 'plan');
  assert.equal(store.records.get(worker.id).taskId, 'task-42');

  const listed = workers.list().find((row) => row.id === worker.id);
  assert.equal(listed.approval, 'plan');
  assert.equal(listed.taskId, 'task-42');
});

test('start defaults to approval "ask" and no taskId', async () => {
  const { workers, calls } = fixture();
  const worker = await workers.start({ agent: 'claude', prompt: 'plain turn', cwd: process.cwd() });

  assert.equal(worker.approval, 'ask');
  assert.equal(worker.taskId, null);
  assert.equal(calls[0].approval, 'ask');
});

test('an unknown approval mode fails closed to "ask"; case/padding are normalized', async () => {
  const { workers, calls } = fixture();
  const unknown = await workers.start({ agent: 'claude', prompt: 'a', approval: 'yolo', cwd: process.cwd() });
  assert.equal(unknown.approval, 'ask');
  assert.equal(calls[0].approval, 'ask');

  const padded = await workers.start({ agent: 'claude', prompt: 'b', approval: '  Full ', cwd: process.cwd() });
  assert.equal(padded.approval, 'full');
  assert.equal(calls[1].approval, 'full');
});

test('followup reuses the stored approval and taskId', async () => {
  const { workers, calls } = fixture();
  const worker = await workers.start({
    agent: 'claude',
    prompt: 'first',
    approval: 'full',
    taskId: 'task-7',
    cwd: process.cwd(),
  });
  assert.equal(calls[0].approval, 'full');

  const followed = await workers.followup({ id: worker.id, prompt: 'second', approval: 'auto' });
  assert.equal(calls[1].approval, 'full', 'a follow-up must not change access');
  assert.equal(calls[1].resumeSessionId, 'native-session-1');
  assert.equal(followed.approval, 'full');
  assert.equal(followed.taskId, 'task-7');
  assert.equal(followed.turns, 2);
});

test('a failed turn still records the approval, taskId and error', async () => {
  const { workers, calls, store } = fixture({ fail: true });
  const worker = await workers.start({
    agent: 'claude',
    prompt: 'will fail',
    approval: 'review',
    taskId: 'task-9',
    cwd: process.cwd(),
  });

  assert.equal(calls[0].approval, 'review');
  assert.equal(worker.status, 'failed');
  assert.equal(worker.turns, 1);
  assert.match(worker.error, /exited with code 2/);
  assert.equal(worker.approval, 'review');
  assert.equal(worker.taskId, 'task-9');
  assert.equal(store.records.get(worker.id).approval, 'review');
  assert.equal(store.records.get(worker.id).taskId, 'task-9');
  assert.equal(worker.transcript.at(-1).role, 'assistant');
});

test('cancel and read keep the recorded approval', async () => {
  const { workers, calls } = fixture();
  const worker = await workers.start({
    agent: 'claude',
    prompt: 'cancellable',
    approval: 'auto',
    taskId: 'task-11',
    wait: false,
    cwd: process.cwd(),
  });
  while (calls.length === 0) await new Promise((resolve) => setTimeout(resolve, 2));

  const cancelled = workers.cancel(worker.id);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.approval, 'auto');
  assert.equal(cancelled.taskId, 'task-11');
  assert.equal(workers.read(worker.id).approval, 'auto');
});

test('start stores a normalized effort and forwards it to the runner', async () => {
  const { workers, calls, store } = fixture();
  const worker = await workers.start({
    agent: 'claude',
    prompt: 'think hard',
    effort: '  XHIGH ',
    cwd: process.cwd(),
  });
  assert.equal(worker.effort, 'xhigh');
  assert.equal(calls[0].effort, 'xhigh');
  assert.equal(store.records.get(worker.id).effort, 'xhigh', 'persisted');
  assert.equal(workers.read(worker.id).effort, 'xhigh');

  const plain = await workers.start({ agent: 'claude', prompt: 'no effort', cwd: process.cwd() });
  assert.equal(plain.effort, null);
  assert.equal(calls[1].effort, null);

  const junk = await workers.start({ agent: 'claude', prompt: 'junk', effort: 'turbo', cwd: process.cwd() });
  assert.equal(junk.effort, null, 'an unknown level becomes null');
  assert.equal(calls[2].effort, null);
});

test('followup reuses the stored effort', async () => {
  const { workers, calls } = fixture();
  const worker = await workers.start({
    agent: 'codex',
    prompt: 'first',
    effort: 'max',
    cwd: process.cwd(),
  });
  assert.equal(calls[0].effort, 'max');

  const followed = await workers.followup({ id: worker.id, prompt: 'second' });
  assert.equal(calls[1].effort, 'max', 'a follow-up keeps the same reasoning effort');
  assert.equal(calls[1].resumeSessionId, 'native-session-1');
  assert.equal(followed.effort, 'max');
});

test('start refuses a non-ask mode for a harness with no permission mapping', async () => {
  const { workers, calls } = fixture();
  await assert.rejects(
    () => workers.start({ agent: 'opencode', prompt: 'plan only', approval: 'plan', cwd: process.cwd() }),
    /does not support approval mode "plan"/,
  );
  assert.equal(calls.length, 0, 'no worker turn may start under a mode we cannot enforce');
});

test('only roster starts can use a trusted Pi or OMP driver for plan or full', async () => {
  const started = [];
  const start = (options) => {
    started.push(options);
    return {
      events: (async function* () {
        yield { type: 'text', text: 'Done' };
        return { result: { ok: true, sessionId: 'rpc-session' } };
      })(),
    };
  };
  const drivers = { pi: start, omp: start };
  const { workers, calls, store } = fixture({ driverOptions: { drivers, trustedPiRpc: ['pi', 'omp'] } });
  const cwd = process.cwd();
  const taskId = 'roster-task';
  store.getSection = (name) => name === 'subagents' ? [{ id: taskId }] : null;
  assert.equal(workers.supportsSubagentApproval('opencode', 'ask'), true);
  assert.equal(workers.supportsSubagentApproval('opencode', 'plan'), false);
  assert.equal(workers.supportsSubagentApproval('claude', 'plan'), true);
  for (const [agent, approval, sandbox] of [['pi', 'plan', 'read-only'], ['oh-my-pi', 'full', 'danger-full-access']]) {
    assert.equal(workers.supportsSubagentApproval(agent, approval), true);
    assert.equal(workers.supportsSubagentApproval(agent, 'auto'), false);
    await assert.rejects(workers.start({ agent, prompt: 'direct', cwd, approval, taskId }), /does not support approval mode/);
    const worker = await workers.start({ agent, prompt: 'roster', cwd, approval, taskId, requireSubagentApproval: true });
    assert.equal(worker.status, 'idle');
    assert.equal(started.at(-1).sandbox, sandbox);
    assert.equal((await workers.followup({ id: worker.id, prompt: 'continue', requireSubagentApproval: true })).status, 'idle');
    assert.equal(started.at(-1).sandbox, sandbox);
    assert.equal(started.at(-1).resumeSessionId, 'rpc-session');
    delete drivers[worker.agent];
    await assert.rejects(workers.followup({ id: worker.id, prompt: 'continue' }), /subagent runner/);
  }
  assert.equal(started.length, 4);
  assert.equal(calls.length, 0);
});

test('a raw runner still accepts Pi ask and refuses guarded plan or full before creating a worker', async () => {
  const { workers, calls, store } = fixture();
  const input = { agent: 'pi', prompt: 'roster', cwd: process.cwd(), requireSubagentApproval: true };
  for (const approval of ['plan', 'full']) {
    assert.equal(workers.supportsSubagentApproval('pi', approval), false);
    await assert.rejects(workers.start({ ...input, approval }), /subagent runner/);
  }
  assert.equal(store.records.size, 0);
  assert.equal(calls.length, 0);
  assert.equal((await workers.start({ ...input, approval: 'ask' })).status, 'idle');
  assert.equal(calls.length, 1);
});
