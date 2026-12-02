/**
 * Team snapshots and explicit completion.
 *
 * PandaCode's `finish_team` is a lead-only decision kept on a per-team
 * snapshot, and a restart interrupts active teams instead of silently
 * resuming them. This module stores one snapshot per dispatch scope (the same
 * `(team, lead/architect)` key `src/tools.js::dispatchScopeOf` builds), maps
 * the hub's persisted worker statuses onto `orchestrator/model.js`, and uses
 * that model's `assertFinishable` for the finish invariant.
 *
 * Only one snapshot per scope is kept, and the section is capped at
 * `MAX_TEAMS`; a hand-edited state file is sanitized rather than rejected.
 */
import { DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS } from './constants.js'
import {
  TEAM_STATUS,
  WORKER_STATUS,
  assertFinishable,
  createTeam,
} from './orchestrator/model.js'

/** The store section holding `{ [scope]: TeamSnapshot }`. */
export const TEAM_SECTION = 'teams'
/** How many team snapshots the state file keeps; the oldest settled one is evicted first. */
export const MAX_TEAMS = 50
/**
 * The shortest turn timeout the launcher accepts (`timeout_seconds >= 1`).
 * Worker rows and requeues clamp a remembered timeout into
 * `[MIN_WORKER_TIMEOUT_MS, MAX_TIMEOUT_MS]`; the store persists the field only
 * when it is already inside that range.
 */
export const MIN_WORKER_TIMEOUT_MS = 1_000
/** The message a restarted process leaves on every active team. */
export const RESTART_ERROR = 'DSH Agent Hub restarted. Resume explicitly to continue.'
/** Dedicated finish refusal while a cancelled worker's turn is still winding down. */
export const FINISH_STOPPING_ERROR = 'A worker is still stopping. End your turn without retrying; DSH Agent Hub returns to you once it has stopped.'
/** Dedicated finish refusal for work that was never settled or explicitly abandoned. */
export const FINISH_UNSETTLED_ERROR = 'Every worker must complete or be explicitly abandoned before finishing. Follow up or cancel failed work with a reason.'
/** The error a team-level pause writes on the snapshot. */
export const PAUSE_REASON = '团队已暂停'
/** The error a team-level stop writes on the snapshot. */
export const STOP_REASON = '团队已停止'
/**
 * Hub statuses a resume puts back in the queue. `cancelled` was the user's
 * explicit stop, so it is retried without consuming an attempt; a failed or
 * interrupted turn is a real retry and counts one.
 */
export const REQUEUE_WORKER_STATUS = new Set(['cancelled', 'failed', 'interrupted'])

/** The stable refusal for a scope whose current objective is already finished. */
export function alreadyCompletedError(scope) {
  return `team ${scope} is already completed`
}

const ACTIVE_TEAM = new Set([TEAM_STATUS.running, TEAM_STATUS.waiting])
const KNOWN_STATUS = new Set(Object.values(TEAM_STATUS))
const MAX_SCOPE = 400
const MAX_SESSION = 300
const MAX_OBJECTIVE = 4_000
const MAX_SUMMARY = 4_000
const MAX_ERROR = 2_000
const MAX_WORKERS = 200
const UNSAFE_SCOPES = new Set(['__proto__', 'constructor', 'prototype'])

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value, max) {
  return typeof value === 'string' ? value.slice(0, max) : ''
}

function optionalText(value, max) {
  const text = textOf(value, max)
  return text.length > 0 ? text : null
}

/** Trimmed non-empty text clipped to `max`, or `null` (used to build scopes). */
function trimmedText(value, max) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text.length > 0 ? text.slice(0, max) : null
}

/** A worker's persisted attempt count, never below one. */
function attemptOf(value) {
  return Math.max(1, countOf(value, 1))
}

function countOf(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0) return fallback
  return Math.trunc(number)
}

/**
 * A remembered turn timeout clamped into the launcher's accepted range, or
 * `null` when the value cannot be a timeout at all. This is the last-resort
 * reader for hand-edited/legacy state: the store already drops out-of-range
 * values, but a row can reach the requeue path without that normalization.
 */
function timeoutWithinBounds(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null
  if (value === '') return null
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return null
  return Math.min(Math.max(Math.trunc(number), MIN_WORKER_TIMEOUT_MS), MAX_TIMEOUT_MS)
}

function stampOf(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0) return fallback
  return Math.trunc(number)
}

/** The section key for a scope; `''` for anything that cannot be a scope. */
function scopeKey(value) {
  if (typeof value !== 'string') return ''
  const scope = value.trim()
  if (scope.length === 0 || scope.length > MAX_SCOPE || UNSAFE_SCOPES.has(scope)) return ''
  return scope
}

function setOf(value) {
  if (value instanceof Set) return value
  if (!Array.isArray(value)) return new Set()
  return new Set(value.filter((item) => typeof item === 'string' && item.length > 0))
}

