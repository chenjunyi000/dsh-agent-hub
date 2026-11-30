import test from 'node:test';
import assert from 'node:assert/strict';
import { createCoordination } from '../src/coordination.js';

/** Map-backed fake store: deep clones in and out, no disk. */
function makeStore(initial = {}, { workers = ['worker-aaaaaaaa'] } = {}) {
  const sections = new Map(Object.entries(structuredClone(initial)));
  const updateCalls = [];
  const known = new Map(workers.map((row) => {
    const worker = typeof row === 'string' ? { id: row, status: 'idle' } : { ...row };
    return [worker.id, worker];
  }));
  return {
    sections,
    updateCalls,
    getSection(name) {
      return sections.has(name) ? structuredClone(sections.get(name)) : undefined;
    },
    setSection(name, value) {
      sections.set(name, structuredClone(value));
      return structuredClone(value);
    },
    listWorkers(limit = 60) {
      return [...known.values()].slice(-limit).reverse().map((worker) => structuredClone(worker));
    },
    getWorker(id) {
      return known.has(id) ? structuredClone(known.get(id)) : null;
    },
    updateWorker(id, patch) {
      updateCalls.push({ id, patch: structuredClone(patch) });
      if (!known.has(id)) return null;
      const next = { ...known.get(id), ...structuredClone(patch) };
      known.set(id, next);
      return structuredClone(next);
    },
  };
}

/** A store without the generic section methods (old store.js shape). */
function makeBareStore() {
  return { updateWorker: () => ({ id: 'worker-aaaaaaaa' }) };
}

function makeClock(start = 1_700_000_000_000) {
  let value = start;
  return {
    now: () => value,
    set(next) {
      value = next;
      return value;
    },
    advance(ms = 1_000) {
      value += ms;
      return value;
    },
  };
}

test('urgent keyed notices persist before delivery, deduplicate across reloads, and rate limit per recipient', () => {
  const store = makeStore();
  const clock = makeClock();
  const coord = createCoordination({ store, now: clock.now });
  const worker = 'worker-aaaaaaaa';
  const other = 'worker-bbbbbbbb';
  const scope = 'session:lead';
  const receipts = [];
  const deliver = (message, preview, acknowledge) => {
    assert.ok(store.getSection('teamMessages').some(({ id }) => id === message.id));
    receipts.push({ preview, acknowledge });
    return message.to === worker;
  };
  const request = { from: 'architect', to: 'all', key: 'review', text: 'Stop edits until the check completes', urgent: true };
  const first = coord.sendTracked(request, { scope, recipients: [worker, other], deliver });
  assert.deepEqual(first.delivery, { [worker]: 'sent', [other]: 'mailbox' });
  assert.equal(coord.digest(worker).unread, 1);
  receipts[0].acknowledge();
  assert.equal(coord.digest(worker).unread, 0);
  assert.equal(coord.digest(other).unread, 1);
  const throttled = coord.sendTracked({ ...request, key: 'again', to: worker }, { scope, deliver });
  assert.deepEqual(throttled.delivery, { [worker]: 'mailbox' });
  assert.equal(receipts.length, 2);
  assert.match(coord.unreadBrief(worker, scope), /1 unread/);
  assert.equal(coord.unreadBrief(worker, 'session:foreign'), '');
  const reopened = createCoordination({ store, now: clock.now });
  assert.deepEqual(reopened.sendTracked(request, { scope, recipients: [], deliver }).messageIds, first.messageIds);
  assert.equal(receipts.length, 2);
  assert.throws(() => reopened.sendTracked({ ...request, text: 'changed' }, { scope, deliver }), /different arguments/);
  clock.advance(60_000);
  const cut = coord.sendTracked({ ...request, to: worker, text: '中'.repeat(2000), key: 'large' }, { scope, deliver });
  assert.equal(cut.delivery[worker], 'sent');
  assert.equal(receipts.at(-1).acknowledge, undefined);
  assert.doesNotMatch(receipts.at(-1).preview, /�/);
  assert.match(receipts.at(-1).preview, /mailbox for the rest/);
});

test('notes: set, get, list and delete round-trip through the store', () => {
  const store = makeStore();
  const clock = makeClock();
  const coord = createCoordination({ store, now: clock.now });

  const note = coord.setNote('build', 'Windows first');
  assert.deepEqual(note, { scope: 'global', key: 'build', value: 'Windows first', updatedAt: clock.now(), rev: 1 });
  assert.deepEqual(coord.getNote('build'), note);
  assert.deepEqual(store.getSection('teamNotes'), [note]);

  clock.advance();
  const second = coord.setNote('tests', 'node --test only');
  assert.equal(coord.listNotes().length, 2);
  assert.deepEqual(coord.listNotes().map((entry) => entry.key), ['build', 'tests']);
  assert.equal(second.updatedAt, clock.now());
  assert.equal(second.rev, 2);

  assert.equal(coord.deleteNote('build'), true);
  assert.equal(coord.deleteNote('build'), false);
  assert.equal(coord.getNote('build'), null);
  assert.deepEqual(coord.listNotes().map((entry) => entry.key), ['tests']);
});

test('notes: an empty or whitespace value deletes and returns null', () => {
  const store = makeStore();
  const coord = createCoordination({ store, now: makeClock().now });

  coord.setNote('deploy', 'ask first');
  assert.equal(coord.setNote('deploy', '   '), null);
  assert.equal(coord.getNote('deploy'), null);
  assert.equal(coord.setNote('deploy', ''), null);
  assert.deepEqual(store.getSection('teamNotes'), []);
});

