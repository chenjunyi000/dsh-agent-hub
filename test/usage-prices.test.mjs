import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createUsagePrices } from '../src/usage-prices.js';

const DAY = 24 * 60 * 60 * 1000;
const time = 2026 * DAY;
const codexPrice = {
  mode: 'responses', litellm_provider: 'openai',
  input_cost_per_token: 0.0000025, cache_read_input_token_cost: 0.00000025, output_cost_per_token: 0.000015,
};
const fixturePrices = {
  'gpt-5.4': { ...codexPrice, input_cost_per_token: 0.000005 },
  'openai/gpt-5.4': codexPrice,
  'azure/gpt-5.4-alias': codexPrice,
  'openai/claude-imposter': { ...codexPrice, litellm_provider: 'anthropic' },
  'claude-sonnet-4-6': { mode: 'chat', litellm_provider: 'anthropic', input_cost_per_token: 0.000003, output_cost_per_token: 0.000015 },
};

async function priceFile(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'hub-price-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return path.join(directory, 'usage-prices.json');
}

test('fresh public cache chooses only direct vendor pricing and resolves model variants conservatively', async t => {
  const file = await priceFile(t);
  await writeFile(file, JSON.stringify({ version: 1, fetchedAt: time - 1, prices: fixturePrices }));
  let downloads = 0;
  const prices = createUsagePrices({ file, now: () => time, fetchImpl: () => { downloads += 1; } });
  const book = await prices.load();
  assert.equal(book.source, 'saved');
  assert.equal(book.fetchedAt, time - 1);
  const usage = { uncachedInput: 40, output: 24 };
  assert.equal(book.estimate('codex', 'gpt-5.4', usage), 0.00046);
  assert.equal(book.estimate('codex', 'openai/gpt-5.4-2026-03-05[1m]', usage), 0.00046);
  assert.equal(book.estimate('codex', 'azure/gpt-5.4', usage), null);
  assert.equal(book.estimate('codex', 'gpt-5.4-alias', usage), null);
  assert.equal(book.estimate('codex', 'claude-sonnet-4-6', usage), null);
  assert.equal(book.estimate('codex', 'claude-imposter', usage), null);
  assert.equal(book.estimate('claude', 'gpt-5.4', usage), null);
  assert.equal(book.estimate('claude', 'claude-sonnet-4-6', { uncachedInput: 40, cacheRead: 50, cacheWrite: 10, output: 5 }), 0.000375);
  assert.equal(book.estimate('codex', 'gpt-5.4', { output: -1 }), null);
  assert.equal(downloads, 0);
});

test('price refresh sends only the fixed public GET, joins concurrent callers and persists a last-known cache', async t => {
  const file = await priceFile(t);
  const prices = { ...fixturePrices, ...Object.fromEntries(Array.from({ length: 52 }, (_, n) => ['openai/model-' + n, codexPrice])) };
  const calls = [];
  const loader = createUsagePrices({ file, now: () => time, async fetchImpl(url, init) {
    calls.push([url, init]);
    return Response.json(prices);
  } });
  const [a, b] = await Promise.all([loader.load(), loader.load()]);
  assert.equal(a, b);
  assert.equal(a.source, 'live');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json');
  assert.equal(calls[0][1].method, 'GET');
  assert.equal(calls[0][1].body, undefined);
  assert.equal(calls[0][1].headers, undefined);
  assert.equal(calls[0][1].redirect, 'error');
  assert.equal(calls[0][1].signal instanceof AbortSignal, true);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(saved.fetchedAt, time);
  assert.equal('azure/gpt-5.4-alias' in saved.prices, false);

  let attempts = 0;
  const offline = createUsagePrices({ file, now: () => time + DAY, async fetchImpl() {
    attempts += 1;
    throw new Error('offline');
  } });
  const stale = await offline.load();
  assert.equal(stale.source, 'saved');
  assert.equal(stale.fetchedAt, time);
  assert.equal(await offline.load(), stale);
  assert.equal(attempts, 1);
});

test('bundled fallback retains real long context tiers and separate cached write types', async () => {
  const loader = createUsagePrices({ now: () => time, fetchImpl: async () => Response.json(fixturePrices) });
  const bundled = await loader.load();
  assert.equal(bundled.source, 'bundled', 'an unexpectedly small live rate table cannot displace the snapshot');
  assert.equal(bundled.estimate('codex', 'gpt-5.4', { uncachedInput: 271_000, cacheRead: 1_000, output: 40 }), 0.67835);
  assert.equal(bundled.estimate('codex', 'gpt-5.4', { uncachedInput: 271_000, cacheRead: 1_001, output: 40 }), 1.3564005);
  assert.equal(bundled.estimate('codex', 'gpt-6.2-sol', { uncachedInput: 40, cacheWrite: 10, cacheWriteLong: 5, output: 30 }), 0.00043);
  assert.equal(bundled.estimate('claude', 'claude-opus-4-6', { uncachedInput: 50, cacheRead: 25, cacheWrite: 40, cacheWriteLong: 60, output: 10 }), 0.0013625);
  assert.equal(bundled.estimate('codex', 'unknown', { uncachedInput: 50 }), null);
});

test('oversized rate responses fall back without replacing the saved data', async t => {
  const file = await priceFile(t);
  const data = JSON.stringify({ version: 1, fetchedAt: time - DAY, prices: fixturePrices });
  await writeFile(file, data);
  const loader = createUsagePrices({ file, now: () => time, fetchImpl: async () => new Response('{}', {
    headers: { 'content-length': String(16 * 1024 * 1024 + 1) },
  }) });
  assert.equal((await loader.load()).source, 'saved');
  assert.equal(await readFile(file, 'utf8'), data);
});
