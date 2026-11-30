/**
 * Routes tests for the P5 surface (task board, worktrees, approvals, model
 * discovery, coordination).
 *
 * The five managers are injected fakes; only `createApprovals` is the real
 * module, because the two approval gates (task.full, worktree.force-remove)
 * are about real queue semantics: dedupe, decide and single-use consume.
 * No network, no git, no child processes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../src/store.js';
import { createApprovals } from '../src/approvals.js';
import { createRouteHandler, isCrossSite } from '../src/routes.js';
import { createTasks } from '../src/tasks.js';
import { createArchitect } from '../src/architect.js';
import { createWorkers } from '../src/workers.js';
import { createSecrets } from '../src/secrets.js';
import { createUsage } from '../src/usage.js';
import { createSubagents } from '../src/subagents.js';
import { createUpdates } from '../src/updates.js';

const request = (method, pathname, body = {}, query = new URLSearchParams()) => ({
  method,
  pathname,
  body,
  query,
  headers: {},
});

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

/* ------------------------------------------------------------------ fakes */

function makeSections(initial = {}) {
  const map = new Map(Object.entries(clone(initial)));
  return {
    map,
    get() {
      return { defaults: { agent: 'claude', model: 'claude-sonnet-4-5' } };
    },
    getSection(name) {
      return map.has(name) ? clone(map.get(name)) : undefined;
    },
    setSection(name, value) {
      map.set(name, clone(value));
      return clone(value);
    },
  };
}

function makeTasks() {
  const records = new Map();
  const calls = { list: [], create: [], update: [], start: [], sync: [], settle: [], reopen: [], stop: [], remove: [] };
  let counter = 0;
  const copy = (task) => (task ? clone(task) : null);

  return {
    records,
    calls,
    seed(task) {
      records.set(task.id, clone(task));
      return clone(task);
    },
    create(input) {
      counter += 1;
      calls.create.push(clone(input));
      const task = {
        id: `task-${counter}`,
        title: 'untitled',
        description: '',
        stage: 'pending',
        approval: 'ask',
        agent: 'claude',
        model: 'default',
        cwd: '',
        files: [],
        worktreeId: null,
        workerId: null,
        ...clone(input),
      };
      records.set(task.id, task);
      return copy(task);
    },
    update(id, patch) {
      calls.update.push({ id, patch: clone(patch) });
      const task = records.get(id);
      if (!task) return null;
      const next = { ...task, ...clone(patch) };
      records.set(id, next);
      return copy(next);
    },
    list(options = {}) {
      calls.list.push(clone(options));
      return [...records.values()].map(copy);
    },
    get(id) {
      return copy(records.get(id));
    },
    remove(id) {
      calls.remove.push(id);
      return records.delete(id);
    },
    async start(id, options = {}) {
      calls.start.push({ id, options: clone(options) });
      const task = records.get(id);
      if (!task) throw new Error('unknown task');
      const next = { ...task, stage: 'in_progress', error: null };
      records.set(id, next);
      return copy(next);
    },
    sync(id) {
      calls.sync.push(id);
      return copy(records.get(id));
    },
    settle(id) {
      calls.settle.push(id);
      const task = records.get(id);
      if (!task) throw new Error('unknown task');
      const next = { ...task, stage: 'completed' };
      records.set(id, next);
      return copy(next);
    },
    reopen(id) {
      calls.reopen.push(id);
      const task = records.get(id);
      if (!task) throw new Error('unknown task');
      const next = { ...task, stage: 'review' };
      records.set(id, next);
      return copy(next);
    },
    stop(id) {
      calls.stop.push(id);
      const task = records.get(id);
      if (!task) throw new Error('unknown task');
      const next = { ...task, stage: 'in_progress', error: 'stopped' };
      records.set(id, next);
      return copy(next);
    },
  };
}

function makeWorktrees() {
  const records = new Map();
  const calls = { list: [], create: [], status: [], remove: [], prune: [] };
  return {
    calls,
    seed(record) {
      records.set(record.id, clone(record));
      return clone(record);
    },
    list(options = {}) {
      calls.list.push(clone(options));
      return [...records.values()].map((record) => clone(record));
    },
    get(id) {
      return records.has(id) ? clone(records.get(id)) : null;
    },
    async create(input) {
      calls.create.push(clone(input));
      const record = {
        id: 'wt-1',
        repo: input.repo,
        path: 'C:\\repo-worktrees\\agent-hub-x',
        branch: 'agent-hub/x',
        base: input.startPoint ?? 'HEAD',
        taskId: input.taskId ?? null,
        status: 'active',
      };
      records.set(record.id, record);
      return clone(record);
    },
    async status(id) {
      calls.status.push(id);
      return { ok: true, id, path: records.get(id)?.path ?? '', branch: 'agent-hub/x', exists: true, dirty: true, changes: 2, ahead: 1, merged: false, missing: false };
    },
    async remove(input) {
      calls.remove.push(clone(input));
      return { ok: true, removed: true, branchDeleted: input.deleteBranch === true, reason: 'worktree removed' };
    },
    async prune(repo) {
      calls.prune.push(repo);
      return { ok: true, repo, pruned: true, missing: [], restored: [] };
    },
  };
}

function makeModels() {
  const calls = { discoverProvider: [], discoverAgent: [], discoverAll: [] };
  const catalog = {
    updatedAt: 7,
    providers: { openai: { ok: true, models: [{ id: 'gpt-x', name: 'gpt-x', source: 'api' }], fetchedAt: 5, error: null } },
    agents: {},
  };
  return {
    calls,
    list() {
      return clone(catalog);
    },
    async discoverProvider(id, options = {}) {
      calls.discoverProvider.push({ id, options: clone(options) });
      return { ok: true, models: [{ id: `${id}-m`, name: `${id}-m`, source: 'api' }], fetchedAt: 9, error: null };
    },
    async discoverAgent(id, options = {}) {
      calls.discoverAgent.push({ id, options: clone(options) });
      return { ok: true, models: [], fetchedAt: 9, error: null };
    },
    async discoverAll(options = {}) {
      calls.discoverAll.push(clone(options));
      return clone(catalog);
    },
  };
}

function makeCoordination() {
  const notes = new Map();
  const messages = [];
  const calls = { setNote: [], deleteNote: [], send: [], readMailbox: [], listMessages: [], checkpoint: [] };
  return {
    calls,
    listNotes() {
      return [...notes.values()].map((note) => clone(note));
    },
    getNote(key) {
      return notes.has(key) ? clone(notes.get(key)) : null;
    },
    setNote(key, value) {
      calls.setNote.push({ key, value });
      notes.set(key, { key, value, updatedAt: 5 });
      return clone(notes.get(key));
    },
    deleteNote(key) {
      calls.deleteNote.push(key);
      return notes.delete(key);
    },
    listMessages(options = {}) {
      calls.listMessages.push(clone(options));
      return messages.map((message) => clone(message));
    },
    send(input) {
      calls.send.push(clone(input));
      const message = { id: `msg-${messages.length + 1}`, ...clone(input) };
      messages.push(message);
      return clone(message);
    },
    readMailbox(input) {
      calls.readMailbox.push(clone(input));
      return { messages: [], cursor: 12, unread: 0 };
    },
    checkpoint(id, input) {
      calls.checkpoint.push({ id, input: clone(input) });
      return { summary: input.summary, next: input.next ?? '', blocker: input.blocker ?? null, at: 5 };
    },
    digest(agent) {
      return agent === 'architect'
        ? { unread: 2, latest: { id: 'msg-9', from: 'worker-1', to: 'architect', text: 'hi', at: 4, readBy: [], replyTo: null } }
        : { unread: 0, latest: null };
    },
  };
}

function makeUpdates() {
  const calls = { state: 0, check: [], install: [] };
  let snapshot = { checkedAt: 0, agents: {} };
  return {
    calls,
    get snapshot() { return clone(snapshot); },
    reset() { snapshot = { checkedAt: 0, agents: {} }; },
    state() {
      calls.state += 1;
      return clone(snapshot);
    },
    async check(options = {}) {
      calls.check.push(clone(options));
      snapshot = {
        checkedAt: 900,
        agents: {
          claude: {
            id: 'claude', current: '2.1.0', latest: '2.2.0', updateAvailable: true,
            kind: 'npm', checkedAt: 900, error: null,
          },
        },
      };
      return clone(snapshot);
    },
    async install(id) {
      calls.install.push(id);
      // `install()` owns the shape; the route only forwards it.
      return {
        ok: id === 'claude',
        from: id === 'claude' ? '2.1.0' : null,
        to: id === 'claude' ? '2.2.0' : null,
        commands: id === 'claude' ? [{ command: 'npm', args: ['install', '--global', 'x@2.2.0'] }] : [],
        error: id === 'claude' ? null : 'unknown agent',
      };
    },
  };
}

function fixture({ engine } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-routes-p5-'));
  const store = createStore({ file: path.join(dir, 'state.json'), now: () => 1000 });
  const detector = {
    async snapshot() {
      return {
        claude: { installed: true, version: '2.1.0', path: 'C:\\tools\\claude.cmd', latestVersion: null, updateAvailable: false, checkedAt: 1, error: null },
      };
    },
    async checkUpdates() { return this.snapshot(); },
    get(id) {
      return id === 'claude' ? { installed: true, version: '2.1.0', path: 'C:\\tools\\claude.cmd' } : undefined;
    },
  };
  const runner = {
    cancel() { return false; },
  };
  const saved = new Map();
  const secrets = {
    source(name) { return saved.has(name) ? 'saved' : 'none'; },
    get(name) { return saved.get(name) ?? ''; },
    set(name, value) { saved.set(name, value); },
    remove(name) { return saved.delete(name); },
  };

  const approvals = createApprovals({ store: makeSections(), now: () => 10_000 });
  const tasks = makeTasks();
  const worktrees = makeWorktrees();
  const models = makeModels();
  const coordination = makeCoordination();
  const updates = makeUpdates();

  const handler = createRouteHandler({
    store, detector, runner, secrets, tasks, worktrees, approvals, models, coordination, updates, engine,
    now: () => 1234,
  });
  const bareHandler = createRouteHandler({ store, detector, runner, secrets, now: () => 1234 });

  return {
    dir, store, detector, runner, secrets, tasks, worktrees, approvals, models, coordination,
    updates, handler, bareHandler,
  };
}

/* ------------------------------------------------------------------ tests */

test('overview carries the P5 blocks and tolerates a broken manager', async () => {
  const f = fixture();
  f.tasks.seed({ id: 'task-1', title: 'ship it', stage: 'review' });
  f.worktrees.seed({ id: 'wt-1', repo: 'C:\\repo', path: 'C:\\repo-wt', branch: 'agent-hub/x' });
  f.coordination.setNote('goal', 'land P5');

  const answer = await f.handler(request('GET', '/overview'));
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body.tasks.map((task) => task.id), ['task-1']);
  assert.deepEqual(answer.body.worktrees.map((item) => item.id), ['wt-1']);
  assert.deepEqual(answer.body.approvals, []);
  assert.equal(answer.body.pendingApprovals, 0);
  assert.equal(answer.body.models.updatedAt, 7);
  assert.deepEqual(answer.body.coordination.notes.map((note) => note.key), ['goal']);
  assert.equal(answer.body.coordination.unread.unread, 2);
  assert.equal(f.tasks.calls.list.at(-1).limit, 100);

  const bare = await f.bareHandler(request('GET', '/overview'));
  assert.equal(bare.status, 200);
  assert.deepEqual(bare.body.tasks, []);
  assert.deepEqual(bare.body.worktrees, []);
  assert.equal(bare.body.pendingApprovals, 0);
  assert.deepEqual(bare.body.models, { updatedAt: 0, providers: {}, agents: {} });
  assert.deepEqual(bare.body.coordination.unread, { unread: 0, latest: null });
});

