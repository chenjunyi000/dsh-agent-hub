import assert from 'node:assert/strict';
import test from 'node:test';
import { createNativeConsole } from '../src/native-console.js';

function fixture({ beforeResume, prepareHarness, harness = 'codex', fresh = false } = {}) {
  const done = Promise.withResolvers();
  const exited = Promise.withResolvers();
  const cancel = new AbortController();
  const calls = [];
  const agent = {
    status: 'idle',
    async runMaintenance(job) {
      try { await job(cancel.signal); }
      finally { exited.resolve(); }
    },
  };
  let selection = 'original';
  let goal = null;
  const terminal = {
    async startHarness(scope, size, currentScope, launch) {
      calls.push({ scope, size, currentScope, launch });
      return { terminal: { id: 'terminal-a' }, done: done.promise };
    },
    async close(scope, id) {
      calls.push({ scope, id });
      done.resolve();
    },
  };
  const native = createNativeConsole({
    engine: {
      nativeConsoleSource(sessionId) {
        return {
          agent,
          harness,
          ...(fresh ? { fresh } : {}),
          scope: { sessionId, nativeKey: selection, cwd: '/fixture' },
          threadKey: 'one-native-thread',
          launch: { threadId: 'native-id' },
          ...(harness === 'codex' && !fresh ? { async readGoal() { return { ok: true, goal }; } } : {}),
        };
      },
    },
    terminal,
    beforeResume,
    prepareHarness,
    resolveLaunch: async options => ({ argv: ['codex', 'resume', options.threadId] }),
  });
  return { native, done, exited, cancel, calls, select: value => { selection = value; }, goal: value => { goal = value; } };
}

const size = { cols: 80, rows: 24 };

test('fresh intent rejects a stale resume request and skips Codex goal preflight', async () => {
  const { native, calls, done, exited } = fixture({ fresh: true, beforeResume() { assert.fail('a fresh terminal has no goal'); } });
  await assert.rejects(native.start('first', size, 'codex', false), { code: 'AGENT_HUB_CONFLICT' });
  assert.equal(calls.length, 0);
  await native.start('first', size, 'codex', true);
  assert.equal(native.isActive('first'), true);
  done.resolve();
  await exited.promise;
});

test('terminal-specific preparation remains alive through PTY exit and is cleaned up on scope drift', async () => {
  let closed = 0;
  const opened = fixture({ async prepareHarness() { return () => { closed += 1; }; } });
  await opened.native.start('first', size);
  assert.equal(closed, 0);
  opened.done.resolve();
  await opened.exited.promise;
  assert.equal(closed, 1);

  const preparing = fixture({ async prepareHarness() {
    preparing.select('changed');
    return () => { closed += 1; };
  } });
  await assert.rejects(preparing.native.start('first', size), /设置已变更/);
  assert.equal(closed, 2);
  assert.equal(preparing.calls.length, 0);
});

test('native console owns the host and native thread through process exit', async () => {
  const { native, done, exited, calls, select } = fixture();
  assert.deepEqual(await native.start('first', size), { id: 'terminal-a' });
  assert.equal(native.isActive('first'), true);
  await assert.rejects(native.start('first', size), { code: 'AGENT_HUB_CONFLICT' });
  await assert.rejects(native.start('other', size), { code: 'AGENT_HUB_CONFLICT' });
  assert.deepEqual(calls[0].launch.argv, ['codex', 'resume', 'native-id']);
  assert.equal(calls[0].currentScope().nativeKey, 'original');
  select('new');
  assert.equal(calls[0].currentScope(), null);
  assert.equal(native.isActive('first'), true);
  done.resolve();
  await exited.promise;
  await Promise.resolve();
  assert.equal(native.isActive('first'), false);
});

test('active goals and changes during console startup release the reservation without spawning', async () => {
  const first = fixture();
  first.goal({ status: 'active' });
  await assert.rejects(first.native.start('first', size), /暂停/);
  assert.equal(first.native.isActive('first'), false);
  assert.equal(first.calls.length, 0);

  const second = fixture();
  const starting = second.native.start('first', size);
  second.select('new');
  await assert.rejects(starting, /设置已变更/);
  assert.equal(second.native.isActive('first'), false);
  assert.equal(second.calls.length, 0);
});

test('host cancellation closes the running native console', async () => {
  const { native, exited, cancel, calls } = fixture();
  await native.start('first', size);
  cancel.abort();
  await exited.promise;
  await Promise.resolve();
  assert.equal(native.isActive('first'), false);
  assert.equal(calls[1].id, 'terminal-a');
  assert.equal(calls[1].scope.sessionId, 'first');
});

test('native console observes pending archive restoration before spawning', async () => {
  const preflight = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const { native, calls } = fixture({ beforeResume(id, signal) {
    assert.equal(id, 'first');
    assert.equal(signal.aborted, false);
    entered.resolve();
    return preflight.promise;
  } });
  const opening = native.start('first', size);
  await entered.promise;
  assert.equal(calls.length, 0);
  preflight.resolve('等待恢复');
  await assert.rejects(opening, /等待恢复/);
  assert.equal(native.isActive('first'), false);
});

test('native console refuses a stale CLI selection and uses Codex preflight only for Codex', async () => {
  const { native, calls, done, exited } = fixture({ harness: 'claude', beforeResume: () => assert.fail('unexpected Codex preflight') });
  await assert.rejects(native.start('first', size, 'codex'), { code: 'AGENT_HUB_CONFLICT' });
  assert.equal(calls.length, 0);
  await native.start('first', size, 'claude');
  assert.equal(calls.length, 1);
  done.resolve();
  await exited.promise;
});
