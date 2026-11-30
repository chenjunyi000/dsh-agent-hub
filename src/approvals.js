/**
 * Permission modes and the plugin-side approval queue.
 *
 * Two separate things live here, because both are real:
 *
 * 1. Native CLI permission flags — `permissionArgs(adapter, mode)` turns a
 *    task's `approval` setting into argv flags for the CLI that actually
 *    changes what it may do. `permissionSupported(adapter)` tells the caller
 *    whether the mode is honoured at all, so the UI can say "this harness runs
 *    with its own defaults" instead of pretending.
 * 2. A persisted approval queue for actions the plugin itself performs
 *    (creating/removing a worktree, starting a `full`-access task when policy
 *    asks). Records live in store section `approvals`, expire after a bounded
 *    TTL, and are decided from the UI.
 *
 * No logging, no network, no processes: the caller owns every side effect.
 */
import { randomBytes } from 'node:crypto';
import { capabilitiesOf } from './catalog.js';

/** Permission modes understood by the hub. Order is the UI order. */
export const APPROVAL_MODES = Object.freeze(['ask', 'auto', 'review', 'plan', 'full']);

/** Store section that holds the queue. */
export const APPROVALS_SECTION = 'approvals';

/** Decision states a record can be in. */
export const APPROVAL_STATUSES = Object.freeze(['pending', 'approved', 'denied', 'expired']);

/** Hard bounds so a bad caller cannot flood the section. */
export const MAX_APPROVALS = 100;
export const DEFAULT_TTL_MS = 30 * 60_000;
export const MIN_TTL_MS = 60_000;
export const MAX_TTL_MS = 24 * 60 * 60_000;

const MAX_KIND_CHARS = 60;
const MAX_SUMMARY_CHARS = 200;
const MAX_DETAIL_CHARS = 4_000;
const MAX_META_CHARS = 8_000;
const MAX_DEDUPE_CHARS = 200;
const MAX_BY_CHARS = 80;
const MAX_ID_CHARS = 80;

const KIND_PATTERN = /^[a-z0-9][a-z0-9._:-]*$/i;

/** Native CLI permission argv, exactly as in docs/p5-contract.md §3. */
const PERMISSION_FLAGS = Object.freeze({
  claude: Object.freeze({
    ask: Object.freeze(['--permission-mode', 'manual']),
    auto: Object.freeze(['--permission-mode', 'acceptEdits']),
    review: Object.freeze(['--permission-mode', 'auto']),
    plan: Object.freeze(['--permission-mode', 'plan']),
    full: Object.freeze([
      '--permission-mode',
      'bypassPermissions',
      '--allow-dangerously-skip-permissions',
    ]),
  }),
  codex: Object.freeze({
    ask: Object.freeze(['--sandbox', 'workspace-write']),
    auto: Object.freeze(['--approve-for-me']),
    review: Object.freeze(['--approve-for-me']),
    plan: Object.freeze(['--sandbox', 'read-only']),
    full: Object.freeze(['--dangerously-bypass-approvals-and-sandbox']),
  }),
});

const SUPPORTED_ADAPTERS = Object.freeze(Object.keys(PERMISSION_FLAGS));

function fail(message) {
  const error = new Error(message);
  error.code = 'AGENT_HUB_INVALID';
  return error;
}

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

function adapterKey(adapter) {
  return typeof adapter === 'string' ? adapter.trim().toLowerCase() : '';
}

