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
  const mainPrompt = 'main prompt\n\nMain thread context: literal text from the user';
  const mainNodes = new Map([
    [3, { ...text('user', mainPrompt), source: { kind: 'user' } }],
    [4, { ...text('user', 'Current DSH file policy: workspace-write'), source: { kind: 'runtime-context' } }],
    [5, { ...text('user', 'Host-injected skills'), source: { kind: 'skill-catalog' } }],
    [6, { ...text('user', 'Time sampled by the host'), source: { kind: 'time-context' } }],
    [7, null],
    [8, text('user', 'legacy main prompt')],
    [9, { ...text('assistant', 'main reply'), source: { kind: 'model' } }],
  ]);
  const main = {
    id: 'main', status: 'running',
    session: {
      header: { cwd: 'fixture', agentPreset: 'preset' },
      surface: { nodes: [...mainNodes.keys()] },
      eventAt: seq => ({ seq }),
      deriveEventMessage: event => mainNodes.get(event.seq),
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
  const archivedSessionIds = [];
  const replacement = { ...child, id: 'replacement' };
  let fail = false;
  const controller = {
    resolveAgent: async (id) => ({ agent: { main, side: child, replacement }[id] }),
    async create(options) {
      calls.push(['create', options]);
      return { sessionId: archivedSessionIds.includes('side') ? replacement.id : child.id };
    },
    agents: { selectForNextRequest: (agent, choice) => calls.push(['select', agent.id, choice]) },
    async rename(args) { calls.push(['name', args]); },
    async prompt(args, signal) { signal.throwIfAborted(); if (fail) throw new Error('rejected'); calls.push(['prompt', args]); },
    async cancel(args) { calls.push(['cancel', args]); },
  };
  const services = {
    sessionController: controller, agents: { get: () => child },
    workspaceRegistry: { archivedSessionIds, list: () => [{ id: 'project', path: 'fixture', sessionIds: ['main'] }] },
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
  assert.match(calls.at(-1)[1].content[0].text, /User: legacy main prompt/);
  assert.ok(calls.at(-1)[1].content[0].text.includes(mainPrompt), 'keep the literal boundary in a user-authored main prompt');
  assert.doesNotMatch(calls.at(-1)[1].content[0].text, /DSH file policy|Host-injected skills|Time sampled/);
  assert.ok((await manager.read('main')).opening);
  manager.stream({ agent: main, frame: { type: 'end', attemptId: 'attempt' } });
  const seen = persisted[0].seenSeq;
  assert.equal(seen, 10, 'retain the real sequence when the host skips an empty assistant event');
  fail = true;
  await assert.rejects(manager.send('main', 'follow up'), /rejected/);
  assert.equal(persisted[0].seenSeq, seen);
  fail = false;
  await manager.send('main', 'follow up');
  assert.doesNotMatch(calls.at(-1)[1].content[0].text, /main prompt|main reply|partial reply/);
  assert.equal(calls.filter(([kind]) => kind === 'create').length, 1);
  await manager.stop('main');
  assert.deepEqual(calls.at(-1), ['cancel', { sessionId: 'side' }]);
  archivedSessionIds.push('side');
  assert.equal((await manager.read('main', true)).sideId, null);
  assert.equal(persisted[0].sideId, 'side', 'an archive read must not erase the existing link');
  archivedSessionIds.pop();
  assert.equal((await manager.read('main')).sideId, 'side');
  archivedSessionIds.push('side');
  await manager.command.handler({ agent: main, rawInput: 'new side question' });
  assert.equal(calls.at(-1)[1].sessionId, 'replacement');
  assert.match(calls.at(-1)[1].content[0].text, /new side question.*main prompt.*main reply/s);
  assert.equal(persisted[0].sideId, 'replacement');
  await manager.reset('main');
  assert.equal((await manager.read('main')).sideId, null);
});

test('only settled side replies can be inserted and a clipped preview can be retrieved in full', async () => {
  const long = `BEGIN ${'长'.repeat(5_000)} END`;
  const events = [];
  const append = (type, data) => events.push({ seq: events.length, type, data });
  const assistant = (turn, value) => append('assistant/message', { turn, message: text('assistant', value) });
  append('turn/start', { turn: 1 });
  append('user/message', { ...text('user', 'Question'), source: { kind: 'user' } });
  assistant(1, long);
  append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  append('turn/start', { turn: 2 });
  assistant(2, 'Interrupted');
  append('turn/end', { turn: 2, reason: { kind: 'cancelled' } });
  append('turn/start', { turn: 3 });
  assistant(3, 'Still answering');
  append('user/message', { ...text('user', 'Injected skill catalog'), source: { kind: 'skill-catalog' } });
  append('user/message', { ...text('user', 'Injected time context'), source: { kind: 'time-context' } });

  const side = {
    status: 'running',
    session: {
      surface: { nodes: [1, 2, 5, 8, 9, 10] },
      deriveEventMessage: event => event.type === 'user/message' ? event.data : event.data.message,
      snapshotEvents: () => events,
    },
  };
  let loaded = true;
  let links = [{ mainId: 'main', sideId: 'side', seenSeq: 0 }];
  const services = {
    agents: { get: () => loaded ? side : undefined },
    sessionController: { inspect: async () => ({ events }) },
  };
  const manager = createBtw({ store: { getSection: () => links }, ctx: { get: name => services[name] } });
  for (const isLoaded of [true, false]) {
    loaded = isLoaded;
    const { messages } = await manager.read('main', true);
    assert.deepEqual(messages.map(({ insertable }) => insertable), [false, true, false, false]);
    assert.equal(messages[1].clipped, true);
    assert.match(messages[1].text, /^….* END$/);
    assert.deepEqual(await manager.reply('main', 'side', '3'), { text: long });
    await assert.rejects(manager.reply('main', 'side', '6'), /已完成/);
    await assert.rejects(manager.reply('main', 'side', '9'), /已完成/);
  }
  services.sessionController.inspect = async () => {
    links = [{ mainId: 'main', sideId: 'replacement', seenSeq: 0 }];
    return { events };
  };
  await assert.rejects(manager.reply('main', 'side', '3'), /不可用/);
});

test('the first side prompt receives validated settings without changing the main session', async () => {
  const connectionId = '11111111-1111-4111-8111-111111111111';
  const main = {
    id: 'main', status: 'idle',
    session: { header: { cwd: 'checkout' }, surface: { nodes: [] }, deriveMessages: () => [],
      requestHeader: () => ({ config: { provider: 'agent-hub:codex', model: 'main-model', reasoningEffort: 'low' } }) },
  };
  const options = {
    provider: 'agent-hub:pi', model: 'custom/side-model', reasoningEffort: 'high', connectionId, permissionPreset: 'read-only',
  };
  const calls = [];
  let links;
  let child;
  let attempts = 0;
  const assignments = { main: 'main-connection' };
  const connections = {
    list: () => ({ connections: [{ id: connectionId, provider: 'pi', revision: 1 }], tasks: assignments }),
    assign(id, value) {
      calls.push(['connection', id, value]);
      if (value === null) delete assignments[id];
      else assignments[id] = value;
    },
  };
  const services = {
    sessionController: {
      resolveAgent: async id => ({ agent: id === main.id ? main : child }),
      inspect: async () => ({ meta: { cwd: 'checkout' } }),
      async create(args) {
        assert.deepEqual(args, { cwd: 'checkout' });
        child = { id: `side-${++attempts}`, status: 'idle', inbox: { nextTurn: [], nextStep: [] },
          session: { snapshotEvents: () => [] } };
        return { sessionId: child.id };
      },
      agents: { selectForNextRequest: (agent, choice) => calls.push(['select', agent.id, choice]) },
      async rename(args) { assert.equal(args.sessionId, child.id); },
      async prompt({ sessionId, requestId, content }) {
        calls.push(['prompt', sessionId]);
        assert.match(content[0].text, /question.*Main thread context/s);
        if (attempts === 1) throw new Error('rejected before admission');
        child.inbox.nextTurn.push({ source: { kind: 'user', rpcId: requestId } });
        throw new Error('acknowledgement interrupted after admission');
      },
    },
    permissionPresets: {
      names: ['read-only', 'workspace-write'],
      catalog: () => ({ options: [{ value: 'read-only', name: 'Read only' }] }),
      current: session => session === main.session ? 'workspace-write' : 'read-only',
      set(session, preset) {
        assert.equal(session, child.session);
        calls.push(['permission', preset]);
      },
    },
    workspaceRegistry: { archiveSession: id => calls.push(['archive', id]) },
  };
  const store = { getSection: () => links, setSection: (_name, rows) => { links = rows; } };
  const engine = { async scopedModels(id, config) {
    assert.equal(id, main.id);
    assert.equal(config, connectionId);
    return { ok: true, models: [{ id: options.model, reasoningEfforts: [{ id: 'high' }] }] };
  } };
  const manager = createBtw({ store, ctx: { get: name => services[name] }, connections, engine });
  assert.deepEqual((await manager.read(main.id, true)).permissions, [{ id: 'read-only', label: 'Read only' }]);
  await assert.rejects(manager.send(main.id, 'question', { options: { ...options, model: 'unlisted' } }), /没有此模型/);
  await assert.rejects(manager.send(main.id, 'question', { options: { ...options, reasoningEffort: 'max' } }), /思考级别/);
  await assert.rejects(manager.send(main.id, 'question', { options: { ...options, permissionPreset: 'missing' } }), /权限预设/);
  await assert.rejects(manager.saveOptions(main.id, { ...options, secret: 'rejected-field' }), /设置无效/);
  assert.deepEqual(await manager.saveOptions(main.id, options), { options });
  assert.deepEqual((await manager.read(main.id, true)).options, options);
  assert.deepEqual((await manager.read('another-main', true)).options, {});
  assert.equal(attempts, 0);
  await assert.rejects(manager.send(main.id, 'question'), /rejected before admission/);
  assert.equal((await manager.read(main.id)).sideId, null);
  assert.deepEqual((await manager.read(main.id, true)).options, options);
  assert.deepEqual(assignments, { main: 'main-connection' });
  assert.equal((await manager.command.handler({ agent: main, rawInput: 'question' })).kind, 'success');
  assert.equal((await manager.read(main.id)).sideId, 'side-2');
  assert.deepEqual(calls, [
    ['select', 'side-1', { provider: 'agent-hub:pi', model: options.model, reasoningEffort: 'high' }],
    ['permission', 'read-only'], ['connection', 'side-1', connectionId], ['prompt', 'side-1'],
    ['archive', 'side-1'], ['connection', 'side-1', null],
    ['select', 'side-2', { provider: 'agent-hub:pi', model: options.model, reasoningEffort: 'high' }],
    ['permission', 'read-only'], ['connection', 'side-2', connectionId], ['prompt', 'side-2'],
  ]);
  assert.deepEqual(assignments, { main: 'main-connection', 'side-2': connectionId });
  await assert.rejects(manager.send(main.id, 'question', { options }), { code: 'AGENT_HUB_CONFLICT' });
  await assert.rejects(manager.saveOptions(main.id, options), { code: 'AGENT_HUB_CONFLICT' });
  await manager.reset(main.id);
  assert.deepEqual((await manager.read(main.id, true)).options, {});
  await manager.saveOptions(main.id, options);
  await manager.saveOptions(main.id, {});
  assert.deepEqual((await manager.read(main.id, true)).options, {});
});
