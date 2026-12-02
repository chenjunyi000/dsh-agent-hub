import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { searchProjectContent } from '../src/project-content-search.js';
import { createRouteHandler, isCrossSite, serveHttp, ROUTE_PREFIX } from '../src/routes.js';
import { createApprovals } from '../src/approvals.js';
import { createStore, defaultProfile } from '../src/store.js';
import { createTasks } from '../src/tasks.js';
import { createWorkers } from '../src/workers.js';
import { createSubagents } from '../src/subagents.js';
import { createCoordination } from '../src/coordination.js';
import { createTeamSessions } from '../src/team-sessions.js';
import { createTeamState, PAUSE_REASON, STOP_REASON } from '../src/team-state.js';

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-routes-'));
  const store = createStore({ file: path.join(dir, 'state.json'), now: () => 1000 });
  const calls = { snapshot: 0, force: 0, updates: 0, cancel: [] };
  const detector = {
    async snapshot(options = {}) {
      calls.snapshot += 1;
      if (options.force) calls.force += 1;
      return {
        claude: { installed: true, version: '2.1.0', path: 'C:\\tools\\claude.cmd', latestVersion: null, updateAvailable: false, checkedAt: 1, error: null },
        codex: { installed: false, version: null, path: null, latestVersion: '9.9.9', updateAvailable: false, checkedAt: 1, error: null },
      };
    },
    async checkUpdates() {
      calls.updates += 1;
      return {
        claude: { installed: true, version: '2.1.0', path: 'C:\\tools\\claude.cmd', latestVersion: '2.1.1', updateAvailable: true, checkedAt: 2, error: null },
      };
    },
    get(id) {
      return id === 'claude'
        ? { installed: true, version: '2.1.0', path: 'C:\\tools\\claude.cmd' }
        : undefined;
    },
  };
  const runner = {
    cancel(id) {
      calls.cancel.push(id);
      return id === 'run-1';
    },
  };
  const saved = new Map();
  const secrets = {
    source(name) { return saved.has(name) ? 'saved' : (process.env[name] ? 'env' : 'none'); },
    get(name) { return saved.get(name) ?? process.env[name] ?? ''; },
    set(name, value) { saved.set(name, value); },
    remove(name) { return saved.delete(name); },
  };
  const accountState = { accounts: [], active: { codex: null, claude: null }, pools: { codex: false, claude: false }, runs: [] };
  const accounts = {
    state() { return accountState; },
    importNative(provider) {
      accountState.accounts.push({ id: `imported-${provider}`, provider, home: 'C:\\home', signedIn: true, source: 'imported' });
      accountState.active[provider] = `imported-${provider}`;
      return accountState;
    },
    importFolder() { return accountState; },
    async startLogin(provider) {
      const run = { id: `login-${provider}`, provider, state: 'waiting', url: null, message: null, startedAt: 1 };
      accountState.runs.push(run);
      return run;
    },
    submitCode() { return accountState.runs[0]; },
    cancel() { accountState.runs.length = 0; return accountState; },
    select(provider, id) { accountState.active[provider] = id; return accountState; },
    pool(provider, enabled) { accountState.pools[provider] = enabled; return accountState; },
    remove(id) { accountState.accounts = accountState.accounts.filter((item) => item.id !== id); return accountState; },
  };
  const architect = {
    async start({ goal, cwd }) {
      return { ok: true, output: `planned: ${goal}`, goal, cwd, toolCalls: [], durationMs: 5 };
    },
  };
  const handler = createRouteHandler({ store, detector, runner, secrets, accounts, architect, now: () => 1234 });
  return { store, detector, runner, handler, calls, dir, secrets, saved, accounts, accountState, architect };
}

const request = (method, pathname, body = {}, query = new URLSearchParams()) => ({
  method,
  pathname,
  body,
  query,
  headers: {},
});

test('overview revision returns a watermark, waits for a store commit, and times out unchanged', async (t) => {
  const { handler, store, calls, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const readRevision = (params) => handler(request('GET', '/overview/revision', {}, new URLSearchParams(params)));
  const first = await readRevision();
  const { revision } = first.body;
  assert.equal(typeof revision, 'string');
  assert.ok(revision.length > 0);
  assert.deepEqual(first, { status: 200, body: { ok: true, revision } });
  assert.deepEqual(await readRevision({ since: 'old' }), first);
  assert.equal(calls.snapshot, 0);

  let settled = false;
  const unchanged = readRevision({ since: revision }).then(answer => { settled = true; return answer; });
  await handler(request('GET', '/overview'));
  await handler(request('GET', '/overview'));
  store.setSection('tasks', []);
  t.mock.timers.tick(24_999);
  await Promise.resolve();
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  assert.deepEqual(await unchanged, first);

  const pending = readRevision({ since: revision, teamSessionId: 'mine' });
  store.setSection('tasks', [{ id: 'private-task' }]);
  const updated = await pending;
  assert.notEqual(updated.body.revision, revision);
  assert.deepEqual(updated, { status: 200, body: { ok: true, revision: store.getRevision() } });
});

test('overview revision enforces session authorization before and after waiting', async (t) => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let allowed = true;
  const handle = createRouteHandler({ store, detector, runner, teamSessionAllowed: id => allowed && id === 'mine' });
  const get = (teamSessionId, since) => handle(request('GET', '/overview/revision', {},
    new URLSearchParams({ teamSessionId, since })));
  const revision = store.getRevision();

  assert.equal((await get('', revision)).status, 400);
  assert.equal((await get('other', revision)).status, 404);
  assert.equal((await handle(request('POST', '/overview/revision'))).status, 405);
  assert.deepEqual((await get('mine', 'old')).body, { ok: true, revision });
  const pending = get('mine', revision);
  allowed = false;
  store.setSection('tasks', [{ id: 'changed' }]);
  const denied = await pending;
  assert.equal(denied.status, 404);
  assert.equal(Object.hasOwn(denied.body, 'revision'), false);
});

test('overview revision aborts when the HTTP response closes', async (t) => {
  const { handler, store, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const req = Readable.from([]);
  Object.assign(req, { url: ROUTE_PREFIX + '/overview/revision?since=' + store.getRevision(), method: 'GET',
    headers: { host: '127.0.0.1:3000' } });
  const res = new Readable({ read() {} });
  res.writeHead = () => assert.fail('response already closed');
  const response = serveHttp(req, res, handler);
  assert.equal(res.listenerCount('close'), 1);
  res.emit('close');
  await response;
  assert.equal(res.listenerCount('close'), 0);
});

test('team overview scopes linked and pending tasks plus approvals to each host conversation', async (t) => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workers = { list: () => [
    { id: 'mine', leadSessionId: 'conversation-a' },
    { id: 'a-dispatch', leadSessionId: 'conversation-a', taskId: 'dispatch-a' },
    { id: 'a-approval', leadSessionId: 'conversation-a', taskId: 'approval-a' },
    { id: 'a-shared', leadSessionId: 'conversation-a', taskId: 'shared-unbound' },
    { id: 'other', leadSessionId: 'conversation-b' },
    { id: 'b-dispatch', leadSessionId: 'conversation-b', taskId: 'dispatch-b' },
    { id: 'b-shared', leadSessionId: 'conversation-b', taskId: 'shared-unbound' },
    { id: 'unbound', taskId: 'unresolved' },
  ], listForSession(sessionId) { return this.list().filter(worker => worker.leadSessionId === sessionId); } };
  const tasks = { list: () => [
    { id: 'task-a', workerId: 'mine' },
    { id: 'dispatch-a', stage: 'pending', workerId: null },
    { id: 'approval-a', stage: 'pending', workerId: null },
    { id: 'task-b', workerId: 'other' },
    { id: 'dispatch-b', stage: 'pending', workerId: null },
    { id: 'shared-unbound', stage: 'pending', workerId: null },
    { id: 'unresolved', stage: 'pending', workerId: null },
    { id: 'unlinked', stage: 'pending', workerId: null },
  ] };
  const approvals = createApprovals({ store, now: () => 1234 });
  const approvalA = approvals.request({ kind: 'task.full', summary: 'A approval', meta: { taskId: 'approval-a' } });
  const approvalB = approvals.request({ kind: 'task.full', summary: 'B approval', meta: { taskId: 'dispatch-b' } });
  const approvalShared = approvals.request({ kind: 'task.full', summary: 'Shared approval', meta: { taskId: 'shared-unbound' } });
  approvals.request({ kind: 'worktree.remove', summary: 'Unresolved approval', meta: { taskId: 'missing-task' } });
  const workerApproval = approvals.request({ kind: 'worker.resume', summary: 'Worker approval', meta: { workerId: 'mine' } });
  approvals.request({ kind: 'worker.resume', summary: 'Foreign worker with local task', meta: { workerId: 'other', taskId: 'task-a' } });
  approvals.request({ kind: 'worker.resume', summary: 'Unbound worker with local task', meta: { workerId: 'unbound', taskId: 'task-a' } });
  approvals.request({ kind: 'worker.resume', summary: 'Local worker with foreign task', meta: { workerId: 'mine', taskId: 'task-b' } });
  const coordination = createCoordination({ store });
  for (const scope of ['session:conversation-a', 'session:conversation-b', undefined]) {
    coordination.send({ to: 'architect', from: 'user', text: scope ?? 'global' }, { scope });
  }
  const subagents = createSubagents({ store });
  subagents.spawn('session:conversation-a', { name: 'A' });
  subagents.spawn('mine', { name: 'A nested' });
  subagents.spawn('other', { name: 'B nested' });
  const synced = [];
  const handle = createRouteHandler({ store, detector, runner, workers, tasks, approvals, coordination, subagents,
    syncTeamSessions(id, rows, roster) { synced.push([id, rows.map(row => row.id), roster.map(row => row.name)]); },
  });
  const scopedOverview = sessionId => handle(request('GET', '/overview', {}, new URLSearchParams({ teamSessionId: sessionId })));
  const first = (await scopedOverview('conversation-a')).body;
  assert.deepEqual(first.workers.map(row => row.id), ['mine', 'a-dispatch', 'a-approval', 'a-shared']);
  assert.deepEqual(first.tasks.map(row => row.id), ['task-a', 'dispatch-a', 'approval-a']);
  assert.deepEqual(new Set(first.approvals.map(row => row.id)), new Set([approvalA.id, workerApproval.id]));
  assert.equal(first.tasks.some(row => row.id === 'shared-unbound'), false);
  assert.equal(first.approvals.some(row => row.id === approvalShared.id), false);
  assert.equal(first.pendingApprovals, 2);
  assert.deepEqual(first.coordination.messages.map(row => row.text), ['session:conversation-a']);
  assert.equal(first.coordination.unread.unread, 1);

  const second = (await scopedOverview('conversation-b')).body;
  assert.deepEqual(second.tasks.map(row => row.id), ['task-b', 'dispatch-b']);
  assert.deepEqual(second.approvals.map(row => row.id), [approvalB.id]);
  assert.equal(second.tasks.some(row => row.id === 'shared-unbound'), false);
  assert.equal(second.approvals.some(row => row.id === approvalShared.id), false);
  assert.equal(second.pendingApprovals, 1);
  assert.deepEqual(synced, [
    ['conversation-a', ['mine', 'a-dispatch', 'a-approval', 'a-shared'], ['A', 'A nested']],
    ['conversation-b', ['other', 'b-dispatch', 'b-shared'], ['B nested']],
  ]);

  const global = (await handle(request('GET', '/overview'))).body;
  assert.equal(global.tasks.length, 8);
  assert.equal(global.approvals.length, 8);
  assert.equal(global.pendingApprovals, 8);

  const approved = await handle(request('POST', '/approvals/decide', { id: approvalA.id, decision: 'approved' }));
  const denied = await handle(request('POST', '/approvals/decide', { id: approvalB.id, decision: 'denied' }));
  assert.equal(approved.body.approval.status, 'approved');
  assert.equal(denied.body.approval.status, 'denied');
  const afterDecisionsA = (await scopedOverview('conversation-a')).body;
  const afterDecisionsB = (await scopedOverview('conversation-b')).body;
  assert.equal(afterDecisionsA.approvals.find(row => row.id === approvalA.id).status, 'approved');
  assert.equal(afterDecisionsA.pendingApprovals, 1);
  assert.equal(afterDecisionsB.approvals[0].status, 'denied');
  assert.equal(afterDecisionsB.pendingApprovals, 0);
});

test('scoped overview projects settled session workers with bounded reports and stable deduplication', async (t) => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const summary = 'Completed worker report. '.repeat(30);
  const records = [
    { id: 'worker-current', name: 'Build worker', leadSessionId: 'conversation-a', taskId: 'sub-current', status: 'idle', lastOutput: summary },
    { id: 'worker-active', name: 'Active worker', leadSessionId: 'conversation-a', status: 'running', transcript: [{ role: 'user', text: 'Run a check' }] },
    { id: 'worker-architect', name: 'Architect-owned', leadSessionId: 'conversation-a', architectScope: 'session:conversation-a', status: 'idle', lastOutput: 'private' },
    { id: 'worker-other', name: 'Other conversation', leadSessionId: 'conversation-b', status: 'idle', lastOutput: 'private' },
  ];
  const requestedSessions = [];
  const workers = {
    list(limit) { return limit === 60 ? records : [records.at(-1)]; }, // Ownership sees retained rows; the display page misses this session.
    listForSession(sessionId, limit) {
      requestedSessions.push([sessionId, limit]);
      return records.filter(row => row.leadSessionId === sessionId).slice(-limit).reverse();
    },
  };
  const subagents = { roster() { return [
    { id: 'sub-current', parentId: 'session:conversation-a', name: 'Completed child', status: 'done', checkpoint: { summary: 'child checkpoint' } },
    { id: 'sub-waiting', parentId: 'worker-active', name: 'Waiting child', status: 'blocked', reason: 'waiting for parent' },
    { id: 'sub-other', parentId: 'session:conversation-b', name: 'Private child', status: 'done' },
  ]; } };
  const codexBySession = {
    'conversation-a': [
      { id: 'codex-a', name: 'Codex child', status: 'completed', parent: null },
      { id: 'codex-a-grandchild', name: 'Codex grandchild', status: 'waiting', parent: 'codex-a' },
    ],
    'conversation-b': [{ id: 'codex-b', name: 'Other Codex', status: 'completed', parent: null }],
  };
  const codexResponses = new Map([
    ['conversation-a/codex-a', 'Codex completed report'],
    ['conversation-a/codex-a-grandchild', 'Grandchild is waiting'],
    ['conversation-b/codex-b', 'Other session report'],
  ]);
  const engine = { codexTaskState(sessionId, childId) {
    if (childId) return { response: codexResponses.get(`${sessionId}/${childId}`) };
    return { childThreads: codexBySession[sessionId] ?? [] };
  } };
  const handle = createRouteHandler({ store, detector, runner, workers, subagents, engine,
    syncTeamSessions() { return { addresses: {
      'worker-current': { parentSessionId: 'conversation-a', childSessionId: 'native-worker', mode: 'one-shot' },
      'sub-current': { parentSessionId: 'conversation-a', childSessionId: 'native-subagent', mode: 'one-shot' },
      'codex:codex-a': { parentSessionId: 'conversation-a', childSessionId: 'native-codex', mode: 'one-shot' },
    } }; },
  });
  const overview = sessionId => handle(request('GET', '/overview', {}, new URLSearchParams({ teamSessionId: sessionId })));

  const current = (await overview('conversation-a')).body;
  assert.deepEqual(current.workers.map(row => row.id), ['worker-active', 'worker-current']);
  assert.deepEqual(current.sessionWorkers.map(row => row.id), [
    'worker-active', 'worker-current', 'sub-waiting', 'codex:codex-a', 'codex:codex-a-grandchild',
  ]);
  const completed = current.sessionWorkers.find(row => row.id === 'worker-current');
  assert.deepEqual([completed.source, completed.status, completed.address.childSessionId], ['worker', 'completed', 'native-worker']);
  assert.ok(completed.summary.length <= 512);
  assert.match(completed.summary, /^Completed worker report/);
  assert.equal(current.sessionWorkers.filter(row => row.id === 'worker-current').length, 1);
  assert.equal(current.sessionWorkers.some(row => row.id === 'sub-current'), false);
  assert.deepEqual(current.sessionWorkers.find(row => row.id === 'sub-waiting').status, 'waiting');
  assert.deepEqual(current.sessionWorkers.find(row => row.id === 'codex:codex-a').summary, 'Codex completed report');
  assert.equal(current.sessionWorkers.some(row => /other|private|unbound/i.test(`${row.id} ${row.name} ${row.summary ?? ''}`)), false);

  const other = (await overview('conversation-b')).body;
  assert.deepEqual(other.workers.map(row => row.id), ['worker-other']);
  assert.deepEqual(other.sessionWorkers.map(row => row.id), ['worker-other', 'sub-other', 'codex:codex-b']);
  assert.deepEqual(requestedSessions, [['conversation-a', 60], ['conversation-b', 60]]);
});

test('scoped overview returns an empty worker projection when host services are unavailable', async (t) => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const handler = createRouteHandler({ store, detector, runner,
    workers: { listForSession: () => [], list: () => [] },
  });
  const answer = await handler(request('GET', '/overview', {}, new URLSearchParams({ teamSessionId: 'empty-session' })));
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body.sessionWorkers, []);
});

test('scoped overview passes verified fallback host rows through with their source', async (t) => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const hostRow = { id: 'cold-host', name: 'Cold host child', status: 'completed', source: 'host',
    address: { parentSessionId: 'conversation-a', childSessionId: 'cold-host', mode: 'one-shot' } };
  const diagnostic = `Host subagent catalog unavailable; read-only session headers were used instead: ${'SUBAGENTS_BROKEN: boom '.repeat(20)}`;
  const handler = createRouteHandler({ store, detector, runner,
    workers: { listForSession: () => [], list: () => [] },
    // No sessionWorkers: the route must hand the verified host rows to its fallback.
    syncTeamSessions() { return { hosts: [hostRow], hostSource: 'sessions', hostDiagnostic: diagnostic }; },
  });
  const answer = await handler(request('GET', '/overview', {}, new URLSearchParams({ teamSessionId: 'conversation-a' })));
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body.sessionWorkers, [hostRow]);
  assert.equal(answer.body.sessionHostSource, 'sessions');
  assert.ok(answer.body.sessionHostDiagnostic.length <= 240);
  assert.match(answer.body.sessionHostDiagnostic, /SUBAGENTS_BROKEN/);
});

test('scoped overview stays available and explains a missing host subagent service', async (t) => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = { id: 'conversation-a', header: { id: 'conversation-a' }, events: [],
    snapshotEvents() { return this.events; }, append(type, data) { this.events.push({ type, data }); } };
  const sessions = new Map([[root.id, root]]);
  // The host mounts no `subagents` and no `sessionQuery` service.
  const ctx = { get: key => ({ sessions, agents: { async create() { throw new Error('unexpected child write'); } } })[key] };
  const handler = createRouteHandler({ store, detector, runner,
    workers: { listForSession: () => [], list: () => [] },
    syncTeamSessions: createTeamSessions({ ctx, engine: {} }),
  });
  const answer = await handler(request('GET', '/overview', {}, new URLSearchParams({ teamSessionId: 'conversation-a' })));
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body.sessionWorkers, []);
  assert.equal(answer.body.sessionHostSource, 'unavailable');
  assert.match(answer.body.sessionHostDiagnostic, /subagent service is unavailable/i);
});

