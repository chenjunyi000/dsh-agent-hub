import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

const PRICE_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
const REFRESH_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 60 * 1000;
const MAX_BYTES = 16 * 1024 * 1024;
const MIN_LIVE_RATES = 51;
const TOKENS_PER_MILLION = 1_000_000;
const VENDORS = new Map([['codex', 'openai'], ['claude', 'anthropic']]);
const RATE_FIELDS = {
  uncachedInput: 'input_cost_per_token',
  cacheRead: 'cache_read_input_token_cost',
  cacheWrite: 'cache_creation_input_token_cost',
  cacheWriteLong: 'cache_creation_input_token_cost_above_1hr',
  output: 'output_cost_per_token',
};

// Standard USD per million text tokens. Source: the vendor reference pages below.
// https://developers.openai.com/api/docs/models/gpt-5.4
// https://developers.openai.com/api/docs/pricing
// https://platform.claude.com/docs/en/about-claude/pricing
const BUNDLED_RATES = new Map([
  ['openai/gpt-6.2-sol', {
    base: { uncachedInput: 2, cacheRead: 0.1, cacheWrite: 2.5, cacheWriteLong: 5, output: 10 },
    tiers: [{ threshold: 272_000, rates: { uncachedInput: 4, cacheRead: 0.2, cacheWrite: 5, cacheWriteLong: 10, output: 15 } }],
  }],
  ['openai/gpt-5.4', {
    base: { uncachedInput: 2.5, cacheRead: 0.25, output: 15 },
    tiers: [{ threshold: 272_000, rates: { uncachedInput: 5, cacheRead: 0.5, output: 22.5 } }],
  }],
  ['anthropic/claude-opus-4-8', { base: { uncachedInput: 5, cacheRead: 0.5, cacheWrite: 6.25, cacheWriteLong: 10, output: 25 }, tiers: [] }],
  ['anthropic/claude-opus-4-7', { base: { uncachedInput: 5, cacheRead: 0.5, cacheWrite: 6.25, cacheWriteLong: 10, output: 25 }, tiers: [] }],
  ['anthropic/claude-opus-4-6', { base: { uncachedInput: 5, cacheRead: 0.5, cacheWrite: 6.25, cacheWriteLong: 10, output: 25 }, tiers: [] }],
  ['anthropic/claude-sonnet-4-6', { base: { uncachedInput: 3, cacheRead: 0.3, cacheWrite: 3.75, cacheWriteLong: 6, output: 15 }, tiers: [] }],
  ['anthropic/claude-sonnet-4-5', { base: { uncachedInput: 3, cacheRead: 0.3, cacheWrite: 3.75, cacheWriteLong: 6, output: 15 }, tiers: [] }],
  ['anthropic/claude-haiku-4-5', { base: { uncachedInput: 1, cacheRead: 0.1, cacheWrite: 1.25, cacheWriteLong: 2, output: 5 }, tiers: [] }],
]);

function ratesOf(entry, vendor, suffix = '') {
  const rates = {};
  for (const [usage, field] of Object.entries(RATE_FIELDS)) {
    const name = usage === 'cacheWriteLong' && vendor === 'openai' ? 'cache_creation_input_token_cost_above_12hr' : field;
    const value = entry[name + suffix];
    if (Number.isFinite(value) && value >= 0 && Number.isFinite(value * TOKENS_PER_MILLION)) rates[usage] = value * TOKENS_PER_MILLION;
  }
  return rates;
}

function vendorOf(key, entry) {
  const slash = key.indexOf('/');
  if (slash !== -1) {
    const vendor = key.slice(0, slash);
    if (vendor !== 'openai' && vendor !== 'anthropic') return null;
    return !entry.litellm_provider || entry.litellm_provider === vendor ? vendor : null;
  }
  if (/^claude-/.test(key)) return !entry.litellm_provider || entry.litellm_provider === 'anthropic' ? 'anthropic' : null;
  if (/^(?:gpt-|o[134](?:-|$)|chatgpt-)/.test(key)) return !entry.litellm_provider || entry.litellm_provider === 'openai' ? 'openai' : null;
  return null;
}

function parsePrices(document) {
  const entries = document && typeof document === 'object' && !Array.isArray(document) ? Object.entries(document) : [];
  const book = new Map();
  const prices = {};
  // Explicit vendor keys disambiguate otherwise equivalent public aliases.
  entries.sort(([a], [b]) => Number(b.includes('/')) - Number(a.includes('/')));
  for (const [key, entry] of entries) {
    if (!entry || typeof entry !== 'object' || (entry.mode != null && entry.mode !== 'chat' && entry.mode !== 'responses')) continue;
    const vendor = vendorOf(key, entry);
    if (!vendor) continue;
    const name = key.split('/').at(-1).toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]{0,127}$/.test(name)) continue;
    const id = vendor + '/' + name;
    if (book.has(id)) continue;
    const base = ratesOf(entry, vendor);
    if (base.uncachedInput == null || base.output == null) continue;
    const tiers = [];
    for (const field of Object.keys(entry)) {
      const match = /^input_cost_per_token(_above_(\d+)k_tokens)$/.exec(field);
      if (!match) continue;
      const threshold = Number(match[2]) * 1000;
      const rates = ratesOf(entry, vendor, match[1]);
      if (Number.isSafeInteger(threshold) && threshold > 0 && rates.uncachedInput != null) tiers.push({ threshold, rates });
    }
    book.set(id, { base, tiers: tiers.sort((a, b) => a.threshold - b.threshold) });
    prices[key] = entry;
  }
  return { book, prices };
}

