import test from 'node:test';
import assert from 'node:assert/strict';
import {
  APPROVAL_MODES,
  APPROVALS_SECTION,
  DEFAULT_TTL_MS,
  MAX_APPROVALS,
  MAX_TTL_MS,
  MIN_TTL_MS,
  createApprovals,
  permissionArgs,
  permissionSupported,
} from '../src/approvals.js';

const deep = (value) => JSON.parse(JSON.stringify(value));

/** In-memory stand-in for the two generic store section methods. */
function makeStore(initial = {}) {
  const sections = new Map(Object.entries(initial).map(([key, value]) => [key, deep(value)]));
  return {
    gets: [],
    getSection(name) {
      this.gets.push(name);
      const value = sections.get(name);
      return value === undefined ? undefined : deep(value);
    },
    setSection(name, value) {
      sections.set(name, deep(value));
      return deep(value);
    },
    raw(name) {
      return sections.get(name);
    },
  };
}

function makeClock(start = 1_700_000_000_000) {
  let current = start;
  return {
    now: () => current,
    advance(ms) {
      current += ms;
      return current;
    },
  };
}

function fixture(options = {}) {
  const store = makeStore();
  const clock = makeClock();
  const approvals = createApprovals({ store, now: clock.now, ...options });
  return { store, clock, approvals };
}

const claude = {
  ask: ['--permission-mode', 'manual'],
  auto: ['--permission-mode', 'acceptEdits'],
  review: ['--permission-mode', 'auto'],
  plan: ['--permission-mode', 'plan'],
  full: ['--permission-mode', 'bypassPermissions', '--allow-dangerously-skip-permissions'],
};

const codex = {
  ask: ['--sandbox', 'workspace-write'],
  auto: ['--approve-for-me'],
  review: ['--approve-for-me'],
  plan: ['--sandbox', 'read-only'],
  full: ['--dangerously-bypass-approvals-and-sandbox'],
};

test('APPROVAL_MODES is the contract list in order', () => {
  assert.deepEqual([...APPROVAL_MODES], ['ask', 'auto', 'review', 'plan', 'full']);
});

test('permissionArgs matches the claude table exactly', () => {
  for (const mode of APPROVAL_MODES) {
    assert.deepEqual(permissionArgs('claude', mode), claude[mode], `claude ${mode}`);
  }
});

test('permissionArgs matches the codex table exactly', () => {
  for (const mode of APPROVAL_MODES) {
    assert.deepEqual(permissionArgs('codex', mode), codex[mode], `codex ${mode}`);
  }
});

test('permissionArgs falls back to ask for unknown or missing modes', () => {
  assert.deepEqual(permissionArgs('claude', 'yolo'), claude.ask);
  assert.deepEqual(permissionArgs('claude', ''), claude.ask);
  assert.deepEqual(permissionArgs('claude', undefined), claude.ask);
  assert.deepEqual(permissionArgs('codex', 42), codex.ask);
  assert.deepEqual(permissionArgs('codex', 'FULL'), codex.full);
});

test('permissionArgs is empty for unsupported adapters and returns a fresh array', () => {
  assert.deepEqual(permissionArgs('opencode', 'full'), []);
  assert.deepEqual(permissionArgs('gemini', 'ask'), []);
  assert.deepEqual(permissionArgs('', 'full'), []);
  assert.deepEqual(permissionArgs(null, 'full'), []);
  const args = permissionArgs('claude', 'plan');
  args.push('--mutated');
  assert.deepEqual(permissionArgs('claude', 'plan'), claude.plan);
});

test('permissionSupported is true only for claude and codex', () => {
  assert.equal(permissionSupported('claude'), true);
  assert.equal(permissionSupported('codex'), true);
  assert.equal(permissionSupported(' Claude '), true);
  assert.equal(permissionSupported('opencode'), false);
  assert.equal(permissionSupported('grok'), false);
  assert.equal(permissionSupported(undefined), false);
});

test('request stores a pending record in section approvals with an expiry', () => {
  const { store, clock, approvals } = fixture();
  const record = approvals.request({
    kind: 'worktree.create',
    summary: 'Create worktree agent-hub/fix-login',
    detail: 'branch agent-hub/fix-login from HEAD',
    meta: { repo: 'D:/repo', nested: { deep: true } },
  });

  assert.match(record.id, /^ap-[0-9a-f]{8}$/);
  assert.equal(record.kind, 'worktree.create');
  assert.equal(record.status, 'pending');
  assert.equal(record.dedupeKey, null);
  assert.equal(record.decidedAt, null);
  assert.equal(record.decidedBy, null);
  assert.equal(record.usedAt, null);
  assert.deepEqual(record.meta, { repo: 'D:/repo', nested: { deep: true } });
  assert.equal(record.createdAt, clock.now());
  assert.equal(record.expiresAt, clock.now() + DEFAULT_TTL_MS);

  const stored = store.raw(APPROVALS_SECTION);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].id, record.id);
  assert.equal(store.gets.includes(APPROVALS_SECTION), true);
});