test('notes: key and value limits are enforced', () => {
  const coord = createCoordination({ store: makeStore(), now: makeClock().now });

  assert.throws(() => coord.setNote('', 'x'), /note key/);
  assert.throws(() => coord.setNote('   ', 'x'), /note key/);
  assert.throws(() => coord.setNote('k'.repeat(81), 'x'), /at most 80/);
  assert.throws(() => coord.setNote('ok', 'v'.repeat(8_001)), /at most 8000/);
  assert.equal(coord.setNote('k'.repeat(80), 'v'.repeat(8_000)).key.length, 80);
  assert.equal(coord.getNote('k'.repeat(80)).value.length, 8_000);
});

test('notes: the section is capped at 100 entries, oldest update evicted', () => {
  const store = makeStore();
  const clock = makeClock();
  const coord = createCoordination({ store, now: clock.now });

  for (let index = 0; index < 105; index += 1) {
    coord.setNote(`key-${index}`, `value ${index}`);
    clock.advance(10);
  }

  const notes = store.getSection('teamNotes');
  assert.equal(notes.length, 100);
  assert.equal(notes.some((note) => note.key === 'key-0'), false);
  assert.equal(coord.getNote('key-4'), null);
  assert.equal(coord.getNote('key-5').value, 'value 5');
  assert.equal(coord.listNotes().length, 100);
  assert.equal(coord.listNotes().some((note) => note.key === 'key-104'), true);
});

test('notes: scopes are isolated and legacy rows read as global', () => {
  const store = makeStore({
    teamNotes: [
      { key: 'legacy', value: 'from before scopes', updatedAt: 1 },
      { scope: 'team:alpha', key: 'plan', value: 'alpha plan', updatedAt: 2 },
      { scope: 'team:beta', key: 'plan', value: 'beta plan', updatedAt: 3 },
    ],
  });
  const clock = makeClock(10);
  const coord = createCoordination({ store, now: clock.now });

  assert.deepEqual(coord.getNote('legacy'), { scope: 'global', key: 'legacy', value: 'from before scopes', updatedAt: 1, rev: 0 });
  assert.deepEqual(coord.listNotes().map((note) => [note.scope, note.key]), [['global', 'legacy']]);
  assert.deepEqual(coord.listNotes('team:alpha').map((note) => [note.scope, note.key, note.value]),
    [['team:alpha', 'plan', 'alpha plan']]);
  assert.deepEqual(coord.listNotes('team:beta').map((note) => note.value), ['beta plan']);
  assert.equal(coord.getNote('team:alpha', 'plan').value, 'alpha plan');
  assert.equal(coord.getNote('team:beta', 'plan').value, 'beta plan');
  assert.equal(coord.getNote('plan'), null);

  clock.advance();
  const alpha = coord.setNote('team:alpha', 'plan', 'alpha v2');
  assert.deepEqual(alpha, { scope: 'team:alpha', key: 'plan', value: 'alpha v2', updatedAt: clock.now(), rev: 1 });
  assert.equal(coord.getNote('team:beta', 'plan').value, 'beta plan', 'the same key in another scope is untouched');
  assert.equal(store.getSection('teamNotes').filter((note) => note.key === 'plan').length, 2);

  // The legacy 2-arg form still writes the global scope.
  const global = coord.setNote('legacy', 'updated globally');
  assert.deepEqual(global, { scope: 'global', key: 'legacy', value: 'updated globally', updatedAt: clock.now(), rev: 1 });
  assert.equal(coord.getNote('legacy').value, 'updated globally');
  assert.equal(coord.getNote('team:alpha', 'legacy'), null);

  assert.equal(coord.deleteNote('team:alpha', 'plan'), true);
  assert.equal(coord.deleteNote('team:alpha', 'plan'), false);
  assert.equal(coord.getNote('team:beta', 'plan').value, 'beta plan', 'deleting one scope leaves the other');
  assert.equal(coord.getNote('plan'), null);
});

test('notes: an optional author is recorded and scopes are validated', () => {
  const coord = createCoordination({ store: makeStore(), now: makeClock().now });

  assert.equal(coord.setNote('team:alpha', 'decision', 'ship it', 'lead').author, 'lead');
  assert.equal(coord.getNote('team:alpha', 'decision').author, 'lead');
  assert.equal(Object.hasOwn(coord.setNote('team:alpha', 'plain', 'x'), 'author'), false);
  assert.throws(() => coord.setNote(42, 'key', 'value'), /scope must be a string/);
  assert.throws(() => coord.setNote('s'.repeat(513), 'key', 'value'), /at most 512/);
});

test('a store without section methods is tolerated: empty lists, writes rejected', () => {
  const coord = createCoordination({ store: makeBareStore(), now: makeClock().now });

  assert.deepEqual(coord.listNotes(), []);
  assert.deepEqual(coord.listMessages(), []);
  assert.deepEqual(coord.readMailbox({ agent: 'worker-aaaaaaaa' }), {
    messages: [], nextCursor: 0, cursor: 0, nextOffset: null, offsetId: null, hasMore: false, unread: 0,
  });
  assert.throws(() => coord.setNote('note', 'value'), /setSection/);
});

test('messages: send stores a normalized record addressed to a worker', () => {
  const store = makeStore();
  const clock = makeClock();
  const coord = createCoordination({ store, now: clock.now });

  const message = coord.send({ from: 'architect', to: 'worker-aaaaaaaa', text: 'start with tests' });
  assert.match(message.id, /^msg-[0-9a-f]{8}$/);
  assert.equal(message.from, 'architect');
  assert.equal(message.to, 'worker-aaaaaaaa');
  assert.equal(message.text, 'start with tests');
  assert.equal(message.at, clock.now());
  assert.deepEqual(message.readBy, []);
  assert.equal(message.replyTo, null);

  // Returned values are clones and the store holds exactly one record.
  message.readBy.push('tampered');
  assert.deepEqual(store.getSection('teamMessages')[0].readBy, []);
  assert.equal(store.getSection('teamMessages').length, 1);

  const reply = coord.send({ from: 'worker-aaaaaaaa', to: 'architect', text: 'done', replyTo: message.id });
  assert.equal(reply.replyTo, message.id);
  assert.equal(coord.listMessages()[0].id, reply.id);
});

