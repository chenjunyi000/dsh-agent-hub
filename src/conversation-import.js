import { createHash } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { defaultHome } from './accounts.js';
import { mergeChildEnv } from './child-env.js';
import { listClaudeConversations, readClaudeConversation } from './conversation-import-claude.js';
import { listCodexConversations, readCodexConversation } from './conversation-import-codex.js';
import { mapLimit } from './detect.js';
import { engineProviderId } from './engine.js';

const MAX_BATCH = 50;
const MAX_HISTORY_BYTES = 2 * 1024 * 1024;
const NATIVE_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const invalid = message => Object.assign(new Error(message), { code: 'AGENT_HUB_INVALID' });
const defaultReaders = {
  codex: { list: listCodexConversations, read: readCodexConversation },
  claude: { list: listClaudeConversations, read: readClaudeConversation },
};
const importSessionId = (provider, id) => 'session-native-' + createHash('sha256').update(provider + '\0' + id.toLowerCase()).digest('hex');
const timeOf = (time, fallback) => Number.isSafeInteger(time) && time >= 0 ? time : fallback;
const titleOf = title => (typeof title === 'string'
  ? Array.from(title.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ').replace(/\s+/gu, ' ').trim()).slice(0, 160).join('') : '') || '导入的会话';
const missingFolder = '原工作目录在此电脑上不可用。';
const isProjectPath = folder => typeof folder === 'string' && folder.length <= 4096 && !folder.includes('\0') && path.isAbsolute(folder);

/** Only an untouched imported seed can recover a missing initial binding. */
function originalSeedAnchor(events, route) {
  const boundary = events?.findIndex(event => event.type === 'session/end-seed') ?? -1;
  if (boundary < 0) return null;
  const seed = events.slice(0, boundary);
  if (!seed.some(event => event.type === 'system/message' && event.data?.message?.id === 'native-import-system')) return null;
  const selection = seed.findLast(event => event.type === 'model/selection')?.data;
  if (selection?.provider !== route || !selection.model) return null;
  if (events.slice(boundary + 1).some(event => event.type === 'user/message'
    || event.type === 'model/selection' && (event.data?.provider !== route || event.data.model !== selection.model))) return null;
  return { model: selection.model, lastMessageId: seed.findLast(event => event.type === 'user/message')?.data?.id ?? null };
}

/** A completed native transcript enters DSH as a seed, never as a live prompt. */
export function importedConversationSeed(history, selection) {
  const rows = [];
  let bytes = 0;
  for (const row of (Array.isArray(history.messages) ? history.messages : []).slice(-1000).reverse()) {
    if (!['user', 'assistant', 'tool'].includes(row?.role) || typeof row.text !== 'string' || !row.text.trim()) continue;
    bytes += Buffer.byteLength(row.text);
    if (bytes > MAX_HISTORY_BYTES) break;
    rows.push(row);
  }
  if (!rows.length) throw invalid('这段会话没有可导入的消息。');
  const seed = [];
  let turn = 1;
  let step = true;
  let lastMessageId = null;
  let time = timeOf(history.createdAt, Date.now());
  const append = (type, data, options) => {
    const seq = seed.length;
    seed.push({ seq, time, type, data, ...options });
    return seq;
  };
  const endTurn = () => {
    if (step) append('step/end', { turn, step: 1 });
    append('turn/end', { turn, reason: { kind: 'completed' } });
    step = false;
  };
  const text = value => [{ type: 'text', text: value }];
  const assistantSource = { kind: 'model', provider: selection.provider, model: selection.model };
  append('session/title', { title: titleOf(history.title), messageSeqs: [], source: { kind: 'user' } });
  append('turn/start', { turn });
  append('step/start', { turn, step: 1 });
  // DSH's persistent format protects the first surface node for the host
  // system prompt. The first live turn can replace this empty head.
  append('system/message', { turn, step: 1, message: {
    id: 'native-import-system', role: 'system', source: { kind: 'system-prompt' }, content: [],
  } }, { surfaceOp: 'append' });
  for (const [index, row] of rows.reverse().entries()) {
    time = Math.max(time, timeOf(row.time, time));
    if (index > 0 && row.role === 'user') {
      endTurn();
      append('turn/start', { turn: ++turn });
    }
    const id = 'native-import-' + seed.length;
    if (row.role === 'user') {
      lastMessageId = id;
      append('user/message', { id, role: 'user', content: text(row.text), source: { kind: 'user' } }, { surfaceOp: 'append' });
      continue;
    }
    if (!step) {
      append('step/start', { turn, step: 1 });
      step = true;
    }
    const toolName = 'imported_native_tool';
    const content = row.role === 'tool' ? [{ type: 'tool-call', id, name: toolName, arguments: '{}' }] : text(row.text);
    append('assistant/message', {
      turn, step: 1, stream: [],
      message: { id: 'message-' + id, role: 'assistant', source: assistantSource, content },
    }, { surfaceOp: 'append' });
    if (row.role === 'tool') {
      const callSeq = append('tool/call', { turn, step: 1, callId: id, name: toolName, arguments: '{}' });
      append('tool/result', { turn, step: 1, message: {
        id: 'result-' + id, role: 'tool', toolCallId: id, source: { kind: 'tool', callId: id }, content: text(row.text),
      } }, { surfaceOp: 'append', sourceEventSeqs: [callSeq] });
    }
  }
  endTurn();
  append('model/selection', selection);
  return { seed, lastMessageId };
}

export function createConversationImport({ ctx, engine, detector, environmentFor, argumentsFor, readers = defaultReaders }) {
  const importing = new Map();
  const get = name => ctx.get?.(name);
  const records = () => get('workspaceRegistry')?.list?.() ?? [];
  const allowed = (kind, id) => get('remoteAccess')?.allows?.({ kind, id }) !== false;

  function checkProvider(provider) {
    if (!['codex', 'claude'].includes(provider)) throw invalid('请选择 Codex 或 Claude Code。');
  }

  async function launch(provider) {
    const configured = mergeChildEnv(process.platform, process.env, environmentFor?.(provider));
    const home = provider === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR';
    const env = mergeChildEnv(process.platform, configured, { [home]: defaultHome(provider, configured) });
    if (provider === 'claude') return { env };
    if (!detector.get(provider)?.installed) await detector.snapshot?.();
    return { command: detector.get(provider)?.path, args: argumentsFor?.(provider, []) ?? [], env };
  }

  async function readHost(sessionId) {
    const live = get('sessions')?.get?.(sessionId);
    if (live) return { session: live.header, events: live.snapshotEvents() };
    try {
      return await get('sessionQuery').readSession(sessionId);
    } catch (error) {
      if (error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') return null;
      throw error;
    }
  }

  function candidates(provider, id) {
    const attached = engine.nativeConversationOf?.(provider, id);
    return [...new Set([importSessionId(provider, id), attached].filter(Boolean))];
  }

  async function list(provider, { search = '', cursor = null } = {}) {
    checkProvider(provider);
    const config = await launch(provider);
    const page = await readers[provider].list({ ...config, search: Array.from(search).slice(0, 200).join(''), cursor });
    const registered = new Set(records().flatMap(workspace => allowed('workspace', workspace.id) ? workspace.sessionIds ?? [] : []));
    const archived = get('workspaceRegistry')?.archivedSessionIds ?? [];
    for (const id of archived) registered.add(id);
    const items = await mapLimit(page.items, 12, async item => {
      const importedSessionId = candidates(provider, item.id).find(id => registered.has(id) && allowed('session', id)) ?? null;
      const exists = isProjectPath(item.cwd) && (await stat(item.cwd).catch(() => null))?.isDirectory();
      return { ...item, importedSessionId, unavailable: exists ? null : missingFolder };
    });
    return { ...page, items };
  }

  async function selectionOf(provider, history) {
    const route = engineProviderId(provider);
    const available = await engine.adapter.listModels(route);
    const model = available.find(item => item.id === history.model)?.id ?? available.find(item => item.id === 'default')?.id;
    if (!model) throw invalid('请先启用此 CLI 的会话模型。');
    const info = await engine.adapter.resolveModel(route, model);
    const effort = info.reasoning?.efforts?.find(item => item.id === history.reasoningEffort)?.id;
    return { provider: route, model, ...(effort ? { reasoningEffort: effort } : {}) };
  }

  async function importOne(provider, id, config) {
    const workspaceRegistry = get('workspaceRegistry');
    const agents = get('agents');
    const controller = get('sessionController');
    if (!workspaceRegistry?.create || !agents?.create || !controller?.agents?.composeAgent || !get('sessionQuery')?.readSession) {
      throw invalid('当前宿主无法导入原生会话。');
    }
    for (const sessionId of candidates(provider, id)) {
      if (!allowed('session', sessionId)) continue;
      const existing = await readHost(sessionId);
      if (!existing) continue;
      const cwd = existing.session?.cwd;
      const title = titleOf(existing.events?.findLast(event => event.type === 'session/title')?.data?.title);
      if (sessionId === importSessionId(provider, id) && engine.bindingOf?.(sessionId) === null) {
        const anchor = originalSeedAnchor(existing.events, engineProviderId(provider));
        if (anchor) engine.adoptImportedConversation(sessionId, { harness: provider, cliSessionId: id, ...anchor, restore: true });
      }
      let workspace = records().find(row => row.sessionIds?.includes(sessionId));
      if (!workspace && !workspaceRegistry.archivedSessionIds?.includes(sessionId) && isProjectPath(cwd)) {
        workspace = await workspaceRegistry.create(cwd);
        await workspace.attachSession(sessionId);
      }
      return { existing: true, value: { id, sessionId, title, cwd, workspaceId: workspace?.id ?? null } };
    }

    const history = await readers[provider].read({ ...config, id });
    if (!history || history.id !== id) throw invalid('找不到该原生会话，请刷新列表。');
    if (!isProjectPath(history.cwd)) throw invalid(missingFolder);
    const cwd = await realpath(history.cwd).catch(() => null);
    if (!cwd || !(await stat(cwd).catch(() => null))?.isDirectory()) throw invalid(missingFolder);
    const selection = await selectionOf(provider, history);
    const { seed, lastMessageId } = importedConversationSeed(history, selection);
    const sessionId = importSessionId(provider, id);
    if (!allowed('session', sessionId)) throw invalid('无权导入此会话。');
    const composition = await controller.agents.composeAgent();
    engine.adoptImportedConversation(sessionId, { harness: provider, cliSessionId: id, model: selection.model, lastMessageId });
    const workspace = await workspaceRegistry.create(cwd);
    await agents.create({
      sessionId,
      seed,
      // The imported turns are this session's own history, so there is no
      // inherited prefix or parent session to copy.
      meta: { cwd: workspace.path, createdAt: timeOf(history.createdAt, Date.now()),
        ...(composition.agentPreset ? { agentPreset: composition.agentPreset } : {}) },
      agentOptions: { provider: selection.provider, model: selection.model },
      setup: composition.setup,
    });
    await workspace.attachSession(sessionId);
    return { existing: false, value: { id, sessionId, title: titleOf(history.title), cwd: workspace.path, workspaceId: workspace.id } };
  }

  async function importSessions(provider, ids) {
    checkProvider(provider);
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_BATCH) throw invalid('请选择 1 至 50 个会话。');
    const config = await launch(provider);
    const result = { imported: [], existing: [], failed: [] };
    for (const id of new Set(ids)) {
      if (typeof id !== 'string' || !NATIVE_ID.test(id)) {
        result.failed.push({ id: typeof id === 'string' ? id.slice(0, 64) : '', message: '会话标识无效。' });
        continue;
      }
      const key = provider + ':' + id.toLowerCase();
      const pending = importing.get(key);
      const work = pending ?? importOne(provider, id, config);
      importing.set(key, work);
      try {
        const finished = await work;
        result[pending || finished.existing ? 'existing' : 'imported'].push(finished.value);
      } catch (error) {
        result.failed.push({ id, message: error?.code === 'AGENT_HUB_INVALID' ? error.message : '会话导入失败，请刷新后重试。' });
      } finally {
        if (!pending && importing.get(key) === work) importing.delete(key);
      }
    }
    return result;
  }

  return { list, importSessions };
}
