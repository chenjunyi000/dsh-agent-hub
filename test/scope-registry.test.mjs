import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  createScopeRegistry,
  DEFAULT_SCOPE_TTL_MS,
  scopeRegistryFor,
} from '../src/scope-registry.js';

const ROOT = path.resolve('scope-registry-fixture');
const OTHER_ROOT = path.resolve('scope-registry-other');

function fixture(ttlMs = 60_000) {
  let current = 1_000;
  const registry = createScopeRegistry({ now: () => current, ttlMs });
  return {
    registry,
    advance(ms) {
      current += ms;
      return current;
    },
  };
}

test('overlapping and nested scopes conflict, disjoint scopes do not', () => {
  const { registry } = fixture();
  const lease = registry.reserve({ root: ROOT, ownerId: 'team-a', files: ['src'] });
  assert.equal(lease.ownerId, 'team-a');
  assert.deepEqual(lease.files, ['src']);
  assert.equal(lease.readOnly, false);
  assert.equal(lease.expiresAt, 1_000 + 60_000);

  assert.equal(registry.blockedBy({ root: ROOT, files: ['src/lib/x.js'] })?.ownerId, 'team-a');
  assert.equal(registry.blockedBy({ root: ROOT, files: ['src'] })?.ownerId, 'team-a');
  assert.equal(registry.blockedBy({ root: path.join(ROOT, '.'), files: ['src'] })?.ownerId, 'team-a');
  assert.equal(registry.blockedBy({ root: ROOT, files: ['docs'] }), null);
  assert.equal(registry.blockedBy({ root: OTHER_ROOT, files: ['src'] }), null);

  // A conflicting reservation does not replace the holder.
  assert.equal(registry.reserve({ root: ROOT, ownerId: 'team-b', files: ['src/app.js'] }), null);
  assert.deepEqual(registry.list().map((item) => item.ownerId), ['team-a']);
});

test('an empty file array reserves the whole checkout', () => {
  const { registry } = fixture();
  registry.reserve({ root: ROOT, ownerId: 'whole', files: [] });
  assert.equal(registry.blockedBy({ root: ROOT, files: ['anything'] })?.ownerId, 'whole');
  assert.equal(registry.blockedBy({ root: ROOT, files: [] })?.ownerId, 'whole');
  assert.equal(registry.blockedBy({ root: OTHER_ROOT, files: [] }), null);
});

test('read-only requests never take or observe a lease', () => {
  const { registry } = fixture();
  assert.equal(registry.reserve({ root: ROOT, ownerId: 'reader', files: ['src'], readOnly: true }), null);
  assert.deepEqual(registry.list(), []);
  registry.reserve({ root: ROOT, ownerId: 'writer', files: ['src'] });
  assert.equal(registry.blockedBy({ root: ROOT, files: ['src'], readOnly: true }), null);
  assert.equal(registry.blockedBy({ root: ROOT, files: ['docs'], readOnly: true }), null);
});

test('an owner does not conflict with itself and can re-reserve another scope', () => {
  const { registry } = fixture();
  registry.reserve({ root: ROOT, ownerId: 'a', files: ['src'] });
  assert.equal(registry.blockedBy({ root: ROOT, files: ['src'], excludeOwner: 'a' }), null);
  assert.equal(registry.blockedBy({ root: ROOT, files: ['src'], excludeOwner: 'other' })?.ownerId, 'a');
  assert.equal(registry.reserve({ root: ROOT, ownerId: 'b', files: ['src'] }), null);

  // Re-reserving replaces the owner's previous scope (it does not stack).
  registry.reserve({ root: ROOT, ownerId: 'a', files: ['docs'] });
  assert.equal(registry.blockedBy({ root: ROOT, files: ['src'] }), null);
  assert.equal(registry.blockedBy({ root: ROOT, files: ['docs'] })?.ownerId, 'a');
});

test('release is idempotent and removes only that owner', () => {
  const { registry } = fixture();
  registry.reserve({ root: ROOT, ownerId: 'a', files: ['src'] });
  registry.reserve({ root: ROOT, ownerId: 'b', files: ['docs'] });
  assert.equal(registry.release('a'), true);
  assert.equal(registry.release('a'), false);
  assert.equal(registry.release('missing'), false);
  assert.deepEqual(registry.list().map((item) => item.ownerId), ['b']);
  assert.equal(registry.blockedBy({ root: ROOT, files: ['src'] }), null);
  assert.equal(registry.blockedBy({ root: ROOT, files: ['docs'] })?.ownerId, 'b');
});

test('expired leases are swept and never block a new reservation', () => {
  const { registry, advance } = fixture(1_000);
  const lease = registry.reserve({ root: ROOT, ownerId: 'stale', files: ['src'] });
  assert.equal(lease.expiresAt, 2_000);

  advance(999);
  assert.equal(registry.blockedBy({ root: ROOT, files: ['src'] })?.ownerId, 'stale');
  assert.equal(registry.sweep(), 0);

  advance(1);
  assert.equal(registry.blockedBy({ root: ROOT, files: ['src'] }), null);
  assert.deepEqual(registry.list(), []);

  registry.reserve({ root: ROOT, ownerId: 'fresh', files: ['src'] });
  advance(1_001);
  assert.equal(registry.sweep(), 1);
  assert.equal(registry.blockedBy({ root: ROOT, files: ['src'] }), null);
});

test('a renewed lease refreshes its expiry and keeps the original reserved time', () => {
  const { registry, advance } = fixture(1_000);
  const first = registry.reserve({ root: ROOT, ownerId: 'a', files: ['src'] });
  advance(500);
  const renewed = registry.reserve({ root: ROOT, ownerId: 'a', files: ['src'] });
  assert.equal(renewed.reservedAt, first.reservedAt);
  assert.equal(renewed.expiresAt, 2_500);
  advance(999);
  assert.equal(registry.blockedBy({ root: ROOT, files: ['src'] })?.ownerId, 'a');
  advance(1);
  assert.equal(registry.blockedBy({ root: ROOT, files: ['src'] }), null);
});

test('the default TTL is thirty minutes', () => {
  const registry = createScopeRegistry({ now: () => 0 });
  const lease = registry.reserve({ root: ROOT, ownerId: 'a', files: [] });
  assert.equal(lease.expiresAt - lease.reservedAt, DEFAULT_SCOPE_TTL_MS);
  assert.equal(DEFAULT_SCOPE_TTL_MS, 30 * 60 * 1000);
});

test('invalid scopes and owners are refused before a lease is stored', () => {
  const { registry } = fixture();
  assert.throws(() => registry.reserve({ root: ROOT, ownerId: '', files: [] }), /ownerId/);
  assert.throws(() => registry.reserve({ root: '', ownerId: 'a', files: [] }), /root/);
  assert.throws(() => registry.reserve({ root: ROOT, ownerId: 'a', files: ['src/*.js'] }), /glob/);
  assert.throws(() => registry.reserve({ root: ROOT, ownerId: 'a', files: ['../secret'] }), /normalized/);
  assert.deepEqual(registry.list(), []);
});

test('the default registry is shared per store and isolated between stores', () => {
  const store = {};
  const first = scopeRegistryFor(store);
  assert.equal(scopeRegistryFor(store), first);
  assert.notEqual(scopeRegistryFor({}), first);

  first.reserve({ root: ROOT, ownerId: 'shared', files: ['src'] });
  assert.equal(scopeRegistryFor(store).blockedBy({ root: ROOT, files: ['src'] })?.ownerId, 'shared');
  assert.equal(scopeRegistryFor({}).blockedBy({ root: ROOT, files: ['src'] }), null);
});