test('task board endpoints cover list, read, create, update and delete', async () => {
  const f = fixture();

  const created = await f.handler(request('POST', '/tasks', {
    title: 'Fix login',
    description: 'Repair the login form',
    agent: 'codex',
    model: 'gpt-5.4',
    approval: 'auto',
    cwd: 'C:\\work',
    files: ['src/a.js'],
    worktreeId: 'wt-1',
    // Not a task field: silently dropped, never trusted.
    stage: 'completed',
    id: 'mine',
  }));
  assert.equal(created.status, 200);
  assert.equal(created.body.ok, true);
  assert.equal(created.body.task.id, 'task-1');
  assert.equal(created.body.task.stage, 'pending');
  assert.deepEqual(f.tasks.calls.create, [{
    title: 'Fix login',
    description: 'Repair the login form',
    agent: 'codex',
    model: 'gpt-5.4',
    approval: 'auto',
    cwd: 'C:\\work',
    files: ['src/a.js'],
    worktreeId: 'wt-1',
  }]);

  const list = await f.handler(request('GET', '/tasks', {}, new URLSearchParams({ stage: 'review', limit: '5' })));
  assert.equal(list.status, 200);
  assert.deepEqual(f.tasks.calls.list.at(-1), { stage: 'review', limit: '5' });
  assert.equal(list.body.tasks.length, 1);

  const read = await f.handler(request('GET', '/tasks/read', {}, new URLSearchParams({ id: 'task-1' })));
  assert.equal(read.status, 200);
  assert.equal(read.body.task.title, 'Fix login');
  const missingRead = await f.handler(request('GET', '/tasks/read', {}, new URLSearchParams({ id: 'nope' })));
  assert.equal(missingRead.status, 404);
  assert.equal(missingRead.body.error.code, 'NOT_FOUND');

  const updated = await f.handler(request('PUT', '/tasks', { id: 'task-1', title: 'Fix login properly', stage: 'completed' }));
  assert.equal(updated.status, 200);
  assert.equal(updated.body.task.title, 'Fix login properly');
  assert.deepEqual(f.tasks.calls.update, [{ id: 'task-1', patch: { title: 'Fix login properly' } }]);
  const missingUpdate = await f.handler(request('PUT', '/tasks', { id: 'nope', title: 'x' }));
  assert.equal(missingUpdate.status, 404);
  assert.equal((await f.handler(request('PUT', '/tasks', { title: 'x' }))).status, 400);

  const removed = await f.handler(request('DELETE', '/tasks', { id: 'task-1' }));
  assert.equal(removed.status, 200);
  assert.equal(removed.body.removed, true);
  const removedAgain = await f.handler(request('DELETE', '/tasks', { id: 'task-1' }));
  assert.equal(removedAgain.body.removed, false);
  assert.equal((await f.handler(request('DELETE', '/tasks', {}))).status, 400);

  const wrongMethod = await f.handler(request('PATCH', '/tasks', { id: 'task-1' }));
  assert.equal(wrongMethod.status, 405);
});

test('task writes carry effort and keep explicit nulls', async () => {
  const f = fixture();

  const created = await f.handler(request('POST', '/tasks', {
    title: 'Deep work',
    description: 'Think hard',
    effort: 'xhigh',
    // Not task fields: silently dropped.
    stage: 'completed',
    id: 'mine',
  }));
  assert.equal(created.status, 200);
  assert.equal(created.body.task.effort, 'xhigh');
  assert.deepEqual(f.tasks.calls.create, [{ title: 'Deep work', description: 'Think hard', effort: 'xhigh' }]);

  const updated = await f.handler(request('PUT', '/tasks', { id: created.body.task.id, effort: 'low' }));
  assert.equal(updated.status, 200);
  assert.deepEqual(f.tasks.calls.update, [{ id: created.body.task.id, patch: { effort: 'low' } }]);

  // null is a real value ("CLI default"), not a dropped field.
  await f.handler(request('PUT', '/tasks', { id: created.body.task.id, effort: null }));
  assert.deepEqual(f.tasks.calls.update.at(-1), { id: created.body.task.id, patch: { effort: null } });
});

test('task start passes wait/timeout and does not gate a normal approval', async () => {
  const f = fixture();
  const created = await f.handler(request('POST', '/tasks', { title: 't', description: 'do the work', approval: 'ask' }));
  const id = created.body.task.id;

  const started = await f.handler(request('POST', '/tasks/start', { id, wait: false, timeout_seconds: 45 }));
  assert.equal(started.status, 200);
  assert.equal(started.body.pendingApproval, undefined);
  assert.equal(started.body.task.stage, 'in_progress');
  assert.deepEqual(f.tasks.calls.start, [{ id, options: { wait: false, timeoutSeconds: 45 } }]);

  const plain = await f.handler(request('POST', '/tasks/start', { id }));
  assert.equal(plain.status, 200);
  assert.deepEqual(f.tasks.calls.start.at(-1), { id, options: {} });

  assert.equal((await f.handler(request('POST', '/tasks/start', { id: 'nope' }))).status, 404);
  assert.equal((await f.handler(request('POST', '/tasks/start', {}))).status, 400);
});

test('a full-access start is gated until an approval is approved and consumed', async () => {
  const f = fixture();
  const created = await f.handler(request('POST', '/tasks', {
    title: 'Danger zone',
    description: 'rewrite everything',
    approval: 'full',
  }));
  const id = created.body.task.id;

  const gated = await f.handler(request('POST', '/tasks/start', { id }));
  assert.equal(gated.status, 200);
  assert.equal(gated.body.ok, true);
  assert.equal(gated.body.task.id, id);
  assert.equal(gated.body.pendingApproval.kind, 'task.full');
  assert.equal(gated.body.pendingApproval.dedupeKey, `task:${id}:full`);
  assert.deepEqual(gated.body.pendingApproval.meta, { taskId: id });
  assert.equal(gated.body.pendingApproval.summary, 'Full-access task: Danger zone');
  assert.equal(f.tasks.calls.start.length, 0, 'the gate must not start the worker');

  // A second start reuses the same pending request instead of queueing more.
  const again = await f.handler(request('POST', '/tasks/start', { id }));
  assert.equal(again.body.pendingApproval.id, gated.body.pendingApproval.id);
  assert.equal(f.tasks.calls.start.length, 0);

  const decided = await f.handler(request('POST', '/approvals/decide', {
    id: gated.body.pendingApproval.id,
    decision: 'approved',
  }));
  assert.equal(decided.status, 200);
  assert.equal(decided.body.approval.status, 'approved');
  assert.equal(f.tasks.calls.start.length, 0, 'deciding alone must not start the task');

  const started = await f.handler(request('POST', '/tasks/start', { id, wait: false }));
  assert.equal(started.status, 200);
  assert.equal(started.body.pendingApproval, undefined);
  assert.equal(started.body.task.stage, 'in_progress');
  assert.deepEqual(f.tasks.calls.start, [{ id, options: { wait: false } }]);
  assert.ok(f.approvals.get(gated.body.pendingApproval.id).usedAt > 0, 'the approval is single use');

  // Used up: the next full start needs a fresh approval.
  const regated = await f.handler(request('POST', '/tasks/start', { id }));
  assert.ok(regated.body.pendingApproval);
  assert.notEqual(regated.body.pendingApproval.id, gated.body.pendingApproval.id);
  assert.equal(f.tasks.calls.start.length, 1);

  // Task replies must use the same full-access admission gate as Start.
  const replies = [];
  f.tasks.followup = (taskId, prompt, options) => {
    replies.push({ taskId, prompt, options });
    return f.tasks.get(taskId);
  };
  assert.equal((await f.handler(request('POST', '/tasks/followup', { id, prompt: ' ' }))).status, 400);
  const pendingReply = await f.handler(request('POST', '/tasks/followup', { id, prompt: 'Check the result' }));
  assert.equal(pendingReply.body.pendingApproval.id, regated.body.pendingApproval.id);
  assert.deepEqual(replies, []);
  await f.handler(request('POST', '/approvals/decide', {
    id: pendingReply.body.pendingApproval.id, decision: 'approved',
  }));
  const reply = await f.handler(request('POST', '/tasks/followup', { id, prompt: 'Check the result' }));
  assert.equal(reply.status, 200);
  assert.deepEqual(replies, [{ taskId: id, prompt: 'Check the result', options: { wait: false } }]);
  assert.ok(f.approvals.get(pendingReply.body.pendingApproval.id).usedAt > 0);
});

test('board reply edits and steering are dispatched only for the addressed task', async () => {
  const f = fixture();
  f.tasks.seed({ id: 'task-board', stage: 'in_progress' });
  const calls = [];
  for (const method of ['beginQueuedEdit', 'updateQueuedReply', 'cancelQueuedEdit']) {
    f.tasks[method] = (id, ...args) => {
      calls.push([method, id, ...args]);
      return f.tasks.get(id);
    };
  }
  f.tasks.steerReply = (id, options) => {
    calls.push(['steerReply', id, options.entryId ?? options.prompt]);
    return { task: f.tasks.get(id), delivery: options.entryId ? 'retained' : 'steering' };
  };
  const call = (method, route, data) => f.handler(request(method, '/tasks/' + route, data));
  const entry = { id: 'task-board', entryId: 'queue-entry' };
  assert.equal((await call('POST', 'queue/edit', entry)).status, 200);
  assert.equal((await call('PUT', 'queue', { ...entry, prompt: 'Edited reply' })).status, 200);
  assert.equal((await call('DELETE', 'queue/edit', entry)).status, 200);
  assert.equal((await call('POST', 'steer', { ...entry, prompt: 'Ambiguous' })).status, 400);
  assert.equal((await call('POST', 'steer', { ...entry, id: 'unknown' })).status, 404);
  assert.equal((await call('POST', 'steer', entry)).body.delivery, 'retained');
  assert.equal((await call('POST', 'steer', { id: entry.id, prompt: 'Live note' })).body.delivery, 'steering');
  assert.deepEqual(calls, [
    ['beginQueuedEdit', entry.id, entry.entryId], ['updateQueuedReply', entry.id, entry.entryId, 'Edited reply'],
    ['cancelQueuedEdit', entry.id, entry.entryId], ['steerReply', entry.id, entry.entryId], ['steerReply', entry.id, 'Live note'],
  ]);
});

