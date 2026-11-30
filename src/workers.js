/**
 * Persistent CLI workers.
 *
 * A worker is one CLI process that keeps its native session id and can be
 * resumed with follow-up prompts. This is the DSH-side counterpart of
 * PandaCode's worker roster: the first turn creates the worker, later turns
 * use `claude --resume` / `codex exec resume` / the adapter's own resume flag.
 *
 * Sub-tool plumbing (P13): a worker CLI can be handed extra argv and an MCP
 * config, so the *same* process that runs a task may also carry the agent-hub
 * MCP server and dispatch/read/cancel its own children (PandaCode does this
 * host-side in architect.rs). This module only builds and validates the
 * plumbing; wiring the MCP server into `index.js` is a later wave.
 *
 *  - `start({ extraArgs })` — bounded caller argv, forwarded to
 *    `runner.run`. Only `claude` and `codex` accept it (`EXTRA_ARG_ADAPTERS`);
 *    every other verified form ends its argv with a positional prompt, so the
 *    option is ignored there instead of being mangled into the prompt.
 *  - `worker.mcp` — `{ configPath }` or `{ config }`, normalized by
 *    `normalizeMcp` (never throws) and stored on the record so a follow-up
 *    reuses it. Only a config *path* or the sanitized server definition
 *    (command, args, allowlist) is stored: `env` — where a token lives — is
 *    dropped and never reaches argv, logs or the record.
 *    Stored shape: `{ configPath: string, allowedTools?: string[] }` or
 *    `{ config: { mcpServers: { name: { command, args, allowedTools? } },
 *    allowedTools?: string[] } }`. `src/store.js::normalizeWorkerRecord` does
 *    not keep this field yet, so `read()`/`list()`/`state()` decorate the
 *    record from an in-process map; once the store whitelists `mcp`, that map
 *    is only a warm cache and persistence survives a restart.
 *  - `followup({ …, extraArgs })` also accepts per-turn argv (same bounds); it
 *    is never persisted, so a turn without it adds nothing to argv.
 *  - `mcpArgs(mcp)` reproduces the flag pair architect.js writes inline for
 *    Claude (`--mcp-config <path|json>` + `--strict-mcp-config`). A later wave
 *    should unify the two; importing architect.js here would create a cycle
 *    (index -> architect -> workers).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTurnTracking, trackFiles, trackingInstruction } from './turn-file-tools.js';
import { randomUUID } from 'node:crypto';
import { getAgent } from './catalog.js';
import { adapterSupports, normalizeConfiguredEffort, supportsResume } from './adapters.js';
import { APPROVAL_MODES, approvalModeSupported } from './approvals.js';
import { providerEnv, resolveProviderId } from './providers.js';
import { namedTeamOf, ownModelOf, resolveTeamScope, staffNamedTeam } from './store.js';
import { DEFAULT_TIMEOUT_MS, MAX_PROMPT_CHARS, MAX_TIMEOUT_MS } from './constants.js';
import { contextRecoveryPrompt } from './context-recovery.js';
import { attachClaudeTurnMcp } from './hub-mcp.js';
import { removeAgentTemp } from './acp-harnesses.js';
import { filesOf, scopeInstruction, scopesOverlap, workerCheckoutKey } from './file-scopes.js';
import { PI_RPC_HARNESSES } from './harness-drivers.js';

function messageOf(error) {
  if (!error) return 'unknown error';
  if (typeof error === 'string') return error;
  return typeof error.message === 'string' && error.message.length > 0
    ? error.message
    : String(error);
}

function fail(message) {
  const error = new Error(message);
  error.code = 'AGENT_HUB_INVALID';
  return error;
}

function promptOf(value) {
  if (typeof value !== 'string') throw fail('prompt must be a string');
  const prompt = value.trim();
  if (prompt.length === 0) throw fail('prompt must not be empty');
  if (prompt.length > MAX_PROMPT_CHARS) throw fail(`prompt must be at most ${MAX_PROMPT_CHARS} characters`);
  return prompt;
}

function timeoutOf(seconds) {
  if (seconds === undefined || seconds === null) return DEFAULT_TIMEOUT_MS;
  const value = Number(seconds);
  if (!Number.isFinite(value) || value < 1) throw fail('timeout_seconds must be at least 1');
  return Math.min(Math.trunc(value * 1000), MAX_TIMEOUT_MS);
}

function cwdOf(value, exec) {
  if (value !== undefined && value !== null && typeof value !== 'string') throw fail('cwd must be a string');
  const inherited = exec?.agent?.session?.header?.cwd;
  const chosen = typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : (typeof inherited === 'string' && inherited.length > 0 ? inherited : process.cwd());
  return path.isAbsolute(chosen) ? chosen : path.resolve(process.cwd(), chosen);
}

/* ------------------------------------------------------ extra argv / MCP */

/** Hard bounds on caller-supplied argv (see `normalizeExtraArgs`). */
export const MAX_EXTRA_ARGS = 32;
export const MAX_EXTRA_ARG_CHARS = 2_000;

/**
 * Adapters whose verified headless form tolerates extra flags appended after
 * the prompt/stdin marker, i.e. `claude` (prompt on stdin) and `codex`
 * (`exec … -` sends the prompt on stdin, flags stay flags).
 *
 * `opencode`, `pi`, `zcode`, `dsh` and `grok` end their argv with a positional
 * prompt, so appended flags would be read as prompt text: for those the option
 * is *ignored* and argv stays byte-for-byte what it was before.
 */
export const EXTRA_ARG_ADAPTERS = Object.freeze(['claude', 'codex']);

/** Adapters whose verified argv can carry an MCP config (see `mcpArgs`). */
export const MCP_ADAPTERS = Object.freeze(['claude']);

function adapterIdOf(entry) {
  if (typeof entry === 'string') return entry;
  return entry?.aliasOf ?? (typeof entry?.adapter === 'string' ? entry.adapter : null);
}

/** True when this catalog row / adapter id accepts `extraArgs`. */
export function acceptsExtraArgs(entry) {
  const id = adapterIdOf(entry);
  return typeof id === 'string' && EXTRA_ARG_ADAPTERS.includes(id);
}

