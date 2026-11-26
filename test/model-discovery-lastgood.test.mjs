/**
 * A failed model read keeps the list an earlier successful one reported
 * (src/model-discovery.js `retainLastGood`). Fully offline: the only probe that
 * can answer is a scripted `runCommand` for Kimi, whose catalog is one JSON
 * document; everything else fails to start, as it would with no CLI installed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelDiscovery } from '../src/model-discovery.js';
import { fakeClock } from './helpers.mjs';

const START = 1_700_000_000_000;
const FIVE_MINUTES = 5 * 60_000;
const GOOD_STDOUT = JSON.stringify({
  models: {
    'kimi-code/k3.1-pro': { model: 'k3.1-pro', capabilities: ['thinking'], supportEfforts: ['low', 'high'], defaultEffort: 'high' },
    'moonshot-ai/kimi-k2.6': { model: 'kimi-k2.6', displayName: 'Kimi K2.6' },
  },
});
const GOOD = { ok: true, code: 0, stdout: GOOD_STDOUT, stderr: '' };
const TIMED_OUT = { ok: false, code: null, timedOut: true, stdout: '', stderr: '' };
const TIMED_OUT_TEXT = 'Kimi model discovery timed out';

function makeStore() {
  let section = { updatedAt: 0, providers: {}, agents: {} };
  return {
    get: () => ({ providers: [] }),
    getSection: (name) => (name === 'modelCatalog' ? structuredClone(section) : undefined),
    setSection: (name, value) => {
      assert.equal(name, 'modelCatalog');
      section = structuredClone(value);
      return structuredClone(section);
    },
    dump: () => structuredClone(section),
  };
}

/** `answer` is one run result, or a function of the call number (1-based) that returns one. */
function makeDiscovery(clock, store, answer) {
  const calls = [];
  const models = createModelDiscovery({
    store,
    secrets: { get: () => '' },
    fetchImpl: async () => ({ ok: false, status: 500, text: async () => '' }),
    runCommand: async (command, args) => {
      calls.push({ command, args });
      return typeof answer === 'function' ? answer(calls.length) : answer;
    },
    spawnProcess: async () => { throw new Error('no CLI in this test'); },
    resolveExecutable: async () => null,
    env: {},
    now: clock.now,
  });
  return { models, calls };
}

test('last good list: a failed read keeps the list an earlier successful one reported', async () => {
  const clock = fakeClock(START);
  const store = makeStore();
  let answer = GOOD;
  const { models, calls } = makeDiscovery(clock, store, () => answer);

  const first = await models.discoverAgent('kimi');
  assert.equal(first.ok, true);
  const ids = first.models.map((model) => model.id);
  assert.equal(Object.hasOwn(first, 'lastOkAt'), false, 'a success carries no note');

  clock.advance(FIVE_MINUTES);
  answer = TIMED_OUT;
  const second = await models.discoverAgent('kimi', { force: true });
  assert.equal(second.ok, false, 'the read failed');
  assert.equal(second.error, TIMED_OUT_TEXT);
  assert.deepEqual(second.models.map((model) => model.id), ids, 'the earlier list is kept');
  assert.equal(second.fetchedAt, START + FIVE_MINUTES, 'the failure is what was fetched now');
  assert.equal(second.lastOkAt, START, 'and it names when the list was read');
  assert.deepEqual(store.dump().agents.kimi, second, 'persisted the same way');
  assert.equal(calls.length, 2);
});

test('last good list: a failure with nothing to keep stays the plain empty one', async () => {
  const clock = fakeClock(START);
  const { models } = makeDiscovery(clock, makeStore(), TIMED_OUT);
  const entry = await models.discoverAgent('kimi');
  assert.deepEqual(entry, { ok: false, models: [], fetchedAt: START, error: TIMED_OUT_TEXT });
  assert.equal(Object.hasOwn(entry, 'lastOkAt'), false);
});

test('last good list: a second failure keeps the first success time, and a success clears the note', async () => {
  const clock = fakeClock(START);
  let answer = GOOD;
  const { models } = makeDiscovery(clock, makeStore(), () => answer);

  await models.discoverAgent('kimi');
  clock.advance(FIVE_MINUTES);
  answer = TIMED_OUT;
  const firstFailure = await models.discoverAgent('kimi', { force: true });
  clock.advance(FIVE_MINUTES);
  const secondFailure = await models.discoverAgent('kimi', { force: true });
  assert.equal(secondFailure.ok, false);
  assert.equal(secondFailure.fetchedAt, START + 2 * FIVE_MINUTES);
  // Not the time of the failure before it: that one reported nothing.
  assert.equal(secondFailure.lastOkAt, START);
  assert.equal(firstFailure.lastOkAt, START);
  assert.equal(secondFailure.models.length, firstFailure.models.length);

  clock.advance(FIVE_MINUTES);
  answer = GOOD;
  const recovered = await models.discoverAgent('kimi', { force: true });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.fetchedAt, START + 3 * FIVE_MINUTES);
  assert.equal(Object.hasOwn(recovered, 'lastOkAt'), false, 'a fresh read has no stale note');
});

test('last good list: the kept entry is re-asked after the failure TTL, not before', async () => {
  const clock = fakeClock(START);
  let answer = GOOD;
  const { models, calls } = makeDiscovery(clock, makeStore(), () => answer);

  await models.discoverAgent('kimi');
  clock.advance(FIVE_MINUTES);
  answer = TIMED_OUT;
  const kept = await models.discoverAgent('kimi', { force: true });
  assert.equal(calls.length, 2);

  clock.advance(30_000);
  assert.deepEqual(await models.discoverAgent('kimi'), kept, 'inside the failure TTL the kept entry is returned');
  assert.equal(calls.length, 2, 'without a new probe');

  clock.advance(31_000);
  answer = GOOD;
  const refreshed = await models.discoverAgent('kimi');
  assert.equal(calls.length, 3, 'after the TTL the CLI is asked again');
  assert.equal(refreshed.ok, true);
});

test('last good list: discoverAll keeps each entry the same way', async () => {
  const clock = fakeClock(START);
  let answer = GOOD;
  const { models } = makeDiscovery(clock, makeStore(), () => answer);

  const first = await models.discoverAll({ force: true });
  assert.equal(first.agents.kimi.ok, true);
  assert.ok(first.agents.kimi.models.length >= 2);
  const ids = first.agents.kimi.models.map((model) => model.id);
  // A harness with no CLI answers a failure that has nothing to keep.
  assert.equal(first.agents.claude.ok, false);
  assert.deepEqual(first.agents.claude.models, []);
  assert.equal(Object.hasOwn(first.agents.claude, 'lastOkAt'), false);

  clock.advance(FIVE_MINUTES);
  answer = TIMED_OUT;
  const second = await models.discoverAll({ force: true });
  assert.equal(second.agents.kimi.ok, false);
  assert.equal(second.agents.kimi.error, TIMED_OUT_TEXT);
  assert.deepEqual(second.agents.kimi.models.map((model) => model.id), ids, 'the earlier list is kept');
  assert.equal(second.agents.kimi.lastOkAt, START);
  assert.equal(second.updatedAt, START + FIVE_MINUTES);
  assert.equal(Object.hasOwn(second.agents.claude, 'lastOkAt'), false);
});
