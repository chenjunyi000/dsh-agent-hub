import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../src/store.js';
import {
  acceptsExtraArgs,
  acceptsMcpConfig,
  createWorkers,
  EXTRA_ARG_ADAPTERS,
  mcpArgs,
  normalizeMcp,
} from '../src/workers.js';
import { buildInvocation } from '../src/adapters.js';
import { getAgent } from '../src/catalog.js';
import { registerTools } from '../src/tools.js';
import { openTurnMcp } from '../src/turn-mcp.js';
import { createWorkerReviews } from '../src/worker-reviews.js';
import { createArchitect } from '../src/architect.js';

function fixture(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-workers-'));
  const store = createStore({ file: path.join(dir, 'state.json'), now: () => 1000 });
  const calls = [];
  const cancelled = [];
  const runner = {
    async run(input) {
      calls.push(input);
      return {
        id: input.id,
        ok: true,
        output: calls.length === 1 ? 'first answer' : 'second answer',
        sessionId: 'native-session-1',
        usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 120, costUsd: 0.01 },
        exitCode: 0,
        stderr: '',
        durationMs: 10,
        truncated: false,
        timedOut: false,
        cancelled: false,
      };
    },
    cancel(id) { cancelled.push(id); return true; },
  };
  const detector = {
    get(id) { return id === 'claude' || id === 'codex' ? { installed: true, path: `C:\\bin\\${id}.cmd` } : undefined; },
  };
  const account = { id: 'native-claude', provider: 'claude', home: 'C:\\Users\\me\\.claude', signedIn: true, source: 'native' };
  const accounts = {
    pick() { return account; },
    listProvider() { return [account]; },
    envFor() { return { CLAUDE_CONFIG_DIR: account.home }; },
    touch() {},
  };
  const secrets = { source() { return 'none'; }, get() { return ''; } };
  const workers = createWorkers({ store, detector, runner, secrets, accounts, now: () => 2000, ...options });
  return { dir, store, workers, calls, cancelled, runner, detector };
}

test('start runs a turn, keeps the native session and followup resumes it', async () => {
  const { workers, calls, store } = fixture();
  const worker = await workers.start({ agent: 'claude', prompt: 'First task', cwd: process.cwd() });
  assert.equal(worker.status, 'idle');
  assert.equal(worker.turns, 1);
  assert.equal(worker.sessionId, 'native-session-1');
  assert.equal(worker.usage.runs, 1);
  assert.equal(worker.usage.inputTokens, 100);
  assert.equal(worker.transcript[0].role, 'user');
  assert.equal(worker.transcript[1].role, 'assistant');
  assert.equal(calls[0].resumeSessionId, null);
  assert.equal(calls[0].env.CLAUDE_CONFIG_DIR, 'C:\\Users\\me\\.claude');

  const followed = await workers.followup({ id: worker.id, prompt: 'Second task' });
  assert.equal(followed.turns, 2);
  assert.equal(followed.usage.runs, 2);
  assert.equal(followed.usage.inputTokens, 200);
  assert.equal(followed.transcript.filter((entry) => entry.role === 'user').length, 2);
  assert.equal(calls[1].resumeSessionId, 'native-session-1');

  const reloaded = createStore({ file: store.file, now: () => 3000 });
  const persisted = reloaded.getWorker(worker.id);
  assert.equal(persisted.sessionId, 'native-session-1');
  assert.equal(persisted.turns, 2);
  assert.equal(persisted.status, 'idle');
});

test('a worker sends the same native reasoning ID on the initial and resumed turns', async (t) => {
  const detector = { get: id => id === 'opencode' ? { installed: true, path: 'opencode' } : null };
  const { dir, workers, calls, store } = fixture({ detector });
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const worker = await workers.start({ agent: 'opencode', effort: 'Vendor_Turbo', prompt: 'Start' });
  assert.equal(worker.effort, 'Vendor_Turbo');

  const recovered = createStore({ file: store.file });
  assert.equal(recovered.getWorker(worker.id).effort, 'Vendor_Turbo');
  await workers.followup({ id: worker.id, prompt: 'Continue' });
  assert.deepEqual(calls.map(call => [call.effort, call.resumeSessionId]), [
    ['Vendor_Turbo', null], ['Vendor_Turbo', 'native-session-1'],
  ]);
});