/** A control reason: the caller's text, else the action's default sentence. */
function controlReason(value, fallback) {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim().slice(0, MAX_ERROR)
    : fallback
}

/**
 * Pure pause transition: a paused team keeps everything except the fields a
 * resume has to see. A stop differs only in the default error text. The
 * snapshot's `updatedAt` belongs to the store write, not this pure helper.
 */
export function pauseTeam(team, reason = PAUSE_REASON) {
  if (team?.status === TEAM_STATUS.completed) return team
  return {
    ...team,
    status: TEAM_STATUS.paused,
    generation: countOf(team?.generation, 0) + 1,
    pendingTurn: null,
    error: controlReason(reason, PAUSE_REASON),
  }
}

/** Pure stop transition: the same shape as a pause, with its own sentence. */
export function stopTeam(team, reason = STOP_REASON) {
  if (team?.status === TEAM_STATUS.completed) return team
  return {
    ...team,
    status: TEAM_STATUS.paused,
    generation: countOf(team?.generation, 0) + 1,
    pendingTurn: null,
    error: controlReason(reason, STOP_REASON),
  }
}

/**
 * Pure turn-boundary projection: a lead turn ended on a `running` team that
 * still has unsettled members, so the snapshot becomes `waiting` — the one
 * status the resident pump and `nextAction` handle. Nothing else changes: the
 * revisions, round, generation and summary keep their meaning, and every other
 * status (completed, paused, failed, interrupted, ready) is left alone and
 * answers `null`.
 */
export function projectTurnEnd(team, { hasUnsettled = false } = {}) {
  if (!isRecord(team)) return null
  if (team.status !== TEAM_STATUS.running) return null
  if (hasUnsettled !== true) return null
  return { ...team, status: TEAM_STATUS.waiting }
}

/**
 * The inverse projection: a `waiting` team starts running again when its lead
 * begins a new turn (a new user message) or dispatches more work. A team in any
 * other status is not touched, so a pause is never undone by a stray event.
 */
export function projectTurnStart(team) {
  if (!isRecord(team)) return null
  if (team.status !== TEAM_STATUS.waiting) return null
  return { ...team, status: TEAM_STATUS.running }
}

/**
 * Pure resume transition for the snapshot fields. It is the same shape the
 * orchestrator's resume expects: one new generation, a fresh dispatch watermark
 * (so the settled results are reviewed again), and none of the retry/pending
 * state from the stopped round.
 *
 * `reviewedRevision` is deliberately **not** reset: the pump has already seen
 * the old results, and leaving it where it was means the bumped
 * `dispatchRevision` makes the new results due for review exactly once. The
 * store-backed `createTeamState().resumeTeam(scope)` additionally requeues the
 * scope's cancelled/failed/interrupted workers.
 */
export function resumeTeam(team) {
  if (team?.status === TEAM_STATUS.completed) return team
  return {
    ...team,
    status: TEAM_STATUS.running,
    generation: countOf(team?.generation, 0) + 1,
    dispatchRevision: countOf(team?.dispatchRevision, 0) + 1,
    summary: null,
    error: null,
    pendingTurn: null,
    stalledWakes: 0,
    continuedRevision: null,
    leadFailure: null,
    timedOut: false,
  }
}

// Module-scope aliases, so the store-backed methods below can use the same
// names and keep resolving to these pure helpers.
const pauseSnapshot = pauseTeam
const stopSnapshot = stopTeam
const resumeSnapshot = resumeTeam

/**
 * Normalize one snapshot. The shape starts from `createTeam` so a snapshot
 * written by an older build still gains every field the model reads; a missing
 * or unknown status keeps `createTeam`'s `running`, which the next startup
 * recovery turns into `interrupted` rather than silently treating it as done.
 * Missing counters keep the model's defaults.
 */
