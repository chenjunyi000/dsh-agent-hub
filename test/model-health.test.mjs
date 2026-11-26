import test from 'node:test';
import assert from 'node:assert/strict';
import * as health from '../src/model-health.js';
import { resolveCard as realResolveCard } from '../src/keyword-router.js';

const TAB = String.fromCharCode(9);
const NEWLINE = String.fromCharCode(10);
const UNIT = String.fromCharCode(1);
const DEL = String.fromCharCode(0x7F);
const LINE_SEPARATOR = String.fromCharCode(0x2028);
const LONE_SURROGATE = String.fromCharCode(0xD800);
const QUOTE = String.fromCharCode(96);
/** A JSON text's own escapes, built here so that no backslash is written in this file. */
const ESCAPE = String.fromCharCode(92);
const LONE_ESCAPE = ESCAPE + 'ud800';
const DAY = 24 * 60 * 60 * 1000;
const entry = (provider, model, name = model) => ({ provider, model, name });
/** A stored pause with the fields the struct has, as its JSON spells them. */
const pause = (provider, model, until, rest = '') => (
  '{"provider":"' + provider + '","model":"' + model + '","reason":"r","until":' + until + ',"failures":1,"providerDown":false' + rest + '}'
);

/**
 * Stand-in for `panda_router::resolve_card` (panda_router.rs:145-148), whose port the router
 * module owns (`keyword-router.js`). It is `Catalog::resolve_uncached` (panda_router/cards.rs:361-373)
 * with only the steps these fixtures reach: the harness table, then an exact card id, an exact
 * model and a case/separator-insensitive key (`alias_key`, cards.rs:232-234) over the two cards
 * below. The shared-key rule (cards.rs:311-324) and the fuzzy step (:327-341) are left out: over
 * the reference's bundled catalog (data/cards.json and data/pandacode_cards.json, 156 cards) none
 * of the names used in this file reaches either with a match, and the router module's port of it
 * answers the same for each. The first test pins the answers.
 */
const HARNESS_MAP = [
  ['claude', 'claude-opus-5-5', 'claude-opus-5.5'],            // data/harness_map.json:8
  ['claude', 'claude-sonnet-5-5', 'claude-sonnet-5.5'],        // data/harness_map.json:9
  ['commandcode', 'claude-sonnet-5-5', 'claude-sonnet-5.5'],   // data/harness_map.json:84
  ['commandcode', 'claude-opus-5-5', 'claude-opus-5.5'],       // data/harness_map.json:89
];
const CARDS = [
  ['claude-opus-5.5', 'claude-opus-5-5'],                      // data/cards.json:4
  ['claude-sonnet-5.5', 'claude-sonnet-5-5'],                  // data/cards.json:5
];
const aliasKey = (name) => [...name.toLowerCase()].filter((c) => /^[a-z0-9]$/.test(c)).join('');
const tail = (name) => name.split('/').pop();
const INDEX = new Map();
for (const [id, model] of CARDS) {
  for (const key of new Set([aliasKey(id), aliasKey(tail(id)), aliasKey(model), aliasKey(tail(model))])) {
    if (key) INDEX.set(key, INDEX.has(key) && INDEX.get(key) !== id ? null : id);
  }
}
function resolveAlias(name) {
  const byId = CARDS.find(([id]) => id === name);
  if (byId) return byId[0];
  const byModel = CARDS.filter(([, model]) => model === name || model === tail(name));
  if (byModel.length === 1) return byModel[0][0];
  for (const key of new Set([aliasKey(name), aliasKey(tail(name))])) {
    if (key && INDEX.has(key)) return INDEX.get(key);
  }
  return null;
}
function resolveCard(provider, model, name) {
  const row = HARNESS_MAP.find(([p, m]) => p === provider && m === model);
  if (row) return row[2];
  if (model !== 'default') return resolveAlias(model);
  // "Default · Claude Sonnet 5.5 · Claude Code": exactly one segment must name a card.
  const found = name.split('·').map((part) => resolveAlias(part.trim()));
  const hits = [...new Set(found.filter(Boolean))];
  return hits.length === 1 ? hits[0] : null;
}

test("the stand-in resolver answers what the reference's catalog answers for the names used here", () => {
  const names = [
    ['claude', 'claude-sonnet-5-5', 'claude-sonnet-5-5'],
    ['commandcode', 'claude-sonnet-5-5', 'claude-sonnet-5-5'],
    ['commandcode', 'claude-opus-5-5', 'claude-opus-5-5'],
    ['claude', 'claude-sonnet-5-5', 'Sonnet · Claude Code'],
    ['opencode', 'claude-sonnet-5-5', 'Sonnet · OpenCode'],
    ['opencode', 'anthropic/claude-sonnet-5-5', 'Claude Sonnet'],
    ['claude-sonnet-5.5', 'x', 'a card id'],
    ['commandcode', 'acme/custom-9', 'acme/custom-9'],
    ['opencode', 'acme/custom-9', 'acme/custom-9'],
    ['kilo', 'default', 'default'],
    ['cline', 'default', 'default'],
    ['claude', 'default', 'Default · Claude Sonnet 5.5 · Claude Code'],
    ['commandcode', 'default', 'Default · Claude Sonnet 5.5 · Command Code'],
    ['kilo', 'default', 'Default · Claude Sonnet 5.5 · Kilo Code'],
    ['claude', 'default', 'Default · Claude Opus 5.5 · Claude Code'],
    ['claude', 'default', 'Sonnet or Opus'],
    ['unknown', 'not-a-model', 'not-a-model'],
  ];
  assert.deepEqual(names.map(([provider, model, name]) => resolveCard(provider, model, name)), [
    'claude-sonnet-5.5',
    'claude-sonnet-5.5',
    'claude-opus-5.5',
    'claude-sonnet-5.5',
    'claude-sonnet-5.5',
    'claude-sonnet-5.5',
    null,
    null,
    null,
    null,
    null,
    'claude-sonnet-5.5',
    'claude-sonnet-5.5',
    'claude-sonnet-5.5',
    'claude-opus-5.5',
    null,
    null,
  ]);
  // The hub's real resolver (`panda_router::resolve_card`) answers the same for every one of them.
  assert.deepEqual(names.map(([provider, model, name]) => realResolveCard(provider, model, name)), names.map(([provider, model, name]) => resolveCard(provider, model, name)));
});

/* ------------------------------------------- the reference's own tests, transcribed */

