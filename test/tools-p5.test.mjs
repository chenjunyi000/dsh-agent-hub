/**
 * Tools tests for the seven grouped P5 tools (tasks, worktrees, approvals,
 * models, team notes, team messages, worker checkpoint).
 *
 * `ctx.tools.register` is captured into an array, the managers are injected
 * fakes and only `createApprovals` is the real module so the two approval gates
 * exercise real dedupe/consume semantics. No network, no git, no child
 * processes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../src/store.js';
import { createApprovals } from '../src/approvals.js';
import { registerTools } from '../src/tools.js';
import { DEFAULT_PROVIDERS } from '../src/providers.js';
import { createSubagents } from '../src/subagents.js';

const P5_TOOLS = [
  'agent_hub_approvals',
  'agent_hub_checkpoint_worker',
  'agent_hub_models',
  'agent_hub_tasks',
  'agent_hub_team_messages',
  'agent_hub_team_notes',
  'agent_hub_worktrees',
];

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

/* ------------------------------------------------------------------ fakes */

function makeSections() {
  const map = new Map();
  return {
    map,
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
  const calls = { list: [], create: [], update: [], start: [], sync: [], settle: [], reopen: [], stop: [] };
  let counter = 0;
  return {
    records,
    calls,
    seed(task) {
      records.set(task.id, clone(task));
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
        ...clone(input),
      };
      records.set(task.id, task);
      return clone(task);
    },
    update(id, patch) {
      calls.update.push({ id, patch: clone(patch) });
      const task = records.get(id);
      if (!task) return null;
      const next = { ...task, ...clone(patch) };
      records.set(id, next);
      return clone(next);
    },
    list(options = {}) {
      calls.list.push(clone(options));
      return [...records.values()].map((task) => clone(task));
    },
    get(id) {
      return records.has(id) ? clone(records.get(id)) : null;
    },
    async start(id, options = {}) {
      calls.start.push({ id, options });
      const task = records.get(id);
      if (!task) throw new Error('unknown task');
      const next = { ...task, stage: 'in_progress', error: null };
      records.set(id, next);
      return clone(next);
    },
    sync(id) {
      calls.sync.push(id);
      return records.has(id) ? clone(records.get(id)) : null;
    },
    settle(id) {
      calls.settle.push(id);
      const task = records.get(id);
      if (!task) throw new Error('unknown task');
      const next = { ...task, stage: 'completed' };
      records.set(id, next);
      return clone(next);
    },
    reopen(id) {
      calls.reopen.push(id);
      const task = records.get(id);
      if (!task) throw new Error('unknown task');
      const next = { ...task, stage: 'review' };
      records.set(id, next);
      return clone(next);
    },
    stop(id) {
      calls.stop.push(id);
      const task = records.get(id);
      if (!task) throw new Error('unknown task');
      const next = { ...task, stage: 'in_progress', error: 'stopped' };
      records.set(id, next);
      return clone(next);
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
        taskId: input.taskId ?? null,
        status: 'active',
      };
      records.set(record.id, record);
      return clone(record);
    },
    async status(id) {
      calls.status.push(id);
      return { ok: true, id, exists: true, dirty: false, changes: 0, ahead: 0, merged: true, missing: false };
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
  const catalog = { updatedAt: 7, providers: { openai: { ok: true, models: [{ id: 'gpt-x', name: 'gpt-x', source: 'api' }], fetchedAt: 5, error: null } }, agents: {} };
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
  };
}

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-tools-p5-'));
  const store = createStore({ file: path.join(dir, 'state.json'), now: () => 1000 });
  const detector = {
    async snapshot() { return {}; },
    get() { return undefined; },
  };
  const runner = { async run() { throw new Error('not used'); } };
  const secrets = { get() { return ''; }, set() {}, remove() { return false; }, source() { return 'none'; } };

  const approvals = createApprovals({ store: makeSections(), now: () => 10_000 });
  const tasks = makeTasks();
  const worktrees = makeWorktrees();
  const models = makeModels();
  const coordination = makeCoordination();

  const registered = [];
  const ctx = { tools: { register(tool) { registered.push(tool); } } };
  const registry = registerTools(ctx, {
    store, detector, runner, secrets, tasks, worktrees, approvals, models, coordination,
    now: () => 5000,
  });

  const bare = { tools: [] };
  registerTools({ tools: { register(tool) { bare.tools.push(tool); } } }, { store, detector, runner, secrets });

  return { dir, store, detector, runner, secrets, tasks, worktrees, approvals, models, coordination, registered, registry, bare };
}

function toolOf(list, name) {
  const found = list.find((item) => item.name === name);
  assert.ok(found, `missing tool ${name}`);
  return found;
}

async function run(f, name, args, exec) {
  const answer = await toolOf(f.registered, name).execute(args, exec);
  assert.equal(typeof answer, 'string', `${name} must return one JSON string`);
  return JSON.parse(answer);
}

const exec = () => ({ signal: new AbortController().signal, agent: { session: { header: { cwd: 'C:\\work' } } } });

/**
 * Effort-focused fixture: a fake store carrying `defaults.effort`, a runner that
 * records its input, stub workers and a stub architect. Nothing is spawned.
 */
function makeEffortFixture({ defaults = { agent: 'claude', model: 'default', effort: null } } = {}) {
  const state = {
    defaults: { ...defaults },
    profiles: [],
    activeProfileId: null,
    routing: { enabled: false },
    providers: [],
    accountPools: {},
    taskRecords: [],
    architectRuns: [],
  };
  const runs = [];
  const store = {
    get() {
      return clone(state);
    },
    getSection(name) {
      return name === 'tasks' ? clone(state.taskRecords) : undefined;
    },
    setSection(name, value) {
      if (name === 'tasks') state.taskRecords = clone(value);
      return clone(value);
    },
    recordRun(run) {
      runs.push(clone(run));
      return clone(run);
    },
    updateRun(id, patch) {
      const run = runs.find((item) => item.id === id);
      if (run) Object.assign(run, clone(patch));
      return run ? clone(run) : null;
    },
    listRuns(limit = 10) {
      return runs.slice(-limit).map(clone);
    },
    recordArchitectRun(run) {
      state.architectRuns.push(clone(run));
      return clone(run);
    },
  };
  const detector = { get(id) { return { installed: true, path: `/fake/bin/${id}` }; } };
  const runnerCalls = [];
  const runner = {
    async run(input) {
      runnerCalls.push(input);
      return {
        ok: true,
        output: `answer:${input.entry.id}`,
        adapter: input.entry.adapter,
        exitCode: 0,
        stderr: '',
        durationMs: 1,
        truncated: false,
        timedOut: false,
        cancelled: false,
        error: null,
      };
    },
  };
  const saved = new Map();
  const secrets = {
    source(name) { return saved.has(name) ? 'saved' : 'none'; },
    get(name) { return saved.get(name) ?? ''; },
    set(name, value) { saved.set(name, value); },
    remove(name) { return saved.delete(name); },
  };
  const workerCalls = { start: [], followup: [], read: [], cancel: [] };
  const workers = {
    async start(input) {
      workerCalls.start.push(clone(input));
      return { id: 'worker-1', status: 'idle', lastOutput: 'ok', error: null, sessionId: 'sess-1' };
    },
    async followup(input) {
      workerCalls.followup.push(clone(input));
      return { id: input.id, status: 'idle', lastOutput: 'ok', error: null, sessionId: 'sess-1' };
    },
    read(id) {
      workerCalls.read.push(id);
      return null;
    },
    list() { return []; },
    cancel(id) {
      workerCalls.cancel.push(id);
      return { id, status: 'cancelled' };
    },
  };
  const architectCalls = [];
  const architect = {
    async start(input) {
      architectCalls.push(clone(input));
      return { ok: true, output: 'planned', agent: 'claude', model: 'default' };
    },
  };
  const tasks = makeTasks();

  const registered = [];
  registerTools({ tools: { register(tool) { registered.push(tool); } } }, {
    store, detector, runner, secrets, workers, architect, tasks, now: () => 5000,
  });

  return { store, detector, runner, secrets, workers, architect, tasks, registered, runnerCalls, workerCalls, architectCalls, state };
}

/* ------------------------------------------------------------------ tests */

test('the seven grouped P5 tools are registered with JSON-string results', () => {
  const f = fixture();
  assert.deepEqual(
    f.registered.map((item) => item.name).filter((name) => P5_TOOLS.includes(name)).sort(),
    P5_TOOLS,
  );
  for (const name of P5_TOOLS) {
    const item = toolOf(f.registered, name);
    assert.equal(item.output.schema.type, 'string', `${name} output schema`);
    assert.equal(typeof item.output.render, 'function');
    assert.equal(item.parameters.type, 'object');
    assert.equal(item.parameters.additionalProperties, false);
    assert.equal(typeof item.execute, 'function');
    assert.match(item.description, /worktree|task|approval|model|note|message|checkpoint/i);
  }
  // The pre-P5 tools are still there, so the architect keeps its whole surface.
  for (const name of ['agent_hub_run', 'agent_hub_worker_start', 'agent_hub_profile']) {
    assert.ok(toolOf(f.registered, name), `missing ${name}`);
  }
  assert.equal(toolOf(f.registered, 'agent_hub_tasks').parameters.required[0], 'action');
});

