/**
 * Pure team and worker state for the PandaCode orchestration core.
 *
 * These rules are extracted from PandaCode 0.3.100 `architect.rs` (`active`,
 * `stoppable`, `unsettled`, `holds`, `overlaps`, `conflicts`, `within`,
 * `queue_reason`, settlement, `settle_children`, `finish_team`). They never
 * read the host, touch the filesystem, or mutate their arguments.
 */

export const TEAM_STATUS = Object.freeze({
  ready: 'ready',
  running: 'running',
  waiting: 'waiting',
  paused: 'paused',
  completed: 'completed',
  failed: 'failed',
  interrupted: 'interrupted',
})

export const WORKER_STATUS = Object.freeze({
  queued: 'queued',
  running: 'running',
  waiting: 'waiting',
  parked: 'parked',
  completed: 'completed',
  failed: 'failed',
  stopped: 'stopped',
})

const ACTIVE_TEAM = new Set([TEAM_STATUS.running, TEAM_STATUS.waiting])
const HOLDING_WORKER = new Set([
  WORKER_STATUS.running,
  WORKER_STATUS.waiting,
  WORKER_STATUS.parked,
])
const ACTIVE_WORKER = new Set([WORKER_STATUS.running, WORKER_STATUS.waiting])
const SETTLED_WORKER = new Set([
  WORKER_STATUS.completed,
  WORKER_STATUS.failed,
  WORKER_STATUS.stopped,
])

const DEPENDENCY_DETAIL = 'Waiting for a dependency'
const SLOT_DETAIL = 'Waiting for an available worker slot'
const FINISH_UNSETTLED_ERROR = 'Every worker must complete or be explicitly abandoned before finishing. Follow up or cancel failed work with a reason.'
const FINISH_STOPPING_ERROR = 'A cancelled worker is still stopping. End your turn without retrying; PandaCode returns to you once it has stopped.'

function list(value) {
  return Array.isArray(value) ? value : []
}

function parentIdOf(worker) {
  if (!worker) return null
  if (worker.parentWorker !== undefined && worker.parentWorker !== null) return worker.parentWorker
  if (worker.parentWorkerId !== undefined && worker.parentWorkerId !== null) return worker.parentWorkerId
  if (worker.parent_worker !== undefined && worker.parent_worker !== null) return worker.parent_worker
  return null
}

function hasId(worker) {
  return worker?.id !== undefined && worker?.id !== null
}

function isParentChild(left, right) {
  if (!left || !right) return false
  const leftParent = parentIdOf(left)
  const rightParent = parentIdOf(right)
  return (hasId(left) && rightParent === left.id)
    || (hasId(right) && leftParent === right.id)
}

/** Normalize a path for overlap checks: slashes, `./`, trailing `/`, case. */
function overlapPath(value) {
  if (typeof value !== 'string') return ''
  let path = value.trim().replace(/\\/g, '/')
  while (path.startsWith('./')) path = path.slice(2)
  path = path.replace(/\/+$/, '')
  return path.toLowerCase()
}

/** Normalize a path for containment checks. PandaCode keeps this case-sensitive. */
function scopePath(value) {
  if (typeof value !== 'string') return ''
  let path = value.trim().replace(/\\/g, '/')
  while (path.startsWith('./')) path = path.slice(2)
  return path.replace(/\/+$/, '')
}

function overlapParts(value) {
  const path = overlapPath(value)
  return path ? path.split('/').filter(Boolean) : []
}

function scopeParts(value) {
  const path = scopePath(value)
  return path ? path.split('/').filter(Boolean) : []
}

function startsWithParts(path, root) {
  return root.length <= path.length && root.every((part, index) => path[index] === part)
}

function unionWorkers(team, ctx) {
  const workers = []
  const seen = new Set()
  for (const worker of [...list(team?.workers), ...list(ctx?.activeWorkers)]) {
    if (!worker || seen.has(worker)) continue
    seen.add(worker)
    workers.push(worker)
  }
  return workers
}

/**
 * The snapshot a new objective starts with. `config` is kept as supplied so a
 * caller can use the same object for limits and staffing.
 */
