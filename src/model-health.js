/**
 * Models whose runs failed, paused for a cooldown so routing never offers them,
 * and the same model on another harness to fail over to. A port of
 * `model_health.rs`.
 *
 * The reference keeps one registry, loads it from `model-health.json` in its app
 * data directory on first use and saves it after every change. This module has
 * neither: the registry is every function's first argument, each answers the next
 * one, and the caller owns storage. A registry has the shape the reference
 * persists (`Registry`, model_health.rs:32-38):
 *
 *   { entries: Unhealthy[], last_success: { [provider]: number } }
 *
 * with an entry `{ provider, model, reason, until, failures, providerDown, at }`
 * (`Unhealthy`, :18-30). `last_success` keeps the reference's spelling: the
 * struct has no `rename_all`, so that is the name in the file. Where a registry
 * is expected, whatever was stored for it goes too, JSON text or parsed; what
 * serde cannot read is no registry at all, as in `load`.
 *
 * The reader is serde's for every document JSON can express as a value. It
 * differs only where `JSON.parse` has already dropped the information: a number
 * spelled with a point or an exponent (`1e3`), a field named twice in one
 * object, an integer past 2^53.
 *
 * Two things are arguments here:
 *
 *  - `now`: the reference's clock (`now`), unix ms. Omitted, the wall clock.
 *  - `resolveCard`: the port of `panda_router::resolve_card`, which
 *    `keyword-router.js` exports. Omitted, nothing has a card, as in the
 *    reference when its card catalog fails to load.
 *
 * The registry being first, `healthy.bind(null, registry)` is the `healthy`
 * that `model-tiers.js`'s `available` asks for; the other functions bind the
 * same way to the arguments the reference's take.
 *
 * Nothing throws. A change (`recordFailure`, `recordSuccess`,
 * `modelHealthClear`) answers `{ ok: true, registry, json }`: what to keep, and
 * the text `store` would write, `json` being null when the reference would not
 * have saved. The other functions answer what the reference's do: a list, a
 * pool, a boolean. The changes and the writer refuse a value no Rust type could
 * hold (a number where a string belongs, a lone surrogate) the way serde_json
 * refuses it: `{ ok: false, error }`.
 */

/* ------------------------------------------------------------------ bounds */

/** `FILE` (`model_health.rs:40`): where `setup` (`:67-69`) keeps the registry. */
export const HEALTH_FILE = 'model-health.json';
/** `COOLDOWN_MS` and `MAX_COOLDOWN_MS` (`model_health.rs:15-16`): a first pause, and the longest. */
export const COOLDOWN_MS = 10 * 60 * 1000;
export const MAX_COOLDOWN_MS = 2 * 60 * 60 * 1000;
/** `load` (`model_health.rs:79-80`): an expired pause stays this long, for the backoff. */
const KEEP_MS = 24 * 60 * 60 * 1000;
/** `failure` (`model_health.rs:115`): a reason keeps this many characters. */
const MAX_REASON = 300;
/** `failure` (`model_health.rs:109-110`): the backoff doubles this many times at most. */
const MAX_SHIFTS = 4;
const MAX_FAILURES = 0xFFFFFFFF;
/** A u64 as a JS number holds it: an integer is exact only this far. */
const MAX_TIME = Number.MAX_SAFE_INTEGER;

/* ----------------------------------------------------------------- helpers */

const QUOTE = String.fromCharCode(96);
/** serde_json's message for a surrogate escape that pairs with nothing. */
const LONE_SURROGATE = 'lone leading surrogate in hex escape';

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