test('request rejects bad input', () => {
  const { approvals } = fixture();
  const base = { kind: 'task.full', summary: 'Start a full-access task' };

  assert.throws(() => approvals.request({ summary: 'x' }), /kind is required/);
  assert.throws(() => approvals.request({ kind: '   ', summary: 'x' }), /kind is required/);
  assert.throws(() => approvals.request({ kind: 'not a slug', summary: 'x' }), /slug/);
  assert.throws(() => approvals.request({ kind: 'k'.repeat(61), summary: 'x' }), /kind must be at most/);
  assert.throws(() => approvals.request({ kind: 'task.full' }), /summary is required/);
  assert.throws(() => approvals.request({ ...base, summary: 's'.repeat(201) }), /summary must be at most 200/);
  assert.throws(() => approvals.request({ ...base, detail: 'd'.repeat(4_001) }), /detail must be at most/);
  assert.throws(() => approvals.request({ ...base, detail: 7 }), /detail must be a string/);
  assert.throws(() => approvals.request({ ...base, meta: [] }), /meta must be a plain object/);
  assert.throws(() => approvals.request({ ...base, meta: 'nope' }), /meta must be a plain object/);
  assert.throws(() => approvals.request({ ...base, meta: { big: 'x'.repeat(8_001) } }), /meta must be at most/);
  assert.throws(() => approvals.request({ ...base, dedupeKey: 'k'.repeat(201) }), /dedupeKey must be at most/);
  assert.throws(() => approvals.request({ ...base, ttlMs: 0 }), /ttlMs must be between/);
  assert.throws(() => approvals.request({ ...base, ttlMs: MIN_TTL_MS - 1 }), /ttlMs must be between/);
  assert.throws(() => approvals.request({ ...base, ttlMs: MAX_TTL_MS + 1 }), /ttlMs must be between/);
  assert.throws(() => approvals.request({ ...base, ttlMs: 'soon' }), /ttlMs must be a number/);
  assert.equal(approvals.list().length, 0);
});

test('request with dedupeKey returns the existing pending record', () => {
  const { approvals } = fixture();
  const first = approvals.request({ kind: 'worktree.remove', summary: 'Remove', dedupeKey: 'wt-1' });
  const second = approvals.request({ kind: 'worktree.remove', summary: 'Remove again', dedupeKey: 'wt-1' });
  assert.equal(second.id, first.id);
  assert.equal(second.summary, 'Remove');
  assert.equal(approvals.list().length, 1);

  const other = approvals.request({ kind: 'worktree.remove', summary: 'Remove', dedupeKey: 'wt-2' });
  assert.notEqual(other.id, first.id);
  assert.equal(approvals.pendingCount(), 2);

  // Once decided, the key is free again.
  approvals.decide(first.id, 'approved');
  const third = approvals.request({ kind: 'worktree.remove', summary: 'Remove', dedupeKey: 'wt-1' });
  assert.notEqual(third.id, first.id);
  assert.equal(third.status, 'pending');
});

test('decide approves and denies, only for pending records', () => {
  const { clock, approvals } = fixture();
  const approved = approvals.request({ kind: 'task.full', summary: 'Full access' });
  const denied = approvals.request({ kind: 'worktree.create', summary: 'Create' });

  clock.advance(1_000);
  const decided = approvals.decide(approved.id, 'approved', 'architect');
  assert.equal(decided.status, 'approved');
  assert.equal(decided.decidedAt, clock.now());
  assert.equal(decided.decidedBy, 'architect');

  const rejected = approvals.decide(denied.id, 'denied');
  assert.equal(rejected.status, 'denied');
  assert.equal(rejected.decidedBy, 'user');

  assert.equal(approvals.get(approved.id).status, 'approved');
  assert.throws(() => approvals.decide(approved.id, 'denied'), /approval is approved/);
  assert.throws(() => approvals.decide('ap-missing', 'approved'), /approval not found/);
  assert.throws(() => approvals.decide(approved.id, 'maybe'), /decision must be/);
});

test('list filters by status newest first and get returns a clone', () => {
  const { clock, approvals } = fixture();
  const a = approvals.request({ kind: 'task.full', summary: 'one' });
  clock.advance(10);
  const b = approvals.request({ kind: 'task.full', summary: 'two' });
  clock.advance(10);
  approvals.decide(a.id, 'approved');

  assert.deepEqual(approvals.list().map((record) => record.id), [b.id, a.id]);
  assert.deepEqual(approvals.list({ status: 'pending' }).map((record) => record.id), [b.id]);
  assert.deepEqual(approvals.list({ status: 'denied' }), []);
  assert.throws(() => approvals.list({ status: 'bogus' }), /unknown approval status/);

  const got = approvals.get(b.id);
  got.status = 'approved';
  assert.equal(approvals.get(b.id).status, 'pending');
  assert.equal(approvals.get('ap-missing'), null);
});