test('board priority send requests full approval only before a fresh turn', async () => {
  const f = fixture();
  const id = 'task-full-priority';
  const task = f.tasks.seed({ id, title: 'Priority queue', stage: 'in_progress', approval: 'full' });
  let canSteer = true;
  const calls = [];
  f.tasks.reorderQueue = (taskId, ids) => { calls.push(['order', taskId, ids]); return task; };
  f.tasks.sendQueuedNow = (taskId, entryId, options) => {
    calls.push(['now', taskId, entryId, options?.approved ?? false]);
    return { task, delivery: canSteer ? 'steering' : options?.approved ? 'stopping' : 'approval' };
  };
  const send = () => f.handler(request('POST', '/tasks/queue/now', { id, entryId: 'second' }));
  const reorder = await f.handler(request('PUT', '/tasks/queue/order', { id, ids: ['second', 'first'] }));
  assert.equal(reorder.status, 200);
  assert.equal((await send()).body.delivery, 'steering');
  assert.equal(f.approvals.pendingCount(), 0);
  canSteer = false;
  const pending = (await send()).body.pendingApproval;
  assert.equal(pending.kind, 'task.full');
  await f.handler(request('POST', '/approvals/decide', { id: pending.id, decision: 'approved' }));
  assert.equal((await send()).body.delivery, 'stopping');
  assert.deepEqual(calls, [
    ['order', id, ['second', 'first']], ['now', id, 'second', false], ['now', id, 'second', false],
    ['now', id, 'second', false], ['now', id, 'second', true],
  ]);
  assert.ok(f.approvals.get(pending.id).usedAt > 0);
});

test('queued full-access replies consume approval only when admitting the current head', async () => {
  const f = fixture();
  const id = 'task-queue-approval';
  const queue = [{ id: 'first', prompt: 'First note' }, { id: 'next', prompt: 'Next note' }];
  const task = { id, title: 'Queued review', stage: 'review', agent: 'claude', approval: 'ask', queue };
  f.tasks.seed(task);
  f.tasks.queuedReplyRequiresApproval = () => true;
  const sent = [];
  f.tasks.sendQueuedReply = (taskId, entryId, options) => {
    sent.push({ taskId, entryId, options });
    return f.tasks.get(taskId);
  };
  const send = entryId => f.handler(request('POST', '/tasks/queue/send', { id, entryId }));
  assert.equal((await send('next')).status, 409);
  const queued = await send('first');
  assert.equal(queued.body.pendingApproval.kind, 'task.full');
  assert.deepEqual(sent, []);
  const approval = queued.body.pendingApproval.id;
  await f.handler(request('POST', '/approvals/decide', { id: approval, decision: 'approved' }));
  f.tasks.seed({ ...task, queueClaim: 'first' });
  assert.equal((await send('first')).status, 409);
  assert.equal(f.approvals.get(approval).usedAt, null);
  f.tasks.seed(task);
  assert.equal((await send('first')).status, 200);
  assert.deepEqual(sent, [{ taskId: id, entryId: 'first', options: { wait: false, approved: true } }]);
  assert.ok(f.approvals.get(approval).usedAt > 0);
});

test('task sync/settle/reopen/stop hit the board and reject unknown ids', async () => {
  const f = fixture();
  f.tasks.seed({ id: 'task-1', description: 'do work', stage: 'in_progress' });

  for (const action of ['sync', 'settle', 'reopen', 'stop']) {
    const answer = await f.handler(request('POST', `/tasks/${action}`, { id: 'task-1' }));
    assert.equal(answer.status, 200, `${action} should answer 200`);
    assert.equal(answer.body.ok, true);
    assert.ok(answer.body.task);
    const unknown = await f.handler(request('POST', `/tasks/${action}`, { id: 'nope' }));
    assert.equal(unknown.status, 404, `${action} should 404 an unknown task`);
    assert.equal((await f.handler(request('POST', `/tasks/${action}`, {}))).status, 400);
  }

  assert.deepEqual(f.tasks.calls.sync, ['task-1']);
  assert.deepEqual(f.tasks.calls.settle, ['task-1']);
  assert.deepEqual(f.tasks.calls.reopen, ['task-1']);
  assert.deepEqual(f.tasks.calls.stop, ['task-1']);
});

test('worktree endpoints cover list, create, status and prune', async () => {
  const f = fixture();

  const list = await f.handler(request('GET', '/worktrees', {}, new URLSearchParams({ repo: 'C:\\repo' })));
  assert.equal(list.status, 200);
  assert.deepEqual(f.worktrees.calls.list, [{ repo: 'C:\\repo' }]);
  assert.deepEqual(list.body.worktrees, []);

  const created = await f.handler(request('POST', '/worktrees', {
    repo: 'C:\\repo',
    name: 'agent-hub/x',
    start_point: 'main',
    task_id: 'task-1',
  }));
  assert.equal(created.status, 200);
  assert.deepEqual(f.worktrees.calls.create, [{ repo: 'C:\\repo', name: 'agent-hub/x', startPoint: 'main', taskId: 'task-1' }]);
  assert.equal(created.body.worktree.id, 'wt-1');
  assert.equal(created.body.worktree.taskId, 'task-1');

  const status = await f.handler(request('GET', '/worktrees/status', {}, new URLSearchParams({ id: 'wt-1' })));
  assert.equal(status.status, 200);
  assert.deepEqual(f.worktrees.calls.status, ['wt-1']);
  assert.equal(status.body.status.dirty, true);
  assert.equal(status.body.status.changes, 2);
  assert.equal((await f.handler(request('GET', '/worktrees/status', {}, new URLSearchParams({ id: 'nope' })))).status, 404);

  const pruned = await f.handler(request('POST', '/worktrees/prune', { repo: 'C:\\repo' }));
  assert.equal(pruned.status, 200);
  assert.deepEqual(f.worktrees.calls.prune, ['C:\\repo']);
  assert.equal(pruned.body.result.pruned, true);
});

test('a forced worktree removal is gated; a plain removal is not', async () => {
  const f = fixture();
  f.worktrees.seed({ id: 'wt-1', repo: 'C:\\repo', path: 'C:\\repo-wt', branch: 'agent-hub/x', taskId: null, status: 'active' });

  const plain = await f.handler(request('POST', '/worktrees/remove', { id: 'wt-1', delete_branch: true }));
  assert.equal(plain.status, 200);
  assert.equal(plain.body.pendingApproval, undefined);
  assert.deepEqual(f.worktrees.calls.remove, [{ id: 'wt-1', force: false, deleteBranch: true }]);
  assert.equal(plain.body.result.removed, true);

  const gated = await f.handler(request('POST', '/worktrees/remove', { id: 'wt-1', force: true }));
  assert.equal(gated.status, 200);
  assert.equal(gated.body.result, null);
  assert.equal(gated.body.pendingApproval.kind, 'worktree.force-remove');
  assert.equal(gated.body.pendingApproval.dedupeKey, 'worktree:wt-1:force');
  assert.deepEqual(gated.body.pendingApproval.meta, { worktreeId: 'wt-1' });
  assert.equal(f.worktrees.calls.remove.length, 1, 'the gate must not remove the worktree');

  await f.handler(request('POST', '/approvals/decide', {
    id: gated.body.pendingApproval.id,
    decision: 'approved',
    by: 'user',
  }));
  const forced = await f.handler(request('POST', '/worktrees/remove', { id: 'wt-1', force: true }));
  assert.equal(forced.status, 200);
  assert.equal(forced.body.pendingApproval, undefined);
  assert.deepEqual(f.worktrees.calls.remove[1], { id: 'wt-1', force: true, deleteBranch: false });
  assert.ok(f.approvals.get(gated.body.pendingApproval.id).usedAt > 0);

  assert.equal((await f.handler(request('POST', '/worktrees/remove', {}))).status, 400);
  assert.equal((await f.handler(request('POST', '/worktrees/remove', { id: 'nope', force: true }))).status, 404);
});

test('approval endpoints list, request and decide with the user as default', async () => {
  const f = fixture();

  const empty = await f.handler(request('GET', '/approvals'));
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body, { ok: true, approvals: [], pending: 0 });

  const requested = await f.handler(request('POST', '/approvals', {
    kind: 'worktree.create',
    summary: 'create a checkout',
    detail: 'because isolation',
    meta: { repo: 'C:\\repo' },
    dedupe_key: 'worktree:create:1',
    ttl_ms: 120_000,
  }));
  assert.equal(requested.status, 200);
  const record = requested.body.approval;
  assert.equal(record.kind, 'worktree.create');
  assert.equal(record.summary, 'create a checkout');
  assert.equal(record.detail, 'because isolation');
  assert.deepEqual(record.meta, { repo: 'C:\\repo' });
  assert.equal(record.dedupeKey, 'worktree:create:1');
  assert.equal(record.status, 'pending');
  assert.equal(record.expiresAt, 10_000 + 120_000);

  const listed = await f.handler(request('GET', '/approvals', {}, new URLSearchParams({ status: 'pending' })));
  assert.equal(listed.status, 200);
  assert.equal(listed.body.pending, 1);
  assert.deepEqual(listed.body.approvals.map((item) => item.id), [record.id]);

  const invalidFilter = await f.handler(request('GET', '/approvals', {}, new URLSearchParams({ status: 'nope' })));
  assert.equal(invalidFilter.status, 400);

  const decided = await f.handler(request('POST', '/approvals/decide', { id: record.id, decision: 'denied' }));
  assert.equal(decided.status, 200);
  assert.equal(decided.body.approval.status, 'denied');
  assert.equal(decided.body.approval.decidedBy, 'user');
  assert.equal((await f.handler(request('POST', '/approvals/decide', { id: record.id, decision: 'denied' }))).status, 400);
  assert.equal((await f.handler(request('POST', '/approvals/decide', { decision: 'denied' }))).status, 400);
  const badKind = await f.handler(request('POST', '/approvals', { kind: 'not a slug', summary: 'x' }));
  assert.equal(badKind.status, 400);
});

test('model discovery endpoints list, refresh one provider/agent or everything', async () => {
  let hostRefreshes = 0;
  const f = fixture({ engine: { refresh: () => { hostRefreshes += 1; } } });

  const catalog = await f.handler(request('GET', '/models'));
  assert.equal(catalog.status, 200);
  assert.equal(catalog.body.catalog.updatedAt, 7);
  assert.deepEqual(catalog.body.catalog.providers.openai.models.map((model) => model.id), ['gpt-x']);

  const provider = await f.handler(request('POST', '/models/discover', { provider_id: 'openai', force: true }));
  assert.equal(provider.status, 200);
  assert.deepEqual(f.models.calls.discoverProvider, [{ id: 'openai', options: { force: true } }]);
  assert.equal(provider.body.result.models[0].id, 'openai-m');
  assert.equal(provider.body.catalog.updatedAt, 7);
  assert.equal(hostRefreshes, 0);

  const agent = await f.handler(request('POST', '/models/discover', { agent_id: 'codex' }));
  assert.deepEqual(f.models.calls.discoverAgent, [{ id: 'codex', options: { force: false } }]);
  assert.equal(hostRefreshes, 1);

  const all = await f.handler(request('POST', '/models/discover', {}));
  assert.deepEqual(f.models.calls.discoverAll, [{ force: false }]);
  assert.equal(all.body.catalog.updatedAt, 7);
  assert.equal(hostRefreshes, 2);
});

