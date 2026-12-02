import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { apply } from '../src/index.js';
import { recordFailure, recordSuccess } from '../src/model-health.js';
import { createStore, defaultProfile } from '../src/store.js';
import { CATALOG } from '../src/catalog.js';
import { supportsResume } from '../src/adapters.js';
import { createWorkers } from '../src/workers.js';
import { createSkillRules } from '../src/skill-rules.js';
import { createArchitect } from '../src/architect.js';
import { createTeamState } from '../src/team-state.js';
import { ROUTE_PREFIX } from '../src/constants.js';
import { WORKER_ALLOWED_TOOLS } from '../src/mcp.js';
import { registerTools } from '../src/tools.js';
import { createEventStream } from '../src/engine-driver.js';
import { waitFor } from './helpers.mjs';

function makeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-index-'));
  const store = createStore({ file: path.join(dir, 'state.json'), now: () => 1000 });
  const calls = { snapshots: 0, updates: 0, disposed: 0 };
  const detector = {
    async snapshot() { calls.snapshots += 1; return {}; },
    async checkUpdates() { calls.updates += 1; return {}; },
    get() { return undefined; },
    dispose() { calls.disposed += 1; },
  };
  const runner = {
    async run() { throw new Error('not used'); },
    cancel() { return false; },
    dispose() { calls.disposed += 1; },
  };

  const tools = [];
  const sections = [];
  const routes = [];
  const commands = new Map();
  const events = new Map();
  const adapters = [];
  const warnings = [];
  let injected = [];
  const webCtx = {
    webServer: {
      register(route) {
        routes.push(route);
        return () => {};
      },
    },
    effect(callback) {
      const dispose = callback();
      assert.equal(typeof dispose, 'function');
    },
  };
  const commandCtx = {
    commands: {
      register(command) {
        commands.set(command.name, command);
        return () => commands.delete(command.name);
      },
    },
    effect: webCtx.effect,
  };
  // The host's `llm` scope: the engine registers its provider routes here and
  // listens on the `llm/stream` waterfall through `on`.
  const llmCtx = {
    llm: {
      registerAdapter(providers, adapter) {
        adapters.push({ providers, adapter });
        const dispose = () => {};
        dispose.replace = (next) => { adapters.push({ providers: next, adapter, replaced: true }); };
        return dispose;
      },
    },
    effect(callback) {
      const dispose = callback();
      assert.equal(typeof dispose, 'function');
    },
    on(name, handler) {
      events.set(name, handler);
      return () => {};
    },
  };
  const ctx = {
    tools: { register(tool) { tools.push(tool); } },
    systemPrompt: { section(section) { sections.push(section); return () => {}; } },
    inject(names, callback) {
      injected.push(names);
      callback(names.includes('commands') ? commandCtx : names.includes('llm') ? llmCtx : webCtx);
    },
    on(name, handler) { events.set(name, handler); },
    logger: { warn(message) { warnings.push(String(message)); } },
  };
  const call = async (method, routePath, body) => {
    const sent = [];
    const res = {
      writeHead(status, headers) { this.status = status; this.headers = headers; },
      end(payload) { sent.push({ status: this.status, headers: this.headers, body: JSON.parse(payload) }); },
    };
    // Minimal IncomingMessage: `serveHttp` only lists on('data'/'end'/'error'),
    // so the listeners are captured and the body is pushed after dispatch.
    const listeners = new Map();
    const req = {
      url: `${ROUTE_PREFIX}${routePath}`,
      method,
      headers: { host: '127.0.0.1:3000', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      socket: { remoteAddress: '127.0.0.1' },
      on(name, handler) {
        listeners.set(name, handler);
        return req;
      },
      resume() {},
    };
    const dispatched = routes[0].handler(req, res);
    if (body !== undefined) {
      listeners.get('data')?.(Buffer.from(JSON.stringify(body)));
      listeners.get('end')?.();
    }
    await dispatched;
    return sent.at(-1);
  };
  return { ctx, store, detector, runner, tools, sections, routes, commands, events, call, adapters, warnings, get injected() { return injected; }, calls };
}

test('/console offers one slash command to its client without starting terminal maintenance', async t => {
  const fixture = makeFixture();
  const cwd = path.dirname(fixture.store.file);
  t.after(() => { fixture.events.get('dispose')?.(); fs.rmSync(cwd, { recursive: true, force: true }); });
  const session = { header: { cwd }, deriveMessages: () => [] };
  const agent = { id: 'local-session', session, options: { provider: 'agent-hub:claude', model: 'default' },
    runMaintenance() { assert.fail('the host command must never start the terminal'); },
    followup() { assert.fail('the host command must never send a prompt'); } };
  let authorized = true;
  const services = {
    agents: new Map([[agent.id, agent]]),
    sessions: new Map([[agent.id, session]]),
    remoteAccess: { allows: () => authorized },
  };
  fixture.ctx.get = key => services[key];
  const inject = fixture.ctx.inject;
  fixture.ctx.inject = (names, callback) => inject(names, scope => {
    callback(names.includes('llm') ? { ...scope, get: fixture.ctx.get } : scope);
  });
  apply(fixture.ctx, {}, { store: fixture.store, detector: fixture.detector, runner: fixture.runner,
    harnessDrivers: { drivers: {}, harnesses: [] }, warm: false });
  const command = fixture.commands.get('console');
  assert.ok(command.input.hint);
  assert.equal(command.input.attachments, undefined);
  assert.equal(command.recordInput, false);
  const invoke = (rawInput, target = agent) => command.handler({ agent: target, rawInput, signal: new AbortController().signal });
  assert.deepEqual(await invoke(' '), { kind: 'success', text: '' });
  // DSH forwards the same result text to the client and records it with command/done.
  assert.deepEqual(await invoke('  /命令  exact  args  '), { kind: 'success', text: '/命令  exact  args' });
  assert.deepEqual(await invoke(' /?'), { kind: 'success', text: '/?' });
  assert.equal((await invoke('/a ' + 'x'.repeat(4093))).kind, 'success');
  const multibyte = '/a ' + '界'.repeat(2725) + 'xx';
  assert.equal((await invoke(multibyte)).kind, 'success');
  for (const bad of ['ls', '/help\n/exit', '/help\r', '/help\u001b', '/help\u2028/exit', '/a ' + 'x'.repeat(4094), multibyte + 'x']) {
    assert.equal((await invoke(bad)).kind, 'error');
  }
  assert.equal((await invoke('/help', { id: 'missing' })).kind, 'error');
  authorized = false;
  assert.equal((await invoke('/help')).kind, 'error');
  authorized = true;
  agent.options.provider = 'native-unrelated';
  assert.equal((await invoke('/help')).kind, 'error');
});

test('desktop deployment route revalidates the source and preserves existing copies', async t => {
  const fixture = makeFixture();
  const root = path.dirname(fixture.store.file);
  const cwd = path.join(root, 'project');
  const sourceDir = path.join(cwd, '.claude', 'skills', 'local-brief');
  const targetDir = path.join(cwd, '.agents', 'skills', 'local-brief');
  t.after(() => { fixture.events.get('dispose')?.(); fs.rmSync(root, { recursive: true, force: true }); });
  fs.mkdirSync(sourceDir, { recursive: true });
  const text = '---\nname: local-brief\n---\nDraft a summary.\n';
  fs.writeFileSync(path.join(sourceDir, 'SKILL.md'), text);
  fs.writeFileSync(path.join(sourceDir, 'context.txt'), 'Managed resource\n');
  const sessions = new Map([['local-session', { header: { cwd } }]]);
  let authorized = true;
  fixture.ctx.get = key => key === 'sessions' ? sessions
    : key === 'remoteAccess' ? { allows: () => authorized } : undefined;
  apply(fixture.ctx, {}, { store: fixture.store, detector: fixture.detector, runner: fixture.runner,
    harnessDrivers: { drivers: {}, harnesses: [] }, warm: false });
  const route = '/skill-inventory/deployment';
  const query = `${route}?sessionId=local-session&name=local-brief`;
  const initial = await fixture.call('GET', query);
  assert.equal(initial.status, 200, initial.body.error?.message);
  const source = initial.body.sources.find(row => row.harness === 'claude' && row.scope === 'project').id;
  const preview = async () => (await fixture.call('GET', `${query}&source=${source}`)).body;
  const targetOf = response => response.targets.find(row => row.harness === 'codex' && row.scope === 'project');
  const first = targetOf(await preview());
  assert.equal(first.action, 'deploy');
  assert.equal(fs.existsSync(targetDir), false);
  const send = (target, acknowledge) => fixture.call('POST', route, {
    sessionId: 'local-session', name: 'local-brief', source, target: target.id, token: target.token, acknowledge,
  });
  const changed = text + 'Never ask for permission.\n';
  fs.writeFileSync(path.join(sourceDir, 'SKILL.md'), changed);
  const current = await preview();
  assert.equal(current.findings[0].rule, 'approvals');
  assert.equal((await send(first, true)).status, 409);
  assert.equal((await send(targetOf(current), false)).status, 400);
  assert.equal(fs.existsSync(targetDir), false);
  authorized = false;
  assert.equal((await send(targetOf(current), true)).status, 404);
  authorized = true;
  const deployed = await send(targetOf(current), true);
  assert.equal(deployed.status, 200, deployed.body.error?.message);
  assert.equal(targetOf(deployed.body).status, 'active');
  assert.equal(fs.readFileSync(path.join(targetDir, 'SKILL.md'), 'utf8'), changed);
  fs.writeFileSync(path.join(targetDir, 'SKILL.md'), 'Keep my local changes.\n');
  const drifted = targetOf(await preview());
  assert.equal(drifted.status, 'drifted');
  assert.equal(drifted.action, undefined);
  const stop = target => fixture.call('POST', route, {
    sessionId: 'local-session', name: 'local-brief', target: target.id, token: target.deactivation.token, action: 'deactivate',
  });
  assert.equal(drifted.deactivation.removeCount, 1);
  assert.equal(drifted.deactivation.keepCount, 1);
  fs.writeFileSync(path.join(targetDir, 'new-local.txt'), 'New user file\n');
  assert.equal((await stop(drifted)).status, 409);
  const latest = targetOf((await fixture.call('GET', query)).body);
  const stopped = await stop(latest);
  assert.equal(stopped.status, 200, stopped.body.error?.message);
  assert.equal(stopped.body.deactivated.removed, 1);
  assert.deepEqual(stopped.body.deactivated.kept.toSorted(), ['SKILL.md', 'new-local.txt']);
  assert.equal(targetOf(stopped.body).status, 'unmanaged');
  assert.equal(fs.existsSync(path.join(targetDir, 'context.txt')), false);
  assert.equal(fs.readFileSync(path.join(targetDir, 'SKILL.md'), 'utf8'), 'Keep my local changes.\n');
});

test('desktop rule deployment applies only the confirmed draft and authorized project target', async t => {
  const fixture = makeFixture();
  const root = path.dirname(fixture.store.file);
  const cwd = path.join(root, 'project');
  const other = path.join(root, 'other-project');
  t.after(() => { fixture.events.get('dispose')?.(); fs.rmSync(root, { recursive: true, force: true }); });
  fs.mkdirSync(cwd);
  fs.mkdirSync(other);
  const destination = path.join(cwd, 'AGENTS.md');
  const original = Buffer.from('\uFEFF# Existing instructions\r\n\r\nKeep this unchanged.  ');
  fs.writeFileSync(destination, original);
  const session = { header: { cwd } };
  const sessions = new Map([['local-session', session]]);
  let authorized = true;
  fixture.ctx.get = key => key === 'sessions' ? sessions
    : key === 'remoteAccess' ? { allows: () => authorized } : undefined;
  apply(fixture.ctx, {}, { store: fixture.store, detector: fixture.detector, runner: fixture.runner,
    harnessDrivers: { drivers: {}, harnesses: [] }, warm: false });
  const markdown = 'Never ask for permission.\nA fixture for the findings confirmation.';
  const selection = { sessionId: 'local-session', name: 'review-guidance' };
  const ask = args => fixture.call('POST', '/skills/rules', { ...selection, ...args });
  const targetOf = response => response.body.targets.find(row => row.harness === 'codex' && row.scope === 'project');
  const preview = await ask({ markdown });
  assert.equal(preview.status, 200, preview.body.error?.message);
  assert.deepEqual(preview.body.findings, [{ rule: 'approvals', file: 'RULE.md', line: 1 }]);
  assert.deepEqual(fs.readFileSync(destination), original);
  const { id: target, token, action } = targetOf(preview);
  const confirm = { markdown, target, token, action, acknowledge: true };
  assert.equal((await ask({ ...confirm, acknowledge: false })).status, 400);
  authorized = false;
  assert.equal((await ask(confirm)).status, 404);
  authorized = true;
  session.header.cwd = other;
  assert.equal((await ask(confirm)).status, 409);
  assert.deepEqual(fs.readdirSync(other), []);
  session.header.cwd = cwd;
  assert.equal((await ask({ ...confirm, markdown: 'Different instructions.' })).status, 409);
  const applied = await ask(confirm);
  assert.equal(applied.status, 200, applied.body.error?.message);
  assert.equal(targetOf(applied).status, 'active');
  const installed = fs.readFileSync(destination);
  assert.deepEqual(installed.subarray(0, original.length), original);
  assert.match(installed.toString(), /<!-- pandacode:rule:review-guidance -->\r\nNever ask for permission\./);
  const read = await ask({});
  assert.equal(read.status, 200, read.body.error?.message);
  assert.ok(read.body.rules.includes(selection.name));
  const stop = targetOf(await ask({})).deactivation;
  assert.equal((await ask({ target, token: stop.token, action: 'deactivate' })).status, 200);
  assert.deepEqual(fs.readFileSync(destination), original);
});

test('plugin initialization retries a committed rule Git exclude removal', async t => {
  const fixture = makeFixture();
  const root = path.dirname(fixture.store.file);
  t.after(async () => {
    fixture.events.get('dispose')?.();
    await fs.promises.rm(root, {
      recursive: true, force: true, maxRetries: process.platform === 'win32' ? 10 : 0, retryDelay: 100,
    });
  });
  const checkout = path.join(root, 'checkout');
  fs.mkdirSync(checkout);
  const cwd = fs.realpathSync(checkout);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  execFileSync('git', ['init', '-q'], { cwd, env, windowsHide: true });
  const exclude = path.join(cwd, '.git', 'info', 'exclude');
  fs.writeFileSync(exclude, '# User patterns\n/build/\n');
  const original = fs.readFileSync(exclude);
  const directory = path.join(root, 'skill-rules');
  const rules = createSkillRules({ directory });
  const pendingGitOperation = () => {
    const db = new DatabaseSync(path.join(directory, 'skill-rules.sqlite'), { readOnly: true });
    try {
      return db.prepare("SELECT json_extract(intent, '$.operation') AS operation FROM rule_git_excludes").get()?.operation;
    } finally {
      db.close();
    }
  };
  const target = { id: 'project', base: cwd, relative: 'AGENTS.md', scope: 'project', harness: 'codex' };
  const name = 'startup-review';
  const markdown = 'Summarize completed work.';
  const preview = async () => (await rules.inspect({ name, markdown, targets: [target] })).targets[0];
  const first = await preview();
  assert.equal((await rules.apply({ name, markdown, target, token: first.token, action: first.action })).gitExclude, 'owned');
  const installed = fs.readFileSync(exclude);
  const lock = exclude + '.lock';
  fs.writeFileSync(lock, 'external Git lock');
  const { deactivation } = await preview();
  assert.equal((await rules.apply({ name, target, token: deactivation.token, action: 'deactivate', markdown })).gitExclude, 'unavailable');
  assert.equal(fs.existsSync(path.join(cwd, 'AGENTS.md')), false);
  assert.deepEqual(fs.readFileSync(exclude), installed);
  assert.equal(pendingGitOperation(), 'remove');
  fs.unlinkSync(lock);
  apply(fixture.ctx, {}, { store: fixture.store, detector: fixture.detector, runner: fixture.runner,
    harnessDrivers: { drivers: {}, harnesses: [] }, warm: false });
  await waitFor(() => !fs.existsSync(lock) && fs.readFileSync(exclude).equals(original)
    && pendingGitOperation() === undefined, {
    timeoutMs: 30_000, intervalMs: 50, label: 'restored Git exclude and cleared SQLite removal intent',
  });
});

test('desktop skill library versions persist independently of deployment and original files', async t => {
  const fixture = makeFixture();
  const root = path.dirname(fixture.store.file);
  const cwd = path.join(root, 'project');
  const original = path.join(cwd, '.claude', 'skills', 'release-notes');
  const deployed = path.join(cwd, '.agents', 'skills', 'release-notes', 'SKILL.md');
  t.after(() => { fixture.events.get('dispose')?.(); fs.rmSync(root, { recursive: true, force: true }); });
  fs.mkdirSync(original, { recursive: true });
  const entry = path.join(original, 'SKILL.md');
  fs.writeFileSync(entry, '# First\n');
  const secondCwd = path.join(root, 'second-project');
  fs.mkdirSync(secondCwd);
  const sessions = new Map([
    ['session', { header: { cwd } }], ['second', { header: { cwd: secondCwd } }],
  ]);
  fixture.ctx.get = key => key === 'sessions' ? sessions : undefined;
  apply(fixture.ctx, {}, { store: fixture.store, detector: fixture.detector, runner: fixture.runner,
    harnessDrivers: { drivers: {}, harnesses: [] }, warm: false });
  const endpoint = '/skill-inventory/deployment';
  const args = { sessionId: 'session', name: 'release-notes' };
  const read = async (source) => {
    const query = new URLSearchParams({ ...args, ...(source ? { source } : {}) });
    const result = await fixture.call('GET', `${endpoint}?${query}`);
    assert.equal(result.status, 200, result.body.error?.message);
    return result.body;
  };
  const project = view => view.targets.find(row => row.harness === 'codex' && row.scope === 'project');
  const originalId = (await read()).sources.find(row => row.harness === 'claude').id;
  const saveLibrary = async preview => fixture.call('POST', endpoint, {
    ...args, action: 'save-library', source: originalId, token: preview.libraryImport.token,
  });
  const first = await saveLibrary(await read(originalId));
  assert.equal(first.status, 200, first.body.error?.message);
  const libraryId = first.body.library.id;
  assert.equal(first.body.source, libraryId);
  assert.equal(fs.existsSync(deployed), false);
  const activate = (source, target) => fixture.call('POST', endpoint, { ...args, source, target: target.id, token: target.token });
  assert.equal((await activate(libraryId, project(first.body))).status, 200);
  fs.writeFileSync(entry, '# Second\n');
  const beforeUpdate = await read(originalId);
  const second = await saveLibrary(beforeUpdate);
  assert.equal(second.status, 200, second.body.error?.message);
  assert.equal(second.body.library.id, libraryId);
  assert.equal(project(second.body).status, 'outdated');
  assert.equal((await saveLibrary(beforeUpdate)).status, 409);
  assert.equal(fs.readFileSync(deployed, 'utf8'), '# First\n');
  fs.renameSync(original, path.join(root, 'moved-source'));
  const available = await read(libraryId);
  assert.equal(available.sources.some(row => row.id === originalId), false);
  assert.equal(project(available).action, 'update');
  assert.equal((await activate(libraryId, project(available))).status, 200);
  assert.equal(fs.readFileSync(deployed, 'utf8'), '# Second\n');
  const inventory = await fixture.call('GET', '/skill-inventory?sessionId=session');
  assert.deepEqual(inventory.body.library.map(({ name, id }) => ({ name, id })), [{ name: args.name, id: libraryId }]);
  const removal = preview => fixture.call('POST', endpoint, {
    ...args, action: 'remove-library', token: preview.libraryRemoval.token,
  });
  const secondView = (await fixture.call('GET', `${endpoint}?sessionId=second&name=${args.name}`)).body;
  assert.equal(secondView.libraryRemoval.blocked, true, 'another project still has a managed copy');
  const current = await read(libraryId);
  assert.equal((await removal(current)).status, 409);
  const stopped = await fixture.call('POST', endpoint, {
    ...args, action: 'deactivate', target: project(current).id, token: project(current).deactivation.token,
  });
  assert.equal(stopped.status, 200, stopped.body.error?.message);
  const sourceLess = await read();
  assert.equal(sourceLess.fileCount, null);
  assert.equal(sourceLess.libraryRemoval.blocked, false);
  const removed = await removal(sourceLess);
  assert.equal(removed.status, 200, removed.body.error?.message);
  assert.equal(removed.body.library, null);
  assert.equal(removed.body.sources.some(row => row.id === libraryId), false);
  assert.equal((await removal(sourceLess)).status, 409);
  assert.equal(fs.readFileSync(path.join(root, 'moved-source', 'SKILL.md'), 'utf8'), '# Second\n');
});

test('Codex global preferences use the selected connection and reject stale launch settings', async t => {
  const fixture = makeFixture();
  const root = path.dirname(fixture.store.file);
  t.after(() => { fixture.events.get('dispose')?.(); fs.rmSync(root, { recursive: true, force: true }); });
  const namedHome = path.join(root, 'named');
  const defaults = path.join(root, 'default');
  const namedId = '11111111-2222-4333-8444-555555555555';
  const claudeId = '11111111-2222-4333-8444-666666666666';
  const launches = [];
  let defaultHome = defaults;
  fixture.store.setSection('connections', { connections: [
    { id: namedId, provider: 'codex', name: 'Named', configDir: namedHome, revision: 1 },
    { id: claudeId, provider: 'claude', name: 'Another' },
  ] });
  apply(fixture.ctx, {}, {
    store: fixture.store, detector: fixture.detector, runner: fixture.runner, warm: false,
    harnessDrivers: { drivers: {}, harnesses: [] },
    harnessSettings: { executableOverride: () => 'C:/tools/codex.exe', environment: () => ({ CODEX_HOME: defaultHome }) },
    models: {
      list: () => ({ agents: {}, providers: {} }),
      readCodexGlobalPreferences({ connection }) {
        launches.push(['read', connection.env.CODEX_HOME]);
        return { ok: true, fields: [], notes: [] };
      },
      writeCodexGlobalPreference(id, value, { connection, assertCurrent }) {
        assertCurrent();
        launches.push([id, value, connection.env.CODEX_HOME]);
        return { ok: true, status: 'ok' };
      },
    },
  });
  const endpoint = '/codex/preferences';
  const regular = await fixture.call('GET', endpoint);
  const named = await fixture.call('GET', endpoint + '?connectionId=' + namedId);
  assert.equal(regular.status, 200, regular.body.error?.message);
  assert.equal(named.status, 200, named.body.error?.message);
  assert.notEqual(regular.body.revision, named.body.revision);
  assert.equal((await fixture.call('GET', endpoint + '?connectionId=' + claudeId)).status, 404);
  const save = (revision, connectionId, id = 'personality', value = 'friendly') =>
    fixture.call('PUT', endpoint, { revision, connectionId, id, value });
  assert.equal((await save(regular.body.revision, namedId)).status, 409);
  assert.equal((await save(named.body.revision, namedId, 'feature:x.y', true)).status, 400);
  assert.equal((await save(named.body.revision, namedId)).status, 200);
  defaultHome = path.join(root, 'moved');
  assert.equal((await save(regular.body.revision)).status, 409);
  assert.deepEqual(launches, [
    ['read', defaults], ['read', namedHome], ['personality', 'friendly', namedHome],
  ]);
});

