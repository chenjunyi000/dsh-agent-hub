import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createTurnChecks, projectCheckPlan, runProjectCheck } from '../src/turn-checks.js';

test('project check selects npm before Cargo and reports only actual command failures', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-hub-check-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  assert.equal(await projectCheckPlan(root), null);
  await fs.writeFile(path.join(root, 'Cargo.toml'), '[package]');
  assert.equal((await projectCheckPlan(root)).command, 'cargo check');
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node test.js' } }));
  const policy = { mode: 'workspace-write', workspaceRoot: root };
  const signal = new AbortController().signal;
  let outcome = { exitCode: 1, stdout: { text: '字'.repeat(2000) + ' FAILED' }, stderr: { text: 'unused' } };
  const shell = {
    resolve(spec) { return spec; },
    async execute(spec) {
      assert.deepEqual(spec, { command: 'npm test --silent', workdir: root, timeoutMs: 120_000, onExpiry: 'kill', stdoutMaxBytes: 65536, sandboxPolicy: policy, signal });
      return { result: async () => outcome };
    },
  };
  const run = () => runProjectCheck({ root, shell, policy, signal });
  const report = await run();
  assert.equal(report.ok, false);
  assert.match(report.output, /^字+ FAILED$/);
  assert.ok(Buffer.byteLength(report.output) <= 4000);
  for (const result of [{ timedOut: true }, { aborted: true }, { exitCode: 127 }, { exitCode: 1, sandbox: { denied: true } }]) {
    outcome = result;
    assert.equal(await run(), null);
  }
  outcome = { exitCode: 0, stdout: { text: 'OK' } };
  assert.deepEqual(await run(), { name: 'npm test', ok: true, output: '' });
});

