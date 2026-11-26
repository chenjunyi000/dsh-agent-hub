import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../src/store.js';
import { registerTools } from '../src/tools.js';
import { createHarnessDrivers } from '../src/harness-drivers.js';
import { withDrivers } from '../src/runner-drivers.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeFixture({ useDrivers = false, executableOverride } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-tools-'));
  const store = createStore({ file: path.join(dir, 'state.json'), now: () => 1000 });
  const tools = [];
  const ctx = { tools: { register(tool) { tools.push(tool); } } };
  const calls = [];
  let active = 0;
  let peak = 0;
  const runner = {
    async run(input) {
      calls.push(input);
      active += 1;
      peak = Math.max(peak, active);
      await sleep(8);
      active -= 1;
      if (input.prompt.includes('throw')) throw new Error('runner exploded');
      if (input.fromDriver) {
        input.onEvent({ type: 'stdout', text: '{"type":"result","result":"plan answer","session_id":"plan-session"}\n' });
      }
      return {
        ok: true,
        output: `answer:${input.entry.id}`,
        adapter: input.entry.adapter,
        exitCode: 0,
        stderr: '',
        durationMs: 8,
        truncated: false,
        timedOut: false,
        cancelled: false,
        error: null,
      };
    },
  };
  const detector = {
    async snapshot() {
      return {
        claude: { installed: true, version: '2.1.0', path: 'C:\\tools\\claude.cmd' },
        codex: { installed: true, version: '0.169.0', path: 'C:\\tools\\codex.cmd' },
      };
    },
    async checkUpdates() { return this.snapshot(); },
    get(id) {
      return id === 'claude'
        ? { installed: true, version: '2.1.0', path: 'C:\\tools\\claude.cmd' }
        : undefined;
    },
  };
  const secretValues = new Map();
  const secrets = {
    source(name) { return secretValues.has(name) ? 'saved' : 'none'; },
    get(name) { return secretValues.get(name) ?? ''; },
    set(name, value) { secretValues.set(name, value); },
    remove(name) { return secretValues.delete(name); },
  };
  const routedRunner = useDrivers ? withDrivers(runner, createHarnessDrivers({ store, secrets })) : runner;
  registerTools(ctx, { store, detector, runner: routedRunner, executableOverride, secrets, now: () => 5000 });
  return { store, tools, calls, runner, secrets, get peak() { return peak; } };
}

function tool(fixture, name) {
  const found = fixture.tools.find((item) => item.name === name);
  assert.ok(found, `missing tool ${name}`);
  return found;
}

function exec(cwd = 'C:\\work') {
  return { signal: new AbortController().signal, agent: { session: { header: { cwd } } } };
}

test('registerTools registers the documented tools with string output', () => {
  const fixture = makeFixture();
  assert.deepEqual(fixture.tools.map((item) => item.name).sort(), [
    'agent_hub_agents',
    'agent_hub_approvals',
    'agent_hub_architect_start',
    'agent_hub_checkpoint_worker',
    'agent_hub_models',
    'agent_hub_plan',
    'agent_hub_profile',
    'agent_hub_route_models',
    'agent_hub_run',
    'agent_hub_run_parallel',
    'agent_hub_subagents',
    'agent_hub_tasks',
    'agent_hub_team_messages',
    'agent_hub_team_notes',
    'agent_hub_updates',
    'agent_hub_worker_cancel',
    'agent_hub_worker_followup',
    'agent_hub_worker_list',
    'agent_hub_worker_read',
    'agent_hub_worker_start',
    'agent_hub_worktrees',
  ]);
  for (const item of fixture.tools) {
    assert.equal(item.output.schema.type, 'string');
    assert.equal(typeof item.execute, 'function');
    assert.equal(item.parameters.type, 'object');
  }
});

test('dispatch uses saved CLI paths while detector entries are stale or missing', async () => {
  const paths = { claude: '/fixture/claude', kilo: '/fixture/kilo' };
  const fixture = makeFixture({ executableOverride: (id) => paths[id] });
  const args = { agent: 'claude', prompt: 'One task' };
  const result = JSON.parse(await tool(fixture, 'agent_hub_run').execute(args, exec()));
  assert.equal(result.ok, true);
  const batch = JSON.parse(await tool(fixture, 'agent_hub_run_parallel').execute({
    tasks: [{ agent: 'kilo', prompt: 'First' }, { agent: 'claude', prompt: 'Second' }],
  }, exec()));
  assert.equal(batch.ok, true);
  assert.deepEqual(fixture.calls.map(({ entry }) => entry.command), [paths.claude, paths.kilo, paths.claude]);
});

