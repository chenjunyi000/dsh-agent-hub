import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { getAgent, CATALOG } from './catalog.js';
import { normalizeConfiguredEffort } from './adapters.js';
import { DEFAULT_PROVIDERS, normalizeProviders, resolveProviderId } from './providers.js';
import {
  ROUTING_DEFAULTS,
  ROUTING_HARNESSES,
  configureRouting,
  modelRoutingSetExclusions,
  modelRoutingSetTiers,
  normalizeRouting,
  routingExclusionsOf,
  routingTiersOf,
} from './router.js';
import { normalizeAccount, normalizeAccountPools, normalizeAccounts, normalizeUsage } from './accounts.js';
import { normalizeLeadGuidance } from './lead-guidance.js';
import { defaultRegistry as defaultHealth, normalizeRegistry as normalizeHealth } from './model-health.js';
import {
  DEFAULT_AGENT,
  DEFAULT_MODEL,
  MAX_PROFILES,
  MAX_PROMPT_CHARS,
  MAX_RUNS,
  MAX_TIMEOUT_MS,
  MAX_WORKERS,
  STATE_DIR,
  STATE_FILE,
  WORKER_MAX_ATTEMPTS,
} from './constants.js';
import { MAX_TEAMS, MIN_WORKER_TIMEOUT_MS, TEAM_SECTION, normalizeTeams } from './team-state.js';

const clone = (value) => JSON.parse(JSON.stringify(value));
const REVISION_WAIT_MS = 25_000;

export function dshHome(env = process.env) {
  const home = env.DSH_HOME?.trim();
  return home && home.length > 0 ? home : path.join(os.homedir(), '.dsh');
}

export function defaultStateFile(env = process.env) {
  return path.join(dshHome(env), STATE_DIR, STATE_FILE);
}

const FALLBACK_WORKERS = [
  { id: 'worker-1', name: 'Worker 1', provider: 'codex', providerId: null, model: DEFAULT_MODEL, effort: null, enabled: true },
  { id: 'worker-2', name: 'Worker 2', provider: 'deepseek', providerId: null, model: 'deepseek-v4.1-flash', effort: null, enabled: true },
];

export function defaultProfile(now = Date.now()) {
  return {
    id: 'default',
    name: 'Last saved setup',
    architect: { mode: 'session', agent: null, providerId: null, model: null, effort: null },
    leadGuidance: '',
    workers: FALLBACK_WORKERS.map((worker) => ({ ...worker })),
    maxParallel: 0,
    workspace: 'shared',
    updatedAt: now,
  };
}

export function defaultState(now = Date.now()) {
  return {
    version: 1,
    defaults: {
      agent: DEFAULT_AGENT,
      providerId: null,
      model: DEFAULT_MODEL,
      effort: null,
      autoCheckUpdates: true,
      checkAfterEachRound: false,
      classicTeamSetup: false,
    },
    profiles: [defaultProfile(now)],
    activeProfileId: 'default',
    // `TeamLibrary.enabled` (profiles.rs:83): whether the saved default team is
    // on. "Use a single agent" only turns it off (profiles.rs:271-273).
    teamEnabled: true,
    providers: DEFAULT_PROVIDERS.map((provider) => ({ ...provider, models: [...provider.models] })),
    routing: { ...ROUTING_DEFAULTS },
    // `model_routing.rs`: the models switched off for teams, and the user's ranks.
    routingExclusions: { providers: [], models: [] },
    routingTiers: {},
    // `model_health.rs`: the models paused after failed runs.
    modelHealth: defaultHealth(),
    accounts: [],
    activeAccounts: { codex: null, claude: null },
    accountPools: { codex: false, claude: false },
    workers: [],
    architectRuns: [],
    runs: [],
    tasks: [],
    worktrees: [],
    approvals: [],
    teamNotes: [],
    teamMessages: [],
    // Sub-worker roster (`src/subagents.js`): one array, oldest first.
    subagents: [],
    // Cross-call idempotency ledger for `agent_hub_run_parallel`
    // (`src/tools.js` readDispatches/recordDispatches): one record per
    // assignment key, oldest first.
    dispatches: [],
    // Team snapshots (`src/team-state.js`): `{ [dispatchScope]: TeamSnapshot }`,
    // keyed by the same identity as the dispatch ledger.
    teams: {},
    modelCatalog: { updatedAt: 0, providers: {}, agents: {} },
    // Agent release snapshot (`src/updates.js`): an OBJECT section, not a list —
    // `{ checkedAt, agents: { [agentId]: { … } } }`.
    updates: { checkedAt: 0, agents: {} },
  };
}

/** Sections the P5 managers own, in `getSection`/`setSection` order. */
export const SECTION_NAMES = Object.freeze([
  'tasks',
  'worktrees',
  'approvals',
  'teamNotes',
  'teamMessages',
  'subagents',
  'dispatches',
  'modelCatalog',
  'updates',
  'harnessSettings',
  'connections',
  'codexSettings',
  'codexThreadMetadata',
  'btwLinks',
  'workerReviewBatches',
  'taskLimits',
  'tokenSaver',
]);

/** Per-section caps; also used by `normalizeState`. */
export const SECTION_CAPS = Object.freeze({
  tasks: 200,
  worktrees: 50,
  approvals: 100,
  teamNotes: 100,
  teamMessages: 200,
  subagents: 200,
  // `DISPATCH_MAX_RECORDS` in `src/tools.js`: the ledger keeps the newest 200.
  dispatches: 200,
  // `MAX_TEAMS` in `src/team-state.js`: the snapshot map keeps the newest 50.
  teams: MAX_TEAMS,
});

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

function architectEffort(agent, value) {
  const hint = text(value, 'architect effort', agent ? 64 : 40);
  return agent ? normalizeConfiguredEffort(agent, value) : hint || null;
}

function model(value) {
  const result = text(value, 'model', 200);
  return result.length === 0 ? DEFAULT_MODEL : result;
}

function bool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

function integer(value, fallback, min, max) {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw fail(`expected an integer between ${min} and ${max}`);
  }
  return number;
}

/** Provider rows used to validate a saved `providerId` when none are passed in. */
function providerRowsOr(providers) {
  return Array.isArray(providers) && providers.length > 0 ? providers : DEFAULT_PROVIDERS;
}

export function normalizeDefaults(input = {}, providers = null) {
  const base = defaultState().defaults;
  // The app-wide lead guidance (profiles.rs:87-89, 337-353): absent keeps what
  // is saved, null or blank clears it, like `architect_set_lead_guidance`.
  const guidance = normalizeLeadGuidance(input.leadGuidance === undefined ? base.leadGuidance : input.leadGuidance);
  const agent = getAgent(input.agent ?? base.agent);
  if (!agent || !agent.adapter) throw fail('default agent is not runnable');
  const rows = { providers: providerRowsOr(providers) };
  return {
    agent: agent.id,
    // A provider row belongs to exactly one harness: switching the agent (or an
    // unknown id from an older state file) clears the choice instead of failing.
    providerId: resolveProviderId(rows, agent.id, input.providerId ?? base.providerId),
    model: model(input.model ?? base.model),
    effort: normalizeConfiguredEffort(agent.id, input.effort ?? base.effort),
    autoCheckUpdates: bool(input.autoCheckUpdates, base.autoCheckUpdates),
    checkAfterEachRound: bool(input.checkAfterEachRound, base.checkAfterEachRound),
    classicTeamSetup: bool(input.classicTeamSetup, base.classicTeamSetup),
    // Kept only when set, like the reference's `skip_serializing_if = "Option::is_none"`.
    ...(guidance.length > 0 ? { leadGuidance: guidance } : {}),
  };
}

