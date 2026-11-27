import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { defaultHome } from './accounts.js';
import { childEnvValue } from './child-env.js';
import { homeDirectory } from './launch.js';

const MAX_LOGS = 400;
const MAX_ENTRIES = 1000;
const MAX_LINE = 8 * 1024 * 1024;
const MAX_TEXT = 64 * 1024;
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const RFC3339 = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;
const PLUMBING = ['<command-name>', '<command-message>', '<local-command-', '<command-args>',
  'Caveat: The messages below', '<system-reminder', '<environment_context', '<environment_details'];
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function clean(value, limit) {
  return typeof value === 'string'
    ? Array.from(value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '')).slice(0, limit).join('').trim() : '';
}

function timestamp(value) {
  const time = typeof value === 'string' && RFC3339.test(value) ? Date.parse(value) : NaN;
  return Number.isSafeInteger(time) ? time : null;
}

function textBlock(value) {
  if (typeof value !== 'string') return '';
  const start = value.trimStart();
  return PLUMBING.some(prefix => start.startsWith(prefix)) ? '' : value;
}

function readableText(content) {
  const text = (Array.isArray(content)
    ? content.filter(block => block?.type === 'text' && !internal(block)).map(block => textBlock(block.text)).filter(Boolean).join('\n')
    : textBlock(content)).trim();
  if (Buffer.byteLength(text) <= MAX_TEXT) return text;
  const bytes = Buffer.from(text);
  let end = MAX_TEXT;
  while ((bytes[end] & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString('utf8') + '\n[Truncated during import]';
}

function internal(record) {
  return record?.isSidechain === true || record?.isMeta === true || record?.isCompactSummary === true
    || record?.isVisibleInTranscriptOnly === true || record?.isHidden === true || record?.hidden === true;
}

async function projectsDirectory(env) {
  const configured = childEnvValue(env, 'CLAUDE_CONFIG_DIR');
  const configuredPath = typeof configured === 'string' ? configured.trim() : '';
  const home = configuredPath || homeDirectory({ env });
  if (typeof home !== 'string' || !path.isAbsolute(home) || home.includes('\0')) return null;
  const profile = configuredPath ? defaultHome('claude', env) : path.join(home, '.claude');
  const canonicalProfile = await realpath(profile).catch(() => null);
  if (!canonicalProfile) return null;
  const directory = path.join(canonicalProfile, 'projects');
  if (!(await lstat(directory).catch(() => null))?.isDirectory()) return null;
  const canonicalDirectory = await realpath(directory).catch(() => null);
  return canonicalDirectory && path.dirname(canonicalDirectory) === canonicalProfile ? canonicalDirectory : null;
}

/** `claude.rs::logs`: direct project logs only, newest on disk first. */
async function logs(root, limit) {
  if (!root) return [];
  const found = [];
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const directory = path.join(root, entry.name);
    const files = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const candidate of files) {
      if (!candidate.isFile() || !candidate.name.endsWith('.jsonl')) continue;
      const file = path.join(directory, candidate.name);
      const metadata = await lstat(file).catch(() => null);
      if (metadata?.isFile()) found.push({ file, modified: metadata.mtimeMs });
    }
  }
  return found.sort((left, right) => right.modified - left.modified || left.file.localeCompare(right.file)).slice(0, limit);
}

function parse(parts) {
  try { return JSON.parse(Buffer.concat(parts).toString('utf8')); }
  catch { return null; }
}

/** Skip an oversized or partial line without buffering the rest of the log. */
async function* records(root, file) {
  const resolved = await realpath(file).catch(() => null);
  if (!resolved || path.dirname(path.dirname(resolved)) !== root) return;
  const handle = await open(resolved, READ_FLAGS).catch(() => null);
  if (!handle) return;
  try {
    if (!(await handle.stat()).isFile()) return;
    let parts = [];
    let size = 0;
    for await (const bytes of handle.createReadStream({ autoClose: false, highWaterMark: 256 * 1024 })) {
      let start = 0;
      while (start < bytes.length) {
        const newline = bytes.indexOf(10, start);
        const end = newline === -1 ? bytes.length : newline;
        size += end - start;
        if (size <= MAX_LINE) parts.push(bytes.subarray(start, end));
        else parts.length = 0;
        if (newline === -1) break;
        if (size <= MAX_LINE && size > 0) yield parse(parts);
        size = 0;
        parts = [];
        start = end + 1;
      }
    }
    if (size <= MAX_LINE && size > 0) yield parse(parts);
  } finally {
    await handle.close();
  }
}