test('coordination endpoints cover notes, messages, mailbox reads and checkpoints', async () => {
  const f = fixture();

  const empty = await f.handler(request('GET', '/coordination/notes'));
  assert.deepEqual(empty.body, { ok: true, notes: [] });

  const set = await f.handler(request('POST', '/coordination/notes', { key: 'goal', value: 'land P5' }));
  assert.equal(set.status, 200);
  assert.deepEqual(f.coordination.calls.setNote, [{ key: 'goal', value: 'land P5' }]);
  assert.deepEqual(set.body.notes, [{ key: 'goal', value: 'land P5', updatedAt: 5 }]);

  const removed = await f.handler(request('DELETE', '/coordination/notes', { key: 'goal' }));
  assert.equal(removed.status, 200);
  assert.deepEqual(f.coordination.calls.deleteNote, ['goal']);
  assert.deepEqual(removed.body.notes, []);
  assert.equal((await f.handler(request('DELETE', '/coordination/notes', {}))).status, 400);

  const messages = await f.handler(request('GET', '/coordination/messages', {}, new URLSearchParams({ to: 'architect', limit: '10' })));
  assert.equal(messages.status, 200);
  assert.deepEqual(f.coordination.calls.listMessages, [{ to: 'architect', limit: '10' }]);
  assert.deepEqual(messages.body.messages, []);

  const sent = await f.handler(request('POST', '/coordination/messages', {
    from: 'architect',
    to: 'all',
    text: 'starting P5',
    reply_to: 'msg-0',
  }));
  assert.equal(sent.status, 200);
  assert.deepEqual(f.coordination.calls.send, [{ from: 'architect', to: 'all', text: 'starting P5', replyTo: 'msg-0' }]);
  assert.equal(sent.body.message.id, 'msg-1');

  const read = await f.handler(request('POST', '/coordination/messages/read', { agent: 'architect', cursor: 3, limit: 5 }));
  assert.equal(read.status, 200);
  assert.deepEqual(f.coordination.calls.readMailbox, [{ agent: 'architect', cursor: 3, limit: 5 }]);
  assert.deepEqual(read.body, { ok: true, messages: [], cursor: 12, unread: 0 });

  const checkpoint = await f.handler(request('POST', '/coordination/checkpoint', {
    id: 'worker-1',
    summary: 'wired routes',
    next: 'wire tools',
    blocker: 'none',
  }));
  assert.equal(checkpoint.status, 200);
  assert.deepEqual(f.coordination.calls.checkpoint, [{
    id: 'worker-1',
    input: { summary: 'wired routes', next: 'wire tools', blocker: 'none' },
  }]);
  assert.equal(checkpoint.body.checkpoint.summary, 'wired routes');
  assert.equal((await f.handler(request('POST', '/coordination/checkpoint', { summary: 'x' }))).status, 400);
});

test('a missing manager fails only its own routes', async () => {
  const f = fixture();
  const cases = [
    ['GET', '/tasks', 'tasks'],
    ['GET', '/tasks/read', 'tasks'],
    ['POST', '/tasks', 'tasks'],
    ['POST', '/tasks/start', 'tasks'],
    ['GET', '/worktrees', 'worktrees'],
    ['POST', '/worktrees/prune', 'worktrees'],
    ['GET', '/approvals', 'approvals'],
    ['POST', '/approvals/decide', 'approvals'],
    ['GET', '/models', 'model discovery'],
    ['POST', '/models/discover', 'model discovery'],
    ['GET', '/coordination/notes', 'coordination'],
    ['POST', '/coordination/checkpoint', 'coordination'],
    ['GET', '/subagents', 'sub-agents'],
    ['POST', '/subagents', 'sub-agents'],
    ['POST', '/subagents/next', 'sub-agents'],
    ['POST', '/subagents/sub-1/complete', 'sub-agents'],
  ];
  for (const [method, pathname, label] of cases) {
    const answer = await f.bareHandler(request(method, pathname, { id: 'x', key: 'k', summary: 's' }));
    assert.equal(answer.status, 500, `${pathname} should report 500`);
    assert.equal(answer.body.error.code, 'INTERNAL');
    assert.match(answer.body.error.message, new RegExp(label));
  }
  // Unrelated routes are untouched by the missing managers.
  assert.equal((await f.bareHandler(request('GET', '/health'))).status, 200);
  assert.equal((await f.bareHandler(request('GET', '/workers'))).status, 200);
});

test('origin and body guards are unchanged', async () => {
  const f = fixture();
  assert.equal(isCrossSite({ origin: 'http://127.0.0.1:3000', host: '127.0.0.1:3000' }), false);
  assert.equal(isCrossSite({ origin: 'http://evil.example', host: '127.0.0.1:3000' }), true);

  const arrayBody = await f.handler(request('POST', '/tasks', [{ title: 'x' }]));
  assert.equal(arrayBody.status, 400);
  assert.equal(arrayBody.body.error.code, 'INVALID_BODY');

  const stringBody = await f.handler({ method: 'POST', pathname: '/tasks', body: 'nope', query: new URLSearchParams() });
  assert.equal(stringBody.status, 400);
  assert.equal(stringBody.body.error.code, 'INVALID_BODY');

  const unknown = await f.handler(request('GET', '/nope'));
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.error.code, 'NOT_FOUND');
});

test('the task and worktree gates need an approval id that is only consumed once', async () => {
  const f = fixture();
  const created = await f.handler(request('POST', '/tasks', { title: 'x', description: 'd', approval: 'full' }));
  const id = created.body.task.id;
  const gated = await f.handler(request('POST', '/tasks/start', { id }));
  const approvalId = gated.body.pendingApproval.id;

  f.approvals.decide(approvalId, 'approved', 'user');
  const consumed = f.approvals.consume(approvalId);
  assert.equal(consumed.usedAt, 10_000);
  // A used approval no longer counts: the route queues a fresh one.
  const regated = await f.handler(request('POST', '/tasks/start', { id }));
  assert.ok(regated.body.pendingApproval);
  assert.notEqual(regated.body.pendingApproval.id, approvalId);
  assert.equal(f.tasks.calls.start.length, 0);
});

test('the additive worktree wiring runs a task in its checkout and refuses a gone one', async () => {
  const sections = makeSections();
  const calls = [];
  const workers = {
    async start(input) {
      calls.push(input);
      return { id: 'worker-1', status: 'done', lastOutput: 'ok', sessionId: 'sess-1', error: null };
    },
  };
  const worktrees = {
    records: new Map(),
    get(id) {
      return this.records.has(id) ? clone(this.records.get(id)) : null;
    },
  };
  const board = createTasks({ store: sections, workers, worktrees, now: () => 1000 });

  const task = board.create({ title: 'isolated', description: 'do the work', cwd: 'C:\\shared', worktreeId: 'wt-1' });
  await assert.rejects(() => board.start(task.id), /worktree is missing/);
  assert.equal(calls.length, 0, 'no worker turns without the checkout');

  worktrees.records.set('wt-1', { id: 'wt-1', path: 'C:\\repo-wt', branch: 'agent-hub/x', status: 'active' });
  const started = await board.start(task.id);
  assert.equal(started.stage, 'review');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cwd, 'C:\\repo-wt', 'the worktree path wins over task.cwd');

  const other = board.create({ title: 'gone', description: 'do the work', worktreeId: 'wt-2' });
  worktrees.records.set('wt-2', { id: 'wt-2', path: 'C:\\repo-wt-2', branch: 'agent-hub/y', status: 'removed' });
  await assert.rejects(() => board.start(other.id), /worktree is removed/);
  assert.equal(calls.length, 1);

  // Without a worktreeId nothing changes: the plain cwd is used.
  const plain = board.create({ title: 'plain', description: 'do the work', cwd: 'C:\\shared' });
  const plainStarted = await board.start(plain.id);
  assert.equal(plainStarted.stage, 'review');
  assert.equal(calls.at(-1).cwd, 'C:\\shared');
});

test('overview reconciles a wait:false task whose worker has finished', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-routes-sync-'));
  const store = createStore({ file: path.join(dir, 'state.json'), now: () => 1000 });
  const worker = {
    id: 'worker-1',
    name: 'Claude worker',
    agent: 'claude',
    model: 'default',
    status: 'running',
    turns: 0,
    sessionId: null,
    lastOutput: '',
    liveOutput: '',
    error: null,
    approval: 'ask',
    taskId: null,
  };
  const workers = {
    started: [],
    async start(options) {
      this.started.push(clone(options));
      return clone(worker);
    },
    async followup() {
      return clone(worker);
    },
    read(id) {
      return id === worker.id ? clone(worker) : null;
    },
    cancel() {
      return clone(worker);
    },
    list() {
      return [clone(worker)];
    },
  };
  const detector = {
    async snapshot() { return { claude: { installed: true, path: 'C:\\tools\\claude.cmd' } }; },
    async checkUpdates() { return this.snapshot(); },
    get() { return { installed: true, path: 'C:\\tools\\claude.cmd' }; },
  };
  const runner = { cancel() { return false; } };
  const tasks = createTasks({ store, workers, now: () => 1000 });
  const handler = createRouteHandler({ store, detector, runner, tasks, now: () => 1234 });

  const created = await handler(request('POST', '/tasks', {
    title: 'wait false',
    description: 'finish this turn',
    approval: 'ask',
  }));
  const id = created.body.task.id;
  const started = await handler(request('POST', '/tasks/start', { id, wait: false }));
  assert.equal(started.body.task.stage, 'in_progress');
  assert.equal(started.body.task.workerId, worker.id);

  // The worker finishes after the POST returned; the next overview poll must
  // move the task to review without a manual /tasks/sync call.
  worker.status = 'idle';
  worker.turns = 1;
  worker.sessionId = 'sess-1';
  worker.lastOutput = 'DONE';

  const overview = await handler(request('GET', '/overview'));
  assert.equal(overview.status, 200);
  const task = overview.body.tasks.find((item) => item.id === id);
  assert.equal(task.stage, 'review');
  assert.equal(task.error, null);
  assert.equal(task.runs[0].status, 'done');
  assert.equal(task.runs[0].outputPreview, 'DONE');

  // Idempotent: a second poll does not add another run or another sync effect.
  const again = await handler(request('GET', '/overview'));
  const same = again.body.tasks.find((item) => item.id === id);
  assert.equal(same.runs.length, 1);
  assert.equal(same.stage, 'review');
});

test('/defaults stores providerId and /overview exposes it', async () => {
  const f = fixture();
  assert.equal((await f.handler(request('GET', '/overview'))).body.defaults.providerId, null, 'legacy default');

  const saved = await f.handler(request('POST', '/defaults', { providerId: 'glm' }));
  assert.equal(saved.status, 200);
  assert.equal(saved.body.defaults.providerId, 'glm');
  assert.equal(saved.body.defaults.agent, 'claude');
  assert.equal(f.store.get().defaults.providerId, 'glm');

  const overview = await f.handler(request('GET', '/overview'));
  assert.equal(overview.body.defaults.providerId, 'glm');

  // Switching the agent in the same patch clears a row it does not own.
  const switched = await f.handler(request('POST', '/defaults', { agent: 'codex' }));
  assert.equal(switched.body.defaults.agent, 'codex');
  assert.equal(switched.body.defaults.providerId, null);

  const unknown = await f.handler(request('POST', '/defaults', { providerId: 'not-a-provider' }));
  assert.equal(unknown.status, 200);
  assert.equal(unknown.body.defaults.providerId, null, 'an unknown row is nulled, never a 400');
});

test('/tasks accepts providerId on create and update', async () => {
  const f = fixture();

  const created = await f.handler(request('POST', '/tasks', {
    title: 'GLM work',
    description: 'Do GLM work',
    agent: 'claude',
    providerId: 'glm',
  }));
  assert.equal(created.status, 200);
  assert.equal(created.body.task.providerId, 'glm');
  assert.equal(f.tasks.calls.create.at(-1).providerId, 'glm');

  const updated = await f.handler(request('PUT', '/tasks', { id: created.body.task.id, providerId: 'mimo' }));
  assert.equal(updated.status, 200);
  assert.deepEqual(f.tasks.calls.update.at(-1), { id: created.body.task.id, patch: { providerId: 'mimo' } });

  const cleared = await f.handler(request('PUT', '/tasks', { id: created.body.task.id, providerId: null }));
  assert.deepEqual(f.tasks.calls.update.at(-1), { id: created.body.task.id, patch: { providerId: null } });
  assert.equal(cleared.status, 200);
});