test('scoped overview exposes the latest team snapshot without its objective', async (t) => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = 1000;
  const teamState = createTeamState({ store, now: () => clock });
  const olderScope = 'team:alpha/lead:conversation-a';
  const latestScope = 'team:alpha/architect:conversation-a';

  teamState.ensureTeam(olderScope, { sessionId: 'conversation-a', objective: 'secret older objective' });
  clock = 2000;
  teamState.updateTeam(olderScope, { status: 'running', round: 2, dispatchRevision: 3, reviewedRevision: 2 });
  clock = 3000;
  teamState.ensureTeam(latestScope, { sessionId: 'conversation-a', objective: 'secret newest objective' });
  teamState.updateTeam(latestScope, {
    status: 'waiting', round: 4, generation: 1, dispatchRevision: 7, reviewedRevision: 6,
    summary: 's'.repeat(1_200), error: 'e'.repeat(1_500),
  });
  clock = 4000;
  teamState.ensureTeam('team:beta/lead:conversation-b', { sessionId: 'conversation-b', objective: 'another team' });

  // The listing is newest first and one session may own several scopes.
  assert.deepEqual(teamState.listTeams().map(row => row.scope), ['team:beta/lead:conversation-b', latestScope, olderScope]);
  assert.equal(teamState.teamForSession('conversation-a').scope, latestScope, 'the newest snapshot of a session wins');
  assert.equal(teamState.teamForSession('conversation-c'), null);
  assert.equal(teamState.teamForSession(''), null);

  const handler = createRouteHandler({ store, detector, runner, teamState });
  const scoped = await handler(request('GET', '/overview', {}, new URLSearchParams({ teamSessionId: 'conversation-a' })));
  assert.equal(scoped.status, 200);
  assert.equal(scoped.body.teamScope, latestScope);
  assert.deepEqual(scoped.body.team, {
    scope: latestScope,
    status: 'waiting',
    round: 4,
    generation: 1,
    dispatchRevision: 7,
    reviewedRevision: 6,
    updatedAt: 3000,
    summary: 's'.repeat(1000),
    error: 'e'.repeat(1000),
  });
  assert.equal(Object.hasOwn(scoped.body.team, 'objective'), false, 'the objective never reaches the browser');
  assert.equal(JSON.stringify(scoped.body).includes('secret newest objective'), false);
  assert.equal(scoped.body.coordination.notes.length, 0, 'a team with no notes shows an empty blackboard');

  const withoutTeam = await handler(request('GET', '/overview', {}, new URLSearchParams({ teamSessionId: 'conversation-c' })));
  assert.equal(withoutTeam.body.team, null);
  assert.equal(withoutTeam.body.teamScope, null);

  const global = await handler(request('GET', '/overview'));
  assert.equal(Object.hasOwn(global.body, 'team'), false, 'the global overview keeps its old shape');
  assert.equal(Object.hasOwn(global.body, 'teamScope'), false);
});

test('team control pauses, stops and resumes one team and cancels only its live workers', async (t) => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const teamState = createTeamState({ store });
  const scope = 'team:alpha/architect:arch-1';
  teamState.ensureTeam(scope, { sessionId: 'conversation-a', objective: 'ship the hub' });
  teamState.updateTeam(scope, {
    status: 'waiting', dispatchRevision: 2, pendingTurn: { prompt: 'review', reservedAt: 1 },
  });

  const rows = [
    { id: 'worker-running', status: 'running', architectScope: 'arch-1', teamProfileId: 'alpha' },
    { id: 'worker-queued', status: 'queued', architectScope: 'arch-1', teamProfileId: 'alpha' },
    { id: 'worker-parked', status: 'parked', architectScope: 'arch-1', teamProfileId: 'alpha' },
    { id: 'worker-idle', status: 'idle', architectScope: 'arch-1', teamProfileId: 'alpha' },
    { id: 'worker-failed', status: 'failed', architectScope: 'arch-1', teamProfileId: 'alpha' },
    { id: 'worker-foreign', status: 'running', architectScope: 'other', teamProfileId: 'alpha' },
  ];
  const cancels = [];
  const workers = {
    listForSession(sessionId, limit) {
      assert.equal(sessionId, 'conversation-a');
      assert.equal(limit, 200);
      return rows;
    },
    list(limit) {
      assert.equal(limit, 200);
      return rows;
    },
    cancel(id) {
      cancels.push(id);
      return { id, status: 'cancelled' };
    },
  };
  const aborts = [];
  const starts = [];
  const architect = {
    abortScope(value, reason) {
      aborts.push([value, reason]);
      return true;
    },
    isRunning() { return false; },
    async start(options, previous) {
      starts.push({ options, previous });
      return { ok: true, output: 'resumed', sessionId: 'arch-native', durationMs: 1 };
    },
  };
  const handler = createRouteHandler({ store, detector, runner, teamState, workers, architect });
  const send = (body) => handler(request('POST', '/team/control', body));

  const paused = await send({ action: 'pause', teamSessionId: 'conversation-a' });
  assert.equal(paused.status, 200);
  assert.equal(paused.body.ok, true);
  assert.equal(paused.body.team.scope, scope);
  assert.equal(paused.body.team.status, 'paused');
  assert.equal(paused.body.team.generation, 1);
  assert.equal(paused.body.team.error, PAUSE_REASON);
  assert.equal(paused.body.team.dispatchRevision, 2);
  assert.equal(teamState.getTeam(scope).pendingTurn, null, 'pause clears the reserved turn');
  assert.deepEqual(cancels, ['worker-running', 'worker-queued', 'worker-parked'],
    'only the live rows of this team are cancelled');
  assert.deepEqual(aborts, [[scope, PAUSE_REASON]], 'the live architect turn is aborted with the pause reason');

  const stopped = await send({ action: 'stop', teamSessionId: 'conversation-a' });
  assert.equal(stopped.status, 200);
  assert.equal(stopped.body.team.status, 'paused');
  assert.equal(stopped.body.team.generation, 2);
  assert.equal(stopped.body.team.error, STOP_REASON);
  assert.deepEqual(cancels, [
    'worker-running', 'worker-queued', 'worker-parked',
    'worker-running', 'worker-queued', 'worker-parked',
  ]);
  assert.deepEqual(aborts.at(-1), [scope, STOP_REASON]);

  const resumed = await send({ action: 'resume', teamSessionId: 'conversation-a' });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.team.status, 'running');
  assert.equal(resumed.body.team.generation, 3);
  assert.equal(resumed.body.team.error, null);
  assert.equal(resumed.body.team.dispatchRevision, 3, 'a resume opens a new dispatch watermark');
  assert.equal(resumed.body.team.reviewedRevision, 0, 'the review watermark is kept');
  assert.equal(starts.length, 1, 'resume continues the saved architect run');
  assert.equal(starts[0].options.goal, 'ship the hub');
  assert.equal(starts[0].options.force, true);

  // Scope resolution works without a host session.
  const scoped = await send({ action: 'pause', scope });
  assert.equal(scoped.status, 200);
  assert.equal(scoped.body.team.status, 'paused');

  const beforeInvalid = { cancels: cancels.length, aborts: aborts.length };
  const invalid = await send({ action: 'explode', teamSessionId: 'conversation-a' });
  assert.equal(invalid.status, 400);
  const missingId = await send({ action: 'pause' });
  assert.equal(missingId.status, 400);
  const missing = await send({ action: 'pause', teamSessionId: 'conversation-missing' });
  assert.equal(missing.status, 404);
  const missingScope = await send({ action: 'stop', scope: 'team:missing/architect:none' });
  assert.equal(missingScope.status, 404);
  assert.equal((await handler(request('GET', '/team/control'))).status, 404,
    'the read-only pass does not expose the write route');
  assert.deepEqual({ cancels: cancels.length, aborts: aborts.length }, beforeInvalid,
    'refused requests do not cancel workers or abort the architect');

  const finished = teamState.finishTeam(scope, 'done', []);
  assert.equal(finished.ok, true);
  const completed = await send({ action: 'pause', teamSessionId: 'conversation-a' });
  assert.equal(completed.status, 409);
  const completedResume = await send({ action: 'resume', scope });
  assert.equal(completedResume.status, 409);
  assert.equal(teamState.getTeam(scope).status, 'completed', 'a completed team stays completed');
  assert.deepEqual({ cancels: cancels.length, aborts: aborts.length }, beforeInvalid);
});

test('paused team resume stays in its native session when only another workspace has a saved run', async (t) => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const teamState = createTeamState({ store });
  const goal = 'shared objective';
  const scope = 'team:alpha/architect:architect:' + 'a'.repeat(64);
  const otherScope = 'team:alpha/architect:architect:' + 'b'.repeat(64);
  teamState.ensureTeam(scope, { sessionId: 'native-a', objective: goal });
  teamState.ensureTeam(otherScope, { sessionId: 'native-b', objective: goal });
  teamState.pauseTeam(scope);
  teamState.pauseTeam(otherScope);
  const otherRun = store.recordArchitectRun({
    goal, sessionId: 'native-b', profileId: 'alpha', cwd: dir, agent: 'codex', paused: true,
  });

  const starts = [];
  const architect = {
    isRunning() { return false; },
    async start(options, previous) {
      starts.push({ options, previous });
      if (previous.sessionId === 'native-a') {
        throw Object.assign(new Error('The architect workspace does not match the expected team scope.'), {
          code: 'AGENT_HUB_CONFLICT',
        });
      }
      return { ok: true, sessionId: previous.sessionId };
    },
  };
  const handler = createRouteHandler({ store, detector, runner, teamState, architect });
  const response = await handler(request('POST', '/team/control', { action: 'resume', scope }));
  assert.equal(response.status, 200);
  assert.equal(response.body.team.status, 'running');
  assert.equal(teamState.getTeam(otherScope).status, 'paused');
  assert.equal(starts.length, 1);
  assert.deepEqual(starts[0].previous, { sessionId: 'native-a', goal, profileId: 'alpha' });
  assert.equal(starts[0].options.cwd, undefined);
  assert.equal(starts[0].options.agent, undefined);
  assert.equal(starts[0].options.expectedTeamScope, scope);
  assert.deepEqual(store.listArchitectRuns(20).map(({ id }) => id), [otherRun.id]);

  const other = await handler(request('POST', '/team/control', { action: 'resume', scope: otherScope }));
  assert.equal(other.status, 200);
  assert.equal(starts[1].previous.id, otherRun.id);
  assert.equal(starts[1].options.cwd, dir);
  assert.equal(starts[1].options.expectedTeamScope, otherScope);
});

test('team resume requeues its stopped workers and asks the manager to relaunch them', async (t) => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const teamState = createTeamState({ store });
  const scope = 'team:alpha/architect:arch-2';
  teamState.ensureTeam(scope, { sessionId: 'conversation-b', objective: 'resume the work' });
  teamState.updateTeam(scope, { status: 'paused', dispatchRevision: 2, reviewedRevision: 2, error: 'paused' });
  const seed = (id, status, extra = {}) => store.upsertWorker({
    id, name: id, agent: 'claude', model: 'default', cwd: 'C:\\work', status,
    architectScope: 'arch-2', teamProfileId: 'alpha',
    transcript: [{ role: 'user', text: `do ${id}`, at: 1 }],
    ...extra,
  });
  seed('worker-failed', 'failed', { attempt: 2, error: 'boom' });
  seed('worker-cancelled', 'cancelled', { attempt: 1 });
  seed('worker-other', 'failed', { architectScope: 'arch-other', attempt: 1 });

  const resumedIds = [];
  const workers = {
    listForSession() { return store.listWorkers(200); },
    list() { return store.listWorkers(200); },
    resumeQueued(ids) { resumedIds.push(...ids); return ids; },
  };
  const handler = createRouteHandler({ store, detector, runner, teamState, workers });
  const answer = await handler(request('POST', '/team/control', { action: 'resume', scope }));
  assert.equal(answer.status, 200);
  assert.equal(answer.body.team.status, 'running');
  assert.equal(answer.body.team.dispatchRevision, 3);

  assert.deepEqual(resumedIds.sort(), ['worker-cancelled', 'worker-failed'],
    'the manager relaunches exactly the rows the snapshot requeued');
  const failed = store.getWorker('worker-failed');
  assert.equal(failed.status, 'queued');
  assert.equal(failed.attempt, 3);
  assert.equal(failed.error, null);
  assert.equal(store.getWorker('worker-cancelled').status, 'queued');
  assert.equal(store.getWorker('worker-cancelled').attempt, 1, 'a cancel does not consume an attempt');
  assert.equal(store.getWorker('worker-other').status, 'failed', 'another architect scope is untouched');
});

test('team pause and stop allow worker relaunch, while manual cancel abandons the worker', async (t) => {
  const { store, detector, dir } = fixture();
  const calls = [];
  const runner = {
    async run({ id, prompt, timeoutMs }) {
      calls.push({ prompt, timeoutMs });
      return { id, ok: true, output: 'done', exitCode: 0, durationMs: 1 };
    },
  };
  const workers = createWorkers({ store, detector, runner, now: () => 1000 });
  t.after(() => {
    workers.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const teamState = createTeamState({ store, now: () => 1000 });
  const scope = 'lead:conversation-a';
  teamState.ensureTeam(scope, { sessionId: 'conversation-a' });
  const handler = createRouteHandler({ store, detector, runner, workers, teamState });
  const control = (action) => handler(request('POST', '/team/control', { scope, action }));
  const seed = (id) => store.upsertWorker({
    id, name: id, agent: 'claude', cwd: dir, status: 'queued',
    leadSessionId: 'conversation-a',
    lastTimeoutMs: 60_000,
    queuedStart: { timeoutMs: 60_000, needsOriginalArgs: false },
    transcript: [{ role: 'user', text: id, at: 1 }],
  });

  seed('manual');
  const cancelled = await handler(request('POST', '/workers/cancel', { id: 'manual' }));
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.worker.abandoned, true);

  for (const action of ['pause', 'stop']) {
    const id = `worker-${action}`;
    seed(id);
    assert.equal((await control(action)).status, 200);
    assert.equal(store.getWorker(id).status, 'cancelled');
    assert.equal(store.getWorker(id).abandoned, false);

    assert.equal((await control('resume')).status, 200);
    const settled = await workers.whenSettled(id);
    assert.equal(settled.status, 'idle', settled.error);
    assert.deepEqual(calls.at(-1), { prompt: id, timeoutMs: 60_000 });
  }

  assert.equal(calls.length, 2);
  assert.equal(store.getWorker('manual').status, 'cancelled');
  assert.equal(store.getWorker('manual').abandoned, true);
});

test('coordination notes routes read and write one scope without leaking another', async (t) => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const coordination = createCoordination({ store, now: () => 5000 });
  const handler = createRouteHandler({ store, detector, runner, coordination });
  const read = (scope) => handler(request('GET', '/coordination/notes', {},
    scope === undefined ? new URLSearchParams() : new URLSearchParams({ scope })));

  // A legacy call keeps its old body and its global blackboard.
  assert.deepEqual((await read()).body, { ok: true, notes: [] });
  assert.deepEqual((await read('team:alpha/lead:session-a')).body, { ok: true, scope: 'team:alpha/lead:session-a', notes: [] });

  const globalSet = await handler(request('POST', '/coordination/notes', { key: 'status', value: 'global note' }));
  assert.equal(Object.hasOwn(globalSet.body, 'scope'), false);
  const scopedSet = await handler(request('POST', '/coordination/notes', {
    key: 'status', value: 'alpha note', scope: 'team:alpha/lead:session-a',
  }));
  assert.deepEqual(scopedSet.body.scope, 'team:alpha/lead:session-a');
  assert.deepEqual(scopedSet.body.notes.map(note => [note.scope, note.key, note.value]),
    [['team:alpha/lead:session-a', 'status', 'alpha note']]);
  await handler(request('POST', '/coordination/notes', { key: 'status', value: 'beta note', scope: 'team:beta/lead:session-b' }));

  assert.deepEqual((await read()).body.notes.map(note => note.value), ['global note']);
  assert.deepEqual((await read('team:alpha/lead:session-a')).body.notes.map(note => note.value), ['alpha note']);
  assert.deepEqual((await read('team:beta/lead:session-b')).body.notes.map(note => note.value), ['beta note']);
  assert.deepEqual((await read('  team:alpha/lead:session-a  ')).body.scope, 'team:alpha/lead:session-a',
    'a scope is trimmed');
  assert.deepEqual((await read('   ')).body.scope, 'global', 'a blank scope is the legacy global one');

  // Removing one team's key leaves the same key in every other scope.
  const removed = await handler(request('DELETE', '/coordination/notes', {
    key: 'status', scope: 'team:alpha/lead:session-a',
  }));
  assert.deepEqual(removed.body.scope, 'team:alpha/lead:session-a');
  assert.deepEqual(removed.body.notes, []);
  assert.deepEqual((await read()).body.notes.map(note => note.value), ['global note']);
  assert.deepEqual((await read('team:beta/lead:session-b')).body.notes.map(note => note.value), ['beta note']);

  // Unusable scopes are refused before anything is read or written.
  const tooLong = 'x'.repeat(513);
  assert.equal((await read(tooLong)).status, 400);
  assert.equal((await handler(request('POST', '/coordination/notes', { key: 'bad', value: 'v', scope: 7 }))).status, 400);
  assert.equal((await handler(request('POST', '/coordination/notes', { key: 'bad', value: 'v', scope: tooLong }))).status, 400);
  assert.equal((await handler(request('DELETE', '/coordination/notes', { key: 'status', scope: {} }))).status, 400);
  assert.equal((await read()).body.notes.some(note => note.key === 'bad'), false, 'a refused write changes no scope');
  assert.deepEqual((await read()).body.notes.map(note => note.value), ['global note']);
});

test('coordination message routes filter one team scope and refuse an unusable one', async (t) => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const coordination = createCoordination({ store, now: () => 5000 });
  const handler = createRouteHandler({ store, detector, runner, coordination });
  const read = (scope) => handler(request('GET', '/coordination/messages', {},
    scope === undefined ? new URLSearchParams() : new URLSearchParams({ scope })));

  for (let index = 0; index < 3; index += 1) {
    coordination.send({ to: 'architect', from: 'user', text: `alpha ${index}` }, { scope: 'team:alpha/architect:a' });
  }
  coordination.send({ to: 'architect', from: 'user', text: 'beta' }, { scope: 'team:beta/architect:b' });
  coordination.send({ to: 'architect', from: 'user', text: 'legacy' });

  // A scoped page is strict: it returns that team's messages, newest first,
  // and never the unscoped legacy row that belongs to the global mailbox.
  const alpha = await read('team:alpha/architect:a');
  assert.deepEqual(alpha.body.messages.map(message => message.text), ['alpha 2', 'alpha 1', 'alpha 0']);
  assert.deepEqual((await read('  team:alpha/architect:a  ')).body.messages.map(message => message.text),
    ['alpha 2', 'alpha 1', 'alpha 0'], 'a scope is trimmed');
  assert.deepEqual((await read('team:beta/architect:b')).body.messages.map(message => message.text), ['beta']);

  // Without a scope (or with a blank one) the former global read is kept.
  const legacyOrder = ['legacy', 'beta', 'alpha 2', 'alpha 1', 'alpha 0'];
  assert.deepEqual((await read()).body.messages.map(message => message.text), legacyOrder);
  assert.deepEqual((await read('   ')).body.messages.map(message => message.text), legacyOrder);

  // `to` still narrows a scoped page.
  coordination.send({ to: 'worker-a', from: 'architect', text: 'alpha to worker' }, { scope: 'team:alpha/architect:a' });
  const addressed = await handler(request('GET', '/coordination/messages', {}, new URLSearchParams({
    scope: 'team:alpha/architect:a', to: 'worker-a',
  })));
  assert.deepEqual(addressed.body.messages.map(message => message.text), ['alpha to worker']);

  // An unusable scope is refused before anything is read, and it changes no
  // other team's view.
  assert.equal((await read('x'.repeat(513))).status, 400);
  assert.deepEqual((await read('team:beta/architect:b')).body.messages.map(message => message.text), ['beta']);
});

