import test from 'node:test';
import assert from 'node:assert/strict';
import { createTokenSaver } from '../src/token-saver.js';

function fixture() {
  let section;
  const store = {
    getSection: () => structuredClone(section),
    setSection(name, value) {
      assert.equal(name, 'tokenSaver');
      section = structuredClone(value);
    },
  };
  return { store, open: () => createTokenSaver({ store, now: () => 123 }) };
}

test('Token Saver stores defaults and session overrides separately', () => {
  const f = fixture();
  const saver = f.open();
  assert.equal(saver.defaults(), null);
  assert.deepEqual(saver.get('new'), { packs: [], level: 'full' });
  assert.equal(saver.context('muted', { turn: 1 }), '');
  saver.setDefaults({ packs: ['quiet-tools', 'caveman', 'quiet-tools'], level: 'lite' });
  assert.deepEqual(saver.get('new'), { packs: ['caveman', 'quiet-tools'], level: 'lite' });
  assert.deepEqual(saver.get('muted'), { packs: [], level: 'full' });
  assert.deepEqual(saver.update('new', { packs: [] }), { packs: [], level: 'lite' });
  assert.equal(saver.context('new', { turn: 1 }), '');
  saver.setDefaults({ packs: ['lean-code'], level: 'ultra' });
  const reopened = f.open();
  assert.deepEqual(reopened.get('new'), { packs: [], level: 'lite' });
  assert.deepEqual(reopened.get('another'), { packs: ['lean-code'], level: 'ultra' });
  assert.throws(() => saver.update('new', { packs: ['unknown'] }), { code: 'AGENT_HUB_INVALID' });
  assert.throws(() => saver.update('new', { level: 'unknown' }), { code: 'AGENT_HUB_INVALID' });
  assert.throws(() => saver.update('new', { text: 'arbitrary' }), { code: 'AGENT_HUB_INVALID' });
  assert.equal(saver.setDefaults(null), null);
});

test('guidance repeats every eight admitted messages and retries preserve output and cadence over reopen', () => {
  const f = fixture();
  const saver = f.open();
  saver.update('one', { packs: ['caveman', 'quiet-tools'], level: 'full' });
  const admit = (id, service = saver, routeKey = 'agent-hub:pi') =>
    service.context('one', { messageId: 'message-' + id, routeKey });
  const first = admit(1);
  assert.match(first, /Caveman/);
  assert.match(first, /Limit tool output/);
  assert.match(first, /irreversible actions/);
  for (let i = 2; i <= 8; i++) {
    assert.equal(admit(i), '');
    assert.equal(admit(i), '');
  }
  const reopened = f.open();
  assert.equal(admit(1, reopened), first);
  assert.equal(admit(9, reopened), first);
  assert.equal(admit(10, reopened), '');
  assert.equal(admit(10, reopened, 'agent-hub:codex'), first);
  assert.equal(admit(11, reopened, 'agent-hub:codex'), '');
  reopened.update('one', { packs: [] });
  assert.match(admit(12, reopened, 'agent-hub:codex'), /off\. Answer in your normal style/);
  assert.equal(admit(13, reopened, 'agent-hub:codex'), '');
  assert.equal(admit(1, reopened), first);
  assert.equal(f.store.getSection().sessions.one.changedAt, 123);
});

test('changing verbosity can be sent immediately without changing a replayed admission', () => {
  const saver = fixture().open();
  saver.update('one', { packs: ['caveman'] });
  assert.equal(saver.measurementSince('one'), null);
  const original = saver.context('one', { turn: 1 });
  assert.equal(saver.measurementSince('one'), 123);
  saver.update('one', { level: 'ultra' });
  assert.equal(saver.measurementSince('one'), null);
  assert.equal(saver.context('one', { turn: 1 }), original);
  assert.match(saver.context('one', { turn: 2 }), /telegraphic style/);
  assert.equal(saver.measurementSince('one'), 123);
  assert.equal(saver.context('one', {}), '');
});

test('RTK guidance follows tool availability without dropping the saved preference', () => {
  const saver = fixture().open();
  saver.update('one', { packs: ['rtk'] });
  assert.equal(saver.context('one', { turn: 1 }), '');
  assert.match(saver.context('one', { turn: 2, rtkAvailable: true }), /rtk git status/);
  assert.equal(saver.context('one', { turn: 3, rtkAvailable: true }), '');
  assert.match(saver.context('one', { turn: 4 }), /off/);
  assert.deepEqual(saver.get('one').packs, ['rtk']);
  assert.match(saver.context('one', { turn: 5, rtkAvailable: true }), /rtk git status/);
});
