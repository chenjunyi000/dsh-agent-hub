import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { validSnapshot, validateSkillDeploymentSegment } from './skill-deployment.js';

const MAX_SKILLS = 128;
const opaqueId = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const skillId = name => createHash('sha256').update(JSON.stringify(['skill-library', name])).digest('hex');
const validName = name => validateSkillDeploymentSegment(name) && Buffer.byteLength(name) <= 160;
const conflict = () => Object.assign(new Error('技能来源或库中版本已变化，请重新预览。'), { code: 'AGENT_HUB_CONFLICT' });
const metadata = ({ name, id, fileCount, savedAt }) => ({ name, id, fileCount, savedAt });

/** Store the explicitly saved version separately from working copies and destinations. */
export function createSkillLibrary({ directory }) {
  const filename = path.join(directory, 'skill-library.sqlite');
  const signingKey = randomBytes(32);

  function open(write = false) {
    try {
      const stat = lstatSync(filename);
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('技能库数据库不是普通文件。');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (!write) return null;
      mkdirSync(directory, { recursive: true, mode: 0o700 });
    }
    const db = new DatabaseSync(filename, { readOnly: !write });
    try {
      db.exec('PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON;');
      if (write) db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS skills (
          name TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, digest TEXT NOT NULL,
          revision TEXT NOT NULL, fileCount INTEGER NOT NULL, savedAt INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS files (
          skillId TEXT NOT NULL REFERENCES skills(id), relative TEXT NOT NULL, bytes BLOB NOT NULL,
          PRIMARY KEY (skillId, relative)
        );
        COMMIT;
      `);
      // A concurrent first writer may have created the file but not the tables yet.
      if (!write && !db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'skills'").get()) {
        db.close();
        return null;
      }
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  function read(name) {
    const db = open();
    if (!db) return null;
    try {
      db.exec('BEGIN');
      const row = db.prepare('SELECT * FROM skills WHERE name = ?').get(name);
      if (!row) return null;
      const files = db.prepare('SELECT relative, bytes FROM files WHERE skillId = ? ORDER BY relative').all(row.id)
        .map(({ relative, bytes }) => ({ relative, bytes: Buffer.from(bytes) }));
      const snapshot = { digest: row.digest, files };
      if (files.length !== row.fileCount || !validSnapshot(snapshot)) throw new Error('无法读取完整的技能库副本。');
      return { ...metadata(row), snapshot };
    } finally {
      db.close();
    }
  }

  function list() {
    const db = open();
    if (!db) return [];
    try {
      return db.prepare('SELECT name, id, fileCount, savedAt FROM skills ORDER BY name').all().map(metadata);
    } finally {
      db.close();
    }
  }

  function signature(name, source, digest, revision) {
    return createHmac('sha256', signingKey).update(JSON.stringify([name, source, digest, revision])).digest('hex');
  }

  function removalSignature(name, { digest, revision }) {
    return createHmac('sha256', signingKey).update(JSON.stringify(['remove', name, digest, revision])).digest('hex');
  }

  function current(db, name) {
    return db?.prepare('SELECT digest, revision FROM skills WHERE name = ?').get(name) ?? null;
  }

  function preview({ name, source, snapshot }) {
    if (!validName(name) || !opaqueId(source) || !validSnapshot(snapshot)) return null;
    const db = open();
    try {
      const previous = current(db, name);
      if (previous?.digest === snapshot.digest) return null;
      return { token: signature(name, source, snapshot.digest, previous?.revision), fileCount: snapshot.files.length };
    } finally {
      db?.close();
    }
  }

  function save({ name, source, snapshot, token }) {
    if (!opaqueId(token) || preview({ name, source, snapshot })?.token !== token) throw conflict();
    const db = open(true);
    try {
      db.exec('BEGIN IMMEDIATE');
      const previous = current(db, name);
      if (previous?.digest === snapshot.digest || token !== signature(name, source, snapshot.digest, previous?.revision)) {
        throw conflict();
      }
      if (!previous && db.prepare('SELECT count(*) AS count FROM skills').get().count >= MAX_SKILLS) {
        throw Object.assign(new Error('本机技能库已达到可保存的技能数量上限。'), { code: 'AGENT_HUB_INVALID' });
      }
      const id = skillId(name);
      const fileCount = snapshot.files.length;
      const savedAt = Date.now();
      db.prepare(`INSERT INTO skills VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET digest=excluded.digest, revision=excluded.revision,
        fileCount=excluded.fileCount, savedAt=excluded.savedAt`).run(name, id, snapshot.digest, randomUUID(), fileCount, savedAt);
      if (previous) db.prepare('DELETE FROM files WHERE skillId = ?').run(id);
      const insert = db.prepare('INSERT INTO files VALUES (?, ?, ?)');
      for (const { relative, bytes } of snapshot.files) insert.run(id, relative, bytes);
      db.exec('COMMIT');
      return { id, name, fileCount, savedAt, snapshot };
    } finally {
      db.close();
    }
  }

  function previewRemoval({ name }) {
    if (!validName(name)) return null;
    const db = open();
    try {
      const row = current(db, name);
      return row ? { token: removalSignature(name, row) } : null;
    } finally {
      db?.close();
    }
  }

  function remove({ name, token }) {
    if (!opaqueId(token) || previewRemoval({ name })?.token !== token) throw conflict();
    const db = open(true);
    try {
      db.exec('BEGIN IMMEDIATE');
      const row = current(db, name);
      if (!row || removalSignature(name, row) !== token) throw conflict();
      db.prepare('DELETE FROM files WHERE skillId = ?').run(skillId(name));
      const deleted = db.prepare('DELETE FROM skills WHERE name = ? AND revision = ?').run(name, row.revision);
      if (deleted.changes !== 1) throw conflict();
      db.exec('COMMIT');
      return true;
    } finally {
      db.close();
    }
  }

  return { list, get: name => validName(name) ? read(name) : null, preview, save, previewRemoval, remove };
}