test('cooldown_doubles_and_caps_even_after_expiry (model_health.rs:240-250)', () => {
  let registry = health.defaultRegistry();
  let now = 100;
  [10, 20, 40, 80, 120, 120, 120].forEach((minutes, i) => {
    registry = health.recordFailure(registry, 'p', 'm', 'failed', now).registry;
    const paused = health.modelHealthList(registry, now)[0];
    assert.equal(paused.failures, i + 1);
    assert.equal(paused.until, now + minutes * 60 * 1000);
    now = paused.until;
  });
  // One model, paused over and over: each failure takes the other's place.
  assert.equal(registry.entries.length, 1);
  assert.deepEqual(Object.keys(registry.entries[0]), ['provider', 'model', 'reason', 'until', 'failures', 'providerDown', 'at']);
  assert.deepEqual(registry.entries[0], {
    provider: 'p', model: 'm', reason: 'failed',
    until: 100 + (10 + 20 + 40 + 80 + 120 + 120 + 120) * 60 * 1000,
    failures: 7, providerDown: false, at: 100 + (10 + 20 + 40 + 80 + 120 + 120) * 60 * 1000,
  });
  // The loop leaves `now` at the last `until` (`now = entry.until` runs after the last failure too).
  assert.equal(now, 100 + (10 + 20 + 40 + 80 + 120 + 120 + 120) * 60 * 1000);
});

test('expiry_restores_health_at_deadline (model_health.rs:253-259)', () => {
  let registry = health.defaultRegistry();
  registry = health.recordFailure(registry, 'p', 'm', 'failed', 100).registry;
  assert.equal(health.isHealthy(registry, 'p', 'm', 100 + health.COOLDOWN_MS - 1), false);
  assert.equal(health.isHealthy(registry, 'p', 'm', 100 + health.COOLDOWN_MS), true);
  assert.deepEqual(health.modelHealthList(registry, 100 + health.COOLDOWN_MS), []);
});

test('success_clears_failure_and_resets_backoff (model_health.rs:262-275)', () => {
  const provider = 'model-health-success-test';
  let registry = health.defaultRegistry();
  registry = health.recordFailure(registry, provider, 'm', 'failed', 1_000).registry;
  assert.equal(health.isHealthy(registry, provider, 'm', 1_000), false);
  registry = health.recordSuccess(registry, provider, 'm', 2_000).registry;
  assert.equal(health.isHealthy(registry, provider, 'm', 2_000), true);
  registry = health.recordFailure(registry, provider, 'm', 'failed again', 3_000).registry;
  const found = health.modelHealthList(registry, 3_000).find((e) => e.provider === provider);
  assert.equal(found.failures, 1);
  assert.equal(found.until, 3_000 + health.COOLDOWN_MS);
  registry = health.recordSuccess(registry, provider, 'm', 4_000).registry;
  assert.deepEqual(registry, { entries: [], last_success: { [provider]: 4_000 } });
  // The reference's free functions read its clock: with none given, the port reads the wall clock.
  registry = health.recordFailure(health.defaultRegistry(), provider, 'm', 'failed').registry;
  assert.equal(health.isHealthy(registry, provider, 'm'), false);
  // Measured from the time the failure was recorded, not from a second reading of the clock: a millisecond between
  // two readings would put the probe past the end of the cooldown.
  const at = registry.entries[0].at;
  assert.ok(Math.abs(at - Date.now()) < 5_000, 'the failure is recorded at the wall clock');
  assert.equal(health.isHealthy(registry, provider, 'm', at + health.COOLDOWN_MS - 1), false);
  assert.equal(health.isHealthy(registry, provider, 'm', at + health.COOLDOWN_MS), true);
  registry = health.recordSuccess(registry, provider, 'm').registry;
  assert.equal(health.isHealthy(registry, provider, 'm'), true);
});

test('provider_down_needs_two_distinct_active_models (model_health.rs:278-293)', () => {
  let registry = health.defaultRegistry();
  registry = health.recordFailure(registry, 'p', 'one', 'failed', 0).registry;
  registry = health.recordFailure(registry, 'p', 'one', 'failed', 0).registry;
  assert.equal(health.isHealthy(registry, 'p', 'other', 0), true);
  registry = health.recordFailure(registry, 'p', 'two', 'failed', 100).registry;
  assert.equal(health.isHealthy(registry, 'p', 'other', 100), false);
  assert.ok(health.modelHealthList(registry, 100).every((e) => e.providerDown));
  assert.equal(health.isHealthy(registry, 'q', 'other', 100), true);
  assert.equal(health.isHealthy(registry, 'p', 'other', 100 + health.COOLDOWN_MS), true);
  assert.equal(health.isHealthy(registry, 'p', 'one', 100 + health.COOLDOWN_MS), false);
  registry = health.recordFailure(registry, 'p', 'two', 'failed', 200).registry;
  registry = health.modelHealthClear(registry, 'p', 'one', 200).registry;
  assert.equal(health.isHealthy(registry, 'p', 'other', 200), true);
  assert.equal(health.isHealthy(registry, 'p', 'two', 200), false);
});

test('a_success_ends_a_provider_outage_but_keeps_other_pauses (model_health.rs:296-309)', () => {
  let registry = health.defaultRegistry();
  registry = health.recordFailure(registry, 'p', 'one', 'failed', 10).registry;
  registry = health.recordFailure(registry, 'p', 'two', 'failed', 10).registry;
  assert.equal(health.isHealthy(registry, 'p', 'three', 20), false);
  registry = health.recordSuccess(registry, 'p', 'three', 30).registry;
  assert.equal(health.isHealthy(registry, 'p', 'three', 40), true);
  assert.equal(health.isHealthy(registry, 'p', 'one', 40), false);
  assert.equal(health.isHealthy(registry, 'p', 'two', 40), false);
  assert.ok(health.modelHealthList(registry, 40).every((e) => !e.providerDown));
  // New failures after the success count again.
  registry = health.recordFailure(registry, 'p', 'one', 'failed', 50).registry;
  registry = health.recordFailure(registry, 'p', 'four', 'failed', 50).registry;
  assert.equal(health.isHealthy(registry, 'p', 'three', 60), false);
});