test('messages: every documented address is accepted', () => {
  const coord = createCoordination({ store: makeStore(), now: makeClock().now });

  for (const to of ['architect', 'user', 'worker-abc', 'worker-b23312c0-9b2f-4982-992d', 'b23312c0-9b2f-4982-992d-bf3ad694c152']) {
    assert.equal(coord.send({ from: 'architect', to, text: 'hi' }).to, to);
  }
  // `all` fans out per active recipient; each copy names its real address.
  const broadcast = coord.send({ from: 'architect', to: 'all', text: 'hello' });
  assert.notEqual(broadcast.to, 'all');
  const copies = coord.listMessages({ limit: 200 }).filter((message) => message.text === 'hello');
  assert.deepEqual(copies.map(({ id }) => id), [broadcast.id]);
});

test('messages: validation rejects bad from/to/text/replyTo', () => {
  const coord = createCoordination({ store: makeStore(), now: makeClock().now });

  assert.throws(() => coord.send({ from: '', to: 'user', text: 'x' }), /from/);
  assert.throws(() => coord.send({ from: 'a'.repeat(81), to: 'user', text: 'x' }), /at most 80/);
  assert.throws(() => coord.send({ from: 'architect', to: '', text: 'x' }), /to/);
  assert.throws(() => coord.send({ from: 'architect', to: 'nobody', text: 'x' }), /to must be/);
  assert.throws(() => coord.send({ from: 'architect', to: 'worker-', text: 'x' }), /to/);
  assert.throws(() => coord.send({ from: 'architect', to: 'user', text: '   ' }), /message text/);
  assert.throws(() => coord.send({ from: 'architect', to: 'user', text: 'x'.repeat(1024 * 1024 + 1) }), /at most 1048576/);
  assert.throws(() => coord.send({ from: 'architect', to: 'user', text: 'x', replyTo: 'r'.repeat(81) }), /replyTo/);
  assert.equal(coord.listMessages().length, 0);
});

test('messages: listMessages filters by recipient, newest first, honours limit', () => {
  const store = makeStore();
  const clock = makeClock();
  const coord = createCoordination({ store, now: clock.now });

  coord.send({ from: 'architect', to: 'worker-aaaaaaaa', text: 'one' });
  clock.advance();
  coord.send({ from: 'architect', to: 'user', text: 'two' });
  clock.advance();
  coord.send({ from: 'architect', to: 'worker-aaaaaaaa', text: 'three' });

  assert.deepEqual(coord.listMessages().map((message) => message.text), ['three', 'two', 'one']);
  assert.deepEqual(coord.listMessages({ to: 'worker-aaaaaaaa' }).map((message) => message.text), ['three', 'one']);
  assert.deepEqual(coord.listMessages({ to: 'all' }), []);
  assert.deepEqual(coord.listMessages({ to: 'worker-aaaaaaaa', limit: 1 }).map((message) => message.text), ['three']);
  assert.equal(coord.listMessages({ limit: 'oops' }).length, 3);
});

test('mailbox: delivers direct and broadcast messages, marks readBy, reports unread', () => {
  const store = makeStore();
  const clock = makeClock();
  const coord = createCoordination({ store, now: clock.now });
  const worker = 'worker-aaaaaaaa';

  const direct = coord.send({ from: 'architect', to: worker, text: 'task a' });
  clock.advance();
  const broadcast = coord.send({ from: 'architect', to: 'all', text: 'standup' });
  clock.advance();
  coord.send({ from: 'architect', to: 'user', text: 'not for you' });

  assert.equal(direct.seq, 1);
  assert.equal(broadcast.seq, 2);

  assert.deepEqual(coord.digest(worker).latest.id, broadcast.id);
  assert.equal(coord.digest(worker).unread, 2, 'the broadcast copy counts once');

  const first = coord.readMailbox({ agent: worker });
  assert.deepEqual(first.messages.map((message) => message.id), [broadcast.id, direct.id]);
  assert.equal(first.cursor, broadcast.seq);
  assert.equal(first.nextCursor, broadcast.seq);
  assert.equal(first.unread, 0);
  assert.deepEqual(first.messages.find((message) => message.id === broadcast.id).readBy, [worker]);

  const stored = store.getSection('teamMessages');
  assert.deepEqual(stored.find((message) => message.id === direct.id).readBy, [worker]);
  assert.deepEqual(stored.find((message) => message.id === broadcast.id).readBy, [worker]);
  assert.equal(stored.some((message) => message.text === 'standup' && message.to === 'user'), false,
    'the fan-out only reaches the team, not the user mailbox');

  // Nothing new after the cursor.
  assert.deepEqual(coord.readMailbox({ agent: worker, cursor: first.cursor }), {
    messages: [],
    nextCursor: first.cursor,
    cursor: first.cursor,
    nextOffset: null,
    offsetId: null,
    hasMore: false,
    unread: 0,
  });

  // readBy is idempotent.
  coord.readMailbox({ agent: worker });
  const again = store.getSection('teamMessages').find((message) => message.id === direct.id);
  assert.deepEqual(again.readBy, [worker]);
});

test('mailbox: cursor paging never skips older messages and keeps unread honest', () => {
  const store = makeStore();
  const clock = makeClock();
  const coord = createCoordination({ store, now: clock.now });
  const worker = 'worker-aaaaaaaa';

  const sent = [];
  for (const text of ['m1', 'm2', 'm3']) {
    sent.push(coord.send({ from: 'architect', to: worker, text }));
    clock.advance();
  }

  const page1 = coord.readMailbox({ agent: worker, limit: 2 });
  assert.deepEqual(page1.messages.map((message) => message.text), ['m2', 'm1']);
  assert.equal(page1.cursor, sent[1].seq);
  assert.equal(page1.unread, 1);

  const page2 = coord.readMailbox({ agent: worker, cursor: page1.cursor, limit: 2 });
  assert.deepEqual(page2.messages.map((message) => message.text), ['m3']);
  assert.equal(page2.cursor, sent[2].seq);
  assert.equal(page2.unread, 0);

  const rested = coord.readMailbox({ agent: worker, cursor: page2.cursor });
  assert.deepEqual(rested.messages, []);
  assert.equal(rested.cursor, sent[2].seq);
});

