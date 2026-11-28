import test from 'node:test';
import assert from 'node:assert/strict';
import * as routing from '../src/model-tiers.js';

const NUL = String.fromCharCode(0);
const NEWLINE = String.fromCharCode(10);
const QUOTE = String.fromCharCode(96);
/** A JSON text's own escapes, built here so that no backslash is written in this file. */
const ESCAPE = String.fromCharCode(92);
const NUL_ESCAPE = ESCAPE + 'u0000';
const LONE_ESCAPE = ESCAPE + 'ud800';
const pretty = (lines) => lines.join(NEWLINE);
const entry = (provider, model, name = model) => ({ provider, model, name });
const excluded = (provider, model) => ({ provider, model });

/**
 * Stand-in for `panda_router::resolve_card` (panda_router.rs:145-148), whose port the router
 * module owns. It is `Catalog::resolve_uncached` (panda_router/cards.rs:361-373) with only the
 * steps these fixtures reach: the harness table, then an exact card id, an exact model and a
 * case/separator-insensitive key over the cards below (`alias_key`, cards.rs:232-234). The
 * fuzzy step and the shared-key rule (cards.rs:311-343) are left out: run over the reference's
 * bundled catalog (data/cards.json and data/pandacode_cards.json, 156 cards), none of the
 * names used in this file reaches either with a match. The first test pins the answers.
 */
const HARNESS_MAP = [
  ['claude', 'opus', 'claude-opus-5.5'],                  // data/harness_map.json:2
  ['claude', 'sonnet', 'claude-sonnet-5.5'],              // data/harness_map.json:4
  ['claude', 'haiku', 'claude-haiku-5.5'],                // data/harness_map.json:6
  ['codex', 'gpt-5.6-luna', 'codex-gpt-5.6-luna'],        // data/harness_map.json:14
  ['commandcode', 'claude-opus-5-5', 'claude-opus-5.5'],  // data/harness_map.json:89
];
const CARDS = [
  ['claude-opus-5.5', 'claude-opus-5-5'],
  ['codex-gpt-6-luna', 'gpt-6-luna'],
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
  // "Default · Claude Opus 5.5 · Claude Code": exactly one segment must name a card.
  const found = name.split('·').map((part) => resolveAlias(part.trim()));
  const hits = [...new Set(found.filter(Boolean))];
  return hits.length === 1 ? hits[0] : null;
}

test("the stand-in resolver answers what the reference's catalog answers for the names used here", () => {
  const names = [
    ['claude', 'opus', 'Opus'],
    ['commandcode', 'claude-opus-5-5', 'Opus via Command Code'],
    ['commandcode', 'claude-opus-5-5', 'claude-opus-5-5'],
    ['claude', 'default', 'Default · Claude Opus 5.5 · Claude Code'],
    ['codex', 'default', 'Default · GPT-6 Luna · Codex'],
    ['grok', 'default', 'Default'],
    ['kimi', 'k3', 'K3 · Codex'],
    ['claude', 'sonnet', 'Sonnet'],
    ['claude', 'haiku', 'Haiku'],
    ['codex', 'gpt-5.6-luna', 'Luna'],
    ['opencode', 'x/mystery', 'Mystery'],
    ['opencode', 'x/unknown', '?'],
    ['opencode', 'acme/x', 'Acme X · OpenCode'],
    ['opencode', 'acme/y', ''],
    ['kimi', 'x/mystery', ''],
  ];
  assert.deepEqual(names.map(([provider, model, name]) => [model, resolveCard(provider, model, name)]), [
    ['opus', 'claude-opus-5.5'],
    ['claude-opus-5-5', 'claude-opus-5.5'],
    ['claude-opus-5-5', 'claude-opus-5.5'],
    ['default', 'claude-opus-5.5'],
    ['default', 'codex-gpt-6-luna'],
    ['default', null],
    ['k3', null],
    ['sonnet', 'claude-sonnet-5.5'],
    ['haiku', 'claude-haiku-5.5'],
    ['gpt-5.6-luna', 'codex-gpt-5.6-luna'],
    ['x/mystery', null],
    ['x/unknown', null],
    ['acme/x', null],
    ['acme/y', null],
    ['x/mystery', null],
  ]);
});

test('settings_round_trip_and_clamp (model_routing.rs:886-909)', () => {
  // No file is the default.
  assert.deepEqual(routing.readSettings(undefined), routing.defaultSettings());
  assert.deepEqual(routing.defaultSettings(), {
    enabled: true, mode: 'balanced', minP: 0.5, version: routing.SETTINGS_VERSION,
  });
  const saved = { enabled: false, mode: 'cheapest', minP: 0.7, version: routing.SETTINGS_VERSION };
  const file = routing.writeSettings(saved);
  assert.deepEqual(routing.readSettings(file.json), saved);
  // Saved choices survive, a chosen 0.8 included; only v2's untouched 0.8 moves to v4's 0.5.
  const chosen = routing.writeSettings({ ...saved, minP: 0.8 });
  assert.equal(routing.readSettings(chosen.json).minP, 0.8);
  const v2 = (json) => routing.readSettings(json);
  // Settings { mode: Mode::Cheapest, ..Settings::default() }
  assert.deepEqual(v2('{"enabled":true,"mode":"cheapest","minP":0.8}'), {
    ...routing.defaultSettings(), mode: 'cheapest',
  });
  assert.equal(v2('{"enabled":true,"mode":"cheapest","minP":0.7}').minP, 0.7);
  assert.deepEqual(v2('{"enabled":true,"mode":"quality","minP":2}'), {
    ...routing.defaultSettings(), mode: 'quality', minP: 0.9,
  });
  assert.equal(v2('{"minP":0.1}').minP, 0.3);
  assert.deepEqual(routing.readSettings('not json'), routing.defaultSettings());
  // The reference builds this RoutingStatus by hand, with profiler "missing" and no error.
  // On this platform status() cannot answer that (model_routing.rs:436-454): with no ONNX
  // profiler it marks itself unusable and answers "unavailable" with the reason (:595-598).
  const status = routing.routingStatus({ enabled: true, mode: 'balanced', minP: 0.8 });
  assert.deepEqual(JSON.parse(JSON.stringify(status.status)), {
    enabled: true, mode: 'balanced', minP: 0.8, profiler: 'unavailable', error: routing.unsupportedOs(),
  });
  assert.deepEqual(Object.keys(status.status), ['enabled', 'mode', 'minP', 'profiler', 'error']);
});

