/**
 * Advisory cross-team file leases for one checkout.
 *
 * Two dispatch paths can write the same checkout in this process: persistent
 * workers (`src/workers.js`) and one-shot dispatches from the model-facing
 * tools (`src/tools.js`). The team-local scheduler already refuses overlapping
 * writers inside one team, but it cannot see work another lead started in the
 * same directory. This registry is that shared, process-local view.
 *
 * The lock is deliberately advisory, not an OS lock: a lease never blocks a
 * process that does not ask this registry, and nothing survives a restart.
 * `reserve()` is called only after `blockedBy()` returned null, and leases are
 * released in a `finally` path; a crashed owner is cleaned up by `sweep()`'s
 * TTL. Read-only work never takes a lease and may overlap any writer, exactly
 * like `filesOf`/`scopesOverlap` in `src/file-scopes.js`.
 */
import path from 'node:path';
import { filesOf, scopesOverlap, workerCheckoutKey } from './file-scopes.js';

/** A crashed owner's hold expires after half an hour unless it is renewed. */
export const DEFAULT_SCOPE_TTL_MS = 30 * 60 * 1000;

/**
 * Normalize a checkout root the way worker file scopes are matched: absolute,
 * with the platform's case rules, and through a real path when it exists.
 */
function rootKey(root) {
  if (typeof root !== 'string' || root.trim().length === 0) return '';
  const absolute = path.resolve(root);
  try {
    return workerCheckoutKey(absolute) || absolute;
  } catch {
    return absolute;
  }
}

function ownerKey(ownerId) {
  if (typeof ownerId !== 'string' || ownerId.trim().length === 0) {
    throw new Error('scope lease ownerId must be a non-empty string');
  }
  return ownerId;
}

function leaseCopy(lease) {
  return {
    ownerId: lease.ownerId,
    root: lease.root,
    files: [...lease.files],
    readOnly: false,
    ...(lease.label ? { label: lease.label } : {}),
    reservedAt: lease.reservedAt,
    expiresAt: lease.expiresAt,
  };
}

/**
 * Create one registry. `now` is injectable so a test can advance past the TTL;
 * `ttlMs` bounds an abandoned lease (0 means it expires immediately).
 */
export function createScopeRegistry({ now = () => Date.now(), ttlMs = DEFAULT_SCOPE_TTL_MS } = {}) {
  const clock = typeof now === 'function' ? now : () => Date.now();
  const budget = Number.isFinite(Number(ttlMs)) && Number(ttlMs) >= 0
    ? Number(ttlMs)
    : DEFAULT_SCOPE_TTL_MS;
  /** ownerId -> lease. One owner holds at most one checkout scope at a time. */
  const leases = new Map();

  function at() {
    try {
      const value = clock();
      return Number.isFinite(value) ? value : Date.now();
    } catch {
      return Date.now();
    }
  }

  function scopeOf(files) {
    return filesOf(files === undefined || files === null ? [] : files);
  }

  /** Drop leases whose TTL elapsed; returns how many were removed. */
  function sweep(when = at()) {
    const cutoff = Number.isFinite(Number(when)) ? Number(when) : at();
    let removed = 0;
    for (const [owner, lease] of leases) {
      if (lease.expiresAt <= cutoff) {
        leases.delete(owner);
        removed += 1;
      }
    }
    return removed;
  }

  /**
   * Take an advisory lease. A read-only request takes none. A conflicting
   * request from another owner returns `null` and leaves the holder untouched;
   * the caller is expected to have asked `blockedBy()` first and to treat
   * `null` as "do not start" (or, for an advisory check, as a race).
   */
  function reserve({ root, ownerId, files = [], readOnly = false, label = null } = {}) {
    if (readOnly) return null;
    const owner = ownerKey(ownerId);
    const key = rootKey(root);
    if (!key) throw new Error('scope lease root must be a non-empty path');
    const scope = scopeOf(files);
    const when = at();
    sweep(when);
    const created = leases.get(owner);
    for (const lease of leases.values()) {
      if (lease.ownerId === owner) continue;
      if (lease.root === key && scopesOverlap(scope, lease.files)) return null;
    }
    const lease = {
      ownerId: owner,
      root: key,
      files: scope,
      label: typeof label === 'string' && label.length > 0 ? label : null,
      // A renewed lease keeps when this owner first took the scope, so `list()`
      // tells an old holder from a waiter that just got in.
      reservedAt: created?.root === key ? created.reservedAt : when,
      expiresAt: when + budget,
    };
    leases.set(owner, lease);
    return leaseCopy(lease);
  }

  /** Release this owner's lease (idempotent; `true` when one was held). */
  function release(ownerId) {
    if (typeof ownerId !== 'string') return false;
    return leases.delete(ownerId);
  }

  /**
   * The first lease that conflicts with this request, or `null`. Read-only
   * requests never conflict. `excludeOwner` lets an owner re-enter its own
   * scope without counting itself (the same id can be re-reserved).
   */
  function blockedBy({ root, files = [], readOnly = false, excludeOwner = null } = {}) {
    if (readOnly) return null;
    const key = rootKey(root);
    if (!key) return null;
    const scope = scopeOf(files);
    const when = at();
    sweep(when);
    for (const lease of leases.values()) {
      if (excludeOwner !== null && excludeOwner !== undefined && lease.ownerId === excludeOwner) continue;
      if (lease.root === key && scopesOverlap(scope, lease.files)) return leaseCopy(lease);
    }
    return null;
  }

  /** Live leases, expired ones already swept. */
  function list() {
    sweep(at());
    return [...leases.values()].map(leaseCopy);
  }

  return { reserve, release, blockedBy, sweep, list, ttlMs: budget };
}

/**
 * The registry shared by every manager built on the same store object.
 *
 * `index.js` wires `createWorkers` and `registerTools` with the same store, so
 * workers and one-shot dispatches must agree on leases without an edited
 * wiring module. A WeakMap keeps separate tests (and separate stores pointing
 * at separate files) isolated; a store is the natural process-local scope of
 * one checkout's team state. An explicit `scopeRegistry` option still wins.
 */
const byStore = new WeakMap();
let fallback = null;

export function scopeRegistryFor(store, { now, ttlMs } = {}) {
  if (!store || (typeof store !== 'object' && typeof store !== 'function')) {
    if (!fallback) fallback = createScopeRegistry({ now, ttlMs });
    return fallback;
  }
  let registry = byStore.get(store);
  if (!registry) {
    registry = createScopeRegistry({ now, ttlMs });
    byStore.set(store, registry);
  }
  return registry;
}