test('coordination message route caps a page at 200 and passes a scoped read through', async (t) => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const seen = [];
  const coordination = {
    listMessages(options) { seen.push(options); return []; },
    listNotes() { return []; },
  };
  const handler = createRouteHandler({ store, detector, runner, coordination });
  const read = (params) => handler(request('GET', '/coordination/messages', {}, params));

  assert.equal((await read(new URLSearchParams({ limit: '999', scope: 'team:alpha/architect:a' }))).status, 200);
  assert.deepEqual(seen[0], { limit: 200, scope: 'team:alpha/architect:a', strictScope: true });

  assert.equal((await read(new URLSearchParams({ limit: '20' }))).status, 200);
  assert.deepEqual(seen[1], { limit: '20' });
  assert.equal((await read(new URLSearchParams())).status, 200);
  assert.deepEqual(seen[2], {}, 'no limit keeps the coordination default');

  assert.equal((await read(new URLSearchParams({ scope: 'x'.repeat(513) }))).status, 400);
  assert.equal(seen.length, 3, 'an unusable scope is refused before the mailbox is read');
});

test('worker session listing filters ownership before applying the global page limit', async (t) => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertWorker({ id: 'older-session-worker', name: 'Older', leadSessionId: 'conversation-a', status: 'idle' });
  for (let index = 0; index < 40; index += 1) {
    store.upsertWorker({ id: `other-${index}`, name: `Other ${index}`, leadSessionId: 'conversation-b', status: 'idle' });
  }
  const workers = createWorkers({ store, detector, runner });
  assert.equal(workers.list(30).some(row => row.id === 'older-session-worker'), false);
  assert.deepEqual(workers.listForSession('conversation-a', 60).map(row => row.id), ['older-session-worker']);
});

test('session team selection writes per-session state and scoped overview returns it', async (t) => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const selected = new Map();
  const engine = {
    sessionTeamProfileId(sessionId) { return selected.get(sessionId) ?? null; },
    setSessionTeamProfileId(sessionId, profileId) {
      if (profileId === null) selected.delete(sessionId);
      else selected.set(sessionId, profileId);
      return this.sessionTeamProfileId(sessionId);
    },
  };
  const handler = createRouteHandler({ store, detector, runner, engine,
    teamSessionAllowed: sessionId => sessionId !== 'hidden-session' });
  const overview = sessionId => handler(request('GET', '/overview', {}, new URLSearchParams({ teamSessionId: sessionId })));
  const setTeam = (sessionId, profileId) => handler(request('PUT', '/session-team', { sessionId, profileId }));

  assert.equal((await overview('conversation-a')).body.sessionTeamProfileId, null);
  assert.deepEqual((await setTeam('conversation-a', 'review')).body, { ok: true, sessionTeamProfileId: 'review' });
  assert.deepEqual((await setTeam('conversation-b', 'other')).body, { ok: true, sessionTeamProfileId: 'other' });
  assert.equal((await overview('conversation-a')).body.sessionTeamProfileId, 'review');
  assert.equal((await overview('conversation-b')).body.sessionTeamProfileId, 'other');
  assert.equal(Object.hasOwn((await handler(request('GET', '/overview'))).body, 'sessionTeamProfileId'), false);
  assert.equal((await setTeam('conversation-a', null)).body.sessionTeamProfileId, null);
  assert.equal((await overview('conversation-a')).body.sessionTeamProfileId, null);
  assert.equal((await setTeam('hidden-session', 'review')).status, 404);
  assert.equal((await handler(request('PUT', '/session-team', { sessionId: 'bad', profileId: 'review', extra: true }))).status, 400);
});

test('task file mentions resolve project and task worktree scope on the server', async (t) => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const project = path.join(dir, 'project');
  const checkout = path.join(dir, 'checkout');
  const unrelated = path.join(dir, 'unrelated');
  for (const [root, file] of [[project, 'Project notes.md'], [checkout, 'Checkout notes.md'], [unrelated, 'Unrelated notes.md']]) {
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, file), 'file contents must stay out of the catalog');
  }
  const tasks = { get: id => id === 'draft' ? { cwd: project, worktreeId: 'tree' } : null, list: () => [] };
  const tree = { id: 'tree', repo: project, path: checkout, status: 'active' };
  const worktrees = { get: id => id === tree.id ? tree : null, list: () => [tree] };
  const handle = createRouteHandler({ store, detector, runner, tasks, worktrees, workspaceRoots: () => [project] });
  const find = scope => handle(request('GET', '/tasks/files', {}, new URLSearchParams({ ...scope, q: 'notes' })));

  const shared = await find({ projectPath: project });
  assert.equal(shared.status, 200);
  assert.deepEqual(shared.body.files, [{ name: 'Project notes.md', path: 'Project notes.md', isDir: false }]);
  for (const scope of [{ projectPath: project, worktreeId: 'tree' }, { taskId: 'draft' }]) {
    assert.deepEqual((await find(scope)).body.files, [{ name: 'Checkout notes.md', path: 'Checkout notes.md', isDir: false }]);
  }
  for (const scope of [{ projectPath: unrelated }, { projectPath: unrelated, worktreeId: 'tree' }, { taskId: 'absent' }, { taskId: 'draft', projectPath: unrelated }]) {
    const response = await find(scope);
    assert.equal(response.status, 404);
    assert.equal(response.body.files, undefined);
  }
  tree.status = 'removed';
  assert.equal((await find({ taskId: 'draft' })).status, 404);
});

test('board workspace changes are scoped to the current registered task checkout', async t => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const project = path.join(dir, 'project');
  const checkout = path.join(dir, 'tree');
  const pending = Promise.withResolvers();
  const calls = [];
  const changes = { branch: 'topic', head: 'a'.repeat(40), files: [], truncated: false };
  let task = { id: 'task', cwd: project, worktreeId: 'tree' };
  const tasks = { get: id => id === 'task' ? task : null };
  const worktrees = { get: id => id === 'tree' ? { repo: project, path: checkout, status: 'active' } : null };
  const boardChanges = {
    status: cwd => { calls.push(['list', cwd]); return changes; },
    diff: (cwd, file, side) => { calls.push(['diff', cwd, file, side]); return pending.promise; },
  };
  const handle = createRouteHandler({ store, detector, runner, tasks, worktrees, boardChanges, workspaceRoots: () => [project] });
  const get = (suffix, params) => handle(request('GET', '/tasks/changes' + suffix, {}, new URLSearchParams({ taskId: 'task', ...params })));
  assert.equal((await get('', { taskId: 'unknown' })).status, 404);
  assert.deepEqual((await get('', {})).body, { checkout, changes, ok: true });
  assert.equal((await get('/diff', { expectedCheckout: project, path: 'notes.txt', side: 'staged' })).status, 409);
  assert.equal((await get('/diff', { expectedCheckout: checkout, path: 'notes.txt', side: 'both' })).status, 400);
  assert.deepEqual(calls, [['list', checkout]]);
  const old = get('/diff', { expectedCheckout: checkout, path: 'notes.txt', side: 'staged' });
  assert.deepEqual(calls.at(-1), ['diff', checkout, 'notes.txt', 'staged']);
  task = { ...task, worktreeId: null };
  pending.resolve({ patch: 'stale', truncated: false });
  assert.equal((await old).status, 409);
});

test('board workspace writes require the current checkout snapshot and discard a replaced scope', async t => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const project = path.join(dir, 'project');
  const checkout = path.join(dir, 'tree');
  const changes = { branch: 'topic', head: 'a'.repeat(40), files: [] };
  const task = { id: 'task', cwd: project, worktreeId: 'tree' };
  const tasks = { get: id => id === task.id ? task : null };
  const calls = [];
  let worktreePath = checkout;
  const worktrees = { get: id => id === 'tree' ? { repo: project, path: worktreePath, status: 'active' } : null };
  const boardChanges = {
    stage: (cwd, { assertCheckout, ...data }) => { assertCheckout(); calls.push(['stage', cwd, data]); return { changes }; },
    commit: (cwd, { assertCheckout, ...data }) => {
      assertCheckout();
      calls.push(['commit', cwd, data]);
      worktreePath = path.join(dir, 'replacement');
      return { changes, head: 'b'.repeat(40) };
    },
  };
  const handle = createRouteHandler({ store, detector, runner, tasks, worktrees, boardChanges, workspaceRoots: () => [project] });
  const send = (operation, data) => handle(request('POST', '/tasks/changes/' + operation, {
    id: task.id, expectedCheckout: checkout, expectedHead: changes.head, expectedBranch: changes.branch, ...data,
  }));
  assert.equal((await send('stage', { expectedCheckout: project, staged: true, all: true })).status, 409);
  assert.equal((await send('stage', { staged: true, all: true, paths: ['a'] })).status, 400);
  assert.equal((await send('commit', { expectedHead: 'short', message: 'message' })).status, 400);
  assert.deepEqual(calls, []);
  assert.deepEqual((await send('stage', { staged: false, all: true })).body, { ok: true, changes });
  const commit = await send('commit', { message: 'Commit selected changes' });
  assert.deepEqual(commit.body, { ok: true, changes: null, head: 'b'.repeat(40), scopeChanged: true });
  assert.deepEqual(calls, [
    ['stage', checkout, { expectedHead: changes.head, expectedBranch: 'topic', all: true, staged: false }],
    ['commit', checkout, { expectedHead: changes.head, expectedBranch: 'topic', message: 'Commit selected changes' }],
  ]);
});

test('board Actions reads only a registered project and validates the scoped run reference', async t => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const project = path.join(dir, 'registered');
  const repo = { url: 'https://github.com/fixture/board' };
  const board = { repo, runs: [{ id: 71 }] };
  const detail = { jobs: [], artifacts: [] };
  const pending = Promise.withResolvers();
  const calls = [];
  let roots = [project];
  const boardGithub = {
    listActionRuns: cwd => { calls.push(['list', cwd]); return board; },
    readActionRun: (cwd, id, options) => {
      calls.push(['run', cwd, id, options]);
      if (id === 72) return pending.promise;
      return detail;
    },
  };
  const handle = createRouteHandler({ store, detector, runner, boardGithub, workspaceRoots: () => roots });
  const get = (suffix, params) => handle(request('GET', '/tasks/github/actions' + suffix, {},
    new URLSearchParams({ projectPath: project, ...params })));
  assert.equal((await get('', { projectPath: dir })).status, 404);
  for (const runId of ['', '-1', '1e3', '9007199254740992', '5/jobs']) {
    assert.equal((await get('/run', { runId, expectedRepoUrl: repo.url })).status, 400);
  }
  assert.equal((await get('/run', { runId: 71 })).status, 400);
  assert.equal((await get('/run', { runId: 71, expectedRepoUrl: repo.url, attempt: '1/jobs' })).status, 400);
  assert.deepEqual(calls, []);
  assert.deepEqual((await get('', {})).body, { ...board, ok: true });
  assert.deepEqual((await get('/run', { runId: 71, expectedRepoUrl: repo.url })).body, { detail, ok: true });
  assert.deepEqual(calls, [['list', project], ['run', project, 71, { repoUrl: repo.url }]]);
  const delayed = get('/run', { runId: 72, expectedRepoUrl: repo.url, attempt: 3 });
  assert.deepEqual(calls.at(-1), ['run', project, 72, { repoUrl: repo.url, attempt: 3 }]);
  roots = [];
  pending.resolve(detail);
  assert.equal((await delayed).status, 409);
});

test('GitHub issues import atomically into an approved workspace and refresh only before starting', async t => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { createTasks } = await import('../src/tasks.js');
  const project = path.join(dir, 'checked-out-project');
  const repoUrl = 'https://github.com/fixture-labs/board-issues';
  const issue = number => ({ number, title: `Issue ${number}`, body: 'Fixture issue body',
    state: 'open', url: `${repoUrl}/issues/${number}`, updatedAt: '2026-11-27T01:00:00Z' });
  const calls = [];
  let issues = [issue(41), issue(42)];
  const tasks = createTasks({ store });
  const boardGithub = {
    status: cwd => { calls.push(['status', cwd]); return { repo: { url: repoUrl }, authenticated: true }; },
    list: (cwd, filters) => { calls.push(['list', cwd, filters]); return issues; },
    read: (cwd, numbers, options) => { calls.push(['read', cwd, numbers, options]); return numbers.map(number => issues.find(row => row.number === number)); },
  };
  const handle = createRouteHandler({ store, detector, runner, tasks, boardGithub, workspaceRoots: () => [project] });
  const browse = (route, projectPath, options = {}) => handle(request('GET', '/tasks/github/' + route, {}, new URLSearchParams({ projectPath, ...options })));
  const save = (numbers, options = {}) => handle(request('POST', '/tasks/github/import', { projectPath: project, repoUrl, numbers, ...options }));
  assert.equal((await browse('status', dir)).status, 404);
  assert.equal((await save([41], { projectPath: dir })).status, 404);
  assert.deepEqual(calls, []);
  assert.equal((await browse('status', project)).body.status.authenticated, true);
  assert.equal((await browse('issues', project, { mine: '1', label: 'docs', query: 'guide', repoUrl })).body.issues.length, 2);
  assert.deepEqual(calls.at(-1), ['list', project, { mine: true, label: 'docs', query: 'guide', repoUrl }]);
  assert.equal((await save([41, 99])).status, 400);
  assert.deepEqual(tasks.list(), [], 'an invalid issue does not leave a partial batch');
  const { created } = (await save([41, 42])).body;
  assert.deepEqual(created.map(task => [task.githubIssue.number, task.stage, task.workerId, task.cwd]),
    [[41, 'pending', null, project], [42, 'pending', null, project]]);
  assert.match(created[0].description, /Fixture issue body\n\nGitHub issue: https:\/\/github\.com\//);
  assert.deepEqual((await save([41, 42])).body.skipped, created.map(task => task.id));
  assert.equal((await browse('issues', project)).body.linked.length, 2);
  issues = [{ ...issue(41), title: 'Changed issue', body: 'Changed body' }, issue(42)];
  const synced = (await save([41], { refresh: true })).body.updated[0];
  assert.equal(synced.id, created[0].id);
  assert.equal(synced.title, 'Changed issue');
  assert.match(synced.description, /^Changed body/);
  tasks.settle(synced.id);
  assert.equal((await save([41], { refresh: true })).status, 400);
  const reopened = createTasks({ store });
  assert.equal(reopened.get(synced.id).githubIssue.url, issue(41).url);
  assert.equal(reopened.list().length, 2);
});

test('GitHub issue task creation keeps custom settings and deduplicates concurrent submissions', async t => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { createTasks } = await import('../src/tasks.js');
  const project = path.join(dir, 'project');
  const other = path.join(dir, 'other');
  const checkout = path.join(dir, 'checkout');
  const repoUrl = 'https://github.com/fixture-labs/project';
  const issue = number => ({ number, title: 'Remote title', body: 'Remote body', state: 'open',
    url: repoUrl + '/issues/' + number, updatedAt: '2026-11-27T01:00:00Z' });
  const tree = { repo: project, path: checkout, status: 'active' };
  const worktrees = { get: id => id === 'active' ? tree : id === 'foreign' ? { ...tree, repo: other } : null };
  const tasks = createTasks({ store, worktrees });
  const reads = [];
  let gate = Promise.withResolvers();
  const boardGithub = {
    list: () => [issue(21)],
    async read(cwd, numbers, options) {
      reads.push([cwd, numbers, options]);
      await gate.promise;
      return numbers.map(issue);
    },
  };
  const handle = createRouteHandler({ store, detector, runner, tasks, worktrees, boardGithub, workspaceRoots: () => [project, other] });
  const send = (patch = {}) => handle(request('POST', '/tasks/github/issue/task', {
    projectPath: project, repoUrl, number: 21, title: 'My task title', description: 'Keep this draft',
    agent: 'codex', model: 'gpt-fixture', effort: 'medium', approval: 'plan', worktreeId: 'active', cwd: other,
    ...patch,
  }));
  assert.equal((await send({ projectPath: dir })).status, 404);
  assert.equal((await send({ number: '21' })).status, 400);
  assert.equal((await send({ worktreeId: 'foreign' })).status, 404);
  assert.deepEqual(reads, []);

  const first = send();
  const second = send({ title: 'Do not overwrite' });
  gate.resolve();
  const [, created, reused] = await Promise.all([gate.promise, first, second]);
  assert.equal(created.status, 200);
  assert.equal(created.body.existing, false);
  assert.equal(reused.body.existing, true);
  assert.deepEqual(created.body.task, reused.body.task);
  assert.deepEqual(reads, [[project, [21], { repoUrl }], [project, [21], { repoUrl }]]);
  const { task } = created.body;
  assert.equal(task.title, 'My task title');
  assert.equal(task.description, 'Keep this draft');
  assert.equal(task.cwd, project);
  assert.equal(task.worktreeId, 'active');
  assert.deepEqual([task.agent, task.model, task.effort, task.approval], ['codex', 'gpt-fixture', 'medium', 'plan']);
  assert.equal(task.githubIssue.url, issue(21).url);
  assert.equal(task.githubIssue.title, 'Remote title');
  const listed = await handle(request('GET', '/tasks/github/issues', {}, new URLSearchParams({ projectPath: project })));
  assert.deepEqual(listed.body.linked.map(item => [item.id, item.url, item.canRefresh]), [[task.id, issue(21).url, false]]);
  const refresh = await handle(request('POST', '/tasks/github/import', { projectPath: project, repoUrl, refresh: true, numbers: [21] }));
  assert.equal(refresh.status, 400);
  assert.equal(createTasks({ store }).get(task.id).description, 'Keep this draft');

  gate = Promise.withResolvers();
  const stale = send({ number: 22 });
  tree.path = path.join(dir, 'replacement');
  gate.resolve();
  assert.equal((await stale).status, 409);
  assert.equal(tasks.list().length, 1);
});