export function createTeam({ sessionId, objective = '', config = {} } = {}) {
  return {
    sessionId: sessionId ?? null,
    objective: objective ?? '',
    config: config ?? {},
    status: TEAM_STATUS.running,
    round: 1,
    revision: 0,
    generation: 0,
    dispatchRevision: 0,
    reviewedRevision: 0,
    coordinationRevision: 0,
    reviewedCoordinationRevision: 0,
    stalledWakes: 0,
    continuedRevision: null,
    pendingTurn: null,
    lastTurnKind: null,
    lastWakeAt: 0,
    leadFailure: null,
    timedOut: false,
    workers: [],
    summary: null,
    error: null,
  }
}

export function isActive(team) {
  return ACTIVE_TEAM.has(team?.status)
}

/** Only live work and a parked parent reserve their declared write scope. */
export function holds(worker) {
  if (!worker || worker.readOnly === true) return false
  return HOLDING_WORKER.has(worker.status)
}

/** Any non-empty scope is a whole-checkout reservation. */
export function overlaps(left, right) {
  const leftFiles = list(left)
  const rightFiles = list(right)
  if (leftFiles.length === 0 || rightFiles.length === 0) return true
  const leftPaths = leftFiles.map(overlapParts)
  const rightPaths = rightFiles.map(overlapParts)
  if (leftPaths.length === 0 || rightPaths.length === 0) return true
  return leftPaths.some((a) => rightPaths.some((b) => (
    a.length === 0
    || b.length === 0
    || startsWithParts(a, b)
    || startsWithParts(b, a)
  )))
}

/** Writable, overlapping work conflicts unless one worker is the other's parent. */
export function conflicts(left, right) {
  if (!left || !right) return false
  if (left.readOnly === true || right.readOnly === true) return false
  if (isParentChild(left, right)) return false
  return overlaps(left.files, right.files)
}

/**
 * A child's write scope must sit inside its parent's. An empty parent scope is
 * the whole checkout. A read-only parent may only start read-only children;
 * callers pass the child's flag as the optional fourth argument.
 */
export function withinScope(parentFiles, childFiles, parentReadOnly = false, childReadOnly = false) {
  if (parentReadOnly === true && childReadOnly !== true) return false
  const parents = list(parentFiles)
  if (parents.length === 0) return true
  const children = list(childFiles)
  if (children.length === 0) return false
  const parentParts = parents.map(scopeParts).filter((parts) => parts.length > 0)
  if (parentParts.length === 0) return true
  return children.every((file) => {
    const parts = scopeParts(file)
    if (parts.length === 0 || parts.includes('..')) return false
    return parentParts.some((parent) => startsWithParts(parts, parent))
  })
}

/** Work that still needs a process or a parent review. */
export function unsettled(worker) {
  if (!worker) return false
  if (worker.abandoned === true) return false
  return !SETTLED_WORKER.has(worker.status)
}

/**
 * Why a queued worker cannot start. The order is dependency, parallel slot,
 * then a writable file holder, matching the worker card and the scheduler.
 */
export function queueReason(worker, team, ctx = {}) {
  const none = { kind: null, detail: null }
  if (!worker || worker.status !== WORKER_STATUS.queued) return none

  const workers = unionWorkers(team, ctx)
  const dependsOn = list(worker.dependsOn)
  if (dependsOn.some((id) => !workers.some((other) => other.id === id
    && other.status === WORKER_STATUS.completed))) {
    return { kind: 'dependency', detail: DEPENDENCY_DETAIL }
  }

  const declaredActive = Number(ctx.activeCount)
  const activeCount = Number.isFinite(declaredActive) && declaredActive >= 0
    ? declaredActive
    : workers.filter((other) => ACTIVE_WORKER.has(other.status)).length
  const declaredLimit = Number(ctx.maxParallel ?? team?.config?.maxParallel ?? 0)
  const maxParallel = Number.isFinite(declaredLimit) && declaredLimit > 0 ? declaredLimit : 0
  if (maxParallel > 0 && activeCount >= maxParallel) {
    return { kind: 'slot', detail: SLOT_DETAIL }
  }

  if (worker.readOnly === true) return none
  const blocker = workers.find((other) => other !== worker
    && (other.id === undefined || worker.id === undefined || other.id !== worker.id)
    && holds(other)
    && conflicts(worker, other))
  if (!blocker) return none
  const name = typeof blocker.name === 'string' && blocker.name.trim() ? blocker.name : (blocker.id ?? 'another worker')
  return {
    kind: 'files',
    detail: `Waiting for ${name} to finish editing shared files`,
  }
}