test('write_settings writes what to_vec_pretty writes, in the declared field order', () => {
  const file = routing.writeSettings({ version: 2, minP: 0.7, mode: 'cheapest', enabled: false });
  assert.deepEqual(file, {
    ok: true,
    json: pretty(['{', '  "enabled": false,', '  "mode": "cheapest",', '  "minP": 0.7,', '  "version": 2', '}']),
  });
  // A property the struct does not have is not written.
  const extra = routing.writeSettings({ enabled: true, mode: 'balanced', minP: 0.5, version: 2, future: 1 });
  assert.equal(Object.hasOwn(JSON.parse(extra.json), 'future'), false);
  // A half-written object is the Settings serde reads from the same half-written JSON.
  const half = routing.writeSettings({ enabled: false });
  assert.deepEqual(JSON.parse(half.json), { enabled: false, mode: 'balanced', minP: 0.5, version: 0 });
  // serde_json writes a non-finite number as null, and null is no f64 to read back.
  const notANumber = routing.writeSettings({ enabled: true, mode: 'balanced', minP: NaN, version: 2 });
  assert.equal(JSON.parse(notANumber.json).minP, null);
  assert.deepEqual(routing.readSettings(notANumber.json), routing.defaultSettings());
  // A value no Settings can hold is refused.
  assert.equal(routing.writeSettings({ enabled: true, mode: 'best', minP: 0.5, version: 2 }).ok, false);
  assert.equal(routing.writeSettings('{"enabled":true}').ok, false);
  assert.equal(routing.writeSettings(null).ok, false);
});

test('a settings document serde cannot read is the default', () => {
  for (const source of [
    '', '[]', 'null', '3',
    '{"enabled":"yes"}', '{"mode":"best"}', '{"minP":"0.7"}', '{"minP":null}',
    '{"version":-1}', '{"version":1.5}', '{"version":4294967296}',
    '{"minP":0.7,"x":"' + LONE_ESCAPE + '"}',
  ]) {
    assert.deepEqual(routing.readSettings(source), routing.defaultSettings(), source);
  }
  // Fields that are there are kept, the others take their defaults; unknown ones are ignored.
  assert.deepEqual(routing.readSettings('{"enabled":false,"mode":"quality","future":1}'), {
    enabled: false, mode: 'quality', minP: 0.5, version: routing.SETTINGS_VERSION,
  });
  // A number too large for an f64 is infinite, which is not finite.
  assert.equal(routing.readSettings('{"minP":1e400}').minP, 0.5);
  assert.equal(routing.readSettings('{"minP":-1e400}').minP, 0.5);
  // A version below the current one marks a 0.8 as the old default; the current one keeps it.
  assert.equal(routing.readSettings('{"minP":0.8,"version":1}').minP, 0.5);
  assert.equal(routing.readSettings('{"minP":0.8,"version":2}').minP, 0.8);
  // The same rules for a value that is already parsed, and nothing stored.
  assert.deepEqual(routing.readSettings({ minP: 0.9 }), {
    enabled: true, mode: 'balanced', minP: 0.9, version: routing.SETTINGS_VERSION,
  });
  assert.deepEqual(routing.readSettings({ enabled: false }), {
    enabled: false, mode: 'balanced', minP: 0.5, version: routing.SETTINGS_VERSION,
  });
  assert.deepEqual(routing.readSettings({ mode: 'cheap', minSuccess: 0.7 }), routing.defaultSettings());
  assert.deepEqual(routing.readSettings(null), routing.defaultSettings());
});

test('clamped moves only the old default and keeps a deliberate bar inside 0.3-0.9', () => {
  const settings = { enabled: true, mode: 'cheapest', minP: 2, version: 3 };
  assert.deepEqual(routing.clampedSettings(settings), {
    enabled: true, mode: 'cheapest', minP: 0.9, version: routing.SETTINGS_VERSION,
  });
  assert.equal(routing.clampedSettings({ ...settings, minP: 0.1 }).minP, 0.3);
  assert.equal(routing.clampedSettings({ ...settings, minP: 0.7 }).minP, 0.7);
  assert.equal(routing.clampedSettings({ ...settings, minP: NaN }).minP, 0.5);
  assert.equal(routing.clampedSettings({ ...settings, minP: Infinity }).minP, 0.5);
  assert.equal(routing.clampedSettings({ ...settings, minP: 0.8, version: 0 }).minP, 0.5);
  assert.deepEqual(routing.preferences(routing.defaultSettings()), { mode: 'balanced', minP: 0.5 });
  const quality = { mode: 'quality', minP: 0.65 };
  assert.deepEqual(routing.preferences(quality), { mode: 'quality', minP: 0.65 });
  assert.deepEqual(routing.preferences(quality, null), { mode: 'quality', minP: 0.65 });
  assert.deepEqual(routing.preferences(quality, 'cheapest'), { mode: 'cheapest', minP: 0.65 });
});

test('exclusions_round_trip_and_validation (model_routing.rs:911-952)', () => {
  assert.deepEqual(routing.readExclusions(undefined), { providers: [], models: [] });
  const model = excluded;
  const validated = routing.validateExclusions({
    providers: ['commandcode', 'commandcode'],
    models: [model('codex', 'gpt-5.6-luna'), model('codex', 'gpt-5.6-luna')],
  });
  assert.equal(validated.ok, true);
  const saved = validated.exclusions;
  assert.deepEqual(saved.providers, ['commandcode']);
  assert.equal(saved.models.length, 1);
  const file = routing.writeExclusions(saved);
  assert.deepEqual(routing.readExclusions(file.json), saved);
  assert.deepEqual(JSON.parse(file.json), {
    providers: ['commandcode'], models: [{ provider: 'codex', model: 'gpt-5.6-luna' }],
  });
  for (const bad of [
    { providers: ['unknown'], models: [] },
    { providers: Array(65).fill('claude'), models: [] },
    { providers: [], models: [model('unknown', 'm')] },
    { providers: [], models: [model('codex', '')] },
    { providers: [], models: [model('codex', 'a' + NUL + 'b')] },
    { providers: [], models: [model('codex', 'é'.repeat(101))] },
    { providers: [], models: Array(1001).fill(model('codex', 'm')) },
  ]) {
    assert.equal(routing.validateExclusions(bad).ok, false);
  }
  assert.equal(routing.validateExclusions({
    providers: Array(64).fill('claude'),
    models: Array(1000).fill(model('codex', 'é'.repeat(100))),
  }).ok, true);
  // with_exclusions(saved, || { ... }) (model_routing.rs:940-948).
  assert.equal(routing.allowed(saved, 'commandcode', 'anything'), false);
  assert.equal(routing.allowed(saved, 'codex', 'gpt-5.6-luna'), false);
  assert.equal(routing.allowed(saved, 'codex', 'gpt-6-luna'), true);
  assert.equal(routing.allowed(saved, 'claude', 'gpt-5.6-luna'), true);
  const pool = routing.available(routing.poolFrom([
    ['commandcode', 'opus', 'Opus'], ['codex', 'gpt-5.6-luna', 'Luna'], ['claude', 'sonnet', 'Sonnet'],
  ], resolveCard), { exclusions: saved });
  assert.equal(pool.length, 1);
  assert.equal(pool[0].provider, 'claude');
  assert.deepEqual(routing.readExclusions('invalid'), { providers: [], models: [] });
});