test('/architect/start forwards providerId to the external architect', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-routes-p5-arch-'));
  const store = createStore({ file: path.join(dir, 'state.json'), now: () => 1000 });
  const detector = { async snapshot() { return {}; }, get() { return undefined; } };
  const calls = [];
  const architect = {
    async start(input) {
      calls.push(clone(input));
      return { ok: true, output: 'planned', providerId: input.providerId ?? null };
    },
  };
  const handler = createRouteHandler({ store, detector, runner: { cancel() { return false; } }, architect, now: () => 1234 });

  const answer = await handler(request('POST', '/architect/start', { goal: 'ship it', providerId: 'glm' }));
  assert.equal(answer.status, 200);
  assert.equal(calls[0].goal, 'ship it');
  assert.equal(calls[0].providerId, 'glm');
  assert.equal(answer.body.architect.providerId, 'glm');
});

test('the real architect applies the provider environment without touching the prompt', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-routes-p5-arch-env-'));
  const store = createStore({ file: path.join(dir, 'state.json'), now: () => 1000 });
  const secrets = createSecrets({ file: path.join(dir, 'secrets.json'), env: {} });
  secrets.set('ZAI_API_KEY', 'zai-secret');
  const calls = [];
  const runner = {
    async run(input) {
      calls.push(input);
      return { ok: true, output: 'plan', sessionId: null, durationMs: 1 };
    },
  };
  const architect = createArchitect({
    store,
    runner,
    detector: { get() { return { installed: true, path: 'C:\bin\claude.cmd' }; } },
    mcp: { ready: Promise.resolve({ url: 'http://127.0.0.1:1/mcp' }), file: path.join(dir, 'mcp.json'), tools: new Map() },
    secrets,
    now: () => 5,
  });

  const glm = await architect.start({ goal: 'plan the GLM work', providerId: 'glm' });
  assert.equal(glm.providerId, 'glm');
  assert.equal(calls[0].env.ANTHROPIC_BASE_URL, 'https://api.z.ai/api/anthropic');
  assert.equal(calls[0].env.ANTHROPIC_AUTH_TOKEN, 'zai-secret');
  assert.equal(calls[0].env.ZAI_API_KEY, 'zai-secret');
  assert.equal(calls[0].prompt.includes('zai-secret'), false, 'the key never enters the prompt');
  assert.equal(JSON.stringify(glm).includes('zai-secret'), false, 'nor the returned record');

  // Owned by another harness / unknown: the Claude row is used, nothing throws.
  const foreign = await architect.start({ goal: 'plan', providerId: 'opencode' });
  assert.equal(foreign.providerId, 'claude');
  assert.equal(calls[1].env.ANTHROPIC_AUTH_TOKEN, undefined);

  const unknown = await architect.start({ goal: 'plan', providerId: 'not-a-provider' });
  assert.equal(unknown.ok, true);
  assert.equal(unknown.providerId, 'claude');
});

test('a task providerId reaches the real worker runner and survives a followup', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-routes-p5-worker-env-'));
  const store = createStore({ file: path.join(dir, 'state.json'), now: () => 1000 });
  const secrets = createSecrets({ file: path.join(dir, 'secrets.json'), env: {} });
  secrets.set('ZAI_API_KEY', 'zai-secret');
  const calls = [];
  const runner = {
    async run(input) {
      calls.push(input);
      return {
        id: input.id,
        ok: true,
        output: `answer ${calls.length}`,
        sessionId: 'native-1',
        exitCode: 0,
        stderr: '',
        durationMs: 5,
        truncated: false,
        timedOut: false,
        cancelled: false,
      };
    },
    cancel() { return true; },
  };
  const detector = { get(id) { return id === 'claude' ? { installed: true, path: 'C:\bin\claude.cmd' } : undefined; } };
  const accounts = {
    pick() { return null; },
    listProvider() { return []; },
    envFor() { return {}; },
    touch() {},
    recordUsage() {},
    markLimited() {},
  };
  const workers = createWorkers({ store, detector, runner, secrets, accounts, now: () => 2000 });
  const tasks = createTasks({ store, workers, now: () => 1000 });

  const task = tasks.create({ title: 'GLM work', description: 'Do the GLM work', agent: 'claude', providerId: 'glm' });
  const started = await tasks.start(task.id);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].env.ANTHROPIC_BASE_URL, 'https://api.z.ai/api/anthropic');
  assert.equal(calls[0].env.ANTHROPIC_AUTH_TOKEN, 'zai-secret');
  assert.equal(store.getWorker(started.workerId).providerId, 'glm', 'stored on the worker record');

  // The follow-up resumes the same native session with the stored provider row.
  await tasks.start(task.id);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].resumeSessionId, 'native-1');
  assert.equal(calls[1].env.ANTHROPIC_AUTH_TOKEN, 'zai-secret', 'a followup reuses the stored providerId');
  workers.dispose();
});

/* ------------------------------------------------------------- usage limits */

function claudeConfig(folder, credential) {
  const config = path.join(folder, '.claude');
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, '.credentials.json'), JSON.stringify(credential), 'utf8');
  return config;
}

function claudeCredential(overrides = {}) {
  return {
    claudeAiOauth: {
      accessToken: 'synthetic-token',
      refreshToken: 'never-returned',
      expiresAt: 9_000_000,
      scopes: ['user:profile', 'user:inference'],
      subscriptionType: 'max',
      ...overrides,
    },
  };
}

test('usage reads Claude with an injected clock and fetch, then caches by TTL', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-usage-claude-'));
  const config = claudeConfig(dir, claudeCredential());
  const clock = { at: 1_000_000 };
  const calls = [];
  let payload = {
    five_hour: { utilization: 24.5, resets_at: '2026-09-23T01:00:00Z' },
    seven_day: { utilization: null },
  };
  const usage = createUsage({
    env: { CLAUDE_CONFIG_DIR: config },
    now: () => clock.at,
    providers: ['claude'],
    fetchImpl: async (url, init) => {
      calls.push({ url, headers: init.headers });
      return { status: 200, text: async () => JSON.stringify(payload) };
    },
  });

  const before = usage.cached();
  assert.equal(before.providers.claude.known, true);
  assert.equal(before.providers.claude.status, 'unchecked');
  assert.deepEqual(before.providers.claude.windows, []);
  assert.equal(before.providers.claude.limits.fiveHour, undefined);

  const first = (await usage.snapshot()).providers.claude;
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.anthropic.com/api/oauth/usage');
  assert.equal(first.known, true);
  assert.equal(first.status, 'ready');
  assert.equal(first.plan, 'Max');
  assert.equal(first.limits.fiveHour.usedPercent, 24.5);
  assert.equal(first.limits.fiveHour.resetsAt, Date.parse('2026-09-23T01:00:00Z'));
  assert.equal(first.limits.weekly, undefined, 'an unknown window is omitted, never zero');
  assert.equal(first.limits.resetAt, Date.parse('2026-09-23T01:00:00Z'));
  assert.equal(first.resetAt, first.limits.resetAt);
  assert.equal(first.rateLimited, false);
  assert.equal(first.lastError, null);
  assert.equal(first.source, 'Claude Code login · local credential file');
  assert.equal(first.checkedAt, 1_000_000);

  // Within the TTL nothing is fetched again, and the cache says so.
  await usage.snapshot();
  clock.at += 30_000;
  const cached = await usage.snapshot();
  assert.equal(calls.length, 1);
  assert.equal(cached.providers.claude.fromCache, true);
  assert.equal(cached.providers.claude.fresh, true);

  // Past the TTL the next read fetches; an exhausted window is rate limited.
  clock.at += 40_000;
  payload = {
    five_hour: { utilization: 24.5, resets_at: '2026-09-23T01:00:00Z' },
    seven_day: { utilization: 100, resets_at: '2026-09-27T01:00:00Z' },
  };
  const second = (await usage.snapshot()).providers.claude;
  assert.equal(calls.length, 2);
  assert.equal(second.rateLimited, true);
  assert.equal(second.limits.weekly.usedPercent, 100);
  assert.equal(second.limits.resetAt, Date.parse('2026-09-23T01:00:00Z'), 'the earliest reset wins');

  // `force` bypasses the normal TTL but still coalesces for ten seconds.
  clock.at += 5_000;
  await usage.snapshot({ force: true });
  assert.equal(calls.length, 2);
  clock.at += 11_000;
  await usage.snapshot({ force: true });
  assert.equal(calls.length, 3);

  const serialized = JSON.stringify(usage.cached());
  assert.equal(serialized.includes('synthetic-token'), false, 'a token never reaches a snapshot');
  assert.equal(serialized.includes('never-returned'), false);
});

test('usage reports known:false when a provider has no source and never invents numbers', async () => {
  const usage = createUsage({
    env: {},
    providers: ['grok', 'mimo', 'not-an-agent'],
    fetchImpl: async () => { throw new Error('a fetch must not happen'); },
    runCommand: () => { throw new Error('a command must not run'); },
  });
  const snapshot = await usage.snapshot();
  for (const id of ['grok', 'mimo', 'not-an-agent']) {
    const entry = snapshot.providers[id];
    assert.equal(entry.known, false, `${id} has no source here`);
    assert.deepEqual(entry.windows, []);
    assert.equal(entry.rateLimited, false);
    assert.equal(entry.resetAt, null);
    assert.equal(entry.limits.fiveHour, undefined);
    assert.equal(entry.limits.weekly, undefined);
  }
  assert.match(snapshot.providers.grok.message, /dashboard/i);
});

test('usage respects the default harness configuration and drops an invalidated in-flight Claude snapshot', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-usage-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = claudeConfig(dir, claudeCredential());
  const fetchStarted = Promise.withResolvers();
  const oldResult = Promise.withResolvers();
  let calls = 0;
  const usage = createUsage({
    env: { CLAUDE_CONFIG_DIR: path.join(dir, 'unused') },
    environmentFor: () => ({ CLAUDE_CONFIG_DIR: config }),
    now: () => 1_000_000,
    providers: ['claude'],
    fetchImpl: async () => {
      calls += 1;
      fetchStarted.resolve();
      return oldResult.promise;
    },
  });
  const previous = usage.get('claude');
  await fetchStarted.promise;
  fs.writeFileSync(path.join(config, 'settings.json'), JSON.stringify({ env: {
    ANTHROPIC_BASE_URL: 'https://configured.example.invalid',
  } }));
  usage.invalidate('claude');
  const replacement = await usage.get('claude');
  assert.equal(replacement.status, 'unavailable');
  assert.deepEqual(replacement.windows, []);
  oldResult.resolve({ status: 200, text: async () => '{"five_hour":{"utilization":85}}' });
  assert.equal((await previous).windows[0].usedPercent, 85);
  assert.equal(usage.cached().providers.claude.status, 'unavailable');
  assert.equal(calls, 1);
});