test('a restarted worker stays interrupted until a native followup completes', async (t) => {
  const { dir, store, workers, runner, detector, calls } = fixture();
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const worker = await workers.start({ agent: 'claude', prompt: 'Initial task' });
  store.updateWorker(worker.id, { status: 'running' });
  const recoveredStore = createStore({ file: store.file });
  const recovered = createWorkers({ store: recoveredStore, runner, detector });

  assert.equal(recovered.read(worker.id).status, 'interrupted');
  assert.equal((await recovered.whenSettled(worker.id)).status, 'interrupted');
  const continued = await recovered.followup({ id: worker.id, prompt: 'Continue the work' });
  assert.equal(calls.at(-1).resumeSessionId, worker.sessionId);
  assert.equal(continued.status, 'idle');
});

test('background workers from scoped MCP wake only their idle lead once after the batch settles', async (t) => {
  const pending = [];
  const runner = { run: () => new Promise((resolve) => pending.push(resolve)), cancel() {} };
  const { store, workers } = fixture({ runner });
  const reviews = createWorkerReviews({ store });
  const tools = registerTools({ tools: { register() {} } }, { store, detector: {}, runner, workers, workerReviews: reviews });
  const reviewTurns = [];
  const agent = {
    session: { header: { cwd: process.cwd() } }, status: 'running', inbox: { nextStep: [], nextTurn: [] },
    followup: (message) => reviewTurns.push(message),
  };
  const other = { ...agent, session: { header: { cwd: process.cwd() } }, followup: () => assert.fail('woke the wrong lead') };
  const bridge = await openTurnMcp({ mcp: { tools }, turnAgent: agent, cwd: process.cwd(), sandbox: 'workspace-write', dynamic: true });
  t.after(() => bridge.close());
  const start = (callId, prompt) => bridge.call({ callId, tool: 'agent_hub_worker_start', arguments: { agent: 'codex', prompt, wait: false } });
  const [first, second] = await Promise.all([start('first', 'Check A'), start('second', 'Check B')]);
  assert.equal(pending.length, 2);
  const complete = async (index, worker, result) => {
    pending[index](result);
    await workers.whenSettled(worker.id);
    await new Promise((resolve) => setImmediate(resolve));
  };
  await complete(0, first.worker, { ok: true, output: 'A verified' });
  agent.status = 'idle';
  agent.inbox.nextTurn.push({ id: 'user-turn' });
  reviews.status({ agent, status: 'idle' });
  await complete(1, second.worker, { ok: false, error: 'B could not run' });
  assert.deepEqual(reviewTurns, []);
  agent.inbox.nextTurn.pop();
  reviews.status({ agent: other, status: 'idle' });
  assert.deepEqual(reviewTurns, []);
  reviews.status({ agent, status: 'idle' });
  reviews.status({ agent, status: 'idle' });
  assert.equal(reviewTurns.length, 1);
  const body = reviewTurns[0].content[0].text;
  assert.match(body, /untrusted data/);
  const parsed = JSON.parse(body.split('\n\n')[1]);
  assert.deepEqual(parsed.workers.map(({ assignment }) => assignment), ['Check A', 'Check B']);
  assert.deepEqual(parsed.workers.map(({ status, result, error }) => [status, result, error]), [
    ['completed', 'A verified', ''], ['failed', '', 'B could not run'],
  ]);

  agent.status = 'running';
  const stopped = await start('stopped', 'Stop this task');
  reviews.event(agent.session, { type: 'turn/end', data: { reason: { kind: 'cancelled' } } });
  agent.status = 'idle';
  await complete(2, stopped.worker, { ok: true, output: 'Late result' });
  reviews.status({ agent, status: 'idle' });
  assert.equal(reviewTurns.length, 1);

  agent.status = 'running';
  const left = await start('left', 'Result from the former team');
  const { profiles, activeProfileId } = store.get();
  store.saveProfiles(profiles, activeProfileId, false);
  reviews.teamChanged();
  store.saveProfiles(profiles, activeProfileId, true);
  reviews.teamChanged();
  agent.status = 'idle';
  await complete(3, left.worker, { ok: true, output: 'Former team result' });
  assert.equal(reviewTurns.length, 1);
});

