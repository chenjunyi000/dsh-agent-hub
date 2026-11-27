import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import test from 'node:test';
import { createBoardTerminal } from '../src/board-terminal.js';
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

async function fixture(t, spawn) {
  const parent = await mkdtemp(path.join(tmpdir(), 'dsh-task-terminal-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const checkout = path.join(parent, 'tree');
  await mkdir(checkout);
  const specs = [];
  const ptys = [];
  const service = {
    async terminalEnvironment() { return { platform: 'windows', defaultShell: 'trusted-shell' }; },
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
  assert.equal((await route('POST', '/input', { taskId: 'b', terminalId, data: 'blocked' })).status, 404);
  assert.equal((await route('GET', '/output', { taskId: 'a', terminalId, after: '1e4' })).status, 400);
  assert.equal((await route('POST', '/input', { taskId: 'a', terminalId, data: 'x'.repeat(8193) })).status, 400);
  assert.equal((await route('DELETE', '', { taskId: 'b', terminalId })).body.closed, false);
  const { handle: pty, operations } = ptys[0];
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
  await handle({ pathname: '/tasks', method: 'PUT', body: { id: 'a', worktreeId: null } });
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
  assert.equal((await route('GET', '', managed)).status, 404);
  assert.equal(specs[1].signal.aborted, true);
  assert.equal(specs[0].signal.aborted, false);
  projects.delete(parent);
  assert.equal((await route('GET', '', project)).status, 404);
  assert.equal(specs[0].signal.aborted, true);
  await boardTerminal.dispose();
  assert.deepEqual(ptys[1].operations, [['input', 'allowed'], ['terminate']]);
  assert.deepEqual(ptys[0].operations, [['terminate']]);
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
