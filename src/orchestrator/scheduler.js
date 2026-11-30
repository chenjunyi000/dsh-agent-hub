/**
 * The next orchestration action for one team.
 *
 * `nextAction` follows PandaCode 0.3.100 `team_action` branch order:
 * blocked sub-workers, worker launches, a reserved lead turn, the stalled
 * breaker, lead retry gating, failure/coordination wakes, idle dependency
 * resolution, then ready/continue/paused/review. It is a decision function:
 * the caller applies state with the helpers below.
 */
import {
  WORKER_STATUS,
  conflicts,
  eligible,
  holds,
  unsettled,
} from './model.js'

export const STALLED_WAKE_LIMIT = 8
export const WAKE_WINDOW_MS = 60 * 1000

const TERMINAL_DEPENDENCY = new Set([WORKER_STATUS.failed, WORKER_STATUS.stopped])

function list(value) {
  return Array.isArray(value) ? value : []
}

function count(value) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
}

function parentIdOf(worker) {
  if (!worker) return null
  if (worker.parentWorker !== undefined && worker.parentWorker !== null) return worker.parentWorker
  if (worker.parentWorkerId !== undefined && worker.parentWorkerId !== null) return worker.parentWorkerId
  if (worker.parent_worker !== undefined && worker.parent_worker !== null) return worker.parent_worker
  return null
}

function childOf(worker, parentId) {
  return parentIdOf(worker) === parentId
}

function runningSetOf(value) {
  if (value instanceof Set) return value
  if (Array.isArray(value)) return new Set(value)
  return new Set()
}

function sessionOf(worker) {
  return worker?.sessionId ?? worker?.session_id ?? null
}

function isRunningWorker(worker, running) {
  if (!worker) return false
  if (worker.status === WORKER_STATUS.running || worker.status === WORKER_STATUS.waiting) return true
  const sessionId = sessionOf(worker)
  return sessionId !== null && running.has(sessionId)
}

function leadIsRunning(team, running) {
  return team?.sessionId !== undefined
    && team?.sessionId !== null
    && running.has(team.sessionId)
}

function activeCountOf(team, ctx, running) {
  const declared = Number(ctx?.activeCount)
  if (Number.isFinite(declared) && declared >= 0) return declared
  return list(team?.workers).filter((worker) => isRunningWorker(worker, running)).length
}

function parallelLimitOf(team, ctx) {
  const raw = Number(ctx?.maxParallel ?? team?.config?.maxParallel ?? 0)
  if (raw === Infinity) return Infinity
  if (!Number.isFinite(raw) || raw <= 0) return 0
  return raw
}

function blockedQueued(team, direct) {
  const workers = list(team?.workers)
  return workers.filter((worker) => {
    if (!worker || worker.status !== WORKER_STATUS.queued || worker.abandoned === true) return false
    const hasParent = parentIdOf(worker) !== null
    if (direct === hasParent) return false
    return list(worker.dependsOn).some((id) => workers.some((other) => other.id === id
      && TERMINAL_DEPENDENCY.has(other.status)))
  })
}

function sameScopeConflict(worker, other) {
  return other !== worker
    && (worker.id === undefined || other.id === undefined || worker.id !== other.id)
    && conflicts(worker, other)
}

function resumable(team, worker, running) {
  if (!worker || worker.status !== WORKER_STATUS.parked || worker.abandoned === true) return false
  const workers = list(team?.workers)
  if (workers.some((other) => childOf(other, worker.id) && unsettled(other))) return false
  return !workers.some((other) => isRunningWorker(other, running) && sameScopeConflict(worker, other))
}

function newWorkerClear(team, worker) {
  return !list(team?.workers).some((other) => holds(other) && sameScopeConflict(worker, other))
}

function crossTeamBlocked(ctx, worker) {
  if (typeof ctx?.isCrossTeamBlocked !== 'function') return false
  return ctx.isCrossTeamBlocked(worker) === true
}

function retryIsHeld(team, now) {
  const failure = team?.leadFailure
  if (!failure) return false
  const until = Number(failure.heldUntil ?? failure.until ?? failure.resetAt)
  if (Number.isFinite(until) && until > now) return true
  const lastWakeAt = Number(team.lastWakeAt)
  const since = now - (Number.isFinite(lastWakeAt) ? lastWakeAt : 0)
  return since >= 0 && since < WAKE_WINDOW_MS
}

