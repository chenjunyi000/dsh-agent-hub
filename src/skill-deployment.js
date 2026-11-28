import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { constants, lstatSync, mkdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { syncSkillGitExclude } from './skill-git-exclude.js';

const MAX_FILES = 64;
const MAX_BYTES = 1024 * 1024;
const MAX_ENTRIES = 4096;
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const invalid = message => Object.assign(new Error(message), { code: 'AGENT_HUB_INVALID' });
const conflict = message => Object.assign(new Error(message), { code: 'AGENT_HUB_CONFLICT' });
const fileKey = file => process.platform === 'win32' ? file.toLowerCase() : file;
const activeDeployments = new Set();
const hashBytes = bytes => createHash('sha256').update(bytes).digest('hex');
const manifestOf = files => files.map(({ relative, bytes }) => [relative, hashBytes(bytes)]);

export function validateSkillDeploymentSegment(name) {
  return typeof name === 'string' && name.length > 0 && Buffer.byteLength(name) <= 255
    && !name.startsWith('.') && !/[\\/:*?"<>|\p{Cc}]|[ .]$/u.test(name)
    && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?:\s*\.|$)/iu.test(name);
}

function fingerprint(files) {
  const digest = createHash('sha256');
  const header = Buffer.alloc(9);
  const rows = files.map(({ relative, bytes }) => ({ name: Buffer.from(relative), bytes }))
    .sort((first, second) => Buffer.compare(first.name, second.name));
  for (const { name, bytes } of rows) {
    header.writeBigUInt64LE(BigInt(bytes.length), 1);
    digest.update(name).update(header).update(bytes);
  }
  return digest.digest('hex');
}

export function validSnapshot(snapshot) {
  if (!Array.isArray(snapshot?.files) || !snapshot.files.length || snapshot.files.length > MAX_FILES) return false;
  const keys = new Set();
  let length = 0;
  for (const { relative, bytes } of snapshot.files) {
    if (typeof relative !== 'string' || !relative.split('/').every(validateSkillDeploymentSegment) || !Buffer.isBuffer(bytes)) return false;
    const key = fileKey(relative);
    if (keys.has(key)) return false;
    keys.add(key);
    length += bytes.length;
  }
  for (const key of keys) {
    const parts = key.split('/');
    while (parts.length > 1) {
      parts.pop();
      if (keys.has(parts.join('/'))) return false;
    }
  }
  return length <= MAX_BYTES && snapshot.files.some(({ relative }) => relative === 'SKILL.md')
    && fingerprint(snapshot.files) === snapshot.digest;
}

function localAbsolute(file) {
  return typeof file === 'string' && path.isAbsolute(file) && !file.includes('\0')
    && (process.platform !== 'win32' || /^[a-z]:[/\\]/i.test(file));
}

function rootOf(target) {
  if (!localAbsolute(target?.root) || !localAbsolute(target.boundary ?? target.root)) return null;
  const root = path.resolve(target.root);
  const boundary = path.resolve(target.boundary ?? path.dirname(root));
  const relative = path.relative(boundary, root);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)
    || !validateSkillDeploymentSegment(path.basename(root))) return null;
  return root;
}

