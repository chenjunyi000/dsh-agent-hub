/**
 * Model routing's policy layer: settings, exclusions, model tiers (S–D), the
 * routing pool and the routing status. A port of `model_routing.rs` without
 * its ONNX profiler: this platform has none, so there the reference answers
 * "unavailable" and routes with the keyword heuristic.
 *
 * The reference keeps one process-wide `Runtime` and reads and writes three
 * JSON files under its app data directory. This module has neither: every
 * function takes the stored value and returns the next one, and the caller owns
 * storage. A stored value has the reference's shape, so it can be kept in a
 * sidecar file of the same name (`SETTINGS_FILE`, ...) or as an object inside
 * the plugin's state.
 *
 * Three things the reference looks up globally are arguments here:
 *
 *  - `resolveCard`: the port of `panda_router::resolve_card`, which maps a
 *    harness, a model id and a display name to a model card's id, or to null
 *    when the catalog does not know it. Omitted, nothing resolves, as in the
 *    reference when its card catalog fails to load.
 *  - `healthy`: the port of `model_health::healthy`, which drops the models
 *    paused after failed runs. Omitted, none are paused.
 *  - `harnesses`: the harness ids `architect::HARNESSES` accepts. Omitted, the
 *    reference's list.
 *
 * Nothing throws. What the reference answers as `Result<T, String>` is
 * `{ ok: true, ... }` or `{ ok: false, error }`, the error being the
 * reference's message; what it answers as `Option<T>` is a value or `null`.
 * A value that a Rust type makes impossible (a mode that does not exist, a
 * number where a string belongs) is refused the way serde_json refuses it,
 * because that is where the reference would have stopped.
 */

/* ----------------------------------------------------------------- tables */

/** `model_routing.rs:19-25` and `:147-148`: file names and bounds of the reference's storage. */
export const SETTINGS_FILE = 'model-routing.json';
export const EXCLUSIONS_FILE = 'routing-exclusions.json';
export const TIERS_FILE = 'routing-tiers.json';
export const MAX_POOL = 1000;
export const MAX_TIER_KEY = 300;
/** Settings files without `version` predate v4, whose default bar is 0.5 rather than 0.8. */
export const SETTINGS_VERSION = 2;
/**
 * Profiler files of earlier releases. The reference deletes them once its ONNX router has
 * loaded (`model_routing.rs:21`, `:661-663`), which never happens here.
 */
export const OLD_ASSET_DIRS = Object.freeze(['panda-router/v2']);
/** `model_routing.rs:791`: what the Settings preview answers while routing is off. */
export const OFF = 'Model routing is off (Settings → Agents → Model routing).';
/** `panda_router.rs:58-68`: `Mode`, spelled lowercase as serde spells it. Balanced is the default. */
export const MODES = Object.freeze(['balanced', 'cheapest', 'quality']);
/** `panda_router/tiers.rs:22-29`: `Tier`, strongest first. */
export const TIERS = Object.freeze(['S', 'A', 'B', 'C', 'D']);

/** `architect.rs:99-118`: the harnesses a team may run; a model on another one is refused. */
export const HARNESSES = Object.freeze([
  'claude', 'codex', 'kimi', 'opencode', 'glm', 'antigravity', 'grok', 'mimo', 'pi', 'deepseek',
  'commandcode', 'cline', 'kilo', 'omp', 'github-copilot', 'muse', 'devin', 'hermes',
  'minimax',
]);

/** `providers.rs:100-119`: each harness's display name, which a pool entry's name may end with. */
export const PROVIDERS = Object.freeze([
  ['claude', 'Claude Code'],
  ['codex', 'Codex'],
  ['kimi', 'Kimi Code'],
  ['opencode', 'OpenCode'],
  ['glm', 'GLM Coding Plan'],
  ['antigravity', 'Antigravity'],
  ['grok', 'Grok Build'],
  ['mimo', 'MiMo Token Plan'],
  ['pi', 'Pi'],
  ['deepseek', 'DeepSeek'],
  ['commandcode', 'Command Code'],
  ['cline', 'Cline'],
  ['kilo', 'Kilo Code'],
  ['omp', 'Oh My Pi'],
  ['github-copilot', 'GitHub Copilot CLI'],
  ['muse', 'Muse Code'],
  ['devin', 'Devin CLI'],
  ['zcode', 'ZCode'],
  ['hermes', 'Hermes Agent'],
  ['minimax', 'MiniMax Code'],
].map((row) => Object.freeze(row)));

