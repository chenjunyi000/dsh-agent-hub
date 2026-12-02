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
import { createHash, randomUUID } from 'node:crypto';
import { getAgent } from './catalog.js';
import { adapterSupports, normalizeConfiguredEffort, supportsResume } from './adapters.js';
import { APPROVAL_MODES, approvalModeSupported } from './approvals.js';
import { providerEnv, resolveProviderId } from './providers.js';
import {
  namedTeamOf, ownModelOf, resolveTeamScope, staffNamedTeam, teamOf, workerLiveToolName, WORKER_LIVE_TOOL_LIMIT,
} from './store.js';
import { DEFAULT_TIMEOUT_MS, MAX_PROMPT_CHARS, MAX_TIMEOUT_MS } from './constants.js';
import { contextRecoveryPrompt } from './context-recovery.js';
import { attachClaudeTurnMcp } from './hub-mcp.js';
import { removeAgentTemp } from './acp-harnesses.js';
import { filesOf, scopeInstruction, scopesOverlap, workerCheckoutKey } from './file-scopes.js';
import { scopeRegistryFor } from './scope-registry.js';
import { createTeamState, selectTeamWorkers, teamScopeOwner, workerScopeOf, MIN_WORKER_TIMEOUT_MS } from './team-state.js';
import { TEAM_STATUS } from './orchestrator/model.js';
import { PI_RPC_HARNESSES } from './harness-drivers.js';

/* ------------------------------------------------ worker reliability */

/**
 * PandaCode's two worker reliability guards, ported to the hub:
 *
 *  - an empty final reply is nudged once on the same native session, then
 *    failed with a reason that says whether the worker ran tools;
 *  - a worker turn with no runner event for 20 minutes is cancelled by a
 *    silence watchdog and settled as failed (`timedOut`).
 *
 * `EMPTY_REPLY_ERROR` / `NO_REPORT_ERROR` keep the reference's distinction
 * (empty reply vs. ran tools); `EMPTY_REPLY_PROMPT` is the one continuation
 * prompt sent in between.
 */
export const WORKER_SILENCE_MINUTES = 20;
export const WORKER_SILENCE_MS = WORKER_SILENCE_MINUTES * 60 * 1000;
/** How often the watchdog looks (the reference's `CHECK_EVERY`); small budgets tick faster. */
export const WORKER_SILENCE_CHECK_MS = 30 * 1000;
export const EMPTY_REPLY_PROMPT = 'You returned no final report. Continue the assignment and reply with your result.';
export const EMPTY_REPLY_ERROR = 'The worker ended two runs with an empty reply and no final report. Check its changes in the checkout, or follow up with precise instructions or replace it.';
export const NO_REPORT_ERROR = 'The worker ended two runs with no final report, though it ran tools, so its work may be in the checkout. Check its changes in the checkout, or follow up with precise instructions or replace it.';
/** A persisted `running` row with no live turn for this long is an orphan. */
export const ORPHAN_RUN_MS = 60_000;
/** The failure an orphaned run is settled with (PandaCode's wording). */
export const ORPHAN_RUN_ERROR = 'The run ended without reporting back.';

function silenceDurationText(silenceMs) {
  if (silenceMs >= 60_000) {
    const minutes = Math.max(1, Math.round(silenceMs / 60_000));
    return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  }
  if (silenceMs >= 1_000) {
    const seconds = Math.max(1, Math.round(silenceMs / 1_000));
    return `${seconds} second${seconds === 1 ? '' : 's'}`;
  }
  const millis = Math.max(1, Math.round(silenceMs));
  return `${millis} millisecond${millis === 1 ? '' : 's'}`;
}

/** The error a silence-watchdog stop writes on the worker row. */
export function silentWorkerError(silenceMs = WORKER_SILENCE_MS) {
  return `No output for ${silenceDurationText(silenceMs)}, so the silent-run watchdog stopped this worker. Check its changes in the checkout, or follow up.`;
}

/** The production (20-minute) wording; small test budgets use `silentWorkerError(ms)`. */
export const SILENT_WORKER_ERROR = silentWorkerError();
/** Identifies a watchdog failure after a reload, when `timedOut` itself was dropped. */
const SILENT_FAILURE_PATTERN = /^No output for .*silent-run watchdog stopped this worker/;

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

/**
 * A remembered turn timeout clamped into the launcher's accepted range, or
 * `null` when the value cannot be a timeout at all. Used for the worker's
 * `lastTimeoutMs` history and for relaunching a row whose stored
 * `queuedStart.timeoutMs` was hand-edited or written by an older build.
 */
function timeoutWithinBounds(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return null;
  return Math.min(Math.max(Math.trunc(number), MIN_WORKER_TIMEOUT_MS), MAX_TIMEOUT_MS);
}

function cwdOf(value, exec) {
  if (value !== undefined && value !== null && typeof value !== 'string') throw fail('cwd must be a string');
  const inherited = exec?.agent?.session?.header?.cwd;
  const chosen = typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : (typeof inherited === 'string' && inherited.length > 0 ? inherited : process.cwd());
  return path.isAbsolute(chosen) ? chosen : path.resolve(process.cwd(), chosen);
}

/** Optional follow-up idempotency key: the same bounds as a dispatch key. */
const FOLLOWUP_KEY_MAX = 80;
const FOLLOWUP_KEY_PATTERN = /^[A-Za-z0-9_-]+$/;
const FOLLOWUP_CACHE_MAX = 200;
/**
 * Keyed follow-ups are also persisted in the store's `dispatches` section so a
 * retry after a restart still answers with the earlier turn instead of running
 * the work again. Records are tagged `kind: 'followup'`; the dispatch ledger in
 * `src/tools.js` preserves unknown records and keys them by `(scope, key)`, so
 * the two writers share the section without colliding on assignment keys.
 */
const FOLLOWUP_LEDGER_KIND = 'followup';
const FOLLOWUP_LEDGER_SCOPE = 'followup';
const FOLLOWUP_LEDGER_MAX = 200;
const FOLLOWUP_RESULT_CHARS = 4_000;
/** The cancellation note written when the caller gives no reason. */
export const DEFAULT_CANCEL_REASON = 'Cancelled by the lead.';
const CANCEL_REASON_CHARS = 2_000;

function followupKeyOf(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw fail('key must be a string');
  const key = value.trim();
  if (key.length === 0) throw fail('key must not be empty');
  if (key.length > FOLLOWUP_KEY_MAX) throw fail(`key must be at most ${FOLLOWUP_KEY_MAX} characters`);
  if (!FOLLOWUP_KEY_PATTERN.test(key)) {
    throw fail(`key ${JSON.stringify(key)} must be letters, digits, - or _ only`);
  }
  return key;
}

function followupContentHash({
  prompt, timeoutMs, extraArgs, requireSubagentApproval, files = null, readOnly = null,
}) {
  return createHash('sha256').update(JSON.stringify({
    prompt,
    timeoutMs,
    extraArgs,
    requireSubagentApproval: requireSubagentApproval === true,
    files: Array.isArray(files) ? files : null,
    readOnly: typeof readOnly === 'boolean' ? readOnly : null,
  })).digest('hex');
}

/** One bounded worker snapshot for the persisted follow-up answer. */
function followupResultOf(worker) {
  if (!worker || typeof worker !== 'object') return null;
  const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : null);
  return {
    id: typeof worker.id === 'string' ? worker.id.slice(0, 80) : null,
    name: text(worker.name, 80),
    agent: text(worker.agent, 40),
    model: text(worker.model, 200),
    status: text(worker.status, 40),
    sessionId: text(worker.sessionId, 300),
    turns: Number.isFinite(worker.turns) ? Math.max(0, Math.trunc(worker.turns)) : 0,
    attempt: Number.isFinite(worker.attempt) ? Math.max(1, Math.trunc(worker.attempt)) : 1,
    resultRevision: Number.isFinite(worker.resultRevision) ? Math.max(0, Math.trunc(worker.resultRevision)) : 0,
    abandoned: worker.abandoned === true,
    lastOutput: text(worker.lastOutput, FOLLOWUP_RESULT_CHARS) ?? '',
    error: text(worker.error, 2_000),
    ...(Array.isArray(worker.files)
      ? { files: worker.files.filter((file) => typeof file === 'string').slice(0, 50) } : {}),
    ...(worker.readOnly === true ? { readOnly: true } : {}),
    updatedAt: Number.isFinite(worker.updatedAt) ? worker.updatedAt : null,
  };
}

/** A cancellation reason: a bounded single string, defaulting to the lead's note. */
function cancelReasonOf(input) {
  const raw = typeof input === 'string' ? input : input?.reason;
  if (raw === undefined || raw === null) return DEFAULT_CANCEL_REASON;
  if (typeof raw !== 'string') throw fail('reason must be a string');
  const reason = raw.trim();
  return reason.length > 0 ? reason.slice(0, CANCEL_REASON_CHARS) : DEFAULT_CANCEL_REASON;
}

/**
 * A durable dispatch key: the same bounds as `agent_hub_run_parallel`'s
 * assignment keys. `createQueued` requires it because the caller's idempotency
 * ledger is keyed by it.
 */
const QUEUED_KEY_MAX = 80;
const QUEUED_KEY_PATTERN = /^[A-Za-z0-9_-]+$/;

function queuedKeyOf(value) {
  if (value === undefined || value === null) throw fail('key is required');
  if (typeof value !== 'string') throw fail('key must be a string');
  const key = value.trim();
  if (key.length === 0) throw fail('key must not be empty');
  if (key.length > QUEUED_KEY_MAX) throw fail(`key must be at most ${QUEUED_KEY_MAX} characters`);
  if (!QUEUED_KEY_PATTERN.test(key)) {
    throw fail(`key ${JSON.stringify(key)} must be letters, digits, - or _ only`);
  }
  return key;
}

