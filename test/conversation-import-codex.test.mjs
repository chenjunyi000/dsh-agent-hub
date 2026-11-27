import test from 'node:test';
import assert from 'node:assert/strict';
import { listCodexConversations, readCodexConversation } from '../src/conversation-import-codex.js';
import { RpcError } from '../src/jsonrpc-stdio.js';

const id = '00000000-0000-4000-8000-000000000001';
const other = '00000000-0000-4000-8000-000000000002';
const third = '00000000-0000-4000-8000-000000000003';
const cwd = 'C:\\fixture\\代码';
const baseThread = { id, cwd, preview: 'Initial prompt', createdAt: 1_000, updatedAt: 2_000, model: 'gpt-fixture', reasoningEffort: 'high' };
const launch = { command: 'fixture-codex.exe', args: ['-c', 'model="fixture"'], env: { AGENT_HUB_IMPORT_FIXTURE: 'work' } };
const entry = (item, times) => ({ item, ...times });
const user = (text) => ({ type: 'userMessage', content: [{ type: 'text', text }] });
const assistant = (text) => ({ type: 'agentMessage', text });

function fixture(responses, onOpen = () => {}) {
  const calls = [];
  let closed = 0;
  const openRpc = (options) => {
    onOpen(options);
    return {
      async request(method, params) {
        calls.push({ method, params });
        if (method === 'initialize') {
          assert.deepEqual(params.capabilities, { experimentalApi: true, requestAttestation: false });
          return {};
        }
        const next = responses.shift();
        assert.equal(method, next?.method, 'only the scripted read-only method was requested');
        if (next.error) throw next.error;
        return next.result;
      },
      notify(method, params) { assert.deepEqual({ method, params }, { method: 'initialized', params: {} }); },
      close() { closed += 1; },
    };
  };
  return { openRpc, calls, closed: () => closed };
}

test('Codex lists a page from the selected program and hides internal or malformed threads', async () => {
  const rpc = fixture([{ method: 'thread/list', result: {
    data: [
      { ...baseThread, name: 'Real\u0000 native\t name', source: 'cli', path: 'PRIVATE_PATH' },
      { ...baseThread, name: 'duplicate' },
      { ...baseThread, id: other, model: null, source: 'exec' },
      { ...baseThread, id: third, parentThreadId: id },
      { ...baseThread, id: third, attachedToThreadId: id },
      { ...baseThread, id: third, source: { subAgent: 'review' } },
      { ...baseThread, id: third, source: 'subAgentReview' },
      { ...baseThread, id: third, source: 'cli', threadSource: 'subagent' },
      { ...baseThread, id: third, ephemeral: true },
      { ...baseThread, id: './bad-file' },
    ],
    nextCursor: 'opaque-next',
  } }], ({ command, args, env, signal }) => {
    assert.equal(command, launch.command);
    assert.deepEqual(args, [...launch.args, 'app-server']);
    assert.equal(env.AGENT_HUB_IMPORT_FIXTURE, 'work');
    assert.equal(signal.aborted, false);
  });
  const result = await listCodexConversations({ ...launch, openRpc: rpc.openRpc, search: '  构建  ', cursor: 'opaque-current' });
  assert.deepEqual(result, { items: [
    { id, title: 'Real native name', cwd, updatedAt: 2_000_000, model: 'gpt-fixture', messages: null },
    { id: other, title: 'Initial prompt', cwd, updatedAt: 2_000_000, model: null, messages: null },
  ], cursor: 'opaque-next' });
  assert.deepEqual(rpc.calls[1], { method: 'thread/list', params: {
    cursor: 'opaque-current', searchTerm: '构建', limit: 50, sortKey: 'updated_at', sortDirection: 'desc', useStateDbOnly: true,
    sourceKinds: ['cli', 'vscode', 'exec', 'appServer'],
  } });
  assert.equal(rpc.closed(), 1);
});