export function normalizeTeam(scope, input, now = Date.now()) {
  const key = scopeKey(scope)
  if (key.length === 0) return null
  const raw = isRecord(input) ? input : {}
  const sessionId = optionalText(raw.sessionId, MAX_SESSION)
  const objective = textOf(raw.objective, MAX_OBJECTIVE)
  const base = createTeam({
    sessionId,
    objective,
    config: isRecord(raw.config) ? raw.config : {},
  })
  const createdAt = stampOf(raw.createdAt, now)
  return {
    ...base,
    scope: key,
    sessionId,
    status: KNOWN_STATUS.has(raw.status) ? raw.status : base.status,
    objective,
    summary: optionalText(raw.summary, MAX_SUMMARY),
    error: optionalText(raw.error, MAX_ERROR),
    round: countOf(raw.round, base.round),
    generation: countOf(raw.generation, base.generation),
    dispatchRevision: countOf(raw.dispatchRevision, base.dispatchRevision),
    reviewedRevision: countOf(raw.reviewedRevision, base.reviewedRevision),
    coordinationRevision: countOf(raw.coordinationRevision, base.coordinationRevision),
    reviewedCoordinationRevision: countOf(raw.reviewedCoordinationRevision, base.reviewedCoordinationRevision),
    stalledWakes: countOf(raw.stalledWakes, base.stalledWakes),
    continuedRevision: raw.continuedRevision === null || raw.continuedRevision === undefined
      ? null
      : countOf(raw.continuedRevision, null),
    pendingTurn: isRecord(raw.pendingTurn) ? raw.pendingTurn : null,
    lastTurnKind: typeof raw.lastTurnKind === 'string' ? raw.lastTurnKind : null,
    lastWakeAt: countOf(raw.lastWakeAt, base.lastWakeAt),
    /** When a worker last settled; `markWorkerResult` advances it. */
    lastResultAt: countOf(raw.lastResultAt, 0),
    leadFailure: isRecord(raw.leadFailure) ? raw.leadFailure : null,
    timedOut: raw.timedOut === true,
    workers: Array.isArray(raw.workers) ? raw.workers.slice(0, MAX_WORKERS) : [],
    createdAt,
    updatedAt: stampOf(raw.updatedAt, createdAt),
  }
}

/**
 * Keep the newest `MAX_TEAMS` snapshots of a section, dropping anything that
 * is not an object under a usable scope key. Never throws.
 */
export function normalizeTeams(value, now = Date.now()) {
  if (!isRecord(value)) return {}
  const kept = []
  for (const [scope, row] of Object.entries(value)) {
    if (!isRecord(row)) continue
    const team = normalizeTeam(scope, row, now)
    if (team) kept.push([team.scope, team])
  }
  return Object.fromEntries(kept.slice(-MAX_TEAMS))
}

/** Parse the `team:`/`lead:`/`architect:` parts of a dispatch scope. */
export function teamScopeOwner(scope) {
  const owner = { teamProfileId: null, architectScope: null, leadSessionId: null }
  for (const part of String(scope ?? '').split('/')) {
    if (part.startsWith('team:') && part.length > 'team:'.length) owner.teamProfileId = part.slice('team:'.length)
    else if (part.startsWith('architect:') && part.length > 'architect:'.length) owner.architectScope = part.slice('architect:'.length)
    else if (part.startsWith('lead:') && part.length > 'lead:'.length) owner.leadSessionId = part.slice('lead:'.length)
  }
  return owner
}

/**
 * The dispatch scope one worker row belongs to, spelled the way
 * `src/tools.js::dispatchScopeOf` spells it: `team:<profile>`, then the
 * architect scope or the lead session. A row without either owner returns
 * `null`, because a result that cannot name its team must not invent one (the
 * task's "derive or do not write" rule). The worker id is deliberately not a
 * fallback here.
 */
export function workerScopeOf(worker) {
  if (!isRecord(worker)) return null
  const parts = []
  const teamProfileId = trimmedText(worker.teamProfileId, 64)
  if (teamProfileId !== null) parts.push(`team:${teamProfileId}`)
  const architectScope = trimmedText(worker.architectScope, 300)
  if (architectScope !== null) parts.push(`architect:${architectScope}`)
  else {
    const leadSessionId = trimmedText(worker.leadSessionId, 300)
    if (leadSessionId !== null) parts.push(`lead:${leadSessionId}`)
  }
  return parts.length > 0 ? parts.join('/') : null
}

/**
 * The workers a scope may finish. The scope carries the team profile and the
 * lead session (or external architect scope), so a team's rows are those whose
 * `leadSessionId`/`architectScope` own that scope and whose `teamProfileId`
 * does not name another team. A row without a team binding still belongs to
 * its lead. A scope with no owner only sees rows that no one owns, so one
 * session cannot finish another session's work by accident.
 */
export function selectTeamWorkers(workers, scope) {
  const owner = teamScopeOwner(scope)
  const rows = Array.isArray(workers) ? workers : []
  return rows.filter((worker) => {
    if (!isRecord(worker)) return false
    if (owner.teamProfileId !== null) {
      const teamProfileId = typeof worker.teamProfileId === 'string' ? worker.teamProfileId : null
      if (teamProfileId !== null && teamProfileId !== owner.teamProfileId) return false
    }
    if (owner.architectScope !== null) return worker.architectScope === owner.architectScope
    if (owner.leadSessionId !== null) return worker.leadSessionId === owner.leadSessionId
    // A team-only scope has no caller identity to compare: rows carrying a
    // lead or architect belong to it, while a wholly unowned legacy row stays
    // out. A bare `global` scope sees only unowned rows, so one session cannot
    // finish another session's work by accident.
    if (owner.teamProfileId !== null) return Boolean(worker.leadSessionId || worker.architectScope)
    return !worker.architectScope && !worker.leadSessionId
  })
}