test('mailbox: messages sent in the same millisecond get distinct seq values and page without loss', () => {
  const store = makeStore();
  const clock = makeClock(1_700_000_000_000);
  const coord = createCoordination({ store, now: clock.now });
  const worker = 'worker-aaaaaaaa';

  const sent = ['m1', 'm2', 'm3'].map((text) => coord.send({ from: 'architect', to: worker, text }));
  assert.deepEqual(sent.map((message) => message.seq), [1, 2, 3]);
  assert.deepEqual(sent.map((message) => message.at), [clock.now(), clock.now(), clock.now()]);

  const page1 = coord.readMailbox({ agent: worker, limit: 2 });
  assert.deepEqual(page1.messages.map((message) => message.text), ['m2', 'm1']);
  assert.equal(page1.cursor, 2);
  assert.equal(page1.unread, 1);

  const page2 = coord.readMailbox({ agent: worker, cursor: page1.cursor, limit: 2 });
  assert.deepEqual(page2.messages.map((message) => message.text), ['m3']);
  assert.equal(page2.cursor, 3);
  assert.equal(page2.unread, 0);

  const rested = coord.readMailbox({ agent: worker, cursor: page2.cursor });
  assert.deepEqual(rested.messages, []);
  assert.equal(rested.cursor, 3);
});

test('mailbox: legacy rows without seq are numbered in array order without reordering id/at', () => {
  const store = makeStore({
    teamMessages: [
      { id: 'msg-old-1', from: 'architect', to: 'worker-aaaaaaaa', text: 'old one', at: 1_000, readBy: [] },
      { id: 'msg-old-2', from: 'architect', to: 'worker-aaaaaaaa', text: 'old two', at: 2_000, readBy: [] },
      { id: 'msg-old-3', from: 'architect', to: 'all', text: 'old three', at: 2_000, readBy: [] },
    ],
  });
  const coord = createCoordination({ store, now: makeClock(3_000).now });

  const listed = coord.listMessages({ to: 'worker-aaaaaaaa' });
  assert.deepEqual(listed.map(({ id, seq }) => [id, seq]), [['msg-old-2', 2], ['msg-old-1', 1]]);
  const beforeRead = store.getSection('teamMessages');
  assert.deepEqual(beforeRead.map(({ id }) => id), ['msg-old-1', 'msg-old-2', 'msg-old-3']);
  assert.deepEqual(beforeRead.map(({ at }) => at), [1_000, 2_000, 2_000]);

  const box = coord.readMailbox({ agent: 'worker-aaaaaaaa' });
  assert.deepEqual(box.messages.map(({ id, seq }) => [id, seq]), [['msg-old-3', 3], ['msg-old-2', 2], ['msg-old-1', 1]]);
  assert.equal(box.cursor, 3);

  const stored = store.getSection('teamMessages');
  assert.deepEqual(stored.map(({ id, seq, at }) => [id, seq, at]), [
    ['msg-old-1', 1, 1_000],
    ['msg-old-2', 2, 2_000],
    ['msg-old-3', 3, 2_000],
  ]);

  const next = coord.send({ from: 'architect', to: 'worker-aaaaaaaa', text: 'new' });
  assert.equal(next.seq, 4);
  assert.deepEqual(store.getSection('teamMessages').map(({ seq }) => seq), [1, 2, 3, 4]);
});

test('mailbox: a legacy millisecond cursor filters by at and returns a seq watermark', () => {
  const store = makeStore();
  const clock = makeClock(1_700_000_000_000);
  const coord = createCoordination({ store, now: clock.now });
  const worker = 'worker-aaaaaaaa';

  const first = coord.send({ from: 'architect', to: worker, text: 'first' });
  clock.advance(1);
  const second = coord.send({ from: 'architect', to: worker, text: 'second' });
  clock.advance(1);
  const third = coord.send({ from: 'architect', to: worker, text: 'third' });

  const legacy = coord.readMailbox({ agent: worker, cursor: first.at });
  assert.deepEqual(legacy.messages.map(({ text }) => text), ['third', 'second']);
  assert.equal(legacy.cursor, third.seq);

  const next = coord.readMailbox({ agent: worker, cursor: legacy.cursor });
  assert.deepEqual(next.messages, []);
  assert.equal(next.cursor, third.seq);

  // A legacy cursor that yields nothing is echoed unchanged, so an old client
  // cannot be rewound to the start of the mailbox.
  const quiet = coord.readMailbox({ agent: worker, cursor: third.at });
  assert.deepEqual(quiet.messages, []);
  assert.equal(quiet.cursor, third.at);
});

test('mailbox: a legacy timestamp over same-ms rows pages forward through every seq', () => {
  const store = makeStore();
  const clock = makeClock(1_700_000_000_000);
  const coord = createCoordination({ store, now: clock.now });
  const worker = 'worker-aaaaaaaa';

  const sent = ['a', 'b', 'c'].map((text) => coord.send({ from: 'architect', to: worker, text }));
  assert.deepEqual(sent.map(({ seq }) => seq), [1, 2, 3]);
  const legacyCursor = sent[0].at - 1;

  const first = coord.readMailbox({ agent: worker, cursor: legacyCursor, limit: 1 });
  assert.deepEqual(first.messages.map(({ text }) => text), ['a']);
  assert.equal(first.cursor, 1);

  // The response switched us to a seq cursor, so the other same-ms rows follow.
  const second = coord.readMailbox({ agent: worker, cursor: first.cursor, limit: 1 });
  assert.deepEqual(second.messages.map(({ text }) => text), ['b']);
  assert.equal(second.cursor, 2);

  const third = coord.readMailbox({ agent: worker, cursor: second.cursor, limit: 1 });
  assert.deepEqual(third.messages.map(({ text }) => text), ['c']);
  assert.equal(third.cursor, 3);
});