function directFailureDue(team) {
  const reviewed = count(team?.reviewedRevision)
  return list(team?.workers).some((worker) => parentIdOf(worker) === null
    && worker.status === WORKER_STATUS.failed
    && worker.abandoned !== true
    && count(worker.resultRevision) > reviewed)
}

/**
 * Decide the next action without changing the team.
 *
 * `ctx` supplies `now`, the host's running session IDs, the current worker
 * count and parallel limit, and an optional cross-team scope guard.
 */
export function nextAction(team, ctx = {}) {
  const workers = list(team?.workers)
  const now = Number.isFinite(Number(ctx.now)) ? Number(ctx.now) : Date.now()
  const running = runningSetOf(ctx.runningSessionIds)
  const activeCount = activeCountOf(team, ctx, running)
  const activeWorkers = workers.some((worker) => isRunningWorker(worker, running))
  const hasRunning = activeCount > 0 || activeWorkers
  const leadRunning = leadIsRunning(team, running)

  // 1. Blocked sub-workers fail before new work is considered.
  const blockedChildren = blockedQueued(team, false)
  if (blockedChildren.length > 0) {
    return { kind: 'failBlocked', workerIds: blockedChildren.map((worker) => worker.id) }
  }

  // 2. Under the parallel limit, start a new worker or resume a parked parent.
  const limit = parallelLimitOf(team, ctx)
  if (limit === 0 || activeCount < limit) {
    for (const worker of workers) {
      let reason = null
      if (worker.status === WORKER_STATUS.parked) {
        if (resumable(team, worker, running)) reason = 'resume'
      } else if (eligible(worker, team, ctx) && newWorkerClear(team, worker)) {
        reason = 'new'
      }
      if (reason && !crossTeamBlocked(ctx, worker)) {
        return { kind: 'launch', workerId: worker.id, reason }
      }
    }
  }

  // 3. A pending user/lead turn is reserved once, then launched by the caller.
  if (!leadRunning && team?.pendingTurn) {
    return team.pendingTurn.reserved === true ? null : { kind: 'reserveLead' }
  }

  // 4. At the no-progress limit, wakes wait while workers are still running.
  if (hasRunning && count(team?.stalledWakes) >= STALLED_WAKE_LIMIT) {
    return { kind: 'hold', reason: 'stalled' }
  }

  // 5. A failed lead turn is retried only after its window/reset clears.
  if (retryIsHeld(team, now)) return null

  // 6. A direct worker failure wakes the idle lead immediately.
  if (hasRunning && !leadRunning && directFailureDue(team)) {
    return { kind: 'lead', wake: 'failed', promptKind: 'failed' }
  }

  // 7. New team messages wake an idle lead for running workers at most once a minute.
  const lastWakeAt = count(team?.lastWakeAt)
  if (hasRunning
    && !leadRunning
    && count(team?.coordinationRevision) > count(team?.reviewedCoordinationRevision)
    && now - lastWakeAt >= WAKE_WINDOW_MS) {
    return { kind: 'lead', wake: 'coordination', promptKind: 'update' }
  }

  // Workers are still live; the lead has nothing to review yet.
  if (hasRunning) return null
  if (leadRunning) return null

  // 8. Idle: resolve blocked direct workers before deciding the team is done.
  const blockedDirect = blockedQueued(team, true)
  if (blockedDirect.length > 0) {
    return { kind: 'failBlocked', workerIds: blockedDirect.map((worker) => worker.id) }
  }
  if (workers.some((worker) => unsettled(worker))) return null

  const dispatchRevision = count(team?.dispatchRevision)
  const reviewedRevision = count(team?.reviewedRevision)

  // 9. The lead answered the user without delegating: that turn is finished.
  if (dispatchRevision <= reviewedRevision && (team?.lastTurnKind ?? null) === null) {
    return { kind: 'ready' }
  }

  // 10. A lead that ended without work gets one continuation for this dispatch.
  if (dispatchRevision <= reviewedRevision
    && (team?.continuedRevision ?? null) !== dispatchRevision) {
    return { kind: 'lead', wake: 'continue', promptKind: 'continue' }
  }

  // 11. The continuation also ended without work.
  if (dispatchRevision <= reviewedRevision) {
    return { kind: 'paused', reason: 'ended-without-finishing' }
  }

  // 12. Settled results are due for review.
  return { kind: 'lead', wake: 'review', promptKind: 'review' }
}