test('agent_hub_tasks routes every action and drops unknown fields', async () => {
  const f = fixture();

  const created = await run(f, 'agent_hub_tasks', {
    action: 'create',
    title: 'Fix login',
    description: 'Repair the login form',
    agent: 'codex',
    approval: 'ask',
    files: ['src/a.js'],
    worktreeId: 'wt-1',
    stage: 'completed',
    id: 'mine',
  });
  assert.equal(created.ok, true);
  assert.equal(created.task.id, 'task-1');
  assert.deepEqual(f.tasks.calls.create, [{
    title: 'Fix login',
    description: 'Repair the login form',
    agent: 'codex',
    approval: 'ask',
    files: ['src/a.js'],
    worktreeId: 'wt-1',
  }]);

  const listed = await run(f, 'agent_hub_tasks', { action: 'list', stage: 'pending', limit: 5 });
  assert.deepEqual(f.tasks.calls.list, [{ stage: 'pending', limit: 5 }]);
  assert.equal(listed.tasks.length, 1);

  const got = await run(f, 'agent_hub_tasks', { action: 'get', id: 'task-1' });
  assert.equal(got.task.title, 'Fix login');

  const updated = await run(f, 'agent_hub_tasks', { action: 'update', id: 'task-1', title: 'Renamed' });
  assert.equal(updated.task.title, 'Renamed');
  assert.deepEqual(f.tasks.calls.update, [{ id: 'task-1', patch: { title: 'Renamed' } }]);

  for (const action of ['sync', 'settle', 'reopen', 'stop']) {
    const answer = await run(f, 'agent_hub_tasks', { action, id: 'task-1' });
    assert.equal(answer.ok, true, `${action} should succeed`);
  }
  assert.deepEqual(f.tasks.calls.sync, ['task-1']);
  assert.deepEqual(f.tasks.calls.settle, ['task-1']);
  assert.deepEqual(f.tasks.calls.reopen, ['task-1']);
  assert.deepEqual(f.tasks.calls.stop, ['task-1']);

  // `list` is the default action.
  const defaulted = await run(f, 'agent_hub_tasks', {});
  assert.equal(defaulted.ok, true);
  assert.equal(f.tasks.calls.list.at(-1).limit, undefined);
});

test('agent_hub_tasks start passes exec, wait and timeout and never auto-approves full', async () => {
  const f = fixture();
  const context = exec();

  const created = await run(f, 'agent_hub_tasks', {
    action: 'create',
    title: 'danger',
    description: 'rewrite everything',
    approval: 'full',
  });
  const id = created.task.id;

  const gated = await run(f, 'agent_hub_tasks', { action: 'start', id }, context);
  assert.equal(gated.ok, true);
  assert.equal(gated.task.id, id);
  assert.equal(gated.pendingApproval.kind, 'task.full');
  assert.equal(gated.pendingApproval.dedupeKey, `task:${id}:full`);
  assert.deepEqual(gated.pendingApproval.meta, { taskId: id });
  assert.equal(f.tasks.calls.start.length, 0, 'the tool must not start a gated task');

  const decided = await run(f, 'agent_hub_approvals', {
    action: 'decide',
    id: gated.pendingApproval.id,
    decision: 'approved',
  });
  assert.equal(decided.approval.status, 'approved');
  assert.equal(decided.approval.decidedBy, 'architect', 'tools default to by:architect');

  const started = await run(f, 'agent_hub_tasks', { action: 'start', id, wait: false, timeout_seconds: 30 }, context);
  assert.equal(started.ok, true);
  assert.equal(started.pendingApproval, undefined);
  assert.equal(started.task.stage, 'in_progress');
  assert.equal(f.tasks.calls.start.length, 1);
  assert.equal(f.tasks.calls.start[0].id, id);
  assert.equal(f.tasks.calls.start[0].options.exec, context, 'exec is forwarded so cwd defaults to the session');
  assert.equal(f.tasks.calls.start[0].options.wait, false);
  assert.equal(f.tasks.calls.start[0].options.timeoutSeconds, 30);
  assert.ok(f.approvals.get(gated.pendingApproval.id).usedAt > 0);

  const regated = await run(f, 'agent_hub_tasks', { action: 'start', id }, context);
  assert.ok(regated.pendingApproval, 'a used approval does not cover the next start');
  assert.equal(f.tasks.calls.start.length, 1);
});

test('agent_hub_worktrees handles create/status/prune and gates forced removal', async () => {
  const f = fixture();

  const created = await run(f, 'agent_hub_worktrees', {
    action: 'create',
    repo: 'C:\\repo',
    name: 'agent-hub/x',
    start_point: 'main',
    task_id: 'task-1',
  });
  assert.equal(created.worktree.id, 'wt-1');
  assert.deepEqual(f.worktrees.calls.create, [{ repo: 'C:\\repo', name: 'agent-hub/x', startPoint: 'main', taskId: 'task-1' }]);

  const listed = await run(f, 'agent_hub_worktrees', { action: 'list', repo: 'C:\\repo' });
  assert.deepEqual(f.worktrees.calls.list, [{ repo: 'C:\\repo' }]);
  assert.equal(listed.worktrees.length, 1);

  const status = await run(f, 'agent_hub_worktrees', { action: 'status', id: 'wt-1' });
  assert.equal(status.status.dirty, false);
  assert.deepEqual(f.worktrees.calls.status, ['wt-1']);

  const pruned = await run(f, 'agent_hub_worktrees', { action: 'prune', repo: 'C:\\repo' });
  assert.equal(pruned.result.pruned, true);
  assert.deepEqual(f.worktrees.calls.prune, ['C:\\repo']);

  const plain = await run(f, 'agent_hub_worktrees', { action: 'remove', id: 'wt-1', delete_branch: true });
  assert.equal(plain.result.removed, true);
  assert.deepEqual(f.worktrees.calls.remove[0], { id: 'wt-1', force: false, deleteBranch: true });
  assert.equal(f.worktrees.calls.remove[0].deleteBranch, true);

  const gated = await run(f, 'agent_hub_worktrees', { action: 'remove', id: 'wt-1', force: true });
  assert.equal(gated.result, null);
  assert.equal(gated.pendingApproval.kind, 'worktree.force-remove');
  assert.equal(gated.pendingApproval.dedupeKey, 'worktree:wt-1:force');
  assert.deepEqual(gated.pendingApproval.meta, { worktreeId: 'wt-1' });
  assert.equal(f.worktrees.calls.remove.length, 1, 'the gate must not remove the worktree');

  await run(f, 'agent_hub_approvals', { action: 'decide', id: gated.pendingApproval.id, decision: 'approved' });
  const forced = await run(f, 'agent_hub_worktrees', { action: 'remove', id: 'wt-1', force: true });
  assert.equal(forced.result.removed, true);
  assert.deepEqual(f.worktrees.calls.remove[1], { id: 'wt-1', force: true, deleteBranch: false });
  assert.ok(f.approvals.get(gated.pendingApproval.id).usedAt > 0);
});

test('agent_hub_approvals lists, requests and decides', async () => {
  const f = fixture();

  const empty = await run(f, 'agent_hub_approvals', {});
  assert.deepEqual(empty, { ok: true, approvals: [], pending: 0 });

  const requested = await run(f, 'agent_hub_approvals', {
    action: 'request',
    kind: 'worktree.create',
    summary: 'create a checkout',
    detail: 'isolation',
    meta: { repo: 'C:\\repo' },
    dedupe_key: 'worktree:create:1',
    ttl_ms: 120_000,
  });
  assert.equal(requested.approval.kind, 'worktree.create');
  assert.equal(requested.approval.dedupeKey, 'worktree:create:1');
  assert.equal(requested.approval.expiresAt, 10_000 + 120_000);

  const reused = await run(f, 'agent_hub_approvals', {
    action: 'request',
    kind: 'worktree.create',
    summary: 'create a checkout',
    dedupe_key: 'worktree:create:1',
  });
  assert.equal(reused.approval.id, requested.approval.id, 'the same pending key is reused');

  const pending = await run(f, 'agent_hub_approvals', { action: 'list', status: 'pending' });
  assert.equal(pending.pending, 1);
  assert.deepEqual(pending.approvals.map((item) => item.id), [requested.approval.id]);

  const denied = await run(f, 'agent_hub_approvals', {
    action: 'decide',
    id: requested.approval.id,
    decision: 'denied',
    by: 'architect',
  });
  assert.equal(denied.approval.status, 'denied');
  assert.equal(denied.approval.decidedBy, 'architect');
});

test('agent_hub_models lists the cache and refreshes one source or all', async () => {
  const f = fixture();

  const listed = await run(f, 'agent_hub_models', {});
  assert.equal(listed.catalog.updatedAt, 7);
  assert.deepEqual(listed.catalog.providers.openai.models.map((model) => model.id), ['gpt-x']);

  const provider = await run(f, 'agent_hub_models', { action: 'discover', provider_id: 'openai', force: true });
  assert.deepEqual(f.models.calls.discoverProvider, [{ id: 'openai', options: { force: true } }]);
  assert.equal(provider.result.models[0].id, 'openai-m');
  assert.equal(provider.catalog.updatedAt, 7);

  await run(f, 'agent_hub_models', { action: 'discover', agent_id: 'codex' });
  assert.deepEqual(f.models.calls.discoverAgent, [{ id: 'codex', options: { force: false } }]);

  await run(f, 'agent_hub_models', { action: 'discover' });
  assert.deepEqual(f.models.calls.discoverAll, [{ force: false }]);
});