test('board PR action tasks preserve the source and deduplicate only the same action and project', async t => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { createTasks } = await import('../src/tasks.js');
  const project = path.join(dir, 'project');
  const otherProject = path.join(dir, 'other');
  const sourceTree = { repo: project, path: path.join(dir, 'source'), status: 'active' };
  const actionTree = { repo: project, path: path.join(dir, 'action'), status: 'active' };
  const foreignTree = { repo: otherProject, path: path.join(dir, 'foreign'), status: 'active' };
  const worktrees = { get: id => new Map([['source', sourceTree], ['action', actionTree], ['foreign', foreignTree]]).get(id) };
  const tasks = createTasks({ store, worktrees });
  const anchor = tasks.create({ cwd: sourceTree.path, title: 'Original', description: 'Keep me', worktreeId: 'source' });
  const pull = { number: 81, title: 'Original remote title', url: 'https://github.com/fixture-labs/project/pull/81', state: 'open', updatedAt: '' };
  const source = tasks.linkGithubPull(anchor.id, pull);
  const remote = { ...pull, title: 'Refreshed remote title' };
  let gate = Promise.withResolvers();
  let found = remote;
  const reads = [];
  const boardGithub = {
    async readPullRequest(cwd, reference) {
      reads.push([cwd, reference]);
      await gate.promise;
      return found;
    },
  };
  const handle = createRouteHandler({ store, detector, runner, tasks, worktrees, boardGithub, workspaceRoots: () => [project, otherProject] });
  const send = (patch = {}) => handle(request('POST', '/tasks/github/pull/task', {
    sourceTaskId: source.id, expectedUrl: pull.url, action: 'review',
    title: 'Review changes', description: 'A custom draft', agent: 'codex', model: 'gpt-fixture', effort: 'medium',
    approval: 'plan', worktreeId: 'action', cwd: otherProject, ...patch,
  }));
  assert.equal((await send({ action: 'merge' })).status, 400);
  assert.equal((await send({ sourceTaskId: 'missing' })).status, 404);
  assert.equal((await send({ expectedUrl: 'https://github.com/fixture-labs/project/pull/82' })).status, 409);
  assert.equal((await send({ worktreeId: 'foreign' })).status, 404);
  assert.deepEqual(reads, []);

  const first = send();
  const duplicate = send({ title: 'Do not overwrite' });
  gate.resolve();
  const [created, reused] = await Promise.all([first, duplicate]);
  assert.equal(created.status, 200);
  assert.equal(created.body.existing, false);
  assert.equal(reused.body.existing, true);
  assert.deepEqual(reused.body.task, created.body.task);
  assert.deepEqual(reads, [[sourceTree.path, pull.url], [sourceTree.path, pull.url]]);
  const { task } = created.body;
  assert.notEqual(task.id, source.id);
  assert.equal(task.githubPullAction, 'review');
  assert.deepEqual(task.githubPullRequest, remote);
  assert.deepEqual([task.title, task.description, task.cwd, task.worktreeId, task.stage, task.workerId],
    ['Review changes', 'A custom draft', project, 'action', 'pending', null]);
  assert.deepEqual([task.agent, task.model, task.effort, task.approval], ['codex', 'gpt-fixture', 'medium', 'plan']);
  assert.deepEqual(tasks.get(source.id), source);
  assert.equal(createTasks({ store }).get(task.id).githubPullAction, 'review');

  const different = await send({ action: 'feedback', worktreeId: null });
  assert.equal(different.body.existing, false);
  assert.equal(different.body.task.worktreeId, null);
  assert.notEqual(different.body.task.id, task.id);
  const twin = tasks.linkGithubPull(tasks.create({ cwd: otherProject, title: 'Other checkout' }).id, pull);
  const acrossProjects = await send({ sourceTaskId: twin.id, worktreeId: null });
  assert.equal(acrossProjects.body.existing, false);
  assert.equal(acrossProjects.body.task.cwd, otherProject);

  tasks.linkGithubPull(task.id, { ...pull, state: 'merged' });
  assert.equal(tasks.get(task.id).githubPullAction, 'review', 'refreshing the same PR keeps its task action');
  tasks.unlinkGithubPull(task.id, pull.url);
  assert.equal(tasks.get(task.id).githubPullAction, undefined);

  gate = Promise.withResolvers();
  const staleDestination = send({ action: 'checks' });
  actionTree.path = path.join(dir, 'replaced');
  gate.resolve();
  assert.equal((await staleDestination).status, 409);
  gate = Promise.withResolvers();
  const staleSource = send({ action: 'checks' });
  tasks.unlinkGithubPull(source.id, pull.url);
  gate.resolve();
  assert.equal((await staleSource).status, 409);
  tasks.linkGithubPull(source.id, pull);
  found = { ...pull, number: 82, url: 'https://github.com/fixture-labs/project/pull/82' };
  assert.equal((await send({ action: 'checks' })).status, 409);
  assert.equal(tasks.list().length, 5);
});

test('board project PR listing and detail use registered checkout and reject invalid or revoked scopes', async t => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const project = path.join(dir, 'registered');
  const repo = { url: 'https://github.com/fixture/project', nameWithOwner: 'fixture/project', defaultBranch: 'main' };
  const pull = { number: 22, url: repo.url + '/pull/22' };
  const calls = [];
  const gate = Promise.withResolvers();
  let registered = [project];
  const boardGithub = {
    async listProjectPullRequests(cwd) {
      calls.push(['list', cwd]);
      return { repo, pulls: [pull] };
    },
    async readPullDetails(cwd, number, options) {
      calls.push(['details', cwd, number, options]);
      return pull;
    },
    async readPullDiff(cwd, number, options) {
      calls.push(['diff', cwd, number, options]);
      return gate.promise;
    },
  };
  const handle = createRouteHandler({ store, detector, runner, boardGithub, workspaceRoots: () => registered });
  const get = (suffix, fields = {}) => handle(request('GET', '/tasks/github/project-pulls' + suffix, {},
    new URLSearchParams({ projectPath: project, expectedRepoUrl: repo.url, number: 22, ...fields })));
  assert.equal((await get('', { projectPath: dir })).status, 404);
  for (const number of ['0', '-1', '1e3', '9007199254740992', '22/merge']) {
    assert.equal((await get('/details', { number })).status, 400);
  }
  assert.equal((await get('/diff', { expectedRepoUrl: '' })).status, 400);
  assert.deepEqual(calls, []);
  assert.deepEqual((await get('')).body, { ok: true, repo, pulls: [pull] });
  assert.deepEqual((await get('/details')).body, { ok: true, detail: pull });
  const pendingDiff = get('/diff');
  registered = [];
  gate.resolve({ patch: 'from previous scope' });
  assert.equal((await pendingDiff).status, 409);
  assert.deepEqual(calls, [['list', project], ['details', project, 22, { repoUrl: repo.url }], ['diff', project, 22, { repoUrl: repo.url }]]);
});

test('board project PR task actions share deduplication with existing task scope and recheck target worktree', async t => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { createTasks } = await import('../src/tasks.js');
  const project = path.join(dir, 'registered');
  const other = path.join(dir, 'other');
  const tree = { repo: project, path: path.join(dir, 'worktree'), status: 'active' };
  const worktrees = { get: id => id === 'tree' ? tree : id === 'foreign' ? { ...tree, repo: other } : null };
  const tasks = createTasks({ store, worktrees });
  const repoUrl = 'https://github.com/fixture/project';
  const pull = { number: 22, title: 'Remote title', state: 'open', url: repoUrl + '/pull/22', updatedAt: '' };
  const calls = [];
  let gate = null;
  const boardGithub = { async readPullRequest(cwd, reference, options) {
    calls.push([cwd, reference, options]);
    if (gate) await gate.promise;
    return pull;
  } };
  const handle = createRouteHandler({ store, detector, runner, tasks, worktrees, boardGithub, workspaceRoots: () => [project, other] });
  const send = fields => handle(request('POST', '/tasks/github/pull/task', fields));
  const fields = { projectPath: project, expectedRepoUrl: repoUrl, number: 22, action: 'review', title: 'Local title',
    description: 'Local description', worktreeId: 'tree', cwd: other };
  assert.equal((await send({ ...fields, sourceTaskId: 'also-a-task' })).status, 400);
  assert.equal((await send({ ...fields, worktreeId: 'foreign' })).status, 404);
  assert.equal((await send({ ...fields, number: '22' })).status, 400);
  assert.deepEqual(calls, []);
  const created = await send(fields);
  assert.equal(created.status, 200);
  assert.equal(created.body.existing, false);
  assert.deepEqual(created.body.task.githubPullRequest, pull);
  assert.deepEqual([created.body.task.cwd, created.body.task.worktreeId, created.body.task.title], [project, 'tree', 'Local title']);
  const linked = tasks.linkGithubPull(tasks.create({ cwd: project, title: 'Ordinary task' }).id, pull);
  const reused = await send({ sourceTaskId: linked.id, expectedUrl: pull.url, action: 'review', title: 'Ignore duplicate' });
  assert.equal(reused.body.existing, true);
  assert.deepEqual(reused.body.task, created.body.task);
  assert.deepEqual(calls, [[project, 22, { repoUrl }], [project, pull.url, undefined]]);

  gate = Promise.withResolvers();
  const pending = send({ ...fields, action: 'feedback' });
  tree.path = path.join(dir, 'replaced');
  gate.resolve();
  assert.equal((await pending).status, 409);
  assert.equal(tasks.list().length, 2);
});

test('board PR linking follows the bound worktree and rejects a checkout change during lookup', async t => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { createTasks } = await import('../src/tasks.js');
  const project = path.join(dir, 'project');
  const checkout = path.join(dir, 'checkout');
  const orphan = path.join(dir, 'orphan');
  const repoUrl = 'https://github.com/fixture-labs/board-issues';
  const pull = { number: 71, title: 'Open change', url: `${repoUrl}/pull/71`, state: 'open', updatedAt: '' };
  const tasks = createTasks({ store });
  const [task] = tasks.importGithubIssues(project, [{ number: 55, title: 'Fixture', body: 'Original issue',
    state: 'open', url: `${repoUrl}/issues/55` }]).created;
  tasks.update(task.id, { worktreeId: 'tree' });
  const { id } = task;
  const calls = [];
  let delayed;
  const worktrees = { get: key => key === 'tree' ? { repo: project, path: checkout, status: 'active' } : null };
  const boardGithub = {
    status: cwd => { calls.push(['status', cwd]); return { repo: { url: repoUrl } }; },
    listPullRequests: (cwd, options) => { calls.push(['list', cwd, options]); return [pull]; },
    readPullRequest: (cwd, reference, options) => {
      calls.push(['read', cwd, reference, options]);
      return delayed?.promise ?? pull;
    },
  };
  const handle = createRouteHandler({ store, detector, runner, tasks, worktrees, boardGithub, workspaceRoots: () => [project] });
  const list = taskId => handle(request('GET', '/tasks/github/pulls', {}, new URLSearchParams({ taskId })));
  const link = reference => handle(request('PUT', '/tasks/github/pull', { id, reference, repoUrl }));
  assert.equal((await list(tasks.create({ title: 'Other', cwd: orphan }).id)).status, 404);
  assert.deepEqual(calls, []);
  assert.deepEqual((await list(id)).body.pulls, [pull]);
  assert.deepEqual(calls, [['status', checkout], ['list', checkout, { repoUrl }]]);
  const attached = (await link('#71')).body.task;
  assert.deepEqual(attached.githubPullRequest, pull);
  assert.equal(attached.githubIssue.url, `${repoUrl}/issues/55`);
  assert.equal(attached.stage, 'pending');
  delayed = Promise.withResolvers();
  const requested = link('#72');
  assert.deepEqual(calls.at(-1), ['read', checkout, '#72', { repoUrl }]);
  tasks.update(id, { worktreeId: null });
  delayed.resolve({ ...pull, number: 72, url: `${repoUrl}/pull/72` });
  assert.equal((await requested).status, 409);
  assert.equal(createTasks({ store }).get(id).githubPullRequest.number, 71);
});

test('board PR details and diff use the persisted association and discard a stale read', async t => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { createTasks } = await import('../src/tasks.js');
  const project = path.join(dir, 'project');
  const checkout = path.join(dir, 'checkout');
  const repo = 'https://github.com/fixture-labs/project';
  const pull = { number: 71, title: 'Review changes', state: 'open', url: repo + '/pull/71' };
  const tasks = createTasks({ store });
  const task = tasks.create({ title: 'Local task', cwd: project, worktreeId: 'tree' });
  const worktrees = { get: id => id === 'tree' ? { repo: project, path: checkout, status: 'active' } : null };
  const pending = Promise.withResolvers();
  const calls = [];
  const diff = { patch: 'diff --git a/a.txt b/a.txt\n', truncated: false };
  const boardGithub = {
    readPullDetails: (cwd, reference) => {
      calls.push(['details', cwd, reference]);
      return reference === pull.url ? pending.promise : { body: 'Current details' };
    },
    readPullDiff: (cwd, reference) => { calls.push(['diff', cwd, reference]); return diff; },
  };
  const handle = createRouteHandler({ store, detector, runner, tasks, worktrees, boardGithub, workspaceRoots: () => [project] });
  const read = (view, expectedUrl = pull.url, taskId = task.id) => handle(request('GET', '/tasks/github/pull/' + view, {},
    new URLSearchParams({ taskId, expectedUrl })));
  assert.equal((await read('details', pull.url, 'unknown')).status, 404);
  assert.equal((await read('diff')).status, 404);
  tasks.linkGithubPull(task.id, pull);
  assert.equal((await read('diff', repo + '/pull/70')).status, 409);
  assert.deepEqual(calls, []);
  assert.deepEqual((await read('diff')).body, { ok: true, diff });
  const oldRead = read('details');
  assert.deepEqual(calls, [['diff', checkout, pull.url], ['details', checkout, pull.url]]);
  tasks.linkGithubPull(task.id, { ...pull, number: 72, url: repo + '/pull/72' });
  pending.resolve({ ...pull, body: 'Outdated details' });
  assert.equal((await oldRead).status, 409);
  assert.deepEqual((await read('details', repo + '/pull/72')).body, { ok: true, detail: { body: 'Current details' } });
});

test('board PR merge and unlink protect task bindings and preserve the task and imported issue', async t => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { createTasks } = await import('../src/tasks.js');
  const project = path.join(dir, 'project');
  const checkout = path.join(dir, 'checkout');
  const repo = 'https://github.com/fixture-labs/project';
  const pull = { number: 81, title: 'Review this', state: 'open', url: repo + '/pull/81' };
  const [created] = createTasks({ store }).importGithubIssues(project, [
    { number: 10, title: 'Imported issue', state: 'open', body: 'Details', url: repo + '/issues/10' },
  ]).created;
  const tasks = createTasks({ store });
  const second = tasks.create({ title: 'Same PR', cwd: project });
  tasks.update(created.id, { worktreeId: 'tree' });
  tasks.linkGithubPull(created.id, pull);
  tasks.linkGithubPull(second.id, pull);
  const worktrees = { get: id => id === 'tree' ? { repo: project, path: checkout, status: 'active' } : null };
  let waiting;
  let phase;
  let readback = { ...pull, state: 'merged' };
  let refreshError;
  const calls = [];
  const boardGithub = {
    async mergePullRequest(cwd, reference, options) {
      calls.push(['preflight', cwd, reference, options.method, options.confirm]);
      if (phase === 'before') await waiting.promise;
      options.assertCheckout();
      calls.push(['remote merge']);
      if (phase === 'after') await waiting.promise;
      return { pull: readback, refreshError };
    },
  };
  const handle = createRouteHandler({ store, detector, runner, tasks, worktrees, boardGithub, workspaceRoots: () => [project] });
  const params = { id: created.id, expectedUrl: pull.url };
  const merge = (extra = {}) => handle(request('POST', '/tasks/github/pull/merge', { ...params, method: 'rebase', confirm: true, ...extra }));
  const unlink = (extra = {}) => handle(request('DELETE', '/tasks/github/pull', { ...params, ...extra }));
  assert.equal((await merge({ method: 'admin' })).status, 400);
  assert.equal((await merge({ confirm: false })).status, 400);
  assert.equal((await merge({ expectedUrl: repo + '/pull/80' })).status, 409);
  assert.equal((await unlink({ expectedUrl: repo + '/pull/80' })).status, 409);
  assert.deepEqual(calls, []);

  phase = 'before';
  waiting = Promise.withResolvers();
  const stale = merge();
  assert.deepEqual(calls, [['preflight', checkout, pull.url, 'rebase', true]]);
  assert.equal((await merge()).status, 409);
  assert.equal((await merge({ id: second.id })).status, 409);
  assert.equal((await unlink()).status, 409);
  assert.equal((await handle(request('PUT', '/tasks/github/pull', { id: created.id, repoUrl: repo, reference: '#82' }))).status, 409);
  tasks.update(created.id, { worktreeId: null });
  waiting.resolve();
  assert.equal((await stale).status, 409);
  assert.equal(calls.length, 1);

  tasks.update(created.id, { worktreeId: 'tree' });
  phase = 'after';
  waiting = Promise.withResolvers();
  const remote = merge();
  tasks.update(created.id, { worktreeId: null });
  waiting.resolve();
  assert.deepEqual((await remote).body, { ok: true, task: null, pull: readback });
  assert.equal(tasks.get(created.id).githubPullRequest.state, 'open');

  phase = null;
  const merged = (await merge()).body;
  assert.equal(merged.task.githubPullRequest.state, 'merged');
  assert.equal(createTasks({ store }).get(created.id).githubPullRequest.state, 'merged');
  readback = null;
  refreshError = 'readback unavailable';
  const unknown = (await merge()).body;
  assert.equal(unknown.pull, null);
  assert.equal(unknown.refreshError, refreshError);
  assert.equal(unknown.task.githubPullRequest.state, 'merged');

  tasks.update(created.id, { worktreeId: 'no-longer-active' });
  const unlinked = (await unlink()).body.task;
  assert.equal(unlinked.githubPullRequest, undefined);
  assert.deepEqual(unlinked.githubIssue, created.githubIssue);
  assert.equal(unlinked.description, created.description);
  assert.equal(unlinked.stage, created.stage);
  assert.equal(unlinked.worktreeId, 'no-longer-active');
  assert.equal(createTasks({ store }).get(created.id).githubPullRequest, undefined);
  assert.equal((await unlink()).status, 409);
  assert.equal((await unlink({ id: 'unknown' })).status, 404);
});

test('board PR creation confirms checkout and returns the remote link even if local association races', async t => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { createTasks } = await import('../src/tasks.js');
  const project = path.join(dir, 'project');
  const checkout = path.join(dir, 'checkout');
  const repo = { nameWithOwner: 'fixture-labs/board-issues', defaultBranch: 'main', url: 'https://github.com/fixture-labs/board-issues' };
  const head = 'a'.repeat(40);
  const preparation = { repo, branch: 'feature', branches: ['main', 'feature'], clean: true, head };
  const pull = { number: 71, title: 'Published change', state: 'open', url: `${repo.url}/pull/71`, updatedAt: '' };
  const tasks = createTasks({ store });
  const task = tasks.create({ title: 'Local task', cwd: project, worktreeId: 'tree' });
  const worktrees = { get: id => id === 'tree' ? { repo: project, path: checkout, status: 'active' } : null };
  let phase;
  const calls = [];
  let forwardedFork;
  const boardGithub = {
    preparePullRequest: (cwd, options) => {
      assert.equal(cwd, checkout);
      assert.deepEqual(options, { includeFork: true });
      return preparation;
    },
    async createPullRequest(cwd, options) {
      assert.equal(cwd, checkout);
      options.assertCheckout();
      if (phase?.beforePush) { await phase.beforePush.promise; options.assertCheckout(); }
      calls.push(options.body);
      forwardedFork = [options.forkSourceUrl, options.forkTargetUrl];
      if (phase?.afterPush) await phase.afterPush.promise;
      return pull;
    },
  };
  const handle = createRouteHandler({ store, detector, runner, tasks, worktrees, boardGithub, workspaceRoots: () => [project] });
  const data = { id: task.id, confirm: true, title: pull.title, body: 'Draft', repoUrl: repo.url, branch: 'feature', head, base: 'main' };
  const send = (extra = {}) => handle(request('POST', '/tasks/github/pull/create', { ...data, ...extra }));
  assert.deepEqual((await handle(request('GET', '/tasks/github/pull/prepare', {}, new URLSearchParams({ taskId: task.id })))).body.preparation, preparation);
  assert.equal((await send({ confirm: false })).status, 400);
  phase = { beforePush: Promise.withResolvers() };
  const stale = send();
  assert.equal((await send()).status, 409);
  tasks.update(task.id, { worktreeId: null });
  phase.beforePush.resolve();
  assert.equal((await stale).status, 400);
  assert.deepEqual(calls, []);

  tasks.update(task.id, { worktreeId: 'tree' });
  phase = { afterPush: Promise.withResolvers() };
  const forkTargetUrl = 'https://github.com/fixture-labs/upstream';
  const orphaned = send({ forkSourceUrl: repo.url, forkTargetUrl });
  tasks.update(task.id, { worktreeId: null });
  phase.afterPush.resolve();
  assert.deepEqual((await orphaned).body, { ok: true, pull, task: null });
  assert.deepEqual(forwardedFork, [repo.url, forkTargetUrl]);
  assert.equal(tasks.get(task.id).githubPullRequest, undefined);

  tasks.update(task.id, { worktreeId: 'tree' });
  phase = null;
  const body = '\n'.repeat(65535) + 'x';
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ ...data, body }))]), {
    url: `${ROUTE_PREFIX}/tasks/github/pull/create`, method: 'POST', headers: { host: '127.0.0.1:3000' },
  });
  let response;
  await serveHttp(req, { writeHead() {}, end(text) { response = JSON.parse(text); } }, handle);
  assert.equal(calls.at(-1), body);
  assert.equal(response.task.githubPullRequest.url, pull.url);
  assert.equal(response.task.stage, 'pending');
  assert.equal((await send()).status, 409);
});

