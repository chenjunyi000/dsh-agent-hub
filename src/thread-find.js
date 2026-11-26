import { savedPrompt } from './rewind.js';

const PAGE_SIZE = 24;
const MAX_QUERY = 200;
const CONTEXT_CHARS = 64;
const validSeq = (value) => Number.isSafeInteger(value) && value >= 0;
const invalid = (message) => Object.assign(new Error(message), { code: 'AGENT_HUB_INVALID' });

function parseCursor(cursor) {
  if (cursor == null) return null;
  if (typeof cursor !== 'string' || !/^\d{1,16}:\d{1,16}$/.test(cursor)) throw invalid('搜索位置无效。');
  const [seq, offset] = cursor.split(':').map(Number);
  if (!validSeq(seq) || !validSeq(offset)) throw invalid('搜索位置无效。');
  return { seq, offset };
}

function displayMessages(events) {
  const messages = [];
  let currentTurn = null;
  for (const event of events) {
    const turn = event.data?.turn;
    // The conversation projection uses explicit journal coordinates and the
    // current Turn/Step boundary when a message has no coordinates of its own.
    if (validSeq(turn)) currentTurn = turn;
    const role = event.type === 'user/message' ? 'user' : event.type === 'assistant/message' ? 'assistant' : null;
    if (role && validSeq(event.seq)) {
      const message = event.data?.message;
      const content = role === 'user' ? savedPrompt(event)
        : message?.role === 'assistant' ? (message.content ?? [])
          .filter(block => block?.type === 'text' && typeof block.text === 'string')
          .map(block => block.text).join('\n') : null;
      if (content) messages.push({ seq: event.seq, role, turn: turn === null ? null : currentTurn, content });
    }
    if (event.type === 'turn/end' && currentTurn === turn) currentTurn = null;
  }
  return messages;
}

function excerpt(content, offset, match) {
  const afterMatch = offset + match.length;
  let left = Math.max(0, offset - CONTEXT_CHARS);
  let right = Math.min(content.length, afterMatch + CONTEXT_CHARS);
  if (/[\udc00-\udfff]/.test(content.charAt(left))) left += 1;
  if (/[\udc00-\udfff]/.test(content.charAt(right))) right -= 1;
  return {
    before: content.slice(left, offset),
    match,
    after: content.slice(afterMatch, right),
    prefixClipped: left > 0,
    suffixClipped: right < content.length,
  };
}

export function createThreadFind({ ctx }) {
  async function search({ sessionId, query, cursor, signal } = {}) {
    if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_:-]{1,160}$/.test(sessionId)) throw invalid('请选择一个会话。');
    if (typeof query !== 'string' || query.length > MAX_QUERY) throw invalid('搜索内容最多 200 个字符。');
    const position = parseCursor(cursor);
    const empty = { available: true, items: [], cursor: null };
    const controller = ctx.get?.('sessionController');
    if (typeof controller?.inspect !== 'function') return { ...empty, available: false };
    if (!query.trim()) return empty;
    if (ctx.get?.('remoteAccess')?.allows?.({ kind: 'session', id: sessionId }) === false) {
      throw invalid('找不到该会话。');
    }
    const { events, meta } = await controller.inspect(sessionId, signal);
    signal?.throwIfAborted();
    if (!meta?.cwd) return { ...empty, available: false };

    const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
    const messages = displayMessages(events);
    const items = [];
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const { seq, role, turn, content } = messages[index];
      if (position && seq > position.seq) continue;
      pattern.lastIndex = seq === position?.seq ? position.offset : 0;
      for (let found = pattern.exec(content); found; found = pattern.exec(content)) {
        if (items.length === PAGE_SIZE) return { ...empty, items, cursor: `${seq}:${found.index}` };
        items.push({ seq, role, turn, offset: found.index, ...excerpt(content, found.index, found[0]) });
      }
    }
    return { ...empty, items };
  }

  return { search };
}
