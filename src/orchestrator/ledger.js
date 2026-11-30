/**
 * Idempotency ledger for orchestration requests.
 *
 * A request is identified by `(scope, kind, key)`. Repeating it with the same
 * canonical arguments is a replay; reusing the key with different arguments is
 * a conflict. Scopes are independent, so two teams may both use `run-tests`.
 * Pure functions: every update returns a new list.
 */
import { createHash } from 'node:crypto'

export const DEFAULT_LEDGER_LIMIT = 200
export const DEFAULT_CLEAR_KINDS = Object.freeze(['dispatch', 'followup'])
const CONFLICT_REASON = 'This idempotency key was already used with different arguments.'

function list(value) {
  return Array.isArray(value) ? value : []
}

/** JSON-compatible canonical value: object keys sorted, undefined omitted. */
function canonical(value, seen) {
  if (value === null) return null
  const type = typeof value
  if (type === 'string' || type === 'boolean') return value
  if (type === 'number') return Number.isFinite(value) ? value : null
  if (type === 'undefined' || type === 'function' || type === 'symbol') return undefined

  if (type === 'object') {
    if (typeof value.toJSON === 'function') return canonical(value.toJSON(), seen)
    if (seen.has(value)) throw new TypeError('Cannot normalize a circular request.')
    seen.add(value)

    if (Array.isArray(value)) {
      const items = value.map((item) => {
        const normalized = canonical(item, seen)
        return normalized === undefined ? null : normalized
      })
      seen.delete(value)
      return items
    }

    const out = {}
    for (const key of Object.keys(value).sort()) {
      const normalized = canonical(value[key], seen)
      if (normalized !== undefined) out[key] = normalized
    }
    seen.delete(value)
    return out
  }

  return undefined
}

/** Stable JSON text for an idempotency request, independent of key order. */
export function normalizeRequest(request) {
  const normalized = canonical(request, new Set())
  return normalized === undefined ? 'null' : JSON.stringify(normalized)
}

/** Hex SHA-256 of `normalizeRequest(request)`. */
export function requestHash(request) {
  return createHash('sha256').update(normalizeRequest(request), 'utf8').digest('hex')
}

function savedHash(entry) {
  if (typeof entry?.hash === 'string') return entry.hash
  if (typeof entry?.requestHash === 'string') return entry.requestHash
  if (entry && Object.hasOwn(entry, 'request')) return requestHash(entry.request)
  return null
}

/**
 * Check one request against the ledger.
 *
 * @returns {{result: 'new'} | {result: 'replay', entry: object} |
 *   {result: 'conflict', reason: string}}
 */
export function checkRequest(entries, { scope, kind, key, request } = {}) {
  const entry = list(entries).find((item) => item
    && item.scope === scope
    && item.kind === kind
    && item.key === key)
  if (!entry) return { result: 'new' }

  const saved = savedHash(entry)
  if (saved !== null && saved === requestHash(request)) {
    return { result: 'replay', entry }
  }
  return { result: 'conflict', reason: CONFLICT_REASON }
}

/** Append an entry and keep only the newest `limit` entries. */
export function recordRequest(entries, entry, { limit = DEFAULT_LEDGER_LIMIT } = {}) {
  const next = [...list(entries), entry]
  if (limit === Infinity) return next
  const parsed = Number(limit)
  const max = Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : DEFAULT_LEDGER_LIMIT
  if (max === 0) return []
  return next.slice(Math.max(0, next.length - max))
}

/** Drop the request kinds a new objective must not reuse (dispatch/followup by default). */
export function clearScope(entries, scope, kinds = DEFAULT_CLEAR_KINDS) {
  const cleared = new Set(Array.isArray(kinds) ? kinds : [kinds])
  return list(entries).filter((entry) => !(entry
    && entry.scope === scope
    && cleared.has(entry.kind)))
}

function keyPart(value) {
  return value === undefined || value === null ? '' : encodeURIComponent(String(value))
}

/** Canonical follow-up key: scope / worker / caller key, each URI-encoded. */
export function keyForFollowup(scope, workerId, key) {
  return `${keyPart(scope)}/${keyPart(workerId)}/${keyPart(key)}`
}

/** Canonical checkpoint key: worker / checkpoint key, each URI-encoded. */
export function keyForCheckpoint(workerId, key) {
  return `${keyPart(workerId)}/${keyPart(key)}`
}