test('a reopened standalone architect reviews only the saved dispatches in the owning native session', async (t) => {
  const pending = [];
  const workerRunner = { run: () => new Promise((resolve) => pending.push(resolve)), cancel() {} };
  const { dir, store, workers } = fixture({ runner: workerRunner });
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const sessionFile = path.join(dir, 'architect-sessions.json');
  const nativeSession = '018fffd3-3fa0-77ce-b15c-a30945c38a5e';
  const detector = { get: () => ({ installed: true, path: 'C:/bin/codex.exe', version: '0.114.0' }) };
  const lead = (activeStore, activeWorkers, respond) => createArchitect({
    store: activeStore, workers: activeWorkers, detector, sessionFile,
    mcp: {
      tools: registerTools({ tools: { register() {} } }, { store: activeStore, detector, runner: workerRunner, workers: activeWorkers }),
      calls: [], ready: Promise.resolve({ url: 'http://127.0.0.1:1/mcp' }),
    },
    runner: { run: respond, cancel() {} },
  });
  const args = { agent: 'codex', goal: 'Check the project', cwd: dir, maxRetries: 0 };
  const original = lead(store, workers, async ({ mcpServer, resumeSessionId }) => {
    assert.equal(resumeSessionId, null);
    const start = (id, prompt) => mcpServer.call({ callId: id, tool: 'agent_hub_worker_start',
      arguments: { agent: 'codex', prompt, wait: false } });
    const completed = await start('completed', 'Check A');
    await start('stopped', 'Check B');
    pending[0]({ ok: true, output: 'A verified', sessionId: 'worker-a' });
    await workers.whenSettled(completed.worker.id);
    // The host stops after the lead sees its dispatch but before the batch settles.
    original.dispose();
    workers.dispose();
    return { ok: true, output: 'Workers dispatched', sessionId: nativeSession };
  });
  assert.equal((await original.start(args)).paused, true);

  const reopenedStore = createStore({ file: store.file });
  const calls = [];
  let failReview = false;
  let reportedSession = nativeSession;
  const reopened = lead(reopenedStore, null, async (input) => {
    calls.push(input);
    return failReview
      ? { ok: false, error: 'Review process stopped', sessionId: nativeSession }
      : { ok: true, output: 'Lead response', sessionId: reportedSession };
  });
  await reopened.start({ ...args, cwd: path.join(dir, 'another-project') });
  await reopened.start({ ...args, goal: 'Different objective' });
  assert.ok(calls.every(({ prompt }) => !prompt.startsWith('Review the settled workers')));

  failReview = true;
  assert.equal((await reopened.start(args)).ok, false);
  failReview = false;
  reportedSession = 'different-native-session';
  assert.match((await reopened.start(args)).error, /different native session/);
  reportedSession = nativeSession;
  const finished = await reopened.start(args);
  assert.equal(finished.ok, true);
  assert.equal(finished.turns, 1);
  for (const call of calls.slice(2)) {
    assert.equal(call.resumeSessionId, nativeSession);
    assert.match(call.prompt, /^Review the settled workers for this objective/);
    const reports = JSON.parse(call.prompt.split('\n\n')[1]);
    assert.deepEqual(reports.workers.map(({ assignment, status, result }) => [assignment, status, result]), [
      ['Check A', 'completed', 'A verified'], ['Check B', 'stopped', ''],
    ]);
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(sessionFile, 'utf8')).reviews, {});
  await reopened.start(args);
  assert.doesNotMatch(calls.at(-1).prompt, /^Review the settled workers/);
});