function fixture(report = async () => ({ name: 'npm test', ok: false, output: 'one assertion failed' }), { worktrees, onProjectLookup } = {}) {
  const settings = { defaults: { checkAfterEachRound: true }, teamEnabled: false };
  let mode = 'workspace-write';
  let roster;
  let projects = [];
  let release;
  const codexSettings = {};
  const followed = [];
  const nextTurn = [];
  const nextStep = [];
  const agent = {
    id: 'fixture-session',
    status: 'idle',
    session: { header: { cwd: path.resolve('project') } },
    inbox: { nextTurn, nextStep, remove(id) {
      const pos = nextTurn.findIndex((item) => item.id === id);
      if (pos < 0) return false;
      nextTurn.splice(pos, 1);
      return true;
    } },
    send(message, target, wake) {
      assert.deepEqual([target, wake], ['next-turn', false]);
      nextTurn.push(message);
      checks.inserted({ agent, message });
    },
    followup(message) { followed.push(message); },
  };
  const shell = { resolve() {}, execute() {} };
  projects = [{ id: 'project', path: agent.session.header.cwd }];
  const services = {
    shell,
    sandboxPolicy: { resolve: () => ({ mode }) },
    agentTeams: { listMembers: (owner) => { assert.equal(owner, agent); return roster; } },
    workspaceRegistry: { async resolveByPath(cwd) {
      onProjectLookup?.(cwd);
      return projects.find(project => project.path === cwd);
    } },
  };
  const checks = createTurnChecks({
    store: { get: () => settings, getSection: () => codexSettings },
    ctx: { get: (name) => services[name] },
    run: report, worktrees,
    wait: () => new Promise((resolve) => { release = resolve; }),
  });
  function finish(id = 'prompt') {
    checks.event(agent.session, { type: 'turn/start' });
    checks.event(agent.session, { type: 'user/message', data: { id, source: { kind: 'user' } } });
    checks.event(agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
    checks.status({ agent, status: 'idle' });
  }
  return { agent, checks, finish, followed, nextTurn, settings, codexSettings,
    mode: (value) => { mode = value; }, members: (value) => { roster = value; },
    projects: (value) => { projects = value; }, release: () => release?.() };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('a failed project check queues an editable message and the repair cannot enqueue a second repair', async () => {
  const q = fixture();
  q.finish();
  await tick();
  const [repair] = q.nextTurn;
  assert.match(repair.content[0].text, /npm test.*\n\n```\none assertion failed/s);
  assert.deepEqual(q.followed, []);
  const edited = { ...repair, content: [{ type: 'text', text: 'Fix only the assertion.' }] };
  q.nextTurn[0] = edited;
  q.checks.inserted({ agent: q.agent, message: edited });
  q.release();
  await tick();
  assert.deepEqual(q.followed, [edited]);
  q.finish(edited.id);
  await tick();
  assert.deepEqual(q.nextTurn, []);
  q.finish('new-user-prompt');
  await tick();
  assert.equal(q.nextTurn.length, 1);
  q.agent.inbox.remove(q.nextTurn[0].id);
  q.release();
  await tick();
  assert.deepEqual(q.followed, [edited], 'removing the item prevents the repair from launching');
});

test('a manual send supersedes a running check and queued repairs are dropped when permission changes', async () => {
  let finishCheck;
  let calls = 0;
  let signal;
  const q = fixture((options) => {
    calls += 1;
    signal = options.signal;
    return new Promise((resolve) => { finishCheck = resolve; });
  });
  q.mode('read-only');
  q.finish();
  assert.equal(calls, 0);
  q.mode('workspace-write');
  q.finish();
  await tick();
  q.checks.inserted({ agent: q.agent, message: { id: 'new-input' } });
  assert.equal(signal.aborted, true);
  finishCheck({ name: 'npm test', ok: false });
  await tick();
  assert.deepEqual(q.nextTurn, []);
  q.finish('new-input');
  await tick();
  finishCheck({ name: 'npm test', ok: false });
  await tick();
  assert.equal(q.nextTurn.length, 1);
  q.mode('read-only');
  q.release();
  await tick();
  assert.deepEqual(q.nextTurn, []);
  assert.deepEqual(q.followed, []);
});

test('team mode and Codex plan mode do not suppress ordinary turns on another provider', async () => {
  let calls = 0;
  const q = fixture(async () => { calls += 1; return { ok: true }; });
  q.agent.options = { provider: 'agent-hub:codex' };
  q.codexSettings[q.agent.id] = { plan: true };
  q.finish();
  assert.equal(calls, 0);
  q.settings.teamEnabled = true;
  q.settings.profiles = [{ id: 'team' }];
  q.agent.options.provider = 'agent-hub:opencode';
  q.finish();
  assert.equal(calls, 0);
  q.agent.options.provider = 'native-provider';
  q.finish();
  await tick();
  assert.equal(calls, 1);
});

test('native teammates suppress project checks and prevent late or queued repairs', async () => {
  let calls = 0;
  let complete;
  const q = fixture(() => {
    calls += 1;
    return new Promise((resolve) => { complete = resolve; });
  });
  q.agent.options = { provider: 'native-provider' };
  const solo = [{ role: 'lead' }];
  const team = [...solo, { role: 'teammate' }];
  const failure = { name: 'npm test', ok: false };
  q.members(team);
  q.finish();
  assert.equal(calls, 0);

  q.members(solo);
  q.finish();
  await tick();
  assert.equal(calls, 1);
  q.members(team);
  complete(failure);
  await tick();
  assert.deepEqual(q.nextTurn, []);

  q.members(solo);
  q.finish();
  await tick();
  complete(failure);
  await tick();
  assert.equal(q.nextTurn.length, 1);
  q.members(team);
  q.release();
  await tick();
  assert.deepEqual(q.nextTurn, []);
  assert.deepEqual(q.followed, []);
});

test('unregistered folders are skipped and replacing a workspace discards its outstanding repair', async () => {
  let complete;
  const checked = [];
  const q = fixture(({ root }) => {
    checked.push(root);
    return new Promise((resolve) => { complete = resolve; });
  });
  const root = q.agent.session.header.cwd;
  q.projects([]);
  q.finish();
  await tick();
  assert.deepEqual(checked, []);

  q.projects([{ id: 'registered', path: root }]);
  q.finish();
  await tick();
  assert.deepEqual(checked, [root]);
  complete({ name: 'npm test', ok: false });
  await tick();
  assert.equal(q.nextTurn.length, 1);
  q.projects([{ id: 'replacement', path: root }]);
  q.release();
  await tick();
  assert.deepEqual(q.nextTurn, []);
  assert.deepEqual(q.followed, []);
});

test('an active managed worktree uses its own checkout and revalidates its registered project', async (t) => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-hub-check-scope-'));
  t.after(() => fs.rm(parent, { recursive: true, force: true }));
  const project = path.join(parent, 'project');
  const checkout = path.join(parent, 'linked');
  await fs.mkdir(checkout);
  await fs.writeFile(path.join(checkout, '.git'), 'gitdir: fixture');
  const tree = { id: 'worktree', path: checkout, repo: project, status: 'active' };
  const worktrees = { list: () => [tree], get: id => id === tree.id ? tree : null };
  const started = Promise.withResolvers();
  const complete = Promise.withResolvers();
  const rechecked = Promise.withResolvers();
  let removing = false;
  const q = fixture(({ root }) => {
    started.resolve(root);
    return complete.promise;
  }, { worktrees, onProjectLookup: (cwd) => { if (removing && cwd === project) rechecked.resolve(); } });
  q.projects([{ id: 'registered', path: project }]);
  q.agent.session.header.cwd = checkout;
  q.finish();
  assert.equal(await started.promise, checkout);
  removing = true;
  q.projects([]);
  complete.resolve({ name: 'npm test', ok: false });
  await rechecked.promise;
  await tick();
  assert.deepEqual(q.nextTurn, []);
  assert.deepEqual(q.followed, []);
  q.checks.dispose();
});