test('agent_hub_run resolves the default agent/model, cwd and installed path', async () => {
  const fixture = makeFixture();
  const answer = JSON.parse(await tool(fixture, 'agent_hub_run').execute({ prompt: '  do work  ' }, exec()));
  assert.equal(answer.ok, true);
  assert.equal(answer.agent, 'claude');
  assert.equal(answer.output, 'answer:claude');
  assert.equal(fixture.calls[0].entry.command, 'C:\\tools\\claude.cmd');
  assert.equal(fixture.calls[0].model, 'default');
  assert.equal(fixture.calls[0].cwd, 'C:\\work');
  assert.equal(fixture.calls[0].timeoutMs, 600_000);
  const runs = fixture.store.listRuns(5);
  assert.equal(runs[0].status, 'done');
  assert.equal(runs[0].promptPreview, 'do work');
});

/** A discovered catalog with names: what `resolve_card` rates (as `test/router.test.mjs` has). */
const RATED = {
  updatedAt: 1,
  providers: {},
  agents: { claude: { ok: true, models: [{ id: 'default', name: 'Default' }, { id: 'opus', name: 'Claude Opus 5' }, { id: 'haiku', name: 'Claude Haiku 5.5' }] } },
};

test('an unchosen worker is routed by default while explicit choices and the off switch hold', async () => {
  const fixture = makeFixture();
  fixture.store.setSection('modelCatalog', RATED);
  const run = async (args) => JSON.parse(await tool(fixture, 'agent_hub_run').execute({ prompt: 'Fix a typo', ...args }, exec()));
  const single = await run({});
  assert.equal(single.ok, true);
  assert.ok(single.routing.pick);
  const batch = JSON.parse(await tool(fixture, 'agent_hub_run_parallel').execute({ tasks: [{ prompt: 'Fix a typo' }] }, exec()));
  assert.equal(batch.results[0].routing.pick.model, single.routing.pick.model);
  assert.equal((await run({ agent: 'claude' })).routing, null);
  assert.equal((await run({ model: 'default' })).routing, null);
  assert.equal((await run({ provider_id: 'claude' })).routing, null);
  fixture.store.saveRouting({ enabled: false });
  assert.equal((await run({})).routing, null);
});

test('automatic routing launches GLM and MiMo through their isolated Claude Code drivers', async () => {
  const fixture = makeFixture({ useDrivers: true });
  const { store, secrets, calls } = fixture;
  store.saveRoutingExclusions({ providers: ['claude'], models: [] });
  const run = async () => JSON.parse(await tool(fixture, 'agent_hub_run').execute({ prompt: 'Fix a typo' }, exec()));
  assert.equal((await run()).routing, null, 'missing relay keys keep the plans out of automatic routing');

  secrets.set('ZAI_API_KEY', 'fixture-zai-key');
  secrets.set('MIMO_API_KEY', 'fixture-mimo-key');
  const glm = await run();
  assert.equal(glm.ok, true);
  assert.equal(glm.routing.pick.agent, 'glm', 'MiMo still requires a valid cluster');
  const glmLaunch = calls.at(-1);
  assert.equal(glmLaunch.entry.command, 'C:\\tools\\claude.cmd');
  assert.equal(glmLaunch.entry.adapter, 'claude');
  assert.equal(glmLaunch.env.ANTHROPIC_BASE_URL, 'https://api.z.ai/api/anthropic');
  assert.equal(glmLaunch.env.ANTHROPIC_AUTH_TOKEN, 'fixture-zai-key');
  assert.ok(glmLaunch.extraArgs.includes('--settings'));

  const cluster = 'https://token-plan-sgp.xiaomimimo.com/anthropic';
  store.saveProviders([{ id: 'mimo', agent: 'claude', name: 'MiMo', protocol: 'anthropic', baseUrl: cluster, keyEnv: 'MIMO_API_KEY' }]);
  store.saveRoutingExclusions({ providers: ['claude', 'glm'], models: [] });
  const mimo = await run();
  assert.equal(mimo.ok, true);
  assert.equal(mimo.routing.pick.agent, 'mimo');
  const mimoLaunch = calls.at(-1);
  assert.equal(mimoLaunch.entry.command, glmLaunch.entry.command);
  assert.equal(mimoLaunch.env.ANTHROPIC_BASE_URL, cluster);
  assert.equal(mimoLaunch.env.ANTHROPIC_AUTH_TOKEN, 'fixture-mimo-key');
  assert.ok(mimoLaunch.extraArgs.includes('--settings'));
});

