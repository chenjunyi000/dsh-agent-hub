import test from 'node:test';
import assert from 'node:assert/strict';
import { createEngine } from '../src/engine.js';
import { TEXT_HARNESSES, createHarnessDrivers } from '../src/harness-drivers.js';
import { withDrivers } from '../src/runner-drivers.js';
import { GLM_DEFAULT_MODEL, MIMO_DEFAULT_MODEL } from '../src/claude-family.js';
import { normalizeProviders } from '../src/providers.js';

function fakeSecrets(saved = {}, environment = {}) {
  return {
    source(name) {
      if (Object.hasOwn(saved, name)) return 'saved';
      return typeof environment[name] === 'string' && environment[name].length > 0 ? 'env' : 'none';
    },
    get(name) {
      if (Object.hasOwn(saved, name)) return saved[name];
      return environment[name] ?? '';
    },
  };
}

function fixture({ saved = {}, environment = {}, mimoEndpoint = '', models = {} } = {}) {
  const state = { providers: normalizeProviders([{ id: 'mimo', agent: 'claude', name: 'MiMo', protocol: 'anthropic', baseUrl: mimoEndpoint, keyEnv: 'MIMO_API_KEY', models: [], enabled: true }]) };
  const store = { file: '', get: () => state };
  const secrets = fakeSecrets(saved, environment);
  const runs = [];
  const runner = {
    async run(options) {
      runs.push(options);
      const text = options.entry?.adapter === 'claude' ? 'Plan answer.' : '';
      options.onEvent?.({ type: 'stdout', text: `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: 'fam-1', usage: { input_tokens: 5, output_tokens: 2 } })}\n` });
      return { id: options.id, ok: true, error: null, cancelled: false };
    },
    cancel() { return true; },
  };
  const { drivers, harnesses } = createHarnessDrivers({ store, secrets });
  const engine = createEngine({
    store,
    detector: { get: (id) => ({ installed: true, path: `path-of-${id}`, version: '2.1.325' }), async snapshot() { return {}; } },
    runner,
    models: { list: () => ({ agents: models }) },
    harnesses,
    drivers,
    sessionFile: '',
  });
  return { runs, engine, drivers, harnesses, runner };
}

const collect = async (iterable) => {
  const chunks = [];
  for await (const chunk of iterable) chunks.push(chunk);
  return chunks;
};
const finishOf = (chunks) => chunks.find((chunk) => chunk.type === 'finish')?.reason ?? null;
const userMessage = { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } };

test('GLM and MiMo are in the driver table; anything else merges in; text-only harnesses are served', async () => {
  const { drivers, harnesses } = fixture();
  // The text-only harnesses are served too: the engine reads their whole reply from stdout.
  // Every harness with a driver, then the text-only ones: the plans that run through Claude
  // Code, Pi and omp, and the twelve ACP harnesses in the launch table's order.
  const ACP = ['opencode', 'antigravity', 'grok', 'deepseek', 'commandcode', 'cline', 'kilo', 'github-copilot', 'devin', 'hermes', 'kimi', 'minimax'];
  assert.deepEqual(harnesses, ['glm', 'mimo', 'pi', 'omp', 'codex', 'muse', ...ACP, 'zcode']);
  for (const harness of [...harnesses.filter((id) => id !== 'zcode')]) assert.equal(typeof drivers[harness], 'function', harness);
  assert.equal(typeof drivers.zcode, 'function', 'ZCode runs through its app-server');
  const extra = () => {};
  assert.deepEqual(createHarnessDrivers({ extra: { kimi: extra } }).harnesses, ['glm', 'mimo', 'pi', 'omp', 'codex', 'muse', ...ACP, 'zcode']);
  assert.equal(createHarnessDrivers({ extra: { kimi: extra } }).drivers.kimi, extra, 'an explicit driver wins over the ACP one');

  // No harness is text-only any more: every one has a driver. A protocol driver is
  // never started from these tests (it would be the real program), so a turn of
  // one is exercised only with a fake process, as in test/harness-drivers-acp.test.mjs.
  assert.deepEqual([...TEXT_HARNESSES], []);
});