const MAX_EXCLUDED_PROVIDERS = 64;
/** Model ids and display names are counted in UTF-8 bytes, like every other length here. */
const MAX_ID_BYTES = 200;

/* ---------------------------------------------------------------- helpers */

const ENCODER = new TextEncoder();
const NUL = String.fromCharCode(0);
/** Rust's `Debug` quotes a string with this. */
const QUOTE = String.fromCharCode(96);

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** A string Rust could hold: text, never a lone surrogate (serde_json refuses one). */
function isText(value) {
  if (typeof value !== 'string') return false;
  for (let i = 0; i < value.length; i += 1) {
    const unit = value.charCodeAt(i);
    if (unit >= 0xD800 && unit <= 0xDBFF) {
      // A high surrogate is a character only in front of a low one.
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xDC00 && next <= 0xDFFF)) return false;
      i += 1;
    } else if (unit >= 0xDC00 && unit <= 0xDFFF) {
      return false;
    }
  }
  return true;
}

/** `str::len`: the number of UTF-8 bytes, which is what every limit of the reference counts. */
function bytes(text) {
  return ENCODER.encode(text).length;
}

/** The order of a `BTreeMap<String, _>`: UTF-8 bytes, which is the order of code points. */
function compareKeys(a, b) {
  const left = [...a];
  const right = [...b];
  const shared = Math.min(left.length, right.length);
  for (let i = 0; i < shared; i += 1) {
    const order = left[i].codePointAt(0) - right[i].codePointAt(0);
    if (order !== 0) return order;
  }
  return left.length - right.length;
}

/** `char::is_whitespace`: the characters `str::trim` removes. */
function isRustSpace(code) {
  return (code >= 0x09 && code <= 0x0D) || code === 0x20 || code === 0x85 || code === 0xA0
    || code === 0x1680 || (code >= 0x2000 && code <= 0x200A) || code === 0x2028
    || code === 0x2029 || code === 0x202F || code === 0x205F || code === 0x3000;
}

/** `str::trim`, as `display_name` ends (`model_routing.rs:237`). */
function trim(text) {
  let start = 0;
  let end = text.length;
  while (start < end && isRustSpace(text.charCodeAt(start))) start += 1;
  while (end > start && isRustSpace(text.charCodeAt(end - 1))) end -= 1;
  return text.slice(start, end);
}

function fail(error) {
  return { ok: false, error };
}

/** serde_json's `Unexpected`: the "invalid type" half of its messages. */
function unexpected(value) {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return 'boolean ' + QUOTE + value + QUOTE;
  if (typeof value === 'number') {
    return (Number.isInteger(value) ? 'integer ' : 'floating point ') + QUOTE + value + QUOTE;
  }
  if (typeof value === 'string') return 'string ' + JSON.stringify(value);
  if (Array.isArray(value)) return 'sequence';
  return isRecord(value) ? 'map' : typeof value;
}

function invalidType(value, expected) {
  return fail('invalid type: ' + unexpected(value) + ', expected ' + expected);
}

/** serde's message for an enum variant it does not know. */
function unknownVariant(name, names) {
  const expected = names.map((variant) => QUOTE + variant + QUOTE).join(', ');
  return fail('unknown variant ' + QUOTE + name + QUOTE + ', expected one of ' + expected);
}