test('agent_hub_team_notes and agent_hub_team_messages cover the blackboard and mailbox', async () => {
  const f = fixture();

  const empty = await run(f, 'agent_hub_team_notes', { action: 'list' });
  assert.deepEqual(empty.notes, []);

  const set = await run(f, 'agent_hub_team_notes', { action: 'set', key: 'goal', value: 'land P5' });
  assert.deepEqual(f.coordination.calls.setNote, [{ key: 'goal', value: 'land P5' }]);
  assert.deepEqual(set.note, { key: 'goal', value: 'land P5', updatedAt: 5 });

  const got = await run(f, 'agent_hub_team_notes', { action: 'get', key: 'goal' });
  assert.equal(got.note.value, 'land P5');

  const deleted = await run(f, 'agent_hub_team_notes', { action: 'delete', key: 'goal' });
  assert.equal(deleted.deleted, true);
  assert.deepEqual(f.coordination.calls.deleteNote, ['goal']);
  assert.deepEqual(deleted.notes, []);

  const sent = await run(f, 'agent_hub_team_messages', {
    action: 'send',
    from: 'architect',
    to: 'all',
    text: 'starting P5',
    reply_to: 'msg-0',
  });
  assert.deepEqual(f.coordination.calls.send, [{ from: 'architect', to: 'all', text: 'starting P5', replyTo: 'msg-0' }]);
  assert.equal(sent.message.id, 'msg-1');

  const mailbox = await run(f, 'agent_hub_team_messages', { action: 'read', cursor: 3, limit: 5 });
  assert.deepEqual(f.coordination.calls.readMailbox, [{ agent: 'architect', cursor: 3, limit: 5 }]);
  assert.equal(mailbox.cursor, 12);

  const listed = await run(f, 'agent_hub_team_messages', { action: 'list', to: 'architect', limit: 10 });
  assert.deepEqual(f.coordination.calls.listMessages, [{ to: 'architect', limit: 10 }]);
  assert.equal(listed.messages.length, 1);

  const owned = await run(f, 'agent_hub_team_messages', { action: 'read', agent: 'worker-1', cursor: 0 });
  assert.equal(f.coordination.calls.readMailbox.at(-1).agent, 'worker-1');
  assert.equal(owned.ok, true);
});

test('agent_hub_checkpoint_worker stores summary, next step and blocker', async () => {
  const f = fixture();

  const answer = await run(f, 'agent_hub_checkpoint_worker', {
    id: 'worker-1',
    summary: 'wired routes',
    next: 'wire tools',
    blocker: 'none',
  });
  assert.equal(answer.ok, true);
  assert.deepEqual(f.coordination.calls.checkpoint, [{
    id: 'worker-1',
    input: { summary: 'wired routes', next: 'wire tools', blocker: 'none' },
  }]);
  assert.equal(answer.checkpoint.summary, 'wired routes');

  const noId = await run(f, 'agent_hub_checkpoint_worker', { summary: 'x' });
  assert.equal(noId.ok, false);
  assert.equal(typeof noId.error, 'string');
});

test('invalid actions, unknown ids and missing managers return JSON errors', async () => {
  const f = fixture();

  const badAction = await run(f, 'agent_hub_tasks', { action: 'explode' });
  assert.equal(badAction.ok, false);
  assert.match(badAction.error, /action must be one of/);

  const unknown = await run(f, 'agent_hub_tasks', { action: 'get', id: 'nope' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error, 'unknown task');

  const noId = await run(f, 'agent_hub_tasks', { action: 'start' });
  assert.equal(noId.ok, false);
  assert.match(noId.error, /id is required/);

  const unknownNote = await run(f, 'agent_hub_team_notes', { action: 'get' });
  assert.equal(unknownNote.ok, false);
  assert.match(unknownNote.error, /key is required/);

  // Every P5 tool stays callable without a manager and reports it as data.
  const bareCalls = [
    ['agent_hub_tasks', { action: 'list' }, /tasks are unavailable/],
    ['agent_hub_worktrees', { action: 'list' }, /worktrees are unavailable/],
    ['agent_hub_approvals', { action: 'list' }, /approvals are unavailable/],
    ['agent_hub_models', { action: 'list' }, /model discovery are unavailable/],
    ['agent_hub_team_notes', { action: 'list' }, /coordination are unavailable/],
    ['agent_hub_team_messages', { action: 'list' }, /coordination are unavailable/],
    ['agent_hub_checkpoint_worker', { id: 'worker-1', summary: 's' }, /coordination are unavailable/],
  ];
  for (const [name, args, pattern] of bareCalls) {
    const answer = await run({ registered: f.bare.tools }, name, args);
    assert.equal(answer.ok, false, `${name} without a manager`);
    assert.match(answer.error, pattern);
  }

  // A throwing manager never escapes as an exception either.
  f.tasks.seed({ id: 'task-1', title: 't', description: 'd', approval: 'ask' });
  const throwing = { ...f.tasks, async start() { throw new Error('boom'); } };
  const tools = [];
  registerTools({ tools: { register(tool) { tools.push(tool); } } }, {
    store: f.store,
    detector: f.detector,
    runner: f.runner,
    secrets: f.secrets,
    tasks: throwing,
    approvals: f.approvals,
    now: () => 5000,
  });
  const caught = JSON.parse(await toolOf(tools, 'agent_hub_tasks').execute({ action: 'start', id: 'task-1' }));
  assert.equal(caught.ok, false);
  assert.equal(caught.error, 'boom');
});

/* ------------------------------------------------------- effort (P7) tests */

test('run, worker, task and architect tools expose the effort parameter', () => {
  const f = makeEffortFixture();
  const params = (name) => toolOf(f.registered, name).parameters;
  const check = (schema, label) => {
    assert.ok(schema, `${label} is missing effort`);
    assert.equal(schema.type, 'string', `${label} effort type`);
    assert.equal(schema.enum, undefined, `${label} must accept provider-specific effort IDs`);
  };

  check(params('agent_hub_run').properties.effort, 'agent_hub_run');
  check(params('agent_hub_run_parallel').properties.tasks.items.properties.effort, 'agent_hub_run_parallel items');
  check(params('agent_hub_worker_start').properties.effort, 'agent_hub_worker_start');
  check(params('agent_hub_tasks').properties.effort, 'agent_hub_tasks');
  check(params('agent_hub_architect_start').properties.effort, 'agent_hub_architect_start');

  // Followup intentionally has no effort: the worker keeps its stored level.
  assert.equal(params('agent_hub_worker_followup').properties.effort, undefined);
  // Idempotency is opt-in: the key is optional and the old fields are unchanged.
  assert.equal(params('agent_hub_worker_followup').properties.key.type, 'string');
  assert.deepEqual(params('agent_hub_worker_followup').required, ['id', 'prompt']);
});

test('agent_hub_run resolves effort from the task, then the saved default', async () => {
  const explicit = makeEffortFixture({ defaults: { agent: 'claude', model: 'default', effort: 'low' } });
  const answer = await run(explicit, 'agent_hub_run', { prompt: 'work', effort: ' MAX ' }, exec());
  assert.equal(answer.ok, true);
  assert.equal(answer.effort, 'max');
  assert.equal(explicit.runnerCalls.length, 1);
  assert.equal(explicit.runnerCalls[0].effort, 'max');

  const inherited = makeEffortFixture({ defaults: { agent: 'claude', model: 'default', effort: 'xhigh' } });
  await run(inherited, 'agent_hub_run', { prompt: 'work' }, exec());
  assert.equal(inherited.runnerCalls[0].effort, 'xhigh');

  const bare = makeEffortFixture();
  await run(bare, 'agent_hub_run', { prompt: 'work' }, exec());
  assert.equal(bare.runnerCalls[0].effort, null, 'no effort anywhere stays null');

  const invalid = await run(bare, 'agent_hub_run', { prompt: 'work', effort: 'turbo' }, exec());
  assert.equal(invalid.ok, false);
  assert.match(invalid.error, /effort must be one of/);
  assert.equal(bare.runnerCalls.length, 1, 'an invalid effort never reaches the runner');
});

test('agent_hub_run_parallel forwards per-task effort and the saved default', async () => {
  const f = makeEffortFixture({ defaults: { agent: 'claude', model: 'default', effort: 'medium' } });
  const answer = await run(f, 'agent_hub_run_parallel', {
    tasks: [{ prompt: 'first', effort: 'high' }, { prompt: 'second' }],
    max_concurrency: 1,
  }, exec());
  assert.equal(answer.ok, true);
  assert.deepEqual(f.runnerCalls.map((input) => input.effort), ['high', 'medium']);
});

test('tool assignments forward exact native reasoning IDs only to a compatible CLI', async () => {
  const f = makeEffortFixture({ defaults: { agent: 'opencode', model: 'default', effort: 'Vendor_Turbo' } });
  const native = await run(f, 'agent_hub_run', { prompt: 'work', effort: 'Vendor_Deep' }, exec());
  assert.equal(native.ok, true);
  assert.equal(f.runnerCalls[0].effort, 'Vendor_Deep');

  const claude = await run(f, 'agent_hub_run', { prompt: 'work', agent: 'claude' }, exec());
  assert.equal(claude.ok, true);
  assert.equal(f.runnerCalls[1].effort, null);

  await run(f, 'agent_hub_worker_start', { prompt: 'work', agent: 'opencode', effort: 'Vendor_Turbo' }, exec());
  await run(f, 'agent_hub_architect_start', { goal: 'Plan work', agent: 'opencode', effort: 'Vendor_Deep' });
  assert.equal(f.workerCalls.start[0].effort, 'Vendor_Turbo');
  assert.equal(f.architectCalls[0].effort, 'Vendor_Deep');
});

test('agent_hub_worker_start and agent_hub_architect_start forward effort', async () => {
  const f = makeEffortFixture();

  await run(f, 'agent_hub_worker_start', { prompt: 'work', effort: ' HIGH ' }, exec());
  assert.equal(f.workerCalls.start.length, 1);
  assert.equal(f.workerCalls.start[0].effort, 'high');

  await run(f, 'agent_hub_worker_start', { prompt: 'work' }, exec());
  assert.equal(f.workerCalls.start[1].effort, null);

  const invalid = await run(f, 'agent_hub_worker_start', { prompt: 'work', effort: 'turbo' }, exec());
  assert.equal(invalid.ok, false);
  assert.match(invalid.error, /effort must be one of/);
  assert.equal(f.workerCalls.start.length, 2, 'an invalid effort never starts a worker');

  await run(f, 'agent_hub_architect_start', { goal: 'ship it', effort: 'xhigh' });
  assert.equal(f.architectCalls.length, 1);
  assert.equal(f.architectCalls[0].goal, 'ship it');
  assert.equal(f.architectCalls[0].effort, 'xhigh');
  assert.equal(f.state.architectRuns.length, 1);
});

test('agent_hub_tasks forwards effort on create and update', async () => {
  const f = makeEffortFixture();

  const created = await run(f, 'agent_hub_tasks', { action: 'create', title: 'x', description: 'y', effort: 'high' });
  assert.equal(created.ok, true);
  assert.deepEqual(f.tasks.calls.create, [{ title: 'x', description: 'y', effort: 'high' }]);

  const updated = await run(f, 'agent_hub_tasks', { action: 'update', id: created.task.id, effort: null });
  assert.equal(updated.ok, true);
  assert.deepEqual(f.tasks.calls.update, [{ id: created.task.id, patch: { effort: null } }]);
});

/* ------------------------------------------------------- providerId */

/** The shipped provider rows (claude, codex … glm, mimo), as a mutable state. */
function providerState() {
  return DEFAULT_PROVIDERS.map((row) => ({ ...row, models: [...row.models] }));
}

test('agent_hub_run resolves the explicit provider_id, else the saved default', async () => {
  const f = makeEffortFixture({ defaults: { agent: 'claude', model: 'default', effort: null } });
  f.state.providers = providerState();
  f.secrets.set('ZAI_API_KEY', 'zai-secret');

  const explicit = await run(f, 'agent_hub_run', { prompt: 'do it', provider_id: 'glm' }, exec());
  assert.equal(explicit.ok, true);
  assert.equal(explicit.providerId, 'glm');
  assert.equal(explicit.provider, 'glm');
  assert.equal(f.runnerCalls[0].env.ANTHROPIC_AUTH_TOKEN, 'zai-secret');
  assert.equal(f.runnerCalls[0].env.ANTHROPIC_BASE_URL, 'https://api.z.ai/api/anthropic');
  assert.equal(JSON.stringify(explicit).includes('zai-secret'), false, 'the key never leaves the child env');

  // The saved default applies when the tool call does not name a row.
  f.state.defaults.providerId = 'glm';
  const inherited = await run(f, 'agent_hub_run', { prompt: 'again' }, exec());
  assert.equal(inherited.providerId, 'glm');
  assert.equal(f.runnerCalls[1].env.ANTHROPIC_AUTH_TOKEN, 'zai-secret');

  // A default owned by another harness is ignored, not fatal.
  f.state.defaults.agent = 'codex';
  f.state.defaults.model = 'default';
  f.state.defaults.providerId = 'glm';
  const codex = await run(f, 'agent_hub_run', { prompt: 'codex work', agent: 'codex' }, exec());
  assert.equal(codex.ok, true);
  assert.equal(codex.providerId, null);
  assert.equal(f.runnerCalls[2].env.ANTHROPIC_AUTH_TOKEN, undefined);

  const unknown = await run(f, 'agent_hub_run', { prompt: 'x', provider_id: 'not-a-provider' }, exec());
  assert.equal(unknown.ok, true, 'an unknown row is nulled, never an error');
  assert.equal(unknown.providerId, null);
});

test('agent_hub_run_parallel forwards provider_id per item', async () => {
  const f = makeEffortFixture();
  f.state.providers = providerState();
  f.secrets.set('ZAI_API_KEY', 'zai-secret');

  const answer = await run(f, 'agent_hub_run_parallel', {
    tasks: [{ prompt: 'first', provider_id: 'glm' }, { prompt: 'second' }],
    max_concurrency: 1,
  }, exec());
  assert.equal(answer.ok, true);
  assert.deepEqual(answer.results.map((item) => item.providerId), ['glm', null]);
  assert.equal(f.runnerCalls[0].env.ANTHROPIC_AUTH_TOKEN, 'zai-secret');
  assert.equal(f.runnerCalls[1].env.ANTHROPIC_AUTH_TOKEN, undefined);
});

test('agent_hub_worker_start and agent_hub_architect_start forward providerId', async () => {
  const f = makeEffortFixture();
  f.state.providers = providerState();

  await run(f, 'agent_hub_worker_start', { prompt: 'work', provider_id: 'glm' }, exec());
  assert.equal(f.workerCalls.start.length, 1);
  assert.equal(f.workerCalls.start[0].providerId, 'glm');

  await run(f, 'agent_hub_worker_start', { prompt: 'work' }, exec());
  assert.equal(f.workerCalls.start[1].providerId, undefined, 'no row named means the worker keeps its default');

  await run(f, 'agent_hub_architect_start', { goal: 'ship it', provider_id: 'glm' });
  assert.equal(f.architectCalls.length, 1);
  assert.equal(f.architectCalls[0].providerId, 'glm');

  assert.equal(
    toolOf(f.registered, 'agent_hub_architect_start').parameters.properties.provider_id.type,
    'string',
    'the architect tool documents provider_id',
  );
});

test('agent_hub_tasks maps provider_id onto create and update patches', async () => {
  const f = makeEffortFixture();
  f.state.providers = providerState();

  const created = await run(f, 'agent_hub_tasks', {
    action: 'create', title: 'GLM task', description: 'do it', provider_id: 'glm',
  });
  assert.equal(created.ok, true);
  assert.deepEqual(f.tasks.calls.create, [{ title: 'GLM task', description: 'do it', providerId: 'glm' }]);

  const updated = await run(f, 'agent_hub_tasks', { action: 'update', id: created.task.id, provider_id: 'mimo' });
  assert.equal(updated.ok, true);
  assert.deepEqual(f.tasks.calls.update, [{ id: created.task.id, patch: { providerId: 'mimo' } }]);
});

/* ------------------------------------------------------- sub-worker roster */

/**
 * `agent_hub_subagents` over the real roster and the real store: the injected
 * `runTurn` mirrors `src/index.js` (settle the row, return the CLI worker).
 */
function makeSubagentTools() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-tools-subagents-'));
  const store = createStore({ file: path.join(dir, 'state.json'), now: () => 1000 });
  const detector = { async snapshot() { return {}; }, get() { return undefined; } };
  const runner = { async run() { throw new Error('not used'); } };
  const secrets = { get() { return ''; }, set() {}, remove() { return false; }, source() { return 'none'; } };
  const tools = [];
  const holder = { current: null };
  const calls = [];
  const roster = createSubagents({
    store,
    now: () => 5000,
    runTurn: async (worker, args) => {
      calls.push({ worker: clone(worker), args: clone(args) });
      holder.current.complete(worker.id, { ok: true });
      return { id: 'worker-cli-1', status: 'idle', lastOutput: `done:${worker.name}` };
    },
  });
  holder.current = roster;
  registerTools({ tools: { register(tool) { tools.push(tool); } } }, {
    store, detector, runner, secrets, subagents: roster,
  });
  const bare = [];
  registerTools({ tools: { register(tool) { bare.push(tool); } } }, { store, detector, runner, secrets });
  return { dir, store, tools, bare, roster, calls };
}

