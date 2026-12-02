import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore, defaultProfile } from '../src/store.js';
import { registerTools, routedChoice } from '../src/tools.js';
import { createWorkers } from '../src/workers.js';
import { createSubagents } from '../src/subagents.js';
import { createTasks } from '../src/tasks.js';
import { routeTask } from '../src/router.js';
import { createHarnessDrivers } from '../src/harness-drivers.js';
import { withDrivers } from '../src/runner-drivers.js';
import { WORKER_ALLOWED_TOOLS } from '../src/mcp.js';
import { createCoordination } from '../src/coordination.js';
import { createScopeRegistry } from '../src/scope-registry.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeFixture({ useDrivers = false, executableOverride, drivers, trustedPiRpc = [], get, health, runSubagentTurn, routeAssignment, makeTaskBoard, workers, makeWorkers, teamState, makeCoordination, scopeRegistry, runner: runnerOverride } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-tools-'));
  const store = createStore({ file: path.join(dir, 'state.json'), now: () => 1000 });
  const tools = [];
  const ctx = { get, tools: { register(tool) { tools.push(tool); } } };
  const calls = [];
  let active = 0;
  let peak = 0;
  const runner = runnerOverride ?? {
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
  const routedRunner = drivers ? withDrivers(runner, { drivers, trustedPiRpc })
    : useDrivers ? withDrivers(runner, createHarnessDrivers({ store, secrets })) : runner;
  const subagents = runSubagentTurn && createSubagents({ store, now: () => 5000, runTurn: runSubagentTurn, routeAssignment });
  const taskBoard = makeTaskBoard?.(store);
  const coordination = typeof makeCoordination === 'function' ? makeCoordination(store) : undefined;
  const workerManager = workers ?? (typeof makeWorkers === 'function'
    ? makeWorkers({ store, detector, runner: routedRunner, secrets })
    : undefined);
  registerTools(ctx, { store, teamState, detector, runner: routedRunner, executableOverride, secrets, health, subagents, tasks: taskBoard, workers: workerManager, coordination, scopeRegistry, now: () => 5000 });
  return { store, tools, calls, runner, detector, secrets, taskBoard, coordination, workers: workerManager, get peak() { return peak; } };
}

function tool(fixture, name) {
  const found = fixture.tools.find((item) => item.name === name);
  assert.ok(found, `missing tool ${name}`);
  return found;
}

function exec(cwd = 'C:\\work') {
  return { signal: new AbortController().signal, agent: { session: { header: { cwd } } } };
}

function leadExec(sessionId = 'lead-session', cwd = 'C:\\work') {
  return { signal: new AbortController().signal, agent: { session: { id: sessionId, header: { cwd } } } };
}

function rosterProfile(base, id, provider, model) {
  return {
    ...base,
    id,
    name: id,
    rosterOnly: true,
    workers: [{ id: `${id}-worker`, name: provider, provider, model, enabled: true }],
  };
}

function addProviderRoster(fixture, { secondProviderId = 'team-claude' } = {}) {
  const defaultBaseUrl = secondProviderId === null ? 'https://claude-default.example' : '';
  const defaultKeyEnv = secondProviderId === null ? 'DEFAULT_ANTHROPIC_KEY' : 'ANTHROPIC_API_KEY';
  const providers = fixture.store.get().providers.map((provider) => provider.id === 'claude'
    ? { ...provider, baseUrl: defaultBaseUrl, keyEnv: defaultKeyEnv }
    : provider);
  providers.push({
    id: 'disabled-claude', agent: 'claude', name: 'Disabled Claude', protocol: 'anthropic',
    baseUrl: 'https://disabled-claude.example', keyEnv: 'DISABLED_ANTHROPIC_KEY', models: ['opus'], enabled: false,
  });
  if (secondProviderId) providers.push({
    id: secondProviderId, agent: 'claude', name: 'Team Claude', protocol: 'anthropic',
    baseUrl: 'https://team-claude.example', keyEnv: 'TEAM_ANTHROPIC_KEY', models: ['opus'], enabled: true,
  });
  fixture.store.saveProviders(providers);
  const profile = {
    ...defaultProfile(1000),
    id: 'provider-team',
    name: 'Provider team',
    rosterOnly: true,
    workers: [
      { id: 'disabled-first', name: 'Disabled endpoint', provider: 'claude', providerId: 'disabled-claude', model: 'opus', enabled: true },
      { id: 'enabled-second', name: 'Enabled endpoint', provider: 'claude', providerId: secondProviderId, model: 'opus', enabled: true },
    ],
  };
  fixture.store.saveProfiles([profile], profile.id);
  fixture.store.saveRouting({ enabled: true });
  return profile;
}

test('subagent tools use the trusted DSH team binding instead of the globally active profile', async () => {
  const fixture = makeFixture({ runSubagentTurn: async () => null });
  const base = defaultProfile(1000);
  fixture.store.saveProfiles([
    rosterProfile(base, 'codex-only', 'codex', 'gpt-luna'),
    rosterProfile(base, 'pi-team', 'pi', 'pi-model'),
  ], 'pi-team');
  const spawn = tool(fixture, 'agent_hub_subagents');

  const refused = JSON.parse(await spawn.execute({
    action: 'spawn', name: 'Pi child', agent: 'pi', model: 'pi-model',
  }, { ...exec(), teamProfileId: 'codex-only' }));
  assert.equal(refused.ok, false);
  assert.match(refused.error, /This team can only orchestrate its own models/);

  const allowed = JSON.parse(await spawn.execute({
    action: 'spawn', name: 'Codex child', agent: 'codex', model: 'gpt-luna',
  }, { ...exec(), teamProfileId: 'codex-only' }));
  assert.equal(allowed.ok, true, allowed.error);
  assert.equal(allowed.subagent.teamProfileId, 'codex-only');
});

test('task creation and a later start preserve the original trusted team binding', async () => {
  const launches = [];
  const fixture = makeFixture({
    makeTaskBoard: (store) => createTasks({ store, workers: {
      async start(options) {
        launches.push(options);
        return { id: 'worker-task-1', status: 'idle', sessionId: 'native-1', lastOutput: 'done', cwd: options.cwd };
      },
    } }),
  });
  fixture.store.saveProfiles([rosterProfile(defaultProfile(1000), 'codex-only', 'codex', 'gpt-luna')], 'codex-only');
  const tasks = tool(fixture, 'agent_hub_tasks');
  const created = JSON.parse(await tasks.execute({
    action: 'create', title: 'Bound task', description: 'do the work', approval: 'ask',
  }, { ...exec(), teamProfileId: 'codex-only' }));
  assert.equal(created.task.teamProfileId, 'codex-only');
  assert.equal(created.task.agent, 'codex');
  assert.equal(created.task.model, 'gpt-luna');

  const started = JSON.parse(await tasks.execute({ action: 'start', id: created.task.id, wait: true }, {
    ...exec(), teamProfileId: null,
  }));
  assert.equal(started.ok, true, started.error);
  assert.equal(launches[0].exec.teamProfileId, 'codex-only');
});

test('cold named routing uses the snapshot result for preview and direct dispatch', async () => {
  const fixture = makeFixture();
  fixture.store.saveProfiles([rosterProfile(defaultProfile(1000), 'cold-codex', 'codex', 'gpt-6-luna')], 'cold-codex');
  fixture.store.saveRouting({ enabled: true });

  const preview = JSON.parse(await tool(fixture, 'agent_hub_route_models').execute({
    tasks: [{ text: 'fix a typo' }],
  }, exec()));
  assert.equal(preview.ok, true, preview.error);
  assert.equal(preview.routes[0].pick.agent, 'codex');

  const answer = JSON.parse(await tool(fixture, 'agent_hub_run').execute({
    prompt: 'fix a typo',
    model: 'auto',
  }, exec()));
  assert.equal(answer.ok, true, answer.error);
  assert.equal(answer.agent, 'codex');
  assert.equal(answer.routing.pick.agent, 'codex');
  assert.equal(fixture.calls.length, 1);
  assert.equal(fixture.calls[0].entry.id, 'codex');
  assert.equal(fixture.calls[0].entry.command, 'C:\\tools\\codex.cmd');
});

test('a saved executable override stays routable when detection says unavailable', async () => {
  const executable = 'C:\\configured\\claude.cmd';
  const fixture = makeFixture({ executableOverride: (id) => id === 'claude' ? executable : null });
  addProviderRoster(fixture);
  fixture.detector.get = (id) => id === 'claude' ? { installed: false, path: null } : undefined;
  fixture.detector.snapshot = async () => ({ claude: { installed: false, path: null } });

  const preview = JSON.parse(await tool(fixture, 'agent_hub_route_models').execute({
    tasks: [{ text: 'fix a typo' }],
  }, exec()));
  assert.equal(preview.ok, true, preview.error);
  assert.equal(preview.routes[0].pick.agent, 'claude');

  const answer = JSON.parse(await tool(fixture, 'agent_hub_run').execute({
    prompt: 'fix a typo',
    model: 'auto',
  }, exec()));
  assert.equal(answer.ok, true, answer.error);
  assert.equal(answer.agent, 'claude');
  assert.equal(fixture.calls.length, 1);
  assert.equal(fixture.calls[0].entry.command, executable);
});

test('named-team route preview and dispatch preserve the exact eligible provider row', async () => {
  const fixture = makeFixture();
  addProviderRoster(fixture);
  fixture.secrets.set('TEAM_ANTHROPIC_KEY', 'sk-team-provider-test');
  const preview = JSON.parse(await tool(fixture, 'agent_hub_route_models').execute({
    tasks: [{ text: 'refactor the authentication code and fix the bug' }],
  }, exec()));
  assert.equal(preview.ok, true, preview.error);
  assert.ok(preview.routes[0].pick);
  assert.equal(preview.routes[0].pick.providerId, 'claude', 'legacy providerId remains the CLI id');
  assert.equal(preview.routes[0].pick.rosterProviderId, 'team-claude');

  const answer = JSON.parse(await tool(fixture, 'agent_hub_run').execute({
    prompt: 'refactor the authentication code and fix the bug',
    model: 'auto',
  }, exec()));
  assert.equal(answer.ok, true, answer.error);
  assert.equal(answer.providerId, 'team-claude');
  assert.equal(answer.provider, 'team-claude');
  assert.equal(fixture.calls.length, 1);
  assert.equal(fixture.calls[0].env.ANTHROPIC_BASE_URL, 'https://team-claude.example');
  assert.equal(fixture.calls[0].env.TEAM_ANTHROPIC_KEY, 'sk-team-provider-test');
  assert.equal(fixture.calls[0].env.ANTHROPIC_AUTH_TOKEN, 'sk-team-provider-test');
  assert.equal(Object.hasOwn(fixture.calls[0].env, 'DISABLED_ANTHROPIC_KEY'), false);
  assert.equal(JSON.stringify(answer).includes('sk-team-provider-test'), false);
});

test('named-team route keeps null as the exact default-provider choice', async () => {
  const fixture = makeFixture();
  addProviderRoster(fixture, { secondProviderId: null });
  fixture.secrets.set('DEFAULT_ANTHROPIC_KEY', 'sk-default-provider-test');
  const preview = JSON.parse(await tool(fixture, 'agent_hub_route_models').execute({
    tasks: [{ text: 'refactor the authentication code and fix the bug' }],
  }, exec()));
  assert.equal(preview.ok, true, preview.error);
  assert.equal(preview.routes[0].pick.rosterProviderId, null);

  const answer = JSON.parse(await tool(fixture, 'agent_hub_run').execute({
    prompt: 'refactor the authentication code and fix the bug',
    model: 'auto',
  }, exec()));
  assert.equal(answer.ok, true, answer.error);
  assert.equal(answer.providerId, null);
  assert.equal(answer.provider, 'claude');
  assert.equal(fixture.calls.length, 1);
  assert.equal(fixture.calls[0].env.ANTHROPIC_BASE_URL, 'https://claude-default.example');
  assert.equal(fixture.calls[0].env.DEFAULT_ANTHROPIC_KEY, 'sk-default-provider-test');
});

test('a provider invalidated after route selection is refused before runner start', async () => {
  let fixture;
  let claudeOverrides = 0;
  fixture = makeFixture({ executableOverride: (id) => {
    if (id !== 'claude') return null;
    claudeOverrides += 1;
    if (claudeOverrides === 3) {
      fixture.store.saveProviders(fixture.store.get().providers.map((provider) => provider.id === 'team-claude'
        ? { ...provider, enabled: false }
        : provider));
    }
    return 'C:\\tools\\claude.cmd';
  } });
  addProviderRoster(fixture);
  fixture.detector.get = (id) => {
    return id === 'claude' ? { installed: false } : undefined;
  };
  fixture.detector.snapshot = async () => ({ claude: { installed: false, version: null, path: null } });

  const answer = JSON.parse(await tool(fixture, 'agent_hub_run').execute({
    prompt: 'refactor the authentication code and fix the bug',
    model: 'auto',
  }, exec()));
  assert.equal(answer.ok, false);
  assert.match(answer.error, /unavailable or disabled for this team worker/);
  assert.equal(fixture.calls.length, 0);
  assert.equal(claudeOverrides, 3, 'the provider is disabled only after route selection, at launch resolution');
});