test('unrated_models_fail_over_by_exact_model_id (model_health.rs:312-318)', () => {
  const registry = health.defaultRegistry();
  const failed = entry('commandcode', 'acme/custom-9');
  const pool = [entry('opencode', 'acme/custom-9'), entry('opencode', 'acme/custom-8'), entry('kilo', 'default')];
  const only = entry('opencode', 'acme/custom-9');
  assert.deepEqual(health.sameModelAlternatives(registry, failed, pool, { now: 0, resolveCard }), [only]);
  assert.deepEqual(
    health.sameModelAlternatives(registry, entry('kilo', 'default'), [entry('cline', 'default')], { now: 0, resolveCard }),
    [],
  );
  // Without a card resolver, as in the reference when its card catalog failed to load.
  assert.deepEqual(health.sameModelAlternatives(registry, failed, pool, { now: 0 }), [only]);
  assert.deepEqual(health.sameModelAlternatives(registry, entry('kilo', 'default'), [entry('cline', 'default')], { now: 0 }), []);
});

test('registry_round_trips_through_json (model_health.rs:321-327)', () => {
  let registry = health.defaultRegistry();
  registry = health.recordFailure(registry, 'p', 'm', 'boom', 5).registry;
  registry = health.recordSuccess(registry, 'q', 'n', 7).registry;
  const file = health.writeRegistry(registry);
  assert.equal(file.ok, true);
  assert.equal(
    file.json,
    '{"entries":[{"provider":"p","model":"m","reason":"boom","until":600005,"failures":1,"providerDown":false,"at":5}],"last_success":{"q":7}}',
  );
  const back = health.readRegistry(file.json, 0);
  assert.deepEqual([back.entries[0].at, back.entries[0].reason, back.last_success.q], [5, 'boom', 7]);
  assert.deepEqual(back, registry);
  // Parsed or stored, text or not: the same registry to every function.
  assert.equal(health.isHealthy(file.json, 'p', 'm', 6), false);
  assert.equal(health.isHealthy(JSON.parse(file.json), 'p', 'm', 6), false);
  assert.equal(health.writeRegistry(file.json).json, file.json);
});

test('alternatives_match_real_cards_across_healthy_providers_in_order (model_health.rs:330-352)', () => {
  let registry = health.defaultRegistry();
  const failed = entry('claude', 'claude-sonnet-5-5');
  const alternate = entry('commandcode', 'claude-sonnet-5-5');
  const pool = [failed, alternate, entry('commandcode', 'claude-opus-5-5'), alternate];
  assert.notEqual(resolveCard(failed.provider, failed.model, failed.name), null);
  assert.deepEqual(health.sameModelAlternatives(registry, failed, pool, { now: 0, resolveCard }), [alternate, alternate]);
  registry = health.recordFailure(registry, 'commandcode', 'claude-sonnet-5-5', 'failed', 0).registry;
  assert.deepEqual(health.sameModelAlternatives(registry, failed, pool, { now: 0, resolveCard }), []);
  assert.deepEqual(
    health.sameModelAlternatives(registry, entry('unknown', 'not-a-model'), pool, { now: 0, resolveCard }),
    [],
  );
});

test('healthy_filters_paused_models_and_provider_outages_without_reordering (model_health.rs:355-377)', () => {
  let registry = health.defaultRegistry();
  for (const [provider, model] of [['down', 'one'], ['down', 'two'], ['partial', 'one']]) {
    registry = health.recordFailure(registry, provider, model, 'failed', 0).registry;
  }
  const first = entry('partial', 'two');
  const last = entry('up', 'one');
  const pool = [entry('down', 'other'), first, entry('partial', 'one'), last];
  const kept = health.healthy(registry, pool, 0);
  assert.deepEqual(kept, [first, last]);
  // The pool's own entries, not copies.
  assert.equal(kept[0], first);
  assert.equal(kept[1], last);
  const provider = 'model-health-filter-test';
  let stored = health.recordFailure(health.defaultRegistry(), provider, 'bad', 'failed').registry;
  const good = entry(provider, 'good');
  assert.deepEqual(health.healthy(stored, [entry(provider, 'bad'), good]), [good]);
  stored = health.recordSuccess(stored, provider, 'bad').registry;
  assert.deepEqual(health.healthy(stored, [entry(provider, 'bad'), good]), [entry(provider, 'bad'), good]);
});

test('clear_scopes_and_serialized_reason_are_bounded (model_health.rs:380-397)', () => {
  let registry = health.defaultRegistry();
  registry = health.recordFailure(registry, 'p', 'one', '🦀'.repeat(400), 0).registry;
  registry = health.recordFailure(registry, 'p', 'two', 'failed', 0).registry;
  registry = health.recordFailure(registry, 'q', 'one', 'failed', 0).registry;
  const first = health.modelHealthList(registry, 0)[0];
  assert.equal([...first.reason].length, 300);
  // Characters, not UTF-16 units: the crab is two of those.
  assert.equal(first.reason.length, 600);
  assert.deepEqual(first, {
    provider: 'p', model: 'one', reason: '🦀'.repeat(300), until: health.COOLDOWN_MS, failures: 1, providerDown: true,
  });
  registry = health.modelHealthClear(registry, 'p', 'one', 0).registry;
  assert.equal(health.modelHealthList(registry, 0).length, 2);
  assert.equal(health.modelHealthList(registry, 0)[0].providerDown, false);
  registry = health.modelHealthClear(registry, 'p', null, 0).registry;
  assert.equal(health.modelHealthList(registry, 0)[0].provider, 'q');
  registry = health.modelHealthClear(registry, null, null, 0).registry;
  assert.deepEqual(health.modelHealthList(registry, 0), []);
});

/* ------------------------------------------------------ what is stored and read */

test('the list is the Settings page shape; an outage is worked out when asked, never stored', () => {
  // `Unhealthy` (model-routing.ts:16). The reference's command answers the same entry with `at`.
  let registry = health.defaultRegistry();
  registry = health.recordFailure(registry, 'p', 'one', 'overloaded', 1_000).registry;
  registry = health.recordFailure(registry, 'p', 'two', 'timed out', 1_000).registry;
  registry = health.recordFailure(registry, 'q', 'one', 'rate limited', 1_000).registry;
  const list = health.modelHealthList(registry, 2_000);
  const until = 1_000 + health.COOLDOWN_MS;
  assert.deepEqual(list, [
    { provider: 'p', model: 'one', reason: 'overloaded', until, failures: 1, providerDown: true },
    { provider: 'p', model: 'two', reason: 'timed out', until, failures: 1, providerDown: true },
    { provider: 'q', model: 'one', reason: 'rate limited', until, failures: 1, providerDown: false },
  ]);
  assert.deepEqual(Object.keys(list[0]), ['provider', 'model', 'reason', 'until', 'failures', 'providerDown']);
  assert.deepEqual(registry.entries.map((e) => [e.providerDown, e.at]), [[false, 1_000], [false, 1_000], [false, 1_000]]);
  // In the order first paused, latest failure last.
  registry = health.recordFailure(registry, 'q', 'two', 'failed', 1_500).registry;
  assert.deepEqual(health.modelHealthList(registry, 2_000).map((e) => e.provider + '/' + e.model), ['p/one', 'p/two', 'q/one', 'q/two']);
  // A pause that ran out is off the list; one taken later stays until its own time passes.
  assert.deepEqual(health.modelHealthList(registry, until).map((e) => e.provider + '/' + e.model), ['q/two']);
  assert.deepEqual(health.modelHealthList(registry, 601_500), []);
  // Nothing stored is nothing paused.
  assert.deepEqual(health.modelHealthList(undefined, 5), []);
  assert.deepEqual(health.modelHealthList('not a registry', 5), []);
});