test('deciding an expired approval marks it expired and throws', () => {
  const { store, clock, approvals } = fixture();
  const record = approvals.request({ kind: 'task.full', summary: 'expires', ttlMs: MIN_TTL_MS });

  clock.advance(MIN_TTL_MS);
  assert.throws(() => approvals.decide(record.id, 'approved'), /approval expired/);

  const stored = store.raw(APPROVALS_SECTION).find((entry) => entry.id === record.id);
  assert.equal(stored.status, 'expired');
  assert.equal(stored.decidedBy, 'system');
  assert.equal(stored.decidedAt, stored.expiresAt);
  assert.throws(() => approvals.decide(record.id, 'approved'), /approval is expired/);
});

test('prune expires only pending records that are past expiresAt', () => {
  const { clock, approvals } = fixture();
  const fresh = approvals.request({ kind: 'task.full', summary: 'fresh', ttlMs: 10 * 60_000 });
  const stale = approvals.request({ kind: 'task.full', summary: 'stale', ttlMs: MIN_TTL_MS });
  const settled = approvals.request({ kind: 'task.full', summary: 'settled' });
  approvals.decide(settled.id, 'approved');

  assert.deepEqual(approvals.prune(), { ok: true, pruned: 0 });

  clock.advance(MIN_TTL_MS + 1);
  assert.deepEqual(approvals.prune(), { ok: true, pruned: 1 });
  assert.equal(approvals.get(stale.id).status, 'expired');
  assert.equal(approvals.get(fresh.id).status, 'pending');
  assert.equal(approvals.get(settled.id).status, 'approved');
  assert.deepEqual(approvals.prune(), { ok: true, pruned: 0 });

  // An expired-by-time pending row is not deduped against: a new request wins.
  const again = approvals.request({ kind: 'task.full', summary: 'stale', ttlMs: MIN_TTL_MS, dedupeKey: 'x' });
  clock.advance(MIN_TTL_MS + 1);
  const replacement = approvals.request({ kind: 'task.full', summary: 'stale', ttlMs: MIN_TTL_MS, dedupeKey: 'x' });
  assert.notEqual(replacement.id, again.id);
  assert.equal(replacement.status, 'pending');
  assert.equal(approvals.get(again.id).status, 'expired');
});

test('consume redeems an approved approval exactly once', () => {
  const { clock, approvals } = fixture();
  const approved = approvals.request({ kind: 'worktree.create', summary: 'Create' });
  const denied = approvals.request({ kind: 'worktree.create', summary: 'Create 2' });
  const pending = approvals.request({ kind: 'worktree.create', summary: 'Create 3' });
  approvals.decide(approved.id, 'approved');
  approvals.decide(denied.id, 'denied');

  clock.advance(500);
  const used = approvals.consume(approved.id);
  assert.equal(used.usedAt, clock.now());
  assert.equal(approvals.get(approved.id).usedAt, clock.now());

  assert.throws(() => approvals.consume(approved.id), /already consumed/);
  assert.throws(() => approvals.consume(pending.id), /not approved/);
  assert.throws(() => approvals.consume(denied.id), /not approved/);
  assert.throws(() => approvals.consume('ap-missing'), /approval not found/);
});

test('pendingCount ignores decided and expired records', () => {
  const { clock, approvals } = fixture();
  assert.equal(approvals.pendingCount(), 0);
  const a = approvals.request({ kind: 'task.full', summary: 'a', ttlMs: MIN_TTL_MS });
  approvals.request({ kind: 'task.full', summary: 'b' });
  const c = approvals.request({ kind: 'task.full', summary: 'c' });
  approvals.decide(c.id, 'denied');
  assert.equal(approvals.pendingCount(), 2);

  clock.advance(MIN_TTL_MS + 1);
  assert.equal(approvals.pendingCount(), 1);
  assert.equal(approvals.get(a.id).status, 'expired');
});

test('the queue is capped and survives a fresh instance on the same store', () => {
  const { store, clock, approvals } = fixture();
  const ids = [];
  for (let index = 0; index < MAX_APPROVALS + 5; index += 1) {
    clock.advance(1);
    ids.push(approvals.request({ kind: 'task.full', summary: `request ${index}` }).id);
  }
  const stored = store.raw(APPROVALS_SECTION);
  assert.equal(stored.length, MAX_APPROVALS);
  assert.equal(stored.some((record) => record.id === ids[0]), false);

  const reopened = createApprovals({ store, now: clock.now });
  assert.equal(reopened.list().length, MAX_APPROVALS);
  assert.notEqual(reopened.get(ids.at(-1)), null);
});

test('createApprovals validates the store and the default ttl', () => {
  assert.throws(() => createApprovals({}), /store must provide/);
  assert.throws(() => createApprovals({ store: { getSection() {} } }), /store must provide/);
  assert.throws(() => createApprovals({ store: makeStore(), ttlMs: MIN_TTL_MS - 1 }), /ttlMs must be between/);
  assert.throws(() => createApprovals({ store: makeStore(), ttlMs: 'x' }), /ttlMs must be a number/);

  const store = makeStore();
  const clock = makeClock();
  const shortLived = createApprovals({ store, now: clock.now, ttlMs: MIN_TTL_MS });
  const record = shortLived.request({ kind: 'task.full', summary: 'short' });
  assert.equal(record.expiresAt, clock.now() + MIN_TTL_MS);
  assert.equal(MAX_TTL_MS, 24 * 60 * 60_000);
});