test('agent_hub_route_models previews and model auto applies the pick', async () => {
  const fixture = makeFixture();
  fixture.store.setSection('modelCatalog', RATED);
  const preview = JSON.parse(await tool(fixture, 'agent_hub_route_models').execute({
    tasks: [{ text: 'refactor the authentication architecture and add tests' }],
    mode: 'quality',
  }, exec()));
  assert.equal(preview.ok, true);
  assert.equal(preview.mode, 'quality');
  assert.equal(preview.profiler, 'heuristic', 'this build has no ONNX profiler');
  assert.ok(preview.routes[0].pick.agent);
  // `routing.rs::route_summary`: the compact form the reference's tool returns beside the routes.
  assert.equal(preview.tasks[0].pick.model, preview.routes[0].pick.model);
  assert.equal(preview.tasks[0].decidedBy, 'policy:max_quality');
  assert.ok(Array.isArray(preview.tasks[0].ladder));
  assert.ok(Array.isArray(preview.tasks[0].alternatives));

  const answer = JSON.parse(await tool(fixture, 'agent_hub_run').execute({
    prompt: 'refactor the authentication architecture and add tests',
    model: 'auto',
    route_mode: 'quality',
  }, exec()));
  assert.equal(answer.ok, true);
  assert.ok(answer.routing);
  assert.equal(fixture.calls[0].model, answer.routing.pick.model);
  assert.equal(fixture.calls[0].entry.id, answer.routing.pick.agent);
  // `routing.rs:256-269`: the line that says which model ran and why.
  assert.match(answer.routing.note, /^routed: .+ \(P \d\.\d{2}, ~\$\d+\.\d+, difficulty \d+ [a-z_]+, heuristic\)$/);
  // An assignment may ask for the hub's old mode names; they read as the reference's.
  const cheap = JSON.parse(await tool(fixture, 'agent_hub_route_models').execute({ tasks: [{ text: 'fix a typo' }], mode: 'cheap' }, exec()));
  assert.equal(cheap.mode, 'cheapest');
});

test('model auto falls back to the lead\'s own model while routing is switched off', async () => {
  // model_routing.rs::route_jobs: "None while routing is off", and `routing.rs::staff` (`:279-304`):
  // "routing is off" staffs the lead's own model and says so. The switch used to be ignored.
  const fixture = makeFixture();
  fixture.store.setSection('modelCatalog', RATED);
  fixture.store.setDefaults({ agent: 'claude', model: 'claude-opus-4-1' });
  fixture.store.saveRouting({ enabled: false });

  // `routing.rs::route_models` (`:409-415`): off is an error that says what to do.
  const preview = JSON.parse(await tool(fixture, 'agent_hub_route_models').execute({
    tasks: [{ text: 'refactor the authentication architecture and add tests' }],
    mode: 'quality',
  }, exec()));
  assert.equal(preview.ok, false);
  assert.equal(preview.off, true);
  assert.match(preview.error, /^Model routing is off .* Choose models yourself\.$/);

  const answer = JSON.parse(await tool(fixture, 'agent_hub_run').execute({
    prompt: 'refactor the authentication architecture and add tests',
    model: 'auto',
    route_mode: 'quality',
  }, exec()));
  assert.equal(answer.ok, true);
  assert.equal(answer.routing.pick, null, 'nothing was routed');
  assert.equal(answer.routing.note, 'not routed (routing is off), using claude-opus-4-1 · claude');
  assert.equal(fixture.calls[0].entry.id, 'claude', 'the lead\'s own agent');
  assert.equal(fixture.calls[0].model, 'claude-opus-4-1', 'the lead\'s own model, not a routed one');

  // Switched on again, the same task is routed.
  fixture.store.saveRouting({ enabled: true });
  const routed = JSON.parse(await tool(fixture, 'agent_hub_run').execute({
    prompt: 'refactor the authentication architecture and add tests',
    model: 'auto',
    route_mode: 'quality',
  }, exec()));
  assert.ok(routed.routing.pick, 'routed again');
  assert.equal(fixture.calls[1].model, routed.routing.pick.model);
  assert.match(routed.routing.note, /^routed: /);
});

