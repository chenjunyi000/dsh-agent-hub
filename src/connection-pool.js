import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { childEnvValue, mergeChildEnv } from './child-env.js';
import { ACCOUNT_ENV, defaultHome, MAX_HOLD, NEAR_PERCENT, POOLED_PROVIDERS, UNKNOWN_RESET_HOLD } from './accounts.js';

const TOKEN = { claude: 'CLAUDE_CODE_OAUTH_TOKEN', codex: 'CODEX_API_KEY' };
const MAX_SCAN = 50_000;
const keyOf = (provider, id) => `${provider}/${id}`;
const regular = (file) => fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() === true;
const directories = (dir) => {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
};
const identityPath = (dir) => {
  let real;
  try { real = fs.realpathSync.native(dir); } catch { real = path.resolve(dir); }
  return process.platform === 'win32' ? real.toLowerCase() : real;
};

function locate(provider, home, id) {
  const root = path.join(home, provider === 'claude' ? 'projects' : 'sessions');
  if (!fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return null;
  const stack = [{ dir: root, depth: 0 }];
  let scanned = 0;
  while (stack.length) {
    const { dir, depth } = stack.pop();
    const entries = directories(dir).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (++scanned > MAX_SCAN) return null;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory() && depth < (provider === 'claude' ? 1 : 6)) {
        stack.push({ dir: file, depth: depth + 1 });
      } else if (entry.isFile() && (provider === 'claude' ? depth === 1 && entry.name === `${id}.jsonl`
        : entry.name.startsWith('rollout-') && entry.name.endsWith(`-${id}.jsonl`))) {
        return file;
      }
    }
  }
  return null;
}

function ensurePrivatePath(root, relative) {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  let dir = fs.realpathSync.native(root);
  for (const part of relative.split(path.sep).filter(Boolean)) {
    if (part === '..') throw new Error('Invalid transcript path');
    dir = path.join(dir, part);
    try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    if (!fs.lstatSync(dir).isDirectory()) throw new Error('Transcript path is not a directory');
  }
  return dir;
}