export function normalizeWorker(input, index, taken, providers = null) {
  if (!input || typeof input !== 'object') throw fail(`worker ${index + 1} must be an object`);
  const provider = getAgent(input.provider ?? input.agent);
  if (!provider) throw fail(`worker ${index + 1} uses an unknown agent ${JSON.stringify(input.provider)}`);
  if (!provider.team || !provider.adapter) {
    throw fail(`${provider.name} cannot run as a worker yet (detect-only adapter)`);
  }
  let id = text(input.id, 'worker id', 64) || `worker-${index + 1}`;
  while (taken.has(id)) id = `${id}-${index + 1}`;
  taken.add(id);
  return {
    id,
    name: text(input.name, 'worker name', 80) || `Worker ${index + 1}`,
    provider: provider.id,
    // `provider` is the agent id; `providerId` is the settings row (GLM/MiMo …).
    providerId: resolveProviderId({ providers: providerRowsOr(providers) }, provider.id, input.providerId),
    model: model(input.model),
    effort: normalizeConfiguredEffort(provider.id, input.effort),
    enabled: bool(input.enabled, true),
  };
}

/** `architect.rs:349-357` `text(name, "Team name")`, inside the profile's 80-character cap. */
function teamName(value) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (trimmed.length === 0 || trimmed.includes('\0')) throw fail('Team name must be nonempty text.');
  return text(value, 'profile name', 80);
}

export function normalizeProfile(input, now = Date.now(), providers = null) {
  if (!input || typeof input !== 'object') throw fail('profile must be an object');
  const id = text(input.id, 'profile id', 64) || `profile-${randomUUID().slice(0, 8)}`;
  // Named agent teams (`TeamConfig.roster_only`, architect.rs:137-139): the lead
  // may only use the models the team lists. Their name is checked below, in the
  // reference's order (`TeamConfig::validate`, architect.rs:409-440).
  const rosterOnly = bool(input.rosterOnly, false);
  let name = rosterOnly ? '' : (text(input.name, 'profile name', 80) || 'Untitled setup');
  const rows = { providers: providerRowsOr(providers) };
  const architectInput = input.architect && typeof input.architect === 'object' ? input.architect : {};
  const mode = architectInput.mode === 'cli' ? 'cli' : 'session';
  let architect = { mode, agent: null, providerId: null, model: null, effort: null };
  if (mode === 'cli') {
    const agent = getAgent(architectInput.agent);
    if (!agent || !agent.adapter) throw fail('architect CLI is not runnable');
    architect = {
      mode,
      agent: agent.id,
      providerId: resolveProviderId(rows, agent.id, architectInput.providerId),
      model: model(architectInput.model),
      effort: architectEffort(agent.id, architectInput.effort),
    };
  } else {
    // Session mode runs inside the host, so the agent is only metadata: keep a
    // known agent id (or null) and any model/effort hints the UI set.
    const known = getAgent(architectInput.agent);
    architect = {
      mode,
      agent: known ? known.id : null,
      // Without a known agent the row only has to exist, never belong to it.
      providerId: resolveProviderId(rows, known ? known.id : null, architectInput.providerId),
      model: text(architectInput.model, 'architect model', 200) || null,
      effort: architectEffort(known?.id, architectInput.effort),
    };
  }
  const workersInput = Array.isArray(input.workers) ? input.workers : [];
  // The reference's own sentence for its roster cap (`AUTO_ROSTER_MAX`,
  // architect.rs:35, 411-413); other setups keep the hub's shorter one.
  if (workersInput.length > MAX_WORKERS) {
    throw fail(rosterOnly
      ? `A team can list at most ${MAX_WORKERS} models, to keep the lead's prompt short; this one lists ${workersInput.length}.`
      : `at most ${MAX_WORKERS} workers`);
  }
  const taken = new Set();
  const workers = workersInput.map((worker, index) => normalizeWorker(worker, index, taken, rows.providers));
  if (rosterOnly && workers.length === 0) throw fail('A named agent team needs at least one model.');
  if (rosterOnly) name = teamName(input.name);
  return {
    id,
    name,
    architect,
    leadGuidance: normalizeLeadGuidance(input.leadGuidance),
    // Kept only when set, like the reference's `skip_serializing_if`.
    ...(rosterOnly ? { rosterOnly: true } : {}),
    workers,
    maxParallel: integer(input.maxParallel, 0, 0, 64),
    workspace: 'shared',
    updatedAt: Number.isFinite(input.updatedAt) ? input.updatedAt : now,
  };
}

export function normalizeState(input, now = Date.now()) {
  const base = defaultState(now);
  if (!input || typeof input !== 'object') return base;
  const storedProviders = normalizeProviders(input.providers ?? base.providers);
  // Keep saved rows as they are and append defaults this build added since the
  // state was written (MiniMax Code is one); no delete path exists for providers.
  const providers = normalizeProviders([
    ...storedProviders,
    ...DEFAULT_PROVIDERS.filter(row => !storedProviders.some(provider => provider.id === row.id)),
  ]);
  const defaults = normalizeDefaults(input.defaults ?? base.defaults, providers);
  const profilesInput = Array.isArray(input.profiles) && input.profiles.length > 0 ? input.profiles : base.profiles;
  if (profilesInput.length > MAX_PROFILES) throw fail(`at most ${MAX_PROFILES} team profiles`);
  const profiles = profilesInput.map((profile) => normalizeProfile(profile, now, providers));
  const ids = new Set(profiles.map((profile) => profile.id));
  if (ids.size !== profiles.length) throw fail('team profile ids must be unique');
  assertTeamNamesUnique(profiles);
  let activeProfileId = typeof input.activeProfileId === 'string' ? input.activeProfileId : profiles[0].id;
  if (!ids.has(activeProfileId)) activeProfileId = profiles[0].id;
  const runs = Array.isArray(input.runs) ? input.runs.filter(runRecord).slice(0, MAX_RUNS) : [];
  const routing = normalizeRouting(input.routing ?? base.routing);
  const accounts = normalizeAccounts(input.accounts ?? [], now);
  const accountIds = new Set(accounts.map((account) => account.id));
  const activeAccounts = {
    codex: accountIds.has(input.activeAccounts?.codex) ? input.activeAccounts.codex : null,
    claude: accountIds.has(input.activeAccounts?.claude) ? input.activeAccounts.claude : null,
  };
  const accountPools = normalizeAccountPools(input.accountPools ?? base.accountPools);
  const workers = normalizeWorkers(input.workers, now);
  const architectRuns = normalizeArchitectRuns(input.architectRuns, now);
  return {
    version: 1,
    defaults,
    profiles,
    activeProfileId,
    teamEnabled: input.teamEnabled !== false,
    providers,
    routing,
    routingExclusions: routingExclusionsOf({ routingExclusions: input.routingExclusions }),
    routingTiers: routingTiersOf({ routingTiers: input.routingTiers }),
    modelHealth: normalizeHealth(input.modelHealth),
    accounts,
    activeAccounts,
    accountPools,
    workers,
    architectRuns,
    runs,
    ...normalizeSections(input, now),
  };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Keep objects that carry a string key, newest last, capped. Never throws. */
function keepRecords(value, field, cap) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry) => isPlainObject(entry) && typeof entry[field] === 'string' && entry[field].length > 0)
    .slice(-cap);
}