test('exclusion validation answers with the reference messages, in its order', () => {
  const tooMany = 'Exclude at most 64 providers and 1000 models.';
  assert.deepEqual(
    routing.validateExclusions({ providers: Array(65).fill('claude'), models: [] }),
    { ok: false, error: tooMany },
  );
  assert.equal(
    routing.validateExclusions({ providers: [], models: Array(1001).fill(excluded('codex', 'm')) }).error,
    tooMany,
  );
  assert.equal(routing.validateExclusions({ providers: ['unknown'], models: [] }).error, 'Unknown harness "unknown".');
  assert.equal(
    routing.validateExclusions({ providers: [], models: [excluded('codex', '')] }).error,
    'Model IDs must be 1–200 bytes with no NUL.',
  );
  // The harness comes before the model id, and the size before the duplicates.
  assert.equal(
    routing.validateExclusions({ providers: [], models: [excluded('unknown', '')] }).error,
    'Unknown harness "unknown".',
  );
  // What is not an Exclusions is refused where serde would refuse it.
  assert.deepEqual(routing.validateExclusions({ models: [{ provider: 'codex' }] }), {
    ok: false, error: 'missing field ' + QUOTE + 'model' + QUOTE,
  });
  assert.equal(
    routing.validateExclusions({ providers: 'claude' }).error,
    'invalid type: string "claude", expected a sequence',
  );
  assert.equal(
    routing.validateExclusions({ providers: [3] }).error,
    'invalid type: integer ' + QUOTE + '3' + QUOTE + ', expected a string',
  );
  assert.equal(routing.validateExclusions([]).error, 'invalid type: sequence, expected struct Exclusions');
});

test('read_exclusions drops what this version no longer accepts, entry by entry', () => {
  const source = {
    providers: ['claude', 'unknown', 'claude'],
    models: [
      excluded('removed-harness', 'm'), excluded('codex', ''), excluded('codex', 'a' + NUL + 'b'),
      excluded('codex', 'é'.repeat(101)), excluded('codex', 'gpt-6-luna'), excluded('codex', 'gpt-6-luna'),
    ],
  };
  const kept = { providers: ['claude'], models: [excluded('codex', 'gpt-6-luna')] };
  assert.deepEqual(routing.readExclusions(source), kept);
  // One thousand models at most: the first thousand of the file.
  const many = routing.readExclusions({
    providers: [], models: Array.from({ length: 1002 }, (_, i) => excluded('codex', 'm' + i)),
  });
  assert.equal(many.models.length, 1000);
  assert.deepEqual(many.models.at(-1), excluded('codex', 'm999'));
  // A document that is not an Exclusions at all is the empty list.
  for (const bad of ['invalid', '[]', '{"models":[{"provider":"codex"}]}', '{"providers":null}']) {
    assert.deepEqual(routing.readExclusions(bad), { providers: [], models: [] }, bad);
  }
  // Another harness list, when the caller has one.
  assert.deepEqual(routing.readExclusions(source, ['codex']), { providers: [], models: kept.models });
});

test('write_exclusions writes the reference file; set_exclusions answers what to store', () => {
  const saved = { providers: ['commandcode'], models: [excluded('codex', 'gpt-5.6-luna')] };
  assert.deepEqual(routing.writeExclusions(saved), {
    ok: true,
    json: pretty([
      '{',
      '  "providers": [',
      '    "commandcode"',
      '  ],',
      '  "models": [',
      '    {',
      '      "provider": "codex",',
      '      "model": "gpt-5.6-luna"',
      '    }',
      '  ]',
      '}',
    ]),
  });
  // model_routing_set_exclusions(providers, models) (model_routing.rs:325-333).
  const next = routing.modelRoutingSetExclusions(
    ['commandcode', 'commandcode'],
    [excluded('codex', 'gpt-5.6-luna'), excluded('codex', 'gpt-5.6-luna')],
  );
  assert.deepEqual(next, { ok: true, exclusions: saved, json: routing.writeExclusions(saved).json });
  assert.equal(routing.modelRoutingSetExclusions(['unknown'], []).ok, false);
  assert.equal(routing.modelRoutingSetExclusions('commandcode', []).ok, false);
  assert.equal(routing.modelRoutingSetExclusions([], 'm').ok, false);
  assert.equal(routing.writeExclusions({ providers: [3] }).ok, false);
});

test('tiers_round_trip_and_validation (model_routing.rs:954-980)', () => {
  assert.deepEqual(routing.readTiers(undefined), {});
  const saved = { 'claude-opus-5.5': 'S', 'opencode/acme/x': 'D' };
  const validated = routing.validateTiers(saved);
  assert.equal(validated.ok, true);
  const file = routing.writeTiers(validated.tiers);
  assert.deepEqual(routing.readTiers(file.json), saved);
  assert.deepEqual(JSON.parse(file.json), { 'claude-opus-5.5': 'S', 'opencode/acme/x': 'D' });
  // Bad entries go one by one; the rest of the file stays.
  const long = 'k'.repeat(301);
  const mixed = '{"a":"S","b":"E","":"A","c' + NUL_ESCAPE + 'd":"B","' + long + '":"C","e":3,"f":"d","g":"D"}';
  assert.deepEqual(routing.readTiers(mixed), { a: 'S', g: 'D' });
  assert.deepEqual(routing.readTiers('not json'), {});
  assert.equal(routing.validateTiers({ '': 'S' }).ok, false);
  assert.equal(routing.validateTiers({ ['a' + NUL + 'b']: 'S' }).ok, false);
  assert.equal(routing.validateTiers({ [long]: 'S' }).ok, false);
  assert.equal(routing.validateTiers({ ['é'.repeat(150)]: 'S' }).ok, true);
  const many = (count) => Object.fromEntries(Array.from({ length: count }, (_, i) => [String(i), 'A']));
  assert.equal(routing.validateTiers(many(1001)).ok, false);
  assert.equal(routing.validateTiers(many(1000)).ok, true);
  assert.equal(routing.validateTiers(JSON.parse('{"a":"E"}')).ok, false);
});