test('mailbox: afterSeq is an explicit seq cursor alias', () => {
  const coord = createCoordination({ store: makeStore(), now: makeClock(1_700_000_000_000).now });
  const worker = 'worker-aaaaaaaa';

  ['one', 'two', 'three'].forEach((text) => coord.send({ from: 'architect', to: worker, text }));

  const box = coord.readMailbox({ agent: worker, afterSeq: 1 });
  assert.deepEqual(box.messages.map(({ text }) => text), ['three', 'two']);
  assert.equal(box.cursor, 3);
  assert.deepEqual(coord.readMailbox({ agent: worker, afterSeq: box.cursor }).messages, []);
});

test('mailbox: broadcasts are counted for each recipient and read once', () => {
  const store = makeStore({}, { workers: [
    { id: 'worker-aaaaaaaa', status: 'running', leadSessionId: 'lead-b' },
    { id: 'worker-bbbbbbbb', status: 'idle', leadSessionId: 'lead-b' },
  ] });
  const coord = createCoordination({ store, now: makeClock().now });

  const sent = coord.send({ from: 'architect', to: 'all', text: 'hello team' }, { scope: 'lead:lead-b' });
  assert.equal(coord.digest('worker-aaaaaaaa').unread, 1);
  assert.equal(coord.digest('worker-bbbbbbbb').unread, 1);
  assert.equal(coord.digest('user').unread, 0, 'a team fan-out does not spill into the user mailbox');
  const box = coord.readMailbox({ agent: 'worker-aaaaaaaa' });
  assert.equal(box.messages.length, 1);
  assert.equal(sent.messageIds.includes(box.messages[0].id), true);
  assert.deepEqual(box.messages[0].readBy, ['worker-aaaaaaaa']);
  assert.equal(box.unread, 0);
  assert.equal(coord.digest('worker-aaaaaaaa').latest.text, 'hello team');
  assert.equal(coord.digest('worker-aaaaaaaa').unread, 0);
  // Reading as one worker does not clear another worker's copy.
  assert.equal(coord.digest('worker-bbbbbbbb').unread, 1);
});

test('mailbox: a cursor beyond every message returns nothing', () => {
  const coord = createCoordination({ store: makeStore(), now: makeClock().now });

  coord.send({ from: 'architect', to: 'user', text: 'old' });
  const box = coord.readMailbox({ agent: 'user', cursor: 9_999_999_999_999 });
  assert.deepEqual(box.messages, []);
  assert.equal(box.cursor, 9_999_999_999_999);
});

test('mailbox and digest require an agent', () => {
  const coord = createCoordination({ store: makeStore(), now: makeClock().now });

  assert.throws(() => coord.readMailbox({}), /agent/);
  assert.throws(() => coord.readMailbox({ agent: '  ' }), /agent/);
  assert.throws(() => coord.digest(''), /agent/);
});

test('digest: empty mailbox has no latest', () => {
  const coord = createCoordination({ store: makeStore(), now: makeClock().now });

  assert.deepEqual(coord.digest('worker-aaaaaaaa'), { unread: 0, latest: null });
});

test('messages: the section is capped at 200 entries, oldest dropped', () => {
  const store = makeStore();
  const clock = makeClock();
  const coord = createCoordination({ store, now: clock.now });

  for (let index = 0; index < 205; index += 1) {
    coord.send({ from: 'architect', to: 'user', text: `m${index}` });
    clock.advance(10);
  }

  const stored = store.getSection('teamMessages');
  assert.equal(stored.length, 200);
  assert.equal(stored[0].text, 'm5');
  assert.equal(stored[stored.length - 1].text, 'm204');
  assert.equal(coord.listMessages({ to: 'user', limit: 200 })[0].text, 'm204');
});

test('checkpoint: stores summary/next/blocker on the worker with a timestamp', () => {
  const store = makeStore();
  const clock = makeClock();
  const coord = createCoordination({ store, now: clock.now });

  const record = coord.checkpoint('worker-aaaaaaaa', {
    summary: 'module done',
    next: 'run tests',
    blocker: 'none',
  });
  assert.deepEqual(record, { summary: 'module done', next: 'run tests', blocker: 'none', at: clock.now(), changed: true });
  assert.equal(store.updateCalls.length, 1);
  assert.equal(store.updateCalls[0].id, 'worker-aaaaaaaa');
  assert.deepEqual(store.updateCalls[0].patch, { checkpoint: {
    summary: 'module done', next: 'run tests', blocker: 'none', at: clock.now(),
  } });

  const bare = coord.checkpoint('worker-aaaaaaaa', { summary: 'only summary' });
  assert.deepEqual(bare, { summary: 'only summary', next: '', blocker: null, at: clock.now(), changed: false });
});

test('checkpoint: unknown worker and bad input throw', () => {
  const store = makeStore();
  const coord = createCoordination({ store, now: makeClock().now });

  assert.throws(() => coord.checkpoint('worker-missing', { summary: 'x' }), /unknown worker/);
  assert.throws(() => coord.checkpoint('', { summary: 'x' }), /workerId/);
  assert.throws(() => coord.checkpoint('worker-aaaaaaaa', {}), /summary/);
  assert.throws(() => coord.checkpoint('worker-aaaaaaaa', { summary: 'x'.repeat(4_001) }), /at most 4000/);
  assert.throws(() => coord.checkpoint('worker-aaaaaaaa', { summary: 'x', next: 'y'.repeat(2_001) }), /at most 2000/);
  assert.throws(() => coord.checkpoint('worker-aaaaaaaa', { summary: 'x', blocker: 'z'.repeat(1_001) }), /at most 1000/);
  assert.equal(coord.checkpoint('worker-aaaaaaaa', { summary: 'x', next: 'y'.repeat(2_000), blocker: 'b'.repeat(1_000) }).next.length, 2_000);
});