test('board GitHub refresh coalesces per project and retains task fields and newer associations', async t => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { createTasks } = await import('../src/tasks.js');
  const project = path.join(dir, 'project');
  const repo = 'https://github.com/fixture-labs/board-issues';
  const issue = { number: 41, title: 'Initial issue title', state: 'open', url: `${repo}/issues/41`, body: 'Initial issue body', updatedAt: 'issue-revision-one' };
  const pull = { number: 71, title: 'Open pull', state: 'open', url: `${repo}/pull/71`, updatedAt: 'pull-revision-one' };
  let now = 1_000;
  const tasks = createTasks({ store, now: () => now });
  const { id } = tasks.importGithubIssues(project, [issue]).created[0];
  const before = tasks.linkGithubPull(id, pull);
  const calls = [];
  let remote = Promise.withResolvers();
  const boardGithub = {
    readLinkStates: (cwd, links) => { calls.push([cwd, links]); return remote.promise; },
    list: () => [issue],
  };
  const handle = createRouteHandler({ store, detector, runner, tasks, boardGithub, now: () => now, workspaceRoots: () => [project] });
  const refresh = (options = {}) => handle(request('POST', '/tasks/github/refresh-links', { projectPath: project, ...options }));
  assert.equal((await refresh({ projectPath: dir })).status, 404);
  const first = refresh();
  const second = refresh();
  assert.deepEqual(calls, [[project, [{ kind: 'issue', number: issue.number, url: issue.url }, { kind: 'pull', number: pull.number, url: pull.url }]]]);
  remote.resolve([{ ...issue, kind: 'issue', title: 'Renamed issue', state: 'closed', updatedAt: 'issue-revision-two' },
    { ...pull, kind: 'pull', state: 'merged', updatedAt: 'pull-revision-two' }]);
  assert.equal((await first).body.updated, 2);
  assert.equal((await second).body.updated, 2);
  const changed = tasks.get(id);
  assert.equal(changed.githubIssue.state, 'closed');
  assert.equal(changed.githubIssue.title, 'Renamed issue');
  assert.equal(changed.githubPullRequest.state, 'merged');
  for (const key of ['stage', 'title', 'description', 'workerId', 'updatedAt']) assert.deepEqual(changed[key], before[key]);
  const listed = await handle(request('GET', '/tasks/github/issues', {}, new URLSearchParams({ projectPath: project })));
  assert.equal(listed.body.linked[0].updatedAt, issue.updatedAt);
  assert.equal(listed.body.linked[0].title, issue.title);
  assert.equal((await refresh()).body.skipped, 'recent');
  now += 5 * 60 * 1000;
  remote = Promise.withResolvers();
  const failed = refresh();
  remote.reject(Object.assign(new Error('Remote unavailable'), { code: 'AGENT_HUB_INVALID' }));
  assert.equal((await failed).status, 400);
  assert.deepEqual(tasks.get(id), changed);

  remote = Promise.withResolvers();
  const pending = refresh({ force: true });
  const replacement = { number: 72, title: 'New pull', state: 'open', url: `${repo}/pull/72` };
  tasks.linkGithubPull(id, replacement);
  remote.resolve([{ ...pull, kind: 'pull', state: 'closed' }]);
  assert.equal((await pending).body.updated, 0);
  const reloaded = createTasks({ store }).get(id);
  assert.equal(reloaded.githubPullRequest.url, replacement.url);
  assert.equal(reloaded.githubIssue.state, 'closed');
});

test('Codex account quota and confirmed resets are scoped to the selected login', async (t) => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { createAccountQuotaPanel } = await import('../src/account-quota-panel.js');
  const a = { id: 'a', provider: 'codex', home: path.join(dir, 'a') };
  const b = { id: 'b', provider: 'codex', home: path.join(dir, 'b') };
  const named = { id: 'named', provider: 'codex', revision: 1 };
  const calls = [];
  const holds = [];
  let postReadFails = false;
  const accountQuota = createAccountQuotaPanel({
    connections: { list: () => ({ connections: [named] }), launch: () => ({ env: { CODEX_HOME: dir } }) },
    accounts: { listProvider: () => [a, b], clearLimit: (...args) => holds.push(args) },
    quota: {
      async read(account) {
        if (postReadFails) throw new Error('offline');
        return { usageAccountId: 'remote-' + account.id, availableCount: 2, eligible: true, status: 'ready',
          windows: [{ limitName: 'Codex', windowDurationMins: 300, remainingPercent: 83, resetsAt: 1234 }] };
      },
      async redeem(account, options) { calls.push([account.id, options]); return { outcome: 'reset' }; },
    },
  });
  const handle = createRouteHandler({ store, detector, runner, accountQuota });
  const read = id => handle(request('GET', '/accounts/codex/quota', {}, new URLSearchParams({ id })));
  const use = (id, confirmation) => handle(request('POST', '/accounts/codex/reset-card', { id, confirmation }));
  const first = (await read('a')).body.quota;
  assert.equal(first.windows[0].resetsAt, 1234000);
  assert.equal(first.windows[0].remainingPercent, 83);
  assert.equal(first.resetCredits, 2);
  assert.equal((await read('unregistered')).status, 404);
  assert.equal((await use('b', first.confirmation)).status, 409);
  const [one, two] = await Promise.all([use('a', first.confirmation), use('a', first.confirmation)]);
  assert.deepEqual([one.status, two.status], [200, 409]);
  assert.equal((await use('a', first.confirmation)).status, 409);
  assert.deepEqual(calls, [['a', { expectedUsageAccountId: 'remote-a', idempotencyKey: first.confirmation }]]);
  assert.deepEqual(holds, [['codex', 'a']]);
  const ticket = (await read('named')).body.quota.confirmation;
  named.revision++;
  assert.equal((await use('named', ticket)).status, 409);
  const updated = (await read('named')).body.quota.confirmation;
  postReadFails = true;
  const result = await use('named', updated);
  assert.equal(result.body.outcome, 'reset');
  assert.equal(result.body.quota.resetCredits, null);
  assert.equal(result.body.quota.confirmation, null);
});

test('moodboards resolve the project on the host and enforce session ownership for previews and attachments', async t => {
  const { dir, store, detector, runner } = fixture();
  const { createMoodboards } = await import('../src/moodboards.js');
  const moodboards = createMoodboards({ directory: dir });
  t.after(async () => { await moodboards.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const other = path.join(dir, 'other');
  fs.mkdirSync(other);
  const handle = createRouteHandler({ store, detector, runner, moodboards,
    boardSession: async id => ({ id, cwd: id === 'other' ? other : dir, busy: id === 'busy' }) });
  const post = body => handle(request('POST', '/moodboards', body));
  const get = params => handle(request('GET', '/moodboards', {}, new URLSearchParams(params)));
  const { id } = (await post({ sessionId: 'lead', action: 'create', name: 'Panel' })).body.board;
  assert.equal((await get({ sessionId: 'peer', action: 'detail', boardId: id })).body.board.name, 'Panel');
  assert.equal((await get({ sessionId: 'other', action: 'detail', boardId: id, cwd: dir })).status, 404);
  assert.equal((await post({ sessionId: 'busy', action: 'attach', boardId: id })).status, 409);
  assert.equal((await get({ action: 'list' })).status, 400);
});

test('turn changes only expose patch bodies on demand within their stored session', async (t) => {
  const { store, detector, runner, dir } = fixture();
  const { createTurnChanges } = await import('../src/turn-changes.js');
  const turnChanges = createTurnChanges({ directory: dir });
  t.after(async () => { await turnChanges.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const scope = { sessionId: 'lead', turn: 1 };
  const paths = ['work file.txt'];
  const captureId = await turnChanges.begin({ ...scope, cwd: dir, paths });
  fs.writeFileSync(path.join(dir, paths[0]), 'added line\n');
  await turnChanges.complete({ ...scope, captureId, paths });
  await turnChanges.finish(scope);

  const handler = createRouteHandler({ store, detector, runner, turnChanges });
  const read = (route, params) => handler(request('GET', route, {}, new URLSearchParams(params)));
  const list = await read('/turn-changes', scope);
  assert.equal(list.status, 200);
  const [file] = list.body.turns[0].files;
  assert.equal(file.path, paths[0]);
  assert.equal(file.patch, undefined);
  const patch = '/turn-changes/patch';
  assert.match((await read(patch, { sessionId: 'lead', id: file.id })).body.patch, /\+added line/);
  assert.equal((await read(patch, { sessionId: 'other', id: file.id })).status, 404);
  assert.equal((await read(patch, { sessionId: 'lead', id: 'bad' })).status, 400);
  assert.equal((await read('/turn-changes', {})).status, 400);
  assert.equal((await handler(request('POST', patch))).status, 405);
});

test('task limit routes bind every action to the addressed session and current notice', async (t) => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const limits = new Map([['one', { id: 'limit-a' }], ['two', { id: 'limit-b' }]]);
  const calls = [];
  const handler = createRouteHandler({ store, detector, runner, taskLimits: {
    async get(sessionId) { return limits.get(sessionId) ?? null; },
    async act(sessionId, command) {
      calls.push([sessionId, command]);
      if (command.id !== limits.get(sessionId)?.id) {
        throw Object.assign(new Error('The limit has changed.'), { code: 'AGENT_HUB_CONFLICT' });
      }
      if (command.action === 'switch' && command.connectionId === 'unavailable') {
        throw Object.assign(new Error('Connection unavailable.'), { code: 'AGENT_HUB_INVALID' });
      }
      if (command.action === 'dismiss') limits.delete(sessionId);
      return limits.get(sessionId) ?? null;
    },
  } });
  const call = (method, sessionId, body = {}) => handler(request(method, '/task-limit', body, new URLSearchParams({ sessionId })));
  assert.deepEqual((await call('GET', 'one')).body, { ok: true, limit: { id: 'limit-a' } });
  assert.deepEqual((await call('GET', 'other')).body, { ok: true, limit: null });
  for (const command of [{ action: 'schedule', enabled: false }, { action: 'switch', connectionId: 'alternative' }, { action: 'continue' }]) {
    const body = { id: 'limit-a', ...command };
    assert.deepEqual((await call('POST', 'one', body)).body, { ok: true, limit: { id: 'limit-a' } });
    assert.deepEqual(calls.at(-1), ['one', body]);
  }
  const wrong = await call('POST', 'two', { id: 'limit-a', action: 'dismiss' });
  assert.deepEqual([wrong.status, wrong.body.error.code], [409, 'CONFLICT']);
  const invalid = await call('POST', 'one', { id: 'limit-a', action: 'switch', connectionId: 'unavailable' });
  assert.deepEqual([invalid.status, invalid.body.error.code, invalid.body.error.message], [400, 'INVALID_BODY', 'Connection unavailable.']);
  assert.deepEqual((await call('POST', 'one', { id: 'limit-a', action: 'dismiss' })).body, { ok: true, limit: null });
  assert.equal((await call('POST', 'one', { id: 'limit-a', action: 'continue' })).status, 409);
  assert.deepEqual((await call('GET', 'two')).body.limit, { id: 'limit-b' });
});

test('task limit routes refuse malformed requests and unsupported methods before performing work', async (t) => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const unexpected = () => assert.fail('service reached');
  const handler = createRouteHandler({ store, detector, runner, taskLimits: { get: unexpected, act: unexpected } });
  const query = new URLSearchParams({ sessionId: 'one' });
  const invalidBodies = [
    null, [], {}, { id: 1, action: 'continue' }, { id: ' ', action: 'continue' }, { id: 'a', action: 'unknown' },
    { id: 'a', action: 'switch' }, { id: 'a', action: 'switch', connectionId: null }, { id: 'a', action: 'switch', connectionId: ' ' },
    { id: 'a', action: 'schedule' }, { id: 'a', action: 'schedule', enabled: 1 }, { id: 'a', action: 'dismiss', sessionId: 'two' },
  ];
  for (const body of invalidBodies) {
    assert.equal((await handler(request('POST', '/task-limit', body, query))).status, 400);
  }
  for (const id of ['', ' ', 'a'.repeat(129)]) {
    assert.equal((await handler(request('GET', '/task-limit', {}, new URLSearchParams({ sessionId: id })))).status, 400);
  }
  assert.equal((await handler(request('POST', '/task-limit', { id: 'a', action: 'continue' }))).status, 400);
  assert.equal((await handler(request('PUT', '/task-limit', {}, query))).status, 405);
  const unavailable = createRouteHandler({ store, detector, runner });
  const response = await unavailable(request('GET', '/task-limit', {}, query));
  assert.deepEqual([response.status, response.body.error.code], [500, 'INTERNAL']);
});

test('overview returns the catalog, defaults, profiles and runs', async () => {
  const { handler, store } = fixture();
  store.recordRun({ id: 'run-1', agent: 'claude', status: 'done', outputPreview: 'ok' });
  const answer = await handler(request('GET', '/overview'));
  assert.equal(answer.status, 200);
  assert.equal(answer.body.ok, true);
  assert.equal(answer.body.plugin.id, 'dsh-agent-deck');
  assert.equal(answer.body.host.cwd, process.cwd(), 'the board defaults a task cwd from the host');
  assert.equal(answer.body.host.platform, process.platform);
  assert.equal(answer.body.host.node, process.version);
  assert.equal(answer.body.host.now, 1234);
  assert.equal(answer.body.agents.length, 21);
  const claude = answer.body.agents.find((agent) => agent.id === 'claude');
  assert.equal(claude.installed, true);
  assert.equal(claude.version, '2.1.0');
  assert.equal(answer.body.defaults.agent, 'claude');
  assert.equal(answer.body.activeProfileId, 'default');
  assert.equal(answer.body.runs[0].id, 'run-1');
  assert.equal(answer.body.stats.profiles, 1);
});

test('refresh and check-updates force the corresponding detector paths', async () => {
  const { handler, calls } = fixture();
  const refreshed = await handler(request('POST', '/refresh'));
  assert.equal(refreshed.status, 200);
  assert.equal(calls.force, 1);
  assert.equal(refreshed.body.agents.find((agent) => agent.id === 'claude').installed, true);

  const checked = await handler(request('POST', '/check-updates', {}));
  assert.equal(checked.status, 200);
  assert.equal(calls.updates, 1);
  const claude = checked.body.agents.find((agent) => agent.id === 'claude');
  assert.equal(claude.latestVersion, '2.1.1');
  assert.equal(claude.updateAvailable, true);
});

test('session model catalogs require a session id and return only that session’s Pi discovery', async () => {
  const { store, detector, runner } = fixture();
  const pi = { ok: true, models: [{ id: 'named/model' }] };
  const handler = createRouteHandler({ store, detector, runner, engine: {
    selectScopedPi: async (sessionId, { model }) => ({ selected: { sessionId, provider: 'agent-hub:pi', model } }),
    scopedModels: async (id) => id === 'named' ? pi : null,
  } });
  const get = (id) => handler(request('GET', '/models/session', {}, new URLSearchParams({ sessionId: id })));
  assert.equal((await handler(request('PUT', '/models/session', { sessionId: 'named' }))).status, 400);
  const selected = await handler(request('PUT', '/models/session', { sessionId: 'named', model: 'named/model' }));
  assert.deepEqual(selected.body.selected, { sessionId: 'named', provider: 'agent-hub:pi', model: 'named/model' });
  assert.equal((await get('')).status, 400);
  assert.deepEqual((await get('named')).body, { ok: true, pi });
  assert.deepEqual((await get('other')).body, { ok: true, pi: null });
});

test('the model route addresses candidate Pi catalogs and dispatches model and connection together', async () => {
  const { store, detector, runner } = fixture();
  const id = '5adf3788-7b53-48fc-a7b2-d9f6a3f63cfb';
  const options = [];
  const handler = createRouteHandler({ store, detector, runner, engine: {
    async scopedModels(sessionId, connectionId) {
      options.push([sessionId, connectionId]);
      return { ok: true, models: [{ id: 'example' }] };
    },
    async selectConnectionModel(sessionId, selection) {
      const { provider, model, connectionId } = selection;
      return { selected: { sessionId, model, provider }, connectionId };
    },
  } });
  const get = (connectionId) => handler(request('GET', '/models/session', {}, new URLSearchParams({ sessionId: 'task', connectionId })));
  assert.equal((await get(id)).status, 200);
  assert.equal((await get('default')).status, 200);
  assert.deepEqual(options, [['task', id], ['task', null]]);

  const selection = { sessionId: 'task', provider: 'agent-hub:codex', model: 'example', connectionId: id };
  const selected = await handler(request('PUT', '/models/session', selection));
  assert.deepEqual(selected.body, { ok: true, selected: { sessionId: 'task', provider: 'agent-hub:codex', model: 'example' }, connectionId: id });
  assert.equal((await handler(request('PUT', '/models/session', { ...selection, connectionId: null }))).body.connectionId, null);
  assert.equal((await handler(request('PUT', '/models/session', { ...selection, connectionId: 'bad' }))).status, 400);
  const safeWrite = body => handler(request('PUT', '/models/session/selection', body));
  assert.equal((await safeWrite({ sessionId: 'task', provider: 'agent-hub:codex', model: 'example' })).status, 400);
  assert.equal((await safeWrite({ ...selection, connectionId: null })).body.connectionId, null);
  assert.equal((await handler(request('GET', '/models/session/selection', {}, new URLSearchParams({ sessionId: 'task' })))).status, 405);
});

test('the Codex fork route delegates only valid writes and returns the host child identity', async () => {
  const { store, detector, runner } = fixture();
  const calls = [];
  const handler = createRouteHandler({ store, detector, runner, engine: { async forkCodex(id) {
    calls.push(id);
    if (id === 'busy') throw Object.assign(new Error('Wait for the current turn.'), { code: 'AGENT_HUB_CONFLICT' });
    return { sessionId: 'child-session' };
  } } });
  const query = new URLSearchParams({ sessionId: 'source' });
  assert.equal((await handler(request('GET', '/codex-fork', {}, query))).status, 405);
  assert.equal((await handler(request('POST', '/codex-fork', { sessionId: [] }))).status, 400);
  assert.deepEqual((await handler(request('POST', '/codex-fork', { sessionId: 'source' }))).body,
    { ok: true, sessionId: 'child-session' });
  assert.equal((await handler(request('POST', '/codex-fork', { sessionId: 'busy' }))).status, 409);
  assert.deepEqual(calls, ['source', 'busy']);
});

test('Codex task settings serialize acknowledgements per session and reject stale saves after context changes', async () => {
  const { store, detector, runner } = fixture();
  const epochs = new Map();
  const models = new Map();
  const calls = [];
  let acknowledge;
  const handler = createRouteHandler({
    store, detector, runner,
    connections: { contextEpoch: (id) => epochs.get(id) },
    engine: {
      isActive: () => true,
      codexPreferenceModel: (id) => models.get(id),
      codexChangeSettings(id, action) {
        calls.push([id, action]);
        if (action === 'plan' && id !== 'other') return new Promise((resolve) => { acknowledge = resolve; });
        return { ok: true };
      },
    },
  });
  const put = (sessionId, action) => handler(request('PUT', '/codex-settings', { sessionId, action, enabled: true }));
  const first = put('main', 'plan');
  const second = put('main', 'fast');
  assert.equal((await put('other', 'fast')).status, 200);
  const beforeAcknowledgement = calls.slice();
  acknowledge({ ok: true });
  assert.deepEqual((await first).body.settings, { plan: true });
  assert.deepEqual((await second).body.settings, { plan: true, fast: true });
  assert.deepEqual(beforeAcknowledgement, [['main', 'plan'], ['other', 'fast']]);

  epochs.set('changed', 'old');
  const stale = put('changed', 'plan');
  epochs.set('changed', 'new');
  const current = put('changed', 'fast');
  acknowledge({ ok: true });
  assert.equal((await stale).status, 409);
  assert.deepEqual((await current).body.settings, { fast: true });
  assert.deepEqual(store.getSection('codexSettings').changed, { connectionEpoch: 'new', fast: true });

  models.set('different-model', 'old-model');
  const beforeModelChange = put('different-model', 'plan');
  models.set('different-model', 'new-model');
  acknowledge({ ok: true });
  const staleModel = await beforeModelChange;
  assert.equal(staleModel.status, 409);
  assert.match(staleModel.body.error.message, /model changed/);
  assert.equal(store.getSection('codexSettings')['different-model'], undefined);
});

test('Idle Codex task preferences validate the model before saving', async () => {
  const { store, detector, runner } = fixture();
  let checks = 0;
  let active = false;
  let updates = 0;
  let answer = { ok: false, error: 'Fast mode is not available for this model.' };
  const handler = createRouteHandler({ store, detector, runner, engine: {
    isActive: () => active,
    codexChangeSettings() { updates += 1; return { ok: true }; },
    async codexCheckPreference(_sessionId, action) { checks += 1; return action === 'fast' ? answer : planAnswer; },
  } });
  let planAnswer = { ok: false, error: 'The selected model was not found in the current Codex catalog.' };
  const change = (enabled, action = 'fast') => handler(request('PUT', '/codex-settings', { sessionId: 'task', action, enabled }));
  assert.equal((await change(true)).status, 400);
  assert.equal(store.getSection('codexSettings')?.task, undefined);
  answer = { ok: true };
  assert.deepEqual((await change(true)).body.settings, { fast: true });
  assert.deepEqual((await change(false)).body.settings, { fast: false });
  assert.equal(checks, 2);
  active = true;
  assert.deepEqual((await change(true)).body.settings, { fast: true });
  assert.equal(checks, 2);
  assert.equal(updates, 1);
  active = false;
  assert.equal((await change(true, 'plan')).status, 400);
  assert.deepEqual(store.getSection('codexSettings').task, { fast: true });
  planAnswer = { ok: true, model: 'actual' };
  assert.deepEqual((await change(true, 'plan')).body.settings, { fast: true, plan: true });
  assert.deepEqual((await change(false, 'plan')).body.settings, { fast: true, plan: false });
  assert.equal(checks, 5);
});

test('defaults and profiles persist through the store', async () => {
  const { handler, store } = fixture();
  const defaults = await handler(request('POST', '/defaults', { agent: 'codex', model: 'gpt-5.4' }));
  assert.equal(defaults.status, 200);
  assert.equal(defaults.body.defaults.agent, 'codex');
  assert.equal(store.get().defaults.model, 'gpt-5.4');

  const state = store.get();
  const next = state.profiles.map((profile) => ({
    ...profile,
    name: 'Edited setup',
    workers: [{ id: 'worker-1', name: 'Builder', provider: 'claude', model: 'default', enabled: true }],
    maxParallel: 2,
  }));
  const saved = await handler(request('PUT', '/profiles', { profiles: next, activeProfileId: 'default' }));
  assert.equal(saved.status, 200);
  assert.equal(saved.body.profiles[0].name, 'Edited setup');
  assert.equal(store.activeProfile().maxParallel, 2);

  const profiles = await handler(request('GET', '/profiles'));
  assert.equal(profiles.body.profiles[0].name, 'Edited setup');
});

test('runs, cancel, health and unknown routes', async () => {
  const { handler, store, calls } = fixture();
  store.recordRun({ id: 'run-1', agent: 'claude', status: 'running' });
  const runs = await handler(request('GET', '/runs', {}, new URLSearchParams('limit=5')));
  assert.equal(runs.body.runs.length, 1);

  const cancel = await handler(request('POST', '/runs/cancel', { id: 'run-1' }));
  assert.equal(cancel.status, 200);
  assert.equal(cancel.body.cancelled, true);
  assert.deepEqual(calls.cancel, ['run-1']);

  const health = await handler(request('GET', '/health'));
  assert.equal(health.body.ok, true);
  // GLM and MiMo have runnable identifiers that share the Claude Code program.
  assert.equal(health.body.runnable, 20);

  const missing = await handler(request('GET', '/nope'));
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'NOT_FOUND');

  const bad = await handler(request('POST', '/defaults', 'not-an-object'));
  assert.equal(bad.status, 400);
});

test('invalid profiles and bodies return 400 instead of 500', async () => {
  const { handler } = fixture();
  const invalid = await handler(request('PUT', '/profiles', { profiles: [{ name: 'x', workers: [{ provider: 'nope' }] }] }));
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.ok, false);

  const missingProfiles = await handler(request('PUT', '/profiles', { activeProfileId: 'x' }));
  assert.equal(missingProfiles.status, 400);

  const badCancel = await handler(request('POST', '/runs/cancel', {}));
  assert.equal(badCancel.status, 400);
});

