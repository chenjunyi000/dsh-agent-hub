/**
 * Subscription usage limits, per provider.
 *
 * Ported from PandaCode's `src-tauri/src/agent_usage.rs`,
 * `agent_usage_providers.rs` and `providers/limits.rs`. The rules there are the
 * rules here:
 *
 *  - Offline first. Nothing is spawned or fetched unless the caller injected a
 *    `fetchImpl`/`runCommand`, every read is byte capped and time bounded, and
 *    a provider whose source is not available simply says so.
 *  - Never invent numbers. A provider with no known source reports
 *    `known: false`; a known source without a login reports `signedOut`; a
 *    failed read reports `error`. None of those carries a percentage or a
 *    reset time. `windows` only ever holds values the vendor actually sent.
 *  - The module never throws into a route. Every failure is a status plus one
 *    short sentence.
 *  - Credentials stay here. A token, an Authorization header or a raw response
 *    body is never copied into a snapshot, a message, a log or the store.
 *
 * A snapshot entry looks like:
 *   {
 *     provider, known, status, plan,
 *     limits: { fiveHour?, weekly?, resetAt },   // only what the vendor sent
 *     rateLimited: boolean, resetAt: number | null,
 *     windows: [{ key, label, usedPercent, resetsAt }],
 *     lastError: string | null, message: string | null,
 *     source, dashboardUrl, checkedAt, stale, fromCache, fresh,
 *   }
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { childEnvValue, mergeChildEnv } from './child-env.js';
import { resolveOpenCodeUsageKey } from './opencode-usage-auth.js';
import { ANTIGRAVITY_USAGE_SOURCE, readAntigravityUsage } from './antigravity-usage.js';
import { readKimiUsage } from './kimi-usage.js';
import { MINIMAX_USAGE_SOURCE, readMinimaxUsage } from './minimax-usage.js';
import { VERSION } from './version.js';

export const USAGE_TTL_MS = 60_000;
/** A forced refresh is still coalesced for ten seconds, as PandaCode does. */
export const USAGE_REFRESH_TTL_MS = 10_000;
export const USAGE_TIMEOUT_MS = 8_000;
export const USAGE_MAX_BYTES = 256 * 1024;
export const USAGE_BUDGET_MS = 20_000;

/**
 * Providers this layer knows how to read. Everything else reports
 * `known: false` — including providers whose limits only exist inside their
 * own interactive session.
 */
export const USAGE_PROVIDERS = Object.freeze([
  'claude', 'codex', 'kimi', 'glm', 'opencode', 'antigravity', 'grok', 'mimo',
  'pi', 'deepseek', 'commandcode', 'cline', 'kilo', 'omp', 'github-copilot',
  'muse', 'devin', 'zcode', 'hermes', 'harbor', 'minimax',
]);

/** Vendors with a fixed, documented, read-only usage endpoint. */
const HTTP_SOURCES = Object.freeze({
  glm: {
    label: 'Z.AI Coding Plan quota API',
    url: 'https://api.z.ai/api/monitor/usage/quota/limit',
    dashboardUrl: 'https://z.ai/manage-apikey/subscription',
    authorization: (key) => key,
  },
  deepseek: {
    label: 'DeepSeek balance API',
    url: 'https://api.deepseek.com/user/balance',
    dashboardUrl: 'https://platform.deepseek.com/usage',
    authorization: (key) => `Bearer ${key}`,
  },
  opencode: {
    label: 'OpenCode Go usage API',
    url: 'https://opencode.ai/zen/go/v1/usage',
    dashboardUrl: 'https://opencode.ai/zen',
    authorization: (key) => `Bearer ${key}`,
  },
});

/** The local secret store name each endpoint reads, never logged. */
const KEY_ENV = Object.freeze({
  glm: 'ZAI_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
});

/**
 * Why a provider has no readable source here. The wording is the honest
 * answer: the limits exist, this host cannot read them.
 */
const NO_SOURCE = Object.freeze({
  grok: 'Grok does not expose subscription usage through this agent. Check your account dashboard.',
  mimo: 'MiMo does not expose account limits through this agent. View your Token Plan dashboard.',
  pi: 'Pi uses the model provider you configured for it. Check that provider’s dashboard for limits.',
  omp: 'omp uses the model provider you configured for it. Check that provider’s dashboard for limits.',
  commandcode: 'Command Code does not expose credits or limits through this agent. Check Command Code Studio.',
  cline: 'Cline does not expose credits or limits through this agent. Check your Cline account.',
  kilo: 'Kilo Code does not expose credits or limits through this agent. Check your Kilo account.',
  'github-copilot': 'GitHub Copilot CLI does not expose usage limits through this agent. Check your Copilot settings.',
  muse: 'Muse Code reports its usage windows only inside a running session. Check them with /usage in Muse Code.',
  devin: 'Devin does not expose plan limits through its ACP server. Check usage in your Devin account settings.',
  zcode: 'ZCode does not expose plan usage. Check usage in ZCode itself.',
  hermes: 'Hermes Agent does not expose usage limits through its ACP server. Check your LLM provider’s dashboard.',
  harbor: 'Harbor does not expose usage limits through this agent.',
});

