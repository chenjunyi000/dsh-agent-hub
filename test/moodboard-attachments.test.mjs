import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMoodboardAttachments } from '../src/moodboard-attachments.js';

function fixtures(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-board-drafts-'));
  const boards = new Map(['a', 'b', 'c'].map(id => [id, { id, name: id, images: [{ id: 'image' }] }]));
  const moodboards = {
    list: cwd => cwd === 'project' ? [...boards.values()] : [],
    detail(cwd, id) {
      if (cwd !== 'project' || !boards.has(id)) throw Error('unavailable');
      return boards.get(id);
    },
    resolveRefs(cwd, ids) { return ids.map(id => this.detail(cwd, id).name).join(','); },
  };
  const services = [];
  const start = () => {
    const service = createMoodboardAttachments({ moodboards, directory });
    services.push(service);
    return service;
  };
  t.after(() => { for (const service of services) service.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const session = { id: 'chat', cwd: 'project' };
  const restored = [];
  const message = { id: 'message', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Hi' }, { type: 'image', data: 'sample' }] };
  const payload = { agent: { session, inbox: { splice(...args) { restored.push(args); } } }, messages: [message] };
  return { boards, session, payload, start, message, restored };
}

test('pending boards survive a restart and only committed references consume the prepared selection', async t => {
  const { start, session, message, payload } = fixtures(t);
  const first = start();
  first.attach(session, 'a');
  first.attach(session, 'b');
  first.close();
  const service = start();
  assert.deepEqual(service.list(session).boards.map(row => row.id), ['a', 'b']);
  const entered = await service.preStep(payload, async () => ({ kind: 'enter', messages: [message], startsRequestSeries: true }));
  assert.equal(entered.startsRequestSeries, true);
  assert.notEqual(entered.messages[0], message);
  assert.deepEqual(entered.messages[0].content, [...message.content, { type: 'text', text: 'a,b' }]);
  service.event(session, { type: 'user/message', data: message });
  service.event({id:'other'}, { type: 'user/message', data: entered.messages[0] });
  assert.equal(service.list(session).boards.length, 2);
  service.detach(session, 'b');
  service.attach(session, 'b');
  service.attach(session, 'c');
  service.event(session, { type: 'user/message', data: entered.messages[0] });
  assert.deepEqual(service.list(session).boards.map(row => row.id), ['b', 'c']);
});

test('unavailable attachments block the model and restore the unchanged full prompt to the queue', async t => {
  const { start, session, payload, message, restored } = fixtures(t);
  const service = start();
  service.attach(session, 'a');
  session.cwd = 'other';
  assert.match(service.list(session).error, /项目/);
  assert.deepEqual(await service.preStep(payload, async () => ({ kind: 'reject' })), { kind: 'reject' });
  assert.equal(restored.length, 0);
  assert.deepEqual(await service.preStep(payload, async () => ({ kind: 'enter', messages: [message] })), { kind: 'reject' });
  assert.deepEqual(restored, [['next-turn', 0, 0, [message]]]);
  assert.equal(service.list(session).boards[0].id, 'a');
  service.detach(session, 'a');
  assert.deepEqual(service.list(session), { boards: [] });
  assert.deepEqual(await service.preStep(payload, async () => ({ kind: 'enter', messages: [message] })), { kind: 'enter', messages: [message] });
});