/** An own enumerable property under any name, `__proto__` included. */
function defineKey(target, key, value) {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/** `resolve_card` when the reference's card catalog failed to load: nothing has a card. */
function noCards() {
  return null;
}

/**
 * A stored document as JSON text, or already parsed. Nothing stored, text that
 * is not JSON and text with a lone surrogate escape are all not ok; which one
 * it was never matters, since every reader of the reference answers the
 * same defaults for all of them.
 */
function parseJson(source) {
  if (source === undefined || source === null) return fail('nothing stored');
  let value = source;
  if (typeof source === 'string') {
    try {
      value = JSON.parse(source);
    } catch {
      return fail('expected value');
    }
  }
  return wellFormed(value) ? { ok: true, value } : fail('lone leading surrogate in hex escape');
}

function wellFormed(value) {
  if (typeof value === 'string') return isText(value);
  if (Array.isArray(value)) return value.every(wellFormed);
  if (isRecord(value)) {
    return Object.keys(value).every(isText) && Object.values(value).every(wellFormed);
  }
  return true;
}

/* --------------------------------------------------------------- settings */

/** What serde reads a `Settings` from (`model_routing.rs:35-44`), as a plain object. */
function settingsFrom(value) {
  if (!isRecord(value)) {
    return fail('invalid type: ' + unexpected(value) + ', expected struct Settings');
  }
  // A missing field takes its default. Only `version` defaults to 0: the value of a file
  // saved before v4 (`model_routing.rs:22`, `:41-43`).
  const enabled = value.enabled === undefined ? true : value.enabled;
  if (typeof enabled !== 'boolean') return invalidType(enabled, 'a bool');
  const mode = value.mode === undefined ? MODES[0] : value.mode;
  if (typeof mode !== 'string') return invalidType(mode, 'variant identifier');
  if (!MODES.includes(mode)) return unknownVariant(mode, MODES);
  const minP = value.minP === undefined ? 0.5 : value.minP;
  if (typeof minP !== 'number') return invalidType(minP, 'f64');
  const version = value.version === undefined ? 0 : value.version;
  if (typeof version !== 'number' || !Number.isInteger(version)) return invalidType(version, 'u32');
  if (version < 0 || version > 0xFFFFFFFF) {
    return fail('invalid value: integer ' + QUOTE + version + QUOTE + ', expected u32');
  }
  return { ok: true, settings: { enabled, mode, minP, version } };
}

/** `Settings::default` (`model_routing.rs:46-52`): Upstream v4's defaults. */
export function defaultSettings() {
  // A failed worker escalates up the ladder, so the bar no longer has to carry the retry cost.
  return { enabled: true, mode: 'balanced', minP: 0.5, version: SETTINGS_VERSION };
}

/**
 * `Settings::clamped` (`model_routing.rs:54-61`). Takes a Settings, as every function here
 * returns one. v2's untouched default (0.8 in a file saved before v4) moves to v4's 0.5; a
 * deliberate other value is kept, inside 0.3-0.9. The version becomes the current one.
 */
export function clampedSettings(settings) {
  const current = isRecord(settings) ? settings : {};
  const oldDefault = current.version < SETTINGS_VERSION && current.minP === 0.8;
  const minP = Number.isFinite(current.minP) && !oldDefault
    ? Math.min(0.9, Math.max(0.3, current.minP))
    : 0.5;
  return { enabled: current.enabled, mode: current.mode, minP, version: SETTINGS_VERSION };
}

/**
 * `Settings::preferences` (`model_routing.rs:62-65`): what the router is asked for. A
 * `mode` given here (the Team menu's choice) replaces the saved one; `minP` is the saved bar.
 */
export function preferences(settings, mode = null) {
  const current = isRecord(settings) ? settings : {};
  return { mode: mode ?? current.mode, minP: current.minP };
}

/**
 * `read_settings` (`model_routing.rs:67-73`): a document that cannot be read is the
 * default, and whatever was read is clamped. `source` is the stored JSON text, an
 * already parsed object, or nothing.
 */
export function readSettings(source) {
  const parsed = parseJson(source);
  const from = parsed.ok ? settingsFrom(parsed.value) : parsed;
  return clampedSettings(from.ok ? from.settings : defaultSettings());
}

/** `write_settings` (`model_routing.rs:75-80`) without the file: the JSON it would write. */
export function writeSettings(settings) {
  const from = settingsFrom(settings);
  if (!from.ok) return from;
  // serde_json writes a non-finite number as null.
  return { ok: true, json: JSON.stringify(from.settings, null, 2) };
}

const NEWLINE = String.fromCharCode(10);

/* ------------------------------------------------------------- exclusions */

/** What serde reads an `Exclusions` from (`model_routing.rs:84-96`): only the two fields. */
function exclusionsFrom(value) {
  if (!isRecord(value)) {
    return fail('invalid type: ' + unexpected(value) + ', expected struct Exclusions');
  }
  const providers = value.providers === undefined ? [] : value.providers;
  const models = value.models === undefined ? [] : value.models;
  if (!Array.isArray(providers)) return invalidType(providers, 'a sequence');
  if (!Array.isArray(models)) return invalidType(models, 'a sequence');
  for (const provider of providers) {
    if (!isText(provider)) return invalidType(provider, 'a string');
  }
  const entries = [];
  // `ExcludedModel` has no default: both fields have to be there.
  for (const model of models) {
    if (!isRecord(model)) return invalidType(model, 'struct ExcludedModel');
    for (const field of ['provider', 'model']) {
      if (model[field] === undefined) return fail('missing field ' + QUOTE + field + QUOTE);
      if (!isText(model[field])) return invalidType(model[field], 'a string');
    }
    entries.push({ provider: model.provider, model: model.model });
  }
  return { ok: true, exclusions: { providers: [...providers], models: entries } };
}

/** `Exclusions::validated` (`model_routing.rs:98-116`), over an `Exclusions` serde accepted. */
function validated(exclusions, harnesses) {
  const { providers, models } = exclusions;
  // Counted before the duplicates go, as the reference counts them.
  if (providers.length > MAX_EXCLUDED_PROVIDERS || models.length > MAX_POOL) {
    return fail('Exclude at most ' + MAX_EXCLUDED_PROVIDERS + ' providers and ' + MAX_POOL + ' models.');
  }
  for (const provider of [...providers, ...models.map((model) => model.provider)]) {
    if (!harnesses.includes(provider)) return fail('Unknown harness ' + JSON.stringify(provider) + '.');
  }
  const badId = models.some((model) => (
    model.model.length === 0 || bytes(model.model) > MAX_ID_BYTES || model.model.includes(NUL)
  ));
  if (badId) return fail('Model IDs must be 1–200 bytes with no NUL.');
  const seen = new Set();
  return {
    ok: true,
    // The first of each kind stays.
    exclusions: {
      providers: [...new Set(providers)],
      models: models.filter((model) => {
        const key = JSON.stringify([model.provider, model.model]);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }),
    },
  };
}

/** `Exclusions::validated`: the rules a saved exclusion list has to pass, duplicates dropped. */
export function validateExclusions(value, harnesses = HARNESSES) {
  const from = exclusionsFrom(value);
  return from.ok ? validated(from.exclusions, harnesses) : from;
}

/** `Exclusions::allowed` (`model_routing.rs:118-121`); without a list, everything is (`:308-314`). */
export function allowed(exclusions, provider, model) {
  const current = isRecord(exclusions) ? exclusions : {};
  const providers = Array.isArray(current.providers) ? current.providers : [];
  const models = Array.isArray(current.models) ? current.models : [];
  return !providers.includes(provider)
    && !models.some((entry) => entry.provider === provider && entry.model === model);
}

/**
 * `read_exclusions` (`model_routing.rs:124-138`): a document that cannot be read is the
 * empty list; entries this version no longer accepts are dropped one by one.
 */
export function readExclusions(source, harnesses = HARNESSES) {
  const parsed = parseJson(source);
  const from = parsed.ok ? exclusionsFrom(parsed.value) : parsed;
  if (!from.ok) return { providers: [], models: [] };
  const { providers, models } = from.exclusions;
  const kept = {
    providers: providers.filter((provider) => harnesses.includes(provider)).slice(0, MAX_EXCLUDED_PROVIDERS),
    models: models
      .filter((entry) => (
        harnesses.includes(entry.provider) && entry.model !== ''
        && bytes(entry.model) <= MAX_ID_BYTES && !entry.model.includes(NUL)
      ))
      .slice(0, MAX_POOL),
  };
  // After all that, only the duplicates are left for `validated` to drop.
  return validated(kept, harnesses).exclusions;
}

/** `write_exclusions` (`model_routing.rs:140-145`) without the file: the JSON it would write. */
export function writeExclusions(exclusions) {
  const from = exclusionsFrom(exclusions);
  if (!from.ok) return from;
  return { ok: true, json: JSON.stringify(from.exclusions, null, 2) };
}

/**
 * `available` (`model_routing.rs:316-318`): the pool without the models the user switched
 * off for routing, then without the ones `model_health::healthy` pauses after failures.
 * Neither step reorders.
 */
export function available(pool, { exclusions, healthy } = {}) {
  const allowedPool = pool.filter((model) => allowed(exclusions, model.provider, model.model));
  return healthy ? healthy(allowedPool) : allowedPool;
}

/** `model_routing_set_exclusions` (`model_routing.rs:325-333`): what to store, and its file text. */
export function modelRoutingSetExclusions(providers, models, harnesses = HARNESSES) {
  // Two typed arguments: each has to be the list it names.
  if (!Array.isArray(providers)) return invalidType(providers, 'a sequence');
  if (!Array.isArray(models)) return invalidType(models, 'a sequence');
  const next = validateExclusions({ providers, models }, harnesses);
  if (!next.ok) return next;
  return { ok: true, exclusions: next.exclusions, json: writeExclusions(next.exclusions).json };
}

/* ------------------------------------------------------------------ tiers */

/** `tier_key_ok` (`model_routing.rs:150-152`). */
export function tierKeyOk(key) {
  return key.length > 0 && bytes(key) <= MAX_TIER_KEY && !key.includes(NUL);
}

/** What serde reads a `Tiers` from (`panda_router.rs:32`, `panda_router/tiers.rs:22-29`). */
function tiersFrom(value) {
  if (!isRecord(value)) return fail('invalid type: ' + unexpected(value) + ', expected a map');
  const tiers = {};
  for (const key of Object.keys(value)) {
    const tier = value[key];
    if (typeof tier !== 'string') return invalidType(tier, 'variant identifier');
    if (!TIERS.includes(tier)) return unknownVariant(tier, TIERS);
    defineKey(tiers, key, tier);
  }
  return { ok: true, tiers };
}

/** `validate_tiers` (`model_routing.rs:154-162`): at most 1000 models, every key well formed. */
export function validateTiers(value) {
  const from = tiersFrom(value);
  if (!from.ok) return from;
  const keys = Object.keys(from.tiers);
  if (keys.length > MAX_POOL) return fail('Rank at most ' + MAX_POOL + ' models.');
  if (!keys.every(tierKeyOk)) {
    return fail('Tier keys must be 1–' + MAX_TIER_KEY + ' bytes with no NUL.');
  }
  return from;
}

/**
 * `read_tiers` (`model_routing.rs:164-174`): a document that cannot be read is the empty
 * list; an invalid entry (bad key or tier) is dropped on its own, never the whole file.
 */
export function readTiers(source) {
  const parsed = parseJson(source);
  if (!parsed.ok || !isRecord(parsed.value)) return {};
  const tiers = {};
  // A `serde_json::Map` is sorted by key, and `take` counts what survived the two filters.
  const keys = Object.keys(parsed.value).sort(compareKeys)
    .filter((key) => tierKeyOk(key) && TIERS.includes(parsed.value[key]))
    .slice(0, MAX_POOL);
  for (const key of keys) defineKey(tiers, key, parsed.value[key]);
  return tiers;
}

/** `write_tiers` (`model_routing.rs:176-182`) without the file: the JSON it would write. */
export function writeTiers(tiers) {
  const from = tiersFrom(tiers);
  if (!from.ok) return from;
  const entries = Object.keys(from.tiers).sort(compareKeys)
    .map((key) => '  ' + JSON.stringify(key) + ': ' + JSON.stringify(from.tiers[key]));
  return { ok: true, json: entries.length === 0 ? '{}' : '{' + NEWLINE + entries.join(',' + NEWLINE) + NEWLINE + '}' };
}

/** `model_routing_set_tiers` (`model_routing.rs:213-221`): what to store, and its file text. */
export function modelRoutingSetTiers(value) {
  const next = validateTiers(value);
  if (!next.ok) return next;
  return { ok: true, tiers: next.tiers, json: writeTiers(next.tiers).json };
}

/** `model_routing_tiers` (`model_routing.rs:208-211`): the stored tier list, as a copy. */
export function modelRoutingTiers(tiers) {
  return { ok: true, tiers: copyTiers(tiers) };
}

/**
 * `model_routing_exclusions` (`model_routing.rs:320-323`): the stored exclusion list, as a
 * copy. Both commands only read what setup or their setter stored, so neither checks it again.
 */
export function modelRoutingExclusions(exclusions) {
  const current = isRecord(exclusions) ? exclusions : {};
  const providers = Array.isArray(current.providers) ? current.providers : [];
  const models = Array.isArray(current.models) ? current.models.map((entry) => ({ ...entry })) : [];
  return { ok: true, exclusions: { providers: [...providers], models } };
}

/** `display_name` (`model_routing.rs:233-237`): an entry's name without its trailing harness name. */
function displayName(entry) {
  const harness = PROVIDERS.find(([id]) => id === entry.provider);
  const name = entry.name;
  // Only the entry's own harness name is stripped, and only from the end.
  if (harness && name.endsWith(harness[1])) {
    const withoutHarness = name.slice(0, name.length - harness[1].length);
    if (withoutHarness.endsWith(' · ')) return trim(withoutHarness.slice(0, withoutHarness.length - 3));
  }
  return trim(name);
}

/**
 * `panda_router::tier_key` (`panda_router.rs:152-157`) for a pool entry: the pair of its key
 * (the card's id when it has one, else `<provider>/<model>`) and its card's id, or null.
 */
function tierKey(entry, resolveCard) {
  const card = resolveCard(entry.provider, entry.model, entry.name) ?? null;
  return [card ?? (entry.provider + '/' + entry.model), card];
}

function copyTiers(tiers) {
  const copy = {};
  if (isRecord(tiers)) {
    for (const key of Object.keys(tiers)) defineKey(copy, key, tiers[key]);
  }
  return copy;
}

/**
 * `tier_models` (`model_routing.rs:239-261`): the rankable models of a pool, one per tier
 * key, in pool order, named after their first entry. A `default` entry that names no card
 * is left out: there is nothing stable to rank.
 */
export function tierModels(pool, resolveCard = noCards) {
  const out = [];
  for (const entry of pool) {
    const [key, card] = tierKey(entry, resolveCard);
    if (card === null && entry.model === 'default') continue;
    const existing = out.find((model) => model.key === key);
    if (existing) {
      if (!existing.providers.includes(entry.provider)) existing.providers.push(entry.provider);
      continue;
    }
    const shown = displayName(entry);
    out.push({
      key,
      name: shown === '' ? (card ?? entry.model) : shown,
      cardId: card,
      providers: [entry.provider],
      rated: card !== null,
    });
  }
  return out;
}

/**
 * `canonical_tiers` (`model_routing.rs:263-279`): moves ranks saved under `<provider>/<model>`
 * (while a model had no card) onto its card's key. A card-key rank wins; the legacy one is
 * dropped. Null if nothing moved.
 */
export function canonicalTiers(pool, tiers, resolveCard = noCards) {
  const next = copyTiers(tiers);
  let moved = false;
  for (const entry of pool) {
    const legacy = entry.provider + '/' + entry.model;
    const [, card] = tierKey(entry, resolveCard);
    if (card === null || card === legacy || !Object.hasOwn(next, legacy)) continue;
    const tier = next[legacy];
    delete next[legacy];
    moved = true;
    if (!Object.hasOwn(next, card)) defineKey(next, card, tier);
  }
  return moved ? next : null;
}

/**
 * `model_routing_tier_models` (`model_routing.rs:281-291`): the rankable models of a pool,
 * after its ranks were moved to their card keys. `tiers` is what moved to (the same object
 * when nothing did) and `json` the text to store (null when nothing did).
 */
export function modelRoutingTierModels(pool, { tiers = {}, resolveCard = noCards, harnesses = HARNESSES } = {}) {
  const valid = validatePool(pool, harnesses);
  if (!valid.ok) return valid;
  const moved = canonicalTiers(pool, tiers, resolveCard);
  if (moved === null) return { ok: true, tiers, json: null, models: tierModels(pool, resolveCard) };
  const written = writeTiers(moved);
  if (!written.ok) return written;
  return { ok: true, tiers: moved, json: written.json, models: tierModels(pool, resolveCard) };
}

/* ------------------------------------------------------------------- pool */

/**
 * `pool_from` (`model_routing.rs:718-733`): a routing pool from `[provider, model, name]`
 * entries. A `default` entry is dropped when the same harness lists a concrete model with
 * the same card, so the pick names a real model.
 */
export function poolFrom(entries, resolveCard = noCards) {
  const resolved = [...entries].map(([provider, model, name]) => (
    [[provider, model, name], resolveCard(provider, model, name) ?? null]
  ));
  return resolved
    .filter(([[provider, model], card]) => model !== 'default' || card === null || !resolved.some(
      ([[other, otherModel], otherCard]) => other === provider && otherModel !== 'default' && otherCard === card
    ))
    .map(([[provider, model, name]]) => ({ provider, model, name }));
}

/**
 * `rated_count` (`model_routing.rs:735-748`): the distinct cards a pool resolves to, plus
 * the models without a card that the user ranked: the models routing can rate.
 */
export function ratedCount(pool, tiers = {}, resolveCard = noCards) {
  const keys = new Set();
  for (const entry of pool) {
    const [key, card] = tierKey(entry, resolveCard);
    if (card !== null || Object.hasOwn(tiers, key)) keys.add(key);
  }
  return keys.size;
}

/** `validate_pool` (`model_routing.rs:839-852`): at most 1000 entries of a known harness, with
 *  short enough ids and names. `PoolEntry` (`:831-837`) is `{ provider, model, name }`. */
export function validatePool(pool, harnesses = HARNESSES) {
  if (!Array.isArray(pool)) return invalidType(pool, 'a sequence');
  if (pool.length > MAX_POOL) return fail('Route over at most ' + MAX_POOL + ' models.');
  for (const entry of pool) {
    if (!isRecord(entry)) return invalidType(entry, 'struct PoolEntry');
    for (const field of ['provider', 'model', 'name']) {
      if (entry[field] === undefined) return fail('missing field ' + QUOTE + field + QUOTE);
      if (!isText(entry[field])) return invalidType(entry[field], 'a string');
    }
    if (!harnesses.includes(entry.provider)) {
      return fail('Unknown harness ' + JSON.stringify(entry.provider) + '.');
    }
    const tooLong = bytes(entry.model) > MAX_ID_BYTES || bytes(entry.name) > MAX_ID_BYTES;
    if (entry.model === '' || tooLong || (entry.model + entry.name).includes(NUL)) {
      return fail('Model IDs and names must be 1–200 bytes.');
    }
  }
  return { ok: true };
}

/* ---------------------------------------------------------------- routing */

/**
 * `route_with` (`model_routing.rs:696-701`): every job over `pool`, in order, with the
 * user's tier list. `route` is `Router::route` (`panda_router.rs:189-208`), answering
 * `{ ok: true, route }` or `{ ok: false, error }` like a `Result<Route, String>`.
 */
export function routeWith(route, prefs, pool, jobs, tiers = {}) {
  const routes = [];
  for (const job of jobs) {
    const routed = route(job.text, job.ctx, pool, prefs, job.failed, tiers);
    // Like `collect`: the first failure is the answer.
    if (!routed.ok) return fail(routed.error);
    routes.push(routed.route);
  }
  return { ok: true, routes };
}

/**
 * `route_jobs` (`model_routing.rs:703-711`): routes for teams, or null while routing is off
 * (and before anything is stored, where the reference has no runtime). A `mode` given here
 * replaces the saved one; the pool goes through `available` first.
 */
export function routeJobs({
  settings,
  pool = [],
  jobs = [],
  mode = null,
  tiers = {},
  exclusions,
  healthy,
  route,
} = {}) {
  if (settings === undefined || settings === null) return null;
  const from = settingsFrom(settings);
  if (!from.ok) return from;
  if (!from.settings.enabled) return null;
  if (typeof route !== 'function') return fail('model routing has no router');
  const prefs = preferences(from.settings, mode);
  return routeWith(route, prefs, available(pool, { exclusions, healthy }), jobs, tiers);
}

/* ----------------------------------------------------------------- status */

/**
 * `unsupported_os` (`model_routing.rs:593-613`) on this platform, as the reason it gives.
 * `panda_router::ONNX_AVAILABLE` is false for x86_64 Windows, so the first branch always
 * answers; the macOS version floor behind it (`macos_supported`, `:615-624`) is never reached.
 */
export function unsupportedOs() {
  return 'This build of PandaCode has no ONNX profiler (Intel Mac, x86_64 Linux and x86_64 Windows); routing uses the keyword heuristic.';
}

/**
 * `Runtime::status` (`model_routing.rs:436-454`), i.e. `model_routing_status` (`:793-796`): the
 * `RoutingStatus` of `:476-484`. With no ONNX profiler the reference marks itself unusable
 * on the first call, so the profiler is "unavailable" and `error` is the reason; the other
 * four profiler states belong to a download that never starts here.
 */
export function routingStatus(settings) {
  const from = settingsFrom(settings);
  if (!from.ok) return from;
  return {
    ok: true,
    status: {
      enabled: from.settings.enabled,
      mode: from.settings.mode,
      minP: from.settings.minP,
      profiler: 'unavailable',
      error: unsupportedOs(),
    },
  };
}

/**
 * `model_routing_configure` (`model_routing.rs:798-817`): the settings after the patch, the
 * JSON to store and the status it answers. An argument left out keeps the stored value.
 */
export function modelRoutingConfigure({ settings, enabled, mode, minP } = {}) {
  const given = (argument) => argument !== undefined && argument !== null;
  // What Tauri checks where the command's arguments arrive: each optional one's type.
  if (given(enabled) && typeof enabled !== 'boolean') return invalidType(enabled, 'a bool');
  if (given(mode)) {
    if (typeof mode !== 'string') return invalidType(mode, 'variant identifier');
    if (!MODES.includes(mode)) return unknownVariant(mode, MODES);
  }
  if (given(minP) && typeof minP !== 'number') return invalidType(minP, 'f64');
  const current = settingsFrom(settings);
  if (!current.ok) return current;
  if (given(minP) && !Number.isFinite(minP)) {
    return fail('Minimum chance of success must be a number.');
  }
  const next = clampedSettings({
    enabled: given(enabled) ? enabled : current.settings.enabled,
    mode: given(mode) ? mode : current.settings.mode,
    minP: given(minP) ? minP : current.settings.minP,
    version: SETTINGS_VERSION,
  });
  const written = writeSettings(next);
  if (!written.ok) return written;
  return { ok: true, settings: next, json: written.json, status: routingStatus(next).status };
}

/* -------------------------------------------------------------- languages */

/** `LANGUAGES_TTL` (`model_routing.rs:31`): how long a checkout's languages stay cached. */
const LANGUAGE_TTL_MS = 600 * 1000;

/** `LANGUAGES` (`model_routing.rs:771-778`): a tracked file's extension -> its language. */
const LANGUAGE_BY_EXTENSION = new Map([
  ['rs', 'rust'], ['ts', 'typescript'], ['tsx', 'typescript'], ['mts', 'typescript'],
  ['js', 'javascript'], ['jsx', 'javascript'], ['mjs', 'javascript'], ['cjs', 'javascript'],
  ['py', 'python'], ['go', 'go'], ['java', 'java'], ['kt', 'kotlin'], ['swift', 'swift'],
  ['rb', 'ruby'], ['c', 'c'], ['h', 'c'], ['cc', 'cpp'], ['cpp', 'cpp'], ['hpp', 'cpp'],
  ['cs', 'csharp'], ['php', 'php'], ['scala', 'scala'], ['dart', 'dart'], ['ex', 'elixir'],
  ['exs', 'elixir'], ['lua', 'lua'], ['zig', 'zig'], ['sh', 'shell'], ['sql', 'sql'],
  ['vue', 'vue'], ['svelte', 'svelte'], ['hs', 'haskell'], ['ml', 'ocaml'], ['r', 'r'],
]);

/** The reference's cache: one entry per checkout. */
const LANGUAGE_CACHE = new Map();

/**
 * `top_languages` (`model_routing.rs:770-789`): up to 3 languages by file count, the
 * alphabetically first of equals first. An extension is what follows the last dot of the
 * whole path, compared without case.
 */
export function topLanguages(paths) {
  const counts = new Map();
  for (const path of paths) {
    const dot = path.lastIndexOf('.');
    const extension = dot === -1 ? '' : path.slice(dot + 1).replace(/[A-Z]/g, (letter) => letter.toLowerCase());
    const language = LANGUAGE_BY_EXTENSION.get(extension);
    if (language !== undefined) counts.set(language, (counts.get(language) ?? 0) + 1);
  }
  return [...counts]
    .sort((a, b) => b[1] - a[1] || compareKeys(a[0], b[0]))
    .slice(0, 3)
    .map(([language]) => language);
}

/**
 * `repo_languages` (`model_routing.rs:750-768`): a checkout's main languages, cached per
 * checkout for ten minutes. `listFiles(root)` is `git ls-files -z` split on NUL: the tracked
 * paths, or null (or a rejected promise) where the reference's git call fails, which
 * answers no languages. `now` and `cache` are the reference's clock and its one cache.
 */
export async function repoLanguages(root, { listFiles, now = Date.now, cache = LANGUAGE_CACHE } = {}) {
  const hit = cache.get(root);
  if (hit && now() - hit.at < LANGUAGE_TTL_MS) return [...hit.langs];
  let langs = [];
  try {
    const paths = typeof listFiles === 'function' ? await listFiles(root) : null;
    if (Array.isArray(paths)) langs = topLanguages(paths);
  } catch {
    langs = [];
  }
  // A checkout that is no repository answers nothing, and that is cached like any answer.
  cache.set(root, { at: now(), langs });
  return [...langs];
}
