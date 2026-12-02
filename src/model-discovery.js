/**
 * Model discovery — the live model catalog of every installed CLI plus the
 * configured OpenAI-compatible providers.
 *
 * This mirrors PandaCode's `src-tauri/src/providers.rs` exactly:
 *   - claude: `claude -p --input-format stream-json …`, then one control
 *     request (`initialize`); the response carries `models[]` with `value`,
 *     `resolvedModel`, `displayName`, `supportsEffort`,
 *     `supportedEffortLevels` and `contextWindow`.
 *   - codex: `codex app-server`, JSON-RPC `initialize` → `initialized` →
 *     `model/list`; each row has `model`, `displayName`, `hidden`,
 *     `supportedReasoningEfforts` and `defaultReasoningEffort`.
 *   - opencode: v2's standalone model API or v1's verbose catalog, with
 *     `opencode models` as the fallback for CLI builds without metadata. A
 *     catalog that advertises Zen ids (`opencode/…`) is reconciled against the
 *     ACP session's own `model` option: the session only switches to ids it
 *     advertises, while the native catalog can still name a removed free row.
 *   - kimi: `kimi provider list --json` (the CLI's own configured catalog).
 *   - pi / omp: `--mode rpc` JSON-lines `get_available_models`.
 *   - muse: `muse serve --no-session-log` JSON-RPC `initialize` → `model/list`.
 *   - zcode: `zcode app-server` JSON-RPC `session/create` (session metadata).
 *   - ACP harnesses (minimax, deepseek, commandcode, cline, kilo,
 *     github-copilot, devin, hermes, antigravity, grok): an `initialize` → `session/new`
 *     exchange whose result advertises the catalog; grok answers from
 *     `initialize` alone.
 *   - glm / mimo: the documented Coding Plan / Token Plan ids
 *     (providers/glm.rs, providers/mimo.rs — a documented plan lineup, not a
 *     guess) exactly like PandaCode's static dispatch arms.
 *   - providers: an OpenAI-compatible `/models` endpoint.
 *
 * Nothing is guessed: when a CLI cannot answer, the entry is `ok:false` with a
 * short error and the UI must say so. Every result is bounded (model count,
 * bytes, time) and cached, so a broken CLI is not hammered by the UI. API keys
 * are used for one request and never appear in a result, an error or the store;
 * no probe echoes argv or stderr back.
 *
 * `createModelDiscovery` and the pure catalog helpers are exported; the
 * spawn/exec defaults stay internal.
 */
import { reserveKiloStartup } from './kilo-startup.js';
import { familyDiscoverySettings } from './claude-family.js';
import { normalizeProviders } from './providers.js';
import { codexSkills } from './codex-skills.js';
import { acpPromptCommands, claudePromptCommands, claudeRecipeCommandNames, claudeTerminalSlashNames, museSkillCommands, piPromptCommands, slashCommandNames } from './slash-catalog.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { StringDecoder } from 'node:string_decoder';
import { CATALOG, getAgent } from './catalog.js';
import { mapLimit, launchEnv, launchFailure, resolveCommandPath, toSpawnTarget } from './detect.js';
import { widenPath } from './launch.js';
import { childEnvValue, mergeChildEnv, removeChildEnv } from './child-env.js';
import { ACP_LAUNCH, acpDiscoveryEnvironment, externalPath } from './acp-harnesses.js';
import { normalizeHarnessEffort } from './adapters.js';
import { MUSE_CLIENT_INFO, museCommandId } from './muse-driver.js';
import { codexFastTier, readGoalState } from './codex-appserver-driver.js';
import { VERSION } from './version.js';

const SECTION = 'modelCatalog';
const SUCCESS_TTL_MS = 10 * 60_000;
const FAILURE_TTL_MS = 60_000;
const FETCH_TIMEOUT_MS = 8_000;
const RUN_TIMEOUT_MS = 15_000;
const OPENCODE_VERSION_TIMEOUT_MS = 5_000;
const OPENCODE_SESSION_TIMEOUT_MS = 20_000;
const MAX_OPENCODE_MODELS = 10_000;
/** Bumped when the cached rows gain a new meaning (v2: reconciled with the ACP session). */
const OPENCODE_CATALOG_FORMAT = 2;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_LIVE_BYTES = 2 * 1024 * 1024;
const MAX_LIVE_FRAME = 256 * 1024;
const MAX_PROVIDER_MODELS = 200;
const MAX_AGENT_MODELS = 200;
const MAX_LIVE_MODELS = 100;
const MAX_ID_CHARS = 200;
const MAX_MODEL_NAME_CHARS = 200;
const MAX_DESCRIPTION_CHARS = 1000;

const CLAUDE_TIMEOUT_MS = 15_000;
const CODEX_TIMEOUT_MS = 8_000;
const CODEX_THREAD_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const KIMI_TIMEOUT_MS = 8_000;
const PI_TIMEOUT_MS = 15_000;
const MUSE_TIMEOUT_MS = 20_000;
const ZCODE_TIMEOUT_MS = 20_000;
/** ACP servers boot slowly (PandaCode waits 60 s); stay bounded below that. */
const ACP_TIMEOUT_MS = 60_000; // `acp.rs::DISCOVERY_STARTUP`
/** OpenCode, Pi/omp and ZCode catalogs can be large. */
const LARGE_CATALOG_BYTES = 16 * 1024 * 1024;
/** omp reassembles protocol-v2 responses up to this size. */
const MAX_REASSEMBLED_BYTES = 64 * 1024 * 1024;
/** `providers.rs::MAX_FRAME` and `MODEL_CATALOG_LIMIT` also bound discovery. */
const MAX_ACP_FRAME_BYTES = 64 * 1024 * 1024;
const MAX_ACP_CHOICES = 10_000;
const MAX_ACP_OPTIONS = 64;
const ACP_CATALOG_FORMAT = 1;
// DeepSeek shares a single effort option across all models.
const MAX_ACP_EFFORTS = 64;
/** CLI probes `discoverAll` may run at once. */
const DISCOVERY_CONCURRENCY = 3;

const PROVIDER_SOURCE = 'api';
const OPENCODE_SOURCE = 'opencode';
const CLAUDE_SOURCE = 'claude';
const CODEX_SOURCE = 'codex';
const KIMI_SOURCE = 'kimi';
const MUSE_SOURCE = 'muse';
const ZCODE_SOURCE = 'zcode';
const GLM_SOURCE = 'glm';
const MIMO_SOURCE = 'mimo';
const PI_SOURCE = 'pi';
const OMP_SOURCE = 'omp';
const CATALOG_SOURCE = 'catalog';

const OPENCODE_LINE = /^[\w.-]+\/[\w.:-]+$/;
const OPENCODE_EFFORT = /^[\w-]{1,64}$/;
const OPENCODE_EFFORT_ORDER = ['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** The effort levels our adapters can really pass to a CLI. */
const EFFORT_IDS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
const EFFORT_RANK = new Map(EFFORT_IDS.map((id, index) => [id, index]));

const CLAUDE_STREAM_ARGS = Object.freeze([
  '-p',
  '--input-format', 'stream-json',
  '--output-format', 'stream-json',
  '--verbose',
  '--permission-prompt-tool', 'stdio',
  '--no-session-persistence',
]);
const CLAUDE_MODEL_ARGS = Object.freeze([
  ...CLAUDE_STREAM_ARGS,
  '--strict-mcp-config',
  '--mcp-config', '{"mcpServers":{}}',
  '--settings', '{"disableAllHooks":true}',
]);

const CLAUDE_REQUEST_ID = 'agent-hub-models';
const CLAUDE_MCP_STATUS_ID = 'agent-hub-mcp-prompt-status';
const CLAUDE_REQUEST = `${JSON.stringify({
  type: 'control_request',
  request_id: CLAUDE_REQUEST_ID,
  request: { subtype: 'initialize', hooks: null },
})}\n`;

function discoveryChildEnv(baseEnv, options) {
  const childEnv = mergeChildEnv(process.platform, baseEnv, options?.env);
  for (const name of Array.isArray(options?.envRemove) ? options.envRemove : []) {
    removeChildEnv(childEnv, name, process.platform);
  }
  return childEnv;
}

/** Both probe protocols resolve npm shims with the environment they launch. */
async function probeSpawnTarget(command, args, env) {
  try {
    const resolved = await resolveCommandPath(command, { env });
    return toSpawnTarget(resolved ?? command, args, process.platform, env);
  } catch {
    return toSpawnTarget(command, args, process.platform, env);
  }
}

async function defaultRunCommand(command, args = [], options = {}) {
  const { timeoutMs = RUN_TIMEOUT_MS, maxBuffer = MAX_BODY_BYTES, cwd } = options;
  const env = widenPath(discoveryChildEnv(process.env, options));
  const target = await probeSpawnTarget(command, args, env);
  // A launch `toSpawnTarget` refuses is a probe that could not start.
  const refused = launchFailure(target);
  if (refused) return { ok: false, code: null, stdout: '', stderr: refused, timedOut: false };
  return new Promise((resolve) => {
    const child = execFile(
      target.command,
      target.args,
      {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer,
        cwd,
        encoding: 'utf8',
        shell: false,
        windowsVerbatimArguments: Boolean(target.windowsVerbatimArguments),
        stdio: ['ignore', 'pipe', 'pipe'],
        // The harness's saved variables, and only what the launch itself implies (`ELECTRON_RUN_AS_NODE`).
        env: launchEnv(target, env),
      },
      (error, stdout, stderr) => {
        const code = error && typeof error.code === 'number' ? error.code : error ? null : 0;
        resolve({
          ok: !error,
          code,
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : '',
          timedOut: Boolean(error?.killed),
        });
      },
    );
    child?.on?.('error', () => {});
  });
}

function normalizeId(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 && trimmed.length <= 100 ? trimmed : '';
}

function cleanText(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.includes('\0')) return '';
  return trimmed.slice(0, MAX_ID_CHARS);
}

/** A model id the CLI can be invoked with: non-empty, bounded, no control chars. */
function validModelId(value) {
  if (typeof value !== 'string') return '';
  const id = value.trim();
  if (id.length === 0 || id.length > MAX_ID_CHARS) return '';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(id)) return '';
  return id;
}

/**
 * The id an OpenCode ACP session accepts for a discovered `provider/model` row.
 *
 * `opencode models` names its rows `provider/model`. OpenCode Zen is the
 * `opencode` provider and the Go plan is `opencode-go`; the two spellings are
 * separate namespaces over the same catalog, and an ACP `session/new` only
 * switches to an id it advertises (`session/set_config_option` answers
 * `model not found` for anything else). So an exact advertised id wins; else
 * the same model under the sibling provider (`opencode/x` ⇄ `opencode-go/x`) is
 * used. A model both providers advertise keeps the discovered spelling.
 *
 * The map is idempotent: it returns either an advertised id (which the next
 * pass keeps) or an id with no advertised sibling (which the next pass keeps
 * too), so `map(map(id)) === map(id)` for a fixed advertised set.
 */
export function mapOpencodeSessionId(value, acceptedIds) {
  const id = validModelId(value);
  if (id.length === 0) return '';
  const accepted = acceptedIds instanceof Set
    ? acceptedIds
    : new Set(Array.isArray(acceptedIds) ? acceptedIds.map(validModelId).filter(Boolean) : []);
  if (accepted.has(id)) return id;
  const slash = id.indexOf('/');
  if (slash <= 0 || slash === id.length - 1) return id;
  const provider = id.slice(0, slash);
  const model = id.slice(slash + 1);
  const sibling = provider === 'opencode'
    ? `opencode-go/${model}`
    : provider === 'opencode-go' ? `opencode/${model}` : '';
  return sibling.length > 0 && accepted.has(sibling) ? sibling : id;
}

function modelText(value, fallback, limit = MAX_MODEL_NAME_CHARS) {
  const text = typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, limit)
    : '';
  return text.length > 0 ? text : fallback;
}

function emptySection() {
  return { updatedAt: 0, providers: {}, agents: {} };
}

/** One reasoning-effort row, limited to levels our adapters really support. */
function effortRow(id, description) {
  const effortId = typeof id === 'string' ? id.trim().toLowerCase() : '';
  if (!EFFORT_RANK.has(effortId)) return null;
  return {
    id: effortId,
    name: effortId,
    description: modelText(description, '', 200) || null,
  };
}

function effortRows(values, describe) {
  const out = [];
  for (const value of Array.isArray(values) ? values : []) {
    const row = effortRow(value, typeof describe === 'function' ? describe(value) : undefined);
    if (!row || out.some((item) => item.id === row.id)) continue;
    out.push(row);
  }
  out.sort((a, b) => EFFORT_RANK.get(a.id) - EFFORT_RANK.get(b.id));
  return out;
}

function opencodeEfforts(values) {
  const ids = [...new Set(values.filter(id => typeof id === 'string' && OPENCODE_EFFORT.test(id)))].slice(0, 20);
  return ids.map(id => ({ id, name: id, description: null }));
}

function hasAcpEfforts(source) {
  return source === 'grok' || Object.hasOwn(ACP_AGENTS, source);
}

function acpEfforts(source, entries, limit = MAX_ACP_EFFORTS) {
  const rows = [];
  const seen = new Set();
  for (const entry of entries) {
    const raw = typeof entry === 'string' ? entry : typeof entry?.id === 'string' ? entry.id : entry?.value;
    const id = normalizeHarnessEffort(source, raw);
    if (id === null || seen.has(id)) continue;
    seen.add(id);
    rows.push({
      id,
      name: modelText(entry?.label ?? entry?.name, id, 80),
      description: modelText(entry?.description, '', 500) || null,
    });
    if (rows.length >= limit) break;
  }
  return rows;
}

/** The row every catalog starts with, identical to PandaCode's default_choice. */
export function defaultChoice(source) {
  return {
    id: 'default',
    name: 'Default',
    description: 'Use the model configured in the CLI',
    source,
    reasoningEfforts: [],
    defaultReasoningEffort: null,
    contextWindow: null,
  };
}

function normalizeModelRow(model, source) {
  const id = validModelId(model?.id);
  if (id.length === 0) return null;
  const modelSource = model?.source ?? source;
  const nativeEfforts = Array.isArray(model?.reasoningEfforts) ? model.reasoningEfforts : [];
  const effortValues = nativeEfforts.map(item => item?.id ?? item);
  const efforts = modelSource === OPENCODE_SOURCE
    ? opencodeEfforts(effortValues)
    : hasAcpEfforts(modelSource)
      ? acpEfforts(modelSource, nativeEfforts)
      : effortRows(effortValues, value => nativeEfforts.find(item => item?.id === value)?.description);
  const effortIds = new Set(efforts.map((item) => item.id));
  const defaultEffort = typeof model?.defaultReasoningEffort === 'string'
    && effortIds.has(model.defaultReasoningEffort)
    ? model.defaultReasoningEffort
    : null;
  const window = Number(model?.contextWindow);
  return {
    id,
    name: modelText(model?.name, id),
    description: modelText(model?.description, ''),
    source: typeof model?.source === 'string' && model.source.length > 0 ? model.source : source,
    reasoningEfforts: efforts,
    defaultReasoningEffort: defaultEffort,
    contextWindow: Number.isFinite(window) && window > 0 && window <= 1_000_000_000 ? Math.floor(window) : null,
  };
}

function cloneEntry(entry) {
  const models = Array.isArray(entry?.models)
    ? entry.models
      .map((model) => normalizeModelRow(model, entry?.source))
      .filter(Boolean)
    : [];
  return {
    ok: Boolean(entry?.ok),
    models,
    fetchedAt: Number.isFinite(entry?.fetchedAt) ? entry.fetchedAt : 0,
    error: typeof entry?.error === 'string' && entry.error.length > 0 ? entry.error : null,
    // Only a failure that kept an earlier list carries this (see retainLastGood).
    ...(Number.isFinite(entry?.lastOkAt) ? { lastOkAt: entry.lastOkAt } : {}),
  };
}

/**
 * A failed read keeps the last successful list.
 *
 * A probe that times out or fails says nothing about which models exist, so it
 * must not erase the list an earlier read did report (PandaCode's picker keeps
 * the stored catalog too and only marks that harness unavailable, with the
 * reason). The entry stays a failure (`ok: false`, its `error`, the new
 * `fetchedAt`, so the short failure TTL re-asks soon); it only carries the
 * earlier `models` and `lastOkAt`, the time that list was read. With nothing
 * to keep, the failure is the plain empty one.
 */
function retainLastGood(previous, entry) {
  if (!entry || entry.ok !== false) return entry;
  if ((previous?.launchPath ?? null) !== (entry.launchPath ?? null)) return entry;
  const models = Array.isArray(previous?.models) ? previous.models : [];
  // An earlier success, or the list such a success left on an earlier failure
  // (so a second failure keeps it too, under the first success's time).
  const keeps = previous?.ok === true || Number.isFinite(previous?.lastOkAt);
  if (!keeps || models.length === 0) return entry;
  return {
    ...entry,
    models,
    ...(previous.piRelayOrigin ? { piRelayOrigin: previous.piRelayOrigin } : {}),
    lastOkAt: Number.isFinite(previous.lastOkAt) ? previous.lastOkAt : previous.fetchedAt,
  };
}

class ProbeLaunchRefused extends Error {}

/**
 * Default streaming spawn. On Windows every CLI here is an npm `.cmd` shim,
 * which `spawn` cannot start directly: the shim is resolved and started as the
 * runner starts a CLI (`toSpawnTarget`, `launch.js`). Only fixed argv built by
 * this module is ever passed — never user text.
 */
