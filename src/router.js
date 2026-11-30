/**
 * Panda Router for the hub, as `architect/routing.rs` runs it for a team: the
 * keyword heuristic of `keyword-router.js` over the models `auto` may pick,
 * weighed with the user's tiers and past the models switched off for teams
 * (`model-tiers.js`). The reference's ONNX profiler is not shipped here, so
 * every route says `profiler: "heuristic"`, as the reference does wherever its
 * profiler cannot run.
 *
 * The same function powers `model: "auto"` in the run tools, the lead's
 * `route_models` preview and the Settings preview (`POST /route`).
 *
 * A pool entry is the reference's `{ provider, model, name }`: `provider` is a
 * harness id and `name` is "model name · harness name"
 * (`team-catalog.ts::buildTeamCatalog`), which is the name `resolve_card`
 * reads a `default` entry by.
 *
 * The settings live in `state.routing` in the reference's own shape
 * (`{ enabled, mode, minP, version }`), the switched-off models in
 * `state.routingExclusions` and the ranks in `state.routingTiers`. The hub
 * used to store `mode: cheap | balanced | best` and `minSuccess`; those read
 * as `cheapest`, `quality` and `minP` now.
 */
import { CATALOG, getAgent, normalizeAgentId } from './catalog.js';
import { createHeuristicRouter, resolveCard } from './keyword-router.js';
import * as routing from './model-tiers.js';
import * as modelHealth from './model-health.js';
import { activeProfileOf, assertTeamRosterEnabled, namedTeamOf, resolveTeamScope } from './team.js';
import { selectProvider } from './providers.js';
import { GLM_KEY_ENV, MIMO_ENDPOINTS, MIMO_KEY_ENV } from './claude-family.js';
import { claudePlanModels } from './model-discovery.js';
import { attachRouteDiagnostic, namedTeamRouteDiagnostic } from './route-diagnostics.js';

/** `panda_router.rs::Mode` (`:58-68`), as the Settings page spells the values. */
export const ROUTING_MODES = routing.MODES;
/** `Settings::default` (`model_routing.rs:46-52`), in the shape the hub stores. */
export const ROUTING_DEFAULTS = Object.freeze(routing.defaultSettings());
/** `model_routing.rs::OFF`, naming the hub's own Settings page. */
export const ROUTING_OFF = 'Model routing is off (Settings → 智能体 → 模型路由).';
/** The modes the hub stored before this port, as they read now. */
const LEGACY_MODES = Object.freeze({ cheap: 'cheapest', best: 'quality' });
/** `architect/routing.rs::MAX_TASK_TEXT`: what the profiler reads of a task; longer text is cut for it, never refused. */
const MAX_TASK_TEXT = 8192;
/** `model_routing.rs::MAX_TEXT`: the Settings preview's bound on a task. */
const MAX_ROUTE_TEXT = 64 * 1024;
/** `team-catalog.ts`: how many models a catalog and a roster hold, and per harness. */
const CATALOG_MAX = 1000;
const ROSTER_MAX = 24;
const ROSTER_PER_HARNESS = 6;
/** `team-catalog.ts`: a display name is cut to this many bytes. */
const NAME_BYTES = 80;

/** The harnesses routing accepts: `architect::HARNESSES`, and ZCode, which the hub runs too. */
export const ROUTING_HARNESSES = Object.freeze([...routing.HARNESSES, 'zcode']);

/** The reference's commands the hub's store and routes call, with the hub's harness list where it applies. */
export const modelRoutingSetExclusions = (providers, models) => routing.modelRoutingSetExclusions(providers, models, ROUTING_HARNESSES);
export const modelRoutingSetTiers = (tiers) => routing.modelRoutingSetTiers(tiers);
export const modelRoutingTiers = (tiers) => routing.modelRoutingTiers(tiers);
export const modelRoutingExclusions = (exclusions) => routing.modelRoutingExclusions(exclusions);
export const modelRoutingConfigure = (patch) => routing.modelRoutingConfigure(patch);
export const validatePool = (pool) => routing.validatePool(pool, ROUTING_HARNESSES);
/** `model_routing_tier_models` (`model_routing.rs:281-291`): the rankable models of a pool, the hub's cards resolving them. */
export const modelRoutingTierModels = (pool, options = {}) => routing.modelRoutingTierModels(pool, { resolveCard, harnesses: ROUTING_HARNESSES, ...options });
/** `tier_models` (`model_routing.rs:239-261`): one rankable model per tier key, in pool order. */
export const tierModelsOf = (pool) => routing.tierModels(pool, resolveCard);