test('store writes compact JSON in the struct order, escaping as serde_json does', () => {
  // `to_vec` (`model_health.rs:87`), not `to_vec_pretty`.
  assert.deepEqual(health.writeRegistry(health.defaultRegistry()), { ok: true, json: '{"entries":[],"last_success":{}}' });
  const reason = 'tab' + TAB + 'line' + NEWLINE + ESCAPE + '"' + '/' + UNIT + DEL + '·' + LINE_SEPARATOR + 'é🦀';
  const registry = health.recordFailure(health.defaultRegistry(), 'a"b', 'm', reason, 7).registry;
  assert.deepEqual(Object.keys(registry), ['entries', 'last_success']);
  assert.deepEqual(Object.keys(registry.entries[0]), ['provider', 'model', 'reason', 'until', 'failures', 'providerDown', 'at']);
  assert.equal(health.writeRegistry(registry).json,
    '{"entries":[{"provider":"a' + ESCAPE + '"b","model":"m","reason":"tab' + ESCAPE + 'tline' + ESCAPE + 'n'
    + ESCAPE + ESCAPE + ESCAPE + '"/' + ESCAPE + 'u0001' + DEL + '·' + LINE_SEPARATOR + 'é🦀'
    + '","until":600007,"failures":1,"providerDown":false,"at":7}],"last_success":{}}');
  // What a change answers is the text of the registry it answers.
  const changed = health.recordSuccess(registry, 'q', 'n', 9);
  assert.equal(changed.json, health.writeRegistry(changed.registry).json);
  // Only the struct's fields, in the struct's order, are written; a map keeps its own order.
  const messy = {
    last_success: { b: 2, a: 1 },
    entries: [{ at: 5, providerDown: false, failures: 1, until: 9, reason: 'r', model: 'm', provider: 'p', future: 1 }],
    future: 2,
  };
  assert.equal(health.writeRegistry(messy).json,
    '{"entries":[{"provider":"p","model":"m","reason":"r","until":9,"failures":1,"providerDown":false,"at":5}],"last_success":{"b":2,"a":1}}');
  // Stored text is written back as the reference would have written it.
  assert.equal(health.writeRegistry('[[],{"q":7}]').json, '{"entries":[],"last_success":{"q":7}}');
  // A harness may be called anything an object can be keyed with.
  const odd = health.recordSuccess(health.defaultRegistry(), '__proto__', 'm', 3).registry;
  assert.equal(Object.hasOwn(odd.last_success, '__proto__'), true);
  assert.equal(health.writeRegistry(odd).json, '{"entries":[],"last_success":{"__proto__":3}}');
});

test('the writer refuses what no Registry can hold, with the reference reader message', () => {
  // serde_json 1.0.151, as the reference's `Registry` is derived with it.
  const refuse = (registry, error) => assert.deepEqual(health.writeRegistry(registry), { ok: false, error });
  refuse(undefined, 'invalid type: undefined, expected struct Registry');
  refuse(null, 'invalid type: null, expected struct Registry');
  refuse('not json', 'expected value');
  refuse(3, 'invalid type: integer ' + QUOTE + '3' + QUOTE + ', expected struct Registry');
  refuse({}, 'missing field ' + QUOTE + 'entries' + QUOTE);
  refuse({ entries: null }, 'invalid type: null, expected a sequence');
  refuse({ entries: [3] }, 'invalid type: integer ' + QUOTE + '3' + QUOTE + ', expected struct Unhealthy');
  refuse({ entries: [{}] }, 'missing field ' + QUOTE + 'provider' + QUOTE);
  refuse({ entries: [{ provider: 'p', model: 'm', reason: 'r', until: 1, failures: 1 }] },
    'missing field ' + QUOTE + 'providerDown' + QUOTE);
  refuse({ entries: [{ provider: 'p', model: 'm', reason: 'r', until: 1, failures: 1, providerDown: 'false' }] },
    'invalid type: string "false", expected a boolean');
  refuse({ entries: [{ provider: 'p', model: 'm', reason: 'r', until: 1, failures: 1, providerDown: false, at: null }] },
    'invalid type: null, expected u64');
  refuse({ entries: [{ provider: 'p', model: 'm', reason: 'r', until: -1, failures: 1, providerDown: false }] },
    'invalid value: integer ' + QUOTE + '-1' + QUOTE + ', expected u64');
  refuse({ entries: [{ provider: 'p', model: 'm', reason: 'r', until: 1.5, failures: 1, providerDown: false }] },
    'invalid type: floating point ' + QUOTE + '1.5' + QUOTE + ', expected u64');
  refuse({ entries: [{ provider: 'p', model: 'm', reason: 'r', until: 1, failures: 4294967296, providerDown: false }] },
    'invalid value: integer ' + QUOTE + '4294967296' + QUOTE + ', expected u32');
  refuse({ entries: [], last_success: [] }, 'invalid type: sequence, expected a map');
  refuse({ entries: [], last_success: { q: '7' } }, 'invalid type: string "7", expected u64');
  // A map is read in its own order, and a missing field is missed only after that.
  refuse({ last_success: 3, entries: 'x' }, 'invalid type: integer ' + QUOTE + '3' + QUOTE + ', expected a map');
  refuse({ entries: 'x', last_success: 3 }, 'invalid type: string "x", expected a sequence');
  refuse({ extra: 1, last_success: 1 }, 'invalid type: integer ' + QUOTE + '1' + QUOTE + ', expected a map');
  // A sequence gives the fields by position: long enough for all but the defaulted ones, and no longer.
  refuse([], 'invalid length 0, expected struct Registry with 2 elements');
  refuse([[], 3], 'invalid type: integer ' + QUOTE + '3' + QUOTE + ', expected a map');
  refuse([[], {}, 1], 'trailing characters');
  refuse({ entries: [[]] }, 'invalid length 0, expected struct Unhealthy with 7 elements');
  refuse({ entries: [['p', 'm', 'r', 1, 1]] }, 'invalid length 5, expected struct Unhealthy with 7 elements');
  refuse({ entries: [['p', 'm', 'r', 1, 1, false, 5, 6]] }, 'trailing characters');
  // A string no Rust `String` could hold: a surrogate escape that pairs with nothing.
  refuse({ entries: [{ provider: 'p', model: 'm', reason: LONE_SURROGATE, until: 1, failures: 1, providerDown: false }] },
    'lone leading surrogate in hex escape');
});