/**
 * Map a persisted hub worker onto the orchestration model.
 *
 * - `idle` (and an already mapped `completed`) is settled: `completed`.
 * - `cancelled` means the user explicitly stopped it, which is the model's
 *   `abandoned` settlement; the turn may still be stopping, so the caller's
 *   running-session check stays meaningful.
 * - `failed` blocks until it is explicitly abandoned; a stored `abandoned`
 *   flag is kept.
 * - `running`, `queued` and `parked` are live work and block finish.
 * - `interrupted` has no live process but was never settled, so it maps to
 *   `failed` and blocks until the lead cancels or re-runs it.
 * - Anything else is treated as failed: an unknown status is never "done".
 */
export function mapWorkerForFinish(worker) {
  const raw = isRecord(worker) ? worker : {}
  const id = typeof raw.id === 'string' ? raw.id : null
  const name = typeof raw.name === 'string' && raw.name.length > 0 ? raw.name : (id ?? 'worker')
  const sessionId = typeof raw.sessionId === 'string'
    ? raw.sessionId
    : (typeof raw.session_id === 'string' ? raw.session_id : null)
  const base = { id, name, sessionId, abandoned: raw.abandoned === true }
  switch (raw.status) {
    case 'idle':
    case 'completed':
      return { ...base, status: WORKER_STATUS.completed }
    case 'cancelled':
      return { ...base, status: WORKER_STATUS.stopped, abandoned: true }
    case 'failed':
      return { ...base, status: WORKER_STATUS.failed }
    case 'running':
      return { ...base, status: WORKER_STATUS.running }
    case 'queued':
      return { ...base, status: WORKER_STATUS.queued }
    case 'parked':
      return { ...base, status: WORKER_STATUS.parked }
    case 'stopped':
      return { ...base, status: WORKER_STATUS.stopped }
    case 'waiting':
      return { ...base, status: WORKER_STATUS.waiting }
    case 'interrupted':
    default:
      return { ...base, status: WORKER_STATUS.failed }
  }
}

/** Short, stable label for a finish refusal: the id is always present. */
function describeWorker(worker) {
  const name = worker.name !== worker.id && worker.name ? `${worker.name} (${worker.id ?? 'worker'})` : (worker.id ?? worker.name)
  return `${name}: ${worker.status}`
}

/** Insert a snapshot and evict the oldest settled team over the cap. */
function insertTeam(teams, key, team) {
  const next = { ...teams, [key]: team }
  const scopes = Object.keys(next)
  if (scopes.length <= MAX_TEAMS) return next
  const victim = scopes.find((scope) => scope !== key && !ACTIVE_TEAM.has(next[scope].status))
    ?? scopes.find((scope) => scope !== key)
  if (victim) delete next[victim]
  return next
}

/**
 * Team snapshots backed by one store. All writes go through the store's
 * `teams` section, so a restart sees them; a store without that section
 * degrades to read-only behavior instead of failing a finish.
 */
