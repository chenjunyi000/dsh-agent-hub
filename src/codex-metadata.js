import path from 'node:path';
import { mapLimit } from './detect.js';

const SECTION = 'codexThreadMetadata';
const MAX_PENDING = 200;
const sessionIdOf = id => typeof id === 'string' && /^[\w:-]{1,160}$/.test(id) ? id : null;
const cwdOf = value => typeof value === 'string' && !value.includes('\0') && Buffer.byteLength(value) <= 4096
  && path.isAbsolute(value) ? value : null;

// PandaCode's native title limit is 256 bytes. Preserve whole code points in a
// longer host title, which remains intact in the host's own record.
function titleOf(value) {
  if (typeof value !== 'string' || /\p{Cc}/u.test(value)) return '';
  const text = value.trim();
  if (Buffer.byteLength(text) <= 256) return text;
  let result = '';
  let size = 0;
  for (const character of text) {
    size += Buffer.byteLength(character);
    if (size > 256) break;
    result += character;
  }
  return result;
}

/** Observe committed host metadata and apply it to the same bound native thread. */
export function createCodexMetadata({ ctx, store, models, target, busy, onError, retryMs = 5000 }) {
  const pending = new Map();
  const saved = store.getSection?.(SECTION);
  for (const row of (Array.isArray(saved) ? saved : []).slice(-MAX_PENDING)) {
    const id = sessionIdOf(row?.id);
    if (!id || typeof row.key !== 'string' || !/^[a-f0-9]{64}$/.test(row.key)) continue;
    const title = titleOf(row.title);
    const archived = typeof row.archived === 'boolean' ? row.archived : undefined;
    if (title || archived !== undefined) pending.set(id, { id, key: row.key, cwd: cwdOf(row.cwd), title, archived });
  }
  const running = new Map();
  const abort = new AbortController();
  let archivedIds;
  let timer;
  let dirty = false;
  let draining = false;

  function persist() {
    if (!dirty) return true;
    try {
      store.setSection(SECTION, [...pending.values()]);
      dirty = false;
      return true;
    } catch (error) {
      onError?.(error);
      return false;
    }
  }

  function save(id, row) {
    if (row?.title || row?.archived !== undefined) pending.set(id, row);
    else pending.delete(id);
    dirty = true;
    persist();
  }

  function enqueue(id, change, cwd) {
    if (abort.signal.aborted || !sessionIdOf(id)) return;
    let bound;
    try { bound = target(id); }
    catch (error) { onError?.(error); return; }
    if (!bound) return;
    const old = pending.get(id);
    const previous = old?.key === bound.key ? old : null;
    if (!old && pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value);
    save(id, { ...previous, id, key: bound.key, cwd: cwdOf(cwd) ?? previous?.cwd ?? null, ...change });
    wake();
  }

  function titleChanged(session, event) {
    if (event?.type !== 'session/title' || event.data?.source?.kind !== 'user') return;
    const title = titleOf(event.data.title);
    if (title) enqueue(session?.id, { title }, session?.header?.cwd);
  }

  function start(registry) {
    archivedIds = new Set(registry.archivedSessionIds);
    // Retry persisted archive intents with the host's latest durable state,
    // which may have changed before shutdown interrupted their notification.
    for (const [id, row] of pending) {
      const archived = archivedIds.has(id);
      if (row.archived !== undefined && row.archived !== archived) save(id, { ...row, archived });
    }
    wake();
  }

  function workspaceChanged(event) {
    if (!archivedIds || event?.domain !== 'workspace' || event.table !== '' || event.operation !== 'put'
      || !Array.isArray(event.value?.archivedSessionIds)) return;
    const before = archivedIds;
    archivedIds = new Set(event.value.archivedSessionIds);
    for (const id of before) if (!archivedIds.has(id)) enqueue(id, { archived: false });
    for (const id of archivedIds) if (!before.has(id)) enqueue(id, { archived: true });
  }

  async function workingDirectory(row) {
    const live = ctx.get?.('sessions')?.get?.(row.id);
    if (row.cwd || live?.header?.cwd) return cwdOf(row.cwd ?? live.header.cwd);
    const query = ctx.get?.('sessionQuery');
    if (query?.readTitleSnapshot) return cwdOf((await query.readTitleSnapshot(row.id, abort.signal))?.session?.cwd);
    return cwdOf((await query?.readSession?.(row.id))?.session?.cwd);
  }

  function acknowledge(row, field) {
    const latest = pending.get(row.id);
    if (latest?.key === row.key && latest[field] === row[field]) save(row.id, { ...latest, [field]: undefined });
  }

  async function apply(id, resuming) {
    if (abort.signal.aborted || !persist() || busy(id, resuming)) return;
    const row = pending.get(id);
    if (!row) return;
    let bound = target(id);
    if (bound?.key !== row.key) { save(id, null); return; }
    const cwd = await workingDirectory(row);
    if (!cwd || abort.signal.aborted || busy(id, resuming)) return;
    bound = target(id);
    if (bound?.key !== row.key) { if (pending.get(id) === row) save(id, null); return; }
    if (pending.get(id) !== row) return;
    const options = { cwd, connection: bound.connection, signal: abort.signal };
    // Restoring first lets an immediate follow-up open the native rollout. A
    // title edit of an already archived thread may wait for its restoration.
    if (row.archived === false && models.setSavedCodexArchive) {
      const result = await models.setSavedCodexArchive(bound.threadId, false, options);
      if (abort.signal.aborted || !result.ok) return;
      acknowledge(row, 'archived');
    }
    if (row.title && models.renameSavedCodexThread && target(id)?.key === row.key && pending.get(id)?.title === row.title) {
      const result = await models.renameSavedCodexThread(bound.threadId, row.title, options);
      if (abort.signal.aborted) return;
      if (result.ok) acknowledge(row, 'title');
    }
    if (row.archived === true && models.setSavedCodexArchive && target(id)?.key === row.key && pending.get(id)?.archived === true) {
      const result = await models.setSavedCodexArchive(bound.threadId, true, options);
      if (!abort.signal.aborted && result.ok) acknowledge(row, 'archived');
    }
  }

  function run(id, resuming = false) {
    if (running.has(id)) return running.get(id);
    const operation = apply(id, resuming).catch(error => { if (!abort.signal.aborted) onError?.(error); })
      .finally(() => running.delete(id));
    running.set(id, operation);
    return operation;
  }

  async function drain() {
    if (abort.signal.aborted || draining) return;
    draining = true;
    try {
      if (persist()) await mapLimit([...pending.keys()], 2, id => run(id));
    } finally {
      draining = false;
      if (pending.size || dirty) wake(retryMs);
    }
  }

  function wake(delay = 0) {
    if (abort.signal.aborted || draining || (!pending.size && !dirty)) return;
    clearTimeout(timer);
    timer = setTimeout(() => { void drain(); }, delay);
    timer.unref?.();
  }

  async function beforeResume(id, signal) {
    await running.get(id);
    signal?.throwIfAborted();
    const row = pending.get(id);
    if (row?.archived === undefined) return null;
    if (target(id)?.key !== row.key) return null;
    if (row.archived === false) await run(id, true);
    signal?.throwIfAborted();
    const latest = pending.get(id);
    if (latest?.key !== row.key || latest.archived === undefined) return null;
    return latest.archived ? '此 Codex 会话已归档，请先恢复。' : 'Codex 原生会话尚未恢复，请稍后重试。';
  }

  function dispose() {
    abort.abort();
    clearTimeout(timer);
  }

  return { start, titleChanged, workspaceChanged, drain, beforeResume, wake, dispose };
}