const DASHBOARD = Object.freeze({
  codex: 'https://chatgpt.com/codex/settings/usage',
  claude: 'https://claude.ai/settings/usage',
  glm: 'https://z.ai/manage-apikey/subscription',
  deepseek: 'https://platform.deepseek.com/usage',
  opencode: 'https://opencode.ai/zen',
  kimi: 'https://www.kimi.com/code/console',
  minimax: 'https://platform.minimaxi.com/',
  mimo: 'https://platform.xiaomimimo.com/token-plan',
  grok: 'https://grok.com',
  cline: 'https://app.cline.bot',
  kilo: 'https://app.kilo.ai',
  commandcode: 'https://commandcode.ai/studio',
});

const PLAN_NAMES = Object.freeze({
  free: 'Free',
  plus: 'Plus',
  pro: 'Pro',
  max: 'Max',
  team: 'Team',
  business: 'Business',
  enterprise: 'Enterprise',
  edu: 'Edu',
  go: 'Go',
});

function planName(value) {
  if (typeof value !== 'string') return null;
  return PLAN_NAMES[value.trim().toLowerCase()] ?? null;
}

function numberAt(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const parsed = typeof value === 'number' ? value : Number(value.trim() === '' ? NaN : value);
  return Number.isFinite(parsed) ? parsed : null;
}

function percentAt(value) {
  const parsed = numberAt(value);
  return parsed === null ? null : Math.min(100, Math.max(0, parsed));
}

/** Vendor Unix seconds → milliseconds. Out-of-range values are dropped. */
function secondsAt(value) {
  const seconds = numberAt(value);
  if (seconds === null || !(seconds > 0) || seconds > 253_402_300_799) return null;
  return Math.round(seconds * 1000);
}

/** Vendor ISO timestamp → milliseconds. A short or odd string is no timestamp. */
function isoAt(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length < 20 || trimmed.length > 40) return null;
  if (!/^[0-9T:.+Z-]+$/.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

function windowOf(key, label, usedPercent, resetsAt = null) {
  if (usedPercent === null) return null;
  return { key: key ?? null, label, usedPercent, resetsAt: resetsAt ?? null };
}

function shortText(value, maxLength = 160) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, maxLength);
}

/** The public shape, so a caller can never see an internal failure mode. */
function entry(provider, fields = {}) {
  const windows = Array.isArray(fields.windows) ? fields.windows.filter(Boolean) : [];
  const at = fields.checkedAt ?? 0;
  const limits = {};
  const fiveHour = windows.find((window) => window.key === 'fiveHour');
  const weekly = windows.find((window) => window.key === 'weekly');
  if (fiveHour) limits.fiveHour = { usedPercent: fiveHour.usedPercent, resetsAt: fiveHour.resetsAt ?? null, label: fiveHour.label };
  if (weekly) limits.weekly = { usedPercent: weekly.usedPercent, resetsAt: weekly.resetsAt ?? null, label: weekly.label };
  const upcoming = windows
    .map((window) => window.resetsAt)
    .filter((value) => Number.isFinite(value) && value > at && value > 0);
  const resetAt = upcoming.length > 0 ? Math.min(...upcoming) : null;
  limits.resetAt = resetAt;
  const rateLimited = windows.some((window) => window.usedPercent >= 100);
  const status = typeof fields.status === 'string' ? fields.status : 'unavailable';
  const messageLimit = provider === 'deepseek' && status === 'ready' ? 512 : 160;
  const message = shortText(fields.message, messageLimit) || null;
  return {
    provider,
    known: fields.known === true,
    status,
    plan: fields.plan ?? null,
    limits,
    rateLimited,
    resetAt,
    windows: windows.map((window) => ({
      key: window.key ?? null,
      label: window.label,
      usedPercent: window.usedPercent,
      resetsAt: window.resetsAt ?? null,
    })),
    lastError: status === 'error' ? (message ?? 'The usage check failed.') : null,
    message,
    source: fields.source ?? null,
    dashboardUrl: fields.dashboardUrl ?? null,
    checkedAt: at,
    stale: fields.stale === true,
    fromCache: fields.fromCache === true,
    fresh: false,
  };
}

const LOCAL_USAGE_SOURCES = Object.freeze({
  claude: 'Claude OAuth usage',
  codex: 'Codex account service',
  kimi: 'Kimi Code usage API',
  antigravity: ANTIGRAVITY_USAGE_SOURCE,
  minimax: MINIMAX_USAGE_SOURCE,
});

const usageSource = provider => HTTP_SOURCES[provider]?.label ?? LOCAL_USAGE_SOURCES[provider];

