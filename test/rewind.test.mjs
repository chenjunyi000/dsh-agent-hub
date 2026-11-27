import test from 'node:test';
import assert from 'node:assert/strict';
import { createPromptRewind, savedPrompt } from '../src/rewind.js';

const user = (seq, text, source = 'user') => ({
  type: 'user/message', seq, data: {
    role: 'user', source: { kind: source },
    content: [{ type: 'text', text }, { type: 'image', mediaType: 'image/png' }],
  },
});

test('rewind preserves typed whitespace and excludes attachments and appended context', () => {
  assert.equal(savedPrompt(user(2, '  original draft\nnext line\n\nFile context: attachment')), '  original draft\nnext line');
  assert.equal(savedPrompt(user(3, 'hidden', 'tool')), null);
  assert.equal(savedPrompt(user(4, '  ')), '', 'attachment-only prompts can open an empty draft');
});

test('editing uses the exclusive native branch, clears its inbox and keeps source options', async () => {
  const actions = [];
  const source = {
    status: 'idle', session: { requestHeader: () => ({ config: { provider: 'agent-hub:codex', model: 'fixture' } }) },
    runMaintenance: (run) => run(new AbortController().signal),
  };
  const child = {
    inbox: { clear: () => actions.push(['clear child inbox']) },
    session: { append: (...args) => actions.push(args) },
  };
  const events = [user(0, 'first'), { seq: 1, type: 'agent/inbox/spliced' }, user(2, 'repair draft'), user(3, 'later')];
  const controller = {
    resolveAgent: async (id) => ({ agent: id === 'source' ? source : child }),
    inspect: async () => ({ meta: { cwd: 'fixture' }, events }),
    fork: async (request) => { actions.push(['fork', request]); return { sessionId: 'child' }; },
    rename: async (request) => actions.push(['rename', request]),
    agents: { selectForNextRequest: (_agent, choice) => actions.push(['model', choice]) },
  };
  const services = {
    sessionController: controller, agents: { get: () => source },
    sandboxPolicy: { resolve: () => ({ mode: 'read-only' }) },
    sessionTitle: { get: () => ({ title: 'Main' }) },
  };
  const connections = {
    contextEpoch: (id) => id === 'source' ? 'source-epoch' : 'child-epoch',
    find: (_id, provider) => provider === 'codex' ? { id: 'account' } : null,
    assign: (...args) => actions.push(['assign', ...args]),
  };
  const store = {
    getSection: () => ({ source: { plan: true, connectionEpoch: 'source-epoch' } }),
    setSection: (section, rows) => actions.push([section, rows]),
  };
  const rewind = createPromptRewind({ ctx: { get: (name) => services[name] }, connections, store });
  assert.deepEqual((await rewind.list('source', 3)).prompts.map((row) => row.seq), [2, 0]);
  assert.deepEqual(await rewind.fork('source', 2), { sessionId: 'child', draft: 'repair draft' });
  assert.deepEqual(actions, [
    ['fork', { sessionId: 'source', atSeq: 1 }],
    ['clear child inbox'],
    ['model', { provider: 'agent-hub:codex', model: 'fixture' }],
    ['sandbox/mode', { mode: 'read-only' }],
    ['assign', 'child', 'account'],
    ['codexSettings', { source: { plan: true, connectionEpoch: 'source-epoch' }, child: { plan: true, connectionEpoch: 'child-epoch' } }],
    ['rename', { sessionId: 'child', title: 'Main (fork)' }],
  ]);
  await assert.rejects(rewind.fork('source', 1), /cannot be edited/);
  source.status = 'running';
  await assert.rejects(rewind.fork('source', 2), /Stop the conversation/);
});

test('rewind omits the new turn and its queued prompt while keeping earlier work before an interjection', async () => {
  const initial = user(4, 'initial prompt');
  initial.data.id = 'queued-initial';
  const events = [
    { type: 'turn/end', seq: 0 },
    { type: 'agent/inbox/spliced', seq: 1, data: { inserted: [initial.data] } },
    { type: 'turn/start', seq: 2 },
    { type: 'step/start', seq: 3 },
    initial,
    { type: 'assistant/message', seq: 5 },
    { type: 'step/start', seq: 6 },
    user(7, 'interjection'),
  ];
  const source = {
    status: 'idle', session: {},
    runMaintenance: run => run(new AbortController().signal),
  };
  const child = { inbox: { clear() {} } };
  const forks = [];
  const controller = {
    resolveAgent: async id => ({ agent: id === 'parent' ? source : child }),
    inspect: async () => ({ events, meta: { cwd: 'fixture' } }),
    fork: async input => { forks.push(input); return { sessionId: 'child' }; },
    rename: async () => {},
  };
  const rewind = createPromptRewind({ ctx: { get: name => name === 'sessionController' ? controller : undefined } });
  await rewind.fork('parent', 4);
  await rewind.fork('parent', 7);
  assert.deepEqual(forks, [{ sessionId: 'parent', atSeq: 0 }, { sessionId: 'parent', atSeq: 6 }]);
});