test('providers, routing and route preview are exposed over the same handler', async () => {
  const { handler, store, detector } = fixture();
  const overview = await handler(request('GET', '/overview'));
  assert.equal(overview.body.providers.length, 11);
  assert.equal(overview.body.routing.mode, 'balanced');

  const providers = await handler(request('GET', '/providers'));
  assert.equal(providers.status, 200);
  assert.equal(providers.body.providers.find((provider) => provider.id === 'claude').keyState, 'none');

  const key = await handler(request('POST', '/providers/key', { id: 'claude', key: 'sk-test-secret' }));
  assert.equal(key.status, 200);
  assert.equal(key.body.providers.find((provider) => provider.id === 'claude').keyState, 'saved');

  const removed = await handler(request('DELETE', '/providers/key', { id: 'claude' }));
  assert.equal(removed.status, 200);
  assert.equal(removed.body.providers.find((provider) => provider.id === 'claude').keyState, 'none');

  // `model_routing_configure` (`model_routing.rs:798-817`): the reference's modes and `minP`; the hub's old
  // `cheap` / `minSuccess` still read. The status says which profiler runs.
  const routing = await handler(request('PUT', '/routing', { routing: { enabled: true, mode: 'cheapest', minP: 0.7 } }));
  assert.equal(routing.status, 200);
  assert.deepEqual(store.get().routing, { enabled: true, mode: 'cheapest', minP: 0.7, version: 2 });
  assert.equal(routing.body.status.profiler, 'unavailable');
  assert.match(routing.body.status.error, /no ONNX profiler; routing uses the keyword heuristic/);
  const old = await handler(request('PUT', '/routing', { mode: 'cheap', minSuccess: 0.6 }));
  assert.deepEqual(old.body.routing, { enabled: true, mode: 'cheapest', minP: 0.6, version: 2 });
  assert.equal((await handler(request('GET', '/routing'))).body.routing.minP, 0.6);
  for (const body of [{ mode: 'fastest' }, { minP: 'high' }, { enabled: 'yes' }]) {
    const refused = await handler(request('PUT', '/routing', { routing: body }));
    assert.equal(refused.status, 400, JSON.stringify(body));
    assert.equal(refused.body.error.code, 'INVALID_BODY');
  }
  assert.deepEqual(store.get().routing, { enabled: true, mode: 'cheapest', minP: 0.6, version: 2 }, 'a refused patch changes nothing');

  // The route preview (`model_routing_route`): a discovered catalog gives the router something to rate.
  store.setSection('modelCatalog', {
    updatedAt: 1,
    providers: {},
    agents: { claude: { ok: true, models: [{ id: 'default', name: 'Default' }, { id: 'opus', name: 'Claude Opus 5' }, { id: 'haiku', name: 'Claude Haiku 5.5' }] } },
  });
  const route = await handler(request('POST', '/route', { text: 'refactor the architecture and security layer', mode: 'quality' }));
  assert.equal(route.status, 200);
  assert.equal(route.body.ok, true);
  assert.equal(route.body.mode, 'quality');
  assert.equal(route.body.profiler, 'heuristic');
  assert.equal(route.body.pick.agent, 'claude');
  assert.equal(route.body.pick.model, 'opus');
  assert.equal(route.body.decidedBy, 'policy:max_quality');
  assert.ok(Array.isArray(route.body.ladder) && Array.isArray(route.body.ranking) && Array.isArray(route.body.unrated));

  const beforeMiniMaxCase = store.get();
  const originalDetectorGet = detector.get;
  const originalDetectorSnapshot = detector.snapshot;
  const minimaxOnly = {
    ...defaultProfile(1000),
    id: 'minimax-only',
    name: 'MiniMax only',
    rosterOnly: true,
    workers: [{ id: 'minimax', name: 'MiniMax', provider: 'minimax', model: 'minimax/minimax-m3.1-flash', enabled: true }],
  };
  store.saveProfiles([minimaxOnly], minimaxOnly.id);
  const originalGet = detector.get.bind(detector);
  detector.get = (id) => id === 'minimax' ? { installed: false, version: null, path: null } : originalGet(id);
  detector.snapshot = async () => ({ minimax: { installed: false, version: null, path: null } });
  const absentMiniMax = await handler(request('POST', '/route', { text: 'fix a typo' }));
  assert.equal(absentMiniMax.status, 400);
  assert.equal(absentMiniMax.body.error.code, 'INVALID_BODY', 'the existing HTTP error envelope stays intact');
  assert.match(absentMiniMax.body.error.message, /every listed CLI is known to be unavailable/);
  assert.equal(absentMiniMax.body.diagnostic.code, 'TEAM_CLI_UNAVAILABLE');
  store.saveProfiles(beforeMiniMaxCase.profiles, beforeMiniMaxCase.activeProfileId, beforeMiniMaxCase.teamEnabled);
  detector.get = originalDetectorGet;
  detector.snapshot = originalDetectorSnapshot;

  // With nothing rated the preview still answers: the lead chooses (`routing.rs::staff`).
  store.setSection('modelCatalog', { updatedAt: 2, providers: {}, agents: {} });
  const unrated = await handler(request('POST', '/route', { text: 'refactor the architecture and security layer' }));
  assert.equal(unrated.status, 200);
  assert.equal(unrated.body.pick, null);
  assert.equal(unrated.body.decidedBy, 'none:all_filtered');

  const bad = await handler(request('POST', '/route', { text: '   ' }));
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.message, 'Describe the task in 1-64 KB.');
  const wrongFailed = await handler(request('POST', '/route', { text: 'x', failed: 'opus' }));
  assert.equal(wrongFailed.status, 400);

  // Routing off: the reference's own error (`model_routing_route`).
  await handler(request('PUT', '/routing', { routing: { enabled: false } }));
  const off = await handler(request('POST', '/route', { text: 'refactor the architecture' }));
  assert.equal(off.status, 400);
  assert.equal(off.body.off, true);
  assert.match(off.body.error, /Model routing is off/);
  await handler(request('PUT', '/routing', { routing: { enabled: true } }));

  // `model_routing_set_exclusions` / `model_routing_exclusions`.
  const empty = await handler(request('GET', '/routing/exclusions'));
  assert.deepEqual(empty.body, { ok: true, providers: [], models: [] });
  const excluded = await handler(request('PUT', '/routing/exclusions', { providers: ['codex'], models: [{ provider: 'claude', model: 'haiku' }] }));
  assert.equal(excluded.status, 200);
  assert.deepEqual(excluded.body, { ok: true, providers: ['codex'], models: [{ provider: 'claude', model: 'haiku' }] });
  assert.deepEqual((await handler(request('GET', '/routing/exclusions'))).body, excluded.body);
  const unknown = await handler(request('PUT', '/routing/exclusions', { providers: ['nope'], models: [] }));
  assert.equal(unknown.status, 400);
  assert.match(unknown.body.error.message, /Unknown harness "nope"\./);

  // `model_routing_tier_models` / `model_routing_set_tiers`: the rankable models, and the ranks.
  store.setSection('modelCatalog', {
    updatedAt: 3,
    providers: {},
    agents: { claude: { ok: true, models: [{ id: 'opus', name: 'Claude Opus 5' }] } },
  });
  const tiers = await handler(request('GET', '/routing/tiers'));
  assert.equal(tiers.status, 200);
  assert.deepEqual(tiers.body.tiers, {});
  assert.equal(tiers.body.models.length, 1);
  assert.equal(tiers.body.models[0].key, 'claude-opus-5.5');
  assert.equal(tiers.body.models[0].rated, true);
  const ranked = await handler(request('PUT', '/routing/tiers', { tiers: { 'claude-opus-5.5': 'S' } }));
  assert.equal(ranked.status, 200);
  assert.deepEqual(ranked.body, { ok: true, tiers: { 'claude-opus-5.5': 'S' } });
  assert.equal((await handler(request('GET', '/routing/tiers'))).body.tiers['claude-opus-5.5'], 'S');
  const badTier = await handler(request('PUT', '/routing/tiers', { tiers: { 'claude-opus-5.5': 'X' } }));
  assert.equal(badTier.status, 400);
  const notAnObject = await handler(request('PUT', '/routing/tiers', { tiers: ['S'] }));
  assert.equal(notAnObject.status, 400, 'tiers must be an object');
});

test('provider key endpoints reject unknown providers and empty keys', async () => {
  const { handler } = fixture();
  const unknown = await handler(request('POST', '/providers/key', { id: 'nope', key: 'x' }));
  assert.equal(unknown.status, 404);
  const empty = await handler(request('POST', '/providers/key', { id: 'claude', key: ' ' }));
  assert.equal(empty.status, 400);
});

test('account routes import, select, pool and start login', async () => {
  const { handler } = fixture();
  const imported = await handler(request('POST', '/accounts/import', { provider: 'codex' }));
  assert.equal(imported.status, 200);
  assert.equal(imported.body.active.codex, 'imported-codex');
  assert.equal(imported.body.accounts.length, 1);

  const selected = await handler(request('POST', '/accounts/active', { provider: 'codex', id: 'imported-codex' }));
  assert.equal(selected.status, 200);
  const pooled = await handler(request('POST', '/accounts/pool', { provider: 'codex', enabled: true }));
  assert.equal(pooled.body.pools.codex, true);

  const login = await handler(request('POST', '/accounts/login', { provider: 'claude' }));
  assert.equal(login.status, 200);
  assert.equal(login.body.run.state, 'waiting');
  const code = await handler(request('POST', '/accounts/login/code', { id: 'login-claude', code: 'ABCD' }));
  assert.equal(code.status, 200);
  const cancel = await handler(request('POST', '/accounts/login/cancel', { id: 'login-claude' }));
  assert.equal(cancel.body.runs.length, 0);

  const removed = await handler(request('DELETE', '/accounts', { id: 'imported-codex' }));
  assert.equal(removed.status, 200);
  assert.equal(removed.body.accounts.length, 0);
});

test('architect route records a run and returns 200', async () => {
  const { handler, store } = fixture();
  const response = await handler(request('POST', '/architect/start', { goal: 'ship it' }));
  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true);
  assert.equal(response.body.architect.output, 'planned: ship it');
  assert.equal(store.listArchitectRuns(5).length, 1);
  assert.equal(store.listArchitectRuns(5)[0].goal, 'ship it');
});

test('architect start forwards image data to the lead and rejects an invalid attachment list', async () => {
  const { store, detector, runner } = fixture();
  const received = [];
  const architect = { async start(options) {
    received.push(options);
    return { ok: true, output: 'received' };
  } };
  const handle = createRouteHandler({ store, detector, runner, architect });
  const images = [{ mediaType: 'image/png', data: 'fixture', name: 'reference.png' }];
  const send = body => handle(request('POST', '/architect/start', { goal: 'compare the image', ...body }));
  assert.equal((await send({ images })).status, 200);
  assert.deepEqual(received[0].images, images);
  assert.equal((await send({ images: 'reference.png' })).status, 400);
  assert.equal((await send({ images: Array(5).fill(images[0]) })).status, 400);
  assert.equal(received.length, 1);
});