test('checkpoint: the same key and content is a no-op, changed content is refused', () => {
  const store = makeStore({}, { workers: ['worker-aaaaaaaa', 'worker-bbbbbbbb'] });
  const clock = makeClock();
  const coord = createCoordination({ store, now: clock.now });
  const request = { summary: 'step one', next: 'run tests', blocker: 'none', key: 'step-1' };

  const first = coord.checkpoint('worker-aaaaaaaa', request);
  assert.deepEqual(first, { summary: 'step one', next: 'run tests', blocker: 'none', at: clock.now(), key: 'step-1', changed: true });
  assert.equal(store.updateCalls.length, 1);

  clock.advance();
  assert.deepEqual(coord.checkpoint('worker-aaaaaaaa', request), { ...first, changed: false });
  assert.equal(store.updateCalls.length, 1, 'the duplicate does not rewrite the worker');

  // The ledger is per store, so rebuilding the coordinator still replays it.
  const reopened = createCoordination({ store, now: clock.now });
  assert.deepEqual(reopened.checkpoint('worker-aaaaaaaa', request), { ...first, changed: false });
  assert.equal(store.updateCalls.length, 1);

  clock.advance();
  assert.throws(() => coord.checkpoint('worker-aaaaaaaa', { ...request, summary: 'step two' }), /different content/);
  assert.equal(store.updateCalls.length, 1, 'the conflicting duplicate does not rewrite the worker');

  const next = coord.checkpoint('worker-aaaaaaaa', { ...request, summary: 'step two', key: 'step-2' });
  assert.equal(next.key, 'step-2');
  assert.equal(next.at, clock.now());
  assert.equal(store.updateCalls.length, 2, 'a new key is a new checkpoint');

  // Another worker may reuse the key; the ledger is per worker.
  assert.equal(coord.checkpoint('worker-bbbbbbbb', request).key, 'step-1');
  assert.equal(store.updateCalls.length, 3);
});

test('checkpoint: omitting the key keeps the old overwrite behaviour', () => {
  const store = makeStore();
  const clock = makeClock();
  const coord = createCoordination({ store, now: clock.now });

  const first = coord.checkpoint('worker-aaaaaaaa', { summary: 'one' });
  assert.equal(Object.hasOwn(first, 'key'), false);
  clock.advance();
  const second = coord.checkpoint('worker-aaaaaaaa', { summary: 'one' });
  assert.equal(second.at, clock.now());
  assert.notEqual(second.at, first.at);
  assert.equal(store.updateCalls.length, 2);
});

test('checkpoint: key must be a short dispatch-style id', () => {
  const coord = createCoordination({ store: makeStore(), now: makeClock().now });

  assert.throws(() => coord.checkpoint('worker-aaaaaaaa', { summary: 'x', key: '' }), /must not be empty/);
  assert.throws(() => coord.checkpoint('worker-aaaaaaaa', { summary: 'x', key: 'not a key' }), /letters, digits/);
  assert.throws(() => coord.checkpoint('worker-aaaaaaaa', { summary: 'x', key: 'k'.repeat(81) }), /at most 80/);
  assert.throws(() => coord.checkpoint('worker-aaaaaaaa', { summary: 'x', key: 5 }), /key must be a string/);
});

test('checkpoint: a new or changed blocker reports changed, clearing does not', () => {
  const store = makeStore();
  const coord = createCoordination({ store, now: makeClock().now });

  assert.equal(coord.checkpoint('worker-aaaaaaaa', { summary: 'one' }).changed, false);
  assert.equal(coord.checkpoint('worker-aaaaaaaa', { summary: 'two', blocker: 'api missing' }).changed, true);
  assert.equal(coord.checkpoint('worker-aaaaaaaa', { summary: 'three', blocker: 'api missing' }).changed, false);
  assert.equal(coord.checkpoint('worker-aaaaaaaa', { summary: 'four', blocker: 'api changed' }).changed, true);
  assert.equal(coord.checkpoint('worker-aaaaaaaa', { summary: 'five', blocker: '' }).changed, false);
  assert.equal(coord.checkpoint('worker-aaaaaaaa', { summary: 'six', blocker: null }).changed, false);
});

test('notes: revisions are monotonic per scope, authors are kept, objective is reserved', () => {
  const store = makeStore();
  const clock = makeClock();
  const coord = createCoordination({ store, now: clock.now });

  const first = coord.setNote('team:alpha', 'a', 'one', 'worker-aaaaaaaa');
  const second = coord.setNote('team:alpha', 'b', 'two', 'architect');
  assert.deepEqual([first.rev, second.rev], [1, 2]);
  assert.deepEqual([first.author, second.author], ['worker-aaaaaaaa', 'architect']);
  assert.equal(coord.setNote('team:beta', 'a', 'other', 'lead').rev, 1, 'rev is per scope');

  // Deleting the newest note must not let its revision be reused.
  coord.deleteNote('team:alpha', 'b');
  assert.equal(coord.setNote('team:alpha', 'c', 'three', 'lead').rev, 3);
  assert.equal(coord.setNote('team:alpha', 'a', 'updated', 'lead').rev, 4);

  const objective = coord.setNote('team:alpha', 'objective', 'the long goal');
  assert.equal(objective.rev, 5);
  assert.deepEqual(coord.listNotes('team:alpha').map(({ key }) => key), ['a', 'c']);
  assert.equal(coord.getNote('team:alpha', 'objective').value, 'the long goal');
});