function modeKey(mode) {
  const key = typeof mode === 'string' ? mode.trim().toLowerCase() : '';
  return APPROVAL_MODES.includes(key) ? key : 'ask';
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** True when we know how to pass a permission mode to this adapter. */
export function permissionSupported(adapter) {
  return SUPPORTED_ADAPTERS.includes(adapterKey(adapter));
}

/**
 * Shared Full-access eligibility, from the capability matrix: true when the
 * argv table above expresses `full` (claude/codex) or when the catalog row
 * states that the harness's own launch enforces Full access — an ACP mode
 * policy or wildcard allow (OpenCode, Kilo), a bypass argv (Grok), a launch
 * environment switch (DeepSeek's `DSH_PERMISSION_MODE`, Hermes's yolo env),
 * a native bridge policy (Pi, and OMP's `--approval-mode yolo`), a dedicated
 * driver (Muse, ZCode), a Claude-family alias (GLM, MiMo), or a session
 * mode/config the driver must advertise or fail the run (MiniMax, Cline,
 * Kimi, Command Code, Devin, Copilot). A row without a definite
 * `fullAccess: true` (null = the CLI decides at run time, as Antigravity and
 * Harbor) stays closed: eligibility is never guessed. Catalog aliases are
 * normalized here (`dsh` → deepseek), so a harness id and its underlying
 * adapter answer the same.
 */
export function fullAccessSupported(adapter) {
  const key = adapterKey(adapter);
  if (permissionSupported(key)) return true;
  return capabilitiesOf(key)?.fullAccess === true;
}

/**
 * Whether this integration has a verified way to honor one approval mode.
 * Pi/OMP require the caller to prove it has the built-in trusted RPC bridge;
 * MiniMax Plan is the narrow native-Plan exception negotiated by its ACP
 * driver. Other non-argv plan/auto/review modes remain closed here.
 */
export function approvalModeSupported(adapter, mode, { trustedRunner = false } = {}) {
  const key = adapterKey(adapter);
  if (!APPROVAL_MODES.includes(mode)) return false;
  if (mode === 'ask' || permissionSupported(key)) return true;
  if (key === 'minimax' && mode === 'plan') return true;
  if (mode === 'full' && fullAccessSupported(key)) {
    return !['pi', 'omp'].includes(key) || trustedRunner === true;
  }
  return false;
}

/**
 * argv flags for `adapter` + `mode`.
 * Unknown adapter → `[]` (the CLI runs with its own defaults).
 * Unknown/absent mode → the `ask` row. The result is always a fresh array.
 */
export function permissionArgs(adapter, mode) {
  const table = PERMISSION_FLAGS[adapterKey(adapter)];
  if (!table) return [];
  return [...table[modeKey(mode)]];
}

function text(value, label, max, { required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) throw fail(`${label} is required`);
    return '';
  }
  if (typeof value !== 'string') throw fail(`${label} must be a string`);
  const trimmed = value.trim();
  if (required && trimmed.length === 0) throw fail(`${label} is required`);
  if (trimmed.length > max) throw fail(`${label} must be at most ${max} characters`);
  if (trimmed.includes('\0')) throw fail(`${label} must not contain NUL`);
  return trimmed;
}

function ttlOf(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw fail('ttlMs must be a number');
  if (value < MIN_TTL_MS || value > MAX_TTL_MS) {
    throw fail(`ttlMs must be between ${MIN_TTL_MS} and ${MAX_TTL_MS}`);
  }
  return value;
}

function metaOf(value) {
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) throw fail('meta must be a plain object');
  let serialized;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw fail('meta must be JSON-serializable');
  }
  if (serialized === undefined) throw fail('meta must be a plain object');
  if (serialized.length > MAX_META_CHARS) {
    throw fail(`meta must be at most ${MAX_META_CHARS} characters of JSON`);
  }
  return JSON.parse(serialized);
}

function dedupeOf(value) {
  if (value === undefined || value === null) return null;
  const key = text(value, 'dedupeKey', MAX_DEDUPE_CHARS);
  return key.length === 0 ? null : key;
}

function idOf(value) {
  return text(value, 'approval id', MAX_ID_CHARS, { required: true });
}

function newId() {
  return `ap-${randomBytes(4).toString('hex')}`;
}

function normalizeRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) return null;
  const status = APPROVAL_STATUSES.includes(raw.status) ? raw.status : 'pending';
  const createdAt = Number.isFinite(raw.createdAt) ? raw.createdAt : 0;
  const expiresAt = Number.isFinite(raw.expiresAt) ? raw.expiresAt : createdAt + DEFAULT_TTL_MS;
  return {
    id,
    kind: typeof raw.kind === 'string' ? raw.kind : '',
    summary: typeof raw.summary === 'string' ? raw.summary : '',
    detail: typeof raw.detail === 'string' ? raw.detail : '',
    status,
    dedupeKey: typeof raw.dedupeKey === 'string' && raw.dedupeKey.length > 0 ? raw.dedupeKey : null,
    meta: isPlainObject(raw.meta) ? raw.meta : {},
    createdAt,
    decidedAt: Number.isFinite(raw.decidedAt) ? raw.decidedAt : null,
    expiresAt,
    decidedBy: typeof raw.decidedBy === 'string' && raw.decidedBy.length > 0 ? raw.decidedBy : null,
    usedAt: Number.isFinite(raw.usedAt) ? raw.usedAt : null,
  };
}

/**
 * Persisted, expiring approval queue.
 *
 * @param {object} options
 * @param {{getSection: Function, setSection: Function}} options.store
 * @param {() => number} [options.now]
 * @param {number} [options.ttlMs] default TTL for new records (1 min … 24 h)
 */