/** Route-specific form of the existing roster guard, with safe typed evidence. */
export function assertRouteTeamRosterEnabled(scope, detection = {}) {
  try {
    assertTeamRosterEnabled(scope);
  } catch (error) {
    if (!scope?.team) throw error;
    throw attachRouteDiagnostic(error, namedTeamRouteDiagnostic({
      state: scope.state,
      team: scope.team,
      detection,
    }));
  }
}

const router = createHeuristicRouter();

/** A mode as asked: the reference's `balanced`, `cheapest`, `quality` exactly as serde reads them, or the hub's old `cheap` / `best`; else null. */
function modeOf(value) {
  if (typeof value !== 'string') return null;
  return routing.MODES.includes(value) ? value : LEGACY_MODES[value] ?? null;
}

/**
 * `model_routing_configure` (`model_routing.rs:798-817`) with a patch over
 * saved settings. Each field is applied on its own, so one bad value (an
 * unknown mode, a minimum that is not a number) never resets the others; the
 * result is always a complete Settings and nothing here throws.
 */
export function configureRouting(settings, patch = {}) {
  const source = patch && typeof patch === 'object' ? patch : {};
  const minimum = source.minP ?? source.minSuccess;
  const fields = [
    ['enabled', typeof source.enabled === 'boolean' ? source.enabled : undefined],
    ['mode', modeOf(source.mode) ?? undefined],
    ['minP', typeof minimum === 'number' || (typeof minimum === 'string' && minimum.trim() !== '') ? Number(minimum) : undefined],
  ];
  let current = routing.readSettings(settings);
  const whole = routing.modelRoutingConfigure({ settings: current, enabled: fields[0][1], mode: fields[1][1], minP: fields[2][1] });
  if (whole.ok) return whole.settings;
  for (const [name, value] of fields) {
    if (value === undefined) continue;
    const one = routing.modelRoutingConfigure({ settings: current, [name]: value });
    if (one.ok) current = one.settings;
  }
  return current;
}

/** The hub's routing settings, whatever shape they were saved in. */
export function normalizeRouting(input = {}) {
  return configureRouting(ROUTING_DEFAULTS, input);
}

export function routingSettings(state) {
  return normalizeRouting(state?.routing ?? {});
}

export function routingExclusionsOf(state) {
  return routing.readExclusions(state?.routingExclusions, ROUTING_HARNESSES);
}

export function routingTiersOf(state) {
  return routing.readTiers(state?.routingTiers);
}

/**
 * `Runtime::status` (`model_routing.rs:436-454`) for the Settings page. With no
 * ONNX profiler the reference is "unavailable" and says why; the reason names
 * the reference's product, so it names the hub here.
 */
export function routingStatus(state) {
  const status = routing.routingStatus(routingSettings(state));
  if (!status.ok) return { enabled: true, mode: 'balanced', minP: 0.5, profiler: 'unavailable', error: null };
  return { ...status.status, error: 'This build of DSH Agent Hub has no ONNX profiler; routing uses the keyword heuristic.' };
}

/** A harness's name as `providers::PROVIDERS` spells it (the suffix `display_name` strips); ZCode is the hub's own. */
export function harnessName(id) {
  return routing.PROVIDERS.find(([provider]) => provider === id)?.[1]
    ?? CATALOG.find((agent) => agent.id === id)?.name
    ?? String(id);
}

/** `team-catalog.ts::clipBytes`: cut by UTF-8 bytes, as the native validation counts them. */
export function clipBytes(value, max) {
  const encoder = new TextEncoder();
  let out = '';
  for (const char of String(value)) {
    if (encoder.encode(out + char).length > max) break;
    out += char;
  }
  return out;
}

const DEFAULT_NAME = 'Default';

/** A model's name as the hub discovered it; the built-in list has none, so an id names itself. */
function modelNameOf(state, harness, model) {
  const rows = state?.modelCatalog?.agents?.[harness]?.models;
  const found = Array.isArray(rows) ? rows.find((row) => row?.id === model) : null;
  if (typeof found?.name === 'string' && found.name.trim() !== '') return found.name.trim();
  return model === 'default' ? DEFAULT_NAME : String(model);
}

