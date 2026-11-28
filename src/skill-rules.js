import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { syncSkillGitExclude } from './skill-git-exclude.js';

const MAX_MARKDOWN = 16 * 1024;
const MAX_FILE = 1024 * 1024;
const MARKER_CANDIDATE = /<!--\s*\/?\s*pandacode:rule\s*:/i;
const MARKER = /^<!-- (\/?)pandacode:rule:([a-z0-9-]+) -->$/;
const READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const conflict = () => Object.assign(new Error('规则或说明文件已变化，请重新预览。'), { code: 'AGENT_HUB_CONFLICT' });
const invalid = message => Object.assign(new Error(message), { code: 'AGENT_HUB_INVALID' });
const fileKey = file => process.platform === 'win32' ? file.toLowerCase() : file;
const identityOf = stat => stat ? [String(stat.dev), String(stat.ino)].join(':') : null;
const versionOf = stat => stat ? [identityOf(stat), stat.size, stat.mtimeNs, stat.ctimeNs].join(':') : null;

export function validateSkillRuleName(name) {
  return typeof name === 'string' && name.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name);
}

export function validateSkillRuleMarkdown(markdown) {
  return typeof markdown === 'string' && markdown.trim().length > 0 && Buffer.byteLength(markdown) <= MAX_MARKDOWN
    && !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]|\r(?!\n)/u.test(markdown)
    && !MARKER_CANDIDATE.test(markdown) && Buffer.from(markdown).toString() === markdown;
}

function targetFile(target) {
  const { harness, scope, base, relative } = target ?? {};
  const instruction = harness === 'codex' ? 'AGENTS.md' : harness === 'claude' ? 'CLAUDE.md' : null;
  if (!instruction || !['project', 'user'].includes(scope) || typeof base !== 'string' || /[\p{Cc}]/u.test(base)
    || !path.isAbsolute(base) || (process.platform === 'win32' && !/^[a-z]:[/\\]/i.test(base))) return null;
  if (relative !== instruction && !(scope === 'user' && relative === '.' + harness + '/' + instruction)) return null;
  return path.resolve(base, ...relative.split('/'));
}