/** Reserve one PandaCode-started lead turn and count the wake. */
export function wakeLead(team, { kind = null, prompt = '', now = Date.now() } = {}) {
  const next = {
    ...team,
    pendingTurn: {
      prompt: prompt === undefined || prompt === null ? '' : String(prompt),
      images: null,
      reserved: true,
      reservedAt: now,
      kind: kind ?? null,
    },
    stalledWakes: count(team?.stalledWakes) + 1,
  }
  if (kind === 'continue') next.continuedRevision = count(team?.dispatchRevision)
  if (kind === 'coordination' || kind === 'update') next.lastWakeAt = now
  return next
}

/** Reserve an existing pending turn without counting a new stalled wake. */
export function reserveLead(team, { now = Date.now() } = {}) {
  if (!team?.pendingTurn) return { ...team, pendingTurn: null }
  return {
    ...team,
    pendingTurn: {
      ...team.pendingTurn,
      reserved: true,
      reservedAt: now,
    },
  }
}

/** Move a launched pending turn into `lastTurnKind` and clear the marker. */
export function consumePendingTurn(team) {
  const pending = team?.pendingTurn
  if (!pending) return { ...team, pendingTurn: null }
  const kind = pending.kind ?? null
  const next = {
    ...team,
    pendingTurn: null,
    lastTurnKind: kind,
  }
  if (kind === null) {
    next.stalledWakes = 0
    next.wakeBaseline = [count(team?.reviewedRevision), count(team?.reviewedCoordinationRevision)]
  }
  if (kind === 'continue') next.continuedRevision = count(team?.dispatchRevision)
  if (team?.leadFailure) {
    next.leadFailure = null
    next.error = null
  }
  return next
}

/** Mark everything through the current dispatch and coordination revisions reviewed. */
export function updateWatermarks(team) {
  return {
    ...team,
    reviewedRevision: count(team?.dispatchRevision),
    reviewedCoordinationRevision: count(team?.coordinationRevision),
  }
}

/** Reset the no-progress counter after a worker completes or new work arrives. */
export function resetProgress(team) {
  return {
    ...team,
    stalledWakes: 0,
    leadFailure: null,
  }
}

/** Resume from pause/failure: requeue stopped and failed work, and clear retry holds. */
export function resumeTeam(team) {
  const workers = list(team?.workers).map((worker) => {
    if (!worker || worker.abandoned === true) return worker
    if (worker.status !== WORKER_STATUS.stopped && worker.status !== WORKER_STATUS.failed) return worker
    const requeued = {
      ...worker,
      status: WORKER_STATUS.queued,
      error: null,
      reported: false,
      timedOut: false,
    }
    if (worker.status === WORKER_STATUS.failed) requeued.attempt = count(worker.attempt) + 1
    return requeued
  })
  return {
    ...team,
    status: 'running',
    generation: count(team?.generation) + 1,
    round: Math.max(1, count(team?.round)),
    dispatchRevision: count(team?.dispatchRevision) + 1,
    reviewedRevision: 0,
    reviewedCoordinationRevision: 0,
    pendingTurn: null,
    continuedRevision: null,
    stalledWakes: 0,
    lastTurnKind: null,
    lastWakeAt: 0,
    leadFailure: null,
    timedOut: false,
    error: null,
    workers,
  }
}

/** Pause a team and stop the work that has (or will get) a process. */
export function pauseTeam(team, reason) {
  const workers = list(team?.workers).map((worker) => (
    worker && (worker.status === WORKER_STATUS.queued
      || worker.status === WORKER_STATUS.running
      || worker.status === WORKER_STATUS.waiting)
      ? { ...worker, status: WORKER_STATUS.stopped }
      : worker
  ))
  return {
    ...team,
    status: 'paused',
    generation: count(team?.generation) + 1,
    pendingTurn: null,
    error: typeof reason === 'string' && reason.trim() ? reason : 'Team paused.',
    workers,
  }
}

/** Start the existing team on a new objective, adding one generation. */
export function restartTeam(team, { objective, config } = {}) {
  return {
    ...team,
    ...(objective === undefined ? {} : { objective }),
    ...(config === undefined ? {} : { config }),
    status: 'running',
    generation: count(team?.generation) + 1,
    round: 1,
    reviewedRevision: count(team?.dispatchRevision),
    reviewedCoordinationRevision: count(team?.coordinationRevision),
    pendingTurn: null,
    continuedRevision: null,
    stalledWakes: 0,
    lastTurnKind: null,
    lastWakeAt: 0,
    leadFailure: null,
    timedOut: false,
    summary: null,
    error: null,
  }
}