function priceFor(book, provider, value) {
  const vendor = VENDORS.get(provider);
  if (!vendor || typeof value !== 'string') return null;
  const model = value.trim().toLowerCase();
  const parts = model.split('/');
  if (parts.length > 2 || (parts.length === 2 && parts[0] !== vendor)) return null;
  const name = parts.at(-1);
  const untagged = name.replace(/\[\d+[km]\]$/i, '');
  const undated = untagged.replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, '');
  return book.get(vendor + '/' + name) ?? book.get(vendor + '/' + untagged) ?? book.get(vendor + '/' + undated) ?? null;
}

function loaded(book, source, fetchedAt) {
  return {
    source, fetchedAt,
    estimate(provider, model, { uncachedInput = 0, cacheRead = 0, cacheWrite = 0, cacheWriteLong = 0, output = 0 } = {}) {
      const price = priceFor(book, provider, model);
      if (!price || [uncachedInput, cacheRead, cacheWrite, cacheWriteLong, output].some(value => !Number.isSafeInteger(value) || value < 0)) return null;
      const promptSize = uncachedInput + cacheRead + cacheWrite + cacheWriteLong;
      const tier = price.tiers.findLast(({ threshold }) => promptSize > threshold)?.rates;
      const inputRate = tier?.uncachedInput ?? price.base.uncachedInput;
      const readRate = tier?.cacheRead ?? price.base.cacheRead ?? inputRate;
      const writeRate = tier?.cacheWrite ?? price.base.cacheWrite ?? inputRate;
      const longWriteRate = tier?.cacheWriteLong ?? price.base.cacheWriteLong ?? writeRate;
      const outputRate = tier?.output ?? price.base.output;
      const total = (uncachedInput * inputRate + cacheRead * readRate + cacheWrite * writeRate + cacheWriteLong * longWriteRate + output * outputRate) / TOKENS_PER_MILLION;
      return Number.isFinite(total) ? total : null;
    },
  };
}

async function readSaved(file) {
  if (!file) return null;
  try {
    if ((await stat(file)).size > MAX_BYTES) return null;
    const data = JSON.parse(await readFile(file, 'utf8'));
    const { fetchedAt } = data;
    if (data.version !== 1 || !Number.isSafeInteger(fetchedAt) || fetchedAt < 0) return null;
    const { book } = parsePrices(data.prices);
    return book.size ? { book, fetchedAt } : null;
  } catch {
    return null;
  }
}

async function download(fetchImpl) {
  if (!fetchImpl) return null;
  const response = await fetchImpl(PRICE_URL, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(20_000) });
  if (!response.ok || !response.body) return null;
  if (Number(response.headers.get('content-length')) > MAX_BYTES) {
    await response.body.cancel();
    return null;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return parsePrices(JSON.parse(Buffer.concat(chunks, size).toString('utf8')));
}

async function save(file, fetchedAt, prices) {
  if (!file) return;
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(temporary, JSON.stringify({ version: 1, fetchedAt, prices }), { mode: 0o600, flag: 'wx' });
    await rename(temporary, file);
  } catch {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

export function createUsagePrices({ file, fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  let active;
  let current;
  let retryAt = 0;

  async function loadOnce(at) {
    const saved = await readSaved(file);
    if (saved && saved.fetchedAt <= at && at - saved.fetchedAt < REFRESH_MS) {
      return loaded(saved.book, 'saved', saved.fetchedAt);
    }
    const fresh = await download(fetchImpl).catch(() => null);
    if (fresh?.book.size >= MIN_LIVE_RATES) {
      await save(file, at, fresh.prices);
      return loaded(fresh.book, 'live', at);
    }
    retryAt = at + RETRY_MS;
    return saved && saved.fetchedAt <= at ? loaded(saved.book, 'saved', saved.fetchedAt) : loaded(BUNDLED_RATES, 'bundled', null);
  }

  function load() {
    const at = now();
    if (active) return active;
    if (current && (at < retryAt || (current.fetchedAt !== null && at >= current.fetchedAt && at - current.fetchedAt < REFRESH_MS))) {
      return Promise.resolve(current);
    }
    active = loadOnce(at).then(book => (current = book)).finally(() => { active = null; });
    return active;
  }

  return { load };
}