test('model auto with nothing rated uses the lead\'s model and says why', async () => {
  // "No rated model fits. The lead will choose." (`routing.rs:279`): the built-in list names no card.
  const fixture = makeFixture();
  const answer = JSON.parse(await tool(fixture, 'agent_hub_run').execute({ prompt: 'fix a typo', model: 'auto' }, exec()));
  assert.equal(answer.ok, true);
  assert.equal(answer.routing.pick, null);
  assert.equal(answer.routing.decidedBy, 'none:all_filtered');
  assert.equal(answer.routing.note, `not routed (no rated model fits), using ${fixture.store.get().defaults.model} · claude`);
  assert.equal(fixture.calls[0].entry.id, 'claude');
  assert.equal(fixture.calls[0].model, fixture.store.get().defaults.model);
});

test('a routed replacement steps past the model whose result failed the lead\'s check', async () => {
  // `routing.rs::failed_chain` (`:99-126`) and `Router::route`: the models of the completed
  // results a replacement supersedes are the router's `failed`, oldest first.
  const fixture = makeFixture();
  fixture.store.setSection('modelCatalog', RATED);
  const first = JSON.parse(await tool(fixture, 'agent_hub_run_parallel').execute({
    tasks: [{ key: 'r1', agent: 'claude', model: 'haiku', prompt: 'fix the bug and add a test' }],
  }, exec()));
  assert.equal(first.ok, true);
  assert.equal(first.results[0].model, 'haiku');
  // A failed run is not kept for the router, and nothing ran in its place.
  assert.equal(first.results[0].routing, null, 'a named model is not routed');

  const second = JSON.parse(await tool(fixture, 'agent_hub_run_parallel').execute({
    tasks: [{ key: 'r2', prompt: 'fix the bug and add a test', replaces: 'r1', replaceReason: 'the test still fails', model: 'auto' }],
  }, exec()));
  assert.equal(second.ok, true);
  const routed = second.results[0].routing;
  assert.deepEqual(routed.failed.map((model) => `${model.provider}/${model.model}`), ['claude/haiku']);
  assert.ok(routed.decidedBy.startsWith('escalation'), routed.decidedBy);
  assert.notEqual(routed.pick.model, 'haiku', 'a stronger model');
  assert.equal(fixture.calls.at(-1).model, routed.pick.model);
  assert.ok(routed.note.endsWith(', escalation_ladder past Claude Haiku 5.5 · Claude Code · claude'), `the reference's line, then what it stepped past: ${routed.note}`);
  assert.equal(fixture.store.getSection('dispatches').find((record) => record.key === 'r2').replaces, 'r1');
});

test('saved provider keys reach the child environment, never the result', async () => {
  const fixture = makeFixture();
  fixture.secrets.set('ANTHROPIC_API_KEY', 'sk-live-test');
  const answer = JSON.parse(await tool(fixture, 'agent_hub_run').execute({ prompt: 'hello' }, exec()));
  assert.equal(answer.ok, true);
  assert.equal(fixture.calls[0].env.ANTHROPIC_API_KEY, 'sk-live-test');
  assert.equal(JSON.stringify(answer).includes('sk-live-test'), false);
});

test('an explicit agent gets its own default model, not the global one', async () => {
  const fixture = makeFixture();
  fixture.store.setDefaults({ agent: 'claude', model: 'claude-opus-4-1' });
  const answer = JSON.parse(await tool(fixture, 'agent_hub_run').execute({
    agent: 'codex',
    prompt: 'review',
    timeout_seconds: 2,
  }, exec()));
  assert.equal(answer.ok, true);
  assert.equal(answer.agent, 'codex');
  assert.equal(fixture.calls[0].model, 'default');
  assert.equal(fixture.calls[0].timeoutMs, 2000);
});