test('load reads what serde reads; anything else is no registry (model_health.rs:72-82)', () => {
  const empty = health.defaultRegistry();
  const unreadable = [
    undefined, null, '', ' ', 'not json', '[{}]', 'null', '3', 'true', '"x"',
    '{"entries":null}', '{"entries":{}}', '{"entries":[null]}', '{"entries":[{}]}',
    '{"entries":[{"provider":"p","model":"m","reason":"r","until":1,"failures":1}]}',
    '{"entries":[],"last_success":null}', '{"entries":[],"last_success":3}', '{"entries":[],"last_success":{"q":"7"}}',
    '{"entries":[' + pause('p', 'm', -1) + ']}',
    '{"entries":[' + pause('p', 'm', '4294967295.5') + ']}',
    '{"entries":[' + pause('p', 'm', '18446744073709551616') + ']}',
    // Past 2^53-1 an integer is no longer exact here, so it is refused like one out of range.
    '{"entries":[' + pause('p', 'm', 1, ',"at":9007199254740992') + ']}',
    '{"entries":[{"provider":"p","model":"m","reason":"' + LONE_ESCAPE + '","until":1,"failures":1,"providerDown":false}]}',
    '{"entries":[{"provider":"' + LONE_ESCAPE + '","model":"m","reason":"r","until":1,"failures":1,"providerDown":false}]}',
    '{"entries":[],"last_success":{"' + LONE_ESCAPE + '":7}}',
    '{"entries":[],"' + LONE_ESCAPE + '":1}',
    { entries: 'x' }, 'x', [], '[]',
  ];
  for (const source of unreadable) {
    assert.deepEqual(health.readRegistry(source, 0), empty, String(source));
    assert.deepEqual(health.normalizeRegistry(source), empty, String(source));
  }
  // A file saved before `at` and `last_success` existed.
  const early = '{"entries":[' + pause('p', 'm', 600000) + ']}';
  const read = health.readRegistry(early, 0);
  assert.deepEqual(read, {
    entries: [{ provider: 'p', model: 'm', reason: 'r', until: 600000, failures: 1, providerDown: false, at: 0 }],
    last_success: {},
  });
  // Parsed or as text, the same.
  assert.deepEqual(health.readRegistry(JSON.parse(early), 0), read);
  assert.deepEqual(health.readRegistry({ entries: read.entries }, 0), read);
  // A field the struct does not have is never read, not even to check it.
  const ignored = health.readRegistry(
    '{"entries":[],"junk":{"a":["' + LONE_ESCAPE + '",1.5,1e3,{"' + LONE_ESCAPE + '":null}]},"last_success":{"q":7},"future":"' + LONE_ESCAPE + '"}',
    // A bare escape where a value should be is no document at all, on either side.
    '{"entries":[],"junk":[' + LONE_ESCAPE + '],"last_success":{"q":7}}',
    0,
  );
  assert.deepEqual(ignored, { entries: [], last_success: { q: 7 } });
  // A key is read to tell the fields apart, so it is the struct name that counts.
  assert.deepEqual(health.readRegistry('{"entries":[],"lastSuccess":{"q":7}}', 0), empty);
  // serde reads a struct from a sequence as well, by position.
  assert.deepEqual(health.readRegistry('[[],{}]', 0), empty);
  assert.deepEqual(health.readRegistry('[[]]', 0), empty);
  assert.deepEqual(health.readRegistry('[[],{"q":7}]', 0), { entries: [], last_success: { q: 7 } });
  assert.deepEqual(health.readRegistry('{"entries":[["p","m","r",1,1,false]]}', 0).entries[0],
    { provider: 'p', model: 'm', reason: 'r', until: 1, failures: 1, providerDown: false, at: 0 });
  assert.deepEqual(health.readRegistry('{"entries":[["p","m","r",1,1,false,5]]}', 0).entries[0].at, 5);
  // A harness may be called anything an object can be keyed with.
  const odd = health.readRegistry('{"entries":[],"last_success":{"__proto__":5,"constructor":1,"10":1,"2":1}}', 0).last_success;
  assert.deepEqual(odd, { 2: 1, 10: 1, ['__proto__']: 5, ['constructor']: 1 });
  assert.equal(Object.hasOwn(odd, '__proto__'), true);
  assert.equal(Object.hasOwn(odd, 'constructor'), true);
  assert.equal(Object.getPrototypeOf(odd), Object.prototype);
  // Out of range for a u64 on this platform: beyond what a JS integer holds exactly.
  assert.deepEqual(health.readRegistry('{"entries":[],"last_success":{"q":9007199254740991}}', 0).last_success, { q: 9007199254740991 });
});

test('load forgets a pause a day after it expired, and only then', () => {
  const until = 1_000_000;
  const stored = '{"entries":[' + pause('p', 'm', until, ',"at":5') + '],"last_success":{"q":7}}';
  // The day only matters for the backoff: kept until it is over, so that a next failure counts it.
  const kept = health.readRegistry(stored, until + DAY - 1);
  assert.equal(kept.entries.length, 1);
  assert.equal(health.recordFailure(kept, 'p', 'm', 'again', until + DAY - 1).registry.entries[0].failures, 2);
  const gone = health.readRegistry(stored, until + DAY);
  assert.deepEqual(gone, { entries: [], last_success: { q: 7 } });
  assert.equal(health.recordFailure(gone, 'p', 'm', 'again', until + DAY).registry.entries[0].failures, 1);
  // A success is never dropped, and a registry that is only normalized is never pruned.
  assert.deepEqual(health.normalizeRegistry(stored).entries.map((e) => [e.until, e.at]), [[until, 5]]);
});