function uncheckedEntry(provider) {
  const source = usageSource(provider);
  if (typeof source === 'string') {
    return entry(provider, {
      known: true,
      status: 'unchecked',
      source,
      dashboardUrl: DASHBOARD[provider] ?? null,
      message: 'Usage has not been read yet.',
    });
  }
  return entry(provider, {
    known: false,
    status: 'unsupported',
    dashboardUrl: DASHBOARD[provider] ?? null,
    message: NO_SOURCE[provider] ?? 'Usage limits are not available for this provider.',
  });
}

/** A file read that is bounded and never throws. */
function readBounded(file, limit = USAGE_MAX_BYTES) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return { ok: false, status: 'unavailable', message: 'The saved login is not a readable file.' };
    if (stat.size > limit) return { ok: false, status: 'unavailable', message: 'The saved login file is too large to read safely.' };
    return { ok: true, text: fs.readFileSync(file, 'utf8') };
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, status: 'signedOut', message: 'No saved login was found for this provider.' };
    return { ok: false, status: 'unavailable', message: 'The saved login could not be read. Check the provider’s configuration.' };
  }
}

function claudeConfigDir(env) {
  const configured = childEnvValue(env, 'CLAUDE_CONFIG_DIR')?.trim();
  if (configured) return path.isAbsolute(configured) ? configured : null;
  return path.join(os.homedir(), '.claude');
}

function claudeOverride(read) {
  const value = name => {
    const entry = read(name);
    return typeof entry === 'string' ? entry.trim() : '';
  };
  return ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_CUSTOM_HEADERS',
    'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_PROFILE', 'ANTHROPIC_FEDERATION_RULE_ID',
    'ANTHROPIC_IDENTITY_TOKEN_FILE'].some(name => value(name))
    || ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']
      .some(name => !['', '0', 'false'].includes(value(name).toLowerCase()))
    || !['', 'https://api.anthropic.com', 'https://api.anthropic.com/'].includes(value('ANTHROPIC_BASE_URL'));
}

function claudeSettings(config) {
  const saved = readBounded(path.join(config, 'settings.json'));
  if (!saved.ok) {
    if (saved.status === 'signedOut') return {};
    throw new Error('Claude settings could not be read.');
  }
  const parsed = JSON.parse(saved.text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Claude settings could not be read.');
  }
  return parsed;
}

/**
 * The Claude Code login, read the same way PandaCode reads it: only the
 * documented fields, never the refresh token, and only with the `user:profile`
 * scope that can read subscription usage.
 */
function claudeCredential(config, at) {
  const file = path.join(config, '.credentials.json');
  const read = readBounded(file);
  if (!read.ok) return read;
  let value;
  try {
    value = JSON.parse(read.text);
  } catch {
    return { ok: false, status: 'unavailable', message: 'Claude’s saved login could not be read. Check its configuration.' };
  }
  const oauth = value && typeof value === 'object' ? value.claudeAiOauth : null;
  const token = typeof oauth?.accessToken === 'string' ? oauth.accessToken : '';
  if (token.length === 0 || token.length > 16_384 || !/^[\x21-\x7e]+$/.test(token)) {
    return { ok: false, status: 'unavailable', message: 'No readable Claude login was found. Open Claude Code to verify its sign-in.' };
  }
  const expiresAt = numberAt(oauth?.expiresAt);
  if (expiresAt !== null && expiresAt <= at) {
    return { ok: false, status: 'signedOut', message: 'The saved Claude login has expired. Open Claude Code to sign in again, then refresh.' };
  }
  const scopes = Array.isArray(oauth?.scopes) ? oauth.scopes : [];
  if (!scopes.includes('user:profile')) {
    return { ok: false, status: 'unavailable', message: 'This Claude credential cannot read subscription usage. Sign in with Claude Code instead of an inference-only setup token.' };
  }
  return { ok: true, token, plan: planName(oauth?.subscriptionType), source: 'Claude Code login · local credential file' };
}

const CLAUDE_WINDOWS = Object.freeze([
  ['five_hour', 'fiveHour', '5 hours'],
  ['seven_day', 'weekly', 'Weekly'],
  ['seven_day_opus', null, 'Weekly · Opus'],
  ['seven_day_sonnet', null, 'Weekly · Sonnet'],
  ['seven_day_oauth_apps', null, 'Weekly · OAuth apps'],
]);

function claudeWindows(value) {
  const windows = [];
  for (const [field, key, label] of CLAUDE_WINDOWS) {
    const used = percentAt(value?.[field]?.utilization);
    windows.push(windowOf(key, label, used, isoAt(value?.[field]?.resets_at)));
  }
  for (const scoped of Array.isArray(value?.limits) ? value.limits.slice(0, 16) : []) {
    if (scoped?.kind !== 'weekly_scoped' || scoped?.is_active === false) continue;
    const used = percentAt(scoped?.percent);
    const model = shortText(scoped?.scope?.model?.display_name).slice(0, 64);
    if (used === null || model.length === 0) continue;
    const label = `Weekly · ${model}`;
    if (windows.some((window) => window && window.label === label)) continue;
    windows.push(windowOf(null, label, used, isoAt(scoped?.resets_at)));
  }
  if (value?.extra_usage?.is_enabled === true) {
    windows.push(windowOf(null, 'Extra usage budget', percentAt(value.extra_usage.utilization), null));
  }
  return windows;
}