test('tier validation answers with the reference messages, in its order', () => {
  const many = (count) => Object.fromEntries(Array.from({ length: count }, (_, i) => [String(i), 'A']));
  assert.equal(routing.validateTiers(many(1001)).error, 'Rank at most 1000 models.');
  assert.equal(routing.validateTiers({ '': 'S' }).error, 'Tier keys must be 1–300 bytes with no NUL.');
  // The count comes first.
  assert.equal(routing.validateTiers({ ...many(1001), '': 'S' }).error, 'Rank at most 1000 models.');
  // A tier that does not exist is refused where the command's arguments arrive.
  const expected = ['S', 'A', 'B', 'C', 'D'].map((tier) => QUOTE + tier + QUOTE).join(', ');
  assert.equal(routing.validateTiers({ a: 'E' }).error, 'unknown variant ' + QUOTE + 'E' + QUOTE + ', expected one of ' + expected);
  assert.equal(routing.validateTiers({ a: 's' }).ok, false);
  assert.equal(
    routing.validateTiers({ a: 3 }).error,
    'invalid type: integer ' + QUOTE + '3' + QUOTE + ', expected variant identifier',
  );
  assert.equal(routing.validateTiers([]).error, 'invalid type: sequence, expected a map');
  assert.equal(routing.validateTiers(undefined).error, 'invalid type: undefined, expected a map');
});

test('tier_key_ok counts UTF-8 bytes (model_routing.rs:150-152)', () => {
  assert.equal(routing.tierKeyOk(''), false);
  assert.equal(routing.tierKeyOk('a'), true);
  assert.equal(routing.tierKeyOk('k'.repeat(300)), true);
  assert.equal(routing.tierKeyOk('k'.repeat(301)), false);
  assert.equal(routing.tierKeyOk('é'.repeat(150)), true);
  assert.equal(routing.tierKeyOk('é'.repeat(151)), false);
  assert.equal(routing.tierKeyOk('a' + NUL + 'b'), false);
});

test('write_tiers sorts keys the way a BTreeMap does, by UTF-8 bytes (model_routing.rs:176-182)', () => {
  const tiers = { b: 'B', 'é': 'C', a_b: 'S', 2: 'A', 'a-b': 'S', Z: 'S', a: 'A', B: 'S', 10: 'B' };
  assert.deepEqual(routing.writeTiers(tiers), {
    ok: true,
    json: pretty([
      '{',
      '  "10": "B",',
      '  "2": "A",',
      '  "B": "S",',
      '  "Z": "S",',
      '  "a": "A",',
      '  "a-b": "S",',
      '  "a_b": "S",',
      '  "b": "B",',
      '  "é": "C"',
      '}',
    ]),
  });
  assert.deepEqual(routing.writeTiers({}), { ok: true, json: '{}' });
  assert.equal(routing.writeTiers({ a: 'E' }).ok, false);
  assert.equal(routing.writeTiers([]).ok, false);
  // model_routing_set_tiers (model_routing.rs:213-221).
  const saved = { 'claude-opus-5.5': 'S', 'opencode/acme/x': 'D' };
  assert.deepEqual(routing.modelRoutingSetTiers(saved), {
    ok: true,
    tiers: saved,
    json: pretty(['{', '  "claude-opus-5.5": "S",', '  "opencode/acme/x": "D"', '}']),
  });
  assert.equal(routing.modelRoutingSetTiers({ '': 'S' }).ok, false);
});

test('read_tiers keeps the first thousand valid entries in key order', () => {
  // A serde_json::Map is a BTreeMap, so `take` (model_routing.rs:172) counts from the smallest
  // key whatever order the file lists, and counts only what survived the two filters.
  const entries = [];
  for (let i = 1003; i >= 0; i -= 1) entries.push('"k' + String(i).padStart(4, '0') + '":"A"');
  entries.push('"zz":"E"', '"!!":"S"');
  const tiers = routing.readTiers('{' + entries.join(',') + '}');
  assert.equal(Object.keys(tiers).length, 1000);
  assert.equal(tiers['!!'], 'S');
  assert.equal(tiers.k0000, 'A');
  assert.equal(tiers.k0998, 'A');
  assert.equal(Object.hasOwn(tiers, 'k0999'), false);
  assert.equal(Object.hasOwn(tiers, 'k1003'), false);
  assert.equal(Object.hasOwn(tiers, 'zz'), false);
  for (const notAMap of ['[]', '3', 'null', '{"a":null}', '{"a":"s"}', '', null]) {
    assert.deepEqual(routing.readTiers(notAMap), {}, notAMap);
  }
  // A key is the user's, down to one a plain object would rather not have.
  const odd = routing.readTiers('{"__proto__":"S"}');
  assert.equal(Object.hasOwn(odd, '__proto__'), true);
  assert.equal(odd.__proto__, 'S');
  assert.equal(Object.getPrototypeOf(odd), Object.prototype);
  assert.deepEqual(routing.readTiers('{"a":"S","x":"' + LONE_ESCAPE + '"}'), {});
});

test('legacy_ranks_move_to_their_card_key (model_routing.rs:982-994)', () => {
  const pool = [entry('commandcode', 'claude-opus-5-5'), entry('opencode', 'x/mystery')];
  const card = 'claude-opus-5.5';
  const saved = { 'commandcode/claude-opus-5-5': 'A', 'opencode/x/mystery': 'B' };
  const next = routing.canonicalTiers(pool, saved, resolveCard);
  assert.deepEqual(next, { [card]: 'A', 'opencode/x/mystery': 'B' });
  assert.equal(routing.canonicalTiers(pool, next, resolveCard), null);
  // A rank already on the card key wins.
  const both = { [card]: 'S', 'commandcode/claude-opus-5-5': 'D' };
  assert.deepEqual(routing.canonicalTiers(pool, both, resolveCard), { [card]: 'S' });
  // The key is the one the harness table names (data/harness_map.json:89).
  assert.equal(resolveCard('commandcode', 'claude-opus-5-5', 'claude-opus-5-5'), card);
  // Nothing saved under the old key, nothing moved; the list given is never touched.
  assert.equal(routing.canonicalTiers(pool, {}, resolveCard), null);
  assert.equal(routing.canonicalTiers(pool, { 'opencode/x/mystery': 'B' }, resolveCard), null);
  // Without a card resolver the old key is the only key there is.
  assert.equal(routing.canonicalTiers(pool, { 'commandcode/claude-opus-5-5': 'A' }), null);
});