test('known: the reader cannot see what JSON.parse dropped', () => {
  // Checked against the reference's own reader (serde_json 1.0.151): it refuses all three, where
  // the port keeps reading. None is a document either side writes.
  // A number spelled with a point or an exponent is a float to serde, so no u64.
  assert.equal(health.readRegistry('{"entries":[' + pause('p', 'm', '1e3') + ']}', 0).entries[0].until, 1000);
  assert.equal(health.readRegistry('{"entries":[' + pause('p', 'm', '1.0') + ']}', 0).entries[0].until, 1);
  // A field named twice: "duplicate field `until`".
  assert.equal(health.readRegistry('{"entries":[' + pause('p', 'm', '1,"until":2') + ']}', 0).entries[0].until, 2);
  // An integer past 2^53 the reference reads; a JS number cannot hold it exactly.
  assert.deepEqual(health.readRegistry('{"entries":[],"last_success":{"q":9007199254740992}}', 0), health.defaultRegistry());
});

/* ---------------------------------------------------------------- the changes */

test('record_failure stores the latest reason and time, in the place of the last failure', () => {
  let registry = health.defaultRegistry();
  registry = health.recordFailure(registry, 'p', 'one', 'first', 10).registry;
  registry = health.recordFailure(registry, 'q', 'two', 'second', 20).registry;
  const again = health.recordFailure(registry, 'p', 'one', 'third', 30);
  assert.equal(again.ok, true);
  assert.deepEqual(again.registry.entries.map((e) => [e.provider, e.model, e.reason, e.failures, e.at]), [
    ['p', 'one', 'third', 2, 30],
    ['q', 'two', 'second', 1, 20],
  ]);
  assert.equal(again.json, health.writeRegistry(again.registry).json);
  // A refusal of a change leaves nothing to store.
  assert.equal(Object.hasOwn(health.recordFailure(registry, 3, 'm', 'r', 0), 'json'), false);
});

test('record_success writes only when something changes (model_health.rs:193-200)', () => {
  let registry = health.defaultRegistry();
  // A harness's first success is a change.
  let next = health.recordSuccess(registry, 'p', 'm', 10);
  assert.equal(next.ok, true);
  assert.equal(next.json, '{"entries":[],"last_success":{"p":10}}');
  registry = next.registry;
  // Then, with nothing paused on the harness, the time is kept but not written.
  next = health.recordSuccess(registry, 'p', 'n', 20);
  assert.equal(next.json, null);
  assert.deepEqual(next.registry, { entries: [], last_success: { p: 20 } });
  assert.notEqual(next.registry, registry);
  assert.deepEqual(registry, { entries: [], last_success: { p: 10 } });
  // Any pause of the harness is a change: another model's, and one that has run out.
  registry = health.recordFailure(registry, 'p', 'other', 'failed', 30).registry;
  next = health.recordSuccess(registry, 'p', 'm', 40);
  assert.equal(next.json,
    '{"entries":[{"provider":"p","model":"other","reason":"failed","until":600030,"failures":1,"providerDown":false,"at":30}],"last_success":{"p":40}}');
  next = health.recordSuccess(next.registry, 'p', 'm', 600030);
  assert.notEqual(next.json, null);
  // Only the model that worked loses its pause; other harnesses are not touched.
  registry = health.defaultRegistry();
  for (const [provider, model] of [['p', 'm'], ['p', 'n'], ['q', 'm']]) {
    registry = health.recordFailure(registry, provider, model, 'failed', 1_000).registry;
  }
  next = health.recordSuccess(registry, 'p', 'm', 2_000);
  assert.deepEqual(next.registry.entries.map((e) => e.provider + '/' + e.model), ['p/n', 'q/m']);
  assert.deepEqual(next.registry.last_success, { p: 2_000 });
  // A new harness is added after the ones there.
  const both = health.recordSuccess(next.registry, 'q', 'm', 3_000);
  assert.equal(both.json, '{"entries":[{"provider":"p","model":"n","reason":"failed","until":601000,"failures":1,"providerDown":false,"at":1000}],"last_success":{"p":2000,"q":3000}}');
});

test('a change refuses an argument no Rust type could hold', () => {
  const registry = health.defaultRegistry();
  const notAString = (value) => ({ ok: false, error: 'invalid type: ' + value + ', expected a string' });
  const integer = (n) => 'integer ' + QUOTE + n + QUOTE;
  assert.deepEqual(health.recordFailure(registry, 3, 'm', 'failed', 0), notAString(integer(3)));
  assert.deepEqual(health.recordFailure(registry, 'p', undefined, 'failed', 0), notAString('undefined'));
  assert.deepEqual(health.recordFailure(registry, 'p', 'm', null, 0), notAString('null'));
  assert.deepEqual(health.recordFailure(registry, 'p', 'm', 5, 0), notAString(integer(5)));
  assert.deepEqual(health.recordSuccess(registry, null, 'm', 0), notAString('null'));
  assert.deepEqual(health.recordSuccess(registry, 'p', ['m'], 0), notAString('sequence'));
  // A lone surrogate is no character a Rust `String` could hold.
  assert.equal(health.recordFailure(registry, 'p', 'm', 'a' + LONE_SURROGATE + 'b', 0).ok, false);
  assert.equal(health.recordSuccess(registry, 'p' + LONE_SURROGATE, 'm', 0).ok, false);
  assert.deepEqual(health.modelHealthClear(registry, 3, null, 0), { ok: false, error: 'invalid type: ' + integer(3) + ', expected a string' });
  assert.equal(health.modelHealthClear(registry, null, {}, 0).ok, false);
  // `Option<String>`: nothing given is none.
  assert.equal(health.modelHealthClear(registry, undefined, null, 0).ok, true);
  // An empty model id is a model (architect/tests.rs:2949 records `kimi` with none).
  const bare = health.recordFailure(health.defaultRegistry(), 'kimi', '', 'unavailable', 0).registry;
  assert.deepEqual(bare.entries[0], { provider: 'kimi', model: '', reason: 'unavailable', until: health.COOLDOWN_MS, failures: 1, providerDown: false, at: 0 });
  assert.equal(health.isHealthy(bare, 'kimi', '', 0), false);
});

