import os from 'node:os';
import { mergeChildEnv } from './child-env.js';
import { resolveCommandPath } from './detect.js';
import { openJsonRpcProcess } from './jsonrpc-stdio.js';
import { VERSION } from './version.js';

const THREAD_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const CONTROL = /\p{Cc}/u;
const MAX_CATALOG_ROWS = 50;
const MAX_PAGES = 4;
const MAX_PAGE_ITEMS = 100;
const MAX_MESSAGES = 400;
const MAX_HISTORY_BYTES = 1024 * 1024;
const MAX_MESSAGE_CHARS = 32_768;
const REQUEST_TIMEOUT_MS = 10_000;
const TOTAL_TIMEOUT_MS = 30_000;
const userSourceKinds = ['cli', 'vscode', 'exec', 'appServer'];
const earlierHistory = 'Earlier history remains available to Codex when this task resumes.';
const unavailable = 'Codex is not available. Check that its CLI is installed.';

function invalid(message) {
  return Object.assign(new Error(message), { code: 'AGENT_HUB_INVALID' });
}

function boundedText(value, limit, multiline = false) {
  if (typeof value !== 'string') return '';
  let text = '';
  let count = 0;
  for (const character of value) {
    if (CONTROL.test(character) && !(multiline && (character === '\n' || character === '\t'))) continue;
    text += character;
    count += 1;
    if (count === limit) break;
  }
  return text;
}

function cursorOf(value) {
  return typeof value === 'string' && value.trim() && Buffer.byteLength(value) <= 4096 && !CONTROL.test(value)
    ? value : null;
}

