import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { createWorkerReviews } from '../src/worker-reviews.js';

function fixture() {
  let activeTeam = 'team-a';
  let saved = [];
  const workers = new Map();
  const store = {
    get: () => ({ profiles: [{ id: 'team-a' }, { id: 'team-b' }], activeProfileId: activeTeam, teamEnabled: !!activeTeam }),
    getSection: () => structuredClone(saved),
    setSection: (_, rows) => { saved = structuredClone(rows); },
    getWorker: (id) => workers.get(id),
  };
  return { store, workers, switchTeam(team) { activeTeam = team; } };
}

function lead(id, send, model = 'model') {
  const events = [];
  const session = { id, get seq() { return events.length; }, snapshotEvents: (from) => events.slice(from) };
  return { session, events, status: 'idle', options: { provider: 'provider', model },
    inbox: { nextStep: [], nextTurn: [] }, followup: send };
}

function dispatch(reviews, agent, id, status = 'running') {
  const worker = { id, name: id, turns: 0, status };
  const settle = reviews.begin(agent);
  settle.started(worker);
  return { settle, result: { ...worker, turns: 1, status: 'idle', lastOutput: `Result ${id}` } };
}

const workerIds = (message) => JSON.parse(message.content[0].text.split('\n\n')[1]).workers.map(({ id }) => id);

test('global team changes preserve both leads and each settlement wakes its original session', () => {
  const { store, switchTeam } = fixture();
  const reviews = createWorkerReviews({ store });
  const wakesA = [];
  const wakesB = [];
  const a = lead('lead-a', (message) => wakesA.push(message));
  const b = lead('lead-b', (message) => wakesB.push(message));
  const first = dispatch(reviews, a, 'worker-a');
  switchTeam('team-b');
  reviews.teamChanged();
  const second = dispatch(reviews, b, 'worker-b');
  switchTeam(null);
  reviews.teamChanged();
  assert.deepEqual(store.getSection().map(({ sessionId }) => sessionId), ['lead-a', 'lead-b']);

  second.settle(second.result);
  reviews.status({ agent: b, status: 'idle' });
  assert.deepEqual(wakesB.map(workerIds), [['worker-b']]);
  assert.deepEqual(wakesA, []);
  assert.deepEqual(store.getSection().map(({ sessionId }) => sessionId), ['lead-a']);
  first.settle(first.result);
  reviews.status({ agent: a, status: 'idle' });
  assert.deepEqual(wakesA.map(workerIds), [['worker-a']]);
  assert.deepEqual(store.getSection(), []);
});

test('followup throws, rejects, and refuses before accepting the same batch on an idle retry', async () => {
  const { store } = fixture();
  const errors = [];
  const reviews = createWorkerReviews({ store, onError: (error) => errors.push(error.message) });
  const calls = [];
  const attempt = Promise.withResolvers();
  const agent = lead('lead', (message) => {
    calls.push(message);
    if (calls.length === 1) throw new Error('throw');
    if (calls.length === 2) return attempt.promise;
    if (calls.length === 3) return { ok: false, error: 'refusal' };
  });
  const { settle, result } = dispatch(reviews, agent, 'worker');
  const saved = store.getSection();
  settle(result);
  assert.deepEqual(store.getSection(), saved);
  const idle = () => reviews.status({ agent, status: 'idle' });
  idle();
  idle();
  assert.equal(calls.length, 2);
  attempt.reject(new Error('rejection'));
  await setImmediate();
  assert.deepEqual(store.getSection(), saved);
  agent.inbox.nextTurn.push({ id: 'manual' });
  idle();
  assert.equal(calls.length, 2);
  agent.inbox.nextTurn.pop();
  idle();
  assert.deepEqual(store.getSection(), saved);
  idle();
  idle();
  assert.deepEqual(errors, ['throw', 'rejection', 'refusal']);
  assert.equal(calls.length, 4);
  assert.ok(calls.every((message) => message.id === saved[0].id));
  assert.deepEqual(store.getSection(), []);
});

test('restart recovers the original session and model with queued settlement and honors a logged handoff', async () => {
  const { store, workers, switchTeam } = fixture();
  const reviews = createWorkerReviews({ store });
  const original = lead('lead', () => { throw new Error('temporarily unavailable'); });
  const { settle, result } = dispatch(reviews, original, 'worker', 'queued');
  workers.set(result.id, result);
  settle(result);
  const [row] = store.getSection();
  const saved = { ...row, team: 'team-a' }; // Batch from before reviews were isolated by session.
  store.setSection('workerReviewBatches', [saved]);
  switchTeam('team-b');
  reviews.teamChanged();
  reviews.dispose();

  const resumed = Promise.withResolvers();
  const recoveries = [];
  const restored = createWorkerReviews({ store, workers: { whenSettled(id, options) {
    recoveries.push([id, options]);
    return resumed.promise;
  } } });
  const sendWrong = () => assert.fail('woke the wrong lead or model');
  restored.created({ agent: lead('different', sendWrong) });
  restored.created({ agent: lead('lead', sendWrong, 'different-model') });
  const delivered = [];
  const stale = lead('lead', sendWrong);
  restored.created({ agent: stale });
  const owner = lead('lead', (message) => {
    delivered.push(message);
    owner.events.push({ type: 'agent/inbox/spliced', data: { inserted: [message] } });
    throw new Error('raised after logging the handoff');
  });
  restored.created({ agent: owner });
  restored.created({ agent: owner });
  resumed.resolve(result);
  await setImmediate();

  assert.deepEqual(recoveries, [['worker', { includeQueued: true }], ['worker', { includeQueued: true }]]);
  assert.deepEqual(delivered.map(workerIds), [['worker']]);
  assert.equal(delivered[0].id, saved.id);
  assert.deepEqual(store.getSection(), [saved]);
  restored.dispose();
  const afterDelivery = createWorkerReviews({ store });
  owner.followup = sendWrong;
  afterDelivery.created({ agent: owner });
  await setImmediate();
  assert.deepEqual(store.getSection(), []);
});

test('a reopened actor waits for the old actor’s in-flight handoff before retrying', async () => {
  const { store, workers } = fixture();
  const reviews = createWorkerReviews({ store });
  const attempt = Promise.withResolvers();
  const old = lead('lead', () => attempt.promise);
  const { settle, result } = dispatch(reviews, old, 'worker');
  workers.set(result.id, result);
  settle(result);
  reviews.remove({ agent: old });
  const calls = [];
  const reopened = lead('lead', (message) => calls.push(message));
  reviews.created({ agent: reopened });
  await setImmediate();
  assert.deepEqual(calls, []);

  const [saved] = store.getSection();
  attempt.resolve(false);
  await setImmediate();
  reviews.status({ agent: old, status: 'idle' });
  assert.deepEqual(calls.map(({ id }) => id), [saved.id]);
  assert.deepEqual(calls.map(workerIds), [['worker']]);
  assert.deepEqual(store.getSection(), []);
});