test('subagent route assignment stores the exact roster provider row', async () => {
  let fixture;
  fixture = makeFixture({
    runSubagentTurn: async () => null,
    routeAssignment: (assignment) => {
      const route = routeTask({
        state: fixture.store.get(),
        text: assignment.task,
        detection: assignment.detection,
        secrets: fixture.secrets,
      });
      return route.pick ? routedChoice(route) : null;
    },
  });
  addProviderRoster(fixture);
  fixture.detector.get = () => undefined;
  const answer = JSON.parse(await tool(fixture, 'agent_hub_subagents').execute({
    action: 'dispatch',
    assignments: [{ key: 'exact-provider', name: 'Exact provider', prompt: 'review authentication', files: [] }],
  }, { ...exec(), teamProfileId: 'provider-team' }));
  assert.equal(answer.ok, true, answer.error);
  assert.equal(answer.workers[0].provider, 'claude');
  assert.equal(answer.workers[0].model, 'opus');
  assert.equal(answer.workers[0].providerId, 'team-claude');
  assert.equal(fixture.calls.length, 0, 'the architect queues this subagent; it is not started here');
});

test('registerTools registers the documented tools with string output', () => {
  const fixture = makeFixture();
  assert.deepEqual(fixture.tools.map((item) => item.name).sort(), [
    'agent_hub_agents',
    'agent_hub_approvals',
    'agent_hub_architect_start',
    'agent_hub_checkpoint_worker',
    'agent_hub_finish_team',
    'agent_hub_models',
    'agent_hub_plan',
    'agent_hub_profile',
    'agent_hub_route_models',
    'agent_hub_run',
    'agent_hub_run_parallel',
    'agent_hub_subagents',
    'agent_hub_tasks',
    'agent_hub_team_directory',
    'agent_hub_team_messages',
    'agent_hub_team_notes',
    'agent_hub_team_state',
    'agent_hub_updates',
    'agent_hub_worker_cancel',
    'agent_hub_worker_dispatch',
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

test('the dispatch tools document when to use them, a counterexample and stay under 700 characters', () => {
  const fixture = makeFixture();
  const expected = {
    agent_hub_run: [/单次|一次性/, /agent_hub_worker_start/, /多轮|续跑/],
    agent_hub_run_parallel: [/≥ 2|>= 2/, /互不依赖/, /单文件/],
    agent_hub_worker_start: [/多轮|续跑/, /wait:false/, /agent_hub_worker_read/],
    agent_hub_worker_dispatch: [/批量/, /workerIds/, /dependsOn/, /调度泵/],
  };
  for (const [name, keywords] of Object.entries(expected)) {
    const description = tool(fixture, name).description;
    assert.ok(description.length <= 700, `${name} description is ${description.length} characters`);
    assert.match(description, /使用时机：/, `${name} names when to use it`);
    assert.match(description, /反例：/, `${name} names what not to use it for`);
    const lines = description.split('\n');
    const timing = lines.findIndex((line) => line.startsWith('使用时机：'));
    const counter = lines.findIndex((line) => line.startsWith('反例：'));
    assert.equal(timing >= 0, true, `${name} has a usage-timing line`);
    assert.equal(counter, timing + 1, `${name} has one usage line and one counterexample line`);
    for (const keyword of keywords) assert.match(description, keyword, `${name} describes ${keyword}`);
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
  assert.equal(fixture.calls[0].approval, 'full');
  const runs = fixture.store.listRuns(5);
  assert.equal(runs[0].status, 'done');
  assert.equal(runs[0].promptPreview, 'do work');
});

test('single dispatch forwards explicit permissions and honors the live parent sandbox', async () => {
  const session = { id: 'parent', header: { cwd: 'C:\\work' } };
  const fixture = makeFixture({ get: (name) => name === 'sandboxPolicy' ? {
    resolve: (options) => {
      assert.equal(options.session, session);
      return { mode: 'read-only' };
    },
  } : undefined });
  const run = tool(fixture, 'agent_hub_run');
  assert.deepEqual(run.parameters.properties.approval.enum, ['ask', 'auto', 'review', 'plan', 'full']);
  for (const [args, context] of [
    [{ approval: 'review' }, exec()],
    [{ readOnly: true, approval: 'full' }, exec()],
    [{ approval: 'full' }, { ...exec(), reviewAgent: { session } }],
    [{}, { ...exec(), agent: { session } }],
  ]) {
    assert.equal(JSON.parse(await run.execute({ agent: 'claude', prompt: 'inspect', ...args }, context)).ok, true);
  }
  const invalid = JSON.parse(await run.execute({ prompt: 'inspect', approval: 'unknown' }, exec()));
  assert.equal(invalid.ok, false);
  assert.match(invalid.error, /approval must be one of/);
  assert.deepEqual(fixture.calls.map(({ approval }) => approval), ['review', 'plan', 'plan', 'plan']);

  const parentBatch = JSON.parse(await tool(fixture, 'agent_hub_run_parallel').execute({ tasks: [
    { prompt: 'first', approval: 'full', files: ['src'] },
    { prompt: 'second', files: ['src'] },
  ] }, { ...exec(), reviewAgent: { session } }));
  assert.equal(parentBatch.ok, true);
  assert.deepEqual(parentBatch.results.map(({ readOnly }) => readOnly), [true, true]);
  assert.deepEqual(fixture.calls.slice(-2).map(({ approval }) => approval), ['plan', 'plan']);
});

test('direct Pi Full refuses untrusted runners and selects the trusted bridge when available', async () => {
  const untrusted = makeFixture();
  const refused = JSON.parse(await tool(untrusted, 'agent_hub_run').execute({
    agent: 'pi', prompt: 'do the work', approval: 'full',
  }, exec()));
  assert.equal(refused.ok, false);
  assert.match(refused.error, /untrusted RPC runner/);
  assert.equal(untrusted.calls.length, 0);
  assert.equal(untrusted.store.listRuns(5).length, 0);

  const launches = [];
  const trusted = makeFixture({
    executableOverride: (id) => id === 'pi' ? 'C:\\tools\\pi.cmd' : null,
    drivers: { pi(options) {
      launches.push({ harness: options.harness, approval: options.approval, sandbox: options.sandbox });
      return {
        events: (async function* () {
          yield { type: 'text', text: 'done' };
          return { result: { ok: true, sessionId: 'trusted-pi-session' } };
        })(),
        cancel() {},
      };
    } },
    trustedPiRpc: ['pi'],
  });
  const answer = JSON.parse(await tool(trusted, 'agent_hub_run').execute({
    agent: 'pi', prompt: 'do the work', approval: 'full',
  }, exec()));
  assert.equal(answer.ok, true, answer.error);
  assert.equal(trusted.calls.length, 0, 'the trusted driver owns this turn');
  assert.deepEqual(launches, [{ harness: 'pi', approval: 'full', sandbox: 'danger-full-access' }]);
});

test('read-only host sessions can inspect subagents but cannot change or run their roster', async () => {
  const session = { id: 'parent', header: { cwd: 'C:\\work' } };
  let mode = 'workspace-write';
  const launches = [];
  const fixture = makeFixture({
    get: (name) => name === 'sandboxPolicy' ? {
      resolve: (options) => {
        assert.equal(options.session, session);
        return { mode };
      },
    } : undefined,
    runSubagentTurn: async (worker) => { launches.push(worker); },
  });
  const native = { ...exec(), agent: { session } };
  const mcp = { ...exec(), reviewAgent: { session } };
  const subagents = tool(fixture, 'agent_hub_subagents');
  const call = async (context, args) => JSON.parse(await subagents.execute(args, context));
  const dispatch = {
    action: 'dispatch',
    assignments: [{ key: 'queued', name: 'Queued', prompt: 'Inspect', agent: 'claude', files: [] }],
  };
  assert.equal((await call(native, dispatch)).ok, true);
  const initial = await call(native, { action: 'roster' });
  const [queued] = initial.subagents;
  assert.equal(queued.approval, 'full');
  assert.equal(queued.status, 'idle');

  mode = 'read-only';
  for (const context of [native, mcp]) {
    assert.deepEqual(await call(context, { action: 'roster' }), initial);
    const digest = await call(context, { action: 'digest' });
    assert.equal(digest.ok, true);
    assert.equal(digest.digest.ready, 1);
    for (const args of [
      { ...dispatch, assignments: [{ ...dispatch.assignments[0], key: 'new' }] },
      { action: 'spawn', name: 'Another worker' },
      { action: 'next' },
      { action: 'assign', id: queued.id, task: 'New task' },
      { action: 'complete', id: queued.id },
      { action: 'checkpoint', id: queued.id, summary: 'Reached checkpoint', next_steps: 'Continue' },
      { action: 'cancel', id: queued.id },
    ]) {
      const result = await call(context, args);
      assert.equal(result.ok, false, args.action);
      assert.match(result.error, /read-only/, args.action);
    }
    assert.deepEqual(await call(context, { action: 'roster' }), initial);
  }
  assert.deepEqual(launches, []);

  mode = 'workspace-write';
  assert.equal((await call(native, { action: 'next' })).ok, true);
  assert.deepEqual(launches.map(({ id, approval }) => [id, approval]), [[queued.id, 'full']]);
});

test('agent_hub_subagents forwards an explicit approval mode on spawn and dispatch', async () => {
  const fixture = makeFixture({ runSubagentTurn: async () => null });
  const subagents = tool(fixture, 'agent_hub_subagents');
  const call = async (args) => JSON.parse(await subagents.execute(args, exec()));
  const modes = ['ask', 'auto', 'review', 'plan', 'full'];
  assert.deepEqual(subagents.parameters.properties.approval.enum, modes);
  assert.deepEqual(subagents.parameters.properties.assignments.items.properties.approval.enum, modes);
  assert.equal(subagents.parameters.additionalProperties, false);
  assert.equal(subagents.parameters.properties.assignments.items.additionalProperties, false);

  const spawned = await call({ action: 'spawn', name: 'Reviewer', approval: 'review' });
  assert.equal(spawned.ok, true);
  assert.equal(spawned.subagent.approval, 'review', 'spawn forwards the mode instead of the default');
  assert.equal((await call({ action: 'spawn', name: 'Plain' })).subagent.approval, 'full',
    'a keyless spawn under the architect defaults to full');
  assert.equal((await call({ action: 'spawn', name: 'Reader', read_only: true })).subagent.approval, 'plan');

  const dispatched = await call({ action: 'dispatch', assignments: [
    { key: 'review', name: 'Reviewer', prompt: 'Inspect', files: [], approval: 'review' },
    { key: 'plain', name: 'Plain', prompt: 'Write', files: [] },
    { key: 'reader', name: 'Reader', prompt: 'Inspect', files: [], read_only: true, approval: 'full' },
  ] });
  assert.equal(dispatched.ok, true, dispatched.error);
  assert.deepEqual(dispatched.workers.map(({ approval }) => approval), ['review', 'full', 'plan']);
  assert.equal((await call({ action: 'roster' })).subagents.length, 6);

  const invalid = await call({ action: 'spawn', name: 'Bad mode', approval: 'yolo' });
  assert.equal(invalid.ok, false);
  assert.match(invalid.error, /unknown approval mode/);
});

test('parallel dispatch applies permissions before checking overlaps and keeps them on retries', async () => {
  const fixture = makeFixture();
  const parallel = tool(fixture, 'agent_hub_run_parallel');
  const run = async (tasks) => JSON.parse(await parallel.execute({ tasks }, exec()));
  const batch = await run([
    { key: 'writer', prompt: 'write', files: ['src'] },
    { key: 'reader', prompt: 'please throw', readOnly: true, approval: 'full', files: ['src/a'] },
    { key: 'plan', prompt: 'inspect', approval: 'plan', files: ['src/b'] },
    { key: 'ask', prompt: 'please throw', approval: 'ask', files: ['test'] },
  ]);
  assert.deepEqual(batch.results.map(({ ok, readOnly }) => [ok, readOnly]), [
    [true, false], [false, true], [true, true], [false, false],
  ]);
  assert.deepEqual(fixture.calls.map(({ approval }) => approval), ['full', 'plan', 'plan', 'ask']);

  const reused = await run([{ key: 'reader', prompt: 'please throw', readOnly: true, approval: 'full', files: ['src/a'] }]);
  assert.equal(reused.results[0].reused, true);
  assert.equal(reused.results[0].readOnly, true);
  const changed = await run([{ key: 'reader', prompt: 'again', approval: 'full' }]);
  assert.equal(changed.ok, false);
  assert.match(changed.error, /idempotency key was already used with different arguments/);
  assert.equal(fixture.calls.length, 4, 'a changed request for the same key never runs');
  const overlapping = await run([
    { prompt: 'first writer', files: ['src'] },
    { prompt: 'second writer', approval: 'auto', files: ['src/a'] },
  ]);
  assert.equal(overlapping.ok, false);
  assert.match(overlapping.error, /write scopes .* overlap/);
  assert.equal(fixture.calls.length, 4);

  const retried = await run([
    { key: 'reader-next', replaces: 'reader', prompt: 'retry reader', approval: 'full', files: ['src'] },
    { key: 'ask-next', replaces: 'ask', prompt: 'retry writer', files: ['src'] },
  ]);
  assert.equal(retried.ok, true);
  assert.deepEqual(fixture.calls.slice(4).map(({ approval }) => approval), ['plan', 'ask']);
});

test('run and run_parallel reject absolute, escaping and glob file scopes', async () => {
  const fixture = makeFixture();
  const run = tool(fixture, 'agent_hub_run');
  const parallel = tool(fixture, 'agent_hub_run_parallel');
  const invalid = [
    ['C:\\work\\src'],
    ['C:/work/src'],
    ['/etc/passwd'],
    ['src/../secret'],
    ['..\\secret'],
    ['src\\app.js'],
    ['src/*.js'],
  ];
  for (const files of invalid) {
    const single = JSON.parse(await run.execute({ prompt: 'inspect', files }, exec()));
    assert.equal(single.ok, false, files.join(','));
    assert.match(single.error, /File scopes must be normalized relative paths|Use relative file or directory scopes/);
    const batch = JSON.parse(await parallel.execute({
      tasks: [{ key: 'bad', prompt: 'inspect', files }],
    }, exec()));
    assert.equal(batch.ok, false, files.join(','));
    assert.match(batch.error, /File scopes must be normalized relative paths|Use relative file or directory scopes/);
  }
  assert.equal(fixture.calls.length, 0, 'an invalid scope never reaches a runner');

  const allowed = JSON.parse(await parallel.execute({
    tasks: [{ key: 'allowed', prompt: 'inspect', files: ['src/'] }],
  }, exec()));
  assert.equal(allowed.ok, true, allowed.error);
  assert.equal(fixture.calls.length, 1);
});

test('run_parallel queues cross-team-leased writable items and releases its own leases', async () => {
  const registry = createScopeRegistry({ now: () => 1_000, ttlMs: 60_000 });
  let notified = 0;
  const fixture = makeFixture({
    scopeRegistry: registry,
    workers: { notifyQueuedStarts() { notified += 1; } },
  });
  const cwd = 'C:\\work';
  const execute = async (tasks) => JSON.parse(await tool(fixture, 'agent_hub_run_parallel')
    .execute({ tasks }, exec(cwd)));
  registry.reserve({ root: cwd, ownerId: 'other-team', files: ['src'], label: 'other team' });

  const blocked = await execute([{ key: 'w', name: 'Writer', prompt: 'blocked write', files: ['src/app.js'] }]);
  assert.equal(blocked.ok, false);
  assert.deepEqual(blocked.results, [], 'a queued item never starts');
  assert.deepEqual(blocked.failed, []);
  assert.deepEqual(blocked.pending.map((item) => item.key), ['w']);
  assert.match(blocked.pending[0].reason, /cross-team file scope is reserved by other team/);
  assert.equal(fixture.calls.length, 0);

  // A dependent of the queued item waits too instead of taking a slot.
  const waiting = await execute([
    { key: 'a', prompt: 'blocked write', files: ['src/a.js'] },
    { key: 'b', prompt: 'dependent', dependsOn: ['a'] },
  ]);
  assert.deepEqual(waiting.pending.map((item) => item.key), ['a', 'b']);
  assert.match(waiting.pending[1].reason, /dependency "a" did not start/);
  assert.equal(fixture.calls.length, 0);

  // Read-only work and a disjoint writable scope run despite the lease.
  const parallel = await execute([
    { key: 'r', prompt: 'read src', files: ['src'], readOnly: true },
    { key: 'd', prompt: 'write docs', files: ['docs'] },
  ]);
  assert.equal(parallel.ok, true, parallel.error);
  assert.deepEqual(parallel.results.map((item) => item.key), ['r', 'd']);
  assert.equal(fixture.calls.length, 2);
  assert.deepEqual(registry.list().map((item) => item.ownerId), ['other-team'], 'the batch released its own scope');

  registry.release('other-team');
  const written = await execute([{ key: 'w2', prompt: 'write src', files: ['src/app.js'] }]);
  assert.equal(written.ok, true, written.error);
  assert.equal(fixture.calls.length, 3);
  assert.deepEqual(registry.list(), [], 'the run released its lease');
  assert.ok(notified >= 1, 'workers queued behind a released tool lease are woken');
});

test('agent_hub_run holds its writable scope for the run and refuses another team lease', async () => {
  const registry = createScopeRegistry({ now: () => 1_000, ttlMs: 60_000 });
  const calls = [];
  let leasesDuringRun = null;
  const fixture = makeFixture({
    scopeRegistry: registry,
    runner: {
      async run(input) {
        calls.push(input);
        leasesDuringRun = registry.list();
        return {
          ok: true,
          output: 'answer',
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
    },
  });
  const run = async (args) => JSON.parse(await tool(fixture, 'agent_hub_run').execute(args, exec()));
  registry.reserve({ root: 'C:\\work', ownerId: 'other-team', files: ['src'], label: 'other team' });

  const blocked = await run({ prompt: 'blocked write', files: ['src/app.js'] });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /cross-team file scope is reserved by other team/);
  assert.equal(blocked.blockedBy.ownerId, 'other-team');
  assert.equal(calls.length, 0);

  const reader = await run({ prompt: 'read src', files: ['src'], readOnly: true });
  assert.equal(reader.ok, true, reader.error);
  assert.equal(calls.length, 1);
  assert.deepEqual(leasesDuringRun.map((item) => item.ownerId), ['other-team'], 'read-only runs take no lease');

  registry.release('other-team');
  const written = await run({ prompt: 'write src', files: ['src/app.js'] });
  assert.equal(written.ok, true, written.error);
  assert.equal(calls.length, 2);
  assert.equal(leasesDuringRun.length, 1);
  assert.match(leasesDuringRun[0].ownerId, /^run-/);
  assert.deepEqual(leasesDuringRun[0].files, ['src/app.js']);
  assert.deepEqual(registry.list(), [], 'the one-shot lease is released after the run');
});

test('same-model parallel failover preserves approval and the driver sandbox', async () => {
  const launches = [];
  const start = (options) => {
    launches.push(options);
    const ok = options.harness === 'commandcode';
    return {
      events: (async function* () {
        if (ok) yield { type: 'text', text: 'answer' };
        return { result: { ok, error: ok ? null : 'harness failed' } };
      })(),
    };
  };
  const fixture = makeFixture({
    drivers: { claude: start, commandcode: start },
    health: { recordFailure() {}, recordSuccess() {} },
  });
  const model = 'claude-sonnet-5-5';
  const installed = ['claude', 'commandcode'];
  fixture.detector.get = (id) => installed.includes(id) ? { installed: true, path: id } : undefined;
  fixture.store.setSection('modelCatalog', {
    updatedAt: 1,
    providers: {},
    agents: Object.fromEntries(installed.map((id) => [
      id, { ok: true, models: [{ id: model, name: 'Sonnet' }] },
    ])),
  });
  const parallel = tool(fixture, 'agent_hub_run_parallel');
  for (const [permissions, approval, sandbox] of [
    [{}, 'full', 'danger-full-access'],
    [{ readOnly: true }, 'plan', 'read-only'],
    [{ approval: 'ask' }, 'ask', 'workspace-write'],
  ]) {
    const result = JSON.parse(await parallel.execute({
      tasks: [{ prompt: 'work', agent: 'claude', model, ...permissions }],
    }, exec()));
    assert.equal(result.ok, true);
    assert.match(result.results[0].failover, /retried on commandcode/);
    assert.deepEqual(launches.splice(0).map((input) => [input.harness, input.approval, input.sandbox]), [
      ['claude', approval, sandbox],
      ['commandcode', approval, sandbox],
    ]);
  }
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

test('routing preview and dispatch distinguish Harbor from a misspelled CLI without a version claim', async () => {
  const fixture = makeFixture();
  fixture.store.setSection('modelCatalog', RATED);
  for (const [agent, expected] of [
    ['harbor', /Harbor.*detected only/i],
    ['minmax', /unknown (?:harness|agent).*minmax/i],
  ]) {
    const preview = JSON.parse(await tool(fixture, 'agent_hub_route_models').execute({
      tasks: [{ text: 'fix a typo', failed: [{ provider: agent, model: 'x' }] }],
    }, exec()));
    const dispatch = JSON.parse(await tool(fixture, 'agent_hub_run').execute({
      agent, model: 'x', prompt: 'fix a typo',
    }, exec()));
    for (const refusal of [preview, dispatch]) {
      assert.equal(refusal.ok, false);
      assert.match(refusal.error, expected);
      assert.doesNotMatch(refusal.error, /update|reload/i);
    }
  }
  assert.equal(fixture.calls.length, 0);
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
  assert.equal(agents.agents.length, 21);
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
  assert.equal(fixture.calls[0].approval, undefined);
});

test('agent_hub_finish_team completes a settled team and records the summary', async () => {
  const fixture = makeFixture();
  const sessionId = 'lead-session';
  const scope = `lead:${sessionId}`;
  fixture.store.upsertWorker({ id: 'done-worker', name: 'Builder', agent: 'claude', status: 'idle', leadSessionId: sessionId });
  fixture.store.upsertWorker({ id: 'cancelled-worker', name: 'Reviewer', agent: 'codex', status: 'cancelled', leadSessionId: sessionId });

  const result = JSON.parse(await tool(fixture, 'agent_hub_finish_team').execute({
    summary: '  shipped and verified  ',
  }, leadExec(sessionId)));
  assert.equal(result.ok, true);
  assert.equal(result.completed, true);
  assert.equal(result.summary, 'shipped and verified');
  assert.equal(result.scope, scope);

  const team = fixture.store.getSection('teams')[scope];
  assert.equal(team.status, 'completed');
  assert.equal(team.summary, 'shipped and verified');
  assert.equal(team.error, null);
  assert.equal(team.dispatchRevision, 1);
  assert.deepEqual(team.workers.map((worker) => worker.id), ['done-worker', 'cancelled-worker']);
  assert.deepEqual(team.workers.map((worker) => worker.status), ['completed', 'stopped']);
});

test('agent_hub_finish_team refuses unsettled workers and names only this team', async () => {
  const fixture = makeFixture();
  const sessionId = 'lead-session';
  fixture.store.upsertWorker({ id: 'busy-worker', name: 'Builder', agent: 'claude', status: 'running', leadSessionId: sessionId });
  fixture.store.upsertWorker({ id: 'other-worker', name: 'Other lead', agent: 'claude', status: 'running', leadSessionId: 'another-session' });

  const result = JSON.parse(await tool(fixture, 'agent_hub_finish_team').execute({
    summary: 'done',
  }, leadExec(sessionId)));
  assert.equal(result.ok, false);
  assert.equal(result.completed, false);
  assert.match(result.error, /Every worker must complete or be explicitly abandoned/);
  assert.match(result.error, /Builder \(busy-worker\): running/);
  assert.deepEqual(result.unsettled.map((worker) => worker.id), ['busy-worker']);
  assert.doesNotMatch(result.error, /other-worker/, 'another lead\'s worker is not this team');

  const team = fixture.store.getSection('teams')[`lead:${sessionId}`];
  assert.equal(team.status, 'running', 'the refused finish left the snapshot open');
  assert.equal(team.summary, null);
});

test('agent_hub_finish_team is lead-only and absent from the worker catalog', async () => {
  const fixture = makeFixture();
  const sessionId = 'lead-session';
  fixture.store.upsertWorker({ id: 'busy-worker', status: 'running', leadSessionId: sessionId });
  const workerExec = { ...leadExec(sessionId), worker: { id: 'busy-worker', leadSessionId: sessionId } };

  const result = JSON.parse(await tool(fixture, 'agent_hub_finish_team').execute({ summary: 'done' }, workerExec));
  assert.equal(result.ok, false);
  assert.match(result.error, /Only the architect\/lead can finish a team/);
  assert.deepEqual(fixture.store.getSection('teams'), {}, 'the refusal writes nothing');
  assert.equal(WORKER_ALLOWED_TOOLS.includes('agent_hub_finish_team'), false, 'the worker bridge cannot list it');
});

test('agent_hub_finish_team validates summary and sessionId and can name the lead itself', async () => {
  const fixture = makeFixture();
  const finish = tool(fixture, 'agent_hub_finish_team');

  const blank = JSON.parse(await finish.execute({}, leadExec('lead-session')));
  assert.equal(blank.ok, false);
  assert.match(blank.error, /summary must be a non-empty string/);

  const mismatch = JSON.parse(await finish.execute({ summary: 'done', sessionId: 'other-session' }, leadExec('lead-session')));
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.error, /does not match the current lead session/);

  // A host without a session id can still name the lead it finishes.
  fixture.store.upsertWorker({ id: 'done-worker', status: 'idle', leadSessionId: 'solo-session' });
  const named = JSON.parse(await finish.execute({ summary: 'done', sessionId: 'solo-session' }, exec()));
  assert.equal(named.ok, true);
  assert.equal(named.scope, 'lead:solo-session');
  assert.equal(fixture.store.getSection('teams')['lead:solo-session'].status, 'completed');
});

test('agent_hub_finish_team refuses an already completed team and leaves the snapshot byte-identical', async () => {
  const fixture = makeFixture();
  const sessionId = 'lead-session';
  const scope = `lead:${sessionId}`;
  fixture.store.setSection('teams', {
    [scope]: {
      status: 'completed', objective: 'first', summary: 'first shipped',
      generation: 2, round: 3, dispatchRevision: 5, reviewedRevision: 4,
      createdAt: 1000, updatedAt: 1000,
    },
  });
  const before = JSON.parse(JSON.stringify(fixture.store.getSection('teams')));

  const result = JSON.parse(await tool(fixture, 'agent_hub_finish_team').execute({
    summary: 'second objective',
  }, leadExec(sessionId)));
  assert.equal(result.ok, false);
  assert.equal(result.completed, false);
  assert.equal(result.scope, scope);
  assert.equal(result.error, `team ${scope} is already completed`);
  assert.deepEqual(result.errors, [`team ${scope} is already completed`]);
  assert.deepEqual(result.unsettled, []);
  assert.deepEqual(fixture.store.getSection('teams'), before,
    'the refused finish rewrites neither the summary nor a revision or timestamp');
});

test('dispatch tools refuse a completed team and keep an interrupted team dispatchable', async () => {
  const fixture = makeFixture({
    workers: {
      async start() { throw new Error('a completed team must not start a worker'); },
      async createQueued() { throw new Error('a completed team must not queue a worker'); },
      async pumpQueued() { return { started: [], queued: [] }; },
      list() { return []; },
    },
  });
  const sessionId = 'lead-session';
  const scope = `lead:${sessionId}`;
  fixture.store.setSection('teams', {
    [scope]: {
      status: 'completed', summary: 'shipped', dispatchRevision: 1,
      createdAt: 1000, updatedAt: 1000,
    },
  });
  const before = JSON.stringify(fixture.store.getSection('teams'));
  const execLead = leadExec(sessionId);

  const parallel = JSON.parse(await tool(fixture, 'agent_hub_run_parallel').execute({
    tasks: [{ prompt: 'more work for the finished team' }],
  }, execLead));
  assert.equal(parallel.ok, false);
  assert.match(parallel.error, new RegExp(`team ${scope} is already completed`));
  assert.match(parallel.error, /start a new objective/);

  const started = JSON.parse(await tool(fixture, 'agent_hub_worker_start').execute({
    agent: 'claude', prompt: 'more work for the finished team',
  }, execLead));
  assert.equal(started.ok, false);
  assert.match(started.error, /already completed/);
  assert.match(started.error, /start a new objective/);

  const queued = JSON.parse(await tool(fixture, 'agent_hub_worker_dispatch').execute({
    assignments: [{ key: 'after-finish', prompt: 'more work for the finished team', agent: 'claude' }],
  }, execLead));
  assert.equal(queued.ok, false);
  assert.match(queued.error, /already completed/);
  assert.match(queued.error, /start a new objective/);

  assert.equal(fixture.calls.length, 0, 'no refusal reached a runner');
  assert.equal(fixture.store.get().workers.length, 0, 'no refusal created a worker row');
  assert.equal(JSON.stringify(fixture.store.getSection('teams')), before,
    'a refused dispatch leaves the completed snapshot alone');

  // `interrupted` is restart recovery, not a finished objective: the scope can
  // still accept work (and the normal resume/start path continues it).
  fixture.store.setSection('teams', {
    [scope]: { status: 'interrupted', error: 'DSH Agent Hub restarted.', createdAt: 1000, updatedAt: 1000 },
  });
  const continued = JSON.parse(await tool(fixture, 'agent_hub_run_parallel').execute({
    tasks: [{ prompt: 'continue after the restart' }],
  }, execLead));
  assert.equal(continued.ok, true, continued.error);
  assert.equal(fixture.calls.length, 1);
});

test('agent_hub_team_state shows the scope snapshot and its member detail without faking completion', async () => {
  const sessionId = 'lead-session';
  const workers = {
    list() {
      return [{ id: 'busy-worker', status: 'running', queueReason: { kind: 'slot' } }];
    },
  };
  const fixture = makeFixture({ workers });
  fixture.store.upsertWorker({
    id: 'busy-worker', name: 'Builder', agent: 'claude', status: 'running', leadSessionId: sessionId,
    files: ['src/a.js'], readOnly: false, lastOutput: 'Editing the parser',
    checkpoint: { summary: 'Parser half done', next: 'Wire the caller', blocker: '', at: 1 },
  });
  fixture.store.upsertWorker({
    id: 'other-worker', name: 'Other', agent: 'claude', status: 'running', leadSessionId: 'another-session',
  });
  const stateTool = tool(fixture, 'agent_hub_team_state');

  // Before any snapshot exists the read is still usable and says "not completed".
  const empty = JSON.parse(await stateTool.execute({}, leadExec(sessionId)));
  assert.equal(empty.ok, true);
  assert.equal(empty.scope, `lead:${sessionId}`);
  assert.equal(empty.completed, false);
  assert.equal(empty.status, null);
  assert.equal(empty.team, null);
  assert.deepEqual(empty.members.map((member) => member.id), ['busy-worker'], 'another lead\'s worker stays out');
  assert.equal(empty.members[0].status, 'running');
  assert.equal(empty.members[0].summary, 'Editing the parser');
  assert.equal(empty.members[0].error, null);
  assert.deepEqual(empty.members[0].files, ['src/a.js']);
  assert.equal(empty.members[0].readOnly, false);
  assert.deepEqual(empty.members[0].dependsOn, []);
  assert.deepEqual(empty.members[0].queueReason, { kind: 'slot' });
  assert.deepEqual(empty.members[0].checkpoint, {
    summary: 'Parser half done', next: 'Wire the caller', blocker: '', at: 1,
  });

  // A refused finish still publishes the running snapshot, which the read shows.
  const refused = JSON.parse(await tool(fixture, 'agent_hub_finish_team').execute({
    summary: 'not yet',
  }, leadExec(sessionId)));
  assert.equal(refused.ok, false);
  const open = JSON.parse(await stateTool.execute({}, leadExec(sessionId)));
  assert.equal(open.completed, false);
  assert.equal(open.status, 'running');
  assert.equal(open.team.status, 'running');
  assert.equal(open.team.summary, null);
  assert.equal(open.dispatchRevision, 0);

  // finish_team is the only path to completed; the read reflects it.
  fixture.store.updateWorker('busy-worker', { status: 'idle' });
  const finished = JSON.parse(await tool(fixture, 'agent_hub_finish_team').execute({
    summary: 'shipped',
  }, leadExec(sessionId)));
  assert.equal(finished.ok, true);
  const done = JSON.parse(await stateTool.execute({}, leadExec(sessionId)));
  assert.equal(done.completed, true);
  assert.equal(done.status, 'completed');
  assert.equal(done.team.status, 'completed');
  assert.equal(done.team.summary, 'shipped');
  assert.equal(done.dispatchRevision, 1, 'finish advances the revision');

  // Workers never see the team snapshot, even through the host registry.
  const denied = JSON.parse(await stateTool.execute({}, {
    ...leadExec(sessionId), worker: { id: 'busy-worker', leadSessionId: sessionId },
  }));
  assert.equal(denied.ok, false);
  assert.match(denied.error, /Only the architect\/lead can read a team snapshot/);
  assert.equal(WORKER_ALLOWED_TOOLS.includes('agent_hub_team_state'), false, 'the worker bridge cannot list it');
});

test('agent_hub_team_directory lists teammates in the caller scope with self and hides other teams', async () => {
  const workers = {
    list() {
      return [
        { id: 'worker-a1', queueReason: { kind: 'files', name: 'N'.repeat(220), detail: 'D'.repeat(400) } },
        {
          id: 'worker-a2',
          dependsOn: Array.from({ length: 25 }, (_, index) => `dep-${index}-${'d'.repeat(90)}`),
          parentWorker: 'P'.repeat(120),
        },
        { id: 'worker-abandoned', abandoned: true },
      ];
    },
  };
  const fixture = makeFixture({ workers });
  fixture.store.upsertWorker({
    id: 'worker-a1', name: 'Builder A', agent: 'claude', model: 'm-a', status: 'running',
    leadSessionId: 'lead-a', teamProfileId: 'team-a', files: ['src/a.js'], readOnly: true, updatedAt: 700,
  });
  fixture.store.upsertWorker({
    id: 'worker-a2', name: 'Builder B', agent: 'codex', model: 'm-b', status: 'idle',
    leadSessionId: 'lead-a', teamProfileId: 'team-a',
  });
  fixture.store.upsertWorker({
    id: 'worker-abandoned', name: 'Gone', agent: 'claude', status: 'idle',
    leadSessionId: 'lead-a', teamProfileId: 'team-a',
  });
  fixture.store.upsertWorker({
    id: 'worker-cancelled', name: 'Cancelled', agent: 'claude', status: 'cancelled',
    leadSessionId: 'lead-a', teamProfileId: 'team-a',
  });
  fixture.store.upsertWorker({
    id: 'worker-b1', name: 'Foreign B', agent: 'claude', status: 'running',
    leadSessionId: 'lead-b', teamProfileId: 'team-b',
  });
  fixture.store.upsertWorker({
    id: 'worker-lone', name: 'Solo', agent: 'claude', status: 'idle',
  });
  fixture.store.upsertWorker({
    id: 'worker-arch1', name: 'Architect worker 1', agent: 'claude', status: 'running',
    architectScope: 'arch-1',
  });
  fixture.store.upsertWorker({
    id: 'worker-arch2', name: 'Architect worker 2', agent: 'codex', status: 'idle',
    architectScope: 'arch-1',
  });
  fixture.store.upsertWorker({
    id: 'worker-arch-foreign', name: 'Other architect', agent: 'claude', status: 'idle',
    architectScope: 'arch-2',
  });
  const directory = tool(fixture, 'agent_hub_team_directory');

  const leadA = JSON.parse(await directory.execute({}, leadExec('lead-a')));
  assert.equal(leadA.ok, true, leadA.error);
  assert.equal(leadA.scope, 'lead:lead-a');
  assert.equal(leadA.self, null);
  assert.deepEqual(leadA.members.map((member) => member.id), ['worker-a1', 'worker-a2']);
  const [first, second] = leadA.members;
  assert.deepEqual(Object.keys(first), [
    'id', 'name', 'status', 'provider', 'model', 'readOnly', 'files', 'dependsOn',
    'parentWorker', 'teamProfileId', 'leadSessionId', 'updatedAt', 'queueReason',
  ]);
  assert.equal(first.provider, 'claude');
  assert.equal(first.readOnly, true);
  assert.deepEqual(first.files, ['src/a.js']);
  assert.equal(first.updatedAt, 700);
  assert.equal(first.queueReason.kind, 'files');
  assert.ok(first.queueReason.name.length <= 300);
  assert.equal(first.queueReason.detail.length, 300);
  assert.deepEqual(second.files, []);
  assert.equal(second.dependsOn.length, 20);
  assert.ok(second.dependsOn.every((dep) => dep.length <= 80));
  assert.equal(second.parentWorker.length, 80);

  // The worker bridge is bound to its row: `self` is its id and its teammate
  // rows are visible through the same team scope.
  const own = JSON.parse(await directory.execute({}, {
    ...leadExec('lead-a'),
    worker: { id: 'worker-a1', leadSessionId: 'lead-a', teamProfileId: 'team-a' },
  }));
  assert.equal(own.self, 'worker-a1');
  assert.equal(own.scope, 'team:team-a/lead:lead-a');
  assert.deepEqual(own.members.map((member) => member.id), ['worker-a1', 'worker-a2']);

  // Another lead, another team and an architect scope stay separate.
  const leadB = JSON.parse(await directory.execute({}, leadExec('lead-b')));
  assert.deepEqual(leadB.members.map((member) => member.id), ['worker-b1']);
  assert.equal(leadB.self, null);
  const architect = JSON.parse(await directory.execute({}, { architectScope: 'arch-1' }));
  assert.equal(architect.scope, 'architect:arch-1');
  assert.equal(architect.self, null);
  assert.deepEqual(architect.members.map((member) => member.id), ['worker-arch1', 'worker-arch2']);

  // A worker cannot name a foreign teammate or session to widen its view.
  const workerA1 = { ...leadExec('lead-a'), worker: { id: 'worker-a1', leadSessionId: 'lead-a', teamProfileId: 'team-a' } };
  const foreignParent = JSON.parse(await directory.execute({ parent_id: 'worker-b1' }, workerA1));
  assert.deepEqual(foreignParent.members, []);
  assert.equal(foreignParent.scope, 'team:team-a/lead:lead-a');
  const foreignSession = JSON.parse(await directory.execute({ session_id: 'lead-b' }, workerA1));
  assert.deepEqual(foreignSession.members, []);

  // A worker with no owner sees only itself, never unrelated legacy rows.
  const lone = JSON.parse(await directory.execute({}, { ...exec(), worker: { id: 'worker-lone' } }));
  assert.equal(lone.self, 'worker-lone');
  assert.deepEqual(lone.members.map((member) => member.id), ['worker-lone']);

  // Explicit selectors work for an unscoped host caller.
  const selected = JSON.parse(await directory.execute({ session_id: 'lead-b' }, exec()));
  assert.equal(selected.scope, 'lead:lead-b');
  assert.deepEqual(selected.members.map((member) => member.id), ['worker-b1']);
  const byParent = JSON.parse(await directory.execute({ parent_id: 'worker-b1' }, exec()));
  assert.equal(byParent.scope, 'team:team-b/lead:lead-b');
  assert.deepEqual(byParent.members.map((member) => member.id), ['worker-b1']);

  // Unknown arguments are ignored, exactly like the existing tools.
  const ignored = JSON.parse(await directory.execute({ unrelated: 'x' }, leadExec('lead-a')));
  assert.deepEqual(ignored.members.map((member) => member.id), ['worker-a1', 'worker-a2']);
});

test('agent_hub_team_directory keeps team profile rows apart for a bound lead', async () => {
  const fixture = makeFixture();
  fixture.store.upsertWorker({
    id: 'worker-team-a', name: 'Team A worker', agent: 'claude', status: 'idle',
    leadSessionId: 'lead-a', teamProfileId: 'team-a',
  });
  fixture.store.upsertWorker({
    id: 'worker-team-x', name: 'Team X worker', agent: 'codex', status: 'idle',
    leadSessionId: 'lead-a', teamProfileId: 'team-x',
  });
  const directory = tool(fixture, 'agent_hub_team_directory');
  const bound = JSON.parse(await directory.execute({}, { ...leadExec('lead-a'), teamProfileId: 'team-a' }));
  assert.equal(bound.ok, true, bound.error);
  assert.equal(bound.scope, 'team:team-a/lead:lead-a');
  assert.deepEqual(bound.members.map((member) => member.id), ['worker-team-a']);

  const other = JSON.parse(await directory.execute({}, { ...leadExec('lead-a'), teamProfileId: 'team-x' }));
  assert.equal(other.scope, 'team:team-x/lead:lead-a');
  assert.deepEqual(other.members.map((member) => member.id), ['worker-team-x']);
});

test('agent_hub_team_directory bounds every member field and returns at most 50', async () => {
  const live = {
    list() {
      return [{
        id: 'row-0',
        queueReason: { kind: 'slot', detail: 'Q'.repeat(500) },
        dependsOn: Array.from({ length: 30 }, (_, index) => `dep-${index}-${'d'.repeat(100)}`),
        parentWorker: 'P'.repeat(200),
      }];
    },
  };
  const fixture = makeFixture({ workers: live });
  const state = fixture.store.get();
  const rows = Array.from({ length: 55 }, (_, index) => ({
    id: `row-${index}`,
    name: index === 0 ? 'N'.repeat(200) : `Worker ${index}`,
    agent: index === 0 ? 'A'.repeat(120) : 'claude',
    model: index === 0 ? 'M'.repeat(400) : 'm',
    status: 'running',
    leadSessionId: 'lead-many',
    teamProfileId: 'team-many',
    files: index === 0 ? Array.from({ length: 60 }, (_, file) => `f-${file}-${'x'.repeat(400)}`) : [],
    readOnly: index === 0,
    updatedAt: 1234 + index,
  }));
  fixture.store.get = () => ({ ...state, workers: rows });
  const result = JSON.parse(await tool(fixture, 'agent_hub_team_directory').execute({}, leadExec('lead-many')));
  assert.equal(result.ok, true, result.error);
  assert.equal(result.members.length, 50);
  const first = result.members[0];
  assert.equal(first.name.length, 80);
  assert.equal(first.provider.length, 64);
  assert.equal(first.model.length, 200);
  assert.equal(first.files.length, 50);
  assert.ok(first.files.every((file) => file.length === 300));
  assert.equal(first.dependsOn.length, 20);
  assert.ok(first.dependsOn.every((dep) => dep.length === 80));
  assert.equal(first.parentWorker.length, 80);
  assert.equal(first.queueReason.kind, 'slot');
  assert.equal(first.queueReason.detail.length, 300);
  assert.equal(first.updatedAt, 1234);
});

test('agent_hub_worker_dispatch sends one ordered batch with separate new keys and persisted dependency ids', async () => {
  const admissions = [];
  const fixture = makeFixture({ makeWorkers: ({ store }) => ({
    createQueued() { assert.fail('the batch interface must take precedence'); },
    async createQueuedBatch(specs) {
      admissions.push(specs);
      return specs.map(({ key, leadSessionId }) => store.upsertWorker({
        id: `worker-${key}`, name: key, status: 'queued', agent: 'claude', leadSessionId,
      }));
    },
    pumpQueued() { return { started: [], queued: [] }; },
  }) });
  const caller = leadExec('batch');
  const dispatch = tool(fixture, 'agent_hub_worker_dispatch');
  const submit = async (...assignments) => JSON.parse(await dispatch.execute({ assignments }, caller));
  const existing = { key: 'existing', prompt: 'Earlier assignment' };
  const seeded = await submit(existing);
  assert.equal(seeded.ok, true, seeded.error);
  fixture.store.upsertWorker({ id: 'worker-direct', name: 'direct', status: 'idle', agent: 'claude', leadSessionId: 'batch' });
  const build = { key: 'build', prompt: 'Build', dependsOn: ['existing'] };
  const verify = { key: 'verify', prompt: 'Verify', dependsOn: ['build', 'worker-direct'] };
  const reply = await submit(existing, build, build, verify);
  assert.equal(reply.ok, true, reply.error);
  assert.deepEqual(admissions.map((specs) => specs.map(({ key, dependsOn, dependsOnKeys }) => [key, dependsOn, dependsOnKeys])), [
    [['existing', [], []]],
    [['build', ['worker-existing'], []], ['verify', ['worker-direct'], ['build']]],
  ]);
  assert.deepEqual(reply.workerIds, ['worker-existing', 'worker-build', 'worker-build', 'worker-verify']);
  assert.deepEqual(reply.duplicates, [
    { index: 0, key: 'existing', id: 'worker-existing' }, { index: 2, key: 'build', id: 'worker-build' },
  ]);
  assert.deepEqual(fixture.store.getSection('dispatches').find(({ key }) => key === 'verify').dependsOn,
    ['worker-direct', 'worker-build']);
});

test('agent_hub_worker_dispatch returns queued ids immediately and the pump launches its dependency chain', async (t) => {
  const gates = [];
  const prompts = [];
  const registered = [];
  const reports = [];
  const runner = {
    run(input) {
      prompts.push(input.prompt);
      const gate = Promise.withResolvers();
      gates.push(gate);
      return gate.promise;
    },
    cancel() {},
  };
  const fixture = makeFixture({
    runnerOverride: runner,
    makeWorkers: ({ store, detector, secrets }) => createWorkers({ store, detector, runner, secrets, now: () => 5000 }),
  });
  t.after(() => {
    for (const gate of gates) gate.resolve({ ok: true, output: 'late', sessionId: 'late-session' });
    fixture.workers.dispose();
  });

  const answer = JSON.parse(await tool(fixture, 'agent_hub_worker_dispatch').execute({
    assignments: [
      { key: 'build', name: 'Build', prompt: 'Build the parser', agent: 'claude', files: ['src/parser.js'] },
      { key: 'test', name: 'Test', prompt: 'Test the parser', agent: 'claude', dependsOn: ['build'], read_only: true },
    ],
  }, {
    ...leadExec('lead-dispatch'),
    beginWorkerReview() {
      const report = Promise.withResolvers();
      reports.push(report.promise);
      report.resolve.started = worker => registered.push(worker.id);
      return report.resolve;
    },
  }));
  assert.equal(answer.ok, true, answer.error);
  assert.equal(answer.queued, true);
  assert.equal(answer.workerIds.length, 2);
  assert.deepEqual(registered, answer.workerIds);
  assert.deepEqual(answer.duplicates, []);
  assert.deepEqual(answer.pump.started, [answer.workerIds[0]], 'the dispatch already asked the pump to start');
  assert.equal(prompts.length, 1, 'the tool did not await the first turn');

  const [buildId, testId] = answer.workerIds;
  assert.equal(fixture.store.getWorker(buildId).status, 'running');
  const queuedTest = fixture.store.getWorker(testId);
  assert.equal(queuedTest.status, 'queued');
  assert.deepEqual(queuedTest.dependsOn, [buildId]);
  assert.equal(queuedTest.readOnly, true);

  gates[0].resolve({ ok: true, output: 'built', sessionId: 'native-build' });
  assert.equal((await fixture.workers.whenSettled(buildId)).status, 'idle');
  assert.equal((await reports[0]).lastOutput, 'built');
  assert.equal(fixture.store.getWorker(testId).status, 'queued', 'only the scheduler starts a dependent row');
  assert.equal(await Promise.race([reports[1], Promise.resolve('pending')]), 'pending');
  const drained = fixture.workers.pumpQueued({ scope: 'lead:lead-dispatch' });
  assert.deepEqual(drained.started, [testId]);
  assert.equal(prompts.length, 2);
  gates[1].resolve({ ok: true, output: 'tested', sessionId: 'native-test' });
  assert.equal((await fixture.workers.whenSettled(testId)).status, 'idle');
  assert.equal((await reports[1]).lastOutput, 'tested');
});

test('agent_hub_worker_dispatch is idempotent per key and refuses different content', async (t) => {
  const runner = {
    async run(input) {
      return { ok: true, output: `done:${input.prompt}`, sessionId: `native-${input.id}` };
    },
    cancel() {},
  };
  const fixture = makeFixture({
    runnerOverride: runner,
    makeWorkers: ({ store, detector, secrets }) => createWorkers({ store, detector, runner, secrets, now: () => 5000 }),
  });
  t.after(() => fixture.workers.dispose());
  const dispatch = tool(fixture, 'agent_hub_worker_dispatch');
  const execLead = leadExec('lead-idempotent');
  const assignments = [
    { key: 'prepare', prompt: 'Prepare the checkout', agent: 'claude' },
    { key: 'verify', prompt: 'Verify the checkout', agent: 'claude', dependsOn: ['prepare'] },
  ];

  const first = JSON.parse(await dispatch.execute({ assignments }, execLead));
  assert.equal(first.ok, true, first.error);
  const workerCount = fixture.store.get().workers.length;
  const second = JSON.parse(await dispatch.execute({ assignments }, execLead));
  assert.equal(second.ok, true, second.error);
  assert.deepEqual(second.workerIds, first.workerIds);
  assert.equal(second.duplicates.length, 2);
  assert.deepEqual(second.duplicates.map((duplicate) => duplicate.id), first.workerIds);
  assert.equal(fixture.store.get().workers.length, workerCount, 'the repeated call creates no rows');

  const conflict = JSON.parse(await dispatch.execute({
    assignments: [{ key: 'prepare', prompt: 'A different request', agent: 'claude' }],
  }, execLead));
  assert.equal(conflict.ok, false);
  assert.match(conflict.error, /idempotency key was already used with different arguments/);
  assert.equal(fixture.store.get().workers.length, workerCount);

  // The same key twice in one batch is one worker answered twice.
  const duplicateBatch = JSON.parse(await dispatch.execute({
    assignments: [
      { key: 'same-batch', prompt: 'One durable assignment', agent: 'claude' },
      { key: 'same-batch', prompt: 'One durable assignment', agent: 'claude' },
    ],
  }, leadExec('lead-batch')));
  assert.equal(duplicateBatch.ok, true, duplicateBatch.error);
  assert.equal(duplicateBatch.workerIds[0], duplicateBatch.workerIds[1]);
  assert.deepEqual(duplicateBatch.duplicates.map(({ index, key }) => [index, key]), [[1, 'same-batch']]);

  // A forward dependency is refused before anything is created.
  const before = fixture.store.get().workers.length;
  const forward = JSON.parse(await dispatch.execute({
    assignments: [
      { key: 'early', prompt: 'Early', agent: 'claude', dependsOn: ['late'] },
      { key: 'late', prompt: 'Late', agent: 'claude' },
    ],
  }, leadExec('lead-forward')));
  assert.equal(forward.ok, false);
  assert.match(forward.error, /unknown dependsOn/);
  assert.equal(fixture.store.get().workers.length, before);
});

test('agent_hub_worker_dispatch leaves no persisted workers, ledger or review when the second item cannot prepare', async (t) => {
  const fixture = makeFixture({ makeWorkers: (deps) => createWorkers(deps) });
  t.after(() => fixture.workers.dispose());
  const old = fixture.store.upsertWorker({ id: 'worker-old', name: 'old', agent: 'claude', status: 'failed',
    leadSessionId: 'lead-rollback' });
  const before = fs.readFileSync(fixture.store.file, 'utf8');
  const dispatch = tool(fixture, 'agent_hub_worker_dispatch');
  let reviewCount = 0;
  const reply = JSON.parse(await dispatch.execute({
    assignments: [
      { key: 'rollback-ok', prompt: 'Replace the failed worker', agent: 'claude', replaces: old.id },
      { key: 'rollback-bad', prompt: 'Unknown agent', agent: 'not-a-real-agent' },
    ],
  }, { ...leadExec('lead-rollback'), beginWorkerReview() { reviewCount += 1; } }));
  assert.equal(reply.ok, false);
  assert.match(reply.error, /unknown agent/);
  assert.deepEqual(fixture.store.listWorkers(), [old]);
  assert.equal(fs.readFileSync(fixture.store.file, 'utf8'), before);
  assert.deepEqual(fixture.calls, []);
  assert.equal(reviewCount, 0);
  assert.deepEqual(fixture.workers.pumpQueued().started, []);
});

test('agent_hub_worker_dispatch replaces an existing worker with abandoned and a reason', async (t) => {
  const runner = {
    async run(input) { return { ok: true, output: 'done', sessionId: `native-${input.id}` }; },
    cancel() {},
  };
  const fixture = makeFixture({
    runnerOverride: runner,
    makeWorkers: ({ store, detector, secrets }) => createWorkers({ store, detector, runner, secrets, now: () => 5000 }),
  });
  t.after(() => fixture.workers.dispose());
  fixture.store.upsertWorker({
    id: 'worker-old-one', name: 'Old attempt', agent: 'claude', status: 'idle',
    cwd: 'C:\\work', approval: 'plan', leadSessionId: 'lead-replace', resultRevision: 2,
  });

  const answer = JSON.parse(await tool(fixture, 'agent_hub_worker_dispatch').execute({
    assignments: [{
      key: 'retry-old', prompt: 'Do it again with tests', agent: 'claude',
      replaces: 'worker-old-one', replaceReason: 'the result had no tests',
    }],
  }, leadExec('lead-replace')));
  assert.equal(answer.ok, true, answer.error);
  assert.notEqual(answer.workerIds[0], 'worker-old-one');
  const old = fixture.store.getWorker('worker-old-one');
  assert.equal(old.status, 'cancelled');
  assert.equal(old.abandoned, true);
  assert.equal(old.error, 'the result had no tests');
  assert.equal(old.resultRevision, 3, 'the abandoned row advances its result revision');
  const retry = fixture.store.getWorker(answer.workerIds[0]);
  assert.equal(retry.attempt, 2);
  assert.equal(retry.approval, 'plan');
});

test('agent_hub_worker_dispatch accepts worker references only inside the exact dispatch scope', async (t) => {
  const fixture = makeFixture({ makeWorkers: (deps) => createWorkers(deps) });
  t.after(() => fixture.workers.dispose());
  const base = defaultProfile(1000);
  fixture.store.saveProfiles([rosterProfile(base, 'team-a', 'claude', 'default'),
    rosterProfile(base, 'team-b', 'claude', 'default')], 'team-a');
  const dispatch = tool(fixture, 'agent_hub_worker_dispatch');
  const seed = (id, owner) => fixture.store.upsertWorker({ id, name: id, agent: 'claude', status: 'idle', ...owner });
  seed('other-team', { teamProfileId: 'team-b', leadSessionId: 'same-lead' });
  seed('other-lead', { teamProfileId: 'team-a', leadSessionId: 'different-lead' });
  seed('other-architect', { teamProfileId: 'team-a', architectScope: 'different-architect', leadSessionId: 'same-lead' });
  seed('unowned', {});
  const execLead = { ...leadExec('same-lead'), teamProfileId: 'team-a' };
  const execArchitect = { architectScope: 'same-architect', teamProfileId: 'team-a' };
  for (const [id, caller] of [['other-team', execLead], ['other-lead', execLead],
    ['other-architect', execArchitect], ['other-architect', execLead], ['unowned', execLead]]) {
    for (const reference of [{ dependsOn: [id] }, { replaces: id }]) {
      const answer = JSON.parse(await dispatch.execute({ assignments: [{ key: 'work', prompt: 'run', ...reference }] }, caller));
      assert.equal(answer.ok, false);
      assert.match(answer.error, /same dispatch scope/);
    }
  }
  const crossProfile = JSON.parse(await dispatch.execute({ assignments: [
    { key: 'a', prompt: 'run A', profileId: 'team-a' },
    { key: 'b', prompt: 'run B', profileId: 'team-b', dependsOn: ['a'] },
  ] }, { architectScope: 'legacy-architect' }));
  assert.equal(crossProfile.ok, false);
  assert.match(crossProfile.error, /same dispatch scope/);
  const standalone = JSON.parse(await dispatch.execute({ assignments: [
    { key: 'standalone', prompt: 'run', profileId: 'team-a', dependsOn: ['other-lead'] },
  ] }, { ...leadExec('different-lead'), teamProfileId: null }));
  assert.equal(standalone.ok, false);
  assert.match(standalone.error, /does not match the current team setup/);
  assert.equal(fixture.store.listWorkers().length, 4);
  assert.ok(fixture.store.listWorkers().every((row) => row.status === 'idle'));

  seed('same-architect', { teamProfileId: 'team-a', architectScope: 'same-architect' });
  const local = JSON.parse(await dispatch.execute({ assignments: [
    { key: 'verified', prompt: 'verify', dependsOn: ['same-architect'] },
  ] }, execArchitect));
  assert.equal(local.ok, true, local.error);
  assert.deepEqual(fixture.store.getWorker(local.workerIds[0]).dependsOn, ['same-architect']);
  await fixture.workers.whenSettled(local.workerIds[0]);
});

test('agent_hub_worker_dispatch uses the native lead binding when the tool call omits the team', async (t) => {
  const fixture = makeFixture({ makeWorkers: (deps) => createWorkers({ ...deps,
    engine: { sessionTeamProfileId: (id) => id === 'native-lead' ? 'team-b' : null },
  }) });
  t.after(() => fixture.workers.dispose());
  const base = defaultProfile(1000);
  fixture.store.saveProfiles([rosterProfile(base, 'team-a', 'claude', 'default'),
    rosterProfile(base, 'team-b', 'claude', 'default')], 'team-a');
  for (const team of ['team-a', 'team-b']) {
    fixture.store.upsertWorker({ id: `dep-${team}`, name: team, status: 'idle', agent: 'claude',
      leadSessionId: 'native-lead', teamProfileId: team });
  }
  const dispatch = tool(fixture, 'agent_hub_worker_dispatch');
  const submit = async (id, profileId) => JSON.parse(await dispatch.execute({ assignments: [
    { key: 'check', prompt: 'Check the earlier result', dependsOn: [id], profileId },
  ] }, leadExec('native-lead')));
  const outside = await submit('dep-team-a');
  assert.match(outside.error, /same dispatch scope/);
  const override = await submit('dep-team-a', 'team-a');
  assert.match(override.error, /does not match the current team setup/);
  const inside = await submit('dep-team-b');
  assert.equal(inside.ok, true, inside.error);
  assert.equal(fixture.store.getWorker(inside.workerIds[0]).teamProfileId, 'team-b');
  assert.equal(fixture.store.getSection('dispatches')[0].scope, 'team:team-b/lead:native-lead');
  await fixture.workers.whenSettled(inside.workerIds[0]);
});

test('agent_hub_worker_dispatch rejects active, abandoned, exhausted and duplicated replacements', async (t) => {
  const fixture = makeFixture({ makeWorkers: (deps) => createWorkers(deps) });
  t.after(() => fixture.workers.dispose());
  const caller = leadExec('retries');
  const dispatch = tool(fixture, 'agent_hub_worker_dispatch');
  for (const [id, status, attempt, abandoned] of [
    ['pending', 'queued', 1, false], ['running', 'running', 1, false], ['parked', 'parked', 1, false],
    ['stopped', 'cancelled', 1, false], ['abandoned', 'idle', 1, true], ['exhausted', 'failed', 3, false],
    ['second', 'failed', 2, false],
  ]) {
    fixture.store.upsertWorker({ id, name: id, status, attempt, abandoned, agent: 'claude', leadSessionId: 'retries' });
  }
  const submit = async (...assignments) => JSON.parse(await dispatch.execute({ assignments }, caller));
  for (const id of ['pending', 'running', 'parked', 'stopped', 'abandoned', 'exhausted']) {
    const reply = await submit({ key: 'blocked', prompt: 'retry', replaces: id });
    assert.equal(reply.ok, false);
    assert.match(reply.error, id === 'exhausted' ? /no replacements left/ : /settled, non-abandoned/);
  }
  const repeat = await submit({ key: 'one', prompt: 'retry', replaces: 'second' },
    { key: 'two', prompt: 'another retry', replaces: 'second' });
  assert.equal(repeat.ok, false);
  assert.equal(fixture.store.listWorkers().length, 7);
  const final = await submit({ key: 'last-attempt', prompt: 'retry', replaces: 'second' });
  assert.equal(final.ok, true, final.error);
  assert.equal(fixture.store.getWorker(final.workerIds[0]).attempt, 3);
  const replaced = await submit({ key: 'replaced', prompt: 'another retry', replaces: 'second' });
  assert.equal(replaced.ok, false);
  await fixture.workers.whenSettled(final.workerIds[0]);
  const beyondLimit = await submit({ key: 'too-many', prompt: 'one more', replaces: final.workerIds[0] });
  assert.equal(beyondLimit.ok, false);
  assert.match(beyondLimit.error, /no replacements left/);
});

test('agent_hub_worker_dispatch serializes concurrent keys and preserves ledger entries across scopes', async (t) => {
  const entered = Promise.withResolvers();
  const ready = Promise.withResolvers();
  let creates = 0;
  const fixture = makeFixture({ makeWorkers(deps) {
    const manager = createWorkers(deps);
    const create = manager.createQueuedBatch;
    manager.createQueuedBatch = async (specs) => {
      creates += 1;
      entered.resolve();
      await ready.promise;
      return create(specs);
    };
    return manager;
  } });
  t.after(() => fixture.workers.dispose());
  const dispatch = tool(fixture, 'agent_hub_worker_dispatch');
  const submit = async (session, prompt) => JSON.parse(await dispatch.execute({ assignments: [
    { key: 'same-key', prompt, agent: 'claude' },
  ] }, leadExec(session)));
  const initial = submit('first', 'shared');
  await entered.promise;
  const racing = [submit('first', 'shared'), submit('first', 'conflicting'), submit('second', 'shared')];
  ready.resolve();
  const [original, duplicate, conflict, otherLead] = await Promise.all([initial, ...racing]);
  assert.equal(original.ok, true, original.error);
  assert.equal(duplicate.ok, true, duplicate.error);
  assert.deepEqual(duplicate.workerIds, original.workerIds);
  assert.match(conflict.error, /idempotency key/);
  assert.equal(otherLead.ok, true, otherLead.error);
  assert.notDeepEqual(otherLead.workerIds, original.workerIds);
  assert.equal(creates, 2);
  assert.deepEqual(fixture.store.getSection('dispatches').map(({ scope, id }) => [scope, id]), [
    ['lead:first', original.workerIds[0]], ['lead:second', otherLead.workerIds[0]],
  ]);
  await Promise.all([...original.workerIds, ...otherLead.workerIds].map((id) => fixture.workers.whenSettled(id)));
});

test('an in-flight one-shot dispatch preserves queued-worker ledger entries when it completes', async (t) => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const runner = {
    async run(input) {
      if (input.prompt === 'Hold the one-shot run') {
        entered.resolve();
        await release.promise;
      }
      return { ok: true, output: 'done', sessionId: `native-${input.id}` };
    },
    cancel() {},
  };
  const fixture = makeFixture({ runner, makeWorkers: (deps) => createWorkers(deps) });
  t.after(() => fixture.workers.dispose());
  const parallel = tool(fixture, 'agent_hub_run_parallel');
  const durable = tool(fixture, 'agent_hub_worker_dispatch');
  const caller = leadExec('shared');
  const oneShot = parallel.execute({ tasks: [{ key: 'one-shot', prompt: 'Hold the one-shot run', agent: 'claude' }] }, caller);
  await entered.promise;
  let queued;
  try {
    queued = JSON.parse(await durable.execute({ assignments: [{ key: 'durable', prompt: 'Queue this', agent: 'claude' }] }, caller));
    assert.equal(queued.ok, true, queued.error);
  } finally {
    release.resolve();
  }
  assert.equal(JSON.parse(await oneShot).ok, true);
  assert.deepEqual(fixture.store.getSection('dispatches').map(({ key }) => key), ['durable', 'one-shot']);
  await fixture.workers.whenSettled(queued.workerIds[0]);
});

test('agent_hub_worker_dispatch is lead/architect-only and absent from the worker catalog', async () => {
  const fixture = makeFixture();
  const refusal = JSON.parse(await tool(fixture, 'agent_hub_worker_dispatch').execute({
    assignments: [{ key: 'nested', prompt: 'Should never run' }],
  }, { ...leadExec('lead-worker-call'), worker: { id: 'worker-busy', leadSessionId: 'lead-worker-call' } }));
  assert.equal(refusal.ok, false);
  assert.match(refusal.error, /Only the architect\/lead/);
  assert.equal(WORKER_ALLOWED_TOOLS.includes('agent_hub_worker_dispatch'), false, 'the worker bridge cannot list it');
  assert.equal(fixture.store.get().workers.length, 0, 'the refusal writes nothing');
});

test('worker_start, worker_followup and run_parallel raise the team dispatch watermark', async () => {
  const workers = {
    async start() { return { id: 'worker-1', status: 'running' }; },
    async followup(input) { return { id: input.id, status: 'running' }; },
    list() { return []; },
    whenSettled() { return Promise.resolve(null); },
  };
  const fixture = makeFixture({ workers });
  const scope = 'lead:lead-session';

  const batch = JSON.parse(await tool(fixture, 'agent_hub_run_parallel').execute({
    tasks: [{ prompt: 'one' }, { prompt: 'two' }],
  }, leadExec('lead-session')));
  assert.equal(batch.ok, true);
  assert.equal(fixture.store.getSection('teams')[scope].dispatchRevision, 2, 'two assignments ran');

  const started = JSON.parse(await tool(fixture, 'agent_hub_worker_start').execute({
    agent: 'claude', prompt: 'build it',
  }, leadExec('lead-session')));
  assert.equal(started.ok, true);
  assert.equal(fixture.store.getSection('teams')[scope].dispatchRevision, 3);

  const followed = JSON.parse(await tool(fixture, 'agent_hub_worker_followup').execute({
    id: 'worker-1', prompt: 'more',
  }, leadExec('lead-session')));
  assert.equal(followed.ok, true);
  const team = fixture.store.getSection('teams')[scope];
  assert.equal(team.dispatchRevision, 4);
  assert.equal(team.status, 'running', 'dispatch never completes a team');
  assert.equal(team.sessionId, 'lead-session');
});

test('worker tools isolate scopes, page list/read and carry cancel/followup state', async (t) => {
  const calls = [];
  const runner = {
    async run(input) {
      calls.push(input);
      return { ok: true, output: `answer:${calls.length}`, sessionId: input.resumeSessionId ?? 'native-a2' };
    },
    cancel() {},
  };
  const fixture = makeFixture({
    runner,
    makeWorkers: ({ store, detector, runner: workerRunner, secrets }) => createWorkers({
      store, detector, runner: workerRunner, secrets, now: () => 5000,
    }),
  });
  t.after(() => fixture.workers.dispose());
  const { store } = fixture;
  const base = store.get().profiles[0];
  const teamProfile = (id) => ({
    ...base,
    id,
    name: id,
    workers: [{ id: `${id}-claude`, name: 'Claude', provider: 'claude', model: 'default', enabled: true }],
  });
  store.saveProfiles([teamProfile('team-a'), teamProfile('team-b')], 'team-a');
  const longText = 'T'.repeat(10_000);
  const transcript = Array.from({ length: 40 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `${index}:${longText}`,
    at: 100 + index,
  }));
  store.upsertWorker({
    id: 'worker-b1', name: 'Other lead', agent: 'claude', status: 'idle',
    leadSessionId: 'lead-b', teamProfileId: 'team-b', sessionId: 'native-b1',
  });
  store.upsertWorker({ id: 'worker-c1', name: 'Unowned', agent: 'claude', status: 'idle', sessionId: 'native-c1' });
  store.upsertWorker({
    id: 'worker-a2', name: 'Follow target', agent: 'claude', status: 'idle',
    leadSessionId: 'lead-a', teamProfileId: 'team-a', sessionId: 'native-a2',
    attempt: 1, abandoned: true, nudged: true, timedOut: true, failovers: 2,
    failoverPending: true, error: 'old failure', lastOutput: 'old output',
    checkpoint: { summary: 'old checkpoint', next: 'old next', blocker: '', at: 90 },
  });
  store.upsertWorker({
    id: 'worker-a1', name: 'Rich row', agent: 'claude', status: 'idle',
    leadSessionId: 'lead-a', teamProfileId: 'team-a', sessionId: 'native-a1',
    parentWorker: 'worker-root', attempt: 2, resultRevision: 4,
    files: ['src/app.js'], readOnly: true, approval: 'plan',
    dependsOn: ['worker-a0'], transcript, liveOutput: 'L'.repeat(20_000),
    checkpoint: { summary: 'S'.repeat(3_000), next: 'next-step', blocker: 'B'.repeat(700), at: 123 },
  });
  const list = tool(fixture, 'agent_hub_worker_list');
  const read = tool(fixture, 'agent_hub_worker_read');
  const cancel = tool(fixture, 'agent_hub_worker_cancel');
  const followup = tool(fixture, 'agent_hub_worker_followup');
  const leadA = { ...leadExec('lead-a'), teamProfileId: 'team-a' };
  const leadB = { ...leadExec('lead-b'), teamProfileId: 'team-b' };

  // The first page is newest first and carries the retry/ownership metadata.
  const first = JSON.parse(await list.execute({ limit: 1 }, leadA));
  assert.equal(first.ok, true, first.error);
  assert.equal(first.total, 2, 'another lead and an unowned legacy row stay hidden');
  assert.equal(first.hasMore, true);
  assert.equal(first.nextOffset, 1);
  assert.equal(first.workers.length, 1);
  const rich = first.workers[0];
  assert.equal(rich.id, 'worker-a1');
  assert.equal(rich.parentWorker, 'worker-root');
  assert.equal(rich.abandoned, false);
  assert.equal(rich.attempt, 2);
  assert.deepEqual(rich.files, ['src/app.js']);
  assert.equal(rich.readOnly, true);
  assert.deepEqual(rich.dependsOn, ['worker-a0']);
  assert.equal(rich.checkpoint.next, undefined, 'list never returns the full checkpoint');
  assert.ok(rich.checkpoint.summary.length <= 1_000);
  assert.ok(rich.checkpoint.blocker.length <= 500);
  assert.equal(rich.checkpoint.at, 123);
  assert.ok(rich.transcript.length <= 2);
  assert.ok(rich.transcript.every((entry) => entry.text.length <= 500));
  const pageText = JSON.stringify(first);
  assert.ok(pageText.length < 20_000, `list page stayed small (${pageText.length})`);
  assert.equal(pageText.includes(longText), false, 'the huge transcript is never serialized whole');

  const second = JSON.parse(await list.execute({ offset: first.nextOffset, limit: 1 }, leadA));
  assert.deepEqual(second.workers.map((worker) => worker.id), ['worker-a2']);
  assert.equal(second.hasMore, false);
  assert.equal(second.nextOffset, null);
  const defaults = JSON.parse(await list.execute({}, leadA));
  assert.equal(defaults.total, 2);
  assert.equal(defaults.workers.length, 2);
  assert.equal(defaults.hasMore, false);
  assert.equal(defaults.nextOffset, null);

  // With no caller identity the historical unfiltered list is kept.
  const global = JSON.parse(await list.execute({}, exec()));
  assert.equal(global.total, 4);
  assert.deepEqual(new Set(global.workers.map((worker) => worker.id)),
    new Set(['worker-a1', 'worker-a2', 'worker-b1', 'worker-c1']));

  // A read is a character window over transcript + live output, not the whole row.
  const page = JSON.parse(await read.execute({ id: 'worker-a1' }, leadA));
  assert.equal(page.ok, true, page.error);
  assert.equal(page.text.length, 24 * 1024);
  assert.equal(page.truncated, true);
  assert.equal(page.nextOffset, 24 * 1024);
  assert.ok(JSON.stringify(page).length < 100_000);
  assert.ok(page.worker.transcript.length >= 1);
  assert.equal(page.worker.checkpoint.next, undefined, 'checkpoint is opt-in on read');
  assert.equal('checkpoint' in page, false);
  const next = JSON.parse(await read.execute({ id: 'worker-a1', offset: page.nextOffset, limit: 1_000 }, leadA));
  assert.equal(next.text.length, 1_000);
  assert.equal(next.truncated, true);
  assert.equal(next.nextOffset, 24 * 1024 + 1_000);
  const withCheckpoint = JSON.parse(await read.execute({ id: 'worker-a1', limit: 64 * 1024, checkpoint: true }, leadA));
  assert.equal(withCheckpoint.checkpoint.summary, 'S'.repeat(3_000));
  assert.equal(withCheckpoint.checkpoint.next, 'next-step');
  assert.equal(withCheckpoint.worker.checkpoint.next, 'next-step');

  // Foreign single-worker calls are indistinguishable from unknown ids.
  assert.equal(JSON.parse(await read.execute({ id: 'worker-b1' }, leadA)).error, 'unknown worker');
  assert.equal(JSON.parse(await read.execute({ id: 'worker-missing' }, leadA)).error, 'unknown worker');
  assert.equal(JSON.parse(await followup.execute({ id: 'worker-b1', prompt: 'x' }, leadA)).error, 'unknown worker');
  assert.equal(JSON.parse(await cancel.execute({ id: 'worker-b1' }, leadA)).error, 'unknown worker');
  assert.equal(store.getWorker('worker-b1').status, 'idle');
  assert.equal(JSON.parse(await list.execute({}, leadB)).total, 1);

  // Followup resets the previous settlement, increments the attempt, inherits
  // the worker's files but honors explicit files/read_only.
  const beforeCalls = calls.length;
  const followed = JSON.parse(await followup.execute({
    id: 'worker-a2', prompt: 'Continue', files: ['docs/'], read_only: true,
  }, leadA));
  assert.equal(followed.ok, true, followed.error);
  assert.equal(calls.length, beforeCalls + 1);
  assert.equal(followed.worker.attempt, 2);
  assert.equal(followed.worker.sessionId, 'native-a2');
  assert.deepEqual(followed.worker.files, ['docs']);
  assert.equal(followed.worker.readOnly, true);
  assert.equal(followed.worker.status, 'idle');
  assert.equal(followed.worker.abandoned, false);
  assert.equal(followed.worker.error, null);
  assert.equal(followed.worker.nudged, false);
  assert.equal(followed.worker.timedOut, false);
  assert.equal(followed.worker.failovers, undefined);
  assert.equal(followed.worker.failoverPending, undefined);
  assert.equal(followed.worker.lastOutput, 'answer:1');
  assert.equal(followed.worker.checkpoint, null);
  const inherited = JSON.parse(await followup.execute({ id: 'worker-a2', prompt: 'Again' }, leadA));
  assert.equal(inherited.worker.attempt, 3);
  assert.deepEqual(inherited.worker.files, ['docs'], 'files inherit the previous turn');
  assert.equal(inherited.worker.readOnly, true, 'read_only inherits the previous turn');

  // Cancel is a result: abandoned, the given reason, and one revision step.
  const revision = store.getWorker('worker-a2').resultRevision;
  const cancelled = JSON.parse(await cancel.execute({ id: 'worker-a2', reason: 'superseded by lead-a' }, leadA));
  assert.equal(cancelled.ok, true, cancelled.error);
  assert.equal(cancelled.worker.status, 'cancelled');
  assert.equal(cancelled.worker.abandoned, true);
  assert.equal(cancelled.worker.error, 'superseded by lead-a');
  assert.equal(cancelled.worker.sessionId, 'native-a2', 'the native session stays resumable');
  assert.equal(cancelled.worker.resultRevision, revision + 1);
  const defaultCancel = JSON.parse(await cancel.execute({ id: 'worker-a1' }, leadA));
  assert.equal(defaultCancel.worker.error, 'Cancelled by the lead.');
});

test('agent_hub_team_notes scopes notes to the calling dispatch scope and keeps legacy global', async () => {
  const fixture = makeFixture({ makeCoordination: (store) => createCoordination({ store, now: () => 5000 }) });
  const notes = tool(fixture, 'agent_hub_team_notes');
  const leadA = leadExec('lead-a');
  const leadB = leadExec('lead-b');

  const saved = JSON.parse(await notes.execute({ action: 'set', key: 'plan', value: 'alpha plan' }, leadA));
  assert.equal(saved.ok, true, saved.error);
  assert.equal(saved.scope, 'lead:lead-a');
  assert.equal(saved.note.scope, 'lead:lead-a');
  assert.equal(fixture.store.getSection('teamNotes').find((note) => note.key === 'plan').scope, 'lead:lead-a');

  const foreign = JSON.parse(await notes.execute({ action: 'get', key: 'plan' }, leadB));
  assert.equal(foreign.ok, true);
  assert.equal(foreign.note, null, 'another lead cannot read the note');
  assert.deepEqual(JSON.parse(await notes.execute({ action: 'list' }, leadB)).notes, []);
  assert.deepEqual(JSON.parse(await notes.execute({ action: 'list' }, leadA)).notes.map((note) => note.value), ['alpha plan']);

  // A worker bridge call carries only the worker row; it resolves to the team
  // that dispatched the worker, so teammates share the blackboard.
  const worker = { worker: { id: 'worker-aaaaaaaa', leadSessionId: 'lead-a' } };
  const workerView = JSON.parse(await notes.execute({ action: 'list' }, worker));
  assert.equal(workerView.scope, 'lead:lead-a');
  assert.deepEqual(workerView.notes.map((note) => note.value), ['alpha plan']);

  // Architect scopes stay separate; an unscoped architect gets the global board.
  const architect = JSON.parse(await notes.execute({ action: 'set', key: 'plan', value: 'arch plan' }, { architectScope: 'arch-1' }));
  assert.equal(architect.scope, 'architect:arch-1');
  const global = JSON.parse(await notes.execute({ action: 'set', key: 'plan', value: 'global plan' }, exec()));
  assert.equal(global.scope, 'global');
  assert.deepEqual(JSON.parse(await notes.execute({ action: 'list' }, exec())).notes.map((note) => note.value), ['global plan']);
  assert.equal(JSON.parse(await notes.execute({ action: 'get', key: 'plan' }, leadB)).note, null);

  const removed = JSON.parse(await notes.execute({ action: 'delete', key: 'plan' }, leadA));
  assert.equal(removed.deleted, true);
  assert.equal(JSON.parse(await notes.execute({ action: 'get', key: 'plan' }, worker)).note, null);
});

test('agent_hub_team_notes pages by cursor and offset, signs the actor and hides objective', async () => {
  const fixture = makeFixture({ makeCoordination: (store) => createCoordination({ store, now: () => 5000 }) });
  const notes = tool(fixture, 'agent_hub_team_notes');
  const lead = leadExec('lead-notes');

  for (const key of ['a', 'b', 'c', 'd']) {
    const saved = JSON.parse(await notes.execute({ action: 'set', key, value: 'v'.repeat(8_000) }, lead));
    assert.equal(saved.ok, true, saved.error);
    assert.equal(saved.note.author, 'architect');
    assert.equal(typeof saved.note.rev, 'number');
  }
  const objective = JSON.parse(await notes.execute({ action: 'set', key: 'objective', value: 'the long goal' }, lead));
  assert.equal(objective.note.author, 'architect');

  const first = JSON.parse(await notes.execute({ action: 'list' }, lead));
  assert.deepEqual(first.notes.map(({ key }) => key), ['a', 'b', 'c']);
  assert.equal(first.nextCursor, 'c');
  assert.equal(first.nextOffset, 3);
  assert.equal(first.hasMore, true);
  const second = JSON.parse(await notes.execute({ action: 'list', cursor: first.nextCursor }, lead));
  assert.deepEqual(second.notes.map(({ key }) => key), ['d']);
  assert.equal(second.hasMore, false);
  const byOffset = JSON.parse(await notes.execute({ action: 'list', offset: first.nextOffset }, lead));
  assert.deepEqual(byOffset.notes.map(({ key }) => key), ['d']);

  const hidden = JSON.parse(await notes.execute({ action: 'list' }, lead));
  assert.equal(hidden.notes.some(({ key }) => key === 'objective'), false);
  assert.equal(JSON.parse(await notes.execute({ action: 'get', key: 'objective' }, lead)).note.value, 'the long goal');

  const worker = { worker: { id: 'worker-aaaaaaaa', leadSessionId: 'lead-notes' } };
  const signed = JSON.parse(await notes.execute({ action: 'set', key: 'worker-note', value: 'mine' }, worker));
  assert.equal(signed.note.author, 'worker-aaaaaaaa');
});

test('agent_hub_team_messages accepts recipient, fans out all and forwards pagination', async () => {
  const fixture = makeFixture({ makeCoordination: (store) => createCoordination({ store, now: () => 5000 }) });
  fixture.store.upsertWorker({ id: 'worker-aaaaaaaa', status: 'running', leadSessionId: 'lead-msg' });
  fixture.store.upsertWorker({ id: 'worker-bbbbbbbb', status: 'idle', leadSessionId: 'lead-msg' });
  const messages = tool(fixture, 'agent_hub_team_messages');
  const lead = leadExec('lead-msg');
  const worker = { worker: { id: 'worker-aaaaaaaa', leadSessionId: 'lead-msg' } };

  const alias = JSON.parse(await messages.execute({
    action: 'send', recipient: 'worker-bbbbbbbb', to: 'user', text: 'alias wins',
  }, lead));
  assert.equal(alias.ok, true, alias.error);
  assert.equal(alias.message.to, 'worker-bbbbbbbb');

  const broadcast = JSON.parse(await messages.execute({ action: 'send', to: 'all', text: 'standup' }, lead));
  assert.equal(broadcast.ok, true, broadcast.error);
  assert.equal(broadcast.messageIds.length, 2, 'the two active workers');
  assert.deepEqual(fixture.store.getSection('teamMessages')
    .filter(({ text }) => text === 'standup').map(({ to }) => to).sort(),
  ['worker-aaaaaaaa', 'worker-bbbbbbbb']);

  const direct = JSON.parse(await messages.execute({
    action: 'send', to: 'worker-aaaaaaaa', text: 'direct',
  }, lead));
  assert.equal(direct.ok, true, direct.error);

  const page = JSON.parse(await messages.execute({
    action: 'read', afterId: 0, limit: 1,
  }, worker));
  assert.equal(page.ok, true, page.error);
  assert.equal(page.messages.length, 1);
  assert.equal(typeof page.nextCursor, 'number');
  assert.equal(page.hasMore, true);
  assert.equal(page.nextOffset, null);
  assert.equal(page.offsetId, null);
  assert.equal(page.unread, 1, 'one of the two addressed messages remains unread');

  const rest = JSON.parse(await messages.execute({ action: 'read', afterId: page.nextCursor }, worker));
  assert.equal(rest.messages.length, 1);
  assert.equal(rest.hasMore, false);
  assert.equal(rest.unread, 0);
});

test('agent_hub_checkpoint_worker reports changed and raises the coordination watermark once', async () => {
  const marks = [];
  const teamState = {
    markCoordination(scope, { delta = 1 } = {}) {
      marks.push({ scope, delta });
      return null;
    },
  };
  const fixture = makeFixture({
    teamState,
    makeCoordination: (store) => createCoordination({ store, now: () => 5000 }),
  });
  fixture.store.upsertWorker({ id: 'worker-aaaaaaaa', status: 'running', leadSessionId: 'lead-change' });
  const checkpoint = tool(fixture, 'agent_hub_checkpoint_worker');
  const own = { worker: { id: 'worker-aaaaaaaa', leadSessionId: 'lead-change' } };

  const first = JSON.parse(await checkpoint.execute({ summary: 'one', key: 'c1' }, own));
  assert.equal(first.ok, true, first.error);
  assert.equal(first.changed, false);
  assert.deepEqual(marks, []);

  const blocked = JSON.parse(await checkpoint.execute({ summary: 'two', blocker: 'api missing', key: 'c2' }, own));
  assert.equal(blocked.ok, true, blocked.error);
  assert.equal(blocked.changed, true);
  assert.deepEqual(marks, [{ scope: 'lead:lead-change', delta: 1 }]);

  const same = JSON.parse(await checkpoint.execute({ summary: 'three', blocker: 'api missing', key: 'c3' }, own));
  assert.equal(same.changed, false);
  assert.equal(marks.length, 1, 'the same blocker does not raise it twice');

  const replay = JSON.parse(await checkpoint.execute({ summary: 'two', blocker: 'api missing', key: 'c2' }, own));
  assert.equal(replay.ok, true, replay.error);
  assert.equal(replay.changed, false, 'a keyed retry is a no-op');
  assert.equal(marks.length, 1);

  const moved = JSON.parse(await checkpoint.execute({ summary: 'four', blocker: 'api changed', key: 'c4' }, own));
  assert.equal(moved.changed, true);
  assert.deepEqual(marks.at(-1), { scope: 'lead:lead-change', delta: 1 });
  assert.equal(marks.length, 2);
});

test('agent_hub_checkpoint_worker is idempotent per worker key and refuses another worker', async () => {
  let now = 10_000;
  const fixture = makeFixture({ makeCoordination: (store) => createCoordination({ store, now: () => now }) });
  fixture.store.upsertWorker({ id: 'worker-aaaaaaaa', status: 'running', leadSessionId: 'lead-a' });
  fixture.store.upsertWorker({ id: 'worker-bbbbbbbb', status: 'running', leadSessionId: 'lead-a' });
  const checkpoint = tool(fixture, 'agent_hub_checkpoint_worker');
  const own = { worker: { id: 'worker-aaaaaaaa', leadSessionId: 'lead-a' } };

  const first = JSON.parse(await checkpoint.execute({ summary: 'step one', next: 'run tests', key: 'step-1' }, own));
  assert.equal(first.ok, true, first.error);
  assert.equal(first.checkpoint.key, 'step-1');
  assert.equal(first.checkpoint.at, 10_000);

  now = 11_000;
  const replay = JSON.parse(await checkpoint.execute({ summary: 'step one', next: 'run tests', key: 'step-1' }, own));
  assert.equal(replay.ok, true);
  assert.deepEqual(replay.checkpoint, first.checkpoint, 'same key and body is a no-op');
  assert.equal(fixture.store.getWorker('worker-aaaaaaaa').checkpoint.at, 10_000);

  const conflict = JSON.parse(await checkpoint.execute({ summary: 'step two', key: 'step-1' }, own));
  assert.equal(conflict.ok, false);
  assert.match(conflict.error, /different content/);
  assert.equal(fixture.store.getWorker('worker-aaaaaaaa').checkpoint.summary, 'step one');

  const foreign = JSON.parse(await checkpoint.execute({
    id: 'worker-bbbbbbbb', summary: 'not mine', key: 'step-2',
  }, own));
  assert.equal(foreign.ok, false);
  assert.match(foreign.error, /only checkpoint your own worker/);
  assert.equal(fixture.store.getWorker('worker-bbbbbbbb').checkpoint, null);

  const badKey = JSON.parse(await checkpoint.execute({ summary: 'step', key: 'not a key' }, own));
  assert.equal(badKey.ok, false);
  assert.match(badKey.error, /letters, digits/);

  // Without a worker exec the architect keeps the legacy ability to checkpoint
  // a known worker; omitting the key keeps the old overwrite behaviour.
  const architectFirst = JSON.parse(await checkpoint.execute({ id: 'worker-bbbbbbbb', summary: 'arch one' }, exec()));
  assert.equal(architectFirst.ok, true, architectFirst.error);
  assert.equal(Object.hasOwn(architectFirst.checkpoint, 'key'), false);
  now = 12_000;
  const architectSecond = JSON.parse(await checkpoint.execute({ id: 'worker-bbbbbbbb', summary: 'arch two' }, exec()));
  assert.equal(architectSecond.ok, true, architectSecond.error);
  assert.equal(fixture.store.getWorker('worker-bbbbbbbb').checkpoint.summary, 'arch two');
  assert.equal(fixture.store.getWorker('worker-bbbbbbbb').checkpoint.at, 12_000);
});

test('agent_hub_checkpoint_worker keeps a lead or architect inside its dispatch scope', async () => {
  const fixture = makeFixture({
    makeCoordination: (store) => createCoordination({ store, now: () => 5000 }),
  });
  const seed = (id, extra = {}) => fixture.store.upsertWorker({
    id, name: id, agent: 'claude', status: 'running', ...extra,
  });
  seed('lead-a-worker', { leadSessionId: 'lead-a' });
  seed('lead-b-worker', { leadSessionId: 'lead-b' });
  seed('arch-x-worker', { architectScope: 'arch-x', teamProfileId: 'team-x' });
  seed('arch-y-worker', { architectScope: 'arch-y', teamProfileId: 'team-x' });
  const checkpoint = tool(fixture, 'agent_hub_checkpoint_worker');

  // Same lead scope: allowed.
  const own = JSON.parse(await checkpoint.execute({
    id: 'lead-a-worker', summary: 'lead a checkpoint',
  }, leadExec('lead-a')));
  assert.equal(own.ok, true, own.error);
  assert.equal(fixture.store.getWorker('lead-a-worker').checkpoint.summary, 'lead a checkpoint');

  // Another lead's worker answers exactly like a worker that does not exist.
  const foreign = JSON.parse(await checkpoint.execute({
    id: 'lead-b-worker', summary: 'cross-scope write',
  }, leadExec('lead-a')));
  const missing = JSON.parse(await checkpoint.execute({
    id: 'lead-missing-worker', summary: 'missing worker',
  }, leadExec('lead-a')));
  assert.equal(foreign.ok, false);
  assert.equal(missing.ok, false);
  assert.equal(foreign.error, 'unknown worker: lead-b-worker');
  assert.equal(missing.error, 'unknown worker: lead-missing-worker');
  assert.equal(fixture.store.getWorker('lead-b-worker').checkpoint, null, 'the foreign row is untouched');

  // Same team + same architect scope: allowed; another architect scope is not.
  const archExec = { architectScope: 'arch-x', teamProfileId: 'team-x' };
  const archOwn = JSON.parse(await checkpoint.execute({
    id: 'arch-x-worker', summary: 'architect checkpoint',
  }, archExec));
  assert.equal(archOwn.ok, true, archOwn.error);
  const archForeign = JSON.parse(await checkpoint.execute({
    id: 'arch-y-worker', summary: 'other architect',
  }, archExec));
  assert.equal(archForeign.ok, false);
  assert.equal(archForeign.error, 'unknown worker: arch-y-worker');
  assert.equal(fixture.store.getWorker('arch-y-worker').checkpoint, null);

  // A worker bridge writes its own row even when it names itself.
  const self = JSON.parse(await checkpoint.execute({
    summary: 'self checkpoint',
  }, { worker: { id: 'lead-a-worker', leadSessionId: 'lead-a' } }));
  assert.equal(self.ok, true, self.error);
  assert.equal(fixture.store.getWorker('lead-a-worker').checkpoint.summary, 'self checkpoint');

  // An unscoped legacy host call keeps its historical behavior (the host
  // registry is already the trust boundary).
  const legacy = JSON.parse(await checkpoint.execute({
    id: 'lead-b-worker', summary: 'legacy host checkpoint',
  }, exec()));
  assert.equal(legacy.ok, true, legacy.error);
  assert.equal(fixture.store.getWorker('lead-b-worker').checkpoint.summary, 'legacy host checkpoint');
});