test('clear forgets one model, one harness, one model on every harness, or everything', () => {
  // `model_health_clear` (`model_health.rs:219-225`).
  let registry = health.defaultRegistry();
  for (const [provider, model] of [['p', 'one'], ['p', 'two'], ['q', 'one']]) {
    registry = health.recordFailure(registry, provider, model, 'failed', 0).registry;
  }
  registry = health.recordSuccess(registry, 'r', 'three', 1).registry;
  const names = (value) => value.map((e) => e.provider + '/' + e.model);
  // One model, on every harness.
  let cleared = health.modelHealthClear(registry, null, 'one', 0);
  assert.equal(cleared.ok, true);
  assert.deepEqual(names(cleared.registry.entries), ['p/two']);
  assert.deepEqual(cleared.list, [{ provider: 'p', model: 'two', reason: 'failed', until: health.COOLDOWN_MS, failures: 1, providerDown: false }]);
  assert.equal(cleared.json, '{"entries":[{"provider":"p","model":"two","reason":"failed","until":600000,"failures":1,"providerDown":false,"at":0}],"last_success":{"r":1}}');
  // One harness.
  cleared = health.modelHealthClear(registry, 'p', null, 0);
  assert.deepEqual(names(cleared.registry.entries), ['q/one']);
  // One model on one harness.
  cleared = health.modelHealthClear(registry, 'p', 'two', 0);
  assert.deepEqual(names(cleared.registry.entries), ['p/one', 'q/one']);
  // Everything; the successes stay, so an outage a success ended stays ended.
  assert.deepEqual(health.modelHealthClear(registry, null, null, 0).registry, { entries: [], last_success: { r: 1 } });
  // A clear is always saved, where nothing matched too; and the registry given is left as it is.
  assert.equal(health.modelHealthClear(registry, 'none', 'none', 0).json, health.writeRegistry(registry).json);
  assert.equal(registry.entries.length, 3);
});

test('bounds: the backoff stops at u32 failures and at the largest exact time; a clock before the epoch is 0', () => {
  const full = { provider: 'p', model: 'm', reason: 'r', until: 10, failures: 4294967295, providerDown: false, at: 5 };
  const next = health.recordFailure({ entries: [full], last_success: {} }, 'p', 'm', 'again', 100);
  assert.equal(next.registry.entries[0].failures, 4294967295);
  assert.equal(next.registry.entries[0].until, 100 + health.MAX_COOLDOWN_MS);
  // u64 saturates in the reference; here it is the largest integer a JS number holds exactly.
  const top = Number.MAX_SAFE_INTEGER;
  const far = health.recordFailure(health.defaultRegistry(), 'p', 'm', 'r', top).registry.entries[0];
  assert.deepEqual([far.until, far.at], [top, top]);
  // `now()` (`model_health.rs:94-100`): before the epoch 0; in milliseconds.
  const at = (now) => health.recordFailure(health.defaultRegistry(), 'p', 'm', 'r', now).registry.entries[0].at;
  assert.equal(at(-5), 0);
  assert.equal(at(10.9), 10);
  assert.equal(at(top + 10), top);
  // What is not a time at all is none given: the wall clock, in milliseconds.
  const before = Date.now();
  const wall = at(Number.NaN);
  assert.ok(wall >= before && wall <= Date.now());
});

test("file name and bounds are the reference's", () => {
  assert.equal(health.HEALTH_FILE, 'model-health.json');
  assert.equal(health.COOLDOWN_MS, 600_000);
  assert.equal(health.MAX_COOLDOWN_MS, 7_200_000);
});

/* ------------------------------------------------------------------- failover */

test('failover offers the same model on another healthy harness, in pool order, as copies', () => {
  const now = 5;
  let registry = health.defaultRegistry();
  const failed = { provider: 'claude', model: 'claude-sonnet-5-5', name: 'Sonnet · Claude Code', id: 'claude-sonnet', effort: 'high' };
  const sonnet = (provider) => ({ provider, model: 'claude-sonnet-5-5', name: 'Sonnet · ' + provider, id: provider + '-sonnet', effort: 'high' });
  const opus = { provider: 'commandcode', model: 'claude-opus-5-5', name: 'Opus · Command Code', id: 'cc-opus' };
  const pool = [failed, sonnet('commandcode'), opus, sonnet('opencode')];
  const alternatives = (stored, options = { now, resolveCard }) => health.sameModelAlternatives(stored, failed, pool, options);
  assert.deepEqual(alternatives(registry), [sonnet('commandcode'), sonnet('opencode')]);
  // Copies with every field, the pool being left as it was.
  const found = alternatives(registry);
  assert.notEqual(found[0], pool[1]);
  assert.equal(found[1].effort, 'high');
  assert.equal(pool.length, 4);
  // A paused alternative is skipped.
  registry = health.recordFailure(registry, 'commandcode', 'claude-sonnet-5-5', 'failed', now).registry;
  assert.deepEqual(alternatives(registry), [sonnet('opencode')]);
  // A harness with two paused models is down for all of them.
  registry = health.recordFailure(registry, 'opencode', 'x', 'failed', now).registry;
  registry = health.recordFailure(registry, 'opencode', 'y', 'failed', now).registry;
  assert.deepEqual(alternatives(registry), []);
  // Until the pauses run out.
  assert.deepEqual(alternatives(registry, { now: now + health.COOLDOWN_MS, resolveCard }), [sonnet('commandcode'), sonnet('opencode')]);
  // The reference asks for the failed model's card, then for each entry of another harness
  // that is healthy, in pool order (`alternatives`, model_health.rs:183).
  const asked = [];
  const spy = (...args) => { asked.push(args); return resolveCard(...args); };
  health.sameModelAlternatives(health.defaultRegistry(), failed, pool, { now, resolveCard: spy });
  assert.deepEqual(asked, [
    ['claude', 'claude-sonnet-5-5', 'Sonnet · Claude Code'],
    ['commandcode', 'claude-sonnet-5-5', 'Sonnet · commandcode'],
    ['commandcode', 'claude-opus-5-5', 'Opus · Command Code'],
    ['opencode', 'claude-sonnet-5-5', 'Sonnet · opencode'],
  ]);
  // A paused entry is passed over before its card is asked for, and a harness that is down too.
  asked.length = 0;
  alternatives(registry, { now, resolveCard: spy });
  assert.deepEqual(asked, [
    ['claude', 'claude-sonnet-5-5', 'Sonnet · Claude Code'],
    ['commandcode', 'claude-opus-5-5', 'Opus · Command Code'],
  ]);
  // Bound to its registry, it takes the reference's own arguments.
  assert.deepEqual(health.sameModelAlternatives.bind(null, health.defaultRegistry())(failed, pool, { now }), found);
});

