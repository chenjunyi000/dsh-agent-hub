import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { childEnvValue, mergeChildEnv } from './child-env.js';
import { ACCOUNT_ENV, defaultHome, MAX_HOLD, NEAR_PERCENT, POOLED_PROVIDERS, UNKNOWN_RESET_HOLD } from './accounts.js';
import { visitTomlKeys } from './toml-config.js';

const TOKEN = { claude: 'CLAUDE_CODE_OAUTH_TOKEN', codex: 'CODEX_API_KEY' };
const MAX_SCAN = 50_000;
const MAX_AUTH_CONFIG_BYTES = 64 * 1024;
const CODEX_ROUTE_ENV = /^(?:CODEX|OPENAI|CHATGPT)_(?:(?:.*_)?(?:API_KEY|TOKEN|URL|BASE|ENDPOINT|MODEL_PROVIDER)|(?:.*_)?(?:MOCK|TEST|FIXTURE)(?:_|$).*)$/i;
const CODEX_ROUTE_ARG = /^(?:-c|-p|--(?:config|profile|oss|local-provider|remote|listen)(?:=|$))/;
const CODEX_CUSTOM_CONFIG = new Set([
  'base_url', 'openai_base_url', 'chatgpt_base_url', 'model_providers', 'oss_provider',
  'profile', 'forced_chatgpt_workspace_id',
]);
const CODEX_STANDARD_VALUES = new Map([
  ['cli_auth_credentials_store', 'file'],
  ['forced_login_method', 'chatgpt'],
  ['model_provider', 'openai'],
]);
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

function localConfigText(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.size > MAX_AUTH_CONFIG_BYTES) throw new Error('Unusable Codex login configuration');
  return fs.readFileSync(file, 'utf8');
}

function standardCodexConfig(dir) {
  const config = localConfigText(path.join(dir, 'config.toml'));
  if (config === null) return true;
  let standard = true;
  visitTomlKeys(config, ([root, ...rest], _kind, _inlineTable, value) => {
    // Escaped TOML keys could otherwise hide a routing override from the key visitor.
    if (root?.includes('\\') || CODEX_CUSTOM_CONFIG.has(root)) standard = false;
    const key = rest.at(-1) ?? root;
    if ((rest.length === 0 || root === 'features') && /(?:^|_)(?:mock|test|fixture)(?:_|$)/i.test(key)) standard = false;
    const expected = CODEX_STANDARD_VALUES.get(root);
    if (expected && value !== `"${expected}"` && value !== `'${expected}'`) standard = false;
  }, { includeValues: true });
  return standard;
}

function workspaceId(value) {
  return typeof value === 'string' && /^[a-z\d_-]{1,128}$/i.test(value) ? value.toLowerCase() : null;
}