test('tier_models_share_one_key_per_card (model_routing.rs:996-1025)', () => {
  const models = routing.tierModels([
    entry('claude', 'opus', 'Opus'),
    entry('opencode', 'x/mystery', 'Mystery'),
    entry('commandcode', 'claude-opus-5-5', 'Opus via Command Code'),
    entry('opencode', 'x/mystery', 'Mystery again'),
    entry('kimi', 'x/mystery', ''),
  ], resolveCard);
  const json = JSON.parse(JSON.stringify(models));
  assert.equal(json[0].key, 'claude-opus-5.5');
  assert.equal(json[0].name, 'Opus');
  assert.equal(json[0].cardId, 'claude-opus-5.5');
  assert.deepEqual(json[0].providers, ['claude', 'commandcode']);
  assert.equal(json[0].rated, true);
  assert.deepEqual(json[1], {
    key: 'opencode/x/mystery', name: 'Mystery', cardId: null, providers: ['opencode'], rated: false,
  });
  assert.equal(json[2].name, 'x/mystery');
  assert.equal(models.length, 3);
  assert.deepEqual(Object.keys(models[0]), ['key', 'name', 'cardId', 'providers', 'rated']);
  // Ranked unrated models count as routable; unranked ones do not.
  const pool = routing.poolFrom([['opencode', 'x/mystery', 'Mystery']], resolveCard);
  assert.equal(routing.ratedCount(pool, {}, resolveCard), 0);
  const tiers = { 'opencode/x/mystery': 'A' };
  assert.equal(routing.ratedCount(pool, tiers, resolveCard), 1);
  // route_with(&Router::heuristic(), &Settings::default().preferences(None), &pool, vec![job])
  // there ends with pick.model x/mystery and pick.tier A. The pick is the router's, once it
  // blends the rank in (panda_router.rs); what reaches the router is pinned here.
  const calls = [];
  const job = { text: 'Fix a bug', ctx: {}, failed: [] };
  const route = (...args) => {
    calls.push(args);
    return { ok: true, route: {} };
  };
  assert.deepEqual(
    routing.routeWith(route, routing.preferences(routing.defaultSettings()), pool, [job], tiers),
    { ok: true, routes: [{}] },
  );
  assert.deepEqual(calls, [['Fix a bug', {}, pool, { mode: 'balanced', minP: 0.5 }, [], tiers]]);
});

test('tier_models_name_entries_and_hide_unresolved_defaults (model_routing.rs:1027-1052)', () => {
  const models = routing.tierModels([
    entry('claude', 'default', 'Default · Claude Opus 5.5 · Claude Code'),
    entry('grok', 'default', 'Default'),
    entry('codex', 'default', 'Default · GPT-6 Luna · Codex'),
    entry('claude', 'opus', 'Opus · Claude Code'),
    entry('opencode', 'acme/x', 'Acme X · OpenCode'),
    entry('opencode', 'acme/y', ''),
    entry('kimi', 'k3', 'K3 · Codex'),
  ], resolveCard);
  const rows = models.map((model) => [model.key, model.name, model.providers.join(',')]);
  const luna = resolveCard('codex', 'default', 'Default · GPT-6 Luna · Codex');
  const want = [['claude-opus-5.5', 'Default · Claude Opus 5.5', 'claude']];
  if (luna) want.push([luna, 'Default · GPT-6 Luna', 'codex']);
  want.push(['opencode/acme/x', 'Acme X', 'opencode'], ['opencode/acme/y', 'acme/y', 'opencode']);
  // Only the entry's own harness name is stripped.
  if (resolveCard('kimi', 'k3', 'K3 · Codex') === null) want.push(['kimi/k3', 'K3 · Codex', 'kimi']);
  assert.deepEqual(rows, want);
  assert.ok(models.every((model) => !model.key.endsWith('/default')));
  // Over the reference's catalog both conditions answer as above, so the rows are these.
  assert.deepEqual(rows, [
    ['claude-opus-5.5', 'Default · Claude Opus 5.5', 'claude'],
    ['codex-gpt-6-luna', 'Default · GPT-6 Luna', 'codex'],
    ['opencode/acme/x', 'Acme X', 'opencode'],
    ['opencode/acme/y', 'acme/y', 'opencode'],
    ['kimi/k3', 'K3 · Codex', 'kimi'],
  ]);
});

test('tier_models without a card resolver ranks by provider and model', () => {
  // As in the reference when its card catalog fails to load: nothing has a card.
  const models = routing.tierModels([
    entry('claude', 'default', 'Default · Claude Opus 5.5 · Claude Code'),
    entry('claude', 'opus', 'Opus · Claude Code'),
    entry('opencode', 'x/mystery', 'Mystery'),
  ]);
  assert.deepEqual(models, [
    { key: 'claude/opus', name: 'Opus', cardId: null, providers: ['claude'], rated: false },
    { key: 'opencode/x/mystery', name: 'Mystery', cardId: null, providers: ['opencode'], rated: false },
  ]);
});

test('model_routing_tier_models validates the pool and moves legacy ranks (model_routing.rs:281-291)', () => {
  const pool = [entry('commandcode', 'claude-opus-5-5'), entry('opencode', 'x/mystery')];
  const saved = { 'commandcode/claude-opus-5-5': 'A', 'opencode/x/mystery': 'B' };
  const result = routing.modelRoutingTierModels(pool, { tiers: saved, resolveCard });
  assert.deepEqual(result, {
    ok: true,
    tiers: { 'claude-opus-5.5': 'A', 'opencode/x/mystery': 'B' },
    json: pretty(['{', '  "claude-opus-5.5": "A",', '  "opencode/x/mystery": "B"', '}']),
    models: routing.tierModels(pool, resolveCard),
  });
  // Nothing to move: the same list comes back, and there is nothing to store.
  const unmoved = routing.modelRoutingTierModels(pool, { tiers: result.tiers, resolveCard });
  assert.equal(unmoved.tiers, result.tiers);
  assert.equal(unmoved.json, null);
  // Before setup the list is empty.
  assert.deepEqual(routing.modelRoutingTierModels(pool, { resolveCard }), {
    ok: true, tiers: {}, json: null, models: routing.tierModels(pool, resolveCard),
  });
  // The pool is validated first, with the reference's message.
  assert.deepEqual(
    routing.modelRoutingTierModels([entry('nope', 'm', 'n')], { resolveCard }),
    { ok: false, error: 'Unknown harness "nope".' },
  );
});

test('default_entries_yield_to_concrete_models (model_routing.rs:1054-1064)', () => {
  const pool = routing.poolFrom([
    ['claude', 'default', 'Default · Claude Opus 5.5 · Claude Code'],
    ['claude', 'opus', 'Opus'],
    ['codex', 'default', 'Default · GPT-6 Luna · Codex'],
    ['grok', 'default', 'Default'],
  ], resolveCard);
  assert.deepEqual(
    pool.map((model) => model.provider + ':' + model.model),
    ['claude:opus', 'codex:default', 'grok:default'],
  );
  const names = (entries) => routing.poolFrom(entries, resolveCard).map((model) => model.provider + ':' + model.model);
  // A default is dropped only for a concrete model of the same harness and card.
  assert.deepEqual(names([
    ['grok', 'default', 'Default'], ['grok', 'grok-4.7', 'Grok 4.7'],
    ['codex', 'default', 'Default · GPT-6 Luna · Codex'], ['codex', 'gpt-6-luna', 'GPT-6 Luna'],
  ]), ['grok:default', 'grok:grok-4.7', 'codex:gpt-6-luna']);
  assert.deepEqual(names([
    ['commandcode', 'default', 'Default · Claude Opus 5.5 · Command Code'], ['claude', 'opus', 'Opus'],
  ]), ['commandcode:default', 'claude:opus']);
  // Without a card a default is never dropped.
  assert.deepEqual(names([['claude', 'default', 'Default'], ['claude', 'opus', 'Opus']]), ['claude:default', 'claude:opus']);
});