test('Codex keeps the legacy list request when an older server rejects the source filter', async () => {
  const rpc = fixture([
    { method: 'thread/list', error: new RpcError(-32602, 'unknown field `sourceKinds`') },
    { method: 'thread/list', result: { data: [baseThread], nextCursor: null } },
  ]);
  const result = await listCodexConversations({ ...launch, openRpc: rpc.openRpc, cursor: 'legacy-page' });
  assert.equal(result.items[0].id, id);
  assert.equal(rpc.calls[2].params.cursor, 'legacy-page');
  assert.equal(Object.hasOwn(rpc.calls[2].params, 'sourceKinds'), false);
  assert.equal(rpc.closed(), 1);
});

test('Codex reads descending pages as visible chronological history and omits private native fields', async () => {
  const rpc = fixture([
    { method: 'thread/read', result: { thread: { ...baseThread, name: 'Native title', path: 'PRIVATE_PATH' } } },
    { method: 'thread/items/list', result: { nextCursor: 'page2', data: [
      entry({ ...assistant('Done\nVerified.'), memoryCitation: 'PRIVATE_CITATION' }, { completedAtMs: 90 }),
      entry({ type: 'reasoning', summary: 'PRIVATE_REASONING' }),
      entry({ type: 'agentMessage', text: '  ' }),
      entry({ type: 'fileChange', changes: [{ path: 'PRIVATE_PATH' }] }),
    ] } },
    { method: 'thread/items/list', result: { nextCursor: null, data: [
      entry({ type: 'commandExecution', command: 'PRIVATE_COMMAND', aggregatedOutput: 'PRIVATE_OUTPUT', exitCode: 2 }),
      entry({ type: 'mcpToolCall', tool: 'Read', arguments: { token: 'PRIVATE_ARGUMENT' } }),
      entry({ type: 'functionCallOutput', name: 'Fixture output', output: 'PRIVATE_OUTPUT' }),
      entry({ type: 'hookPrompt', fragments: ['PRIVATE_HOOK'] }),
      entry({ type: 'userMessage', content: [
        { type: 'text', text: 'Build\tthis\u0000' }, { type: 'image', url: 'PRIVATE_IMAGE' },
        { type: 'skill', path: 'PRIVATE_PATH' }, { type: 'text', text: 'Then test.' },
      ] }, { startedAtMs: 20, completedAtMs: 21 }),
    ] } },
  ]);
  const result = await readCodexConversation({ ...launch, id, openRpc: rpc.openRpc });
  assert.deepEqual(result, {
    id, title: 'Native title', cwd, updatedAt: 2_000_000, createdAt: 1_000_000, model: 'gpt-fixture', reasoningEffort: 'high', messages: [
      { role: 'user', text: 'Build\tthis\nThen test.', time: 20 },
      { role: 'tool', text: 'Tool: Fixture output' },
      { role: 'tool', text: 'Tool: Read' },
      { role: 'tool', text: 'Command finished · exit 2' },
      { role: 'tool', text: 'Updated project files' },
      { role: 'assistant', text: 'Done\nVerified.', time: 90 },
    ],
  });
  assert.deepEqual(rpc.calls.slice(1), [
    { method: 'thread/read', params: { threadId: id, includeTurns: false } },
    { method: 'thread/items/list', params: { threadId: id, cursor: null, limit: 100, sortDirection: 'desc' } },
    { method: 'thread/items/list', params: { threadId: id, cursor: 'page2', limit: 100, sortDirection: 'desc' } },
  ]);
  assert.equal(rpc.closed(), 1);
});

test('a legacy Codex item-list refusal falls back to read-only turns with revalidated identity', async () => {
  const responses = (legacy) => [
    { method: 'thread/read', result: { thread: baseThread } },
    { method: 'thread/items/list', error: new RpcError(-32601, 'method not found') },
    { method: 'thread/read', result: { thread: legacy } },
  ];
  const legacyThread = { ...baseThread, turns: [{ items: [user('Start'), assistant('First')] }, { items: [user('Again'), assistant('Second')] }] };
  const rpc = fixture(responses(legacyThread));
  const result = await readCodexConversation({ ...launch, id, openRpc: rpc.openRpc });
  assert.deepEqual(result.messages.map(({ text }) => text), ['Start', 'First', 'Again', 'Second']);
  assert.deepEqual(rpc.calls.at(-1), { method: 'thread/read', params: { threadId: id, includeTurns: true } });
  assert.equal(rpc.closed(), 1);

  const moved = fixture(responses({ ...legacyThread, cwd: 'C:\\another' }));
  await assert.rejects(readCodexConversation({ ...launch, id, openRpc: moved.openRpc }), /changed folders/);
  assert.equal(moved.closed(), 1);
});

