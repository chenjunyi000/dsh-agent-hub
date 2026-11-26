import test from 'node:test';
import assert from 'node:assert/strict';
import { createThreadFind } from '../src/thread-find.js';

const text = (text) => ({ type: 'text', text });
const event = (seq, type, data) => ({ seq, type, data });
const user = (seq, content, extra = {}) => event(seq, 'user/message', {
  role: 'user', source: { kind: 'user' }, content, ...extra,
});
const assistant = (seq, content, extra = {}) => event(seq, 'assistant/message', {
  message: { role: 'assistant', content }, ...extra,
});

function fixture(events, { allow = true, cwd = 'D:/example' } = {}) {
  const reads = [];
  const ctx = { get: (key) => ({
    sessionController: { async inspect(id, signal) {
      reads.push([id, signal]);
      return { events, meta: { cwd } };
    } },
    remoteAccess: { allows: ({ kind, id }) => allow && kind === 'session' && id === 'one' },
  })[key] };
  return { ...createThreadFind({ ctx }), reads };
}

test('thread find reads the current session and matches only typed user and assistant text', async () => {
  const { search, reads } = fixture([
    event(0, 'turn/start', { turn: 1 }),
    user(1, [text('Look for [Literal].\n\nFile context: [literal] hidden')]),
    event(2, 'request/context', { text: '[literal]' }),
    assistant(3, [text('[LITERAL] two'), { type: 'reasoning', text: '[literal]' }]),
    event(4, 'turn/end', { turn: 1 }),
    user(5, [text('[literal]')], { source: { kind: 'agent' } }),
    assistant(6, [{ type: 'tool-call', arguments: '[literal]' }]),
    event(7, 'step/start', { turn: 2, step: 1 }),
    assistant(8, [text('Three [literal]'), { type: 'tool-call', arguments: '[literal]' }]),
    user(9, [text('[LITERAL] outside')], { turn: null }),
  ]);
  const signal = new AbortController().signal;
  const result = await search({ sessionId: 'one', query: '[literal]', signal });
  assert.equal(result.available, true);
  assert.equal(result.cursor, null);
  assert.deepEqual(result.items.map(({ seq, role, turn, offset, match }) => [seq, role, turn, offset, match]), [
    [9, 'user', null, 0, '[LITERAL]'],
    [8, 'assistant', 2, 6, '[literal]'],
    [3, 'assistant', 1, 0, '[LITERAL]'],
    [1, 'user', 1, 9, '[Literal]'],
  ]);
  assert.equal(result.items.at(-1).after, '.');
  assert.deepEqual(reads, [['one', signal]]);
  await assert.rejects(search({ sessionId: 'other', query: 'literal' }), { code: 'AGENT_HUB_INVALID' });
  assert.equal(reads.length, 1);
});

test('thread find paginates repeated matches in one message and clips without splitting surrogate pairs', async () => {
  const content = '🙂'.repeat(35) + 'X' + ('🙂'.repeat(35)) + ' target'.repeat(35);
  const { search } = fixture([user(1, [text('target')]), assistant(7, [text(content)])]);
  const first = await search({ sessionId: 'one', query: 'target' });
  const second = await search({ sessionId: 'one', query: 'target', cursor: first.cursor });
  assert.equal(first.items.length, 24);
  assert.equal(second.items.length, 12);
  assert.equal(second.cursor, null);
  const keys = [...first.items, ...second.items].map(({ seq, offset }) => seq + ':' + offset);
  assert.equal(new Set(keys).size, 36);
  assert.equal(second.items.at(-1).seq, 1);
  const { items: [clipped] } = await search({ sessionId: 'one', query: 'x' });
  assert.equal(clipped.prefixClipped, true);
  assert.equal(clipped.suffixClipped, true);
  assert.equal(clipped.before, '🙂'.repeat(32));
  assert.equal(clipped.after, '🙂'.repeat(32));
});

test('thread find handles missing host support, blank queries, and invalid inputs', async () => {
  const next = createThreadFind({ ctx: { get() {} } });
  assert.deepEqual(await next.search({ sessionId: 'one', query: 'x' }), { available: false, items: [], cursor: null });
  const { search, reads } = fixture([]);
  assert.deepEqual(await search({ sessionId: 'one', query: '  ' }), { available: true, items: [], cursor: null });
  for (const options of [{ cursor: '2/not-valid' }, { query: 'x'.repeat(201) }, { sessionId: '../another' }]) {
    await assert.rejects(search({ sessionId: 'one', query: 'x', ...options }), { code: 'AGENT_HUB_INVALID' });
  }
  assert.deepEqual(reads, []);
});