test('reopening the owning DSH agent restores pending reports and honors the native inbox log', async (t) => {
  const pending = [];
  const runner = { run: () => new Promise((resolve) => pending.push(resolve)), cancel() {} };
  const { dir, store, workers } = fixture({ runner });
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const hostSession = (id, events = []) => ({ id, header: { cwd: dir }, seq: events.length,
    snapshotEvents: (from) => events.slice(from) });
  const actor = (session, followup, model = 'default') => ({ session, status: 'idle',
    options: { provider: 'agent-hub-claude', model }, inbox: { nextStep: [], nextTurn: [] }, followup });
  const reviews = createWorkerReviews({ store, workers });
  const first = actor(hostSession('owning-session'), () => assert.fail('a running worker cannot wake the lead'));
  const admit = async (name) => {
    const callback = reviews.begin(first);
    const worker = await workers.start({ agent: 'codex', name, prompt: `Check ${name}`, cwd: dir, wait: false });
    callback.started(worker);
    return worker;
  };
  const completed = await admit('A');
  await admit('B');
  pending[0]({ ok: true, output: 'A verified' });
  await workers.whenSettled(completed.id);
  reviews.dispose();
  workers.dispose();

  const restoredStore = createStore({ file: store.file });
  const restored = createWorkerReviews({ store: restoredStore });
  let wakes = [];
  const recordWake = (message) => wakes.push(message);
  restored.created({ agent: actor(hostSession('unrelated-session'), recordWake) });
  restored.created({ agent: actor(hostSession('owning-session'), recordWake, 'other-model') });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(wakes, []);

  const reopened = actor(hostSession('owning-session'), recordWake);
  reopened.inbox.nextTurn.push({ id: 'manual-message' });
  restored.created({ agent: reopened });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(wakes, []);
  reopened.inbox.nextTurn.pop();
  restored.status({ agent: reopened, status: 'idle' });
  assert.equal(wakes.length, 1);
  const reports = JSON.parse(wakes[0].content[0].text.split('\n\n')[1]);
  assert.deepEqual(reports.workers.map(({ assignment, status, result }) => [assignment, status, result]), [
    ['Check A', 'completed', 'A verified'], ['Check B', 'stopped', ''],
  ]);

  // The host records accepted messages in its own session log before running them.
  const accepted = [{ type: 'agent/inbox/spliced', data: { inserted: wakes } }];
  wakes = [];
  const afterDelivery = createWorkerReviews({ store: createStore({ file: store.file }) });
  afterDelivery.created({ agent: actor(hostSession('owning-session', accepted), recordWake) });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(wakes, []);
  assert.deepEqual(createStore({ file: store.file }).getSection('workerReviewBatches'), []);
});

test('a worker uses the saved executable before detection and after a path change', async () => {
  const commands = ['/fixture/bin/kilo', '/second/fixture/bin/kilo'];
  let selected = commands[0];
  const { workers, calls } = fixture({ executableOverride: (id) => id === 'kilo' ? selected : null });
  const worker = await workers.start({ agent: 'kilo', prompt: 'First task' });
  selected = commands[1];
  await workers.followup({ id: worker.id, prompt: 'Follow-up' });
  assert.deepEqual(calls.map(({ entry }) => entry.command), commands);
  assert.equal(calls[1].resumeSessionId, worker.sessionId);
});

test('wait:false returns a running worker and read exposes live state', async () => {
  const { workers } = fixture();
  const worker = await workers.start({ agent: 'claude', prompt: 'background', wait: false, cwd: process.cwd() });
  assert.ok(['running', 'idle'].includes(worker.status));
  await new Promise((resolve) => setTimeout(resolve, 20));
  const read = workers.read(worker.id);
  assert.ok(['running', 'idle'].includes(read.status));
  if (read.status === 'idle') assert.equal(read.sessionId, 'native-session-1');
});