test('pool_validation (model_routing.rs:1082-1089)', () => {
  const one = (provider) => entry(provider, 'm', 'n');
  assert.deepEqual(routing.validatePool([one('claude')]), { ok: true });
  assert.equal(routing.validatePool([one('nope')]).ok, false);
  assert.equal(routing.validatePool(Array.from({ length: 1000 }, () => one('claude'))).ok, true);
  assert.equal(routing.validatePool(Array.from({ length: 1001 }, () => one('claude'))).ok, false);
});

test('pool validation answers with the reference messages, in its order', () => {
  const one = (provider) => entry(provider, 'm', 'n');
  assert.equal(
    routing.validatePool(Array.from({ length: 1001 }, () => one('claude'))).error,
    'Route over at most 1000 models.',
  );
  assert.equal(routing.validatePool([one('nope')]).error, 'Unknown harness "nope".');
  const bad = 'Model IDs and names must be 1–200 bytes.';
  assert.equal(routing.validatePool([entry('claude', '', 'n')]).error, bad);
  assert.equal(routing.validatePool([entry('claude', 'm'.repeat(201), 'n')]).error, bad);
  assert.equal(routing.validatePool([entry('claude', 'm', 'n'.repeat(201))]).error, bad);
  assert.equal(routing.validatePool([entry('claude', 'm', 'n' + NUL)]).error, bad);
  assert.equal(routing.validatePool([entry('claude', NUL + 'm', 'n')]).error, bad);
  // An id is 1-200 bytes and a name 0-200; the harness is checked first.
  assert.deepEqual(routing.validatePool([
    entry('claude', 'é'.repeat(100), 'é'.repeat(100)), entry('hermes', 'm', ''),
  ]), { ok: true });
  assert.equal(routing.validatePool([entry('nope', '', '')]).error, 'Unknown harness "nope".');
  // Entries are PoolEntry values: three strings (model_routing.rs:831-837).
  assert.deepEqual(routing.validatePool([{ provider: 'claude', model: 'm' }]), {
    ok: false, error: 'missing field ' + QUOTE + 'name' + QUOTE,
  });
  assert.equal(routing.validatePool('claude').error, 'invalid type: string "claude", expected a sequence');
  // ZCode has a provider row (providers.rs:118) but is no team harness (architect.rs:97-99).
  assert.equal(routing.validatePool([one('zcode')]).ok, false);
  assert.deepEqual(routing.validatePool([one('zcode')], [...routing.HARNESSES, 'zcode']), { ok: true });
});

test('rated_count counts the cards and the ranked models without one (model_routing.rs:735-748)', () => {
  const pool = routing.poolFrom([
    ['claude', 'opus', 'Opus'], ['commandcode', 'claude-opus-5-5', 'Opus via Command Code'],
    ['claude', 'sonnet', 'Sonnet'], ['opencode', 'x/mystery', 'Mystery'], ['kimi', 'x/mystery', ''],
    ['claude', 'default', 'Default · Claude Opus 5.5 · Claude Code'],
  ], resolveCard);
  assert.equal(routing.ratedCount(pool, {}, resolveCard), 2);
  assert.equal(routing.ratedCount(pool, { 'opencode/x/mystery': 'A' }, resolveCard), 3);
  assert.equal(routing.ratedCount(pool, { 'opencode/x/mystery': 'C', 'kimi/x/mystery': 'D' }, resolveCard), 4);
  assert.equal(routing.ratedCount([], { a: 'S' }, resolveCard), 0);
  assert.equal(routing.ratedCount(pool), 0);
});

test('available drops the excluded models, then what the health filter drops (model_routing.rs:316-318)', () => {
  const pool = [
    entry('claude', 'opus', 'Opus'), entry('claude', 'haiku', 'Haiku'), entry('codex', 'gpt-6-luna', 'Luna'),
  ];
  const exclusions = { providers: ['codex'], models: [excluded('claude', 'haiku')] };
  assert.deepEqual(routing.available(pool, { exclusions }), [pool[0]]);
  // Nothing stored, nothing paused.
  assert.deepEqual(routing.available(pool), pool);
  assert.deepEqual(routing.available(pool, {}), pool);
  assert.equal(routing.allowed(undefined, 'claude', 'opus'), true);
  // model_health::healthy gets what the exclusions left, in order, without reordering.
  const seen = [];
  const healthy = (left) => {
    seen.push(left);
    return left.filter((model) => model.model !== 'opus');
  };
  assert.deepEqual(routing.available(pool, { healthy }), [pool[1], pool[2]]);
  assert.deepEqual(routing.available(pool, { exclusions, healthy }), []);
  assert.deepEqual(seen, [pool, [pool[0]]]);
});

test('route_shape_matches_the_frontend_contract: what the router is given (model_routing.rs:1066-1080)', () => {
  const pool = routing.poolFrom([
    ['claude', 'sonnet', 'Sonnet'], ['claude', 'haiku', 'Haiku'], ['opencode', 'x/unknown', '?'],
  ], resolveCard);
  assert.deepEqual(pool, [
    { provider: 'claude', model: 'sonnet', name: 'Sonnet' },
    { provider: 'claude', model: 'haiku', name: 'Haiku' },
    { provider: 'opencode', model: 'x/unknown', name: '?' },
  ]);
  // route_with(&Router::heuristic(), &Settings::default().preferences(None), &pool, vec![job])
  const job = { text: 'Fix a typo in README', ctx: {}, failed: [] };
  const calls = [];
  routing.routeWith((...args) => {
    calls.push(args);
    return { ok: true, route: {} };
  }, routing.preferences(routing.defaultSettings()), pool, [job]);
  assert.deepEqual(calls, [['Fix a typo in README', {}, pool, { mode: 'balanced', minP: 0.5 }, [], {}]]);
  // The Route itself (pick, ranking, unrated, difficulty, category, profiler, latencyMs, and
  // x/unknown among the unrated) is Router::heuristic's answer: the router module's port.
});