function codexWorkspace(dir, at) {
  try {
    if (!standardCodexConfig(dir)) return null;
    const auth = JSON.parse(localConfigText(path.join(dir, 'auth.json')));
    const tokens = auth?.tokens;
    const id = workspaceId(tokens?.account_id);
    const access = tokens?.access_token;
    if (auth?.auth_mode !== 'chatgpt' || auth.OPENAI_API_KEY || !id || typeof access !== 'string' || !access.trim()) return null;
    const jwt = access.split('.');
    if (jwt.length === 3) {
      const claims = JSON.parse(Buffer.from(jwt[1], 'base64url').toString('utf8'));
      const claimed = claims?.['https://api.openai.com/auth']?.chatgpt_account_id;
      if (claimed != null && workspaceId(claimed) !== id) return null;
      // This offline check cannot verify revocation or whether the CLI could refresh an expired token.
      if (claims?.exp != null && (!Number.isFinite(claims.exp) || claims.exp * 1000 <= at)) return null;
    }
    return id;
  } catch {
    // Missing, unreadable or unrecognized local metadata cannot establish a workspace.
    return null;
  }
}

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
  function workspaceOf(member, baseEnv) {
    const { connection, dir } = member;
    if (connection?.executable || connection?.args?.some((arg) => CODEX_ROUTE_ARG.test(arg))) return null;
    const secretNames = connection?.secretEnv ?? [];
    if (secretNames.some((name) => CODEX_ROUTE_ENV.test(name)
      || (!connection.configDir && name.toUpperCase() === ACCOUNT_ENV.codex))) return null;
    const env = mergeChildEnv(process.platform, baseEnv, connection?.env);
    if (Object.keys(env).some((name) => CODEX_ROUTE_ENV.test(name) && env[name]?.trim())) return null;
    const configured = connection?.configDir || childEnvValue(env, ACCOUNT_ENV.codex);
    if (configured !== undefined && !path.isAbsolute(configured)) return null;
    return codexWorkspace(dir, now());
  }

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

  function members(provider, snapshot = connections.list(), rows = snapshot.connections) {
    if (!POOLED_PROVIDERS.includes(provider)) return [];
    const seen = new Map();
    const at = now();
    return [null, ...rows.filter((row) => row.provider === provider)].map((connection) => {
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

  const eligible = (member, current, attempted) => member !== current
    && !attempted.has(member.id) && !member.excluded && member.sameAs === null && member.signedIn && !member.limitedUntil;
  const preference = (a, b) => Number(Boolean(a.nearUntil)) - Number(Boolean(b.nearUntil)) || a.active - b.active;
  function afterCurrent(all, current) {
    const offset = all.indexOf(current) + 1;
    return [...all.slice(offset), ...all.slice(0, offset)];
  }

  function workspaceChoices(snapshot, rows, connection, attempted = new Set()) {
    const all = members('codex', snapshot, rows);
    const id = connection?.id ?? '';
    // An existing assignment still supplies the source login when its pool is off.
    const assigned = all.find((member) => member.id === id)
      ?? members('codex', snapshot, [connection])[1];
    const baseEnv = mergeChildEnv(process.platform, process.env, environmentFor?.('codex'));
    const workspace = assigned && workspaceOf(assigned, baseEnv);
    if (!workspace) return null;
    const attemptedWorkspaces = new Set([workspace]);
    const byId = new Map(all.map((member) => [member.id, member]));
    for (const row of snapshot.connections) {
      if (row.provider === 'codex' && attempted.has(row.id) && !byId.has(row.id)) {
        byId.set(row.id, { connection: row, dir: home('codex', row) });
      }
    }
    for (const prior of attempted) {
      if (prior !== id && byId.has(prior)) attemptedWorkspaces.add(workspaceOf(byId.get(prior), baseEnv));
    }
    const candidates = [];
    for (const member of afterCurrent(all, assigned).sort(preference)) {
      if (!eligible(member, assigned, attempted)) continue;
      const workspace = workspaceOf(member, baseEnv);
      if (workspace && !attemptedWorkspaces.has(workspace)) candidates.push({ member, workspace });
    }
    return { assigned, candidates, baseEnv };
  }

  function workspaceCreditAlternatives(provider, connection) {
    if (provider !== 'codex') return [];
    const snapshot = connections.list();
    const choices = workspaceChoices(snapshot, snapshot.connections, connection);
    const alternatives = [];
    for (const { member } of choices?.candidates ?? []) {
      if (!member.connection) continue;
      try {
        connections.launch(member.connection);
      } catch {
        continue;
      }
      alternatives.push({ id: member.id, name: member.name });
    }
    return alternatives;
  }

  function chooseWorkspace(connection, resumeId, attempted) {
    const snapshot = connections.list();
    const namedEnabled = snapshot.pools?.includes('codex') === true;
    let legacy;
    try {
      legacy = connections.legacyWorkspaceCredits?.();
    } catch {
      // The named pool can still operate when the optional legacy snapshot is unavailable.
    }
    if (!namedEnabled && !legacy?.enabled) return null;
    const registered = new Map(snapshot.connections.filter((row) => row.provider === 'codex').map((row) => [row.id, row]));
    const rows = namedEnabled ? new Map(registered) : new Map();
    if (legacy?.enabled) {
      const unavailable = new Set();
      for (const row of registered.values()) {
        const key = keyOf('codex', row.id);
        if (snapshot.poolExcluded?.includes(key) || snapshot.poolHolds?.[key] > now()) {
          unavailable.add(identityPath(home('codex', row)));
        }
      }
      for (const candidate of legacy.candidates ?? []) {
        if (candidate?.provider !== 'codex' || !candidate.id || rows.has(candidate.id)) continue;
        const row = registered.get(candidate.id) ?? candidate;
        if (!unavailable.has(identityPath(home('codex', row)))) rows.set(row.id, row);
      }
    }
    const choices = workspaceChoices(snapshot, [...rows.values()], connection, attempted);
    if (!choices) return null;
    const { assigned, candidates, baseEnv } = choices;
    for (const { member, workspace } of candidates) {
      const projected = member.connection !== null && !registered.has(member.id);
      if (projected && !connections.materializeWorkspaceCredit) continue;
      let next = member;
      try {
        if (!projected) connections.launch(member.connection);
        if (resumeId && !carry('codex', assigned.dir, member.dir, resumeId)) continue;
        if (projected) {
          const row = connections.materializeWorkspaceCredit(member.connection);
          if (row?.provider !== 'codex' || !row.id || attempted.has(row.id)) continue;
          const dir = home('codex', row);
          next = { ...member, id: row.id, name: row.name, connection: row, dir };
          if (identityPath(dir) !== identityPath(member.dir) || workspaceOf(next, baseEnv) !== workspace) continue;
          connections.launch(row);
        }
      } catch {
        continue;
      }
      return { current: assigned, next, reason: 'limit' };
    }
    return null;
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

  function noteLimit(provider, id, { window, resetsAt, limitKind }) {
    if (provider === 'codex' && limitKind === 'workspace-credits') return;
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

  function choose(provider, connection, resumeId, { failed = false, attempted = new Set(), workspaceCreditsExhausted = false } = {}) {
    if (provider === 'codex' && workspaceCreditsExhausted) {
      return failed ? chooseWorkspace(connection, resumeId, attempted) : null;
    }
    if (!enabled(provider)) return null;
    const all = members(provider);
    const assigned = all.find(({ id }) => id === (connection?.id ?? ''));
    if (!assigned) return null;
    const current = all.find(({ id }) => id === assigned.sameAs) ?? assigned;
    const next = afterCurrent(all, current).filter((member) => eligible(member, current, attempted)).sort(preference)[0];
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
    enabled, choose, workspaceCreditAlternatives, begin, noteLimit, noteUsage,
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