test('notes: list pages by key cursor and offset within the 24 KiB budget', () => {
  const coord = createCoordination({ store: makeStore(), now: makeClock().now });
  for (const key of ['a', 'b', 'c', 'd']) coord.setNote('team:page', key, 'v'.repeat(8_000));

  const first = coord.listNotes('team:page');
  assert.equal(first.notes, first, 'the array also exposes the documented notes field');
  assert.equal(first.length, 3, 'three 8 KB notes fill a page');
  assert.deepEqual(first.map(({ key }) => key), ['a', 'b', 'c']);
  assert.equal(first.nextCursor, 'c');
  assert.equal(first.nextOffset, 3);
  assert.equal(first.hasMore, true);

  const second = coord.listNotes('team:page', { cursor: first.nextCursor });
  assert.deepEqual(second.map(({ key }) => key), ['d']);
  assert.equal(second.nextCursor, null);
  assert.equal(second.nextOffset, null);
  assert.equal(second.hasMore, false);

  const byOffset = coord.listNotes('team:page', { offset: first.nextOffset });
  assert.deepEqual(byOffset.map(({ key }) => key), ['d']);
});

test('messages: all fans out to non-abandoned workers and the architect', () => {
  const store = makeStore({}, { workers: [
    { id: 'worker-aaaaaaaa', status: 'running', leadSessionId: 'lead-a' },
    { id: 'worker-bbbbbbbb', status: 'idle', leadSessionId: 'lead-a' },
    { id: 'worker-abandoned', status: 'cancelled', abandoned: true, leadSessionId: 'lead-a' },
    { id: 'worker-foreign', status: 'running', leadSessionId: 'lead-b' },
  ] });
  const coord = createCoordination({ store, now: makeClock().now });

  const sent = coord.send({ from: 'architect', to: 'all', text: 'standup' }, { scope: 'lead:lead-a' });
  assert.equal(sent.messageIds.length, 2);
  const stored = store.getSection('teamMessages');
  assert.equal(stored.length, 2);
  assert.equal(stored.some((message) => message.to === 'all'), false);
  assert.deepEqual(stored.map(({ to }) => to).sort(), ['worker-aaaaaaaa', 'worker-bbbbbbbb']);
  assert.equal(stored.every((message) => message.requestedTo === 'all'), true);
  for (const agent of ['worker-aaaaaaaa', 'worker-bbbbbbbb']) {
    assert.equal(coord.digest(agent).unread, 1);
  }
  assert.equal(coord.digest('worker-foreign').unread, 0);
  assert.equal(coord.digest('worker-abandoned').unread, 0);

  // A worker-sent `all` also reaches the architect.
  const reply = coord.send({ from: 'worker-aaaaaaaa', to: 'all', text: 'ack' }, { scope: 'lead:lead-a' });
  assert.equal(reply.messageIds.length, 2);
  assert.deepEqual(store.getSection('teamMessages').slice(-2).map(({ to }) => to).sort(),
    ['architect', 'worker-bbbbbbbb']);
  assert.equal(coord.digest('architect').unread, 1);
});

test('messages: a legacy single-row broadcast is counted once, not once per copy', () => {
  const store = makeStore({
    teamMessages: [
      { id: 'msg-legacy', from: 'architect', to: 'all', text: 'same', at: 1, readBy: [], key: 'k', scope: 'lead:a' },
      { id: 'msg-copy', from: 'architect', to: 'worker-aaaaaaaa', text: 'same', at: 1, readBy: [],
        key: 'k', requestedTo: 'all', scope: 'lead:a' },
      { id: 'msg-loose', from: 'architect', to: 'all', text: 'loose', at: 2, readBy: [], scope: 'lead:a' },
    ],
  });
  const coord = createCoordination({ store, now: makeClock().now });

  assert.equal(coord.digest('worker-aaaaaaaa', 'lead:a').unread, 2, 'keyed legacy + copy count once, loose once');
  assert.equal(coord.digest('user', 'lead:a').unread, 2);
  const box = coord.readMailbox({ agent: 'worker-aaaaaaaa', scope: 'lead:a' });
  assert.equal(box.messages.length, 2);
  assert.equal(box.unread, 0);
});

test('messages: a keyed broadcast replays every copy and a legacy all row', () => {
  const store = makeStore({}, { workers: [
    { id: 'worker-aaaaaaaa', status: 'running', leadSessionId: 'a' },
    { id: 'worker-bbbbbbbb', status: 'running', leadSessionId: 'a' },
  ] });
  const coord = createCoordination({ store, now: makeClock().now });
  const request = { from: 'architect', to: 'all', text: 'one broadcast', key: 'k' };

  const first = coord.sendTracked(request, { scope: 'lead:a' });
  assert.equal(first.messageIds.length, 2);
  const retry = coord.sendTracked(request, { scope: 'lead:a' });
  assert.equal(retry.duplicate, true);
  assert.deepEqual(retry.messageIds, first.messageIds);
  assert.throws(() => coord.sendTracked({ ...request, text: 'changed' }, { scope: 'lead:a' }), /different arguments/);
  assert.equal(store.getSection('teamMessages').length, 2, 'a retry writes no new copy');

  // A single legacy `all` row with the same key is the same request, even when
  // the caller supplies no recipients.
  const legacyStore = makeStore({
    teamMessages: [
      { id: 'msg-old', from: 'architect', to: 'all', text: 'old broadcast', at: 1, readBy: [], key: 'old', scope: 'lead:z' },
    ],
  });
  const legacy = createCoordination({ store: legacyStore, now: makeClock().now });
  const replay = legacy.sendTracked({ from: 'architect', to: 'all', text: 'old broadcast', key: 'old' },
    { scope: 'lead:z', recipients: [] });
  assert.equal(replay.duplicate, true);
  assert.deepEqual(replay.messageIds, ['msg-old']);
  assert.equal(legacyStore.getSection('teamMessages').length, 1);
});