test('usage reads Codex through the injected probe and omits what it did not report', async () => {
  const requests = [];
  const stdout = [
    JSON.stringify({ jsonrpc: '2.0', id: 2, result: { account: { type: 'chatgpt', planType: 'plus', email: 'PRIVATE@example.com' } } }),
    JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      result: { rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1_800_576_000 }, secondary: { usedPercent: 40, windowDurationMins: 10_080 } } },
    }),
  ].join('\n');
  const usage = createUsage({
    env: {},
    now: () => 1_000_000,
    providers: ['codex'],
    runCommand: async (request_) => { requests.push(request_); return { stdout }; },
  });
  const snapshot = await usage.snapshot();
  const codex = snapshot.providers.codex;
  assert.equal(requests.length, 1);
  assert.equal(requests[0].command, 'codex');
  assert.match(requests[0].stdin, /account\/rateLimits\/read/);
  assert.equal(codex.known, true);
  assert.equal(codex.status, 'ready');
  assert.equal(codex.plan, 'Plus');
  assert.equal(codex.limits.fiveHour.usedPercent, 100);
  assert.equal(codex.limits.fiveHour.resetsAt, 1_800_576_000_000);
  assert.equal(codex.limits.weekly.usedPercent, 40);
  assert.equal(codex.limits.weekly.resetsAt, null, 'a missing reset stays null');
  assert.equal(codex.rateLimited, true);
  assert.equal(codex.limits.resetAt, 1_800_576_000_000);
  assert.equal(JSON.stringify(snapshot).includes('PRIVATE@example.com'), false);

  // No probe injected: the source is known but nothing is claimed.
  const bare = await createUsage({ env: {}, providers: ['codex'], fetchImpl: null }).snapshot();
  assert.equal(bare.providers.codex.known, true);
  assert.deepEqual(bare.providers.codex.windows, []);
  assert.equal(bare.providers.codex.limits.resetAt, null);
  assert.equal(bare.providers.codex.lastError, null);
});

test('a failed usage read is an error or keeps the last numbers as stale, and never throws', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-usage-offline-'));
  const config = claudeConfig(dir, claudeCredential());
  const clock = { at: 1_000_000 };
  const usage = createUsage({
    env: { CLAUDE_CONFIG_DIR: config },
    now: () => clock.at,
    providers: ['claude'],
    fetchImpl: async () => { throw new Error('offline'); },
  });

  const failed = (await usage.snapshot()).providers.claude;
  assert.equal(failed.status, 'error');
  assert.ok(failed.lastError);
  assert.deepEqual(failed.windows, []);
  assert.equal(failed.resetAt, null);

  const good = createUsage({
    env: { CLAUDE_CONFIG_DIR: config },
    now: () => clock.at,
    providers: ['claude'],
    fetchImpl: async () => ({ status: 200, text: async () => JSON.stringify({ five_hour: { utilization: 9 } }) }),
  });
  const ready = (await good.snapshot()).providers.claude;
  assert.equal(ready.status, 'ready');
  assert.equal(ready.limits.fiveHour.resetsAt, null);

  // Same manager, the vendor goes away: the last numbers survive, marked stale.
  let up = true;
  const flaky = createUsage({
    env: { CLAUDE_CONFIG_DIR: config },
    now: () => clock.at,
    providers: ['claude'],
    fetchImpl: async () => {
      if (!up) return { status: 503, text: async () => '' };
      return { status: 200, text: async () => JSON.stringify({ five_hour: { utilization: 9 } }) };
    },
  });
  await flaky.snapshot();
  up = false;
  clock.at += 61_000;
  const stale = (await flaky.snapshot()).providers.claude;
  assert.equal(stale.stale, true);
  assert.equal(stale.windows.length, 1);
  assert.equal(stale.rateLimited, false);
  assert.ok(stale.message);
  assert.equal(stale.lastError, stale.message);
});

test('usage routes serve the cached snapshot and a bounded refresh', async () => {
  const f = fixture();
  const calls = { cached: 0, snapshot: [] };
  const payload = {
    updatedAt: 5,
    providers: {
      claude: {
        provider: 'claude', known: true, status: 'ready', plan: 'Max',
        limits: { fiveHour: { usedPercent: 12, resetsAt: null, label: '5 hours' }, resetAt: null },
        rateLimited: false, resetAt: null, windows: [], lastError: null, message: null, checkedAt: 5,
      },
    },
  };
  const usage = {
    cached() { calls.cached += 1; return clone(payload); },
    async snapshot(options = {}) { calls.snapshot.push(clone(options)); return { ...clone(payload), updatedAt: 9 }; },
  };
  const handler = createRouteHandler({
    store: f.store, detector: f.detector, runner: f.runner, secrets: f.secrets, usage, now: () => 1234,
  });

  const cached = await handler(request('GET', '/usage'));
  assert.equal(cached.status, 200);
  assert.equal(cached.body.ok, true);
  assert.equal(cached.body.usage.providers.claude.limits.fiveHour.usedPercent, 12);
  assert.equal(calls.cached, 1);

  const refreshed = await handler(request('POST', '/usage/refresh', { force: true, providers: ['claude', 7] }));
  assert.equal(refreshed.status, 200);
  assert.deepEqual(calls.snapshot, [{ refresh: true, force: true, providers: ['claude'] }]);
  assert.equal(refreshed.body.usage.updatedAt, 9);

  await handler(request('POST', '/usage/refresh', {}));
  assert.deepEqual(calls.snapshot.at(-1), { refresh: true, force: false }, 'the fake drops undefined options');

  const overview = await handler(request('GET', '/overview'));
  assert.equal(overview.status, 200);
  assert.equal(overview.body.usage.providers.claude.status, 'ready');

  const missing = await f.bareHandler(request('GET', '/usage'));
  assert.equal(missing.status, 500);
  assert.equal(missing.body.error.code, 'INTERNAL');
  assert.match(missing.body.error.message, /usage/);
  assert.equal((await f.bareHandler(request('POST', '/usage/refresh', {}))).status, 500);
});

test('a usage manager that throws cannot break /overview', async () => {
  const f = fixture();
  const usage = {
    cached() { throw new Error('usage exploded'); },
    async snapshot() { throw new Error('usage exploded'); },
  };
  const handler = createRouteHandler({
    store: f.store, detector: f.detector, runner: f.runner, secrets: f.secrets, usage, now: () => 1234,
  });

  const overview = await handler(request('GET', '/overview'));
  assert.equal(overview.status, 200);
  assert.deepEqual(overview.body.usage, { updatedAt: 0, ttlMs: 0, refreshTtlMs: 0, timeoutMs: 0, providers: {} });
  assert.ok(Array.isArray(overview.body.accounts.accounts));

  const refresh = await handler(request('POST', '/usage/refresh', {}));
  assert.equal(refresh.status, 500, 'the failure stays inside its own route');
  assert.equal(refresh.body.error.code, 'INTERNAL');
  assert.match(refresh.body.error.message, /usage exploded/);

  const bare = await f.bareHandler(request('GET', '/overview'));
  assert.deepEqual(bare.body.usage, { updatedAt: 0, ttlMs: 0, refreshTtlMs: 0, timeoutMs: 0, providers: {} });
});

test('account pool routes rotate, select by id and report the pool snapshot', async () => {
  const f = fixture();
  const calls = { rotate: [], use: [], setEnabled: [] };
  const poolState = {
    accounts: [],
    active: { codex: null, claude: null },
    pools: { codex: true, claude: false },
    runs: [],
    rotation: { codex: [], claude: [] },
  };
  const accounts = {
    state() { return clone(poolState); },
    snapshot() { return { codex: { activeId: 'native-codex', accounts: [] }, claude: { activeId: null, accounts: [] } }; },
    rotate(provider, options) {
      calls.rotate.push({ provider, options: clone(options) });
      poolState.active.codex = 'b';
      return { provider, from: 'a', to: 'b', account: { id: 'b' }, held: options.hold === true, reason: 'rotation' };
    },
    use(id) {
      calls.use.push(id);
      poolState.active.codex = id;
      return clone(poolState);
    },
    setEnabled(provider, id, enabled) {
      calls.setEnabled.push({ provider, id, enabled });
      return clone(poolState);
    },
  };
  const handler = createRouteHandler({
    store: f.store, detector: f.detector, runner: f.runner, secrets: f.secrets, accounts, now: () => 1234,
  });

  const rotated = await handler(request('POST', '/accounts/rotate', {
    provider: 'codex', hold: true, resets_at: 5000, window: 'primary', reason: 'limit',
  }));
  assert.equal(rotated.status, 200);
  assert.equal(rotated.body.ok, true);
  assert.equal(rotated.body.rotated.to, 'b');
  assert.deepEqual(calls.rotate, [{
    provider: 'codex',
    options: { hold: true, resetsAt: 5000, window: 'primary', reason: 'limit' },
  }]);
  assert.equal(rotated.body.active.codex, 'b');

  const used = await handler(request('POST', '/accounts/imported-codex/use', {}));
  assert.equal(used.status, 200);
  assert.deepEqual(calls.use, ['imported-codex']);
  assert.equal(used.body.active.codex, 'imported-codex');

  const enabled = await handler(request('POST', '/accounts/enabled', { provider: 'codex', id: 'imported-codex', enabled: false }));
  assert.equal(enabled.status, 200);
  assert.deepEqual(calls.setEnabled, [{ provider: 'codex', id: 'imported-codex', enabled: false }]);

  const pool = await handler(request('GET', '/accounts'));
  assert.equal(pool.status, 200);
  assert.equal(pool.body.pool.codex.activeId, 'native-codex');

  assert.equal((await handler(request('POST', '/accounts/rotate', {}))).status, 400);
  assert.equal((await handler(request('POST', '/accounts/enabled', {}))).status, 400);

  // A manager without the new methods fails only those routes.
  const legacy = createRouteHandler({
    store: f.store,
    detector: f.detector,
    runner: f.runner,
    secrets: f.secrets,
    accounts: { state() { return clone(poolState); }, select() { return clone(poolState); } },
    now: () => 1234,
  });
  const legacyRotate = await legacy(request('POST', '/accounts/rotate', { provider: 'codex' }));
  assert.equal(legacyRotate.status, 500);
  assert.match(legacyRotate.body.error.message, /rotation/);
  assert.equal((await legacy(request('POST', '/accounts/x/use', {}))).status, 500);
  assert.equal((await legacy(request('GET', '/overview'))).status, 200, 'the rest of the overview still renders');
});

/* ------------------------------------------------------- sub-worker roster */

/**
 * The real `createSubagents` over the fixture's real store, with the same
 * `runTurn(worker, { task, dependsOn, parentId })` contract `src/index.js`
 * implements: record the call, settle the row, return the CLI worker.
 */
function makeRoster(store, { settle = true } = {}) {
  const calls = [];
  const holder = { current: null };
  const runTurn = async (worker, args) => {
    calls.push({ worker: clone(worker), args: clone(args) });
    if (settle) holder.current.complete(worker.id, { ok: true });
    return { id: 'worker-cli-1', status: 'idle', lastOutput: `done:${worker.name}` };
  };
  holder.current = createSubagents({ store, now: () => 5000, runTurn });
  return { roster: holder.current, calls };
}

function subagentHandler(f, extra = {}) {
  return createRouteHandler({
    store: f.store,
    detector: f.detector,
    runner: f.runner,
    secrets: f.secrets,
    tasks: f.tasks,
    worktrees: f.worktrees,
    approvals: f.approvals,
    models: f.models,
    coordination: f.coordination,
    ...extra,
    now: () => 1234,
  });
}

