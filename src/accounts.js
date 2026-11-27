/**
 * Provider accounts, config-folder connections and the account pool.
 *
 * This is the part PandaCode calls Providers → Connections/Account pool:
 * a Codex account is a `CODEX_HOME` folder with an `auth.json` login; a Claude
 * account is a `CLAUDE_CONFIG_DIR` with a Claude login. We never copy tokens:
 * a run points the CLI at the existing/private folder and the CLI remains the
 * only owner of the credential. The UI sees a label, plan and login state.
 *
 * The pool semantics are ported from `src-tauri/src/account_pool.rs`:
 * accounts belong to exactly one provider, exactly one of them is active, a
 * failing account is held until its reset (or one hour when the harness gives
 * no reset), and rotation is deterministic: it walks from the active account,
 * skips disabled/deleted/signed-out/held accounts, prefers one that is not
 * near its limit and then the one running the fewest turns. Two accounts that
 * share a config folder are the same login, so only the first is a member.
 *
 * Compatibility: `state()`, `select()`, `pick()`, `remove()`, `listProvider()`
 * and `envFor()` keep their old signatures. `rotate()` (new) is the pooled
 * move, `use(id)` (new) is `select(provider, id)` keyed by the account itself,
 * and `snapshot()` (new) is the per-provider shape the UI reads.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { getAgent } from './catalog.js';
import { launchEnv, launchFailure, resolveCommandPath, toSpawnTarget } from './detect.js';
import { childEnvValue, mergeChildEnv } from './child-env.js';

export const ACCOUNT_PROVIDERS = Object.freeze(['codex', 'claude']);
/** Harnesses whose session/login can follow a task to another account. */
export const POOLED_PROVIDERS = Object.freeze(['codex', 'claude']);
export const ACCOUNT_ENV = Object.freeze({
  codex: 'CODEX_HOME',
  claude: 'CLAUDE_CONFIG_DIR',
});
/** A window this full makes an account "near" its limit, not out of it. */
export const NEAR_PERCENT = 90;
/** No real limit window is longer than a week; a bigger reset is a bad value. */
export const MAX_HOLD = 8 * 24 * 60 * 60 * 1000;
/** A limit without a reset time holds for an hour, as PandaCode does. */
export const UNKNOWN_RESET_HOLD = 60 * 60 * 1000;
const MAX_ACCOUNTS = 30;
const LOGIN_TIMEOUT = 10 * 60 * 1000;
const MAX_SCAN = 64 * 1024;
const ALLOWED_HOSTS = ['claude.ai', 'claude.com', 'auth.openai.com', 'chatgpt.com'];
const ALLOWED_SUFFIXES = ['.claude.ai', '.anthropic.com'];

function fail(message) {
  const error = new Error(message);
  error.code = 'AGENT_HUB_INVALID';
  return error;
}