/** An own enumerable property under any name, `__proto__` included. */
function defineKey(target, key, value) {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/**
 * `now()` (`model_health.rs:94-100`): unix ms. A time before the epoch reads 0;
 * one past what a JS integer holds exactly is the largest. What is not a time
 * at all is none given: the wall clock.
 */
function clock(now) {
  if (typeof now !== 'number' || !Number.isFinite(now)) now = Date.now();
  return Math.min(MAX_TIME, Math.max(0, Math.floor(now)));
}

/** Every one of these has to be a string Rust could hold. */
function allText(values) {
  for (const value of values) {
    if (!isText(value)) return invalidType(value, 'a string');
  }
  return { ok: true };
}

/* ------------------------------------------------------------ what serde reads */

/** serde_json's reader for a `String`. */
function textFrom(value) {
  if (typeof value !== 'string') return invalidType(value, 'a string');
  return isText(value) ? { ok: true, value } : fail(LONE_SURROGATE);
}

/** serde_json's reader for a `u64` or a `u32`: a non-negative integer in range. */
function unsignedFrom(value, bound, type) {
  if (typeof value !== 'number' || !Number.isInteger(value)) return invalidType(value, type);
  if (value < 0 || value > bound) {
    return fail('invalid value: integer ' + QUOTE + value + QUOTE + ', expected ' + type);
  }
  return { ok: true, value };
}

function booleanFrom(value) {
  return typeof value === 'boolean' ? { ok: true, value } : invalidType(value, 'a boolean');
}

function entriesFrom(value) {
  if (!Array.isArray(value)) return invalidType(value, 'a sequence');
  const entries = [];
  for (const item of value) {
    const read = unhealthyFrom(item);
    if (!read.ok) return read;
    entries.push(read.value);
  }
  return { ok: true, value: entries };
}

/** `HashMap<String, u64>`: every key is read, so it is text. */
function lastSuccessFrom(value) {
  if (!isRecord(value)) return invalidType(value, 'a map');
  if (!Object.keys(value).every(isText)) return fail(LONE_SURROGATE);
  const lastSuccess = {};
  for (const provider of Object.keys(value)) {
    const read = unsignedFrom(value[provider], MAX_TIME, 'u64');
    if (!read.ok) return read;
    defineKey(lastSuccess, provider, read.value);
  }
  return { ok: true, value: lastSuccess };
}

/** The fields of `Unhealthy` (`model_health.rs:20-30`), in the struct's order. */
const UNHEALTHY_FIELDS = [
  ['provider', textFrom],
  ['model', textFrom],
  ['reason', textFrom],
  ['until', (value) => unsignedFrom(value, MAX_TIME, 'u64')],
  ['failures', (value) => unsignedFrom(value, MAX_FAILURES, 'u32')],
  ['providerDown', booleanFrom],
  // `#[serde(default)]`: 0 in a file saved before `at` existed.
  ['at', (value) => unsignedFrom(value, MAX_TIME, 'u64'), () => 0],
];

/** The fields of `Registry` (`model_health.rs:33-37`), in the struct's order. */
const REGISTRY_FIELDS = [
  ['entries', entriesFrom],
  ['last_success', lastSuccessFrom, () => ({})],
];

/**
 * What serde reads a struct from: a map that names its fields, or a sequence
 * that gives them by position. A third element is the default a field takes
 * when it is missing; a field without one has to be there. The value comes
 * back with the struct's fields in the struct's order, which is the order it
 * is written in.
 */
function structFrom(value, name, fields) {
  const read = new Map();
  if (Array.isArray(value)) {
    let index = 0;
    while (index < fields.length && index < value.length) {
      const part = fields[index][1](value[index]);
      if (!part.ok) return part;
      read.set(fields[index][0], part.value);
      index += 1;
    }
    // The sequence ended: a defaulted field takes its default, any other is missing.
    const rest = fields.slice(index);
    if (rest.some(([, , standard]) => standard === undefined)) {
      return fail('invalid length ' + index + ', expected struct ' + name + ' with ' + fields.length + ' elements');
    }
    for (const [field, , standard] of rest) read.set(field, standard());
    // More than the struct has: serde_json stops reading the sequence (`end_seq`).
    if (value.length > fields.length) return fail('trailing characters');
  } else {
    if (!isRecord(value)) {
      return fail('invalid type: ' + unexpected(value) + ', expected struct ' + name);
    }
    // A key is read to tell the fields apart, so it is text too; a field the struct
    // does not have is never read.
    if (!Object.keys(value).every(isText)) return fail(LONE_SURROGATE);
    // In the map's own order, as the reference reads it.
    for (const key of Object.keys(value)) {
      const field = fields.find(([named]) => named === key);
      if (field === undefined || value[key] === undefined) continue;
      const part = field[1](value[key]);
      if (!part.ok) return part;
      read.set(key, part.value);
    }
    for (const [field, , standard] of fields) {
      if (read.has(field)) continue;
      if (standard === undefined) return fail('missing field ' + QUOTE + field + QUOTE);
      read.set(field, standard());
    }
  }
  const struct = {};
  for (const [field] of fields) struct[field] = read.get(field);
  return { ok: true, value: struct };
}

function unhealthyFrom(value) {
  return structFrom(value, 'Unhealthy', UNHEALTHY_FIELDS);
}

/** The registry stored as `source`, as serde reads it; nothing stored is not ok. */
function registryOf(source) {
  if (source === undefined || source === null) return fail('nothing stored');
  let value = source;
  if (typeof source === 'string') {
    try {
      value = JSON.parse(source);
    } catch {
      return fail('expected value');
    }
  }
  return structFrom(value, 'Registry', REGISTRY_FIELDS);
}

/** The stored registry, or an empty one where none can be read (`with`, `model_health.rs:48-64`). */
function view(source) {
  const read = registryOf(source);
  return read.ok ? read.value : defaultRegistry();
}

/* -------------------------------------------------------------- the registry */

/** `Registry::default` (`model_health.rs:32-38`): no pauses, no successes. */
export function defaultRegistry() {
  return { entries: [], last_success: {} };
}

/**
 * The registry serde reads from `source`: JSON text, an already parsed object,
 * or nothing. Only the struct's fields survive, in its order and with `at`
 * filled in; what cannot be read is the default.
 */
export function normalizeRegistry(source) {
  return view(source);
}

/**
 * `load` (`model_health.rs:72-82`): `normalizeRegistry`, then without the pauses
 * that expired more than a day ago. They only matter for the backoff.
 */
export function readRegistry(source, now) {
  const registry = view(source);
  const time = clock(now);
  registry.entries = registry.entries.filter((entry) => entry.until + KEEP_MS > time);
  return registry;
}

/** `store` (`model_health.rs:85-92`) without the file: the JSON `to_vec` writes. */
export function writeRegistry(registry) {
  const read = registry === undefined || registry === null
    ? invalidType(registry, 'struct Registry')
    : registryOf(registry);
  if (!read.ok) return read;
  return { ok: true, json: JSON.stringify(read.value) };
}

/* ------------------------------------------------------------------ queries */

/** `Registry::provider_down` (`model_health.rs:128-136`): two models of the harness are paused by failures at or since its last success. */
function providerDownOf(registry, provider, time) {
  const since = Object.hasOwn(registry.last_success, provider) ? registry.last_success[provider] : 0;
  let active = 0;
  for (const entry of registry.entries) {
    if (entry.provider === provider && entry.until > time && entry.at >= since) {
      active += 1;
      if (active === 2) return true;
    }
  }
  return false;
}

/** `Registry::is_healthy` (`model_health.rs:138-144`), over a registry as the functions here keep one. */
function healthyModel(registry, provider, model, time) {
  if (providerDownOf(registry, provider, time)) return false;
  return !registry.entries.some((entry) => (
    entry.provider === provider && entry.model === model && entry.until > time
  ));
}

/** `is_healthy` (`model_health.rs:202-204`): the harness is not down, and the model is not paused. */
export function isHealthy(registry, provider, model, now) {
  return healthyModel(view(registry), provider, model, clock(now));
}

/**
 * `healthy` (`model_health.rs:206-208`): the models of a pool that are healthy,
 * the same entries with every field they carry, in pool order.
 */
export function healthy(registry, pool, now) {
  const stored = view(registry);
  const time = clock(now);
  if (!Array.isArray(pool)) return [];
  // What is not an object is no model.
  return pool.filter((entry) => isRecord(entry) && healthyModel(stored, entry.provider, entry.model, time));
}

/** `Registry::list` (`model_health.rs:146-155`): the pauses that have not run out, in the order they were first recorded. */
function listOf(registry, time) {
  const list = [];
  for (const entry of registry.entries) {
    if (entry.until <= time) continue;
    list.push({
      provider: entry.provider,
      model: entry.model,
      reason: entry.reason,
      until: entry.until,
      failures: entry.failures,
      providerDown: providerDownOf(registry, entry.provider, time),
    });
  }
  return list;
}

/**
 * `model_health_list` (`model_health.rs:214-217`): the pauses the Settings page
 * shows, each as its `Unhealthy` (`model-routing.ts:16`). `providerDown` is
 * worked out here; stored, it is always false.
 */
export function modelHealthList(registry, now) {
  return listOf(view(registry), clock(now));
}

/* ------------------------------------------------------------------ changes */

/** `Registry::clear` (`model_health.rs:157-161`): drops the pauses `provider` and `model` name; null stands for any. */
function clear(registry, provider, model) {
  registry.entries = registry.entries.filter((entry) => !(
    (provider === null || entry.provider === provider) && (model === null || entry.model === model)
  ));
}

/**
 * `record_failure` (`model_health.rs:189-191`, `Registry::failure` `:103-126`):
 * pauses the model for a cooldown that doubles with each failure recorded for
 * it, paused or not: 10 minutes up to 2 hours. Always saved, so `json` is never
 * null.
 */
export function recordFailure(registry, provider, model, reason, now) {
  const strings = allText([provider, model, reason]);
  if (!strings.ok) return strings;
  const next = view(registry);
  const time = clock(now);
  const index = next.entries.findIndex((entry) => entry.provider === provider && entry.model === model);
  const failures = index === -1 ? 1 : Math.min(MAX_FAILURES, next.entries[index].failures + 1);
  const cooldown = Math.min(MAX_COOLDOWN_MS, COOLDOWN_MS * 2 ** Math.min(failures - 1, MAX_SHIFTS));
  const entry = {
    provider,
    model,
    // Characters, not UTF-16 units.
    reason: Array.from(reason).slice(0, MAX_REASON).join(''),
    until: Math.min(MAX_TIME, time + cooldown),
    failures,
    providerDown: false,
    at: time,
  };
  if (index === -1) {
    next.entries.push(entry);
  } else {
    next.entries[index] = entry;
  }
  return { ok: true, registry: next, json: JSON.stringify(next) };
}

/**
 * `record_success` (`model_health.rs:193-200`, `Registry::success` `:164-167`):
 * a run on the harness worked, so that model is no longer paused (its next
 * failure starts the backoff over) and the harness is not down. `json` is null
 * when nothing changes: most runs succeed, and the reference then skips the
 * write, though it still keeps the new time.
 */
export function recordSuccess(registry, provider, model, now) {
  const strings = allText([provider, model]);
  if (!strings.ok) return strings;
  const next = view(registry);
  const time = clock(now);
  // The reference's `changed`: any pause of the harness, or its first success.
  const changed = next.entries.some((entry) => entry.provider === provider)
    || !Object.hasOwn(next.last_success, provider);
  clear(next, provider, model);
  defineKey(next.last_success, provider, time);
  return { ok: true, registry: next, json: changed ? JSON.stringify(next) : null };
}

/**
 * `model_health_clear` (`model_health.rs:219-225`): forgets the pauses of one
 * model, of one harness (`model` null), of one model on every harness
 * (`provider` null) or of everything, and answers the list after. The harness's
 * last success stays, so an outage it ended stays ended. Always saved.
 */
export function modelHealthClear(registry, provider, model, now) {
  for (const value of [provider, model]) {
    if (value !== undefined && value !== null && !isText(value)) return invalidType(value, 'a string');
  }
  const next = view(registry);
  const time = clock(now);
  clear(next, provider ?? null, model ?? null);
  return { ok: true, registry: next, list: listOf(next, time), json: JSON.stringify(next) };
}

/* ----------------------------------------------------------------- failover */

/** `resolve_card` when the reference's card catalog failed to load: nothing has a card. */
function noCards() {
  return null;
}

function cardOf(entry, resolveCard) {
  if (!isText(entry.provider) || !isText(entry.model) || !isText(entry.name)) return null;
  return resolveCard(entry.provider, entry.model, entry.name) ?? null;
}

/**
 * `same_model_alternatives` (`model_health.rs:210-212`, `Registry::alternatives`
 * `:175-186`): the healthy models of the pool on another harness that are the
 * failed one's: the same card, or, for a model no card rates, the same model id
 * (`default` names none). Pool order, as copies.
 */
export function sameModelAlternatives(registry, failed, pool, options) {
  const { now, resolveCard } = isRecord(options) ? options : {};
  const cards = typeof resolveCard === 'function' ? resolveCard : noCards;
  // A failed model that names no harness is no pool model (Rust's `PoolModel` always has one):
  // nothing can be shown to be another harness's, so there is nothing to fail over to.
  if (!isRecord(failed) || !isText(failed.provider) || !Array.isArray(pool)) return [];
  const stored = view(registry);
  const time = clock(now);
  const card = cardOf(failed, cards);
  const same = (entry) => (card === null
    ? isText(failed.model) && failed.model !== 'default' && entry.model === failed.model
    : cardOf(entry, cards) === card);
  const alternatives = [];
  for (const entry of pool) {
    if (!isRecord(entry) || entry.provider === failed.provider) continue;
    if (!healthyModel(stored, entry.provider, entry.model, time)) continue;
    if (same(entry)) alternatives.push({ ...entry });
  }
  return alternatives;
}