async function conversation(root, file, wantedId = null) {
  let id = '';
  let title = '';
  let cwd = '';
  let model = null;
  let count = 0;
  let firstPrompt = '';
  let createdAt = 0;
  let updatedAt = 0;
  let lastTime = null;
  const messages = [];
  function add(role, text, time) {
    if (messages.length === MAX_ENTRIES) messages.shift();
    messages.push({ role, text, ...(time === null ? {} : { time }) });
  }

  try {
    for await (const record of records(root, file)) {
      if (!record || internal(record)) continue;
      if (typeof record.sessionId === 'string' && UUID.test(record.sessionId)) {
        const recordId = record.sessionId.toLowerCase();
        if (id && id !== recordId) continue;
        if (wantedId && recordId !== wantedId) return null;
        id = recordId;
      }
      if (record.type === 'custom-title') title = clean(record.customTitle, 160);
      if (record.type === 'ai-title') title = clean(record.aiTitle, 160);
      const role = record.type;
      if (role !== 'user' && role !== 'assistant') continue;
      const message = record.message;
      if (internal(message) || (message?.role !== undefined && message.role !== role)) continue;
      const content = message?.content;
      const at = timestamp(record.timestamp);
      lastTime = at ?? lastTime;
      const text = readableText(content);
      if (text) {
        count += 1;
        if (!cwd && typeof record.cwd === 'string' && record.cwd.length <= 4096 && !record.cwd.includes('\0')) cwd = record.cwd;
        if (!createdAt && at !== null) createdAt = at;
        if (at !== null) updatedAt = Math.max(updatedAt, at);
        if (!firstPrompt && role === 'user') firstPrompt = clean(text.split(/\r?\n/, 1)[0], 160);
        if (typeof message.model === 'string' && message.model.startsWith('claude')) model = clean(message.model, 160);
        if (wantedId) add(role, text, lastTime);
      }
      if (wantedId && role === 'assistant' && Array.isArray(content)) {
        for (const block of content) {
          if (block?.type !== 'tool_use' || internal(block)) continue;
          const name = clean(block.name, 160);
          if (name) add('tool', `Tool: ${name}`, lastTime);
        }
      }
    }
  } catch {
    // An unreadable or replaced log does not prevent listing other sessions.
    return null;
  }
  if (!id || count === 0) return null;
  const metadata = { id, title: title || firstPrompt || 'Untitled conversation', cwd, updatedAt, model };
  return wantedId ? { ...metadata, createdAt, reasoningEffort: null, messages } : { ...metadata, messages: count };
}

/** Claude's picker enumerates one configured profile and does not paginate. */
export async function listClaudeConversations({ env = {}, search = '' } = {}) {
  const root = await projectsDirectory(env);
  const needle = typeof search === 'string' ? Array.from(search).slice(0, 200).join('').trim().toLowerCase() : '';
  const items = [];
  const seen = new Set();
  for (const { file } of await logs(root, MAX_LOGS)) {
    const item = await conversation(root, file);
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    if (!needle || [item.title, item.cwd].some(value => value.toLowerCase().includes(needle))) items.push(item);
  }
  items.sort((left, right) => right.updatedAt - left.updatedAt);
  return { items, cursor: null, ...(items.length ? {} : { note: 'No Claude Code conversations were found on this computer.' }) };
}

export async function readClaudeConversation({ env = {}, id } = {}) {
  if (typeof id !== 'string' || !UUID.test(id)) return null;
  const root = await projectsDirectory(env);
  const wanted = id.toLowerCase();
  for (const { file } of await logs(root, Infinity)) {
    const item = await conversation(root, file, wanted);
    if (item?.id === wanted) return item;
  }
  return null;
}