/** Worker ids a queued row waits for; at most the scheduler's 20-entry cap. */
function dependsOnOf(value, field = 'dependsOn') {
  if (value === undefined || value === null) return undefined;
  const label = field === 'dependsOn' ? 'worker ids' : 'earlier batch keys';
  if (!Array.isArray(value)) throw fail(`${field} must be an array of ${label}`);
  if (value.length > 20) throw fail(`${field} supports at most 20 ${label}`);
  return Array.from(value, (id) => {
    if (typeof id !== 'string' || id.trim().length === 0) {
      throw fail(`${field} must contain ${label}`);
    }
    return id.trim();
  });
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
 *
 * Reliability options (small values make the guards testable offline):
 *  - `silenceMs` — no runner event for this long cancels the turn
 *    (`WORKER_SILENCE_MS`, 20 minutes); `0` disables the watchdog.
 *  - `silenceCheckMs` — watchdog tick (`WORKER_SILENCE_CHECK_MS`, or a faster
 *    quarter of a small budget). `watchdogMs`/`idleTimeoutMs` and
 *    `watchdogCheckMs`/`idleCheckMs` are accepted aliases; `clock` injects the
 *    elapsed-time source.
 *
 * A successful turn whose final text is empty is re-queued once with
 * `EMPTY_REPLY_PROMPT` on the same native session; the second empty turn fails
 * with `EMPTY_REPLY_ERROR` (nothing ran) or `NO_REPORT_ERROR` (tools ran). The
 * transient `nudged`/`resumePrompt`/`timedOut` fields are mirrored in-process,
 * and `nudged`/`timedOut` are persisted too, so a reload keeps the watchdog and
 * empty-reply state (`resumePrompt` stays in-process and is rebuilt from the
 * continuation prompt).
 *
 * `onWorkerResult(worker, { reason })` is the settlement seam: it runs after a
 * turn settles, a worker is cancelled, or an orphan is reconciled. Index wires
 * it to the team snapshot's `markWorkerResult`, so the scope's dispatch
 * watermark advances exactly when a result exists. The callback is advisory: a
 * throwing callback never changes the worker outcome.
 *
 * `reconcileOrphans({ now, staleMs })` settles a persisted `running` row whose
 * process is gone: no live turn or run id in this manager and an `updatedAt`
 * older than `staleMs` (default one minute). It releases the row's advisory
 * file lease and queue reservation, fails it with `ORPHAN_RUN_ERROR`, and
 * reports the result through `onWorkerResult`.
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
  askWorkerQuestions,
  executableOverride,
  onWorkerResult,
  now = () => Date.now(),
  clock,
  silenceMs,
  silenceCheckMs,
  watchdogMs,
  watchdogCheckMs,
  idleTimeoutMs,
  idleCheckMs,
  scopeRegistry: providedScopeRegistry = null,
} = {}) {
  if (!store || !detector || !runner) throw new Error('createWorkers requires store, detector and runner');
  const teamState = createTeamState({ store });

  function teamAllowsLaunch(worker) {
    const scope = workerScopeOf(worker);
    if (!scope) return true;
    const team = teamState.getTeam(scope)
      ?? (worker.teamProfileId === undefined && !worker.architectScope && worker.leadSessionId
        ? teamState.listTeams().find((row) => teamScopeOwner(row.scope).leadSessionId === worker.leadSessionId)
        : null);
    return !team || team.status === TEAM_STATUS.running || team.status === TEAM_STATUS.waiting;
  }
  // Cross-team file leases are shared through the store, so a persistent
  // worker and a one-shot dispatch in this process see the same checkout.
  const scopeRegistry = providedScopeRegistry ?? scopeRegistryFor(store);
  /** Worker ids whose advisory checkout lease this manager currently holds. */
  const scopeLeases = new Set();
  // `clock` drives elapsed time when supplied; otherwise fall back to `now`
  // (the host's date source), so an injected fake clock works either way.
  const clockSource = typeof clock === 'function' ? clock : now;
  const clockNow = typeof clockSource === 'function'
    ? () => {
      try {
        const value = clockSource();
        return Number.isFinite(value) ? value : Date.now();
      } catch {
        return Date.now();
      }
    }
    : () => Date.now();
  // `silenceMs` is the documented option; the others are accepted aliases so a
  // caller coming from the architect/runner wording can inject a small budget.
  const configuredSilence = [silenceMs, watchdogMs, idleTimeoutMs]
    .find((value) => typeof value === 'number' && Number.isFinite(value));
  const silenceBudget = configuredSilence === undefined
    ? WORKER_SILENCE_MS
    : Math.max(0, Math.trunc(configuredSilence));
  const configuredCheck = [silenceCheckMs, watchdogCheckMs, idleCheckMs]
    .find((value) => typeof value === 'number' && Number.isFinite(value) && value > 0);
  const silenceEvery = configuredCheck === undefined
    ? Math.max(10, Math.min(WORKER_SILENCE_CHECK_MS, Math.floor(silenceBudget / 4) || 10))
    : Math.max(1, Math.trunc(configuredCheck));
  const active = new Map();
  /** Run ids this manager currently has in `runner.run`. */
  const activeRuns = new Set();
  /**
   * Worker ids an explicit `resumeQueued` asked to relaunch while their old turn
   * was still stopping. `queueTurn`'s clear path consumes one intent.
   */
  const resumeIntents = new Set();
  const cancellations = new Map();
  const stoppingTurns = new Set();
  const queuedStarts = new Map();
  /** Workers released through the parallel-slot gate, before `runTurn` marks them running. */
  const slotReservations = new Set();
  /** Workers between an empty reply and their one automatic continuation turn. */
  const nudgingTurns = new Set();
  /** `(workerId, key) → { hash, promise }` for `agent_hub_worker_followup` idempotency. */
  const followupKeys = new Map();
  /**
   * In-process fields `store.normalizeWorkerRecord` does not persist yet (it
   * keeps only a whitelist). `nudged`/`resumePrompt` span the two runs of one
   * empty-reply turn; `timedOut` marks the settled watchdog failure. The store
   * keeps the fields when it accepts them (the in-memory test store does), so
   * every read is tolerant of either shape.
   */
  const nudgedById = new Set();
  const timedOutById = new Set();
  /** A worker that used tools stays a "ran tools, no report" case on later silent turns. */
  const toolActivityById = new Set();
  /** Run IDs awaiting structured input. The detail snapshot exposes only a boolean. */
  const waitingInputByRun = new Set();
  /** Live watchdog intervals, so `dispose()` also clears a runner that never settles. */
  const watchdogTimers = new Set();
  /**
   * worker id -> normalized MCP record. A bridge for stores whose
   * `normalizeWorkerRecord` does not keep `mcp` yet: `read()`/`list()` decorate
   * the record with it and a follow-up reuses it. Once store.js persists
   * `worker.mcp`, the stored value wins and this map is only a warm cache.
   */
  const mcpById = new Map();
  /** The in-process mirror of the `dispatches` follow-up records. */
  let followupLedgerMemory = [];
  let disposed = false;

  function setWaitingForInput(runId, waiting) {
    if (waiting === waitingInputByRun.has(runId)) return;
    if (waiting) waitingInputByRun.add(runId);
    else waitingInputByRun.delete(runId);
    store.invalidateRuntimeRevision?.();
  }

  function cloneJson(value) {
    try {
      return JSON.parse(JSON.stringify(value));
    } catch {
      return value;
    }
  }

  /**
   * The shared `dispatches` array, including assignment records written by
   * `src/tools.js`. The store's section is authoritative when it has one; a
   * store without the section keeps the records in this manager (the same
   * degrade-to-memory rule the dispatch ledger uses).
   */
  function readFollowupLedger() {
    if (typeof store.getSection === 'function') {
      try {
        const raw = store.getSection('dispatches');
        if (Array.isArray(raw)) {
          followupLedgerMemory = raw.filter((record) => record && typeof record === 'object');
        }
      } catch {
        // No section: the in-process mirror is all this manager can offer.
      }
    }
    return followupLedgerMemory;
  }

  function writeFollowupLedger(rows) {
    const kept = rows.slice(-FOLLOWUP_LEDGER_MAX);
    followupLedgerMemory = kept;
    if (typeof store.setSection === 'function') {
      try {
        store.setSection('dispatches', cloneJson(kept));
      } catch {
        // A store that refuses the section keeps the in-process answer.
      }
    }
  }

  function followupRecordOf(workerId, key) {
    return readFollowupLedger().findLast((record) => record?.kind === FOLLOWUP_LEDGER_KIND
      && record.workerId === workerId && record.followupKey === key) ?? null;
  }

  /** Persist one keyed follow-up answer, replacing an earlier retry of that key. */
  function rememberFollowupRecord({
    workerId, key, requestHash, result, settled,
  }) {
    const ledger = readFollowupLedger().filter((record) => !(record?.kind === FOLLOWUP_LEDGER_KIND
      && record.workerId === workerId && record.followupKey === key));
    ledger.push({
      kind: FOLLOWUP_LEDGER_KIND,
      scope: FOLLOWUP_LEDGER_SCOPE,
      key: `followup:${workerId}:${key}`,
      workerId,
      followupKey: key,
      requestHash,
      settled: settled === true,
      result: followupResultOf(result),
      at: now(),
    });
    writeFollowupLedger(ledger);
  }

  /** One past the row's stored result revision; the scheduler compares it. */
  function nextResultRevision(id) {
    let current = null;
    try { current = store.getWorker(id); } catch { current = null; }
    const value = Number(current?.resultRevision);
    return (Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0) + 1;
  }

  /** Tell the host a worker produced a result; snapshot writes are advisory. */
  const reviewWaiters = new Map();
  const reviewPending = (worker) => ['queued', 'running', 'parked'].includes(worker?.status);

  function reportWorkerResult(worker, reason) {
    if (worker && !reviewPending(worker)) {
      const waiter = reviewWaiters.get(worker.id);
      reviewWaiters.delete(worker.id);
      waiter?.resolve(withMcp(worker));
    }
    if (typeof onWorkerResult !== 'function' || !worker) return;
    try {
      const row = (typeof worker.id === 'string' && store.getWorker(worker.id)) || worker;
      onWorkerResult(row, { reason });
    } catch {
      // The settlement above already happened; a snapshot hiccup is not one.
    }
  }

  /**
   * Persist one settlement and report it. The caller may precompute
   * `resultRevision` (runTurn does), otherwise each settlement advances it once.
   */
  function settleWorker(id, patch, reason = null) {
    const update = patch && typeof patch === 'object' ? { ...patch } : {};
    // An explicit cancel is a settlement with a reason. A late runner
    // settlement (`cancelled:true`, aborted gate) must not erase it: keep the
    // abandoned flag and the note the lead gave while this row is cancelled.
    if (update.status === 'cancelled') {
      let current = null;
      try { current = store.getWorker(id); } catch { current = null; }
      if (current?.abandoned === true) {
        update.abandoned = true;
        if (typeof current.error === 'string' && current.error.length > 0) update.error = current.error;
      }
    }
    const next = store.updateWorker(id, {
      ...update,
      ...(Number.isFinite(update.resultRevision) ? {} : { resultRevision: nextResultRevision(id) }),
    });
    if (next) reportWorkerResult(next, reason ?? next.status ?? 'settled');
    return next;
  }

  /** Add reliability state, the current blocker and known MCP config to a snapshot. */
  function withMcp(record) {
    if (!record || !record.id) return record;
    // A blocker belongs to the queued state: never let a stored reason outlive
    // the launch that cleared it.
    if (record.status !== 'queued' && Object.hasOwn(record, 'queueReason')) {
      const { queueReason: _stale, ...rest } = record;
      record = rest;
    }
    // Reconstruct what the store dropped: a watchdog note on a failed row, and
    // a nudge handoff whose queued row ends on the recorded system prompt.
    const timedOut = timedOutById.has(record.id)
      || (record.status === 'failed' && typeof record.error === 'string' && SILENT_FAILURE_PATTERN.test(record.error));
    if (timedOut && record.timedOut !== true) record = { ...record, timedOut: true };
    const lastEntry = Array.isArray(record.transcript) ? record.transcript.at(-1) : null;
    const nudged = nudgedById.has(record.id)
      || (record.status === 'queued' && lastEntry?.role === 'system' && lastEntry.text === EMPTY_REPLY_PROMPT);
    if (nudged && record.nudged !== true) {
      record = { ...record, nudged: true, resumePrompt: EMPTY_REPLY_PROMPT };
    }
    const blocker = record.status === 'queued' ? queueGate(record) : null;
    if (blocker) record = { ...record, queueReason: blocker };
    if (record.status === 'running' && waitingInputByRun.has(record.runId)) {
      record = { ...record, waitingForInput: true };
    }
    if (record.mcp) return record;
    const known = mcpById.get(record.id);
    return known ? { ...record, mcp: cloneJson(known) } : record;
  }

  /**
   * The lease held by a worker or one-shot dispatch from another team in the
   * same checkout. This is advisory: it is checked here before a queue reason
   * is reported and again (through `reserve`) just before the first run.
   */
  function crossTeamScopeBlocker(worker, root) {
    const readOnly = worker.readOnly === true || worker.approval === 'plan';
    if (readOnly) return null;
    try {
      return scopeRegistry.blockedBy({
        root,
        files: Array.isArray(worker.files) ? worker.files : [],
        readOnly,
        excludeOwner: worker.id,
      });
    } catch {
      // A malformed legacy record must not wedge the queue; file scopes are
      // validated at start time by `filesOf`.
      return null;
    }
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
      // A worker released from one queue is about to run: its files are
      // reserved even before `runTurn` persists `running`.
      return (hasRunningTurn(other) || slotReservations.has(other.id))
        && (worker.files || other.files) && scopesOverlap(worker.files ?? [], other.files ?? []);
    });
    if (holder) return holder;
    const rows = store.getSection?.('subagents');
    if (!Array.isArray(rows)) return null;
    for (const child of rows) {
      if (child?.status !== 'running' || child.readOnly || workerCheckoutKey(store.getWorker(child.parentId)?.cwd) !== root) continue;
      const files = Array.isArray(child.files) ? child.files.filter(file => typeof file === 'string') : undefined;
      if ((worker.files || files) && scopesOverlap(worker.files ?? [], files ?? [])) return child;
    }
    const lease = crossTeamScopeBlocker(worker, root);
    if (lease) {
      return {
        kind: 'scope',
        ...(lease.label || lease.ownerId ? { name: lease.label ?? lease.ownerId } : {}),
        detail: 'cross-team',
      };
    }
    return null;
  }

  function hasRunningTurn(worker) {
    // Between the two runs of a nudged turn the row is `queued`, but its
    // process/session, files and parallel slot are still this turn's.
    return worker.status === 'running' || stoppingTurns.has(worker.id) || nudgingTurns.has(worker.id);
  }

  /**
   * Take this turn's advisory lease just before the runner starts. An
   * undeclared scope keeps the legacy behavior (no lease: two unscoped
   * workers may run together), while `[]` deliberately reserves the whole
   * checkout. A `null` from `reserve` is a race with another team: stay
   * advisory and run, because `queueGate` already refused a known holder.
   */
  function holdScope(worker) {
    // A roster child writes inside its parent's reserved scope; the parent
    // already holds the cross-team lease, so the child takes none of its own.
    if (isRosterTask(worker.taskId)) return;
    if (worker.readOnly === true || worker.approval === 'plan') return;
    if (!Array.isArray(worker.files)) return;
    const root = workerCheckoutKey(worker.cwd);
    if (!root) return;
    try {
      const lease = scopeRegistry.reserve({
        root,
        ownerId: worker.id,
        files: worker.files,
        readOnly: false,
        label: typeof worker.name === 'string' ? worker.name : null,
      });
      // Re-reserving on every run renews the TTL; a `null` is a race with a
      // newer holder, so never keep a stale marker for the release path.
      if (lease) scopeLeases.add(worker.id);
      else scopeLeases.delete(worker.id);
    } catch {
      // Advisory: an invalid stale record must not abort an otherwise valid turn.
    }
  }

  /** Release a lease and wake anyone queued behind it. */
  function releaseScope(id) {
    if (!scopeLeases.delete(id)) return false;
    try { scopeRegistry.release(id); } catch { /* advisory */ }
    return true;
  }

  /** The active team profile's parallel limit; 0/unset means unlimited. */
  function teamLimitFor(worker) {
    try {
      const state = resolveTeamScope(store.get(), worker.teamProfileId).state;
      const limit = Number(teamOf(state)?.maxParallel ?? 0);
      return Number.isFinite(limit) && limit > 0 ? Math.trunc(limit) : Infinity;
    } catch {
      // A deleted/stale team binding must not wedge an old queued worker.
      return Infinity;
    }
  }

  /**
   * A persistent worker start occupies one team slot while its turn runs.
   * `slotReservations` closes the gap between releasing a queued start and
   * `runTurn` persisting `running`, so a drain can never over-release.
   */
  function slotBlocker(worker) {
    const limit = teamLimitFor(worker);
    if (!Number.isFinite(limit)) return null;
    const team = worker.teamProfileId ?? null;
    const holders = store.listWorkers(60).filter((other) => {
      if (!other || other.id === worker.id) return false;
      if ((other.teamProfileId ?? null) !== team) return false;
      return hasRunningTurn(other) || slotReservations.has(other.id);
    });
    return holders.length >= limit ? { kind: 'slot' } : null;
  }

  function queueGate(worker) {
    const blocker = startBlocker(worker);
    if (blocker) {
      // Cross-team leases already carry their public queue reason; an
      // in-process worker row keeps the historical `files` reason.
      if (blocker.kind === 'scope' && blocker.detail === 'cross-team') return blocker;
      return { kind: 'files', ...(blocker.name ? { name: blocker.name } : {}) };
    }
    return slotBlocker(worker);
  }

  function drainQueuedStarts() {
    if (disposed) return;
    for (const [id, start] of queuedStarts) {
      const worker = store.getWorker(id);
      if (worker?.status !== 'queued' || queueGate(worker)) continue;
      slotReservations.add(id);
      start();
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
   * worker record and argv only ever hold a path. Single writes can fall back
   * to the sanitized inline definition; a batch tracks files for rollback.
   */
  function prepareMcp(id, record, stagedFiles) {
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
      const json = JSON.stringify(record.config, null, 2);
      if (stagedFiles) {
        const fd = fs.openSync(file, 'wx', 0o600);
        stagedFiles.push(file);
        try { fs.writeFileSync(fd, json); } finally { fs.closeSync(fd); }
      } else {
        fs.writeFileSync(file, json, { mode: 0o600 });
      }
      try { fs.chmodSync(file, 0o600); } catch { /* Windows */ }
      return allowed.length > 0 ? { configPath: file, allowedTools: allowed } : { configPath: file };
    } catch (error) {
      if (stagedFiles) throw error;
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
    nudgeRetry = false,
  } = {}) {
    // The continuation turn starts here: the row is about to be `running`, and
    // the empty-reply hook below reads `nudged` from the snapshot it was given.
    nudgingTurns.delete(worker.id);
    if (signal?.aborted) {
      children?.stop(worker.id);
      return settleWorker(worker.id, { status: 'cancelled', runId: null, failoverPending: false }, 'cancelled');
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
      return settleWorker(worker.id, {
        status: 'failed', runId: null, failoverPending: false,
        error: 'The worker connection changed before its retry.',
      }, 'failed');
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
    activeRuns.add(runId);
    // The one place every launch records the turn's real bound. A settlement
    // never rewrites it, so a later team resume can reuse it after `cancel`
    // dropped `queuedStart`.
    const turnTimeoutMs = timeoutWithinBounds(timeoutMs);
    store.updateWorker(worker.id, {
      status: 'running',
      runId,
      queuedStart: null,
      queueReason: null,
      ...(turnTimeoutMs === null ? {} : { lastTimeoutMs: turnTimeoutMs }),
      failoverPending: false,
      error: null,
      liveOutput: '',
      liveTools: [],
      // A new turn starts with a fresh nudge/watchdog state; both fields are
      // advisory for stores that keep them (real stores drop them).
      nudged: false,
      resumePrompt: null,
      timedOut: false,
      updatedAt: now(),
      accountId: account?.id ?? null,
      providerId: namedTeamOf(state) ? worker.providerId : provider.provider?.id ?? worker.providerId ?? null,
    });
    // The reservation became a real running turn: from now on the row itself
    // occupies the slot.
    slotReservations.delete(worker.id);
    children?.starting(worker.id);
    let live = '';
    let bearer;
    let lastFlush = 0;
    /** Set by the watchdog tick; read after the runner settles. */
    let silenceFired = false;
    /** Open permission approval cards are never silence (PandaCode's watchdog). */
    let approvalPending = 0;
    let questionsPending = 0;
    /** Any tool frame, even from a turn whose final text was empty. */
    let sawToolActivity = false;
    let lastRunnerEventAt = clockNow();
    // Native IDs stay local to this run. In particular, don't persist IDs or
    // names from stdout, where a harness can put arbitrary strings in both.
    const recentTools = new Map();
    const isCurrentRun = () => {
      if (disposed || signal?.aborted || !activeRuns.has(runId)) return false;
      const row = store.getWorker(worker.id);
      return row?.status === 'running' && row.runId === runId;
    };
    const isQuestionOwnerCurrent = () => isCurrentRun()
      && store.getWorker(worker.id)?.leadSessionId === worker.leadSessionId
      && (connections?.contextEpoch(worker.id) ?? null) === connectionEpoch;
    const questionTurn = worker.leadSessionId && typeof askWorkerQuestions === 'function'
      && runner.supportsWorkerQuestions?.(entry) === true ? new AbortController() : null;
    const flush = () => {
      const at = now();
      if (at - lastFlush < 800 || !isCurrentRun()) return;
      lastFlush = at;
      store.updateWorker(worker.id, { liveOutput: live.slice(-12_000), updatedAt: at });
    };
    const recordToolActivity = (event) => {
      if ((event.runId != null && event.runId !== runId) || !isCurrentRun()) return;
      lastRunnerEventAt = clockNow();
      sawToolActivity = true;
      toolActivityById.add(worker.id);
      const { callId } = event;
      if (typeof callId !== 'string' || !callId || callId.length > 512) return;
      const previous = recentTools.get(callId);
      if (event.type === 'tool-start') {
        if (previous) return;
        recentTools.set(callId, { id: `tool-${randomUUID()}`, name: workerLiveToolName(event.name), status: 'running' });
        if (recentTools.size > WORKER_LIVE_TOOL_LIMIT) recentTools.delete(recentTools.keys().next().value);
      } else {
        if (previous?.status !== 'running') return;
        recentTools.delete(callId);
        recentTools.set(callId, { ...previous, status: event.isError === true ? 'failed' : 'done' });
      }
      store.updateWorker(worker.id, { liveTools: [...recentTools.values()], updatedAt: now() });
    };
    const onEvent = (event) => {
      if (event?.type === 'tool-start' || event?.type === 'tool-end') {
        recordToolActivity(event);
        return;
      }
      if (disposed || signal?.aborted || !activeRuns.has(runId) || (event?.id != null && event.id !== runId)) return;
      lastRunnerEventAt = clockNow();
      if (event?.type === 'stdout' || event?.type === 'stderr') {
        const text = String(event.text ?? '');
        live = (live + text).slice(-24_000);
        if (bearer) live = live.replaceAll(bearer, '[redacted]');
        flush();
      }
    };
    // Passed on every turn (even without file capture) so driver tool frames
    // both feed tracking and prove the worker ran tools before a silent end.
    const onToolActivity = (event) => {
      if (event?.runId != null && event.runId !== runId) return;
      if (event?.type === 'tool-start' || event?.type === 'tool-end') {
        try { recordToolActivity(event); } catch { /* Progress must not prevent file capture. */ }
      }
      return tracking?.observe(event);
    };
    // Extra argv is per turn and never stored: MCP flags first (they are fixed
    // by the record), then the caller's bounded argv. An adapter that cannot
    // express either gets nothing, so its argv stays byte-identical.
    const passthrough = [];
    const mcpRecord = mcpFor(worker, mcp);
    let result;
    let mcpServer;
    let temporary;
    let watchdog = null;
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
      const askQuestions = questionTurn && askWorkerQuestions(worker.leadSessionId, {
        signal: signal ? AbortSignal.any([questionTurn.signal, signal]) : questionTurn.signal,
        isCurrent: isQuestionOwnerCurrent,
        onWaiting(open) {
          questionsPending += open ? 1 : -1;
          setWaitingForInput(runId, questionsPending > 0 && !questionTurn.signal.aborted && isQuestionOwnerCurrent());
          lastRunnerEventAt = clockNow();
        },
      });
      // An open DSH approval card is user wait, not model silence. The host
      // callback is the only approval signal a worker turn exposes; wrapping it
      // pauses the watchdog while the card is open and restarts the clock when
      // it answers.
      const watchedApprove = typeof approve === 'function'
        ? async (request) => {
          approvalPending += 1;
          lastRunnerEventAt = clockNow();
          try {
            return await approve(request);
          } finally {
            approvalPending = Math.max(0, approvalPending - 1);
            lastRunnerEventAt = clockNow();
          }
        }
        : null;
      if (silenceBudget > 0) {
        lastRunnerEventAt = clockNow();
        watchdog = setInterval(() => {
          if (silenceFired || disposed) return;
          if (questionsPending > 0 && !isQuestionOwnerCurrent()) questionTurn.abort();
          if (approvalPending > 0 || questionsPending > 0) {
            lastRunnerEventAt = clockNow();
            return;
          }
          if (clockNow() - lastRunnerEventAt < silenceBudget) return;
          silenceFired = true;
          // Mark the timeout before the stop(d) completes, as the reference
          // watchdog does; the settlement below writes the failed row/error.
          timedOutById.add(worker.id);
          try { runner.cancel(runId); } catch { /* the run may already be gone */ }
        }, silenceEvery);
        // Never keep the host process alive for a worker that already settled;
        // the finally block below clears it on every outcome.
        watchdog.unref?.();
        watchdogTimers.add(watchdog);
      }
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
        ...(typeof askQuestions === 'function' ? { askQuestions } : {}),
        ...(claude ? { liveInput: true, permissionPrompt: Boolean(watchedApprove), ...(watchedApprove ? { approve: watchedApprove } : {}),
          hookEvents: detection?.path === command && detection.hookEvents === true, allowEmptyOutput: true } : {}),
        ...(mcpServer ? { mcpServer } : {}),
        // Absent (not `[]`) when nothing applies, so a legacy worker record runs
        // byte-identically to before this option existed.
        ...(passthrough.length > 0 ? { extraArgs: passthrough } : {}),
        // Always present: a driver's tool frames are both file-capture input
        // and the evidence that a silent worker ran tools.
        onToolActivity,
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
      activeRuns.delete(runId);
      setWaitingForInput(runId, false);
      questionTurn?.abort();
      if (watchdog) {
        clearInterval(watchdog);
        watchdogTimers.delete(watchdog);
        watchdog = null;
      }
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
    let cancelled = result.cancelled || signal?.aborted;
    const wrongSession = reviewed && worker.sessionId && result.sessionId && result.sessionId !== worker.sessionId;
    if (wrongSession) {
      result = { ...result, ok: false, sessionId: null, error: 'The review launched a different native worker session.' };
    }
    // A silence-watchdog stop is a timeout failure, never the user's
    // cancellation and never a normal success -- even when the killed runner
    // still resolves with ok:true. A real user abort wins.
    const watchdogTimedOut = silenceFired && !signal?.aborted;
    if (watchdogTimedOut) {
      // Drop any text the killed run resolved with: a silent turn has no
      // report, and the watchdog's error is the only outcome to record.
      result = {
        ...result, ok: false, output: '', cancelled: false, timedOut: true,
        error: silentWorkerError(silenceBudget),
      };
      cancelled = false;
    }
    const acknowledged = reviewed && result.ok && !cancelled ? reviewed : [];
    const waiting = Boolean(children?.hasPending(worker.id, acknowledged));
    const recovered = recovering && result.ok && Boolean(result.sessionId);
    const sessionId = recovering && !recovered ? worker.sessionId : result.sessionId ?? worker.sessionId ?? null;
    if (waiting && result.ok && !cancelled && !sessionId) {
      result = { ...result, ok: false, error: 'The worker did not return a native session for its child reports.' };
    }
    let status = cancelled ? 'cancelled' : !result.ok ? 'failed' : waiting ? 'parked' : 'idle';
    const output = typeof result.output === 'string' ? result.output.trim() : '';
    let error = result.error ? messageOf(result.error) : null;
    const staleContext = (connections?.contextEpoch(worker.id) ?? null) !== connectionEpoch;
    // A successful turn with no assistant text gets one continuation turn on
    // the same native session (`EMPTY_REPLY_PROMPT`); the second silent run
    // fails. Parked rows, child-review turns and a changed connection keep
    // their existing path.
    const silentReply = !cancelled && result.ok && result.timedOut !== true && !reviewed && !staleContext
      && status === 'idle' && output.length === 0 && error === null;
    const alreadyNudged = worker.nudged === true || nudgedById.has(worker.id);
    // Tool evidence only: a raw stdout frame (a system/result line) is not a
    // tool call, while `tool-start`/`tool-end` frames, a driver's toolCalls or
    // an earlier tool turn are.
    const ranTools = sawToolActivity || toolActivityById.has(worker.id)
      || worker.ranTools === true || result.ranTools === true
      || (Array.isArray(result.toolCalls) ? result.toolCalls.length > 0 : Number(result.toolCalls) > 0);
    // Remember result-level evidence too, so the continuation (or a later
    // turn) still reports "ran tools" rather than "empty".
    if (ranTools) toolActivityById.add(worker.id);
    const nudge = silentReply && !nudgeRetry && !alreadyNudged;
    if (silentReply && !nudge) {
      // Second empty run (or one already nudged): the reason distinguishes a
      // worker that ran tools from one that returned nothing at all.
      status = 'failed';
      error = ranTools ? NO_REPORT_ERROR : EMPTY_REPLY_ERROR;
    }
    if (nudge) {
      nudgedById.add(worker.id);
      // Hold its files and parallel slot across the queued->running gap.
      nudgingTurns.add(worker.id);
    } else {
      nudgedById.delete(worker.id);
      nudgingTurns.delete(worker.id);
    }
    // A nudged handoff is not a settled turn: leave model-health accounting to
    // the continuation, so one empty-then-good turn records one outcome.
    const retry = cancelled || wrongSession || staleContext || nudge
      ? null
      : failoverWorker?.(worker, { status, error });
    const showTimedOut = Boolean(watchdogTimedOut || result.timedOut === true) && !retry;
    if (showTimedOut) timedOutById.add(worker.id);
    else timedOutById.delete(worker.id);
    const failover = retry
      ? `Failover: ${worker.model} via ${worker.agent} failed (${(error || 'the run failed').slice(0, 200)}); retried on ${retry.agent}. ${worker.failover ?? ''}`.trim().slice(0, 1024)
      : null;
    // An explicit cancel already settled the row with `abandoned` and the
    // lead's note. A runner that reports the stop afterwards must not turn
    // that note back into a generic "cancelled" error.
    const currentRow = store.getWorker(worker.id);
    const explicitCancel = cancelled && currentRow?.status === 'cancelled' && currentRow.abandoned === true;
    if (explicitCancel && typeof currentRow.error === 'string' && currentRow.error.length > 0) {
      error = currentRow.error;
    }
    // A nudged continuation is still the same logical turn: leave its file
    // capture open so the second run can add to it instead of being refused
    // as "already settled".
    if (tracking && !retry && !nudge) {
      try { await turnChanges.finish({ sessionId: worker.id, turn: changeContext.turn }); }
      catch { /* Capture availability must not change the outcome of the work. */ }
    }
    const transcript = [
      ...(currentRow?.transcript ?? []),
      { role: 'assistant', text: output || error || '(no output)', at: now() },
      // Record the one-shot prompt for the next run and for the worker card.
      ...(nudge ? [{ role: 'system', text: EMPTY_REPLY_PROMPT, at: now() }] : []),
    ].slice(-40);
    // One settled logical turn is one scheduler-visible result; the nudge
    // handoff and a failover retry are still the same turn.
    const resultRevision = !retry && !nudge ? nextResultRevision(worker.id) : null;
    const next = store.updateWorker(worker.id, {
      status: retry ? 'running' : nudge ? 'queued' : status,
      runId: null,
      sessionId,
      ...(resultRevision === null ? {} : { resultRevision }),
      ...(!recovering || recovered ? { connectionEpoch } : {}),
      ...(recovered ? { accountId: null, connectionManaged: true } : {}),
      ...(result.poolManaged ? { accountId: null, connectionManaged: true } : {}),
      // Only a settled logical turn counts: the nudge handoff and a failover
      // retry do not consume a turn; the run that finally settles does. This
      // also keeps `changeContext.turn` on the same number for both runs of a
      // nudged turn (the first run leaves its file capture open).
      turns: (worker.turns ?? 0) + Number(!retry && !nudge),
      ...(reviewed && !retry && !nudgeRetry
        ? { childReviewTurns: (worker.childReviewTurns ?? 0) + 1, childReviewPending: null } : {}),
      ...(acknowledged.length ? { childReviewDone: acknowledged } : {}),
      transcript,
      liveOutput: '',
      lastOutput: output,
      error,
      ...(explicitCancel ? { abandoned: true } : {}),
      usage: addUsage(currentRow?.usage, result.usage),
      updatedAt: now(),
      // Advisory mirrors for stores that keep the fields; the in-process sets
      // above make the same state survive a store that drops them.
      nudged: nudge,
      resumePrompt: nudge ? EMPTY_REPLY_PROMPT : null,
      timedOut: showTimedOut,
      ...(retry ? { ...retry, sessionId: null, accountId: null, connectionManaged: false, connectionEpoch,
        failovers: (worker.failovers ?? 0) + 1, failoverPending: true, failover } : {}),
    });
    if (acknowledged.length) children.report(worker.id, acknowledged);
    if (!retry && !nudge && status !== 'parked' && status !== 'idle') children?.stop(worker.id);
    children?.notify();
    if (!nudge) drainQueuedStarts();
    const settled = next ?? store.getWorker(worker.id);
    if (settled && !retry && !nudge) reportWorkerResult(settled, status);
    return nudge ? { ...settled, nudged: true, resumePrompt: EMPTY_REPLY_PROMPT } : settled;
  }

  async function runAttempts(worker, prompt, options) {
    let current = worker;
    do {
      // The queue gate and the runner can be separated by an await; take (and
      // on a nudge/failover retry renew) the cross-team lease immediately
      // before each runner start.
      holdScope(current);
      current = await runTurn(current, prompt, current.failoverPending ? { ...options, extraArgs: [] } : options);
    } while (current?.failoverPending);
    return current;
  }

  async function runWithReviews(worker, prompt, options) {
    // Roster children bypass this queue on purpose: their scheduler admits
    // them inside the parent's reserved scope (the parent may already be
    // parked). They must never wait for the parent's own lease.
    const rosterChild = isRosterTask(worker.taskId);
    // A follow-up can arrive while another team holds this checkout scope.
    // Persistent starts already persisted `queued`; for a follow-up (or a
    // start that lost the check-then-run race) hold the turn in the same
    // queue instead of running unleased.
    const crossTeamHeld = !rosterChild && worker.status !== 'queued'
      && Boolean(crossTeamScopeBlocker(worker, workerCheckoutKey(worker.cwd)));
    if (crossTeamHeld) {
      const queuedTimeoutMs = timeoutWithinBounds(options.timeoutMs);
      store.updateWorker(worker.id, {
        status: 'queued',
        ...(queuedTimeoutMs === null ? {} : { lastTimeoutMs: queuedTimeoutMs }),
        queuedStart: worker.queuedStart ?? {
          timeoutMs: queuedTimeoutMs ?? DEFAULT_TIMEOUT_MS,
          needsOriginalArgs: false,
        },
      });
    }
    if (worker.status === 'queued' || crossTeamHeld) {
      while (queueGate(worker)) {
        if (!await awaitStart(worker, options.signal)) {
          if (disposed) return null;
          return settleWorker(worker.id, { status: 'cancelled', queuedStart: null }, 'cancelled');
        }
      }
      if (disposed) return null;
      if (options.signal.aborted) return settleWorker(worker.id, { status: 'cancelled', queuedStart: null }, 'cancelled');
      if ((worker.connectionEpoch ?? null) !== (connections?.contextEpoch(worker.id) ?? null)) {
        return settleWorker(worker.id, {
          status: 'interrupted', queuedStart: null,
          error: 'The worker connection changed before launch.',
        }, 'interrupted');
      }
    }
    let current = worker.status === 'parked' ? worker : await runAttempts(worker, prompt, options);
    for (;;) {
      while (current?.status === 'parked') {
        const review = await children.review(current.id, options.signal);
        if (disposed) return null;
        if (options.signal.aborted) {
          children.stop(current.id);
          return settleWorker(current.id, { status: 'cancelled' }, 'cancelled');
        }
        if (!review) return settleWorker(current.id, { status: 'idle' }, 'settled');
        if (!current.sessionId || (connections?.contextEpoch(current.id) ?? null) !== (current.connectionEpoch ?? null)) {
          children.stop(current.id);
          return settleWorker(current.id, {
            status: 'failed',
            error: 'The original worker session is unavailable for its child reports.',
          }, 'failed');
        }
        const checkpoint = current.childReviewPending ?? [];
        const sameReview = checkpoint.length === review.ids.length && checkpoint.every((id, index) => id === review.ids[index]);
        if (!sameReview) store.updateWorker(current.id, {
          childReviewPending: review.ids,
          transcript: [...current.transcript, { role: 'user', text: review.prompt, at: now(), internal: 'subagent-review' }].slice(-40),
        });
        current = await runAttempts(current, review.prompt, { ...options, reviewed: review.ids });
      }
      if (current?.nudged !== true) return current;
      if (disposed) return null;
      // The one automatic continuation runs on the same native session with
      // the recorded prompt; per-start argv is not replayed for an internal
      // retry (like failover), and it is not a child review.
      const nudgePrompt = current.resumePrompt === EMPTY_REPLY_PROMPT ? current.resumePrompt : EMPTY_REPLY_PROMPT;
      current = await runAttempts(current, nudgePrompt, {
        ...options, extraArgs: [], reviewed: null, nudgeRetry: true,
      });
    }
  }

  function queueTurn(worker, prompt, options = {}) {
    // A new user/start turn is not the previous turn's watchdog failure.
    timedOutById.delete(worker.id);
    const cancel = new AbortController();
    cancellations.set(worker.id, cancel);
    const signal = options.signal ? AbortSignal.any([options.signal, cancel.signal]) : cancel.signal;
    const promise = runWithReviews(worker, prompt, { ...options, signal }).catch((error) => {
      if (disposed) return null;
      // A cancel already settled the row with the lead's reason. A runner that
      // throws while being stopped must not turn that cancellation into a
      // failure.
      const current = store.getWorker(worker.id);
      if (current?.status === 'cancelled' && current.abandoned === true) return current;
      children?.stop(worker.id);
      settleWorker(worker.id, {
        status: 'failed',
        runId: null,
        queuedStart: null,
        failoverPending: false,
        error: messageOf(error),
        nudged: false,
        resumePrompt: null,
        updatedAt: now(),
      }, 'failed');
      return store.getWorker(worker.id);
    });
    active.set(worker.id, promise);
    const clear = () => {
      active.delete(worker.id);
      cancellations.delete(worker.id);
      stoppingTurns.delete(worker.id);
      slotReservations.delete(worker.id);
      nudgingTurns.delete(worker.id);
      nudgedById.delete(worker.id);
      releaseScope(worker.id);
      if (resumeIntents.delete(worker.id)) {
        // A team resume arrived while this turn was stopping. Its settlement
        // may have overwritten the requeued row with `cancelled`/`failed`; the
        // explicit resume wins over that late write, then the normal turn path
        // starts it once.
        try {
          const current = store.getWorker(worker.id);
          if (current && !current.abandoned && teamAllowsLaunch(current)
            && ['cancelled', 'failed', 'interrupted'].includes(current.status)) {
            // The team resume's queued row may have been overwritten by this
            // turn's late settlement. Keep the timeout the row had, then the
            // stopped turn's own bound, before falling back to the default.
            const requeueTimeoutMs = timeoutWithinBounds(current.queuedStart?.timeoutMs)
              ?? timeoutWithinBounds(current.lastTimeoutMs)
              ?? timeoutWithinBounds(worker.lastTimeoutMs)
              ?? timeoutWithinBounds(options.timeoutMs)
              ?? DEFAULT_TIMEOUT_MS;
            store.updateWorker(worker.id, {
              status: 'queued',
              runId: null,
              error: null,
              abandoned: false,
              failoverPending: false,
              nudged: false,
              resumePrompt: null,
              timedOut: false,
              lastTimeoutMs: requeueTimeoutMs,
              queuedStart: {
                timeoutMs: requeueTimeoutMs,
                needsOriginalArgs: current.queuedStart?.needsOriginalArgs === true,
              },
              updatedAt: now(),
            });
          }
        } catch {
          // A store that refuses the row leaves the resume to the next request.
        }
        queueMicrotask(() => {
          if (!disposed) resumeQueued([worker.id]);
        });
      }
      children?.notify();
      drainQueuedStarts();
    };
    void promise.then(clear, clear);
    return promise;
  }

  function teamScopeForSpec({ profileId, leadSessionId, exec } = {}) {
    const lead = leadSessionId ?? exec?.reviewAgent?.session?.id ?? exec?.agent?.session?.id;
    let teamProfileId = profileId !== undefined ? profileId : exec?.teamProfileId;
    if (typeof teamProfileId === 'string') teamProfileId = teamProfileId.trim();
    if (teamProfileId === '') throw fail('profile_id must not be empty');
    if (teamProfileId === undefined && lead && typeof engine?.sessionTeamProfileId === 'function') {
      try { teamProfileId = engine.sessionTeamProfileId(lead); } catch {
        throw fail('Could not verify the team setup linked to this DSH session.');
      }
    }
    const snapshot = store.get();
    if (teamProfileId === undefined) teamProfileId = namedTeamOf(snapshot)?.id;
    return { lead, ...resolveTeamScope(snapshot, teamProfileId) };
  }

  function queuedTeamProfileId(spec) {
    return teamScopeForSpec(spec).teamProfileId;
  }

  /**
   * Resolve one persistent worker row without starting it. `start` and
   * `createQueued` share this validation and team/roster selection path; only
   * the launch differs. `forceQueued` keeps a dispatch-created row queued even
   * when no gate currently blocks it, so the durable queue owns its launch.
   */
  function prepareWorkerRecord({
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
    timeout,
    exec,
    extraArgs,
    mcp,
    files,
    readOnly = false,
    leadSessionId,
    architectScope,
    profileId,
    attempt: requestedAttempt,
    dependsOn,
    forceQueued = false,
  } = {}) {
    if (name !== undefined && name !== null && typeof name !== 'string') throw fail('name must be a string');
    if (requestedAttempt !== undefined && requestedAttempt !== null
      && (!Number.isFinite(requestedAttempt) || requestedAttempt < 1)) {
      throw fail('attempt must be a positive integer');
    }
    const { lead, teamProfileId, state } = teamScopeForSpec({ profileId, leadSessionId, exec });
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
    if (Array.isArray(dependsOn) && dependsOn.includes(id)) {
      throw fail('dependsOn cannot name the worker itself');
    }
    const account = pooled?.manages(entry.id, id) ? null : accountFor(providerOf(entry));
    const chosenProviderId = resolveProviderId(state, entry.id, pick ? pick.providerId : (providerId ?? state.defaults.providerId));
    if (pick) providerEnv(state, secrets, entry.id, pick.providerId, { roster: true });
    // Validate argv before anything is persisted, so a bad array never creates
    // a half-configured worker.
    const passthrough = normalizeExtraArgs(extraArgs);
    if (PI_RPC_HARNESSES.includes(entry.id) && mode !== 'ask' && passthrough.length > 0) {
      throw fail(`The ${entry.name} RPC permission bridge cannot enforce approval mode "${mode}" with extra CLI arguments.`);
    }
    const timeoutMs = timeoutOf(timeoutSeconds ?? timeout);
    const architectMailbox = architectScope ?? exec?.architectScope;
    const workRoot = cwdOf(cwd, exec);
    // Roster children are scheduled by `src/subagents.js`; direct persistent
    // starts wait for their file scope and for one free team slot.
    const queue = forceQueued || (!isChild && Boolean(queueGate({
      id, cwd: workRoot, files: fileScope, approval: mode, readOnly, teamProfileId,
    })));
    const record = {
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
      // The real bound this worker was launched with. It outlives `queuedStart`,
      // which a cancel/failed settlement clears, so a team resume can requeue
      // the worker with its original timeout instead of the default.
      lastTimeoutMs: timeoutMs,
      ...(queue ? { queuedStart: { timeoutMs, needsOriginalArgs: Boolean(passthrough.length && acceptsExtraArgs(entry)) },
        connectionEpoch: connections?.contextEpoch(id) ?? null } : {}),
      approval: mode,
      ...(typeof lead === 'string' && lead ? { leadSessionId: lead.slice(0, 300) } : {}),
      ...(typeof architectMailbox === 'string' && architectMailbox ? { architectScope: architectMailbox.slice(0, 100) } : {}),
      ...(teamProfileId === undefined ? {} : { teamProfileId }),
      ...(fileScope ? { files: fileScope } : {}),
      ...(mode === 'plan' && (readOnly || fileScope) ? { readOnly: true } : {}),
      ...(Array.isArray(dependsOn) ? { dependsOn } : {}),
      ...(requestedAttempt === undefined || requestedAttempt === null
        ? {} : { attempt: Math.min(Math.trunc(requestedAttempt), 1_000_000) }),
      taskId: assignmentId,
      // A path, or the sanitized server definition — never `env`. Stores that
      // keep the field persist it; `rememberMcp` bridges the ones that do not.
      mcp: normalizeMcp(mcp),
      transcript: [{ role: 'user', text: value, at: now() }],
      turns: 0,
      nudged: false,
      resumePrompt: null,
      timedOut: false,
      createdAt: now(),
      updatedAt: now(),
    };
    return {
      record,
      value,
      timeoutMs,
      passthrough,
      mode,
      assignmentId,
      requireSubagentApproval,
    };
  }

  function persistPreparedWorker(record) {
    const mcp = prepareMcp(record.id, record.mcp);
    const worker = store.upsertWorker({ ...record, mcp });
    const mcpRecord = rememberMcp(worker.id, worker.mcp ?? mcp);
    return { worker, mcpRecord };
  }

  async function start(spec = {}) {
    if (disposed) throw fail('workers are disposed');
    const {
      record, value, timeoutMs, passthrough, mode, assignmentId, requireSubagentApproval,
    } = prepareWorkerRecord(spec);
    const { worker, mcpRecord } = persistPreparedWorker(record);
    const promise = queueTurn(
      { ...worker, approval: mode, taskId: assignmentId, mcp: mcpRecord ?? worker.mcp ?? null },
      value,
      {
        timeoutMs,
        signal: spec.signal,
        mcp: mcpRecord,
        extraArgs: passthrough,
        requireSubagentApproval,
      },
    );
    if (spec.wait !== false) return withMcp(await promise);
    return withMcp(store.getWorker(worker.id));
  }

  /**
   * Persist a worker in `queued` without starting a turn. The validated spec
   * carries the same fields as `start` plus the durable queue metadata the
   * scheduler needs (`dependsOn`, `attempt`); the row is returned immediately
   * and `pumpQueued` owns its launch.
   */
  function createQueued(spec = {}) {
    if (disposed) throw fail('workers are disposed');
    const key = queuedKeyOf(spec.key);
    const dependsOn = dependsOnOf(spec.dependsOn);
    const { record } = prepareWorkerRecord({
      ...spec,
      dependsOn,
      forceQueued: true,
    });
    // The key is in-memory only: the dispatch ledger, not the worker row, is
    // the idempotency source. Returning it keeps the dispatch answer complete.
    const { worker } = persistPreparedWorker(record);
    return withMcp({ ...worker, key });
  }

  function createQueuedBatch(specs) {
    if (disposed) throw fail('workers are disposed');
    if (!Array.isArray(specs)) throw fail('queued worker specs must be an array');
    if (specs.length === 0) return [];
    const byKey = new Map();
    for (const spec of specs) {
      if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw fail('invalid queued worker spec');
      const key = queuedKeyOf(spec.key);
      if (byKey.has(key)) throw fail(`duplicate batch key ${JSON.stringify(key)}`);

      const ids = dependsOnOf(spec.dependsOn);
      const keys = dependsOnOf(spec.dependsOnKeys, 'dependsOnKeys');
      const dependencies = (ids ?? []).map((id) => {
        const row = store.getWorker(id);
        if (!row) throw fail(`unknown dependsOn worker id ${JSON.stringify(id)}`);
        return row;
      });
      for (const earlierKey of keys ?? []) {
        const earlier = byKey.get(earlierKey);
        if (!earlier) throw fail(`dependsOnKeys must name an earlier key in this batch: ${JSON.stringify(earlierKey)}`);
        dependencies.push(earlier);
      }
      const dependsOn = ids || keys ? dependsOnOf(dependencies.map(({ id }) => id)) : undefined;
      const { record } = prepareWorkerRecord({ ...spec, dependsOn, forceQueued: true });
      const scope = workerScopeOf(record);
      if (dependencies.some((row) => workerScopeOf(row) !== scope)) {
        throw fail('dependencies must belong to the same dispatch scope');
      }
      byKey.set(key, record);
    }

    const stagedFiles = [];
    let prepared;
    let workers;
    try {
      prepared = Array.from(byKey.values(), (record) => ({
        ...record,
        mcp: prepareMcp(record.id, record.mcp, stagedFiles),
      }));
      workers = store.insertQueuedWorkers(prepared);
    } catch (error) {
      for (const file of stagedFiles) {
        try { fs.rmSync(file, { force: true }); } catch { /* preserve the batch failure */ }
      }
      throw error;
    }
    return Array.from(byKey.keys(), (key, index) => {
      const worker = workers[index];
      rememberMcp(worker.id, worker.mcp ?? prepared[index].mcp);
      return withMcp({ ...worker, key });
    });
  }

  /** The queued rows of one dispatch scope, including team-only rows. */
  function queuedScopeRows(rows, scope) {
    const selected = selectTeamWorkers(rows, scope);
    const owner = teamScopeOwner(scope);
    // A team-only scope has no caller identity to compare. `selectTeamWorkers`
    // deliberately leaves wholly unowned rows out of it; a durable worker that
    // carries only this team profile is still its queued work, not another
    // team's.
    if (owner.leadSessionId === null && owner.architectScope === null && owner.teamProfileId !== null) {
      for (const row of rows) {
        if (row?.teamProfileId !== owner.teamProfileId || row.leadSessionId || row.architectScope) continue;
        if (!selected.includes(row)) selected.push(row);
      }
    }
    return selected;
  }

  /**
   * Start every eligible queued worker once. Eligibility is, in order:
   * dependencies settled `idle`/`completed`, a free team slot, then the same
   * file/scope lease `queueGate` applies to a direct start. A failed or
   * cancelled dependency fails the dependent with `dependency "<id>"
   * failed/cancelled` and never starts it. The rows that stay queued carry the
   * blocking reason in the returned report (the store may drop the advisory
   * field, in which case `withMcp` recomputes it on read).
   */
  function pumpQueued({ scope = null, now: at = undefined, ids = null, recovering = false } = {}) {
    const report = {
      started: [],
      queued: [],
      failed: [],
      reasons: { slot: 0, files: 0, scope: 0, dependency: 0, args: 0 },
    };
    if (disposed) return report;
    let rows = [];
    try { rows = store.listWorkers(60); } catch { rows = []; }
    rows = Array.isArray(rows) ? rows.reverse() : [];
    const scoped = scope === null || scope === undefined ? rows : queuedScopeRows(rows, scope);
    if (children && ids === null) {
      for (const worker of scoped) {
        if (active.has(worker.id) || worker.abandoned || !teamAllowsLaunch(worker)) continue;
        if (worker.status === 'parked') {
          void queueTurn(worker, null, { timeoutMs: DEFAULT_TIMEOUT_MS });
        } else if (worker.status === 'running' && worker.failoverPending) {
          const prompt = worker.transcript.findLast(({ role }) => role === 'user')?.text;
          if (prompt) void queueTurn(worker, prompt, { timeoutMs: DEFAULT_TIMEOUT_MS, reviewed: worker.childReviewPending ?? null });
          else settleWorker(worker.id, { status: 'failed', failoverPending: false, error: 'The worker request is unavailable for retry.' }, 'failed');
        }
      }
    }
    const pending = scoped
      .filter((worker) => worker?.status === 'queued' && typeof worker.id === 'string' && worker.id.length > 0)
      .filter((worker) => ids === null || ids.has(worker.id))
      .filter((worker) => !active.has(worker.id) && !stoppingTurns.has(worker.id) && !nudgingTurns.has(worker.id))
      // Newest-first listing is reversed above; a stable sort keeps that
      // creation order when timestamps are equal (a fake clock in tests).
      .sort((left, right) => (Number(left.createdAt) || 0) - (Number(right.createdAt) || 0));
    for (const snapshot of pending) {
      const worker = store.getWorker(snapshot.id);
      if (!worker || worker.status !== 'queued' || worker.abandoned || active.has(worker.id)
        || !teamAllowsLaunch(worker)) continue;
      const dependsOn = Array.isArray(worker.dependsOn) ? worker.dependsOn : [];
      const dependencies = dependsOn.map((id) => ({ id, row: store.getWorker(id) }));
      const broken = dependencies.find(({ row }) => !row || row.abandoned
        || row.status === 'failed' || row.status === 'cancelled');
      if (broken) {
        const error = broken.row
          ? `dependency "${broken.id}" failed/cancelled`
          : `dependency "${broken.id}" is missing`;
        settleWorker(worker.id, {
          status: 'failed',
          queuedStart: null,
          queueReason: null,
          error,
          ...(Number.isFinite(at) ? { updatedAt: at } : {}),
        }, 'failed');
        report.failed.push({ id: worker.id, error });
        continue;
      }
      const waiting = dependencies.find(({ row }) => !['idle', 'completed'].includes(row.status));
      if (waiting) {
        const reason = { kind: 'dependency', name: waiting.id };
        store.updateWorker(worker.id, { queueReason: reason });
        report.queued.push({ id: worker.id, reason });
        report.reasons.dependency += 1;
        continue;
      }
      // Startup retains the legacy waiters for ordinary worker starts. They
      // can be released by a runner or lease event even without a team pump.
      if (recovering) {
        if (launchQueuedWorker(worker, { recovering })) report.started.push(worker.id);
        continue;
      }
      const blocker = queueGate(worker);
      if (blocker) {
        const reason = blocker.kind === 'scope'
          ? blocker
          : blocker.kind === 'slot'
            ? { kind: 'slot' }
            : { kind: 'files', ...(blocker.name ? { name: blocker.name } : {}) };
        store.updateWorker(worker.id, { queueReason: reason });
        report.queued.push({ id: worker.id, reason });
        if (reason.kind === 'scope') report.reasons.scope += 1;
        else if (reason.kind === 'slot') report.reasons.slot += 1;
        else report.reasons.files += 1;
        continue;
      }
      // A row that needs per-start argv can only be launched by the process
      // that still holds those arguments; a restart already settles it through
      // `resumePending`. Leave it for that path.
      if (worker.queuedStart?.needsOriginalArgs) {
        const reason = { kind: 'args' };
        store.updateWorker(worker.id, { queueReason: reason });
        report.queued.push({ id: worker.id, reason });
        report.reasons.args += 1;
        continue;
      }
      slotReservations.add(worker.id);
      if (!launchQueuedWorker(worker)) {
        slotReservations.delete(worker.id);
        continue;
      }
      report.started.push(worker.id);
    }
    return report;
  }

  async function followup({
    id,
    prompt,
    key,
    timeoutSeconds,
    wait = true,
    signal,
    extraArgs,
    requireSubagentApproval = false,
    files,
    readOnly,
  } = {}) {
    if (disposed) throw fail('workers are disposed');
    if (typeof id !== 'string') throw fail('worker id is required');
    const worker = store.getWorker(id);
    if (!worker) throw fail('unknown worker');
    stateForWorker(worker);
    const followupKey = followupKeyOf(key);
    // The new turn inherits the original worker's write scope unless the
    // caller names one; an explicit read_only turns the turn into plan mode and
    // clearing it restores the pre-plan approval mode.
    const requestedFiles = files === undefined ? undefined : filesOf(files);
    if (readOnly !== undefined && typeof readOnly !== 'boolean') throw fail('read_only must be a boolean');
    const effectiveReadOnly = readOnly === undefined ? worker.readOnly === true : readOnly;
    let mode = approvalOf(worker.approval);
    if (readOnly === true) mode = 'plan';
    else if (readOnly === false && worker.readOnly === true && mode === 'plan') mode = 'ask';
    // A keyed call must compare the requested turn before the "still running"
    // gate: a repeated key is answered by the turn it names. A keyless call
    // keeps the original validation order below.
    let value = null;
    let passthrough = null;
    let timeoutMs = null;
    let requestHash = null;
    if (followupKey) {
      value = promptOf(prompt);
      passthrough = normalizeExtraArgs(extraArgs);
      timeoutMs = timeoutOf(timeoutSeconds);
      requestHash = followupContentHash({
        prompt: value,
        timeoutMs,
        extraArgs: passthrough,
        requireSubagentApproval,
        files: requestedFiles,
        readOnly: readOnly === undefined ? null : readOnly,
      });
      const cacheKey = JSON.stringify([id, followupKey]);
      const cached = followupKeys.get(cacheKey);
      if (cached) {
        if (cached.hash !== requestHash) {
          throw fail('idempotency key was already used with different arguments.');
        }
        // The earlier turn is the answer, whether it is still running or
        // settled: never queue the same request twice.
        if (wait) return withMcp(await cached.promise);
        return withMcp(store.getWorker(id));
      }
      // A restart has no promise to reuse; the persisted record is its answer.
      const record = followupRecordOf(id, followupKey);
      if (record) {
        if (record.requestHash !== requestHash) {
          throw fail('idempotency key was already used with different arguments.');
        }
        const current = store.getWorker(id);
        const snapshot = record.result && typeof record.result === 'object' ? record.result : null;
        if (snapshot) return withMcp({ ...(current ?? {}), ...snapshot });
        if (current) return withMcp(current);
        throw fail('the earlier keyed follow-up has no stored result');
      }
    }
    if (['queued', 'running', 'parked'].includes(worker.status) || active.has(id)) throw fail('worker is still running');
    if (!worker.sessionId) throw fail('this worker has no resumable session');
    const entry = entryFor(store.get(), worker.agent);
    if (requireSubagentApproval || isRosterTask(worker.taskId)) {
      checkSubagentApproval(entry, mode);
    } else if (PI_RPC_HARNESSES.includes(entry.id) && mode !== 'ask' && !supportsApprovalMode(entry.id, mode)) {
      throw fail(`${entry.name} does not support approval mode "${mode}" on this runner`);
    }
    if (value === null) value = promptOf(prompt);
    if (passthrough === null) passthrough = normalizeExtraArgs(extraArgs);
    if (timeoutMs === null) timeoutMs = timeoutOf(timeoutSeconds);
    if (PI_RPC_HARNESSES.includes(entry.id) && mode !== 'ask' && passthrough.length > 0) {
      throw fail(`The ${entry.name} RPC permission bridge cannot enforce approval mode "${mode}" with extra CLI arguments.`);
    }
    const followupTimeoutMs = timeoutWithinBounds(timeoutMs);
    const next = store.updateWorker(id, {
      status: 'running',
      liveTools: [],
      // Every resume is a new attempt; the previous turn's settlement state is
      // cleared while the native session is kept.
      attempt: (Number(worker.attempt) || 1) + 1,
      ...(followupTimeoutMs === null ? {} : { lastTimeoutMs: followupTimeoutMs }),
      failovers: 0,
      failover: null,
      failoverPending: false,
      transcript: [
        ...(Array.isArray(worker.transcript) ? worker.transcript : []),
        { role: 'user', text: value, at: now() },
      ].slice(-40),
      lastOutput: '',
      // The store's worker shape has no `summary`; custom stores that keep it
      // see the same reset as the checkpoint/last output.
      summary: null,
      checkpoint: null,
      error: null,
      abandoned: false,
      // A follow-up is fresh work: it gets its own empty-reply nudge and is
      // no longer the previous turn's watchdog failure.
      nudged: false,
      resumePrompt: null,
      timedOut: false,
      approval: mode,
      ...(requestedFiles === undefined ? {} : { files: requestedFiles }),
      readOnly: effectiveReadOnly,
      updatedAt: now(),
    });
    // The stored MCP record is reused; `mcpFor` also falls back to the bridge
    // map for stores that drop the field.
    const storedMcp = normalizeMcp(next?.mcp) ?? normalizeMcp(worker.mcp);
    const mcpRecord = storedMcp ? rememberMcp(id, storedMcp) : (mcpById.get(id) ?? null);
    const promise = queueTurn({ ...next, approval: approvalOf(next?.approval ?? worker.approval) }, value, {
      timeoutMs,
      signal,
      mcp: mcpRecord,
      extraArgs: passthrough,
      requireSubagentApproval,
    });
    if (followupKey) {
      followupKeys.set(JSON.stringify([id, followupKey]), { hash: requestHash, promise });
      while (followupKeys.size > FOLLOWUP_CACHE_MAX) {
        followupKeys.delete(followupKeys.keys().next().value);
      }
      const starting = store.getWorker(id) ?? next;
      rememberFollowupRecord({
        workerId: id, key: followupKey, requestHash, result: starting, settled: false,
      });
      // The provisional record answers a restart while the turn is still
      // running; the settled snapshot then becomes the durable answer.
      void promise.then((settled) => {
        rememberFollowupRecord({
          workerId: id,
          key: followupKey,
          requestHash,
          result: settled ?? store.getWorker(id) ?? starting,
          settled: true,
        });
      }, () => {
        rememberFollowupRecord({
          workerId: id,
          key: followupKey,
          requestHash,
          result: store.getWorker(id) ?? starting,
          settled: true,
        });
      });
    }
    if (wait) return withMcp(await promise);
    return withMcp(store.getWorker(id));
  }

  function cancel(id, reasonOrOptions) {
    const worker = store.getWorker(id);
    if (!worker) throw fail('unknown worker');
    const reason = cancelReasonOf(reasonOrOptions);
    // The visible status changes immediately. A live turn still owns its
    // files and slot until the runner settles in queueTurn.
    if (worker.runId && cancellations.has(id)) stoppingTurns.add(id);
    if (worker.runId) setWaitingForInput(worker.runId, false);
    cancellations.get(id)?.abort();
    if (worker.runId) runner.cancel(worker.runId);
    const patch = {
      status: 'cancelled',
      runId: null,
      queuedStart: null,
      queueReason: null,
      failoverPending: false,
      failover: null,
      abandoned: worker.abandoned === true || reasonOrOptions?.abandon !== false,
      error: reason,
      nudged: false,
      resumePrompt: null,
      timedOut: false,
      childReviewPending: null,
      liveOutput: '',
      updatedAt: now(),
    };
    // A repeated cancel is not a second result; the first one already advanced
    // the task's wake watermark. It still keeps the explicit abandoned note.
    const stopped = worker.status === 'cancelled'
      ? store.updateWorker(id, patch)
      : settleWorker(id, patch, 'cancelled');
    // Stop and settle this worker's sub-agents through the existing scheduler
    // seam so no parked child or child review is left dangling.
    children?.stop(id);
    slotReservations.delete(id);
    nudgingTurns.delete(id);
    nudgedById.delete(id);
    timedOutById.delete(id);
    // A cancel after a resume cancels that intent too.
    resumeIntents.delete(id);
    // A live turn keeps its scope until the runner settles (the `clear` path
    // releases it); a queued or dormant worker can free it immediately.
    if (!active.has(id) && !stoppingTurns.has(id)) releaseScope(id);
    drainQueuedStarts();
    return withMcp(stopped);
  }

  /**
   * Settle persisted `running` rows whose process no longer exists.
   *
   * A row is live when this manager still has its turn (`active`) or its run id
   * (`activeRuns`). Anything else that has been `running` since before
   * `staleMs` is an orphan: the turn ended without a report, so it takes the
   * failure settlement (same row shape as a runner failure), releases the file
   * lease/queue reservation and wakes the team through `onWorkerResult`.
   * Missing/unreadable `updatedAt` is treated as stale; a fresh stamp is not.
   */
  function reconcileOrphans({ now: at = undefined, staleMs = ORPHAN_RUN_MS } = {}) {
    if (disposed) return [];
    const requestedStamp = typeof at === 'function' ? at() : at;
    const stampNumber = Number(requestedStamp);
    const stamp = Number.isFinite(stampNumber) && stampNumber >= 0 ? Math.trunc(stampNumber) : now();
    const staleNumber = Number(staleMs);
    const stale = Number.isFinite(staleNumber) && staleNumber >= 0 ? Math.trunc(staleNumber) : ORPHAN_RUN_MS;
    let rows = [];
    try { rows = store.listWorkers(60); } catch { rows = []; }
    const handled = [];
    for (const worker of Array.isArray(rows) ? rows : []) {
      if (!worker || worker.status !== 'running') continue;
      if (children && worker.failoverPending) continue; // Persisted continuation, not a lost process.
      if (typeof worker.id !== 'string' || worker.id.length === 0) continue;
      if (active.has(worker.id)) continue;
      if (typeof worker.runId === 'string' && worker.runId.length > 0 && activeRuns.has(worker.runId)) continue;
      const updatedAt = Number(worker.updatedAt);
      // An unreadable stamp cannot prove freshness, so it counts as stale.
      if (Number.isFinite(updatedAt) && stamp - updatedAt <= stale) continue;
      children?.stop(worker.id);
      // Release the lease even when this process did not reserve it (a restart
      // inherits the registry row, not the in-memory `scopeLeases` marker).
      scopeLeases.delete(worker.id);
      try { scopeRegistry.release(worker.id); } catch { /* advisory */ }
      queuedStarts.delete(worker.id);
      slotReservations.delete(worker.id);
      nudgingTurns.delete(worker.id);
      stoppingTurns.delete(worker.id);
      nudgedById.delete(worker.id);
      timedOutById.delete(worker.id);
      const transcript = [
        ...(Array.isArray(worker.transcript) ? worker.transcript : []),
        { role: 'assistant', text: ORPHAN_RUN_ERROR, at: stamp },
      ].slice(-40);
      const settled = settleWorker(worker.id, {
        status: 'failed',
        runId: null,
        queuedStart: null,
        failoverPending: false,
        liveOutput: '',
        error: ORPHAN_RUN_ERROR,
        nudged: false,
        resumePrompt: null,
        timedOut: false,
        transcript,
        updatedAt: stamp,
      }, 'orphaned');
      if (settled) handled.push(worker.id);
    }
    if (handled.length > 0) {
      children?.notify();
      drainQueuedStarts();
    }
    return handled;
  }

  /**
   * Admit the requeued rows through the same gates as the resident pump.
   * A turn still stopping holds its place until its runner settles.
   */
  function resumeQueued(ids = null) {
    if (disposed) return [];
    const wanted = Array.isArray(ids)
      ? new Set(ids.filter((id) => typeof id === 'string' && id.length > 0))
      : null;
    let rows = [];
    try { rows = store.listWorkers(60); } catch { rows = []; }
    const deferred = [];
    if (wanted !== null) {
      for (const worker of rows) {
        if (worker?.status !== 'queued' || worker.abandoned || !wanted.has(worker.id)
          || !active.has(worker.id) || !teamAllowsLaunch(worker)) continue;
        // The row was requeued while its aborted turn is still winding down; the
        // clear path consumes this intent and starts the row once.
        resumeIntents.add(worker.id);
        deferred.push(worker.id);
      }
    }
    return [...pumpQueued({ ids: wanted }).started, ...deferred];
  }

  /**
   * The one launch path for a persisted `queued` row: its recorded user prompt
   * becomes the turn, its stored timeout is reused, and `queueTurn` still
   * waits for the normal gate. Returns false when the row has no resumable
   * request and was settled `interrupted` instead.
   */
  function launchQueuedWorker(worker, { recovering = false } = {}) {
    const lastEntry = Array.isArray(worker.transcript) ? worker.transcript.at(-1) : null;
    if (lastEntry?.role === 'system' && lastEntry.text === EMPTY_REPLY_PROMPT) {
      nudgedById.add(worker.id);
      nudgingTurns.add(worker.id);
      void queueTurn(worker, EMPTY_REPLY_PROMPT, {
        timeoutMs: DEFAULT_TIMEOUT_MS, mcp: worker.mcp, nudgeRetry: true,
      });
      return true;
    }
    const prompt = Array.isArray(worker.transcript)
      ? worker.transcript.findLast(({ role, internal }) => role === 'user' && !internal)?.text
      : null;
    if (typeof prompt !== 'string' || prompt.length === 0
      || (recovering && (!worker.queuedStart || worker.queuedStart.needsOriginalArgs))) {
      settleWorker(worker.id, {
        status: 'interrupted',
        queuedStart: null,
        error: 'Resubmit the worker to apply its original launch options.',
      }, 'interrupted');
      return false;
    }
    const timeoutMs = timeoutWithinBounds(worker.queuedStart?.timeoutMs)
      ?? timeoutWithinBounds(worker.lastTimeoutMs)
      ?? DEFAULT_TIMEOUT_MS;
    void queueTurn(worker, prompt, { timeoutMs, mcp: worker.mcp });
    return true;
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
    if (waitingInputByRun.size > 0) {
      waitingInputByRun.clear();
      store.invalidateRuntimeRevision?.();
    }
    for (const waiter of reviewWaiters.values()) waiter.resolve(null);
    reviewWaiters.clear();
    for (const cancel of cancellations.values()) cancel.abort();
    for (const worker of store.listWorkers(60)) {
      if (worker.runId) {
        try { runner.cancel(worker.runId); } catch { /* ignore */ }
      }
    }
    for (const id of [...scopeLeases]) {
      try { scopeRegistry.release(id); } catch { /* advisory */ }
    }
    scopeLeases.clear();
    active.clear();
    activeRuns.clear();
    resumeIntents.clear();
    cancellations.clear();
    stoppingTurns.clear();
    queuedStarts.clear();
    slotReservations.clear();
    nudgingTurns.clear();
    followupKeys.clear();
    nudgedById.clear();
    timedOutById.clear();
    toolActivityById.clear();
    for (const timer of watchdogTimers) clearInterval(timer);
    watchdogTimers.clear();
    mcpById.clear();
  }

  return {
    start,
    createQueued,
    createQueuedBatch,
    queuedTeamProfileId,
    pumpQueued,
    followup,
    cancel,
    supportsSubagentApproval,
    supportsApprovalMode,
    hasRunningTurn,
    scopeRegistry,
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
    reconcileOrphans,
    resumeQueued,
    notifyQueuedStarts: drainQueuedStarts,
    resumePending() {
      pumpQueued({ recovering: true });
    },
    async whenSettled(id, { includeQueued = false } = {}) {
      if (!includeQueued) return withMcp(await (active.get(id) ?? store.getWorker(id)));
      const worker = store.getWorker(id);
      if (disposed || !reviewPending(worker)) return withMcp(worker);
      let waiter = reviewWaiters.get(id);
      if (!waiter) {
        waiter = Promise.withResolvers();
        reviewWaiters.set(id, waiter);
      }
      return waiter.promise;
    },
    dispose,
    /** Snapshot for the browser, with transcript included. */
    state() {
      return store.listWorkers(30).map((worker) => withMcp(worker));
    },
  };
}