function text(value, label, max) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw fail(`${label} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw fail(`${label} must be at most ${max} characters`);
  if (trimmed.includes('\0')) throw fail(`${label} must not contain NUL`);
  return trimmed;
}

function providerOf(value) {
  if (!ACCOUNT_PROVIDERS.includes(value)) throw fail('account provider must be codex or claude');
  return value;
}

export function defaultHome(provider, env = process.env, platform = process.platform) {
  const name = ACCOUNT_ENV[providerOf(provider)];
  const configured = childEnvValue(env, name, platform);
  if (typeof configured === 'string' && configured.trim().length > 0) return path.resolve(configured.trim());
  return path.join(os.homedir(), provider === 'codex' ? '.codex' : '.claude');
}

function homeOf(value, provider) {
  const raw = text(value, 'account folder', 1_000) || defaultHome(provider);
  if (!path.isAbsolute(raw)) throw fail('account folder must be an absolute path');
  return path.resolve(raw);
}

function safeText(value, max) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim().replace(/\0/g, '');
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

/** FNV-1a as base36: short, stable and dependency free. */
function hash36(value) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

/**
 * Stable account id. An existing id is kept (only slugified). A legacy record
 * without one derives it from the provider, folder and email, never from the
 * clock, so re-normalising the same record cannot mint a second id.
 */
function accountId(value, provider, home = '', email = '') {
  const raw = typeof value === 'string'
    ? value.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64)
    : '';
  if (raw.length > 0) return raw;
  return `${provider}-${hash36(`${provider}\u0000${home}\u0000${email}`)}`;
}

/** Legacy builds wrote other names for the same three states. */
function loginStateOf(value) {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (raw === 'idle' || raw === 'waiting' || raw === 'failed') return raw;
  if (raw === 'needs-code' || raw === 'pending' || raw === 'signing-in' || raw === 'running') return 'waiting';
  if (raw === 'signed-in' || raw === 'done' || raw === 'ready') return 'idle';
  if (raw === 'error' || raw === 'broken') return 'failed';
  return 'idle';
}

function decodeJwtClaims(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length < 2) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

/** Read a Codex `auth.json` without exposing token values. */
export function readCodexHome(home) {
  const file = path.join(home, 'auth.json');
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    const claims = decodeJwtClaims(value?.tokens?.id_token) ?? {};
    const auth = claims['https://api.openai.com/auth'] ?? {};
    const signedIn = Boolean(value?.tokens?.access_token || value?.OPENAI_API_KEY);
    return {
      signedIn,
      email: typeof claims.email === 'string' ? claims.email : '',
      plan: typeof auth.chatgpt_plan_type === 'string' ? auth.chatgpt_plan_type : '',
      accountId: typeof value?.tokens?.account_id === 'string' ? value.tokens.account_id : '',
      authMode: typeof value?.auth_mode === 'string' ? value.auth_mode : '',
      lastRefresh: typeof value?.last_refresh === 'string' ? value.last_refresh : '',
      loginFile: file,
    };
  } catch {
    return { signedIn: false, email: '', plan: '', accountId: '', authMode: '', lastRefresh: '', loginFile: file };
  }
}

/** Read Claude's local login metadata without invoking the CLI. */
const claudeStatusCache = new Map();

/**
 * Ask Claude Code for its real login state when the credentials are held
 * outside the config folder (Windows Credential Manager, for example).
 * Only booleans/method are copied; the CLI output is never returned whole.
 */
export function readClaudeStatus(home, env = process.env, now = Date.now()) {
  const key = path.resolve(home);
  const cached = claudeStatusCache.get(key);
  if (cached && now - cached.at < 30_000) return cached.value;
  let value = { signedIn: false, email: '', plan: '', accountId: '', authMode: '', lastRefresh: '', loginFile: '' };
  try {
    const output = execFileSync('claude', ['auth', 'status'], {
      env: mergeChildEnv(process.platform, env, { CLAUDE_CONFIG_DIR: key }),
      encoding: 'utf8',
      timeout: 3_000,
      windowsHide: true,
      shell: process.platform === 'win32',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const status = JSON.parse(output);
    value = {
      signedIn: status?.loggedIn === true,
      email: '',
      plan: '',
      accountId: '',
      authMode: typeof status?.authMethod === 'string' ? status.authMethod : '',
      lastRefresh: '',
      loginFile: typeof status?.configDirectory === 'string' ? status.configDirectory : key,
    };
  } catch {
    // Missing CLI or signed-out: the file check remains authoritative.
  }
  claudeStatusCache.set(key, { at: now, value });
  return value;
}

export function readClaudeHome(home) {
  const result = { signedIn: false, email: '', plan: '', accountId: '', authMode: '', lastRefresh: '', loginFile: '' };
  for (const name of ['.credentials.json', '.claude.json']) {
    const file = path.join(home, name);
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      const oauth = value?.claudeAiOauth ?? value?.oauthAccount ?? value;
      const email = oauth?.emailAddress ?? oauth?.email ?? '';
      const subscription = oauth?.subscriptionType ?? oauth?.plan ?? '';
      const access = oauth?.accessToken ?? oauth?.access_token ?? value?.accessToken;
      if (email || access || oauth?.refreshToken) {
        result.signedIn = true;
        result.email = typeof email === 'string' ? email : '';
        result.plan = typeof subscription === 'string' ? subscription : '';
        result.authMode = 'oauth';
        result.loginFile = file;
        return result;
      }
    } catch {
      // Try the next file.
    }
  }
  return result;
}

function probeProvider(provider, home, env = process.env, now = Date.now()) {
  const detection = provider === 'codex' ? readCodexHome(home) : readClaudeHome(home);
  if (provider === 'claude' && !detection.signedIn) {
    const status = readClaudeStatus(home, env, now);
    if (status.signedIn) return { ...detection, ...status, signedIn: true, configDirectory: home };
  }
  return detection;
}

export function normalizeUsage(input) {
  const empty = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, runs: 0, updatedAt: 0 };
  if (!input || typeof input !== 'object') return empty;
  const num = (value) => (Number.isFinite(value) && value >= 0 ? value : 0);
  return {
    inputTokens: Math.trunc(num(input.inputTokens)),
    outputTokens: Math.trunc(num(input.outputTokens)),
    cacheReadTokens: Math.trunc(num(input.cacheReadTokens)),
    cacheWriteTokens: Math.trunc(num(input.cacheWriteTokens)),
    costUsd: num(input.costUsd),
    runs: Math.trunc(num(input.runs)),
    updatedAt: Number.isFinite(input.updatedAt) ? input.updatedAt : 0,
  };
}

/**
 * One account record. Provider and folder are still validated (a caller that
 * writes an account must be explicit), but every other field is repaired from
 * legacy or partial state instead of throwing.
 */
export function normalizeAccount(input, now = Date.now()) {
  if (!input || typeof input !== 'object') throw fail('account must be an object');
  const provider = providerOf(input.provider);
  const home = homeOf(input.home ?? input.folder ?? input.configDir, provider);
  const email = safeText(input.email, 200);
  const at = Number.isFinite(now) ? now : Date.now();
  return {
    id: accountId(input.id, provider, home, email),
    provider,
    label: safeText(input.label, 80) || `${provider === 'codex' ? 'Codex' : 'Claude'} account`,
    email,
    plan: safeText(input.plan, 40),
    home,
    source: ['native', 'imported', 'managed'].includes(input.source) ? input.source : 'managed',
    signedIn: Boolean(input.signedIn ?? input.loggedIn),
    loginState: loginStateOf(input.loginState),
    // Left out of the pool by the user (PandaCode's `excluded`).
    disabled: Boolean(input.disabled ?? input.excluded),
    createdAt: Number.isFinite(input.createdAt) ? input.createdAt : at,
    updatedAt: Number.isFinite(input.updatedAt) ? input.updatedAt : at,
    lastUsedAt: Number.isFinite(input.lastUsedAt) ? input.lastUsedAt : 0,
    uses: Number.isFinite(input.uses) ? Math.max(0, Math.trunc(input.uses)) : 0,
    usage: normalizeUsage(input.usage),
    limitedUntil: Number.isFinite(input.limitedUntil) ? Math.max(0, input.limitedUntil) : 0,
    limitReason: safeText(input.limitReason, 500),
  };
}

/**
 * Normalises a stored account list. This is the load path, so it never throws:
 * a broken legacy row is dropped, a duplicate id keeps the first record and a
 * renamed copy gets a deterministic suffix, and the list is capped at 30.
 */
export function normalizeAccounts(input, now = Date.now()) {
  const list = Array.isArray(input) ? input : [];
  const out = [];
  const ids = new Set();
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    let account;
    try {
      account = normalizeAccount(item, now);
    } catch {
      continue;
    }
    if (ids.has(account.id)) {
      let suffix = 2;
      let id = `${account.id}-${suffix}`;
      while (ids.has(id)) {
        suffix += 1;
        id = `${account.id}-${suffix}`;
      }
      account = { ...account, id };
    }
    ids.add(account.id);
    out.push(account);
    if (out.length >= MAX_ACCOUNTS) break;
  }
  return out;
}

/** Pool flags are per provider; unknown/legacy provider keys are kept. */
export function normalizeAccountPools(input) {
  const value = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const pools = {};
  for (const provider of ACCOUNT_PROVIDERS) pools[provider] = value[provider] === true;
  for (const [key, enabled] of Object.entries(value)) {
    if (pools[key] !== undefined) continue;
    if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(key)) continue;
    pools[key] = enabled === true;
    if (Object.keys(pools).length >= 32) break;
  }
  return pools;
}

function accountEnv(account) {
  if (!account) return {};
  return { [ACCOUNT_ENV[account.provider]]: account.home };
}

function accountLabel(account) {
  if (account.label) return account.label;
  if (account.email) return account.email;
  return account.provider === 'codex' ? 'Codex account' : 'Claude account';
}

function openableUrl(value) {
  if (typeof value !== 'string' || value.length > 8_192) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    const host = url.hostname.toLowerCase();
    return ALLOWED_HOSTS.includes(host) || ALLOWED_SUFFIXES.some((suffix) => host.endsWith(suffix))
      ? url.toString()
      : null;
  } catch {
    return null;
  }
}

function findUrl(text) {
  let rest = text;
  while (rest.length > 0) {
    const start = rest.indexOf('https://');
    if (start < 0) return null;
    const tail = rest.slice(start);
    const end = tail.search(/\s/);
    if (end < 0) return null;
    const candidate = tail.slice(0, end);
    const url = openableUrl(candidate);
    if (url) return url;
    rest = tail.slice(end);
  }
  return null;
}

function collect(child, limit = MAX_SCAN) {
  let output = '';
  const append = (chunk) => {
    if (output.length >= limit) return;
    output += String(chunk);
    if (output.length > limit) output = output.slice(0, limit);
  };
  child.stdout?.on('data', append);
  child.stderr?.on('data', append);
  return () => output;
}

function probeCommand(provider, env) {
  if (provider === 'codex') {
    const home = env?.CODEX_HOME || defaultHome('codex', env);
    return readCodexHome(home);
  }
  const home = env?.CLAUDE_CONFIG_DIR || defaultHome('claude', env);
  return readClaudeHome(home);
}

/** Whether a stored folder currently holds a login. */
export function isSignedIn(provider, home) {
  return provider === 'codex' ? readCodexHome(home).signedIn : readClaudeHome(home).signedIn;
}

/**
 * Accounts manager. Native accounts are synthesized from the CLI's own home;
 * saved accounts point at imported/private folders. Login processes are kept
 * in memory and killed on dispose/cancel/timeout.
 */
export function createAccounts({
  store,
  env = process.env,
  now = () => Date.now(),
  spawnImpl = spawn,
  resolveCommand = resolveCommandPath,
  platform = process.platform,
  environmentFor = () => ({}),
  argumentsFor = (_, args) => args,
} = {}) {
  if (!store) throw new Error('createAccounts requires a store');
  const runs = new Map();
  const namedResults = new Map();
  // In-memory pool state, mirroring account_pool.rs: holds (out of room),
  // near-limit windows and turns in flight. Holds on saved accounts are also
  // written to the store's `limitedUntil`, so a restart does not retry them.
  const holds = new Map();
  const near = new Map();
  const active = new Map();
  const nativeDisabled = new Set();
  let disposed = false;

  const poolKey = (provider, id) => `${provider}\u0000${id}`;
  const providerEnv = provider => mergeChildEnv(platform, env, environmentFor(provider));
  const probe = (provider, home, at = now()) => probeProvider(provider, home, providerEnv(provider), at);

  function native(provider) {
    const home = defaultHome(provider, providerEnv(provider), platform);
    const detection = probe(provider, home);
    return {
      id: `native-${provider}`,
      provider,
      label: provider === 'codex' ? 'Current Codex login' : 'Current Claude login',
      email: detection.email,
      plan: detection.plan,
      home,
      source: 'native',
      signedIn: detection.signedIn,
      loginState: 'idle',
      disabled: nativeDisabled.has(provider),
      createdAt: 0,
      updatedAt: 0,
      lastUsedAt: 0,
      uses: 0,
      usage: normalizeUsage(null),
      limitedUntil: 0,
      limitReason: '',
      imported: store.get().accounts.some((account) => account.provider === provider && account.home === home),
    };
  }

  function saved(provider) {
    return store.get().accounts.filter((account) => account.provider === provider);
  }

  /** A hold that is still ahead, or 0. Persisted and in-memory holds add up. */
  function heldUntil(account, at = now()) {
    if (!account) return 0;
    const until = Math.max(
      Number.isFinite(account.limitedUntil) ? account.limitedUntil : 0,
      holds.get(poolKey(account.provider, account.id)) ?? 0,
    );
    return until > at ? until : 0;
  }

  function nearUntil(account, at = now()) {
    const windows = near.get(poolKey(account.provider, account.id));
    if (!windows) return 0;
    let until = 0;
    for (const value of windows.values()) if (value > at && value > until) until = value;
    return until;
  }

  function listProvider(provider) {
    const at = now();
    return [native(provider), ...saved(provider)].map((account) => {
      const detection = account.source === 'native'
        ? probe(account.provider, account.home, at)
        : null;
      const listed = {
        ...account,
        label: accountLabel(account),
        email: account.email || detection?.email || '',
        plan: account.plan || detection?.plan || '',
        signedIn: account.source === 'native' ? Boolean(detection?.signedIn) : account.signedIn,
        disabled: Boolean(account.disabled),
      };
      listed.limitedUntil = heldUntil(listed, at);
      listed.nearUntil = nearUntil(listed, at);
      return listed;
    });
  }

  /**
   * The pool members in stored order, with the login each one stands for. An
   * account whose folder is an earlier member's folder is the same login, so
   * it is only an alias of that member (PandaCode's `same_as`).
   */
  function membersOf(provider) {
    const kept = [];
    const alias = new Map();
    const byHome = new Map();
    for (const account of listProvider(provider)) {
      const first = byHome.get(account.home);
      if (first) {
        alias.set(account.id, first.id);
        continue;
      }
      byHome.set(account.home, account);
      alias.set(account.id, account.id);
      kept.push(account);
    }
    return { kept, alias };
  }

  /**
   * Deterministic rotation: walk from the member after `current`, wrap once,
   * and keep accounts that are enabled, signed in and not held. Account that
   * are near a limit come last, then the least busy, then pool order.
   */
  function rotationOrder(provider, { current = null, at = now() } = {}) {
    providerOf(provider);
    const { kept, alias } = membersOf(provider);
    const pivot = typeof current === 'string' && current.length > 0 ? alias.get(current) ?? current : null;
    const at_ = Number.isFinite(at) ? at : now();
    const startIndex = kept.findIndex((account) => account.id === pivot);
    const start = startIndex >= 0 ? startIndex + 1 : 0;
    const rotated = [...kept.slice(start), ...kept.slice(0, start)];
    const usable = [];
    rotated.forEach((account, order) => {
      if (account.id === pivot) return;
      if (account.disabled || !account.signedIn) return;
      if (heldUntil(account, at_) > 0) return;
      usable.push({
        account,
        order,
        near: nearUntil(account, at_) > 0 ? 1 : 0,
        busy: active.get(poolKey(provider, account.id)) ?? 0,
      });
    });
    usable.sort((left, right) => (left.near - right.near) || (left.busy - right.busy) || (left.order - right.order));
    return usable.map((entry) => entry.account);
  }

  function state() {
    const value = store.get();
    return {
      accounts: ACCOUNT_PROVIDERS.flatMap((provider) => listProvider(provider)),
      active: value.activeAccounts,
      pools: value.accountPools,
      runs: [...runs.values()].filter((run) => !run.named).map(publicRun),
      rotation: Object.fromEntries(ACCOUNT_PROVIDERS.map((provider) => [
        provider,
        rotationOrder(provider, {
          current: value.activeAccounts?.[provider] ?? `native-${provider}`,
        }).map((account) => account.id),
      ])),
    };
  }

  /** Per provider: its members and the one active account. Never throws. */
  function snapshot() {
    const at = now();
    let value;
    try { value = store.get(); } catch { value = { accounts: [], activeAccounts: {} }; }
    const out = {};
    for (const provider of ACCOUNT_PROVIDERS) {
      let rows = [];
      try { rows = listProvider(provider); } catch { rows = []; }
      const stored = typeof value.activeAccounts?.[provider] === 'string' ? value.activeAccounts[provider] : null;
      const nativeRow = rows.find((account) => account.source === 'native') ?? null;
      // The harness's own setup is the implicit active account when none was
      // chosen by hand: exactly one account is active either way.
      const activeId = stored && rows.some((account) => account.id === stored)
        ? stored
        : nativeRow?.id ?? null;
      out[provider] = {
        activeId,
        accounts: rows.map((account) => ({
          id: account.id,
          provider,
          label: accountLabel(account),
          createdAt: account.createdAt ?? 0,
          lastUsedAt: account.lastUsedAt ?? 0,
          source: account.source,
          signedIn: Boolean(account.signedIn),
          disabled: Boolean(account.disabled),
          limitedUntil: heldUntil(account, at),
          nearUntil: nearUntil(account, at),
        })),
      };
    }
    return out;
  }

  function publicRun(run) {
    return {
      id: run.id,
      provider: run.provider,
      state: run.state,
      url: run.url ?? null,
      message: run.message ?? null,
      startedAt: run.startedAt,
    };
  }

  function importNative(provider) {
    providerOf(provider);
    const current = native(provider);
    if (!current.signedIn) throw fail(`The current ${provider === 'codex' ? 'Codex' : 'Claude'} login was not found`);
    const existing = saved(provider).find((account) => account.home === current.home);
    if (existing) {
      store.setActiveAccount(provider, existing.id);
      return { ...state(), imported: existing.id };
    }
    const account = store.upsertAccount({
      ...current,
      id: `imported-${provider}`,
      label: current.email || current.label,
      source: 'imported',
      signedIn: true,
      imported: undefined,
    });
    store.setActiveAccount(provider, account.id);
    return { ...state(), imported: account.id };
  }

  function importFolder(provider, home) {
    providerOf(provider);
    const folder = homeOf(home, provider);
    if (!fs.existsSync(folder)) throw fail('account folder does not exist');
    const detection = probe(provider, folder);
    if (!detection.signedIn) throw fail('no saved login was found in that folder');
    const existing = saved(provider).find((account) => account.home === folder);
    if (existing) {
      store.setActiveAccount(provider, existing.id);
      return { ...state(), imported: existing.id };
    }
    const account = store.upsertAccount({
      provider,
      label: detection.email || `${provider} folder`,
      email: detection.email,
      plan: detection.plan,
      home: folder,
      source: 'imported',
      signedIn: true,
      loginState: 'idle',
    });
    store.setActiveAccount(provider, account.id);
    return { ...state(), imported: account.id };
  }

  function pick(provider) {
    providerOf(provider);
    const value = store.get();
    const pooled = value.accountPools?.[provider] === true;
    const at = now();
    const candidates = listProvider(provider).filter((account) => (
      account.signedIn && !account.disabled && heldUntil(account, at) === 0
    ));
    if (candidates.length === 0) return null;
    const activeId = typeof value.activeAccounts?.[provider] === 'string' ? value.activeAccounts[provider] : null;
    if (!pooled) {
      const chosen = activeId ? candidates.find((account) => account.id === activeId) : null;
      return chosen ?? candidates[0] ?? null;
    }
    return rotationOrder(provider, { current: activeId ?? `native-${provider}`, at })[0] ?? null;
  }

  function select(provider, id) {
    providerOf(provider);
    const account = listProvider(provider).find((item) => item.id === id);
    if (!account) throw fail('unknown account');
    if (!account.signedIn) throw fail('this account is not signed in');
    if (account.source === 'native') nativeDisabled.delete(provider);
    store.setActiveAccount(provider, account.source === 'native' ? null : account.id);
    return state();
  }

  /** `/accounts/:id/use`: select an account without knowing its provider. */
  function use(id) {
    if (typeof id !== 'string' || id.trim().length === 0) throw fail('account id is required');
    const account = ACCOUNT_PROVIDERS.flatMap((provider) => listProvider(provider))
      .find((item) => item.id === id.trim());
    if (!account) throw fail('unknown account');
    if (!account.signedIn) throw fail('this account is not signed in');
    if (account.disabled) throw fail('this account is disabled');
    if (account.source === 'native') {
      nativeDisabled.delete(account.provider);
      store.setActiveAccount(account.provider, null);
    } else {
      store.setActiveAccount(account.provider, account.id);
    }
    return state();
  }

  /**
   * Records a usage limit. A model-family window (`seven_day_opus`, `_sonnet`)
   * leaves the account usable, so it only counts as near its limit.
   */
  function noteLimit(provider, id, { resetsAt = null, window = null, reason = '' } = {}) {
    providerOf(provider);
    if (typeof id !== 'string' || id.length === 0) return null;
    const at = now();
    const ahead = Number.isFinite(resetsAt) && resetsAt > at ? resetsAt : at + UNKNOWN_RESET_HOLD;
    const until = Math.min(ahead, at + MAX_HOLD);
    const key = poolKey(provider, id);
    if (typeof window === 'string' && (window.endsWith('_opus') || window.endsWith('_sonnet'))) {
      const windows = near.get(key) ?? new Map();
      windows.set(window, until);
      near.set(key, windows);
      return until;
    }
    holds.set(key, until);
    const account = saved(provider).find((item) => item.id === id);
    if (account) {
      try {
        store.markAccountLimited(id, until, reason || (window ? `${window} limit` : 'usage limit'), at);
      } catch {
        // A store write must not break a run; the in-memory hold still applies.
      }
    }
    return until;
  }

  /** Records how full one limit window is; near-limit accounts go last. */
  function noteUsage(provider, id, { window = null, percent = 0, resetsAt = null } = {}) {
    providerOf(provider);
    if (typeof id !== 'string' || id.length === 0) return;
    const key = poolKey(provider, id);
    const windows = near.get(key) ?? new Map();
    if (Number.isFinite(percent) && percent >= NEAR_PERCENT && typeof window === 'string') {
      const at = now();
      const ahead = Number.isFinite(resetsAt) && resetsAt > at ? resetsAt : at + UNKNOWN_RESET_HOLD;
      windows.set(window, Math.min(ahead, at + MAX_HOLD));
      near.set(key, windows);
      return;
    }
    if (typeof window === 'string') windows.delete(window);
    if (windows.size === 0) near.delete(key);
    else near.set(key, windows);
  }

  /** Clears every hold and near-limit mark for one account. */
  function clearLimit(provider, id) {
    providerOf(provider);
    holds.delete(poolKey(provider, id));
    near.delete(poolKey(provider, id));
    const account = saved(provider).find((item) => item.id === id);
    if (account) {
      try { store.updateAccount(id, { limitedUntil: 0, limitReason: '' }); } catch { /* ignore */ }
    }
    return state();
  }

  /**
   * Moves to the next member of the pool. With `hold` the failing account is
   * held first (until its reset, or an hour); the move itself is round-robin
   * and never throws for a pool with no other usable account.
   */
  function rotate(provider, { current = null, hold = false, resetsAt = null, window = null, reason = '', exclude = null } = {}) {
    providerOf(provider);
    const at = now();
    const value = store.get();
    const { alias } = membersOf(provider);
    const stored = typeof value.activeAccounts?.[provider] === 'string' ? value.activeAccounts[provider] : null;
    // No stored id means the harness's own setup is the active member.
    const from = typeof current === 'string' && current.length > 0 ? current : (stored ?? `native-${provider}`);
    const fromId = from ? alias.get(from) ?? from : null;
    const held = Boolean(hold && fromId);
    if (held) noteLimit(provider, fromId, { resetsAt, window, reason });
    const skipped = typeof exclude === 'string' && exclude.length > 0 ? exclude : null;
    const next = rotationOrder(provider, { current: fromId, at })
      .find((account) => account.id !== skipped) ?? null;
    if (!next) {
      return { provider, from: fromId, to: null, account: null, held, reason: 'no-other-account' };
    }
    store.setActiveAccount(provider, next.source === 'native' ? null : next.id);
    return { provider, from: fromId, to: next.id, account: next, held, reason: reason || 'rotation' };
  }

  /** Counts a turn on an account while it runs, so new turns spread out. */
  function begin(provider, id) {
    providerOf(provider);
    const key = poolKey(provider, id);
    active.set(key, (active.get(key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = (active.get(key) ?? 1) - 1;
      if (count > 0) active.set(key, count);
      else active.delete(key);
    };
  }

  /** Include or leave out an account. The harness's own setup is in-memory. */
  function setEnabled(provider, id, enabled) {
    providerOf(provider);
    const account = listProvider(provider).find((item) => item.id === id);
    if (!account) throw fail('unknown account');
    const disabled = enabled === false;
    if (account.source === 'native') {
      if (disabled) nativeDisabled.add(provider);
      else nativeDisabled.delete(provider);
      return state();
    }
    store.updateAccount(account.id, { disabled });
    return state();
  }

  function pool(provider, enabled) {
    providerOf(provider);
    store.setAccountPool(provider, Boolean(enabled));
    return state();
  }

  function touch(account) {
    if (!account || account.source === 'native') return;
    store.touchAccount(account.id, now());
  }

  function recordUsage(account, usage) {
    if (!account || account.source === 'native' || !usage) return;
    store.recordAccountUsage(account.id, usage, now());
  }

  function markLimited(account, reason, minutes = 60) {
    if (!account) return;
    const until = now() + Math.max(1, Number(minutes) || 60) * 60_000;
    // Native accounts are synthesized, so their hold can only live in memory.
    holds.set(poolKey(account.provider, account.id), until);
    if (account.source === 'native') return;
    store.markAccountLimited(account.id, until, reason, now());
  }

  function remove(id) {
    const account = store.get().accounts.find((item) => item.id === id);
    if (!account) throw fail('unknown account');
    store.removeAccount(id);
    for (const provider of ACCOUNT_PROVIDERS) {
      if (store.get().activeAccounts[provider] === id) store.setActiveAccount(provider, null);
      holds.delete(poolKey(provider, id));
      near.delete(poolKey(provider, id));
      active.delete(poolKey(provider, id));
    }
    return state();
  }

  function launch(provider, home) {
    const entry = getAgent(provider);
    if (!entry) throw fail('unknown CLI');
    return { command: entry.command, home };
  }

  async function startLogin(provider, named = null) {
    providerOf(provider);
    if (disposed) throw new Error('accounts are disposed');
    if (named && runs.has(named.id)) throw fail('This connection is already signing in.');
    const folder = named?.folder ?? path.join(os.homedir(), `.${provider}-agent-hub-${Date.now().toString(36)}`);
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (!named) try { fs.chmodSync(folder, 0o700); } catch { /* Windows */ }
    const account = named ?? store.upsertAccount({
      provider,
      label: `${provider === 'codex' ? 'Codex' : 'Claude'} account`,
      home: folder,
      source: 'managed',
      signedIn: false,
      loginState: 'waiting',
    });
    const run = {
      id: account.id,
      provider,
      accountId: account.id,
      state: 'waiting',
      url: null,
      message: null,
      startedAt: now(),
      child: null,
      timer: null,
      output: null,
      named: Boolean(named),
    };
    namedResults.delete(account.id);
    runs.set(account.id, run);
    const finish = (state, message, detection = null) => {
      if (runs.get(account.id) !== run) return;
      run.state = state;
      run.message = message;
      clearTimeout(run.timer);
      clearInterval(run.poll);
      runs.delete(account.id);
      if (named) {
        run.url = null;
        namedResults.set(account.id, publicRun(run));
        if (namedResults.size > 50) namedResults.delete(namedResults.keys().next().value);
      } else if (detection) {
        store.updateAccount(account.id, {
          signedIn: true, loginState: 'idle', label: detection.email || `${provider} account`,
          email: detection.email, plan: detection.plan, updatedAt: now(),
        });
        if (!store.get().activeAccounts[provider]) store.setActiveAccount(provider, account.id);
      } else {
        store.updateAccount(account.id, { loginState: state === 'cancelled' ? 'idle' : 'failed' });
      }
    };
    run.finish = finish;
    const command = named?.executable ?? launch(provider, folder).command;
    const childEnv = mergeChildEnv(platform, providerEnv(provider), named?.env, { [ACCOUNT_ENV[provider]]: folder });
    let target;
    try {
      const resolved = await resolveCommand(command, { env: childEnv, platform });
      const args = provider === 'codex' ? ['login'] : ['auth', 'login', '--claudeai'];
      target = toSpawnTarget(resolved ?? command, argumentsFor(provider, args), platform, childEnv);
    } catch (error) {
      finish('failed', named ? `Could not locate the ${provider} CLI.` : `could not resolve the ${provider} CLI: ${error?.message ?? error}`);
      return publicRun(run);
    }
    if (run.cancelled || disposed) return publicRun(run);
    // A launch `toSpawnTarget` refuses (a shim whose entry cannot be trusted) is not started.
    const refused = launchFailure(target);
    if (refused) {
      finish('failed', `could not start ${provider} login: ${refused}`);
      return publicRun(run);
    }
    let child;
    try {
      child = spawnImpl(target.command, target.args, {
        env: launchEnv(target, childEnv, platform),
        cwd: folder,
        windowsHide: true,
        windowsVerbatimArguments: Boolean(target.windowsVerbatimArguments),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      finish('failed', named ? `Could not start the ${provider} CLI.` : `could not start ${provider} login: ${error?.message ?? error}`);
      return publicRun(run);
    }
    run.child = child;
    run.output = collect(child);
    child.on?.('error', (error) => {
      finish('failed', named ? `Could not start the ${provider} CLI.` : `could not start ${provider} login: ${error?.message ?? error}`);
    });
    child.on?.('close', (code) => {
      if (runs.get(account.id) !== run) return;
      const output = run.output?.() ?? '';
      const detection = code === 0 && (named ? { signedIn: named.verify() } : probe(provider, folder));
      if (detection?.signedIn) {
        finish('done', null, detection);
      } else {
        finish('failed', (() => {
          if (code === 0) return 'The sign-in finished but no saved login was found in this connection.';
          if (output.includes("wasn't accepted") || output.includes('Invalid code')) return 'The code was rejected. Start sign-in again to get a new code.';
          return output.includes('already in use')
          ? 'Another sign-in is already running.'
          : 'The sign-in did not finish. Try again, or run the CLI login in a terminal.';
        })());
      }
    });
    run.timer = setTimeout(() => {
      if (!runs.has(account.id)) return;
      run.cancelled = true;
      finish('failed', 'The sign-in timed out after 10 minutes.');
      try { child.kill?.(); } catch { /* ignore */ }
    }, LOGIN_TIMEOUT);
    run.timer.unref?.();
    // Poll the output once for a sign-in URL; the CLI often prints it only
    // after the browser callback listener is up.
    const poll = setInterval(() => {
      if (runs.get(account.id) !== run) { clearInterval(poll); return; }
      const output = run.output?.() ?? '';
      const url = output.includes('https://') ? findUrl(output) : null;
      if (url && !run.url) run.url = url;
      if ((!named || provider === 'claude') && output.includes('Paste code')) run.state = 'needs-code';
    }, 250);
    poll.unref?.();
    run.poll = poll;
    // Release the poll when the process settles.
    child.on?.('close', () => clearInterval(poll));
    return publicRun(run);
  }

  function submitCode(id, code) {
    const run = runs.get(id);
    if (!run) throw fail('this account is not signing in');
    if (typeof code !== 'string' || code.trim().length === 0) throw fail('code is required');
    if (code.length > 4_096) throw fail('code is too long');
    if (/[\u0000-\u001f\u007f-\u009f]/.test(code.trim())) throw fail('paste the sign-in code on one line');
    if (run.named && (run.provider !== 'claude' || run.state !== 'needs-code')) throw fail('This sign-in did not request a code.');
    try {
      run.child?.stdin?.write(`${code.trim()}\n`);
    } catch {
      throw fail('could not pass the code to the sign-in');
    }
    return publicRun(run);
  }

  function cancel(id) {
    const run = runs.get(id);
    if (!run) return state();
    run.cancelled = true;
    run.finish('cancelled', 'Sign-in cancelled.');
    try { run.child?.kill?.(); } catch { /* ignore */ }
    return state();
  }

  function dispose() {
    disposed = true;
    for (const id of [...runs.keys()]) cancel(id);
  }

  return {
    state,
    snapshot,
    native,
    listProvider,
    importNative,
    importFolder,
    pick,
    select,
    use,
    rotate,
    rotationOrder,
    noteLimit,
    noteUsage,
    clearLimit,
    begin,
    setEnabled,
    pool,
    touch,
    recordUsage,
    markLimited,
    remove,
    startLogin,
    namedLogin(id) {
      const run = runs.get(id);
      return run?.named ? publicRun(run) : namedResults.get(id) ?? null;
    },
    namedLogins() { return [...runs.values()].filter((run) => run.named).map(publicRun); },
    submitCode,
    cancel,
    dispose,
    envFor(account) { return accountEnv(account); },
  };
}
