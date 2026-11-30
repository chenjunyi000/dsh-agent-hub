/**
 * Sub-worker roster and dependency graph.
 *
 * PandaCode lets one direct worker start its own sub-workers, one level deep
 * (`docs/architect-workers.md` → "Sub-workers"), and the scheduler only launches
 * an assignment whose `dependsOn` ids have all completed
 * (`architect.rs::eligible`). This module is the DSH-side bookkeeping for that
 * roster: it records the sub-workers of one parent, their dependency edges, the
 * status machine around them and the deterministic next one to run.
 *
 * Nothing here starts a turn, spawns a process, writes a file or talks to the
 * network: the roster lives in the injected store's `subagents` section and the
 * caller decides when to run `nextReady()`. The injected `runTurn` is only kept
 * for the later wiring wave (see `turnInput`).
 *
 * Persisted shape — `store.getSection('subagents')` is one array, oldest first:
 *
 *   {
 *     id: 'sub-xxxxxxxxxx',
 *     parentId,                       // the architect or direct worker that owns it
 *     name,                           // ≤ 80 characters
 *     provider,                       // harness id (claude, codex, opencode …)
 *     providerId,                     // Settings → Providers row (glm, mimo …) or null
 *     model, effort,                  // effort is one of EFFORT_LEVELS or null
 *     status: 'idle' | 'running' | 'done' | 'failed' | 'blocked',
 *     task,                           // current assignment text, '' until assign()
 *     reason,                         // why it is blocked/failed, null otherwise
 *     dependsOn: string[],            // sibling ids; only they gate this row
 *     checkpoint: { summary, nextSteps, blocker } | null,
 *     createdAt, updatedAt,           // ms
 *   }
 *
 * Section writes tolerate a store whose `setSection` refuses the section (the
 * shipped `store.js` only knows its own SECTION_NAMES): the list then stays in
 * memory, exactly like a store without the section methods at all.
 */
import { createHash, randomUUID } from 'node:crypto';
import { getAgent } from './catalog.js';
import { normalizeConfiguredEffort } from './adapters.js';
import { APPROVAL_MODES, approvalModeSupported, permissionSupported } from './approvals.js';
import { DEFAULT_PROVIDERS, resolveProviderId, selectProvider } from './providers.js';
import { namedTeamOf, ownModelOf, resolveTeamScope, staffNamedTeam } from './store.js';
import { DEFAULT_AGENT, DEFAULT_MODEL, MAX_PROMPT_CHARS, WORKER_MAX_ATTEMPTS as MAX_ASSIGNMENT_ATTEMPTS } from './constants.js';
import { PI_RPC_HARNESSES } from './harness-drivers.js';
import { coordinationOwner } from './coordination.js';
import { filesOf, scopesOverlap, validateChildScope, workerCheckoutKey } from './file-scopes.js';

const SECTION = 'subagents';

/** One worker starts at most this many sub-workers; the whole section keeps 200 rows. */
const MAX_PER_PARENT = 8;
const MAX_TOTAL = 200;
const MAX_DEPS = 30;
const MAX_NAME = 80;

const STATUSES = Object.freeze(['idle', 'running', 'done', 'failed', 'blocked']);

const TERMINAL = new Set(['done', 'failed']);

const MAX_ID = 200;
const MAX_MODEL = 200;
const MAX_TASK = MAX_PROMPT_CHARS;
const MAX_SUMMARY = 4_000;
const MAX_NEXT = 2_000;
const MAX_BLOCKER = 1_000;
const MAX_REASON = 500;

function fail(message) {
  const error = new Error(message);
  error.code = 'AGENT_HUB_INVALID';
  return error;
}

/** Resolve the stored assignment against the owner's current permission ceiling. */
export function subagentApproval(worker, parent) {
  const mode = APPROVAL_MODES.includes(worker.approval) ? worker.approval : 'ask';
  if (worker.readOnly || parent?.readOnly || parent?.approval === 'plan') return 'plan';
  if (mode === 'plan' || parent?.approval === 'full'
    || (!parent && (worker.parentId === 'architect' || worker.parentId?.startsWith('session:')))) return mode;
  const ceiling = APPROVAL_MODES.includes(parent?.approval) ? parent.approval : 'ask';
  if (mode === 'full') return ceiling;
  return mode === ceiling ? mode : 'ask';
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clone(value) {
  if (value === undefined || value === null) return value;
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value));
  }
}

/** Raw text of a caller value ('' for absent, trimmed; non-strings are invalid). */
function textOf(value, label, max, { required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) throw fail(`${label} is required`);
    return '';
  }
  if (typeof value !== 'string') throw fail(`${label} must be a string`);
  const trimmed = value.trim();
  if (trimmed.includes('\0')) throw fail(`${label} must not contain NUL`);
  if (trimmed.length === 0) {
    if (required) throw fail(`${label} must not be empty`);
    return '';
  }
  if (trimmed.length > max) throw fail(`${label} must be at most ${max} characters`);
  return trimmed;
}

function nullableTextOf(value, label, max) {
  const text = textOf(value, label, max);
  return text.length === 0 ? null : text;
}

/** A cut copy for legacy/partial persisted state: never throws, never rejects. */
function clampText(value, max) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/\0/g, ' ').trim();
  return text.length > max ? text.slice(0, max) : text;
}

function nullishText(value, max) {
  const text = clampText(value, max);
  return text.length === 0 ? null : text;
}

function stampOf(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.trunc(number) : 0;
}

function normalizeCheckpoint(value) {
  if (!isObject(value)) return null;
  const summary = clampText(value.summary, MAX_SUMMARY);
  const nextSteps = clampText(value.nextSteps ?? value.next, MAX_NEXT);
  const blocker = nullishText(value.blocker, MAX_BLOCKER);
  // A checkpoint without a summary carries nothing worth showing: report null.
  if (summary.length === 0) return null;
  return { summary, nextSteps, blocker };
}