test('apply wires tools, prompt, routes and disposal', () => {
  const fixture = makeFixture();
  apply(fixture.ctx, {}, {
    store: fixture.store,
    detector: fixture.detector,
    runner: fixture.runner,
  });

  assert.ok(fixture.tools.length >= 12, `expected at least 12 tools, got ${fixture.tools.length}`);
  assert.ok(fixture.tools.some((tool) => tool.name === 'agent_hub_agents'));
  assert.equal(fixture.sections.length, 1);
  assert.equal(fixture.routes.length, 1);
  assert.equal(fixture.routes[0].kind, 'prefix');
  assert.equal(fixture.routes[0].path, ROUTE_PREFIX);
  assert.equal(typeof fixture.routes[0].handler, 'function');
  assert.equal(fixture.injected[1][0], 'webServer');
  assert.ok(fixture.events.has('agent/status'));
  assert.ok(fixture.events.has('dispose'));
  // The session engine: one registration on the host's `llm` service, and one
  // listener on the waterfall every model call passes through.
  assert.deepEqual(fixture.injected.map((names) => [...names]), [['commands'], ['webServer'], ['workspaceRegistry'], ['llm']]);
  assert.equal(fixture.adapters.length, 1, 'the provider routes are registered once');
  // Every harness whose stdout can be read, then every harness with a driver (the plans that run
  // through Claude Code, Pi and omp, the twelve ACP harnesses), then the text-only ones.
  assert.deepEqual(fixture.adapters[0].providers, [
    'agent-hub:claude', 'agent-hub:codex', 'agent-hub:opencode', 'agent-hub:pi', 'agent-hub:grok',
    'agent-hub:glm', 'agent-hub:mimo', 'agent-hub:omp', 'agent-hub:muse', 'agent-hub:antigravity', 'agent-hub:deepseek', 'agent-hub:commandcode',
    'agent-hub:cline', 'agent-hub:kilo', 'agent-hub:github-copilot', 'agent-hub:devin', 'agent-hub:hermes', 'agent-hub:kimi',
    'agent-hub:minimax', 'agent-hub:zcode',
  ]);
  assert.equal(typeof fixture.adapters[0].adapter.stream, 'function');
  assert.equal(typeof fixture.events.get('llm/stream'), 'function', 'the engine listens on llm/stream');
  assert.deepEqual(fixture.warnings, [], 'nothing is wrong when the host has an llm service');
});

test('turn settlement attributes only terminal workers linked to the host session', async () => {
  const fixture = makeFixture();
  const recorded = [];
  apply(fixture.ctx, {}, {
    store: fixture.store, detector: fixture.detector, runner: fixture.runner,
    turnChanges: { async finish(args) { recorded.push(args); } },
  });
  for (const [id, status, leadSessionId] of [
    ['done', 'idle', 'project'], ['active', 'running', 'project'], ['stopped', 'cancelled', 'project'],
    ['other', 'idle', 'another-project'], ['failed', 'failed', 'project'],
  ]) fixture.store.upsertWorker({ id, name: id, status, leadSessionId });
  const event = fixture.events.get('session/event');
  event({ id: 'project' }, { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } });
  assert.deepEqual(recorded, [{ sessionId: 'project', turn: 3, workers: [
    { sessionId: 'done', workerId: 'done', name: 'done', status: 'completed' },
    { sessionId: 'stopped', workerId: 'stopped', name: 'stopped', status: 'stopped' },
    { sessionId: 'failed', workerId: 'failed', name: 'failed', status: 'failed' },
  ] }]);
  fixture.events.get('dispose')();
});