async function defaultSpawnProcess(command, args, spawnOptions = {}) {
  const env = widenPath(discoveryChildEnv(process.env, spawnOptions));
  const target = await probeSpawnTarget(command, args, env);
  // Reject before returning a child, so listeners cannot miss the refusal.
  const refused = launchFailure(target);
  if (refused) throw new ProbeLaunchRefused(refused);
  const child = spawn(target.command, target.args, {
    // A probe names its own folder when it needs an empty one (Devin rescans its workspace).
    cwd: spawnOptions?.cwd ?? os.tmpdir(),
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
    shell: false,
    windowsVerbatimArguments: Boolean(target.windowsVerbatimArguments),
    env: launchEnv(target, env),
  });
  child.on?.('error', () => {});
  return child;
}

/**
 * Run a JSON-lines CLI exchange: write `start(handle)` once, then feed every
 * stdout frame to `onFrame`. The first non-undefined return wins; the child is
 * always killed. Errors stay short (no argv, no paths, no stderr dump).
 *
 * `onFrame` may answer `{ result, linger }` instead: the exchange is over, and
 * the process gets `linger` ms to take what was written to it and go (a frame
 * that arrives meanwhile may still end it sooner).
 */
async function runCliExchange(spawnProcess, command, args, {
  label,
  timeoutMs,
  start,
  onFrame,
  maxBytes = MAX_LIVE_BYTES,
  maxFrame = MAX_LIVE_FRAME,
  spawnOptions,
  signal,
  canCancel,
  expectedReply = 'a catalog',
  pendingPhase,
}) {
  const cancelled = { error: `${label} was cancelled` };
  if (signal?.aborted) return cancelled;
  let child;
  try {
    child = await spawnProcess(command, args, spawnOptions);
  } catch (error) {
    return { error: error instanceof ProbeLaunchRefused ? error.message : `${label} could not start` };
  }
  if (!child || typeof child !== 'object') return { error: `${label} could not start` };

  return new Promise((resolve) => {
    let settled = false;
    let total = 0;
    let buffer = '';
    let savedResult;
    const decoder = new StringDecoder('utf8');
    /** Set when the exchange is over and only the process is given a moment to leave. */
    let lingering = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(lingerTimer);
      signal?.removeEventListener('abort', abort);
      try { child.kill?.(); } catch { /* already gone */ }
      resolve(result?.error && savedResult ? savedResult : result);
    };
    const abort = () => {
      if (canCancel?.() !== false) finish(cancelled);
    };
    const phaseDetail = () => pendingPhase ? ` (ACP ${pendingPhase()})` : '';
    let timer = setTimeout(() => finish({ error: `${label} timed out${phaseDetail()}` }), timeoutMs);
    timer.unref?.();
    let lingerTimer = null;

    child.on?.('error', () => finish({ error: `${label} could not start` }));
    child.stdin?.on?.('error', () => finish({ error: `${label} stopped reading its input` }));
    // A process that leaves on its own ended the exchange, unless it had already ended well.
    child.on?.('exit', () => finish(lingering === null
      ? { error: `${label} exited before returning ${expectedReply}${phaseDetail()}` }
      : lingering.result));

    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) {
      abort();
      if (settled) return;
    }

    const handle = {
      keepResult(result) { savedResult = result; },
      onDeadline(ms, callback) {
        clearTimeout(timer);
        timer = setTimeout(() => {
          const result = callback();
          if (result !== undefined) finish(result);
        }, ms);
        timer.unref?.();
      },
      write(line) {
        try {
          child.stdin?.write?.(line);
          return true;
        } catch {
          finish({ error: `${label} stopped reading its input` });
          return false;
        }
      },
    };

    child.stdout?.on?.('data', (chunk) => {
      if (settled) return;
      const bytes = typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
      total += bytes;
      if (total > maxBytes) {
        finish({ error: `${label} returned too much data` });
        return;
      }
      buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      for (;;) {
        const index = buffer.indexOf('\n');
        if (index < 0) break;
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.trim().length === 0) continue;
        if (line.length > maxFrame) {
          finish({ error: `${label} returned an oversized frame` });
          return;
        }
        let frame;
        try {
          frame = JSON.parse(line);
        } catch {
          finish({ error: `${label} returned invalid JSON` });
          return;
        }
        const result = onFrame(frame, handle);
        if (result !== undefined) {
          if (result !== null && typeof result === 'object' && Number.isFinite(result.linger) && result.linger > 0) {
            // Over, with the result in hand: the process has a moment to take what it was sent.
            lingering = { result: result.result };
            lingerTimer = setTimeout(() => finish(lingering.result), result.linger);
            lingerTimer.unref?.();
            return;
          }
          finish(result);
          return;
        }
      }
      if (buffer.length > maxFrame) finish({ error: `${label} returned an oversized frame` });
    });

    try {
      start(handle);
    } catch {
      finish({ error: `${label} could not be queried` });
    }
  });
}

/* ------------------------------------------------------- model projections */

/** Read a camelCase field with its snake_case alias (`displayName`/`display_name`). */
function aliased(value, key, alias) {
  if (!value || typeof value !== 'object') return undefined;
  if (value[key] !== undefined && value[key] !== null) return value[key];
  return value[alias];
}

/** A model context window: a positive, sane integer, else null. */
function contextWindow(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 && number <= 1_000_000_000 ? Math.floor(number) : null;
}

function jsonLine(frame) {
  return `${JSON.stringify(frame)}\n`;
}

/**
 * The documented GLM Coding Plan lineup (PandaCode `providers/glm.rs::models`).
 * These are Z.AI's documented plan ids, not inferred versions; legacy ids are
 * auto-routed server-side and therefore not listed. `[1m]` is Claude Code's
 * 1M-context suffix.
 */
const GLM_MODELS = Object.freeze([
  ['glm-5.3', 'GLM-5.3', 'Current flagship.'],
  ['glm-5.3-flash', 'GLM-5.3-Flash', 'Fast, low-cost tier.'],
  ['glm-5.3[1m]', 'GLM-5.3 · 1M context', 'Flagship with the extended 1M-token context window.'],
  ['glm-5.3-flash[1m]', 'GLM-5.3-Flash · 1M context', 'Fast tier with the extended 1M-token context window.'],
  ['glm-5-turbo', 'GLM-5-Turbo', 'Fast general-purpose model.'],
]);

/** The documented MiMo Token Plan lineup (PandaCode `providers/mimo.rs::models`). */
const MIMO_MODELS = Object.freeze([
  ['mimo-v2.6-pro', 'MiMo-V2.6-Pro', 'Flagship. Token Plan and pay-as-you-go.'],
  ['mimo-v2.6-pro[1m]', 'MiMo-V2.6-Pro · 1M context', 'Flagship with the extended 1M-token context window.'],
  ['mimo-v2.6-flash', 'MiMo-V2.6-Flash', "Fast and a third of Pro's credit cost."],
  ['mimo-v2.5-pro', 'MiMo-V2.5-Pro', 'Previous flagship. Retires on October 21, 2026.'],
  ['mimo-v2.5', 'MiMo-V2.5', 'Previous omni model. Retires on October 21, 2026.'],
]);

/** Plan availability is not published per account; say so instead of guessing. */
const PLAN_AVAILABILITY = ' Availability depends on your plan.';

/** A static, documented plan lineup with the plan-availability note appended. */
function planModels(source, rows) {
  return [defaultChoice(source)].concat(rows.map(([id, name, description]) => ({
    id,
    name,
    description: `${description}${PLAN_AVAILABILITY}`,
    source,
    reasoningEfforts: [],
    defaultReasoningEffort: null,
    contextWindow: null,
  })));
}

export function claudePlanModels(harness) {
  if (harness === 'glm') return planModels(GLM_SOURCE, GLM_MODELS);
  if (harness === 'mimo') return planModels(MIMO_SOURCE, MIMO_MODELS);
  return [];
}

/**
 * `kimi provider list --json` (PandaCode `kimi_models.rs::parse`).
 *
 * The CLI's JSON also carries provider credentials, so only the whitelisted
 * model fields are read and nothing raw is ever returned. The alias is the
 * invocation id (ACP `set_model` rejects the wire id), `model` is the wire id
 * and the default description.
 */
function parseKimiModels(raw) {
  let body;
  try {
    body = JSON.parse(String(raw ?? ''));
  } catch {
    return { error: 'Kimi returned an invalid model catalog' };
  }
  const entries = body?.models;
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
    return { error: 'Kimi returned an invalid model catalog' };
  }
  const aliases = Object.keys(entries).sort();
  if (aliases.length > MAX_AGENT_MODELS) return { error: 'Kimi model catalog contains too many models' };
  const models = [defaultChoice(KIMI_SOURCE)];
  for (const alias of aliases) {
    const entry = entries[alias];
    if (!entry || typeof entry !== 'object') continue;
    const wire = typeof entry.model === 'string' ? entry.model.trim() : '';
    const aliasId = typeof alias === 'string' ? alias.trim() : '';
    if (alias === 'default') continue;
    // The alias is the invocation id; a raw control character never is one.
    // eslint-disable-next-line no-control-regex
    if (aliasId.length === 0 || aliasId.length > MAX_ID_CHARS || /[\u0000-\u001f\u007f]/.test(alias)) continue;
    if (validModelId(wire).length === 0) continue;
    const overrides = entry.overrides && typeof entry.overrides === 'object' ? entry.overrides : null;
    const capabilities = Array.isArray(overrides?.capabilities)
      ? overrides.capabilities
      : (Array.isArray(entry.capabilities) ? entry.capabilities : null);
    const hasCapability = (name) => Array.isArray(capabilities) && capabilities.includes(name);
    const alwaysThinking = hasCapability('always_thinking');
    const declaredLevels = aliased(overrides, 'supportEfforts', 'support_efforts')
      ?? aliased(entry, 'supportEfforts', 'support_efforts');
    const levels = (Array.isArray(declaredLevels) ? declaredLevels : [])
      .map((id) => (typeof id === 'string' ? id.trim().toLowerCase() : ''))
      .filter((id) => EFFORT_RANK.has(id))
      .slice(0, 8);
    const declaredDefault = aliased(overrides, 'defaultEffort', 'default_effort')
      ?? aliased(entry, 'defaultEffort', 'default_effort');
    // A thinking model with declared levels offers exactly those levels; the
    // on/off toggle PandaCode also offers is not a level our adapters pass, so
    // it is not advertised here. An always-thinking model has nothing to choose.
    const efforts = (levels.length > 0 && (hasCapability('thinking') || alwaysThinking))
      ? effortRows(levels)
      : [];
    const effortIds = new Set(efforts.map((row) => row.id));
    const preferred = typeof declaredDefault === 'string'
      && effortIds.has(declaredDefault.trim().toLowerCase())
      ? declaredDefault.trim().toLowerCase()
      : null;
    const name = modelText(
      aliased(overrides, 'displayName', 'display_name') ?? aliased(entry, 'displayName', 'display_name'),
      wire,
    );
    models.push({
      id: aliasId,
      name,
      description: wire,
      source: KIMI_SOURCE,
      reasoningEfforts: efforts,
      defaultReasoningEffort: preferred,
      contextWindow: contextWindow(
        aliased(overrides, 'maxContextSize', 'max_context_size')
          ?? aliased(entry, 'maxContextSize', 'max_context_size'),
      ),
    });
  }
  return { models };
}

// Pi's Anthropic transport sends requests to the model's baseUrl. Its catalog
// also treats credentials supplied for Claude Code's custom base URL as proof
// of access to the unrelated built-in Anthropic endpoint.
function httpOrigin(value) {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) ? url.origin : null;
  } catch { return null; }
}

function piRelay(env) {
  const origin = httpOrigin(childEnvValue(env, 'ANTHROPIC_BASE_URL'));
  if (!origin || origin === 'https://api.anthropic.com') return null;
  const remove = ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'].filter(key => childEnvValue(env, key));
  return remove.length ? { origin, remove } : null;
}

/**
 * Pi / omp `get_available_models` (PandaCode `pi.rs::parse_models`). The id is
 * `provider/model`; `reasoning: true` advertises Pi's own levels, of which we
 * keep the ones our adapters can pass.
 */
function parsePiModels(data, source, label) {
  const entries = Array.isArray(data?.models) ? data.models : null;
  if (!entries) return { error: `Invalid ${label} model catalog` };
  if (entries.length > MAX_AGENT_MODELS) return { error: `${label} model catalog contains too many models` };
  const models = [defaultChoice(source)];
  const seen = new Set(['default']);
  for (const entry of entries) {
    const provider = typeof entry?.provider === 'string' ? entry.provider.trim() : '';
    const model = typeof entry?.id === 'string' ? entry.id.trim() : '';
    if (validModelId(provider).length === 0 || validModelId(model).length === 0) {
      return { error: `Invalid ${label} model ID` };
    }
    const id = `${provider}/${model}`;
    if (validModelId(id).length === 0) return { error: `Invalid ${label} model ID` };
    if (seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      name: modelText(entry?.name, model, 160),
      description: modelText(provider, '', 200),
      source,
      reasoningEfforts: entry?.reasoning === true
        ? effortRows(['off', 'minimal', 'low', 'medium', 'high', 'xhigh'])
        : [],
      defaultReasoningEffort: null,
      contextWindow: contextWindow(entry?.contextWindow),
    });
  }
  return { models };
}

/** Muse Code `model/list` (PandaCode `muse.rs::parse_models`). */
function parseMuseModels(result) {
  const entries = Array.isArray(result?.models) ? result.models : null;
  if (!entries) return { error: 'Invalid Muse model catalog' };
  if (entries.length > MAX_AGENT_MODELS) return { error: 'Muse model catalog contains too many models' };
  const models = [defaultChoice(MUSE_SOURCE)];
  const seen = new Set(['default']);
  for (const entry of entries) {
    const id = validModelId(entry?.modelId);
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    const efforts = effortRows(Array.isArray(entry?.variants) ? entry.variants : []);
    const effortIds = new Set(efforts.map((row) => row.id));
    const preferred = typeof entry?.defaultReasoningEffort === 'string'
      && effortIds.has(entry.defaultReasoningEffort)
      ? entry.defaultReasoningEffort
      : null;
    models.push({
      id,
      name: modelText(entry?.displayLabel, id, 160),
      description: modelText(entry?.description, '', 200),
      source: MUSE_SOURCE,
      reasoningEfforts: efforts,
      defaultReasoningEffort: preferred,
      contextWindow: contextWindow(entry?.contextLimit),
    });
  }
  return { models };
}

/** ZCode `session/create` settings snapshot (PandaCode `zcode.rs::parse_models`). */
function parseZcodeModels(result) {
  const entries = Array.isArray(result?.settings?.model?.available)
    ? result.settings.model.available
    : null;
  if (!entries) return { error: 'Invalid ZCode model catalog' };
  if (entries.length > MAX_AGENT_MODELS) return { error: 'ZCode model catalog contains too many models' };
  const models = [defaultChoice(ZCODE_SOURCE)];
  const seen = new Set(['default']);
  for (const entry of entries) {
    const label = typeof entry?.label === 'string' ? entry.label.trim() : '';
    if (validModelId(label).length === 0 || seen.has(label)) continue;
    seen.add(label);
    const levels = Array.isArray(entry?.reasoning?.levels) ? entry.reasoning.levels : [];
    const efforts = effortRows(
      levels.map((level) => level?.value),
      (value) => levels.find((level) => level?.value === value)?.description,
    );
    const effortIds = new Set(efforts.map((row) => row.id));
    const preferred = typeof entry?.reasoning?.defaultLevel === 'string'
      && effortIds.has(entry.reasoning.defaultLevel)
      ? entry.reasoning.defaultLevel
      : null;
    models.push({
      id: label,
      name: modelText(entry?.label, label, 160),
      description: modelText(entry?.providerLabel, '', 200),
      source: ZCODE_SOURCE,
      reasoningEfforts: efforts,
      defaultReasoningEffort: preferred,
      contextWindow: contextWindow(entry?.contextWindow),
    });
  }
  return { models };
}

/**
 * Grok Build lists models, context sizes and reasoning efforts in the
 * `initialize` result `_meta.modelState` (PandaCode `acp::parse_grok_models`),
 * so discovery normally never opens a session.
 */
function parseGrokModels(state) {
  const models = [defaultChoice('grok')];
  const entries = Array.isArray(state?.availableModels) ? state.availableModels : [];
  const knownEfforts = ['low', 'medium', 'high', 'xhigh'];
  const rank = (id) => knownEfforts.includes(id) ? knownEfforts.indexOf(id) : knownEfforts.length;
  for (const entry of entries.slice(0, MAX_ACP_CHOICES)) {
    const id = validModelId(entry?.modelId);
    if (id.length === 0) continue;
    const meta = entry?._meta && typeof entry._meta === 'object' ? entry._meta : {};
    const declared = Array.isArray(meta.reasoningEfforts) ? meta.reasoningEfforts.slice(0, 16) : [];
    const efforts = acpEfforts('grok', declared, 16).sort((a, b) => rank(a.id) - rank(b.id));
    const effortIds = new Set(efforts.map((row) => row.id));
    const chosen = declared.find((choice) => choice?.default === true);
    const preferred = [chosen?.id, chosen?.value, meta.reasoningEffort]
      .find((value) => typeof value === 'string' && effortIds.has(value)) ?? null;
    models.push({
      id,
      name: modelText(entry?.name, id, 160),
      description: modelText(entry?.description, '', 500),
      source: 'grok',
      reasoningEfforts: efforts,
      defaultReasoningEffort: preferred,
      contextWindow: contextWindow(meta.totalContextTokens),
    });
  }
  return models;
}

/* ---------------------------------------------------------- ACP catalogs */

/**
 * ACP session metadata: `initialize` → `session/new`, whose result advertises
 * the catalog as `configOptions` (PandaCode `acp.rs::parse_models`).
 *
 * `argv` is the exact discovery argv of each harness, `candidates` the
 * executable names its launcher accepts (hermes/hermes-acp, agy_acp_server/agy).
 */