test('agent_hub_run returns a structured failure for an invalid prompt or unknown agent', async () => {
  const fixture = makeFixture();
  const empty = JSON.parse(await tool(fixture, 'agent_hub_run').execute({ prompt: '   ' }, exec()));
  assert.equal(empty.ok, false);
  assert.match(empty.error, /must not be empty/);

  const unknown = JSON.parse(await tool(fixture, 'agent_hub_run').execute({ agent: 'nope', prompt: 'x' }, exec()));
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /unknown agent/);

  const detectOnly = JSON.parse(await tool(fixture, 'agent_hub_run').execute({ agent: 'harbor', prompt: 'x' }, exec()));
  assert.equal(detectOnly.ok, false);
  assert.match(detectOnly.error, /no verified headless adapter/);
});

test('agent_hub_run records a failed run when the runner throws', async () => {
  const fixture = makeFixture();
  const answer = JSON.parse(await tool(fixture, 'agent_hub_run').execute({ prompt: 'please throw' }, exec()));
  assert.equal(answer.ok, false);
  assert.match(answer.error, /runner exploded/);
  const run = fixture.store.listRuns(1)[0];
  assert.equal(run.status, 'failed');
  assert.match(run.error, /runner exploded/);
});

test('agent_hub_run_parallel preserves order and respects the concurrency limit', async () => {
  const fixture = makeFixture();
  const answer = JSON.parse(await tool(fixture, 'agent_hub_run_parallel').execute({
    tasks: [
      { prompt: 'one', cwd: 'C:\\work' },
      { prompt: 'two', agent: 'codex' },
      { prompt: 'three' },
    ],
    max_concurrency: 2,
  }, exec()));
  assert.equal(answer.ok, true);
  assert.equal(answer.maxConcurrency, 2);
  assert.deepEqual(answer.results.map((item) => item.output), ['answer:claude', 'answer:codex', 'answer:claude']);
  assert.ok(fixture.peak <= 2, `peak ${fixture.peak} exceeded 2`);
  assert.equal(fixture.store.listRuns(10).length, 3);
});

test('agent_hub_run_parallel uses the profile limit and reports partial failure', async () => {
  const fixture = makeFixture();
  const state = fixture.store.get();
  const profile = state.profiles[0];
  fixture.store.saveProfiles([{ ...profile, maxParallel: 1 }], profile.id);
  const answer = JSON.parse(await tool(fixture, 'agent_hub_run_parallel').execute({
    tasks: [{ prompt: 'a' }, { prompt: 'please throw' }, { prompt: 'c' }],
  }, exec()));
  assert.equal(answer.ok, false);
  assert.equal(answer.maxConcurrency, 1);
  assert.equal(answer.results.filter((item) => item.ok).length, 2);
  assert.equal(answer.results.filter((item) => !item.ok).length, 1);
});

test('agent_hub_agents and agent_hub_profile expose the current setup', async () => {
  const fixture = makeFixture();
  const agents = JSON.parse(await tool(fixture, 'agent_hub_agents').execute({}, exec()));
  assert.equal(agents.ok, true);
  assert.equal(agents.agents.length, 20);
  assert.equal(agents.agents.find((agent) => agent.id === 'claude').installed, true);
  assert.equal(agents.defaults.agent, 'claude');

  const profile = JSON.parse(await tool(fixture, 'agent_hub_profile').execute({}, exec()));
  assert.equal(profile.ok, true);
  assert.equal(profile.profile.id, 'default');
  assert.equal(profile.profile.workers.length, 2);
  assert.match(profile.hint, /agent_hub_run/);
});

test('agent_hub_plan uses the configured CLI architect', async () => {
  const fixture = makeFixture();
  const state = fixture.store.get();
  fixture.store.saveProfiles([{
    ...state.profiles[0],
    architect: { mode: 'cli', agent: 'codex', model: 'gpt-5.4', effort: null },
  }], 'default');
  const answer = JSON.parse(await tool(fixture, 'agent_hub_plan').execute({
    goal: 'ship a feature',
    context: 'keep it small',
  }, exec()));
  assert.equal(answer.ok, true);
  assert.equal(answer.architect, 'codex');
  assert.equal(fixture.calls[0].entry.id, 'codex');
  assert.match(fixture.calls[0].prompt, /ship a feature/);
  assert.match(fixture.calls[0].prompt, /JSON task list/);
});