async function callSub(list, args) {
  const found = list.find((item) => item.name === 'agent_hub_subagents');
  assert.ok(found, 'agent_hub_subagents is registered');
  const answer = await found.execute(args);
  assert.equal(typeof answer, 'string', 'agent_hub_subagents returns one JSON string');
  return JSON.parse(answer);
}

test('agent_hub_subagents exposes every action with snake_case parameters', async () => {
  const f = makeSubagentTools();
  const tool = f.tools.find((item) => item.name === 'agent_hub_subagents');
  assert.ok(tool, 'agent_hub_subagents is registered');
  assert.equal(tool.parameters.type, 'object');
  assert.equal(tool.parameters.additionalProperties, false);
  assert.deepEqual(tool.parameters.required, ['action']);
  assert.deepEqual(tool.parameters.properties.action.enum, [
    'roster', 'spawn', 'dispatch', 'assign', 'checkpoint', 'complete', 'cancel', 'next', 'digest',
  ]);
  for (const key of ['parent_id', 'id', 'name', 'agent', 'model', 'effort', 'provider_id', 'depends_on', 'task', 'summary', 'next_steps', 'blocker', 'ok', 'reason']) {
    assert.ok(tool.parameters.properties[key], `missing parameter ${key}`);
  }
  assert.equal(tool.output.schema.type, 'string');
  assert.equal(typeof tool.output.render, 'function');
  assert.match(tool.description, /sub-worker/i);

  // action defaults to roster, like the other grouped tools default to list.
  assert.deepEqual(await callSub(f.tools, {}), { ok: true, subagents: [] });
  assert.deepEqual((await callSub(f.tools, { action: 'nope' })).ok, false);
});