function stat(file) {
  try { return fs.lstatSync(file, { bigint: true }); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

// Check the ancestry before touching either the instruction file or a scratch copy.
function directoryIdentity(directory, create = false) {
  const root = path.parse(directory).root;
  let current = root;
  const identity = [];
  for (const part of path.relative(root, directory).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let info = stat(current);
    if (!info && create) {
      try { fs.mkdirSync(current, { mode: 0o755 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      info = stat(current);
    }
    if (!info) return { complete: false, stamp: identity.join('/') };
    if (!info.isDirectory() || path.relative(current, fs.realpathSync(current)) !== '') throw conflict();
    identity.push(identityOf(info));
  }
  return { complete: true, stamp: identity.join('/') };
}

function matchesParent(parent, expected) {
  if (expected.complete) return parent.complete && parent.stamp === expected.stamp;
  return !expected.stamp || parent.stamp === expected.stamp || parent.stamp.startsWith(expected.stamp + '/');
}

function blockRanges(text) {
  const ranges = new Map();
  let open;
  for (const line of text.matchAll(/[^\n]*\n|[^\n]+$/g)) {
    const offset = line.index === 0 && line[0].startsWith('\uFEFF') ? 1 : 0;
    const content = line[0].slice(offset).replace(/\r?\n$/, '');
    if (!MARKER_CANDIDATE.test(content)) continue;
    const marker = MARKER.exec(content);
    if (!marker || !validateSkillRuleName(marker[2])) throw conflict();
    const [, closing, name] = marker;
    if (!closing) {
      if (open || ranges.has(name)) throw conflict();
      open = { name, start: line.index + offset };
    } else {
      if (open?.name !== name) throw conflict();
      const end = line.index + line[0].length;
      ranges.set(name, { start: open.start, end, digest: hash(text.slice(open.start, end)) });
      open = null;
    }
  }
  if (open) throw conflict();
  return ranges;
}

function observe(file, { links = 1n, parse = true } = {}) {
  const parent = directoryIdentity(path.dirname(file));
  const before = parent.complete ? stat(file) : null;
  if (!before) return { parent, version: null, digest: null, nlink: 0n, text: '', blocks: new Map() };
  if (!before.isFile() || before.nlink < 1n || before.nlink > links || before.size > BigInt(MAX_FILE)) throw conflict();
  const fd = fs.openSync(file, READ_FLAGS);
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    const version = versionOf(opened);
    if (version !== versionOf(before) || opened.nlink !== before.nlink || path.relative(file, fs.realpathSync(file)) !== '') throw conflict();
    const bytes = Buffer.alloc(Number(opened.size) + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = fs.readSync(fd, bytes, length, bytes.length - length, length);
      if (count === 0) break;
      length += count;
    }
    const after = stat(file);
    if (length !== Number(opened.size) || versionOf(after) !== version || after.nlink !== opened.nlink
      || directoryIdentity(path.dirname(file)).stamp !== parent.stamp) throw conflict();
    const data = bytes.subarray(0, length);
    const text = parse ? decoder.decode(data) : '';
    return { parent, version, digest: hash(data), identity: identityOf(opened), birthtime: String(opened.birthtimeNs),
      size: length, mtime: opened.mtimeNs, nlink: opened.nlink,
      mode: Number(opened.mode & 0o777n),
      text, blocks: parse ? blockRanges(text) : null };
  } finally {
    fs.closeSync(fd);
  }
}

function confirmCurrent(file, expected, recoveredLink = false) {
  const current = observe(file, { links: recoveredLink || expected.nlink === 0n ? 1n : expected.nlink });
  if (current.parent.stamp !== expected.parent.stamp || current.parent.complete !== expected.parent.complete
    || current.digest !== expected.digest) throw conflict();
  if (recoveredLink) {
    // Linking or unlinking the journal's scratch path can change ctime on the original inode.
    if (current.nlink !== 1n || current.identity !== expected.identity || current.mtime !== expected.mtime
      || current.mode !== expected.mode) throw conflict();
  } else if (current.version !== expected.version || current.nlink !== expected.nlink) {
    throw conflict();
  }
  return current;
}

function actionState(record, block, draft) {
  if (block && !record) return { status: 'unmanaged' };
  if (block && block.digest !== record.digest) return { status: 'drifted' };
  if (!block && record) return { status: 'missing', action: draft ? 'restore' : null };
  if (!block) return { status: 'off', action: draft ? 'deploy' : null };
  if (draft && record.source !== draft.source) return { status: 'outdated', action: 'update' };
  return { status: 'active' };
}

function draftOf(markdown) {
  if (markdown === undefined || markdown === null) return null;
  if (!validateSkillRuleMarkdown(markdown)) throw invalid('请输入有效 Markdown，大小不得超过 16 KiB。');
  const body = markdown.replace(/\r\n/g, '\n').replace(/^\n+|\n+$/g, '');
  return { body, source: hash(body), input: hash(markdown) };
}

function nextFile({ current, created, record, draft, name, action, recordFor }) {
  const { text, blocks } = current;
  const block = blocks.get(name);
  if (action === 'deactivate') {
    if (!block) return { text, record: null, remove: false };
    const before = text.slice(0, block.start);
    // Older records stored just the line ending. New records also bind it to
    // the exact bytes preceding it, so edits there cannot claim a manual newline.
    const [, eol = '', anchor] = /^(\r?\n)([a-f0-9]{64})?$/.exec(record.prefix) ?? [];
    const ownsSeparator = eol && before.endsWith(eol) && (!anchor || hash(before.slice(0, -eol.length)) === anchor);
    let removePrefix = 0;
    let prefixTransfer;
    if (ownsSeparator && block.end === text.length) removePrefix = eol.length;
    else if (ownsSeparator) {
      for (const [successor, range] of blocks) {
        if (range.start !== block.end) continue;
        const saved = recordFor(successor);
        if (saved?.digest === range.digest && saved.prefix === '') {
          prefixTransfer = { name: successor, digest: saved.digest, prefix: record.prefix };
        }
        break;
      }
    }
    const next = before.slice(0, before.length - removePrefix) + text.slice(block.end);
    return { text: next, record: null, remove: next === '' && created, prefixTransfer };
  }
  const eol = text.match(/\r?\n/)?.[0] ?? '\n';
  const body = draft.body.replaceAll('\n', eol);
  const managed = '<!-- pandacode:rule:' + name + ' -->' + eol + body + eol + '<!-- /pandacode:rule:' + name + ' -->' + eol;
  const separator = !block && text && text !== '\uFEFF' && !text.endsWith('\n') ? eol : '';
  const prefix = block ? record.prefix : separator ? separator + hash(text) : '';
  const next = block ? text.slice(0, block.start) + managed + text.slice(block.end) : text + separator + managed;
  return { text: next, record: { digest: hash(managed), source: draft.source, prefix }, remove: false };
}

function processAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

function scratch(file, id) {
  const directory = path.dirname(file);
  return {
    stage: path.join(directory, '.agent-hub-rule-' + id + '.tmp'),
    backup: path.join(directory, '.agent-hub-rule-' + id + '.bak'),
  };
}

function unlinkOwned(file, expected, expectedIdentity) {
  if (!expected || !expectedIdentity) return;
  const info = stat(file);
  if (!info?.isFile() || info.nlink > 2n || info.size > BigInt(MAX_FILE) || identityOf(info) !== expectedIdentity) return;
  const current = observe(file, { links: 2n, parse: false });
  if (current.digest === expected && current.identity === expectedIdentity) fs.unlinkSync(file);
}

function matchesStage(current, claim) {
  return current.identity === claim.identity && current.birthtime === claim.birthtime;
}

function cleanStage(file, journal, recovery) {
  const claim = journal.stage;
  if (!claim) {
    const identity = journal.git?.identity ?? (recovery?.linkedStage ? recovery.current.identity : null);
    if (identity) unlinkOwned(file, journal.to, identity);
    return;
  }
  const info = stat(file);
  if (!info?.isFile() || info.nlink > 2n || info.size > BigInt(claim.size)
    || !matchesStage({ identity: identityOf(info), birthtime: String(info.birthtimeNs) }, claim)) return;
  const current = observe(file, { links: 2n, parse: false });
  if (matchesStage(current, claim) && (current.digest === journal.to
    || (!claim.ready && current.nlink === 1n && current.size < claim.size))) fs.unlinkSync(file);
}

function checkPending(file, journal, ownAttempt = false) {
  const { id, pid, from, to, previousIdentity } = journal;
  if (!/^[a-f0-9-]{36}$/.test(id) || !Number.isSafeInteger(pid) || pid <= 0 || (!ownAttempt && processAlive(pid))) throw conflict();
  const { stage, backup } = scratch(file, id);
  const current = observe(file, { links: 2n });
  if (journal.parent && !matchesParent(current.parent, journal.parent)) throw conflict();
  if (journal.git && current.parent.stamp !== journal.git.parent) throw conflict();
  if (current.digest === to && (!journal.stage || matchesStage(current, journal.stage))
    && (journal.git?.operation !== 'add' || current.identity === journal.git.identity)) {
    if (current.nlink <= 1n) return { complete: true, current };
    const staged = observe(stage, { links: 2n, parse: false });
    if (staged.nlink === 2n && current.identity === staged.identity && staged.digest === to
      && (!journal.stage || matchesStage(staged, journal.stage))) {
      return { complete: true, current, linkedStage: true };
    }
  }
  if (current.digest === from && current.identity === (previousIdentity ?? undefined)) {
    if (current.nlink <= 1n) return { complete: false, current };
    const original = observe(backup, { links: 2n, parse: false });
    if (original.nlink === 2n && original.identity === previousIdentity && original.digest === from) {
      return { complete: false, current, linkedBackup: true };
    }
  }
  if (!current.digest && from) {
    const original = observe(backup);
    if (original.digest === from && original.identity === previousIdentity) return { complete: false, current: original, restore: true };
  }
  throw conflict();
}

/** Manage only explicit, marked PandaCode rule blocks in a scoped instruction file. */
export function createSkillRules({ directory }) {
  const filename = path.join(directory, 'skill-rules.sqlite');
  const signingKey = randomBytes(32);

  function open(write = false) {
    if (write) directoryIdentity(directory, true);
    const info = stat(filename);
    if (info ? !info.isFile() || info.nlink !== 1n : !write) {
      if (!info) return null;
      throw conflict();
    }
    const db = new DatabaseSync(filename, { readOnly: !write });
    try {
      if (!write) {
        db.exec('PRAGMA busy_timeout=3000;');
        if (!hasTable(db, 'rule_blocks')) {
          db.close();
          return null;
        }
      }
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  function hasTable(db, name) {
    return db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
  }

  async function writeStatement(db, sql) {
    // Git synchronization holds the write reservation across asynchronous I/O.
    // Wait asynchronously for it so another request cannot block its completion.
    const deadline = Date.now() + 8000;
    for (;;) {
      try { db.exec(sql); return; }
      catch (error) {
        if (error.errcode !== 5 || Date.now() >= deadline) throw error;
        await delay(25);
      }
    }
  }

  async function transaction(db, work) {
    await writeStatement(db, 'BEGIN IMMEDIATE');
    try {
      const result = await work();
      await writeStatement(db, 'COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function saved(db, key, name) {
    return db?.prepare('SELECT digest, source, prefix FROM rule_blocks WHERE file=? AND name=?').get(key, name) ?? null;
  }

  function updateFile(db, key, created, pending) {
    db.prepare('INSERT INTO rule_files VALUES (?,?,?) ON CONFLICT(file) DO UPDATE SET created=excluded.created, pending=excluded.pending')
      .run(key, Number(created), pending);
  }

  function finish(db, key, { name, created, record, git, prefixTransfer }) {
    if (record) {
      db.prepare('INSERT INTO rule_blocks VALUES (?,?,?,?,?) ON CONFLICT(file,name) '
        + 'DO UPDATE SET digest=excluded.digest, source=excluded.source, prefix=excluded.prefix')
        .run(key, name, record.digest, record.source, record.prefix);
    } else {
      db.prepare('DELETE FROM rule_blocks WHERE file=? AND name=?').run(key, name);
    }
    if (prefixTransfer) {
      db.prepare("UPDATE rule_blocks SET prefix=? WHERE file=? AND name=? AND digest=? AND prefix=''")
        .run(prefixTransfer.prefix, key, prefixTransfer.name, prefixTransfer.digest);
    }
    if (db.prepare('SELECT 1 FROM rule_blocks WHERE file=? LIMIT 1').get(key)) updateFile(db, key, created, null);
    else db.prepare('DELETE FROM rule_files WHERE file=?').run(key);
    if (git) {
      db.prepare('INSERT INTO rule_git_excludes VALUES (?,?) ON CONFLICT(file) DO UPDATE SET intent=excluded.intent')
        .run(key, JSON.stringify(git));
    }
  }

  function gitIntent(db, key) {
    const row = db.prepare('SELECT intent FROM rule_git_excludes WHERE file=?').get(key);
    return row ? JSON.parse(row.intent) : null;
  }

  function matchesIntent(current, intent) {
    return current.parent.complete && current.parent.stamp === intent.parent && current.digest === intent.digest
      && (intent.operation === 'remove' || current.identity === intent.identity);
  }

  function intentFile(key, intent) {
    if (typeof intent?.file !== 'string') throw conflict();
    const relative = path.basename(intent.file);
    const file = targetFile({ harness: relative === 'AGENTS.md' ? 'codex' : 'claude', scope: 'project',
      base: path.dirname(intent.file), relative });
    if (!file || fileKey(file) !== key) throw conflict();
    return file;
  }

  async function flushGitExclude(db, key) {
    try {
      return await transaction(db, async () => {
        const intent = gitIntent(db, key);
        if (!intent || db.prepare('SELECT pending FROM rule_files WHERE file=?').get(key)?.pending) return;
        const file = intentFile(key, intent);
        let current;
        try { current = observe(file, { parse: false }); }
        catch (error) { if (error.code !== 'AGENT_HUB_CONFLICT') throw error; }
        const status = current && matchesIntent(current, intent)
          ? await syncSkillGitExclude({ scope: 'project', kind: 'rule', boundary: path.dirname(file), root: file }, intent.operation)
          : 'unchanged';
        if (status !== 'unavailable') db.prepare('DELETE FROM rule_git_excludes WHERE file=?').run(key);
        return status;
      });
    } catch { return 'unavailable'; }
  }

  async function recoverGitExcludes() {
    const read = open();
    if (!read) return;
    let keys;
    try {
      if (!hasTable(read, 'rule_git_excludes')) return;
      keys = read.prepare(`SELECT file FROM rule_git_excludes
        UNION SELECT file FROM rule_files
          WHERE json_type(pending, '$.target') = 'object' OR json_type(pending, '$.git') = 'object'`).all();
    } finally { read.close(); }
    if (!keys.length) return;
    const db = open(true);
    try {
      for (const { file: key } of keys) {
        try {
          await transaction(db, () => {
            const row = db.prepare('SELECT * FROM rule_files WHERE file=?').get(key);
            const pending = row?.pending ? JSON.parse(row.pending) : null;
            if (!pending?.target && !pending?.git) return;
            const file = pending.target ? targetFile(pending.target) : intentFile(key, pending.git);
            if (!file || fileKey(file) !== key || (pending.target && !pending.parent)) throw conflict();
            settlePending(db, file, key, { row, pending, recovery: checkPending(file, pending) });
          });
        } catch { continue; } // A live or conflicting publisher still owns this journal.
        await flushGitExclude(db, key);
      }
    } finally { db.close(); }
  }

  function examine(db, file, name, draft) {
    const key = fileKey(file);
    const row = db?.prepare('SELECT * FROM rule_files WHERE file=?').get(key);
    const pending = row?.pending ? JSON.parse(row.pending) : null;
    const recovery = pending ? checkPending(file, pending) : null;
    const current = recovery?.current ?? observe(file);
    const effective = recovery?.complete;
    const recordFor = name => {
      if (effective && pending.name === name) return pending.record;
      const record = saved(db, key, name);
      const transfer = effective ? pending.prefixTransfer : null;
      if (transfer?.name === name && record?.digest === transfer.digest && record.prefix === '') {
        return { ...record, prefix: transfer.prefix };
      }
      return record;
    };
    const record = recordFor(name);
    const plan = actionState(record, current.blocks.get(name), draft);
    return { row, current, record, recordFor, pending, recovery, plan,
      created: Boolean(effective ? pending.created : row?.created) };
  }

  function signature({ target, file, name, draft, state, action }) {
    const { current, row, record, recovery } = state;
    return createHmac('sha256', signingKey).update(JSON.stringify([
      target.id, fileKey(file), name, draft?.input, action, current.version, current.digest, current.parent,
      Number(current.nlink), recovery?.restore, row, record,
    ])).digest('hex');
  }

  async function inspect({ name, markdown, targets, signal, assertCurrent }) {
    signal?.throwIfAborted();
    await assertCurrent?.();
    if (name != null && !validateSkillRuleName(name)) throw invalid('请输入有效的规则名称。');
    const draft = draftOf(markdown);
    const db = open();
    const rules = new Set();
    const rows = [];
    try {
      for (const target of targets) {
        signal?.throwIfAborted();
        const file = targetFile(target);
        const { id, harness, scope, location, connection } = target;
        const summary = { id, harness, scope, location, ...(connection ? { connection } : {}) };
        if (file && db) {
          for (const item of db.prepare('SELECT name FROM rule_blocks WHERE file=? ORDER BY name LIMIT 128').iterate(fileKey(file))) {
            rules.add(item.name);
          }
          const { pending } = db.prepare('SELECT pending FROM rule_files WHERE file=?').get(fileKey(file)) ?? {};
          if (pending) rules.add(JSON.parse(pending).name);
        }
        if (!name) continue;
        if (file) {
          try {
            const state = examine(db, file, name, draft);
            const { status, action } = state.plan;
            const token = action => signature({ target, file, name, draft, state, action });
            rows.push({ ...summary, status, ...(action ? { action, token: token(action) } : {}),
              ...(state.record && status !== 'drifted' ? { deactivation: { token: token('deactivate') } } : {}) });
            continue;
          } catch { signal?.throwIfAborted(); }
        }
        rows.push({ ...summary, status: 'unavailable' });
      }
    } finally {
      db?.close();
    }
    return { rules: [...rules].sort(), targets: rows };
  }

  function settlePending(db, file, key, state) {
    const { pending, recovery } = state;
    const { stage, backup } = scratch(file, pending.id);
    confirmCurrent(recovery.restore ? backup : file, recovery.current);
    if (recovery.restore) fs.linkSync(backup, file);
    cleanStage(stage, pending, recovery);
    unlinkOwned(backup, pending.from, pending.previousIdentity);
    const current = confirmCurrent(file, recovery.current, recovery.restore || recovery.linkedStage || recovery.linkedBackup);
    if (recovery.complete) finish(db, key, pending);
    else if (db.prepare('SELECT 1 FROM rule_blocks WHERE file=? LIMIT 1').get(key)) updateFile(db, key, state.row.created, null);
    else db.prepare('DELETE FROM rule_files WHERE file=?').run(key);
    return current;
  }

  async function apply({ name, markdown, target, token, action, signal, assertCurrent }) {
    if (!validateSkillRuleName(name)) throw invalid('请输入有效的规则名称。');
    const draft = draftOf(markdown);
    const file = targetFile(target);
    if (!file || typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) throw invalid('规则部署确认无效。');
    await assertCurrent?.();
    signal?.throwIfAborted();
    const key = fileKey(file);
    const db = open(true);
    let journal;
    try {
      const state = await transaction(db, async () => {
        await assertCurrent?.();
        signal?.throwIfAborted();
        db.exec('CREATE TABLE IF NOT EXISTS rule_files (file TEXT PRIMARY KEY, created INTEGER NOT NULL, pending TEXT);'
          + 'CREATE TABLE IF NOT EXISTS rule_blocks (file TEXT, name TEXT, digest TEXT, source TEXT, prefix TEXT, PRIMARY KEY(file, name));'
          + 'CREATE TABLE IF NOT EXISTS rule_git_excludes (file TEXT PRIMARY KEY, intent TEXT NOT NULL);');
        const state = examine(db, file, name, draft);
        const eligible = action === 'deactivate' ? state.record && state.plan.status !== 'drifted' : action && state.plan.action === action;
        if (!eligible || token !== signature({ target, file, name, draft, state, action })) throw conflict();
        const current = state.pending ? settlePending(db, file, key, state) : confirmCurrent(file, state.current);
        const created = state.created || !current.digest;
        const next = nextFile({ current, created, record: state.record, draft, name, action, recordFor: state.recordFor });
        if (Buffer.byteLength(next.text) > MAX_FILE) throw invalid('说明文件已达到规则部署大小上限。');
        const to = next.remove ? null : next.text === current.text ? current.digest : hash(next.text);
        journal = { id: randomUUID(), pid: process.pid, name, created, from: current.digest,
          previousIdentity: current.identity, to, record: next.record, prefixTransfer: next.prefixTransfer,
          target: { harness: target.harness, scope: target.scope, base: target.base, relative: target.relative },
          parent: current.parent };
        if (target.scope === 'project' && current.parent.complete && to !== current.digest) {
          const prior = gitIntent(db, key);
          // A later managed edit replaces the inode. Advance the unfinished add
          // only when this edit started from the file that owned the intent.
          const operation = !to ? 'remove' : !current.digest || (prior?.operation === 'add' && matchesIntent(current, prior))
            ? 'add' : null;
          if (operation) journal.git = { file, parent: current.parent.stamp, operation, digest: to };
        }
        updateFile(db, key, state.created, JSON.stringify(journal));
        return { current, next };
      });
      const { current, next } = state;
      signal?.throwIfAborted();
      const change = journal.from !== journal.to;
      if (change) {
        await publish(file, current, journal, next.text, () => {
          return transaction(db, () => db.prepare('UPDATE rule_files SET pending=? WHERE file=?').run(JSON.stringify(journal), key));
        });
        unlinkOwned(scratch(file, journal.id).backup, journal.from, journal.previousIdentity);
      }
      await transaction(db, () => finish(db, key, journal));
      const gitExclude = target.scope === 'project' ? await flushGitExclude(db, key) : undefined;
      return { status: action === 'deactivate' ? 'off' : 'active',
        fileCreated: change && !journal.from, fileRemoved: change && !journal.to, ...(gitExclude ? { gitExclude } : {}) };
    } catch (error) {
      if (journal) {
        // Recover an interrupted publication without discarding a file changed by another writer.
        try {
          await transaction(db, () => {
            const row = db.prepare('SELECT * FROM rule_files WHERE file=?').get(key);
            if (!row?.pending || JSON.parse(row.pending).id !== journal.id) return;
            const recovery = checkPending(file, journal, true);
            settlePending(db, file, key, { row, pending: journal, recovery });
          });
        } catch { /* Keep the ownership journal and any original bytes for the next recovery. */ }
      }
      throw error;
    } finally {
      db.close();
    }
  }

  return { inspect, apply, recoverGitExcludes };
}

async function publish(file, current, journal, text, saveJournal) {
  const { stage, backup } = scratch(file, journal.id);
  const parentPath = path.dirname(file);
  const parent = directoryIdentity(parentPath, true);
  if (!matchesParent(parent, current.parent)) throw conflict();
  if (journal.to) {
    const handle = fs.openSync(stage, 'wx', current.mode ?? 0o644);
    try {
      const info = fs.fstatSync(handle, { bigint: true });
      journal.stage = { identity: identityOf(info), birthtime: String(info.birthtimeNs), size: Buffer.byteLength(text) };
      journal.parent = parent;
      if (journal.git?.operation === 'add') journal.git.identity = journal.stage.identity;
      await saveJournal();
      fs.writeFileSync(handle, text);
      fs.fsyncSync(handle);
      const staged = observe(stage, { parse: false });
      if (!matchesStage(staged, journal.stage) || staged.digest !== journal.to) throw conflict();
      journal.stage.ready = true;
      await saveJournal();
    }
    finally { fs.closeSync(handle); }
  }
  const latest = observe(file);
  if (latest.parent.stamp !== parent.stamp || latest.version !== current.version || latest.digest !== current.digest) throw conflict();
  if (current.digest) {
    if (stat(backup)) throw conflict();
    fs.renameSync(file, backup);
    const original = observe(backup, { parse: false });
    if (original.digest !== current.digest || original.identity !== current.identity) {
      // An editor changed the file between the final stat and the move. Restore the file without overwriting a replacement.
      if (directoryIdentity(parentPath).stamp === parent.stamp && !stat(file)) {
        fs.linkSync(backup, file);
        fs.unlinkSync(backup);
      }
      throw conflict();
    }
  }
  if (directoryIdentity(parentPath).stamp !== parent.stamp) throw conflict();
  if (journal.to) {
    const staged = observe(stage, { parse: false });
    if (!matchesStage(staged, journal.stage) || staged.digest !== journal.to) throw conflict();
    fs.linkSync(stage, file);
    const linked = observe(file, { links: 2n, parse: false });
    if (!matchesStage(linked, journal.stage) || linked.digest !== journal.to) throw conflict();
    cleanStage(stage, journal);
  } else if (stat(file)) {
    throw conflict();
  }
}
