import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCodexProtocol } from '../src/codex-appserver-driver.js';
import { createModelDiscovery } from '../src/model-discovery.js';
import { createRouteHandler } from '../src/routes.js';
import { createStore } from '../src/store.js';

function request(method, pathname, body = {}, query = new URLSearchParams()) {
  return { method, pathname, body, query, headers: {} };
}

function goal(threadId, changes = {}) {
  return {
    threadId, objective: 'Check the saved build', status: 'active', tokensUsed: 4, timeUsedSeconds: 2,
    createdAt: 1, updatedAt: 2, tokenBudget: null, ...changes,
  };
}

function scriptedCodex(state, calls) {
  return async (command, args, options) => {
    const process = new EventEmitter();
    process.stdout = new PassThrough();
    process.stderr = new PassThrough();
    process.kill = () => {
      setImmediate(() => {
        process.stdout.end();
        process.emit('exit', 0);
      });
    };
    let pending = '';
    process.stdin = new Writable({
      write(chunk, _encoding, callback) {
        pending += chunk.toString('utf8');
        const lines = pending.split('\n');
        pending = lines.pop();
        for (const line of lines) {
          if (!line) continue;
          const frame = JSON.parse(line);
          calls.push({ command, args: args.slice(), options, frame });
          if (frame.id === 1 && frame.method === 'initialize') {
            setImmediate(() => process.stdout.write(`${JSON.stringify({ id: 1, result: {} })}\n`));
          } else if (frame.id === 2 && frame.method?.startsWith('thread/goal/')) {
            let current = state.get(frame.params.threadId) ?? null;
            if (frame.method === 'thread/goal/set') {
              current = goal(frame.params.threadId, {
                ...(current ?? {}), ...frame.params,
                tokensUsed: current?.tokensUsed ?? 0, timeUsedSeconds: current?.timeUsedSeconds ?? 0,
                createdAt: current?.createdAt ?? 1, updatedAt: (current?.updatedAt ?? 1) + 1,
              });
              state.set(frame.params.threadId, current);
            } else if (frame.method === 'thread/goal/clear') {
              current = null;
              state.set(frame.params.threadId, null);
            }
            const result = frame.method === 'thread/goal/clear' ? { ok: true } : { goal: current };
            setImmediate(() => process.stdout.write(`${JSON.stringify({ id: 2, result })}\n`));
          }
        }
        callback();
      },
    });
    return process;
  };
}

test('Codex native goal RPC stays on the bound thread and covers read, create, budget, pause, resume and clear', async () => {
  const state = new Map([['thread-b', goal('thread-b', { objective: 'Other thread' })]]);
  const calls = [];
  const models = createModelDiscovery({ spawnProcess: scriptedCodex(state, calls) });
  const options = { cwd: process.cwd(), connection: { executable: 'codex-fixture' } };

  const created = await models.manageSavedCodexGoal('thread-a', 'create', {
    ...options, objective: 'Check the saved build', tokenBudget: 120,
  });
  assert.equal(created.ok, true);
  assert.equal(created.goal.threadId, 'thread-a');
  assert.equal(created.goal.tokenBudget, 120);
  assert.deepEqual(await models.readSavedCodexGoal('thread-b', options), { ok: true, goal: goal('thread-b', { objective: 'Other thread' }) });

  const budget = await models.manageSavedCodexGoal('thread-a', 'budget', {
    ...options, objective: created.goal.objective, status: created.goal.status, tokenBudget: 240,
  });
  assert.equal(budget.goal.tokenBudget, 240);
  const unbudgeted = await models.manageSavedCodexGoal('thread-a', 'budget', {
    ...options, objective: budget.goal.objective, status: budget.goal.status, tokenBudget: null,
  });
  assert.equal(unbudgeted.goal.tokenBudget, null);
  assert.equal((await models.manageSavedCodexGoal('thread-a', 'pause', options)).goal.status, 'paused');
  assert.equal((await models.manageSavedCodexGoal('thread-a', 'resume', options)).goal.status, 'active');
  assert.deepEqual(await models.manageSavedCodexGoal('thread-a', 'clear', options), { ok: true, goal: null });
  assert.deepEqual(await models.readSavedCodexGoal('thread-a', options), { ok: true, goal: null });

  const goalFrames = calls.filter(({ frame }) => frame.method?.startsWith('thread/goal/'));
  assert.deepEqual(goalFrames.map(({ frame }) => [frame.method, frame.params.threadId]), [
    ['thread/goal/set', 'thread-a'], ['thread/goal/get', 'thread-b'], ['thread/goal/set', 'thread-a'],
    ['thread/goal/set', 'thread-a'],
    ['thread/goal/set', 'thread-a'], ['thread/goal/set', 'thread-a'], ['thread/goal/clear', 'thread-a'],
    ['thread/goal/get', 'thread-a'],
  ]);
  assert.ok(calls.every(({ args }) => args.includes('--enable') && args.includes('goals')));
});