const GROK_ACP_ARGS = Object.freeze(['--no-auto-update', 'agent', 'stdio']);

const ACP_AGENTS = Object.freeze({
  deepseek: { label: 'DeepSeek', command: 'dsh', args: ['--profile', 'acp'] },
  commandcode: { label: 'Command Code', command: 'command-code', args: ['acp'] },
  cline: { label: 'Cline', command: 'cline', args: ['--acp'] },
  kilo: {
    label: 'Kilo',
    command: 'kilo',
    args: ['acp'],
    env: { KILO_DISABLE_AUTOUPDATE: 'true' },
  },
  'github-copilot': {
    label: 'GitHub Copilot CLI',
    command: 'copilot',
    args: ['--no-auto-update', '--acp', '--stdio'],
  },
  minimax: { label: 'MiniMax', command: 'mcode', args: ['acp'] },
  devin: { label: 'Devin', command: 'devin', args: ['acp'], envRemove: ['ACP_BACKEND'] },
  hermes: { label: 'Hermes Agent', command: 'hermes', args: ['acp'], candidates: ['hermes', 'hermes-acp'] },
  antigravity: {
    label: 'Antigravity',
    // `providers.rs` `executable_name` / `executable`: the standalone ACP server
    // (`agy_acp_server` on Windows, `agy_acp_server.par` elsewhere), else the
    // `agy` CLI, which serves ACP from `acp` (`acp.rs` `antigravity_args`).
    command: process.platform === 'win32' ? 'agy_acp_server' : 'agy_acp_server.par',
    args: [],
    candidates: process.platform === 'win32' ? ['agy_acp_server', 'agy'] : ['agy_acp_server.par', 'agy'],
  },
});

/**
 * The ACP harnesses whose native command catalogue a completion probe reads.
 *
 * This is the engine's own `ACP_SLASH_HARNESSES`: every row of `ACP_LAUNCH`
 * except DeepSeek. DeepSeek is ACP too, but `deepseek.rs` finds skills in the
 * whole prompt text (the team briefing and a read-only prefix travel in that
 * same text), so its completion catalogue comes from its skill directories
 * instead. Deriving the set from the launch table keeps a new ACP harness from
 * being routed here by the engine while this list still forgets it: MiniMax
 * was missing, so `mcode`'s `/` menu came up empty although the engine already
 * asked this probe for its catalogue.
 */
const ACP_COMMAND_HARNESSES = new Set(Object.keys(ACP_LAUNCH).filter((harness) => harness !== 'deepseek'));

/** Cline's own effort palette (`cline --thinking`); PandaCode adds it to every row. */
const CLINE_EFFORTS = Object.freeze(['none', 'low', 'medium', 'high', 'xhigh']);

/** One ACP `select` option by id, else by category (`acp.rs::options`). */
function acpOption(config, category) {
  const options = Array.isArray(config?.configOptions)
    ? config.configOptions.slice(0, MAX_ACP_OPTIONS)
    : [];
  const selects = options.filter((option) => option?.type === 'select');
  return selects.find((option) => option?.id === category)
    ?? selects.find((option) => option?.category === category)
    ?? null;
}

/** The selectable choices of an ACP option, flattening grouped options. */
function acpChoices(option) {
  const rows = Array.isArray(option?.options) ? option.options : [];
  const flat = [];
  for (const entry of rows) {
    if (Array.isArray(entry?.options)) {
      for (const inner of entry.options) {
        flat.push(inner);
        if (flat.length >= MAX_ACP_CHOICES) return flat;
      }
    } else {
      flat.push(entry);
    }
    if (flat.length >= MAX_ACP_CHOICES) return flat;
  }
  return flat;
}

/**
 * The picker catalog of an ACP `session/new` result. The `model` option (or a
 * legacy `models.availableModels`) supplies the ids; the `thought_level`/
 * `effort` option supplies the levels of the *current* model only, because
 * other harnesses report them per model (dsh shares one option).
 */
function acpModelRows(metadata, source, provider, { defaultDescription, describe } = {}) {
  const models = [defaultChoice(source)];
  if (typeof defaultDescription === 'string' && defaultDescription.length > 0) {
    models[0].description = defaultDescription;
  }
  const push = (id, name, description) => {
    const modelId = validModelId(id);
    if (modelId.length === 0) return;
    models.push({
      id: modelId,
      name: modelText(name, modelId, 160),
      description: modelText(description, '', 500),
      source,
      reasoningEfforts: [],
      defaultReasoningEffort: null,
      contextWindow: null,
    });
  };
  const modelOption = acpOption(metadata, 'model');
  if (modelOption) {
    for (const choice of acpChoices(modelOption)) {
      push(choice?.value, choice?.name, typeof describe === 'function' ? describe(choice) : choice?.description);
    }
  } else if (Array.isArray(metadata?.models?.availableModels)) {
    for (const entry of metadata.models.availableModels.slice(0, MAX_ACP_CHOICES)) {
      push(entry?.modelId, entry?.name, entry?.description);
    }
  }
  const current = modelOption
    ? modelOption.currentValue
    : metadata?.models?.currentModelId;
  const effortOption = acpOption(metadata, 'thought_level') ?? acpOption(metadata, 'effort');
  if (effortOption) {
    const efforts = acpEfforts(provider, acpChoices(effortOption));
    const effortIds = new Set(efforts.map((row) => row.id));
    const preferred = typeof effortOption.currentValue === 'string'
      && effortIds.has(effortOption.currentValue)
      ? effortOption.currentValue
      : null;
    for (const model of models) {
      if (model.id !== current && !(provider === 'deepseek' && model.id !== 'default')) continue;
      model.reasoningEfforts = efforts.map((row) => ({ ...row }));
      model.defaultReasoningEffort = preferred;
    }
  }
  return models;
}

/** `initialize` advertises a cached sign-in method when its server supports it. */
function cachedAuthMethod(result) {
  const methods = Array.isArray(result?.authMethods) ? result.authMethods : null;
  if (!methods) return '';
  const advertised = (id) => methods.some((method) => method?.id === id);
  const preferred = result?._meta?.defaultAuthMethodId;
  if (typeof preferred === 'string' && advertised(preferred)) return preferred;
  return advertised('cached_token') ? 'cached_token' : '';
}

/**
 * createModelDiscovery({ store, detector, secrets, runCommand, spawnProcess,
 * fetchImpl, now, env, resolveExecutable })
 *
 * `detector` is accepted for the integration layer but not needed. `spawnProcess`,
 * `runCommand`, `resolveExecutable` and `env` are test seams so no unit test
 * starts a real CLI or reads the real process environment.
 */
