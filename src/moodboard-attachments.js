import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const invalid = message => Object.assign(new Error(message), { code: 'AGENT_HUB_INVALID' });
const digest = text => createHash('sha256').update(text).digest('hex');
const userMessage = message => message?.role === 'user' && message.source?.kind === 'user' && typeof message.id === 'string';

export function createMoodboardAttachments({ moodboards, directory }) {
  const filename = directory ? path.join(directory, 'moodboard-attachments.sqlite') : ':memory:';
  let connection;
  function db(create = false) {
    if (!connection && (create || directory && fs.existsSync(filename))) {
      if (directory) fs.mkdirSync(directory, { recursive: true });
      const { DatabaseSync } = require('node:sqlite');
      connection = new DatabaseSync(filename);
      connection.exec(`PRAGMA busy_timeout=3000;
        CREATE TABLE IF NOT EXISTS pending (
          session TEXT NOT NULL, board TEXT NOT NULL, info TEXT NOT NULL, error TEXT,
          message TEXT, signature TEXT, PRIMARY KEY(session,board));`);
    }
    return connection;
  }
  function rows(id) {
    return db()?.prepare('SELECT board,info,error FROM pending WHERE session=? ORDER BY rowid').all(id) || [];
  }
  function list({ id, cwd }) {
    const saved = rows(id);
    if (!saved.length) return { boards: [] };
    let current = [];
    try { current = moodboards.list(cwd); } catch { /* Retain the saved selection if the project moved. */ }
    const boards = saved.map(row => current.find(board => board.id === row.board) || JSON.parse(row.info));
    const missing = saved.some(row => !current.some(board => board.id === row.board));
    const error = missing ? '有附加的图板已删除或不属于当前项目。请移除后重试。' : saved.find(row => row.error)?.error;
    return { boards, ...(error ? { error } : {}) };
  }
  function attach(session, boardId) {
    const board = moodboards.list(session.cwd).find(row => row.id === boardId);
    if (!board) throw invalid('所选图板不属于当前项目，或已被删除。');
    const store = db(true);
    store.exec('BEGIN IMMEDIATE');
    try {
      const saved = rows(session.id);
      if (!saved.some(row => row.board === boardId) && saved.length >= 8) throw invalid('每条消息最多附加 8 个图板。');
      store.prepare('INSERT OR IGNORE INTO pending(session,board,info) VALUES(?,?,?)').run(session.id, boardId, JSON.stringify(board));
      store.exec('COMMIT');
    } catch (error) { store.exec('ROLLBACK'); throw error; }
    return list(session);
  }
  function detach(session, boardId) {
    db()?.prepare('DELETE FROM pending WHERE session=? AND board=?').run(session.id, boardId);
    return list(session);
  }
  async function preStep(payload, next) {
    const result = await next();
    if (result.kind !== 'enter' || payload.signal?.aborted) return result;
    const agent = payload.agent, session = agent?.session;
    const id = session?.id ?? agent?.id;
    if (!id) return result;
    const chosen = payload.messages?.find(claimed => userMessage(claimed) &&
      result.messages.some(message => userMessage(message) && message.id === claimed.id));
    if (!chosen) return result;
    const saved = rows(id);
    if (!saved.length) return result;
    const cwd = session?.header?.cwd ?? session?.meta?.cwd ?? session?.cwd;
    let reference;
    try {
      reference = moodboards.resolveRefs(cwd, saved.map(row => row.board));
    } catch {
      db().prepare('UPDATE pending SET error=?,message=NULL,signature=NULL WHERE session=?')
        .run('无法读取附加图板。请检查项目和图板，再重试此消息。', id);
      // The loop already removed these exact objects from its inbox. Put them back without waking
      // the blocked turn; images, source and text remain editable in the host's queue.
      agent.inbox.splice('next-turn', 0, 0, payload.messages);
      return { kind: 'reject' };
    }
    db().prepare('UPDATE pending SET message=?,signature=?,error=NULL WHERE session=?').run(chosen.id, digest(reference), id);
    return { ...result, messages: result.messages.map(message => message.id === chosen.id && userMessage(message)
      ? { ...message, content: [...message.content, { type: 'text', text: reference }] } : message) };
  }
  function event(session, event) {
    if (!session?.id || event?.type !== 'user/message' || !userMessage(event.data) || !db()) return;
    const committed = event.data;
    const claim = db().prepare('SELECT signature FROM pending WHERE session=? AND message=? LIMIT 1').get(session.id, committed.id);
    if (!claim || !committed.content?.some(part => part.type === 'text' && typeof part.text === 'string' && digest(part.text) === claim.signature)) return;
    db().prepare('DELETE FROM pending WHERE session=? AND message=? AND signature=?').run(session.id, committed.id, claim.signature);
  }
  return { list, attach, detach, preStep, event, close() { connection?.close(); connection = null; } };
}
