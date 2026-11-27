import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { childEnvValue } from './child-env.js';
import { homeDirectory } from './launch.js';

const CREDENTIAL_LIMIT = 256 * 1024;
const KEY_LIMIT = 16 * 1024;
const FILE_TIMEOUT_MS = 2000;
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const GO = 'opencode-go';
const ZEN = 'opencode';

function unreadable() {
  return Object.assign(new Error('OpenCode’s account credential could not be identified safely.'), {
    code: 'OPENCODE_USAGE_AUTH_UNAVAILABLE',
  });
}

function keyOf(value) {
  const key = typeof value === 'string' ? value.trim() : '';
  return key.length <= KEY_LIMIT && /^[\x21-\x7e]+$/.test(key) ? key : null;
}

function authObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw unreadable();
  for (const id of [GO, ZEN]) {
    const credential = value[id];
    if (credential == null) continue;
    if (typeof credential.type !== 'string' || (credential.key != null && typeof credential.key !== 'string')) {
      throw unreadable();
    }
  }
  return value;
}

function sameFile(left, right) {
  return right?.isFile() && left.dev === right.dev && left.ino === right.ino;
}

async function regularFile(filename) {
  const info = await lstat(filename).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (info && !info.isFile()) throw unreadable();
  return info;
}

async function readAuthFile(filename, signal) {
  const expected = await regularFile(filename);
  if (!expected) return null;
  if (expected.size > CREDENTIAL_LIMIT) throw unreadable();
  signal.throwIfAborted();
  const file = await open(filename, READ_FLAGS);
  const bytes = Buffer.alloc(CREDENTIAL_LIMIT + 1);
  try {
    if (!sameFile(expected, await file.stat()) || !sameFile(expected, await regularFile(filename))) throw unreadable();
    let length = 0;
    while (length < bytes.length) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > CREDENTIAL_LIMIT) throw unreadable();
    signal.throwIfAborted();
    return authObject(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length))));
  } finally {
    bytes.fill(0);
    await file.close();
  }
}

async function readCredentialDatabase(filename, signal) {
  const expected = await regularFile(filename);
  if (!expected) return null;
  signal.throwIfAborted();
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    if (!sameFile(expected, await regularFile(filename))) throw unreadable();
    signal.throwIfAborted();
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=500;');
    const table = db.prepare('SELECT type FROM pragma_table_list WHERE schema = ? AND name = ?').get('main', 'credential');
    if (!table) return null;
    if (table.type !== 'table') throw unreadable();
    const active = db.prepare(`
      SELECT time_updated AS updated,
        CASE WHEN length(CAST(value AS BLOB)) <= ? THEN value END AS value
      FROM credential
      WHERE active = 1 AND integration_id = ?
      ORDER BY time_updated DESC
      LIMIT 2
    `);
    const auth = {};
    for (const id of [GO, ZEN]) {
      const [latest, other] = active.all(CREDENTIAL_LIMIT, id);
      if (!latest) continue;
      if (typeof latest.value !== 'string' || (other && latest.updated === other.updated)) {
        auth[id] = { type: 'invalid' };
        continue;
      }
      let entry;
      try { entry = JSON.parse(latest.value); }
      catch { entry = null; }
      auth[id] = {
        type: entry?.type === 'key' ? 'api' : entry?.type ?? 'invalid',
        key: typeof entry?.key === 'string' ? entry.key : undefined,
      };
    }
    return auth;
  } finally {
    db.close();
  }
}

async function loadAuth(folder) {
  const controller = new AbortController();
  const { signal } = controller;
  let timer;
  try {
    return await Promise.race([
      (async () => {
        const saved = await readAuthFile(path.join(folder, 'auth.json'), signal);
        return saved ?? readCredentialDatabase(path.join(folder, 'opencode.db'), signal);
      })(),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(unreadable());
        }, FILE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Resolve a Go quota credential for the server-side fixed OpenCode usage endpoint. */
export async function resolveOpenCodeUsageKey({ env = process.env, savedKey } = {}) {
  try {
    const content = childEnvValue(env, 'OPENCODE_AUTH_CONTENT');
    let auth = null;
    if (typeof content === 'string' && content.length > 0) {
      if (Buffer.byteLength(content) > CREDENTIAL_LIMIT) throw unreadable();
      let parsed;
      try { parsed = JSON.parse(content); }
      catch { /* OpenCode falls back to auth.json for malformed JSON. */ }
      if (parsed !== undefined) auth = authObject(parsed);
    }
    if (!auth) {
      const configured = childEnvValue(env, 'XDG_DATA_HOME');
      const home = homeDirectory({ env });
      const base = typeof configured === 'string' && path.isAbsolute(configured)
        ? configured
        : home && path.isAbsolute(home) ? path.join(home, '.local', 'share') : null;
      if (base) auth = await loadAuth(path.join(base, 'opencode'));
    }
    const go = auth?.[GO];
    const zen = auth?.[ZEN];
    const dedicatedEnv = childEnvValue(env, 'OPENCODE_API_KEY');
    const dedicated = [savedKey, dedicatedEnv].filter(value => typeof value === 'string' && value.trim());
    const selected = go ?? zen;
    if (selected) {
      const key = selected.type === 'api' ? keyOf(selected.key) : null;
      if (!key || (go == null && dedicated.some(value => keyOf(value) !== key))) throw unreadable();
      return key;
    }
    return keyOf(dedicated[0]);
  } catch {
    throw unreadable();
  }
}
