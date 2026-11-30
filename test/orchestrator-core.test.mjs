/**
 * Pure orchestration core tests.
 *
 * Reference: PandaCode 0.3.100 `src-tauri/src/architect.rs` (`unsettled`,
 * `holds`, `overlaps`, `conflicts`, `within`, `queue_reason`, settlement,
 * `finish_team`, `team_action`) and `src/worker-scheduling.ts`.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  TEAM_STATUS,
  WORKER_STATUS,
  assertFinishable,
  classifySettlement,
  conflicts,
  createTeam,
  eligible,
  holds,
  isActive,
  overlaps,
  queueReason,
  settleChildren,
  unsettled,
  withinScope,
} from '../src/orchestrator/model.js'
import {
  checkRequest,
  clearScope,
  keyForCheckpoint,
  keyForFollowup,
  normalizeRequest,
  recordRequest,
  requestHash,
} from '../src/orchestrator/ledger.js'
import {
  STALLED_WAKE_LIMIT,
  consumePendingTurn,
  nextAction,
  pauseTeam,
  reserveLead,
  resetProgress,
  restartTeam,
  resumeTeam,
  updateWatermarks,
  wakeLead,
} from '../src/orchestrator/scheduler.js'

function makeWorker(id, patch = {}) {
  return {
    id,
    sessionId: `session-${id}`,
    name: `Worker ${id}`,
    status: WORKER_STATUS.queued,
    dependsOn: [],
    files: [],
    readOnly: false,
    parentWorker: null,
    abandoned: false,
    resultRevision: 0,
    ...patch,
  }
}

function makeTeam(patch = {}) {
  const base = createTeam({
    sessionId: 'team-1',
    objective: 'ship it',
    config: { maxParallel: 4 },
  })
  return {
    ...base,
    ...patch,
    config: { ...base.config, ...(patch.config ?? {}) },
    workers: patch.workers ?? [],
  }
}

function makeCtx(patch = {}) {
  return {
    now: 1_000_000,
    runningSessionIds: new Set(),
    activeCount: 0,
    maxParallel: 4,
    ...patch,
  }
}

// ---------------------------------------------------------------- model

test('status constants and a fresh team snapshot', () => {
  assert.deepEqual(Object.values(TEAM_STATUS).sort(), [
    'completed', 'failed', 'interrupted', 'paused', 'ready', 'running', 'waiting',
  ])
  assert.deepEqual(Object.values(WORKER_STATUS).sort(), [
    'completed', 'failed', 'parked', 'queued', 'running', 'stopped', 'waiting',
  ])
  const config = { maxParallel: 2 }
  const team = createTeam({ sessionId: 's1', objective: 'objective', config })
  assert.equal(team.sessionId, 's1')
  assert.equal(team.objective, 'objective')
  assert.equal(team.config, config)
  assert.equal(team.status, TEAM_STATUS.running)
  assert.equal(team.round, 1)
  assert.equal(team.revision, 0)
  assert.equal(team.generation, 0)
  assert.equal(team.dispatchRevision, 0)
  assert.equal(team.reviewedRevision, 0)
  assert.equal(team.coordinationRevision, 0)
  assert.equal(team.reviewedCoordinationRevision, 0)
  assert.equal(team.stalledWakes, 0)
  assert.equal(team.continuedRevision, null)
  assert.equal(team.pendingTurn, null)
  assert.deepEqual(team.workers, [])
  assert.equal(team.summary, null)
  assert.equal(team.error, null)
})

test('isActive is running/waiting only', () => {
  for (const status of Object.values(TEAM_STATUS)) {
    assert.equal(isActive({ status }), status === 'running' || status === 'waiting', status)
  }
  assert.equal(isActive(null), false)
})

test('holds ignores read-only workers and only reserves live or parked work', () => {
  const expected = {
    queued: false, running: true, waiting: true, parked: true,
    completed: false, failed: false, stopped: false,
  }
  for (const [status, result] of Object.entries(expected)) {
    assert.equal(holds({ status, readOnly: false }), result, status)
  }
  for (const status of Object.values(WORKER_STATUS)) {
    assert.equal(holds({ status, readOnly: true }), false, `${status} read-only`)
  }
})

test('overlaps is component-wise, case-insensitive, and empty means whole checkout', () => {
  assert.equal(overlaps([], []), true)
  assert.equal(overlaps([], ['src/a']), true)
  assert.equal(overlaps(['src/'], ['SRC/A']), true)
  assert.equal(overlaps(['src'], ['src']), true)
  assert.equal(overlaps(['src'], ['srcx']), false)
  assert.equal(overlaps(['src'], ['srcx/a']), false)
  assert.equal(overlaps(['src/a'], ['src/ab']), false)
  assert.equal(overlaps(['src/a'], ['src']), true)
  assert.equal(overlaps(['src/a'], ['docs']), false)
  assert.equal(overlaps(['./SRC//a/'], ['src/a']), true)
})

test('conflicts require writable overlap and ignore parent/child pairs', () => {
  const writeA = makeWorker('a', { files: ['src'] })
  const writeB = makeWorker('b', { files: ['src/a'] })
  assert.equal(conflicts(writeA, writeB), true)
  assert.equal(conflicts(writeA, { ...writeB, readOnly: true }), false)
  assert.equal(conflicts(writeA, { ...writeB, files: ['srcx'] }), false)

  const parent = makeWorker('parent', { files: ['src'] })
  const child = makeWorker('child', { files: ['src/a'], parentWorker: 'parent' })
  assert.equal(conflicts(parent, child), false)
  assert.equal(conflicts(child, parent), false)
})

test('withinScope enforces component containment, empty parents, and read-only parents', () => {
  assert.equal(withinScope([], ['anywhere/at/all']), true)
  assert.equal(withinScope(['src'], ['src']), true)
  assert.equal(withinScope(['src/'], ['src/a/b']), true)
  assert.equal(withinScope(['src'], ['srcx']), false)
  assert.equal(withinScope(['src/a'], ['src/ab']), false)
  assert.equal(withinScope(['src'], []), false)
  assert.equal(withinScope(['src'], ['SRC/a']), false, 'containment stays case-sensitive')
  assert.equal(withinScope(['src'], ['src/a'], true), false, 'no child flag: not allowed')
  assert.equal(withinScope(['src'], ['src/a'], true, true), true)
  assert.equal(withinScope(['src'], ['docs/a'], true, true), false, 'read-only child still inside scope')
})

test('unsettled covers queued/running/waiting/parked and excludes abandoned work', () => {
  for (const status of Object.values(WORKER_STATUS)) {
    const settled = status === 'completed' || status === 'failed' || status === 'stopped'
    assert.equal(unsettled({ status }), !settled, status)
    assert.equal(unsettled({ status, abandoned: true }), false, `${status} abandoned`)
  }
  assert.equal(unsettled(null), false)
})

test('eligible checks status and completed dependencies only', () => {
  const completed = makeWorker('dep', { status: WORKER_STATUS.completed })
  const worker = makeWorker('worker', { dependsOn: ['dep'], files: ['src'] })
  const team = makeTeam({
    workers: [completed, worker, makeWorker('holder', { status: WORKER_STATUS.running, files: ['src'] })],
  })
  const ctx = makeCtx({ activeCount: 99, maxParallel: 1 })
  assert.equal(eligible(worker, team, ctx), true, 'slots and files are the scheduler’s job')
  assert.equal(eligible({ ...worker, status: WORKER_STATUS.running }, team, ctx), false)
  assert.equal(eligible({ ...worker, dependsOn: ['missing'] }, team, ctx), false)
  assert.equal(eligible({ ...worker, abandoned: true }, team, ctx), false)
})

test('queueReason orders dependency, slot, then file conflict', () => {
  const holder = makeWorker('holder', { status: WORKER_STATUS.running, name: 'Holder', files: ['src'] })
  const blocked = makeWorker('blocked', {
    dependsOn: ['missing'],
    files: ['src/a'],
  })
  const full = makeTeam({ workers: [holder, blocked], config: { maxParallel: 1 } })
  const baseCtx = makeCtx({ activeCount: 1, maxParallel: 1 })
  assert.deepEqual(queueReason(blocked, full, baseCtx), {
    kind: 'dependency',
    detail: 'Waiting for a dependency',
  })

  const waitingOnSlot = { ...blocked, dependsOn: [] }
  assert.deepEqual(queueReason(waitingOnSlot, full, baseCtx), {
    kind: 'slot',
    detail: 'Waiting for an available worker slot',
  })

  const freeSlot = makeCtx({ activeCount: 1, maxParallel: 4 })
  assert.deepEqual(queueReason(waitingOnSlot, full, freeSlot), {
    kind: 'files',
    detail: 'Waiting for Holder to finish editing shared files',
  })

  const readOnly = { ...waitingOnSlot, readOnly: true }
  assert.deepEqual(queueReason(readOnly, full, freeSlot), { kind: null, detail: null })
  assert.deepEqual(queueReason({ ...waitingOnSlot, status: WORKER_STATUS.running }, full, freeSlot), {
    kind: null,
    detail: null,
  })
})

test('queueReason never blocks a parent and its own child', () => {
  const parent = makeWorker('parent', { status: WORKER_STATUS.running, files: ['src'] })
  const child = makeWorker('child', { parentWorker: 'parent', files: ['src/a'] })
  const team = makeTeam({ workers: [parent, child] })
  assert.deepEqual(queueReason(child, team, makeCtx({ activeCount: 1 })), { kind: null, detail: null })
})

test('queueReason can use ctx.activeWorkers when team.workers is absent', () => {
  const holder = makeWorker('holder', { status: WORKER_STATUS.parked, name: 'Parker', files: ['src'] })
  const queued = makeWorker('queued', { files: ['src/a'] })
  const reason = queueReason(queued, { workers: [] }, {
    activeCount: 0,
    maxParallel: 4,
    activeWorkers: [holder],
  })
  assert.deepEqual(reason, {
    kind: 'files',
    detail: 'Waiting for Parker to finish editing shared files',
  })
})

test('classifySettlement follows timeout, stop, park, silence, success order', () => {
  const cases = [
    [{ successful: true, stopped: true, timedOut: true }, 'failed', 'timed-out'],
    [{ successful: true, stopped: true }, 'stopped', 'stopped'],
    [{ successful: true, waitingOnChildren: true }, 'parked', null],
    [{ successful: true, waitingOnChildren: true, replied: false }, 'parked', null],
    [{ successful: false }, 'failed', 'failed'],
    [{ successful: true, replied: true }, 'completed', null],
  ]
  for (const [input, status, errorKind] of cases) {
    const result = classifySettlement(input)
    assert.equal(result.status, status, JSON.stringify(input))
    assert.equal(result.errorKind, errorKind, JSON.stringify(input))
  }
})

test('classifySettlement nudges one silent run and fails the second', () => {
  const first = classifySettlement({ successful: true, replied: false, nudged: false })
  assert.deepEqual(first, { status: 'queued', nudged: true, errorKind: null })

  assert.deepEqual(
    classifySettlement({ successful: true, replied: false, nudged: true, ranTools: true }),
    { status: 'failed', nudged: true, errorKind: 'no-report' },
  )
  assert.deepEqual(
    classifySettlement({ successful: true, replied: false, nudged: true, ranTools: false }),
    { status: 'failed', nudged: true, errorKind: 'empty-reply' },
  )
})

test('a reply clears a previous nudge', () => {
  assert.deepEqual(
    classifySettlement({ successful: true, replied: true, nudged: true }),
    { status: 'completed', nudged: false, errorKind: null },
  )
})

test('assertFinishable accepts an empty roster and completed/abandoned work', () => {
  assert.deepEqual(assertFinishable([], { runningSessionIds: new Set() }), { ok: true, errors: [] })

  const workers = [
    makeWorker('done', { status: WORKER_STATUS.completed }),
    makeWorker('failed', { status: WORKER_STATUS.failed, abandoned: true }),
    makeWorker('stopped', { status: WORKER_STATUS.stopped, abandoned: true }),
  ]
  assert.deepEqual(assertFinishable(workers, { runningSessionIds: [] }), { ok: true, errors: [] })
})

test('assertFinishable refuses unsettled work', () => {
  for (const status of ['queued', 'running', 'waiting', 'parked']) {
    const result = assertFinishable([makeWorker('w', { status })], { runningSessionIds: new Set() })
    assert.equal(result.ok, false)
    assert.equal(result.errors.length, 1)
    assert.match(result.errors[0], /Every worker must complete or be explicitly abandoned/)
  }
  const failed = assertFinishable([makeWorker('w', { status: 'failed' })], {})
  assert.equal(failed.ok, false, 'a failed but not abandoned worker still blocks finish')
})

test('assertFinishable reports a cancelled worker that is still stopping', () => {
  const worker = makeWorker('cancelled', { status: WORKER_STATUS.stopped, abandoned: true })
  const result = assertFinishable([worker], {
    runningSessionIds: new Set([worker.sessionId]),
  })
  assert.deepEqual(result, {
    ok: false,
    errors: ['A cancelled worker is still stopping. End your turn without retrying; PandaCode returns to you once it has stopped.'],
  })
  const completed = makeWorker('completed', { status: WORKER_STATUS.completed, abandoned: true })
  assert.equal(assertFinishable([completed], { runningSessionIds: [completed.sessionId] }).ok, false)
})

test('settleChildren stops and abandons only unfinished direct children', () => {
  const parent = makeWorker('parent', { status: WORKER_STATUS.stopped, abandoned: true })
  const running = makeWorker('running', { status: WORKER_STATUS.running, parentWorker: 'parent', error: 'old' })
  const parked = makeWorker('parked', { status: WORKER_STATUS.parked, parentWorker: 'parent' })
  const done = makeWorker('done', { status: WORKER_STATUS.completed, parentWorker: 'parent' })
  const alreadyGone = makeWorker('gone', {
    status: WORKER_STATUS.stopped,
    abandoned: true,
    parentWorker: 'parent',
  })
  const other = makeWorker('other', { status: WORKER_STATUS.running, parentWorker: 'someone-else' })

  const before = [parent, running, parked, done, alreadyGone, other]
  const after = settleChildren(before, 'parent', 'Parent stopped.')

  assert.notEqual(after, before)
  assert.equal(running.status, WORKER_STATUS.running, 'input is untouched')
  assert.equal(after[1].status, WORKER_STATUS.stopped)
  assert.equal(after[1].abandoned, true)
  assert.equal(after[1].error, 'Parent stopped. old')
  assert.equal(after[2].status, WORKER_STATUS.stopped)
  assert.equal(after[2].abandoned, true)
  assert.equal(after[3], done)
  assert.equal(after[4], alreadyGone)
  assert.equal(after[5], other)
  assert.equal(after[0], parent)
})

// --------------------------------------------------------------- ledger

test('normalizeRequest is stable for nested key order', () => {
  const left = { z: 1, a: { b: 2, a: [3, { d: 4, c: 5 }] } }
  const right = { a: { a: [3, { c: 5, d: 4 }], b: 2 }, z: 1 }
  assert.equal(normalizeRequest(left), '{"a":{"a":[3,{"c":5,"d":4}],"b":2},"z":1}')
  assert.equal(normalizeRequest(left), normalizeRequest(right))
  assert.equal(normalizeRequest({ a: undefined, b: 1 }), '{"b":1}')
  assert.equal(normalizeRequest([undefined, 1]), '[null,1]')
})

test('requestHash is the SHA-256 of the canonical request', () => {
  const request = { prompt: 'fix', files: ['src/a'], nested: { b: 2, a: 1 } }
  const reordered = { nested: { a: 1, b: 2 }, files: ['src/a'], prompt: 'fix' }
  assert.match(requestHash(request), /^[a-f0-9]{64}$/)
  assert.equal(requestHash(request), requestHash(reordered))
  assert.notEqual(requestHash(request), requestHash({ ...request, prompt: 'other' }))
})

test('checkRequest returns new, replay, and conflict for one request identity', () => {
  const request = { prompt: 'run tests', files: ['test/a'] }
  const entry = {
    scope: 'team:1',
    kind: 'dispatch',
    key: 'run-tests',
    request,
  }
  assert.deepEqual(checkRequest([], { scope: 'team:1', kind: 'dispatch', key: 'run-tests', request }), {
    result: 'new',
  })

  const entries = [entry]
  const replay = checkRequest(entries, { scope: 'team:1', kind: 'dispatch', key: 'run-tests', request })
  assert.equal(replay.result, 'replay')
  assert.equal(replay.entry, entry)

  const conflict = checkRequest(entries, {
    scope: 'team:1',
    kind: 'dispatch',
    key: 'run-tests',
    request: { prompt: 'different' },
  })
  assert.equal(conflict.result, 'conflict')
  assert.match(conflict.reason, /already used with different arguments/)
})

test('checkRequest isolates scopes and kinds', () => {
  const request = { prompt: 'same' }
  const entries = [{ scope: 'team:1', kind: 'dispatch', key: 'k', request }]
  assert.equal(checkRequest(entries, { scope: 'team:2', kind: 'dispatch', key: 'k', request }).result, 'new')
  assert.equal(checkRequest(entries, { scope: 'team:1', kind: 'followup', key: 'k', request }).result, 'new')
})

test('checkRequest accepts an entry with a stored hash', () => {
  const request = { prompt: 'hashed' }
  const entry = {
    scope: 's',
    kind: 'followup',
    key: 'w/key',
    hash: requestHash(request),
    workerId: 'w',
  }
  const result = checkRequest([entry], { scope: 's', kind: 'followup', key: 'w/key', request })
  assert.equal(result.result, 'replay')
  assert.equal(result.entry.workerId, 'w')
})

test('recordRequest appends the newest entries and leaves the input alone', () => {
  const first = [{ id: 1 }]
  const second = recordRequest(first, { id: 2 }, { limit: 2 })
  const third = recordRequest(second, { id: 3 }, { limit: 2 })
  assert.deepEqual(first, [{ id: 1 }])
  assert.deepEqual(second, [{ id: 1 }, { id: 2 }])
  assert.deepEqual(third, [{ id: 2 }, { id: 3 }])
  assert.deepEqual(recordRequest([{ id: 1 }], { id: 2 }, { limit: 0 }), [])
})

test('clearScope removes only dispatch/followup entries for one scope by default', () => {
  const entries = [
    { scope: 's', kind: 'dispatch', key: 'a' },
    { scope: 's', kind: 'followup', key: 'b' },
    { scope: 's', kind: 'checkpoint', key: 'c' },
    { scope: 'other', kind: 'dispatch', key: 'd' },
  ]
  assert.deepEqual(clearScope(entries, 's'), [
    { scope: 's', kind: 'checkpoint', key: 'c' },
    { scope: 'other', kind: 'dispatch', key: 'd' },
  ])
  assert.deepEqual(clearScope(entries, 's', ['checkpoint']), [
    { scope: 's', kind: 'dispatch', key: 'a' },
    { scope: 's', kind: 'followup', key: 'b' },
    { scope: 'other', kind: 'dispatch', key: 'd' },
  ])
  assert.equal(entries.length, 4)
})

test('follow-up and checkpoint keys are canonical', () => {
  assert.equal(keyForFollowup('scope', 'worker', 'key'), 'scope/worker/key')
  assert.equal(keyForCheckpoint('worker', 'key'), 'worker/key')
  assert.equal(keyForFollowup('scope', 'worker', 'key'), keyForFollowup('scope', 'worker', 'key'))
  assert.notEqual(keyForFollowup('a/b', 'c', 'd'), keyForFollowup('a', 'b/c', 'd'))
})

// ------------------------------------------------------------- scheduler

test('nextAction: blocked sub-workers fail before an eligible launch', () => {
  const dependency = makeWorker('dep', { status: WORKER_STATUS.failed })
  const child = makeWorker('child', {
    parentWorker: 'parent',
    dependsOn: ['dep'],
  })
  const ready = makeWorker('ready', { files: ['docs'] })
  const team = makeTeam({ workers: [dependency, child, ready] })
  assert.deepEqual(nextAction(team, makeCtx()), { kind: 'failBlocked', workerIds: ['child'] })
})

test('nextAction: launches new and parked work under the parallel limit', () => {
  const fresh = makeWorker('fresh', { files: ['src/a'] })
  assert.deepEqual(nextAction(makeTeam({ workers: [fresh] }), makeCtx()), {
    kind: 'launch',
    workerId: 'fresh',
    reason: 'new',
  })

  const parked = makeWorker('parked', { status: WORKER_STATUS.parked, files: ['src'] })
  assert.deepEqual(nextAction(makeTeam({ workers: [parked] }), makeCtx()), {
    kind: 'launch',
    workerId: 'parked',
    reason: 'resume',
  })
})

test('nextAction: quota, cross-team blockage, and file holders prevent launches', () => {
  const running = makeWorker('running', { status: WORKER_STATUS.running, files: ['src'] })
  const fresh = makeWorker('fresh', { files: ['src/a'] })
  const team = makeTeam({ workers: [running, fresh] })
  const full = makeCtx({
    activeCount: 1,
    maxParallel: 1,
    runningSessionIds: new Set([running.sessionId]),
  })
  assert.equal(nextAction(team, full), null)

  const blocked = makeCtx({ isCrossTeamBlocked: () => true })
  assert.equal(nextAction(makeTeam({ workers: [fresh] }), blocked), null)

  const conflict = makeCtx({ activeCount: 0, maxParallel: 4 })
  const conflicted = makeTeam({ workers: [running, fresh] })
  assert.equal(nextAction(conflicted, conflict), null, 'a running writer holds its files')
})

test('nextAction: a parent and child never conflict with each other', () => {
  const parent = makeWorker('parent', { status: WORKER_STATUS.running, files: ['src'] })
  const child = makeWorker('child', { parentWorker: 'parent', files: ['src/a'] })
  const team = makeTeam({ workers: [parent, child] })
  assert.deepEqual(nextAction(team, makeCtx({ activeCount: 1 })), {
    kind: 'launch',
    workerId: 'child',
    reason: 'new',
  })
})

test('nextAction: a parked parent waits for unfinished children', () => {
  const parent = makeWorker('parent', { status: WORKER_STATUS.parked })
  const child = makeWorker('child', { parentWorker: 'parent', status: WORKER_STATUS.running })
  const team = makeTeam({ workers: [parent, child] })
  assert.equal(nextAction(team, makeCtx()), null)
})

test('nextAction: pendingTurn is reserved once and wakes are held while the lead runs', () => {
  const pending = makeTeam({
    pendingTurn: { prompt: 'go', reserved: false },
  })
  assert.deepEqual(nextAction(pending, makeCtx()), { kind: 'reserveLead' })
  assert.equal(nextAction({
    ...pending,
    pendingTurn: { ...pending.pendingTurn, reserved: true },
  }, makeCtx()), null)
  assert.equal(nextAction(pending, makeCtx({ runningSessionIds: new Set(['team-1']) })), null)
})

test('nextAction: a launch wins over an unreserved pending turn', () => {
  const worker = makeWorker('worker')
  const team = makeTeam({
    workers: [worker],
    pendingTurn: { prompt: 'go', reserved: false },
  })
  assert.equal(nextAction(team, makeCtx()).kind, 'launch')
})

test('nextAction: stalledWakes holds while workers run and beats failure wakes', () => {
  const running = makeWorker('running', { status: WORKER_STATUS.running })
  const failed = makeWorker('failed', { status: WORKER_STATUS.failed, resultRevision: 1 })
  const team = makeTeam({
    workers: [running, failed],
    stalledWakes: STALLED_WAKE_LIMIT,
  })
  assert.deepEqual(nextAction(team, makeCtx({ activeCount: 1 })), { kind: 'hold', reason: 'stalled' })

  const pending = makeTeam({
    workers: [running, failed],
    stalledWakes: STALLED_WAKE_LIMIT,
    pendingTurn: { prompt: 'go', reserved: true },
  })
  assert.equal(nextAction(pending, makeCtx({ activeCount: 1 })), null, 'reservation is checked first')
})

test('nextAction: leadFailure holds a retry until its reset/time window clears', () => {
  const failed = makeWorker('failed', { status: WORKER_STATUS.failed, resultRevision: 1 })
  const running = makeWorker('running', { status: WORKER_STATUS.running })
  const held = makeTeam({
    workers: [running, failed],
    leadFailure: { error: 'rate limited', heldUntil: 1_000_001 },
  })
  assert.equal(nextAction(held, makeCtx({ activeCount: 1 })), null)

  const window = makeTeam({
    workers: [running, failed],
    leadFailure: { error: 'failed just now' },
    lastWakeAt: 999_000,
  })
  assert.equal(nextAction(window, makeCtx({ activeCount: 1 })), null)

  const due = {
    ...window,
    lastWakeAt: 900_000,
  }
  assert.deepEqual(nextAction(due, makeCtx({ activeCount: 1 })), {
    kind: 'lead',
    wake: 'failed',
    promptKind: 'failed',
  })
})

test('nextAction: a direct failed worker wakes the lead before coordination', () => {
  const running = makeWorker('running', { status: WORKER_STATUS.running })
  const failed = makeWorker('failed', { status: WORKER_STATUS.failed, resultRevision: 2 })
  const team = makeTeam({
    workers: [running, failed],
    reviewedRevision: 0,
    coordinationRevision: 2,
    reviewedCoordinationRevision: 0,
    lastWakeAt: 0,
  })
  assert.deepEqual(nextAction(team, makeCtx({ activeCount: 1, now: 1_000_000 })), {
    kind: 'lead',
    wake: 'failed',
    promptKind: 'failed',
  })
})

test('nextAction: abandoned and child failures do not wake the lead', () => {
  const running = makeWorker('running', { status: WORKER_STATUS.running })
  const abandoned = makeWorker('abandoned', {
    status: WORKER_STATUS.failed,
    abandoned: true,
    resultRevision: 1,
  })
  const child = makeWorker('child', {
    status: WORKER_STATUS.failed,
    parentWorker: 'parent',
    resultRevision: 1,
  })
  const team = makeTeam({ workers: [running, abandoned, child] })
  assert.equal(nextAction(team, makeCtx({ activeCount: 1 })), null)
})

test('nextAction: coordination wakes once a minute while workers run', () => {
  const running = makeWorker('running', { status: WORKER_STATUS.running })
  const team = makeTeam({
    workers: [running],
    coordinationRevision: 3,
    reviewedCoordinationRevision: 2,
    lastWakeAt: 500_000,
  })
  assert.deepEqual(nextAction(team, makeCtx({ activeCount: 1, now: 560_000 })), {
    kind: 'lead',
    wake: 'coordination',
    promptKind: 'update',
  })
  assert.equal(nextAction(team, makeCtx({ activeCount: 1, now: 559_999 })), null)
})

test('nextAction: idle direct blockers fail before unsettled work waits', () => {
  const dependency = makeWorker('dep', { status: WORKER_STATUS.stopped })
  const direct = makeWorker('direct', { dependsOn: ['dep'] })
  const waiting = makeWorker('waiting', { dependsOn: ['missing'] })
  const team = makeTeam({ workers: [dependency, direct, waiting] })
  assert.deepEqual(nextAction(team, makeCtx()), { kind: 'failBlocked', workerIds: ['direct'] })
})

test('nextAction: idle unsettled work without a runnable action returns null', () => {
  const waiting = makeWorker('waiting', { dependsOn: ['missing'] })
  const team = makeTeam({ workers: [waiting] })
  assert.equal(nextAction(team, makeCtx()), null)
})

test('nextAction: idle lead turn without dispatch is ready, then continues once, then pauses', () => {
  const base = makeTeam({
    dispatchRevision: 3,
    reviewedRevision: 3,
    lastTurnKind: 'review',
    continuedRevision: null,
  })
  assert.deepEqual(nextAction(base, makeCtx()), {
    kind: 'lead',
    wake: 'continue',
    promptKind: 'continue',
  })

  const reserved = wakeLead(base, { kind: 'continue', prompt: 'continue', now: 700 })
  assert.equal(reserved.pendingTurn.reserved, true)
  assert.equal(reserved.continuedRevision, 3)
  assert.equal(reserved.stalledWakes, 1)

  const launched = consumePendingTurn(reserved)
  assert.equal(launched.pendingTurn, null)
  assert.equal(launched.lastTurnKind, 'continue')
  assert.deepEqual(nextAction(launched, makeCtx()), {
    kind: 'paused',
    reason: 'ended-without-finishing',
  })
})

test('nextAction: ready is reached only for a user turn with no dispatch', () => {
  const ready = makeTeam({
    dispatchRevision: 0,
    reviewedRevision: 0,
    lastTurnKind: null,
  })
  assert.deepEqual(nextAction(ready, makeCtx()), { kind: 'ready' })
})

test('nextAction: settled work due for review wakes the lead with review', () => {
  const completed = makeWorker('completed', { status: WORKER_STATUS.completed })
  const team = makeTeam({
    workers: [completed],
    dispatchRevision: 2,
    reviewedRevision: 1,
  })
  assert.deepEqual(nextAction(team, makeCtx()), {
    kind: 'lead',
    wake: 'review',
    promptKind: 'review',
  })
})

test('nextAction: a running lead blocks idle review decisions', () => {
  const completed = makeWorker('completed', { status: WORKER_STATUS.completed })
  const team = makeTeam({ workers: [completed], dispatchRevision: 2, reviewedRevision: 1 })
  assert.equal(nextAction(team, makeCtx({ runningSessionIds: new Set(['team-1']) })), null)
})

test('pendingTurn helpers reserve, consume, and update watermarks immutably', () => {
  const base = makeTeam({
    pendingTurn: { prompt: 'go', reserved: false },
    dispatchRevision: 4,
    reviewedRevision: 1,
    coordinationRevision: 5,
    reviewedCoordinationRevision: 2,
  })
  const reserved = reserveLead(base, { now: 123 })
  assert.equal(reserved.pendingTurn.reserved, true)
  assert.equal(reserved.pendingTurn.reservedAt, 123)
  assert.equal(base.pendingTurn.reserved, false)

  const consumed = consumePendingTurn({
    ...reserved,
    pendingTurn: { ...reserved.pendingTurn, kind: 'review' },
  })
  assert.equal(consumed.pendingTurn, null)
  assert.equal(consumed.lastTurnKind, 'review')
  assert.equal(consumed.stalledWakes, 0)

  const marked = updateWatermarks(base)
  assert.equal(marked.reviewedRevision, 4)
  assert.equal(marked.reviewedCoordinationRevision, 5)
  assert.equal(base.reviewedRevision, 1)

  assert.equal(resetProgress({ ...base, stalledWakes: 7, leadFailure: { error: 'x' } }).stalledWakes, 0)
  assert.equal(resetProgress({ ...base, stalledWakes: 7, leadFailure: { error: 'x' } }).leadFailure, null)
})

test('pauseTeam increments generation, clears pending work, and stops only stoppable work', () => {
  const active = makeWorker('active', { status: WORKER_STATUS.running })
  const queued = makeWorker('queued', { status: WORKER_STATUS.queued })
  const parked = makeWorker('parked', { status: WORKER_STATUS.parked })
  const done = makeWorker('done', { status: WORKER_STATUS.completed })
  const team = makeTeam({
    workers: [active, queued, parked, done],
    generation: 2,
    pendingTurn: { prompt: 'go', reserved: true },
  })

  const paused = pauseTeam(team, 'Paused by the breaker.')
  assert.equal(paused.generation, 3)
  assert.equal(paused.status, 'paused')
  assert.equal(paused.error, 'Paused by the breaker.')
  assert.equal(paused.pendingTurn, null)
  assert.equal(paused.workers[0].status, WORKER_STATUS.stopped)
  assert.equal(paused.workers[1].status, WORKER_STATUS.stopped)
  assert.equal(paused.workers[2].status, WORKER_STATUS.parked, 'a parked parent survives pause')
  assert.equal(paused.workers[3].status, WORKER_STATUS.completed)
  assert.equal(team.status, 'running')
  assert.equal(team.generation, 2)
  assert.equal(pauseTeam(team, '').error, 'Team paused.')
})

test('resumeTeam increments generation, requeues stopped/failed, and reopens review', () => {
  const stopped = makeWorker('stopped', { status: WORKER_STATUS.stopped, error: 'old' })
  const failed = makeWorker('failed', { status: WORKER_STATUS.failed, error: 'bad', attempt: 2 })
  const abandoned = makeWorker('abandoned', {
    status: WORKER_STATUS.failed,
    abandoned: true,
    error: 'kept',
  })
  const parked = makeWorker('parked', { status: WORKER_STATUS.parked })
  const team = makeTeam({
    workers: [stopped, failed, abandoned, parked],
    status: 'paused',
    generation: 4,
    dispatchRevision: 7,
    reviewedRevision: 7,
    reviewedCoordinationRevision: 3,
    error: 'Paused.',
    pendingTurn: { prompt: 'old', reserved: true },
    stalledWakes: 8,
    lastWakeAt: 999,
    leadFailure: { error: 'failed' },
  })

  const resumed = resumeTeam(team)
  assert.equal(resumed.generation, 5)
  assert.equal(resumed.status, 'running')
  assert.equal(resumed.dispatchRevision, 8)
  assert.equal(resumed.reviewedRevision, 0)
  assert.equal(resumed.reviewedCoordinationRevision, 0)
  assert.equal(resumed.error, null)
  assert.equal(resumed.pendingTurn, null)
  assert.equal(resumed.stalledWakes, 0)
  assert.equal(resumed.lastWakeAt, 0)
  assert.equal(resumed.leadFailure, null)
  assert.equal(resumed.workers[0].status, WORKER_STATUS.queued)
  assert.equal(resumed.workers[0].error, null)
  assert.equal(resumed.workers[1].status, WORKER_STATUS.queued)
  assert.equal(resumed.workers[1].error, null)
  assert.equal(resumed.workers[1].attempt, 3)
  assert.equal(resumed.workers[2].status, WORKER_STATUS.failed)
  assert.equal(resumed.workers[2].abandoned, true)
  assert.equal(resumed.workers[2].error, 'kept')
  assert.equal(resumed.workers[3].status, WORKER_STATUS.parked)
  assert.equal(team.status, 'paused')
  assert.equal(team.generation, 4)
})

test('restartTeam increments generation and clears the previous objective state', () => {
  const team = makeTeam({
    generation: 6,
    round: 4,
    summary: 'old summary',
    error: 'old error',
    pendingTurn: { prompt: 'old', reserved: true },
    stalledWakes: 8,
    leadFailure: { error: 'failed' },
  })
  const restarted = restartTeam(team, { objective: 'new objective' })
  assert.equal(restarted.generation, 7)
  assert.equal(restarted.status, 'running')
  assert.equal(restarted.round, 1)
  assert.equal(restarted.objective, 'new objective')
  assert.equal(restarted.summary, null)
  assert.equal(restarted.error, null)
  assert.equal(restarted.pendingTurn, null)
  assert.equal(restarted.stalledWakes, 0)
  assert.equal(restarted.leadFailure, null)
  assert.equal(team.generation, 6)
  assert.equal(team.objective, 'ship it')
})

test('pause and resume each add exactly one generation', () => {
  const base = makeTeam({ generation: 10 })
  const paused = pauseTeam(base, 'pause')
  const resumed = resumeTeam(paused)
  assert.equal(paused.generation, 11)
  assert.equal(resumed.generation, 12)
})