async function optionalStat(file) {
  try {
    return await fs.lstat(file, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function sameIdentity(first, second) {
  return first && second && first.dev === second.dev && first.ino === second.ino;
}

function sameVersion(first, second) {
  return sameIdentity(first, second) && first.size === second.size
    && first.mtimeNs === second.mtimeNs && first.ctimeNs === second.ctimeNs;
}

// Check every component, including components outside the configured skills root.
async function directoryChain(directory, create = false) {
  const anchor = path.parse(directory).root;
  let current = anchor;
  for (const part of path.relative(anchor, directory).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let stat = await optionalStat(current);
    if (!stat && create) {
      await fs.mkdir(current, { mode: 0o755 }).catch(error => {
        if (error.code !== 'EEXIST') throw error;
      });
      stat = await optionalStat(current);
    }
    if (!stat) return false;
    if (!stat.isDirectory() || path.relative(current, await fs.realpath(current)) !== '') {
      throw conflict('技能目录包含链接或指向其他位置。');
    }
  }
  return true;
}

async function readFile(file, expected) {
  const handle = await fs.open(file, READ_FLAGS);
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || !sameVersion(expected, opened)
      || path.relative(file, await fs.realpath(file)) !== '') return null;
    const buffer = Buffer.alloc(Number(opened.size) + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const latest = await optionalStat(file);
    if (length !== Number(opened.size) || latest?.nlink !== 1n || !sameVersion(opened, latest)
      || path.relative(file, await fs.realpath(file)) !== '') return null;
    return buffer.subarray(0, length);
  } finally {
    await handle.close();
  }
}

// Unlike source discovery, a target observation includes hidden and unknown
// entries so an update cannot replace a folder with untracked local additions.
async function observe(root, signal) {
  try {
    if (!await directoryChain(path.dirname(root))) return { kind: 'absent' };
    const original = await optionalStat(root);
    if (!original) return { kind: 'absent' };
    if (!await directoryChain(root)) return { kind: 'absent' };
    const files = [];
    const directories = [{ directory: root, prefix: '' }];
    let count = 0;
    let size = 0;
    while (directories.length) {
      signal?.throwIfAborted();
      const { directory, prefix } = directories.pop();
      if (!await directoryChain(directory)) return { kind: 'unavailable' };
      let hasEntries = false;
      for await (const entry of await fs.opendir(directory)) {
        signal?.throwIfAborted();
        hasEntries = true;
        if (++count > MAX_ENTRIES || !validateSkillDeploymentSegment(entry.name)) return { kind: 'different' };
        const file = path.join(directory, entry.name);
        const relative = prefix + entry.name;
        if (entry.isDirectory()) {
          directories.push({ directory: file, prefix: relative + '/' });
        } else if (entry.isFile()) {
          const stat = await optionalStat(file);
          if (!stat?.isFile() || stat.nlink !== 1n || stat.size > BigInt(MAX_BYTES - size)
            || files.length === MAX_FILES) return { kind: 'different' };
          const bytes = await readFile(file, stat);
          if (!bytes) return { kind: 'unavailable' };
          size += bytes.length;
          files.push({ relative, bytes });
        } else {
          return { kind: 'different' };
        }
      }
      if (!hasEntries && prefix) return { kind: 'different' };
    }
    const latest = await optionalStat(root);
    if (!sameVersion(original, latest)) return { kind: 'unavailable' };
    return files.length ? { kind: 'content', digest: fingerprint(files), files, identity: latest }
      : { kind: 'empty', identity: latest };
  } catch {
    signal?.throwIfAborted();
    return { kind: 'unavailable' };
  }
}

// Inventory kept entries, including dotfiles, links and empty folders. Links
// are listed without traversal and can never be selected for deletion.
async function deactivationPlan(root, recorded, signal) {
  let manifest = recorded.manifest ? JSON.parse(recorded.manifest) : null;
  if (!manifest) {
    const current = await observe(root, signal);
    if (current.digest === recorded.digest) manifest = manifestOf(current.files);
  }
  const hashes = new Map((manifest ?? []).map(([relative, hash]) => [fileKey(relative), hash]));
  const found = [];
  const identity = await optionalStat(root);
  if (identity && !await directoryChain(root)) throw conflict('技能目录无法读取。');
  let scanned = 0;
  let limited = false;
  const directories = identity ? [{ directory: root, prefix: '' }] : [];
  while (directories.length && !limited) {
    const { directory, prefix } = directories.pop();
    if (!await directoryChain(directory)) throw conflict('技能目录已变化，请刷新后重试。');
    let empty = true;
    for await (const entry of await fs.opendir(directory)) {
      signal?.throwIfAborted();
      empty = false;
      if (++scanned > MAX_ENTRIES) { limited = true; break; }
      const relative = prefix + entry.name;
      const file = path.join(directory, entry.name);
      const stat = await optionalStat(file);
      if (!stat) throw conflict('技能目录已变化，请刷新后重试。');
      if (stat.isDirectory()) {
        directories.push({ directory: file, prefix: relative + '/' });
        continue;
      }
      const wanted = hashes.get(fileKey(relative));
      const bytes = wanted && stat.isFile() && stat.nlink === 1n && stat.size <= BigInt(MAX_BYTES)
        ? await readFile(file, stat) : null;
      found.push({ relative, stat, remove: Boolean(bytes && hashBytes(bytes) === wanted) });
    }
    if (empty && prefix) found.push({ relative: prefix, stat: await optionalStat(directory), remove: false });
  }
  if (identity && !sameVersion(identity, await optionalStat(root))) throw conflict('技能目录已变化，请刷新后重试。');
  const rows = found.sort((a, b) => Buffer.compare(Buffer.from(a.relative), Buffer.from(b.relative)));
  const stamp = rows.map(({ relative, stat, remove }) => [relative, stat?.dev, stat?.ino, stat?.size, stat?.mtimeNs, stat?.ctimeNs, remove]
    .map(String).join('\0'));
  const remove = limited ? [] : rows.filter(row => row.remove);
  const kept = rows.filter(row => !row.remove).map(row => row.relative.replace(/\p{Cc}/gu, '\uFFFD'));
  return { manifest, identity, stamp, remove, kept, keepCount: limited ? null : kept.length, limited };
}

function deploymentStatus(baseline, current, snapshot) {
  if (current.kind === 'unavailable') return { status: 'unavailable' };
  if (baseline) {
    if (current.kind === 'absent' || current.kind === 'empty') {
      return { status: 'missing', ...(snapshot ? { action: 'restore' } : {}) };
    }
    if (current.digest !== baseline) return { status: 'drifted' };
    if (snapshot && baseline !== snapshot.digest) return { status: 'outdated', action: 'update' };
    return { status: 'active' };
  }
  if (current.kind !== 'absent') return { status: 'unmanaged' };
  return { status: 'off', ...(snapshot ? { action: 'deploy' } : {}) };
}

function sameContent(first, second) {
  return first.kind === second.kind && first.digest === second.digest
    && (first.kind === 'absent' || sameIdentity(first.identity, second.identity));
}

function fileExists(file) {
  try {
    lstatSync(file);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

/** PandaCode's file activation states, with a journal for the directory swap. */
export function createSkillDeployment({ directory }) {
  const filename = path.join(directory, 'skill-deployments.sqlite');
  const signingKey = randomBytes(32);

  function open(create = false) {
    if (!create && !fileExists(filename)) return null;
    if (create) mkdirSync(directory, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(filename, { readOnly: !create });
    try {
      db.exec('PRAGMA busy_timeout=3000');
      if (create) db.exec(`CREATE TABLE IF NOT EXISTS deployments (
          root TEXT PRIMARY KEY, digest TEXT, pending TEXT, manifest TEXT
        )`);
      if (create && !hasManifest(db)) {
        try { db.exec('ALTER TABLE deployments ADD COLUMN manifest TEXT'); }
        catch (error) { if (!hasManifest(db)) throw error; }
      }
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  function hasManifest(db) {
    return db.prepare("SELECT 1 FROM pragma_table_info('deployments') WHERE name = 'manifest'").get() !== undefined;
  }

  function saved(db, key) {
    if (!db) return null;
    const projection = hasManifest(db) ? 'manifest' : 'NULL AS manifest';
    return db.prepare(`SELECT digest, pending, ${projection} FROM deployments WHERE root = ?`).get(key) ?? null;
  }

  function signature(target, root, recorded, current, snapshot, action) {
    return createHmac('sha256', signingKey).update(JSON.stringify([
      target.id, fileKey(root), recorded?.digest, recorded?.pending, current.kind, current.digest, snapshot.digest, action,
    ])).digest('hex');
  }

  function updateRecord(db, key, expected, digest, pending, manifest = expected?.manifest ?? null) {
    const result = expected === null
      ? db.prepare('INSERT OR IGNORE INTO deployments (root, digest, pending, manifest) VALUES (?, ?, ?, ?)').run(key, digest, pending, manifest)
      : db.prepare('UPDATE deployments SET digest = ?, pending = ?, manifest = ? WHERE root = ? AND digest IS ? AND pending IS ?')
        .run(digest, pending, manifest, key, expected.digest, expected.pending);
    if (result.changes !== 1) throw conflict('另一项技能部署正在处理此目录。');
  }

  function scratchPaths(root, id) {
    const parent = path.dirname(root);
    return {
      staged: path.join(parent, `.agent-hub-skill-${id}-stage`),
      backup: path.join(parent, `.agent-hub-skill-${id}-backup`),
    };
  }

  async function interrupted(recorded, root, current, signal) {
    const pending = JSON.parse(recorded.pending);
    if (pending.action === 'deactivate') return null;
    if (!/^[a-f0-9-]{36}$/.test(pending.id) || !Number.isSafeInteger(pending.pid)) return null;
    if (pending.pid !== process.pid && processAlive(pending.pid)) return null;
    const { staged, backup } = scratchPaths(root, pending.id);
    const old = await observe(backup, signal);
    const previousMatches = state => state.kind === pending.oldKind && state.digest === pending.old;
    const paths = { staged, backup };
    if (current.digest === pending.next) {
      return { ...paths, pending, digest: pending.next, rollback: false };
    }
    if (current.kind === 'absent' && previousMatches(old) && old.kind !== 'absent') {
      return { ...paths, pending, digest: recorded.digest, rollback: true };
    }
    if (old.kind === 'absent' && previousMatches(current)) {
      return { ...paths, pending, digest: recorded.digest, rollback: false };
    }
    return null;
  }

  async function stopPlan(target, root, recorded, signal) {
    if (!recorded?.digest) return null;
    if (recorded.pending) {
      const pending = JSON.parse(recorded.pending);
      if (pending.action !== 'deactivate' || pending.pid !== process.pid && processAlive(pending.pid)) return null;
    }
    try {
      const plan = await deactivationPlan(root, recorded, signal);
      const token = createHmac('sha256', signingKey).update(JSON.stringify([
        'deactivate', target.id, fileKey(root), recorded.digest, recorded.pending, plan.stamp, plan.limited,
        String(plan.identity?.dev), String(plan.identity?.ino),
      ])).digest('hex');
      return { ...plan, token };
    } catch {
      signal?.throwIfAborted();
      return null;
    }
  }

  async function deactivate(db, { target, root, token, signal, assertCurrent }) {
    const key = fileKey(root);
    const recorded = saved(db, key);
    const plan = await stopPlan(target, root, recorded, signal);
    if (!plan || plan.token !== token) throw conflict('技能停用范围已变化，请刷新后重试。');
    const pending = JSON.stringify({ action: 'deactivate', id: randomUUID(), pid: process.pid,
      // Keep the original candidate paths so restart can prune emptied parents.
      candidates: [...new Set([...(recorded.pending ? JSON.parse(recorded.pending).candidates : []), ...plan.remove.map(row => row.relative)])],
    });
    const manifest = plan.manifest ? JSON.stringify(plan.manifest) : null;
    await assertCurrent?.();
    signal?.throwIfAborted();
    updateRecord(db, key, recorded, recorded.digest, pending, manifest);
    const claim = { digest: recorded.digest, pending, manifest };
    let removed = 0;
    for (const { relative, stat } of plan.remove) {
      signal?.throwIfAborted();
      const file = path.join(root, ...relative.split('/'));
      if (!await directoryChain(path.dirname(file)) || !sameIdentity(plan.identity, await optionalStat(root))
        || !sameVersion(stat, await optionalStat(file))) continue;
      await fs.unlink(file);
      removed++;
    }
    if (plan.identity && sameIdentity(plan.identity, await optionalStat(root))) {
      const parents = new Set([root]);
      for (const relative of JSON.parse(pending).candidates) {
        if (!relative.split('/').every(validateSkillDeploymentSegment)) continue;
        for (let parent = path.dirname(path.join(root, ...relative.split('/'))); parent !== root; parent = path.dirname(parent)) parents.add(parent);
      }
      for (const parent of [...parents].sort((a, b) => b.length - a.length)) {
        if (await directoryChain(parent)) await fs.rmdir(parent).catch(error => {
          if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
        });
      }
    }
    const remaining = await deactivationPlan(root, { digest: recorded.digest, manifest }, signal);
    const keepCount = remaining.keepCount === null ? null : remaining.keepCount + remaining.remove.length;
    const kept = [...remaining.kept, ...remaining.remove.map(row => row.relative)].sort();
    const gitExclude = keepCount === 0 ? await syncSkillGitExclude(target, 'remove') : undefined;
    updateRecord(db, key, claim, null, null, null);
    return { removed, kept, keptCount: keepCount, gitExclude };
  }

  async function examine(db, root, snapshot, signal) {
    const recorded = saved(db, fileKey(root));
    const current = await observe(root, signal);
    const interruptedWrite = recorded?.pending ? await interrupted(recorded, root, current, signal) : null;
    const plan = recorded?.pending && !interruptedWrite
      ? { status: 'unavailable' }
      : deploymentStatus(interruptedWrite ? interruptedWrite.digest : recorded?.digest, current, snapshot);
    return { recorded, current, interruptedWrite, plan };
  }

  async function inspect({ targets, snapshot, signal }) {
    if (snapshot && !validSnapshot(snapshot)) snapshot = null;
    const db = open();
    try {
      const rows = [];
      for (const target of targets) {
        signal?.throwIfAborted();
        const { id, harness, scope, location, connection } = target;
        const root = rootOf(target);
        const { recorded, current, plan } = root && !activeDeployments.has(fileKey(root))
          ? await examine(db, root, snapshot, signal) : { plan: { status: 'unavailable' } };
        const stop = root && await stopPlan(target, root, recorded, signal);
        rows.push({ id, harness, scope, location, ...(connection ? { connection } : {}), ...plan,
          ...(plan.action ? { token: signature(target, root, recorded, current, snapshot, plan.action) } : {}),
          ...(stop ? { deactivation: { token: stop.token, removeCount: stop.remove.length, keepCount: stop.keepCount } } : {}) });
      }
      return { targets: rows };
    } finally {
      db?.close();
    }
  }

  async function apply({ target, snapshot, token, action, signal, assertCurrent }) {
    if (action !== 'deactivate' && !validSnapshot(snapshot)) throw invalid('请选择可完整读取的技能来源。');
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) throw invalid('技能部署确认已失效。');
    const root = rootOf(target);
    if (!root) throw invalid('技能部署目录无效。');
    const key = fileKey(root);
    if (activeDeployments.has(key)) throw conflict('另一项技能部署正在处理此目录。');
    activeDeployments.add(key);
    let db;
    try {
      signal?.throwIfAborted();
      await assertCurrent?.();
      db = open(true);
      if (action === 'deactivate') return await deactivate(db, { target, root, token, signal, assertCurrent });
      let { recorded, current, interruptedWrite, plan } = await examine(db, root, snapshot, signal);
      if (!plan.action || token !== signature(target, root, recorded, current, snapshot, plan.action)) {
        throw conflict('技能来源或部署状态已变更，请刷新后重试。');
      }
      if (interruptedWrite) {
        const { pending, digest, staged, backup, rollback } = interruptedWrite;
        const recovery = JSON.stringify({ ...pending, pid: process.pid });
        signal?.throwIfAborted();
        await assertCurrent?.();
        updateRecord(db, key, recorded, recorded.digest, recovery);
        const claim = { digest: recorded.digest, pending: recovery, manifest: recorded.manifest };
        if (rollback) {
          const savedCopy = await observe(backup, signal);
          if (savedCopy.kind !== pending.oldKind || savedCopy.digest !== pending.old
            || !await directoryChain(path.dirname(root)) || await optionalStat(root)) {
            throw conflict('部署目录在恢复期间已变更。');
          }
          await fs.rename(backup, root);
        }
        await cleanOwned(staged, pending.next, pending.next === snapshot.digest ? snapshot.files : null);
        await cleanOwned(backup, pending.old);
        const manifest = digest === pending.next ? pending.manifest ?? null : recorded.manifest;
        updateRecord(db, key, claim, digest, null, manifest);
        recorded = saved(db, key);
        current = await observe(root, signal);
        plan = deploymentStatus(recorded?.digest, current, snapshot);
        if (plan.status === 'active') return { status: 'active', gitExclude: await syncSkillGitExclude(target, 'add') };
        if (!plan.action) throw conflict('技能部署状态已变更，请刷新后重试。');
      }
      const id = randomUUID();
      const parent = path.dirname(root);
      const { staged, backup } = scratchPaths(root, id);
      const manifest = JSON.stringify(manifestOf(snapshot.files));
      const pending = JSON.stringify({ id, pid: process.pid, next: snapshot.digest, old: current.digest, oldKind: current.kind, manifest });
      updateRecord(db, key, recorded, recorded?.digest ?? null, pending);
      const journal = { digest: recorded?.digest ?? null, pending, manifest: recorded?.manifest ?? null };
      let moved = false;
      let promoted = false;
      let stagedCreated = false;
      try {
        signal?.throwIfAborted();
        await assertCurrent?.();
        await directoryChain(parent, true);
        await fs.mkdir(staged, { mode: 0o700 });
        stagedCreated = true;
        for (const { relative, bytes } of snapshot.files) {
          signal?.throwIfAborted();
          const file = path.join(staged, ...relative.split('/'));
          await directoryChain(path.dirname(file), true);
          await fs.writeFile(file, bytes, { flag: 'wx', mode: 0o644 });
        }
        const latest = await observe(root, signal);
        if (!sameContent(latest, current)) throw conflict('部署目录已变更，请刷新后重试。');
        signal?.throwIfAborted();
        await assertCurrent?.();
        if (current.kind !== 'absent') {
          await fs.rename(root, backup);
          moved = true;
          const original = await observe(backup);
          if (!sameContent(original, current)) throw conflict('部署目录在写入期间已变更。');
        }
        await assertCurrent?.();
        if ((await observe(staged, signal)).digest !== snapshot.digest) throw conflict('暂存技能已改变，部署已停止。');
        if (!await directoryChain(parent) || await optionalStat(root)) throw conflict('部署目录在写入期间已变更。');
        await fs.rename(staged, root);
        promoted = true;
        if (moved) await cleanOwned(backup, current.digest);
        const gitExclude = await syncSkillGitExclude(target, 'add');
        updateRecord(db, key, journal, snapshot.digest, null, manifest);
        return { status: 'active', gitExclude };
      } catch (error) {
        if (!promoted && moved) {
          if (await directoryChain(parent) && !await optionalStat(root)) {
            await fs.rename(backup, root);
            moved = false;
          }
        }
        if (!promoted && !moved) updateRecord(db, key, journal, journal.digest, null);
        throw error;
      } finally {
        if (stagedCreated) await cleanOwned(staged, snapshot.digest, snapshot.files);
      }
    } finally {
      db?.close();
      activeDeployments.delete(key);
    }
  }

  function hasManagedSkill(name) {
    if ([...activeDeployments].some(root => fileKey(path.basename(root)) === fileKey(name))) return true;
    const db = open();
    if (!db) return false;
    try {
      for (const { root } of db.prepare('SELECT root FROM deployments WHERE digest IS NOT NULL OR pending IS NOT NULL').iterate()) {
        if (fileKey(path.basename(root)) === fileKey(name)) return true;
      }
      return false;
    } finally {
      db.close();
    }
  }

  return { inspect, apply, hasManagedSkill };
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

async function cleanOwned(directory, expectedDigest, stagedFiles) {
  try {
    const view = await observe(directory);
    if (view.kind === 'absent') return;
    if (view.kind === 'empty') {
      await fs.rmdir(directory);
      return;
    }
    const files = view.digest === expectedDigest && expectedDigest ? view.files : stagedFiles;
    if (files && await directoryChain(directory)) {
      const directories = new Set();
      for (const { relative, bytes } of files) {
        const file = path.join(directory, ...relative.split('/'));
        let parent = path.dirname(file);
        while (parent !== directory) {
          directories.add(parent);
          parent = path.dirname(parent);
        }
        if (!await directoryChain(path.dirname(file))) continue;
        const stat = await optionalStat(file);
        if (stat?.isFile() && stat.size === BigInt(bytes.length) && (await readFile(file, stat))?.equals(bytes)) {
          await fs.unlink(file);
        }
      }
      for (const folder of [...directories].sort((a, b) => b.length - a.length)) {
        if (await directoryChain(folder)) await fs.rmdir(folder).catch(() => {});
      }
      await fs.rmdir(directory).catch(() => {});
    }
  } catch { /* Preserve scratch data if it was changed or moved. */ }
}