test('queued architect attachments remain available after preflight failure and dispatch only once', async t => {
  const { dir, store, detector, runner } = fixture();
  const { createArchitectDrafts } = await import('../src/architect-drafts.js');
  const architectDrafts = createArchitectDrafts({ directory: dir });
  t.after(() => { architectDrafts.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const release = Promise.withResolvers();
  const dispatched = Promise.withResolvers();
  let shouldDispatch = false;
  const image = { mediaType: 'image/png', data: 'AQID', name: 'a.png' };
  const architect = { async start(input) {
    assert.deepEqual(input.images, [image]);
    assert.equal(input.goal, 'reference');
    if (!shouldDispatch) throw Object.assign(new Error('Not ready'), { code: 'AGENT_HUB_INVALID' });
    input.onDispatch();
    dispatched.resolve();
    return release.promise;
  } };
  const handle = createRouteHandler({ store, detector, runner, architect, architectDrafts });
  const post = (path, body) => handle(request('POST', path, body));
  const staged = await post('/architect/drafts', { goal: 'reference', images: [image] });
  assert.equal(staged.status, 201);
  assert.equal(staged.body.draft.images, undefined);
  const { id: draftId } = staged.body.draft;
  const listed = await handle(request('GET', '/architect/drafts'));
  assert.deepEqual(listed.body.drafts, [staged.body.draft]);
  assert.equal((await post('/architect/start', { draftId })).status, 400);
  assert.equal(architectDrafts.read(draftId).status, 'pending');

  shouldDispatch = true;
  const first = post('/architect/start', { draftId });
  await dispatched.promise;
  assert.equal(architectDrafts.read(draftId).input, null);
  assert.equal((await post('/architect/start', { draftId })).status, 409);
  assert.equal((await handle(request('DELETE', '/architect/drafts', { id: draftId }))).status, 409);
  release.resolve({ ok: true, output: 'completed' });
  assert.equal((await first).status, 200);
  assert.deepEqual(architectDrafts.list(), []);
  assert.equal((await post('/architect/start', { draftId })).status, 409);
});

test('an image draft rejects a revised connection before recovery and again before native dispatch', async t => {
  const { dir, store, detector, runner } = fixture();
  const { createArchitectDrafts } = await import('../src/architect-drafts.js');
  const architectDrafts = createArchitectDrafts({ directory: dir });
  t.after(async () => { architectDrafts.close(); await fs.promises.rm(dir, { recursive: true, force: true }); });
  let revision = 1;
  let changeDuringPreparation = false;
  const connections = { find: () => ({ id: 'bound', revision }), contextEpoch: () => null };
  let nativeCalls = 0;
  const architect = { async start(input) {
    if (changeDuringPreparation) revision++;
    input.onDispatch();
    nativeCalls++;
    return { ok: true };
  } };
  const handle = createRouteHandler({ store, detector, runner, architect, architectDrafts, connections });
  const post = (path, body) => handle(request('POST', path, body));
  const staged = await post('/architect/drafts', {
    goal: 'Use the saved team', images: [{ mediaType: 'image/png', data: 'AQID' }],
  });
  const draftId = staged.body.draft.id;
  revision++;
  assert.equal((await post('/architect/start', { draftId })).status, 409);
  assert.equal(nativeCalls, 0);
  assert.equal(architectDrafts.read(draftId).status, 'pending');
  revision = 1;
  changeDuringPreparation = true;
  assert.equal((await post('/architect/start', { draftId })).status, 409);
  assert.equal(nativeCalls, 0);
  assert.equal(architectDrafts.read(draftId).status, 'pending');
  revision = 1;
  changeDuringPreparation = false;
  assert.equal((await post('/architect/start', { draftId })).status, 200);
  assert.equal(nativeCalls, 1);
});

test('architect resume loads the selected run after restart and rejects a stale or duplicate click', async () => {
  const { dir, store, detector, runner, secrets } = fixture();
  const cwd = path.join(dir, 'project');
  const goal = 'g'.repeat(19_999) + '!';
  const saved = store.recordArchitectRun({ goal, paused: true, cwd, profileId: 'team', slotModel: 'default', agent: 'codex', model: 'gpt' });
  const reloaded = createStore({ file: path.join(dir, 'state.json') });
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const architect = { async start(options, previous) {
    entered.resolve({ options, previous });
    await finish.promise;
    return { ...options, ok: true };
  } };
  const handler = createRouteHandler({ store: reloaded, detector, runner, secrets, architect });
  const resume = () => handler(request('POST', '/architect/resume', { id: saved.id }));
  const inFlight = resume();
  const { options, previous } = await entered.promise;
  try {
    assert.equal(options.goal, goal);
    assert.equal(options.cwd, cwd);
    assert.equal(options.force, true);
    assert.equal(options.agent, 'codex');
    assert.equal(options.model, 'gpt');
    assert.equal(Object.hasOwn(options, 'expectedTeamScope'), false);
    assert.equal(previous.profileId, 'team');
    assert.equal(previous.slotModel, 'default');
    assert.equal((await resume()).status, 409);
  } finally {
    finish.resolve();
  }
  assert.equal((await inFlight).status, 200);
  reloaded.recordArchitectRun({ goal, paused: true, cwd: dir });
  assert.equal((await resume()).status, 409, 'equal goal text cannot select a different run');
  const forced = await handler(request('POST', '/architect/start', { goal, force: true }));
  assert.equal(forced.body.architect.cwd, undefined, 'ordinary force retains caller-supplied launch settings');
});

test('cross-site checks only deny a different http(s) host', () => {
  assert.equal(isCrossSite({ origin: 'http://127.0.0.1:3000', host: '127.0.0.1:3000' }), false);
  assert.equal(isCrossSite({ origin: 'http://evil.example', host: '127.0.0.1:3000' }), true);
  assert.equal(isCrossSite({ origin: 'null', host: '127.0.0.1:3000' }), false);
  assert.equal(isCrossSite({ origin: 'file://', host: '127.0.0.1:3000' }), false);
  assert.equal(isCrossSite({ host: '127.0.0.1:3000' }), false);
});

test('serveHttp strips the route prefix, sends JSON and enforces write origin', async () => {
  const { handler } = fixture();
  const sent = [];
  const makeRes = () => ({
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { sent.push({ status: this.status, body, headers: this.headers }); },
  });
  await serveHttp({ url: `${ROUTE_PREFIX}/health`, method: 'GET', headers: { host: '127.0.0.1:3000' } }, makeRes(), handler);
  assert.equal(sent.at(-1).status, 200);
  assert.match(sent.at(-1).headers['content-type'], /application\/json/);

  await serveHttp({ url: '/api/other', method: 'GET', headers: { host: '127.0.0.1:3000' } }, makeRes(), handler);
  assert.equal(sent.at(-1).status, 404);

  await serveHttp({
    url: `${ROUTE_PREFIX}/defaults`,
    method: 'POST',
    headers: { host: '127.0.0.1:3000', origin: 'http://evil.example' },
    on() {},
  }, makeRes(), handler);
  assert.equal(sent.at(-1).status, 403);
});

test('native conversation import accepts only same-origin loopback requests and JSON writes', async () => {
  let handled = 0;
  const handler = async () => { handled++; return { status: 200, body: { ok: true } }; };
  const serve = async ({ method = 'GET', host = '127.0.0.1:3000', address = '127.0.0.1', ...headers } = {}) => {
    let status;
    await serveHttp({ url: ROUTE_PREFIX + '/conversation-import?provider=codex', method,
      socket: { remoteAddress: address }, headers: { host, ...headers } },
    { writeHead(value) { status = value; }, end() {} }, handler);
    return status;
  };
  assert.equal(await serve(), 200);
  assert.equal(await serve({ host: 'untrusted.example' }), 403);
  assert.equal(await serve({ address: '192.0.2.1' }), 403);
  assert.equal(await serve({ origin: 'http://untrusted.example' }), 403);
  assert.equal(await serve({ method: 'POST', 'content-type': 'application/x-www-form-urlencoded' }), 415);
  assert.equal(handled, 1);
});

test('progress routes restrict list, image and removal to an accessible local conversation', async (t) => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  const handler = createRouteHandler({ store, detector, runner,
    progressSession: async id => id === 'mine',
    visualProgress: {
      list: async id => [{ id, iteration: 1 }],
      media: async (id, image, thumbnail) => {
        calls.push([id, image, thumbnail]);
        return { dataUrl: 'data:image/png;base64,YQ==' };
      },
      clear: async id => calls.push(id),
    },
  });
  async function serve({ method = 'GET', search = '?sessionId=mine', data, headers = {}, address = '127.0.0.1' } = {}) {
    const req = Readable.from(data ? [JSON.stringify(data)] : []);
    Object.assign(req, { url: ROUTE_PREFIX + '/progress' + search, method, socket: { remoteAddress: address },
      headers: { host: '127.0.0.1:3000', ...headers } });
    let status;
    let body;
    await serveHttp(req, { writeHead(code) { status = code; }, end(text) { body = JSON.parse(text); } }, handler);
    return { status, body };
  }
  assert.deepEqual((await serve()).body.snapshots, [{ id: 'mine', iteration: 1 }]);
  assert.equal((await serve({ search: '?sessionId=theirs&action=media&id=image' })).status, 404);
  assert.equal((await serve({ search: '?sessionId=mine&action=thumb&id=image', headers: { 'sec-fetch-site': 'same-site' } })).status, 403);
  assert.equal((await serve({ address: '192.0.2.1' })).status, 403);
  assert.equal((await serve({ search: '?sessionId=mine&action=thumb&id=image' })).body.dataUrl, 'data:image/png;base64,YQ==');
  assert.equal((await serve({ method: 'DELETE', data: { sessionId: 'mine' } })).status, 415);
  assert.equal((await serve({ method: 'DELETE', data: { sessionId: 'theirs' }, headers: { 'content-type': 'application/json' } })).status, 404);
  assert.equal((await serve({ method: 'DELETE', data: { sessionId: 'mine' }, headers: { 'content-type': 'application/json' } })).body.cleared, true);
  assert.deepEqual(calls, [['mine', 'image', true], 'mine']);
});

test('content search derives its root from the authorized session and aborts when the response disconnects', async (t) => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  let started = Promise.withResolvers();
  const handler = createRouteHandler({ store, detector, runner,
    contentSearchRoot: async id => id === 'mine' ? dir : null,
    searchProjectContent: async (root, query, options) => {
      calls.push([root, query, options.matchCase]);
      if (query === 'slow') {
        started.resolve();
        await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }));
        options.signal.throwIfAborted();
      }
      return { files: [], truncated: false };
    },
  });
  const ask = (body, signal) => handler({ method: 'POST', pathname: '/project-content-search', body, signal });
  assert.equal((await ask({ sessionId: 'theirs', query: 'foo' })).status, 404);
  assert.equal((await ask({ sessionId: 'mine', query: 'foo', matchCase: 'true' })).status, 400);
  assert.deepEqual((await ask({ sessionId: 'mine', query: 'foo', matchCase: true, root: 'outside' })).body,
    { ok: true, files: [], truncated: false });

  for (const includeNames of [undefined, true]) {
    started = Promise.withResolvers();
    const req = Readable.from([JSON.stringify({ sessionId: 'mine', query: 'slow', includeNames })]);
    Object.assign(req, { url: ROUTE_PREFIX + '/project-content-search', method: 'POST', socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1:3000', 'content-type': 'application/json' } });
    const res = new Readable({ read() {} });
    res.writeHead = () => assert.fail('response already closed');
    const response = serveHttp(req, res, handler);
    await started.promise;
    res.emit('close');
    await response;
  }
  const signal = AbortSignal.abort();
  const aborted = await ask({ sessionId: 'mine', query: 'foo', includeNames: true }, signal);
  assert.equal(aborted.status, 500);
  assert.equal(aborted.body.error.code, 'INTERNAL');
  assert.deepEqual(calls, [[dir, 'foo', true], [dir, 'slow', false], [dir, 'slow', false]]);
});

test('project search combines relative names and text in the authorized Git checkout', async t => {
  for (const command of ['git', 'rg']) {
    try {
      execFileSync(command, ['--version'], { stdio: 'ignore', windowsHide: true });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      t.skip(`${command} is unavailable`);
      return;
    }
  }
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(fs.realpathSync(dir), 'project');
  const outside = path.join(fs.realpathSync(dir), 'outside');
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  execFileSync('git', ['init', '--quiet', root], { stdio: 'ignore', windowsHide: true });
  fs.writeFileSync(path.join(root, '.gitignore'), '/[n]eedle-ignored.txt\n');
  fs.appendFileSync(path.join(root, '.git', 'info', 'exclude'), '\n/needle-local.txt\n');
  fs.writeFileSync(path.join(root, 'needle-ignored.txt'), 'needle');
  fs.writeFileSync(path.join(root, 'needle-local.txt'), 'needle');
  fs.mkdirSync(path.join(root, 'needle-directory'));
  fs.mkdirSync(path.join(root, 'nested'));
  fs.writeFileSync(path.join(root, 'nested', 'Needle-note.txt'), 'unrelated');
  fs.writeFileSync(path.join(root, 'body.txt'), 'needle\nNeedle\nneedles\n  spaces\n');
  fs.writeFileSync(path.join(root, 'literal[.txt'), 'unrelated');
  fs.writeFileSync(path.join(outside, 'needle-outside.txt'), 'needle');
  fs.symlinkSync(outside, path.join(root, 'needle-link'), process.platform === 'win32' ? 'junction' : 'dir');

  const authorized = [];
  const handler = createRouteHandler({ store, detector, runner, searchProjectContent,
    contentSearchRoot(id) { authorized.push(id); return id === 'mine' ? root : null; },
  });
  const ask = (options = {}) => handler({ method: 'POST', pathname: '/project-content-search',
    body: { sessionId: 'mine', query: 'needle', includeNames: true, ...options },
  });
  const both = await ask({ matchCase: true, wholeWord: true, root: outside });
  assert.deepEqual(both, { status: 200, body: { ok: true, nameMatches: ['nested/Needle-note.txt'], truncated: false,
    files: [{ path: 'body.txt', matches: [{ line: 1, text: 'needle', ranges: [[0, 6]] }] }],
  } });
  assert.deepEqual(authorized, ['mine']);
  const denied = await ask({ sessionId: 'theirs', root: outside });
  assert.equal(denied.status, 404);
  assert.equal(denied.body.error.code, 'NOT_FOUND');
  assert.equal((await ask({ includeNames: 'true' })).status, 400);

  const invalidRegex = await ask({ query: '[', regex: true });
  assert.deepEqual(invalidRegex, { status: 200, body: { ok: true, nameMatches: ['literal[.txt'], files: [], truncated: false,
    contentSearchError: '正则表达式无效或超出支持范围。',
  } });
  const legacy = await ask({ query: '[', regex: true, includeNames: undefined });
  assert.equal(legacy.status, 400);
  assert.equal(legacy.body.error.code, 'INVALID_BODY');

  const whitespaceBody = { ok: true, truncated: false,
    files: [{ path: 'body.txt', matches: [{ line: 4, text: '  spaces', ranges: [[0, 2]] }] }],
  };
  assert.deepEqual(await ask({ query: '  ' }), { status: 200, body: { ...whitespaceBody, nameMatches: [] } });
  assert.deepEqual(await ask({ query: '  ', includeNames: undefined }), { status: 200, body: whitespaceBody });
});

test('project search keeps text results when names fail and caps names at twenty files', async t => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = fs.realpathSync(dir);
  for (let i = 0; i < 24; i++) fs.writeFileSync(path.join(root, `item-${String(i).padStart(2, '0')}.txt`), '');
  const files = [{ path: 'body.txt', matches: [{ line: 1, text: 'item', ranges: [[0, 4]] }] }];
  const handler = createRouteHandler({ store, detector, runner,
    contentSearchRoot: id => id === 'missing-directory' ? path.join(root, 'missing') : root,
    searchProjectContent: (_root, query) => {
      if (query === 'item-00') throw new Error(`Cannot read ${root}`);
      return { files, truncated: true };
    },
  });
  const ask = (sessionId, query = 'item') => handler({ method: 'POST', pathname: '/project-content-search',
    body: { sessionId, query, includeNames: true },
  });
  const limited = await ask('mine');
  assert.equal(limited.status, 200);
  assert.equal(limited.body.nameMatches.length, 20);
  assert.equal(limited.body.nameMatches.at(-1), 'item-19.txt');
  assert.deepEqual(await ask('missing-directory'), { status: 200, body: {
    ok: true, files, truncated: true, nameMatches: [], nameSearchError: '无法搜索项目文件名。',
  } });
  assert.deepEqual(await ask('mine', 'item-00'), { status: 200, body: {
    ok: true, files: [], truncated: false, nameMatches: ['item-00.txt'], contentSearchError: '无法搜索项目正文。',
  } });
});

test('skill inventory reads only an authorized session from a loopback request', async t => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  const inventory = { harnesses: [], skills: [], truncated: false };
  const handler = createRouteHandler({ store, detector, runner, async skillInventory(id, signal) {
    assert.ok(signal instanceof AbortSignal);
    calls.push(id);
    return id === 'mine' ? inventory : null;
  } });
  async function serve({ query = '?sessionId=mine&cwd=outside', origin, address = '127.0.0.1' } = {}) {
    let status;
    let body;
    await serveHttp({ url: ROUTE_PREFIX + '/skill-inventory' + query, method: 'GET',
      socket: { remoteAddress: address }, headers: { host: '127.0.0.1:3000', origin } },
    { writeHead(code) { status = code; }, end(text) { body = JSON.parse(text); } }, handler);
    return { status, body };
  }
  assert.deepEqual(await serve(), { status: 200, body: { ok: true, ...inventory } });
  assert.equal((await serve({ query: '?sessionId=../outside' })).status, 400);
  assert.equal((await serve({ query: '?sessionId=theirs' })).status, 404);
  assert.equal((await serve({ origin: 'http://untrusted.example' })).status, 403);
  assert.equal((await serve({ address: '192.0.2.1' })).status, 403);
  assert.deepEqual(calls, ['mine', 'theirs']);
});

test('command inventory uses a local session and an optional exact harness selector', async t => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  const inventory = { harnesses: [{ id: 'pi', name: 'Pi', status: 'ready' }], rows: [], truncated: false };
  const handler = createRouteHandler({ store, detector, runner, async commandInventory(id, harness, signal) {
    assert.ok(signal instanceof AbortSignal);
    calls.push([id, harness]);
    return id === 'mine' ? inventory : null;
  } });
  async function serve({ query = '?sessionId=mine&harness=pi&cwd=untrusted', method = 'GET', headers = {},
    address = '127.0.0.1' } = {}) {
    let status;
    let body;
    await serveHttp({ url: ROUTE_PREFIX + '/skill-inventory/commands' + query, method,
      socket: { remoteAddress: address }, headers: { host: '127.0.0.1:3000', ...headers } },
    { writeHead(code) { status = code; }, end(text) { body = JSON.parse(text); } }, handler);
    return { status, body };
  }
  assert.deepEqual(await serve(), { status: 200, body: { ok: true, ...inventory } });
  assert.equal((await serve({ query: '?sessionId=mine' })).status, 200);
  assert.equal((await serve({ query: '?sessionId=theirs' })).status, 404);
  assert.equal((await serve({ query: '?sessionId=mine&harness=unknown' })).status, 400);
  assert.equal((await serve({ query: '?sessionId=../shop' })).status, 400);
  assert.equal((await serve({ headers: { origin: 'http://elsewhere.test' } })).status, 403);
  assert.equal((await serve({ headers: { 'x-forwarded-for': '192.0.2.1' } })).status, 403);
  assert.equal((await serve({ address: '192.0.2.1' })).status, 403);
  assert.deepEqual(calls, [['mine', 'pi'], ['mine', null], ['theirs', null]]);
});

test('skill comparison accepts only a local session and an exact skill name', async t => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  const comparison = { name: 'release notes', sources: [], truncated: false };
  const handler = createRouteHandler({ store, detector, runner, async skillComparison(id, name, signal) {
    assert.ok(signal instanceof AbortSignal);
    calls.push([id, name]);
    return id === 'mine' ? comparison : null;
  } });
  async function serve(query = 'sessionId=mine&name=release%20notes&cwd=ignored', headers = {}) {
    let status;
    let body;
    await serveHttp({ url: ROUTE_PREFIX + '/skill-inventory/compare?' + query, method: 'GET',
      socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:3000', ...headers } },
    { writeHead(code) { status = code; }, end(text) { body = JSON.parse(text); } }, handler);
    return { status, body };
  }
  assert.deepEqual(await serve(), { status: 200, body: { ok: true, ...comparison } });
  assert.equal((await serve('sessionId=theirs&name=release%20notes')).status, 404);
  for (const name of ['', '%00', '%20', 'a'.repeat(161)]) {
    assert.equal((await serve('sessionId=mine&name=' + name)).status, 400);
  }
  assert.equal((await serve(undefined, { 'x-forwarded-for': '192.0.2.1' })).status, 403);
  assert.deepEqual(calls, [['mine', 'release notes'], ['theirs', 'release notes']]);
});

test('skill deployment requires opaque selections and limits writes to local JSON requests', async t => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pathName = '/skill-inventory/deployment';
  const source = '1'.repeat(64);
  const target = '2'.repeat(64);
  const token = '3'.repeat(64);
  const calls = [];
  const handler = createRouteHandler({ store, detector, runner, async deploySkill(id, name, selection) {
    calls.push([id, name, selection]);
    return id === 'mine' ? { name, targets: [] } : null;
  } });
  const input = { sessionId: 'mine', name: '发布说明', source, target, token, acknowledge: true };
  const query = new URLSearchParams({ sessionId: input.sessionId, name: input.name, source });
  assert.equal((await handler({ method: 'GET', pathname: pathName, query })).status, 200);
  assert.equal((await handler({ method: 'POST', pathname: pathName, body: input })).status, 200);
  assert.equal((await handler({ method: 'POST', pathname: pathName,
    body: { sessionId: 'mine', name: input.name, action: 'deactivate', target, token } })).status, 200);
  for (const overrides of [{ name: '../unsafe' }, { name: 'NUL.txt' }, { source: null }, { target: 'C:/unsafe' }, { token: undefined }, { acknowledge: 'true' }, { action: 'unknown' }]) {
    assert.equal((await handler({ method: 'POST', pathname: pathName, body: { ...input, ...overrides } })).status, 400);
  }
  for (const [headers, expected] of [[{ 'x-forwarded-for': '192.0.2.1' }, 403], [{}, 415]]) {
    let status;
    await serveHttp({ url: ROUTE_PREFIX + pathName, method: 'POST',
      socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1', ...headers } },
    { writeHead(code) { status = code; }, end() {} }, handler);
    assert.equal(status, expected);
  }
  assert.deepEqual(calls, [
    ['mine', input.name, { source, token: undefined, target: undefined, acknowledge: undefined }],
    ['mine', input.name, { source, token, target, acknowledge: true }],
    ['mine', input.name, { source: undefined, token, target, acknowledge: undefined, action: 'deactivate' }],
  ]);
});