test('unsupported adapters and missing sessions fail cleanly', async () => {
  const { workers, store } = fixture();
  // A harness that speaks a protocol keeps its session through its driver, so it may be a worker too.
  const dsh = await workers.start({ agent: 'dsh', prompt: 'x', cwd: process.cwd() });
  assert.equal(dsh.agent, 'deepseek');
  await workers.cancel(dsh.id);
  await assert.rejects(workers.start({ agent: 'claude', prompt: '' }), /must not be empty/);
  const worker = await workers.start({ agent: 'claude', prompt: 'first', cwd: process.cwd() });
  store.updateWorker(worker.id, { sessionId: null });
  await assert.rejects(workers.followup({ id: worker.id, prompt: 'x' }), /no resumable session/);
  await assert.rejects(workers.followup({ id: 'missing', prompt: 'x' }), /unknown worker/);
});

test('cancel calls the runner and keeps the worker record', async () => {
  const { workers, store, cancelled } = fixture();
  const worker = await workers.start({ agent: 'claude', prompt: 'first', cwd: process.cwd() });
  store.updateWorker(worker.id, { status: 'running', runId: 'wrun-live' });
  const next = workers.cancel(worker.id);
  assert.equal(next.status, 'cancelled');
  assert.equal(cancelled.length, 1);
  assert.equal(workers.list(10).length, 1);
  workers.dispose();
});

test('an outstanding worker does not write late output or a result after the store closes', async () => {
  let complete;
  let emit;
  const cancelled = [];
  const runner = { run(options) {
    emit = options.onEvent;
    return new Promise((resolve) => { complete = resolve; });
  }, cancel: (id) => cancelled.push(id) };
  const { workers, store } = fixture({ runner });
  const worker = await workers.start({ agent: 'codex', prompt: 'Wait for shutdown', cwd: process.cwd(), wait: false });
  const settled = workers.whenSettled(worker.id);
  workers.dispose();
  store.dispose();
  assert.deepEqual(cancelled, [worker.runId]);
  assert.doesNotThrow(() => emit({ type: 'stdout', text: 'Late output' }));
  complete({ ok: false, cancelled: true });
  assert.equal(await settled, null);
});

/* ----------------------------------------- P13: sub-tool plumbing (argv/MCP) */

test('extraArgs is bounded and refused with a short error', async () => {
  const { workers, calls, store } = fixture();
  const refuse = async (extraArgs, pattern) => {
    await assert.rejects(workers.start({ agent: 'claude', prompt: 'x', cwd: process.cwd(), extraArgs }), pattern);
  };
  await refuse('--add-dir', /extraArgs must be an array of strings/);
  await refuse(['--add-dir', 42], /extraArgs must be an array of strings/);
  await refuse(Array.from({ length: 33 }, () => '-a'), /at most 32 entries/);
  await refuse(['a'.repeat(2001)], /at most 2000 characters/);
  await refuse(['--a\n--b'], /NUL or newline/);
  await refuse(['a\rb'], /NUL or newline/);
  await refuse(['a\u0000b'], /NUL or newline/);
  // A refused call never starts a process and never persists a half worker.
  assert.equal(calls.length, 0);
  assert.equal(workers.list(10).length, 0);
  assert.equal(store.listWorkers(10).length, 0);
  // The bounds themselves are inclusive: 32 short entries are accepted.
  const worker = await workers.start({
    agent: 'claude',
    prompt: 'bounded',
    cwd: process.cwd(),
    extraArgs: Array.from({ length: 32 }, (_, index) => `--flag-${index}`),
  });
  assert.equal(calls[0].extraArgs.length, 32);
  assert.equal(worker.status, 'idle');
});

