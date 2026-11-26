import test from 'node:test';
import assert from 'node:assert/strict';
import { createBtw, mainThreadContext } from '../src/btw.js';

const text = (role, value) => ({ role, content: [{ type: 'text', text: value }] });

test('side context contains only the new text and retains a UTF-8 tail', () => {
  const messages = [
    { seq: 1, role: 'user', text: 'OLD' },
    { seq: 2, role: 'assistant', text: `${'你'.repeat(12_000)}TAIL` },
  ];
  const context = mainThreadContext({ title: 'Main', status: 'running', messages, seenSeq: 1, live: 'now' });
  assert.equal(context.seenSeq, 2);
  assert.match(context.text, /Older main-thread text was left out/);
  assert.match(context.text, /TAIL\n\nAgent \(still writing\): now$/);
  assert.doesNotMatch(context.text, /OLD|\uFFFD/);
});

test('the native command and panel share one independent session and retain the cursor after failures', async () => {
  const main = {
    id: 'main', status: 'running',
    session: {
      header: { cwd: 'fixture', agentPreset: 'preset' },
      surface: { nodes: [3, 5] },
      deriveMessages: () => [text('user', 'main prompt'), text('assistant', 'main reply')],
      requestHeader: () => ({ config: { provider: 'codex', model: 'model1' } }),
    },
  };
  const childEvents = [];
  const child = {
    id: 'side', status: 'idle', inbox: { nextTurn: [] },
    session: {
      surface: { nodes: [] }, deriveMessages: () => [],
      append: (...args) => childEvents.push(args),
    },
  };
  const calls = [];
  let fail = false;
  const controller = {
    resolveAgent: async (id) => ({ agent: id === 'main' ? main : child }),
    async create(options) { calls.push(['create', options]); return { sessionId: 'side' }; },
    agents: { selectForNextRequest: (agent, choice) => calls.push(['select', agent.id, choice]) },
    async rename(args) { calls.push(['name', args]); },
    async prompt(args, signal) { signal.throwIfAborted(); if (fail) throw new Error('rejected'); calls.push(['prompt', args]); },
    async cancel(args) { calls.push(['cancel', args]); },
  };
  const services = {
    sessionController: controller, agents: { get: () => child },
    workspaceRegistry: { list: () => [{ id: 'project', path: 'fixture', sessionIds: ['main'] }] },
    sandboxPolicy: { resolve: () => ({ mode: 'read-only' }) },
  };
  let persisted;
  const store = { getSection: () => persisted, setSection: (_name, rows) => { persisted = rows; } };
  const manager = createBtw({ store, ctx: { get: (name) => services[name] } });
  manager.stream({ agent: main, frame: { type: 'start', attemptId: 'attempt' } });
  manager.stream({ agent: main, frame: { type: 'chunk', attemptId: 'attempt', chunk: { type: 'text-delta', text: 'partial reply' } } });
  await manager.command.handler({ agent: main, rawInput: ' ask on the side ' });
  assert.deepEqual(calls.slice(0, 3), [
    ['create', { workspaceId: 'project', agentPreset: 'preset' }],
    ['select', 'side', { provider: 'codex', model: 'model1' }],
    ['name', { sessionId: 'side', title: 'BTW: ask on the side' }],
  ]);
  assert.deepEqual(childEvents, [['sandbox/mode', { mode: 'read-only' }]]);
  assert.match(calls.at(-1)[1].content[0].text, /ask on the side.*main prompt.*main reply.*partial reply/s);
  assert.ok((await manager.read('main')).opening);
  manager.stream({ agent: main, frame: { type: 'end', attemptId: 'attempt' } });
  const seen = persisted[0].seenSeq;
  fail = true;
  await assert.rejects(manager.send('main', 'follow up'), /rejected/);
  assert.equal(persisted[0].seenSeq, seen);
  fail = false;
  await manager.send('main', 'follow up');
  assert.doesNotMatch(calls.at(-1)[1].content[0].text, /main prompt|main reply|partial reply/);
  assert.equal(calls.filter(([kind]) => kind === 'create').length, 1);
  await manager.stop('main');
  assert.deepEqual(calls.at(-1), ['cancel', { sessionId: 'side' }]);
  await manager.reset('main');
  assert.equal((await manager.read('main')).sideId, null);
});