const CODEX_DURATIONS = Object.freeze([
  [10_080, 'Weekly', 'weekly'],
  [300, '5 hours', 'fiveHour'],
]);

function codexWindowLabel(name, minutes) {
  const known = CODEX_DURATIONS.find(([duration]) => duration === minutes);
  if (known) return `${name} · ${known[1]}`;
  if (Number.isFinite(minutes) && minutes > 0) {
    if (minutes % 1440 === 0) return `${name} · ${minutes / 1440} days`;
    if (minutes % 60 === 0) return `${name} · ${minutes / 60} hours`;
    return `${name} · ${minutes} minutes`;
  }
  return name;
}

function codexWindowKey(minutes) {
  return CODEX_DURATIONS.find(([duration]) => duration === minutes)?.[2] ?? null;
}

function codexWindows(limits) {
  const windows = [];
  const buckets = limits?.rateLimitsByLimitId && typeof limits.rateLimitsByLimitId === 'object' && Object.keys(limits.rateLimitsByLimitId).length > 0
    ? Object.values(limits.rateLimitsByLimitId).slice(0, 16)
    : [limits?.rateLimits];
  for (const bucket of buckets) {
    if (!bucket || typeof bucket !== 'object') continue;
    const name = shortText(bucket.limitName).slice(0, 64) || 'Codex';
    for (const field of ['primary', 'secondary']) {
      const window = bucket[field];
      const used = percentAt(window?.usedPercent);
      if (used === null) continue;
      const minutes = numberAt(window?.windowDurationMins);
      windows.push(windowOf(
        codexWindowKey(minutes),
        codexWindowLabel(name, minutes ?? NaN),
        used,
        secondsAt(window?.resetsAt),
      ));
    }
  }
  return windows;
}

/** Parse the JSONL a `codex app-server` probe answers with. */
function codexAnswers(stdout) {
  const answers = new Map();
  for (const line of String(stdout ?? '').split('\n').slice(0, 64)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.length > USAGE_MAX_BYTES) continue;
    let message;
    try { message = JSON.parse(trimmed); } catch { continue; }
    if (!message || typeof message !== 'object') continue;
    const id = message.id;
    if (id === 2 && message.result) answers.set('account', message.result);
    if (id === 3 && message.result) answers.set('limits', message.result);
  }
  return answers;
}

const GLM_WINDOW_LABELS = new Map([
  ['3:5', '5 hours'], ['6:1', '7 days'], ['1:7', '7 days'], ['1:1', 'Daily'], ['5:1', '1 minute'],
]);

function glmCount(value) {
  if (typeof value === 'string' && !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)) return null;
  const count = numberAt(value);
  return count !== null && count >= 0 ? count : null;
}

function glmWindows(value) {
  const windows = [];
  const entries = Array.isArray(value?.data?.limits) ? value.data.limits.slice(0, 16) : [];
  for (const item of entries) {
    const kind = item?.type;
    if (kind !== 'TOKENS_LIMIT' && kind !== 'CREDIT_LIMIT' && kind !== 'TIME_LIMIT') continue;
    const total = glmCount(item.usage);
    let used = null;
    if (total !== null && total > 0) {
      const current = glmCount(item.currentValue);
      const remaining = glmCount(item.remaining);
      const value_ = current !== null ? current : (remaining !== null && remaining <= total ? total - remaining : null);
      if (value_ !== null) used = (value_ / total) * 100;
    }
    if (used === null) used = glmCount(item.percentage);
    if (!Number.isFinite(used)) continue;
    const period = Number.isInteger(item.unit) && Number.isInteger(item.number)
      ? GLM_WINDOW_LABELS.get(`${item.unit}:${item.number}`) : null;
    const label = kind === 'TIME_LIMIT' ? 'Monthly MCP tools' : period ?? 'Coding quota';
    const reset = Number.isSafeInteger(item.nextResetTime) && item.nextResetTime > 0 ? item.nextResetTime : null;
    windows.push(windowOf(null, label, Math.min(100, used), reset));
  }
  return windows;
}

function deepseekAmount(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text.length <= 24 && /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(text) ? text : null;
}

function deepseekMessage(value) {
  if (value?.is_available === false) {
    return { ok: false, message: 'DeepSeek reports the balance is insufficient for API calls. Top up on the DeepSeek platform.' };
  }
  const parts = [];
  for (const item of Array.isArray(value?.balance_infos) ? value.balance_infos.slice(0, 4) : []) {
    const currency = typeof item?.currency === 'string' ? item.currency.trim() : '';
    const total = deepseekAmount(item?.total_balance);
    if (!/^[A-Za-z0-9]{1,8}$/.test(currency) || total === null) continue;
    const granted = deepseekAmount(item.granted_balance);
    const toppedUp = deepseekAmount(item.topped_up_balance);
    const breakdown = [granted === null ? null : 'granted ' + granted, toppedUp === null ? null : 'topped up ' + toppedUp].filter(Boolean);
    parts.push(`${total} ${currency}${breakdown.length ? ' (' + breakdown.join(', ') + ')' : ''}`);
  }
  if (parts.length === 0) return { ok: false, message: 'DeepSeek did not return a readable balance. Check the DeepSeek platform.' };
  return { ok: true, message: `Balance ${parts.join(' · ')}.` };
}