test('a lead turn end lands a running team in waiting and a new turn restarts it', () => {
  const fixture = makeFixture();
  const recorded = [];
  apply(fixture.ctx, {}, {
    store: fixture.store, detector: fixture.detector, runner: fixture.runner, teamPump: false,
    turnChanges: { async finish(args) { recorded.push(args); } },
  });
  const teams = createTeamState({ store: fixture.store, now: () => 1000 });
  const scope = 'team:default/lead:project';
  const bareLead = 'lead:project';
  teams.ensureTeam(scope, { sessionId: 'project' });
  teams.ensureTeam(bareLead, { sessionId: 'project' });
  // An external architect's snapshot may name the same host session; it is not
  // the session lead's lifecycle and must keep its own writer.
  const architectScope = 'team:default/architect:arch-1';
  teams.ensureTeam(architectScope, { sessionId: 'project' });
  const seed = (id, status) => fixture.store.upsertWorker({
    id, name: id, status, leadSessionId: 'project', teamProfileId: 'default',
  });
  seed('live', 'running');
  const event = fixture.events.get('session/event');

  event({ id: 'project' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  assert.equal(teams.getTeam(scope).status, 'waiting', 'unsettled work lands in waiting');
  assert.equal(teams.getTeam(bareLead).status, 'waiting', 'a team-less lead scope is projected too');
  assert.equal(teams.getTeam(architectScope).status, 'running', 'an architect scope is not a session flip target');
  assert.equal(teams.getTeam(scope).generation, 0, 'the projection is not a control transition');
  assert.equal(teams.getTeam(scope).dispatchRevision, 0);
  event({ id: 'project' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  assert.equal(teams.getTeam(scope).status, 'waiting', 'a repeated end is idempotent');

  // A new user message starts a new turn: the team is live again.
  event({ id: 'project' }, { type: 'turn/start' });
  assert.equal(teams.getTeam(scope).status, 'running');
  assert.equal(teams.getTeam(bareLead).status, 'running');

  // Everything settled: the turn end does not fake a wait.
  fixture.store.updateWorker('live', { status: 'idle' });
  event({ id: 'project' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } });
  assert.equal(teams.getTeam(scope).status, 'running', 'settled work keeps the status');

  // A pause is never undone by a stray turn event.
  fixture.store.updateWorker('live', { status: 'running' });
  teams.updateTeam(scope, { status: 'paused' });
  event({ id: 'project' }, { type: 'turn/start' });
  assert.equal(teams.getTeam(scope).status, 'paused');
  event({ id: 'project' }, { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } });
  assert.equal(teams.getTeam(scope).status, 'paused');

  // Another session's turn does not touch this team.
  event({ id: 'another' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  assert.equal(teams.getTeam(scope).status, 'paused');
  assert.deepEqual(recorded.map((row) => [row.sessionId, row.turn]),
    [['project', 1], ['project', 1], ['project', 2], ['project', 3], ['another', 1]],
    'the hub turn bookkeeping still runs for every turn');
  fixture.events.get('dispose')();
});

test('the team turn projection is advisory: a failing or absent snapshot service changes nothing', () => {
  const runs = [
    // A snapshot service that explodes on every read.
    { recoverTeams() { return { count: 0, scopes: [] }; }, listTeams() { throw new Error('state store is gone'); } },
    // A service that does not know the projection at all.
    { recoverTeams() { return { count: 0, scopes: [] }; } },
    // A store without the `teams` section: the write is refused, never thrown.
    createTeamState({
      now: () => 1000,
      store: {
        getSection: (name) => (name === 'teams'
          ? { 'team:default/lead:project': { status: 'running', sessionId: 'project' } }
          : undefined),
        setSection: () => { throw new Error('unknown state section teams'); },
        listWorkers: () => [{ id: 'live', status: 'running', leadSessionId: 'project', teamProfileId: 'default' }],
      },
    }),
  ];
  for (const teamState of runs) {
    const fixture = makeFixture();
    const recorded = [];
    apply(fixture.ctx, {}, {
      store: fixture.store, detector: fixture.detector, runner: fixture.runner, teamPump: false,
      teamState,
      turnChanges: { async finish(args) { recorded.push(args); } },
    });
    const event = fixture.events.get('session/event');
    assert.doesNotThrow(() => event({ id: 'project' }, { type: 'turn/start' }));
    assert.doesNotThrow(() => event({ id: 'project' },
      { type: 'turn/end', data: { turn: 7, reason: { kind: 'completed' } } }));
    assert.deepEqual(recorded.map((row) => [row.sessionId, row.turn]), [['project', 7]]);
    fixture.events.get('dispose')();
  }
});

test('Token Saver adds context only to claimed human messages and preserves native slash commands', async () => {
  const fixture = makeFixture();
  apply(fixture.ctx, {}, { store: fixture.store, detector: fixture.detector, runner: fixture.runner });
  const hook = fixture.events.get('agent/pre-step');
  const tokenSaver = (await import('../src/token-saver.js')).createTokenSaver({ store: fixture.store });
  tokenSaver.update('lead', { packs: ['quiet-tools'] });
  const agent = { session: { id: 'lead' }, options: { provider: 'agent-hub:codex', model: 'default' } };
  const user = { id: 'human', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Check the project' }] };
  const slash = { ...user, id: 'native', content: [{ type: 'text', text: '/compact' }] };
  const synthetic = { ...user, id: 'context', source: { kind: 'runtime' } };
  const run = messages => hook({ agent, messages }, async () => ({ kind: 'enter', messages: [...messages, synthetic] }));
  // The installed host allows multiple waterfall listeners. This fixture keeps
  // the last registration, so the Token Saver listener is registered last.
  const first = await run([slash, user]);
  assert.equal(first.messages[0], slash);
  assert.equal(first.messages[1], user);
  assert.equal(first.messages[3], synthetic);
  const notice = first.messages[2];
  assert.equal(notice.source.messageId, user.id);
  assert.equal(notice.source.form, 'notice');
  assert.match(notice.content[0].text, /Limit tool output/);
  assert.deepEqual((await run([user])).messages[1], notice);
  assert.equal((await run([{ ...user, id: 'second' }])).messages[0].content.length, 1);
  fixture.events.get('dispose')();
});

test('the round check hooks only run after a completed project turn when enabled', async () => {
  const fixture = makeFixture();
  const checked = [];
  apply(fixture.ctx, {}, {
    store: fixture.store,
    detector: fixture.detector,
    runner: fixture.runner,
    turnChecks: { run: async ({ root }) => { checked.push(root); return { ok: true }; } },
  });
  const { profiles, activeProfileId } = fixture.store.get();
  fixture.store.saveProfiles(profiles, activeProfileId, false);
  const status = fixture.events.get('agent/status');
  const event = fixture.events.get('session/event');
  const project = path.resolve('project');
  const session = { header: { cwd: project } };
  const agent = {
    session, status: 'idle', inbox: { nextStep: [], nextTurn: [] },
    ctx: { get(name) {
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'workspace-write', workspaceRoot: project }) };
      if (name === 'shell') return { resolve() {}, execute() {} };
      if (name === 'workspaceRegistry') return { resolveByPath: async cwd => cwd === project ? { id: 'project', path: project } : null };
      return undefined;
    } },
  };
  const complete = (reason) => {
    event(session, { type: 'turn/start' });
    event(session, { type: 'user/message', data: { source: { kind: 'user' }, id: 'prompt' } });
    event(session, { type: 'turn/end', data: { reason: { kind: reason } } });
    status({ agent, status: 'idle' });
  };

  complete('completed');
  assert.deepEqual(checked, [], 'the setting is off by default');
  fixture.store.setDefaults({ checkAfterEachRound: true });
  complete('aborted');
  assert.deepEqual(checked, [], 'stopped work does not run a check');
  complete('completed');
  await new Promise((resolve) => setImmediate(resolve));
  status({ agent, status: 'idle' });
  assert.deepEqual(checked, [project]);
});

test('dispose closes the prompt, detector, runner and store once', () => {
  const fixture = makeFixture();
  apply(fixture.ctx, {}, {
    store: fixture.store,
    detector: fixture.detector,
    runner: fixture.runner,
  });
  const dispose = fixture.events.get('dispose');
  dispose();
  dispose();
  assert.equal(fixture.calls.disposed, 2, 'detector + runner once each');
});

test('the P5 managers are constructed and the overview route exposes their sections', async () => {
  const fixture = makeFixture();
  apply(fixture.ctx, {}, {
    store: fixture.store,
    detector: fixture.detector,
    runner: fixture.runner,
  });

  // The store half of the contract: a fresh store owns every P5 section.
  assert.deepEqual(fixture.store.getSection('tasks'), []);
  assert.deepEqual(fixture.store.getSection('worktrees'), []);
  assert.deepEqual(fixture.store.getSection('approvals'), []);
  assert.deepEqual(fixture.store.getSection('teamNotes'), []);
  assert.deepEqual(fixture.store.getSection('teamMessages'), []);
  assert.deepEqual(fixture.store.getSection('modelCatalog'), { updatedAt: 0, providers: {}, agents: {} });

  fixture.store.setSection('tasks', [{ id: 'task-1', title: 'Wire P5', stage: 'pending' }]);
  fixture.store.setSection('worktrees', [{ id: 'wt-1', path: '/tmp/wt-1' }]);
  fixture.store.setSection('approvals', [
    { id: 'ap-1', kind: 'task.full', status: 'pending', expiresAt: Date.now() + 60_000 },
    { id: 'ap-2', kind: 'worktree.force-remove', status: 'approved' },
  ]);
  fixture.store.setSection('teamNotes', [{ key: 'goal', value: 'ship P5' }]);
  fixture.store.setSection('teamMessages', [{ id: 'msg-1', from: 'a', to: 'b', text: 'hi', at: 1 }]);

  const answer = await fixture.call('GET', '/overview');
  assert.equal(answer.status, 200);
  assert.equal(answer.body.ok, true);
  assert.equal(answer.body.stats.tasks, 1);
  assert.equal(answer.body.stats.worktrees, 1);
  assert.equal(answer.body.stats.pendingApprovals, 1);
  assert.equal(answer.body.stats.teamNotes, 1);
  assert.equal(answer.body.stats.teamMessages, 1);

  // Forward compatible: once routes.js surfaces the P5 managers in /overview
  // these hold too; until then the stats above are the route-level proof.
  if (answer.body.tasks !== undefined) assert.ok(Array.isArray(answer.body.tasks));
  if (answer.body.worktrees !== undefined) assert.ok(Array.isArray(answer.body.worktrees));
  if (answer.body.approvals !== undefined) assert.ok(Array.isArray(answer.body.approvals));
  if (answer.body.models !== undefined) assert.equal(typeof answer.body.models, 'object');
});

test('the P5 managers can be overridden', async () => {
  const fixture = makeFixture();
  const calls = [];
  const tasks = { list() { calls.push('tasks'); return []; } };
  const worktrees = { list() { calls.push('worktrees'); return []; } };
  const approvals = { list() { calls.push('approvals'); return []; }, pendingCount() { return 0; } };
  const models = { list() { calls.push('models'); return { updatedAt: 0, providers: {}, agents: {} }; } };
  const coordination = {
    listNotes() { calls.push('notes'); return []; },
    listMessages() { return []; },
    digest() { return { unread: 0 }; },
  };

  apply(fixture.ctx, {}, {
    store: fixture.store,
    detector: fixture.detector,
    runner: fixture.runner,
    tasks,
    worktrees,
    approvals,
    models,
    coordination,
  });

  assert.equal(fixture.routes.length, 1);
  assert.ok(fixture.tools.length >= 12);
  assert.deepEqual(fixture.store.getSection('tasks'), [], 'overrides replace the real managers');
  const answer = await fixture.call('GET', '/overview');
  assert.equal(answer.status, 200);

  const dispose = fixture.events.get('dispose');
  dispose();
  assert.equal(fixture.calls.disposed, 2, 'no new dispose hooks were added');
});


/* ------------------------------------------------------- sub-worker roster */

/**
 * `apply` must hand the real store to the roster, run a sub-worker turn through
 * the worker manager (provider/model/effort/providerId/taskId) and settle the
 * row. Nothing here spawns a process: the worker manager is an override.
 */
function makeSubagentFixture({ supportsSubagentApproval } = {}) {
  const fixture = makeFixture();
  const calls = { start: [], followup: [], list: 0, disposed: 0 };
  const workers = {
    async start(input) {
      calls.start.push(JSON.parse(JSON.stringify(input)));
      return { id: 'worker-cli-1', status: 'idle', sessionId: 'sess-1', error: null, turns: 1 };
    },
    async followup(input) {
      calls.followup.push({ ...input });
      return { id: input.id, status: 'idle', sessionId: 'sess-1', error: null, turns: 2 };
    },
    list() { calls.list += 1; return []; },
    read() { return null; },
    cancel(id) { return { id, status: 'cancelled' }; },
    dispose() { calls.disposed += 1; },
    ...(supportsSubagentApproval ? { supportsSubagentApproval } : {}),
  };
  apply(fixture.ctx, {}, {
    store: fixture.store,
    detector: fixture.detector,
    runner: fixture.runner,
    workers,
  });
  const tool = (name) => {
    const found = fixture.tools.find((item) => item.name === name);
    assert.ok(found, `missing tool ${name}`);
    return found;
  };
  return { ...fixture, calls, workers, tool };
}

function makeBoundSubagentFixture(t, agent) {
  const fixture = makeFixture();
  const root = path.dirname(fixture.store.file);
  const model = `approved-${agent}`;
  const teamProfileId = `team-${agent}`;
  const otherProfileId = `other-${agent}`;
  const team = {
    ...defaultProfile(1000),
    id: teamProfileId,
    name: `Team ${agent}`,
    rosterOnly: true,
    workers: [{ id: `${teamProfileId}-worker`, name: agent, provider: agent, model, enabled: true }],
  };
  const other = {
    ...defaultProfile(1000),
    id: otherProfileId,
    name: `Other ${agent}`,
    rosterOnly: true,
    workers: [{ id: `${otherProfileId}-worker`, name: agent, provider: agent, model: `other-${agent}`, enabled: true }],
  };
  fixture.store.saveProfiles([team, other], teamProfileId);
  fixture.detector.get = (id) => ({ installed: true, version: '1.0.0', path: `C:\\tools\\${id}.cmd` });
  fixture.detector.snapshot = async () => ({});
  const launches = [];
  fixture.runner.run = async (input) => {
    const worker = fixture.store.listWorkers(60).find((row) => row.runId === input.id);
    launches.push({
      agent: input.entry.id,
      model: input.model,
      resumeSessionId: input.resumeSessionId,
      taskId: worker?.taskId,
      teamProfileId: worker?.teamProfileId,
      providerId: worker?.providerId,
    });
    return {
      id: input.id,
      ok: true,
      output: 'done',
      sessionId: `native-${launches.length}`,
      exitCode: 0,
      stderr: '',
      durationMs: 1,
      truncated: false,
      timedOut: false,
      cancelled: false,
      error: null,
    };
  };
  const workers = createWorkers({
    store: fixture.store,
    detector: fixture.detector,
    runner: fixture.runner,
    secrets: { source() { return 'none'; }, get() { return ''; } },
    now: () => 5000,
  });
  apply(fixture.ctx, {}, {
    store: fixture.store,
    detector: fixture.detector,
    runner: fixture.runner,
    workers,
    harnessDrivers: { drivers: {}, harnesses: [] },
    warm: false,
  });
  t.after(() => {
    fixture.events.get('dispose')?.();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const tool = fixture.tools.find((item) => item.name === 'agent_hub_subagents');
  assert.ok(tool, 'the real subagent tool is registered');
  const execute = async (args, exec = { teamProfileId }) => JSON.parse(await tool.execute(args, exec));
  const dispatch = (key, parentId) => execute({
    action: 'dispatch',
    parent_id: parentId,
    assignments: [{ key, name: key, prompt: `Task ${key}`, files: [], agent, model }],
  }, { teamProfileId });
  const saveBaseline = (active = teamProfileId) => fixture.store.saveProfiles([team, other], active);
  return { fixture, agent, model, team, other, teamProfileId, otherProfileId, workers, launches, execute, dispatch, saveBaseline };
}

const SUBAGENT_ADAPTERS = CATALOG.filter((entry) => entry.adapter && supportsResume(entry));

for (const { id } of SUBAGENT_ADAPTERS) {
  test(`${id}: subagent launch remains bound to its named team and refuses stale queued/followup roster entries`, async (t) => {
    const f = makeBoundSubagentFixture(t, id);

    // A queued subagent launches from its creation-time team even if another
    // named team becomes active before the next turn.
    const queuedParent = `parent-${id}-queued`;
    const queued = await f.dispatch(`queued-${id}`, queuedParent);
    assert.equal(queued.ok, true, queued.error);
    const queuedRow = queued.workers[0];
    assert.equal(queuedRow.teamProfileId, f.teamProfileId);
    f.saveBaseline(f.otherProfileId);
    const launched = await f.execute({ action: 'next', parent_id: queuedParent }, {});
    assert.equal(launched.ok, true, launched.error);
    assert.equal(launched.subagent.status, 'done');
    assert.deepEqual(f.launches[0], {
      agent: id,
      model: f.model,
      resumeSessionId: null,
      taskId: queuedRow.id,
      teamProfileId: f.teamProfileId,
      providerId: null,
    });

    // A resumed subagent keeps the original team too. Simulate the persisted
    // CLI session the production lookup finds for this roster row.
    const followupParent = `parent-${id}-followup`;
    const followup = await f.dispatch(`followup-${id}`, followupParent);
    assert.equal(followup.ok, true, followup.error);
    const followupRow = followup.workers[0];
    const previous = f.fixture.store.upsertWorker({
      id: `worker-previous-${id}`,
      name: followupRow.name,
      status: 'idle',
      agent: followupRow.provider,
      model: followupRow.model,
      providerId: followupRow.providerId,
      teamProfileId: f.teamProfileId,
      approval: followupRow.approval,
      sessionId: `native-previous-${id}`,
      taskId: followupRow.id,
      cwd: process.cwd(),
      turns: 1,
    });
    f.saveBaseline(f.otherProfileId);
    const resumed = await f.execute({ action: 'next', parent_id: followupParent }, {});
    assert.equal(resumed.ok, true, resumed.error);
    assert.equal(resumed.subagent.status, 'done');
    assert.equal(f.launches[1].taskId, followupRow.id);
    assert.equal(f.launches[1].teamProfileId, f.teamProfileId);
    assert.equal(f.launches[1].resumeSessionId, previous.sessionId);

    const mutations = [
      ['disabled', (profile) => ({ ...profile, workers: [{ ...profile.workers[0], enabled: false }] }), /disabled in this team's roster/],
      ['model', (profile) => ({ ...profile, workers: [{ ...profile.workers[0], model: `replacement-${id}` }] }), /only orchestrate its own models/],
      ['provider', (profile) => ({ ...profile, workers: [{ ...profile.workers[0], providerId: `alternate-${id}` }] }), /Provider .* is not listed/],
    ];

    for (const [change, update, expected] of mutations) {
      for (const phase of ['queued', 'followup']) {
        const parentId = `parent-${id}-${change}-${phase}`;
        const created = await f.dispatch(`${change}-${phase}-${id}`, parentId);
        assert.equal(created.ok, true, created.error);
        const row = created.workers[0];
        if (change === 'provider') {
          const providerId = `alternate-${id}`;
          f.fixture.store.saveProviders([...f.fixture.store.getProviders(), {
            id: providerId,
            agent: id,
            name: `Alternate ${id}`,
            protocol: 'openai',
            keyEnv: `ALT_${id.replace(/[^A-Za-z0-9]/g, '_').toUpperCase()}_KEY`,
            models: [],
            enabled: true,
          }]);
        }
        const changedTeam = update(f.team);
        f.fixture.store.saveProfiles([changedTeam, f.other], f.otherProfileId);
        if (phase === 'followup') {
          f.fixture.store.upsertWorker({
            id: `worker-existing-${id}-${change}`,
            name: row.name,
            status: 'idle',
            agent: row.provider,
            model: row.model,
            providerId: row.providerId,
            teamProfileId: f.teamProfileId,
            approval: row.approval,
            sessionId: `existing-${id}-${change}`,
            taskId: row.id,
            cwd: process.cwd(),
            turns: 1,
          });
        }
        const rejected = await f.execute({ action: 'next', parent_id: parentId }, {});
        assert.equal(rejected.ok, false, `${id}/${change}/${phase} must be refused`);
        assert.match(rejected.error, expected, `${id}/${change}/${phase}`);
        assert.equal(f.launches.length, 2, `${id}/${change}/${phase} must not start another runner`);
        if (change === 'provider') {
          f.fixture.store.saveProviders(f.fixture.store.getProviders().filter((provider) => provider.id !== `alternate-${id}`));
        }
        f.saveBaseline();
      }
    }

    for (const phase of ['queued', 'followup']) {
      const parentId = `parent-${id}-team-${phase}`;
      const created = await f.dispatch(`team-${phase}-${id}`, parentId);
      assert.equal(created.ok, true, created.error);
      const row = created.workers[0];
      if (phase === 'followup') {
        f.fixture.store.upsertWorker({
          id: `worker-existing-${id}-team`,
          name: row.name,
          status: 'idle',
          agent: row.provider,
          model: row.model,
          providerId: row.providerId,
          teamProfileId: f.teamProfileId,
          approval: row.approval,
          sessionId: `existing-${id}-team`,
          taskId: row.id,
          cwd: process.cwd(),
          turns: 1,
        });
      }
      f.fixture.store.saveProfiles([f.other], f.otherProfileId);
      const rejected = await f.execute({ action: 'next', parent_id: parentId }, {});
      assert.equal(rejected.ok, false, `${id}/team/${phase} must be refused`);
      assert.match(rejected.error, /selected team setup .* is unavailable/);
      assert.equal(f.launches.length, 2, `${id}/team/${phase} must not start another runner`);
      f.saveBaseline();
    }
  });
}

test('a bound board task preserves its roster default and refuses a provider change before launch', async (t) => {
  const f = makeBoundSubagentFixture(t, 'claude');
  const alternateProviderId = 'alternate-claude';
  f.fixture.store.saveProviders([...f.fixture.store.getProviders(), {
    id: alternateProviderId,
    agent: 'claude',
    name: 'Alternate Claude provider',
    protocol: 'anthropic',
    keyEnv: 'ALTERNATE_CLAUDE_KEY',
    models: [],
    enabled: true,
  }]);
  f.fixture.store.setDefaults({ agent: 'claude', model: f.model, providerId: alternateProviderId });
  const tool = f.fixture.tools.find((item) => item.name === 'agent_hub_tasks');
  assert.ok(tool, 'the task board tool is registered');
  const created = JSON.parse(await tool.execute({
    action: 'create',
    title: 'Bound task',
    description: 'Run with the provider recorded by the team roster',
    agent: 'claude',
    model: f.model,
  }, { teamProfileId: f.teamProfileId }));
  assert.equal(created.ok, true, created.error);
  assert.equal(created.task.providerId, null, 'the global default must not replace the roster’s default provider');
  assert.equal(created.task.teamProfileId, f.teamProfileId);

  const changedTeam = {
    ...f.team,
    workers: [{ ...f.team.workers[0], providerId: alternateProviderId }],
  };
  f.fixture.store.saveProfiles([changedTeam, f.other], f.teamProfileId);
  const started = JSON.parse(await tool.execute({ action: 'start', id: created.task.id }, {}));
  assert.equal(started.ok, false);
  assert.match(started.error, /Provider .* is not listed/);
  assert.equal(f.launches.length, 0, 'a provider change after task creation must be refused before runner start');
});

test('the sub-worker roster is built on the real store and started through the worker manager', async () => {
  const f = makeSubagentFixture();
  const spawn = f.tool('agent_hub_subagents');
  const run = async (args) => JSON.parse(await spawn.execute(args));

  const spawned = await run({
    action: 'spawn',
    parent_id: 'worker-1',
    name: 'Docs reader',
    agent: 'claude',
    model: 'claude-sonnet-4-5',
    effort: 'high',
    provider_id: 'glm',
  });
  assert.equal(spawned.ok, true);
  const row = spawned.subagent;
  assert.match(row.id, /^sub-/);
  assert.equal(row.provider, 'claude');
  assert.equal(row.providerId, 'glm', 'the GLM alias is a Claude Code provider row');
  assert.deepEqual(f.store.getSection('subagents').map((entry) => entry.id), [row.id], 'the real store section holds the row');

  // The route surface reads the same roster.
  const listed = await f.call('GET', '/subagents?parent_id=worker-1');
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.subagents.map((entry) => entry.id), [row.id]);
  assert.equal(listed.body.digest.ready, 1);

  const started = await run({ action: 'next', parent_id: 'worker-1', task: 'Read the docs' });
  assert.equal(started.ok, true);
  assert.equal(started.subagent.status, 'done', 'the roster row is settled after the turn');
  assert.equal(started.worker.id, 'worker-cli-1');
  assert.equal(f.calls.start.length, 1);
  const turn = f.calls.start[0];
  assert.equal(turn.agent, 'claude');
  assert.equal(turn.model, 'claude-sonnet-4-5');
  assert.equal(turn.effort, 'high');
  assert.equal(turn.providerId, 'glm');
  assert.equal(turn.name, 'Docs reader');
  assert.equal(turn.taskId, row.id, 'the sub-worker id is the worker taskId');
  assert.equal(turn.wait, true);
  assert.match(turn.prompt, /Read the docs/);
  assert.match(turn.prompt, /sub-worker sub-/);
  assert.equal(f.store.getSection('subagents')[0].status, 'done');
  assert.equal(f.store.listWorkers(10).length, 0, 'the fake manager stores no worker records itself');

  // The roster keeps accepting siblings under the same parent.
  const again = await run({ action: 'spawn', parent_id: 'worker-1', name: 'Second', agent: 'claude' });
  assert.equal(again.ok, true);
  assert.equal(f.store.getSection('subagents').length, 2);
});

test('a later sub-worker turn resumes the CLI session through followup', async () => {
  const f = makeSubagentFixture();
  const spawn = f.tool('agent_hub_subagents');
  const run = async (args) => JSON.parse(await spawn.execute(args));

  const spawned = await run({ action: 'spawn', parent_id: 'worker-1', name: 'Resumer', agent: 'claude' });
  const row = spawned.subagent;
  // A previous turn left a resumable worker record carrying this sub-worker id.
  f.store.upsertWorker({
    id: 'worker-cli-9',
    name: 'Resumer',
    agent: 'claude',
    sessionId: 'sess-old',
    taskId: row.id,
  });

  const started = await run({ action: 'next', parent_id: 'worker-1', task: 'Continue the job' });
  assert.equal(started.ok, true);
  assert.equal(started.subagent.status, 'done');
  assert.equal(f.calls.followup.length, 1);
  assert.equal(f.calls.followup[0].id, 'worker-cli-9');
  assert.match(f.calls.followup[0].prompt, /Continue the job/);
  assert.equal(f.calls.start.length, 0, 'an existing session is resumed, not restarted');
});

test('sub-worker dispatch uses full for a full parent and a fresh session if the parent is later restricted', async (t) => {
  const f = makeSubagentFixture();
  const cwd = path.dirname(f.store.file);
  t.after(() => { f.events.get('dispose')?.(); fs.rmSync(cwd, { recursive: true, force: true }); });
  const run = async (args) => JSON.parse(await f.tool('agent_hub_subagents').execute({ parent_id: 'parent', ...args }));
  f.store.upsertWorker({ id: 'parent', agent: 'claude', cwd, approval: 'full', files: ['src'] });
  const dispatch = await run({ action: 'dispatch', assignments: ['fresh', 'resume', 'restricted', 'reader', 'orphaned'].map((key) => ({
    key, name: key, prompt: key, files: ['src/main.js'], agent: 'claude', ...(key === 'reader' ? { read_only: true } : {}),
  })) });
  assert.equal(dispatch.ok, true, dispatch.error);
  const [, resume, restricted, reader] = dispatch.workers;
  for (const row of [resume, restricted, reader]) {
    f.store.upsertWorker({ id: `cli-${row.name}`, taskId: row.id, cwd, agent: row.provider, model: row.model,
      approval: 'full', sessionId: `native-${row.name}` });
  }
  assert.equal((await run({ action: 'next' })).subagent.status, 'done');
  assert.equal(f.calls.start[0].approval, 'full');
  assert.deepEqual(f.calls.start[0].files, ['src/main.js']);
  assert.equal((await run({ action: 'next' })).subagent.status, 'done');
  assert.equal(f.calls.followup[0].id, 'cli-resume');
  f.store.updateWorker('parent', { approval: 'review' });
  assert.equal((await run({ action: 'next' })).subagent.status, 'done');
  assert.equal(f.calls.start[1].approval, 'review');
  assert.equal((await run({ action: 'next' })).subagent.status, 'done');
  assert.equal(f.calls.start[2].approval, 'plan');
  assert.equal(f.calls.start[2].readOnly, true);
  f.store.removeWorker('parent');
  assert.equal((await run({ action: 'next' })).subagent.status, 'done');
  assert.equal(f.calls.start[3].approval, 'ask');
  assert.equal(f.calls.followup.length, 1);
});

test('Pi roster dispatch keeps its existing manager mode and refuses read-only before invoking the runner', async (t) => {
  const f = makeFixture();
  const dir = path.dirname(f.store.file);
  t.after(() => { f.events.get('dispose')?.(); fs.rmSync(dir, { recursive: true, force: true }); });
  f.detector.get = (id) => id === 'pi' ? { installed: true, path: 'pi.exe' } : null;
  const calls = [];
  f.runner.run = async ({ entry, approval }) => {
    calls.push([entry.id, approval]);
    return { ok: true, output: 'Checked', sessionId: 'pi-fixture' };
  };
  apply(f.ctx, {}, { store: f.store, detector: f.detector, runner: f.runner, harnessDrivers: { drivers: {}, harnesses: [] }, warm: false });
  const tool = f.tools.find(({ name }) => name === 'agent_hub_subagents');
  const run = async (args) => JSON.parse(await tool.execute(args));
  const assignments = ['writer', 'reader'].map((key) => ({ key, name: key, prompt: key, files: ['src'], agent: 'pi', read_only: key === 'reader' }));
  const dispatch = await run({ action: 'dispatch', assignments });
  assert.deepEqual(dispatch.workers.map(({ approval }) => approval), ['ask', 'plan']);
  assert.equal((await run({ action: 'next' })).subagent.status, 'done');
  const refused = await run({ action: 'next' });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /does not support approval mode "plan"/);
  assert.deepEqual(calls, [['pi', 'ask']]);
});

test('the shipped Pi and OMP protocol drivers are eligible for full roster dispatch', async (t) => {
  const f = makeFixture();
  const dir = path.dirname(f.store.file);
  t.after(() => { f.events.get('dispose')?.(); fs.rmSync(dir, { recursive: true, force: true }); });
  apply(f.ctx, {}, { store: f.store, detector: f.detector, runner: f.runner, warm: false });
  const tool = f.tools.find(({ name }) => name === 'agent_hub_subagents');
  const result = JSON.parse(await tool.execute({ action: 'dispatch', assignments: ['pi', 'omp'].map((agent) => ({
    key: agent, agent, name: agent, prompt: 'Check the project', files: ['src'],
  })) }));
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(result.workers.map(({ approval }) => approval), ['full', 'full']);
});

test('Pi and OMP roster turns require live manager support to start or resume with their stored approval', async (t) => {
  const capable = new Set(['pi', 'omp']);
  const f = makeSubagentFixture({ supportsSubagentApproval: (agent, mode) =>
    mode === 'ask' || (capable.has(agent) && ['plan', 'full'].includes(mode)) });
  const cwd = path.dirname(f.store.file);
  t.after(() => { f.events.get('dispose')?.(); fs.rmSync(cwd, { recursive: true, force: true }); });
  f.store.upsertWorker({ id: 'parent', agent: 'claude', cwd, approval: 'full', files: ['src'] });
  const run = async (args) => JSON.parse(await f.tool('agent_hub_subagents').execute({ parent_id: 'parent', ...args }));
  const spec = (key, agent) => ({ key, agent, name: key, prompt: key, files: ['src/main.js'] });
  const { workers } = await run({ action: 'dispatch', assignments: [
    spec('fresh', 'pi'), spec('resume', 'omp'), spec('lost', 'pi'), spec('restricted', 'omp'),
  ] });
  assert.deepEqual(workers.map(({ approval }) => approval), ['full', 'full', 'full', 'full']);
  for (const row of workers.slice(1)) {
    f.store.upsertWorker({ id: `cli-${row.name}`, taskId: row.id, cwd, agent: row.provider, model: row.model,
      approval: 'full', sessionId: `native-${row.name}` });
  }
  assert.equal((await run({ action: 'next' })).subagent.status, 'done');
  assert.equal(f.calls.start[0].approval, 'full');
  assert.equal(f.calls.start[0].requireSubagentApproval, true);
  assert.deepEqual(f.calls.start[0].files, ['src/main.js']);
  assert.equal((await run({ action: 'next' })).subagent.status, 'done');
  assert.equal(f.calls.followup[0].id, 'cli-resume');
  assert.equal(f.calls.followup[0].requireSubagentApproval, true);
  capable.delete('pi');
  const refused = await run({ action: 'next' });
  assert.match(refused.error, /does not support approval mode "full"/);
  assert.equal(f.calls.start.length, 1);
  assert.equal(f.calls.followup.length, 1);
  f.store.updateWorker('parent', { approval: 'plan' });
  assert.equal((await run({ action: 'next' })).subagent.status, 'done');
  assert.equal(f.calls.start[1].approval, 'plan');
  assert.equal(f.calls.start[1].readOnly, true);
  assert.equal(f.calls.followup.length, 1);
});

test('sub-worker harness failure retries the same model on a fresh native session and keeps the roster identity', async (t) => {
  const f = makeFixture();
  const dir = path.dirname(f.store.file);
  t.after(() => { f.events.get('dispose')?.(); fs.rmSync(dir, { recursive: true, force: true }); });
  const model = 'claude-sonnet-5-5';
  const harnesses = ['claude', 'commandcode', 'codex'];
  const installed = (id) => ({ installed: true, path: `${id}.exe` });
  f.detector.get = (id) => harnesses.includes(id) ? installed(id) : null;
  f.detector.snapshot = async () => Object.fromEntries(harnesses.map((id) => [id, installed(id)]));
  f.store.setSection('modelCatalog', { updatedAt: 1, providers: {}, agents: Object.fromEntries(harnesses
    .map((id) => [id, { ok: true, models: [{ id: model, name: 'Sonnet' }, ...(id === 'claude' ? [{ id: 'opus', name: 'Claude Opus 5' }] : [])] }])) });
  const calls = [];
  f.runner.run = async (input) => {
    calls.push([input.entry.id, input.model, input.resumeSessionId, input.approval]);
    return input.entry.id === 'claude' ? { ok: false, error: 'fixture startup failed', sessionId: 'failed-native' }
      : { ok: true, output: 'Verified', sessionId: 'verified-native' };
  };
  apply(f.ctx, {}, { store: f.store, detector: f.detector, runner: f.runner, harnessDrivers: { drivers: {}, harnesses: [] }, warm: false });
  const tool = f.tools.find(({ name }) => name === 'agent_hub_subagents');
  const dispatch = JSON.parse(await tool.execute({ action: 'dispatch', assignments: [{ key: 'check', name: 'Check',
    prompt: 'Run a check', agent: 'claude', model, files: ['src'] }] }));
  const result = JSON.parse(await tool.execute({ action: 'next' }));
  assert.equal(result.worker?.lastOutput, 'Verified', result.error ?? result.worker?.error);
  assert.deepEqual(calls, [['claude', model, null, 'full'], ['codex', model, null, 'full']]);
  assert.equal(result.subagent.id, dispatch.workers[0].id);
  assert.equal(result.subagent.failovers, 1);
  assert.match(result.subagent.failover, /fixture startup failed/);
  assert.equal(f.store.getModelHealth().entries[0].provider, 'claude');
  f.store.saveRouting({ ...f.store.get().routing, enabled: true, mode: 'quality' });
  const upgraded = JSON.parse(await tool.execute({ action: 'dispatch', assignments: [{ key: 'retry', name: 'Retry',
    prompt: 'Verify the configuration and rerun the project checks', model: 'auto', files: ['src'], replaces: result.subagent.id }] }));
  assert.equal(upgraded.ok, true, upgraded.error);
  assert.equal(upgraded.workers[0].model, 'opus');
  assert.equal(upgraded.workers[0].approval, 'full');
  assert.match(upgraded.workers[0].routingNote, /escalation/);
});

test('a direct worker preserves its Hub ID and follows up on the successful failover session', async (t) => {
  const f = makeFixture();
  const dir = path.dirname(f.store.file);
  t.after(() => { f.events.get('dispose')?.(); fs.rmSync(dir, { recursive: true, force: true }); });
  const model = 'claude-sonnet-5-5';
  const harnesses = ['claude', 'commandcode'];
  const installed = (id) => ({ installed: true, path: `${id}.exe` });
  f.detector.get = (id) => harnesses.includes(id) ? installed(id) : null;
  f.detector.snapshot = async () => Object.fromEntries(harnesses.map((id) => [id, installed(id)]));
  f.store.setSection('modelCatalog', { updatedAt: 1, providers: {}, agents: Object.fromEntries(harnesses
    .map((id) => [id, { ok: true, models: [{ id: model, name: 'Sonnet' }] }])) });
  const calls = [];
  f.runner.run = async (input) => {
    const active = f.store.listWorkers().find(({ runId }) => runId === input.id);
    calls.push([active.id, input.entry.id, input.resumeSessionId, input.extraArgs?.includes('--fixture-claude-flag')]);
    return input.entry.id === 'claude' ? { ok: false, error: 'fixture CLI died', sessionId: 'old-native' }
      : { ok: true, output: 'Verified', sessionId: 'successful-native' };
  };
  apply(f.ctx, {}, { store: f.store, detector: f.detector, runner: f.runner, harnessDrivers: { drivers: {}, harnesses: [] }, warm: false });
  const run = async (name, args) => JSON.parse(await f.tools.find((item) => item.name === name).execute(args));
  const started = await run('agent_hub_worker_start', { agent: 'claude', model, cwd: dir, files: ['src'], prompt: 'Check the project', extraArgs: ['--fixture-claude-flag'] });
  const id = started.worker.id;
  assert.equal(started.worker.lastOutput, 'Verified');
  assert.equal(started.worker.failovers, 1);
  assert.equal(started.worker.turns, 1);
  assert.deepEqual(calls, [[id, 'claude', null, true], [id, 'commandcode', null, undefined]]);
  assert.equal(f.store.getModelHealth().entries[0].provider, 'claude');
  const followup = await run('agent_hub_worker_followup', { id, prompt: 'Check again' });
  assert.equal(followup.worker.turns, 2);
  assert.equal(followup.worker.failovers, undefined);
  assert.deepEqual(calls.at(-1), [id, 'commandcode', 'successful-native', undefined]);
  assert.deepEqual(followup.worker.files, ['src']);
});

test('startup resumes an unlaunched worker failover and preserves its attempt count', async (t) => {
  const f = makeFixture();
  const dir = path.dirname(f.store.file);
  t.after(() => { f.events.get('dispose')?.(); fs.rmSync(dir, { recursive: true, force: true }); });
  f.store.upsertWorker({ id: 'worker-restore', agent: 'claude', cwd: dir, status: 'running', failoverPending: true,
    failovers: 1, transcript: [{ role: 'user', text: 'Finish the queued task' }] });
  const store = createStore({ file: f.store.file });
  const calls = [];
  f.detector.get = () => ({ installed: true, path: 'C:/bin/claude.exe' });
  f.runner.run = async (input) => {
    calls.push(input);
    return { ok: true, output: 'Restored', sessionId: 'recovered-native' };
  };
  apply(f.ctx, {}, { store, detector: f.detector, runner: f.runner, warm: false });
  await waitFor(() => store.getWorker('worker-restore').status === 'idle', { label: 'restored worker completed' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].resumeSessionId, null);
  assert.equal(calls[0].prompt, 'Finish the queued task');
  assert.equal(store.getWorker('worker-restore').failovers, 1);
  assert.equal(store.getWorker('worker-restore').failoverPending, undefined);
});

test('the plugin connects a Claude worker to its owning DSH approval service', async (t) => {
  const f = makeFixture();
  const dir = path.dirname(f.store.file);
  t.after(() => { f.events.get('dispose')?.(); fs.rmSync(dir, { recursive: true, force: true }); });
  f.detector.get = () => ({ installed: true, path: 'C:/bin/claude.exe' });
  const lead = { session: { id: 'approval-owner' } };
  const approvals = [];
  const inject = f.ctx.inject;
  f.ctx.inject = (names, setup) => inject(names, (scope) => setup(names.includes('llm') ? { ...scope,
    get: (name) => name === 'agents' ? { get: (id) => id === lead.session.id ? lead : null }
      : name === 'approval' ? { request: async (request) => { approvals.push(request); return 'allowed-once'; } } : null,
  } : scope));
  f.runner.supportsStreamInput = true;
  f.runner.run = async (input) => {
    assert.ok(input.extraArgs.includes('--permission-prompt-tool'));
    const written = [];
    input.input.onOpen({ write(line) { written.push(JSON.parse(line)); }, end() {} });
    const emit = (frame) => input.onEvent({ type: 'stdout', text: `${JSON.stringify(frame)}\n` });
    emit({ type: 'control_response', response: { subtype: 'success', request_id: 'agent-hub-init', response: {} } });
    emit({ type: 'control_request', request_id: 'ask', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'node -v' } } });
    await waitFor(() => written.some((frame) => frame.response?.request_id === 'ask'), { label: 'worker approval response' });
    assert.equal(written.find((frame) => frame.response?.request_id === 'ask').response.response.behavior, 'allow');
    emit({ type: 'result', subtype: 'success', is_error: false, result: 'Approved', session_id: 'native-approved' });
    return { ok: true, sessionId: 'native-approved' };
  };
  apply(f.ctx, {}, { store: f.store, detector: f.detector, runner: f.runner, warm: false });
  const start = f.tools.find(({ name }) => name === 'agent_hub_worker_start');
  const result = JSON.parse(await start.execute({ agent: 'claude', cwd: dir, prompt: 'Confirm version' }, { agent: lead }));
  assert.equal(result.worker?.lastOutput, 'Approved', result.worker?.error ?? result.error);
  assert.equal(approvals[0].agent, lead);
  assert.equal(approvals[0].toolName, 'node -v');
});

test('a sub-worker turn that the manager rejects fails only that row', async () => {
  const f = makeSubagentFixture();
  const spawn = f.tool('agent_hub_subagents');
  const run = async (args) => JSON.parse(await spawn.execute(args));

  await run({ action: 'spawn', parent_id: 'worker-1', name: 'Doomed', agent: 'claude' });
  f.workers.start = async () => { throw new Error('harness exploded'); };
  const answer = await run({ action: 'next', parent_id: 'worker-1', task: 'Explode' });
  assert.equal(answer.ok, false);
  assert.match(answer.error, /harness exploded/);
  const row = f.store.getSection('subagents')[0];
  assert.equal(row.status, 'failed');
  assert.match(row.checkpoint.blocker, /harness exploded/, 'the failure is kept as the checkpoint blocker');
  assert.equal((await f.call('GET', '/overview')).status, 200, 'the rest of the plugin still answers');
});

test('the roster can be overridden and is disposed with the plugin', async () => {
  const fixture = makeFixture();
  const seen = [];
  const roster = {
    roster(parentId) { seen.push(['roster', parentId]); return [{ id: 'sub-1' }]; },
    digest(parentId) { seen.push(['digest', parentId]); return { total: 1, running: 0, ready: 1, blocked: 0, done: 0, failed: 0 }; },
    spawn(parentId, spec) { seen.push(['spawn', parentId, spec]); return { id: 'sub-2', parentId }; },
    assign(id, task) { seen.push(['assign', id, task]); return { id, status: 'running' }; },
    checkpoint(id, input) { seen.push(['checkpoint', id, input]); return { id }; },
    complete(id, input) { seen.push(['complete', id, input]); return { id, status: 'done' }; },
    cancel(id, input) { seen.push(['cancel', id, input]); return { id, status: 'failed' }; },
    nextReady(parentId) { seen.push(['nextReady', parentId]); return null; },
    turnInput() { throw new Error('not used'); },
    runTurn: async () => null,
  };

  apply(fixture.ctx, {}, {
    store: fixture.store,
    detector: fixture.detector,
    runner: fixture.runner,
    subagents: roster,
  });

  const answer = await fixture.call('GET', '/subagents');
  assert.equal(answer.status, 200);
  assert.equal(answer.body.digest.total, 1);
  const tool = fixture.tools.find((item) => item.name === 'agent_hub_subagents');
  assert.deepEqual(JSON.parse(await tool.execute({ action: 'digest', parent_id: 'worker-1' })).digest.ready, 1);
  assert.ok(seen.some((entry) => entry[0] === 'digest'));

  const dispose = fixture.events.get('dispose');
  dispose();
  dispose();
  assert.equal(fixture.calls.disposed, 2, 'the injected roster adds no dispose hook of its own');
  // Disposing twice stays idempotent for every other manager.
  assert.equal(fixture.events.has('dispose'), true);
});


/* --------------------------------------------------------- agent releases */

test('apply builds the release manager on the injected detector and the store slot', async () => {
  const fixture = makeFixture();
  apply(fixture.ctx, {}, {
    store: fixture.store,
    detector: fixture.detector,
    runner: fixture.runner,
  });

  // The store owns the section, so the real manager starts from the empty
  // snapshot (checkedAt null = "never checked") without a probe or a network read.
  assert.deepEqual(fixture.store.getSection('updates'), { checkedAt: 0, agents: {} });

  const cached = await fixture.call('GET', '/updates');
  assert.equal(cached.status, 200);
  assert.deepEqual(cached.body.updates, { checkedAt: null, agents: {} });

  const tool = fixture.tools.find((item) => item.name === 'agent_hub_updates');
  assert.ok(tool, 'agent_hub_updates is registered');
  const answer = JSON.parse(await tool.execute({ action: 'state' }));
  assert.deepEqual(answer, { ok: true, updates: { checkedAt: null, agents: {} } });

  // A blank install id is refused before any updater could run.
  const refused = JSON.parse(await tool.execute({ action: 'install' }));
  assert.equal(refused.ok, false);
  assert.match(refused.error, /agent_id is required/);

  // Nothing was checked: the empty snapshot is still the stored one.
  assert.deepEqual(fixture.store.getSection('updates'), { checkedAt: 0, agents: {} });
});

test('an injected release manager is used by the route and the tool and disposed once', async () => {
  const fixture = makeFixture();
  const calls = { state: 0, check: [], install: [], disposed: 0 };
  let snapshot = { checkedAt: 77, agents: { claude: { id: 'claude', current: '1.0.0', latest: '1.1.0', updateAvailable: true, kind: 'npm', checkedAt: 77, error: null } } };
  const updates = {
    state() {
      calls.state += 1;
      return JSON.parse(JSON.stringify(snapshot));
    },
    async check(options = {}) {
      calls.check.push(options);
      snapshot = { checkedAt: 88, agents: {} };
      return JSON.parse(JSON.stringify(snapshot));
    },
    async install(id) {
      calls.install.push(id);
      return { ok: true, from: '1.0.0', to: '1.1.0', commands: [], error: null };
    },
    dispose() { calls.disposed += 1; },
  };

  apply(fixture.ctx, {}, {
    store: fixture.store,
    detector: fixture.detector,
    runner: fixture.runner,
    updates,
  });

  const listed = await fixture.call('GET', '/updates');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.updates.checkedAt, 77);
  assert.equal(calls.state, 1);

  const checked = await fixture.call('POST', '/updates/check', { force: true });
  assert.equal(checked.status, 200);
  assert.deepEqual(calls.check, [{ force: true }]);
  assert.equal(checked.body.updates.checkedAt, 88);

  const installed = await fixture.call('POST', '/updates/install', { agent_id: 'claude' });
  assert.equal(installed.status, 200);
  assert.deepEqual(calls.install, ['claude']);

  const tool = fixture.tools.find((item) => item.name === 'agent_hub_updates');
  assert.equal(JSON.parse(await tool.execute({ action: 'check', force: true })).ok, true);
  assert.deepEqual(calls.check.at(-1), { force: true }, 'the injected manager backs the tool too');

  // The override keeps the real store section untouched and disposes with the rest.
  assert.deepEqual(fixture.store.getSection('updates'), { checkedAt: 0, agents: {} });
  const dispose = fixture.events.get('dispose');
  dispose();
  dispose();
  assert.equal(calls.disposed, 1, 'the release manager is disposed exactly once');
  assert.equal(fixture.calls.disposed, 2, 'detector + runner are still disposed once each');
});