/** True when this catalog row / adapter id can forward an MCP config. */
export function acceptsMcpConfig(entry) {
  const id = adapterIdOf(entry);
  return typeof id === 'string' && MCP_ADAPTERS.includes(id);
}

/**
 * normalizeExtraArgs(value) → string[] (empty for undefined/null).
 *
 * Throws `AGENT_HUB_INVALID` for anything that is not a bounded array of
 * single-line strings: not an array, more than `MAX_EXTRA_ARGS` entries, an
 * entry over `MAX_EXTRA_ARG_CHARS`, or an entry containing NUL / CR / LF.
 * An empty array means "no extra argv" and leaves the invocation untouched.
 */
export function normalizeExtraArgs(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw fail('extraArgs must be an array of strings');
  if (value.length > MAX_EXTRA_ARGS) throw fail(`extraArgs must have at most ${MAX_EXTRA_ARGS} entries`);
  return value.map((item) => {
    if (typeof item !== 'string') throw fail('extraArgs must be an array of strings');
    if (item.length > MAX_EXTRA_ARG_CHARS) {
      throw fail(`each extraArgs entry must be at most ${MAX_EXTRA_ARG_CHARS} characters`);
    }
    if (/[\u0000\r\n]/.test(item)) throw fail('extraArgs must not contain NUL or newline characters');
    return item;
  });
}

const MCP_SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_MCP_SERVERS = 32;
const MAX_MCP_TOOLS = 200;
const MAX_MCP_PATH_CHARS = 1_000;
const MAX_MCP_CONFIG_CHARS = 32_000;

function singleLine(value, max) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (text.length === 0 || text.length > max) return '';
  return /[\u0000\r\n]/.test(text) ? '' : text;
}

function stringList(value, max, maxChars) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => singleLine(item, maxChars))
    .filter((item) => item.length > 0)
    .slice(0, max);
}

/**
 * Keep only what may be stored: each stdio server's `command`, `args` and
 * `allowedTools`, plus the config-level allowlist. `env` is dropped on purpose
 * — it is the one place a token would live — so nothing secret can be persisted
 * or echoed back. Unknown shapes return null.
 */
function sanitizeMcpConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const servers = value.mcpServers ?? value.servers;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return null;
  const cleaned = {};
  for (const [name, server] of Object.entries(servers).slice(0, MAX_MCP_SERVERS)) {
    if (!MCP_SERVER_NAME.test(name)) continue;
    if (!server || typeof server !== 'object' || Array.isArray(server)) continue;
    const command = singleLine(server.command, MAX_MCP_PATH_CHARS);
    if (command.length === 0) continue;
    const row = { command, args: stringList(server.args, MAX_EXTRA_ARGS, MAX_EXTRA_ARG_CHARS) };
    const allowed = stringList(server.allowedTools, MAX_MCP_TOOLS, 300);
    if (allowed.length > 0) row.allowedTools = allowed;
    cleaned[name] = row;
  }
  if (Object.keys(cleaned).length === 0) return null;
  const config = { mcpServers: cleaned };
  const allowed = stringList(value.allowedTools, MAX_MCP_TOOLS, 300);
  if (allowed.length > 0) config.allowedTools = allowed;
  return JSON.stringify(config).length <= MAX_MCP_CONFIG_CHARS ? config : null;
}

/**
 * normalizeMcp(value) → `{ configPath }` | `{ config }` | null. Never throws.
 *
 * Accepted input:
 *  - a path string, or `{ configPath }` — used verbatim in argv;
 *  - `{ config }` (or a bare `{ mcpServers: {...} }`) in the same JSON shape
 *    architect.js writes for Claude, sanitized by `sanitizeMcpConfig`.
 * A blank path, an empty/garbage config and any non-object return null, which
 * means "no MCP": the invocation and the worker record stay exactly as before.
 */
export function normalizeMcp(value) {
  try {
    const asPath = (input, allowlist) => {
      const text = singleLine(input, MAX_MCP_PATH_CHARS);
      if (text.length === 0) return null;
      const record = { configPath: text };
      // The allowlist is not a secret and has to survive path materialization.
      const allowed = stringList(allowlist, MAX_MCP_TOOLS, 300);
      if (allowed.length > 0) record.allowedTools = allowed;
      return record;
    };
    if (typeof value === 'string') return asPath(value, null);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const fromPath = asPath(value.configPath, value.allowedTools);
    if (fromPath) return fromPath;
    const config = sanitizeMcpConfig(value.config ?? value);
    return config ? { config } : null;
  } catch {
    return null;
  }
}

/**
 * mcpArgs(mcp) → extra argv for a Claude-style CLI.
 *
 * Mirrors the inline builder in architect.js `start()`:
 * `--mcp-config <path|inline-json>` plus `--strict-mcp-config`, and
 * `--allowedTools …` when the record carries a top-level allowlist (kept even
 * after a `{ config }` record was materialized to a path). A missing or
 * unusable record returns `[]`.
 */
export function mcpArgs(mcp) {
  const record = normalizeMcp(mcp);
  if (!record) return [];
  const source = record.configPath ?? JSON.stringify(record.config);
  const args = ['--mcp-config', source, '--strict-mcp-config'];
  const allowed = record.allowedTools ?? record.config?.allowedTools;
  if (Array.isArray(allowed) && allowed.length > 0) args.push('--allowedTools', ...allowed);
  return args;
}

function isLimitSignal(result) {
  const text = [result?.error, result?.stderr, result?.output].filter((value) => typeof value === 'string').join('\n');
  return /usage limit|rate limit|quota|too many requests|429|limit reached|credit|额度|限额|额度不足/i.test(text);
}

/**
 * A worker always carries a permission mode. An unknown/absent value falls back
 * to `ask` (fail-closed) instead of silently widening access.
 */
function approvalOf(value) {
  const mode = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return APPROVAL_MODES.includes(mode) ? mode : 'ask';
}

function taskIdOf(value) {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  return id.length > 0 ? id.slice(0, 200) : null;
}