/**
 * Keep sub-worker rows: objects with a string `id`, an optional string
 * `parentId` (legacy rows without one read as `''`) and everything else left
 * for `src/subagents.js` to clamp. Never throws, newest last, capped.
 */
function keepSubagents(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry) => isPlainObject(entry) && typeof entry.id === 'string' && entry.id.length > 0)
    .map((entry) => (typeof entry.parentId === 'string' ? entry : { ...entry, parentId: '' }))
    .slice(-SECTION_CAPS.subagents);
}

/**
 * Keep the `dispatches` ledger (`src/tools.js` `readDispatches` /
 * `recordDispatches`): one record per `(scope, key)`, shaped
 * `{ scope, key, id, name, readOnly, dependsOn, status, ok, error, attempts,
 * root, replaces, replacedBy, requestHash, at, result }`. Only the field the
 * ledger is keyed on is required — a non-empty string `key` — because every
 * other field is read back by `src/tools.js` itself, which tolerates a missing
 * one. Records are kept verbatim, including records written before `scope` and
 * `requestHash` existed: `src/tools.js` derives their scope (`team:<id>` or
 * `global`) and reuses them, then writes the upgraded shape on the next run.
 * Legacy state files without the section read as `[]`, garbage rows are
 * dropped, and the newest `SECTION_CAPS.dispatches` records win. Never throws.
 */
function keepDispatches(value) {
  return keepRecords(value, 'key', SECTION_CAPS.dispatches);
}

/**
 * Light, non-throwing normalization of the P5 sections (`tasks`, `worktrees`,
 * `approvals`, `teamNotes`, `teamMessages`, `subagents`, `dispatches`,
 * `modelCatalog`, `updates`) plus the `teams` snapshot map.
 * Deliberately does not call `normalizeTask`: the owning managers validate
 * their own records.
 */
export function normalizeSections(input = {}, now = Date.now()) {
  const source = isPlainObject(input) ? input : {};
  const catalog = isPlainObject(source.modelCatalog) ? source.modelCatalog : {};
  return {
    tasks: keepRecords(source.tasks, 'id', SECTION_CAPS.tasks),
    worktrees: Array.isArray(source.worktrees)
      ? source.worktrees.filter((entry) => isPlainObject(entry)
        && typeof entry.id === 'string' && entry.id.length > 0
        && typeof entry.path === 'string').slice(-SECTION_CAPS.worktrees)
      : [],
    approvals: keepRecords(source.approvals, 'id', SECTION_CAPS.approvals),
    teamNotes: keepRecords(source.teamNotes, 'key', SECTION_CAPS.teamNotes),
    teamMessages: keepRecords(source.teamMessages, 'id', SECTION_CAPS.teamMessages),
    subagents: keepSubagents(source.subagents),
    dispatches: keepDispatches(source.dispatches),
    teams: normalizeTeams(source[TEAM_SECTION], now),
    modelCatalog: {
      updatedAt: Number.isFinite(catalog.updatedAt) ? catalog.updatedAt : 0,
      providers: isPlainObject(catalog.providers) ? catalog.providers : {},
      agents: isPlainObject(catalog.agents) ? catalog.agents : {},
    },
    updates: normalizeUpdates(source.updates),
    // Deliberately shallow: `src/harness-settings.js` owns the shape and
    // validates every value as it reads (a hand-edited file only has to stay readable).
    ...(isPlainObject(source.harnessSettings) ? { harnessSettings: source.harnessSettings } : {}),
    ...(isPlainObject(source.connections) ? { connections: source.connections } : {}),
    ...(isPlainObject(source.codexSettings) ? { codexSettings: source.codexSettings } : {}),
    ...(Array.isArray(source.codexThreadMetadata) ? { codexThreadMetadata: source.codexThreadMetadata.slice(-200) } : {}),
    ...(Array.isArray(source.btwLinks) ? { btwLinks: source.btwLinks.slice(-200) } : {}),
    ...(isPlainObject(source.tokenSaver) ? { tokenSaver: source.tokenSaver } : {}),
    ...(Array.isArray(source.taskLimits) ? { taskLimits: source.taskLimits.filter((row) => row && typeof row.id === 'string' && typeof row.sessionId === 'string') } : {}),
    ...(Array.isArray(source.workerReviewBatches) ? { workerReviewBatches: source.workerReviewBatches.slice(-40) } : {}),
  };
}

/** Longest error string kept on one release row. */
const MAX_UPDATE_ERROR = 200;

/**
 * The `updates` section is an OBJECT (`{ checkedAt, agents }`), never an array,
 * so it is not pushed through `SECTION_CAPS`. This is deliberately shallow:
 * `src/updates.js` owns the row shape and re-reads every row itself, so a
 * hand-edited state file only has to stay readable — a non-object becomes the
 * empty snapshot, a row without a usable string id is dropped (the map key is
 * the id, so a row missing its own `id` is repaired from the key), and an
 * `error` stays a bounded string. Never throws.
 */
export function normalizeUpdates(value) {
  if (!isPlainObject(value)) return { checkedAt: 0, agents: {} };
  const checkedAt = Number.isFinite(value.checkedAt) && value.checkedAt > 0
    ? Math.trunc(value.checkedAt)
    : 0;
  const agents = {};
  if (isPlainObject(value.agents)) {
    for (const [id, row] of Object.entries(value.agents)) {
      if (typeof id !== 'string' || id.length === 0 || id.length > 40) continue;
      if (!isPlainObject(row)) continue;
      agents[id] = {
        ...row,
        id,
        error: typeof row.error === 'string' && row.error.length > 0
          ? row.error.slice(0, MAX_UPDATE_ERROR)
          : null,
      };
    }
  }
  return { checkedAt, agents };
}

function runRecord(value) {
  return value && typeof value === 'object' && typeof value.id === 'string';
}

function normalizeTranscript(input) {
  if (!Array.isArray(input)) return [];
  return input.slice(-40).map((entry) => ({
    role: ['user', 'assistant', 'system'].includes(entry?.role) ? entry.role : 'system',
    text: typeof entry?.text === 'string' ? entry.text.slice(0, 20_000) : '',
    at: Number.isFinite(entry?.at) ? entry.at : Date.now(),
    ...(entry?.internal === 'subagent-review' ? { internal: entry.internal } : {}),
  })).filter((entry) => entry.text.length > 0);
}

function normalizeWorkerMcp(input) {
  if (!isPlainObject(input)) return null;
  const configPath = typeof input.configPath === 'string' ? input.configPath.trim().slice(0, 1_000) : '';
  const allowedTools = Array.isArray(input.allowedTools)
    ? input.allowedTools
      .filter((item) => typeof item === 'string' && item.trim().length > 0)
      .slice(0, 64)
      .map((item) => item.trim().slice(0, 200))
    : [];
  if (configPath.length === 0) return null;
  const record = { configPath };
  if (allowedTools.length > 0) record.allowedTools = allowedTools;
  return record;
}