test('agent_hub_subagents spawn, roster and digest cover one parent', async () => {
  const f = makeSubagentTools();

  const spawned = await callSub(f.tools, {
    action: 'spawn',
    parent_id: 'worker-1',
    name: 'Docs reader',
    agent: 'codex',
    model: 'gpt-6.2-sol',
    effort: 'high',
    depends_on: [],
  });
  assert.equal(spawned.ok, true);
  const row = spawned.subagent;
  assert.match(row.id, /^sub-/);
  assert.equal(row.parentId, 'worker-1');
  assert.equal(row.provider, 'codex');
  assert.equal(row.model, 'gpt-6.2-sol');
  assert.equal(row.effort, 'high');
  assert.equal(row.status, 'idle');
  assert.deepEqual(spawned.digest, { total: 1, running: 0, ready: 1, blocked: 0, done: 0, failed: 0 });
  assert.deepEqual(f.store.getSection('subagents').map((entry) => entry.id), [row.id], 'the real store section holds it');

  const scoped = await callSub(f.tools, { action: 'roster', parent_id: 'worker-1' });
  assert.deepEqual(scoped.subagents.map((entry) => entry.id), [row.id]);
  assert.deepEqual((await callSub(f.tools, { action: 'roster', parent_id: 'worker-2' })).subagents, []);
  assert.deepEqual((await callSub(f.tools, { action: 'roster' })).subagents.map((entry) => entry.id), [row.id], 'no parent lists every row');

  const digest = await callSub(f.tools, { action: 'digest', parent_id: 'worker-1' });
  assert.equal(digest.parentId, 'worker-1');
  assert.equal(digest.digest.total, 1);
  assert.deepEqual((await callSub(f.tools, { action: 'digest' })).digest, {
    total: 0, running: 0, ready: 0, blocked: 0, done: 0, failed: 0,
  }, 'the digest defaults to the architect');

  // Module-owned validation stays module-owned.
  const nameless = await callSub(f.tools, { action: 'spawn', parent_id: 'worker-1' });
  assert.equal(nameless.ok, false);
  assert.match(nameless.error, /name/);
  const unknownAgent = await callSub(f.tools, { action: 'spawn', parent_id: 'worker-1', name: 'X', agent: 'nope' });
  assert.equal(unknownAgent.ok, false);
  assert.match(unknownAgent.error, /unknown agent/);
  const badDeps = await callSub(f.tools, { action: 'spawn', parent_id: 'worker-1', name: 'Y', depends_on: 'nope' });
  assert.equal(badDeps.ok, false);
  assert.match(badDeps.error, /dependsOn must be an array/);
  const unknownDep = await callSub(f.tools, { action: 'spawn', parent_id: 'worker-1', name: 'Y', depends_on: ['sub-nope'] });
  assert.equal(unknownDep.ok, false);
  assert.match(unknownDep.error, /unknown dependency/);
});

test('agent_hub_subagents assign, checkpoint, complete and cancel update one row', async () => {
  const f = makeSubagentTools();
  const first = (await callSub(f.tools, { action: 'spawn', parent_id: 'worker-1', name: 'A' })).subagent;
  const second = (await callSub(f.tools, {
    action: 'spawn', parent_id: 'worker-1', name: 'B', depends_on: [first.id],
  })).subagent;

  const assigned = await callSub(f.tools, { action: 'assign', id: first.id, task: 'Read the docs' });
  assert.equal(assigned.subagent.status, 'running');
  assert.equal(assigned.subagent.task, 'Read the docs');

  const blocked = await callSub(f.tools, { action: 'assign', id: second.id, task: 'Then write them' });
  assert.equal(blocked.subagent.status, 'blocked');
  assert.match(blocked.subagent.reason, /waiting for dependency/);

  const checked = await callSub(f.tools, {
    action: 'checkpoint', id: first.id, summary: 'Half read', next_steps: 'Finish chapter 2', blocker: '',
  });
  assert.deepEqual(checked.subagent.checkpoint, {
    summary: 'Half read', nextSteps: 'Finish chapter 2', blocker: null,
  });
  assert.equal(checked.subagent.status, 'running', 'a checkpoint does not end a running turn');

  const done = await callSub(f.tools, { action: 'complete', id: first.id });
  assert.equal(done.subagent.status, 'done', 'complete defaults to ok:true');
  const released = await callSub(f.tools, { action: 'roster', parent_id: 'worker-1' });
  assert.equal(released.subagents.find((entry) => entry.id === second.id).status, 'idle');

  const failed = await callSub(f.tools, { action: 'complete', id: second.id, ok: false });
  assert.equal(failed.subagent.status, 'failed');
  const badOk = await callSub(f.tools, { action: 'complete', id: second.id, ok: 'yes' });
  assert.equal(badOk.ok, false);
  assert.match(badOk.error, /ok must be a boolean/);

  const cancelled = await callSub(f.tools, { action: 'cancel', id: second.id, reason: 'not needed' });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.subagent.status, 'failed', 'a cancelled row is terminal');
  assert.equal(cancelled.subagent.reason, 'cancelled: not needed');

  // Unknown ids and missing ids are short JSON errors.
  const unknown = await callSub(f.tools, { action: 'complete', id: 'sub-nope' });
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /unknown sub-worker/);
  const missingId = await callSub(f.tools, { action: 'assign', task: 'x' });
  assert.equal(missingId.ok, false);
  assert.match(missingId.error, /id is required/);
  const blankTask = await callSub(f.tools, { action: 'assign', id: first.id, task: '  ' });
  assert.equal(blankTask.ok, false);
  assert.match(blankTask.error, /task/);
});

test('agent_hub_subagents next runs the oldest ready row through runTurn', async () => {
  const f = makeSubagentTools();
  const empty = await callSub(f.tools, { action: 'next', parent_id: 'worker-1' });
  assert.equal(empty.ok, true);
  assert.equal(empty.subagent, null);
  assert.equal(empty.digest.total, 0);

  const first = (await callSub(f.tools, { action: 'spawn', parent_id: 'worker-1', name: 'A' })).subagent;
  const second = (await callSub(f.tools, {
    action: 'spawn', parent_id: 'worker-1', name: 'B', depends_on: [first.id],
  })).subagent;

  const started = await callSub(f.tools, { action: 'next', parent_id: 'worker-1', task: 'Do the first job' });
  assert.equal(started.ok, true);
  assert.equal(started.worker.id, 'worker-cli-1');
  assert.equal(started.subagent.id, first.id);
  assert.equal(started.subagent.status, 'done');
  assert.deepEqual(f.calls, [{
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
  }], 'the tool hands runTurn the documented input');

  const next = await callSub(f.tools, { action: 'next', parent_id: 'worker-1', task: 'Second job' });
  assert.equal(next.subagent.id, second.id);
  assert.equal(next.subagent.task, 'Second job');

  // A blank task and a roster without runTurn are short JSON errors.
  assert.equal((await callSub(f.tools, { action: 'spawn', parent_id: 'worker-9', name: 'No task' })).ok, true);
  const blank = await callSub(f.tools, { action: 'next', parent_id: 'worker-9' });
  assert.equal(blank.ok, false);
  assert.match(blank.error, /task/);

  const bareTools = makeSubagentTools();
  bareTools.store.setSection('subagents', [
    { id: 'sub-1', parentId: 'worker-9', name: 'No task', status: 'idle', dependsOn: [], task: '' },
  ]);
  const noTurnTools = [];
  registerTools({ tools: { register(tool) { noTurnTools.push(tool); } } }, {
    store: bareTools.store,
    detector: { async snapshot() { return {}; }, get() { return undefined; } },
    runner: { async run() { throw new Error('not used'); } },
    secrets: { get() { return ''; }, set() {}, remove() { return false; }, source() { return 'none'; } },
    subagents: createSubagents({ store: bareTools.store, now: () => 5000 }),
  });
  const unrunnable = await callSub(noTurnTools, { action: 'next', parent_id: 'worker-9', task: 'Go' });
  assert.equal(unrunnable.ok, false);
  assert.match(unrunnable.error, /turns are unavailable/);
  const untouched = await callSub(noTurnTools, { action: 'roster', parent_id: 'worker-9' });
  assert.equal(untouched.subagents[0].status, 'idle', 'a missing runner does not start or block the row');
  assert.equal((await callSub(bareTools.bare, { action: 'roster' })).ok, false, 'a missing roster fails only this tool');
  assert.match((await callSub(bareTools.bare, { action: 'roster' })).error, /sub-agents/);
});

/* ------------------------------------------------------- agent releases */

function makeUpdatesManager() {
  const calls = { state: 0, check: [], install: [] };
  let snapshot = { checkedAt: 0, agents: {} };
  return {
    calls,
    state() {
      calls.state += 1;
      return clone(snapshot);
    },
    async check(options = {}) {
      calls.check.push(clone(options));
      snapshot = {
        checkedAt: 5000,
        agents: {
          claude: {
            id: 'claude', current: '2.1.0', latest: '2.2.0', updateAvailable: true,
            kind: 'npm', checkedAt: 5000, error: null,
          },
        },
      };
      return clone(snapshot);
    },
    async install(id) {
      calls.install.push(id);
      if (id === 'boom') throw new Error('updater exploded');
      return { ok: true, from: '2.1.0', to: '2.2.0', commands: [{ command: 'npm', args: ['install'] }], error: null };
    },
  };
}

function makeUpdatesTools(manager = makeUpdatesManager()) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-tools-updates-'));
  const store = createStore({ file: path.join(dir, 'state.json'), now: () => 1000 });
  const detector = { async snapshot() { return {}; }, get() { return undefined; } };
  const runner = { async run() { throw new Error('not used'); } };
  const secrets = { get() { return ''; }, set() {}, remove() { return false; }, source() { return 'none'; } };

  const tools = [];
  registerTools({ tools: { register(tool) { tools.push(tool); } } }, {
    store, detector, runner, secrets, updates: manager, now: () => 5000,
  });
  const bare = [];
  registerTools({ tools: { register(tool) { bare.push(tool); } } }, { store, detector, runner, secrets });
  return { dir, store, tools, bare, manager };
}

async function callUpdates(f, args) {
  const found = toolOf(f.tools, 'agent_hub_updates');
  const answer = await found.execute(args);
  assert.equal(typeof answer, 'string', 'agent_hub_updates returns one JSON string');
  return JSON.parse(answer);
}

test('agent_hub_updates declares state/check/install with short snake_case parameters', () => {
  const f = makeUpdatesTools();
  const tool = toolOf(f.tools, 'agent_hub_updates');
  assert.equal(tool.parameters.type, 'object');
  assert.equal(tool.parameters.additionalProperties, false);
  assert.equal(tool.parameters.required, undefined, 'no parameter is required: state is the default');
  assert.deepEqual(tool.parameters.properties.action.enum, ['state', 'check', 'install']);
  assert.equal(tool.parameters.properties.force.type, 'boolean');
  assert.equal(tool.parameters.properties.agent_id.type, 'string');
  assert.equal(tool.output.schema.type, 'string');
  assert.equal(typeof tool.output.render, 'function');
  assert.match(tool.description, /update/i);
});