function opencodeWindows(value) {
  const windows = [];
  for (const [field, key, label] of [
    ['rolling', 'fiveHour', 'Go · 5 hours'],
    ['weekly', 'weekly', 'Go · 7 days'],
    ['monthly', null, 'Go · Monthly'],
  ]) {
    const item = value?.usage?.[field];
    if (item?.status !== 'ok' && item?.status !== 'rate-limited') continue;
    windows.push(windowOf(key, label, percentAt(item?.percent), isoAt(item?.resetsAt)));
  }
  return windows;
}

/**
 * createUsage({ store, secrets, connections, env, now, fetchImpl, runCommand, ttlMs,
 *   refreshTtlMs, timeoutMs, providers }) → usage manager
 *
 * `runCommand({ command, args, stdin, env, timeoutMs })` must resolve
 * `{ stdout }` for one bounded one-shot probe of `codex app-server` (the only
 * provider without an HTTP endpoint). Without it Codex reports `unavailable`
 * instead of guessing.
 *
 * `fetchImpl(url, init) → Response` is the injected HTTP client. Without it
 * every HTTP provider reports `unavailable`.
 */
export function createUsage({
  store = null,
  secrets = null,
  connections = null,
  env = process.env,
  environmentFor = null,
  now = () => Date.now(),
  fetchImpl = globalThis.fetch,
  runCommand = null,
  antigravityUsage = readAntigravityUsage,
  ttlMs = USAGE_TTL_MS,
  refreshTtlMs = USAGE_REFRESH_TTL_MS,
  timeoutMs = USAGE_TIMEOUT_MS,
  budgetMs = USAGE_BUDGET_MS,
  concurrency = 2,
  providers = null,
} = {}) {
  const cache = new Map();
  const inflight = new Map();
  const connectionSlots = new Map();
  const preference = Array.isArray(providers) ? providers.filter((id) => typeof id === 'string') : null;
  const wallClock = () => Date.now();

  function providerList(requested = null) {
    const ids = new Set();
    const add = (value) => {
      if (typeof value !== 'string') return;
      const id = value.trim().toLowerCase().slice(0, 64);
      if (id.length > 0) ids.add(id);
    };
    for (const id of preference ?? []) add(id);
    for (const id of requested ?? []) add(id);
    if (ids.size === 0) {
      add('claude');
      add('codex');
      add('kimi');
      add('antigravity');
      add('minimax');
      try {
        for (const row of store?.get?.()?.providers ?? []) add(row?.id);
      } catch {
        // A broken store must not hide the two built-in rows.
      }
    }
    return [...ids].slice(0, 16);
  }

  function configuredEnv(provider) {
    return mergeChildEnv(process.platform, env, environmentFor?.(provider));
  }

  function secret(name, shell) {
    try {
      const saved = storedSecret(name);
      if (typeof saved === 'string' && saved.trim().length > 0) return saved.trim();
    } catch {
      // Fall through to the environment.
    }
    const fromEnv = childEnvValue(shell, name);
    return typeof fromEnv === 'string' && fromEnv.trim().length > 0 ? fromEnv.trim() : '';
  }

  function storedSecret(name) {
    return !secrets?.source || secrets.source(name) === 'saved' ? secrets?.get?.(name) : null;
  }

  async function getJson(url, headers) {
    if (typeof fetchImpl !== 'function') {
      return { ok: false, status: 'unavailable', message: 'This host has no HTTP client for usage limits.' };
    }
    let timer = null;
    try {
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      if (controller) {
        timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
        timer.unref?.();
      }
      const response = await fetchImpl(url, {
        method: 'GET',
        headers: { accept: 'application/json', ...headers },
        redirect: 'error',
        signal: controller?.signal,
      });
      const status = numberAt(response?.status) ?? 0;
      if (status === 401) return { ok: false, status: 'signedOut', message: 'The saved login has expired or was rejected. Sign in again and refresh.' };
      if (status === 403) return { ok: false, status: 'unavailable', message: 'This account does not allow reading usage limits.' };
      if (status === 429) return { ok: false, status: 'error', message: 'The usage service is rate limited. Try again later.' };
      if (!response || status === 0 || status >= 400) {
        return { ok: false, status: 'error', message: 'The usage service could not be reached. Try again later.' };
      }
      const raw = typeof response.text === 'function' ? await response.text() : '';
      if (typeof raw !== 'string' || raw.length > USAGE_MAX_BYTES) {
        return { ok: false, status: 'error', message: 'The usage service returned an unreadable response.' };
      }
      try {
        return { ok: true, value: JSON.parse(raw) };
      } catch {
        return { ok: false, status: 'error', message: 'The usage service returned an unreadable response.' };
      }
    } catch {
      return { ok: false, status: 'error', message: 'The usage service could not be reached. Try again later.' };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function claudeUsage(shell) {
    const at = now();
    const scope = { known: true, source: 'Claude Code login', dashboardUrl: DASHBOARD.claude, checkedAt: at };
    const unavailable = message => entry('claude', { ...scope, status: 'unavailable', message });
    const config = claudeConfigDir(shell);
    if (!config) return unavailable('Use an absolute CLAUDE_CONFIG_DIR path to read Claude subscription limits.');
    let settings;
    try { settings = claudeSettings(config); } catch {
      return unavailable('Claude’s settings could not be read.');
    }
    if ((typeof settings.apiKeyHelper === 'string' && settings.apiKeyHelper.trim())
      || claudeOverride(name => childEnvValue(shell, name)) || claudeOverride(name => childEnvValue(settings.env, name))) {
      return unavailable('Claude uses an API key, custom endpoint, or environment credentials. Subscription limits are unavailable for this configuration.');
    }
    const credential = claudeCredential(config, at);
    if (!credential.ok) {
      return entry('claude', {
        known: true,
        status: credential.status,
        message: credential.message,
        source: 'Claude Code login',
        dashboardUrl: DASHBOARD.claude,
        checkedAt: at,
      });
    }
    const answer = await getJson('https://api.anthropic.com/api/oauth/usage', {
      authorization: `Bearer ${credential.token}`,
      'anthropic-beta': 'oauth-2025-04-20',
    });
    if (!answer.ok) {
      return entry('claude', {
        known: true,
        status: answer.status,
        message: answer.message,
        plan: credential.plan,
        source: credential.source,
        dashboardUrl: DASHBOARD.claude,
        checkedAt: at,
      });
    }
    const windows = claudeWindows(answer.value).filter(Boolean);
    return entry('claude', {
      known: true,
      status: windows.length > 0 ? 'ready' : 'unavailable',
      message: windows.length > 0 ? null : 'Claude did not report subscription usage limits.',
      plan: credential.plan,
      windows,
      source: credential.source,
      dashboardUrl: DASHBOARD.claude,
      checkedAt: now(),
    });
  }

  async function codexUsage() {
    const at = now();
    const source = 'Codex account service';
    if (typeof runCommand !== 'function') {
      return entry('codex', {
        known: true,
        status: 'unavailable',
        message: 'Codex reports its limits through its own app-server; add a bounded CLI probe to read them here.',
        source,
        dashboardUrl: DASHBOARD.codex,
        checkedAt: at,
      });
    }
    const request = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, params });
    const stdin = [
      request(1, 'initialize', { clientInfo: { name: 'dsh-agent-deck', version: VERSION } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'initialized' }),
      request(2, 'account/read', { refreshToken: false }),
      request(3, 'account/rateLimits/read', { excludeResetCreditDetails: true }),
      '',
    ].join('\n');
    let stdout = '';
    try {
      const answer = await runCommand({ command: 'codex', args: ['app-server'], stdin, env, timeoutMs });
      stdout = typeof answer?.stdout === 'string' ? answer.stdout : '';
    } catch {
      return entry('codex', {
        known: true,
        status: 'error',
        message: 'Codex could not read the current account. Check its sign-in status and refresh.',
        source,
        dashboardUrl: DASHBOARD.codex,
        checkedAt: now(),
      });
    }
    const answers = codexAnswers(stdout);
    const account = answers.get('account')?.account ?? null;
    const type = typeof account?.type === 'string' ? account.type : '';
    if (type === 'apiKey' || type === 'amazonBedrock') {
      return entry('codex', {
        known: true,
        status: 'unavailable',
        message: 'Codex is using API credentials. ChatGPT subscription limits do not apply.',
        source,
        dashboardUrl: DASHBOARD.codex,
        checkedAt: now(),
      });
    }
    if (type !== 'chatgpt') {
      return entry('codex', {
        known: true,
        status: 'signedOut',
        message: 'Sign in to Codex to view subscription usage.',
        source,
        dashboardUrl: DASHBOARD.codex,
        checkedAt: now(),
      });
    }
    const windows = codexWindows(answers.get('limits') ?? {}).filter(Boolean);
    return entry('codex', {
      known: true,
      status: windows.length > 0 ? 'ready' : 'unavailable',
      message: windows.length > 0 ? null : 'Codex did not report subscription usage limits.',
      plan: planName(account?.planType),
      windows,
      source,
      dashboardUrl: DASHBOARD.codex,
      checkedAt: now(),
    });
  }

  async function httpUsage(provider) {
    const descriptor = HTTP_SOURCES[provider];
    const at = now();
    const shell = configuredEnv(provider);
    let key;
    try {
      key = provider === 'opencode'
        ? await resolveOpenCodeUsageKey({
          env: shell, savedKey: storedSecret('OPENCODE_API_KEY'),
        })
        : secret(KEY_ENV[provider], shell);
    } catch (error) {
      if (error.code !== 'OPENCODE_USAGE_AUTH_UNAVAILABLE') throw error;
      return entry(provider, {
        known: true, status: 'unavailable', message: error.message, source: descriptor.label,
        dashboardUrl: descriptor.dashboardUrl, checkedAt: at,
      });
    }
    if (!key) {
      return entry(provider, {
        known: true,
        status: 'signedOut',
        message: provider === 'opencode'
          ? 'Sign in to OpenCode Go or Zen to read Go subscription limits.'
          : 'Add this account’s key in Settings → Providers to read its limits.',
        source: descriptor.label,
        dashboardUrl: descriptor.dashboardUrl,
        checkedAt: at,
      });
    }
    const answer = await getJson(descriptor.url, { authorization: descriptor.authorization(key) });
    if (!answer.ok) {
      return entry(provider, {
        known: true,
        status: answer.status,
        message: answer.message,
        source: descriptor.label,
        dashboardUrl: descriptor.dashboardUrl,
        checkedAt: at,
      });
    }
    if (provider === 'glm') {
      const refused = answer.value?.success === false
        || (answer.value?.code !== undefined && answer.value.code !== null && answer.value.code !== 200 && answer.value.code !== 0);
      if (refused) {
        return entry(provider, {
          known: true,
          status: 'unavailable',
          message: 'Z.AI could not return Coding Plan limits. Check the account dashboard.',
          source: descriptor.label,
          dashboardUrl: descriptor.dashboardUrl,
          checkedAt: now(),
        });
      }
      const windows = glmWindows(answer.value).filter(Boolean);
      return entry(provider, {
        known: true,
        status: windows.length > 0 ? 'ready' : 'unavailable',
        message: windows.length > 0 ? null : 'Z.AI did not report Coding Plan limits.',
        windows,
        source: descriptor.label,
        dashboardUrl: descriptor.dashboardUrl,
        checkedAt: now(),
      });
    }
    if (provider === 'deepseek') {
      const balance = deepseekMessage(answer.value);
      return entry(provider, {
        known: true,
        status: balance.ok ? 'ready' : 'unavailable',
        message: balance.message,
        source: descriptor.label,
        dashboardUrl: descriptor.dashboardUrl,
        checkedAt: now(),
      });
    }
    const windows = opencodeWindows(answer.value).filter(Boolean);
    return entry(provider, {
      known: true,
      status: windows.length > 0 ? 'ready' : 'unavailable',
      plan: windows.length > 0 ? 'OpenCode Go' : null,
      message: windows.length > 0
        ? 'These limits apply to OpenCode Go. Other connected providers have separate limits.'
        : 'OpenCode did not report Go usage limits.',
      windows,
      source: descriptor.label,
      dashboardUrl: descriptor.dashboardUrl,
      checkedAt: now(),
    });
  }

  /** Never throws: every adapter failure becomes an entry. */
  async function probe(provider) {
    try {
      if (provider === 'claude') return await claudeUsage(configuredEnv(provider));
      if (provider === 'codex') return await codexUsage();
      if (provider === 'kimi' || provider === 'antigravity') {
        const shell = configuredEnv(provider);
        const fields = provider === 'kimi'
          ? await readKimiUsage({ env: shell, now: now(), getJson })
          : await antigravityUsage(shell);
        return entry(provider, { source: usageSource(provider), ...fields, known: true, checkedAt: now() });
      }
      if (provider === 'minimax') {
        const fields = await readMinimaxUsage({ env: configuredEnv(provider), now: now(), getJson });
        return entry(provider, { ...fields, known: true, checkedAt: now() });
      }
      if (HTTP_SOURCES[provider]) return await httpUsage(provider);
      return uncheckedEntry(provider);
    } catch {
      return entry(provider, {
        known: typeof usageSource(provider) === 'string',
        status: 'error',
        message: 'The usage check failed.',
        dashboardUrl: DASHBOARD[provider] ?? null,
        checkedAt: now(),
      });
    }
  }

  function cachedEntry(provider, key = provider) {
    const saved = cache.get(key);
    if (!saved) return uncheckedEntry(provider);
    const fresh = now() - (saved.checkedAt ?? 0) < ttlMs;
    return { ...saved, fromCache: true, fresh };
  }

  /** Read one provider, honouring the TTL; a forced read is still coalesced. */
  async function get(provider, { force = false, refresh = false } = {}) {
    const id = typeof provider === 'string' ? provider.trim().toLowerCase() : '';
    if (id.length === 0) return uncheckedEntry('unknown');
    return getEntry(id, id, () => probe(id), force || refresh);
  }

  function getEntry(id, key, load, refresh) {
    const saved = cache.get(key);
    const ttl = refresh ? refreshTtlMs : ttlMs;
    if (saved && now() - (saved.checkedAt ?? 0) < ttl) return { ...saved, fromCache: true, fresh: true };
    const pending = inflight.get(key);
    if (pending) return pending;
    const promise = (async () => {
      const next = await load();
      const previous = saved;
      let merged = next;
      // A failed refresh keeps the last real numbers, marked stale, rather
      // than replacing them with an empty card.
      if (next.status === 'error' && previous && previous.windows.length > 0) {
        merged = { ...previous, stale: true, observedAt: previous.observedAt ?? previous.checkedAt,
          message: next.message, lastError: next.message, checkedAt: now() };
      }
      merged.fromCache = false;
      merged.fresh = true;
      if (inflight.get(key) === promise) cache.set(key, merged);
      return merged;
    })().catch(() => entry(id, { status: 'error', message: 'The usage check failed.', known: typeof usageSource(id) === 'string', checkedAt: now() }))
      .finally(() => { if (inflight.get(key) === promise) inflight.delete(key); });
    inflight.set(key, promise);
    return promise;
  }

  function invalidateConnection(id) {
    const slot = connectionSlots.get(id);
    if (!slot) return;
    cache.delete(slot);
    inflight.delete(slot);
    connectionSlots.delete(id);
  }

  async function connection(connectionId, { revision = null, refresh = false } = {}) {
    const find = () => connections?.list().connections.find(row => row.id === connectionId && row.provider === 'claude');
    const row = find();
    if (!row) return null;
    if (revision !== null && row.revision !== revision) return { changed: true };
    let slot = connectionSlots.get(connectionId);
    if (slot?.revision !== row.revision) {
      invalidateConnection(connectionId);
      slot = { revision: row.revision };
      connectionSlots.set(connectionId, slot);
    }
    const read = () => {
      let launch;
      try {
        launch = connections.launch(row);
      } catch {
        return entry('claude', { known: true, status: 'unavailable', checkedAt: now(),
          message: 'The saved connection settings could not be read. Check the connection in Settings.' });
      }
      return claudeUsage(mergeChildEnv(process.platform, configuredEnv('claude'), launch.env));
    };
    const usage = refresh ? await getEntry('claude', slot, read, true) : cachedEntry('claude', slot);
    const latest = find();
    if (!latest) return null;
    if (latest.revision !== row.revision || connectionSlots.get(connectionId) !== slot) return { changed: true };
    return { connectionId, revision: row.revision, usage };
  }

  /**
   * The last known values only, no I/O: what /overview and the status card
   * read. Entries that were never read say so.
   */
  function cached() {
    const providers_ = {};
    let updatedAt = 0;
    let ids = [];
    try { ids = providerList(); } catch { ids = []; }
    for (const provider of ids) {
      let value;
      try {
        value = cachedEntry(provider);
      } catch {
        value = entry(provider, { known: false, status: 'error', message: 'The usage cache could not be read.', checkedAt: 0 });
      }
      providers_[provider] = value;
      if (value.checkedAt > updatedAt) updatedAt = value.checkedAt;
    }
    return { updatedAt, ttlMs, refreshTtlMs, timeoutMs, providers: providers_ };
  }

  /**
   * Read every provider (or the named ones) within a wall-clock budget and a
   * small concurrency limit. A provider that could not be read keeps its last
   * known entry.
   */
  async function snapshot(options = {}) {
    const requested = Array.isArray(options.providers) ? options.providers : null;
    let ids;
    try { ids = providerList(requested); } catch { ids = []; }
    const force = options.force === true;
    const refresh = options.refresh === true;
    const started = wallClock();
    const collected = new Map();
    const queue = [...ids];
    const lanes = Math.min(Math.max(1, Math.trunc(concurrency) || 1), Math.max(1, ids.length));
    const work = async () => {
      while (queue.length > 0 && wallClock() - started < Math.max(1_000, budgetMs)) {
        const id = queue.shift();
        collected.set(id, await get(id, { force, refresh }));
      }
    };
    await Promise.all(Array.from({ length: lanes }, work));
    const providers_ = {};
    for (const id of ids) providers_[id] = collected.get(id) ?? cachedEntry(id);
    return {
      updatedAt: now(),
      ttlMs,
      refreshTtlMs,
      timeoutMs,
      providers: providers_,
    };
  }

  /** Drops one provider's cache, e.g. after a login or a settings change. */
  function invalidate(provider) {
    if (typeof provider !== 'string') return;
    const id = provider.trim().toLowerCase();
    if (id.length > 0) {
      cache.delete(id);
      inflight.delete(id);
    }
    if (id === 'claude') {
      for (const connectionId of connectionSlots.keys()) invalidateConnection(connectionId);
    }
  }

  function dispose() {
    cache.clear();
    inflight.clear();
    connectionSlots.clear();
  }

  return { snapshot, cached, get, connection, invalidateConnection, invalidate, dispose, providers: () => providerList() };
}