export function createTeamState({ store, now = Date.now } = {}) {
  if (!store) throw new Error('createTeamState requires a store')
  const clock = typeof now === 'function' ? now : () => now

  function readTeams() {
    if (typeof store.getSection === 'function') {
      try {
        const raw = store.getSection(TEAM_SECTION)
        if (raw !== undefined) return normalizeTeams(raw, clock())
      } catch {
        // Fall through to the whole-state read (an older store may not know it).
      }
    }
    if (typeof store.get === 'function') {
      try {
        return normalizeTeams(store.get()?.[TEAM_SECTION], clock())
      } catch {
        // A store without a readable state section keeps the empty map.
      }
    }
    return {}
  }

  function writeTeams(value) {
    if (typeof store.setSection !== 'function') return false
    try {
      return store.setSection(TEAM_SECTION, value) !== undefined
    } catch (error) {
      // A host store predating the section keeps its in-memory behavior.
      if (typeof error?.message === 'string' && error.message.includes('unknown state section')) return false
      throw error
    }
  }

  /** Create the scope's snapshot on first use and refresh the fields a caller supplied. */
  function ensureTeam(scope, { sessionId, objective, config } = {}) {
    const key = scopeKey(scope)
    if (key.length === 0) throw new Error('team scope must be a non-empty string')
    const at = clock()
    const teams = readTeams()
    const current = teams[key]
    if (current) {
      const patch = {}
      if (sessionId !== undefined) patch.sessionId = sessionId
      if (objective !== undefined) patch.objective = objective
      if (config !== undefined) patch.config = config
      if (Object.keys(patch).length === 0) return current
      const next = normalizeTeam(key, {
        ...current,
        ...patch,
        createdAt: current.createdAt,
        updatedAt: at,
      }, at)
      if (JSON.stringify(next) === JSON.stringify(current)) return current
      writeTeams({ ...teams, [key]: next })
      return next
    }
    const created = normalizeTeam(key, {
      ...createTeam({ sessionId, objective, config }),
      createdAt: at,
      updatedAt: at,
    }, at)
    writeTeams(insertTeam(teams, key, created))
    return created
  }

  /**
   * Open a new objective on one dispatch scope. A **completed** snapshot is
   * reset instead of reused: the previous finish decision must not satisfy the
   * new objective, so the new round gets a new generation and dispatch
   * watermark, clears the completed settlement and marks every earlier result
   * reviewed. Any other status is the historical `ensureTeam` + running path:
   * refresh the supplied fields, clear the error and count one more round.
   */
  function startObjective(scope, { sessionId, objective } = {}) {
    const key = scopeKey(scope)
    if (key.length === 0) throw new Error('team scope must be a non-empty string')
    const at = clock()
    const teams = readTeams()
    const current = teams[key]
    if (current?.status === TEAM_STATUS.completed) {
      const dispatchRevision = countOf(current.dispatchRevision, 0) + 1
      const next = normalizeTeam(key, {
        ...current,
        status: TEAM_STATUS.running,
        generation: countOf(current.generation, 0) + 1,
        round: countOf(current.round, 1) + 1,
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(objective !== undefined ? { objective } : {}),
        summary: null,
        error: null,
        dispatchRevision,
        reviewedRevision: dispatchRevision,
        pendingTurn: null,
        stalledWakes: 0,
        continuedRevision: null,
        leadFailure: null,
        updatedAt: at,
      }, at)
      writeTeams(insertTeam(teams, key, next))
      return next
    }
    const base = current ?? normalizeTeam(key, {
      ...createTeam({ sessionId, objective }),
      createdAt: at,
      updatedAt: at,
    }, at)
    const next = normalizeTeam(key, {
      ...base,
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(objective !== undefined ? { objective } : {}),
      status: TEAM_STATUS.running,
      round: current ? countOf(current.round, 1) + 1 : countOf(base.round, 1),
      error: null,
      createdAt: base.createdAt,
      updatedAt: at,
    }, at)
    writeTeams(insertTeam(teams, key, next))
    return next
  }

  /**
   * Advance the scope's dispatch watermark. A successful worker start or
   * follow-up (and every `run_parallel` assignment that actually ran) records
   * one dispatch, so a review or a finish can point at a revision. A scope that
   * was never ensured gets a fresh `running` snapshot, because a lead without
   * an architect still has to see the work it dispatched. `count` 0 writes
   * nothing and returns the current snapshot (or `null`).
   */
  function markDispatch(scope, { count = 1, sessionId } = {}) {
    const key = scopeKey(scope)
    if (key.length === 0) return null
    const requested = Number(count)
    const increment = Number.isFinite(requested) && requested > 0 ? Math.min(Math.trunc(requested), 1_000) : 0
    const teams = readTeams()
    const current = teams[key]
    if (increment <= 0) return current ?? null
    const at = clock()
    const ownerSession = typeof sessionId === 'string' && sessionId.length > 0
      ? sessionId
      : (teamScopeOwner(key).leadSessionId ?? null)
    if (!current) {
      const created = normalizeTeam(key, {
        ...createTeam({ sessionId: ownerSession }),
        dispatchRevision: increment,
        createdAt: at,
        updatedAt: at,
      }, at)
      writeTeams(insertTeam(teams, key, created))
      return created
    }
    const next = normalizeTeam(key, {
      ...current,
      ...(ownerSession !== null ? { sessionId: ownerSession } : {}),
      // More work was dispatched, so a `waiting` team is live again. Every
      // other status keeps its value: a dispatch never completes, pauses or
      // fails a team.
      status: projectTurnStart(current)?.status ?? current.status,
      dispatchRevision: countOf(current.dispatchRevision, 0) + increment,
      updatedAt: at,
    }, at)
    writeTeams({ ...teams, [key]: next })
    return next
  }

  /**
   * Project one lead-turn end onto the scope. A `running` snapshot whose store
   * rows still hold unsettled work becomes `waiting`; a team whose workers all
   * settled keeps its status (the finish/review path is unchanged), and a
   * completed/paused/failed/interrupted snapshot is never rewritten. Only the
   * status and `updatedAt` are written. `null` means "no projection".
   */
  function markTurnEnd(scope) {
    const key = scopeKey(scope)
    if (key.length === 0) return null
    const teams = readTeams()
    const current = teams[key]
    if (!current) return null
    const next = projectTurnEnd(current, { hasUnsettled: workersForScope(key).some(isUnsettledWorker) })
    if (!next) return null
    const at = clock()
    const saved = normalizeTeam(key, { ...next, updatedAt: at }, at)
    writeTeams({ ...teams, [key]: saved })
    return saved
  }

  /**
   * Project one lead-turn start onto the scope: a `waiting` team is running
   * again. Like every other turn-boundary write this is status-only, and an
   * unknown/invalid scope or a missing snapshot answers `null`.
   */
  function markTurnStart(scope) {
    const key = scopeKey(scope)
    if (key.length === 0) return null
    const teams = readTeams()
    const current = teams[key]
    if (!current) return null
    const next = projectTurnStart(current)
    if (!next) return null
    const at = clock()
    const saved = normalizeTeam(key, { ...next, updatedAt: at }, at)
    writeTeams({ ...teams, [key]: saved })
    return saved
  }

  /**
   * Advance the scope's coordination watermark: a team note or message was just
   * written, so an idle lead with running workers should get its one `update`
   * wake. Only an existing snapshot is touched (a board nobody dispatched on has
   * nothing to wake); `delta` 0 writes nothing and answers the current row.
   */
  function markCoordination(scope, { delta = 1 } = {}) {
    const key = scopeKey(scope)
    if (key.length === 0) return null
    const requested = Number(delta)
    const increment = Number.isFinite(requested) && requested > 0 ? Math.min(Math.trunc(requested), 1_000) : 0
    const teams = readTeams()
    const current = teams[key]
    if (increment <= 0) return current ?? null
    if (!current || current.status === TEAM_STATUS.completed) return null
    const at = clock()
    const next = normalizeTeam(key, {
      ...current,
      coordinationRevision: countOf(current.coordinationRevision, 0) + increment,
      updatedAt: at,
    }, at)
    writeTeams({ ...teams, [key]: next })
    return next
  }

  /**
   * Advance the scope's dispatch watermark after one worker settled, failed or
   * was cancelled, and record when it happened. `nextAction` compares this
   * watermark (and each worker's `resultRevision`) with `reviewedRevision`, so a
   * bumped snapshot is what actually turns a failure or a settled batch into a
   * wake. Only an existing, unfinished snapshot is written; a scope with no
   * snapshot never dispatched through the team path.
   */
  function markWorkerResult(scope) {
    const key = scopeKey(scope)
    if (key.length === 0) return null
    const teams = readTeams()
    const current = teams[key]
    if (!current || current.status === TEAM_STATUS.completed) return null
    const at = clock()
    const next = normalizeTeam(key, {
      ...current,
      dispatchRevision: countOf(current.dispatchRevision, 0) + 1,
      lastResultAt: at,
      updatedAt: at,
    }, at)
    writeTeams({ ...teams, [key]: next })
    return next
  }

  /** The scope's snapshot, or `null` when it has never been created. */
  function getTeam(scope) {
    const key = scopeKey(scope)
    if (key.length === 0) return null
    return readTeams()[key] ?? null
  }

  /**
   * Every stored snapshot, newest first. Ties on `updatedAt` fall back to the
   * scope so a caller gets a stable order. The rows are fresh copies from
   * `readTeams`, so a caller may keep or mutate its list safely.
   */
  function listTeams() {
    return Object.values(readTeams())
      .sort((left, right) => (right.updatedAt - left.updatedAt) || left.scope.localeCompare(right.scope))
  }

  /**
   * The newest snapshot bound to one host session, or `null`. A team can be
   * stored under several scopes for the same session (an older lead scope and
   * a newer architect scope, say); `listTeams` already orders them, so the
   * first match is the latest write.
   */
  function teamForSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return null
    return listTeams().find((team) => team.sessionId === sessionId) ?? null
  }

  /** Merge a patch into an existing snapshot; a missing scope is not created. */
  function updateTeam(scope, patch) {
    const key = scopeKey(scope)
    if (key.length === 0) return null
    const teams = readTeams()
    const current = teams[key]
    if (!current) return null
    const at = clock()
    const next = normalizeTeam(key, {
      ...current,
      ...(isRecord(patch) ? patch : {}),
      scope: key,
      createdAt: current.createdAt,
      updatedAt: at,
    }, at)
    writeTeams({ ...teams, [key]: next })
    return next
  }

  /**
   * Finish the scope: every worker must be completed (hub `idle`) or
   * abandoned (hub `cancelled`). A failed, running, queued, parked or
   * interrupted worker blocks, and a cancelled worker whose turn is still
   * stopping gets the dedicated refusal. On success the snapshot becomes
   * `completed`, keeps the summary, clears the error, and advances
   * `dispatchRevision` by one.
   *
   * `opts`: `runningSessionIds` (Set/array), `stoppingTurns` (worker ids that
   * are winding down), and `hasRunningTurn(worker)` for the hub's live turn.
   */
  function finishTeam(scope, summary, workers = [], opts = {}) {
    const key = scopeKey(scope)
    if (key.length === 0) return { ok: false, errors: ['team scope must be a non-empty string'], unsettled: [] }
    const text = typeof summary === 'string' ? summary.trim() : ''
    if (text.length === 0) return { ok: false, errors: ['summary must be a non-empty string'], unsettled: [] }

    const teams = readTeams()
    // Finish is a one-way decision: a second call must not rewrite the summary
    // or advance the revisions of an already completed team. A new objective
    // is opened through `startObjective`, never through another finish.
    if (teams[key]?.status === TEAM_STATUS.completed) {
      return { ok: false, errors: [alreadyCompletedError(key)], unsettled: [], alreadyCompleted: true }
    }

    const list = Array.isArray(workers) ? workers.filter(isRecord) : []
    const mapped = list.map(mapWorkerForFinish)
    const running = setOf(opts.runningSessionIds)
    const stoppingIds = setOf(opts.stoppingTurns)
    const hasRunningTurn = typeof opts.hasRunningTurn === 'function' ? opts.hasRunningTurn : null
    const at = stampOf(opts.now, clock())
    const stopping = []
    for (let index = 0; index < list.length; index += 1) {
      const raw = list[index]
      const worker = mapped[index]
      const settled = worker.status === WORKER_STATUS.completed || worker.abandoned === true
      const sessionRunning = worker.sessionId !== null && running.has(worker.sessionId)
      const explicitlyStopping = (raw.status === 'running' || raw.status === 'cancelled')
        && (stoppingIds.has(raw.id) || (worker.sessionId !== null && stoppingIds.has(worker.sessionId)))
      const cancelRunning = raw.status === 'cancelled' && hasRunningTurn?.(raw) === true
      if ((settled && sessionRunning) || explicitlyStopping || cancelRunning) stopping.push(worker)
    }
    if (stopping.length > 0) {
      return {
        ok: false,
        errors: [FINISH_STOPPING_ERROR, `Still stopping: ${stopping.map(describeWorker).join(', ')}`],
        stopping,
      }
    }

    const verdict = assertFinishable(mapped, { runningSessionIds: running })
    if (!verdict.ok) {
      const unsettled = mapped.filter((worker) => worker.status !== WORKER_STATUS.completed && worker.abandoned !== true)
      const errors = [...verdict.errors]
      if (unsettled.length > 0) errors.push(`Still unsettled: ${unsettled.map(describeWorker).join(', ')}`)
      return { ok: false, errors, unsettled }
    }

    const base = teams[key] ?? normalizeTeam(key, {
      ...createTeam({ sessionId: opts.sessionId }),
      createdAt: at,
      updatedAt: at,
    }, at)
    const next = normalizeTeam(key, {
      ...base,
      status: TEAM_STATUS.completed,
      summary: text,
      error: null,
      dispatchRevision: countOf(base.dispatchRevision, 0) + 1,
      pendingTurn: null,
      workers: mapped,
      updatedAt: at,
    }, at)
    writeTeams(insertTeam(teams, key, next))
    return { ok: true, team: next }
  }

  /**
   * Startup recovery: a team that was running or waiting in the previous
   * process is now `interrupted`, with a fresh generation and no reserved
   * lead turn. Completed, paused, failed and ready snapshots are untouched.
   */
  function recoverTeams(at = clock()) {
    const stamp = stampOf(at, clock())
    const teams = readTeams()
    const scopes = []
    for (const [scope, team] of Object.entries(teams)) {
      if (team.status !== TEAM_STATUS.running && team.status !== TEAM_STATUS.waiting) continue
      teams[scope] = normalizeTeam(scope, {
        ...team,
        status: TEAM_STATUS.interrupted,
        generation: countOf(team.generation, 0) + 1,
        pendingTurn: null,
        error: RESTART_ERROR,
        updatedAt: stamp,
      }, stamp)
      scopes.push(scope)
    }
    if (scopes.length > 0) writeTeams(teams)
    return { count: scopes.length, scopes }
  }

  /** Drop one snapshot; `true` when it existed. */
  function clearTeam(scope) {
    const key = scopeKey(scope)
    if (key.length === 0) return false
    const teams = readTeams()
    if (!Object.hasOwn(teams, key)) return false
    delete teams[key]
    writeTeams(teams)
    return true
  }

  /**
   * Apply one control transition to an existing snapshot. A completed team is
   * frozen: pause, stop and resume all answer `null` without touching it. A
   * paused team can be paused, stopped or resumed again.
   */
  function controlTeam(scope, change) {
    const key = scopeKey(scope)
    if (key.length === 0) return null
    const teams = readTeams()
    const current = teams[key]
    if (!current || current.status === TEAM_STATUS.completed) return null
    const at = clock()
    const next = normalizeTeam(key, {
      ...change(current),
      scope: key,
      createdAt: current.createdAt,
      updatedAt: at,
    }, at)
    writeTeams({ ...teams, [key]: next })
    return next
  }

  /** Pause a team: `paused`, one new generation, no reserved lead turn. */
  function pauseTeam(scope, reason) {
    return controlTeam(scope, (team) => pauseSnapshot(team, reason))
  }

  /** Stop a team: the pause shape with the stop sentence as its error. */
  function stopTeam(scope, reason) {
    return controlTeam(scope, (team) => stopSnapshot(team, reason))
  }

  /** Whether one stored worker row still needs a finish/review decision. */
  function isUnsettledWorker(worker) {
    const mapped = mapWorkerForFinish(worker)
    return mapped.status !== WORKER_STATUS.completed && mapped.abandoned !== true
  }

  /** The stored worker rows this scope owns, tolerant of a store without them. */
  function workersForScope(key) {
    try {
      if (typeof store.listWorkers !== 'function') return []
      const rows = store.listWorkers(60)
      return selectTeamWorkers(Array.isArray(rows) ? rows : [], key)
    } catch {
      return []
    }
  }

  /**
   * Put the scope's stopped workers back in the queue. `failed`/`interrupted`
   * consume one attempt (they are real retries); an explicit `cancelled` does
   * not. Each requeued row drops its error, watchdog/nudge/failover markers and
   * stale run id, and gets a `queuedStart` so the existing start/drain path can
   * relaunch it without replaying per-turn argv.
   *
   * The timeout chain is `queuedStart.timeoutMs` (a still-queued row), then
   * `lastTimeoutMs` (the last real turn, kept through a cancel/interrupt/failed
   * settlement), then `DEFAULT_TIMEOUT_MS`. Before this field existed a cancel
   * nulled `queuedStart`, so a `--timeout 60` worker silently resumed with the
   * ten-minute default.
   */
  function requeueWorkersForScope(key, at) {
    const requeued = []
    for (const worker of workersForScope(key)) {
      if (worker.abandoned || !REQUEUE_WORKER_STATUS.has(worker.status)) continue
      if (typeof worker.id !== 'string' || worker.id.length === 0) continue
      const retry = worker.status === 'failed' || worker.status === 'interrupted'
      const timeoutMs = timeoutWithinBounds(worker.queuedStart?.timeoutMs)
        ?? timeoutWithinBounds(worker.lastTimeoutMs)
        ?? DEFAULT_TIMEOUT_MS
      const patch = {
        status: 'queued',
        attempt: attemptOf(worker.attempt) + (retry ? 1 : 0),
        abandoned: false,
        error: null,
        runId: null,
        // A requeued row remembers the timeout it will launch with, so a
        // cancel-before-launch still has history for the next resume.
        lastTimeoutMs: timeoutMs,
        queuedStart: { timeoutMs, needsOriginalArgs: false },
        failovers: 0,
        failover: null,
        failoverPending: false,
        nudged: false,
        resumePrompt: null,
        timedOut: false,
        updatedAt: at,
      }
      try {
        const updated = typeof store.updateWorker === 'function'
          ? store.updateWorker(worker.id, patch)
          : null
        if (updated) requeued.push(updated)
      } catch {
        // A store that refuses one row must not abort the resume of the others.
      }
    }
    return requeued
  }

  /**
   * Resume a paused/failed/interrupted team.
   *
   * Besides the snapshot transition (`running`, one new generation, a bumped
   * dispatch watermark, cleared summary/error/pendingTurn/stalledWakes/
   * continuedRevision/leadFailure), this reads the scope's workers and puts the
   * `cancelled`/`failed`/`interrupted` ones back to `queued` so the existing
   * start/drain path can relaunch them. `reviewedRevision` is kept on purpose:
   * the bumped dispatch watermark then makes the new results due once, and the
   * pump reviews them naturally. A completed team stays frozen.
   */
  function resumeTeam(scope) {
    const key = scopeKey(scope)
    if (key.length === 0) return null
    const teams = readTeams()
    const current = teams[key]
    if (!current || current.status === TEAM_STATUS.completed) return null
    const at = clock()
    requeueWorkersForScope(key, at)
    const next = normalizeTeam(key, {
      ...resumeSnapshot(current),
      scope: key,
      createdAt: current.createdAt,
      updatedAt: at,
    }, at)
    writeTeams({ ...teams, [key]: next })
    return next
  }

  return {
    ensureTeam,
    startObjective,
    getTeam,
    listTeams,
    teamForSession,
    updateTeam,
    markDispatch,
    markTurnStart,
    markTurnEnd,
    markCoordination,
    markWorkerResult,
    finishTeam,
    pauseTeam,
    stopTeam,
    resumeTeam,
    recoverTeams,
    clearTeam,
    selectTeamWorkers,
  }
}