test('sub-agent routes spawn, list and report the digest for one parent', async () => {
  const f = fixture();
  const { roster } = makeRoster(f.store);
  const handler = subagentHandler(f, { subagents: roster });

  const empty = await handler(request('GET', '/subagents'));
  assert.equal(empty.status, 200);
  assert.equal(empty.body.ok, true);
  assert.equal(empty.body.parentId, 'architect', 'the architect owns the session roster by default');
  assert.deepEqual(empty.body.subagents, []);
  assert.deepEqual(empty.body.digest, { total: 0, running: 0, ready: 0, blocked: 0, done: 0, failed: 0 });

  const spawned = await handler(request('POST', '/subagents', {
    parent_id: 'worker-1',
    name: 'Docs reader',
    agent: 'codex',
    model: 'gpt-6.2-sol',
    effort: 'high',
    depends_on: [],
  }));
  assert.equal(spawned.status, 200);
  assert.equal(spawned.body.ok, true);
  const row = spawned.body.subagent;
  assert.match(row.id, /^sub-/);
  assert.equal(row.parentId, 'worker-1');
  assert.equal(row.name, 'Docs reader');
  assert.equal(row.provider, 'codex');
  assert.equal(row.model, 'gpt-6.2-sol');
  assert.equal(row.effort, 'high');
  assert.equal(row.status, 'idle');
  assert.deepEqual(row.dependsOn, []);
  assert.deepEqual(spawned.body.digest, { total: 1, running: 0, ready: 1, blocked: 0, done: 0, failed: 0 });
  assert.deepEqual(f.store.getSection('subagents').map((entry) => entry.id), [row.id], 'the real store section holds it');

  const listed = await handler(request('GET', '/subagents', {}, new URLSearchParams({ parent_id: 'worker-1' })));
  assert.equal(listed.status, 200);
  assert.equal(listed.body.parentId, 'worker-1');
  assert.deepEqual(listed.body.subagents.map((entry) => entry.id), [row.id]);
  assert.equal(listed.body.digest.ready, 1);

  const otherParent = await handler(request('GET', '/subagents', {}, new URLSearchParams({ parent_id: 'worker-2' })));
  assert.deepEqual(otherParent.body.subagents, [], 'the roster is per parent');

  // spawn validation is the module's own: a blank name and an unknown agent are 400.
  const nameless = await handler(request('POST', '/subagents', { parent_id: 'worker-1', name: '  ' }));
  assert.equal(nameless.status, 400);
  assert.match(nameless.body.error.message, /name/);
  assert.equal((await handler(request('POST', '/subagents', { parent_id: 'worker-1', name: 'X', agent: 'nope' }))).status, 400);
  assert.equal((await handler(request('POST', '/subagents', { name: 'No parent' }))).status, 200, 'parent defaults to the architect');
  assert.equal((await handler(request('POST', '/subagents', []))).status, 400);
});

test('sub-agent assign, checkpoint, complete and cancel update one row', async () => {
  const f = fixture();
  const { roster } = makeRoster(f.store);
  const handler = subagentHandler(f, { subagents: roster });

  const first = (await handler(request('POST', '/subagents', { parent_id: 'worker-1', name: 'A' }))).body.subagent;
  const second = (await handler(request('POST', '/subagents', {
    parent_id: 'worker-1',
    name: 'B',
    depends_on: [first.id],
  }))).body.subagent;

  const assigned = await handler(request('POST', `/subagents/${first.id}/assign`, { task: 'Read the docs' }));
  assert.equal(assigned.status, 200);
  assert.equal(assigned.body.subagent.status, 'running');
  assert.equal(assigned.body.subagent.task, 'Read the docs');

  const blocked = await handler(request('POST', `/subagents/${second.id}/assign`, { task: 'Then write them' }));
  assert.equal(blocked.body.subagent.status, 'blocked');
  assert.match(blocked.body.subagent.reason, /waiting for dependency/);

  const check = await handler(request('POST', `/subagents/${first.id}/checkpoint`, {
    summary: 'Half read',
    next_steps: 'Finish chapter 2',
    blocker: 'waiting on CI',
  }));
  assert.equal(check.status, 200);
  assert.equal(check.body.subagent.status, 'blocked');
  assert.deepEqual(check.body.subagent.checkpoint, {
    summary: 'Half read',
    nextSteps: 'Finish chapter 2',
    blocker: 'waiting on CI',
  });
  assert.match(check.body.subagent.reason, /^blocker: /);

  const cleared = await handler(request('POST', `/subagents/${first.id}/checkpoint`, {
    summary: 'CI green',
    next: 'Finish chapter 2',
    blocker: '',
  }));
  assert.equal(cleared.body.subagent.status, 'idle', 'clearing the blocker returns it to idle');
  assert.equal(cleared.body.subagent.checkpoint.nextSteps, 'Finish chapter 2', 'next is accepted as next_steps');

  const done = await handler(request('POST', `/subagents/${first.id}/complete`, {}));
  assert.equal(done.status, 200);
  assert.equal(done.body.subagent.status, 'done', 'complete defaults to ok:true');
  assert.equal((await handler(request('POST', `/subagents/${first.id}/complete`, {}))).status, 200, 'a repeat is harmless');

  const unblocked = await handler(request('GET', '/subagents', {}, new URLSearchParams({ parent_id: 'worker-1' })));
  assert.equal(unblocked.body.subagents.find((entry) => entry.id === second.id).status, 'idle', 'a satisfied dependent becomes idle');
  assert.equal(unblocked.body.digest.done, 1);

  const failed = await handler(request('POST', `/subagents/${second.id}/complete`, { ok: false }));
  assert.equal(failed.body.subagent.status, 'failed');
  const badOk = await handler(request('POST', `/subagents/${second.id}/complete`, { ok: 'yes' }));
  assert.equal(badOk.status, 400);
  assert.match(badOk.body.error.message, /ok must be a boolean/);

  const third = (await handler(request('POST', '/subagents', { parent_id: 'worker-1', name: 'C' }))).body.subagent;
  const cancelled = await handler(request('POST', `/subagents/${third.id}/cancel`, { reason: 'not needed' }));
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.subagent.status, 'failed');
  assert.equal(cancelled.body.subagent.reason, 'cancelled: not needed');

  // Unknown ids and blank tasks are the module's errors, mapped to 400.
  assert.equal((await handler(request('POST', '/subagents/sub-nope/assign', { task: 'x' }))).status, 400);
  const blank = await handler(request('POST', `/subagents/${third.id}/assign`, { task: '   ' }));
  assert.equal(blank.status, 400);
  assert.match(blank.body.error.message, /task/);
});

test('sub-agent next starts the oldest ready row through runTurn', async () => {
  const f = fixture();
  const { roster, calls } = makeRoster(f.store);
  const handler = subagentHandler(f, { subagents: roster });

  const nothing = await handler(request('POST', '/subagents/next', { parent_id: 'worker-1' }));
  assert.equal(nothing.status, 200);
  assert.equal(nothing.body.subagent, null);
  assert.equal(nothing.body.worker, null);

  const first = (await handler(request('POST', '/subagents', { parent_id: 'worker-1', name: 'A' }))).body.subagent;
  const second = (await handler(request('POST', '/subagents', {
    parent_id: 'worker-1',
    name: 'B',
    depends_on: [first.id],
  }))).body.subagent;

  const started = await handler(request('POST', '/subagents/next', { parent_id: 'worker-1', task: 'Do the first job' }));
  assert.equal(started.status, 200);
  assert.equal(started.body.ok, true);
  assert.equal(started.body.worker.id, 'worker-cli-1');
  assert.equal(started.body.subagent.id, first.id, 'the oldest ready row runs first');
  assert.equal(started.body.subagent.status, 'done', 'the runner settled it');
  assert.deepEqual(calls, [{
    worker: {
      id: first.id,
      parentId: 'worker-1',
      name: 'A',
      provider: first.provider,
      providerId: first.providerId,
      model: first.model,
      effort: first.effort,
      status: 'running',
      dependsOn: [],
      task: 'Do the first job',
      reason: null,
      approval: 'ask',
      checkpoint: null,
      updatedAt: 5000,
    },
    args: { task: 'Do the first job', dependsOn: [], parentId: 'worker-1' },
  }]);

  // The second row is now ready (its dependency is done) and runs with its own task.
  const next = await handler(request('POST', '/subagents/next', { parent_id: 'worker-1', task: 'Second job' }));
  assert.equal(next.body.subagent.id, second.id, 'a satisfied dependency releases the next row');
  assert.equal(next.body.subagent.task, 'Second job');

  // A blank task is the module's error; without runTurn the route says so.
  await handler(request('POST', '/subagents', { parent_id: 'worker-9', name: 'No task' }));
  const blank = await handler(request('POST', '/subagents/next', { parent_id: 'worker-9' }));
  assert.equal(blank.status, 400);
  assert.equal(blank.body.ok, false);
  assert.match(blank.body.error.message, /task/);
  assert.equal((await handler(request('GET', '/subagents', {}, new URLSearchParams({ parent_id: 'worker-9' })))).body.subagents[0].status, 'idle');

  const noRunner = subagentHandler(f, { subagents: createSubagents({ store: f.store, now: () => 5000 }) });
  const unrunnable = await noRunner(request('POST', '/subagents/next', { parent_id: 'worker-9', task: 'Go' }));
  assert.equal(unrunnable.status, 500);
  assert.match(unrunnable.body.error.message, /turns are unavailable/);

  // wait:false returns the assigned row at once and settles it in the background.
  const lateRow = (await handler(request('POST', '/subagents', { parent_id: 'worker-3', name: 'Later' }))).body.subagent;
  const pending = await handler(request('POST', '/subagents/next', {
    parent_id: 'worker-3',
    task: 'In the background',
    wait: false,
  }));
  assert.equal(pending.status, 200);
  assert.equal(pending.body.pending, true);
  assert.equal(pending.body.subagent.id, lateRow.id);
  assert.equal(pending.body.subagent.status, 'running');
  await new Promise((resolve) => setImmediate(resolve));
  const settled = await handler(request('GET', '/subagents', {}, new URLSearchParams({ parent_id: 'worker-3' })));
  assert.equal(settled.body.subagents[0].status, 'done', 'the detached runner still settles the row');

  // A runner that throws keeps the 200 shape and reports the error.
  const throwing = createSubagents({
    store: f.store,
    now: () => 5000,
    runTurn: async () => { throw new Error('runner exploded'); },
  });
  const boom = (await handler(request('POST', '/subagents', { parent_id: 'worker-4', name: 'Boom' }))).body.subagent;
  const exploded = await subagentHandler(f, { subagents: throwing })(
    request('POST', '/subagents/next', { parent_id: 'worker-4', task: 'Explode' }),
  );
  assert.equal(exploded.status, 200);
  assert.equal(exploded.body.worker, null);
  assert.match(exploded.body.error, /runner exploded/);
  assert.equal(exploded.body.subagent.id, boom.id);
});