test('a default entry is the card its display name names, and otherwise names no model', () => {
  const failed = entry('claude', 'default', 'Default · Claude Sonnet 5.5 · Claude Code');
  const pool = [
    entry('commandcode', 'default', 'Default · Claude Sonnet 5.5 · Command Code'),
    entry('kilo', 'default', 'default'),
    entry('claude', 'default', 'Default · Claude Sonnet 5.5 · Claude Code'),
    entry('claude', 'default', 'Default · Claude Opus 5.5 · Claude Code'),
  ];
  const only = pool[0];
  assert.deepEqual(health.sameModelAlternatives(health.defaultRegistry(), failed, pool, { now: 0, resolveCard }), [only]);
  // With no card resolver nothing is had by name: `default` is never matched by id.
  assert.deepEqual(health.sameModelAlternatives(health.defaultRegistry(), failed, pool, { now: 0 }), []);
  // An unrated model is matched by its exact id; a near name is another model.
  const custom = entry('commandcode', 'acme/custom-9', 'Acme X · Command Code');
  assert.deepEqual(
    health.sameModelAlternatives(health.defaultRegistry(), custom, [entry('opencode', 'acme/custom-9'), entry('opencode', 'acme/custom-10')], { now: 0, resolveCard }),
    [entry('opencode', 'acme/custom-9')],
  );
  // The failed model need not be in the pool itself.
  assert.deepEqual(health.sameModelAlternatives(health.defaultRegistry(), entry('zcode', 'claude-sonnet-5-5'), [entry('claude', 'claude-sonnet-5-5')], { now: 0, resolveCard }),
    [entry('claude', 'claude-sonnet-5-5')]);
});

test('same_model_alternatives with nothing to fail over to, or nothing well formed', () => {
  const pool = [entry('commandcode', 'claude-sonnet-5-5'), entry('opencode', 'x')];
  const failed = entry('claude', 'claude-sonnet-5-5');
  assert.deepEqual(health.sameModelAlternatives(health.defaultRegistry(), failed, [], { now: 0, resolveCard }), []);
  assert.deepEqual(health.sameModelAlternatives(health.defaultRegistry(), failed, 'not a pool', { now: 0, resolveCard }), []);
  assert.deepEqual(health.sameModelAlternatives(health.defaultRegistry(), null, pool, { now: 0, resolveCard }), []);
  assert.deepEqual(health.sameModelAlternatives(health.defaultRegistry(), { model: 'claude-sonnet-5-5' }, pool, { now: 0, resolveCard }), []);
  assert.deepEqual(health.sameModelAlternatives(health.defaultRegistry(), failed, [null, 'x', entry('commandcode', 'claude-sonnet-5-5')], { now: 0, resolveCard }),
    [entry('commandcode', 'claude-sonnet-5-5')]);
  // A resolver that is not one leaves nothing with a card, so the same model id is what counts;
  // options that are none use the wall clock, which changes nothing where nothing is paused.
  const byId = [entry('commandcode', 'claude-sonnet-5-5')];
  assert.deepEqual(health.sameModelAlternatives(health.defaultRegistry(), failed, pool, { now: 0, resolveCard: 'x' }), byId);
  assert.deepEqual(health.sameModelAlternatives(health.defaultRegistry(), failed, pool, null), byId);
});

/* ------------------------------------------------------------------ the pool */

test('healthy keeps a pool as it is unless a pause or an outage is in the way', () => {
  const pool = [entry('p', 'one'), entry('q', 'two'), { ...entry('zcode', 'glm-4.6'), id: 'zcode-glm' }];
  // Nothing stored, nothing paused.
  assert.deepEqual(health.healthy(undefined, pool, 0), pool);
  assert.deepEqual(health.healthy(null, pool, 0), pool);
  assert.deepEqual(health.healthy('not a registry', pool, 0), pool);
  assert.deepEqual(health.healthy({}, pool, 0), pool);
  // `model-tiers.js`'s `available` calls `healthy(pool)` with the pool alone: the reference's shape.
  const bound = health.healthy.bind(null, health.defaultRegistry());
  assert.deepEqual(bound(pool), pool);
  assert.equal(bound(pool)[2], pool[2]);
  // What is not a pool is no models; what is not an object is no model.
  assert.deepEqual(health.healthy(undefined, 'not a pool', 0), []);
  assert.deepEqual(health.healthy(undefined, null, 0), []);
  assert.deepEqual(health.healthy(undefined, [null, 'x', 3, pool[1]], 0), [pool[1]]);
  // Pauses taken with the wall clock bind the same way.
  let registry = health.recordFailure(health.defaultRegistry(), 'p', 'one', 'failed').registry;
  assert.deepEqual(health.healthy.bind(null, registry)(pool), [pool[1], pool[2]]);
  assert.deepEqual(health.isHealthy.bind(null, registry)('p', 'one'), false);
  assert.deepEqual(health.isHealthy.bind(null, registry)('q', 'two'), true);
});

test('no function changes the registry or the pool it is given', () => {
  const freeze = (value) => {
    if (value && typeof value === 'object') {
      Object.values(value).forEach(freeze);
      Object.freeze(value);
    }
    return value;
  };
  let registry = health.defaultRegistry();
  for (const [provider, model] of [['p', 'one'], ['p', 'two'], ['q', 'one']]) {
    registry = health.recordFailure(registry, provider, model, 'failed', 10).registry;
  }
  registry = health.recordSuccess(registry, 'r', 'three', 20).registry;
  const stored = freeze(JSON.parse(health.writeRegistry(registry).json));
  const frozen = freeze(JSON.parse(health.writeRegistry(registry).json));
  const pool = freeze([entry('p', 'one'), entry('r', 'three'), entry('up', 'one')]);
  health.writeRegistry(stored);
  health.readRegistry(stored, 30);
  health.normalizeRegistry(stored);
  health.modelHealthList(stored, 30);
  health.isHealthy(stored, 'p', 'one', 30);
  health.healthy(stored, pool, 30);
  health.sameModelAlternatives(stored, pool[0], pool, { now: 30, resolveCard });
  health.recordFailure(stored, 'p', 'one', 'again', 30);
  health.recordSuccess(stored, 'p', 'one', 30);
  health.modelHealthClear(stored, 'p', null, 30);
  assert.deepEqual(stored, frozen);
});
