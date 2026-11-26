import fs from 'node:fs';
import { open, lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { isUtf8 } from 'node:buffer';

const require = createRequire(import.meta.url);
const MIB = 1024 * 1024;
const FILE_LIMIT = 200;
const PATCH_LIMIT = 256 * 1024;
const TURN_LIMIT = 2 * MIB;
const SKIPPED = Symbol('unreadable');
const keyOf = (sessionId, turn) => JSON.stringify([sessionId, turn]);

function validTurn(sessionId, turn) {
  if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 256
    || !(typeof turn === 'string' && turn.trim() && turn.length <= 256 || Number.isSafeInteger(turn) && turn >= 0)) {
    throw new Error('Expected a session and turn identifier.');
  }
}

function relativePath(value) {
  if (typeof value !== 'string' || !value || value.length > 4096) throw new Error('Expected an exact relative file path.');
  const parts = value.replaceAll('\\', '/').split('/');
  if (parts.some((p) => !p || /[:\x00-\x1f]/.test(p) || /[ .]$/.test(p) || p.toLowerCase() === '.git'
    || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p))) throw new Error('Unsafe relative file path.');
  return parts.join('/');
}

function pathsOf(paths) {
  if (!Array.isArray(paths) || paths.length > FILE_LIMIT) throw new Error('Supply up to 200 exact relative file paths.');
  return [...new Set(paths.map(relativePath))];
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

let readers = 0;
async function snapshot(root, name, owner, deadline) {
  const remaining = deadline - Date.now();
  if (readers >= 8 || remaining <= 0) return SKIPPED;
  readers++;
  let timer;
  const read = readSnapshot(root, name, owner, deadline).finally(() => { readers--; });
  try {
    return await Promise.race([read, new Promise((resolve) => { timer = setTimeout(resolve, remaining, SKIPPED); })]);
  } finally { clearTimeout(timer); }
}

async function readSnapshot(root, name, owner, deadline) {
  let handle;
  try {
    const filename = path.join(root, name);
    let cursor = root;
    for (const part of name.split('/')) {
      cursor = path.join(cursor, part);
      if ((await lstat(cursor)).isSymbolicLink()) return SKIPPED;
    }
    if (path.relative(root, await realpath(filename)) !== path.normalize(name)) return SKIPPED;
    const initial = await lstat(filename, { bigint: true });
    if (!initial.isFile() || Date.now() >= deadline) return SKIPPED;
    handle = await open(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const stat = await handle.stat({ bigint: true });
    if (!sameFile(initial, stat)) return SKIPPED;
    const mode = stat.mode & 0o111n ? '100755' : '100644';
    if (stat.size > BigInt(MIB)) return { mode, hash: `large:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`, large: true };
    const size = Number(stat.size);
    if (owner.bytes + size > 32 * MIB) return SKIPPED;
    owner.bytes += size;
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      if (Date.now() > deadline) return SKIPPED;
      const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
      if (!bytesRead) return SKIPPED;
      offset += bytesRead;
    }
    if (!sameFile(stat, await handle.stat({ bigint: true })) || !sameFile(stat, await lstat(filename, { bigint: true }))
      || path.relative(root, await realpath(filename)) !== path.normalize(name)) return SKIPPED;
    return { mode, hash: createHash('sha256').update(bytes).digest('hex'), bytes };
  } catch (error) {
    return error.code === 'ENOENT' && !handle ? null : SKIPPED;
  } finally {
    await handle?.close();
  }
}

const equal = (a, b) => a?.hash === b?.hash && a?.mode === b?.mode;
const quoted = (s) => /[\s"\\]/.test(s) ? JSON.stringify(s) : s;

// Trim common ends before the bounded LCS so a small edit in a large file stays cheap.
function lineDiff(oldText, newText) {
  const lines = (text) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const a = lines(oldText), b = lines(newText);
  if (a.length + b.length > 30000) return null;
  let first = 0, endA = a.length, endB = b.length;
  while (first < endA && first < endB && a[first] === b[first]) first++;
  while (endA > first && endB > first && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const rows = endA - first, cols = endB - first, width = cols + 1;
  if ((rows + 1) * width > 4_000_000) return null;
  const dp = new Uint16Array((rows + 1) * width);
  for (let i = rows - 1; i >= 0; i--) {
    for (let j = cols - 1; j >= 0; j--) {
      const at = i * width + j;
      dp[at] = a[first + i] === b[first + j] ? dp[at + width + 1] + 1 : Math.max(dp[at + 1], dp[at + width]);
    }
  }
  const ops = a.slice(0, first).map((line) => [' ', line]);
  let i = 0, j = 0;
  while (i < rows || j < cols) {
    if (i < rows && j < cols && a[first + i] === b[first + j]) { ops.push([' ', a[first + i++]]); j++; }
    else if (i < rows && (j === cols || dp[(i + 1) * width + j] >= dp[i * width + j + 1])) ops.push(['-', a[first + i++]]);
    else ops.push(['+', b[first + j++]]);
  }
  return ops.concat(a.slice(endA).map((line) => [' ', line]));
}

function diff(name, before, after, oldPath) {
  const status = oldPath ? 'renamed' : !before ? 'added' : !after ? 'deleted' : 'modified';
  const file = { path: name, ...(oldPath ? { oldPath } : {}), status, additions: null, deletions: null, binary: false, truncated: false };
  const detail = { path: name, ...(oldPath ? { oldPath } : {}), patch: '', binary: false, truncated: false };
  if (before?.large || after?.large) {
    detail.truncated = file.truncated = true;
    detail.error = 'File exceeds the 1 MiB snapshot limit.';
    return { file, detail };
  }
  if ([before, after].some((v) => v && (v.bytes.includes(0) || !isUtf8(v.bytes)))) {
    detail.binary = file.binary = true;
    return { file, detail };
  }
  const ops = lineDiff(before?.bytes.toString() ?? '', after?.bytes.toString() ?? '');
  if (!ops) {
    detail.truncated = file.truncated = true;
    detail.error = 'Diff exceeds the comparison budget.';
    return { file, detail };
  }
  const a = quoted('a/' + (oldPath ?? name)), b = quoted('b/' + name);
  const output = [`diff --git ${a} ${b}\n`];
  if (!before) output.push(`new file mode ${after.mode}\n`);
  else if (!after) output.push(`deleted file mode ${before.mode}\n`);
  else if (before.mode !== after.mode) output.push(`old mode ${before.mode}\nnew mode ${after.mode}\n`);
  if (oldPath) output.push(`similarity index 100%\nrename from ${quoted(oldPath)}\nrename to ${quoted(name)}\n`);
  file.additions = 0; file.deletions = 0;
  const hunks = [];
  for (const [index, [op]] of ops.entries()) {
    if (op === ' ') continue;
    if (op === '+') file.additions++; else file.deletions++;
    const last = hunks.at(-1), start = Math.max(0, index - 3), end = Math.min(ops.length, index + 4);
    if (last && start <= last.end) last.end = end;
    else hunks.push({ start, end });
  }
  if (hunks.length) output.push(`--- ${before ? a : '/dev/null'}\n+++ ${after ? b : '/dev/null'}\n`);
  let at = 0, oldLine = 1, newLine = 1;
  for (const { start, end } of hunks) {
    oldLine += start - at; newLine += start - at;
    const body = ops.slice(start, end);
    const oldCount = body.filter(([op]) => op !== '+').length;
    const newCount = body.filter(([op]) => op !== '-').length;
    output.push(`@@ -${oldLine - (oldCount ? 0 : 1)},${oldCount} +${newLine - (newCount ? 0 : 1)},${newCount} @@\n`);
    for (const [op, line] of body) output.push(op, line, line.endsWith('\n') ? '' : '\n\\ No newline at end of file\n');
    oldLine += oldCount; newLine += newCount; at = end;
  }
  detail.patch = output.join('');
  return { file, detail };
}

function summarize(state) {
  const entries = [...state.changes].filter(([name, v]) => !state.omitted.has(name) && !equal(v.before, v.after));
  const deleted = new Map();
  for (const [name, v] of entries) {
    if (!v.after && !v.before.large) {
      const key = v.before.hash + v.before.mode;
      if (!deleted.has(key)) deleted.set(key, []);
      deleted.get(key).push(name);
    }
  }
  const renamed = new Set(), results = new Map();
  for (const [name, { before, after }] of entries) {
    if (!after) continue;
    const old = before ? undefined : deleted.get(after.hash + after.mode)?.shift();
    if (old) renamed.add(old);
    results.set(name, diff(name, before ?? (old ? state.changes.get(old).before : null), after, old));
  }
  for (const [name, { before, after }] of entries) if (!after && !renamed.has(name)) results.set(name, diff(name, before, null));
  return results;
}

function mergeEntry(items, file, detail) {
  file.truncated ||= detail.truncated;
  const prior = items.get(file.path);
  if (!prior) { items.set(file.path, { file, detail }); return; }
  for (const key of ['additions', 'deletions']) file[key] = prior.file[key] === null || file[key] === null ? null : file[key] + prior.file[key];
  if (file.status === 'modified' && ['added', 'renamed'].includes(prior.file.status)) {
    file.status = prior.file.status;
    if (prior.file.oldPath) detail.oldPath = file.oldPath = prior.file.oldPath;
  }
  const authors = new Map(prior.file.authors.map((author) => [author.sessionId, author]));
  for (const author of file.authors) authors.set(author.sessionId, { ...authors.get(author.sessionId), ...author });
  file.authors = [...authors.values()];
  detail.binary = file.binary = file.binary || prior.file.binary;
  detail.truncated = file.truncated = file.truncated || prior.detail.truncated;
  detail.error ??= prior.detail.error;
  detail.patch = [prior.detail.patch, detail.patch].filter(Boolean).join('\n');
  items.set(file.path, { file, detail });
}

export function createTurnChanges({ directory }) {
  const filename = path.join(directory, 'turn-changes.sqlite');
  let connection, closed = false, queue = Promise.resolve();
  const assertOpen = () => { if (closed) throw new Error('Turn change store is closed.'); };
  const turns = new Map(), leases = new Map();
  const serialize = (work) => {
    const result = queue.then(() => { assertOpen(); return work(); });
    queue = result.catch(() => {});
    return result;
  };
  function db(create = true) {
    assertOpen();
    if (!connection) {
      if (!create && !fs.existsSync(filename)) return null;
      fs.mkdirSync(directory, { recursive: true });
      const { DatabaseSync } = require('node:sqlite');
      connection = new DatabaseSync(filename);
      connection.exec(`PRAGMA busy_timeout=3000;
        CREATE TABLE IF NOT EXISTS captures(id TEXT PRIMARY KEY, owner TEXT NOT NULL, turn TEXT NOT NULL, summary TEXT, leaf INTEGER NOT NULL, visible INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS patches(id TEXT NOT NULL, path TEXT NOT NULL, detail TEXT NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY(id,path));
        CREATE TABLE IF NOT EXISTS sources(parent TEXT NOT NULL, source TEXT NOT NULL, PRIMARY KEY(parent,source));
        CREATE INDEX IF NOT EXISTS captures_owner ON captures(owner);`);
    }
    return connection;
  }
  function readSummary(sessionId, id) {
    const row = db(false)?.prepare('SELECT summary FROM captures WHERE owner=? AND id=?').get(sessionId, id);
    return JSON.parse(row?.summary ?? 'null');
  }
  function readDetail(sessionId, id, name) {
    const file = readSummary(sessionId, id)?.files.find((v) => v.path === name);
    if (!file) return null;
    return patchFor(id, file);
  }
  function patchFor(id, file) {
    const saved = db().prepare('SELECT detail FROM patches WHERE id=? AND path=?').get(id, file.path);
    return saved ? JSON.parse(saved.detail) : { path: file.path, patch: '', binary: file.binary, truncated: true, error: 'Saved diff was evicted.' };
  }
  const storageKey = (root, name) => process.platform === 'win32' ? path.join(root, name).toLowerCase() : path.join(root, name);
  function release(state, batch) {
    for (const name of batch.before.keys()) {
      const key = storageKey(state.root, name);
      const owners = leases.get(key);
      owners?.delete(batch);
      if (!owners?.size) leases.delete(key);
    }
    state.batches.delete(batch.id);
  }
  const fresh = (root) => ({ root, bytes: 0, count: 0, batches: new Map(), changes: new Map(), paths: new Set(), omitted: new Set(), partial: false, concurrent: false });
  async function begin({ sessionId, turn, cwd, paths }) {
    validTurn(sessionId, turn);
    const names = pathsOf(paths);
    if (!names.length || typeof cwd !== 'string' || !path.isAbsolute(cwd)) throw new Error('Supply a checkout and exact file paths.');
    const root = await realpath(cwd), key = keyOf(sessionId, turn);
    if (db(false)?.prepare('SELECT 1 FROM captures WHERE owner=? AND turn=?').get(sessionId, JSON.stringify(turn))) throw new Error('This turn is already settled.');
    const state = turns.get(key) ?? fresh(root);
    if (state.root !== root) throw new Error('The checkout changed within this turn.');
    turns.set(key, state);
    if (++state.count > 512 || new Set([...state.paths, ...names]).size > FILE_LIMIT) {
      state.partial = true;
      throw new Error('Turn file tracking limit reached.');
    }
    const batch = { id: randomUUID(), before: new Map(), state };
    const deadline = Date.now() + 500;
    for (const name of names) {
      state.paths.add(name);
      const key = storageKey(root, name);
      const owners = leases.get(key) ?? new Set();
      for (const prior of owners) {
        for (const [otherName] of prior.before) if (storageKey(prior.state.root, otherName) === key) prior.state.omitted.add(otherName);
        prior.state.concurrent = state.concurrent = true;
        state.omitted.add(name);
      }
      owners.add(batch); leases.set(key, owners);
      const image = Date.now() > deadline ? SKIPPED : await snapshot(root, name, state, deadline);
      assertOpen();
      batch.before.set(name, image);
      if (image === SKIPPED) state.partial = true;
    }
    if ([...batch.before.values()].includes(SKIPPED)) {
      release(state, batch);
      throw new Error('Could not safely capture every file baseline. Check the paths and retry before editing.');
    }
    state.batches.set(batch.id, batch);
    return batch.id;
  }
  async function complete({ sessionId, turn, captureId, paths }) {
    validTurn(sessionId, turn);
    const state = turns.get(keyOf(sessionId, turn)), batch = state?.batches.get(captureId);
    if (!batch) throw new Error('Unknown capture for this turn.');
    const names = pathsOf(paths);
    if (names.some((name) => !batch.before.has(name))) throw new Error('Completion includes a path outside this capture.');
    const deadline = Date.now() + 500;
    try {
      for (const name of names) {
        if (state.omitted.has(name)) continue;
        const before = batch.before.get(name), prior = state.changes.get(name);
        const after = Date.now() > deadline ? SKIPPED : await snapshot(state.root, name, state, deadline);
        assertOpen();
        if (after === SKIPPED || (prior && !equal(before, prior.after))) {
          state.partial = true; state.omitted.add(name);
          if (prior && !equal(before, prior.after)) state.concurrent = true;
        } else state.changes.set(name, { before: prior ? prior.before : before, after });
      }
    } finally { release(state, batch); }
  }
  function saveSnapshot(sessionId, turn, items, flags, sources, leaf, visible) {
    const store = db(), id = randomUUID(), files = [];
    let bytes = 0, truncated = flags.partial || flags.concurrent;
    const insert = store.prepare('INSERT INTO patches(id,path,detail,bytes) VALUES(?,?,?,?)');
    for (const [name, { file, detail }] of [...items].sort(([a], [b]) => a.localeCompare(b))) {
      if (files.length >= FILE_LIMIT) { truncated = true; break; }
      const size = Buffer.byteLength(detail.patch);
      if (size > PATCH_LIMIT || bytes + size > TURN_LIMIT) {
        detail.patch = '';
        detail.truncated = file.truncated = true;
        detail.error = 'Diff preview exceeded the size limit.';
      }
      bytes += Buffer.byteLength(detail.patch);
      truncated ||= detail.truncated;
      files.push(file);
      const serialized = JSON.stringify(detail);
      insert.run(id, name, serialized, Buffer.byteLength(serialized));
    }
    const count = (field) => files.reduce((sum, f) => sum + (f[field] ?? 0), 0);
    const summary = files.length || truncated ? {
      id, sessionId, turn, attributed: true, files, additions: count('additions'), deletions: count('deletions'),
      truncated, concurrent: flags.concurrent,
      ...(flags.concurrent ? { error: 'Overlapping changes or edits between captures were omitted.' }
        : truncated ? { error: 'Some changes or diff details could not be captured completely.' } : {}),
      ...(sources.length ? { teamSources: sources } : {}),
    } : null;
    store.prepare('INSERT INTO captures(id,owner,turn,summary,leaf,visible) VALUES(?,?,?,?,?,?)')
      .run(id, sessionId, JSON.stringify(turn), summary ? JSON.stringify(summary) : null, Number(leaf), Number(visible));
    return summary;
  }

  function retainPatches(store) {
    let retained = store.prepare('SELECT COALESCE(SUM(bytes),0) AS size FROM patches').get().size;
    while (retained > 128 * MIB) {
      const oldest = store.prepare('SELECT id FROM patches ORDER BY rowid LIMIT 1').get();
      retained -= store.prepare('SELECT SUM(bytes) AS size FROM patches WHERE id=?').get(oldest.id).size;
      store.prepare('DELETE FROM patches WHERE id=?').run(oldest.id);
    }
  }

  function finish({ sessionId, turn, workers = [] }) {
    validTurn(sessionId, turn);
    const key = keyOf(sessionId, turn), state = turns.get(key) ?? fresh(null);
    for (const batch of state.batches.values()) {
      state.partial = true;
      for (const name of batch.before.keys()) state.omitted.add(name);
      release(state, batch);
    }
    const items = summarize(state);
    for (const { file } of items.values()) file.authors = [{ sessionId }];
    // Untracked turns and confirmed no-op edits leave no database on disk.
    // A late worker that did persist edits can still be rolled up on a retry.
    const store = db(items.size > 0 || state.partial || state.concurrent);
    if (!store) { turns.delete(key); return null; }
    store.exec('BEGIN IMMEDIATE');
    try {
      const previous = store.prepare('SELECT summary FROM captures WHERE owner=? AND turn=? AND visible=1 ORDER BY rowid DESC LIMIT 1')
        .get(sessionId, JSON.stringify(turn));
      const prior = JSON.parse(previous?.summary ?? 'null');
      const additions = new Map();
      const sourceIds = [...(prior?.teamSources ?? [])];
      // Roll up individual immutable edit batches, never another roll-up's
      // cumulative totals. This also covers a grandchild that settles later.
      const candidates = store.prepare(`SELECT id,owner,summary FROM captures WHERE leaf=1 AND summary IS NOT NULL
        AND (owner=? OR id IN (SELECT source FROM sources WHERE parent=?)) AND owner<>?
        AND NOT EXISTS (SELECT 1 FROM sources WHERE parent=? AND source=captures.id) ORDER BY rowid LIMIT 201`);
      const seen = new Set();
      for (const worker of workers) {
        if (!worker || typeof worker.sessionId !== 'string' || worker.sessionId === sessionId || seen.has(worker.sessionId)
          || !['completed', 'failed', 'stopped'].includes(worker.status)) continue;
        seen.add(worker.sessionId);
        for (const child of candidates.all(worker.sessionId, worker.sessionId, sessionId, sessionId)) {
          if (sourceIds.length + additions.size >= FILE_LIMIT) { state.partial = true; break; }
          if (!additions.has(child.id)) additions.set(child.id, {
            ...child,
            ...(child.owner === worker.sessionId ? { author: {
              sessionId: child.owner,
              ...(typeof worker.name === 'string' ? { name: worker.name.slice(0, 256) } : {}),
              ...(typeof worker.workerId === 'string' ? { workerId: worker.workerId.slice(0, 256) } : {}),
            } } : {}),
          });
        }
      }
      if (previous && !additions.size) {
        store.exec('COMMIT');
        return prior;
      }
      let summary;
      if (!additions.size) {
        summary = saveSnapshot(sessionId, turn, items, state, [], true, true);
      } else {
        if (items.size) saveSnapshot(sessionId, turn, items, state, [], true, false);
        let patchBytes = 0;
        for (const value of items.values()) patchBytes += Buffer.byteLength(value.detail.patch);
        const include = (source, author) => {
          state.partial ||= source.truncated;
          state.concurrent ||= source.concurrent;
          for (const file of source.files) {
            if (!items.has(file.path) && items.size >= FILE_LIMIT) { state.partial = true; continue; }
            if (author) file.authors = file.authors.map((saved) => saved.sessionId === author.sessionId ? { ...saved, ...author } : saved);
            const detail = patchFor(source.id, file);
            const previousSize = Buffer.byteLength(items.get(file.path)?.detail.patch ?? '');
            const size = Buffer.byteLength(detail.patch) + (previousSize ? 1 : 0);
            if (patchBytes + size > TURN_LIMIT || previousSize + size > PATCH_LIMIT) {
              detail.patch = '';
              file.truncated = detail.truncated = true;
              detail.error = 'Team diff preview exceeded the size limit.';
            } else patchBytes += size;
            mergeEntry(items, file, detail);
          }
        };
        if (prior) include(prior);
        for (const child of additions.values()) {
          include(JSON.parse(child.summary), child.author);
          sourceIds.push(child.id);
          store.prepare('INSERT INTO sources(parent,source) VALUES(?,?)').run(sessionId, child.id);
        }
        summary = saveSnapshot(sessionId, turn, items, state, sourceIds, false, true);
      }
      if (summary?.files.length) retainPatches(store);
      store.exec('COMMIT');
      turns.delete(key);
      return summary;
    } catch (error) {
      store.exec('ROLLBACK');
      throw error;
    }
  }
  return {
    begin: (args) => serialize(() => begin(args)),
    complete: (args) => serialize(() => complete(args)),
    finish: (args) => serialize(() => finish(args)),
    list: ({ sessionId }) => serialize(() => db(false)?.prepare(`SELECT summary FROM captures WHERE rowid IN
      (SELECT MAX(rowid) FROM captures WHERE owner=? AND visible=1 GROUP BY turn)
      AND summary IS NOT NULL ORDER BY rowid DESC`).all(sessionId).map((r) => JSON.parse(r.summary)) ?? []),
    summary: ({ sessionId, id }) => serialize(() => readSummary(sessionId, id)),
    detail: ({ sessionId, id, path: name }) => serialize(() => readDetail(sessionId, id, name)),
    async close() {
      // Cordis disposes plugins synchronously. Release SQLite's file handle
      // before returning, including when earlier work is queued or awaiting I/O.
      closed = true;
      connection?.close();
      connection = null;
      turns.clear();
      leases.clear();
    },
  };
}