function copyPrivate(source, target) {
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    fs.copyFileSync(source, temp, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(temp, 0o600);
    fs.renameSync(temp, target);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

/** Carry the native transcript, leaving login and configuration files in place. */
export function carryConnectionSession(provider, from, to, id) {
  if (!POOLED_PROVIDERS.includes(provider) || typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) return false;
  try {
    if (identityPath(from) === identityPath(to)) return true;
    const source = locate(provider, from, id);
    if (!source) return false;
    const relative = path.relative(from, source);
    const parent = ensurePrivatePath(to, path.dirname(relative));
    copyPrivate(source, path.join(parent, path.basename(relative)));
    if (provider === 'claude') {
      const queue = [{ dir: path.join(path.dirname(source), id), relative: path.join(path.dirname(relative), id), depth: 0 }];
      let count = 0;
      while (queue.length && count < MAX_SCAN) {
        const item = queue.pop();
        if (item.depth > 8 || !fs.lstatSync(item.dir, { throwIfNoEntry: false })?.isDirectory()) continue;
        try {
          const target = ensurePrivatePath(to, item.relative);
          for (const entry of directories(item.dir)) {
            if (++count > MAX_SCAN) break;
            const child = path.join(item.dir, entry.name);
            if (entry.isDirectory()) queue.push({ dir: child, relative: path.join(item.relative, entry.name), depth: item.depth + 1 });
            else if (entry.isFile()) copyPrivate(child, path.join(target, entry.name));
          }
        } catch {
          // The main transcript can resume without its optional sidecars.
        }
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function createConnectionPool({ connections, environmentFor, now = Date.now, carry = carryConnectionSession }) {
  const near = new Map();
  const active = new Map();
  const enabled = (provider) => POOLED_PROVIDERS.includes(provider) && connections.list().pools?.includes(provider) === true;
  function cutoff(reset) {
    const at = now();
    return Math.min(at + MAX_HOLD, Number.isFinite(reset) && reset > at ? reset : at + UNKNOWN_RESET_HOLD);
  }
  const home = (provider, connection) => connection?.configDir
    || childEnvValue(connection?.env, ACCOUNT_ENV[provider])
    || defaultHome(provider, mergeChildEnv(process.platform, process.env, environmentFor?.(provider)));
  function signedIn(provider, dir, token) {
    if (token) return true;
    try {
      if (provider === 'codex') return regular(path.join(dir, 'auth.json'));
      if (regular(path.join(dir, '.credentials.json'))) return true;
      const config = path.join(dir, '.claude.json');
      if (!regular(config)) return false;
      const file = fs.openSync(config, 'r');
      try {
        const chunk = Buffer.alloc(64 * 1024);
        let tail = '';
        for (let i = 0; i < 256; i += 1) {
          const bytes = fs.readSync(file, chunk);
          if (!bytes) break;
          const part = tail + chunk.toString('utf8', 0, bytes);
          if (part.includes('"oauthAccount"')) return true;
          tail = part.slice(-13);
        }
      } finally {
        fs.closeSync(file);
      }
    } catch {
      // A folder without a readable login does not join automatic rotation.
    }
    return false;
  }

  function members(provider) {
    if (!POOLED_PROVIDERS.includes(provider)) return [];
    const snapshot = connections.list();
    const seen = new Map();
    const at = now();
    return [null, ...snapshot.connections.filter((row) => row.provider === provider)].map((connection) => {
      const id = connection?.id ?? '';
      const key = keyOf(provider, id);
      const dir = home(provider, connection);
      const token = connection && (Object.hasOwn(connection.env, TOKEN[provider]) || connection.secretEnv.includes(TOKEN[provider]));
      const identity = token ? `token:${id}` : `dir:${identityPath(dir)}`;
      const excluded = snapshot.poolExcluded?.includes(key) ?? false;
      const sameAs = seen.get(identity) ?? null;
      if (!excluded && sameAs === null) seen.set(identity, id);
      const limit = snapshot.poolHolds?.[key] ?? 0;
      return {
        id, name: connection?.name ?? '默认配置', connection, dir, excluded, sameAs,
        signedIn: !connection || signedIn(provider, dir, token),
        limitedUntil: limit > at ? Math.min(limit, at + MAX_HOLD) : null,
        nearUntil: Math.max(0, ...[...(near.get(key)?.values() ?? [])].filter((until) => until > at)) || null,
        active: active.get(key) ?? 0,
      };
    });
  }

  function noteUsage(provider, id, { window, percent, resetsAt }) {
    if (!window) return;
    const key = keyOf(provider, id);
    const windows = near.get(key) ?? new Map();
    if (percent >= NEAR_PERCENT) windows.set(window, cutoff(resetsAt));
    else windows.delete(window);
    if (windows.size) near.set(key, windows);
    else near.delete(key);
  }

  function noteLimit(provider, id, { window, resetsAt }) {
    if (window?.endsWith('_opus') || window?.endsWith('_sonnet')) {
      noteUsage(provider, id, { window, percent: NEAR_PERCENT, resetsAt });
    } else {
      connections.setPoolHold(provider, id, cutoff(resetsAt), now());
    }
  }

  function begin(provider, id) {
    const key = keyOf(provider, id);
    active.set(key, (active.get(key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (active.get(key) ?? 1) - 1;
      if (remaining > 0) active.set(key, remaining);
      else active.delete(key);
    };
  }

  function choose(provider, connection, resumeId, { failed = false, attempted = new Set() } = {}) {
    if (!enabled(provider)) return null;
    const all = members(provider);
    const assigned = all.find(({ id }) => id === (connection?.id ?? ''));
    if (!assigned) return null;
    const current = all.find(({ id }) => id === assigned.sameAs) ?? assigned;
    const offset = all.indexOf(current) + 1;
    const next = [...all.slice(offset), ...all.slice(0, offset)].filter((member) => member !== current
      && !attempted.has(member.id) && !member.excluded && member.sameAs === null && member.signedIn && !member.limitedUntil)
      .sort((a, b) => Number(Boolean(a.nearUntil)) - Number(Boolean(b.nearUntil)) || a.active - b.active)[0];
    if (!next) return null;
    const reason = failed ? 'limit'
      : current.excluded || current.limitedUntil || !current.signedIn ? 'unavailable'
      : current.nearUntil && !next.nearUntil ? 'near'
      : !resumeId && !connection && !next.nearUntil && next.active < current.active ? 'busy' : null;
    if (!reason) return null;
    try {
      connections.launch(next.connection);
    } catch {
      return null;
    }
    if (resumeId && !carry(provider, assigned.dir, next.dir, resumeId)) return null;
    return { current, next, reason };
  }

  return {
    enabled, choose, begin, noteLimit, noteUsage,
    privateLoginFolder(row) {
      if (!POOLED_PROVIDERS.includes(row.provider) || !row.configDir) return false;
      const own = identityPath(row.configDir);
      const others = [null, ...connections.list().connections.filter((other) => other.provider === row.provider && other.id !== row.id)];
      return !others.some((other) => identityPath(home(row.provider, other)) === own);
    },
    savedLogin(row) {
      return Boolean(row.configDir && signedIn(row.provider, row.configDir, false));
    },
    attach(provider, env, resumeId) {
      const source = childEnvValue(env, ACCOUNT_ENV[provider]);
      if (!source) return null;
      const available = members(provider).filter((row) => !row.excluded && row.sameAs === null && row.signedIn);
      const matching = available.find((row) => identityPath(row.dir) === identityPath(source));
      // Select an authenticated destination for native traces from a legacy account home.
      for (const row of matching ? [matching, ...available.filter((row) => row !== matching)] : available) {
        try { connections.launch(row.connection); } catch { continue; }
        if (row === matching || (!row.limitedUntil && carry(provider, source, row.dir, resumeId))) return row;
      }
      return null;
    },
    memberId(provider, connection) {
      const id = connection?.id ?? '';
      return members(provider).find((member) => member.id === id)?.sameAs ?? id;
    },
    status(provider) {
      return members(provider).map(({ connection, dir, ...row }) => row);
    },
    clear(provider, id) {
      connections.setPoolHold(provider, id, null, now());
      near.delete(keyOf(provider, id));
    },
  };
}