function millis(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

const secondsAsMillis = (value) => Number.isSafeInteger(value) ? millis(value * 1000) : null;

function childThread(thread) {
  const source = thread?.source;
  return thread?.parentThreadId != null || thread?.attachedToThreadId != null
    || (source !== null && typeof source === 'object' && Object.hasOwn(source, 'subAgent'))
    || [source, thread?.threadSource].some((kind) => typeof kind === 'string' && /^sub[_-]?agent/i.test(kind));
}

function importableThread(thread) {
  return typeof thread?.id === 'string' && THREAD_ID.test(thread.id) && thread.ephemeral !== true && !childThread(thread);
}

function threadFields(thread, fallbackTitle) {
  const cwd = typeof thread.cwd === 'string' && thread.cwd.length <= 4096 && !CONTROL.test(thread.cwd) ? thread.cwd : '';
  return {
    id: thread.id,
    title: boundedText(thread.name, 160).trim() || boundedText(thread.preview, 160).trim() || fallbackTitle,
    cwd,
    updatedAt: secondsAsMillis(thread.updatedAt) ?? 0,
    model: boundedText(thread.model, 160).trim() || null,
  };
}

function rows(result) {
  if (!Array.isArray(result?.data)) throw invalid('Codex returned invalid conversation data.');
  return result.data;
}

async function exchange({ command, args = [], env = {}, openRpc = openJsonRpcProcess }, read, onUnavailable) {
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string' || arg.includes('\0'))) {
    throw invalid('Codex launch arguments must be strings.');
  }
  const variables = mergeChildEnv(process.platform, process.env, env);
  const executable = command || await resolveCommandPath('codex', { env: variables }) || 'codex';
  const deadline = AbortSignal.timeout(TOTAL_TIMEOUT_MS);
  let rpc;
  let initialized = false;
  try {
    rpc = openRpc({
      command: executable, args: [...args, 'app-server'], cwd: os.homedir(), env: variables,
      signal: deadline, timeoutMs: REQUEST_TIMEOUT_MS,
    });
    await rpc.request('initialize', {
      clientInfo: { name: 'dsh-agent-deck', version: VERSION },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    rpc.notify('initialized', {});
    initialized = true;
    return await read(rpc);
  } catch (error) {
    if (!initialized && onUnavailable) return onUnavailable();
    if (error?.code === 'AGENT_HUB_INVALID') throw error;
    if (deadline.aborted || error?.code === 'IDLE') throw invalid('Codex did not finish reading the conversation before the timeout.');
    // The server can include a path, configuration or input contents in an error.
    throw invalid(initialized ? 'Codex could not read the requested conversation data.' : unavailable);
  } finally {
    rpc?.close();
  }
}

/** List one read-only page of local native conversations in the selected Codex installation. */
export async function listCodexConversations(options = {}) {
  const { search = '', cursor = null } = options;
  if (cursor !== null && cursorOf(cursor) === null) throw invalid('Invalid Codex conversation list cursor.');
  return exchange(options, async (rpc) => {
    const params = {
      cursor, searchTerm: boundedText(search, 200).trim() || null, limit: MAX_CATALOG_ROWS,
      sortKey: 'updated_at', sortDirection: 'desc', useStateDbOnly: true,
    };
    // The installed app-server otherwise defaults to interactive sources, so
    // a saved conversation started with `codex exec` would disappear here.
    const result = await rpc.request('thread/list', { ...params, sourceKinds: userSourceKinds }).catch((error) => {
      if ((error?.code === -32600 || error?.code === -32602) && /(?:unknown|unsupported|unrecognized)\s+(?:field|parameter)/i.test(error.message)
        && /\bsourceKinds\b/i.test(error.message)) return rpc.request('thread/list', params);
      throw error;
    });
    const seen = new Set();
    const items = [];
    for (const thread of rows(result).slice(0, MAX_CATALOG_ROWS)) {
      if (!importableThread(thread) || seen.has(thread.id)) continue;
      seen.add(thread.id);
      items.push({ ...threadFields(thread, 'Untitled conversation'), messages: null });
    }
    const next = cursorOf(result.nextCursor);
    return { items, cursor: next === cursor ? null : next };
  }, () => ({ items: [], cursor: null, note: unavailable }));
}

function visibleMessage(item) {
  switch (item?.type) {
    case 'userMessage': {
      const blocks = Array.isArray(item.content) ? item.content : [];
      const text = blocks.filter((block) => block?.type === 'text' && typeof block.text === 'string')
        .slice(0, 64).map((block) => boundedText(block.text, MAX_MESSAGE_CHARS, true)).join('\n');
      return { role: 'user', text };
    }
    case 'agentMessage':
      return { role: 'assistant', text: item.text };
    case 'commandExecution':
      return { role: 'tool', text: Number.isSafeInteger(item.exitCode) ? `Command finished · exit ${item.exitCode}` : 'Command executed' };
    case 'fileChange':
      return { role: 'tool', text: 'Updated project files' };
    case 'mcpToolCall':
    case 'dynamicToolCall':
    case 'functionCallOutput': {
      const name = boundedText(item.type === 'functionCallOutput' ? item.name : item.tool, 160).trim();
      return { role: 'tool', text: name ? `Tool: ${name}` : 'Tool executed' };
    }
    default:
      return null;
  }
}

/** Consume newest-first and retain only the newest bounded slice. */
function historyCollector() {
  const messages = [];
  let bytes = 0;
  let truncated = false;
  return {
    add(item, entry) {
      const visible = visibleMessage(item);
      const text = boundedText(visible?.text, MAX_MESSAGE_CHARS, true);
      if (!text.trim()) return true;
      const length = Buffer.byteLength(text);
      if (messages.length >= MAX_MESSAGES || bytes + length > MAX_HISTORY_BYTES) {
        truncated = true;
        return false;
      }
      const started = millis(entry?.startedAtMs) ?? millis(item.startedAtMs);
      const completed = millis(entry?.completedAtMs) ?? millis(item.completedAtMs);
      const time = visible.role === 'user' ? started ?? completed : completed ?? started;
      messages.push({ role: visible.role, text, ...(time === null ? {} : { time }) });
      bytes += length;
      return true;
    },
    finish(more = false) {
      const chronological = messages.reverse();
      if (truncated || more) chronological.unshift({ role: 'tool', text: earlierHistory });
      return chronological;
    },
  };
}

function checkThread(thread, id, cwd) {
  if (!importableThread(thread) || thread.id !== id) throw invalid('This is not an importable Codex conversation. Refresh the list.');
  const fields = threadFields(thread, 'Imported Codex conversation');
  if (!fields.cwd.trim()) throw invalid('The Codex conversation does not record its folder.');
  if (cwd !== undefined && cwd !== fields.cwd) throw invalid('The Codex conversation changed folders. Refresh the list.');
  return fields;
}

async function readLegacyHistory(rpc, id, cwd, history) {
  const result = await rpc.request('thread/read', { threadId: id, includeTurns: true });
  checkThread(result?.thread, id, cwd);
  const turns = result.thread.turns;
  if (!Array.isArray(turns)) throw invalid('Codex returned an invalid conversation history.');
  for (let turn = turns.length - 1; turn >= 0; turn -= 1) {
    const items = turns[turn]?.items;
    if (!Array.isArray(items)) continue;
    for (let item = items.length - 1; item >= 0; item -= 1) {
      if (!history.add(items[item])) return history.finish();
    }
  }
  return history.finish();
}

async function readHistory(rpc, id, cwd) {
  const history = historyCollector();
  let cursor = null;
  const cursors = new Set();
  for (let page = 0; page < MAX_PAGES; page += 1) {
    let result;
    try {
      result = await rpc.request('thread/items/list', {
        threadId: id, cursor, limit: MAX_PAGE_ITEMS, sortDirection: 'desc',
      });
    } catch (error) {
      if (page === 0 && (error?.code === -32601
        || error?.code === -32600 && /unknown (?:variant|method)|method not found/i.test(error.message))) {
        return readLegacyHistory(rpc, id, cwd, history);
      }
      throw error;
    }
    const entries = rows(result);
    for (const entry of entries.slice(0, MAX_PAGE_ITEMS)) {
      if (!history.add(entry?.item, entry)) return history.finish();
    }
    const next = cursorOf(result.nextCursor);
    if (next === null) return history.finish(entries.length > MAX_PAGE_ITEMS);
    if (entries.length > MAX_PAGE_ITEMS || cursors.has(next)) return history.finish(true);
    cursors.add(next);
    cursor = next;
  }
  return history.finish(true);
}

/** Read a thread's metadata and its bounded visible transcript without resuming the thread. */
export async function readCodexConversation(options = {}) {
  const { id } = options;
  if (typeof id !== 'string' || !THREAD_ID.test(id)) throw invalid('Invalid Codex conversation identifier.');
  return exchange(options, async (rpc) => {
    const response = await rpc.request('thread/read', { threadId: id, includeTurns: false });
    const thread = response?.thread;
    const fields = checkThread(thread, id);
    return {
      ...fields,
      createdAt: secondsAsMillis(thread.createdAt) ?? fields.updatedAt,
      reasoningEffort: boundedText(thread.reasoningEffort, 32).trim() || null,
      messages: await readHistory(rpc, id, fields.cwd),
    };
  });
}