test('route_with routes every job with the tier list and stops at the first failure (model_routing.rs:696-701)', () => {
  const pool = [entry('claude', 'opus', 'Opus')];
  const prefs = { mode: 'balanced', minP: 0.5 };
  const jobs = [
    { text: 'a', ctx: { requires_tools: true }, failed: [] },
    { text: 'b', ctx: {}, failed: [pool[0]] },
  ];
  const tiers = { 'claude-opus-5.5': 'S' };
  const calls = [];
  const route = (...args) => {
    calls.push(args);
    return { ok: true, route: { text: args[0] } };
  };
  assert.deepEqual(routing.routeWith(route, prefs, pool, jobs, tiers), { ok: true, routes: [{ text: 'a' }, { text: 'b' }] });
  assert.deepEqual(calls, [
    ['a', { requires_tools: true }, pool, prefs, [], tiers],
    ['b', {}, pool, prefs, [pool[0]], tiers],
  ]);
  // Like `collect`, the first Err is the answer and nothing after it runs.
  let ran = 0;
  const failing = () => {
    ran += 1;
    return { ok: false, error: 'model cards: invalid' };
  };
  assert.deepEqual(routing.routeWith(failing, prefs, pool, jobs, tiers), { ok: false, error: 'model cards: invalid' });
  assert.equal(ran, 1);
  assert.deepEqual(routing.routeWith(route, prefs, pool, [], tiers), { ok: true, routes: [] });
});

test('route_jobs answers null while routing is off (model_routing.rs:703-711)', () => {
  const pool = [entry('claude', 'opus', 'Opus'), entry('claude', 'haiku', 'Haiku')];
  const jobs = [{ text: 'a', ctx: {}, failed: [] }, { text: 'b', ctx: {}, failed: [] }];
  const route = () => ({ ok: true, route: {} });
  assert.equal(routing.routeJobs({ settings: routing.readSettings('{"enabled":false}'), pool, jobs, route }), null);
  // Before setup there is no runtime to route with.
  assert.equal(routing.routeJobs({ pool, jobs, route }), null);
  const settings = routing.readSettings('{"mode":"quality","minP":0.6}');
  const calls = [];
  const tiers = { 'claude-opus-5.5': 'S' };
  const result = routing.routeJobs({
    settings,
    pool,
    jobs,
    mode: 'cheapest',
    tiers,
    exclusions: { providers: [], models: [excluded('claude', 'haiku')] },
    healthy: (left) => left,
    route: (...args) => {
      calls.push(args);
      return route();
    },
  });
  assert.deepEqual(result, { ok: true, routes: [{}, {}] });
  assert.deepEqual(calls, [
    ['a', {}, [pool[0]], { mode: 'cheapest', minP: 0.6 }, [], tiers],
    ['b', {}, [pool[0]], { mode: 'cheapest', minP: 0.6 }, [], tiers],
  ]);
  // The saved mode when none is passed; the router's failure is the answer.
  assert.deepEqual(
    routing.routeJobs({ settings, pool, jobs, route }).routes,
    routing.routeJobs({ settings, pool, jobs, mode: 'quality', route }).routes,
  );
  assert.deepEqual(
    routing.routeJobs({ settings, pool, jobs, route: () => ({ ok: false, error: 'no cards' }) }),
    { ok: false, error: 'no cards' },
  );
  assert.equal(routing.routeJobs({ settings, pool, jobs }).ok, false);
  // A value no Settings can hold; a half-written one takes the defaults like its JSON would.
  assert.equal(routing.routeJobs({ settings: { enabled: 'yes' }, pool, jobs, route }).ok, false);
  assert.equal(routing.routeJobs({ settings: { enabled: true }, pool, jobs, route }).ok, true);
});

test('the routing status is "unavailable" with the reference reason on this platform', () => {
  assert.equal(
    routing.unsupportedOs(),
    'This build of PandaCode has no ONNX profiler (Intel Mac, x86_64 Linux and x86_64 Windows); routing uses the keyword heuristic.',
  );
  const stored = routing.readSettings('{"enabled":false,"mode":"quality","minP":0.8,"version":2}');
  assert.deepEqual(routing.routingStatus(stored), {
    ok: true,
    status: { enabled: false, mode: 'quality', minP: 0.8, profiler: 'unavailable', error: routing.unsupportedOs() },
  });
  // The plugin's old settings are not the reference's: minSuccess and best are not understood.
  assert.equal(routing.routingStatus({ enabled: true, mode: 'best', minSuccess: 0.5 }).ok, false);
});

test('model_routing_configure keeps what was not passed, clamps and stamps the version (model_routing.rs:798-817)', () => {
  const settings = routing.readSettings('{"enabled":true,"mode":"balanced","minP":0.7}');
  const json = pretty(['{', '  "enabled": false,', '  "mode": "cheapest",', '  "minP": 0.7,', '  "version": 2', '}']);
  assert.deepEqual(routing.modelRoutingConfigure({ settings, enabled: false, mode: 'cheapest' }), {
    ok: true,
    settings: { enabled: false, mode: 'cheapest', minP: 0.7, version: 2 },
    json,
    status: { enabled: false, mode: 'cheapest', minP: 0.7, profiler: 'unavailable', error: routing.unsupportedOs() },
  });
  // Nothing passed is the same settings, written out; null is nothing passed.
  assert.deepEqual(routing.modelRoutingConfigure({ settings }).settings, settings);
  assert.deepEqual(routing.modelRoutingConfigure({ settings, enabled: null, mode: null, minP: null }).settings, settings);
  assert.equal(routing.modelRoutingConfigure({ settings }).json, routing.writeSettings(settings).json);
  // The bar is clamped.
  assert.equal(routing.modelRoutingConfigure({ settings, minP: 2 }).settings.minP, 0.9);
  assert.equal(routing.modelRoutingConfigure({ settings, minP: 0.1 }).settings.minP, 0.3);
  assert.equal(routing.modelRoutingConfigure({ settings, enabled: false }).status.profiler, 'unavailable');
  // The version is stamped before clamping, so a stored 0.8 stays where it is.
  assert.deepEqual(
    routing.modelRoutingConfigure({ settings: { ...settings, minP: 0.8, version: 0 }, enabled: true }).settings,
    { enabled: true, mode: 'balanced', minP: 0.8, version: 2 },
  );
  for (const minP of [NaN, Infinity, -Infinity]) {
    assert.deepEqual(routing.modelRoutingConfigure({ settings, minP }), {
      ok: false, error: 'Minimum chance of success must be a number.',
    });
  }
  // Arguments no `Option<Mode>`, `Option<bool>` or `Option<f64>` could carry.
  assert.equal(routing.modelRoutingConfigure({ settings, mode: 'best' }).ok, false);
  assert.equal(routing.modelRoutingConfigure({ settings, mode: 3 }).ok, false);
  assert.equal(routing.modelRoutingConfigure({ settings, enabled: 'no' }).ok, false);
  assert.equal(routing.modelRoutingConfigure({ settings, minP: '0.7' }).ok, false);
  // Before setup there is no runtime: nothing to configure.
  assert.equal(routing.modelRoutingConfigure({ enabled: true }).ok, false);
  assert.equal(routing.modelRoutingConfigure().ok, false);
});