function normalizeDeps(value, id) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const deps = [];
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const dep = entry.replace(/\0/g, ' ').trim().slice(0, MAX_ID);
    if (dep.length === 0 || dep === id || seen.has(dep)) continue;
    seen.add(dep);
    deps.push(dep);
    if (deps.length >= MAX_DEPS) break;
  }
  return deps;
}

/** One persisted row, tolerant of legacy/partial content; null when unusable. */
function normalizeRow(raw) {
  if (!isObject(raw)) return null;
  const id = clampText(raw.id, MAX_ID);
  if (id.length === 0) return null;
  const status = STATUSES.includes(raw.status) ? raw.status : 'idle';
  const createdAt = stampOf(raw.createdAt);
  const updatedAt = stampOf(raw.updatedAt) || createdAt;
  return {
    id,
    parentId: clampText(raw.parentId, MAX_ID),
    name: clampText(raw.name, MAX_NAME) || 'Sub-worker',
    provider: nullishText(raw.provider, 64),
    providerId: nullishText(raw.providerId, 64),
    ...(raw.teamProfileId === null || typeof raw.teamProfileId === 'string'
      ? { teamProfileId: raw.teamProfileId === null ? null : raw.teamProfileId.slice(0, 64) } : {}),
    model: clampText(raw.model, MAX_MODEL) || DEFAULT_MODEL,
    effort: normalizeConfiguredEffort(raw.provider, raw.effort),
    status,
    task: clampText(raw.task, MAX_TASK),
    reason: nullishText(raw.reason, MAX_REASON),
    dependsOn: normalizeDeps(raw.dependsOn, id),
    ...(Array.isArray(raw.files) ? { files: raw.files.filter((file) => typeof file === 'string') } : {}),
    ...(raw.readOnly === true ? { readOnly: true } : {}),
    ...(APPROVAL_MODES.includes(raw.approval) ? { approval: raw.approval } : {}),
    ...(typeof raw.key === 'string' && typeof raw.request === 'string' ? { key: raw.key, request: raw.request } : {}),
    ...(raw.automatic ? { automatic: true, reported: raw.reported === true } : {}),
    ...(raw.stopped === true ? { stopped: true } : {}),
    ...(typeof raw.replaces === 'string' ? { replaces: raw.replaces, replaceReason: nullishText(raw.replaceReason, MAX_REASON) } : {}),
    ...(typeof raw.replacedBy === 'string' ? { replacedBy: raw.replacedBy } : {}),
    ...(Number.isSafeInteger(raw.failovers) && raw.failovers > 0 ? {
      failovers: Math.min(raw.failovers, MAX_ASSIGNMENT_ATTEMPTS - 1), failover: clampText(raw.failover, 1024),
    } : {}),
    ...(typeof raw.routingNote === 'string' ? { routingNote: clampText(raw.routingNote, 1024) } : {}),
    checkpoint: normalizeCheckpoint(raw.checkpoint),
    createdAt,
    updatedAt,
  };
}

/** The public view of one row (roster entry); a fresh copy on every call. */
function viewOf(row) {
  return {
    id: row.id,
    parentId: row.parentId,
    name: row.name,
    provider: row.provider,
    providerId: row.providerId,
    ...(Object.hasOwn(row, 'teamProfileId') ? { teamProfileId: row.teamProfileId } : {}),
    model: row.model,
    effort: row.effort,
    status: row.status,
    dependsOn: [...row.dependsOn],
    ...(row.files ? { files: [...row.files] } : {}),
    ...(row.readOnly ? { readOnly: true } : {}),
    ...(row.approval ? { approval: row.approval } : {}),
    ...(row.key ? { key: row.key } : {}),
    ...(row.automatic ? { automatic: true, reported: row.reported } : {}),
    ...(row.stopped ? { stopped: true } : {}),
    ...(row.replaces ? { replaces: row.replaces, replaceReason: row.replaceReason } : {}),
    ...(row.replacedBy ? { replacedBy: row.replacedBy, abandoned: true } : {}),
    ...(row.failovers ? { failovers: row.failovers, failover: row.failover } : {}),
    ...(row.routingNote ? { routingNote: row.routingNote } : {}),
    task: row.task,
    reason: row.reason,
    checkpoint: row.checkpoint
      ? { summary: row.checkpoint.summary, nextSteps: row.checkpoint.nextSteps, blocker: row.checkpoint.blocker }
      : null,
    updatedAt: row.updatedAt,
  };
}

function shortList(ids) {
  return ids.join(', ').slice(0, MAX_REASON);
}

/**
 * A cycle reachable from `start` in the sibling graph: the ids in order, or
 * null. Iterative DFS with a recursion stack, so a diamond (A ← B, A ← C) is
 * not mistaken for a cycle.
 */
function cycleFrom(byId, start) {
  const done = new Set();
  const path = [];
  const onPath = new Set();
  const visit = (id) => {
    if (done.has(id)) return null;
    if (onPath.has(id)) {
      const at = path.indexOf(id);
      return [...path.slice(at), id];
    }
    const row = byId.get(id);
    if (!row) return null;
    onPath.add(id);
    path.push(id);
    for (const dep of row.dependsOn) {
      const found = visit(dep);
      if (found) return found;
    }
    path.pop();
    onPath.delete(id);
    done.add(id);
    return null;
  };
  return visit(start);
}

function cyclePath(cycle) {
  // `a → b → a`: the repeated tail id tells the reader where the loop closes.
  return cycle.join(' → ');
}