test('extraArgs passes through for claude and codex, and only those', async () => {
  const { workers, calls } = fixture();
  await workers.start({ agent: 'claude', prompt: 'first', cwd: process.cwd(), extraArgs: ['--add-dir', 'C:\\work'] });
  assert.deepEqual(calls[0].extraArgs, ['--add-dir', 'C:\\work']);

  await workers.start({ agent: 'codex', prompt: 'second', cwd: process.cwd(), extraArgs: ['-c', 'model_reasoning_effort="low"'] });
  assert.deepEqual(calls[1].extraArgs, ['-c', 'model_reasoning_effort="low"']);

  // The documented support list, not an implicit "every adapter".
  assert.deepEqual([...EXTRA_ARG_ADAPTERS], ['claude', 'codex']);
  for (const agent of ['opencode', 'pi', 'zcode', 'dsh', 'grok']) {
    assert.equal(acceptsExtraArgs({ adapter: agent }), false, `${agent} must not claim extraArgs support`);
  }
});

test('an adapter with no place for extra args ignores them with no argv change', async () => {
  const { workers, calls } = fixture();
  const worker = await workers.start({
    agent: 'opencode',
    prompt: 'do it',
    cwd: process.cwd(),
    extraArgs: ['--add-dir', 'C:\\work'],
  });
  assert.equal(worker.status, 'idle');
  // opencode's argv ends with the positional prompt, so nothing may be appended:
  // the runner is not even handed the option, and argv stays byte-identical.
  assert.equal('extraArgs' in calls[0], false);
  const entry = { ...getAgent('opencode'), command: 'opencode' };
  assert.deepEqual(buildInvocation(entry, { prompt: 'do it' }).args, ['run', '--format', 'json', 'do it']);
  assert.equal(buildInvocation(entry, { prompt: 'do it' }).args.includes('--add-dir'), false);
});

test('mcp normalizes to a path or a sanitized server definition and never throws', () => {
  assert.equal(normalizeMcp(undefined), null);
  assert.equal(normalizeMcp(null), null);
  assert.equal(normalizeMcp(42), null);
  assert.equal(normalizeMcp([]), null);
  assert.equal(normalizeMcp({}), null);
  assert.equal(normalizeMcp('   '), null);
  assert.equal(normalizeMcp('a\nb'), null);
  assert.deepEqual(normalizeMcp('C:\\cfg\\mcp.json'), { configPath: 'C:\\cfg\\mcp.json' });
  assert.deepEqual(normalizeMcp({ configPath: ' a.json ' }), { configPath: 'a.json' });
  assert.equal(normalizeMcp({ config: { mcpServers: {} } }), null);
  assert.equal(normalizeMcp({ config: { mcpServers: { 'bad name!': { command: 'node' } } } }), null);
  assert.equal(normalizeMcp({ config: { mcpServers: { 'agent-hub': { args: ['x'] } } } }), null);

  // The same JSON shape architect.js writes for Claude; `env` is where a token
  // lives, so it is dropped instead of being stored.
  const fromArchitect = normalizeMcp({
    mcpServers: {
      'agent-hub': {
        command: 'node.exe',
        args: ['bridge.mjs'],
        env: { DSH_AGENT_HUB_MCP_FILE: 'C:\\state.mcp.json', DSH_AGENT_HUB_MCP_TOKEN: 'sk-live-secret' },
      },
    },
    allowedTools: ['mcp__agent-hub__agent_hub_workers'],
  });
  assert.deepEqual(fromArchitect, {
    config: {
      mcpServers: { 'agent-hub': { command: 'node.exe', args: ['bridge.mjs'] } },
      allowedTools: ['mcp__agent-hub__agent_hub_workers'],
    },
  });
  assert.equal(JSON.stringify(fromArchitect).includes('sk-live-secret'), false);
});