test('Codex rejects unavailable or different IDs and stays closed on malformed replies', async () => {
  await assert.rejects(readCodexConversation({ ...launch, id: '../log', openRpc: () => assert.fail('invalid ID starts a process') }), /identifier/);
  for (const thread of [{ ...baseThread, id: other }, { ...baseThread, ephemeral: true }, { ...baseThread, parentThreadId: other }]) {
    const rpc = fixture([{ method: 'thread/read', result: { thread } }]);
    await assert.rejects(readCodexConversation({ ...launch, id, openRpc: rpc.openRpc }), /not an importable/);
    assert.equal(rpc.closed(), 1);
  }
  const unavailable = await listCodexConversations({ ...launch, openRpc: () => { throw new Error('PRIVATE_START'); } });
  assert.deepEqual(unavailable.items, []);
  assert.match(unavailable.note, /not available/);
  assert.doesNotMatch(unavailable.note, /PRIVATE_START/);
  const rpc = fixture([{ method: 'thread/list', error: new RpcError(-32602, 'PRIVATE_ERROR') }]);
  await assert.rejects(listCodexConversations({ ...launch, openRpc: rpc.openRpc }), /^Error: Codex could not read/);
  assert.equal(rpc.closed(), 1);
});

test('Codex cuts long transcripts at a complete message boundary and declares truncation', async () => {
  const rows = Array.from({ length: 16 }, (_, row) => entry(assistant(String(row).padEnd(40_000, '中'))));
  const rpc = fixture([
    { method: 'thread/read', result: { thread: baseThread } },
    { method: 'thread/items/list', result: { data: rows, nextCursor: null } },
  ]);
  const { messages } = await readCodexConversation({ ...launch, id, openRpc: rpc.openRpc });
  const [note, ...kept] = messages;
  assert.match(note.text, /Earlier history/);
  assert.equal(note.role, 'tool');
  assert.equal(kept.length, 10);
  assert.ok(kept.every(({ text }) => [...text].length === 32_768));
  assert.equal(kept[0].text[0], '9');
  assert.equal(kept.at(-1).text[0], '0');
  assert.ok(kept.reduce((bytes, { text }) => bytes + Buffer.byteLength(text), 0) <= 1024 * 1024);
});

test('Codex keeps the newest history when an opaque cursor repeats', async () => {
  const rpc = fixture([
    { method: 'thread/read', result: { thread: baseThread } },
    { method: 'thread/items/list', result: { data: [entry(assistant('Later'))], nextCursor: 'repeat' } },
    { method: 'thread/items/list', result: { data: [entry(user('Earlier'))], nextCursor: 'repeat' } },
  ]);
  const { messages } = await readCodexConversation({ ...launch, id, openRpc: rpc.openRpc });
  assert.deepEqual(messages.map(({ text }) => text), [
    'Earlier history remains available to Codex when this task resumes.', 'Earlier', 'Later',
  ]);
  assert.equal(rpc.closed(), 1);
});

test('Codex reads at most four pages of one hundred items', async () => {
  const pages = Array.from({ length: 4 }, (_, page) => ({
    method: 'thread/items/list',
    result: { data: Array.from({ length: 100 }, (_, row) => entry(assistant(String(page * 100 + row)))), nextCursor: `cursor-${page}` },
  }));
  const rpc = fixture([{ method: 'thread/read', result: { thread: baseThread } }, ...pages]);
  const { messages } = await readCodexConversation({ ...launch, id, openRpc: rpc.openRpc });
  assert.equal(messages.length, 401);
  assert.match(messages[0].text, /Earlier history/);
  assert.equal(messages[1].text, '399');
  assert.equal(messages.at(-1).text, '0');
  assert.equal(rpc.calls.length, 6);
  assert.equal(rpc.closed(), 1);
});