/**
 * createSubagents({ store, now, runTurn }) → the sub-worker roster API.
 *
 * `store` is optional: `getSection`/`setSection` are used when they exist and
 * work, and the roster falls back to an in-memory list otherwise (a store that
 * throws on an unknown section behaves exactly like a store without one).
 * `now` must return ms; `runTurn` is stored and never called here.
 */
export function createSubagents({
  store,
  now = () => Date.now(),
  runTurn,
  routeAssignment,
  supportsApproval = (agent, mode) => approvalModeSupported(getAgent(agent)?.adapter, mode),
  // The omitted-mode default, kept at its pre-widening scope: `full` for the
  // permission-flag adapters and — when the composition root injects it — for
  // Pi/OMP while the live manager's trusted RPC capability answers. Harnesses
  // whose Full access is newly exposed never default to `full`.
  fullByDefault = (agent) => permissionSupported(getAgent(agent)?.adapter),
  hasRunningTurn = (worker) => worker.status === 'running',
} = {}) {
  /** Last list read or written; the source of truth when the store has no slot. */
  let memory = [];
  const turnRunner = typeof runTurn === 'function' ? runTurn : null;

  function stamp() {
    let value;
    try {
      value = Number(typeof now === 'function' ? now() : Date.now());
    } catch {
      value = Date.now();
    }
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : Date.now();
  }

  /** The whole state, for rules that read more than the task default (named teams). */
  function stateOf() {
    try {
      return store && typeof store.get === 'function' ? store.get() : null;
    } catch {
      return null;
    }
  }

  function defaultsOf() {
    let state;
    try {
      state = store && typeof store.get === 'function' ? store.get() : undefined;
    } catch {
      state = undefined;
    }
    const defaults = isObject(state?.defaults) ? state.defaults : {};
    return {
      agent: typeof defaults.agent === 'string' && defaults.agent.length > 0 ? defaults.agent : DEFAULT_AGENT,
      model: typeof defaults.model === 'string' && defaults.model.length > 0 ? defaults.model : DEFAULT_MODEL,
      providerId: typeof defaults.providerId === 'string' && defaults.providerId.length > 0 ? defaults.providerId : null,
      providers: Array.isArray(state?.providers) && state.providers.length > 0 ? state.providers : DEFAULT_PROVIDERS,
    };
  }

  /**
   * Read the section, normalize it into `memory` and hand back rows (mutators
   * work on the copies and write them back). Legacy content loads as usable rows
   * instead of an error; unusable entries are dropped.
   */
  function readAll() {
    let raw;
    if (store && typeof store.getSection === 'function') {
      try {
        raw = store.getSection(SECTION);
      } catch {
        raw = undefined;
      }
    }
    if (Array.isArray(raw)) {
      const rows = [];
      const seen = new Set();
      for (const entry of raw) {
        const row = normalizeRow(entry);
        if (!row || seen.has(row.id)) continue;
        seen.add(row.id);
        rows.push(row);
        // Keep the newest rows when a legacy file grew past the cap.
        if (rows.length > MAX_TOTAL) rows.shift();
      }
      memory = rows;
    }
    return memory;
  }

  /**
   * Persist the list (capped, oldest dropped first). A store that refuses the
   * section is not an error: the roster stays in memory for this process.
   */
  function writeAll(list) {
    const kept = list.slice(-MAX_TOTAL);
    memory = kept;
    if (store && typeof store.setSection === 'function') {
      try {
        store.setSection(SECTION, clone(kept));
      } catch {
        // No `subagents` slot in this store yet: in-memory mode, as documented.
      }
    }
    return kept;
  }

  function childOf(list, parentId) {
    return list.filter((row) => row.parentId === parentId);
  }

  function findRow(list, id) {
    return list.find((row) => row.id === id) ?? null;
  }

  /** Deps that are not `done` yet, resolved among the row's own siblings. */
  function unmetDeps(list, row) {
    return row.dependsOn.filter((id) => {
      const dep = findRow(list, id);
      return !dep || dep.status !== 'done';
    });
  }

  function dependencyReason(list, row) {
    const ids = unmetDeps(list, row);
    if (ids.length === 0) return null;
    const failed = ids.find((id) => findRow(list, id)?.status === 'failed');
    if (failed) return `dependency ${failed} failed`.slice(0, MAX_REASON);
    return `waiting for dependency ${shortList(ids)}`.slice(0, MAX_REASON);
  }

  /** Deps must be this parent's own, already created sub-workers. */
  function depsOf(value, list, parentId, selfId) {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw fail('dependsOn must be an array of sub-worker ids');
    if (value.length > MAX_DEPS) {
      throw fail(`dependsOn lists at most ${MAX_DEPS} ids`);
    }
    const deps = [];
    const seen = new Set();
    for (const entry of value) {
      if (typeof entry !== 'string') throw fail('dependsOn must be an array of sub-worker ids');
      const id = entry.trim();
      if (id.length === 0) throw fail('dependsOn must not contain an empty id');
      if (id.length > MAX_ID) throw fail(`dependsOn ids must be at most ${MAX_ID} characters`);
      if (selfId && id === selfId) throw fail('a sub-worker cannot depend on itself');
      if (seen.has(id)) continue;
      seen.add(id);
      const dep = findRow(list, id);
      if (!dep) throw fail(`unknown dependency ${JSON.stringify(id)}`);
      if (dep.parentId !== parentId) throw fail(`dependency ${JSON.stringify(id)} belongs to another parent`);
      deps.push(id);
    }
    return deps;
  }

  function agentOf(value, defaults) {
    const requested = typeof value === 'string' && value.trim().length > 0 ? value.trim() : defaults.agent;
    const entry = getAgent(requested);
    if (!entry) throw fail(`unknown agent ${JSON.stringify(requested)}`);
    return entry;
  }

  /** The runnable harness behind a catalog id (GLM/MiMo are Claude Code rows). */
  function harnessOf(entry) {
    const harness = entry.aliasOf ? getAgent(entry.aliasOf) : entry;
    if (harness?.adapter) return harness;
    throw fail(`${entry.name} has no verified headless adapter; a sub-worker needs a runnable harness`);
  }

  function modelOf(value, harness, defaults) {
    const explicit = textOf(value, 'model', MAX_MODEL);
    if (explicit.length > 0) return explicit;
    const defaultEntry = getAgent(defaults.agent);
    const defaultHarness = defaultEntry ? (defaultEntry.aliasOf ?? defaultEntry.id) : defaults.agent;
    if (defaultHarness === harness.id && defaults.model.length > 0) return defaults.model;
    const first = Array.isArray(harness.models)
      ? harness.models.find((item) => typeof item === 'string' && item.trim().length > 0)
      : undefined;
    return first ?? DEFAULT_MODEL;
  }

  function providerIdOf(value, harness, entry, defaults) {
    if (value !== undefined && value !== null && typeof value !== 'string') {
      throw fail('providerId must be a string or null');
    }
    const rows = { providers: defaults.providers };
    if (typeof value === 'string') {
      const wanted = value.trim();
      // An explicit blank means "the harness's own row", not the saved default.
      return wanted.length > 0 ? resolveProviderId(rows, harness.id, wanted) : null;
    }
    if (value === null) return null;
    // GLM/MiMo name a provider row of the Claude harness; otherwise the default.
    const owner = entry.id !== harness.id ? entry.id : defaults.providerId;
    return resolveProviderId(rows, harness.id, owner);
  }

  function newId(list) {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const id = `sub-${randomUUID().replace(/-/g, '').slice(0, 10)}`;
      if (!findRow(list, id)) return id;
    }
    throw fail('could not allocate a sub-worker id');
  }

  /**
   * spawn(parentId, spec) → the new sub-worker.
   *
   * `spec`: { name, agent?, model?, effort?, providerId?, dependsOn?, id?,
   * approval?, readOnly? }. `agent` defaults to the saved default agent,
   * `dependsOn` to none, `id` to a generated `sub-…` and `approval`, when
   * omitted, to `full` only on the permission-flag adapters that always
   * granted it (claude/codex) — a harness whose Full access is newly exposed
   * spawns as `ask` unless the spec names `full` explicitly (the parent
   * ceiling and `plan` still win).
   * Validation: name ≤ 80, a known runnable harness, deps
   * that exist among this parent's sub-workers and keep the graph acyclic, at
   * most 8 sub-workers per parent and 200 rows overall. A sub-worker cannot make
   * sub-workers (one level deep). The row is persisted before it is returned and
   * starts as `idle`.
   */
  function spawn(parentId, spec = {}, { teamProfileId } = {}) {
    const parent = textOf(parentId, 'parentId', MAX_ID, { required: true });
    const list = readAll().map((row) => clone(row));
    const created = createRow(list, parent, spec, null, teamProfileId);
    list.push(created);
    writeAll(list);
    return viewOf(created);
  }

  function createRow(list, parent, spec, replaced = null, teamProfileId) {
    if (!isObject(spec)) throw fail('sub-worker spec must be an object');
    if (findRow(list, parent)) {
      throw fail('a sub-worker cannot start sub-workers; only the architect or a direct worker can');
    }
    const name = textOf(spec.name, 'name', MAX_NAME, { required: true });
    const requestedId = spec.id === undefined || spec.id === null || spec.id === ''
      ? null
      : textOf(spec.id, 'id', MAX_ID);
    if (requestedId && findRow(list, requestedId)) throw fail(`sub-worker ${JSON.stringify(requestedId)} already exists`);
    const owner = store?.getWorker?.(parent);
    let selectedTeamProfileId = teamProfileId;
    if (selectedTeamProfileId === undefined && owner && Object.hasOwn(owner, 'teamProfileId')) {
      selectedTeamProfileId = owner.teamProfileId;
    }
    const rawState = stateOf();
    if (selectedTeamProfileId === undefined) selectedTeamProfileId = namedTeamOf(rawState)?.id;
    const state = resolveTeamScope(rawState, selectedTeamProfileId).state;
    const defaults = defaultsOf();
    const entry = agentOf(spec.agent, defaults);
    const harness = harnessOf(entry);
    const model = modelOf(spec.model, harness, defaults);
    const providerId = providerIdOf(spec.providerId, harness, entry, defaults);
    // A named agent team's roster bounds sub-workers too: the reference staffs
    // them with the same `staff` as any worker (architect.rs:1575-1591,
    // 1628-1642), so the roster entry's model, provider row and effort apply.
    const named = namedTeamOf(state);
    const hasRoutedRosterProvider = Object.hasOwn(spec, 'rosterProviderId');
    const pick = named
      ? staffNamedTeam(named, {
        agent: typeof spec.agent === 'string' && spec.agent.trim().length > 0 ? entry.id : undefined,
        model: typeof spec.model === 'string' && spec.model.trim().length > 0 ? model : undefined,
        ...(hasRoutedRosterProvider
          ? { providerId: spec.rosterProviderId, exactProvider: true }
          : { providerId: spec.providerId }),
        effort: spec.effort,
        own: ownModelOf(state, named),
      })
      : null;
    if (pick?.providerId && !selectProvider(state, pick.provider, pick.providerId)) {
      throw fail(`Provider ${JSON.stringify(pick.providerId)} is unavailable or disabled for this team sub-worker.`);
    }
    if (spec.effort !== undefined && spec.effort !== null && typeof spec.effort !== 'string') {
      throw fail('effort must be a string or null');
    }
    if (childOf(list, parent).filter((row) => !row.replacedBy && row.id !== replaced?.id).length >= MAX_PER_PARENT) {
      throw fail(`a parent can have at most ${MAX_PER_PARENT} sub-workers`);
    }
    if (list.length >= MAX_TOTAL) {
      throw fail(`at most ${MAX_TOTAL} sub-workers are stored; settle some before spawning more`);
    }
    const id = requestedId ?? newId(list);
    const dependsOn = depsOf(spec.dependsOn, list, parent, id);
    if (spec.readOnly !== undefined && typeof spec.readOnly !== 'boolean') throw fail('read_only must be a boolean');
    if (spec.approval !== undefined && !APPROVAL_MODES.includes(spec.approval)) throw fail('unknown approval mode');
    const readOnly = Boolean(spec.approval === 'plan' || replaced?.readOnly || replaced?.approval === 'plan'
      || (spec.readOnly ?? (owner?.readOnly === true || owner?.approval === 'plan')));
    const provider = pick ? pick.provider : harness.id;
    // Every row carries a permission mode, keyless `spawn` included: the parent's
    // own ceiling when it caps anything, otherwise the pre-widening default
    // (`fullByDefault`: permission-flag adapters, plus trusted Pi/OMP when the
    // composition root injects it). A harness whose Full access was exposed by
    // `fullAccessSupported` never promotes an omitted mode: the explicit
    // request below is the only path to a stored `full` there.
    let defaultApproval = 'ask';
    if (APPROVAL_MODES.includes(owner?.approval) && owner.approval !== 'full') defaultApproval = owner.approval;
    else if (fullByDefault(provider)) defaultApproval = 'full';
    // A replaced row keeps its recorded mode; a legacy row without one falls back
    // to the parent default instead of a hard-coded `ask`.
    const requestedApproval = spec.approval ?? replaced?.approval ?? defaultApproval;
    const files = spec.files === undefined ? owner?.files : filesOf(spec.files);
    validateChildScope(owner, files ?? [], readOnly);
    const clamped = subagentApproval({ parentId: parent, readOnly, approval: requestedApproval }, owner);
    if (clamped === 'full' && PI_RPC_HARNESSES.includes(provider) && !supportsApproval(provider, 'full')) {
      throw fail(`${harness.name} does not support approval mode "full" on an untrusted RPC runner`);
    }
    // The manager would reject every turn of a harness that cannot take an
    // `auto`/`review` flag (Pi, Oh My Pi under an `auto` ceiling), so store the
    // mode it does accept. `plan` stays: a plan refusal is deliberate.
    const approval = clamped === 'plan' || supportsApproval(provider, clamped) ? clamped : 'ask';
    const created = {
      id,
      parentId: parent,
      name,
      provider,
      providerId: pick ? pick.providerId : providerId,
      ...(selectedTeamProfileId === undefined ? {} : { teamProfileId: selectedTeamProfileId }),
      model: pick ? pick.model : model,
      effort: normalizeConfiguredEffort(pick ? pick.provider : harness.id, pick ? pick.effort : spec.effort),
      status: 'idle',
      task: spec.task === undefined ? '' : textOf(spec.task, 'task', MAX_TASK, { required: true }),
      reason: null,
      dependsOn,
      ...(files ? { files: [...files] } : {}),
      ...(readOnly ? { readOnly: true } : {}),
      approval,
      checkpoint: null,
      createdAt: stamp(),
      updatedAt: 0,
    };
    created.updatedAt = created.createdAt;
    // A new row cannot close a loop by itself, but a legacy graph it points into can.
    const byId = new Map(list.map((row) => [row.id, row]));
    byId.set(id, created);
    for (const dep of dependsOn) {
      const cycle = cycleFrom(byId, dep);
      if (cycle) throw fail(`dependsOn is part of a dependency cycle: ${cyclePath(cycle)}`);
    }
    return created;
  }

  function dispatch(parentId, assignments, { automatic = false, languages = [], teamProfileId, detection } = {}) {
    const parent = textOf(parentId, 'parentId', MAX_ID, { required: true });
    const owner = store?.getWorker?.(parent);
    let selectedTeamProfileId = teamProfileId;
    if (selectedTeamProfileId === undefined && owner && Object.hasOwn(owner, 'teamProfileId')) {
      selectedTeamProfileId = owner.teamProfileId;
    }
    if (selectedTeamProfileId === undefined) selectedTeamProfileId = namedTeamOf(stateOf())?.id;
    if (!Array.isArray(assignments) || assignments.length === 0) throw fail('Assign at least one worker.');
    const list = readAll().map((row) => clone(row));
    const previous = new Set(childOf(list, parent).map(({ id }) => id));
    const workers = [];
    const duplicates = [];
    for (const spec of assignments) {
      if (!isObject(spec) || typeof spec.key !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(spec.key)) {
        throw fail('Use a short alphanumeric assignment key.');
      }
      const files = filesOf(spec.files ?? null);
      const task = textOf(spec.task, 'task', MAX_TASK, { required: true });
      const dependsOn = depsOf(spec.dependsOn, list, parent);
      const replaces = spec.replaces == null ? null : textOf(spec.replaces, 'replaces', MAX_ID, { required: true });
      const replaceReason = spec.replaceReason == null ? null : textOf(spec.replaceReason, 'replace_reason', MAX_REASON, { required: true });
      if (replaceReason && !replaces) throw fail('replace_reason requires replaces.');
      const request = createHash('sha256').update(JSON.stringify([
        spec.name, task, files, spec.agent, spec.model, spec.effort, spec.providerId, spec.readOnly ?? false, dependsOn,
        selectedTeamProfileId,
        ...(replaces ? [replaces, replaceReason] : []),
        ...(spec.approval !== undefined ? [spec.approval] : []),
      ])).digest('hex');
      const existing = list.find((row) => row.parentId === parent && row.key === spec.key);
      if (existing) {
        if (existing.request !== request) throw fail('That assignment key already belongs to a different request.');
        workers.push(existing);
        duplicates.push(existing.id);
        continue;
      }
      if (dependsOn.some((id) => !previous.has(id))) throw fail('Dependencies must be previously returned worker IDs.');
      const replaced = replaces ? replacementTarget(list, previous, replaces) : null;
      const chain = replaced ? failureChain(list, replaced) : [];
      const selected = routeAssignment?.({ ...spec, task, files, languages, teamProfileId: selectedTeamProfileId,
        ...(detection === undefined ? {} : { detection }),
        failed: chain.filter((row) => row.status === 'done').map(({ provider, model }) => ({ provider, model, name: model })),
      });
      const created = createRow(list, parent, { ...spec, ...selected, files, task, dependsOn, readOnly: spec.readOnly ?? false }, replaced, selectedTeamProfileId);
      if (selected?.note) created.routingNote = selected.note.slice(0, 1024);
      created.key = spec.key;
      created.request = request;
      if (automatic) {
        created.automatic = true;
        created.reported = false;
      }
      if (replaced) {
        created.replaces = replaces;
        created.replaceReason = replaceReason;
        replaced.replacedBy = created.id;
        replaced.updatedAt = created.updatedAt;
      }
      list.push(created);
      workers.push(created);
    }
    if (workers.length !== duplicates.length) writeAll(list);
    return { workers: workers.map(viewOf), duplicates };
  }

  function replacementTarget(list, previous, id) {
    const target = previous.has(id) ? findRow(list, id) : null;
    if (!target) throw fail('replaces must refer to a previously returned worker in this roster.');
    if (target.stopped || target.replacedBy || target.reason?.startsWith('cancelled:') || target.reason === 'cancelled') {
      throw fail('That worker was already replaced or cancelled.');
    }
    if (!TERMINAL.has(target.status)) throw fail('Only a failed worker or a completed result that failed your check can be replaced.');
    if (attemptsUsed(list, target) >= MAX_ASSIGNMENT_ATTEMPTS) throw fail('This assignment already used its first try and two retries. Report the failure.');
    return target;
  }

  function failureChain(list, target) {
    const chain = [];
    let row = target;
    while (row && chain.length < MAX_ASSIGNMENT_ATTEMPTS) {
      chain.unshift(row);
      const previous = row.replaces ? findRow(list, row.replaces) : null;
      row = previous?.parentId === target.parentId ? previous : null;
    }
    return chain;
  }

  function attemptsUsed(list, row) {
    return failureChain(list, row).reduce((total, attempt) => total + 1 + (attempt.failovers ?? 0), 0);
  }

  function restaff(id, target, failure) {
    const list = readAll().map((row) => clone(row));
    const row = mustRow(list, id);
    if (row.status !== 'running' || attemptsUsed(list, row) >= MAX_ASSIGNMENT_ATTEMPTS) return null;
    const state = resolveTeamScope(stateOf(), row.teamProfileId).state;
    const named = namedTeamOf(state);
    const entry = getAgent(target.provider);
    const pick = named ? staffNamedTeam(named, {
      agent: target.provider,
      model: target.model,
      ...(Object.hasOwn(target, 'rosterProviderId')
        ? { providerId: target.rosterProviderId, exactProvider: true }
        : { providerId: target.providerId }),
      effort: row.effort,
    }) : null;
    row.failover = `Failover: ${row.model} via ${row.provider} failed (${String(failure).slice(0, 200)}); retried on ${target.provider}. ${row.failover ?? ''}`.trim().slice(0, 1024);
    row.failovers = (row.failovers ?? 0) + 1;
    row.provider = target.provider;
    row.model = target.model;
    row.providerId = pick?.providerId ?? null;
    row.effort = entry ? normalizeConfiguredEffort(entry.id, pick?.effort ?? row.effort) : null;
    row.updatedAt = stamp();
    writeAll(list);
    return viewOf(row);
  }

  function requeueRestaffed(id) {
    const list = readAll().map((row) => clone(row));
    const row = mustRow(list, id);
    if (!row.failovers || row.status !== 'running') return;
    row.status = 'idle';
    row.updatedAt = stamp();
    writeAll(list);
  }

  /** roster(parentId?) → this parent's sub-workers in creation order (oldest first). */
  function roster(parentId) {
    const list = readAll();
    const rows = parentId === undefined || parentId === null
      ? list
      : childOf(list, textOf(parentId, 'parentId', MAX_ID, { required: true }));
    return rows.map(viewOf);
  }

  function mustRow(list, id) {
    const key = textOf(id, 'id', MAX_ID, { required: true });
    const row = findRow(list, key);
    if (!row) throw fail(`unknown sub-worker ${JSON.stringify(key)}`);
    return row;
  }

  /**
   * assign(id, task) → the updated sub-worker.
   *
   * Records the task text and marks it `running`. When a dependency is not
   * `done` yet the row is `blocked` with a short reason instead (the task is
   * kept, so it runs once the dependency completes). Terminal rows refuse.
   */
  function assign(id, task) {
    const text = textOf(task, 'task', MAX_TASK, { required: true });
    const list = readAll().map((row) => clone(row));
    const row = mustRow(list, id);
    if (TERMINAL.has(row.status)) {
      throw fail(`sub-worker is ${row.status}; spawn a new one instead of reusing it`);
    }
    row.task = text;
    const reason = dependencyReason(list, row);
    const blocker = reason ? null : fileBlocker(row, list);
    if (blocker) throw fail(blocker.status === 'parked'
      ? 'A parked worker holds this file scope.' : 'Another running sub-worker holds this file scope.');
    row.status = reason ? 'blocked' : 'running';
    row.reason = reason;
    row.updatedAt = stamp();
    writeAll(list);
    return viewOf(row);
  }

  /**
   * checkpoint(id, { summary, nextSteps, blocker }) → the updated sub-worker.
   *
   * `summary` and `nextSteps` are required and bounded; a blocker marks the row
   * `blocked` and clearing it returns the row to `idle` once its dependencies
   * are done. A checkpoint never marks work complete and never completes a row.
   */
  function checkpoint(id, input = {}) {
    if (!isObject(input)) throw fail('checkpoint must be an object');
    const summary = textOf(input.summary, 'summary', MAX_SUMMARY, { required: true });
    const nextSteps = textOf(input.nextSteps ?? input.next, 'nextSteps', MAX_NEXT, { required: true });
    const blocker = nullableTextOf(input.blocker, 'blocker', MAX_BLOCKER);
    const list = readAll().map((row) => clone(row));
    const row = mustRow(list, id);
    row.checkpoint = { summary, nextSteps, blocker };
    if (!TERMINAL.has(row.status)) {
      const unmet = dependencyReason(list, row);
      if (blocker) {
        row.status = 'blocked';
        row.reason = `blocker: ${blocker}`.slice(0, MAX_REASON);
      } else if (unmet) {
        row.status = 'blocked';
        row.reason = unmet;
      } else if (row.status === 'blocked') {
        row.status = 'idle';
        row.reason = null;
      }
      // A running row keeps running: a checkpoint reports progress, it does not
      // end the turn.
    }
    row.updatedAt = stamp();
    writeAll(list);
    return viewOf(row);
  }

  /**
   * Re-settle the siblings after one of them was completed or cancelled.
   *
   * `gone` (with `reason`) is a dependency that can never be `done`: every row
   * waiting on it becomes `blocked` with that reason. Otherwise a `blocked` row
   * whose dependencies are now all `done` leaves `blocked` for `idle`, and one
   * still waiting keeps the fresh reason.
   */
  function settle(list, parentId, gone) {
    for (const row of list) {
      if (row.parentId !== parentId || TERMINAL.has(row.status)) continue;
      if (gone && row.dependsOn.includes(gone.id)) {
        row.status = 'blocked';
        row.reason = gone.reason.slice(0, MAX_REASON);
        row.updatedAt = stamp();
        continue;
      }
      if (row.status !== 'blocked') continue;
      const unmet = dependencyReason(list, row);
      if (unmet) {
        if (row.reason !== unmet) {
          row.reason = unmet;
          row.updatedAt = stamp();
        }
        continue;
      }
      row.status = 'idle';
      row.reason = null;
      row.updatedAt = stamp();
    }
  }

  /**
   * complete(id, { ok = true }) → the updated sub-worker.
   *
   * `done` (or `failed` with `ok: false`) and nothing else: it never reopens a
   * row. A failed row blocks its dependents, since they can never see it `done`.
   * A terminal row is returned unchanged, so a repeated call is harmless.
   */
  function complete(id, input = {}) {
    if (input !== undefined && input !== null && !isObject(input)) throw fail('complete options must be an object');
    const ok = input?.ok === undefined ? true : input.ok;
    if (typeof ok !== 'boolean') throw fail('ok must be a boolean');
    const reason = nullableTextOf(input?.reason, 'reason', MAX_REASON);
    const list = readAll().map((row) => clone(row));
    const row = mustRow(list, id);
    if (TERMINAL.has(row.status)) return viewOf(row);
    row.status = ok ? 'done' : 'failed';
    row.reason = ok ? null : reason ?? 'failed';
    row.updatedAt = stamp();
    settle(list, row.parentId, ok ? null : { id: row.id, reason: `dependency ${row.id} failed` });
    writeAll(list);
    return viewOf(row);
  }

  /**
   * cancel(id, { reason }) → the updated sub-worker.
   *
   * A cancelled row is terminal. The status vocabulary has no `cancelled`, so it
   * settles as `failed` with the reason kept; its dependents become `blocked`
   * with a reason instead of silently waiting forever.
   */
  function cancel(id, input = {}) {
    if (input !== undefined && input !== null && !isObject(input)) throw fail('cancel options must be an object');
    const reason = nullableTextOf(input?.reason, 'reason', MAX_REASON);
    const list = readAll().map((row) => clone(row));
    const row = mustRow(list, id);
    if (row.replacedBy) throw fail('A replaced sub-worker cannot be cancelled.');
    if (row.stopped) return viewOf(row);
    if (row.status === 'done') throw fail('a completed sub-worker cannot be cancelled');
    const detail = reason ? `cancelled: ${reason}` : 'cancelled';
    row.status = 'failed';
    row.stopped = true;
    row.reason = detail.slice(0, MAX_REASON);
    row.updatedAt = stamp();
    settle(list, row.parentId, { id: row.id, reason: `dependency ${row.id} was cancelled` });
    writeAll(list);
    return viewOf(row);
  }

  /**
   * nextReady(parentId) → the deterministic next sub-worker to run, or null.
   *
   * The oldest `idle` row with settled dependencies and available write scope.
   * Creation order is the persisted array order.
   */
  function nextReady(parentId, { requireTask = false, automatic = null } = {}) {
    const list = readAll();
    const rows = childOf(list, textOf(parentId, 'parentId', MAX_ID, { required: true }));
    const byId = new Map(list.map((row) => [row.id, row]));
    for (const row of rows) {
      if (row.status !== 'idle' || (requireTask && !row.task) || (automatic !== null && Boolean(row.automatic) !== automatic)) continue;
      if (!queueReason(row, list, byId)) return viewOf(row);
    }
    return null;
  }

  function report(parentId, ids) {
    const list = readAll().map((row) => clone(row));
    const seen = new Set(ids);
    const rows = childOf(list, parentId).filter((row) => row.automatic && seen.has(row.id) && !row.reported);
    for (const row of rows) row.reported = true;
    if (rows.length) writeAll(list);
  }

  function fileBlocker(row, list, workers, byId) {
    if (row.readOnly) return null;
    const parent = store?.getWorker?.(row.parentId);
    const cwd = parent?.cwd;
    const checkout = workerCheckoutKey(cwd);
    const sameCheckout = (directory) => workerCheckoutKey(directory) === checkout;
    const heldByChild = list.find((other) => other.id !== row.id && other.status === 'running' && !other.readOnly
      && (other.files || row.files)
      && (other.parentId === row.parentId || (cwd && sameCheckout(store?.getWorker?.(other.parentId)?.cwd)))
      && scopesOverlap(row.files ?? [], other.files ?? []));
    if (heldByChild || !cwd) return heldByChild ?? null;
    const records = workers ?? store?.listWorkers?.(200) ?? [];
    const running = records.find((other) => other.id !== row.parentId && other.taskId !== row.id
      && hasRunningTurn(other) && sameCheckout(other.cwd) && other.files && !other.readOnly && other.approval !== 'plan'
      && scopesOverlap(row.files ?? [], other.files));
    if (running) return running;

    const team = coordinationOwner({ worker: { ...parent, cwd: checkout } }).scope;
    return records.find((other) => {
      if (other.id === row.parentId || other.taskId === row.id || other.status !== 'parked'
        || other.readOnly || other.approval === 'plan' || !scopesOverlap(row.files ?? [], other.files ?? [])) return false;
      if (!sameCheckout(other.cwd)
        || coordinationOwner({ worker: { ...other, cwd: checkout } }).scope !== team) return false;
      // Existing overlapping parked parents may each be waiting on a writer.
      // Let a dependency-ready writer proceed. Use age only when both can run.
      if (parent.status !== 'parked' || !row.automatic || !row.task || row.status !== 'idle'
        || !scopesOverlap(parent.files ?? [], other.files ?? [])) return true;
      const waiting = list.filter((child) => child.parentId === other.id && child.automatic
        && child.task && !child.readOnly && (child.status === 'idle' || child.status === 'blocked'));
      if (!waiting.length) return true;
      const index = byId ?? new Map(list.map((child) => [child.id, child]));
      const otherReady = waiting.some((child) => child.status === 'idle'
        && child.dependsOn.every((id) => index.get(id)?.status === 'done'));
      const first = (parent.createdAt ?? 0) - (other.createdAt ?? 0) || row.parentId.localeCompare(other.id);
      return otherReady && first >= 0;
    }) ?? null;
  }

  function queueReason(row, list, byId, workers) {
    const dependencyId = row.dependsOn.find((id) => byId.get(id)?.status !== 'done');
    if (dependencyId) {
      const name = byId.get(dependencyId)?.name;
      return name ? { kind: 'dependency', name } : { kind: 'dependency' };
    }
    const blocker = fileBlocker(row, list, workers, byId);
    if (!blocker) return null;
    return blocker.name ? { kind: 'files', name: blocker.name } : { kind: 'files' };
  }

  /**
   * The existing digest counts assignment readiness. A queue snapshot also
   * reports the automatic scheduler's current capacity for each waiting row.
   */
  function rosterState(parentId, queue) {
    const list = readAll();
    const rows = childOf(list, textOf(parentId, 'parentId', MAX_ID, { required: true }));
    const byId = new Map(list.map((row) => [row.id, row]));
    const counts = { total: rows.length, running: 0, ready: 0, blocked: 0, done: 0, failed: 0 };
    const subagents = [];
    for (const row of rows) {
      let reason = null;
      if (row.status === 'running') counts.running += 1;
      else if (row.status === 'done' || row.replacedBy) counts.done += 1;
      else if (row.status === 'failed') counts.failed += 1;
      else if (row.status === 'blocked') counts.blocked += 1;
      else {
        reason = queueReason(row, list, byId, queue?.workers);
        if (reason) counts.blocked += 1;
        else counts.ready += 1;
      }
      if (!queue) continue;
      const view = viewOf(row);
      if (row.status === 'idle' && (!row.automatic || (row.task && queue.parentActive))) {
        if (row.automatic && queue.atCapacity && reason?.kind !== 'dependency') {
          view.queueReason = { kind: 'capacity' };
        } else if (reason) {
          view.queueReason = reason;
        }
      }
      subagents.push(view);
    }
    return { digest: counts, subagents };
  }

  /**
   * What the later wiring wave calls the injected `runTurn` with:
   *
   *   runTurn(worker, { task, dependsOn, parentId })
   *
   * `worker` is the roster row (roster's view), then `complete(worker.id, { ok })`
   * once the turn settles. Nothing in this module calls it.
   */
  function turnInput(id) {
    const row = mustRow(readAll(), id);
    return {
      worker: viewOf(row),
      args: { task: row.task, dependsOn: [...row.dependsOn], parentId: row.parentId },
    };
  }

  return {
    spawn,
    dispatch,
    restaff,
    requeueRestaffed,
    report,
    roster,
    assign,
    checkpoint,
    complete,
    cancel,
    nextReady,
    digest: (parentId) => rosterState(parentId).digest,
    queueSnapshot: rosterState,
    turnInput,
    /** The injected runner, kept for the wiring wave; this module never calls it. */
    runTurn: turnRunner,
  };
}