function addUsage(previous, next) {
  const before = previous && typeof previous === 'object' ? previous : {};
  const after = next && typeof next === 'object' ? next : {};
  const num = (value) => (Number.isFinite(value) && value >= 0 ? value : 0);
  return {
    inputTokens: num(before.inputTokens) + num(after.inputTokens),
    outputTokens: num(before.outputTokens) + num(after.outputTokens),
    cacheReadTokens: num(before.cacheReadTokens) + num(after.cacheReadTokens),
    cacheWriteTokens: num(before.cacheWriteTokens) + num(after.cacheWriteTokens),
    costUsd: num(before.costUsd) + num(after.costUsd),
    runs: num(before.runs) + 1,
    updatedAt: Date.now(),
  };
}

function providerOf(entry) {
  if (!entry) return null;
  return entry.id === 'codex' || entry.id === 'claude' ? entry.id : null;
}

function entryFor(state, requested) {
  const entry = getAgent(requested ?? state.defaults.agent);
  if (!entry) throw fail(`unknown agent ${JSON.stringify(requested)}`);
  if (!entry.adapter || !adapterSupports(entry)) throw fail(`${entry.name} has no verified headless adapter`);
  return entry;
}

function modelFor(state, entry, explicit) {
  if (typeof explicit === 'string' && explicit.trim().length > 0 && explicit.trim() !== 'auto') return explicit.trim();
  const sameAsDefault = entry.id === state.defaults.agent;
  return sameAsDefault ? (state.defaults.model || 'default') : (entry.models?.[0] ?? 'default');
}

/**
 * createWorkers({ store, detector, runner, secrets, accounts, now }) →
 * start/followup/cancel/read/list/dispose.
 *
 * `start({…, approval, taskId, providerId, extraArgs, mcp})` stores the first
 * four on the worker (`approval` defaults to `ask`, `taskId` to null,
 * `providerId` to the saved default when that row belongs to the agent) and
 * every turn — start or follow-up — forwards the stored mode and the provider
 * row's environment to `runner.run`.
 *
 * `extraArgs` is per-start argv: validated by `normalizeExtraArgs` (array of
 * single-line strings, ≤32 entries, ≤2000 chars each) and then forwarded as
 * `runner.run({ extraArgs })` for `claude`/`codex` only; any other adapter has
 * nowhere to put it, so it is ignored (`acceptsExtraArgs`) and never appended
 * to a positional prompt. It is deliberately not persisted.
 *
 * `mcp` is `{ configPath }` or `{ config }` (see `normalizeMcp`); it is
 * normalized never-throw and stored on the worker, so a follow-up turn reuses
 * the same server definition. `{ config }` is materialized to a 0600 JSON file
 * beside `state.json` and only that path is kept, so argv and the record never
 * carry a secret. Only `claude` can express it (`mcpArgs`); codex and the rest
 * keep the record without forwarding a flag.
 */