test('Codex goal continuation confirmation names the loaded thread and a fresh started turn', () => {
  const starts = [];
  const protocol = createCodexProtocol({ prompt: 'Continue', resumeSessionId: 'thread-a' }, {
    turnStarted: start => starts.push(start),
  });
  const initialized = protocol.receive({ id: 1, result: {} });
  const preflight = initialized.write.find(frame => frame.method === 'thread/goal/get');
  assert.ok(preflight);
  const checked = protocol.receive({ id: preflight.id, result: { goal: goal('thread-a', { status: 'paused' }) } });
  const resume = checked.write.find(frame => frame.method === 'thread/resume');
  assert.equal(resume.params.threadId, 'thread-a');
  assert.equal(resume.params.excludeTurns, true);
  assert.equal(resume.params.cwd, process.cwd());
  const loaded = protocol.receive({ id: resume.id, result: { thread: { id: 'thread-a' }, model: 'gpt' } });
  assert.ok(loaded.write.some(frame => frame.method === 'turn/start'));

  protocol.receive({ method: 'turn/started', params: { threadId: 'thread-a', turn: { id: 'goal-turn-a' } } });
  protocol.receive({ method: 'turn/started', params: { threadId: 'thread-a', turn: { id: 'goal-turn-a' } } });
  assert.deepEqual(starts, [{ threadId: 'thread-a', turnId: 'goal-turn-a' }]);
});

test('active Codex goal budget updates preserve the native status and objective', () => {
  const saved = goal('thread-a', { objective: 'Preserve this objective', status: 'paused', tokenBudget: 80 });
  const protocol = createCodexProtocol({ prompt: 'Continue', resumeSessionId: 'thread-a' });
  const initialized = protocol.receive({ id: 1, result: {} });
  const preflight = initialized.write.find(frame => frame.method === 'thread/goal/get');
  assert.ok(preflight);
  const loaded = protocol.receive({ id: preflight.id, result: { goal: saved } });
  const resume = loaded.write.find(frame => frame.method === 'thread/resume');
  assert.ok(resume);
  const turn = protocol.receive({ id: resume.id, result: { thread: { id: 'thread-a' }, model: 'gpt' } });
  assert.ok(turn.write.some(frame => frame.method === 'turn/start'));

  let answer;
  const update = protocol.controlGoal('budget', value => { answer = value; }, { tokenBudget: null });
  const request = update.write[0];
  assert.equal(request.method, 'thread/goal/set');
  assert.deepEqual(request.params, {
    threadId: 'thread-a', status: 'paused', objective: 'Preserve this objective', tokenBudget: null,
  });
  protocol.receive({ id: request.id, result: { goal: goal('thread-a', {
    objective: 'Preserve this objective', status: 'paused', tokenBudget: null, updatedAt: 3,
  }) } });
  assert.equal(answer.ok, true);
  assert.equal(answer.goal.status, 'paused');
});

test('unified session-goal routes are isolated and keep the Codex endpoint compatible', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-native-goals-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore({ file: path.join(dir, 'state.json') });
  const calls = [];
  const engine = {
    async sessionGoalAction(sessionId, action, options) {
      calls.push({ sessionId, action, options });
      if (sessionId === 'unsupported') return { ok: false, supported: false, goal: null, error: 'No native goal protocol.' };
      return { ok: true, supported: true, goal: goal(`native-${sessionId}`), capability: { protocol: 'codex-app-server/thread-goal', version: 1 } };
    },
    async codexGoalAction(sessionId, action, objective, tokenBudget) {
      calls.push({ legacy: true, sessionId, action, objective, tokenBudget });
      return { ok: true, goal: goal(`native-${sessionId}`) };
    },
  };
  const handle = createRouteHandler({ store, detector: {}, runner: {}, engine });
  const read = sessionId => handle(request('GET', '/session-goal', {}, new URLSearchParams({ sessionId })));
  const a = await read('host-a');
  const b = await read('host-b');
  assert.equal(a.body.goal.threadId, 'native-host-a');
  assert.equal(b.body.goal.threadId, 'native-host-b');

  const created = await handle(request('POST', '/session-goal', {
    sessionId: 'host-a', action: 'create', objective: 'Keep this native', tokenBudget: 500,
  }));
  assert.equal(created.status, 200);
  assert.deepEqual(calls[2], { sessionId: 'host-a', action: 'create',
    options: { sessionId: 'host-a', action: 'create', objective: 'Keep this native', tokenBudget: 500 } });
  assert.equal((await read('unsupported')).status, 501);
  const count = calls.length;
  assert.equal((await handle(request('POST', '/session-goal', {
    sessionId: 'host-a', action: 'dispatch', extra: true,
  }))).status, 400);
  assert.equal((await handle(request('POST', '/session-goal', {
    sessionId: 'host-a', action: 'create', confirmMigration: true,
  }))).status, 400);
  assert.equal((await handle(request('POST', '/session-goal', {
    sessionId: 'host-a', action: 'create', migrationToken: 'a'.repeat(64),
  }))).status, 400);
  assert.equal(calls.length, count);
  assert.equal((await handle(request('POST', '/session-goal', {
    sessionId: 'host-a', action: 'create', confirmMigration: true, migrationToken: 'a'.repeat(64),
  }))).status, 200);

  const legacy = await handle(request('PUT', '/codex-goal', { sessionId: 'host-a', action: 'get' }));
  assert.equal(legacy.status, 200);
  assert.equal(calls.at(-1).legacy, true);
});