/** A queued worker's advisory blocker, bounded like the status projections. */
function normalizeQueueReason(input) {
  if (typeof input === 'string') return input.trim().slice(0, 200) || null;
  if (!isPlainObject(input)) return null;
  const reason = {};
  if (typeof input.kind === 'string' && input.kind.length > 0) reason.kind = input.kind.slice(0, 40);
  if (typeof input.name === 'string' && input.name.length > 0) reason.name = input.name.slice(0, 200);
  if (typeof input.detail === 'string' && input.detail.length > 0) reason.detail = input.detail.slice(0, 200);
  return Object.keys(reason).length > 0 ? reason : null;
}

export const WORKER_LIVE_TOOL_LIMIT = 12;
const WORKER_LIVE_TOOL_NAMES = new Map([
  ['bash', 'Bash'], ['shell', 'Bash'], ['commandexecution', 'Bash'],
  ['read', 'Read'], ['read_file', 'Read'], ['readfile', 'Read'],
  ['write', 'Write'], ['write_file', 'Write'], ['writefile', 'Write'],
  ['edit', 'Edit'], ['edit_file', 'Edit'], ['editfile', 'Edit'], ['multiedit', 'Edit'],
  ['apply_patch', 'Edit'], ['filechange', 'Edit'],
  ['glob', 'Glob'], ['grep', 'Grep'], ['websearch', 'WebSearch'], ['webfetch', 'WebFetch'],
  ['todowrite', 'TodoWrite'], ['agent', 'Agent'], ['task', 'Task'], ['mcp', 'MCP'],
]);

// Driver names can be arbitrary (for example, an ACP title or an MCP name).
// Only fixed labels and locally generated IDs are allowed in the public row.
export function workerLiveToolName(value) {
  if (typeof value !== 'string') return 'Tool';
  if (value.startsWith('mcp__')) return 'MCP';
  return value.length <= 32 ? WORKER_LIVE_TOOL_NAMES.get(value.toLowerCase()) ?? 'Tool' : 'Tool';
}

function normalizeWorkerLiveTools(input, running) {
  if (!Array.isArray(input)) return [];
  return input.slice(-WORKER_LIVE_TOOL_LIMIT).flatMap((tool) => {
    if (typeof tool?.id !== 'string'
      || !/^tool-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(tool.id)
      || !['running', 'done', 'failed'].includes(tool.status)) return [];
    return [{
      id: tool.id,
      name: workerLiveToolName(tool.name),
      // A tool without an end frame stopped with its run. Keep confirmed
      // results, and mark unfinished tools failed when the run is gone.
      status: !running && tool.status === 'running' ? 'failed' : tool.status,
    }];
  });
}

function normalizeWorkerRecord(input, now = Date.now(), recover = false) {
  if (!input || typeof input !== 'object' || typeof input.id !== 'string') return null;
  const status = ['queued', 'running', 'parked', 'idle', 'failed', 'cancelled', 'interrupted'].includes(input.status)
    ? input.status
    : 'idle';
  const mcp = normalizeWorkerMcp(input.mcp);
  const queueReason = normalizeQueueReason(input.queueReason);
  const launchTimeout = input.queuedStart?.timeoutMs;
  return {
    id: input.id.slice(0, 80),
    name: typeof input.name === 'string' ? input.name.slice(0, 80) : 'Worker',
    agent: typeof input.agent === 'string' ? input.agent.slice(0, 40) : '',
    model: typeof input.model === 'string' ? input.model.slice(0, 200) : 'default',
    effort: normalizeConfiguredEffort(input.agent, input.effort),
    providerId: typeof input.providerId === 'string' ? input.providerId.slice(0, 80) : null,
    accountId: typeof input.accountId === 'string' ? input.accountId.slice(0, 80) : null,
    ...(input.connectionManaged === true ? { connectionManaged: true } : {}),
    ...(typeof input.connectionEpoch === 'string' ? { connectionEpoch: input.connectionEpoch.slice(0, 36) } : {}),
    usage: normalizeUsage(input.usage),
    cwd: typeof input.cwd === 'string' ? input.cwd.slice(0, 1_000) : '',
    ...(typeof input.leadSessionId === 'string' && input.leadSessionId ? { leadSessionId: input.leadSessionId.slice(0, 300) } : {}),
    ...(typeof input.architectScope === 'string' && input.architectScope ? { architectScope: input.architectScope.slice(0, 100) } : {}),
    ...(input.teamProfileId === null || typeof input.teamProfileId === 'string'
      ? { teamProfileId: input.teamProfileId === null ? null : input.teamProfileId.slice(0, 64) } : {}),
    sessionId: typeof input.sessionId === 'string' ? input.sessionId.slice(0, 300) : null,
    // A persisted running worker has no live process after restart.
    status: recover && status === 'running' && input.failoverPending !== true
      ? (Array.isArray(input.childReviewPending) && input.childReviewPending.length ? 'parked' : 'interrupted') : status,
    ...(status === 'queued' && Number.isSafeInteger(launchTimeout) && launchTimeout > 0 && launchTimeout <= MAX_TIMEOUT_MS
      ? { queuedStart: { timeoutMs: launchTimeout, needsOriginalArgs: input.queuedStart.needsOriginalArgs === true } } : {}),
    // The last real turn's timeout survives a cancel/failed settlement (which
    // clears `queuedStart`), so a team resume can requeue the worker with its
    // original bound. Only a value the launcher could have produced is kept;
    // an old row without it stays byte-identical (no key at all).
    ...(Number.isSafeInteger(input.lastTimeoutMs)
      && input.lastTimeoutMs >= MIN_WORKER_TIMEOUT_MS
      && input.lastTimeoutMs <= MAX_TIMEOUT_MS
      ? { lastTimeoutMs: input.lastTimeoutMs } : {}),
    turns: Number.isFinite(input.turns) ? Math.max(0, Math.trunc(input.turns)) : 0,
    // Retry/settlement metadata (`src/orchestrator/scheduler.js`): an attempt is
    // always at least one, and the older records that never stored these fields
    // gain their neutral defaults instead of failing the load.
    attempt: Number.isFinite(input.attempt) && input.attempt >= 1
      ? Math.min(Math.trunc(input.attempt), 1_000_000) : 1,
    abandoned: input.abandoned === true,
    parentWorker: typeof input.parentWorker === 'string' && input.parentWorker.length > 0
      ? input.parentWorker.slice(0, 80) : null,
    resultRevision: Number.isFinite(input.resultRevision) && input.resultRevision >= 0
      ? Math.trunc(input.resultRevision) : 0,
    timedOut: input.timedOut === true,
    nudged: input.nudged === true,
    ...(Number.isSafeInteger(input.failovers) && input.failovers > 0 ? { failovers: Math.min(input.failovers, WORKER_MAX_ATTEMPTS - 1) } : {}),
    ...(input.failoverPending === true ? { failoverPending: true } : {}),
    ...(typeof input.failover === 'string' && input.failover ? { failover: input.failover.slice(0, 1_024) } : {}),
    ...(Number.isSafeInteger(input.childReviewTurns) && input.childReviewTurns > 0 ? { childReviewTurns: input.childReviewTurns } : {}),
    ...Object.fromEntries(['childReviewPending', 'childReviewDone'].flatMap((key) => Array.isArray(input[key])
      ? [[key, input[key].filter((id) => typeof id === 'string').slice(-8)]] : [])),
    transcript: normalizeTranscript(input.transcript),
    liveOutput: typeof input.liveOutput === 'string' ? input.liveOutput.slice(0, 12_000) : '',
    liveTools: normalizeWorkerLiveTools(input.liveTools,
      !recover && status === 'running' && typeof input.runId === 'string' && input.runId.length > 0),
    lastOutput: typeof input.lastOutput === 'string' ? input.lastOutput.slice(0, 20_000) : '',
    error: typeof input.error === 'string' ? input.error.slice(0, 2_000) : null,
    runId: typeof input.runId === 'string' ? input.runId.slice(0, 80) : null,
    approval: WORKER_APPROVALS.includes(input.approval) ? input.approval : 'ask',
    ...(Array.isArray(input.files) ? { files: input.files.filter((file) => typeof file === 'string') } : {}),
    ...(Array.isArray(input.dependsOn)
      ? { dependsOn: input.dependsOn.filter((id) => typeof id === 'string' && id.length > 0).slice(0, 20) }
      : {}),
    ...(queueReason ? { queueReason } : {}),
    ...(input.readOnly === true ? { readOnly: true } : {}),
    taskId: typeof input.taskId === 'string' ? input.taskId.slice(0, 200) : null,
    // A worker may run with an MCP config (sub-worker tools). Only the file
    // path and the tool allowlist persist: the config itself is materialized
    // next to the state file by src/workers.js and never carries env/secrets.
    // A record without one stays byte-identical (no key at all).
    ...(mcp ? { mcp } : {}),
    checkpoint: isPlainObject(input.checkpoint) ? {
      summary: String(input.checkpoint.summary ?? '').slice(0, 4_000),
      next: String(input.checkpoint.next ?? '').slice(0, 2_000),
      blocker: String(input.checkpoint.blocker ?? '').slice(0, 1_000),
      at: Number.isFinite(input.checkpoint.at) ? input.checkpoint.at : now,
      // The idempotency key survives a reload so a retried checkpoint can be
      // recognized after a restart; absent keys keep the old record shape.
      ...(typeof input.checkpoint.key === 'string' && input.checkpoint.key.length > 0
        ? { key: input.checkpoint.key.slice(0, 80) }
        : {}),
    } : null,
    createdAt: Number.isFinite(input.createdAt) ? input.createdAt : now,
    updatedAt: Number.isFinite(input.updatedAt) ? input.updatedAt : now,
  };
}