export function createWorkers({
  store,
  detector,
  runner,
  secrets,
  accounts,
  pooled,
  connections,
  openHostTools,
  turnChanges,
  children,
  failoverWorker,
  engine,
  mailboxBrief,
  approveWorker,
  executableOverride,
  now = () => Date.now(),
} = {}) {
  if (!store || !detector || !runner) throw new Error('createWorkers requires store, detector and runner');
  const active = new Map();
  const cancellations = new Map();
  const stoppingTurns = new Set();
  const queuedStarts = new Map();
  /**
   * worker id -> normalized MCP record. A bridge for stores whose
   * `normalizeWorkerRecord` does not keep `mcp` yet: `read()`/`list()` decorate
   * the record with it and a follow-up reuses it. Once store.js persists
   * `worker.mcp`, the stored value wins and this map is only a warm cache.
   */
  const mcpById = new Map();
  let disposed = false;

  function cloneJson(value) {
    try {
      return JSON.parse(JSON.stringify(value));
    } catch {
      return value;
    }
  }

  /** Add the current blocker and known MCP config to a worker snapshot. */
  function withMcp(record) {
    if (!record || !record.id) return record;
    const blocker = record.status === 'queued' ? startBlocker(record) : null;
    if (blocker) record = { ...record, queueReason: { kind: 'files', ...(blocker.name ? { name: blocker.name } : {}) } };
    if (record.mcp) return record;
    const known = mcpById.get(record.id);
    return known ? { ...record, mcp: cloneJson(known) } : record;
  }

  function startBlocker(worker) {
    if (worker.readOnly || worker.approval === 'plan') return null;
    const root = workerCheckoutKey(worker.cwd);
    if (!root) return null;
    const siblings = store.listWorkers(60);
    const holder = siblings.find((other) => {
      if (other.id === worker.id || other.readOnly || other.approval === 'plan'
        || workerCheckoutKey(other.cwd) !== root) return false;
      if (other.status === 'parked') return scopesOverlap(worker.files ?? [], other.files ?? []);
      return hasRunningTurn(other) && (worker.files || other.files) && scopesOverlap(worker.files ?? [], other.files ?? []);
    });
    if (holder) return holder;
    const rows = store.getSection?.('subagents');
    if (!Array.isArray(rows)) return null;
    for (const child of rows) {
      if (child?.status !== 'running' || child.readOnly || workerCheckoutKey(store.getWorker(child.parentId)?.cwd) !== root) continue;
      const files = Array.isArray(child.files) ? child.files.filter(file => typeof file === 'string') : undefined;
      if ((worker.files || files) && scopesOverlap(worker.files ?? [], files ?? [])) return child;
    }
    return null;
  }

  function hasRunningTurn(worker) {
    return worker.status === 'running' || stoppingTurns.has(worker.id);
  }

  function drainQueuedStarts() {
    if (disposed) return;
    for (const [id, start] of queuedStarts) {
      const worker = store.getWorker(id);
      if (worker?.status === 'queued' && !startBlocker(worker)) start();
    }
  }

  function awaitStart(worker, signal) {
    return new Promise((resolve) => {
      const done = (ready) => {
        queuedStarts.delete(worker.id);
        signal.removeEventListener('abort', cancelled);
        resolve(ready);
      };
      const cancelled = () => done(false);
      if (signal.aborted) { cancelled(); return; }
      queuedStarts.set(worker.id, () => done(true));
      signal.addEventListener('abort', cancelled, { once: true });
    });
  }

  function rememberMcp(id, record) {
    const normalized = normalizeMcp(record);
    if (normalized) mcpById.set(id, normalized);
    else mcpById.delete(id);
    return normalized;
  }

  /**
   * Turn a `{ config }` record into a 0600 file beside `state.json` so the
   * worker record and argv only ever hold a path. Falls back to the sanitized
   * inline definition (never throws) when the file cannot be written.
   */
  function prepareMcp(id, record) {
    if (!record) return null;
    if (record.configPath) return record;
    const allowed = stringList(record.config?.allowedTools, MAX_MCP_TOOLS, 300);
    const base = typeof store.file === 'string' && store.file.length > 0
      ? path.dirname(store.file)
      : null;
    if (!base) return record;
    const file = path.join(base, `mcp-${id}.json`);
    try {
      fs.mkdirSync(base, { recursive: true });
      fs.writeFileSync(file, JSON.stringify(record.config, null, 2), { mode: 0o600 });
      try { fs.chmodSync(file, 0o600); } catch { /* Windows */ }
      return allowed.length > 0 ? { configPath: file, allowedTools: allowed } : { configPath: file };
    } catch {
      return record;
    }
  }

  /** MCP for one turn: the turn option, else the record, else the bridge map. */
  function mcpFor(worker, explicit) {
    return normalizeMcp(explicit) ?? normalizeMcp(worker.mcp) ?? mcpById.get(worker.id) ?? null;
  }

  function latestWorkerTeamProfile(worker) {
    const sessionId = worker?.leadSessionId;
    if (!sessionId || typeof engine?.sessionTeamProfileId !== 'function') return worker?.teamProfileId;
    let latest;
    try { latest = engine.sessionTeamProfileId(sessionId); } catch {
      throw fail('Could not verify the team setup linked to this worker.');
    }
    if (worker.teamProfileId === undefined) {
      if (latest !== null) throw fail('The team setup linked to this worker changed. Start a new worker.');
      return null;
    }
    if (latest !== worker.teamProfileId) {
      throw fail('The team setup linked to this worker changed. Start a new worker.');
    }
    return worker.teamProfileId;
  }

  function stateForWorker(worker) {
    const teamProfileId = latestWorkerTeamProfile(worker);
    const scope = resolveTeamScope(store.get(), teamProfileId);
    if (scope.team) {
      const pick = staffNamedTeam(scope.team, {
        agent: worker.agent,
        model: worker.model,
        providerId: worker.providerId,
        exactProvider: true,
        effort: worker.effort,
        own: ownModelOf(scope.state, scope.team),
      });
      if (pick.provider !== worker.agent || pick.model !== worker.model) {
        throw fail('This worker model no longer matches its team roster. Start a new worker.');
      }
    }
    return scope.state;
  }

  function accountFor(provider) {
    if (!provider || !accounts) return null;
    try {
      return accounts.pick(provider);
    } catch {
      return null;
    }
  }

  function findAccount(provider, id) {
    if (!provider || !accounts) return null;
    const list = accounts.listProvider(provider);
    return list.find((account) => account.id === id) ?? null;
  }

  function supportsSubagentApproval(agent, mode) {
    const entry = getAgent(agent);
    if (!entry || !APPROVAL_MODES.includes(mode)) return false;
    if (mode === 'ask') return true;
    // Pi RPC modes stay gated on the trusted runner capability. The roster
    // bridge explicitly supports both its read-only Plan and Full policies.
    if (PI_RPC_HARNESSES.includes(entry.id)) {
      return runner.supportsSubagentApproval?.(entry, mode) === true;
    }
    return approvalModeSupported(entry.adapter, mode);
  }

  /** Modes available to ordinary worker starts/followups; Pi Plan stays roster-only. */
  function supportsApprovalMode(agent, mode) {
    const entry = getAgent(agent);
    if (!entry || !APPROVAL_MODES.includes(mode)) return false;
    const trustedRunner = PI_RPC_HARNESSES.includes(entry.id)
      && runner.supportsSubagentApproval?.(entry, mode) === true;
    return approvalModeSupported(entry.adapter, mode, { trustedRunner });
  }

  function isRosterTask(taskId) {
    if (!taskId) return false;
    const rows = store.getSection?.('subagents');
    return Array.isArray(rows) && rows.some((row) => row?.id === taskId);
  }

  function checkSubagentApproval(entry, mode) {
    if (!supportsSubagentApproval(entry.id, mode)) {
      throw fail(`${entry.name} does not support approval mode "${mode}" on the subagent runner`);
    }
  }

  async function runTurn(worker, prompt, {
    timeoutMs, signal, mcp = null, extraArgs = [], reviewed = null, requireSubagentApproval = false,
  } = {}) {
    if (signal?.aborted) {
      children?.stop(worker.id);
      return store.updateWorker(worker.id, { status: 'cancelled', runId: null, failoverPending: false });
    }
    const state = stateForWorker(worker);
    const entry = entryFor(state, worker.agent);
    const mode = approvalOf(worker.approval);
    // Roster linkage also survives a restart when an interrupted turn is retried.
    const rosterTurn = requireSubagentApproval || isRosterTask(worker.taskId);
    if (rosterTurn) checkSubagentApproval(entry, mode);
    else if (PI_RPC_HARNESSES.includes(entry.id) && mode !== 'ask' && !supportsApprovalMode(entry.id, mode)) {
      throw fail(`${entry.name} does not support approval mode "${mode}" on this runner`);
    }
    const executableAgent = entry.aliasOf ?? entry.id;
    const detection = detector.get(executableAgent);
    const command = executableOverride?.(executableAgent) ?? (detection?.installed ? detection.path : null);
    const target = command ? { ...entry, command } : entry;
    const provider = providerEnv(state, secrets, entry.id, worker.providerId, { roster: Boolean(namedTeamOf(state)) });
    const connectionEpoch = connections?.contextEpoch(worker.id) ?? null;
    if (worker.failoverPending && (worker.connectionEpoch ?? null) !== connectionEpoch) {
      children?.stop(worker.id);
      return store.updateWorker(worker.id, { status: 'failed', runId: null, failoverPending: false, error: 'The worker connection changed before its retry.' });
    }
    const recovering = Boolean(worker.sessionId && (worker.connectionEpoch ?? null) !== connectionEpoch);
    const managed = recovering || worker.connectionManaged || pooled?.manages(entry.id, worker.id);
    let account = findAccount(providerOf(entry), worker.accountId);
    if (!managed) {
      if (!account || account.limitedUntil > now()) account = accountFor(providerOf(entry));
      if (account) accounts.touch(account);
    }
    const accountEnv = account ? accounts.envFor(account) : null;
    const env = managed || !accountEnv ? provider.env : { ...provider.env, ...accountEnv };
    const runId = `wrun-${randomUUID().slice(0, 12)}`;
    store.updateWorker(worker.id, {
      status: 'running',
      runId,
      queuedStart: null,
      failoverPending: false,
      error: null,
      liveOutput: '',
      updatedAt: now(),
      accountId: account?.id ?? null,
      providerId: namedTeamOf(state) ? worker.providerId : provider.provider?.id ?? worker.providerId ?? null,
    });
    children?.starting(worker.id);
    let live = '';
    let bearer;
    let lastFlush = 0;
    const flush = (force = false) => {
      if (disposed) return;
      const at = now();
      if (!force && at - lastFlush < 800) return;
      lastFlush = at;
      store.updateWorker(worker.id, { liveOutput: live.slice(-12_000), updatedAt: at });
    };
    const onEvent = (event) => {
      if (event?.type === 'stdout' || event?.type === 'stderr') {
        live = (live + String(event.text ?? '')).slice(-24_000);
        if (bearer) live = live.replaceAll(bearer, '[redacted]');
        flush();
      }
    };
    // Extra argv is per turn and never stored: MCP flags first (they are fixed
    // by the record), then the caller's bounded argv. An adapter that cannot
    // express either gets nothing, so its argv stays byte-identical.
    const passthrough = [];
    const mcpRecord = mcpFor(worker, mcp);
    let result;
    let mcpServer;
    let temporary;
    const changeContext = { sessionId: worker.id, cwd: worker.cwd, turn: (worker.turns ?? 0) + 1 };
    const tracking = createTurnTracking(turnChanges, changeContext);
    try {
      if (openHostTools) mcpServer = await openHostTools(entry, worker, mcpRecord, runId, tracking);
      if (acceptsMcpConfig(entry) || (entry.aliasOf === 'claude' && mcpServer?.type === 'http')) {
        if (mcpServer?.type === 'http') {
          bearer = mcpServer.headers.find(({ name }) => name === 'Authorization')?.value.slice(7);
          temporary = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agent-hub-worker-mcp-'));
          const attached = await attachClaudeTurnMcp(mcpServer, path.join(temporary, 'mcp.json'));
          passthrough.push(...attached.extraArgs);
        } else if (mcpServer === undefined && mcpRecord) {
          passthrough.push(...mcpArgs(mcpRecord));
        }
      }
      if (extraArgs.length > 0 && acceptsExtraArgs(entry)) passthrough.push(...extraArgs);
      if (disposed) return null;
      if ((connections?.contextEpoch(worker.id) ?? null) !== connectionEpoch) throw fail('The worker connection changed before launch. Send the message again.');
      const latestState = stateForWorker(store.getWorker(worker.id) ?? worker);
      const roster = Boolean(namedTeamOf(latestState));
      const latestProvider = providerEnv(latestState, secrets, entry.id, worker.providerId, { roster });
      const launchEnv = roster ? { ...latestProvider.env, ...(managed ? null : accountEnv) } : env;
      const fileBrief = worker.files || worker.readOnly ? scopeInstruction(worker.files ?? [], worker.readOnly === true) : '';
      const request = [prompt, worker.failoverPending ? children?.existingBrief?.(worker.id) : ''].filter(Boolean).join('\n\n');
      const task = [fileBrief, mailboxBrief?.(worker), mcpServer?.tools?.includes(trackFiles) ? trackingInstruction : '', request].filter(Boolean).join('\n\n');
      const historyIndex = worker.transcript.findLastIndex((entry) => entry.role === 'user' && entry.text === prompt);
      const history = worker.transcript.slice(0, historyIndex < 0 ? -1 : historyIndex);
      const claude = entry.adapter === 'claude' || entry.aliasOf === 'claude';
      const approve = claude && worker.leadSessionId ? approveWorker?.(worker.leadSessionId, signal) : null;
      result = await runner.run({
        id: runId,
        entry: target,
        prompt: recovering || worker.failoverPending ? contextRecoveryPrompt(history, task) : task,
        model: worker.model,
        // The stored reasoning effort is reused on every turn; unknown -> null.
        effort: normalizeConfiguredEffort(entry.id, worker.effort),
        cwd: worker.cwd,
        timeoutMs,
        signal,
        env: launchEnv,
        resumeSessionId: recovering ? null : worker.sessionId,
        ...(pooled ? { connectionTaskId: worker.id } : {}),
        ...(managed && accountEnv ? { legacyAccountEnv: accountEnv } : {}),
        // The worker's stored mode is the only source: a follow-up turn must not
        // silently escalate access.
        approval: mode,
        ...(PI_RPC_HARNESSES.includes(entry.id) && mode !== 'ask' ? { requireSubagentApproval: true } : {}),
        ...(claude ? { liveInput: true, permissionPrompt: Boolean(approve), ...(approve ? { approve } : {}),
          hookEvents: detection?.path === command && detection.hookEvents === true, allowEmptyOutput: true } : {}),
        ...(mcpServer ? { mcpServer } : {}),
        // Absent (not `[]`) when nothing applies, so a legacy worker record runs
        // byte-identically to before this option existed.
        ...(passthrough.length > 0 ? { extraArgs: passthrough } : {}),
        ...(tracking ? { onToolActivity: event => tracking.observe(event) } : {}),
        onEvent,
      });
    } catch (error) {
      result = {
        ok: false,
        output: '',
        adapter: entry.adapter,
        exitCode: null,
        stderr: '',
        durationMs: 0,
        truncated: false,
        timedOut: false,
        cancelled: false,
        sessionId: worker.sessionId,
        error: messageOf(error),
      };
    } finally {
      tracking?.close();
      mcpServer?.close();
      if (temporary) void removeAgentTemp(temporary);
    }
    if (bearer) {
      result = { ...result };
      for (const field of ['output', 'stderr', 'error']) {
        if (typeof result[field] === 'string') result[field] = result[field].replaceAll(bearer, '[redacted]');
      }
    }
    if (disposed) return null;
    if (account && !result.poolManaged) {
      accounts?.recordUsage?.(account, result.usage);
      if (!result.ok && isLimitSignal(result)) {
        accounts?.markLimited?.(account, [result.error, result.stderr, result.output].filter(Boolean).join('\n').slice(0, 300), 60);
      }
    }
    const cancelled = result.cancelled || signal?.aborted;
    const wrongSession = reviewed && worker.sessionId && result.sessionId && result.sessionId !== worker.sessionId;
    if (wrongSession) {
      result = { ...result, ok: false, sessionId: null, error: 'The review launched a different native worker session.' };
    }
    const acknowledged = reviewed && result.ok && !cancelled ? reviewed : [];
    const waiting = Boolean(children?.hasPending(worker.id, acknowledged));
    const recovered = recovering && result.ok && Boolean(result.sessionId);
    const sessionId = recovering && !recovered ? worker.sessionId : result.sessionId ?? worker.sessionId ?? null;
    if (waiting && result.ok && !cancelled && !sessionId) {
      result = { ...result, ok: false, error: 'The worker did not return a native session for its child reports.' };
    }
    const status = cancelled ? 'cancelled' : !result.ok ? 'failed' : waiting ? 'parked' : 'idle';
    const output = typeof result.output === 'string' ? result.output.trim() : '';
    const error = result.error ? messageOf(result.error) : null;
    const staleContext = (connections?.contextEpoch(worker.id) ?? null) !== connectionEpoch;
    const retry = cancelled || wrongSession || staleContext ? null : failoverWorker?.(worker, { status, error });
    const failover = retry
      ? `Failover: ${worker.model} via ${worker.agent} failed (${(error || 'the run failed').slice(0, 200)}); retried on ${retry.agent}. ${worker.failover ?? ''}`.trim().slice(0, 1024)
      : null;
    if (tracking && !retry) {
      try { await turnChanges.finish({ sessionId: worker.id, turn: changeContext.turn }); }
      catch { /* Capture availability must not change the outcome of the work. */ }
    }
    const transcript = [
      ...(store.getWorker(worker.id)?.transcript ?? []),
      { role: 'assistant', text: output || error || '(no output)', at: now() },
    ].slice(-40);
    const next = store.updateWorker(worker.id, {
      status: retry ? 'running' : status,
      runId: null,
      sessionId,
      ...(!recovering || recovered ? { connectionEpoch } : {}),
      ...(recovered ? { accountId: null, connectionManaged: true } : {}),
      ...(result.poolManaged ? { accountId: null, connectionManaged: true } : {}),
      turns: (worker.turns ?? 0) + Number(!retry),
      ...(reviewed && !retry ? { childReviewTurns: (worker.childReviewTurns ?? 0) + 1, childReviewPending: null } : {}),
      ...(acknowledged.length ? { childReviewDone: acknowledged } : {}),
      transcript,
      liveOutput: '',
      lastOutput: output,
      error,
      usage: addUsage(store.getWorker(worker.id)?.usage, result.usage),
      updatedAt: now(),
      ...(retry ? { ...retry, sessionId: null, accountId: null, connectionManaged: false, connectionEpoch,
        failovers: (worker.failovers ?? 0) + 1, failoverPending: true, failover } : {}),
    });
    if (acknowledged.length) children.report(worker.id, acknowledged);
    if (!retry && status !== 'parked' && status !== 'idle') children?.stop(worker.id);
    children?.notify();
    drainQueuedStarts();
    return next ?? store.getWorker(worker.id);
  }

  async function runAttempts(worker, prompt, options) {
    let current = worker;
    do {
      current = await runTurn(current, prompt, current.failoverPending ? { ...options, extraArgs: [] } : options);
    } while (current?.failoverPending);
    return current;
  }

  async function runWithReviews(worker, prompt, options) {
    if (worker.status === 'queued') {
      while (startBlocker(worker)) {
        if (!await awaitStart(worker, options.signal)) {
          if (disposed) return null;
          return store.updateWorker(worker.id, { status: 'cancelled', queuedStart: null });
        }
      }
      if (disposed) return null;
      if (options.signal.aborted) return store.updateWorker(worker.id, { status: 'cancelled', queuedStart: null });
      if ((worker.connectionEpoch ?? null) !== (connections?.contextEpoch(worker.id) ?? null)) {
        return store.updateWorker(worker.id, { status: 'interrupted', queuedStart: null, error: 'The worker connection changed before launch.' });
      }
    }
    let current = worker.status === 'parked' ? worker : await runAttempts(worker, prompt, options);
    while (current?.status === 'parked') {
      const review = await children.review(current.id, options.signal);
      if (disposed) return null;
      if (options.signal.aborted) {
        children.stop(current.id);
        return store.updateWorker(current.id, { status: 'cancelled' });
      }
      if (!review) return store.updateWorker(current.id, { status: 'idle' });
      if (!current.sessionId || (connections?.contextEpoch(current.id) ?? null) !== (current.connectionEpoch ?? null)) {
        children.stop(current.id);
        return store.updateWorker(current.id, { status: 'failed', error: 'The original worker session is unavailable for its child reports.' });
      }
      const checkpoint = current.childReviewPending ?? [];
      const sameReview = checkpoint.length === review.ids.length && checkpoint.every((id, index) => id === review.ids[index]);
      if (!sameReview) store.updateWorker(current.id, {
        childReviewPending: review.ids,
        transcript: [...current.transcript, { role: 'user', text: review.prompt, at: now(), internal: 'subagent-review' }].slice(-40),
      });
      current = await runAttempts(current, review.prompt, { ...options, reviewed: review.ids });
    }
    return current;
  }

  function queueTurn(worker, prompt, options = {}) {
    const cancel = new AbortController();
    cancellations.set(worker.id, cancel);
    const signal = options.signal ? AbortSignal.any([options.signal, cancel.signal]) : cancel.signal;
    const promise = runWithReviews(worker, prompt, { ...options, signal }).catch((error) => {
      if (disposed) return null;
      children?.stop(worker.id);
      store.updateWorker(worker.id, {
        status: 'failed',
        runId: null,
        queuedStart: null,
        failoverPending: false,
        error: messageOf(error),
        updatedAt: now(),
      });
      return store.getWorker(worker.id);
    });
    active.set(worker.id, promise);
    const clear = () => {
      active.delete(worker.id);
      cancellations.delete(worker.id);
      stoppingTurns.delete(worker.id);
      children?.notify();
      drainQueuedStarts();
    };
    void promise.then(clear, clear);
    return promise;
  }

  async function start({
    agent,
    prompt,
    model,
    effort,
    cwd,
    name,
    providerId,
    approval,
    requireSubagentApproval = false,
    exactProvider = false,
    taskId,
    timeoutSeconds,
    wait = true,
    signal,
    extraArgs,
    mcp,
    exec,
    files,
    readOnly = false,
    leadSessionId,
    architectScope,
  } = {}) {
    if (disposed) throw fail('workers are disposed');
    const lead = leadSessionId ?? exec?.reviewAgent?.session?.id ?? exec?.agent?.session?.id;
    let teamProfileId = exec?.teamProfileId;
    if (teamProfileId === undefined && lead && typeof engine?.sessionTeamProfileId === 'function') {
      try { teamProfileId = engine.sessionTeamProfileId(lead); } catch {
        throw fail('Could not verify the team setup linked to this DSH session.');
      }
    }
    if (teamProfileId === undefined) teamProfileId = namedTeamOf(store.get())?.id;
    const state = resolveTeamScope(store.get(), teamProfileId).state;
    // A named agent team staffs only its listed models (`architect.rs:1590-1591`
    // `staff` -> `staff_from_roster`, 1628-1642): the roster entry supplies the
    // model, the provider row and the effort, unless the call names an effort.
    const named = namedTeamOf(state);
    const pick = named
      ? staffNamedTeam(named, {
        agent: typeof agent === 'string' && agent.trim().length > 0 ? agent : undefined,
        model: typeof model === 'string' && model.trim().length > 0 && model.trim() !== 'auto' ? model : undefined,
        providerId,
        exactProvider: exactProvider === true && providerId !== undefined,
        effort,
        own: ownModelOf(state, named),
      })
      : null;
    const entry = entryFor(state, pick ? pick.provider : agent);
    if (!supportsResume(entry)) {
      throw fail(`${entry.name} does not expose a verified resume flag; use agent_hub_run for one-shot work`);
    }
    const value = promptOf(prompt);
    if (typeof readOnly !== 'boolean') throw fail('read_only must be a boolean');
    const fileScope = files === undefined ? undefined : filesOf(files);
    const mode = readOnly ? 'plan' : approvalOf(approval);
    const assignmentId = taskIdOf(taskId);
    const isChild = isRosterTask(assignmentId);
    if (requireSubagentApproval) checkSubagentApproval(entry, mode);
    else if (!supportsApprovalMode(entry.id, mode)) {
      throw fail(`${entry.name} does not support approval mode "${mode}"; use ask or a Claude Code/Codex worker`);
    }
    const id = `worker-${randomUUID().slice(0, 10)}`;
    const account = pooled?.manages(entry.id, id) ? null : accountFor(providerOf(entry));
    const chosenProviderId = resolveProviderId(state, entry.id, pick ? pick.providerId : (providerId ?? state.defaults.providerId));
    if (pick) providerEnv(state, secrets, entry.id, pick.providerId, { roster: true });
    // Validate argv before anything is persisted, so a bad array never creates
    // a half-configured worker.
    const passthrough = normalizeExtraArgs(extraArgs);
    if (PI_RPC_HARNESSES.includes(entry.id) && mode !== 'ask' && passthrough.length > 0) {
      throw fail(`The ${entry.name} RPC permission bridge cannot enforce approval mode "${mode}" with extra CLI arguments.`);
    }
    const timeoutMs = timeoutOf(timeoutSeconds);
    const preparedMcp = prepareMcp(id, normalizeMcp(mcp));
    const architectMailbox = architectScope ?? exec?.architectScope;
    const workRoot = cwdOf(cwd, exec);
    const queue = !isChild && startBlocker({ id, cwd: workRoot, files: fileScope, approval: mode, readOnly });
    const worker = store.upsertWorker({
      id,
      name: typeof name === 'string' && name.trim().length > 0 ? name.trim() : (pick ? pick.name : `${entry.name} worker`),
      agent: entry.id,
      model: pick ? pick.model : modelFor(state, entry, model),
      effort: normalizeConfiguredEffort(entry.id, pick ? pick.effort : effort),
      // The Settings → Providers row (GLM/MiMo …); null means the agent's own
      // row and an unknown/mismatched id is nulled, never an error.
      providerId: chosenProviderId,
      accountId: account?.id ?? null,
      cwd: workRoot,
      status: queue ? 'queued' : 'idle',
      ...(queue ? { queuedStart: { timeoutMs, needsOriginalArgs: Boolean(passthrough.length && acceptsExtraArgs(entry)) },
        connectionEpoch: connections?.contextEpoch(id) ?? null } : {}),
      approval: mode,
      ...(lead ? { leadSessionId: lead } : {}),
      ...(architectMailbox ? { architectScope: architectMailbox } : {}),
      ...(teamProfileId === undefined ? {} : { teamProfileId }),
      ...(fileScope ? { files: fileScope } : {}),
      ...(mode === 'plan' && (readOnly || fileScope) ? { readOnly: true } : {}),
      taskId: assignmentId,
      // A path, or the sanitized server definition — never `env`. Stores that
      // keep the field persist it; `rememberMcp` bridges the ones that do not.
      mcp: preparedMcp,
      transcript: [{ role: 'user', text: value, at: now() }],
      turns: 0,
      createdAt: now(),
      updatedAt: now(),
    });
    const mcpRecord = rememberMcp(id, worker.mcp ?? preparedMcp);
    const promise = queueTurn(
      { ...worker, approval: mode, taskId: assignmentId, mcp: mcpRecord ?? worker.mcp ?? null },
      value,
      {
        timeoutMs,
        signal,
        mcp: mcpRecord,
        extraArgs: passthrough,
        requireSubagentApproval,
      },
    );
    if (wait) return withMcp(await promise);
    return withMcp(store.getWorker(worker.id));
  }

  async function followup({
    id,
    prompt,
    timeoutSeconds,
    wait = true,
    signal,
    extraArgs,
    requireSubagentApproval = false,
  } = {}) {
    if (disposed) throw fail('workers are disposed');
    if (typeof id !== 'string') throw fail('worker id is required');
    const worker = store.getWorker(id);
    if (!worker) throw fail('unknown worker');
    stateForWorker(worker);
    if (['queued', 'running', 'parked'].includes(worker.status) || active.has(id)) throw fail('worker is still running');
    if (!worker.sessionId) throw fail('this worker has no resumable session');
    const mode = approvalOf(worker.approval);
    const entry = entryFor(store.get(), worker.agent);
    if (requireSubagentApproval || isRosterTask(worker.taskId)) {
      checkSubagentApproval(entry, mode);
    } else if (PI_RPC_HARNESSES.includes(entry.id) && mode !== 'ask' && !supportsApprovalMode(entry.id, mode)) {
      throw fail(`${entry.name} does not support approval mode "${mode}" on this runner`);
    }
    const value = promptOf(prompt);
    const passthrough = normalizeExtraArgs(extraArgs);
    if (PI_RPC_HARNESSES.includes(entry.id) && mode !== 'ask' && passthrough.length > 0) {
      throw fail(`The ${entry.name} RPC permission bridge cannot enforce approval mode "${mode}" with extra CLI arguments.`);
    }
    const next = store.updateWorker(id, {
      status: 'running',
      failovers: 0,
      failover: null,
      transcript: [...worker.transcript, { role: 'user', text: value, at: now() }].slice(-40),
      error: null,
      updatedAt: now(),
    });
    // The stored MCP record is reused; `mcpFor` also falls back to the bridge
    // map for stores that drop the field.
    const storedMcp = normalizeMcp(next?.mcp) ?? normalizeMcp(worker.mcp);
    const mcpRecord = storedMcp ? rememberMcp(id, storedMcp) : (mcpById.get(id) ?? null);
    const promise = queueTurn({ ...next, approval: approvalOf(next?.approval ?? worker.approval) }, value, {
      timeoutMs: timeoutOf(timeoutSeconds),
      signal,
      mcp: mcpRecord,
      extraArgs: passthrough,
      requireSubagentApproval,
    });
    if (wait) return withMcp(await promise);
    return withMcp(store.getWorker(id));
  }

  function cancel(id) {
    const worker = store.getWorker(id);
    if (!worker) throw fail('unknown worker');
    // The visible status changes immediately. A live turn still owns its
    // files and slot until the runner settles in queueTurn.
    if (worker.runId && cancellations.has(id)) stoppingTurns.add(id);
    cancellations.get(id)?.abort();
    if (worker.runId) runner.cancel(worker.runId);
    const stopped = store.updateWorker(id, {
      status: 'cancelled',
      runId: null,
      queuedStart: null,
      failoverPending: false,
      liveOutput: '',
      updatedAt: now(),
    });
    children?.stop(id);
    drainQueuedStarts();
    return withMcp(stopped);
  }

  function read(id) {
    return withMcp(store.getWorker(id));
  }

  function list(limit = 30) {
    return store.listWorkers(limit).map((worker) => withMcp(worker));
  }

  function listForSession(sessionId, limit = 60) {
    if (typeof sessionId !== 'string' || sessionId.length === 0 || typeof store.listWorkersForLead !== 'function') return [];
    return store.listWorkersForLead(sessionId, limit).map((worker) => withMcp(worker));
  }

  function dispose() {
    disposed = true;
    for (const cancel of cancellations.values()) cancel.abort();
    for (const worker of store.listWorkers(60)) {
      if (worker.runId) {
        try { runner.cancel(worker.runId); } catch { /* ignore */ }
      }
    }
    active.clear();
    cancellations.clear();
    stoppingTurns.clear();
    queuedStarts.clear();
    mcpById.clear();
  }

  return {
    start,
    followup,
    cancel,
    supportsSubagentApproval,
    supportsApprovalMode,
    hasRunningTurn,
    activeCount: () => active.size - queuedStarts.size,
    steer(id, message) {
      const worker = store.getWorker(id);
      return worker?.status === 'running' && Boolean(worker.runId) && runner.steer?.(worker.runId, message) === true;
    },
    steerReply(id, { id: messageId, text, onDelivered, onRejected, onUncertain }) {
      const worker = store.getWorker(id);
      if (worker?.status !== 'running' || !worker.runId) return false;
      return runner.steer?.(worker.runId, { id: messageId, text, onRejected, onUncertain, onDelivered() {
        try {
          const current = store.getWorker(id);
          if (current) {
            const at = now();
            store.updateWorker(id, {
              transcript: [...current.transcript, { role: 'user', text, at }].slice(-40), updatedAt: at,
            });
          }
        } finally { onDelivered?.(); }
      } }) === true;
    },
    read,
    list,
    listForSession,
    notifyQueuedStarts: drainQueuedStarts,
    resumePending() {
      if (disposed) return;
      for (const worker of store.listWorkers(200).reverse()) {
        if (active.has(worker.id)) continue;
        if (worker.status === 'queued') {
          const prompt = worker.transcript.findLast(({ role, internal }) => role === 'user' && !internal)?.text;
          if (!prompt || !worker.queuedStart || worker.queuedStart.needsOriginalArgs) {
            store.updateWorker(worker.id, { status: 'interrupted', queuedStart: null, error: 'Resubmit the worker to apply its original launch options.' });
            continue;
          }
          void queueTurn(worker, prompt, { timeoutMs: worker.queuedStart.timeoutMs, mcp: worker.mcp });
        } else if (children && worker.status === 'parked') void queueTurn(worker, null, { timeoutMs: DEFAULT_TIMEOUT_MS });
        else if (children && worker.status === 'running' && worker.failoverPending) {
          const prompt = worker.transcript.findLast(({ role }) => role === 'user')?.text;
          if (prompt) void queueTurn(worker, prompt, { timeoutMs: DEFAULT_TIMEOUT_MS, reviewed: worker.childReviewPending ?? null });
          else store.updateWorker(worker.id, { status: 'failed', failoverPending: false, error: 'The worker request is unavailable for retry.' });
        }
      }
    },
    async whenSettled(id) { return withMcp(await (active.get(id) ?? store.getWorker(id))); },
    dispose,
    /** Snapshot for the browser, with transcript included. */
    state() {
      return store.listWorkers(30).map((worker) => withMcp(worker));
    },
  };
}