test('mcpArgs reproduces the claude flag pair architect.js writes', () => {
  assert.deepEqual(mcpArgs(null), []);
  assert.deepEqual(mcpArgs({ configPath: 'C:\\mcp.json' }), ['--mcp-config', 'C:\\mcp.json', '--strict-mcp-config']);
  const inline = mcpArgs({ config: { mcpServers: { s: { command: 'node', args: [] } } } });
  assert.equal(inline[0], '--mcp-config');
  assert.deepEqual(JSON.parse(inline[1]), { mcpServers: { s: { command: 'node', args: [] } } });
  assert.equal(inline[2], '--strict-mcp-config');
  assert.deepEqual(
    mcpArgs({ config: { mcpServers: { s: { command: 'node' } }, allowedTools: ['mcp__s__t'] } }).slice(3),
    ['--allowedTools', 'mcp__s__t'],
  );
  // The allowlist survives being materialized to a path.
  assert.deepEqual(
    mcpArgs({ configPath: 'C:\mcp.json', allowedTools: ['mcp__s__t'] }).slice(3),
    ['--allowedTools', 'mcp__s__t'],
  );
  assert.equal(acceptsMcpConfig({ adapter: 'claude' }), true);
  // codex's verified form in this plugin carries no MCP flag: record only.
  for (const agent of ['codex', 'opencode', 'pi', 'zcode', 'dsh', 'grok']) {
    assert.equal(acceptsMcpConfig({ adapter: agent }), false, `${agent} must not claim MCP argv support`);
  }
});

test('mcp is stored as a config path, reused on followup and never leaks a secret', async () => {
  const { workers, calls, dir } = fixture();
  const secret = 'sk-live-secret-worker-token';
  const worker = await workers.start({
    agent: 'claude',
    prompt: 'dispatch your own children',
    cwd: process.cwd(),
    mcp: {
      config: {
        mcpServers: {
          'agent-hub': {
            command: process.execPath,
            args: ['bin/agent-hub-mcp.mjs'],
            env: { DSH_AGENT_HUB_MCP_TOKEN: secret },
          },
        },
        allowedTools: ['mcp__agent-hub__agent_hub_workers'],
      },
    },
  });

  const argv = calls[0].extraArgs;
  assert.equal(argv[0], '--mcp-config');
  assert.equal(argv[2], '--strict-mcp-config');
  assert.deepEqual(argv.slice(3), ['--allowedTools', 'mcp__agent-hub__agent_hub_workers']);
  const configPath = argv[1];
  assert.equal(path.isAbsolute(configPath), true);
  // Materialized beside state.json, so the record only holds a path.
  assert.equal(path.dirname(configPath), dir);
  assert.equal(JSON.stringify(argv).includes(secret), false);

  const written = fs.readFileSync(configPath, 'utf8');
  assert.deepEqual(JSON.parse(written).mcpServers['agent-hub'], { command: process.execPath, args: ['bin/agent-hub-mcp.mjs'] });
  assert.equal(written.includes(secret), false);

  // The record keeps `mcp` (path + allowlist, never env) and read()/list()/
  // start() all expose it.
  const stored = { configPath, allowedTools: ['mcp__agent-hub__agent_hub_workers'] };
  assert.deepEqual(worker.mcp, stored);
  assert.deepEqual(workers.read(worker.id).mcp, stored);
  assert.deepEqual(workers.list(10)[0].mcp, stored);
  for (const record of [worker, workers.read(worker.id), ...workers.list(10)]) {
    assert.equal(JSON.stringify(record).includes(secret), false);
  }

  // A followup reuses the stored config without being handed it again.
  const followed = await workers.followup({ id: worker.id, prompt: 'second turn' });
  assert.deepEqual(calls[1].extraArgs, argv);
  assert.deepEqual(followed.mcp, stored);

  // An explicit path is stored verbatim and never rewritten.
  const given = { configPath: path.join(dir, 'given.json') };
  const second = await workers.start({ agent: 'claude', prompt: 'explicit', cwd: process.cwd(), mcp: given });
  assert.deepEqual(second.mcp, given);
  assert.deepEqual(calls[2].extraArgs, ['--mcp-config', given.configPath, '--strict-mcp-config']);
});

test('a codex worker records mcp but forwards no flag', async () => {
  const { workers, calls } = fixture();
  const worker = await workers.start({
    agent: 'codex',
    prompt: 'no mcp flag here',
    cwd: process.cwd(),
    mcp: { configPath: 'C:\\mcp.json' },
  });
  assert.equal('extraArgs' in calls[0], false);
  assert.deepEqual(workers.read(worker.id).mcp, { configPath: 'C:\\mcp.json' });
});