export function createApprovals({ store, now = () => Date.now(), ttlMs = DEFAULT_TTL_MS } = {}) {
  if (!store || typeof store.getSection !== 'function' || typeof store.setSection !== 'function') {
    throw fail('store must provide getSection and setSection');
  }
  const defaultTtl = ttlOf(ttlMs, DEFAULT_TTL_MS);

  function clock() {
    const value = typeof now === 'function' ? now() : Date.now();
    return Number.isFinite(value) ? value : Date.now();
  }

  function read() {
    const section = store.getSection(APPROVALS_SECTION);
    if (!Array.isArray(section)) return [];
    return section.map(normalizeRecord).filter(Boolean);
  }

  function write(records) {
    const kept = records.slice(-MAX_APPROVALS);
    store.setSection(APPROVALS_SECTION, kept);
    return kept;
  }

  /** Drop the oldest settled record first; only then the oldest pending one. */
  function trim(records) {
    while (records.length > MAX_APPROVALS) {
      const index = records.findIndex((record) => record.status !== 'pending');
      records.splice(index === -1 ? 0 : index, 1);
    }
    return records;
  }

  function findIndex(records, id) {
    return records.findIndex((record) => record.id === id);
  }

  /** Mark one record expired in memory; returns true when it changed. */
  function expireIfStale(record, at) {
    if (record.status !== 'pending' || record.expiresAt > at) return false;
    record.status = 'expired';
    record.decidedAt = record.expiresAt;
    record.decidedBy = 'system';
    return true;
  }

  return {
    /** Create (or reuse) an approval request. */
    request({ kind, summary, detail = '', meta = {}, dedupeKey = null, ttlMs: requestTtl } = {}) {
      const cleanKind = text(kind, 'kind', MAX_KIND_CHARS, { required: true });
      if (!KIND_PATTERN.test(cleanKind)) throw fail('kind must be a short slug like worktree.create');
      const cleanSummary = text(summary, 'summary', MAX_SUMMARY_CHARS, { required: true });
      const cleanDetail = text(detail, 'detail', MAX_DETAIL_CHARS);
      const cleanMeta = metaOf(meta);
      const cleanDedupe = dedupeOf(dedupeKey);
      const ttl = ttlOf(requestTtl, defaultTtl);
      const at = clock();

      const records = read();
      let changed = false;
      for (const record of records) {
        // An expired 'pending' row is not a live duplicate: settle it, then
        // fall through and create a fresh request.
        if (expireIfStale(record, at)) changed = true;
      }
      if (cleanDedupe) {
        const existing = records.find(
          (record) => record.status === 'pending' && record.dedupeKey === cleanDedupe,
        );
        if (existing) {
          if (changed) write(records);
          return clone(existing);
        }
      }

      const record = {
        id: newId(),
        kind: cleanKind,
        summary: cleanSummary,
        detail: cleanDetail,
        status: 'pending',
        dedupeKey: cleanDedupe,
        meta: cleanMeta,
        createdAt: at,
        decidedAt: null,
        expiresAt: at + ttl,
        decidedBy: null,
        usedAt: null,
      };
      records.push(record);
      write(trim(records));
      return clone(record);
    },

    /** Newest first; `status` filters to one state. */
    list({ status } = {}) {
      const records = read();
      if (status !== undefined && status !== null) {
        if (!APPROVAL_STATUSES.includes(status)) throw fail('unknown approval status');
        return records.filter((record) => record.status === status).sort((a, b) => b.createdAt - a.createdAt);
      }
      return records.sort((a, b) => b.createdAt - a.createdAt);
    },

    get(id) {
      const wanted = typeof id === 'string' ? id.trim() : '';
      if (!wanted) return null;
      return clone(read().find((record) => record.id === wanted)) ?? null;
    },

    /** Approve/deny a pending request. Expired → marked expired, then throws. */
    decide(id, status, by = 'user') {
      if (status !== 'approved' && status !== 'denied') {
        throw fail("decision must be 'approved' or 'denied'");
      }
      const wanted = idOf(id);
      const byWho = text(by, 'decidedBy', MAX_BY_CHARS) || 'user';
      const records = read();
      const index = findIndex(records, wanted);
      if (index === -1) throw fail('approval not found');
      const record = records[index];
      if (record.status !== 'pending') throw fail(`approval is ${record.status}`);
      const at = clock();
      if (expireIfStale(record, at)) {
        write(records);
        throw fail('approval expired');
      }
      record.status = status;
      record.decidedAt = at;
      record.decidedBy = byWho;
      write(records);
      return clone(record);
    },

    /** Redeem an approval. Only approved, and only once. */
    consume(id) {
      const wanted = idOf(id);
      const records = read();
      const index = findIndex(records, wanted);
      if (index === -1) throw fail('approval not found');
      const record = records[index];
      if (record.status !== 'approved') throw fail(`approval is ${record.status}, not approved`);
      if (record.usedAt !== null) throw fail('approval already consumed');
      record.usedAt = clock();
      write(records);
      return clone(record);
    },

    /** Pending records past `expiresAt` become `expired`. */
    prune() {
      const records = read();
      const at = clock();
      let pruned = 0;
      for (const record of records) {
        if (expireIfStale(record, at)) pruned += 1;
      }
      if (pruned > 0) write(records);
      return { ok: true, pruned };
    },

    /** Live pending count (prunes stale rows first, so the badge is honest). */
    pendingCount() {
      const records = read();
      const at = clock();
      let pruned = 0;
      for (const record of records) {
        if (expireIfStale(record, at)) pruned += 1;
      }
      if (pruned > 0) write(records);
      return records.filter((record) => record.status === 'pending').length;
    },
  };
}