test('overview carries the sub-agent digest and a broken roster fails only its routes', async () => {
  const f = fixture();
  const { roster } = makeRoster(f.store);
  const handler = subagentHandler(f, { subagents: roster });
  await handler(request('POST', '/subagents', { parent_id: 'worker-1', name: 'A' }));
  await handler(request('POST', '/subagents', { parent_id: 'worker-1', name: 'B' }));

  const overview = await handler(request('GET', '/overview'));
  assert.equal(overview.status, 200);
  assert.deepEqual(overview.body.subagents, { total: 0, running: 0, ready: 0, blocked: 0, done: 0, failed: 0 });

  const scoped = await handler(request('GET', '/overview', {}, new URLSearchParams({ parent_id: 'worker-1' })));
  assert.equal(scoped.body.subagents.total, 2);
  assert.equal(scoped.body.subagents.ready, 2);

  const broken = {
    roster() { throw new Error('roster exploded'); },
    digest() { throw new Error('digest exploded'); },
    spawn() { throw new Error('spawn exploded'); },
    assign() { throw new Error('assign exploded'); },
    checkpoint() { throw new Error('checkpoint exploded'); },
    complete() { throw new Error('complete exploded'); },
    cancel() { throw new Error('cancel exploded'); },
    nextReady() { throw new Error('next exploded'); },
    turnInput() { throw new Error('turnInput exploded'); },
    runTurn: async () => null,
  };
  const brokenHandler = subagentHandler(f, { subagents: broken });
  for (const [method, pathname, body] of [
    ['GET', '/subagents', {}],
    ['POST', '/subagents', { parent_id: 'worker-1', name: 'X' }],
    ['POST', '/subagents/next', { parent_id: 'worker-1' }],
    ['POST', '/subagents/sub-1/assign', { task: 'x' }],
    ['POST', '/subagents/sub-1/checkpoint', { summary: 's', next_steps: 'n' }],
    ['POST', '/subagents/sub-1/complete', {}],
    ['POST', '/subagents/sub-1/cancel', {}],
  ]) {
    const answer = await brokenHandler(request(method, pathname, body));
    assert.equal(answer.status, 500, `${method} ${pathname} should report 500`);
    assert.equal(answer.body.error.code, 'INTERNAL');
  }
  const stillThere = await brokenHandler(request('GET', '/overview'));
  assert.equal(stillThere.status, 200, 'the overview tolerates a broken roster');
  assert.deepEqual(stillThere.body.subagents, { total: 0, running: 0, ready: 0, blocked: 0, done: 0, failed: 0 });
  assert.equal((await brokenHandler(request('GET', '/health'))).status, 200);
  assert.equal((await brokenHandler(request('GET', '/tasks'))).status, 200);
});

/* --------------------------------------------------------- agent releases */

/** What /updates and /overview report before any check has run. */
const EMPTY_RELEASES = { checkedAt: 0, agents: {} };

test('GET /updates serves the cached snapshot and /overview carries it', async () => {
  const f = fixture();

  const cached = await f.handler(request('GET', '/updates'));
  assert.equal(cached.status, 200);
  assert.equal(cached.body.ok, true);
  assert.deepEqual(cached.body.updates, EMPTY_RELEASES);

  await f.handler(request('POST', '/updates/check', { force: true }));
  const listed = await f.handler(request('GET', '/updates'));
  assert.equal(listed.status, 200);
  assert.equal(listed.body.updates.checkedAt, 900);
  assert.equal(listed.body.updates.agents.claude.latest, '2.2.0');
  assert.equal(listed.body.updates.agents.claude.kind, 'npm');

  const overview = await f.handler(request('GET', '/overview'));
  assert.equal(overview.status, 200);
  assert.deepEqual(overview.body.updates, f.updates.snapshot, 'overview reports the same cached snapshot');

  // Without a manager the block is zeros, not a 500 and not a missing key.
  const bare = await f.bareHandler(request('GET', '/overview'));
  assert.equal(bare.status, 200);
  assert.deepEqual(bare.body.updates, EMPTY_RELEASES);
  const missing = await f.bareHandler(request('GET', '/updates'));
  assert.equal(missing.status, 500);
  assert.equal(missing.body.error.code, 'INTERNAL');
  assert.match(missing.body.error.message, /updates are unavailable/);
});

test('POST /updates/check forwards a real force flag and answers the fresh snapshot', async () => {
  const f = fixture();

  const plain = await f.handler(request('POST', '/updates/check', {}));
  assert.equal(plain.status, 200);
  assert.equal(plain.body.ok, true);
  assert.deepEqual(f.updates.calls.check, [{ force: false }]);
  assert.equal(plain.body.updates.agents.claude.updateAvailable, true);

  const forced = await f.handler(request('POST', '/updates/check', { force: true }));
  assert.equal(forced.status, 200);
  assert.deepEqual(f.updates.calls.check, [{ force: false }, { force: true }]);

  // Only a boolean true forces: a truthy string is not a cache override.
  await f.handler(request('POST', '/updates/check', { force: 'yes' }));
  assert.deepEqual(f.updates.calls.check.at(-1), { force: false });

  assert.equal((await f.handler(request('PUT', '/updates/check', { force: true }))).status, 405);
  const bare = await f.bareHandler(request('POST', '/updates/check', {}));
  assert.equal(bare.status, 500);
  assert.match(bare.body.error.message, /updates are unavailable/);
});

test('a release check that outlives the route bound answers with the cache', async () => {
  const f = fixture();
  await f.handler(request('POST', '/updates/check', { force: true }));
  const cached = f.updates.snapshot;

  let settle = null;
  const slow = {
    state() { return clone(cached); },
    check() {
      return new Promise((resolve) => {
        settle = () => resolve({ checkedAt: 9999, agents: {} });
      });
    },
    async install() { throw new Error('not used'); },
  };
  const handler = createRouteHandler({
    store: f.store,
    detector: f.detector,
    runner: f.runner,
    secrets: f.secrets,
    updates: slow,
    updatesCheckTimeoutMs: 10,
    now: () => 1234,
  });

  const answer = await handler(request('POST', '/updates/check', { force: true }));
  assert.equal(answer.status, 200, 'a slow vendor feed must not hold the request open');
  assert.equal(answer.body.ok, true);
  assert.equal(answer.body.pending, true);
  assert.deepEqual(answer.body.updates, cached, 'the cached snapshot is the answer');

  // The pass keeps running in the background and settles nothing else here.
  assert.equal(typeof settle, 'function');
  settle();
  await new Promise((resolve) => setImmediate(resolve));
});

test('POST /updates/install validates agent_id and forwards install()', async () => {
  const f = fixture();

  const installed = await f.handler(request('POST', '/updates/install', { agent_id: ' claude ' }));
  assert.equal(installed.status, 200);
  assert.equal(installed.body.ok, true);
  assert.deepEqual(f.updates.calls.install, ['claude']);
  assert.deepEqual(installed.body.result, {
    ok: true,
    from: '2.1.0',
    to: '2.2.0',
    commands: [{ command: 'npm', args: ['install', '--global', 'x@2.2.0'] }],
    error: null,
  });

  // install()'s own refusal is still a 200 with its own result.
  const refused = await f.handler(request('POST', '/updates/install', { agent_id: 'nope' }));
  assert.equal(refused.status, 200);
  assert.equal(refused.body.ok, true);
  assert.equal(refused.body.result.ok, false);
  assert.equal(refused.body.result.error, 'unknown agent');

  for (const body of [{}, { agent_id: '' }, { agent_id: '   ' }, { agent_id: 42 }, { agent_id: null }]) {
    const answer = await f.handler(request('POST', '/updates/install', body));
    assert.equal(answer.status, 400, `${JSON.stringify(body)} is refused`);
    assert.equal(answer.body.error.code, 'INVALID_BODY');
    assert.match(answer.body.error.message, /agent_id is required/);
  }
  assert.equal(f.updates.calls.install.length, 2, 'a blank id never reaches the manager');

  assert.equal((await f.handler(request('PUT', '/updates/install', { agent_id: 'claude' }))).status, 405);
  assert.equal((await f.bareHandler(request('POST', '/updates/install', { agent_id: 'claude' }))).status, 500);
});

test('a broken updates manager fails only its own routes', async () => {
  const f = fixture();
  const broken = {
    state() { throw new Error('release manager exploded'); },
    async check() { throw new Error('release check exploded'); },
    async install() { throw new Error('release install exploded'); },
  };
  const handler = createRouteHandler({
    store: f.store,
    detector: f.detector,
    runner: f.runner,
    secrets: f.secrets,
    updates: broken,
    now: () => 1234,
  });

  const state = await handler(request('GET', '/updates'));
  assert.equal(state.status, 500);
  assert.equal(state.body.error.code, 'INTERNAL');
  assert.match(state.body.error.message, /release manager exploded/);

  const check = await handler(request('POST', '/updates/check', {}));
  assert.equal(check.status, 500);
  assert.match(check.body.error.message, /release check exploded/);

  const install = await handler(request('POST', '/updates/install', { agent_id: 'claude' }));
  assert.equal(install.status, 500);
  assert.match(install.body.error.message, /release install exploded/);

  // Everything else keeps answering, with the release block at zero.
  const overview = await handler(request('GET', '/overview'));
  assert.equal(overview.status, 200);
  assert.equal(overview.body.ok, true);
  assert.deepEqual(overview.body.updates, EMPTY_RELEASES);
  assert.equal((await handler(request('GET', '/health'))).status, 200);
});

test('the real release module reads and writes the shipped store through the routes', async () => {
  const f = fixture();
  // Manual-kind rows never touch a network or a process, so this proves the
  // store section, the module and the three routes fit together for real.
  const updates = createUpdates({
    store: f.store,
    detect: (id) => ({ installed: id === 'claude', version: '2.1.0', path: 'C:\tools\claude.cmd', error: null }),
    catalog: [
      { id: 'claude', name: 'Claude Code', command: 'claude', versionArgs: ['--version'], adapter: 'claude', update: { kind: 'manual' } },
      { id: 'codex', name: 'Codex', command: 'codex', versionArgs: ['--version'], adapter: 'codex', update: { kind: 'manual' } },
    ],
    fetchImpl: null,
    now: () => 111,
  });
  const handler = createRouteHandler({
    store: f.store,
    detector: f.detector,
    runner: f.runner,
    secrets: f.secrets,
    updates,
    now: () => 1234,
  });

  const before = await handler(request('GET', '/updates'));
  assert.deepEqual(before.body.updates, { checkedAt: null, agents: {} }, 'the shipped slot starts empty');

  const checked = await handler(request('POST', '/updates/check', { force: true }));
  assert.equal(checked.status, 200);
  assert.equal(checked.body.updates.checkedAt, 111);
  assert.deepEqual(Object.keys(checked.body.updates.agents), ['claude'], 'only installed rows are reported');
  const row = checked.body.updates.agents.claude;
  assert.deepEqual(Object.keys(row).sort(), ['checkedAt', 'current', 'error', 'id', 'kind', 'latest', 'updateAvailable']);
  assert.equal(row.current, '2.1.0');
  assert.equal(row.latest, null);
  assert.equal(row.updateAvailable, false);
  assert.equal(row.kind, 'manual');
  assert.equal(row.error, null);

  // The module persisted into the store section, so a reload keeps the row.
  assert.equal(f.store.getSection('updates').agents.claude.current, '2.1.0');
  const reloaded = createStore({ file: path.join(f.dir, 'state.json'), now: () => 2000 });
  assert.equal(reloaded.getSection('updates').checkedAt, 111);

  const overview = await handler(request('GET', '/overview'));
  assert.deepEqual(overview.body.updates, checked.body.updates, 'overview reports the same section-backed snapshot');

  // A second pass inside the throttle answers from the cache (no probe, same stamp).
  const cached = await handler(request('POST', '/updates/check', {}));
  assert.equal(cached.status, 200);
  assert.deepEqual(cached.body.updates, checked.body.updates);
});
