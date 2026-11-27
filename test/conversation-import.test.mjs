import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createConversationImport } from '../src/conversation-import.js';
import { turnInput } from '../src/engine.js';

const id = '12345678-1234-4567-8234-123456789abc';

async function fixture(t) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-hub-native-import-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const sessions = new Map();
  const bindings = new Map();
  const seen = { reads: 0, launches: [], bindings: [], created: 0, attached: 0 };
  const workspace = {
    id: 'workspace-project', path: await fs.realpath(cwd), sessionIds: [],
    async attachSession(sessionId) { seen.attached++; this.sessionIds.push(sessionId); },
  };
  const workspaceRegistry = { list: () => [workspace], create: async folder => {
    assert.equal(folder, workspace.path);
    return workspace;
  } };
  const history = {
    id, cwd, title: 'Native discussion', createdAt: 100, updatedAt: 900, model: 'retired', reasoningEffort: 'unsupported',
    messages: [
      { role: 'user', text: 'Old prompt', time: 100 },
      { role: 'tool', text: 'Tool summary', time: 110 },
      { role: 'assistant', text: 'Old answer', time: 120 },
    ],
  };
  const services = {
    sessionQuery: { async readSession(sessionId) {
      const found = sessions.get(sessionId);
      if (found) return found;
      throw Object.assign(new Error('Missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' });
    } },
    agents: { async create(options) {
      seen.created++;
      sessions.set(options.sessionId, { session: options.meta, events: [...options.seed, { type: 'session/end-seed' }], options });
    } },
    workspaceRegistry,
    sessionController: { agents: { composeAgent: async () => ({ agentPreset: 'default', setup() {} }) } },
  };
  const engine = {
    adapter: { listModels: async () => [{ id: 'default' }], resolveModel: async () => ({}) },
    bindingOf: sessionId => bindings.get(sessionId) ?? null,
    adoptImportedConversation(sessionId, row) {
      bindings.set(sessionId, row);
      seen.bindings.push({ sessionId, ...row });
    },
  };
  const readers = { codex: {
    async list(options) {
      seen.launches.push(options);
      return { items: [{ id, cwd, title: history.title }, { id: '12345678-1234-4567-8234-123456789abd',
        cwd: path.join(cwd, 'missing'), title: 'Unavailable folder' }], cursor: 'next' };
    },
    async read(options) {
      seen.reads++;
      seen.launches.push(options);
      return { ...history, id: options.id };
    },
  } };
  const create = () => createConversationImport({ ctx: { get: name => services[name] }, engine,
    detector: { get: () => ({ installed: true, path: 'isolated-codex' }) },
    environmentFor: () => ({ CODEX_HOME: cwd }), argumentsFor: () => ['--isolated'], readers });
  return { cwd, workspace, seen, bindings, sessions, create };
}

test('imports one native conversation across concurrent requests and keeps its cursor for future turns', async t => {
  const { cwd, workspace, seen, sessions, create } = await fixture(t);
  const importer = create();
  const initial = await importer.list('codex', { search: 'Native', cursor: null });
  assert.equal(initial.items[0].importedSessionId, null);
  assert.match(initial.items[1].unavailable, /不可用/);
  assert.equal(initial.cursor, 'next');
  assert.deepEqual(seen.launches[0].args, ['--isolated']);
  assert.equal(seen.launches[0].env.CODEX_HOME, cwd);

  const results = await Promise.all([importer.importSessions('codex', [id, id]), importer.importSessions('codex', [id])]);
  assert.deepEqual([seen.reads, seen.created, seen.attached, seen.bindings.length], [1, 1, 1, 1]);
  const [written] = results.flatMap(result => result.imported);
  const [reused] = results.flatMap(result => result.existing);
  assert.equal(written.sessionId, reused.sessionId);
  assert.equal(written.workspaceId, workspace.id);
  assert.deepEqual(results.flatMap(result => result.failed), []);
  const { options } = sessions.get(written.sessionId);
  assert.deepEqual(options.agentOptions, { provider: 'agent-hub:codex', model: 'default' });
  assert.equal(options.meta.cwd, workspace.path);
  assert.equal(options.meta.createdAt, 100);
  assert.deepEqual(options.seed.filter(event => event.type === 'model/selection').map(event => event.data), [
    { provider: 'agent-hub:codex', model: 'default' },
  ]);
  const tool = options.seed.find(event => event.type === 'tool/result').data.message;
  assert.equal(tool.toolCallId, tool.source.callId);
  const prior = options.seed.find(event => event.type === 'user/message').data;
  const next = { id: 'new', role: 'user', content: [{ type: 'text', text: 'New prompt' }], source: { kind: 'user' } };
  const input = turnInput([prior, next], seen.bindings[0]);
  assert.deepEqual(input.fresh, [next]);
  assert.equal(input.needsTranscript, false);

  const reopened = create();
  const duplicate = await reopened.importSessions('codex', [id]);
  assert.equal(duplicate.existing[0].sessionId, written.sessionId);
  assert.equal(seen.reads, 1);
  assert.equal((await reopened.list('codex')).items[0].importedSessionId, written.sessionId);
});

test('rejects invalid sources and invalid native identifiers before creating a conversation', async t => {
  const { create, seen } = await fixture(t);
  const importer = create();
  await assert.rejects(importer.list('pi'), { code: 'AGENT_HUB_INVALID' });
  await assert.rejects(importer.importSessions('codex', []), { code: 'AGENT_HUB_INVALID' });
  const result = await importer.importSessions('codex', ['../native-history']);
  assert.deepEqual(result.imported, []);
  assert.equal(result.failed.length, 1);
  assert.deepEqual([seen.reads, seen.created, seen.bindings.length], [0, 0, 0]);
});

test('reimport repairs a missing initial binding without overwriting a conversation that has continued', async t => {
  const { create, seen, bindings, sessions } = await fixture(t);
  const importer = create();
  const { imported: [{ sessionId }] } = await importer.importSessions('codex', [id]);
  bindings.delete(sessionId);
  assert.equal((await create().importSessions('codex', [id])).existing[0].sessionId, sessionId);
  assert.equal(bindings.get(sessionId).cliSessionId, id);
  assert.equal(bindings.get(sessionId).restore, true);
  assert.equal(seen.reads, 1);

  bindings.delete(sessionId);
  sessions.get(sessionId).events.push({ type: 'user/message', data: { id: 'later-prompt' } });
  await create().importSessions('codex', [id]);
  assert.equal(bindings.has(sessionId), false);
});