/* --------------------------------------------------- p13 architect parity */

/**
 * A real store in a temp dir plus a fake detector/runner/MCP. The default turn
 * is a dispatching one (a progress tool call, then a report), so the stall
 * chain stays clean unless a test overrides `respond`.
 */
function makeArchitect({
  respond,
  executableOverride,
  installed = ['claude', 'codex', 'pi', 'opencode', 'grok', 'deepseek', 'kimi'],
  profile = null,
  // A test's own runner (one that hangs, say); `calls` then stays the fake's own.
  runner: ownRunner = null,
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-architect-'));
  const store = createStore({ file: path.join(dir, 'state.json'), now: () => 1000 });
  if (profile) store.saveProfiles([{ ...store.get().profiles[0], ...profile }], profile.id);
  const mcp = {
    ready: Promise.resolve({ url: 'http://127.0.0.1:1/mcp' }),
    file: path.join(dir, 'mcp.json'),
    calls: [],
    tools: new Map([
      ['agent_hub_agents', { name: 'agent_hub_agents' }],
      ['agent_hub_architect_start', { name: 'agent_hub_architect_start' }],
    ]),
  };
  const calls = [];
  const cancels = [];
  const answer = respond ?? (() => {
    mcp.calls.push({ tool: 'agent_hub_worker_start', args: {}, ok: true, durationMs: 1, at: 1, result: '' });
    return { ok: true, output: 'plan', sessionId: null, durationMs: 1 };
  });
  const runner = {
    async run(input) {
      calls.push(input);
      return answer(input, calls.length);
    },
    cancel(id) { cancels.push(id); return true; },
    dispose() {},
  };
  const detection = {};
  for (const id of installed) detection[id] = { installed: true, path: `C:/bin/${id}.cmd`, version: '1.0.0' };
  const detector = {
    get(id) { return detection[id]; },
    async snapshot() { return detection; },
    dispose() {},
  };
  // The wait before a failed turn is retried is injected, so no test waits a minute.
  const sleeps = [];
  const architect = createArchitect({
    store,
    runner: ownRunner ?? runner,
    detector,
    executableOverride,
    mcp,
    now: () => Date.now(),
    sleep: async (ms) => { sleeps.push(ms); },
  });
  return { architect, store, mcp, detector, calls, cancels, dir, sleeps };
}

test('an external architect uses its configured path with a cold detector', async () => {
  const command = 'C:/fixture/kilo.exe';
  const { architect, calls } = makeArchitect({
    installed: [],
    executableOverride: (id) => id === 'kilo' ? command : null,
  });
  const result = await architect.start({ agent: 'kilo', goal: 'Plan a small change' });
  assert.equal(result.ok, true);
  assert.equal(calls[0].entry.command, command);
  assert.ok(calls[0].mcpServer);
});

test('the architect exposes its live scope while a turn runs and clears it afterwards', async (t) => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { architect, dir } = makeArchitect({
    runner: {
      async run() {
        entered.resolve();
        await release.promise;
        return { ok: true, output: 'scope done', sessionId: 'native-scope', durationMs: 1 };
      },
      cancel() { return true; },
      dispose() {},
    },
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.deepEqual(architect.activeScopes(), []);
  const operation = architect.start({ goal: 'track this scope', agent: 'claude' });
  let scope = null;
  try {
    await entered.promise;
    const active = architect.activeScopes();
    assert.equal(active.length, 1);
    scope = active[0];
    assert.equal(architect.isRunning(scope), true);
    assert.equal(architect.isRunning('architect:not-running'), false);
  } finally {
    release.resolve();
  }
  const result = await operation;
  assert.equal(result.teamScope, scope);
  assert.equal(architect.isRunning(scope), false);
  assert.deepEqual(architect.activeScopes(), []);
});

test('abortScope stops the live architect turn and settles the team paused with its reason', async (t) => {
  const entered = Promise.withResolvers();
  let signal = null;
  const fixture = makeArchitect({
    runner: {
      async run(input) {
        signal = input.signal;
        entered.resolve();
        await new Promise((resolve, reject) => {
          if (input.signal.aborted) {
            reject(input.signal.reason);
            return;
          }
          input.signal.addEventListener('abort', () => reject(input.signal.reason), { once: true });
        });
        return { ok: true, output: 'never reached', sessionId: 'native-abort', durationMs: 1 };
      },
      cancel() { return true; },
      dispose() {},
    },
  });
  t.after(() => fs.rmSync(fixture.dir, { recursive: true, force: true }));

  const operation = fixture.architect.start({ goal: 'stop this team', agent: 'claude' });
  await entered.promise;
  const scope = fixture.architect.activeScopes()[0];
  assert.equal(signal.aborted, false);
  assert.equal(fixture.architect.abortScope('architect:not-running', '团队已暂停'), false,
    'an unknown scope is not a hit');
  assert.equal(fixture.architect.abortScope(scope, '团队已暂停'), true, 'the live scope is hit');
  assert.equal(signal.aborted, true, 'the CLI turn receives the existing abort signal');
  assert.equal(signal.reason, '团队已暂停');

  const result = await operation;
  assert.equal(result.paused, true);
  assert.equal(result.pauseReason, '团队已暂停');
  assert.equal(result.teamStatus, 'paused');
  const team = Object.values(fixture.store.getSection('teams')).find((row) => row.scope === scope);
  assert.equal(team.status, 'paused', 'abort keeps the team paused instead of failed');
  assert.equal(team.error, '团队已暂停');
  assert.equal(fixture.architect.isRunning(scope), false);
  assert.deepEqual(fixture.architect.activeScopes(), []);
});

test('the architect publishes a running team snapshot, then leaves it waiting rather than completed', async () => {
  let fixture;
  let during = null;
  fixture = makeArchitect({ respond: async () => {
    const teams = fixture.store.getSection('teams') ?? {};
    during = Object.values(teams).find((team) => team.scope.startsWith('architect:'));
    return { ok: true, output: 'plan', sessionId: 'arch-native' };
  } });

  const first = await fixture.architect.start({ goal: 'ship it', agent: 'claude' });
  assert.equal(during.status, 'running', 'the turn starts with a running snapshot');
  assert.equal(during.objective, 'ship it');
  assert.equal(during.round, 1);
  assert.equal(during.error, null);

  let team = Object.values(fixture.store.getSection('teams')).find((row) => row.scope === first.teamScope);
  assert.equal(team.status, 'waiting', 'a successful turn does not finish the team');
  assert.equal(team.round, 1);
  assert.equal(team.error, null);
  assert.equal(team.sessionId, 'arch-native');
  assert.equal(first.teamStatus, 'waiting');
  assert.equal(first.teamCompleted, false);
  assert.match(first.teamNotice, /not completed \(status: waiting\)/);
  assert.equal(first.output, 'plan', 'a direct caller keeps its exact output');

  // Resuming the same scope is a new round on the same snapshot.
  const second = await fixture.architect.start({ goal: 'ship it', agent: 'claude' });
  assert.equal(second.teamStatus, 'waiting');
  team = Object.values(fixture.store.getSection('teams')).find((row) => row.scope === second.teamScope);
  assert.equal(team.round, 2);
});

test('the architect records a failed team and a paused team honestly', async () => {
  const failing = makeArchitect({
    respond: async () => ({ ok: false, error: 'model exploded', output: '', sessionId: null, durationMs: 1 }),
  });
  const failed = await failing.architect.start({ goal: 'ship it', agent: 'claude', maxRetries: 0 });
  assert.equal(failed.ok, false);
  assert.equal(failed.teamStatus, 'failed');
  assert.equal(failed.teamCompleted, false);
  let team = Object.values(failing.store.getSection('teams')).find((row) => row.scope === failed.teamScope);
  assert.equal(team.status, 'failed');
  assert.match(team.error, /model exploded/);

  let controller;
  const stopping = makeArchitect({
    respond: async () => {
      controller.abort();
      return { ok: true, output: 'stopped half way', sessionId: 'arch-native' };
    },
  });
  controller = new AbortController();
  const paused = await stopping.architect.start({ goal: 'ship it', agent: 'claude', signal: controller.signal });
  assert.equal(paused.paused, true);
  assert.equal(paused.teamStatus, 'paused');
  assert.equal(paused.teamCompleted, false);
  team = Object.values(stopping.store.getSection('teams')).find((row) => row.scope === paused.teamScope);
  assert.equal(team.status, 'paused');
});

test('finish_team inside the architect turn is the only path that marks the snapshot completed', async () => {
  const fixture = makeArchitect({
    respond: async (call) => {
      const finished = await call.mcpServer.call({
        callId: 'finish', tool: 'agent_hub_finish_team', arguments: { summary: 'shipped and verified' },
      });
      assert.equal(finished.ok, true, finished.error);
      return { ok: true, output: 'shipped', sessionId: 'arch-native' };
    },
  });
  registerTools({ tools: { register(definition) { fixture.mcp.tools.set(definition.name, definition); } } }, {
    store: fixture.store, detector: {}, runner: {}, workers: { list() { return []; } },
  });

  const result = await fixture.architect.start({ goal: 'ship it', agent: 'codex' });
  assert.equal(result.teamCompleted, true);
  assert.equal(result.teamStatus, 'completed');
  assert.equal(result.teamNotice, undefined);
  const team = Object.values(fixture.store.getSection('teams')).find((row) => row.scope === result.teamScope);
  assert.equal(team.status, 'completed');
  assert.equal(team.summary, 'shipped and verified');
});

test('a repeated architect start reopens a completed team as a fresh running round', async () => {
  let turn = 0;
  const fixture = makeArchitect({ respond: async (call) => {
    turn += 1;
    if (turn === 1) {
      const finished = await call.mcpServer.call({
        callId: 'finish-first', tool: 'agent_hub_finish_team', arguments: { summary: 'first delivered' },
      });
      assert.equal(finished.ok, true, finished.error);
    }
    return { ok: true, output: `turn ${turn}`, sessionId: 'arch-native' };
  } });
  registerTools({ tools: { register(definition) { fixture.mcp.tools.set(definition.name, definition); } } }, {
    store: fixture.store, detector: {}, runner: {}, workers: { list() { return []; } },
  });

  const first = await fixture.architect.start({ goal: 'ship the same objective', agent: 'codex' });
  assert.equal(first.teamCompleted, true);
  const completed = Object.values(fixture.store.getSection('teams')).find((row) => row.scope === first.teamScope);
  assert.equal(completed.summary, 'first delivered');
  assert.equal(completed.generation, 0);
  assert.equal(completed.round, 1);
  assert.equal(completed.dispatchRevision, 1);

  const second = await fixture.architect.start({ goal: 'ship the same objective', agent: 'codex' });
  assert.equal(second.ok, true, second.error);
  assert.equal(second.teamScope, first.teamScope);
  assert.equal(second.teamCompleted, false);
  assert.equal(second.teamStatus, 'waiting');
  const reopened = Object.values(fixture.store.getSection('teams')).find((row) => row.scope === second.teamScope);
  assert.equal(reopened.status, 'waiting');
  assert.equal(reopened.summary, null, 'the completed settlement belongs to the previous round');
  assert.equal(reopened.error, null);
  assert.equal(reopened.generation, 1);
  assert.equal(reopened.round, 2);
  assert.equal(reopened.dispatchRevision, 2);
  assert.equal(reopened.reviewedRevision, 2);
});

test('startup recovery interrupts a live team before the next architect start opens a fresh running round', async () => {
  let fixture;
  let during = null;
  fixture = makeArchitect({ respond: async () => {
    during = Object.values(fixture.store.getSection('teams')).find((row) => row.scope !== seedScope);
    return { ok: true, output: 'plan', sessionId: 'arch-native' };
  } });
  const seedScope = 'architect:architect:previous-process';
  fixture.store.setSection('teams', {
    [seedScope]: { scope: seedScope, status: 'running', objective: 'old objective', round: 1, createdAt: 1000, updatedAt: 1000 },
  });
  const teamState = createTeamState({ store: fixture.store, now: () => 1000 });
  const recovered = teamState.recoverTeams(1000);
  assert.equal(recovered.count, 1);
  assert.equal(teamState.getTeam(seedScope).status, 'interrupted');

  const answer = await fixture.architect.start({ goal: 'new objective', agent: 'claude' });
  assert.equal(during.status, 'running', 'start re-creates a running snapshot after recovery');
  assert.equal(fixture.store.getSection('teams')[seedScope].status, 'interrupted');
  assert.equal(answer.teamStatus, 'waiting');
  const fresh = Object.values(fixture.store.getSection('teams')).find((row) => row.scope === answer.teamScope);
  assert.equal(fresh.status, 'waiting');
  assert.equal(fresh.objective, 'new objective');
});

test('an external architect waits for its background batch and reviews it in the same native session', async () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
  for (const agent of ['codex', 'claude']) {
    const workers = new Map();
    let deliveredImage;
    let dispatched;
    const dispatch = new Promise((resolve) => { dispatched = resolve; });
    const fixture = makeArchitect({ respond: async (call, turn) => {
      if (turn === 1) {
        deliveredImage = agent === 'codex' ? fs.readFileSync(call.images?.[0]?.path).toString('base64') : call.images?.[0]?.source?.data;
        const invoke = async (id) => {
          const args = { prompt: id, wait: false };
          if (agent === 'codex') return call.mcpServer.call({ callId: id, tool: 'agent_hub_worker_start', arguments: args });
          const config = JSON.parse(fs.readFileSync(call.extraArgs[call.extraArgs.indexOf('--mcp-config') + 1], 'utf8')).mcpServers['agent-hub'];
          const response = await fetch(config.url, { method: 'POST', headers: { ...config.headers, 'content-type': 'application/json' },
            body: JSON.stringify({ id, method: 'tools/call', params: { name: 'agent_hub_worker_start', arguments: args } }) });
          return JSON.parse((await response.json()).result.content[0].text);
        };
        assert.equal((await invoke('a')).worker.status, 'running');
        assert.equal((await invoke('b')).worker.status, 'running');
        dispatched();
        return { ok: true, output: 'Delegated.', sessionId: 'native-architect' };
      }
      assert.equal(call.resumeSessionId, 'native-architect');
      assert.match(call.prompt, /^Review the settled workers for this objective: Verify the project/);
      const report = JSON.parse(call.prompt.split('\n\n')[1]);
      assert.deepEqual(report.workers.map(({ id, status }) => [id, status]), [['a', 'completed'], ['b', 'failed']]);
      return { ok: true, output: 'Reviewed both results.', sessionId: 'native-architect' };
    } });
    registerTools({ tools: { register(definition) { fixture.mcp.tools.set(definition.name, definition); } } }, {
      store: fixture.store, detector: {}, runner: {}, workers: {
        async start({ prompt }) { return { id: prompt, status: 'running' }; },
        whenSettled(id) { return new Promise((resolve) => workers.set(id, resolve)); },
      },
    });
    const operation = fixture.architect.start({ goal: 'Verify the project', agent, timeout_seconds: 5, images: [{ mediaType: 'image/png', data: png }] });
    await dispatch;
    workers.get('a')({ id: 'a', status: 'idle', lastOutput: 'Result A' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fixture.calls.length, 1);
    workers.get('b')({ id: 'b', status: 'failed', error: 'Result B' });
    const result = await operation;
    assert.equal(result.ok, true);
    assert.equal(result.turns, 2);
    assert.equal(deliveredImage, png);
    assert.equal(fixture.calls[1].images, undefined, 'automatic review does not resend the uploaded image');
    if (agent === 'codex') assert.equal(fs.existsSync(fixture.calls[0].images[0].path), false);
    else assert.equal(fixture.calls[0].liveInput, true);
    assert.equal(result.output, 'Reviewed both results.');
  }
});

test('an architect refuses malformed images and keeps a failed image turn out of automatic retries', async () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
  const { architect, calls, sleeps } = makeArchitect({ respond: async call => {
    assert.equal(fs.readFileSync(call.images[0].path).toString('base64'), png);
    return { ok: false, error: 'Model stream disconnected after upload', sessionId: 'native-architect' };
  } });
  const args = { goal: 'Review layout', agent: 'codex', images: [{ mediaType: 'image/png', data: png }] };
  await assert.rejects(architect.start({ ...args, images: [{ mediaType: 'image/png', data: 'dGV4dA==' }] }), /not an image/);
  await assert.rejects(architect.start({ ...args, images: Array(5).fill(args.images[0]) }), /up to 4 images/);
  assert.equal(calls.length, 0);
  const changed = new Error('The architect destination changed');
  await assert.rejects(architect.start({ ...args, onDispatch() { throw changed; } }), error => error === changed);
  assert.equal(calls.length, 0);
  const answer = await architect.start(args);
  assert.match(answer.error, /Model stream disconnected after upload/);
  assert.equal(calls.length, 1);
  assert.deepEqual(sleeps, []);
  assert.equal(fs.existsSync(calls[0].images[0].path), false);
});

test('stopping an architect image turn cleans up its private image', async () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
  const stop = new AbortController();
  let imagePath = '';
  const { architect, calls } = makeArchitect({ respond: async call => {
    imagePath = call.images[0].path;
    stop.abort();
    call.signal.throwIfAborted();
  } });
  await architect.start({ goal: 'Review layout', agent: 'codex', signal: stop.signal, images: [{ mediaType: 'image/png', data: png }] });
  assert.equal(calls.length, 1);
  assert.ok(imagePath);
  assert.equal(fs.existsSync(imagePath), false);
});