/** Dependency eligibility only. Quota and file conflicts belong to the scheduler. */
export function eligible(worker, team, ctx) {
  if (!worker || worker.status !== WORKER_STATUS.queued || worker.abandoned === true) return false
  const workers = unionWorkers(team, ctx)
  return list(worker.dependsOn).every((id) => workers.some((other) => other.id === id
    && other.status === WORKER_STATUS.completed))
}

/**
 * Settle a worker run. A silent first run is queued for one nudge; a silent
 * second run fails with the reason the caller can show. `replied` clears the
 * nudge, so a later silent run gets its own single retry.
 */
export function classifySettlement({
  successful = false,
  stopped = false,
  timedOut = false,
  waitingOnChildren = false,
  replied = false,
  ranTools = false,
  nudged = false,
} = {}) {
  const silent = successful === true && stopped !== true && replied !== true
  let nextNudged = nudged === true
  if (replied === true) nextNudged = false

  if (timedOut === true) {
    return { status: WORKER_STATUS.failed, nudged: nextNudged, errorKind: 'timed-out' }
  }
  if (stopped === true) {
    return { status: WORKER_STATUS.stopped, nudged: nextNudged, errorKind: 'stopped' }
  }
  if (successful === true && waitingOnChildren === true) {
    return { status: WORKER_STATUS.parked, nudged: nextNudged, errorKind: null }
  }
  if (silent && !nextNudged) {
    return { status: WORKER_STATUS.queued, nudged: true, errorKind: null }
  }
  if (silent) {
    return {
      status: WORKER_STATUS.failed,
      nudged: nextNudged,
      errorKind: ranTools === true ? 'no-report' : 'empty-reply',
    }
  }
  if (successful === true) {
    return { status: WORKER_STATUS.completed, nudged: nextNudged, errorKind: null }
  }
  return { status: WORKER_STATUS.failed, nudged: nextNudged, errorKind: 'failed' }
}

function runningIdsOf(value) {
  if (value instanceof Set) return value
  if (Array.isArray(value)) return new Set(value)
  return new Set()
}

function sessionOf(worker) {
  return worker?.sessionId ?? worker?.session_id ?? null
}

/**
 * Finish is allowed only when every worker is completed or abandoned. A
 * cancelled worker whose process is still stopping gets the dedicated error
 * so the lead ends its turn instead of retrying finish.
 */
export function assertFinishable(workers, { runningSessionIds } = {}) {
  const all = list(workers)
  const running = runningIdsOf(runningSessionIds)
  const settled = all.every((worker) => worker.status === WORKER_STATUS.completed || worker.abandoned === true)

  if (settled) {
    const stopping = all.some((worker) => {
      const sessionId = sessionOf(worker)
      return sessionId !== null && running.has(sessionId)
    })
    return stopping
      ? { ok: false, errors: [FINISH_STOPPING_ERROR] }
      : { ok: true, errors: [] }
  }

  return { ok: false, errors: [FINISH_UNSETTLED_ERROR] }
}

/**
 * Settle a stopped parent's unfinished children. Only `unsettled` children
 * change; completed, failed, stopped, and already abandoned rows are left for
 * the parent's explicit report. Existing child errors are preserved after the
 * parent reason. Returns a new array (untouched rows keep their identity).
 */
export function settleChildren(workers, parentId, reason) {
  const parent = parentId
  const text = typeof reason === 'string' ? reason.trim() : ''
  return list(workers).map((worker) => {
    if (!worker || parentIdOf(worker) !== parent) return worker
    if (!unsettled(worker)) return worker
    const previous = typeof worker.error === 'string' ? worker.error : ''
    const error = [text, previous].filter(Boolean).join(' ').slice(0, 1024) || 'Stopped with its parent worker.'
    return {
      ...worker,
      status: WORKER_STATUS.stopped,
      abandoned: true,
      error,
    }
  })
}
