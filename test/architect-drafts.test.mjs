import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createArchitectDrafts } from '../src/architect-drafts.js';
import { MAX_IMAGE_BYTES } from '../src/images.js';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
const image = { mediaType: 'image/png', name: 'reference.png', data: png };
const start = { goal: ' See the reference. ', model: 'example-model', images: [image] };

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-architect-drafts-'));
  const stores = [];
  t.after(() => {
    for (const store of stores) store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return () => {
    const store = createArchitectDrafts({ directory, now: () => 100 });
    stores.push(store);
    return store;
  };
}

test('queued architect images survive closing the store and a claim clears image data atomically', t => {
  const open = fixture(t);
  const first = open();
  const draft = first.stage(start);
  const { id } = draft;
  assert.deepEqual(draft, { id, goal: 'See the reference.', createdAt: 100, status: 'pending' });
  assert.deepEqual(first.list(), [draft]);
  first.close();

  const second = open();
  const payload = second.read(id);
  assert.deepEqual(payload.input, { ...start, goal: draft.goal });
  second.claim(id);
  assert.deepEqual(second.read(id), { ...draft, status: 'dispatching', input: null });
  assert.throws(() => second.claim(id), { code: 'AGENT_HUB_CONFLICT' });
  assert.throws(() => second.remove(id), { code: 'AGENT_HUB_CONFLICT' });
  second.close();

  const third = open();
  assert.deepEqual(third.list(), [{ ...draft, status: 'uncertain' }]);
  assert.deepEqual(third.read(id), { ...draft, status: 'uncertain', input: null });
  assert.throws(() => third.claim(id), { code: 'AGENT_HUB_CONFLICT' });
  assert.equal(third.remove(id), true);
  assert.deepEqual(third.list(), []);
  assert.equal(third.read(id), null);
  assert.equal(third.remove(id), false);
});

test('staged request is a snapshot and count and image limits are enforced before insertion', t => {
  const store = fixture(t)();
  const oversized = Buffer.alloc(MAX_IMAGE_BYTES + 1).toString('base64');
  assert.throws(() => store.stage({ ...start, images: Array(5).fill(image) }), { code: 'AGENT_HUB_INVALID' });
  assert.throws(() => store.stage({ ...start, images: [{ ...image, data: '////!' }] }), { code: 'AGENT_HUB_INVALID' });
  assert.throws(() => store.stage({ ...start, images: [{ ...image, data: oversized }] }), { code: 'AGENT_HUB_INVALID' });
  assert.throws(() => store.stage({ ...start, images: [{ ...image, mediaType: 'toString' }] }), { code: 'AGENT_HUB_INVALID' });
  const maximum = { ...image, data: Buffer.alloc(MAX_IMAGE_BYTES).toString('base64') };
  assert.throws(() => store.stage({ ...start, images: Array(3).fill(maximum) }), { code: 'AGENT_HUB_INVALID' });
  assert.deepEqual(store.list(), []);

  const input = structuredClone(start);
  const draft = store.stage(input);
  input.images[0].data = 'mutated';
  assert.equal(store.read(draft.id).input.images[0].data, png);
  for (let i = 0; i < 11; i++) store.stage(start);
  assert.throws(() => store.stage(start), { code: 'AGENT_HUB_CONFLICT' });
  assert.equal(store.list().length, 12);
  store.remove(draft.id);
  assert.equal(store.stage(start).status, 'pending');
});

test('independent store handles cannot both claim the same architect draft', t => {
  const open = fixture(t);
  const left = open(), right = open();
  const { id } = left.stage(start);
  assert.deepEqual(right.read(id).input.images, [image]);
  left.claim(id);
  assert.throws(() => right.claim(id), { code: 'AGENT_HUB_CONFLICT' });
  assert.equal(right.read(id).input, null);
});

test('a known completion removes the active draft, while an uncertain dispatch can only be dismissed', t => {
  const store = fixture(t)();
  const known = store.stage(start).id;
  assert.throws(() => store.finish(known), { code: 'AGENT_HUB_CONFLICT' });
  store.claim(known);
  assert.equal(store.finish(known), true);
  assert.equal(store.read(known), null);

  const uncertain = store.stage(start).id;
  store.claim(uncertain);
  store.markUncertain(uncertain);
  assert.equal(store.read(uncertain).status, 'uncertain');
  assert.throws(() => store.claim(uncertain), { code: 'AGENT_HUB_CONFLICT' });
  assert.equal(store.remove(uncertain), true);
});