test('model_routing_tiers and model_routing_exclusions hand back a copy of what is stored', () => {
  // model_routing.rs:208-211 and :320-323.
  const tiers = { 'claude-opus-5.5': 'S' };
  const copy = routing.modelRoutingTiers(tiers);
  assert.deepEqual(copy, { ok: true, tiers });
  assert.notEqual(copy.tiers, tiers);
  assert.deepEqual(routing.modelRoutingTiers(undefined), { ok: true, tiers: {} });
  const exclusions = { providers: ['claude'], models: [excluded('codex', 'm')] };
  const exclusionsCopy = routing.modelRoutingExclusions(exclusions);
  assert.deepEqual(exclusionsCopy, { ok: true, exclusions });
  assert.notEqual(exclusionsCopy.exclusions.models[0], exclusions.models[0]);
  assert.deepEqual(
    routing.modelRoutingExclusions(undefined),
    { ok: true, exclusions: { providers: [], models: [] } },
  );
});

test('languages_rank_by_file_count (model_routing.rs:1091-1097)', () => {
  const paths = ['a.rs', 'b.rs', 'c.ts', 'd.tsx', 'e.RS', 'f.py', 'g.md', 'Makefile', 'h.go'];
  assert.deepEqual(routing.topLanguages(paths), ['rust', 'typescript', 'go']);
  // repo_languages(here) lists the reference checkout with git ls-files. That needs a process;
  // repo_languages with the lister injected is covered two tests below.
});

test('top_languages breaks ties by name and stops at three', () => {
  assert.deepEqual(routing.topLanguages(['a.py', 'b.rs']), ['python', 'rust']);
  assert.deepEqual(routing.topLanguages(['1.rs', '2.ts', '3.go', '4.py', '5.java']), ['go', 'java', 'python']);
  assert.deepEqual(routing.topLanguages(['x.mts', 'y.jsx', 'z.cjs', 'w.hpp']), ['javascript', 'cpp', 'typescript']);
  // The extension is what follows the last dot of the whole path, whatever that is.
  assert.deepEqual(
    routing.topLanguages(['src/main.rs', 'src.d/rs', 'a.rs/b', '.ts', 'x.', 'noext', 'r.R']),
    ['r', 'rust', 'typescript'],
  );
  assert.deepEqual(routing.topLanguages([]), []);
  assert.deepEqual(routing.topLanguages(['a.md', 'b.json', 'c.yaml']), []);
});

test('repo_languages caches per checkout, a failure included (model_routing.rs:750-768)', async () => {
  const cache = new Map();
  let clock = 1_000;
  const now = () => clock;
  const listed = [];
  const listFiles = async (root) => {
    listed.push(root);
    return root === '/repo' ? ['a.rs', 'b.rs', 'c.ts'] : null;
  };
  const options = { listFiles, now, cache };
  assert.deepEqual(await routing.repoLanguages('/repo', options), ['rust', 'typescript']);
  // Cached for ten minutes (LANGUAGES_TTL).
  assert.deepEqual(await routing.repoLanguages('/repo', options), ['rust', 'typescript']);
  assert.deepEqual(listed, ['/repo']);
  clock += 600_000 - 1;
  await routing.repoLanguages('/repo', options);
  assert.deepEqual(listed, ['/repo']);
  clock += 1;
  await routing.repoLanguages('/repo', options);
  assert.deepEqual(listed, ['/repo', '/repo']);
  // A checkout that is no repository answers nothing, and that is cached like any answer.
  assert.deepEqual(await routing.repoLanguages('/no-git', options), []);
  assert.deepEqual(await routing.repoLanguages('/no-git', options), []);
  assert.equal(listed.filter((root) => root === '/no-git').length, 1);
  let attempts = 0;
  const failing = async () => {
    attempts += 1;
    throw new Error('not a repository');
  };
  assert.deepEqual(await routing.repoLanguages('/throws', { listFiles: failing, now, cache }), []);
  assert.deepEqual(await routing.repoLanguages('/throws', { listFiles: failing, now, cache }), []);
  assert.equal(attempts, 1);
  // Each checkout on its own, and a lister that answers at once is fine too.
  assert.deepEqual(
    await routing.repoLanguages('/other', { ...options, listFiles: () => ['x.py', 'y.go', 'z.rb'] }),
    ['go', 'python', 'ruby'],
  );
  // Nothing to list with answers nothing.
  assert.deepEqual(await routing.repoLanguages('/repo', { now, cache: new Map() }), []);
});

test("file names, bounds and tables are the reference's", () => {
  assert.equal(routing.SETTINGS_FILE, 'model-routing.json');
  assert.equal(routing.EXCLUSIONS_FILE, 'routing-exclusions.json');
  assert.equal(routing.TIERS_FILE, 'routing-tiers.json');
  assert.equal(routing.SETTINGS_VERSION, 2);
  assert.equal(routing.MAX_POOL, 1000);
  assert.equal(routing.MAX_TIER_KEY, 300);
  assert.deepEqual(routing.OLD_ASSET_DIRS, ['panda-router/v2']);
  assert.equal(routing.OFF, 'Model routing is off (Settings → Agents → Model routing).');
  assert.deepEqual(routing.MODES, ['balanced', 'cheapest', 'quality']);
  assert.deepEqual(routing.TIERS, ['S', 'A', 'B', 'C', 'D']);
  // Nineteen harnesses (architect.rs:99-118, with MiniMax Code); ZCode is a provider row
  // (providers.rs:118), not one.
  assert.equal(routing.HARNESSES.length, 19);
  assert.equal(routing.HARNESSES.includes('zcode'), false);
  assert.equal(routing.PROVIDERS.length, 20);
  assert.deepEqual(routing.PROVIDERS[17], ['zcode', 'ZCode']);
  assert.deepEqual(routing.PROVIDERS[0], ['claude', 'Claude Code']);
  // MiniMax Code is a team harness with its own provider row, last like the others' order.
  assert.deepEqual(routing.PROVIDERS.at(-1), ['minimax', 'MiniMax Code']);
  assert.deepEqual(routing.validatePool([entry('minimax', 'm', 'n')]), { ok: true });
  assert.equal(routing.validateExclusions({ providers: ['minimax'], models: [] }).ok, true);
});