test('agent_hub_updates state is a cached read and check/install are forwarded', async () => {
  const f = makeUpdatesTools();

  // The default action is `state`; it never triggers a check.
  const state = await callUpdates(f, {});
  assert.deepEqual(state, { ok: true, updates: { checkedAt: 0, agents: {} } });
  assert.equal(f.manager.calls.state, 1);
  assert.equal(f.manager.calls.check.length, 0);

  const checked = await callUpdates(f, { action: 'check', force: true });
  assert.equal(checked.ok, true);
  assert.deepEqual(f.manager.calls.check, [{ force: true }]);
  assert.equal(checked.updates.agents.claude.latest, '2.2.0');

  await callUpdates(f, { action: 'check' });
  assert.deepEqual(f.manager.calls.check.at(-1), { force: false }, 'force defaults to false');
  await callUpdates(f, { action: 'check', force: 'yes' });
  assert.deepEqual(f.manager.calls.check.at(-1), { force: false }, 'only a boolean true forces');

  const installed = await callUpdates(f, { action: 'install', agent_id: ' claude ' });
  assert.equal(installed.ok, true);
  assert.deepEqual(f.manager.calls.install, ['claude']);
  assert.deepEqual(installed.result, {
    ok: true,
    from: '2.1.0',
    to: '2.2.0',
    commands: [{ command: 'npm', args: ['install'] }],
    error: null,
  });

  const after = await callUpdates(f, { action: 'state' });
  assert.equal(after.updates.checkedAt, 5000, 'state reports the snapshot the check wrote');
});

test('agent_hub_updates reports blank ids, unknown actions and manager failures as short JSON', async () => {
  const f = makeUpdatesTools();

  for (const args of [{ action: 'install' }, { action: 'install', agent_id: '' }, { action: 'install', agent_id: '   ' }]) {
    const answer = await callUpdates(f, args);
    assert.equal(answer.ok, false);
    assert.match(answer.error, /agent_id is required/);
  }
  assert.equal(f.manager.calls.install.length, 0, 'a blank id never reaches the module');

  const unknown = await callUpdates(f, { action: 'nope' });
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /action must be one of state, check, install/);

  const thrown = await callUpdates(f, { action: 'install', agent_id: 'boom' });
  assert.equal(thrown.ok, false);
  assert.match(thrown.error, /updater exploded/);

  // A manager that throws on read fails only this tool.
  const broken = makeUpdatesTools({
    state() { throw new Error('release manager exploded'); },
    async check() { throw new Error('release check exploded'); },
    async install() { throw new Error('release install exploded'); },
  });
  assert.match((await callUpdates(broken, {})).error, /release manager exploded/);
  assert.match((await callUpdates(broken, { action: 'check' })).error, /release check exploded/);
  assert.match((await callUpdates(broken, { action: 'install', agent_id: 'claude' })).error, /release install exploded/);

  // No manager at all: the tool still registers and answers with an error.
  const bareTool = toolOf(f.bare, 'agent_hub_updates');
  const bareAnswer = JSON.parse(await bareTool.execute({ action: 'state' }));
  assert.equal(bareAnswer.ok, false);
  assert.match(bareAnswer.error, /agent updates are unavailable/);
});

/* --------------------------------------- dispatch_workers parity (P13) */

/**
 * `agent_hub_run_parallel` mirrors PandaCode's `dispatch_workers`: assignment
 * keys, dependsOn, readOnly scopes, `replaces` retries and a bounded wave
 * scheduler on top of the existing run path. The store here is a plain object
 * whose `dispatches` section is a Map, so the cross-call ledger is exercisable
 * without teaching the real store a new section.
 */
function makeDispatchFixture({ sections = true } = {}) {
  const state = {
    defaults: { agent: 'claude', model: 'default', effort: null },
    profiles: [],
    activeProfileId: null,
    routing: {},
    providers: [],
    accountPools: {},
    taskRecords: [],
    architectRuns: [],
  };
  const runs = [];
  const sectionMap = new Map();
  const store = {
    get() { return clone(state); },
    recordRun(run) { runs.push(clone(run)); return clone(run); },
    updateRun(id, patch) {
      const run = runs.find((item) => item.id === id);
      if (run) Object.assign(run, clone(patch));
      return run ? clone(run) : null;
    },
    listRuns(limit = 10) { return runs.slice(-limit).map(clone); },
  };
  if (sections) {
    store.getSection = (name) => (sectionMap.has(name) ? clone(sectionMap.get(name)) : undefined);
    store.setSection = (name, value) => { sectionMap.set(name, clone(value)); return clone(value); };
  }
  const detector = { get(id) { return { installed: true, path: `/fake/bin/${id}` }; } };
  const events = [];
  const runnerCalls = [];
  let active = 0;
  let peak = 0;
  const runner = {
    async run(input) {
      runnerCalls.push(input);
      events.push(`start:${input.prompt}`);
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 4));
      active -= 1;
      events.push(`end:${input.prompt}`);
      const failed = input.prompt.includes('fail');
      return {
        ok: !failed,
        output: failed ? '' : `answer:${input.prompt}`,
        adapter: input.entry.adapter,
        exitCode: failed ? 1 : 0,
        stderr: '',
        durationMs: 4,
        truncated: false,
        timedOut: false,
        cancelled: false,
        error: failed ? 'boom' : null,
      };
    },
  };
  const secrets = { get() { return ''; }, set() {}, remove() { return false; }, source() { return 'none'; } };
  const registered = [];
  registerTools({ tools: { register(tool) { registered.push(tool); } } }, {
    store, detector, runner, secrets, now: () => 5000,
  });
  return {
    registered,
    sectionMap,
    runnerCalls,
    events,
    get peak() { return peak; },
    get runs() { return runs; },
    ledger() { return sectionMap.get('dispatches') ?? []; },
  };
}

test('agent_hub_run_parallel documents key, name, dependsOn, readOnly and replaces', () => {
  const f = makeDispatchFixture();
  const schema = toolOf(f.registered, 'agent_hub_run_parallel').parameters;
  const item = schema.properties.tasks.items;
  assert.deepEqual(item.required, ['prompt'], 'prompt stays the only required item field');
  assert.equal(schema.properties.tasks.maxItems, 24, 'the batch stays bounded');
  assert.equal(typeof schema.properties.max_concurrency, 'object', 'max_concurrency is unchanged');
  for (const field of ['agent', 'prompt', 'model', 'effort', 'provider_id', 'route_mode', 'files', 'cwd', 'timeout_seconds']) {
    assert.ok(item.properties[field], `${field} is kept`);
  }
  assert.equal(item.properties.key.type, 'string');
  assert.equal(item.properties.name.type, 'string');
  assert.equal(item.properties.dependsOn.type, 'array');
  assert.equal(item.properties.dependsOn.items.type, 'string');
  assert.equal(item.properties.readOnly.type, 'boolean');
  assert.equal(item.properties.replaces.type, 'string');
  assert.equal(item.properties.replaceReason.type, 'string');
  for (const field of ['key', 'name', 'dependsOn', 'readOnly', 'replaces', 'replaceReason']) {
    assert.equal(typeof item.properties[field].description, 'string', `${field} is documented`);
  }
  assert.match(toolOf(f.registered, 'agent_hub_run_parallel').description, /dependsOn/);
});

test('a duplicate key inside one batch returns the earlier result and is listed', async () => {
  const f = makeDispatchFixture();
  const answer = await run(f, 'agent_hub_run_parallel', {
    tasks: [
      { key: 'a', name: 'Writer', prompt: 'one', files: ['src/a.js'] },
      { key: 'a', name: 'Writer again', prompt: 'one', files: ['src/a.js'] },
    ],
  }, exec());
  assert.equal(answer.ok, true);
  assert.equal(f.runnerCalls.length, 1, 'the duplicated key ran once');
  assert.deepEqual(answer.results.map((item) => item.key), ['a', 'a']);
  assert.equal(answer.results[0].id, answer.results[1].id, 'the earlier result is returned');
  assert.deepEqual(answer.duplicates, [{ key: 'a', id: answer.results[0].id, status: 'duplicate' }]);
  assert.deepEqual(answer.failed, []);
  assert.deepEqual(answer.pending, []);
});

test('a key reused from an earlier call returns the earlier worker', async () => {
  const f = makeDispatchFixture();
  const first = await run(f, 'agent_hub_run_parallel', {
    tasks: [{ key: 'k1', name: 'First pass', prompt: 'one', files: ['a'] }],
  }, exec());
  assert.equal(first.ok, true);
  assert.equal(first.results[0].reused, undefined);
  assert.equal(f.ledger().length, 1, 'the outcome is recorded for the next call');
  assert.equal(f.ledger()[0].attempts, 1);

  const second = await run(f, 'agent_hub_run_parallel', {
    tasks: [{ key: 'k1', name: 'First pass', prompt: 'one', files: ['a'] }],
  }, exec());
  assert.equal(second.ok, true);
  assert.equal(f.runnerCalls.length, 1, 'the repeated key never re-runs');
  assert.equal(second.results[0].id, first.results[0].id);
  assert.equal(second.results[0].reused, true);
  assert.deepEqual(second.duplicates.map((item) => item.key), ['k1']);
  assert.equal(f.ledger().length, 1, 'a reuse adds no record');

  // Without a store section the ledger still dedupes inside this process.
  const memory = makeDispatchFixture({ sections: false });
  await run(memory, 'agent_hub_run_parallel', { tasks: [{ key: 'k', prompt: 'one' }] }, exec());
  const again = await run(memory, 'agent_hub_run_parallel', { tasks: [{ key: 'k', prompt: 'one' }] }, exec());
  assert.equal(memory.runnerCalls.length, 1);
  assert.equal(again.results[0].reused, true);
});