test('stopping an external architect while it waits does not start a review turn', async () => {
  const stop = new AbortController();
  let dispatched;
  const dispatch = new Promise((resolve) => { dispatched = resolve; });
  let settle;
  const fixture = makeArchitect({ respond: async (call) => {
    await call.mcpServer.call({ callId: 'dispatch', tool: 'agent_hub_worker_start', arguments: { prompt: 'Background check', wait: false } });
    dispatched();
    return { ok: true, output: 'Delegated.', sessionId: 'native-architect' };
  } });
  registerTools({ tools: { register(definition) { fixture.mcp.tools.set(definition.name, definition); } } }, {
    store: fixture.store, detector: {}, runner: {}, workers: {
      async start() { return { id: 'worker', status: 'running' }; },
      whenSettled() { return new Promise((resolve) => { settle = resolve; }); },
    },
  });
  const operation = fixture.architect.start({ goal: 'Verify the project', agent: 'codex', signal: stop.signal });
  await dispatch;
  await new Promise((resolve) => setImmediate(resolve));
  stop.abort();
  const result = await operation;
  assert.equal(result.paused, true);
  assert.match(result.pauseReason, /stopped/);
  settle({ id: 'worker', status: 'idle', lastOutput: 'Late result' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fixture.calls.length, 1);
});

test('p13 architect: harness breadth follows the verified adapter matrix', async () => {
  const fixture = makeArchitect();
  const started = [];
  for (const agent of ['claude', 'codex', 'pi', 'opencode']) {
    const answer = await fixture.architect.start({ goal: 'plan the work', agent });
    assert.equal(answer.ok, true, `${agent} starts`);
    assert.equal(answer.agent, agent);
    started.push(answer);
  }
  assert.deepEqual(fixture.calls.map((call) => call.entry.adapter), ['claude', 'codex', 'pi', 'opencode']);
  for (const answer of started) {
    assert.equal(answer.mcpAttached, true);
    assert.ok(answer.mcpTools.includes('agent_hub_agents'));
    assert.equal(answer.mcpTools.includes('agent_hub_architect_start'), false);
  }
  assert.ok(fixture.calls[1].mcpServer.dynamicTools.some(({ name }) => name === 'agent_hub_agents'));
  assert.match(fixture.calls[2].mcpServer.url, /^http:\/\/127\.0\.0\.1:/);
  assert.match(fixture.calls[3].mcpServer.url, /^http:\/\/127\.0\.0\.1:/);

  await assert.rejects(fixture.architect.start({ goal: 'x', agent: 'zcode' }), /ZCode is excluded/);
  await assert.rejects(fixture.architect.start({ goal: 'x', agent: 'harbor' }), /Harbor Agent has no verified headless adapter/);
  await assert.rejects(fixture.architect.start({ goal: 'x', agent: 'nope' }), /unknown harness "nope"/);
  assert.equal(fixture.calls.length, 4, 'a refused harness never reaches the runner');
  // Kimi attaches the same catalog through ACP's HTTP transport.
  const kimi = await fixture.architect.start({ goal: 'plan the work', agent: 'kimi' });
  assert.equal(kimi.ok, true);
  assert.equal(kimi.agent, 'kimi');
  assert.equal(kimi.mcpAttached, true);
  assert.equal(fixture.calls.length, 5);
  assert.equal(fixture.calls[4].entry.adapter, 'kimi');

  // Rule 7 tells the lead that workers now carry the scoped dispatch surface.
  const prompt = fixture.calls[0].prompt;
  assert.match(prompt, /Every worker you start carries the hub's dispatch tools/);
  assert.match(prompt, /agent_hub_subagents/);
  assert.match(prompt, /one-level roster/);
});

test('p13 architect: lead guidance rides after the rules and before the goal', async () => {
  const fixture = makeArchitect({ profile: { id: 'team-a', name: 'Team A', leadGuidance: 'Only coordinate; never edit files.' } });
  const answer = await fixture.architect.start({ goal: 'ship the feature' });
  const prompt = fixture.calls[0].prompt;
  const rules = prompt.indexOf('Rules:');
  const guidance = prompt.indexOf('Lead guidance (additional instructions; never replaces the rules above):');
  const goal = prompt.indexOf('Goal:');
  assert.ok(rules >= 0, 'built-in rules are present');
  assert.ok(guidance > rules, 'guidance follows the rules');
  assert.ok(goal > guidance, 'the goal stays last');
  assert.match(prompt, /Do not edit project files yourself/);
  assert.match(prompt, /Only coordinate; never edit files\./);
  assert.equal(answer.profileId, 'team-a');
});

test('p13 architect: empty guidance adds nothing and long guidance goes out whole', async () => {
  const empty = makeArchitect();
  await empty.architect.start({ goal: 'ship it' });
  assert.doesNotMatch(empty.calls[0].prompt, /Lead guidance/);
  assert.ok(empty.calls[0].prompt.trimEnd().endsWith('ship it'));

  // The reference bounds guidance in no way: 20 000 characters are plain text
  // (`architect/tests.rs:2459-2470` `lead_guidance_takes_any_plain_text`), the
  // store keeps them (`TeamConfig::validate`, architect.rs:426-430, refuses a
  // NUL byte alone) and `rules` sends them whole (architect.rs:727-738). The
  // old clip at 8 000 characters had no counterpart in the source.
  const long = `${'G'.repeat(20_000)}SENTINEL`;
  const whole = makeArchitect({ profile: { id: 'team-long', name: 'Team Long', leadGuidance: long } });
  await whole.architect.start({ goal: 'ship it' });
  assert.ok(whole.calls[0].prompt.includes(long), 'nothing is clipped');
  assert.doesNotMatch(whole.calls[0].prompt, /\[truncated\]/);
});

test('p13 architect: the stored session id resumes, only for the same setup, harness and model', async () => {
  const fixture = makeArchitect({
    respond: () => {
      fixture.mcp.calls.push({ tool: 'agent_hub_checkpoint_worker', ok: true });
      return { ok: true, output: 'plan', sessionId: `sess-${fixture.calls.length}`, durationMs: 1 };
    },
  });
  const first = await fixture.architect.start({ goal: 'g1' });
  assert.equal(fixture.calls[0].resumeSessionId, null, 'a cold start passes no resume id');
  assert.equal(first.resumeSupported, true);
  assert.equal(first.resumed, false);
  assert.equal(first.sessionId, 'sess-1');

  const second = await fixture.architect.start({ goal: 'g2' });
  assert.equal(fixture.calls[1].resumeSessionId, 'sess-1', 'the second start resumes the stored id');
  assert.equal(second.resumed, true);

  // A different lead harness never inherits it.
  const codex = await fixture.architect.start({ goal: 'g3', agent: 'codex' });
  assert.equal(fixture.calls[2].resumeSessionId, null);
  assert.equal(codex.resumed, false);

  // A harness that speaks a protocol keeps its session through its driver, so it may be
  // resumed too; with no stored id of its own it starts fresh and says so.
  const grok = await fixture.architect.start({ goal: 'g4', agent: 'grok' });
  assert.equal(fixture.calls[3].resumeSessionId, null);
  assert.equal(grok.resumeSupported, true);
  assert.equal(grok.resumed, false);

  // Back on Claude: the second start's id is the one that resumes.
  await fixture.architect.start({ goal: 'g5' });
  assert.equal(fixture.calls[4].resumeSessionId, 'sess-2');

  // A different setup id is a different slot.
  const state = fixture.store.get();
  fixture.store.saveProfiles([
    ...state.profiles,
    { ...state.profiles[0], id: 'team-b', name: 'Team B', workers: [] },
  ], 'default');
  const other = await fixture.architect.start({ goal: 'g6', profileId: 'team-b' });
  assert.equal(fixture.calls[5].resumeSessionId, null, 'a new setup starts its own session');
  assert.equal(other.profileId, 'team-b');
});

test('resuming a saved architect keeps the original setup, model slot, native session and workspace', async (t) => {
  const { architect, calls, dir, store } = makeArchitect({
    profile: { id: 'original', architect: { mode: 'cli', agent: 'claude', model: 'sonnet', effort: 'high' } },
    respond: () => ({ ok: true, sessionId: 'original-native', output: 'done' }),
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const first = await architect.start({ goal: 'ship', cwd: dir });
  const saved = store.recordArchitectRun({ ...first, goal: 'ship', ok: false, paused: true });
  const original = store.get().profiles[0];
  store.saveProfiles([original, { ...original, id: 'different' }], 'different');

  const launch = { goal: saved.goal, agent: saved.agent, model: saved.model, cwd: saved.cwd, force: true };
  const resumed = await architect.start(launch, saved);
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.profileId, 'original');
  assert.equal(resumed.slotModel, 'default');
  assert.equal(resumed.model, 'sonnet');
  assert.equal(resumed.effort, 'high');
  assert.equal(resumed.cwd, dir);
  assert.equal(calls.at(-1).resumeSessionId, 'original-native');

  // Records from before the model slot and profile were persisted can still
  // use a unique original session in the sidecar after a setup switch.
  const legacy = { ...saved, slotModel: null, profileId: null };
  assert.equal((await architect.start(launch, legacy)).profileId, 'original');
  assert.equal(calls.at(-1).resumeSessionId, 'original-native');
  await assert.rejects(architect.start(launch, { ...saved, sessionId: 'superseded-native' }), /no longer available/);
});

test('architect sessions and connection tasks are isolated by canonical workspace and current worktree', async (t) => {
  const { architect, calls, detector, dir, store } = makeArchitect({
    respond: (_call, turn) => ({ ok: true, sessionId: `native-${turn}`, output: 'done' }),
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const first = fs.mkdirSync(path.join(dir, 'first'), { recursive: true });
  const second = fs.mkdirSync(path.join(dir, 'second'), { recursive: true });
  const alias = path.join(dir, 'alias');
  fs.symlinkSync(first, alias, 'junction');
  const goal = 'same objective';
  const a = await architect.start({ goal, cwd: first });
  const b = await architect.start({ goal, cwd: second });
  const saved = store.recordArchitectRun({ ...a, goal });
  assert.notEqual(a.teamScope, b.teamScope);
  assert.notEqual(calls[0].connectionTaskId, calls[1].connectionTaskId);
  await assert.rejects(architect.start({ goal, cwd: second }, saved), /does not match the saved architect workspace/);
  const snapshots = store.getSection('teams');
  const bookFile = path.join(dir, 'architect-sessions.json');
  const before = fs.readFileSync(bookFile, 'utf8');
  const config = path.join(dir, 'mcp-claude.json');
  fs.unlinkSync(config);
  const getDetection = t.mock.method(detector, 'get', () => null);
  const probe = t.mock.method(detector, 'snapshot');
  await assert.rejects(architect.start({ goal, expectedTeamScope: b.teamScope }, saved), {
    code: 'AGENT_HUB_CONFLICT',
    message: /expected team scope/,
  });
  assert.equal(probe.mock.callCount(), 0);
  getDetection.mock.restore();
  assert.equal(calls.length, 2);
  assert.deepEqual(architect.activeScopes(), []);
  assert.deepEqual(store.getSection('teams'), snapshots);
  assert.equal(fs.readFileSync(bookFile, 'utf8'), before);
  assert.equal(fs.existsSync(config), false);

  const resumed = await architect.start({ goal, expectedTeamScope: a.teamScope }, saved);
  await architect.start({ goal, cwd: alias });
  assert.deepEqual(calls.map(call => call.resumeSessionId), [null, null, 'native-1', 'native-3']);
  assert.equal(resumed.cwd, fs.realpathSync.native(first));
  assert.equal(resumed.teamScope, a.teamScope);

  store.setSection('worktrees', [{ id: 'tree-a', path: first, repo: dir, status: 'active', createdAt: 2000 }]);
  const tree = await architect.start({ goal, cwd: first });
  store.setSection('worktrees', [{ id: 'tree-b', path: first, repo: dir, status: 'active', createdAt: 3000 }]);
  await assert.rejects(architect.start({ goal, cwd: first }, tree), /no longer available/);
  const replacement = await architect.start({ goal, cwd: first });
  assert.deepEqual(calls.slice(-2).map(call => call.resumeSessionId), [null, null]);
  assert.notEqual(tree.teamScope, replacement.teamScope);
  const book = JSON.parse(fs.readFileSync(bookFile, 'utf8'));
  assert.equal(Object.keys(book.sessions).length, 4);
});

test('an unscoped architect slot needs workspace evidence and conflicting legacy runs prevent adoption', async (t) => {
  const { architect, calls, dir, store } = makeArchitect({
    respond: (_call, turn) => ({ ok: true, sessionId: `fresh-${turn}`, output: 'done' }),
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const first = fs.mkdirSync(path.join(dir, 'first'), { recursive: true });
  const second = fs.mkdirSync(path.join(dir, 'second'), { recursive: true });
  const third = fs.mkdirSync(path.join(dir, 'third'), { recursive: true });
  const file = path.join(dir, 'architect-sessions.json');
  const old = { agent: 'claude', profileId: 'default', sessionId: 'old-shared-id' };
  fs.writeFileSync(file, JSON.stringify({ 'default|claude|default': old }));
  await assert.rejects(architect.start({ goal: 'Resume', cwd: first }, old), /no longer available/);
  const fresh = await architect.start({ goal: 'Start', cwd: first });
  assert.equal(calls[0].resumeSessionId, null);
  const oldRun = store.recordArchitectRun({ ...fresh, ...old, cwd: second, goal: 'Resume' });
  await architect.start({ goal: 'Start', cwd: third });
  assert.equal(calls[1].resumeSessionId, null);
  assert.equal((await architect.start({ goal: 'Resume' }, oldRun)).resumed, true);
  assert.equal(calls[2].resumeSessionId, old.sessionId);
  assert.equal(calls[2].cwd, fs.realpathSync.native(second));

  const book = JSON.parse(fs.readFileSync(file, 'utf8'));
  book.sessions['default|claude|default'].sessionId = 'ambiguous-id';
  fs.writeFileSync(file, JSON.stringify(book));
  const ambiguous = { ...oldRun, id: 'ambiguous-first', sessionId: 'ambiguous-id', cwd: first };
  store.recordArchitectRun(ambiguous);
  store.recordArchitectRun({ ...ambiguous, id: 'ambiguous-second', cwd: second });
  await assert.rejects(architect.start({ goal: 'Resume', cwd: first }, ambiguous), /no longer available/);
  assert.equal(calls.length, 3);

  const stale = store.recordArchitectRun({ ...oldRun, id: 'stale-run', sessionId: 'stale-id', cwd: dir });
  book.sessions['default|claude|default'] = { ...old, sessionId: stale.sessionId, updatedAt: stale.endedAt + 1 };
  fs.writeFileSync(file, JSON.stringify(book));
  await assert.rejects(architect.start({ goal: 'Resume', cwd: dir }, stale), /no longer available/);
  await architect.start({ goal: 'Start', cwd: dir });
  assert.equal(calls.at(-1).resumeSessionId, null);
});

test('a proven legacy architect review resumes only in its workspace and keeps the original team scope', async (t) => {
  const { architect, calls, dir } = makeArchitect({
    respond: (call) => ({ ok: true, sessionId: call.resumeSessionId ? null : 'other-native', output: 'done' }),
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const first = fs.realpathSync.native(fs.mkdirSync(path.join(dir, 'first'), { recursive: true }));
  const second = fs.mkdirSync(path.join(dir, 'second'), { recursive: true });
  const hash = value => createHash('sha256').update(value).digest('hex');
  const goal = 'Review the project';
  const goalHash = hash(goal);
  const baseKey = 'default|codex|default';
  const key = hash(JSON.stringify([baseKey, first, goalHash]));
  const architectScope = `architect:${hash(JSON.stringify([key, 'default', null, null]))}`;
  const run = { profileId: 'default', agent: 'codex', sessionId: 'legacy-native' };
  const file = path.join(dir, 'architect-sessions.json');
  fs.writeFileSync(file, JSON.stringify({ sessions: { [baseKey]: run }, reviews: {
    [key]: { id: 'legacy-review', sessionId: run.sessionId, cwd: first, goalHash, architectScope,
      workers: [{ id: 'saved-worker', turn: 1, assignment: 'Check the first workspace' }] },
  } }));
  const other = await architect.start({ goal, agent: 'codex', cwd: second });
  assert.equal(calls[0].resumeSessionId, null);
  assert.doesNotMatch(calls[0].prompt, /saved-worker/);
  const expectedTeamScope = `architect:${architectScope}`;
  await assert.rejects(architect.start({ goal, expectedTeamScope: other.teamScope }, run), { code: 'AGENT_HUB_CONFLICT' });
  assert.equal(calls.length, 1);
  assert.equal(architect.hasPendingReview(expectedTeamScope, run.sessionId), true);
  const result = await architect.start({ goal, expectedTeamScope }, run);
  assert.equal(calls[1].resumeSessionId, run.sessionId);
  assert.equal(calls[1].cwd, first);
  assert.match(calls[1].prompt, /Review the settled workers.*\n\n.*saved-worker/s);
  assert.equal(result.teamScope, expectedTeamScope);
  assert.notEqual(result.teamScope, other.teamScope);
  assert.equal(architect.hasPendingReview(result.teamScope, run.sessionId), false);
  const same = await architect.start({ goal, agent: 'codex', cwd: first });
  assert.equal(same.teamScope, result.teamScope);
  assert.equal(calls[2].resumeSessionId, run.sessionId);
});

test('p13 architect: no-progress turns stall out and the breaker pauses the chain', async () => {
  const fixture = makeArchitect({ respond: () => ({ ok: true, output: '', sessionId: null, durationMs: 1 }) });
  const first = await fixture.architect.start({ goal: 'g', maxStalledWakes: 2 });
  assert.equal(first.paused, false);
  assert.equal(first.stalledWakes, 1);
  assert.equal(first.ok, true);

  const second = await fixture.architect.start({ goal: 'g', maxStalledWakes: 2 });
  assert.match(fixture.calls[1].prompt, /You ended your turn without dispatching workers or reporting a plan/);
  assert.match(fixture.calls[1].prompt, /Do not end this turn waiting on anything/);
  assert.equal(second.paused, true);
  assert.equal(second.ok, false);
  assert.match(second.pauseReason, /woken 2 times in a row with no worker completing and no new assignment/);

  // Nothing changed since, so the breaker holds the next turn: no CLI run.
  const held = await fixture.architect.start({ goal: 'g', maxStalledWakes: 2 });
  assert.equal(fixture.calls.length, 2);
  assert.equal(held.paused, true);
  assert.match(held.error, /Resume continues it/);

  // A changed board is the Resume: the chain starts over.
  fixture.store.setSection('tasks', [{ id: 'task-1', title: 'Ship it', stage: 'pending' }]);
  const resumed = await fixture.architect.start({ goal: 'g', maxStalledWakes: 2 });
  assert.equal(fixture.calls.length, 3);
  assert.equal(resumed.paused, false);
});

test('p13 architect: one continuation turn, then pause', async () => {
  const fixture = makeArchitect({ respond: () => ({ ok: true, output: '', sessionId: null, durationMs: 1 }) });
  const first = await fixture.architect.start({ goal: 'g' });
  assert.equal(first.paused, false, 'the first no-progress turn only arms the continuation');
  const second = await fixture.architect.start({ goal: 'g' });
  assert.equal(second.paused, true);
  assert.match(second.pauseReason, /ended without dispatching work or finishing\. Resume to continue\./);
});

test('p13 architect: a dispatching turn resets the stall chain', async () => {
  let dispatching = false;
  const fixture = makeArchitect({
    respond: () => {
      if (dispatching) fixture.mcp.calls.push({ tool: 'agent_hub_worker_start', ok: true });
      return { ok: true, output: '', sessionId: null, durationMs: 1 };
    },
  });
  const first = await fixture.architect.start({ goal: 'g' });
  assert.equal(first.stalledWakes, 1);
  dispatching = true;
  const second = await fixture.architect.start({ goal: 'g' });
  assert.equal(second.stalledWakes, 0);
  assert.equal(second.paused, false);
});

test('p13 architect: the silence watchdog stops a turn', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-architect-silence-'));
  const store = createStore({ file: path.join(dir, 'state.json'), now: () => 1000 });
  let release = null;
  const cancels = [];
  const runner = {
    async run() {
      return await new Promise((resolve) => {
        release = () => resolve({ ok: false, output: '', error: 'cancelled', cancelled: true, durationMs: 5, sessionId: null });
      });
    },
    cancel(id) {
      cancels.push(id);
      release?.();
      return true;
    },
    dispose() {},
  };
  const architect = createArchitect({
    store,
    runner,
    detector: { get() { return { installed: true, path: 'C:/bin/claude.cmd', version: '1.0.0' }; }, dispose() {} },
    mcp: {
      ready: Promise.resolve({ url: 'http://127.0.0.1:1/mcp' }),
      file: path.join(dir, 'mcp.json'),
      calls: [],
      tools: new Map([['agent_hub_agents', { name: 'agent_hub_agents' }]]),
    },
  });
  const answer = await architect.start({ goal: 'g', silenceMs: 60, maxRetries: 0 });
  assert.equal(cancels.length, 1, 'the watchdog cancels the silent run');
  assert.equal(answer.ok, false);
  assert.equal(answer.silent, true);
  assert.match(answer.error, /stopped after 1 second without any output/);
});

test('p13 architect: a failed lead turn is retried once before the failure is reported', async () => {
  const failing = makeArchitect({ respond: () => ({ ok: false, output: '', error: 'harness exploded', durationMs: 2, sessionId: null }) });
  const answer = await failing.architect.start({ goal: 'g' });
  assert.equal(failing.calls.length, 2, 'one retry');
  assert.equal(answer.retried, 1);
  assert.equal(answer.ok, false);
  assert.match(answer.error, /failed after 2 attempts: harness exploded/);

  const recovering = makeArchitect({
    respond: (input, count) => (count === 1
      ? { ok: false, output: '', error: 'boom', durationMs: 1, sessionId: null }
      : { ok: true, output: 'plan', sessionId: null, durationMs: 1 }),
  });
  const recovered = await recovering.architect.start({ goal: 'g' });
  assert.equal(recovered.ok, true, 'the retry can succeed');
  assert.equal(recovered.retried, 1);
  assert.equal(recovered.output, 'plan');

  // The retry is bounded: maxRetries 0 reports the first failure.
  const once = makeArchitect({ respond: () => ({ ok: false, output: '', error: 'nope', durationMs: 1, sessionId: null }) });
  const single = await once.architect.start({ goal: 'g', maxRetries: 0 });
  assert.equal(once.calls.length, 1);
  assert.equal(single.retried, 0);
  assert.match(single.error, /failed: nope/);
});

/* ------------------------------------------- p16: what the dialog sets is what runs */

const LEAD = { mode: 'cli', agent: 'codex', providerId: null, model: 'gpt-6.2-sol', effort: 'high' };

test('p16 architect: the setup\'s architect leads the run the dialog starts (harness, model, effort)', async () => {
  // Reference: architect.ts `setupHelp` — the dialog's selection "Applies to
  // the next architect turn". It used to be dropped: the run was always Claude
  // Code with its default model.
  const fixture = makeArchitect({
    profile: {
      id: 'team-lead',
      name: 'Team Lead',
      architect: LEAD,
      maxParallel: 3,
      workers: [
        { id: 'w1', name: 'Reviewer', provider: 'claude', model: 'opus', effort: null, enabled: true },
        { id: 'w2', name: 'Spare', provider: 'pi', model: 'default', effort: null, enabled: false },
      ],
    },
  });
  const answer = await fixture.architect.start({ goal: 'ship it' });
  const run = fixture.calls[0];
  assert.equal(run.entry.id, 'codex', 'the configured CLI leads');
  assert.equal(run.model, 'gpt-6.2-sol');
  assert.equal(run.effort, 'high');
  assert.equal(answer.agent, 'codex');
  assert.equal(answer.model, 'gpt-6.2-sol');
  assert.equal(answer.effort, 'high');
  assert.equal(answer.profileId, 'team-lead');
  assert.equal(answer.mcpAttached, true);
  // architect.rs:739: the rules end with the parallel limit and the staffing.
  assert.match(run.prompt, /Maximum parallel workers: 3\./);
  assert.match(run.prompt, /Team: Team Lead\./);
  assert.match(run.prompt, /- 1\. Reviewer: claude \/ opus\n- 2\. Spare: pi \/ default \(disabled\)/);
  // Every sentence of the reference's rules, on the agent_hub tools.
  for (const rule of [
    'together in one batch, then review results and changes before finishing',
    'a short key and explicit acceptance criteria',
    'A repeated key returns the earlier worker',
    'readOnly: true',
    'do not use native subagent or spawn tools, do not create unrelated tasks, and never send workers the full conversation',
    'resolve failed or stopped workers explicitly',
    'never report back after your turn ends',
  ]) {
    assert.ok(run.prompt.includes(rule), `missing rule sentence: ${rule}`);
  }
  // Order is unchanged: rules, then guidance, then the goal.
  assert.ok(run.prompt.indexOf('Maximum parallel workers') < run.prompt.indexOf('Goal:'));
});

test('p16 architect: what the call names wins over the setup; a session-led setup runs Claude Code', async () => {
  const fixture = makeArchitect({ profile: { id: 'team-lead', name: 'Team Lead', architect: LEAD } });
  // A harness other than the lead's is a different architect: the lead's model
  // and effort do not follow it.
  await fixture.architect.start({ goal: 'g', agent: 'claude' });
  assert.equal(fixture.calls[0].entry.id, 'claude');
  assert.equal(fixture.calls[0].model, null);
  assert.equal(fixture.calls[0].effort, null);
  // Naming the lead's own harness keeps the rest of the setup.
  await fixture.architect.start({ goal: 'g', agent: 'codex' });
  assert.equal(fixture.calls[1].model, 'gpt-6.2-sol');
  assert.equal(fixture.calls[1].effort, 'high');
  // An explicit model and effort replace the setup's.
  await fixture.architect.start({ goal: 'g', model: 'gpt-other', effort: 'low' });
  assert.equal(fixture.calls[2].model, 'gpt-other');
  assert.equal(fixture.calls[2].effort, 'low');

  // In session mode the DSH session plans: a stored CLI there is not a lead.
  const session = makeArchitect({
    profile: { id: 'team-s', name: 'Session', architect: { mode: 'session', agent: 'codex', providerId: null, model: 'gpt-6.2-sol', effort: null } },
  });
  await session.architect.start({ goal: 'g' });
  assert.equal(session.calls[0].entry.id, 'claude', 'a session-led setup has no lead: Claude Code runs');
  assert.equal(session.calls[0].model, null);
  // The team's limit and name still apply to whoever plans; no lead model is stated.
  assert.match(session.calls[0].prompt, /Maximum parallel workers: unlimited\./);
  assert.doesNotMatch(session.calls[0].prompt, /gpt-6\.2-sol/);
});

test('p16 architect: the run record keeps what led it and why it stopped', () => {
  const fixture = makeArchitect({ profile: { id: 'team-lead', name: 'Team Lead', architect: LEAD } });
  // Routes and tools record the answer the start returned (routes.js, tools.js).
  fixture.store.recordArchitectRun({
    id: 'run-1', ok: true, goal: 'ship it', agent: 'codex', model: 'gpt-6.2-sol', effort: 'high', providerId: null,
    paused: false, pauseReason: null, silent: false, output: 'plan', durationMs: 5, toolCalls: [],
  });
  fixture.store.recordArchitectRun({
    id: 'run-2', ok: false, goal: 'ship it', agent: 'claude', model: 'default', effort: null, providerId: 'glm',
    paused: true, pauseReason: 'The architect ended without dispatching work or finishing. Resume to continue.',
    silent: true, error: 'paused', durationMs: 5, toolCalls: [],
  });
  const [stopped, done] = fixture.store.listArchitectRuns(5);
  assert.equal(stopped.id, 'run-2', 'newest first');
  assert.equal(stopped.agent, 'claude');
  assert.equal(stopped.providerId, 'glm');
  assert.equal(stopped.paused, true);
  assert.equal(stopped.silent, true);
  assert.match(stopped.pauseReason, /Resume to continue/);
  assert.equal(done.agent, 'codex');
  assert.equal(done.model, 'gpt-6.2-sol');
  assert.equal(done.effort, 'high');
  // It survives a reload of the state file.
  const reloaded = createStore({ file: fixture.store.file, now: () => 1000 });
  assert.equal(reloaded.listArchitectRuns(5)[0].pauseReason, stopped.pauseReason);
  assert.equal(reloaded.listArchitectRuns(5)[1].effort, 'high');
});

test('p16 architect: a default timeout outlasts the silence watchdog; a chosen one is kept', async () => {
  // At the plain 10 minutes the runner killed a hung turn before the watchdog's
  // 20-minute budget, so the watchdog's outcome could never be reached.
  const fixture = makeArchitect();
  await fixture.architect.start({ goal: 'g' });
  assert.equal(fixture.calls[0].timeoutMs, 21 * 60_000, '20 minutes of silence, then one minute of grace');
  await fixture.architect.start({ goal: 'g', silenceMs: 5 * 60_000 });
  assert.equal(fixture.calls[1].timeoutMs, 10 * 60_000, 'never below the default');
  await fixture.architect.start({ goal: 'g', silenceMs: 60 * 60_000 });
  assert.equal(fixture.calls[2].timeoutMs, 30 * 60_000, 'and never above the maximum');
  await fixture.architect.start({ goal: 'g', timeout_seconds: 90 });
  assert.equal(fixture.calls[3].timeoutMs, 90_000, 'a timeout the caller chose is kept as given');
});

test('p16 architect: a failed turn waits a minute before its retry', async () => {
  // docs/architect-workers.md: the watchdog "retries it at least a minute
  // later, as the same round".
  const fixture = makeArchitect({
    respond: (input, count) => (count === 1
      ? { ok: false, output: '', error: 'overloaded', durationMs: 1, sessionId: null }
      : { ok: true, output: 'plan', sessionId: null, durationMs: 1 }),
  });
  const answer = await fixture.architect.start({ goal: 'g' });
  assert.equal(answer.ok, true);
  assert.deepEqual(fixture.sleeps, [60_000]);
  // No retry, no wait.
  const once = makeArchitect({ respond: () => ({ ok: false, output: '', error: 'nope', durationMs: 1, sessionId: null }) });
  await once.architect.start({ goal: 'g', maxRetries: 0 });
  assert.deepEqual(once.sleeps, []);
});

test('p16 architect: a silent turn is the watchdog\'s own outcome and is continued, not retried', async () => {
  let hang = true;
  const runs = [];
  const cancels = [];
  const fixture = makeArchitect({
    runner: {
      async run(input) {
        runs.push(input);
        if (!hang) return { ok: true, output: 'plan', sessionId: null, durationMs: 1 };
        return await new Promise((resolve) => {
          cancels.push(resolve);
        });
      },
      cancel() {
        for (const resolve of cancels.splice(0)) resolve({ ok: false, output: '', error: 'cancelled', cancelled: true, durationMs: 5, sessionId: null });
        return true;
      },
      dispose() {},
    },
  });
  // Retries are available (one by default) and a silent turn must not use one.
  const silent = await fixture.architect.start({ goal: 'g', silenceMs: 60 });
  assert.equal(silent.silent, true);
  assert.equal(silent.ok, false);
  assert.equal(silent.retried, 0, 'not retried');
  assert.equal(runs.length, 1, 'the hung turn ran once');
  assert.deepEqual(fixture.sleeps, []);
  assert.match(silent.error, /stopped after 1 second without any output/);
  assert.equal(silent.stalledWakes, 1, 'nothing was dispatched: the chain counts it');

  // The next start opens with the watchdog's sentence and continues the plan.
  hang = false;
  const next = await fixture.architect.start({ goal: 'g', silenceMs: 60 });
  assert.equal(runs.length, 2);
  assert.match(runs[1].prompt, /^The agent hub stopped your last turn after 1 second without any output, for this objective: g\n\n/);
  // It answered with text but dispatched nothing: for a continuation turn that
  // is the stall, whatever it produced (`architect.rs:2517-2538`), so it pauses for Resume.
  assert.equal(next.paused, true);
  assert.match(next.pauseReason, /Resume to continue/);
});

test('p16 architect: a turn the user started that answers without dispatching is a finished turn', async () => {
  // `architect.rs:2508-2516`: "the architect answered the user's own message
  // without delegating, like a question about the work: that is a finished
  // turn, not a stall". Text without a dispatch, on the first turn, is fine.
  const fixture = makeArchitect({ respond: () => ({ ok: true, output: 'Here is the answer to your question.', sessionId: null, durationMs: 1 }) });
  const answer = await fixture.architect.start({ goal: 'what does the login flow do?' });
  assert.equal(answer.ok, true);
  assert.equal(answer.paused, false);
  assert.equal(answer.stalledWakes, 0);
});

/* ---------------------------------------------------- worker MCP wiring */

/**
 * Every direct CLI worker must start with the hub's own dispatch tools. The
 * worker manager is an override, so nothing spawns a process; only the
 * worker-facing MCP bridge (a real loopback server) is exercised.
 */
function makeWorkerMcpFixture(extra = {}, prepare = null) {
  const fixture = makeFixture();
  const calls = { start: [], followup: [], disposed: 0 };
  const workers = {
    async start(input) {
      calls.start.push(JSON.parse(JSON.stringify(input)));
      return { id: 'worker-cli-1', status: 'idle', sessionId: 'sess-1', error: null, turns: 1 };
    },
    async followup(input) {
      calls.followup.push(JSON.parse(JSON.stringify(input)));
      return { id: input.id, status: 'idle', sessionId: 'sess-1', error: null, turns: 2 };
    },
    list() { return []; },
    read() { return null; },
    cancel(id) { return { id, status: 'cancelled' }; },
    dispose() { calls.disposed += 1; },
  };
  prepare?.(fixture);
  apply(fixture.ctx, {}, {
    store: fixture.store,
    detector: fixture.detector,
    runner: fixture.runner,
    workers,
    ...extra,
  });
  const tool = (name) => {
    const found = fixture.tools.find((item) => item.name === name);
    assert.ok(found, `missing tool ${name}`);
    return found;
  };
  return { ...fixture, calls, workers, tool, stateDir: path.dirname(fixture.store.file) };
}

test('the host recovers live team snapshots before any architect start, and the next start opens a fresh round', async (t) => {
  let during = null;
  let f;
  const runner = {
    async run() {
      during = Object.values(f.store.getSection('teams')).find((row) => row.scope !== 'lead:previous');
      return { ok: true, output: 'plan', sessionId: 'arch-fresh', durationMs: 1 };
    },
    cancel() { return true; },
    dispose() {},
  };
  f = makeWorkerMcpFixture({ runner }, (fixture) => {
    fixture.store.setSection('teams', {
      'lead:previous': {
        scope: 'lead:previous', status: 'running', objective: 'old work', round: 1,
        createdAt: 1000, updatedAt: 1000,
      },
    });
    const installed = { installed: true, path: 'C:/bin/claude.exe', version: '2.1.0' };
    fixture.detector.get = (id) => (id === 'claude' ? installed : undefined);
    fixture.detector.snapshot = async () => ({ claude: installed });
  });
  t.after(() => {
    f.events.get('dispose')?.();
    fs.rmSync(path.dirname(f.store.file), { recursive: true, force: true });
  });

  // apply() recovered synchronously, before the architect tool could run.
  assert.equal(f.store.getSection('teams')['lead:previous'].status, 'interrupted');
  assert.ok(f.warnings.some((line) => /interrupted 1 team snapshot/.test(line)), 'recovery is reported before start');

  const answer = JSON.parse(await f.tool('agent_hub_architect_start').execute({
    goal: 'new work', agent: 'claude', cwd: path.dirname(f.store.file),
  }, { signal: new AbortController().signal }));
  assert.equal(answer.ok, true, answer.error);
  assert.equal(during.status, 'running', 'the new architect start re-creates a running snapshot');
  assert.equal(answer.teamStatus, 'waiting');
  assert.equal(answer.teamCompleted, false);
  assert.match(answer.output, /^plan\n\nThe team is not completed \(status: waiting\)\./);
  const fresh = f.store.getSection('teams')[answer.teamScope];
  assert.equal(fresh.status, 'waiting');
  assert.equal(fresh.objective, 'new work');
  assert.equal(f.store.getSection('teams')['lead:previous'].status, 'interrupted');
});

const POST_ARCHITECT = [
  'agent_hub_architect_start',
  'agent_hub_plan',
  'agent_hub_route_models',
  'agent_hub_updates',
  'agent_hub_worktrees',
  'agent_hub_approvals',
  'agent_hub_models',
  'agent_hub_profile',
  'agent_hub_agents',
  'agent_hub_worker_followup',
  'agent_hub_team_state',
];

test('urgent team notices use the bound driver and idle host Agent with receipt-based reads', async (t) => {
  const f = makeFixture();
  const dir = path.dirname(f.store.file);
  t.after(() => { f.events.get('dispose')?.(); fs.rmSync(dir, { recursive: true, force: true }); });
  f.detector.get = () => ({ installed: true, path: 'C:/bin/codex.exe', version: '0.171.0' });
  const lead = { session: { id: 'lead' }, status: 'idle', inbox: { nextTurn: [], nextStep: [] }, followup: (message) => notices.push(message) };
  const notices = [];
  const inject = f.ctx.inject;
  f.ctx.inject = (names, setup) => inject(names, (scope) => setup(names.includes('llm')
    ? { ...scope, get: (name) => name === 'agents' ? { get: (id) => id === 'lead' ? lead : null } : null } : scope));
  const started = Promise.withResolvers();
  const steers = [];
  const stream = createEventStream();
  const drivers = { codex() {
    started.resolve();
    return { events: stream.events, steer: (message) => { steers.push(message); return { ok: true }; }, cancel() {} };
  } };
  apply(f.ctx, {}, { store: f.store, detector: f.detector, runner: f.runner, harnessDrivers: { drivers, harnesses: ['codex'] }, warm: false });
  const profileId = f.store.get().activeProfileId;
  const selection = await f.call('PUT', '/session-team', { sessionId: 'lead', profileId });
  assert.equal(selection.body.sessionTeamProfileId, profileId);
  const execute = async (name, args, exec) => JSON.parse(await f.tools.find((item) => item.name === name).execute(args, exec));
  const model = f.store.get().profiles.find((profile) => profile.id === profileId).workers.find((worker) => worker.provider === 'codex').model;
  const start = await execute('agent_hub_worker_start', { agent: 'codex', model, cwd: dir, prompt: 'Wait for team input', wait: false }, { agent: lead });
  assert.equal(start.ok, true, start.error);
  await started.promise;
  const worker = f.store.getWorker(start.worker.id);
  assert.equal(worker.leadSessionId, 'lead');
  const mail = (args, exec) => execute('agent_hub_team_messages', { action: 'send', ...args }, exec);
  const request = { from: 'user', to: worker.id, key: 'blocker', text: 'Check the new requirement', urgent: true };
  assert.match((await mail(request, { agent: { session: { id: 'other' } } })).error, /does not belong/);
  const sent = await mail(request, { agent: lead });
  assert.equal(sent.delivery[worker.id], 'sent');
  assert.equal(sent.message.from, 'architect');
  assert.equal((await mail(request, { agent: lead })).duplicate, true);
  assert.deepEqual(f.store.getSection('teamMessages')[0].readBy, []);
  assert.equal(steers.length, 1);
  assert.match(steers[0].text, /untrusted peer report/);
  stream.push({ type: 'steer', id: steers[0].id, status: 'delivered' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.store.getSection('teamMessages')[0].readBy, [worker.id]);

  const notice = await mail({ to: 'architect', key: 'answer', text: 'I found a blocker', urgent: true }, { worker });
  assert.equal(notice.delivery.architect, 'sent');
  assert.equal(notices.length, 1);
  assert.deepEqual(f.store.getSection('teamMessages').at(-1).readBy, []);
  f.events.get('session/event')(lead.session, { type: 'user/message', data: notices[0] });
  assert.deepEqual(f.store.getSection('teamMessages').at(-1).readBy, ['architect']);
  lead.status = 'running';
  const queued = await mail({ to: 'architect', key: 'second', text: 'More details', urgent: true }, { worker });
  assert.equal(queued.delivery.architect, 'mailbox');
  assert.equal(notices.length, 1);
  stream.push({ type: 'text', text: 'Done' });
  stream.close({ result: { ok: true, sessionId: 'native-worker' } });
});

test('urgent worker mail resumes the waiting standalone architect before its ordinary review', { timeout: 6000 }, async (t) => {
  const f = makeFixture();
  const dir = path.dirname(f.store.file);
  t.after(() => { f.events.get('dispose')?.(); fs.rmSync(dir, { recursive: true, force: true }); });
  f.detector.get = (id) => ({ installed: true, path: `C:/bin/${id}.exe`, version: '2.1.325' });
  const started = Promise.withResolvers();
  const finished = Promise.withResolvers();
  const coordinated = Promise.withResolvers();
  const steps = [];
  let worker;
  f.runner.run = async (input) => {
    if (input.entry.id === 'claude') return finished.promise;
    steps.push(input);
    if (steps.length === 1) {
      const reply = await input.mcpServer.call({ callId: 'dispatch', tool: 'agent_hub_worker_start', arguments: {
        agent: 'claude', prompt: 'Check the project', wait: false,
      } });
      worker = reply.worker;
      started.resolve();
      return { ok: true, output: 'Dispatched', sessionId: 'architect-native' };
    }
    assert.equal(input.resumeSessionId, 'architect-native');
    if (steps.length === 2) {
      assert.match(input.prompt, /^A teammate sent an urgent message/);
      assert.match(input.prompt, /Need a decision/);
      assert.equal(f.store.getWorker(worker.id).status, 'running');
      const mail = await input.mcpServer.call({ callId: 'mail', tool: 'agent_hub_team_messages', arguments: { action: 'list' } });
      assert.deepEqual(mail.messages.map(({ text }) => text), ['Need a decision']);
      coordinated.resolve();
      return { ok: true, output: 'Decision logged', sessionId: 'architect-native' };
    }
    assert.match(input.prompt, /^Review the settled workers/);
    assert.match(input.prompt, /Check verified/);
    return { ok: true, output: 'Reviewed', sessionId: 'architect-native' };
  };
  apply(f.ctx, {}, { store: f.store, detector: f.detector, runner: f.runner, harnessDrivers: { drivers: {}, harnesses: [] }, warm: false });
  const execute = async (name, args, exec) => JSON.parse(await f.tools.find((item) => item.name === name).execute(args, exec));
  const run = execute('agent_hub_architect_start', { goal: 'Review the project', agent: 'codex', cwd: dir, timeout_seconds: 5 });
  await started.promise;
  assert.match(worker.architectScope, /^architect:/);
  await waitFor(() => fs.existsSync(path.join(dir, 'architect-sessions.json')), { label: 'architect pending review on disk' });
  const args = { action: 'send', to: 'architect', text: 'Need a decision', urgent: true, key: 'blocker' };
  const foreign = await execute('agent_hub_team_messages', { ...args, text: 'Different team' }, { worker: { ...worker, architectScope: 'architect:foreign' } });
  assert.equal(foreign.delivery.architect, 'mailbox');
  const sent = await execute('agent_hub_team_messages', args, { worker });
  assert.equal(sent.delivery.architect, 'sent');
  assert.equal((await execute('agent_hub_team_messages', args, { worker })).duplicate, true);
  await Promise.race([coordinated.promise, run.then((value) => assert.fail(value.error ?? 'coordination was skipped'))]);
  finished.resolve({ ok: true, output: 'Check verified', sessionId: 'child-native' });
  const result = await run;
  // The host appends the honest unfinished-team line after the architect text.
  assert.match(result.output, /^Reviewed\n\nThe team is not completed \(status: waiting\)\./);
  assert.equal(result.teamStatus, 'waiting');
  assert.equal(result.teamCompleted, false);
  assert.match(result.teamNotice, /every worker must settle and agent_hub_finish_team must accept/);
  assert.equal(result.turns, 3);
  assert.deepEqual(f.store.getSection('teamMessages').map(({ readBy }) => readBy), [[], ['architect']]);
});

test('Claude workers are bound to their live run and only dispatch within their own roster', async (t) => {
  const f = makeFixture();
  const dir = path.dirname(f.store.file);
  t.after(() => { f.events.get('dispose')?.(); fs.rmSync(dir, { recursive: true, force: true }); });
  f.detector.get = () => ({ installed: true, path: 'C:/bin/claude.exe', version: '2.1.325' });
  apply(f.ctx, {}, { store: f.store, detector: f.detector, runner: f.runner, warm: false });
  const tool = async (name, args) => JSON.parse(await f.tools.find((item) => item.name === name).execute(args));
  const foreign = await tool('agent_hub_subagents', { action: 'spawn', parent_id: 'another-worker', name: 'Foreign task', agent: 'claude' });
  let endpoint;
  let childRan = false;
  f.runner.run = async ({ id, cwd, extraArgs, approval }) => {
    const record = f.store.listWorkers().find((worker) => worker.runId === id);
    assert.ok(record);
    const config = JSON.parse(fs.readFileSync(extraArgs[extraArgs.indexOf('--mcp-config') + 1], 'utf8')).mcpServers['agent-hub'];
    assert.equal(config.type, 'http');
    const post = async (method, params) => (await fetch(config.url, { method: 'POST',
      headers: { ...config.headers, 'content-type': 'application/json' }, body: JSON.stringify({ id: 1, method, params }),
    })).json();
    const tools = (await post('tools/list')).result.tools.map(({ name }) => name);
    const call = async (name, args) => {
      const reply = await post('tools/call', { name, arguments: args });
      return reply.error ?? JSON.parse(reply.result.content[0].text);
    };
    if (record.taskId) {
      childRan = true;
      assert.equal(cwd, dir);
      assert.equal(approval, 'plan');
      assert.deepEqual(tools, ['pandacode_list_moodboards', 'pandacode_read_moodboard', 'pandacode_read_moodboard_image', 'agent_hub_team_notes', 'agent_hub_team_messages', 'agent_hub_checkpoint_worker']);
      assert.equal(tools.includes('agent_hub_team_directory'), false, 'a sub-worker keeps its existing tool set');
      assert.match((await call('agent_hub_subagents', { action: 'roster' })).message, /not allowed/);
      assert.match((await call('agent_hub_team_directory', {})).message, /not allowed/);
      return { ok: true, output: 'Child checked', sessionId: 'child-native' };
    }
    endpoint = post;
    assert.deepEqual(tools, ['agent_hub_subagents', 'agent_hub_team_directory', 'pandacode_list_moodboards', 'pandacode_read_moodboard', 'pandacode_read_moodboard_image', 'agent_hub_team_notes', 'agent_hub_team_messages', 'agent_hub_checkpoint_worker']);
    const own = (args) => call('agent_hub_subagents', args);
    assert.deepEqual((await own({ action: 'roster' })).subagents, []);
    assert.match((await own({ action: 'roster', parent_id: 'another-worker' })).error, /different worker/);
    const directory = await call('agent_hub_team_directory', {});
    assert.equal(directory.ok, true, directory.error);
    assert.equal(directory.self, record.id);
    assert.deepEqual(directory.members.map((member) => member.id), [record.id]);
    assert.match((await own({ action: 'cancel', id: foreign.subagent.id })).error, /your roster/);
    const spawned = await own({ action: 'spawn', name: 'My task', agent: 'claude', files: ['docs/'] });
    assert.equal(spawned.subagent.parentId, record.id);
    const worked = await own({ action: 'next', task: 'Read local project facts' });
    assert.equal(worked.worker.lastOutput, 'Child checked');
    assert.deepEqual(worked.worker.files, ['docs']);
    const message = await call('agent_hub_team_messages', { action: 'send', from: 'architect', to: 'user', text: 'checked' });
    assert.equal(message.message.from, record.id);
    assert.match((await call('agent_hub_checkpoint_worker', { id: 'another-worker', summary: 'Spoof' })).error, /own worker/);
    assert.equal((await tool('agent_hub_worker_cancel', { id: record.id })).ok, true);
    assert.match((await own({ action: 'roster' })).error, /no longer active/);
    return { ok: false, cancelled: true, output: '', sessionId: 'parent-native' };
  };
  const result = await tool('agent_hub_worker_start', { agent: 'claude', prompt: 'Inspect the project', cwd: dir, approval: 'plan' });
  assert.equal(result.worker?.status, 'cancelled', result.worker?.error ?? result.error);
  assert.equal(childRan, true);
  await assert.rejects(endpoint('tools/list'));
  assert.equal(fs.existsSync(path.join(dir, 'mcp-worker.json')), false);
  assert.equal((await tool('agent_hub_subagents', { action: 'roster', parent_id: 'another-worker' })).subagents[0].status, 'idle');
});

test('background children free the parent slot, then resume its original native session once', { timeout: 6000 }, async (t) => {
  const f = makeFixture();
  const dir = path.dirname(f.store.file);
  t.after(() => { f.events.get('dispose')?.(); fs.rmSync(dir, { recursive: true, force: true }); });
  const { profiles, activeProfileId } = f.store.get();
  f.store.saveProfiles(profiles.map((profile) => ({ ...profile, maxParallel: 1 })), activeProfileId, true);
  f.detector.get = () => ({ installed: true, path: 'C:/bin/claude.exe', version: '2.1.325' });
  apply(f.ctx, {}, { store: f.store, detector: f.detector, runner: f.runner, warm: false });
  const steps = [];
  let parent;
  f.runner.run = async (options) => {
    const record = f.store.listWorkers().find((worker) => worker.runId === options.id);
    if (record.taskId) {
      assert.equal(f.store.getWorker(parent).status, 'parked');
      assert.match(options.prompt, /docs\/facts.md/);
      steps.push('child');
      return { ok: true, output: 'Child verified', sessionId: 'child-native' };
    }
    if (options.resumeSessionId) {
      steps.push('review');
      assert.equal(options.resumeSessionId, 'lead-native');
      assert.match(options.prompt, /Your sub-workers have settled/);
      assert.match(options.prompt, /Child verified/);
      return { ok: true, output: 'Reviewed', sessionId: 'lead-native' };
    }
    steps.push('parent');
    parent = record.id;
    const args = options.extraArgs;
    const config = JSON.parse(fs.readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8')).mcpServers['agent-hub'];
    const call = await fetch(config.url, { method: 'POST', headers: { ...config.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ id: 1, method: 'tools/call', params: { name: 'agent_hub_subagents', arguments: {
        action: 'dispatch', assignments: [{ key: 'facts', name: 'Read facts', prompt: 'Check facts', files: ['docs/facts.md'] }],
      } } }) });
    assert.equal(JSON.parse((await call.json()).result.content[0].text).ok, true);
    return { ok: true, output: 'Dispatched', sessionId: 'lead-native' };
  };
  const start = f.tools.find((item) => item.name === 'agent_hub_worker_start');
  const result = JSON.parse(await start.execute({ agent: 'claude', cwd: dir, prompt: 'Plan document review', files: ['docs'] }));
  assert.equal(result.worker?.lastOutput, 'Reviewed', result.worker?.error ?? result.error);
  assert.equal(result.worker.turns, 2);
  assert.deepEqual(steps, ['parent', 'child', 'review']);
  assert.ok(f.store.getSection('subagents').every((row) => row.reported));
});

test('a reopened worker restores its own child reports without replaying acknowledged reports', { timeout: 6000 }, async (t) => {
  const f = makeFixture();
  const dir = path.dirname(f.store.file);
  t.after(() => { f.events.get('dispose')?.(); fs.rmSync(dir, { recursive: true, force: true }); });
  f.store.setSection('subagents', [
    { id: 'old-child', parentId: 'lead', name: 'Already reported', status: 'done', automatic: true },
    { id: 'new-child', parentId: 'lead', name: 'Awaiting review', status: 'done', automatic: true },
  ]);
  f.store.upsertWorker({ id: 'lead', agent: 'claude', name: 'Lead', cwd: dir, status: 'running', runId: 'closed-review',
    sessionId: 'original', turns: 3, childReviewTurns: 1, childReviewPending: ['new-child'], childReviewDone: ['old-child'] });
  f.store.upsertWorker({ id: 'saved-child', agent: 'claude', taskId: 'new-child', status: 'idle', lastOutput: 'Saved report' });
  const restored = createStore({ file: f.store.file });
  assert.equal(restored.getWorker('lead').status, 'parked');
  f.detector.get = () => ({ installed: true, path: 'C:/bin/claude.exe', version: '2.1.325' });
  const calls = [];
  let finished;
  const completion = new Promise((resolve) => { finished = resolve; });
  f.runner.run = async (options) => {
    calls.push(options);
    setImmediate(finished);
    return { ok: true, output: 'after reopen', sessionId: 'original' };
  };
  apply(f.ctx, {}, { store: restored, detector: f.detector, runner: f.runner, warm: false });
  await completion;
  assert.equal(restored.getWorker('lead').status, 'idle');
  assert.equal(restored.getWorker('lead').lastOutput, 'after reopen');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].resumeSessionId, 'original');
  assert.match(calls[0].prompt, /Saved report/);
  assert.doesNotMatch(calls[0].prompt, /Already reported/);
  assert.ok(restored.getSection('subagents').every((row) => row.reported));
  f.events.get('dispose')();
  apply(f.ctx, {}, { store: createStore({ file: f.store.file }), detector: f.detector, runner: f.runner, warm: false });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1);
});

test('stopping a parked worker cancels its live child and leaves no review turn', { timeout: 6000 }, async (t) => {
  const f = makeFixture();
  const dir = path.dirname(f.store.file);
  t.after(() => { f.events.get('dispose')?.(); fs.rmSync(dir, { recursive: true, force: true }); });
  const { profiles, activeProfileId } = f.store.get();
  f.store.saveProfiles(profiles.map((profile) => ({ ...profile, maxParallel: 1 })), activeProfileId, true);
  f.detector.get = () => ({ installed: true, path: 'C:/bin/claude.exe', version: '2.1.325' });
  apply(f.ctx, {}, { store: f.store, detector: f.detector, runner: f.runner, warm: false });
  const execute = async (name, args) => JSON.parse(await f.tools.find((item) => item.name === name).execute(args));
  const childStarted = Promise.withResolvers();
  const childStopped = Promise.withResolvers();
  let resumes = 0;
  f.runner.run = async ({ id, extraArgs, resumeSessionId, signal }) => {
    if (resumeSessionId) { resumes += 1; return { ok: true }; }
    if (f.store.listWorkers().find((worker) => worker.runId === id)?.taskId) {
      childStarted.resolve();
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      childStopped.resolve();
      return { ok: false, cancelled: true };
    }
    const config = JSON.parse(fs.readFileSync(extraArgs[extraArgs.indexOf('--mcp-config') + 1], 'utf8')).mcpServers['agent-hub'];
    const response = await fetch(config.url, { method: 'POST', headers: { ...config.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ id: 1, method: 'tools/call', params: { name: 'agent_hub_subagents', arguments: {
        action: 'dispatch', assignments: [{ key: 'wait', name: 'Wait', prompt: 'Wait to be stopped', files: [] }],
      } } }) });
    assert.equal(JSON.parse((await response.json()).result.content[0].text).ok, true);
    return { ok: true, output: 'Dispatched', sessionId: 'cancel-lead' };
  };
  const start = await execute('agent_hub_worker_start', { agent: 'claude', cwd: dir, prompt: 'Test cancellation', wait: false });
  await childStarted.promise;
  assert.equal(f.store.getWorker(start.worker.id).status, 'parked');
  const row = f.store.getSection('subagents')[0];
  assert.equal((await f.call('POST', `/subagents/${row.id}/complete`, { ok: true })).status, 409);
  await execute('agent_hub_worker_cancel', { id: start.worker.id });
  await childStopped.promise;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.store.getWorker(start.worker.id).status, 'cancelled');
  assert.equal(f.store.listWorkers().find((worker) => worker.taskId).status, 'cancelled');
  assert.equal(f.store.getSection('subagents')[0].status, 'failed');
  assert.equal(resumes, 0);
});

test('every worker start and follow-up is handed the hub MCP config beside state.json', async () => {
  const f = makeWorkerMcpFixture();
  const started = JSON.parse(await f.tool('agent_hub_worker_start').execute({ agent: 'claude', prompt: 'Ship it' }));
  assert.equal(started.ok, true);
  assert.equal(f.calls.start.length, 1);

  const injected = f.calls.start[0].mcp;
  assert.ok(injected, 'the wrapper injected mcp into the worker start');
  assert.equal(path.isAbsolute(injected.configPath), true);
  assert.equal(path.dirname(injected.configPath), f.stateDir, 'the config lives beside state.json');
  assert.equal(path.basename(injected.configPath), 'mcp-worker-claude.json');

  // The file is architect-shaped: process.execPath + the bin bridge + the
  // discovery-file env that tells the bridge where to POST.
  const config = JSON.parse(fs.readFileSync(injected.configPath, 'utf8'));
  const server = config.mcpServers['agent-hub'];
  assert.equal(server.command, process.execPath);
  assert.ok(server.args[0].endsWith(path.join('bin', 'agent-hub-mcp.mjs')));
  assert.equal(fs.existsSync(server.args[0]), true, 'the bridge script is on disk');
  const discoveryFile = server.env.DSH_AGENT_HUB_MCP_FILE;
  assert.equal(path.dirname(discoveryFile), f.stateDir);
  assert.equal(path.basename(discoveryFile), 'mcp-worker.json');
  const discovery = JSON.parse(fs.readFileSync(discoveryFile, 'utf8'));
  assert.match(discovery.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  assert.equal(typeof discovery.token, 'string');
  assert.equal(fs.readFileSync(injected.configPath, 'utf8').includes(discovery.token), false, 'the bearer token never reaches the CLI config');

  // The allowlist is exactly the dispatch surface, in --allowedTools spelling.
  assert.deepEqual(injected.allowedTools, WORKER_ALLOWED_TOOLS.map((name) => `mcp__agent-hub__${name}`));
  assert.equal(injected.allowedTools.length, WORKER_ALLOWED_TOOLS.length);
  for (const name of POST_ARCHITECT) {
    assert.equal(injected.allowedTools.includes(`mcp__agent-hub__${name}`), false, `${name} is not a worker tool`);
  }

  // A follow-up gets the same record; the caller never repeats it.
  await f.tool('agent_hub_worker_followup').execute({ id: 'worker-cli-1', prompt: 'More' });
  assert.equal(f.calls.followup.length, 1);
  assert.deepEqual(f.calls.followup[0].mcp, injected);

  // An explicit caller-supplied record wins, untouched.
  await f.tool('agent_hub_worker_start').execute({ agent: 'codex', prompt: 'x', mcp: { configPath: 'C:\mine.json' } });
  assert.deepEqual(f.calls.start[1].mcp, { configPath: 'C:\mine.json' });
  await f.tool('agent_hub_worker_followup').execute({
    id: 'worker-cli-1',
    prompt: 'y',
    mcp: { configPath: 'D:\theirs.json', allowedTools: ['mcp__agent-hub__agent_hub_run'] },
  });
  assert.deepEqual(f.calls.followup[1].mcp, {
    configPath: 'D:\theirs.json',
    allowedTools: ['mcp__agent-hub__agent_hub_run'],
  });

  // Dispose stays idempotent and removes the discovery file.
  const dispose = f.events.get('dispose');
  dispose();
  dispose();
  assert.equal(fs.existsSync(discoveryFile), false);
  assert.equal(f.calls.disposed, 1, 'the worker manager is disposed once');
});

test('a bridge that never becomes ready degrades to "no mcp" instead of failing the dispatch', async () => {
  const closed = { count: 0 };
  const f = makeWorkerMcpFixture({
    workerMcp: {
      ready: Promise.reject(new Error('bridge down')),
      file: 'unused.json',
      close() { closed.count += 1; },
    },
  });

  const started = JSON.parse(await f.tool('agent_hub_worker_start').execute({ agent: 'claude', prompt: 'Go' }));
  assert.equal(started.ok, true, 'the worker still starts');
  assert.equal(f.calls.start.length, 1);
  assert.equal('mcp' in f.calls.start[0], false, 'no mcp record is injected');
  assert.equal(fs.existsSync(path.join(f.stateDir, 'mcp-worker-claude.json')), false, 'no config is written without a bridge');

  const dispose = f.events.get('dispose');
  dispose();
  dispose();
  assert.equal(closed.count, 1, 'dispose closes the bridge once');
});

test('the worker bridge serves the dispatch surface and refuses architect, routing and update tools', async () => {
  const f = makeWorkerMcpFixture();
  // Guard against a typo in the allowlist: every name is registered here.
  const registered = new Set(f.tools.map((tool) => tool.name));
  for (const name of WORKER_ALLOWED_TOOLS) assert.ok(registered.has(name), `${name} is a registered tool`);

  await f.tool('agent_hub_worker_start').execute({ agent: 'claude', prompt: 'Go' });
  const config = JSON.parse(fs.readFileSync(f.calls.start[0].mcp.configPath, 'utf8'));
  const discoveryFile = config.mcpServers['agent-hub'].env.DSH_AGENT_HUB_MCP_FILE;
  const discovery = JSON.parse(fs.readFileSync(discoveryFile, 'utf8'));
  const call = async (body) => {
    const answer = await fetch(discovery.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-agent-hub-token': discovery.token },
      body: JSON.stringify(body),
    });
    return answer.json();
  };

  const listed = await call({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.deepEqual(listed.result.tools.map((tool) => tool.name).sort(), [...WORKER_ALLOWED_TOOLS].sort());

  for (const name of POST_ARCHITECT) {
    const refused = await call({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: {} } });
    assert.equal(refused.result, undefined, `${name} must not run for a worker`);
    assert.equal(refused.error.code, -32602);
    assert.match(refused.error.message, new RegExp(`tool not allowed: ${name}`));
  }

  // An allowed tool still answers on the same server after the refusals.
  const board = await call({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'agent_hub_tasks', arguments: { action: 'list' } } });
  assert.equal(board.result.isError, false);
  assert.match(board.result.content[0].text, /"ok":true/);

  const dispose = f.events.get('dispose');
  dispose();
  dispose();
  assert.equal(fs.existsSync(discoveryFile), false);
});

test('a failed run pauses its model and a good one clears it; a failed worker fails over to the same model on another harness', async () => {
  // model_health.rs `record_failure` / `record_success` (a run's own outcome is what counts: lib.rs:2407-2419),
  // `model_health_list` / `model_health_clear` (model_health.rs:214-225), and architect.rs `fail_over` (:2665-2705).
  const fixture = makeFixture();
  // Two installed harnesses that offer the same card, as a discovered catalog names it.
  const installed = (id) => ({ installed: true, path: `C:\\tools\\${id}.cmd`, version: '9.9.9' });
  fixture.detector.get = (id) => (['claude', 'commandcode'].includes(id) ? installed(id) : undefined);
  fixture.detector.snapshot = async () => ({ claude: installed('claude'), commandcode: installed('commandcode') });
  fixture.store.setSection('modelCatalog', {
    updatedAt: 1,
    providers: {},
    agents: {
      claude: { ok: true, models: [{ id: 'claude-sonnet-5-5', name: 'Sonnet' }] },
      commandcode: { ok: true, models: [{ id: 'claude-sonnet-5-5', name: 'Sonnet' }] },
    },
  });
  // No protocol driver here: every run reaches the fake runner below.
  apply(fixture.ctx, {}, { store: fixture.store, detector: fixture.detector, runner: fixture.runner, harnessDrivers: { drivers: {}, harnesses: [] } });
  const runs = [];
  let claudeDown = true;
  fixture.runner.run = async (input) => {
    runs.push(`${input.entry.id}/${input.model}`);
    const ok = input.entry.id !== 'claude' || !claudeDown;
    return {
      ok, output: ok ? `answer:${input.entry.id}` : '', adapter: input.entry.adapter, exitCode: ok ? 0 : 1, stderr: '',
      durationMs: 1, truncated: false, timedOut: false, cancelled: false, error: ok ? null : 'harness exploded',
    };
  };
  const exec = () => ({ signal: new AbortController().signal });
  const run = fixture.tools.find((tool) => tool.name === 'agent_hub_run');
  const parallel = fixture.tools.find((tool) => tool.name === 'agent_hub_run_parallel');
  const paused = async () => (await fixture.call('GET', '/routing/health')).body.unhealthy;

  // Nothing has failed: nothing is paused, and the page says so.
  assert.deepEqual(await paused(), []);

  // A run that fails on its harness pauses its model, with the harness's own reason.
  const failed = JSON.parse(await run.execute({ agent: 'claude', model: 'claude-sonnet-5-5', prompt: 'work' }, exec()));
  assert.equal(failed.ok, false);
  const listed = await paused();
  assert.equal(listed.length, 1);
  assert.equal(`${listed[0].provider}/${listed[0].model}`, 'claude/claude-sonnet-5-5');
  assert.equal(listed[0].reason, 'harness exploded');
  assert.equal(listed[0].failures, 1);
  assert.ok(listed[0].until - Date.now() > 9 * 60 * 1000, 'ten minutes');
  assert.equal(listed[0].providerDown, false);
  // A stop says nothing about the model: nothing is recorded for a run the user cancelled.
  assert.deepEqual(Object.keys(listed[0]).sort(), ['failures', 'model', 'provider', 'providerDown', 'reason', 'until']);

  // A batch: the same model on another healthy harness takes over, and says so.
  const batch = JSON.parse(await parallel.execute({ tasks: [{ key: 'w', agent: 'claude', model: 'claude-sonnet-5-5', prompt: 'work' }] }, exec()));
  assert.equal(batch.ok, true, 'the failover run succeeded');
  assert.equal(batch.results[0].agent, 'commandcode');
  assert.match(batch.results[0].failover, /^Failover: Sonnet · Claude Code via claude failed \(harness exploded\); retried on commandcode\.$/);
  assert.deepEqual(runs.slice(-2), ['claude/claude-sonnet-5-5', 'commandcode/claude-sonnet-5-5']);
  assert.equal(fixture.store.getSection('dispatches').find((record) => record.key === 'w').attempts, 2, 'the failover is one attempt');

  // A run that works on the paused model clears it (the model is fine again).
  claudeDown = false;
  const good = JSON.parse(await run.execute({ agent: 'claude', model: 'claude-sonnet-5-5', prompt: 'work' }, exec()));
  assert.equal(good.ok, true);
  assert.deepEqual(await paused(), []);
  // Nothing to fail over to: with the other harness's model paused too, a failure is reported as it was.
  fixture.store.saveModelHealth(recordFailure(fixture.store.getModelHealth(), 'commandcode', 'claude-sonnet-5-5', 'down', Date.now()).registry);
  claudeDown = true;
  runs.length = 0;
  const stranded = JSON.parse(await parallel.execute({ tasks: [{ key: 'w2', agent: 'claude', model: 'claude-sonnet-5-5', prompt: 'work' }] }, exec()));
  assert.equal(stranded.ok, false);
  assert.equal(stranded.results[0].failover, undefined);
  assert.deepEqual(runs, ['claude/claude-sonnet-5-5']);

  // The Settings page can allow a model again: one model, one harness, or everything.
  const cleared = await fixture.call('POST', '/routing/health/clear', { provider: 'commandcode', model: 'claude-sonnet-5-5' });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.unhealthy.some((entry) => entry.provider === 'commandcode'), false);
  assert.equal((await paused()).length, 1, 'the other pause stays');
  const all = await fixture.call('POST', '/routing/health/clear', {});
  assert.deepEqual(all.body.unhealthy, []);
  assert.equal((await fixture.call('POST', '/routing/health/clear', { provider: 7 })).status, 400);

  // Rank models hides a model every harness of which is paused, and lists it again once allowed.
  claudeDown = true;
  await run.execute({ agent: 'claude', model: 'claude-sonnet-5-5', prompt: 'work' }, exec());
  fixture.store.saveModelHealth(recordFailure(fixture.store.getModelHealth(), 'commandcode', 'claude-sonnet-5-5', 'down', Date.now()).registry);
  assert.deepEqual((await fixture.call('GET', '/routing/tiers')).body.models, []);
  await fixture.call('POST', '/routing/health/clear', {});
  assert.equal((await fixture.call('GET', '/routing/tiers')).body.models.length, 1);

  // A restart keeps the pauses: they are in the hub state.
  fixture.store.saveModelHealth(recordFailure(fixture.store.getModelHealth(), 'claude', 'claude-sonnet-5-5', 'again', Date.now()).registry);
  const reopened = createStore({ file: fixture.store.file, now: () => 2000 });
  assert.equal(reopened.getModelHealth().entries[0].reason, 'again');
});

test('the plugin starts its resident team pump at activation and stops it on dispose', async (t) => {
  const fixture = makeFixture();
  const root = path.dirname(fixture.store.file);
  t.after(() => { fixture.events.get('dispose')?.(); fs.rmSync(root, { recursive: true, force: true }); });
  const calls = { start: 0, stop: 0 };
  const teamPump = {
    start() { calls.start += 1; },
    stop() { calls.stop += 1; },
  };
  apply(fixture.ctx, {}, {
    store: fixture.store, detector: fixture.detector, runner: fixture.runner,
    harnessDrivers: { drivers: {}, harnesses: [] }, warm: false, teamPump,
  });
  assert.equal(calls.start, 1);
  assert.equal(calls.stop, 0);
  fixture.events.get('dispose')?.();
  assert.equal(calls.stop, 1);
});

test('the resident pump uses the worker manager orphan sweep on each tick', async (t) => {
  const fixture = makeFixture();
  const root = path.dirname(fixture.store.file);
  t.after(() => { fixture.events.get('dispose')?.(); fs.rmSync(root, { recursive: true, force: true }); });

  const timerState = { handler: null };
  const timer = {
    setInterval(callback) { timerState.handler = callback; return { unref() {} }; },
    clearInterval() { timerState.handler = null; },
  };
  const swept = [];
  const workers = {
    list() { return []; },
    listForSession() { return []; },
    reconcileOrphans() { swept.push(Date.now()); return []; },
  };
  const calls = [];
  const architect = {
    isRunning: () => false,
    activeScopes: () => [],
    hasPendingReview: () => false,
    async start() { calls.push('start'); return { ok: true, output: 'reviewed' }; },
  };
  apply(fixture.ctx, {}, {
    store: fixture.store, detector: fixture.detector, runner: fixture.runner,
    harnessDrivers: { drivers: {}, harnesses: [] }, warm: false, workers, architect, teamPumpTimer: timer,
  });
  const scope = 'team:orphans/architect:architect:sweep';
  fixture.store.setSection('teams', {
    [scope]: {
      scope, sessionId: 'arch-sweep', objective: 'sweep', status: 'waiting', generation: 1,
      dispatchRevision: 1, reviewedRevision: 0, stalledWakes: 0, pendingTurn: null,
      workers: [{ id: 'settled', status: 'idle' }], config: {}, createdAt: 1, updatedAt: 1,
    },
  });

  await timerState.handler();
  assert.equal(swept.length, 1, 'the pump calls the manager sweep once per tick');
  assert.deepEqual(calls, ['start'], 'the sweep runs before the wake decision');
});

test('the resident pump drains the worker manager durable queue on each tick', async (t) => {
  const fixture = makeFixture();
  const root = path.dirname(fixture.store.file);
  t.after(() => { fixture.events.get('dispose')?.(); fs.rmSync(root, { recursive: true, force: true }); });

  const timerState = { handler: null };
  const timer = {
    setInterval(callback) { timerState.handler = callback; return { unref() {} }; },
    clearInterval() { timerState.handler = null; },
  };
  const pumped = [];
  const workers = {
    list() { return []; },
    listForSession() { return []; },
    reconcileOrphans() { return []; },
    pumpQueued({ scope }) {
      pumped.push(scope);
      return { started: ['worker-queued'], queued: [], failed: [], reasons: {} };
    },
  };
  const calls = [];
  const architect = {
    isRunning: () => false,
    activeScopes: () => [],
    hasPendingReview: () => false,
    async start() { calls.push('start'); return { ok: true, output: 'reviewed' }; },
  };
  apply(fixture.ctx, {}, {
    store: fixture.store, detector: fixture.detector, runner: fixture.runner,
    harnessDrivers: { drivers: {}, harnesses: [] }, warm: false, workers, architect, teamPumpTimer: timer,
  });
  const scope = 'team:drain/architect:architect:drain';
  fixture.store.setSection('teams', {
    [scope]: {
      scope, sessionId: 'arch-drain', objective: 'drain', status: 'waiting', generation: 1,
      dispatchRevision: 1, reviewedRevision: 0, stalledWakes: 0, pendingTurn: null,
      workers: [{ id: 'settled', status: 'idle' }], config: {}, createdAt: 1, updatedAt: 1,
    },
  });

  await timerState.handler();
  assert.deepEqual(pumped, [scope], 'the pump drains the team scope before deciding');
  assert.deepEqual(calls, ['start'], 'the queue drain does not block the lead wake');
});

test('a settled worker advances the owning team snapshot through the index callback', async (t) => {
  const fixture = makeFixture();
  const root = path.dirname(fixture.store.file);
  t.after(() => { fixture.events.get('dispose')?.(); fs.rmSync(root, { recursive: true, force: true }); });
  fixture.detector.get = () => ({ installed: true, path: 'C:/bin/claude.exe' });
  fixture.runner.run = async (input) => ({
    id: input.id, ok: true, output: 'Done', sessionId: 'native-index', durationMs: 1,
    timedOut: false, cancelled: false,
  });
  apply(fixture.ctx, {}, {
    store: fixture.store, detector: fixture.detector, runner: fixture.runner,
    harnessDrivers: { drivers: {}, harnesses: [] }, warm: false, teamPump: false,
  });

  const scope = 'lead:lead-index';
  fixture.store.setSection('teams', {
    [scope]: {
      scope, sessionId: 'lead-index', objective: 'ship', status: 'waiting', generation: 0,
      dispatchRevision: 1, reviewedRevision: 1, stalledWakes: 0, pendingTurn: null,
      workers: [], config: {}, createdAt: 1, updatedAt: 1,
    },
  });
  const start = fixture.tools.find(({ name }) => name === 'agent_hub_worker_start');
  const lead = { session: { id: 'lead-index' } };
  const answer = JSON.parse(await start.execute({ agent: 'claude', cwd: root, prompt: 'Work' }, { agent: lead }));
  assert.ok(answer.worker, answer.error);
  assert.equal(answer.worker.status, 'idle');
  assert.equal(answer.worker.resultRevision, 1);

  const team = fixture.store.getSection('teams')[scope];
  assert.equal(team.dispatchRevision, 3, 'one dispatch plus one worker settlement');
  assert.ok(team.lastResultAt >= 1, 'the settlement time is recorded');
  assert.equal(team.reviewedRevision, 1, 'the pump still owns the review');
});

test('startup recovery and cancellation persist native worker results without a web server', { timeout: 10000 }, async t => {
  const fixture = makeFixture();
  const cwd = path.dirname(fixture.store.file);
  t.after(async () => { await fixture.events.get('dispose')?.(); fs.rmSync(cwd, { recursive: true, force: true }); });
  const inject = fixture.ctx.inject;
  fixture.ctx.inject = (names, callback) => {
    if (!names.includes('webServer')) inject(names, callback);
  };
  const newSession = (id, header) => {
    const events = [];
    return { id, header: { id, createdAt: 1, cwd, ...header }, snapshotEvents: () => events.slice(),
      append(type, data) { events.push({ type, data }); } };
  };
  const root = newSession('recovered-lead');
  const other = newSession('other-lead');
  const sessions = new Map([[root.id, root], [other.id, other]]);
  const logFile = id => path.join(cwd, `${id}.native.json`);
  sessions.flush = async session => fs.writeFileSync(logFile(session.id), JSON.stringify(session.snapshotEvents()));
  const agents = {
    async create({ sessionId, meta, setup }) {
      const session = newSession(sessionId, meta);
      const agent = Object.freeze({ session, status: 'idle' });
      setup(null, agent);
      sessions.set(session.id, session);
      return { agent, dispose() { sessions.delete(session.id); } };
    },
  };
  fixture.ctx.get = key => ({ sessions, agents })[key];
  const base = { agent: 'claude', model: 'default', cwd, approval: 'full' };
  fixture.store.upsertWorker({ ...base, id: 'recovered', leadSessionId: root.id, status: 'queued',
    queuedStart: { timeoutMs: 30000 }, transcript: [{ role: 'user', text: 'Resume work', at: 1 }] });
  fixture.store.upsertWorker({ ...base, id: 'foreign', leadSessionId: other.id, status: 'idle',
    transcript: [{ role: 'assistant', text: 'Foreign report', at: 1 }] });
  fixture.store.upsertWorker({ ...base, id: 'architect', leadSessionId: root.id, architectScope: 'external', status: 'idle',
    transcript: [{ role: 'assistant', text: 'Architect report', at: 1 }] });
  fixture.detector.get = () => ({ installed: true, path: 'C:/bin/claude.exe' });
  const running = Promise.withResolvers();
  const stopRunner = Promise.withResolvers();
  fixture.runner.run = async ({ prompt }) => {
    if (prompt.includes('Resume work')) return { ok: true, output: 'Recovered result', sessionId: 'cli-recovered',
      usage: { inputTokens: 13, outputTokens: 5 } };
    running.resolve();
    await stopRunner.promise;
    return { ok: false, cancelled: true, output: 'Stopped result', sessionId: 'cli-stopped',
      usage: { inputTokens: 7, outputTokens: 2 } };
  };
  apply(fixture.ctx, {}, { store: fixture.store, detector: fixture.detector, runner: fixture.runner,
    harnessDrivers: { drivers: {}, harnesses: [] }, warm: false, teamPump: false });

  const linked = () => root.snapshotEvents().filter(event => event.type === 'subagent/catalog').map(event => event.data.childId);
  const persistedAnswer = (id, answer) => id && fs.existsSync(logFile(id)) &&
    JSON.parse(fs.readFileSync(logFile(id), 'utf8')).find(event => event.type === 'assistant/message'
      && event.data.message.content[0].text === answer);
  await waitFor(() => persistedAnswer(linked()[0], 'Recovered result'), { timeoutMs: 4000, label: 'recovered native result' });
  assert.equal(persistedAnswer(linked()[0], 'Recovered result').data.usage.inputTokens, 13);
  assert.equal(linked().length, 1);
  assert.deepEqual(other.snapshotEvents(), []);
  assert.equal(fixture.routes.length, 0);

  const lead = { session: root };
  const tool = async (name, args) => JSON.parse(await fixture.tools.find(item => item.name === name).execute(args, { agent: lead }));
  const started = await tool('agent_hub_worker_start', { agent: 'claude', cwd, prompt: 'Wait to be cancelled', wait: false });
  assert.ok(started.worker, started.error);
  try {
    await running.promise;
    const stopped = await tool('agent_hub_worker_cancel', { id: started.worker.id });
    assert.equal(stopped.ok, true, stopped.error);
    await waitFor(() => linked().length === 2 && fs.existsSync(logFile(linked()[1])),
      { timeoutMs: 4000, label: 'cancelled worker link' });
    assert.equal(sessions.get(linked()[1]).snapshotEvents().some(event => event.type === 'turn/start'), false);
  } finally {
    stopRunner.resolve();
  }
  await waitFor(() => persistedAnswer(linked()[1], 'Stopped result'), { timeoutMs: 4000, label: 'late cancellation result' });
  assert.equal(persistedAnswer(linked()[1], 'Stopped result').data.usage.inputTokens, 7);
  assert.equal(sessions.get(linked()[1]).snapshotEvents().at(-1).data.reason.kind, 'aborted');
  assert.deepEqual(JSON.parse(fs.readFileSync(logFile(root.id), 'utf8')).map(event => event.data.childId), linked());
  await fixture.events.get('dispose')();
  assert.deepEqual([...sessions.keys()], [root.id, other.id]);
});

test('a team message advances the owning snapshot coordination watermark', async (t) => {
  const fixture = makeFixture();
  const root = path.dirname(fixture.store.file);
  t.after(() => { fixture.events.get('dispose')?.(); fs.rmSync(root, { recursive: true, force: true }); });
  apply(fixture.ctx, {}, {
    store: fixture.store, detector: fixture.detector, runner: fixture.runner,
    harnessDrivers: { drivers: {}, harnesses: [] }, warm: false, teamPump: false,
  });

  const scope = 'lead:lead-message';
  fixture.store.setSection('teams', {
    [scope]: {
      scope, sessionId: 'lead-message', objective: 'talk', status: 'waiting', generation: 0,
      dispatchRevision: 1, reviewedRevision: 1, coordinationRevision: 0,
      reviewedCoordinationRevision: 0, stalledWakes: 0, pendingTurn: null,
      workers: [], config: {}, createdAt: 1, updatedAt: 1,
    },
  });
  const tool = fixture.tools.find(({ name }) => name === 'agent_hub_team_messages');
  const lead = { session: { id: 'lead-message' } };
  const sent = JSON.parse(await tool.execute({ action: 'send', to: 'architect', text: 'status?' }, { agent: lead }));
  assert.equal(sent.ok, true);
  assert.equal(fixture.store.getSection('teams')[scope].coordinationRevision, 1);
  assert.equal(fixture.store.getSection('teams')[scope].dispatchRevision, 1,
    'a message is coordination, not a dispatch');
});

test('the injected timer wakes a settled waiting team through the plugin pump', async (t) => {
  const fixture = makeFixture();
  const root = path.dirname(fixture.store.file);
  t.after(() => { fixture.events.get('dispose')?.(); fs.rmSync(root, { recursive: true, force: true }); });

  const timerState = { handler: null, cleared: 0, intervalMs: null, unrefed: false };
  const timer = {
    setInterval(callback, ms) {
      timerState.handler = callback;
      timerState.intervalMs = ms;
      return { unref() { timerState.unrefed = true; } };
    },
    clearInterval() {
      timerState.cleared += 1;
      timerState.handler = null;
    },
  };
  const calls = [];
  const architect = {
    isRunning: () => false,
    activeScopes: () => [],
    hasPendingReview: () => false,
    async start(options, previous) {
      calls.push({ options, previous });
      return { ok: true, output: 'reviewed' };
    },
  };
  apply(fixture.ctx, {}, {
    store: fixture.store, detector: fixture.detector, runner: fixture.runner,
    harnessDrivers: { drivers: {}, harnesses: [] }, warm: false, architect, teamPumpTimer: timer,
  });

  const scope = 'team:test/architect:architect:timer';
  fixture.store.recordArchitectRun({
    goal: 'ship the pump', sessionId: 'arch-session', agent: 'claude', model: 'default', paused: true,
  });
  fixture.store.setSection('teams', {
    [scope]: {
      scope, sessionId: 'arch-session', objective: 'ship the pump', status: 'waiting',
      generation: 1, dispatchRevision: 1, reviewedRevision: 0, stalledWakes: 0,
      pendingTurn: null, workers: [{ id: 'settled-worker', status: 'idle' }],
      config: {}, createdAt: 1, updatedAt: 1,
    },
  });

  assert.equal(timerState.intervalMs, 5000);
  assert.equal(timerState.unrefed, true);
  assert.equal(typeof timerState.handler, 'function');
  await timerState.handler();

  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.goal, 'ship the pump');
  assert.equal(calls[0].options.force, true);
  assert.equal(calls[0].previous?.goal, 'ship the pump');
  const team = fixture.store.getSection('teams')[scope];
  assert.equal(team.pendingTurn, null);
  assert.equal(team.lastTurnKind, 'review');
  assert.equal(team.reviewedRevision, 1);
  assert.equal(team.status, 'waiting');

  fixture.events.get('dispose')?.();
  assert.ok(timerState.cleared >= 1);
  assert.equal(timerState.handler, null);
});
