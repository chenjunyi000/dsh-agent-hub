import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import test from 'node:test';
import { createBoardTerminal } from '../src/board-terminal.js';
import { inspectBoardTerminalActivity } from '../src/board-terminal-activity.js';
import { createRouteHandler, ROUTE_PREFIX, serveHttp } from '../src/routes.js';

function fakePty() {
  const output = new PassThrough();
  const completion = Promise.withResolvers();
  const operations = [];
  return {
    operations,
    completion,
    handle: {
      pid: 10,
      output,
      done: completion.promise,
      async write(value) { operations.push(['input', value]); },
      async resize(cols, rows) { operations.push(['resize', cols, rows]); },
      async terminate() {
        operations.push(['terminate']);
        output.end();
        completion.resolve({ exitCode: null });
      },
    },
  };
}

async function fixture(t, spawn, platform = 'windows') {
  const parent = await mkdtemp(path.join(tmpdir(), 'dsh-task-terminal-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const checkout = path.join(parent, 'tree');
  await mkdir(checkout);
  const specs = [];
  const ptys = [];
  const service = {
    async terminalEnvironment() { return { platform, defaultShell: 'trusted-shell' }; },
    async resolveExecutable(name) { assert.equal(name, 'trusted-shell'); return 'resolved-host-shell'; },
    async spawnTerminal(spec) {
      specs.push(spec);
      const pty = fakePty();
      ptys.push(pty);
      return spawn ? spawn(pty, spec) : pty.handle;
    },
  };
  const boardTerminal = createBoardTerminal({ subprocess: () => service });
  t.after(() => boardTerminal.dispose());
  return { parent, checkout, specs, ptys, boardTerminal };
}

test('native CLI terminals launch trusted argv and retain output after the PTY exits', async t => {
  const { checkout, specs, ptys, boardTerminal } = await fixture(t);
  const scope = { sessionId: 'chat', cwd: checkout, nativeKey: 'resume-selection', notice: 'Native permission notice' };
  const size = { cols: 90, rows: 40 };
  const launch = { argv: ['resolved-cli', 'resume', 'thread-id'], env: { CODEX_HOME: 'isolated', OPENAI_API_KEY: undefined } };
  const { terminal, done } = await boardTerminal.startHarness(scope, size, () => scope, launch);
  const { signal, ...spec } = specs[0];
  assert.deepEqual(spec, { ...launch, cwd: await realpath(checkout), ...size, terminalType: 'xterm-256color', graceMs: 1500 });
  assert.equal(terminal.kind, 'harness');
  assert.equal(terminal.nativeKey, undefined);
  assert.equal(terminal.notice, scope.notice);
  assert.deepEqual(boardTerminal.list({ taskId: 'chat' }), []);
  assert.throws(() => boardTerminal.read({ sessionId: 'different' }, terminal.id, 0), { code: 'AGENT_HUB_NOT_FOUND' });
  await assert.rejects(boardTerminal.startHarness(scope, size, () => scope, launch), { code: 'AGENT_HUB_CONFLICT' });

  await boardTerminal.input(scope, terminal.id, 'input\r');
  await boardTerminal.resize(scope, terminal.id, { cols: 100, rows: 42 });
  const { handle, completion, operations } = ptys[0];
  const ended = once(handle.output, 'end');
  handle.output.end('original CLI output');
  await ended;
  assert.equal(boardTerminal.read(scope, terminal.id, 0).terminal.status, 'running');
  assert.deepEqual(operations, [['input', 'input\r'], ['resize', 100, 42]]);
  completion.resolve({ exitCode: 0 });
  await done;
  assert.deepEqual(operations.at(-1), ['terminate']);
  const output = boardTerminal.read(scope, terminal.id, 0);
  assert.equal(output.output, 'original CLI output');
  assert.equal(output.terminal.status, 'exited');
  assert.equal(output.terminal.notice, scope.notice);
  assert.equal(output.terminal.exitCode, 0);
  assert.equal(signal.aborted, false);
  assert.equal(await boardTerminal.close(scope, terminal.id), true);
});

test('a native CLI lease outlives transport failure and holds through confirmed termination', async t => {
  const attempted = Promise.withResolvers();
  const termination = Promise.withResolvers();
  const observed = await fixture(t, ({ handle }) => {
    const terminate = handle.terminate;
    handle.terminate = async () => {
      attempted.resolve();
      await termination.promise;
      await terminate();
    };
    return handle;
  });
  const { boardTerminal, checkout, ptys, specs } = observed;
  const scope = { sessionId: 'chat', cwd: checkout, nativeKey: 'first-selection' };
  let live = scope;
  const { terminal, done } = await boardTerminal.startHarness(scope, { cols: 90, rows: 40 }, () => live,
    { argv: ['resolved-cli'] });
  let finished = false;
  void done.then(() => { finished = true; });
  ptys[0].completion.reject(new Error('PTY transport lost'));
  await attempted.promise;
  assert.equal(boardTerminal.read(scope, terminal.id, 0).terminal.status, 'failed');
  live = { ...scope, nativeKey: 'second-selection' };
  assert.throws(() => boardTerminal.read(scope, terminal.id, 0), { code: 'AGENT_HUB_CONFLICT' });
  assert.equal(specs[0].signal.aborted, true);
  assert.equal(finished, false);
  termination.resolve();
  await done;
  await boardTerminal.close(scope, terminal.id);
  assert.deepEqual(boardTerminal.list(scope), []);
});

test('a native CLI allocation failure leaves the session eligible for a new launch', async t => {
  let fail = true;
  const { checkout, boardTerminal } = await fixture(t, ({ handle }) => {
    if (fail) throw new Error('PTY allocation failed');
    return handle;
  });
  const scope = { sessionId: 'chat', cwd: checkout, nativeKey: 'resume-selection' };
  const start = () => boardTerminal.startHarness(scope, { cols: 90, rows: 40 }, () => scope, { argv: ['resolved-cli'] });
  await assert.rejects(start(), { code: 'AGENT_HUB_INVALID' });
  assert.deepEqual(boardTerminal.list(scope), []);
  fail = false;
  const { terminal, done } = await start();
  await boardTerminal.close(scope, terminal.id);
  await done;
});

test('changing the native scope during allocation closes the unpublished terminal', async t => {
  const entered = Promise.withResolvers();
  const allocated = Promise.withResolvers();
  const { checkout, boardTerminal, ptys } = await fixture(t, async ({ handle }) => {
    entered.resolve();
    await allocated.promise;
    return handle;
  });
  const scope = { sessionId: 'chat', cwd: checkout, nativeKey: 'first-selection' };
  let live = scope;
  const start = boardTerminal.startHarness(scope, { cols: 90, rows: 40 }, () => live, { argv: ['resolved-cli'] });
  await entered.promise;
  live = { ...scope, nativeKey: 'second-selection' };
  allocated.resolve();
  await assert.rejects(start, { code: 'AGENT_HUB_CONFLICT' });
  assert.deepEqual(ptys[0].operations, [['terminate']]);
  assert.deepEqual(boardTerminal.list(scope), []);
});

test('terminal routes use the task worktree and serialize user input, resize and close', async t => {
  const { parent, checkout, specs, ptys, boardTerminal } = await fixture(t);
  const tasksById = new Map([
    ['a', { id: 'a', cwd: parent, worktreeId: 'tree' }],
    ['b', { id: 'b', cwd: parent }],
    ['unregistered', { id: 'unregistered', cwd: tmpdir() }],
  ]);
  const handle = createRouteHandler({
    store: {}, detector: {}, runner: {}, tasks: {
      get: id => tasksById.get(id),
      update: (id, patch) => Object.assign(tasksById.get(id), patch),
    },
    workspaceRoots: () => [parent],
    worktrees: { get: id => id === 'tree' ? { repo: parent, path: checkout, status: 'active' } : null },
    boardTerminal,
  });
  const route = (method, suffix, data) => handle({
    pathname: '/tasks/terminals' + suffix, method, query: method === 'GET' ? new URLSearchParams(data) : undefined, body: data,
  });
  assert.equal((await route('POST', '', { taskId: 'unregistered', cols: 80, rows: 24 })).status, 404);
  assert.equal((await route('POST', '', { taskId: 'a', cols: 0, rows: 24 })).status, 400);
  assert.deepEqual(specs, []);
  const initial = await route('POST', '', { taskId: 'a', cols: 80, rows: 24, argv: ['client-controlled'] });
  assert.equal(initial.status, 200);
  const terminal = initial.body.terminal;
  const terminalId = terminal.id;
  const { signal, ...spec } = specs[0];
  assert.deepEqual(spec, {
    argv: ['resolved-host-shell'], cwd: await realpath(checkout), cols: 80, rows: 24, terminalType: 'xterm-256color', graceMs: 1500,
  });
  assert.equal(terminal.cwd, checkout);
  assert.deepEqual((await route('GET', '', { taskId: 'a' })).body.terminals, [{ ...terminal, replayUntil: 0 }]);
  assert.deepEqual((await route('GET', '', { taskId: 'b' })).body.terminals, []);
  assert.equal((await route('GET', '/output', { taskId: 'b', terminalId, after: 0 })).status, 404);
  assert.equal((await route('GET', '/activity', { taskId: 'b', terminalId })).status, 404);
  assert.equal((await route('POST', '/input', { taskId: 'b', terminalId, data: 'blocked' })).status, 404);
  assert.equal((await route('GET', '/output', { taskId: 'a', terminalId, after: '1e4' })).status, 400);
  assert.equal((await route('POST', '/input', { taskId: 'a', terminalId, data: 'x'.repeat(8193) })).status, 400);
  assert.equal((await route('DELETE', '', { taskId: 'b', terminalId })).body.closed, false);
  const { handle: pty, operations } = ptys[0];
  const activity = () => route('GET', '/activity', { taskId: 'a', terminalId });
  assert.deepEqual((await activity()).body, { ok: true, activity: { running: false, uncertain: true, processNames: [] } });
  pty.inspectActivity = async () => ({ state: 'busy' });
  assert.deepEqual((await activity()).body, { ok: true, activity: { running: true, uncertain: false, processNames: [] } });
  const bytes = Buffer.from('中😀');
  pty.output.write(bytes.subarray(0, 2));
  pty.output.write(bytes.subarray(2));
  const first = await route('GET', '/output', { taskId: 'a', terminalId, after: 0 });
  assert.deepEqual(first.body, { ok: true, output: '中😀', cursor: 3, reset: false, more: false, terminal });
  assert.deepEqual((await route('GET', '', { taskId: 'a' })).body.terminals, [{ ...terminal, replayUntil: 3 }]);
  const sent = await Promise.all([
    route('POST', '/input', { taskId: 'a', terminalId, data: 'hello\r' }),
    route('POST', '/resize', { taskId: 'a', terminalId, cols: 100, rows: 32 }),
    route('POST', '/input', { taskId: 'a', terminalId, data: '\x03' }),
  ]);
  assert.ok(sent.every(reply => reply.status === 200));
  assert.deepEqual(operations, [['input', 'hello\r'], ['resize', 100, 32], ['input', '\x03']]);
  const inspecting = Promise.withResolvers();
  const observed = Promise.withResolvers();
  let checks = 0;
  pty.inspectActivity = () => {
    checks += 1;
    inspecting.resolve();
    return observed.promise;
  };
  const stale = activity();
  await inspecting.promise;
  const concurrent = activity();
  await handle({ pathname: '/tasks', method: 'PUT', body: { id: 'a', worktreeId: null } });
  observed.resolve({ state: 'idle' });
  assert.ok((await Promise.all([stale, concurrent])).every(result => [404, 409].includes(result.status)));
  assert.equal(checks, 1, 'concurrent reads share the same in-flight inspection');
  assert.equal(signal.aborted, true);
  assert.deepEqual((await route('GET', '', { taskId: 'a' })).body.terminals, []);
  await boardTerminal.dispose();
  assert.deepEqual(operations.at(-1), ['terminate']);
});

test('project terminals isolate registered projects, managed worktrees and task terminals', async t => {
  const { parent, checkout, specs, ptys, boardTerminal } = await fixture(t);
  const otherProject = path.join(parent, 'other-project');
  await mkdir(otherProject);
  const projects = new Set([parent, otherProject]);
  const tree = { repo: parent, path: checkout, status: 'active' };
  const handle = createRouteHandler({
    store: {}, detector: {}, runner: {}, boardTerminal,
    tasks: { get: id => id === 'task' ? { id, cwd: parent, worktreeId: 'tree' } : null },
    workspaceRoots: () => [...projects],
    worktrees: { get: id => id === 'tree' ? tree : null },
  });
  const route = (method, suffix, data, area = 'projects') => handle({
    pathname: `/${area}/terminals${suffix}`, method,
    query: method === 'GET' ? new URLSearchParams(data) : undefined, body: data,
  });
  const size = { cols: 80, rows: 24 };
  const project = { projectPath: parent };
  const managed = { ...project, worktreeId: 'tree' };
  const task = { taskId: 'task' };
  assert.equal(boardTerminal.openCount(), 0);
  assert.equal((await route('POST', '', { projectPath: '.', ...size })).status, 400);
  assert.equal((await route('POST', '', { projectPath: checkout, ...size })).status, 404);
  assert.equal((await route('POST', '', { projectPath: otherProject, worktreeId: 'tree', ...size })).status, 404);
  assert.equal((await route('POST', '', { ...project, worktreeId: {}, ...size })).status, 400);
  assert.deepEqual(specs, []);

  const rootResult = await route('POST', '', { ...project, ...size, cwd: otherProject, argv: ['client-controlled'] });
  const managedResult = await route('POST', '', { ...managed, ...size });
  const taskResult = await route('POST', '', { ...task, ...size }, 'tasks');
  assert.equal(rootResult.status, 200);
  assert.equal(managedResult.status, 200);
  assert.equal(taskResult.status, 200);
  assert.equal(boardTerminal.openCount(), 3);
  const rootTerminal = rootResult.body.terminal;
  const worktreeTerminal = managedResult.body.terminal;
  const taskTerminal = taskResult.body.terminal;
  const terminalId = worktreeTerminal.id;
  assert.deepEqual(specs.map(spec => spec.cwd), [await realpath(parent), await realpath(checkout), await realpath(checkout)]);
  assert.deepEqual(specs[0].argv, ['resolved-host-shell']);
  assert.deepEqual((await route('GET', '', { projectPath: parent + path.sep })).body.terminals, [{ ...rootTerminal, replayUntil: 0 }]);
  assert.deepEqual((await route('GET', '', managed)).body.terminals, [{ ...worktreeTerminal, replayUntil: 0 }]);
  assert.deepEqual((await route('GET', '', task, 'tasks')).body.terminals, [{ ...taskTerminal, replayUntil: 0 }]);
  assert.deepEqual((await route('GET', '', { projectPath: otherProject })).body.terminals, []);
  assert.equal((await route('GET', '/output', { ...project, terminalId })).status, 404);
  assert.equal((await route('GET', '/activity', { ...project, terminalId })).status, 404);
  assert.equal((await route('POST', '/activity', { ...managed, terminalId })).status, 405);
  ptys[1].handle.inspectActivity = async () => ({ state: 'idle' });
  assert.deepEqual((await route('GET', '/activity', { ...managed, terminalId })).body.activity,
    { running: false, uncertain: false, processNames: [] });
  assert.equal((await route('GET', '/output', { ...task, terminalId }, 'tasks')).status, 404);
  assert.equal((await route('GET', '/output', { ...managed, terminalId: taskTerminal.id })).status, 404);
  assert.equal((await route('POST', '/input', { ...project, terminalId, data: 'blocked' })).status, 404);
  assert.equal((await route('POST', '/resize', { ...project, terminalId, ...size })).status, 404);
  assert.equal((await route('DELETE', '', { ...project, terminalId })).body.closed, false);
  assert.equal((await route('POST', '/input', { ...managed, terminalId, data: 'allowed' })).status, 200);
  ptys[1].handle.output.write('project output');
  assert.equal((await route('GET', '/output', { ...managed, terminalId })).body.output, 'project output');
  assert.deepEqual(ptys[1].operations, [['input', 'allowed']]);

  tree.status = 'deleted';
  assert.equal(boardTerminal.openCount(), 1);
  assert.equal((await route('GET', '', managed)).status, 404);
  assert.equal(specs[1].signal.aborted, true);
  assert.equal(specs[0].signal.aborted, false);
  projects.delete(parent);
  assert.equal((await route('GET', '', project)).status, 404);
  assert.equal(specs[0].signal.aborted, true);
  await boardTerminal.dispose();
  assert.equal(boardTerminal.openCount(), 0);
  assert.deepEqual(ptys[1].operations, [['input', 'allowed'], ['terminate']]);
  assert.deepEqual(ptys[0].operations, [['terminate']]);
});

test('run tabs inspect and launch the bound script, coalesce launches, and replace the exited tab', async t => {
  const entered = Promise.withResolvers();
  const released = Promise.withResolvers();
  t.after(() => released.resolve());
  let runSpawns = 0;
  const { parent, checkout, specs, ptys, boardTerminal } = await fixture(t, async (pty, spec) => {
    if (spec.argv.at(-1) === './pandacode-run.sh' && ++runSpawns === 1) {
      entered.resolve();
      await released.promise;
    }
    return pty.handle;
  }, 'linux');
  const previews = [];
  let preview = async () => 'http://127.0.0.1:4173/run.html';
  const handle = createRouteHandler({
    store: {}, detector: {}, runner: {}, boardTerminal,
    boardRunPreview: { prepare(cwd, script, isCurrent) {
      previews.push({ cwd, script });
      return preview(isCurrent);
    } },
    tasks: { get: id => id === 'task' ? { id, cwd: parent, worktreeId: 'tree' } : null },
    workspaceRoots: () => [parent],
    worktrees: { get: id => id === 'tree' ? { repo: parent, path: checkout, status: 'active' } : null },
  });
  const route = (method, suffix, data, area = 'tasks') => handle({
    pathname: `/${area}/terminals${suffix}`, method,
    query: method === 'GET' ? new URLSearchParams(data) : undefined, body: data,
  });
  const task = { taskId: 'task' };
  const project = { projectPath: parent };
  const size = { cols: 80, rows: 24 };
  const run = () => route('POST', '', { ...task, ...size, kind: 'run', argv: ['ignored'], cwd: parent });
  assert.deepEqual((await route('GET', '/run-script', task)).body, { ok: true, script: null });
  assert.equal((await run()).status, 400);
  assert.equal((await route('POST', '', { ...task, ...size, kind: 'exec' })).status, 400);
  await writeFile(path.join(checkout, 'pandacode-run.sh'), '# pandacode-preview: site/index.html\nprintf hello\n');
  assert.deepEqual((await route('GET', '/run-script', task)).body, {
    ok: true, script: { path: 'pandacode-run.sh', previewPath: 'site/index.html' },
  });
  assert.deepEqual((await route('GET', '/run-script', project, 'projects')).body, { ok: true, script: null });
  assert.equal((await route('POST', '/run-script', task)).status, 405);

  const launching = run();
  await entered.promise;
  const coalesced = run();
  released.resolve();
  const first = (await launching).body.terminal;
  assert.deepEqual(first, { id: first.id, title: '运行', cwd: checkout, status: 'running', exitCode: null, kind: 'run' });
  assert.deepEqual((await coalesced).body.terminal, { ...first, replayUntil: 0 });
  assert.equal(specs.length, 1);
  assert.equal(specs[0].cwd, await realpath(checkout));
  assert.deepEqual(specs[0].argv, ['/bin/sh', './pandacode-run.sh']);
  const terminalId = first.id;
  assert.deepEqual((await route('GET', '/activity', { ...task, terminalId })).body.activity,
    { running: true, uncertain: false, processNames: ['pandacode-run.sh'] });
  assert.equal((await route('GET', '/output', { ...project, terminalId }, 'projects')).status, 404);
  assert.equal((await route('GET', '/run-preview', { ...project, terminalId }, 'projects')).status, 404);
  assert.equal((await route('GET', '/run-preview', task)).status, 400);
  assert.deepEqual(previews, []);
  ptys[0].handle.output.write('first run');
  assert.deepEqual((await run()).body.terminal, { ...first, replayUntil: 9 });

  const ended = once(ptys[0].handle.output, 'end');
  ptys[0].handle.output.end();
  ptys[0].completion.resolve({ exitCode: 0 });
  await ended;
  assert.equal((await route('GET', '', task)).body.terminals[0].status, 'exited');
  assert.deepEqual((await route('GET', '/run-preview', { ...task, terminalId })).body, { ok: true, url: 'http://127.0.0.1:4173/run.html' });
  assert.deepEqual(previews, [{ cwd: checkout, script: { path: 'pandacode-run.sh', previewPath: 'site/index.html' } }]);
  const [replacement, sameReplacement] = (await Promise.all([run(), run()])).map(reply => reply.body.terminal);
  assert.notEqual(replacement.id, terminalId);
  assert.equal(sameReplacement.id, replacement.id);
  assert.deepEqual(ptys[0].operations, [['terminate']]);
  assert.equal((await route('GET', '/output', { ...task, terminalId })).status, 404);
  assert.equal(specs.length, 2);

  await writeFile(path.join(parent, 'pandacode-run.sh'), 'printf root\n');
  const other = (await route('POST', '', { ...project, ...size, kind: 'run' }, 'projects')).body.terminal;
  assert.notEqual(other.id, replacement.id);
  assert.equal(other.cwd, parent);
  assert.equal(specs[2].cwd, await realpath(parent));
  assert.deepEqual((await route('GET', '', task)).body.terminals.map(item => item.id), [replacement.id]);

  const wasPrepared = Promise.withResolvers();
  const finishPreview = Promise.withResolvers();
  preview = async isCurrent => {
    wasPrepared.resolve(isCurrent);
    return finishPreview.promise;
  };
  const pendingPreview = route('GET', '/run-preview', { ...task, terminalId: replacement.id });
  const isCurrent = await wasPrepared.promise;
  assert.equal(isCurrent(), true);
  assert.equal((await route('DELETE', '', { ...task, terminalId: replacement.id })).body.closed, true);
  assert.equal(isCurrent(), false);
  finishPreview.resolve('http://127.0.0.1:4173/run.html');
  assert.equal((await pendingPreview).status, 409);
});

test('local terminal activity reports descendants and a replaced shell for the verified process only', async () => {
  const rootIdentity = { pid: 10, started: '1:2' };
  let rootAlive = true;
  const handle = {
    ...rootIdentity,
    platform: 'win32', running: true, rootIdentity,
    inspector: { isAlive: identity => identity === rootIdentity && rootAlive },
    inspectActivity: async () => ({ state: 'unknown' }),
  };
  const processRow = (pid, parent, name, exited = false) => ({ pid, parent, name, exited });
  const root = processRow(handle.pid, 2, 'cmd.exe');
  const rows = [root, processRow(11, 10, 'ConHost.exe'), processRow(15, 10, 'closed.exe', true),
    processRow(25, 2, 'unrelated.exe')];
  const inspect = () => inspectBoardTerminalActivity(handle, ['C:\\Windows\\System32\\CMD.EXE', 'actual-shell.exe'], {
    platform: 'win32', readSnapshot: async () => rows,
  });
  assert.deepEqual(await inspect(), { running: false, uncertain: false, processNames: [] });
  root.name = 'actual-shell.exe';
  assert.deepEqual(await inspect(), { running: false, uncertain: false, processNames: [] });
  rows.push(processRow(12, 11, 'C:\\Program Files\\job\t runner.exe'), processRow(13, 12, 'ping.exe'));
  assert.deepEqual(await inspect(), {
    running: true, uncertain: false, processNames: ['job runner.exe', 'ping.exe'],
  });
  root.name = 'replacement.exe';
  assert.deepEqual((await inspect()).processNames, ['job runner.exe', 'ping.exe', 'replacement.exe']);
  rows.push(rows.at(-1));
  assert.deepEqual(await inspect(), { running: false, uncertain: true, processNames: [] });
  rows.pop();
  rootAlive = false;
  assert.deepEqual(await inspect(), { running: false, uncertain: true, processNames: [] });
  rootAlive = true;
  rows.length = 0;
  assert.deepEqual(await inspect(), { running: false, uncertain: true, processNames: [] });
});

test('Windows terminal activity validates the late ConPTY PID even if the provider captured zero', async () => {
  const identity = { pid: 10, started: '1:2' };
  const handle = {
    pid: 0, platform: 'win32', running: true, terminal: { pid: 0 },
    inspector: {
      snapshot: () => ({ tree: pid => pid === identity.pid ? [identity] : [] }),
      isAlive: checked => checked === identity,
    },
  };
  const rows = [{ pid: 10, parent: 1, name: 'cmd.exe', exited: false }];
  let snapshotReads = 0;
  const inspect = (readSnapshot = async () => {
    snapshotReads += 1;
    return rows;
  }) => inspectBoardTerminalActivity(handle, ['cmd.exe'], { platform: 'win32', readSnapshot });
  assert.deepEqual(await inspect(), { running: false, uncertain: true, processNames: [] });
  assert.equal(snapshotReads, 0);
  handle.terminal.pid = 10;
  assert.deepEqual(await inspect(), { running: false, uncertain: false, processNames: [] });
  rows.push({ pid: 11, parent: 10, name: 'powershell.exe', exited: false });
  assert.deepEqual(await inspect(), { running: true, uncertain: false, processNames: ['powershell.exe'] });
  assert.deepEqual(await inspect(async () => {
    handle.terminal.pid = 20;
    return rows;
  }), { running: false, uncertain: true, processNames: [] });
});

test('terminal replay retains valid UTF-8 under rollover and drains trailing chunks after exit', async t => {
  const { checkout, boardTerminal, ptys } = await fixture(t);
  const scope = { taskId: 'task', cwd: checkout, worktreeId: 'worktree' };
  const { id } = await boardTerminal.start(scope, { cols: 80, rows: 24 }, () => scope);
  const { handle, completion } = ptys[0];
  const contents = '😀é'.repeat(50000);
  handle.output.write(Buffer.from(contents));
  completion.resolve({ exitCode: 7 });
  await Promise.resolve();
  assert.equal(boardTerminal.read('task', id, 0).terminal.status, 'running', 'exit waits for final PTY bytes');
  handle.output.end('\r\nfinal');
  await new Promise(resolve => setImmediate(resolve));
  let actual = '';
  let cursor = 0;
  let chunks = 0;
  let data;
  do {
    data = boardTerminal.read('task', id, cursor);
    chunks += 1;
    assert.equal(data.reset, chunks === 1);
    assert.equal(data.terminal.status, 'exited');
    assert.equal(data.terminal.exitCode, 7);
    assert.equal(data.output.includes('�'), false);
    actual += data.output;
    cursor = data.cursor;
  } while (data.more);
  assert.ok(chunks > 1);
  assert.ok(Buffer.byteLength(actual) <= 256 * 1024);
  assert.ok(actual.endsWith('\r\nfinal'));
  assert.equal(cursor, contents.length + '\r\nfinal'.length);
  assert.equal(boardTerminal.read('task', id, cursor).output, '');
  assert.throws(() => boardTerminal.input('task', id, ''), /输入过长或为空/);
  await assert.rejects(boardTerminal.input('task', id, 'text'), /终端已关闭/);
  assert.equal(await boardTerminal.close('task', id), true);
  assert.equal(await boardTerminal.close('task', id), false);
});

test('disposing during allocation aborts and terminates a late PTY handle', async t => {
  const started = Promise.withResolvers();
  const late = Promise.withResolvers();
  const { checkout, boardTerminal, ptys, specs } = await fixture(t, (pty, spec) => {
    started.resolve(spec.signal);
    return late.promise.then(() => pty.handle);
  });
  const scope = { taskId: 'task', cwd: checkout, worktreeId: null };
  const pending = boardTerminal.start(scope, { cols: 80, rows: 24 }, () => scope);
  const observed = assert.rejects(pending, /任务工作树已变更/);
  const signal = await started.promise;
  const disposal = boardTerminal.dispose();
  assert.equal(signal.aborted, true);
  late.resolve();
  await Promise.all([observed, disposal]);
  assert.deepEqual(ptys[0].operations, [['terminate']]);
  await assert.rejects(boardTerminal.start(scope, { cols: 80, rows: 24 }, () => scope), /工作区不可用/);
  assert.equal(specs.length, 1);
});

test('HTTP terminal routes refuse opaque or cross-site browser sessions and simple-form writes', async () => {
  const invoke = async (method, headers, suffix = '/tasks/terminals') => {
    const req = Readable.from(method === 'GET' ? [] : [Buffer.from('{}')]);
    Object.assign(req, { method, url: ROUTE_PREFIX + suffix, headers: { host: '127.0.0.1:1111', ...headers } });
    let status;
    await serveHttp(req, { writeHead(code) { status = code; }, end() {} }, async () => ({ status: 200, body: { ok: true } }));
    return status;
  };
  assert.equal(await invoke('GET', { origin: 'null' }), 403);
  assert.equal(await invoke('GET', { origin: 'null' }, '//tasks/terminals///'), 403);
  assert.equal(await invoke('GET', { origin: 'null' }, '//projects/terminals/output///'), 403);
  assert.equal(await invoke('GET', { origin: 'https://other.test' }), 403);
  assert.equal(await invoke('GET', { 'sec-fetch-site': 'same-site' }), 403);
  assert.equal(await invoke('POST', { 'content-type': 'text/plain' }), 415);
  assert.equal(await invoke('POST', { 'content-type': 'text/plain' }, '/projects/terminals/input'), 415);
  assert.equal(await invoke('POST', { 'content-type': 'application/json', origin: 'http://127.0.0.1:1111', 'sec-fetch-site': 'same-origin' }), 200);
});