test('reusing a failed key returns that failure instead of running again', async () => {
  const f = makeDispatchFixture();
  const first = await run(f, 'agent_hub_run_parallel', { tasks: [{ key: 'bad', prompt: 'work fail' }] }, exec());
  assert.equal(first.ok, false);
  const again = await run(f, 'agent_hub_run_parallel', { tasks: [{ key: 'bad', prompt: 'work fail' }] }, exec());
  assert.equal(f.runnerCalls.length, 1, 'the repeated key never re-runs');
  assert.equal(again.ok, false);
  assert.equal(again.results[0].ok, false);
  assert.equal(again.results[0].error, 'boom', 'the earlier failure answers as it settled');
  assert.equal(again.results[0].reused, true);
  assert.deepEqual(again.duplicates, [{ key: 'bad', id: first.results[0].id, status: 'failed' }]);
});

test('dispatch idempotency is scoped and checks the normalized request content', async () => {
  const f = makeDispatchFixture();
  const scoped = (architectScope) => ({ ...exec(), architectScope });
  const first = await run(f, 'agent_hub_run_parallel', {
    tasks: [{ key: 'scoped', prompt: 'one', files: ['a'] }],
  }, scoped('one'));
  assert.equal(first.ok, true);
  assert.equal(first.results[0].reused, undefined);
  assert.equal(f.runnerCalls.length, 1);
  assert.equal(f.ledger().find((record) => record.key === 'scoped').scope, 'architect:one');
  assert.equal(typeof f.ledger().find((record) => record.key === 'scoped').requestHash, 'string');

  // The same key in another lead/architect scope is a different assignment.
  const otherScope = await run(f, 'agent_hub_run_parallel', {
    tasks: [{ key: 'scoped', prompt: 'two', files: ['a'] }],
  }, scoped('two'));
  assert.equal(otherScope.ok, true, otherScope.error);
  assert.equal(otherScope.results[0].reused, undefined);
  assert.equal(f.runnerCalls.length, 2);
  assert.equal(f.ledger().filter((record) => record.key === 'scoped').length, 2);

  const changed = await run(f, 'agent_hub_run_parallel', {
    tasks: [{ key: 'scoped', prompt: 'different', files: ['b'] }],
  }, scoped('one'));
  assert.equal(changed.ok, false);
  assert.equal(changed.error, 'idempotency key was already used with different arguments.');
  assert.equal(f.runnerCalls.length, 2, 'different arguments never reuse or re-run the earlier key');

  const same = await run(f, 'agent_hub_run_parallel', {
    tasks: [{ key: 'scoped', prompt: 'one', files: ['a'] }],
  }, scoped('one'));
  assert.equal(same.ok, true);
  assert.equal(same.results[0].reused, true);
  assert.equal(f.runnerCalls.length, 2, 'the matching request reuses the earlier worker');
});

test('legacy dispatch records without a scope stay readable and reusable', async () => {
  const f = makeDispatchFixture();
  f.sectionMap.set('dispatches', [{
    key: 'legacy',
    id: 'run-old',
    name: 'Old worker',
    readOnly: false,
    dependsOn: [],
    status: 'done',
    ok: true,
    error: null,
    attempts: 1,
    root: 'legacy',
    replaces: null,
    replacedBy: null,
    at: 1,
    result: { id: 'run-old', ok: true, output: 'old answer' },
  }]);
  const fresh = await run(f, 'agent_hub_run_parallel', {
    tasks: [{ key: 'fresh', prompt: 'new work' }],
  }, exec());
  assert.equal(fresh.ok, true);
  assert.equal(f.ledger().find((record) => record.key === 'legacy').scope, 'global',
    'an old record is upgraded in place, not dropped');

  const reused = await run(f, 'agent_hub_run_parallel', {
    tasks: [{ key: 'legacy', prompt: 'old work' }],
  }, exec());
  assert.equal(reused.ok, true, reused.error);
  assert.equal(reused.results[0].reused, true);
  assert.equal(reused.results[0].id, 'run-old');
  assert.equal(f.runnerCalls.length, 1, 'the legacy record answers instead of running again');
  const upgraded = f.ledger().find((record) => record.key === 'legacy');
  assert.equal(typeof upgraded.requestHash, 'string', 'the reused legacy record gains a request hash');
  const changed = await run(f, 'agent_hub_run_parallel', {
    tasks: [{ key: 'legacy', prompt: 'a different request' }],
  }, exec());
  assert.equal(changed.ok, false);
  assert.equal(changed.error, 'idempotency key was already used with different arguments.');
  assert.equal(f.runnerCalls.length, 1);
});

test('dependsOn may name a key from an earlier call', async () => {
  const f = makeDispatchFixture();
  await run(f, 'agent_hub_run_parallel', { tasks: [{ key: 'base', prompt: 'first' }] }, exec());
  const answer = await run(f, 'agent_hub_run_parallel', {
    tasks: [{ key: 'next', prompt: 'second', dependsOn: ['base'] }],
  }, exec());
  assert.equal(answer.ok, true);
  assert.deepEqual(f.runnerCalls.map((input) => input.prompt), ['first', 'second']);

  const failed = makeDispatchFixture();
  await run(failed, 'agent_hub_run_parallel', { tasks: [{ key: 'base', prompt: 'work fail' }] }, exec());
  const blocked = await run(failed, 'agent_hub_run_parallel', {
    tasks: [{ key: 'next', prompt: 'second', dependsOn: ['base'] }],
  }, exec());
  assert.equal(blocked.ok, false);
  assert.equal(failed.runnerCalls.length, 1, 'a failed earlier key never starts the dependent');
  assert.deepEqual(blocked.pending, []);
  assert.deepEqual(blocked.failed.map((item) => item.key), ['next']);
  assert.match(blocked.failed[0].error, /dependency "base" failed\/cancelled/);
});

test('dependsOn must name an earlier key in the same batch', async () => {
  const f = makeDispatchFixture();
  const forward = await run(f, 'agent_hub_run_parallel', {
    tasks: [
      { key: 'b', prompt: 'two', dependsOn: ['a'] },
      { key: 'a', prompt: 'one' },
    ],
  }, exec());
  assert.equal(forward.ok, false);
  assert.match(forward.error, /dependsOn "a" must name an earlier key in this batch; forward references are refused/);
  assert.equal(f.runnerCalls.length, 0, 'a refused batch starts nothing');

  const unknown = await run(f, 'agent_hub_run_parallel', {
    tasks: [{ key: 'a', prompt: 'one', dependsOn: ['nope'] }],
  }, exec());
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /unknown dependsOn key "nope"/);

  const self = await run(f, 'agent_hub_run_parallel', {
    tasks: [{ key: 'a', prompt: 'one', dependsOn: ['a'] }],
  }, exec());
  assert.equal(self.ok, false);
  assert.match(self.error, /dependsOn cannot name the assignment itself/);
  assert.equal(f.runnerCalls.length, 0);
});

test('writable scopes must be disjoint while readOnly scopes may overlap', async () => {
  const f = makeDispatchFixture();
  const overlap = await run(f, 'agent_hub_run_parallel', {
    tasks: [
      { key: 'a', prompt: 'one', files: ['src/lib'] },
      { key: 'b', prompt: 'two', files: ['src/lib/x.js'] },
    ],
  }, exec());
  assert.equal(overlap.ok, false);
  assert.match(overlap.error, /write scopes of keys "a" and "b" overlap/);
  assert.equal(f.runnerCalls.length, 0, 'the collision is refused before anything runs');

  const wholeCheckout = await run(f, 'agent_hub_run_parallel', {
    tasks: [
      { key: 'a', prompt: 'one', files: [] },
      { key: 'b', prompt: 'two', files: ['docs'] },
    ],
  }, exec());
  assert.equal(wholeCheckout.ok, false, 'files: [] reserves the whole checkout');
  assert.match(wholeCheckout.error, /overlap/);

  const disjoint = await run(f, 'agent_hub_run_parallel', {
    tasks: [
      { key: 'a', prompt: 'one', files: ['src/a.js'] },
      { key: 'b', prompt: 'two', files: ['src/b.js'] },
    ],
  }, exec());
  assert.equal(disjoint.ok, true);
  assert.deepEqual(disjoint.results.map((item) => item.key), ['a', 'b']);

  const readers = await run(f, 'agent_hub_run_parallel', {
    tasks: [
      { key: 'r1', prompt: 'review lib', files: ['src/lib'], readOnly: true },
      { key: 'r2', prompt: 'review one file', files: ['src/lib/x.js'], readOnly: true },
      { key: 'w1', prompt: 'write lib', files: ['src/lib'], readOnly: false },
    ],
  }, exec());
  assert.equal(readers.ok, true, 'readers may overlap a writer\'s scope');
  assert.deepEqual(readers.results.map((item) => item.readOnly), [true, true, false]);
  assert.deepEqual(readers.results.map((item) => item.dependsOn), [[], [], []]);

  const badScope = await run(f, 'agent_hub_run_parallel', {
    tasks: [{ key: 'a', prompt: 'one', files: 'src/a.js' }],
  }, exec());
  assert.equal(badScope.ok, false);
  assert.match(badScope.error, /files must be an array of relative paths/);
  const beforeInvalid = f.runnerCalls.length;
  for (const files of [['C:\\work\\src'], ['/etc/passwd'], ['src/../secret'], ['src\\app.js'], ['src/*.js']]) {
    const refused = await run(f, 'agent_hub_run_parallel', {
      tasks: [{ key: 'bad', prompt: 'one', files }],
    }, exec());
    assert.equal(refused.ok, false, files.join(','));
    assert.match(refused.error, /File scopes must be normalized relative paths|Use relative file or directory scopes/);
  }
  assert.equal(f.runnerCalls.length, beforeInvalid, 'invalid scopes are refused before any runner starts');
});