export function createModelDiscovery(options = {}) {
  const store = options.store;
  const secrets = options.secrets;
  // The environment saved for a harness (`harness-settings.js`) is what each
  // process started to ask for its models runs with too; what the probe adds
  // for itself comes after it and wins.
  const environmentFor = typeof options.environmentFor === 'function' ? options.environmentFor : null;
  const executableFor = typeof options.executableFor === 'function' ? options.executableFor : null;
  const argumentsFor = typeof options.argumentsFor === 'function' ? options.argumentsFor : null;
  const agentRevisions = new Map();
  /** The harness whose models are being asked for in the current probe. */
  const probing = new AsyncLocalStorage();
  const launchWithHarnessSettings = (command, args, spawnOptions) => {
    const probe = probing.getStore();
    const vars = probe ? environmentFor?.(probe.harness) : null;
    const given = spawnOptions && typeof spawnOptions === 'object' ? spawnOptions : undefined;
    const argv = probe ? argumentsFor?.(probe.harness, args) ?? args : args;
    return [probe?.executable || command, argv, vars && Object.keys(vars).length > 0
      ? { ...given, env: mergeChildEnv(process.platform, vars, given?.env) }
      : given];
  };
  const withHarnessSettings = (start) => environmentFor === null && executableFor === null && argumentsFor === null
    ? start
    : async (command, args, spawnOptions) => start(...launchWithHarnessSettings(command, args, spawnOptions));
  const runCommand = withHarnessSettings(typeof options.runCommand === 'function' ? options.runCommand : defaultRunCommand);
  const spawn = typeof options.spawnProcess === 'function' ? options.spawnProcess : defaultSpawnProcess;
  const spawnProcess = withHarnessSettings(spawn);
  const fetchImpl = options.fetchImpl === undefined
    ? (typeof globalThis.fetch === 'function' ? globalThis.fetch : null)
    : options.fetchImpl;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const env = options.env ?? process.env;
  // Used only to pick the catalog argv of hermes/hermes-acp and agy; discovery
  // still spawns the catalog command so the Windows shim handling stays in one
  // place. A test seam, like `runCommand`.
  const resolveExecutable = typeof options.resolveExecutable === 'function'
    ? options.resolveExecutable
    : (command, searchEnv = env) => resolveCommandPath(command, { env: searchEnv });

  function readSection() {
    let raw;
    try {
      raw = store?.getSection?.(SECTION);
    } catch {
      raw = undefined;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptySection();
    const section = {
      updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
      providers: raw.providers && typeof raw.providers === 'object' && !Array.isArray(raw.providers)
        ? { ...raw.providers }
        : {},
      agents: raw.agents && typeof raw.agents === 'object' && !Array.isArray(raw.agents)
        ? { ...raw.agents }
        : {},
    };
    // Discard old relay-derived Pi lists before the seat can paint them. A
    // missing agent entry also lets engine.warm schedule a fresh native read.
    const origin = piRelay(mergeChildEnv(process.platform, env, environmentFor?.('pi')))?.origin;
    for (const entries of [section.agents, section.providers]) {
      for (const [id, entry] of Object.entries(entries)) {
        const stale = entry?.piRelayOrigin !== undefined ? entry.piRelayOrigin !== origin
          : origin && entry?.models?.some(row => row?.source === PI_SOURCE && row.id?.startsWith('anthropic/'));
        const legacyOpencode = entry?.opencodeCatalogFormat !== OPENCODE_CATALOG_FORMAT
          && Array.isArray(entry?.models) && entry.models.some(row => row?.source === OPENCODE_SOURCE);
        const legacyAcp = entry?.acpCatalogFormat !== ACP_CATALOG_FORMAT
          && Array.isArray(entry?.models) && entry.models.some(row => hasAcpEfforts(row?.source));
        if (stale || legacyOpencode || legacyAcp) delete entries[id];
      }
    }
    return section;
  }

  function persist(section) {
    const next = {
      updatedAt: Number.isFinite(section.updatedAt) ? section.updatedAt : now(),
      providers: { ...section.providers },
      agents: { ...section.agents },
    };
    try {
      store?.setSection?.(SECTION, next);
    } catch {
      /* The caller still gets the freshly discovered entry. */
    }
  }

  function saveEntry(kind, id, entry) {
    const section = readSection();
    section[kind][id] = retainLastGood(section[kind][id], entry);
    section.updatedAt = now();
    persist(section);
    return cloneEntry(section[kind][id]);
  }

  function cacheFresh(entry, at = now()) {
    if (!entry || typeof entry !== 'object' || !Number.isFinite(entry.fetchedAt)) return false;
    const ttl = entry.ok ? SUCCESS_TTL_MS : FAILURE_TTL_MS;
    const age = at - entry.fetchedAt;
    return age >= 0 && age < ttl;
  }

  const pathOfProbe = (harness) => executableFor?.(harness) || null;
  const agentCacheFresh = (entry, harness) => cacheFresh(entry) && (entry.launchPath ?? null) === pathOfProbe(harness);

  function providerRows() {
    let state;
    try {
      state = store?.get?.();
    } catch {
      state = undefined;
    }
    return Array.isArray(state?.providers) ? state.providers : [];
  }

  function findProviderRow(id) {
    for (const row of providerRows()) {
      if (normalizeId(row?.id) === id) return row;
    }
    return undefined;
  }

  function readKey(row) {
    const name = typeof row?.keyEnv === 'string' ? row.keyEnv.trim() : '';
    if (name.length === 0) return '';
    let saved = '';
    try {
      saved = secrets?.get?.(name) ?? '';
    } catch {
      saved = '';
    }
    if (typeof saved === 'string' && saved.trim().length > 0) return saved.trim();
    const fromEnv = childEnvValue(env, name);
    return typeof fromEnv === 'string' ? fromEnv.trim() : '';
  }

  function okEntry(models) {
    return { ok: true, models, fetchedAt: now(), error: null };
  }

  function failEntry(error) {
    return { ok: false, models: [], fetchedAt: now(), error };
  }

  /* ------------------------------------------------------------- provider */

  async function readCappedBody(response) {
    const stream = response?.body;
    if (stream && typeof stream.getReader === 'function') {
      const reader = stream.getReader();
      const chunks = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value === undefined || value === null) continue;
          const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
          total += chunk.length;
          if (total > MAX_BODY_BYTES) {
            try { await reader.cancel(); } catch { /* ignore */ }
            return { tooLarge: true };
          }
          chunks.push(chunk);
        }
      } finally {
        try { reader.releaseLock?.(); } catch { /* ignore */ }
      }
      return { text: Buffer.concat(chunks).toString('utf8') };
    }
    if (typeof response?.text === 'function') {
      const text = await response.text();
      if (typeof text !== 'string') return { text: '' };
      if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) return { tooLarge: true };
      return { text };
    }
    if (typeof response?.json === 'function') {
      return { value: await response.json() };
    }
    if (response && typeof response === 'object') return { value: response };
    return { text: '' };
  }

  function modelsFromBody(body) {
    const rows = Array.isArray(body?.data)
      ? body.data
      : Array.isArray(body?.models)
        ? body.models
        : [];
    const byId = new Map();
    for (const row of rows) {
      if (byId.size >= MAX_PROVIDER_MODELS) break;
      const id = typeof row === 'string'
        ? cleanText(row)
        : (cleanText(row?.id) || cleanText(row?.name));
      if (id.length === 0 || byId.has(id)) continue;
      const label = row && typeof row === 'object' ? cleanText(row.name) : '';
      byId.set(id, { id, name: label.length > 0 ? label : id, source: PROVIDER_SOURCE });
    }
    return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  /**
   * A CLI provider (OpenCode, Codex) has no Base URL of its own: its models
   * come from the installed CLI, not an OpenAI-compatible endpoint. Fall back
   * to that agent's verified source when the provider row has no endpoint or
   * no key. Returns null when the agent has no verified source.
   */
  async function agentSource(row) {
    const id = typeof row?.agent === 'string' ? row.agent.trim() : '';
    if (id.length === 0) return null;
    const known = getAgent(id);
    if (!known) return null;
    const { entry, revision } = await probeAgent(known.id);
    return entry.ok && revision === agentRevisions.get(known.id) ? entry : null;
  }

  function providerSourceAgent(row) {
    const direct = typeof row?.baseUrl === 'string' && row.baseUrl.trim() && readKey(row);
    return direct ? undefined : getAgent(row?.agent)?.id;
  }

  async function probeProvider(row) {
    if (!row || row.enabled === false) return failEntry('provider is disabled');
    const base = typeof row.baseUrl === 'string' ? row.baseUrl.trim() : '';
    if (base.length === 0) {
      const fallback = await agentSource(row);
      return fallback ?? failEntry('invalid base URL');
    }
    let parsed;
    try {
      parsed = new URL(base);
    } catch {
      return failEntry('invalid base URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return failEntry('invalid base URL');
    const key = readKey(row);
    if (key.length === 0) {
      const fallback = await agentSource(row);
      return fallback ?? failEntry('no API key');
    }
    if (typeof fetchImpl !== 'function') return failEntry('fetch is unavailable');

    const endpoint = `${base.replace(/\/+$/, '')}/models`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    timer.unref?.();
    let response;
    try {
      response = await fetchImpl(endpoint, {
        method: 'GET',
        headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
        signal: controller.signal,
      });
    } catch {
      return failEntry(controller.signal.aborted ? 'request timed out' : 'network error');
    } finally {
      clearTimeout(timer);
    }

    if (response?.ok === false || (Number.isFinite(response?.status) && response.status >= 400)) {
      return failEntry(Number.isFinite(response?.status) ? `HTTP ${response.status}` : 'HTTP error');
    }

    let read;
    try {
      read = await readCappedBody(response);
    } catch {
      return failEntry('could not read response');
    }
    if (read.tooLarge) return failEntry('response too large');

    let body = read.value;
    if (!Object.prototype.hasOwnProperty.call(read, 'value')) {
      const text = typeof read.text === 'string' ? read.text.trim() : '';
      body = null;
      if (text.length > 0) {
        try {
          body = JSON.parse(text);
        } catch {
          return failEntry('invalid JSON response');
        }
      }
    }
    return okEntry(modelsFromBody(body));
  }

  /* ---------------------------------------------------------------- agent */

  function parseOpencodeModels(stdout) {
    const seen = new Set();
    const models = [];
    for (const raw of String(stdout ?? '').split(/\r?\n/)) {
      const line = raw.trim();
      if (line.length === 0 || !OPENCODE_LINE.test(line)) continue;
      const id = cleanText(line);
      if (id.length === 0 || seen.has(id)) continue;
      seen.add(id);
      models.push({ id, name: id, source: OPENCODE_SOURCE });
      if (models.length >= MAX_AGENT_MODELS) break;
    }
    return models;
  }

  function opencodeRow(id, model, variants) {
    const context = model?.limit?.context;
    return {
      id, source: OPENCODE_SOURCE,
      name: modelText(model?.name, id, 160),
      description: id,
      reasoningEfforts: opencodeEfforts(variants),
      contextWindow: Number.isSafeInteger(context) && context > 0 && context <= 1_000_000_000 ? context : null,
    };
  }

  function parseOpencodeV2(stdout) {
    const entries = JSON.parse(stdout)?.data;
    if (!Array.isArray(entries) || entries.length > MAX_OPENCODE_MODELS) return null;
    const models = new Map();
    for (const entry of entries) {
      const provider = entry?.providerID;
      const model = entry?.id;
      if (typeof provider !== 'string' || !provider || typeof model !== 'string' || !model) return null;
      const id = `${provider}/${model}`;
      if (validModelId(id) !== id) return null;
      if (models.has(id)) continue;
      const variants = Array.isArray(entry.variants) ? entry.variants.map(variant => variant?.id) : [];
      models.set(id, opencodeRow(id, entry, variants));
    }
    return [defaultChoice(OPENCODE_SOURCE), ...[...models.values()].sort((a, b) => a.id < b.id ? -1 : 1)];
  }

  // The v1 command prints a model ID line followed by a possibly multiline JSON object.
  function endOfJsonObject(text, start) {
    if (text[start] !== '{') return -1;
    let quoted = false;
    let depth = 0;
    for (let index = start; index < text.length; index += 1) {
      const char = text[index];
      if (quoted) {
        if (char === '\\') index += 1;
        else if (char === '"') quoted = false;
      } else if (char === '"') quoted = true;
      else if (char === '{') depth += 1;
      else if (char === '}' && --depth === 0) return index + 1;
    }
    return -1;
  }

  function parseOpencodeVerbose(stdout) {
    const models = [defaultChoice(OPENCODE_SOURCE)];
    const seen = new Set();
    const nonWhitespace = /\S/g;
    let offset = 0;
    for (let count = 0; ; count += 1) {
      nonWhitespace.lastIndex = offset;
      const start = nonWhitespace.exec(stdout)?.index;
      if (start === undefined) return models;
      if (count >= MAX_OPENCODE_MODELS) return null;
      const lineEnd = stdout.indexOf('\n', start);
      if (lineEnd === -1) return null;
      const id = stdout.slice(start, lineEnd).trim();
      if (!id.includes('/') || !validModelId(id)) return null;
      nonWhitespace.lastIndex = lineEnd + 1;
      const bodyStart = nonWhitespace.exec(stdout)?.index;
      if (bodyStart === undefined) return null;
      offset = endOfJsonObject(stdout, bodyStart);
      if (offset === -1) return null;
      const model = JSON.parse(stdout.slice(bodyStart, offset));
      if (seen.has(id)) continue;
      seen.add(id);
      const rank = (value) => {
        const index = OPENCODE_EFFORT_ORDER.indexOf(value);
        return index < 0 ? OPENCODE_EFFORT_ORDER.length : index;
      };
      const variants = model?.variants && typeof model.variants === 'object' && !Array.isArray(model.variants)
        ? Object.keys(model.variants).sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1))
        : [];
      models.push(opencodeRow(id, model, variants));
    }
  }

  function readOpencodeMetadata(result, parse) {
    if (!(result?.ok ?? result?.code === 0) || typeof result.stdout !== 'string'
      || Buffer.byteLength(result.stdout, 'utf8') > LARGE_CATALOG_BYTES) return null;
    try { return parse(result.stdout); }
    catch { return null; }
  }

  /**
   * The model ids one OpenCode ACP session advertises in its `session/new`
   * result. The `model` select is authoritative; a legacy
   * `models.availableModels` list is read when the server predates options.
   */
  function opencodeSessionChoices(session) {
    const choices = [];
    const seen = new Set();
    const add = (value, name) => {
      const id = validModelId(value);
      if (id.length === 0 || seen.has(id)) return;
      seen.add(id);
      choices.push({ id, name: modelText(name, id, 160) });
    };
    const option = acpOption(session, 'model');
    if (option) {
      for (const choice of acpChoices(option)) {
        add(choice?.value, choice?.name);
        if (choices.length >= MAX_ACP_CHOICES) break;
      }
    } else if (Array.isArray(session?.models?.availableModels)) {
      for (const entry of session.models.availableModels.slice(0, MAX_ACP_CHOICES)) {
        add(entry?.modelId, entry?.name);
      }
    }
    return choices;
  }

  /**
   * Keep only model ids the session advertises, and add ids it advertises but
   * the native catalog omitted. A row renamed onto its sibling provider keeps
   * its metadata; a session-only row is listed by the server's own name (its
   * context window and variants are not invented). `default` always stays.
   */
  function reconcileOpencodeCatalog(models, choices) {
    if (!Array.isArray(models) || choices.length === 0) return models;
    const accepted = new Set(choices.map((choice) => choice.id));
    const rows = [];
    const seen = new Set();
    for (const model of models) {
      if (model?.id === 'default') {
        if (!seen.has('default')) {
          seen.add('default');
          rows.push(model);
        }
        continue;
      }
      const id = mapOpencodeSessionId(model?.id, accepted);
      if (id.length === 0 || !accepted.has(id) || seen.has(id)) continue;
      seen.add(id);
      rows.push(id === model.id
        ? model
        : { ...model, id, ...(model.description === model.id ? { description: id } : {}) });
    }
    for (const choice of choices) {
      if (seen.has(choice.id)) continue;
      seen.add(choice.id);
      rows.push({
        id: choice.id,
        name: choice.name,
        description: '',
        source: OPENCODE_SOURCE,
        reasoningEfforts: [],
        defaultReasoningEffort: null,
        contextWindow: null,
      });
    }
    return rows.length > 0 ? rows : models;
  }

  /**
   * Reconcile a native OpenCode catalog with the session catalog when the
   * native one advertises a provider spelling other than the session's own
   * transport namespace: Zen (`opencode/…`) or a user-defined alias
   * (`opencodego/…`). Those are the rows that can be stale: a free model
   * removed from the Zen catalog (the real `opencode/beam-free` failure) still
   * prints from `opencode models`, while `session/new` never advertises it.
   * The built-in Go namespace (`opencode-go/…`) is what the ACP session
   * transports, so a catalog that only names it is left alone. A failed
   * handshake keeps the native list, which is still what the CLI printed;
   * discovery must not go blank for want of an optional check.
   */
  async function verifiedOpencodeCatalog(models) {
    const needsSession = Array.isArray(models)
      && models.some((model) => typeof model?.id === 'string'
        && (model.id.startsWith('opencode/') || model.id.startsWith('opencodego/')));
    if (!needsSession) return models;
    const exchange = await acpExchange('opencode', ['acp'], {
      label: 'OpenCode session catalog',
      timeoutMs: OPENCODE_SESSION_TIMEOUT_MS,
    });
    if (exchange.error || !exchange.session) return models;
    const choices = opencodeSessionChoices(exchange.session);
    return choices.length > 0 ? reconcileOpencodeCatalog(models, choices) : models;
  }

  async function probeOpencode() {
    let cwd;
    try {
      cwd = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agent-hub-opencode-discovery-'));
    } catch {
      return failEntry('Could not create a private folder for OpenCode model discovery');
    }
    const call = async (args, options) => {
      try { return await runCommand('opencode', args, { cwd, ...options }); }
      catch { return null; }
    };
    try {
      const version = await call(['--version'], { timeoutMs: OPENCODE_VERSION_TIMEOUT_MS });
      const major = typeof version?.stdout === 'string'
        ? version.stdout.match(/(?:^|\s)v?(\d+)\.\d+(?:\.\d+)?(?=[\s+-]|$)/)?.[1]
        : undefined;
      const metadataOptions = { timeoutMs: RUN_TIMEOUT_MS, maxBuffer: LARGE_CATALOG_BYTES };
      if (Number(major) >= 2) {
        const result = await call(['--standalone', 'api', 'model.list', '--param', `directory=${cwd}`], metadataOptions);
        if (result?.timedOut) return failEntry('OpenCode model discovery timed out');
        const models = readOpencodeMetadata(result, parseOpencodeV2);
        if (models) return okEntry(await verifiedOpencodeCatalog(models));
      }
      const verbose = await call(['models', '--verbose'], metadataOptions);
      if (verbose?.timedOut) return failEntry('OpenCode model discovery timed out');
      const models = readOpencodeMetadata(verbose, parseOpencodeVerbose);
      if (models) return okEntry(await verifiedOpencodeCatalog(models));
      const result = await call(['models'], { timeoutMs: RUN_TIMEOUT_MS });
      if (!result) return failEntry('opencode models failed');
      if (result.timedOut) return failEntry('opencode models timed out');
      const ok = typeof result.ok === 'boolean' ? result.ok : result.code === 0;
      if (!ok) {
        return failEntry(typeof result.code === 'number'
          ? `opencode models exited with code ${result.code}`
          : 'opencode models failed');
      }
      return okEntry(await verifiedOpencodeCatalog(parseOpencodeModels(result.stdout)));
    } finally {
      await fs.promises.rm(cwd, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
    }
  }

  /* ------------------------------------------------------- live CLI probes */

  /**
   * Claude Code advertises its models in the `initialize` control response
   * (PandaCode `parse_claude_models`). Every row is
   * `{value, resolvedModel, displayName, description, supportsEffort,
   * supportedEffortLevels, contextWindow}`; `value` is what `--model` accepts.
   */
  function parseClaudeModels(result) {
    const entries = Array.isArray(result?.models) ? result.models : null;
    if (!entries) return { error: 'Claude did not return a model catalog' };
    const models = [defaultChoice(CLAUDE_SOURCE)];
    const seen = new Set(['default']);
    for (const entry of entries.slice(0, MAX_LIVE_MODELS)) {
      const id = validModelId(entry?.value);
      if (id.length === 0 || seen.has(id)) continue;
      seen.add(id);
      const efforts = entry?.supportsEffort === false
        ? []
        : effortRows(entry?.supportedEffortLevels);
      const window = Number(entry?.contextWindow);
      models.push({
        id,
        name: claudeModelName(entry, id),
        description: modelText(entry?.description, '', MAX_DESCRIPTION_CHARS),
        source: CLAUDE_SOURCE,
        reasoningEfforts: efforts,
        defaultReasoningEffort: null,
        contextWindow: Number.isFinite(window) && window > 0 && window <= 1_000_000_000
          ? Math.floor(window)
          : null,
      });
    }
    return { models };
  }

  /**
   * The SDK `displayName` can be a reseller label ("Sonnet"), so format the
   * resolved wire id instead. A release version is never invented: an
   * unresolved alias keeps its exact id. PandaCode `claude_model_name`.
   */
  function claudeModelName(entry, id) {
    const resolved = validModelId(entry?.resolvedModel);
    if (resolved.length > 0) {
      const suffixed = resolved.endsWith('[1m]');
      const base = suffixed ? resolved.slice(0, -4) : resolved;
      const suffix = suffixed ? ' (1M context)' : '';
      if (base.startsWith('claude-')) {
        const parts = base.slice('claude-'.length).split('-');
        if (parts.length > 0 && /^\d{8}$/.test(parts[parts.length - 1])) parts.pop();
        const families = ['sonnet', 'opus', 'haiku', 'fable'];
        if (parts.length >= 2
          && families.includes(parts[0])
          && parts.slice(1).every((part) => /^\d+$/.test(part))) {
          const family = `${parts[0][0].toUpperCase()}${parts[0].slice(1)}`;
          const version = parts.slice(1).join('.');
          return `${id === 'default' ? 'Default · ' : ''}Claude ${family} ${version}${suffix}`;
        }
      }
      return `${resolved}${suffix}`;
    }
    const name = modelText(entry?.displayName, id);
    return ['Sonnet', 'Opus', 'Haiku', 'Fable'].includes(name) ? `Claude ${name}` : name;
  }

  function exchangeClaude(executable, args, spawnOptions, parse, waitForMcp = false) {
    let initialized = false;
    let latest;
    let receivedUpdate = false;
    const probeEnd = Date.now() + 20_000;
    const askMcpStatus = handle => handle.write(jsonLine({ type: 'control_request', request_id: CLAUDE_MCP_STATUS_ID, request: { subtype: 'mcp_status' } }));
    return runCliExchange(spawnProcess, executable, args, {
      label: spawnOptions ? 'Claude command discovery' : 'Claude model discovery',
      timeoutMs: spawnOptions ? 20_000 : CLAUDE_TIMEOUT_MS,
      spawnOptions,
      start: (handle) => { handle.write(CLAUDE_REQUEST); },
      onFrame: (frame, handle) => {
        if (frame?.type === 'control_request' && typeof frame.request_id === 'string') {
          handle.write(jsonLine({ type: 'control_response', response: { subtype: 'error', request_id: frame.request_id,
            error: 'Catalog discovery does not execute requests' } }));
          return undefined;
        }
        if (waitForMcp && frame?.type === 'system' && frame.subtype === 'commands_changed') {
          const updated = parse(frame);
          if (!updated.error) {
            latest = updated;
            receivedUpdate = true;
            if (initialized) askMcpStatus(handle);
          }
          return undefined;
        }
        if (waitForMcp && initialized && frame?.type === 'control_response' && frame.response?.request_id === CLAUDE_MCP_STATUS_ID) {
          const servers = frame.response.response?.mcpServers;
          if (Array.isArray(servers) && !servers.some(server => server?.status === 'pending')
            && (receivedUpdate || !servers.some(server => server?.status === 'connected'))) return latest;
          return undefined;
        }
        if (frame?.type !== 'control_response' || frame.response?.request_id !== CLAUDE_REQUEST_ID || initialized) return undefined;
        if (frame.response.subtype !== 'success') return { error: spawnOptions ? 'Claude could not load its command catalog' : 'Claude could not load its model catalog' };
        const catalog = parse(frame.response.response);
        if (!waitForMcp || catalog.error) return catalog;
        initialized = true;
        latest ??= catalog;
        handle.onDeadline(Math.max(0, Math.min(12_000, probeEnd - Date.now())), () => latest);
        askMcpStatus(handle);
        return undefined;
      },
    });
  }

  async function readClaudeCommands({ cwd, connection, forCompletion = false, includeMcp = false, includeTerminal = false }, harness = 'claude') {
    if (!cwd || !['claude', 'glm', 'mimo'].includes(harness)) return null;
    const executable = connection?.executable ?? pathOfProbe(harness) ?? pathOfProbe('claude') ?? 'claude';
    const family = harness !== 'claude';
    const endpoint = harness === 'mimo' ? normalizeProviders(store?.get?.()?.providers).find((row) => row.id === 'mimo')?.baseUrl : null;
    const settings = family ? familyDiscoverySettings(harness, endpoint) : ['--settings', '{"disableAllHooks":true}'];
    const connectionArgs = connection?.args ?? [];
    const waitForMcp = !family && forCompletion && includeMcp && connectionArgs.some(arg => arg === '--mcp-config' || arg.startsWith('--mcp-config='));
    const args = [...CLAUDE_STREAM_ARGS, ...connectionArgs,
      ...(waitForMcp && !connectionArgs.includes('--strict-mcp-config') ? ['--strict-mcp-config'] : []), ...settings];
    const envRemove = ['CLAUDECODE'];
    if (family) envRemove.push('ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ZAI_API_KEY',
      'MIMO_API_KEY', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY');
    const result = await probing.run({ harness, executable }, () => {
      let terminals = [];
      return exchangeClaude(executable, args, { cwd, env: connection?.env, envRemove }, data => {
        const entries = data?.commands ?? data?.slash_commands;
        if (!Array.isArray(entries)) return { error: 'Missing command catalog' };
        terminals = claudeTerminalSlashNames(data) ?? terminals;
        const metadata = { ...data, terminal_slash_commands: terminals };
        const commands = forCompletion ? claudePromptCommands(metadata, { includeMcp: waitForMcp, includeTerminal, harness })
          : claudeRecipeCommandNames(metadata, { harness });
        return { commands };
      }, waitForMcp);
    });
    return result.commands ?? null;
  }

  async function probeClaude() {
    const exchange = await exchangeClaude('claude', CLAUDE_MODEL_ARGS, undefined, parseClaudeModels);
    if (exchange.error) return failEntry(exchange.error);
    if (!Array.isArray(exchange.models) || exchange.models.length === 0) {
      return failEntry('Claude did not return a model catalog');
    }
    return okEntry(exchange.models);
  }

  /**
   * Codex's app-server reports its catalog over JSON-RPC: `initialize` (id 1),
   * `initialized`, then `model/list` (id 2). PandaCode `parse_codex_models`.
   */
  function parseCodexModels(result) {
    const entries = Array.isArray(result?.data) ? result.data : null;
    if (!entries) return { error: 'Codex returned an invalid model catalog' };
    const models = [defaultChoice(CODEX_SOURCE)];
    const seen = new Set(['default']);
    for (const entry of entries.slice(0, MAX_LIVE_MODELS)) {
      if (entry?.hidden === true) continue;
      const id = validModelId(entry?.model) || validModelId(entry?.id);
      if (id.length === 0 || seen.has(id)) continue;
      seen.add(id);
      const efforts = effortRows(
        (Array.isArray(entry?.supportedReasoningEfforts) ? entry.supportedReasoningEfforts : [])
          .map((option) => (typeof option === 'string' ? option : option?.reasoningEffort)),
        (value) => (Array.isArray(entry?.supportedReasoningEfforts) ? entry.supportedReasoningEfforts : [])
          .find((option) => option?.reasoningEffort === value)?.description,
      );
      const effortIds = new Set(efforts.map((item) => item.id));
      const preferred = typeof entry?.defaultReasoningEffort === 'string'
        && effortIds.has(entry.defaultReasoningEffort)
        ? entry.defaultReasoningEffort
        : null;
      models.push({
        id,
        name: modelText(entry?.displayName ?? entry?.name, id),
        description: modelText(entry?.description, '', MAX_DESCRIPTION_CHARS),
        source: CODEX_SOURCE,
        reasoningEfforts: efforts,
        defaultReasoningEffort: preferred,
        contextWindow: null,
      });
    }
    return { models };
  }

  function exchangeCodex(request, onReply, { command = 'codex', args = [], cwd, env, control } = {}) {
    const goalRequest = typeof request.method === 'string' && request.method.startsWith('thread/goal/');
    const readGoal = request.method === 'thread/goal/get';
    const readSkills = request.method === 'skills/list';
    const label = control?.label ?? (goalRequest ? (readGoal ? 'Codex goal refresh' : 'Codex goal control')
      : readSkills ? 'Codex skill discovery' : 'Codex model discovery');
    let requested = false;
    let serverInfo;
    return runCliExchange(spawnProcess, command, [...args, 'app-server', ...(goalRequest || request.method === 'thread/fork' ? ['--enable', 'goals'] : [])], {
      label,
      timeoutMs: CODEX_TIMEOUT_MS,
      ...(control ? { signal: control.signal, canCancel: control.canCancel ?? (() => !requested), expectedReply: 'a response' } : {}),
      ...(readSkills ? { maxBytes: LARGE_CATALOG_BYTES } : {}),
      ...(cwd || env ? { spawnOptions: { cwd, env } } : {}),
      start: (handle) => {
        handle.write(jsonLine({
          id: 1,
          method: 'initialize',
          params: {
            clientInfo: { name: 'dsh-agent-deck', title: 'DSH Agent Deck', version: VERSION },
            ...(control ? { capabilities: { experimentalApi: true, requestAttestation: false } } : {}),
          },
        }));
      },
      onFrame: (frame, handle) => {
        if (!frame || typeof frame !== 'object') return undefined;
        if (frame.id === 1 && frame.method === undefined) {
          if (requested) return undefined;
          if (control && (frame.error || !frame.result || typeof frame.result !== 'object' || Array.isArray(frame.result))) {
            return { error: `${label} could not initialize` };
          }
          if (frame.error) return { error: goalRequest ? 'Codex refused the native goal operation' : readSkills ? 'Codex refused skill discovery' : 'Codex refused model discovery' };
          serverInfo = frame.result;
          if (!handle.write(jsonLine({ method: 'initialized', params: {} })) || control?.signal?.aborted) return undefined;
          const refusal = control?.beforeRequest?.();
          if (refusal) return refusal;
          // Once a native mutation was sent, return its bounded reply even if the UI closed.
          requested = true;
          handle.write(jsonLine({ id: 2, ...request }));
          return undefined;
        }
        if (requested && frame.id === 2 && frame.method === undefined) {
          if (frame.error && control) return control.onRejected
            ? control.onRejected(frame.error, handle, serverInfo) : { error: `${label} was rejected` };
          if (frame.error) return { error: goalRequest ? 'Codex could not complete the native goal operation'
            : readSkills ? 'Codex could not list its skills' : 'Codex could not list its models' };
          return onReply(frame.result, handle);
        }
        if (requested && frame.id === 3 && frame.method === undefined) return control?.onNextReply?.(frame, serverInfo);
        return undefined;
      },
    });
  }

  async function readCodexSkills({ cwd, connection, includeDescriptions } = {}) {
    if (!cwd) return null;
    const executable = connection?.executable ?? pathOfProbe('codex') ?? 'codex';
    const result = await probing.run({ harness: 'codex', executable }, () => exchangeCodex(
      { method: 'skills/list', params: { cwds: [cwd], forceReload: true } },
      (inventory) => ({ skills: codexSkills(inventory, { includeDescriptions }) }),
      { command: executable, args: connection?.args, cwd, env: connection?.env },
    ));
    return result.skills ?? null;
  }

  function exchangeCodexModels(onPage, { includeHidden = false, ...launch } = {}) {
    return exchangeCodex({ method: 'model/list', params: { limit: 100, includeHidden } }, onPage, launch);
  }

  async function probeCodex() {
    const exchange = await exchangeCodexModels(parseCodexModels);
    if (exchange.error) return failEntry(exchange.error);
    if (!Array.isArray(exchange.models) || exchange.models.length === 0) {
      return failEntry('Codex did not return a model catalog');
    }
    return okEntry(exchange.models);
  }

  /** `command_operations.rs::model_metadata`: look up the task's model using its actual Codex configuration. */
  async function checkCodexPreference(action, model = '', { cwd, connection } = {}) {
    if (typeof model !== 'string' || Buffer.byteLength(model) > 200 || /\p{Cc}/u.test(model)) {
      return { ok: false, error: 'Invalid Codex model.' };
    }
    const executable = connection?.executable ?? pathOfProbe('codex') ?? 'codex';
    const cursors = new Set();
    const exchange = await probing.run({ harness: 'codex', executable }, () => exchangeCodexModels((page, handle) => {
      if (!Array.isArray(page?.data) || page.data.length > 100) return { error: 'Codex returned an invalid model catalog.' };
      const entry = page.data.find((row) => !model || model === 'default'
        ? row?.isDefault === true : row?.model === model || row?.id === model);
      if (entry) return { entry };
      const cursor = page.nextCursor;
      if (typeof cursor === 'string' && cursor.length > 0 && Buffer.byteLength(cursor) <= 4096 && cursors.size < 3 && !cursors.has(cursor)) {
        cursors.add(cursor);
        handle.write(`${JSON.stringify({ id: 2, method: 'model/list', params: { limit: 100, includeHidden: true, cursor } })}\n`);
        return undefined;
      }
      return { error: 'The selected model was not found in the current Codex catalog. Refresh models.' };
    }, { command: executable, args: connection?.args, cwd, env: connection?.env, includeHidden: true }));
    if (exchange.error) return { ok: false, error: exchange.error };
    if (action === 'plan') {
      const resolved = validModelId(exchange.entry?.model);
      return resolved ? { ok: true, model: resolved } : { ok: false, error: 'Codex did not return the model identifier.' };
    }
    return codexFastTier(exchange.entry) ? { ok: true } : {
      ok: false, error: 'Fast mode is not available for this model in the installed Codex catalog.',
    };
  }

  const codexPersonalityOptions = [
    { value: 'none', label: 'Default' },
    { value: 'friendly', label: 'Friendly' },
    { value: 'pragmatic', label: 'Pragmatic' },
  ];
  const codexFeatureKey = value => typeof value === 'string' && /^[a-zA-Z0-9_]{1,128}$/.test(value);
  const editableCodexFeature = row => codexFeatureKey(row?.name) && ['beta', 'stable'].includes(row.stage)
    && typeof row.enabled === 'boolean';
  const codexPersonality = value => codexPersonalityOptions.some(option => option.value === value);
  const codexPreferenceCwd = cwd => typeof cwd === 'string' && path.isAbsolute(cwd)
    && !cwd.includes('\0') && Buffer.byteLength(cwd) <= 4096;
  const featureRequest = cursor => ({ method: 'experimentalFeature/list', params: { limit: 50, cursor } });

  /** Collect the bounded native feature inventory before projecting fields or writing. */
  function codexFeaturePages(complete) {
    const features = [];
    const cursors = new Set();
    return (page, handle) => {
      if (!Array.isArray(page?.data)) return { error: 'Codex returned an invalid feature list.' };
      features.push(...page.data.slice(0, 200 - features.length));
      const cursor = page.nextCursor;
      if (features.length < 200 && typeof cursor === 'string' && cursor.length > 0
        && Buffer.byteLength(cursor) <= 4096 && cursors.size < 3 && !cursors.has(cursor)) {
        cursors.add(cursor);
        handle.write(jsonLine({ id: 2, ...featureRequest(cursor) }));
        return undefined;
      }
      return complete(features, handle);
    };
  }

  function globalPreferenceLaunch(cwd, connection) {
    const command = connection?.executable ?? pathOfProbe('codex') ?? 'codex';
    return { command, args: connection?.args, cwd: externalPath(cwd), env: connection?.env };
  }

  async function readCodexGlobalPreferences({ cwd, connection, signal } = {}) {
    if (!codexPreferenceCwd(cwd)) return { ok: false, error: 'Invalid Codex project directory.' };
    const launch = globalPreferenceLaunch(cwd, connection);
    return probing.run({ harness: 'codex', executable: launch.command }, async () => {
      const config = await exchangeCodex(
        { method: 'config/read', params: { cwd: launch.cwd, includeLayers: false } },
        result => result?.config && typeof result.config === 'object' && !Array.isArray(result.config)
          ? { personality: codexPersonality(result.config.personality) ? result.config.personality : 'none' }
          : { error: 'Codex returned invalid preference settings.' },
        { ...launch, control: { label: 'Codex preference read', signal, canCancel: () => true } },
      );
      if (config.error) return { ok: false, error: config.error };
      const inventory = await exchangeCodex(featureRequest(null), codexFeaturePages(features => ({ features })), {
        ...launch, control: { label: 'Codex feature discovery', signal, canCancel: () => true },
      });
      if (signal?.aborted) return { ok: false, error: 'Codex preference read was cancelled' };
      const fields = [{
        id: 'personality', label: 'Personality', type: 'select', value: config.personality,
        description: 'Default response style for new and resumed Codex tasks.',
        options: codexPersonalityOptions.map(option => ({ ...option })),
      }];
      const notes = [];
      const seen = new Set();
      if (inventory.error) notes.push(inventory.error);
      for (const row of inventory.features ?? []) {
        if (!editableCodexFeature(row) || seen.has(row.name)) continue;
        seen.add(row.name);
        fields.push({
          id: `feature:${row.name}`, type: 'toggle', value: row.enabled,
          label: modelText(row.displayName, row.name, 160), description: modelText(row.description, '', 512),
        });
      }
      return { ok: true, fields, notes };
    });
  }

  async function writeCodexGlobalPreference(id, value, { cwd, connection, signal, assertCurrent } = {}) {
    const personality = id === 'personality';
    const feature = typeof id === 'string' && id.startsWith('feature:') ? id.slice(8) : '';
    if (!(personality ? codexPersonality(value) : codexFeatureKey(feature) && typeof value === 'boolean')) {
      return { ok: false, error: 'Choose a supported Codex preference and value.' };
    }
    if (!codexPreferenceCwd(cwd)) return { ok: false, error: 'Invalid Codex project directory.' };
    const launch = globalPreferenceLaunch(cwd, connection);
    const label = 'Codex preference write';
    let mutationSent = false;
    let staleError;
    const guard = () => {
      if (signal?.aborted) return { error: `${label} was cancelled` };
      try {
        if (assertCurrent?.() === false) return { error: 'The Codex settings changed. Refresh preferences and try again.' };
      } catch (error) {
        if (error?.code === 'AGENT_HUB_CONFLICT') staleError = error;
        return { error: 'The Codex settings changed. Refresh preferences and try again.' };
      }
      return null;
    };
    const write = {
      method: 'config/value/write',
      params: { keyPath: personality ? id : `features.${feature}`, value, mergeStrategy: 'replace' },
    };
    const readStatus = response => ['ok', 'okOverridden'].includes(response?.status)
      ? { status: response.status } : { error: 'Codex returned an invalid preference write result.' };
    const control = { label, signal, canCancel: () => !mutationSent };
    const exchange = await probing.run({ harness: 'codex', executable: launch.command }, () => personality
      ? exchangeCodex(write, readStatus, {
        ...launch, control: { ...control, beforeRequest() {
          const refusal = guard();
          if (!refusal) mutationSent = true;
          return refusal;
        } },
      })
      : exchangeCodex(featureRequest(null), codexFeaturePages((features, handle) => {
        if (mutationSent) return undefined;
        if (!features.some(row => row?.name === feature && editableCodexFeature(row))) {
          return { error: 'This feature is no longer available. Refresh preferences.' };
        }
        const refusal = guard();
        if (refusal) return refusal;
        mutationSent = true;
        handle.write(jsonLine({ id: 3, ...write }));
        return undefined;
      }), { ...launch, control: {
        ...control,
        onNextReply: frame => mutationSent ? (frame.error ? { error: `${label} was rejected` } : readStatus(frame.result)) : undefined,
      } }));
    if (staleError) throw staleError;
    return exchange.error ? { ok: false, error: exchange.error } : { ok: true, status: exchange.status };
  }

  /** `command_operations.rs::read_goal`: this app-server only inspects an existing thread. */
  async function readSavedCodexGoal(threadId, { cwd, connection } = {}) {
    if (typeof threadId !== 'string' || !threadId || Buffer.byteLength(threadId) > 200 || /\p{Cc}/u.test(threadId)) {
      return { ok: false, error: 'Invalid Codex thread identifier.' };
    }
    const executable = connection?.executable ?? pathOfProbe('codex') ?? 'codex';
    const exchange = await probing.run({ harness: 'codex', executable }, () => exchangeCodex(
      { method: 'thread/goal/get', params: { threadId } },
      (result) => {
        try {
          return { goal: result?.goal === null ? null : readGoalState(result?.goal, threadId) };
        } catch {
          return { error: 'Codex returned an invalid goal snapshot.' };
        }
      },
      { command: executable, args: connection?.args, cwd, env: connection?.env },
    ));
    return exchange.error ? { ok: false, error: exchange.error } : { ok: true, goal: exchange.goal };
  }

  /** Direct native goal RPCs for an already-bound thread; never submit a model prompt. */
  async function manageSavedCodexGoal(threadId, action, { cwd, connection, objective, tokenBudget, status } = {}) {
    if (typeof threadId !== 'string' || !threadId || Buffer.byteLength(threadId) > 200 || /\p{Cc}/u.test(threadId)) {
      return { ok: false, error: 'Invalid Codex thread identifier.' };
    }
    const params = { threadId };
    let method;
    if (action === 'read') method = 'thread/goal/get';
    else if (action === 'clear') method = 'thread/goal/clear';
    else if (action === 'pause' || action === 'resume') {
      method = 'thread/goal/set';
      params.status = action === 'pause' ? 'paused' : 'active';
    } else if (action === 'create') {
      const name = typeof objective === 'string' ? objective.trim() : '';
      if (!name || Buffer.byteLength(name) > 32 * 1024) return { ok: false, error: 'Enter a goal between 1 and 32,768 bytes.' };
      if (tokenBudget != null && (!Number.isSafeInteger(tokenBudget) || tokenBudget <= 0)) {
        return { ok: false, error: 'A goal token budget must be a positive whole number.' };
      }
      method = 'thread/goal/set';
      Object.assign(params, { status: 'active', objective: name, tokenBudget: tokenBudget ?? null });
    } else if (action === 'budget') {
      const name = typeof objective === 'string' ? objective.trim() : '';
      if (!name || Buffer.byteLength(name) > 32 * 1024) return { ok: false, error: 'The saved Codex goal is invalid.' };
      if (tokenBudget !== null && (!Number.isSafeInteger(tokenBudget) || tokenBudget <= 0)) {
        return { ok: false, error: 'A goal token budget must be a positive whole number.' };
      }
      if (!['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete'].includes(status)) {
        return { ok: false, error: 'The saved Codex goal status cannot be updated safely.' };
      }
      method = 'thread/goal/set';
      Object.assign(params, { status, objective: name, tokenBudget });
    } else return { ok: false, error: 'Unknown native Codex goal action.' };

    const executable = connection?.executable ?? pathOfProbe('codex') ?? 'codex';
    const exchange = await probing.run({ harness: 'codex', executable }, () => exchangeCodex(
      { method, params },
      (result) => {
        if (action === 'clear') return { goal: null };
        try {
          return { goal: result?.goal === null ? null : readGoalState(result?.goal, threadId) };
        } catch {
          return { error: 'Codex returned an invalid goal snapshot.' };
        }
      },
      { command: executable, args: connection?.args, cwd, env: connection?.env },
    ));
    return exchange.error ? { ok: false, error: exchange.error } : { ok: true, goal: exchange.goal };
  }

  async function mutateSavedCodexThread(threadId, { method, label, name }, { cwd, connection, signal } = {}) {
    if (typeof threadId !== 'string' || !CODEX_THREAD_ID.test(threadId)) {
      return { ok: false, error: 'Invalid Codex thread identifier.' };
    }
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || cwd.includes('\0') || Buffer.byteLength(cwd) > 4096) {
      return { ok: false, error: 'Invalid Codex project directory.' };
    }
    cwd = externalPath(cwd);
    const executable = connection?.executable ?? pathOfProbe('codex') ?? 'codex';
    const fork = method === 'thread/fork';
    const archive = method === 'thread/archive';
    const updateArchive = archive || method === 'thread/unarchive';
    const params = { threadId };
    if (fork) Object.assign(params, { cwd, excludeTurns: true, deferGoalContinuation: true });
    if (name !== undefined) params.name = name;
    let forked;
    let checkingArchive = false;
    const rejected = { error: `Codex thread ${label} was rejected` };
    const onRejected = updateArchive ? (error, handle, serverInfo) => {
      if (checkingArchive) return undefined;
      const missing = archive ? 'no rollout found' : 'no archived rollout found';
      // Codex reports the same error for an already-set state and a missing thread.
      if (error.code !== -32600 || error.message !== `${missing} for thread id ${threadId.toLowerCase()}`
        || typeof serverInfo.codexHome !== 'string' || !path.isAbsolute(serverInfo.codexHome)) return rejected;
      checkingArchive = true;
      handle.write(jsonLine({ id: 3, method: 'thread/read', params: { threadId, includeTurns: false } }));
      return undefined;
    } : undefined;
    const onNextReply = (frame, serverInfo) => {
      if (forked) {
        try {
          const goal = readGoalState(frame.result?.goal, forked.threadId);
          return goal ? { ...forked, goal } : forked;
        } catch { return forked; }
      }
      if (!checkingArchive) return undefined;
      const thread = frame.result?.thread;
      if (frame.error || typeof thread?.id !== 'string' || thread.id.toLowerCase() !== threadId.toLowerCase()
        || typeof thread.path !== 'string' || !path.isAbsolute(thread.path)) return rejected;
      const expectedRoot = path.join(externalPath(serverInfo.codexHome), archive ? 'archived_sessions' : 'sessions');
      const relative = path.relative(expectedRoot, externalPath(thread.path));
      return relative && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep) ? {} : rejected;
    };
    const result = await probing.run({ harness: 'codex', executable }, () => exchangeCodex({ method, params }, (reply, handle) => {
      if (forked || checkingArchive) return undefined;
      if (!reply || typeof reply !== 'object' || Array.isArray(reply)) return { error: 'Codex returned an invalid thread response.' };
      if (method === 'thread/unarchive' && (typeof reply.thread?.id !== 'string' || reply.thread.id.toLowerCase() !== threadId.toLowerCase())) {
        return { error: 'Codex returned an invalid restored thread identifier.' };
      }
      if (!fork) return {};
      const childId = reply.thread?.id;
      if (typeof childId !== 'string' || !CODEX_THREAD_ID.test(childId) || childId.toLowerCase() === threadId.toLowerCase()) {
        return { error: 'Codex returned an invalid forked thread identifier.' };
      }
      const model = typeof reply.model === 'string' && Buffer.byteLength(reply.model) <= 160 && !/\p{Cc}/u.test(reply.model)
        ? validModelId(reply.model) : '';
      const reasoningEffort = normalizeHarnessEffort('codex', reply.reasoningEffort);
      forked = { threadId: childId, ...(model ? { model } : {}), ...(reasoningEffort ? { reasoningEffort } : {}) };
      // The metadata read is optional. Retain the new ID on failure so the Host can attach or clean up the fork.
      handle.keepResult(forked);
      handle.onDeadline(1_500, () => forked);
      handle.write(jsonLine({ id: 3, method: 'thread/goal/get', params: { threadId: childId } }));
      return undefined;
    }, {
      command: executable, args: connection?.args, cwd, env: connection?.env,
      control: { label: `Codex thread ${label}`, signal, onNextReply, onRejected },
    }));
    return result.error ? { ok: false, error: result.error } : { ok: true, ...result };
  }

  /** `command_operations.rs::fork_thread`: copy native state without starting an inherited goal. */
  const forkSavedCodexThread = (threadId, options) => mutateSavedCodexThread(threadId, { method: 'thread/fork', label: 'fork' }, options);

  /** `command_operations.rs::mutate_thread`: update the native title without loading the thread. */
  async function renameSavedCodexThread(threadId, title, options) {
    if (typeof title !== 'string' || !title.trim() || Buffer.byteLength(title) > 256 || /\p{Cc}/u.test(title)) {
      return { ok: false, error: 'Choose a Codex thread title of 1–256 UTF-8 bytes.' };
    }
    return mutateSavedCodexThread(threadId, { method: 'thread/name/set', label: 'rename', name: title.trim() }, options);
  }

  /** Use the native archived-thread store and keep restoration scoped to the same thread. */
  async function setSavedCodexArchive(threadId, archived, options) {
    if (typeof archived !== 'boolean') return { ok: false, error: 'Choose whether to archive or restore the Codex thread.' };
    return mutateSavedCodexThread(threadId, archived ? { method: 'thread/archive', label: 'archive' }
      : { method: 'thread/unarchive', label: 'restore' }, options);
  }

  /** Cleanup for a newly forked native thread the Host could not attach. */
  const archiveForkedCodexThread = (threadId, options) => setSavedCodexArchive(threadId, true, options);

  /* ------------------------------------------- plain-stdout / JSON probes */

  /**
   * Run a CLI that prints its catalog on stdout (Kimi, OpenCode). Bounded by
   * the runner's timeout and byte cap; the error never carries stderr or argv.
   */
  async function runCommandStdout(command, args, { label, timeoutMs }) {
    let result;
    try {
      result = await runCommand(command, args, { timeoutMs });
    } catch {
      return { error: `${label} failed` };
    }
    if (!result || typeof result !== 'object') return { error: `${label} failed` };
    if (result.timedOut) return { error: `${label} timed out` };
    const ok = typeof result.ok === 'boolean' ? result.ok : result.code === 0;
    if (!ok) {
      return {
        error: typeof result.code === 'number'
          ? `${label} exited with code ${result.code}`
          : `${label} failed`,
      };
    }
    const stdout = typeof result.stdout === 'string' ? result.stdout : '';
    if (Buffer.byteLength(stdout, 'utf8') > MAX_BODY_BYTES) {
      return { error: `${label} returned too much data` };
    }
    return { stdout };
  }

  async function probeKimi() {
    const result = await runCommandStdout('kimi', ['provider', 'list', '--json'], {
      label: 'Kimi model discovery',
      timeoutMs: KIMI_TIMEOUT_MS,
    });
    if (result.error) return failEntry(result.error);
    const parsed = parseKimiModels(result.stdout);
    if (parsed.error) return failEntry(parsed.error);
    return okEntry(parsed.models);
  }

  /* ------------------------------------------------------ Pi / omp probes */

  /**
   * Pi and omp speak JSON lines: Pi answers `get_available_models` straight
   * away, omp first sends `ready` (optionally negotiating protocol v2, whose
   * catalog then arrives as base64 `rpc_chunk` frames). Ported from
   * `providers/pi.rs::models` and `Discovery::receive/reassemble`.
   */
  async function probePi(id) {
    if (id !== 'omp') return probePiAvailableModels();

    // omp can inspect its working directory before the RPC ready frame.
    // Give it an empty child of the temp directory instead of scanning temp itself.
    let cwd;
    try {
      cwd = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agent-hub-omp-discovery-'));
    } catch {
      return failEntry('Could not create a temporary folder for Oh My Pi model discovery.');
    }
    try {
      return await probePiCatalog(id, { cwd });
    } finally {
      await fs.promises.rm(cwd, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
    }
  }

  async function readPiAvailableModels(options) {
    return cloneEntry(await probePiAvailableModels(options));
  }

  async function probePiAvailableModels({ cwd, connection } = {}) {
    const executable = connection?.executable ?? pathOfProbe('pi') ?? 'pi';
    const vars = mergeChildEnv(process.platform, env, environmentFor?.('pi'), connection?.env);
    const relay = piRelay(vars);
    const spawnOptions = cwd || connection?.env ? { cwd, env: connection?.env } : undefined;
    return probing.run({ harness: 'pi', executable }, () => probePiCatalog('pi', spawnOptions, connection, relay, executable));
  }

  async function probePiCatalog(id, spawnOptions, connection, relay, executable = id) {
    const omp = id === 'omp';
    const label = omp ? 'Oh My Pi' : 'Pi';
    const request = { type: 'get_available_models', id: 'pandacode-models' };
    const args = omp
      ? ['--mode', 'rpc', '--no-session', '--no-extensions', '--no-skills', '--no-rules', '--no-lsp', '--no-title']
      : ['--mode', 'rpc', '--no-session', '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-mcp', '--no-context-files', '--offline'];
    const argv = [...(connection?.args ?? []), ...args];
    const parse = data => parsePiModels(data, omp ? OMP_SOURCE : PI_SOURCE, label);
    const exchange = await exchangePi(id, argv, spawnOptions, request, (data) => {
      const parsed = parse(data);
      if (parsed.error || !relay) return parsed;
      const mismatched = data.models.filter(row => row.provider === 'anthropic' && httpOrigin(row.baseUrl) !== relay.origin);
      return { ...parsed, mismatched: new Set(mismatched.map(row => `anthropic/${row.id}`)) };
    }, executable);
    if (exchange.error) return failEntry(exchange.error);
    if (!Array.isArray(exchange.models) || exchange.models.length === 0) {
      return failEntry(`${label} did not return a model catalog`);
    }
    if (exchange.mismatched?.size) {
      // Ask Pi again without the relay credentials. Explicit Pi auth, custom
      // model keys and independently configured providers remain available.
      const corroborated = await exchangePi(id, argv, { ...spawnOptions, envRemove: relay.remove }, request, parse, executable);
      if (!Array.isArray(corroborated.models)) return failEntry('Pi could not verify the models available with this configuration.');
      const available = new Set(corroborated.models.map(row => row.id));
      exchange.models = exchange.models.filter(row => !exchange.mismatched.has(row.id) || available.has(row.id));
    }
    if (relay) return { ...okEntry(exchange.models), piRelayOrigin: relay.origin };
    return okEntry(exchange.models);
  }

  async function readPiCommands(id, { cwd, connection, forCompletion = false }) {
    if (!['pi', 'omp'].includes(id) || !cwd) return null;
    const executable = connection?.executable ?? pathOfProbe(id) ?? id;
    const args = [...(connection?.args ?? []), '--mode', 'rpc', '--no-session'];
    const request = { type: id === 'omp' ? 'get_available_commands' : 'get_commands', id: 'agent-hub-commands' };
    const result = await probing.run({ harness: id, executable }, () => exchangePi(id, args,
      { cwd, env: connection?.env }, request, (data) => Array.isArray(data?.commands)
        ? { commands: forCompletion ? piPromptCommands(data.commands, id) : slashCommandNames(data.commands) }
        : { error: 'Missing command catalog' }, executable));
    return result.commands ?? null;
  }

  function exchangePi(id, args, spawnOptions, request, parse, executable = id) {
    const omp = id === 'omp';
    const label = omp ? 'Oh My Pi' : 'Pi';
    let asked = !omp;
    let chunks = null;
    const invalidChunk = () => ({ error: `${label} sent an invalid response chunk` });

    const reassemble = (frame) => {
      if (frame?.type !== 'rpc_chunk') {
        if (chunks) return { error: `${label} interrupted a chunked response` };
        return { frame };
      }
      const chunkId = typeof frame.chunkId === 'string' ? frame.chunkId : '';
      const index = Number(frame.index);
      const count = Number(frame.count);
      const length = Number(frame.byteLength);
      if (chunkId.length === 0
        || !Number.isInteger(index) || !Number.isInteger(count) || !Number.isInteger(length)
        || index < 0 || count <= 0 || index >= count || length < 0 || length > MAX_REASSEMBLED_BYTES) {
        return invalidChunk();
      }
      if (!chunks) {
        if (index !== 0) return invalidChunk();
        chunks = { id: chunkId, count, length, next: 0, bytes: Buffer.alloc(0) };
      } else if (chunks.id !== chunkId || chunks.count !== count || chunks.length !== length || chunks.next !== index) {
        return invalidChunk();
      }
      const data = typeof frame.data === 'string' ? Buffer.from(frame.data, 'base64') : null;
      if (!data) return invalidChunk();
      chunks.bytes = Buffer.concat([chunks.bytes, data]);
      chunks.next += 1;
      if (chunks.bytes.length > length) return invalidChunk();
      if (chunks.next < chunks.count) return { frame: null };
      const bytes = chunks.bytes;
      chunks = null;
      if (bytes.length !== length) return invalidChunk();
      let parsed;
      try {
        parsed = JSON.parse(bytes.toString('utf8'));
      } catch {
        return invalidChunk();
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return invalidChunk();
      return { frame: parsed };
    };

    const resource = request.type === 'get_available_models' ? 'models' : 'commands';
    return runCliExchange(spawnProcess, executable, args, {
      label: `${label} ${resource === 'models' ? 'model' : 'command'} discovery`,
      timeoutMs: PI_TIMEOUT_MS,
      maxBytes: LARGE_CATALOG_BYTES,
      spawnOptions,
      start: (handle) => {
        if (asked) handle.write(jsonLine(request));
      },
      onFrame: (raw, handle) => {
        const outcome = reassemble(raw);
        if (outcome.error) return { error: outcome.error };
        const frame = outcome.frame;
        if (!frame || typeof frame !== 'object') return undefined;
        const type = typeof frame.type === 'string' ? frame.type : '';
        if (type === 'ready' && !asked) {
          const versions = Array.isArray(frame.supportedProtocolVersions) ? frame.supportedProtocolVersions : [];
          if (versions.includes(2)) {
            handle.write(jsonLine({ type: 'negotiate_protocol', id: 'pandacode-protocol', protocolVersion: 2 }));
            return undefined;
          }
          asked = true;
          handle.write(jsonLine(request));
          return undefined;
        }
        // A refused negotiation stays on v1; the catalog may still fit.
        if (type === 'response' && frame.id === 'pandacode-protocol' && !asked) {
          asked = true;
          handle.write(jsonLine(request));
          return undefined;
        }
        if (type === 'response' && frame.id === request.id) {
          if (frame.success !== true) {
            return {
              error: typeof frame.error === 'string' && frame.error.trim().length > 0
                ? `${label} could not load ${resource}`
                : `${label} could not load ${resource}. Check its login and configuration.`,
            };
          }
          return parse(frame.data);
        }
        return undefined;
      },
    });
  }

  /* ----------------------------------------------------------- Muse Code */

  function exchangeMuseCatalog(executable, args, cwd, env, onReady, onResponse) {
    return runCliExchange(spawnProcess, executable, ['serve', '--no-session-log', ...args], {
      label: cwd ? 'Muse command discovery' : 'Muse model discovery',
      timeoutMs: MUSE_TIMEOUT_MS,
      maxBytes: 4 * 1024 * 1024,
      // A memory-only host: no session log and no sign-in prompt.
      spawnOptions: { ...(cwd ? { cwd } : {}), env: mergeChildEnv(process.platform, env, { MUSE_LOGIN: '0' }) },
      start: (handle) => {
        handle.write(jsonLine({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            clientInfo: MUSE_CLIENT_INFO,
            capabilities: { requestedCapabilities: ['sessionMcp'] },
          },
        }));
      },
      onFrame: (frame, handle) => {
        if (!frame || typeof frame !== 'object') return undefined;
        if (frame.method !== undefined && frame.id !== undefined) {
          handle.write(jsonLine({
            jsonrpc: '2.0',
            id: frame.id,
            error: { code: -32601, message: 'Catalog discovery does not execute requests' },
          }));
          return undefined;
        }
        if (frame.id === 1) {
          if (frame.error) return { error: 'Muse refused model discovery' };
          handle.write(jsonLine({ jsonrpc: '2.0', method: 'initialized' }));
          onReady(handle);
          return undefined;
        }
        return onResponse(frame, handle);
      },
    });
  }

  async function readAcpCommands(harness, { cwd, connection, forCompletion = false }) {
    // A harness outside the table has no ACP command path at all (`deepseek`
    // keeps its skill-text path), so this is not a failed probe.
    if (!cwd || !ACP_COMMAND_HARNESSES.has(harness)) return null;
    const spec = ACP_AGENTS[harness] ?? { command: harness, args: harness === 'grok' ? GROK_ACP_ARGS : ['acp'] };
    const executable = connection?.executable ?? pathOfProbe(harness);
    const baseEnv = mergeChildEnv(process.platform, env, environmentFor?.(harness), connection?.env);
    const given = acpDiscoveryEnvironment(harness, { baseEnv, keys: harness === 'commandcode' ? savedKeys() : undefined });
    const spawnOptions = spawnOptionsFor(spec, given, { cwd, env: connection?.env });
    const exchange = await probing.run({ harness, executable }, async () => {
      const target = await acpArgv(spec, spawnOptions);
      return acpExchange(executable || target.command, [...target.args, ...(connection?.args ?? [])], {
        kilo: harness === 'kilo',
        label: `${harness} command discovery`, timeoutMs: harness === 'kimi' ? 20_000 : 60_000,
        authenticate: harness === 'grok', commandCatalog: true, deleteAfterCatalog: harness === 'devin',
        hiddenCommands: ACP_LAUNCH[harness]?.hiddenCommands, commandDetails: forCompletion ? harness : null,
        commandGraceMs: harness === 'kimi' ? null : 1000, spawnOptions,
      });
    });
    return exchange.commands ?? null;
  }

  /** Hermes's gateway ACP loader can rebind a conversation's editor MCP while it is idle. */
  async function rebindHermesConsoleMcp({ threadId, cwd, command, env, mcpServer, signal, assertCurrent } = {}) {
    if (typeof threadId !== 'string' || !/^local-[a-f0-9]{64}$/.test(threadId)
      || typeof cwd !== 'string' || !path.isAbsolute(cwd) || cwd.length > 4096 || /\p{Cc}/u.test(cwd)
      || typeof command !== 'string' || !command || command.length > 4096 || /\p{Cc}/u.test(command)) {
      return { ok: false, error: 'Invalid Hermes console session binding' };
    }
    const listener = typeof mcpServer?.url === 'string' && mcpServer.url.match(/^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/mcp$/);
    const header = Array.isArray(mcpServer?.headers) && mcpServer.headers.length === 1 ? mcpServer.headers[0] : null;
    if (!listener || Number(listener[1]) > 65535 || mcpServer.name !== 'agent-hub' || mcpServer.type !== 'http'
      || header?.name !== 'Authorization' || typeof header.value !== 'string' || !/^Bearer [a-f0-9]{48}$/.test(header.value)) {
      return { ok: false, error: 'Invalid Hermes console MCP bridge' };
    }
    const params = { cwd: externalPath(cwd), sessionId: threadId, mcpServers: [{
      name: mcpServer.name, type: mcpServer.type, url: mcpServer.url, headers: [{ name: header.name, value: header.value }],
    }] };
    const stem = command.split(/[\\/]/).at(-1).replace(/\.(exe|cmd|bat|ps1|com|mjs|cjs|js)$/i, '').toLowerCase();
    let phase = 'initialize';
    const answer = await runCliExchange(spawnProcess, command, stem === 'hermes-acp' ? [] : ['acp'], {
      label: 'Hermes console MCP rebind',
      timeoutMs: ACP_TIMEOUT_MS,
      maxBytes: MAX_ACP_FRAME_BYTES,
      maxFrame: MAX_ACP_FRAME_BYTES,
      expectedReply: 'a session acknowledgement',
      pendingPhase: () => phase,
      spawnOptions: { cwd: params.cwd, env },
      signal,
      start(handle) {
        handle.write(jsonLine({
          jsonrpc: '2.0', id: 1, method: 'initialize',
          params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'dsh-agent-deck', version: VERSION } },
        }));
      },
      onFrame(frame, handle) {
        if (!frame || typeof frame !== 'object') return undefined;
        if (frame.method !== undefined) {
          if (frame.id !== undefined) handle.write(jsonLine({
            jsonrpc: '2.0', id: frame.id, error: { code: -32601, message: 'Console preflight does not execute requests' },
          }));
          return undefined;
        }
        if (phase === 'initialize' && frame.id === 1) {
          if (frame.error || frame.result?.protocolVersion !== 1 || frame.result.agentInfo?.name !== 'hermes-agent'
            || frame.result.agentCapabilities?.loadSession !== true) {
            return { error: 'Hermes did not confirm ACP session loading' };
          }
          try { assertCurrent?.(); }
          catch { return { error: 'The Hermes session changed while its console was opening' }; }
          if (signal?.aborted) return { error: 'Hermes console MCP rebind was cancelled' };
          phase = 'session/load';
          handle.write(jsonLine({ jsonrpc: '2.0', id: 2, method: 'session/load', params }));
          return undefined;
        }
        if (phase === 'session/load' && frame.id === 2) {
          const result = frame.result;
          // ACP LoadSessionResponse may be empty. A server that sends an
          // explicit session id must acknowledge the requested one.
          if (frame.error || !result || typeof result !== 'object' || Array.isArray(result)
            || (result.sessionId !== undefined && result.sessionId !== threadId)) {
            return { error: 'Hermes did not rebind the requested ACP session' };
          }
          return { ok: true };
        }
        return undefined;
      },
    });
    return answer.ok === true ? { ok: true } : { ok: false, error: answer.error };
  }

  async function readMuseCommands({ cwd, connection, forCompletion = false }) {
    if (!cwd) return null;
    const executable = connection?.executable ?? pathOfProbe('muse') ?? 'muse';
    const exchange = await probing.run({ harness: 'muse', executable }, () => exchangeMuseCatalog(
      executable, connection?.args ?? [], cwd, connection?.env,
      (handle) => handle.write(jsonLine({ jsonrpc: '2.0', id: 2, method: 'session/start',
        params: { commandId: museCommandId(), workspaceRoot: cwd } })),
      (frame, handle) => {
        if (frame.id === 2) {
          const sessionId = frame.result?.session?.sessionId;
          if (frame.error || typeof sessionId !== 'string' || !sessionId) return { error: 'Muse could not open a discovery session' };
          handle.write(jsonLine({ jsonrpc: '2.0', id: 3, method: 'skill/list', params: { sessionId } }));
        }
        if (frame.id !== 3) return undefined;
        const skills = frame.result?.skills;
        return !frame.error && Array.isArray(skills) ? { commands: forCompletion ? museSkillCommands(skills) : slashCommandNames(skills.map((skill) => skill?.selector)) }
          : { error: 'Muse could not list its skills' };
      },
    ));
    return exchange.commands ?? null;
  }

  async function probeMuse() {
    const exchange = await exchangeMuseCatalog('muse', [], null, null,
      (handle) => handle.write(jsonLine({ jsonrpc: '2.0', id: 2, method: 'model/list', params: {} })),
      (frame) => {
        if (frame.id !== 2) return undefined;
        return frame.error ? { error: 'Muse could not list its models' } : parseMuseModels(frame.result);
      });
    if (exchange.error) return failEntry(exchange.error);
    if (!Array.isArray(exchange.models) || exchange.models.length === 0) {
      return failEntry('Muse did not return a model catalog');
    }
    return okEntry(exchange.models);
  }

  /* --------------------------------------------------------------- ZCode */

  async function probeZcode() {
    const workspace = os.tmpdir();
    const exchange = await runCliExchange(spawnProcess, 'zcode', ['app-server'], {
      label: 'ZCode model discovery',
      timeoutMs: ZCODE_TIMEOUT_MS,
      maxBytes: LARGE_CATALOG_BYTES,
      start: (handle) => {
        // Session metadata only: plan mode, no title generation, no prompt.
        handle.write(jsonLine({
          id: 1,
          method: 'session/create',
          params: {
            workspace: { workspacePath: workspace, workspaceKey: workspace },
            persistence: 'deferred',
            mode: 'plan',
            titleGenerationEnabled: false,
          },
        }));
      },
      onFrame: (frame, handle) => {
        if (!frame || typeof frame !== 'object') return undefined;
        if (frame.method !== undefined && frame.id !== undefined) {
          // The server blocks on client requests; declining them unblocks it.
          handle.write(jsonLine({ id: frame.id, error: { code: -32601, message: 'Method not found' } }));
          return undefined;
        }
        if (frame.id !== 1) return undefined;
        if (frame.error) return { error: 'ZCode could not open a discovery session' };
        const sessionId = frame.result?.session?.sessionId;
        if (typeof sessionId === 'string' && sessionId.length > 0 && sessionId.length <= 256) {
          handle.write(jsonLine({ id: 2, method: 'session/close', params: { sessionId } }));
        }
        return parseZcodeModels(frame.result);
      },
    });
    if (exchange.error) return failEntry(exchange.error);
    if (!Array.isArray(exchange.models) || exchange.models.length === 0) {
      return failEntry('ZCode did not return a model catalog');
    }
    return okEntry(exchange.models);
  }

  /* ------------------------------------------------------------ ACP probes */

  /** The installed executable's stem (`agy_acp_server.exe` → `agy_acp_server`). */
  async function commandStem(name, env) {
    let resolved;
    try {
      resolved = probing.getStore()?.executable || await resolveExecutable(name, env);
    } catch {
      return '';
    }
    if (typeof resolved !== 'string' || resolved.length === 0) return '';
    const base = resolved.split(/[\\/]/).pop() ?? '';
    return base.replace(/\.(exe|cmd|bat|ps1|com|mjs|cjs|js)$/i, '').toLowerCase();
  }

  /**
   * The catalog argv of an ACP harness. Hermes serves ACP from `hermes acp` but
   * `hermes-acp` takes no subcommand; Antigravity's standalone server takes no
   * subcommand while its `agy` CLI serves ACP from `agy acp`.
   */
  async function acpArgv(spec, spawnOptions) {
    if (Array.isArray(spec.candidates)) {
      const settings = environmentFor?.(probing.getStore()?.harness);
      const searchEnv = discoveryChildEnv(mergeChildEnv(process.platform, env, settings), spawnOptions);
      for (const candidate of spec.candidates) {
        const stem = await commandStem(candidate, searchEnv);
        if (stem.length === 0) continue;
        const argv = candidate === 'hermes-acp' || stem === 'hermes-acp'
          ? []
          : (stem === 'agy' ? ['acp'] : spec.args.slice());
        return { command: candidate, args: argv };
      }
    }
    return { command: spec.command, args: spec.args.slice() };
  }

  /** What a server said when it refused a request: its message, else its code (`acp.rs::rpc_error` keeps both). */
  function refusal(error) {
    const message = typeof error?.message === 'string' ? error.message.trim() : '';
    return message.length > 0 ? `${message} (code: ${error?.code ?? '?'})` : `code: ${error?.code ?? '?'}`;
  }

  /**
   * Merge one session's advertised commands with the frames read before it.
   *
   * ACP announces a catalogue as `available_commands_update` notifications and
   * a later frame may repeat or extend an earlier one. An entry keeps its first
   * position, a repeated name takes the newer details, and a blank frame never
   * erases what an earlier frame already advertised: an empty update says "no
   * change", not "no commands". Without this, a blank frame that arrived before
   * `session/new` overwrote the catalogue already read, and the `/` menu came
   * up empty although the server had published commands.
   */
  function mergeAcpCommands(previous, next) {
    const merged = new Map();
    const add = (row) => {
      const name = typeof row === 'string'
        ? row
        : typeof row?.name === 'string' ? row.name : '';
      const key = name.replace(/^\//, '');
      if (key.length > 0) merged.set(key, row);
    };
    for (const row of previous ?? []) add(row);
    for (const row of next) add(row);
    return [...merged.values()];
  }

  /**
   * `initialize` → `session/new` on an ACP stdio server (PandaCode
   * `acp.rs::inspect_with`). Only metadata is read: a server→client request is
   * declined, and the session is never prompted. `session:false` stops after
   * `initialize`, `authenticate:true` inserts a cached-sign-in `authenticate`.
   */
  async function acpExchange(command, args, {
    kilo,
    label,
    timeoutMs = ACP_TIMEOUT_MS,
    session = true,
    commandCatalog = false,
    commandDetails = null,
    deleteAfterCatalog = false,
    hiddenCommands,
    commandGraceMs = null,
    authenticate = false,
    spawnOptions,
    startProcess = spawnProcess,
    readiness,
  }) {
    const sessionRequest = jsonLine({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/new',
      params: { cwd: commandCatalog || readiness ? spawnOptions.cwd : os.tmpdir(), mcpServers: [] },
    });
    let initialize = null;
    let phase = 'initialize';
    let owner = null;
    const earlyCatalogs = new Map();
    let cleanupResult;
    const finishCatalog = (handle, result) => {
      if (!deleteAfterCatalog) return result;
      phase = 'session/delete';
      cleanupResult = result;
      handle.onDeadline(DEVIN_CLEANUP_MS, () => result);
      handle.write(jsonLine({ jsonrpc: '2.0', id: 3, method: 'session/delete', params: { sessionId: owner } }));
      return undefined;
    };
    // Freeze the executable, arguments and effective data directory before awaiting
    // the gate. Changing a connection while it waits cannot relocate this probe.
    const launch = kilo ? launchWithHarnessSettings(command, args, spawnOptions) : null;
    const startup = launch ? reserveKiloStartup(discoveryChildEnv(process.env, launch[2])) : null;
    if (startup) await startup.wait;
    const start = launch ? () => spawn(...launch) : startProcess;
    return runCliExchange(start, command, args, {
      label,
      timeoutMs,
      pendingPhase: () => phase,
      // The cumulative byte budget also bounds any individual ACP frame.
      maxBytes: MAX_ACP_FRAME_BYTES,
      maxFrame: MAX_ACP_FRAME_BYTES,
      spawnOptions,
      start: (handle) => {
        handle.write(jsonLine({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: 1,
            clientCapabilities: {},
            clientInfo: { name: 'dsh-agent-deck', version: VERSION },
          },
        }));
      },
      onFrame: (frame, handle) => {
        if (!frame || typeof frame !== 'object') return undefined;
        if (frame.method !== undefined && frame.id !== undefined) {
          handle.write(jsonLine({
            jsonrpc: '2.0',
            id: frame.id,
            error: { code: -32601, message: 'Model discovery does not execute requests' },
          }));
          return undefined;
        }
        if (cleanupResult) return frame.id === 3 ? cleanupResult : undefined;
        if (commandCatalog && frame.method === 'session/update') {
          const { update, sessionId } = frame.params ?? {};
          if (!initialize || typeof sessionId !== 'string' || !sessionId || sessionId.length > 256
            || update?.sessionUpdate !== 'available_commands_update' || !Array.isArray(update.availableCommands)) return undefined;
          // ACP's empty update says "nothing changed", not "no commands": it
          // must neither end the probe with an empty catalogue (the caller
          // would cache that for the long success TTL) nor erase one already
          // read. Only a real frame may answer for the session.
          if (update.availableCommands.length === 0) return undefined;
          const commands = commandDetails ? acpPromptCommands(update.availableCommands, hiddenCommands, commandDetails) : slashCommandNames(update.availableCommands, hiddenCommands);
          if (owner === sessionId) return finishCatalog(handle, { commands });
          if (!owner && (earlyCatalogs.has(sessionId) || earlyCatalogs.size < 16)) {
            earlyCatalogs.set(sessionId, mergeAcpCommands(earlyCatalogs.get(sessionId), commands));
          }
          return undefined;
        }
        if (readiness) {
          // Only answers to the request actually sent can advance the check.
          if (frame.id !== (initialize ? 2 : 1)) return undefined;
          if (frame.error?.code === -32000) readiness.authenticationRequired = true;
        }
        if (frame.id === 1) {
          // The server's own words ride along (`refusedBy`) for the caller that knows what they mean; they are never shown.
          if (frame.error) return { error: `${label} refused the ACP handshake`, refusedBy: refusal(frame.error) };
          if (frame.result?.protocolVersion !== 1) {
            return { error: `${label} does not support ACP protocol v1` };
          }
          initialize = frame.result;
          if (readiness) readiness.acpReady = true;
          const method = authenticate ? cachedAuthMethod(frame.result) : '';
          if (method.length > 0) {
            phase = 'authenticate';
            handle.write(jsonLine({
              jsonrpc: '2.0', id: 7, method: 'authenticate', params: { methodId: method },
            }));
            return undefined;
          }
          if (!session) return { initialize };
          phase = 'session/new';
          handle.write(sessionRequest);
          return undefined;
        }
        if (frame.id === 7) {
          if (frame.error) return { error: `${label} could not authenticate`, refusedBy: refusal(frame.error) };
          if (!session) return { initialize };
          phase = 'session/new';
          handle.write(sessionRequest);
          return undefined;
        }
        if (frame.id === 2) {
          if (frame.error) {
            return {
              error: frame.error?.code === -32000
                ? `${label} requires sign-in`
                : `${label} could not open a session`,
              refusedBy: refusal(frame.error),
            };
          }
          const sessionId = frame.result?.sessionId;
          if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 256) {
            return { error: `${label} did not return a session ID` };
          }
          startup?.finish(true);
          if (commandCatalog) {
            owner = sessionId;
            phase = 'available_commands_update';
            if (earlyCatalogs.has(owner)) return finishCatalog(handle, { commands: earlyCatalogs.get(owner) });
            if (commandGraceMs !== null) handle.onDeadline(commandGraceMs, () => finishCatalog(handle, {
              error: `${label} did not publish a command catalog`,
            }));
            return undefined;
          }
          return { initialize, session: frame.result };
        }
        return undefined;
      },
    }).finally(() => startup?.finish());
  }

  /** The picker catalog of one ACP agent, from its `session/new` metadata. */
  function acpModelsFor(id, metadata) {
    let models = acpModelRows(metadata, id, id);
    if (id === 'minimax') {
      // `mcode acp` also lists the user's custom providers (`m:custom_provider%3A…`,
      // for example a Z.AI key). Those models belong to that provider's own row,
      // not to MiniMax; showing them here would duplicate another harness.
      models = models.filter((model) => model.id === 'default' || model.id.startsWith('m:minimax:'));
    }
    if (id === 'cline') {
      // `cline --thinking` accepts its own palette for every model.
      for (const model of models) model.reasoningEfforts = acpEfforts(id, CLINE_EFFORTS);
    }
    return models;
  }

  /**
   * The fixed probe environment of one ACP harness: kilo disables its
   * auto-update, and Devin's `ACP_BACKEND` (set by Devin Desktop's own
   * terminals) would make `devin acp` wait for a host that is not there.
   * `given` is what the reference's `models()` adds for this one.
   */
  function spawnOptionsFor(spec, given = {}, { env: overrideEnv, ...extra } = {}) {
    const env = mergeChildEnv(process.platform, spec.env, given.env, overrideEnv);
    const options = {
      ...(Object.keys(env).length > 0 ? { env } : {}),
      ...(Array.isArray(spec.envRemove) ? { envRemove: [...spec.envRemove] } : {}),
      ...extra,
    };
    return Object.keys(options).length > 0 ? options : undefined;
  }

  /** The keys saved in the hub that a launch may hand its process, as `harness-drivers.js` hands them to a run. */
  function savedKeys() {
    const saved = (name) => (typeof secrets?.source === 'function' && secrets.source(name) === 'saved' ? String(secrets.get?.(name) ?? '') : undefined);
    return { deepseek: saved('DEEPSEEK_API_KEY'), commandcode: saved('COMMAND_CODE_API_KEY') };
  }

  /** `cline.rs::SIGN_IN` is the answer when the server refused because nobody is signed in (`cline.rs:375-386`). */
  const CLINE_SIGN_IN = 'Cline is not signed in. Run `cline auth` in a terminal, then send again.';

  /** An error with every value the launch marked as secret replaced (`commandcode.rs:75-83` `redact`). */
  function redacted(error, values) {
    let shown = String(error);
    for (const value of values) {
      if (typeof value === 'string' && value.length > 0) shown = shown.split(value).join('[redacted]');
    }
    return shown;
  }

  /* ------------------------------------------------------------------ Devin */

  /** `devin.rs` `SIGN_IN`: what the picker says when discovery could not open a session for want of a sign-in. */
  const DEVIN_SIGN_IN = 'Devin is not signed in. Run `devin auth login` in a terminal, then send again.';
  /** `devin.rs`: discovery opens a few short sessions in parallel, two processes of four. */
  const DEVIN_PROCESSES = 2;
  const DEVIN_SESSIONS = 4;
  /** `CLEANUP`: the moment the process is given to take the session deletions. */
  const DEVIN_CLEANUP_MS = 2_000;

  /**
   * One discovery process (`devin.rs` `probe`): four empty sessions in a scratch
   * folder (Devin rescans its workspace on each model switch, and the system
   * temp folder can hold thousands of entries), each switching through its share
   * of the models — the answer to a switch carries that model's own
   * `thought_level` choices — and deleted afterwards so they never appear in
   * `devin list`. `{ session, efforts }`, or `{ error, refusedBy }`.
   */
  async function devinProbe(command, args, { slice, slices, spawnOptions, cwd }) {
    const NEW = 10;
    const SET = 100;
    const DELETE = 9000;
    const sessions = [];
    const efforts = new Map();
    const pending = new Map();
    let first = null;
    let queues = [];
    let next = SET;
    let deleting = 0;
    /** The next model of a lane's share (`devin.rs` `switch`). */
    const switchModel = (handle, lane) => {
      const model = queues[lane]?.shift();
      if (model === undefined) return;
      next += 1;
      handle.write(jsonLine({
        jsonrpc: '2.0', id: next, method: 'session/set_config_option',
        params: { sessionId: sessions[lane], configId: 'model', value: model },
      }));
      pending.set(next, [lane, model]);
    };
    /** Every model asked for: the sessions go, and the catalog is ready while they are deleted. */
    const release = (handle) => {
      if (sessions.length < DEVIN_SESSIONS || pending.size > 0 || deleting > 0) return undefined;
      for (let index = 0; index < sessions.length; index += 1) {
        handle.write(jsonLine({ jsonrpc: '2.0', id: DELETE + index, method: 'session/delete', params: { sessionId: sessions[index] } }));
      }
      deleting = sessions.length;
      return { linger: DEVIN_CLEANUP_MS, result: { session: first, efforts } };
    };
    return runCliExchange(spawnProcess, command, args, {
      label: 'Devin model discovery',
      timeoutMs: ACP_TIMEOUT_MS,
      maxBytes: MAX_ACP_FRAME_BYTES,
      maxFrame: MAX_ACP_FRAME_BYTES,
      spawnOptions,
      start: (handle) => {
        handle.write(jsonLine({
          jsonrpc: '2.0', id: 1, method: 'initialize',
          params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'dsh-agent-deck', version: VERSION } },
        }));
      },
      onFrame: (frame, handle) => {
        if (!frame || typeof frame !== 'object') return undefined;
        // Metadata discovery executes nothing: a request is declined, a notification ignored.
        if (frame.method !== undefined) {
          if (frame.id !== undefined) {
            handle.write(jsonLine({ jsonrpc: '2.0', id: frame.id, error: { code: -32601, message: 'Metadata discovery does not execute requests' } }));
          }
          return undefined;
        }
        const id = frame.id;
        if (id === 1) {
          if (frame.error) return { error: 'Devin model discovery refused the ACP handshake', refusedBy: refusal(frame.error) };
          if (frame.result?.protocolVersion !== 1) return { error: 'This Devin version does not support ACP protocol v1. Update Devin.' };
          for (let index = 0; index < DEVIN_SESSIONS; index += 1) {
            handle.write(jsonLine({ jsonrpc: '2.0', id: NEW + index, method: 'session/new', params: { cwd, mcpServers: [] } }));
          }
          return undefined;
        }
        if (id >= NEW && id < NEW + DEVIN_SESSIONS) {
          if (frame.error) return { error: 'Devin model discovery could not open a session', refusedBy: refusal(frame.error) };
          const sessionId = frame.result?.sessionId;
          if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 256) return { error: 'Devin did not return a session ID' };
          sessions.push(sessionId);
          if (first === null) first = frame.result;
          if (sessions.length === DEVIN_SESSIONS) {
            // This process's share of the models. Fusion pairs two models and takes
            // about a second to switch to, while its efforts do not always match
            // either's: it is listed without efforts, and a run keeps the effort
            // Devin has saved for it.
            const ids = acpChoices(acpOption(first, 'model') ?? {})
              .map((choice) => validModelId(choice?.value))
              .filter((model) => model.length > 0 && !model.startsWith('fusion-'))
              .filter((_, index) => index % slices === slice);
            queues = Array.from({ length: DEVIN_SESSIONS }, (_, lane) => ids.filter((_, index) => index % DEVIN_SESSIONS === lane));
            for (let lane = 0; lane < DEVIN_SESSIONS; lane += 1) switchModel(handle, lane);
          }
          return release(handle);
        }
        if (id >= DELETE) {
          deleting -= 1;
          return deleting === 0 ? { session: first, efforts } : undefined;
        }
        const waited = pending.get(id);
        if (waited === undefined) return undefined;
        pending.delete(id);
        const [lane, model] = waited;
        // A model the account cannot switch to keeps its name without efforts.
        if (frame.result !== undefined) efforts.set(model, acpOption(frame.result, 'thought_level') ?? null);
        switchModel(handle, lane);
        return release(handle);
      },
    });
  }

  /** `devin.rs` `models`: a few processes in parallel, and what each learned brought together. */
  async function devinModels(command, args, { spec, given }) {
    // An empty folder of discovery's own: Devin rescans its workspace on each model switch.
    const scratch = path.join(os.tmpdir(), 'agent-hub-devin-discovery');
    try {
      fs.mkdirSync(scratch, { recursive: true });
    } catch {
      // A folder that is already there serves as well.
    }
    const spawnOptions = spawnOptionsFor(spec, given, { cwd: scratch });
    const probes = await Promise.all(Array.from({ length: DEVIN_PROCESSES }, (_, slice) => devinProbe(command, args, {
      slice, slices: DEVIN_PROCESSES, spawnOptions, cwd: scratch,
    })));
    const learned = probes.find((probe) => probe.session);
    if (!learned) {
      const failed = probes.find((probe) => probe.error) ?? {};
      return { error: failed.error ?? 'Devin did not list its models.', refusedBy: failed.refusedBy };
    }
    const efforts = new Map();
    for (const probe of probes) for (const [model, option] of probe.efforts ?? []) efforts.set(model, option);
    return { session: learned.session, efforts };
  }

  /**
   * `devin.rs` `catalog`: the picker from a `session/new` result and each model's
   * own `thought_level` option, `null` when the model has none. The model Devin
   * is set to supplies the levels it reported at creation, for want of a switch
   * of its own.
   */
  function devinCatalog(session, efforts) {
    const models = [defaultChoice('devin')];
    models[0].description = "Use the model set in Devin (agent.model, or your plan's default)";
    const option = acpOption(session, 'model');
    if (!option) return models;
    const createdAt = acpOption(session, 'thought_level') ?? null;
    for (const choice of acpChoices(option)) {
      const id = validModelId(choice?.value);
      if (id.length === 0) continue;
      const effort = efforts.get(id) ?? (id === option.currentValue ? createdAt : null);
      const levels = effort === null ? [] : acpChoices(effort).slice(0, 16);
      const reasoningEfforts = effort === null
        ? []
        : acpEfforts('devin', levels, 16);
      const defaultReasoningEffort = typeof effort?.currentValue === 'string' && reasoningEfforts.some((row) => row.id === effort.currentValue)
        ? effort.currentValue
        : null;
      models.push({
        id,
        name: modelText(choice?.name, id, 160),
        description: choice?._meta?.['cognition.ai/supportsImages'] === false ? 'Text only' : '',
        source: 'devin',
        reasoningEfforts,
        defaultReasoningEffort,
        contextWindow: null,
      });
    }
    return models;
  }

  async function probeAcp(id) {
    const spec = ACP_AGENTS[id];
    if (!spec) return failEntry('no verified model source');
    // What the reference gives the server before it asks for its models: Cline's
    // stored sign-in (`cline.rs:372-374`), a key saved in the hub for DeepSeek or
    // Command Code (`deepseek.rs:63-66`, `commandcode.rs:55-62`).
    const baseEnv = mergeChildEnv(process.platform, env, environmentFor?.(id));
    const given = acpDiscoveryEnvironment(id, { baseEnv, keys: savedKeys() });
    if (given.error !== undefined) return failEntry(given.error);
    const spawnOptions = spawnOptionsFor(spec, given);
    const target = await acpArgv(spec, spawnOptions);
    const label = `${spec.label} model discovery`;
    // Devin reports a model's reasoning levels only once that model is selected (`devin.rs` `models`).
    const exchange = id === 'devin'
      ? await devinModels(target.command, target.args, { spec, given })
      : await acpExchange(target.command, target.args, {
        kilo: id === 'kilo',
        label,
        spawnOptions,
      });
    if (exchange.error) {
      // What the server said is read to name the cause, and never shown: it may
      // carry a secret (`cline.rs:375-386` names Cline's sign-in that way).
      let error = redacted(exchange.error, given.redact);
      if (id === 'cline' && ['Authentication is required', 'Call authenticate', 'code: -32000'].some((part) => String(exchange.refusedBy ?? '').includes(part))) {
        error = CLINE_SIGN_IN;
      }
      // `devin.rs` `session_error`: nobody is signed in.
      if (id === 'devin' && String(exchange.refusedBy ?? '').includes('-32000')) error = DEVIN_SIGN_IN;
      return failEntry(error);
    }
    if (!exchange.session) return failEntry(`${spec.label} did not open a session`);
    return okEntry(id === 'devin' ? devinCatalog(exchange.session, exchange.efforts ?? new Map()) : acpModelsFor(id, exchange.session));
  }

  /** Explicit Antigravity check, equivalent to PandaCode's provider_check_connection. */
  async function checkAntigravity() {
    const harness = 'antigravity';
    const spec = ACP_AGENTS[harness];
    const configured = pathOfProbe(harness);
    const revision = agentRevisions.get(harness);
    const runtimeEnv = environmentFor?.(harness);
    const searchEnv = mergeChildEnv(process.platform, env, runtimeEnv);
    const readiness = { acpReady: false, authenticationRequired: false };
    const status = (state, message) => ({
      installed: state !== 'missing', acpReady: readiness.acpReady, sessionReady: state === 'ready', state, message,
    });
    let command;
    for (const candidate of configured ? [configured] : spec.candidates) {
      try { command = await resolveExecutable(candidate, searchEnv); } catch { command = null; }
      if (typeof command === 'string' && command) break;
      command = null;
    }
    if (!command) return status('missing', '请安装 agy CLI，或选择 Antigravity ACP 服务端程序。');

    const stem = command.split(/[\\/]/).pop()?.replace(/\.(exe|cmd|bat|ps1|com)$/i, '').toLowerCase();
    const protocolArgs = stem === 'agy' ? ['acp'] : [];
    const args = argumentsFor?.(harness, protocolArgs) ?? protocolArgs;
    let cwd;
    try {
      cwd = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agent-hub-antigravity-check-'));
      const exchange = await acpExchange(command, args, {
        label: 'Antigravity connection check',
        readiness,
        startProcess: spawn,
        spawnOptions: {
          cwd,
          env: mergeChildEnv(process.platform, runtimeEnv, process.platform === 'win32' ? { TEMP: cwd, TMP: cwd } : null),
        },
      });
      if (exchange.session) {
        if (revision === agentRevisions.get(harness) && configured === pathOfProbe(harness)) {
          saveEntry('agents', harness, {
            ...okEntry(acpModelsFor(harness, exchange.session)),
            acpCatalogFormat: ACP_CATALOG_FORMAT,
            ...(configured ? { launchPath: configured } : {}),
          });
        }
        return status('ready', 'ACP 已建立会话。模型权限和额度将在发送消息后确认。');
      }
    } catch {
      // Only the protocol stage escapes the probe, never paths, credentials or stderr.
    } finally {
      if (cwd) await fs.promises.rm(cwd, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
    }
    if (readiness.authenticationRequired) return status('authenticationRequired', '请使用 Antigravity 官方入口登录后重试。');
    return readiness.acpReady
      ? status('sessionFailed', 'ACP 已启动，但未能建立会话。')
      : status('startupFailed', '无法完成 ACP 握手，请检查所选程序是否支持 ACP v1。');
  }

  /* ------------------------------------------------------------- Grok Build */

  async function probeGrok() {
    const args = GROK_ACP_ARGS;
    const label = 'Grok model discovery';
    const handshake = await acpExchange('grok', args, { label, session: false });
    if (handshake.error) return failEntry(handshake.error);
    const models = parseGrokModels(handshake.initialize?._meta?.modelState);
    if (models.length > 1) return okEntry(models);
    // No model state in `initialize`: open one authenticated metadata session.
    const metadata = await acpExchange('grok', args, { label, authenticate: true });
    if (metadata.error) return failEntry(metadata.error);
    if (!metadata.session) return failEntry('Grok did not open a session');
    return okEntry(acpModelsFor('grok', metadata.session));
  }

  async function probeAgent(id) {
    const known = getAgent(id);
    const key = known ? known.id : normalizeId(id);
    const revision = agentRevisions.get(key);
    // Each probe runs in its own context, so its processes know whose they are.
    const executable = pathOfProbe(key);
    const entry = await probing.run({ harness: key, executable }, () => probeHarness(key));
    return { entry: executable ? { ...entry, launchPath: executable } : entry, revision };
  }

  async function probeHarness(key) {
    if (key.length === 0) return failEntry('unknown agent');
    if (key === 'opencode') return { ...await probeOpencode(), opencodeCatalogFormat: OPENCODE_CATALOG_FORMAT };
    if (key === 'claude') return probeClaude();
    if (key === 'codex') return probeCodex();
    if (key === 'glm' || key === 'mimo') return okEntry(claudePlanModels(key));
    if (key === 'kimi') return probeKimi();
    if (key === 'pi' || key === 'omp') return probePi(key);
    if (key === 'muse') return probeMuse();
    if (key === 'zcode') return probeZcode();
    if (key === 'grok') return { ...await probeGrok(), acpCatalogFormat: ACP_CATALOG_FORMAT };
    if (ACP_AGENTS[key]) return { ...await probeAcp(key), acpCatalogFormat: ACP_CATALOG_FORMAT };
    return failEntry('no verified model source');
  }

  /* ------------------------------------------------------------------ api */

  function invalidateAgents(ids) {
    const section = readSection();
    for (const id of ids) {
      agentRevisions.set(id, (agentRevisions.get(id) ?? 0) + 1);
      delete section.agents[id];
    }
    for (const row of providerRows()) {
      if (ids.includes(providerSourceAgent(row))) delete section.providers[normalizeId(row.id)];
    }
    section.updatedAt = now();
    persist(section);
  }

  function list() {
    const section = readSection();
    const providers = {};
    for (const [id, entry] of Object.entries(section.providers)) providers[id] = cloneEntry(entry);
    const agents = {};
    for (const [id, entry] of Object.entries(section.agents)) agents[id] = cloneEntry(entry);
    return { updatedAt: section.updatedAt, providers, agents };
  }

  async function discoverProvider(id, discoverOptions = {}) {
    const force = Boolean(discoverOptions?.force);
    const key = normalizeId(id);
    if (key.length === 0) return failEntry('unknown provider');
    const section = readSection();
    const cached = section.providers[key];
    if (!force && cacheFresh(cached)) return cloneEntry(cached);
    const row = findProviderRow(key);
    if (!row) return failEntry('unknown provider');
    const agent = providerSourceAgent(row);
    const revision = agentRevisions.get(agent);
    const entry = await probeProvider(row);
    if (revision !== agentRevisions.get(agent)) {
      const current = readSection().providers[key];
      return current ? cloneEntry(current) : failEntry('The CLI launch settings changed while its models were loading. Refresh to try again.');
    }
    return saveEntry('providers', key, entry);
  }

  async function discoverAgent(id, discoverOptions = {}) {
    const force = Boolean(discoverOptions?.force);
    const known = getAgent(id);
    const key = known ? known.id : normalizeId(id);
    if (key.length === 0) return failEntry('unknown agent');
    const section = readSection();
    const cached = section.agents[key];
    if (!force && agentCacheFresh(cached, key)) return cloneEntry(cached);
    const { entry, revision } = await probeAgent(key);
    if (revision !== agentRevisions.get(key)) {
      const current = readSection().agents[key];
      return current ? cloneEntry(current) : failEntry('The CLI launch settings changed while its models were loading. Refresh to try again.');
    }
    return saveEntry('agents', key, entry);
  }

  async function discoverAll(discoverOptions = {}) {
    const force = Boolean(discoverOptions?.force);
    const section = readSection();
    const jobs = [];
    const seen = new Set();

    for (const row of providerRows()) {
      const key = normalizeId(row?.id);
      if (key.length === 0 || seen.has(`p:${key}`)) continue;
      seen.add(`p:${key}`);
      if (!force && cacheFresh(section.providers[key])) continue;
      jobs.push(async () => {
        const agent = providerSourceAgent(row);
        const revision = agentRevisions.get(agent);
        const entry = await probeProvider(row);
        return { kind: 'providers', key, entry, agent, revision };
      });
    }
    for (const row of CATALOG) {
      const key = row.id;
      if (seen.has(`a:${key}`)) continue;
      seen.add(`a:${key}`);
      if (!force && agentCacheFresh(section.agents[key], key)) continue;
      jobs.push(() => probeAgent(key).then((probe) => ({ kind: 'agents', key, ...probe })));
    }

    if (jobs.length === 0) return list();
    // Most agents now need their own process; keep the whole pass to a small,
    // fixed number of concurrent CLI probes.
    const results = await mapLimit(jobs, DISCOVERY_CONCURRENCY, (job) => job());
    const next = readSection();
    for (const { kind, key, entry, agent, revision } of results) {
      if (revision !== agentRevisions.get(kind === 'agents' ? key : agent)) continue;
      next[kind][key] = retainLastGood(next[kind][key], entry);
    }
    next.updatedAt = now();
    persist(next);
    return list();
  }

  return { list, discoverProvider, discoverAgent, discoverAll, invalidateAgents, checkAntigravity, checkCodexPreference, readCodexGlobalPreferences, writeCodexGlobalPreference, readCodexSkills, readSavedCodexGoal, manageSavedCodexGoal, forkSavedCodexThread, renameSavedCodexThread, setSavedCodexArchive, archiveForkedCodexThread, readPiAvailableModels, readPiCommands, readMuseCommands, readAcpCommands, readClaudeCommands, rebindHermesConsoleMcp };
}