test('A GLM turn is Claude Code with the Coding Plan endpoint, key and settings isolation', async () => {
  const { runs, engine } = fixture({ environment: { ZAI_API_KEY: 'env-zai-key' } });
  const chunks = await collect(engine.stream({ provider: 'agent-hub:glm', model: 'default', sessionId: 'sess-1', messages: [userMessage] }));
  assert.deepEqual(finishOf(chunks), { kind: 'stop' });
  assert.equal(runs.length, 1);
  const run = runs[0];
  assert.equal(run.entry.adapter, 'claude', 'the binary and the argv are Claude Code\'s');
  assert.equal(run.entry.command, 'path-of-claude', 'the program is the one the detector found for Claude Code: GLM itself is only configuration');
  assert.equal(run.model, GLM_DEFAULT_MODEL, 'a family with no model named runs its default');
  assert.equal(run.env.ANTHROPIC_BASE_URL, 'https://api.z.ai/api/anthropic');
  assert.equal(run.env.ANTHROPIC_AUTH_TOKEN, 'env-zai-key');
  assert.equal(run.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'glm-5.3-flash');
  assert.deepEqual([...run.envRemove].sort(), ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_VERTEX', 'ZAI_API_KEY'].sort());
  const args = run.extraArgs;
  // The stream input's flags lead, as in the reference's argv (Claude asks its permission
  // questions on the stream); then the family's own.
  assert.deepEqual(args.slice(0, 5), ['--input-format', 'stream-json', '--replay-user-messages', '--permission-prompt-tool', 'stdio']);
  assert.deepEqual(args.slice(5, 7), ['--setting-sources', '']);
  assert.equal(args[7], '--settings');
  assert.equal(JSON.parse(args[8]).env.ANTHROPIC_BASE_URL, 'https://api.z.ai/api/anthropic');
  assert.ok(args.includes('--include-partial-messages'), 'the reply streams token by token');
  assert.ok(!JSON.stringify(args).includes('env-zai-key'), 'the key never enters argv');
  // A named model is used as is.
  await collect(engine.stream({ provider: 'agent-hub:glm', model: 'glm-5.3-flash', sessionId: 'sess-1', messages: [userMessage, userMessage] }));
  assert.equal(runs[1].model, 'glm-5.3-flash');
  assert.equal(engine.bindingOf('sess-1').cliSessionId, 'fam-1', 'the Claude session id is what a later turn resumes');
});

test('A MiMo turn needs its cluster and its key, and says so in the reference words', async () => {
  const noCluster = fixture({ saved: { MIMO_API_KEY: 'tp-key' } });
  const refused = await collect(noCluster.engine.stream({ provider: 'agent-hub:mimo', model: 'mimo-v2.6-pro', sessionId: 'sess-1', messages: [userMessage] }));
  assert.equal(finishOf(refused).kind, 'error');
  assert.match(finishOf(refused).failure.message, /Choose your MiMo Token Plan cluster first/);
  assert.equal(noCluster.runs.length, 0, 'nothing was started');

  const noKey = fixture({ mimoEndpoint: 'https://token-plan-sgp.xiaomimimo.com/anthropic' });
  const keyless = await collect(noKey.engine.stream({ provider: 'agent-hub:mimo', model: 'mimo-v2.6-pro', sessionId: 'sess-1', messages: [userMessage] }));
  assert.match(finishOf(keyless).failure.message, /Add your MiMo API key in Settings → Providers, or set MIMO_API_KEY\./);

  const ready = fixture({ saved: { MIMO_API_KEY: 'tp-key' }, mimoEndpoint: 'https://token-plan-sgp.xiaomimimo.com/anthropic' });
  const chunks = await collect(ready.engine.stream({ provider: 'agent-hub:mimo', model: 'default', sessionId: 'sess-1', messages: [userMessage] }));
  assert.deepEqual(finishOf(chunks), { kind: 'stop' });
  const run = ready.runs[0];
  assert.equal(run.model, MIMO_DEFAULT_MODEL);
  assert.equal(run.env.ANTHROPIC_BASE_URL, 'https://token-plan-sgp.xiaomimimo.com/anthropic');
  assert.equal(run.env.ANTHROPIC_AUTH_TOKEN, 'tp-key');
  assert.equal(run.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'mimo-v2.6-flash');
  assert.equal(run.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
  assert.ok(run.envRemove.includes('MIMO_API_KEY'));

  const glm = fixture({});
  const noGlmKey = await collect(glm.engine.stream({ provider: 'agent-hub:glm', model: 'default', sessionId: 'sess-1', messages: [userMessage] }));
  assert.match(finishOf(noGlmKey).failure.message, /Add your Z\.AI Coding Plan API key in Settings → Providers, or set ZAI_API_KEY\./);
});

test('A family follows Claude Code\'s form for permissions, tools-off and the lead briefing', async () => {
  const session = {
    header: { cwd: 'D:/w' },
    snapshotEvents: () => [{ seq: 0, type: 'step/start', data: { turn: 1, step: 1 } }],
    append() { return { seq: 1 }; },
  };
  const { runs, engine } = fixture({ environment: { ZAI_API_KEY: 'env-zai-key' } });
  engine.attach({ get: (name) => (name === 'sessions' ? { get: () => session } : name === 'sandboxPolicy' ? { resolve: () => ({ mode: 'read-only' }) } : undefined) });
  await collect(engine.stream({ provider: 'agent-hub:glm', model: 'default', sessionId: 'sess-1', messages: [userMessage] }));
  assert.equal(runs[0].approval, 'plan', 'a read-only session runs the plan through Claude\'s plan mode');
  // A title runs with no tool at all.
  await collect(engine.stream({ provider: 'agent-hub:glm', model: 'default', sessionId: 'sess-1', purpose: 'session-title', messages: [userMessage] }));
  assert.ok(runs[1].extraArgs.includes('--tools'), 'GLM gets Claude\'s no-tools flag');
});

test('A worker on a family runs through the same driver and reports a RunResult', async () => {
  const { drivers, runner, runs } = fixture({ environment: { ZAI_API_KEY: 'env-zai-key' } });
  const driven = withDrivers(runner, { drivers });
  const events = [];
  const result = await driven.run({
    id: 'w1',
    entry: { id: 'glm', name: 'GLM Coding Plan', adapter: null, command: 'path-of-glm' },
    prompt: 'do it',
    model: 'glm-5.3',
    approval: 'auto',
    onEvent: (event) => events.push(event),
  });
  assert.equal(result.ok, true);
  assert.equal(result.output, 'Plan answer.');
  assert.equal(result.sessionId, 'fam-1');
  assert.equal(result.adapter, 'glm');
  assert.deepEqual(events.filter((event) => event.text).map((event) => event.text), ['Plan answer.']);
  assert.equal(runs.at(-1).approval, 'auto');
  assert.equal(runs.at(-1).env.ANTHROPIC_AUTH_TOKEN, 'env-zai-key');
});

test('A family is reached through its base program, as the real detector reports them', async () => {
  // The detector reports GLM and MiMo as configuration aliases (`installed: false`);
  // what is installed is Claude Code.
  const detector = {
    get(id) {
      return id === 'claude'
        ? { installed: true, path: 'C:/bin/claude.exe', version: '2.1.325' }
        : { installed: false, path: null, version: null };
    },
    async snapshot() { return {}; },
  };
  const make = (secrets) => createHarnessDrivers({ store: { get: () => ({}) }, secrets });
  const runs = [];
  const runner = {
    async run(options) {
      runs.push(options);
      options.onEvent?.({ type: 'stdout', text: `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 's' })}\n` });
      return { id: options.id, ok: true, error: null, cancelled: false };
    },
    cancel() { return true; },
  };
  const { drivers, harnesses } = make(fakeSecrets({}, { ZAI_API_KEY: 'zai-key', MIMO_API_KEY: 'tp-key' }));
  const engine = createEngine({ store: { file: '', get: () => ({}) }, detector, runner, models: { list: () => ({ agents: {} }) }, harnesses, drivers, sessionFile: '' });
  const glm = await collect(engine.stream({ provider: 'agent-hub:glm', model: 'default', sessionId: 'sess-1', messages: [userMessage] }));
  assert.deepEqual(finishOf(glm), { kind: 'stop' }, 'GLM runs although the detector lists it as not installed');
  assert.equal(runs[0].entry.command, 'C:/bin/claude.exe');
  assert.equal(runs[0].entry.id, 'glm');

  // Without the program the alias has nothing to run through, and the message says which one.
  const bare = createEngine({
    store: { file: '', get: () => ({}) },
    detector: { get: () => ({ installed: false, path: null, version: null }), async snapshot() { return {}; } },
    runner,
    models: { list: () => ({ agents: {} }) },
    harnesses,
    drivers,
    sessionFile: '',
  });
  const missing = await collect(bare.stream({ provider: 'agent-hub:glm', model: 'default', sessionId: 'sess-1', messages: [userMessage] }));
  assert.match(finishOf(missing).failure.message, /GLM Coding Plan runs through Claude Code, which is not installed/);
});

test('Under the plugin\'s own wiring a turn of the Claude binary reaches it once, on the stream input', async () => {
  // `index.js` gives the engine the driver-wrapped runner (`runner-drivers.js`). A GLM turn is
  // a driver's, and the driver starts Claude Code through that runner: the run goes to the
  // CLI, not back to the driver. Handed back, the driver started the turn a second time inside
  // the first (its one-shot form, without the turn's flags, reporting plain text to the stream
  // that reads frames), so no reply ever arrived. Claude Code itself has no driver in the
  // table: the engine runs its conversation turn on the stream input.
  let started = [];
  let written = [];
  const plain = {
    async run(options) {
      started.push(options);
      // What Claude Code does with the stream input: the handshake answered, the prompt read, a finished turn.
      options.input.onOpen({ write: (line) => { written.push(JSON.parse(line)); return true; }, end: () => {} });
      for (const frame of [
        { type: 'control_response', response: { subtype: 'success', request_id: 'agent-hub-init', response: {} } },
        { type: 'assistant', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'Plan answer.' }] }, session_id: 'fam-1', parent_tool_use_id: null },
        { type: 'result', subtype: 'success', is_error: false, result: 'Plan answer.', session_id: 'fam-1' },
      ]) options.onEvent({ type: 'stdout', text: `${JSON.stringify(frame)}\n` });
      return { id: options.id, ok: true, error: null, cancelled: false };
    },
    cancel() { return true; },
  };
  const detector = { get: () => ({ installed: true, path: 'path-of-claude', version: '2.1.325' }), async snapshot() { return {}; } };
  const store = { file: '', get: () => ({}) };
  const { drivers, harnesses } = createHarnessDrivers({ store, secrets: fakeSecrets({}, { ZAI_API_KEY: 'env-zai-key' }) });
  const engine = createEngine({ store, detector, runner: withDrivers(plain, { drivers }), models: { list: () => ({ agents: {} }) }, harnesses, drivers, sessionFile: '' });

  const turns = [];
  for (const harness of ['glm', 'claude']) {
    const run = { harness, started: [], written: [] };
    turns.push(run);
    started = run.started;
    written = run.written;
    const chunks = await collect(engine.stream({ provider: `agent-hub:${harness}`, model: 'default', sessionId: 'sess-1', messages: [userMessage] }));
    assert.deepEqual(finishOf(chunks), { kind: 'stop' }, harness);
    assert.equal(started.length, 1, `${harness}: one process, started by the driver itself`);
    assert.deepEqual(written.map((frame) => frame.type), ['control_request', 'user'], harness);
    assert.ok(started[0].extraArgs.includes('--input-format'), `${harness}: the stream input`);
    assert.equal(started[0].entry.command, 'path-of-claude', harness);
    assert.equal(engine.bindingOf('sess-1').cliSessionId, 'fam-1', harness);
  }
  // The GLM turn keeps the family's arguments ahead of Claude's; Claude Code's own has none.
  const family = turns[0].started[0].extraArgs;
  assert.deepEqual(family.slice(0, 3), ['--input-format', 'stream-json', '--replay-user-messages'], 'the stream input leads, as in the reference');
  assert.ok(!turns[1].started[0].extraArgs.includes('--setting-sources'));
});