const WORKER_APPROVALS = ['ask', 'auto', 'review', 'plan', 'full'];

function normalizeWorkers(input, now = Date.now()) {
  if (!Array.isArray(input)) return [];
  return input.slice(0, 60).map((worker) => normalizeWorkerRecord(worker, now, true)).filter(Boolean);
}

function normalizeArchitectRuns(input, now = Date.now()) {
  if (!Array.isArray(input)) return [];
  return input.slice(0, 20).map((run) => {
    if (!run || typeof run !== 'object' || typeof run.id !== 'string') return null;
    return {
      id: run.id.slice(0, 80),
      goal: typeof run.goal === 'string' ? run.goal.slice(0, MAX_PROMPT_CHARS) : '',
      status: ['running', 'done', 'failed'].includes(run.status) ? run.status : 'done',
      output: typeof run.output === 'string' ? run.output.slice(0, 30_000) : '',
      error: typeof run.error === 'string' ? run.error.slice(0, 2_000) : null,
      sessionId: typeof run.sessionId === 'string' ? run.sessionId.slice(0, 300) : null,
      cwd: typeof run.cwd === 'string' && path.isAbsolute(run.cwd) ? run.cwd : null,
      profileId: typeof run.profileId === 'string' ? run.profileId.slice(0, 64) : null,
      slotModel: typeof run.slotModel === 'string' ? run.slotModel.slice(0, 200) : null,
      selectedProviderId: typeof run.selectedProviderId === 'string' ? run.selectedProviderId.slice(0, 80) : null,
      model: typeof run.model === 'string' ? run.model.slice(0, 200) : 'default',
      // What led the run and why it stopped: the panel offers 继续 for a paused
      // or silent run, and names the CLI, model and effort that ran.
      agent: typeof run.agent === 'string' ? run.agent.slice(0, 80) : null,
      effort: typeof run.effort === 'string' ? run.effort.slice(0, 64) : null,
      providerId: typeof run.providerId === 'string' ? run.providerId.slice(0, 80) : null,
      paused: run.paused === true,
      pauseReason: typeof run.pauseReason === 'string' ? run.pauseReason.slice(0, 500) : null,
      silent: run.silent === true,
      toolCalls: Array.isArray(run.toolCalls) ? run.toolCalls.slice(-100).map((call) => ({
        tool: typeof call?.tool === 'string' ? call.tool.slice(0, 80) : '',
        args: typeof call?.args === 'string' ? call.args.slice(0, 1_000) : '',
        ok: call?.ok !== false,
        durationMs: Number.isFinite(call?.durationMs) ? call.durationMs : 0,
        at: Number.isFinite(call?.at) ? call.at : now,
        result: typeof call?.result === 'string' ? call.result.slice(0, 2_000) : '',
      })) : [],
      startedAt: Number.isFinite(run.startedAt) ? run.startedAt : now,
      endedAt: Number.isFinite(run.endedAt) ? run.endedAt : null,
      durationMs: Number.isFinite(run.durationMs) ? run.durationMs : null,
    };
  }).filter(Boolean);
}

function atomicWrite(file, json) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, json, 'utf8');
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* preserve the write failure */ }
    throw error;
  }
}

/* ------------------------------- team switch and named agent teams */

// The readers live in `src/team.js` (the router needs them without the store); they are re-exported here.
export { teamEnabledOf, activeProfileOf, teamOf, namedTeamOf, ownModelOf, rosterNames, staffNamedTeam,
  resolveTeamScope, assertTeamRosterEnabled } from './team.js';

// The team-snapshot shape and cap live in `src/team-state.js`; the store owns
// the section, so its readers can import both from here.
export { MAX_TEAMS, TEAM_SECTION, normalizeTeam, normalizeTeams } from './team-state.js';

/**
 * `profiles.rs:190-196` `save_profile`: two team profiles may not share a
 * name, case-insensitively. Held to named agent teams, which the model picker
 * tells apart by name (`team-mode.ts` `isTeam`); setups saved before they
 * existed are not re-validated.
 */
function assertTeamNamesUnique(profiles) {
  const names = new Set();
  for (const profile of profiles) {
    if (profile.rosterOnly !== true) continue;
    const key = profile.name.toLowerCase();
    if (names.has(key)) throw fail('A team profile with this name already exists.');
    names.add(key);
  }
}