test('dependsOn runs a dependent after its dependency settles', async () => {
  const f = makeDispatchFixture();
  const answer = await run(f, 'agent_hub_run_parallel', {
    tasks: [
      { key: 'a', name: 'First', prompt: 'first' },
      { key: 'b', name: 'Second', prompt: 'second', dependsOn: ['a'] },
      { key: 'c', name: 'Third', prompt: 'third' },
    ],
    max_concurrency: 3,
  }, exec());
  assert.equal(answer.ok, true);
  assert.deepEqual(answer.results.map((item) => item.key), ['a', 'b', 'c'], 'results keep batch order');
  assert.deepEqual(answer.results.map((item) => item.name), ['First', 'Second', 'Third']);
  const end = f.events.indexOf('end:first');
  const start = f.events.indexOf('start:second');
  assert.ok(end >= 0 && start > end, 'the dependent starts only after its dependency settled');
  assert.ok(f.events.indexOf('start:third') >= 0, 'an independent item never waits');
  assert.deepEqual(answer.duplicates, []);
  assert.deepEqual(answer.pending, []);
});

test('a failed dependency fails its dependents without starting or recording them', async () => {
  const f = makeDispatchFixture();
  const answer = await run(f, 'agent_hub_run_parallel', {
    tasks: [
      { key: 'a', prompt: 'work fail' },
      { key: 'b', prompt: 'dependent', dependsOn: ['a'] },
      { key: 'c', prompt: 'chain', dependsOn: ['b'] },
      { key: 'd', prompt: 'independent', files: ['docs'] },
    ],
    max_concurrency: 1,
  }, exec());
  assert.equal(answer.ok, false);
  assert.deepEqual(f.runnerCalls.map((input) => input.prompt), ['work fail', 'independent'],
    'failed and blocked work never starts');
  assert.equal(f.peak, 1, 'a dependency failure never occupies a second slot');
  assert.deepEqual(answer.results.map((item) => item.key), ['a', 'd'], 'settled results stay in batch order');
  assert.deepEqual(answer.failed.map((item) => item.key), ['a', 'b', 'c']);
  assert.match(answer.failed[0].error, /boom/);
  assert.match(answer.failed[1].error, /dependency "a" failed\/cancelled/);
  assert.match(answer.failed[2].error, /dependency "b" failed\/cancelled/);
  assert.deepEqual(answer.pending, []);
  assert.deepEqual(f.ledger().map((record) => record.key), ['a', 'd'],
    'dependency-blocked work is never recorded as an outcome');
});

test('a cancelled dependency from an earlier call fails its dependent', async () => {
  const f = makeDispatchFixture();
  f.sectionMap.set('dispatches', [{
    scope: 'global',
    key: 'stopped',
    id: 'run-stopped',
    name: 'Stopped worker',
    readOnly: false,
    dependsOn: [],
    status: 'cancelled',
    ok: false,
    error: 'the run was stopped',
    attempts: 1,
    root: 'stopped',
    replaces: null,
    replacedBy: null,
    at: 1,
    result: null,
  }]);
  const answer = await run(f, 'agent_hub_run_parallel', {
    tasks: [{ key: 'next', prompt: 'dependent', dependsOn: ['stopped'] }],
  }, exec());
  assert.equal(answer.ok, false);
  assert.equal(f.runnerCalls.length, 0, 'a cancelled dependency never starts its dependent');
  assert.deepEqual(answer.results, []);
  assert.deepEqual(answer.pending, []);
  assert.deepEqual(answer.failed.map((item) => item.key), ['next']);
  assert.match(answer.failed[0].error, /dependency "stopped" failed\/cancelled/);
  assert.deepEqual(f.ledger().map((record) => record.key), ['stopped'], 'the cancelled record is not duplicated');
});

test('replaces re-runs a failed assignment, capped at two retries', async () => {
  const f = makeDispatchFixture();
  const first = await run(f, 'agent_hub_run_parallel', {
    tasks: [{ key: 'w', name: 'Writer', prompt: 'work fail', files: ['src/a.js'] }],
  }, exec());
  assert.equal(first.ok, false);
  assert.deepEqual(first.failed.map((item) => item.key), ['w']);

  for (const [key, replaces, prompt] of [
    ['w2', 'w', 'retry one fail'],
    ['w3', 'w2', 'retry two fail'],
  ]) {
    const retry = await run(f, 'agent_hub_run_parallel', {
      tasks: [{ key, prompt, files: ['src/a.js'], replaces, replaceReason: 'tests failed' }],
    }, exec());
    assert.equal(retry.ok, false, 'the retry still fails on its own terms');
    assert.equal(retry.results[0].key, key);
  }
  assert.equal(f.runnerCalls.length, 3, 'the first try plus two retries ran');

  const capped = await run(f, 'agent_hub_run_parallel', {
    tasks: [{ key: 'w4', prompt: 'retry three', files: ['src/a.js'], replaces: 'w3' }],
  }, exec());
  assert.equal(capped.ok, false);
  assert.match(capped.error, /already failed 3 times \(the first try and 2 retries\)/);
  assert.equal(f.runnerCalls.length, 3, 'the third replacement is refused before running');

  const missing = await run(f, 'agent_hub_run_parallel', {
    tasks: [{ key: 'x', prompt: 'one', replaces: 'nope' }],
  }, exec());
  assert.match(missing.error, /replaces must name a previously returned key/);

  const reasonOnly = await run(f, 'agent_hub_run_parallel', {
    tasks: [{ key: 'y', prompt: 'one', replaceReason: 'why' }],
  }, exec());
  assert.match(reasonOnly.error, /replaceReason needs replaces/);

  // A successful replacement is one per worker, and only failed work is replaceable.
  const ok = makeDispatchFixture();
  await run(ok, 'agent_hub_run_parallel', { tasks: [{ key: 'a', prompt: 'work fail' }] }, exec());
  const replaced = await run(ok, 'agent_hub_run_parallel', {
    tasks: [{ key: 'a2', prompt: 'work fine', replaces: 'a', replaceReason: 'tests failed' }],
  }, exec());
  assert.equal(replaced.ok, true);
  assert.equal(ok.ledger().find((record) => record.key === 'a').replacedBy, 'a2');
  const successor = ok.ledger().find((record) => record.key === 'a2');
  assert.equal(successor.attempts, 2, 'the replacement inherits the retry count');
  assert.equal(successor.root, 'a');

  const twice = await run(ok, 'agent_hub_run_parallel', {
    tasks: [{ key: 'a3', prompt: 'work fine again', replaces: 'a' }],
  }, exec());
  assert.match(twice.error, /was already replaced by "a2"/);

  // `routing.rs::replaceable` (`:83-85`): a worker that completed can be replaced too, when the
  // lead found its result wrong (tests, typecheck, review). Its model is then one the router steps past.
  const succeeded = await run(ok, 'agent_hub_run_parallel', {
    tasks: [{ key: 'a4', prompt: 'work fine again', replaces: 'a2', replaceReason: 'tests failed' }],
  }, exec());
  assert.equal(succeeded.ok, true);
  const chain = ok.ledger().find((record) => record.key === 'a4');
  assert.equal(chain.attempts, 3, 'the replacement inherits the retry count');
  assert.equal(chain.root, 'a');
  assert.equal(ok.ledger().find((record) => record.key === 'a2').replacedBy, 'a4');
  const cappedAgain = await run(ok, 'agent_hub_run_parallel', {
    tasks: [{ key: 'a5', prompt: 'work fine again', replaces: 'a4' }],
  }, exec());
  assert.match(cappedAgain.error, /already failed 3 times \(the first try and 2 retries\)/);
});

test('the old blocking call keeps its order, limit and error path', async () => {
  const f = makeDispatchFixture();
  const answer = await run(f, 'agent_hub_run_parallel', {
    tasks: [
      { prompt: 'one', cwd: 'C:\\work' },
      { prompt: 'two', agent: 'codex' },
      { prompt: 'three' },
    ],
    max_concurrency: 2,
  }, exec());
  assert.equal(answer.ok, true);
  assert.equal(answer.maxConcurrency, 2);
  assert.deepEqual(answer.results.map((item) => item.output), ['answer:one', 'answer:two', 'answer:three']);
  assert.deepEqual(answer.results.map((item) => item.key), ['auto-1', 'auto-2', 'auto-3']);
  assert.deepEqual(answer.results.map((item) => item.readOnly), [false, false, false]);
  assert.deepEqual(answer.results.map((item) => item.dependsOn), [[], [], []]);
  assert.ok(f.peak <= 2, `peak ${f.peak} exceeded 2`);
  assert.equal(f.runs.length, 3);
  assert.deepEqual(answer.duplicates, []);
  assert.deepEqual(answer.failed, []);
  assert.deepEqual(answer.pending, []);
  assert.equal(f.ledger().length, 0, 'an unnamed item is never recorded for later reuse');

  // A partial failure still answers with every result, as before.
  const partial = await run(f, 'agent_hub_run_parallel', {
    tasks: [{ prompt: 'a' }, { prompt: 'please fail' }, { prompt: 'c' }],
    max_concurrency: 1,
  }, exec());
  assert.equal(partial.ok, false);
  assert.equal(partial.results.filter((item) => item.ok).length, 2);
  assert.deepEqual(partial.failed.map((item) => item.key), ['auto-2']);

  // A validation rejection is still the batch error, not a per-item result.
  const thrown = await run(f, 'agent_hub_run_parallel', {
    tasks: [{ prompt: 'work', agent: 'not-an-agent' }],
  }, exec());
  assert.equal(thrown.ok, false);
  assert.match(thrown.error, /unknown agent/);
  assert.equal(thrown.results, undefined);

  const empty = await run(f, 'agent_hub_run_parallel', { tasks: [] }, exec());
  assert.match(empty.error, /tasks must be a non-empty array/);
});