test('mailbox: afterId is a seq cursor and the page exposes next fields', () => {
  const coord = createCoordination({ store: makeStore(), now: makeClock().now });
  const worker = 'worker-aaaaaaaa';
  const sent = ['one', 'two', 'three'].map((text) => coord.send({ from: 'architect', to: worker, text }));

  const page = coord.readMailbox({ agent: worker, afterId: sent[0].seq, limit: 1 });
  assert.deepEqual(page.messages.map(({ text }) => text), ['two']);
  assert.equal(page.nextCursor, sent[1].seq);
  assert.equal(page.hasMore, true);
  assert.equal(page.nextOffset, null);
  assert.equal(page.offsetId, null);
  const rest = coord.readMailbox({ agent: worker, afterId: page.nextCursor });
  assert.deepEqual(rest.messages.map(({ text }) => text), ['three']);
  assert.equal(rest.hasMore, false);
});

test('mailbox: a page cut by the budget resumes by offset without skipping or marking early', () => {
  const store = makeStore();
  const coord = createCoordination({ store, now: makeClock().now });
  const worker = 'worker-aaaaaaaa';
  const big = 'm'.repeat(60_000);
  const firstMessage = coord.send({ from: 'architect', to: worker, text: 'first' });
  const cutMessage = coord.send({ from: 'architect', to: worker, text: big });
  const lastMessage = coord.send({ from: 'architect', to: worker, text: 'last' });

  const first = coord.readMailbox({ agent: worker });
  assert.deepEqual(first.messages.map(({ text }) => text), ['first'], 'the cut message does not fit beside it');
  assert.equal(first.nextCursor, firstMessage.seq);
  assert.equal(first.hasMore, true);

  const cut = coord.readMailbox({ agent: worker, afterId: first.nextCursor });
  assert.equal(cut.messages.length, 1);
  assert.equal(cut.messages[0].id, cutMessage.id);
  assert.equal(cut.messages[0].truncated, true);
  assert.equal(cut.nextCursor, firstMessage.seq, 'the cut message does not advance the cursor');
  assert.equal(cut.offsetId, cutMessage.id);
  assert.equal(cut.hasMore, true);
  assert.equal(store.getSection('teamMessages').find(({ id }) => id === cutMessage.id).readBy.includes(worker), false);

  let text = cut.messages[0].text;
  let cursor = cut.nextCursor;
  let offset = cut.nextOffset;
  let offsetId = cut.offsetId;
  let pages = 1;
  while (offset !== null) {
    const page = coord.readMailbox({ agent: worker, afterId: cursor, offset, offsetId });
    assert.equal(page.messages[0].offset, offset);
    text += page.messages[0].text;
    cursor = page.nextCursor;
    offset = page.nextOffset;
    offsetId = page.offsetId;
    pages += 1;
    if (offset === null) {
      assert.equal(page.messages[0].truncated, undefined, 'the last part is whole');
      assert.equal(page.messages[1].text, 'last');
      assert.equal(cursor, lastMessage.seq);
      assert.equal(page.hasMore, false);
    }
  }
  assert.equal(text, big);
  assert.ok(pages >= 3);
  assert.deepEqual(store.getSection('teamMessages').find(({ id }) => id === cutMessage.id).readBy, [worker]);
});

test('mailbox: an offset must name the first message and lie inside it', () => {
  const coord = createCoordination({ store: makeStore(), now: makeClock().now });
  const worker = 'worker-aaaaaaaa';
  coord.send({ from: 'architect', to: worker, text: 'm'.repeat(40_000) });
  coord.send({ from: 'architect', to: worker, text: 'short' });

  assert.throws(() => coord.readMailbox({ agent: worker, offset: 3 }), /offset requires/);
  const first = coord.readMailbox({ agent: worker });
  const messageId = first.offsetId;
  const at = first.nextOffset;
  assert.equal(typeof messageId, 'string');
  assert.ok(at > 0);
  assert.throws(() => coord.readMailbox({ agent: worker, offset: at, offsetId: 'msg-other' }), /another message/);
  assert.throws(() => coord.readMailbox({ agent: worker, offset: 40_000, offsetId: messageId }), /past the end/);
  assert.throws(() => coord.readMailbox({ agent: worker, afterId: 2, offset: 1, offsetId: messageId }), /another message|no message/);
  const resumed = coord.readMailbox({ agent: worker, offset: at, offsetId: messageId });
  assert.equal(resumed.messages[0].offset, at);
});

test('createCoordination requires a store', () => {
  assert.throws(() => createCoordination(), /requires a store/);
  assert.throws(() => createCoordination({}), /requires a store/);
});

test('checkpoint: a persisted key replays after a restart without a ledger', () => {
  const sections = new Map();
  const worker = {
    id: 'worker-aaaaaaaa',
    status: 'idle',
    checkpoint: { summary: 'done', next: '', blocker: '', at: 5, key: 'k1' },
  };
  let updates = 0;
  const store = {
    getSection: (name) => (sections.has(name) ? structuredClone(sections.get(name)) : undefined),
    setSection: (name, value) => { sections.set(name, structuredClone(value)); return structuredClone(value); },
    getWorker: () => structuredClone(worker),
    updateWorker: () => { updates += 1; return structuredClone(worker); },
  };
  const coordination = createCoordination({ store });
  const replay = coordination.checkpoint('worker-aaaaaaaa', { summary: 'done', next: '', blocker: '', key: 'k1' });
  assert.equal(replay.key, 'k1');
  assert.equal(updates, 0, 'the persisted checkpoint is replayed without writing');
  assert.throws(
    () => coordination.checkpoint('worker-aaaaaaaa', { summary: 'changed', key: 'k1' }),
    /different content/,
  );
});