/** A pool entry's name: the model's name, a middle dot, the harness's name. */
function poolNameOf(state, harness, model) {
  return clipBytes(`${modelNameOf(state, harness, model)} · ${harnessName(harness)}`, NAME_BYTES);
}

/**
 * `team-catalog.ts::buildTeamCatalog`: every model of every harness, deduped
 * by harness and model, ordered round-robin across harnesses so the cap never
 * drops a harness. `roster` is the short list a lead sees: the first models of
 * each harness, with the same entries as the catalog. Each entry is a pool
 * entry with the profile `id` the reference gives it.
 */
export function buildTeamCatalog(harnesses) {
  const lists = (Array.isArray(harnesses) ? harnesses : []).map((harness) => ({
    id: harness.id,
    name: harnessName(harness.id),
    models: (Array.isArray(harness.models) ? harness.models : []).filter((model) => typeof model?.id === 'string' && model.id.length > 0),
  }));
  const seen = new Set();
  for (const harness of lists) {
    harness.models = harness.models.filter((model) => {
      const key = `${harness.id}\u0000${model.id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  const taken = new Set();
  const byKey = new Map();
  const catalog = [];
  for (let position = 0; catalog.length < CATALOG_MAX && lists.some((harness) => position < harness.models.length); position += 1) {
    for (const harness of lists) {
      const model = harness.models[position];
      if (!model || catalog.length >= CATALOG_MAX) continue;
      const shown = typeof model.name === 'string' && model.name.trim() !== '' ? model.name.trim() : model.id;
      const base = `${harness.id}-${model.id}`.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/-+$/, '').slice(0, 72) || harness.id;
      let id = base;
      for (let n = 2; taken.has(id); n += 1) id = `${base.slice(0, 72 - String(n).length - 1)}-${n}`;
      taken.add(id);
      const entry = { provider: harness.id, model: model.id, name: clipBytes(`${shown} · ${harness.name}`, NAME_BYTES), id };
      byKey.set(`${harness.id}\u0000${model.id}`, entry);
      catalog.push(entry);
    }
  }
  const roster = [];
  for (const harness of lists) {
    for (const model of harness.models.slice(0, ROSTER_PER_HARNESS)) {
      const entry = byKey.get(`${harness.id}\u0000${model.id}`);
      if (entry && roster.length < ROSTER_MAX) roster.push(entry);
    }
  }
  return { roster, catalog };
}

/**
 * `team-catalog.ts::installedCatalog`: the harnesses this machine has, each
 * with its discovered models (the built-in list where none were discovered).
 * Only a harness the hub can run is listed, and one that needs a key of its
 * own only while the hub holds that key.
 */
export function installedCatalog({ state, detection = {}, secrets = null } = {}) {
  const list = [];
  for (const agent of CATALOG) {
    if (!agent.adapter) continue;
    const found = detection[agent.aliasOf ?? agent.id];
    if (!found?.installed) continue;
    if (agent.aliasOf) {
      const provider = selectProvider(state, agent.aliasOf, agent.id);
      const keyEnv = agent.id === 'glm' ? GLM_KEY_ENV : MIMO_KEY_ENV;
      if (!provider || !['env', 'saved'].includes(secrets?.source?.(keyEnv))) continue;
      if (agent.id === 'mimo' && !MIMO_ENDPOINTS.some(([, url]) => provider.baseUrl === url)) continue;
    }
    if (agent.keyEnv && !(typeof secrets?.source === 'function' && secrets.source(agent.keyEnv) !== 'none')) continue;
    const rows = state?.modelCatalog?.agents?.[agent.id]?.models;
    const source = Array.isArray(rows) && rows.length > 0
      ? rows
      : agent.aliasOf
        ? claudePlanModels(agent.id)
        : (agent.models ?? [DEFAULT_NAME.toLowerCase()]).map((id) => ({ id, name: modelNameOf(state, agent.id, id) }));
    const models = source
      .filter((row) => typeof row?.id === 'string' && row.id.length > 0)
      .map((row) => ({
        id: row.id, name: (typeof row.name === 'string' && row.name.trim()) || modelNameOf(state, agent.id, row.id),
      }));
    list.push({ id: agent.id, name: harnessName(agent.id), models });
  }
  return list;
}

/**
 * What the detector says of every harness the hub can run, as the router reads
 * it: `{ harness: { installed, … } }`. The detector's cached answer is used
 * as it is; a detector without `get` leaves the list empty.
 */
export function detectionOf(detector) {
  const map = {};
  for (const agent of CATALOG) {
    if (!agent.adapter) continue;
    let found = null;
    try {
      found = typeof detector?.get === 'function' ? detector.get(agent.id) : null;
    } catch {
      found = null;
    }
    if (found) map[agent.id] = found;
  }
  return map;
}

const ROUTE_DETECTION_FLIGHTS = new WeakMap();

/** Normalize one installation snapshot for routing, respecting the executable launch uses. */
export function routeDetectionOf(snapshot = {}, executableOverride = null) {
  const source = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const byExecutable = new Map();
  for (const agent of CATALOG) {
    if (!agent.adapter) continue;
    const executable = agent.aliasOf ?? agent.id;
    if (byExecutable.has(executable)) continue;
    const cached = source[executable] && typeof source[executable] === 'object' ? source[executable] : null;
    let configured = null;
    try {
      const value = executableOverride?.(executable);
      if (typeof value === 'string' && value.trim().length > 0) configured = value.trim();
    } catch { /* an unreadable override is not evidence of an executable */ }
    byExecutable.set(executable, configured
      ? { ...(cached ?? {}), installed: true, path: configured, configuredExecutable: true }
      : cached);
  }

  const map = {};
  for (const agent of CATALOG) {
    if (!agent.adapter) continue;
    const found = byExecutable.get(agent.aliasOf ?? agent.id);
    if (found) map[agent.id] = { ...found };
  }
  return map;
}

/** Read route installation data from the cache without probing the machine. */
export function routeDetectionCached(detector, executableOverride = null) {
  return routeDetectionOf(detectionOf(detector), executableOverride);
}

/** Share a single in-flight snapshot across concurrent route requests. */
export async function routeDetectionSnapshot(detector, executableOverride = null) {
  if (!detector || typeof detector.snapshot !== 'function') {
    return routeDetectionCached(detector, executableOverride);
  }
  let flight = ROUTE_DETECTION_FLIGHTS.get(detector);
  if (!flight) {
    flight = Promise.resolve().then(() => detector.snapshot());
    ROUTE_DETECTION_FLIGHTS.set(detector, flight);
  }
  try {
    const snapshot = await flight;
    // Some host adapters return only the rows they refreshed. Merge the result
    // over the cache so a route sees both the fresh answer and still-valid rows.
    return routeDetectionOf({ ...detectionOf(detector), ...(snapshot ?? {}) }, executableOverride);
  } finally {
    if (ROUTE_DETECTION_FLIGHTS.get(detector) === flight) ROUTE_DETECTION_FLIGHTS.delete(detector);
  }
}

/** The applied setup's roster as pool entries, named as the catalog names their models. */
function rosterEntries(state, profile, detection, { requireInstalled = false } = {}) {
  return (Array.isArray(profile?.workers) ? profile.workers : [])
    .filter((worker) => worker?.enabled !== false && typeof worker?.provider === 'string'
      && typeof worker?.model === 'string' && worker.model.trim().length > 0
      && Boolean(getAgent(worker.provider)?.adapter))
    .filter((worker) => {
      const entry = getAgent(worker.provider);
      const executable = entry.aliasOf ?? entry.id;
      const install = detection?.[executable] ?? detection?.[entry.id];
      if (install?.installed === false || (requireInstalled && install?.installed !== true)) return false;
      return !worker.providerId || Boolean(selectProvider(state, entry.id, worker.providerId));
    })
    .map((worker) => ({
      provider: normalizeAgentId(worker.provider),
      model: worker.model.trim(),
      rosterProviderId: worker.providerId ?? null,
      name: state?.modelCatalog?.agents?.[worker.provider]?.models?.some?.((row) => row?.id === worker.model)
        ? poolNameOf(state, worker.provider, worker.model)
        : clipBytes(`${worker.name ?? worker.model} · ${harnessName(worker.provider)}`, NAME_BYTES),
    }));
}

function routeEntryKey(entry) {
  return JSON.stringify([entry.provider, entry.model, entry.name]);
}

/**
 * `routing.rs::pool` (`:44-47`): the models `auto` may pick. A named team's
 * own models, else every installed model, else the roster; without the models
 * the user switched off for teams (`allowed`, `model_routing.rs:308-314`).
 */
export function routingPool({ state, detection = {}, secrets = null, teamProfileId, includeRosterSelection = false } = {}) {
  const scope = resolveTeamScope(state, teamProfileId);
  state = scope.state;
  const named = scope.team ?? namedTeamOf(state);
  let source;
  if (named) {
    source = rosterEntries(state, named, detection, { requireInstalled: true });
  } else {
    const { catalog } = buildTeamCatalog(installedCatalog({ state, detection, secrets }));
    source = catalog.length > 0 ? catalog : rosterEntries(state, activeProfileOf(state));
  }
  const exclusions = routingExclusionsOf(state);
  const entries = source.filter((entry) => routing.allowed(exclusions, entry.provider, entry.model));
  const pool = routing.poolFrom(entries.map((entry) => [entry.provider, entry.model, entry.name]), resolveCard);
  if (!includeRosterSelection || !named) return pool;

  // `PoolEntry` intentionally knows only about CLI/model/name. Keep the exact
  // eligible roster row beside the route pool so dispatch can revalidate that
  // provider choice (including null for the harness default) instead of
  // selecting the first row with the same CLI/model later.
  const remaining = new Map();
  for (const candidate of entries) {
    const key = routeEntryKey(candidate);
    const queue = remaining.get(key) ?? [];
    queue.push(candidate);
    remaining.set(key, queue);
  }
  return pool.map((entry) => {
    const candidate = remaining.get(routeEntryKey(entry))?.shift();
    if (!candidate) return entry;
    return { ...entry, rosterProviderId: candidate.rosterProviderId };
  });
}

/**
 * `model_routing.rs::available` (`:316-318`): the pool past the models paused
 * after failures. What the Rank models page may show, as the reference's page
 * hides a paused model.
 */
export function availablePool(context) {
  return modelHealth.healthy(context?.state?.modelHealth, routingPool(context));
}

/** `routing.rs::rated` (`:50-52`): the rated models of the pool that are not paused after failures. */
export function ratedPool({ state, detection = {}, secrets = null, teamProfileId } = {}) {
  const pool = routingPool({ state, detection, secrets, teamProfileId });
  return routing.ratedCount(healthFilter(state)(pool), routingTiersOf(state), resolveCard);
}

/**
 * `routing.rs::by_default` (`:55-57`): whether an assignment that names no
 * model is routed like `auto`: routing is on and something in the pool is rated.
 */
export function routingByDefault(context) {
  return routingSettings(context?.state).enabled && ratedPool(context) > 0;
}

/**
 * `routing.rs::prompt_note` (`:65-76`): the routing part of the lead's team
 * rules, empty while routing is off or nothing is rated. Said in the hub's
 * tool terms: an assignment asks for the router with `model: "auto"` (the
 * reference's `profileId: "auto"`) and previews with `agent_hub_route_models`.
 */
export function routingNote({ state, detection = {}, secrets = null } = {}) {
  const settings = routingSettings(state);
  if (!settings.enabled) return '';
  const named = namedTeamOf(state);
  const rated = ratedPool({ state, detection, secrets });
  if (rated === 0) return '';
  const scope = named ? `this team's ${rated} rated models` : `${rated} rated models`;
  const start = settings.mode === 'quality' ? 'starting on the strongest fit' : 'starting on the cheapest model likely to pass';
  return ` Router first: use model "auto" or omit agent, model and provider_id so Panda Router picks from ${scope}, ${start}; agent_hub_route_models previews picks. Pick a model yourself only when the user names models or harnesses. Verify each result (tests, typecheck or review). When a routed worker errors, refuses or fails review, dispatch a replacement with replaces set to it and model "auto": a failed run drops that model and the router tries the same model on another harness first; a bad result escalates to a stronger model. At most 2 retries, then report the failure to the user. Only when routing has nothing left, use your own model.`;
}

/**
 * The models a run's failures pause (`model_health.rs::healthy`): the registry
 * is the hub state's `modelHealth`, and the clock is the wall clock's.
 */
function healthFilter(state) {
  return (pool) => modelHealth.healthy(state?.modelHealth, pool);
}

/** `model_health_list` (`model_health.rs:214-217`): the pauses the Settings page shows. */
export function unhealthyModels(state, now = Date.now()) {
  return modelHealth.modelHealthList(state?.modelHealth, now);
}

/** `route_request` (`routing.rs:341-343`): failed models need a known harness and a model ID under 200 bytes. */
function failedModels(failed, pool) {
  const list = Array.isArray(failed) ? failed : [];
  for (const entry of list) {
    if (typeof entry?.provider !== 'string') continue;
    const harness = getAgent(entry.provider);
    if (!harness) return { ok: false, error: `Unknown harness ${JSON.stringify(entry.provider)}.` };
    if (!harness.adapter) return { ok: false, error: `${harness.name} is detected only and has no verified headless adapter.` };
  }
  const normalized = list.map((entry) => entry && ({ ...entry, provider: normalizeAgentId(entry.provider) }));
  const bad = normalized.some((entry) => (
    !entry || typeof entry !== 'object' || !ROUTING_HARNESSES.includes(entry.provider)
    || typeof entry.model !== 'string' || entry.model.length === 0 || entry.model.length > 200 || entry.model.includes('\0')
  ));
  if (bad) return { ok: false, error: 'Failed models need a known harness and a model ID under 200 bytes.' };
  return {
    ok: true,
    models: normalized.map((entry) => {
      const known = pool.find((model) => model.provider === entry.provider && model.model === entry.model);
      return { provider: entry.provider, model: entry.model, name: known ? known.name : entry.model };
    }),
  };
}

/** `routing.rs::job` (`:160-164`): a task as the profiler reads it. */
export function routingJob(text, files, languages = [], failed = []) {
  const count = Array.isArray(files) ? files.length : Number(files) || 0;
  return {
    text: Array.from(String(text ?? '')).slice(0, MAX_TASK_TEXT).join(''),
    ctx: {
      filesInScope: count > 0 ? Math.min(count, 0xFFFFFFFF) : null,
      repoLanguages: Array.isArray(languages) ? languages.map(String) : [],
      requiresTools: true,
    },
    failed,
  };
}

/** One routed model as the hub's tools and pages show it. */
function routedOf(model, rosterSelections = new Map()) {
  const routed = {
    providerId: model.provider,
    agent: model.provider,
    agentName: harnessName(model.provider),
    model: model.model,
    name: model.name,
    label: model.name,
    installed: true,
    success: model.pSuccess,
    cost: model.estCostUsd,
    cardId: model.cardId,
    pSuccess: model.pSuccess,
    pSuccessLower: model.pSuccessLower,
    estCostUsd: model.estCostUsd,
    estLatencyMs: model.estLatencyMs,
    tier: model.tier ?? null,
    tierP: model.tierP ?? null,
  };
  const rosterEntry = rosterSelections.get(routeEntryKey(model));
  if (rosterEntry && Object.hasOwn(rosterEntry, 'rosterProviderId')) {
    // Keep `providerId` above as the legacy CLI id. The exact Settings →
    // Providers row is a separate routing detail, and null means default.
    routed.rosterProviderId = rosterEntry.rosterProviderId;
  }
  return routed;
}

/** A `Route` (`panda_router.rs:114-137`) with the hub's older field names beside the reference's. */
function routeResult(route, prefs, pool) {
  const rosterSelections = new Map();
  for (const entry of pool) {
    if (Object.hasOwn(entry, 'rosterProviderId')) {
      const key = routeEntryKey(entry);
      if (!rosterSelections.has(key)) rosterSelections.set(key, entry);
    }
  }
  const routed = (model) => routedOf(model, rosterSelections);
  const picked = route.pick ? routed(route.pick) : null;
  return {
    ok: true,
    mode: prefs.mode,
    minP: prefs.minP,
    difficulty: route.difficulty,
    category: route.category,
    decidedBy: route.decidedBy,
    profiler: route.profiler,
    latencyMs: route.latencyMs,
    // The reason of the pick, as the hub's tools reported it before.
    reason: route.decidedBy,
    pick: picked,
    ranking: route.ranking.map(routed),
    alternatives: route.ranking.filter((model) => !route.pick || model.cardId !== route.pick.cardId).map(routed),
    ladder: route.ladder.map(routed),
    unrated: route.unrated.map((model) => ({ provider: model.provider, model: model.model, name: model.name })),
    distribution: route.distribution,
    failed: route.failed.map((model) => ({ provider: model.provider, model: model.model, name: model.name })),
  };
}

/**
 * routeTask({ state, text, files, failed, languages, detection, secrets, mode, minP })
 * -> a route, or `{ ok: false, off: true, error }` while routing is off
 *
 * `model_routing.rs::route_jobs` for one task: the keyword heuristic over the
 * pool, past the switched-off and paused models, with the user's tiers. `mode`
 * replaces the saved one for this call (the run tools' `route_mode`); `failed`
 * are the models that already failed this assignment, oldest first, which the
 * router steps past (`Router::route`); `languages` is the checkout's languages
 * (`repoLanguages`). With no rated model that fits, `pick` is null and
 * `decidedBy` says why: the lead then chooses (`routing.rs::staff`).
 */
export function routeTask({
  state,
  text = '',
  files = 0,
  failed = [],
  languages = [],
  detection = {},
  secrets = null,
  teamProfileId,
  mode = null,
  minP,
} = {}) {
  // `model_routing.rs::route_jobs`: "None while routing is off"; the Settings preview answers OFF.
  const settings = routingSettings(state);
  if (!settings.enabled) return { ok: false, off: true, error: ROUTING_OFF };
  const prefs = routing.preferences(settings, modeOf(mode));
  if (Number.isFinite(minP)) prefs.minP = Math.min(0.9, Math.max(0.3, minP));
  const source = String(text ?? '');
  if (source.trim().length === 0 || source.length > MAX_ROUTE_TEXT || source.includes('\0')) {
    return { ok: false, error: `Describe the task in 1-${MAX_ROUTE_TEXT / 1024} KB.` };
  }
  const scope = resolveTeamScope(state, teamProfileId);
  state = scope.state;
  assertRouteTeamRosterEnabled(scope, detection);
  const pool = routingPool({ state, detection, secrets, includeRosterSelection: Boolean(scope.team) });
  if (scope.team && pool.length === 0) {
    const diagnostic = namedTeamRouteDiagnostic({
      state,
      team: scope.team,
      detection,
      exclusions: routingExclusionsOf(state),
      poolCount: 0,
    });
    const runnable = (scope.team.workers ?? []).filter((worker) => worker?.enabled !== false && getAgent(worker?.provider)?.adapter);
    const installStates = runnable.map((worker) => {
      const entry = getAgent(worker.provider);
      const executable = entry.aliasOf ?? entry.id;
      return detection?.[executable] ?? detection?.[entry.id] ?? null;
    });
    if (installStates.length > 0
      && !installStates.some((install) => install?.installed === true)
      && installStates.some((install) => !install || typeof install.installed !== 'boolean')) {
      return { ok: false, error: 'Team CLI installation status is unknown. Refresh the agent list or configure an executable before routing.', diagnostic };
    }
    if (installStates.length > 0 && installStates.every((install) => install?.installed === false)) {
      return { ok: false, error: 'No eligible team worker: every listed CLI is known to be unavailable. Install it or configure its executable in team settings.', diagnostic };
    }
    return { ok: false, error: 'No eligible team worker for routing. Check CLI installation, provider availability and routing exclusions in team settings.', diagnostic };
  }
  const valid = routing.validatePool(pool, ROUTING_HARNESSES);
  if (!valid.ok) return { ok: false, error: valid.error };
  const past = failedModels(failed, pool);
  if (!past.ok) return past;
  const routed = routing.routeJobs({
    settings,
    pool,
    jobs: [routingJob(source, files, languages, past.models)],
    mode: prefs.mode,
    tiers: routingTiersOf(state),
    exclusions: routingExclusionsOf(state),
    healthy: healthFilter(state),
    // `routeWith` takes a `Router::route` that answers `{ ok, route }` or `{ ok: false, error }`.
    route: (jobText, ctx, jobPool, jobPrefs, jobFailed, tiers) => {
      try {
        return { ok: true, route: router.routeJob(jobText, ctx, jobPool, jobPrefs, jobFailed, tiers) };
      } catch (error) {
        return { ok: false, error: error?.message ?? String(error) };
      }
    },
  });
  if (routed === null) return { ok: false, off: true, error: ROUTING_OFF };
  if (!routed.ok) return { ok: false, error: routed.error };
  const result = routeResult(routed.routes[0], prefs, pool);
  if (scope.team && !result.pick) {
    return {
      ok: false,
      error: `No eligible team worker for routing (${result.decidedBy}). Check the roster and routing settings, or choose an enabled member explicitly.`,
      diagnostic: namedTeamRouteDiagnostic({
        state,
        team: scope.team,
        detection,
        exclusions: routingExclusionsOf(state),
        poolCount: pool.length,
        reason: result.decidedBy,
      }),
    };
  }
  return result;
}

/** `model_routing.rs::repo_languages`: up to 3 languages of a checkout by tracked file count, cached per checkout. */
export const repoLanguages = (root, options) => routing.repoLanguages(root, options);

export default routeTask;