test('rule deployments accept local previews and require an opaque target and confirmation for writes', async t => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const seen = [];
  const pathname = '/skills/rules';
  const handler = createRouteHandler({ store, detector, runner, async manageSkillRule(id, selection) {
    seen.push([id, selection]);
    return id === 'mine' ? { rules: ['review-policy'], targets: [] } : null;
  } });
  const preview = { sessionId: 'mine', name: 'review-policy', markdown: 'Keep review summaries concise.' };
  const applying = { ...preview, target: 'a'.repeat(64), token: 'b'.repeat(64), action: 'deploy', acknowledge: true };
  const ask = body => handler({ method: 'POST', pathname, body });
  assert.equal((await ask({ sessionId: 'mine' })).status, 200);
  assert.equal((await ask(preview)).status, 200);
  assert.equal((await ask(applying)).status, 200);
  assert.equal((await ask({ ...applying, action: 'deactivate', markdown: undefined })).status, 200);
  assert.equal((await ask({ ...preview, sessionId: 'foreign' })).status, 404);
  for (const changes of [{ name: '../unsafe' }, { name: undefined }, { target: '/foreign/AGENTS.md' },
    { token: undefined }, { action: 'write' }, { markdown: undefined }, { markdown: 'x'.repeat(16 * 1024 + 1) },
    { acknowledge: 'true' }]) {
    assert.equal((await ask({ ...applying, ...changes })).status, 400);
  }
  for (const [headers, expected] of [[{ 'x-forwarded-for': '192.0.2.1' }, 403], [{ origin: 'file:///fixture' }, 403], [{}, 415]]) {
    let status;
    await serveHttp({ url: ROUTE_PREFIX + pathname, method: 'POST', socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1:3000', ...headers } }, { writeHead(code) { status = code; }, end() {} }, handler);
    assert.equal(status, expected);
  }
  assert.equal(seen.length, 5);
  assert.equal(seen[1][1].markdown, preview.markdown);
  assert.equal(seen[2][1].target, applying.target);
  assert.equal(seen[3][1].action, 'deactivate');
});

test('rule POST accepts equivalent JSON escaping within the Markdown and wire limits', async t => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const received = [];
  const handler = createRouteHandler({ store, detector, runner, async manageSkillRule(id, { markdown }) {
    received.push({ id, markdown });
    return { rules: [], targets: [] };
  } });

  async function serve(payload, pathname = '/skills/rules', method = 'POST') {
    const req = Object.assign(Readable.from([Buffer.from(payload)]), {
      url: ROUTE_PREFIX + pathname, method, socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
    });
    let status;
    let body;
    await serveHttp(req, { writeHead(code) { status = code; }, end(value) { body = JSON.parse(value); } }, handler);
    return { status, code: body.error?.code };
  }

  const markdown = 'x'.repeat(16 * 1024);
  const draft = { sessionId: 'mine', name: 'review-policy', markdown };
  const plain = JSON.stringify(draft);
  const escaped = plain.replace(markdown, '\\u0078'.repeat(markdown.length));
  assert.equal((await serve(plain)).status, 200);
  assert.equal((await serve(escaped)).status, 200);
  assert.deepEqual(received, [{ id: 'mine', markdown }, { id: 'mine', markdown }]);

  const tooMuchMarkdown = escaped.replace('\\u0078', '\\u0078\\u0078');
  assert.deepEqual(await serve(tooMuchMarkdown), { status: 400, code: 'INVALID_BODY' });
  assert.deepEqual(await serve(escaped.padEnd(100 * 1024 + 1)), { status: 413, code: 'BODY_TOO_LARGE' });
  assert.deepEqual(await serve(escaped, '/skill-inventory/deployment'), { status: 413, code: 'BODY_TOO_LARGE' });
  assert.deepEqual(await serve(escaped, '/skills/rules', 'PUT'), { status: 413, code: 'BODY_TOO_LARGE' });
  assert.equal(received.length, 2);
});

test('resource usage aggregates owned files and serves only a local read', async t => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { readResourceUsage } = await import('../src/resource-usage.js');
  const stateFile = path.join(dir, 'state.json');
  fs.writeFileSync(stateFile, '{}');
  fs.writeFileSync(path.join(dir, 'visual-progress.sqlite'), 'fixture');
  fs.writeFileSync(path.join(dir, 'visual-progress.sqlite-wal'), '12345');
  fs.writeFileSync(path.join(dir, 'secrets.json'), 'excluded');
  let reads = 0;
  const handler = createRouteHandler({ store, detector, runner, resourceUsage() {
    reads++;
    return readResourceUsage({ stateFile, stateDir: dir,
      agents: { list: () => [{ status: 'idle' }, { status: 'running' }] },
      workers: { activeCount: () => 0 }, boardTerminal: { openCount: () => 2 },
    });
  } });
  async function request(headers = {}, remoteAddress = '127.0.0.1') {
    let status;
    let body;
    await serveHttp({ url: ROUTE_PREFIX + '/resource-usage', method: 'GET',
      socket: { remoteAddress }, headers: { host: '127.0.0.1:3000', ...headers } },
    { writeHead(code) { status = code; }, end(text) { body = JSON.parse(text); } }, handler);
    return { status, body };
  }
  const { status, body } = await request({ origin: 'http://127.0.0.1:3000' });
  assert.equal(status, 200);
  const { sampledAt, backendMemoryBytes, ...counts } = body.snapshot;
  assert.ok(sampledAt > 0 && backendMemoryBytes > 0);
  assert.deepEqual(counts, { activeSessions: 1, activeWorkers: 0, boardTerminals: 2, pluginStorageBytes: 14 });
  assert.equal((await request({ origin: 'https://example.invalid' })).status, 403);
  assert.equal((await request({ 'x-forwarded-for': '192.0.2.1' })).status, 403);
  assert.equal((await request({}, '192.0.2.1')).status, 403);
  assert.equal(reads, 1);
});

test('design review anchors comment writes to the authorized session checkout', async t => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  const payload = { id: 'comment-a', status: 'resolved' };
  const handler = createRouteHandler({
    store, detector, runner,
    async designReviewRoot(id) { return id === 'mine' ? dir : null; },
    designReview: {
      async resolve(cwd, id, note) { calls.push({ cwd, id, note }); return payload; },
    },
  });
  async function update(sessionId, { origin, contentType = 'application/json' } = {}) {
    const req = Readable.from([Buffer.from(JSON.stringify({ sessionId, cwd: '/untrusted', id: 'comment-a', note: '已处理' }))]);
    Object.assign(req, {
      url: ROUTE_PREFIX + '/design-review/comment', method: 'PUT',
      socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:3000', origin, 'content-type': contentType },
    });
    let status;
    let body;
    await serveHttp(req, { writeHead(code) { status = code; }, end(text) { body = JSON.parse(text); } }, handler);
    return { status, body };
  }
  assert.equal((await update('elsewhere')).status, 404);
  assert.equal((await update('mine', { origin: 'http://untrusted.example' })).status, 403);
  assert.equal((await update('mine', { contentType: 'text/plain' })).status, 415);
  assert.deepEqual(await update('mine'), { status: 200, body: { ok: true, comment: payload } });
  assert.deepEqual(calls, [{ cwd: dir, id: 'comment-a', note: '已处理' }]);
});

test('session terminal discovery and launch require a local origin and authorized session', async t => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  const handler = createRouteHandler({
    store, detector, runner,
    engine: {
      checkNativeConsoleAccess(id) {
        if (id !== 'mine') throw Object.assign(new Error('Unknown conversation'), { code: 'AGENT_HUB_NOT_FOUND' });
      },
      nativeConsoleState() { return { available: true, active: false, harness: 'claude' }; },
    },
    nativeConsole: {
      async start(...args) { calls.push(args); return { id: 'native-a' }; },
    },
    boardTerminal: {
      list(owner) { assert.deepEqual(owner, { sessionId: 'mine' }); return [{ id: 'native-a' }]; },
    },
  });
  async function serve({ method = 'GET', sessionId = 'mine', headers = {}, address = '127.0.0.1', harness, fresh, state = false } = {}) {
    const req = Readable.from(method === 'GET' ? [] : [Buffer.from(JSON.stringify({
      sessionId, cols: 80, rows: 24, harness, fresh, cwd: '/untrusted', argv: ['untrusted'], env: { CODEX_HOME: '/untrusted' },
    }))]);
    Object.assign(req, {
      url: ROUTE_PREFIX + (state ? '/sessions/terminal-state' : '/sessions/terminals') + '?sessionId=' + encodeURIComponent(sessionId), method,
      socket: { remoteAddress: address }, headers: { host: '127.0.0.1:3000', 'content-type': 'application/json', ...headers },
    });
    let status, body;
    await serveHttp(req, { writeHead(code) { status = code; }, end(text) { body = JSON.parse(text); } }, handler);
    return { status, body };
  }
  assert.equal((await serve({ method: 'POST', sessionId: 'theirs' })).status, 404);
  assert.equal((await serve({ method: 'POST', address: '192.0.2.1' })).status, 403);
  assert.equal((await serve({ headers: { 'x-forwarded-for': '192.0.2.1' } })).status, 403);
  assert.equal((await serve({ headers: { origin: 'file:///example' } })).status, 403);
  assert.equal((await serve({ method: 'POST', headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await serve({ state: true, headers: { 'x-forwarded-for': '192.0.2.1' } })).status, 403);
  assert.equal((await serve({ state: true, sessionId: 'theirs' })).status, 404);
  assert.equal((await serve({ method: 'POST', harness: '--bad' })).status, 400);
  assert.equal((await serve({ method: 'POST', harness: 'devin', fresh: true })).status, 400);
  assert.equal((await serve({ method: 'POST', harness: 'codex', fresh: 'true' })).status, 400);
  assert.deepEqual(await serve({ state: true }), { status: 200, body: { ok: true, available: true, active: false, harness: 'claude' } });
  assert.deepEqual(await serve({ method: 'POST' }), { status: 200, body: { ok: true, terminal: { id: 'native-a' } } });
  assert.deepEqual(await serve({ method: 'POST', harness: 'claude' }), { status: 200, body: { ok: true, terminal: { id: 'native-a' } } });
  assert.deepEqual(await serve({ method: 'POST', harness: 'codex', fresh: true }), { status: 200, body: { ok: true, terminal: { id: 'native-a' } } });
  assert.deepEqual(await serve({ method: 'POST', harness: 'claude', fresh: true }), { status: 200, body: { ok: true, terminal: { id: 'native-a' } } });
  assert.deepEqual(await serve({ method: 'POST', harness: 'github-copilot', fresh: false }), { status: 200, body: { ok: true, terminal: { id: 'native-a' } } });
  assert.deepEqual(await serve(), { status: 200, body: { ok: true, terminals: [{ id: 'native-a' }] } });
  const size = { cols: 80, rows: 24 };
  assert.deepEqual(calls, [['mine', size], ['mine', size, 'claude'], ['mine', size, 'codex', true], ['mine', size, 'claude', true],
    ['mine', size, 'github-copilot', false]]);
});

test('local services inventory requires an authorized current session and a same-machine request', async t => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  const inventory = { services: [{ port: 3200, process: 'node', url: 'http://127.0.0.1:3200' }], truncated: false };
  const handler = createRouteHandler({ store, detector, runner, async localServices(id, signal) {
    assert.ok(signal instanceof AbortSignal);
    calls.push(id);
    if (id === 'unsupported') throw Object.assign(new Error('当前系统不可用。'), { code: 'LOCAL_SERVICES_UNSUPPORTED' });
    if (id === 'error') throw new Error('Raw process information');
    return id === 'mine' ? inventory : null;
  } });
  async function serve({ method = 'GET', query = '?sessionId=mine', address = '127.0.0.1', headers = {} } = {}) {
    let status;
    let body;
    await serveHttp({ url: ROUTE_PREFIX + '/local-services' + query, method, socket: { remoteAddress: address },
      headers: { host: '127.0.0.1:3000', ...headers } },
    { writeHead(code) { status = code; }, end(text) { body = JSON.parse(text); } }, handler);
    return { status, body };
  }
  assert.deepEqual(await serve(), { status: 200, body: { ok: true, ...inventory } });
  assert.equal((await serve({ headers: { origin: 'http://127.0.0.1:3000' }, address: '::ffff:127.0.0.1' })).status, 200);
  assert.equal((await serve({ headers: { origin: 'file:///example' } })).status, 403);
  assert.equal((await serve({ headers: { origin: 'http://127.0.0.1:3001' } })).status, 403);
  assert.equal((await serve({ headers: { origin: 'dsh-app://elsewhere' } })).status, 403);
  assert.equal((await serve({ headers: { 'sec-fetch-site': 'same-site' } })).status, 403);
  assert.equal((await serve({ headers: { 'x-forwarded-for': '192.0.2.1' } })).status, 403);
  assert.equal((await serve({ headers: { host: 'example.test:3000' } })).status, 403);
  assert.equal((await serve({ address: '192.0.2.1' })).status, 403);
  assert.equal((await serve({ method: 'HEAD' })).status, 405);
  assert.equal((await serve({ query: '?sessionId=../outside' })).status, 400);
  assert.equal((await serve({ query: '?sessionId=theirs' })).status, 404);
  assert.equal((await serve({ query: '?sessionId=unsupported' })).status, 501);
  const failure = await serve({ query: '?sessionId=error' });
  assert.equal(failure.status, 503);
  assert.equal(failure.body.error.code, 'LOCAL_SERVICES_UNAVAILABLE');
  assert.doesNotMatch(failure.body.error.message, /Raw/);
  assert.deepEqual(calls, ['mine', 'mine', 'theirs', 'unsupported', 'error']);
});

test('Codex background jobs HTTP only reaches the selected local session', async t => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  const id = 'a'.repeat(64);
  const state = { active: true, supported: true, jobs: [{ id, title: 'Local command', canStop: true }] };
  const handler = createRouteHandler({
    store, detector, runner,
    codexJobsSession: async sessionId => ['current', 'old-cli'].includes(sessionId),
    engine: { async codexJobs(sessionId, stopId) {
      calls.push([sessionId, stopId]);
      if (sessionId === 'old-cli') return { ok: false, ...state, supported: false, jobs: [], error: 'Unsupported' };
      if (stopId && stopId !== id) return { ok: false, ...state, jobs: [], error: 'Expired' };
      return { ok: true, ...state, ...(stopId ? { jobs: [] } : {}) };
    } },
  });
  async function serve({ method = 'GET', sessionId = 'current', payload, headers = {}, address = '127.0.0.1' } = {}) {
    const req = Object.assign(Readable.from(payload ? [Buffer.from(JSON.stringify(payload))] : []), {
      url: `${ROUTE_PREFIX}/codex-jobs?sessionId=${encodeURIComponent(sessionId)}`,
      method, socket: { remoteAddress: address },
      headers: { host: '127.0.0.1:3000', ...(payload ? { 'content-type': 'application/json' } : {}), ...headers },
    });
    let status;
    let body;
    await serveHttp(req, { writeHead(code) { status = code; }, end(value) { body = JSON.parse(value); } }, handler);
    return { status, body };
  }
  assert.deepEqual(await serve(), { status: 200, body: { ok: true, ...state } });
  assert.equal((await serve({ sessionId: 'old-cli' })).status, 501);
  assert.equal((await serve({ sessionId: 'other' })).status, 404);
  assert.equal((await serve({ address: '192.0.2.10' })).status, 403);
  const stop = (payload, headers) => serve({ method: 'DELETE', payload, headers });
  assert.equal((await stop({ sessionId: 'current', id }, { forwarded: 'for=192.0.2.10' })).status, 403);
  assert.equal((await stop({ sessionId: 'current', id, threadId: 'other' })).status, 400);
  assert.equal((await stop({ sessionId: 'current', id: 'b'.repeat(64) })).status, 409);
  assert.deepEqual(await stop({ sessionId: 'current', id }), { status: 200, body: { ok: true, ...state, jobs: [] } });
  assert.deepEqual(calls, [['current', undefined], ['old-cli', undefined], ['current', 'b'.repeat(64)], ['current', id]]);
});

test('POST /subagents validates the approval mode and forwards it to the roster', async (t) => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  const subagents = {
    spawn(parentId, spec) { calls.push([parentId, spec]); return { id: 'sub-1', parentId, ...spec }; },
    digest: () => ({ total: 1 }),
  };
  const handle = createRouteHandler({ store, detector, runner, subagents });
  const post = body => handle(request('POST', '/subagents', body));

  const created = await post({ name: 'Writer', agent: 'claude', approval: 'review' });
  assert.equal(created.status, 200);
  assert.equal(calls.at(-1)[0], 'architect');
  assert.equal(calls.at(-1)[1].approval, 'review');
  assert.equal(created.body.subagent.approval, 'review');
  assert.deepEqual(created.body.digest, { total: 1 });

  for (const approval of ['ask', 'auto', 'plan', 'full']) {
    assert.equal((await post({ name: 'Writer', approval })).status, 200);
    assert.equal(calls.at(-1)[1].approval, approval);
  }
  for (const approval of ['yolo', 'FULL', '', 5, {}, ['full']]) {
    const reply = await post({ name: 'Writer', approval });
    assert.equal(reply.status, 400, String(approval));
    assert.equal(reply.body.error.code, 'INVALID_BODY');
    assert.match(reply.body.error.message, /approval must be one of/);
  }
  assert.equal(calls.length, 5, 'a refused body never reaches the roster');

  // Absent or null keeps the roster default.
  assert.equal((await post({ name: 'Writer' })).status, 200);
  assert.equal(calls.at(-1)[1].approval, undefined);
  assert.equal((await post({ name: 'Writer', approval: null })).status, 200);
  assert.equal(calls.at(-1)[1].approval, undefined);

  // The desktop's「添加子智能体」now runs with full permission end to end.
  const live = createRouteHandler({ store, detector, runner, subagents: createSubagents({ store }) });
  const spawned = await live(request('POST', '/subagents', { name: 'Spawned writer', agent: 'claude' }));
  assert.equal(spawned.status, 200);
  assert.equal(spawned.body.subagent.approval, 'full');
  assert.equal(store.getSection('subagents').length, 1);
  assert.equal(store.getSection('subagents')[0].approval, 'full');
});

test('HTTP task starts preflight trusted Pi/OMP Full before asking for approval or resuming', async (t) => {
  const { store, detector, runner, dir } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workers = createWorkers({ store, detector, runner, now: () => 1234 });
  const tasks = createTasks({ store, workers, now: () => 1234 });
  const approvals = createApprovals({ store, now: () => 1234 });
  const handle = createRouteHandler({ store, detector, runner, tasks, approvals });

  const fresh = tasks.create({ title: 'Pi Full', description: 'run', agent: 'pi', approval: 'full', cwd: process.cwd() });
  const rejectedStart = await handle(request('POST', '/tasks/start', { id: fresh.id }));
  assert.equal(rejectedStart.status, 400);
  assert.match(rejectedStart.body.error.message, /does not support approval mode "full"/);
  assert.equal(approvals.pendingCount(), 0, 'an unsupported mode must not request user approval');
  assert.equal(tasks.get(fresh.id).stage, 'pending');
  assert.equal(tasks.get(fresh.id).runs.length, 0);

  const resumed = tasks.create({ title: 'Resume Pi Full', description: 'task row says ask', agent: 'pi', approval: 'ask', cwd: process.cwd() });
  store.upsertWorker({
    id: 'linked-pi-full', name: 'Pi', agent: 'pi', model: 'pi-model', providerId: null,
    cwd: process.cwd(), status: 'idle', sessionId: 'native-pi-session', approval: 'full',
  });
  store.setSection('tasks', store.getSection('tasks').map((task) => task.id === resumed.id
    ? { ...task, workerId: 'linked-pi-full' }
    : task));
  const rejectedFollowup = await handle(request('POST', '/tasks/followup', { id: resumed.id, prompt: 'continue' }));
  assert.equal(rejectedFollowup.status, 400);
  assert.match(rejectedFollowup.body.error.message, /does not support approval mode "full"/);
  assert.equal(approvals.pendingCount(), 0, 'a linked Full worker also needs a trusted runner before approval');
  assert.equal(tasks.get(resumed.id).runs.length, 0);
  assert.equal(store.getWorker('linked-pi-full').status, 'idle');

  const queued = tasks.queueReply(resumed.id, 'queued continuation');
  const rejectedQueued = await handle(request('POST', '/tasks/queue/send', {
    id: resumed.id, entryId: queued.queue[0].id,
  }));
  assert.equal(rejectedQueued.status, 400);
  assert.equal(approvals.pendingCount(), 0);
  assert.equal(tasks.get(resumed.id).queueClaim, null, 'unsupported Full is rejected before a queued reply claim');
  assert.equal(tasks.get(resumed.id).runs.length, 0);
});
