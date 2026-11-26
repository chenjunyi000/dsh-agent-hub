import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { MAX_IMAGES, MAX_IMAGE_BYTES, MAX_TOTAL_BYTES } from './images.js';

const require = createRequire(import.meta.url);
const MAX_DRAFTS = 12;
const MAX_STORE_BYTES = 64 * 1024 * 1024;
const MAX_METADATA_BYTES = 64 * 1024;
const MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const invalid = message => Object.assign(new Error(message), { code: 'AGENT_HUB_INVALID' });
const conflict = message => Object.assign(new Error(message), { code: 'AGENT_HUB_CONFLICT' });

function serialize(input) {
  const goal = typeof input?.goal === 'string' ? input.goal.trim() : '';
  if (!goal || goal.length > 20_000) throw invalid('Enter a goal of up to 20,000 characters.');
  const { images, ...metadata } = input;
  if (!Array.isArray(images) || !images.length || images.length > MAX_IMAGES) {
    throw invalid('Attach between one and four images.');
  }
  let total = 0;
  for (const image of images) {
    if (!MEDIA_TYPES.has(image?.mediaType) ||
      typeof image.data !== 'string' || !image.data.length || image.data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 ||
      (image.name !== undefined && (typeof image.name !== 'string' || image.name.length > 255))) {
      throw invalid('Each attachment must be an image of up to 5 MB.');
    }
    const bytes = Buffer.from(image.data, 'base64');
    if (!bytes.length || bytes.byteLength > MAX_IMAGE_BYTES || bytes.toString('base64') !== image.data) {
      throw invalid('An attachment contains invalid or oversized image data.');
    }
    total += bytes.byteLength;
    if (total > MAX_TOTAL_BYTES) throw invalid('The attachments must total no more than 12 MB.');
  }
  if (Buffer.byteLength(JSON.stringify(metadata)) > MAX_METADATA_BYTES) {
    throw invalid('The architect request metadata is too large.');
  }
  const payload = JSON.stringify({
    ...metadata,
    goal,
    images: images.map(({ mediaType, data, name }) => ({ mediaType, data, name })),
  });
  return { goal, payload, bytes: Buffer.byteLength(payload) };
}

export function createArchitectDrafts({ directory, now = Date.now }) {
  const filename = path.join(directory, 'architect-drafts.sqlite');
  const active = new Set();
  let connection;
  let closed = false;

  function db(create = false) {
    if (closed) throw conflict('The architect draft store is closed.');
    if (connection || (!create && !fs.existsSync(filename))) return connection;
    fs.mkdirSync(directory, { recursive: true });
    try {
      fs.closeSync(fs.openSync(filename, 'wx', 0o600));
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const { DatabaseSync } = require('node:sqlite');
    const next = new DatabaseSync(filename);
    try {
      next.exec(`PRAGMA busy_timeout=3000;
        PRAGMA secure_delete=ON;
        CREATE TABLE IF NOT EXISTS drafts (
          id TEXT PRIMARY KEY, goal TEXT NOT NULL, createdAt INTEGER NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending','dispatching')),
          payload TEXT, bytes INTEGER NOT NULL);
      `);
    } catch (error) {
      next.close();
      throw error;
    }
    connection = next;
    return connection;
  }

  function publicDraft({ id, goal, createdAt, status }) {
    return { id, goal, createdAt, status: status === 'dispatching' && !active.has(id) ? 'uncertain' : status };
  }

  function deleteDraft(id) {
    const removed = db()?.prepare('DELETE FROM drafts WHERE id=?').run(id);
    active.delete(id);
    return Boolean(removed?.changes);
  }

  return {
    stage(input) {
      const draft = { id: randomUUID(), createdAt: now(), status: 'pending', ...serialize(input) };
      const store = db(true);
      store.exec('BEGIN IMMEDIATE');
      try {
        const usage = store.prepare('SELECT count(*) AS count, coalesce(sum(bytes), 0) AS bytes FROM drafts').get();
        if (usage.count >= MAX_DRAFTS || usage.bytes + draft.bytes > MAX_STORE_BYTES) {
          throw conflict('The architect draft store is full. Remove a saved request first.');
        }
        store.prepare(`INSERT INTO drafts (id,goal,createdAt,status,payload,bytes)
          VALUES (?,?,?,?,?,?)`).run(draft.id, draft.goal, draft.createdAt, draft.status, draft.payload, draft.bytes);
        store.exec('COMMIT');
      } catch (error) {
        store.exec('ROLLBACK');
        throw error;
      }
      return publicDraft(draft);
    },
    list() {
      return db()?.prepare('SELECT id,goal,createdAt,status FROM drafts ORDER BY createdAt DESC,rowid DESC')
        .all().map(publicDraft) ?? [];
    },
    read(id) {
      const draft = db()?.prepare('SELECT id,goal,createdAt,status,payload FROM drafts WHERE id=?').get(id);
      return draft ? { ...publicDraft(draft), input: draft.payload === null ? null : JSON.parse(draft.payload) } : null;
    },
    claim(id) {
      const claimed = db()?.prepare(`UPDATE drafts SET status='dispatching',payload=NULL,bytes=0
        WHERE id=? AND status='pending'`).run(id);
      if (!claimed?.changes) throw conflict('This architect request has already been sent or is no longer available.');
      active.add(id);
    },
    markUncertain(id) {
      active.delete(id);
    },
    finish(id) {
      if (!active.has(id)) throw conflict('This architect request is not running.');
      return deleteDraft(id);
    },
    remove(id) {
      if (active.has(id)) throw conflict('This architect request is still running.');
      return deleteDraft(id);
    },
    close() {
      closed = true;
      connection?.close();
      connection = undefined;
      active.clear();
    },
  };
}