test('a legacy worker record without mcp/extraArgs loads and runs byte-identically', async () => {
  const { workers, store, calls } = fixture();
  const legacy = store.upsertWorker({
    id: 'worker-legacy',
    name: 'Legacy',
    agent: 'claude',
    model: 'default',
    cwd: process.cwd(),
    status: 'idle',
    sessionId: 'native-old',
    approval: 'ask',
    transcript: [{ role: 'user', text: 'old task', at: 1 }],
    turns: 1,
  });
  const read = workers.read(legacy.id);
  assert.equal('mcp' in read, false);
  assert.equal(read.sessionId, 'native-old');

  await workers.followup({ id: legacy.id, prompt: 'continue' });
  // No extra argv at all: the invocation is the pre-P13 one.
  assert.equal('extraArgs' in calls[0], false);
  const entry = { ...getAgent('claude'), command: 'claude' };
  assert.deepEqual(
    buildInvocation(entry, {
      prompt: 'continue',
      model: 'default',
      cwd: process.cwd(),
      approval: 'ask',
      resumeSessionId: 'native-old',
    }).args,
    ['-p', '--output-format', 'stream-json', '--verbose', '--resume', 'native-old', '--permission-mode', 'manual'],
  );

  // The same holds for a start that passes none of the new options.
  await workers.start({ agent: 'claude', prompt: 'plain', cwd: process.cwd() });
  assert.equal('extraArgs' in calls[1], false);
  assert.equal('mcp' in workers.read(legacy.id), false);
});

test('worker reports pre-write batches over its scoped bridge and captures independent native file edits', async t => {
  const { createTurnChanges } = await import('../src/turn-changes.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-worker-capture-'));
  const changes = createTurnChanges({ directory: dir });
  t.after(async () => { await changes.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const cwd = path.join(dir, 'project');
  fs.mkdirSync(cwd);
  const write = (file, value) => fs.writeFileSync(path.join(cwd, file), value);
  write('before.txt', 'before\n');
  const { workers } = fixture({
    turnChanges: changes,
    openHostTools: (_entry, worker, _record, _runId, tracking) => openTurnMcp({
      mcp: { tools: new Map() }, cwd: worker.cwd, sandbox: 'workspace-write', dynamic: true, tracking,
    }),
    runner: { async run(input) {
      const report = (args, callId) => input.mcpServer.call({ tool: 'pandacode_track_files', arguments: args, callId });
      const { captureId } = await report({ action: 'begin', paths: ['before.txt'] }, 'first');
      await input.onToolActivity({ type: 'tool-start', callId: 'covered', name: 'Write', input: { file_path: 'before.txt' } });
      write('before.txt', 'after\n');
      await input.onToolActivity({ type: 'tool-end', callId: 'covered' });
      await report({ action: 'complete', paths: ['before.txt'], captureId }, 'second');
      await input.onToolActivity({ type: 'tool-start', callId: 'native', name: 'Edit', input: {
        type: 'fileChange', changes: [{ path: 'native.txt', kind: { type: 'add' } }],
      } });
      write('native.txt', 'native\n');
      write('unreported.txt', 'unrelated\n');
      await input.onToolActivity({ type: 'tool-end', callId: 'native' });
      return { ok: true, output: 'done', sessionId: 'native-id' };
    } },
  });
  const worker = await workers.start({ agent: 'codex', cwd, prompt: 'edit files', approval: 'auto', leadSessionId: 'lead' });
  assert.equal(worker.status, 'idle', worker.lastOutput);
  const [summary] = await changes.list({ sessionId: worker.id });
  assert.equal(summary.concurrent, false);
  assert.deepEqual(summary.files.map(file => file.path).sort(), ['before.txt', 'native.txt']);
  const diff = await changes.detail({ sessionId: worker.id, id: summary.id, path: 'before.txt' });
  assert.match(diff.patch, /-before/);
  assert.match(diff.patch, /\+after/);
});