export function createStore({ file = defaultStateFile(), now = () => Date.now() } = {}) {
  let state;
  let disposed = false;
  let revision = randomUUID();
  let committedJson;
  const revisionWaiters = new Set();

  /** Publish an in-memory view change without reading or writing the snapshot. */
  function invalidateRuntimeRevision() {
    if (disposed) return;
    revision = randomUUID();
    for (const finish of revisionWaiters) finish();
  }

  function persist(snapshot = state) {
    if (disposed) throw new Error('store is disposed');
    const json = JSON.stringify(snapshot, null, 2);
    atomicWrite(file, json);
    if (json !== committedJson) {
      committedJson = json;
      invalidateRuntimeRevision();
    }
  }

  function getRevision() {
    return revision;
  }

  async function waitForRevision(since, { signal } = {}) {
    signal?.throwIfAborted();
    if (disposed || since !== revision) return revision;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        revisionWaiters.delete(finish);
        signal?.removeEventListener('abort', abort);
      };
      const finish = () => {
        cleanup();
        resolve(revision);
      };
      const abort = () => {
        cleanup();
        reject(signal.reason);
      };
      const timer = setTimeout(finish, REVISION_WAIT_MS);
      revisionWaiters.add(finish);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  function read() {
    try {
      const raw = fs.readFileSync(file, 'utf8');
      return normalizeState(JSON.parse(raw), now());
    } catch (error) {
      if (error?.code === 'ENOENT') return defaultState(now());
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.copyFileSync(file, `${file}.bad-${now()}`);
      } catch { /* the original error is what matters */ }
      const wrapped = new Error(`agent-hub state at ${file} is unreadable: ${error.message}`);
      wrapped.cause = error;
      throw wrapped;
    }
  }

  try {
    state = read();
  } catch {
    state = defaultState(now());
  }
  committedJson = JSON.stringify(state, null, 2);

  function get() {
    return clone(state);
  }

  function activeProfile() {
    return state.profiles.find((profile) => profile.id === state.activeProfileId) ?? state.profiles[0];
  }

  function setDefaults(patch) {
    state.defaults = normalizeDefaults({ ...state.defaults, ...(patch ?? {}) }, state.providers);
    persist();
    return clone(state.defaults);
  }

  function getProviders() {
    return clone(state.providers);
  }

  function saveProviders(providers) {
    state.providers = normalizeProviders(providers);
    persist();
    return clone(state.providers);
  }

  function getRouting() {
    return clone(state.routing);
  }

  function saveRouting(routing) {
    state.routing = configureRouting(state.routing, routing ?? {});
    persist();
    return clone(state.routing);
  }

  /** `model_routing_exclusions` (`model_routing.rs:320-323`): the stored list, as a copy. */
  function getRoutingExclusions() {
    return clone(routingExclusionsOf(state));
  }

  /** `model_routing_set_exclusions` (`:325-333`): a list that breaks a rule is refused with the reference's message. */
  function saveRoutingExclusions(value = {}) {
    const source = value && typeof value === 'object' ? value : {};
    const next = modelRoutingSetExclusions(
      Array.isArray(source.providers) ? source.providers : [],
      Array.isArray(source.models) ? source.models : [],
      ROUTING_HARNESSES,
    );
    if (!next.ok) throw fail(next.error);
    state.routingExclusions = { providers: [...next.exclusions.providers], models: next.exclusions.models.map((entry) => ({ ...entry })) };
    persist();
    return clone(state.routingExclusions);
  }

  function getRoutingTiers() {
    return clone(routingTiersOf(state));
  }

  /** The model health registry (`model_health.rs` `Registry`) as it is stored; what cannot be read is the empty one. */
  function getModelHealth() {
    return clone(normalizeHealth(state.modelHealth));
  }

  function saveModelHealth(registry) {
    state.modelHealth = normalizeHealth(registry);
    persist();
    return clone(state.modelHealth);
  }

  /** `model_routing_set_tiers` (`model_routing.rs:213-221`). */
  function saveRoutingTiers(value = {}) {
    const next = modelRoutingSetTiers(value);
    if (!next.ok) throw fail(next.error);
    state.routingTiers = { ...next.tiers };
    persist();
    return clone(state.routingTiers);
  }

  function getAccounts() {
    return clone({
      accounts: state.accounts,
      active: state.activeAccounts,
      pools: state.accountPools,
    });
  }

  function upsertAccount(input) {
    const account = normalizeAccount(input, now());
    const index = state.accounts.findIndex((item) => item.id === account.id);
    if (index >= 0) {
      state.accounts[index] = { ...state.accounts[index], ...account };
    } else {
      if (state.accounts.length >= 30) throw fail('at most 30 accounts');
      state.accounts.push(account);
    }
    persist();
    return clone(state.accounts[index >= 0 ? index : state.accounts.length - 1]);
  }

  function updateAccount(id, patch) {
    const index = state.accounts.findIndex((item) => item.id === id);
    if (index < 0) return null;
    state.accounts[index] = normalizeAccount({ ...state.accounts[index], ...(patch ?? {}), id }, now());
    persist();
    return clone(state.accounts[index]);
  }

  function removeAccount(id) {
    const before = state.accounts.length;
    state.accounts = state.accounts.filter((account) => account.id !== id);
    if (state.accounts.length === before) return false;
    for (const provider of ['codex', 'claude']) {
      if (state.activeAccounts[provider] === id) state.activeAccounts[provider] = null;
    }
    persist();
    return true;
  }

  function setActiveAccount(provider, id) {
    if (provider !== 'codex' && provider !== 'claude') throw fail('account provider must be codex or claude');
    if (id !== null && id !== undefined && !state.accounts.some((account) => account.id === id)) {
      // `native-*` is synthesized, not stored; null means the native setup.
      if (!String(id).startsWith('native-')) throw fail('unknown account');
      id = null;
    }
    state.activeAccounts = { ...state.activeAccounts, [provider]: id ?? null };
    persist();
    return clone(state.activeAccounts);
  }

  function setAccountPool(provider, enabled) {
    if (provider !== 'codex' && provider !== 'claude') throw fail('account provider must be codex or claude');
    state.accountPools = { ...state.accountPools, [provider]: Boolean(enabled) };
    persist();
    return clone(state.accountPools);
  }

  function recordAccountUsage(id, usage, at = now()) {
    const index = state.accounts.findIndex((account) => account.id === id);
    if (index < 0) return null;
    const previous = normalizeUsage(state.accounts[index].usage);
    const next = normalizeUsage(usage);
    state.accounts[index] = {
      ...state.accounts[index],
      usage: {
        inputTokens: previous.inputTokens + next.inputTokens,
        outputTokens: previous.outputTokens + next.outputTokens,
        cacheReadTokens: previous.cacheReadTokens + next.cacheReadTokens,
        cacheWriteTokens: previous.cacheWriteTokens + next.cacheWriteTokens,
        costUsd: previous.costUsd + next.costUsd,
        runs: previous.runs + 1,
        updatedAt: at,
      },
      updatedAt: now(),
    };
    persist();
    return clone(state.accounts[index]);
  }

  function markAccountLimited(id, until, reason, at = now()) {
    const index = state.accounts.findIndex((account) => account.id === id);
    if (index < 0) return null;
    state.accounts[index] = {
      ...state.accounts[index],
      limitedUntil: Number.isFinite(until) ? until : at + 60 * 60_000,
      limitReason: typeof reason === 'string' ? reason.slice(0, 500) : '',
      updatedAt: now(),
    };
    persist();
    return clone(state.accounts[index]);
  }

  function touchAccount(id, at = now()) {
    const index = state.accounts.findIndex((account) => account.id === id);
    if (index < 0) return null;
    state.accounts[index] = {
      ...state.accounts[index],
      lastUsedAt: at,
      uses: (state.accounts[index].uses ?? 0) + 1,
      updatedAt: now(),
    };
    persist();
    return clone(state.accounts[index]);
  }

  function getWorker(id) {
    return clone(state.workers.find((worker) => worker.id === id) ?? null);
  }

  function appendWorker(rows, worker, protectedIds) {
    if (rows.length >= 60) {
      const settled = rows.findIndex((item) => !['queued', 'running', 'parked'].includes(item.status)
        && !protectedIds?.has(item.id));
      if (settled < 0) throw fail('Too many active or queued workers.');
      rows.splice(settled, 1);
    }
    rows.push(worker);
  }

  function upsertWorker(input) {
    const worker = normalizeWorkerRecord(input, now());
    if (!worker) throw fail('invalid worker');
    const rows = [...state.workers];
    const index = rows.findIndex((item) => item.id === worker.id);
    if (index >= 0) rows[index] = worker;
    else appendWorker(rows, worker);
    const next = { ...state, workers: rows };
    persist(next);
    state = next;
    return clone(worker);
  }

  function insertQueuedWorkers(inputs) {
    if (inputs.length === 0) return [];
    const added = [];
    const rows = [...state.workers];
    const ids = new Set(rows.map(({ id }) => id));
    const protectedIds = new Set();
    for (const input of inputs) {
      const worker = normalizeWorkerRecord(input, now());
      if (!worker || worker.status !== 'queued') throw fail('invalid queued worker');
      if (ids.has(worker.id)) throw fail(`worker ${JSON.stringify(worker.id)} already exists`);
      ids.add(worker.id);
      added.push(worker);
      for (const id of worker.dependsOn ?? []) protectedIds.add(id);
    }
    for (const worker of added) appendWorker(rows, worker, protectedIds);
    const next = { ...state, workers: rows };
    const result = clone(added);
    persist(next);
    state = next;
    return result;
  }

  function updateWorker(id, patch) {
    const index = state.workers.findIndex((worker) => worker.id === id);
    if (index < 0) return null;
    const next = normalizeWorkerRecord({ ...state.workers[index], ...(patch ?? {}), id }, now());
    if (!next) return null;
    state.workers[index] = next;
    persist();
    return clone(next);
  }

  function settledWorkersForLead(sessionId) {
    const settled = [];
    for (const worker of state.workers) {
      if (worker.leadSessionId !== sessionId) continue;
      const status = { idle: 'completed', failed: 'failed', cancelled: 'stopped' }[worker.status];
      if (status) settled.push({ sessionId: worker.id, workerId: worker.id, name: worker.name, status });
    }
    return settled;
  }

  function listWorkers(limit = 30) {
    const count = Math.max(1, Math.min(Number(limit) || 30, 60));
    return clone(state.workers.slice(-count).reverse());
  }

  /** List a lead session's workers before applying the page limit. */
  function listWorkersForLead(sessionId, limit = 60) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return [];
    const count = Math.max(1, Math.min(Number(limit) || 60, 60));
    return clone(state.workers.filter((worker) => worker.leadSessionId === sessionId).slice(-count).reverse());
  }

  function removeWorker(id) {
    const before = state.workers.length;
    state.workers = state.workers.filter((worker) => worker.id !== id);
    if (state.workers.length === before) return false;
    persist();
    return true;
  }

  function recordArchitectRun(run) {
    const entry = {
      id: typeof run?.id === 'string' ? run.id : `architect-${randomUUID().slice(0, 10)}`,
      goal: typeof run?.goal === 'string' ? run.goal.trim().slice(0, MAX_PROMPT_CHARS) : '',
      status: run?.ok ? 'done' : 'failed',
      output: typeof run?.output === 'string' ? run.output.slice(0, 30_000) : '',
      error: typeof run?.error === 'string' ? run.error.slice(0, 2_000) : null,
      sessionId: typeof run?.sessionId === 'string' ? run.sessionId : null,
      cwd: run?.cwd,
      profileId: run?.profileId,
      slotModel: run?.slotModel,
      selectedProviderId: run?.selectedProviderId,
      model: typeof run?.model === 'string' ? run.model : 'default',
      agent: typeof run?.agent === 'string' ? run.agent : null,
      effort: typeof run?.effort === 'string' ? run.effort : null,
      providerId: typeof run?.providerId === 'string' ? run.providerId : null,
      paused: run?.paused === true,
      pauseReason: typeof run?.pauseReason === 'string' ? run.pauseReason : null,
      silent: run?.silent === true,
      toolCalls: Array.isArray(run?.toolCalls) ? run.toolCalls : [],
      startedAt: Number.isFinite(run?.startedAt) ? run.startedAt : now(),
      endedAt: now(),
      durationMs: Number.isFinite(run?.durationMs) ? run.durationMs : null,
    };
    const normalized = normalizeArchitectRuns([entry], now())[0];
    state.architectRuns = [normalized, ...state.architectRuns].slice(0, 20);
    persist();
    return clone(normalized);
  }

  function listArchitectRuns(limit = 10) {
    return clone(state.architectRuns.slice(0, Math.max(1, Math.min(Number(limit) || 10, 20))));
  }

  /**
   * Save the setups and say which one is in use, as `remember` does
   * (profiles.rs:248-275): applying a saved setup turns the team on, and
   * `teamEnabled: false` turns it off and leaves every setup alone.
   *
   * A client that still sends "Use a single agent" as the setup it applies with
   * an emptied roster loses nothing: the reference's button sends no setup
   * (architect.ts `save(true)` -> `architect_configure { config: null }`), so
   * the team turns off and the saved setup is kept (profiles.rs:271-273,
   * "Saved profiles are kept."). An explicit `teamEnabled` always wins.
   */
  function saveProfiles(profiles, activeProfileId, teamEnabled) {
    if (teamEnabled !== undefined && typeof teamEnabled !== 'boolean') throw fail('teamEnabled must be a boolean');
    if (!Array.isArray(profiles) || profiles.length === 0) throw fail('at least one team profile is required');
    if (profiles.length > MAX_PROFILES) throw fail(`at most ${MAX_PROFILES} team profiles`);
    // The setup the request applies, read before validation: a named team may
    // not be saved with no model (architect.rs:420-422), and the button sends
    // no setup to validate.
    const requested = typeof activeProfileId === 'string' && profiles.some((profile) => profile?.id === activeProfileId)
      ? activeProfileId
      : profiles[0]?.id;
    const stored = state.profiles.find((profile) => profile.id === requested);
    const incoming = profiles.find((profile) => profile?.id === requested);
    const dropped = stored !== undefined && stored.workers.length > 0 && incoming !== undefined
      && (!Array.isArray(incoming.workers) || incoming.workers.length === 0);
    const emptied = dropped && Array.isArray(incoming.workers);
    const off = typeof teamEnabled === 'boolean' ? !teamEnabled : emptied;
    const keep = dropped && (off || !emptied);
    const source = keep
      ? profiles.map((profile) => {
        if (profile?.id !== requested) return profile;
        // The button saves nothing of the form; a request that only leaves the
        // roster out gets the saved one filled in.
        return emptied ? clone(stored) : { ...profile, workers: clone(stored.workers) };
      })
      : profiles;
    const normalized = source.map((profile) => normalizeProfile(profile, now(), state.providers));
    const ids = new Set(normalized.map((profile) => profile.id));
    if (ids.size !== normalized.length) throw fail('team profile ids must be unique');
    assertTeamNamesUnique(normalized);
    const active = typeof activeProfileId === 'string' && ids.has(activeProfileId)
      ? activeProfileId
      : normalized[0].id;
    state.profiles = normalized;
    state.activeProfileId = active;
    state.teamEnabled = !off;
    persist();
    return clone(state);
  }

  function upsertProfile(profile) {
    const normalized = normalizeProfile(profile, now(), state.providers);
    const index = state.profiles.findIndex((item) => item.id === normalized.id);
    if (index >= 0) state.profiles[index] = normalized;
    else {
      if (state.profiles.length >= MAX_PROFILES) throw fail(`at most ${MAX_PROFILES} team profiles`);
      state.profiles.push(normalized);
    }
    state.activeProfileId = normalized.id;
    // Applying a setup turns the team on (`remember`, profiles.rs:268-270).
    state.teamEnabled = true;
    persist();
    return clone(normalized);
  }

  function activateProfile(id) {
    if (!state.profiles.some((profile) => profile.id === id)) throw fail('unknown team profile');
    state.activeProfileId = id;
    state.teamEnabled = true;
    persist();
    return clone(activeProfile());
  }

  function deleteProfile(id) {
    if (state.profiles.length <= 1) throw fail('the last team profile cannot be deleted');
    const index = state.profiles.findIndex((profile) => profile.id === id);
    if (index < 0) throw fail('unknown team profile');
    state.profiles.splice(index, 1);
    if (state.activeProfileId === id) state.activeProfileId = state.profiles[0].id;
    persist();
    return clone(state);
  }

  function recordRun(run) {
    const entry = {
      id: typeof run.id === 'string' ? run.id : `run-${randomUUID().slice(0, 12)}`,
      agent: typeof run.agent === 'string' ? run.agent : null,
      model: typeof run.model === 'string' ? run.model : null,
      promptPreview: typeof run.promptPreview === 'string' ? run.promptPreview.slice(0, 240) : '',
      status: typeof run.status === 'string' ? run.status : 'running',
      startedAt: Number.isFinite(run.startedAt) ? run.startedAt : now(),
      endedAt: Number.isFinite(run.endedAt) ? run.endedAt : null,
      durationMs: Number.isFinite(run.durationMs) ? run.durationMs : null,
      exitCode: Number.isFinite(run.exitCode) ? run.exitCode : null,
      outputPreview: typeof run.outputPreview === 'string' ? run.outputPreview.slice(0, 2_000) : '',
      error: typeof run.error === 'string' ? run.error.slice(0, 2_000) : null,
      sessionId: typeof run.sessionId === 'string' ? run.sessionId : null,
      workerId: typeof run.workerId === 'string' ? run.workerId : null,
      accountId: typeof run.accountId === 'string' ? run.accountId : null,
      usage: normalizeUsage(run.usage),
    };
    state.runs = [entry, ...state.runs.filter((item) => item.id !== entry.id)].slice(0, MAX_RUNS);
    persist();
    return clone(entry);
  }

  function updateRun(id, patch) {
    const index = state.runs.findIndex((run) => run.id === id);
    if (index < 0) return null;
    const next = { ...state.runs[index], ...patch, id };
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'usage')) next.usage = normalizeUsage(patch.usage);
    state.runs[index] = next;
    persist();
    return clone(next);
  }

  function listRuns(limit = 20) {
    const count = Math.max(0, Math.min(Number(limit) || 20, MAX_RUNS));
    return clone(state.runs.slice(0, count));
  }

  function clearRuns() {
    state.runs = [];
    persist();
  }

  function getSection(name) {
    // The team snapshots are their own map section, outside the P5 manager
    // list; keeping `SECTION_NAMES` unchanged leaves older callers untouched.
    if (name !== TEAM_SECTION && !SECTION_NAMES.includes(name)) return undefined;
    const value = state[name];
    return value === undefined ? undefined : clone(value);
  }

  function setSection(name, value) {
    if (name !== TEAM_SECTION && !SECTION_NAMES.includes(name)) {
      throw fail(`unknown state section ${JSON.stringify(name)}; expected one of ${SECTION_NAMES.join(', ')}`);
    }
    const stored = value === undefined
      ? undefined
      : (name === TEAM_SECTION ? normalizeTeams(value, now()) : clone(value));
    const next = { ...state, [name]: stored };
    persist(next);
    state = next;
    return value === undefined ? undefined : clone(state[name]);
  }

  function stats() {
    const installed = new Set();
    for (const profile of state.profiles) {
      for (const worker of profile.workers) installed.add(worker.provider);
    }
    return {
      file,
      profiles: state.profiles.length,
      workers: state.profiles.reduce((count, profile) => count + profile.workers.length, 0),
      catalog: CATALOG.length,
      runnable: CATALOG.filter((entry) => entry.adapter).length,
      providers: state.providers.length,
      routingMode: state.routing.mode,
      accounts: state.accounts.length,
      workerSessions: state.workers.length,
      architectRuns: state.architectRuns.length,
      tasks: Array.isArray(state.tasks) ? state.tasks.length : 0,
      worktrees: Array.isArray(state.worktrees) ? state.worktrees.length : 0,
      pendingApprovals: Array.isArray(state.approvals)
        ? state.approvals.filter((approval) => approval?.status === 'pending').length
        : 0,
      teamNotes: Array.isArray(state.teamNotes) ? state.teamNotes.length : 0,
      teamMessages: Array.isArray(state.teamMessages) ? state.teamMessages.length : 0,
      teams: Object.keys(state.teams ?? {}).length,
      referencedAgents: [...installed],
    };
  }

  function dispose() {
    disposed = true;
    for (const finish of revisionWaiters) finish();
  }

  return {
    file,
    get,
    getRevision,
    waitForRevision,
    invalidateRuntimeRevision,
    activeProfile,
    setDefaults,
    getProviders,
    saveProviders,
    getRouting,
    saveRouting,
    getRoutingExclusions,
    saveRoutingExclusions,
    getRoutingTiers,
    saveRoutingTiers,
    getModelHealth,
    saveModelHealth,
    getAccounts,
    upsertAccount,
    updateAccount,
    removeAccount,
    setActiveAccount,
    setAccountPool,
    touchAccount,
    recordAccountUsage,
    markAccountLimited,
    getWorker,
    upsertWorker,
    insertQueuedWorkers,
    updateWorker,
    listWorkers,
    listWorkersForLead,
    settledWorkersForLead,
    removeWorker,
    recordArchitectRun,
    listArchitectRuns,
    saveProfiles,
    upsertProfile,
    activateProfile,
    deleteProfile,
    recordRun,
    updateRun,
    listRuns,
    clearRuns,
    getSection,
    setSection,
    stats,
    dispose,
  };
}
