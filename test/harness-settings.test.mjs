/**
 * `src/harness-settings.js`: the program a harness is taken from when the user
 * chose one, and the environment every process of that harness starts with.
 * The rules are the reference's `provider_settings.rs` (its words included);
 * where they reach is the detector, the runner, a driver's turn, model
 * discovery and the routes. No CLI is ever started.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MAX_ENV,
  MAX_ENV_VALUE,
  createHarnessSettings,
  normalizeHarnessSettings,
  savedOpenCodeModelIds,
  validEnvName,
  validVars,
  validatedExecutablePath,
} from '../src/harness-settings.js';
import { createDetector } from '../src/detect.js';
import { createRunner } from '../src/runner.js';
import { createEngine } from '../src/engine.js';
import { createModelDiscovery } from '../src/model-discovery.js';
import { createRouteHandler } from '../src/routes.js';
import { createStore } from '../src/store.js';
import { makeSpawnRecorder } from './helpers.mjs';
import { TELEMETRY_OPT_OUT_ENV, telemetryArguments } from '../src/harness-privacy.js';

const NAME_ERROR = 'Environment variable names use letters, digits and underscores, and do not start with a digit.';
const VALUE_ERROR = 'The value of AGENT_HUB_TEST is too long or contains NUL.';
const CAP_ERROR = `Use up to ${MAX_ENV} environment variables.`;

function fixture({ realPath, modeOf, platform = process.platform } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-settings-'));
  const store = createStore({ file: path.join(dir, 'state.json') });
  const invalidated = [];
  const detector = { invalidate: (ids) => invalidated.push([...ids]) };
  const settings = createHarnessSettings({ store, detector, realPath, modeOf, platform });
  const clean = () => fs.rmSync(dir, { recursive: true, force: true });
  return { store, settings, invalidated, clean };
}

test('OpenCode model settings keep saved order across reloads and validate the exact CLI model IDs', () => {
  const { store, settings, clean } = fixture();
  try {
    const chosen = ['provider/z-model', 'provider/nested/a-model'];
    assert.deepEqual(settings.setOpenCodeModelIds([...chosen, chosen[0]]), chosen);
    settings.setTelemetryOff(true);
    assert.deepEqual(savedOpenCodeModelIds(createStore({ file: store.file })), chosen);
    for (const value of [null, 'provider/model', ['default'], ['/model'], ['provider/'], ['provider/a b'],
      ['provider/a\u0000b'], ['provider/a\u0085b'], ['p/' + '界'.repeat(67)], [undefined]]) {
      assert.throws(() => settings.setOpenCodeModelIds(value), { code: 'AGENT_HUB_INVALID' });
    }
    assert.throws(() => settings.setOpenCodeModelIds(Array(101).fill('provider/model')), /100/);
    assert.deepEqual(savedOpenCodeModelIds(store), chosen);
    assert.deepEqual(settings.setOpenCodeModelIds([]), []);
    assert.deepEqual(savedOpenCodeModelIds(createStore({ file: store.file })), []);
    assert.equal(settings.telemetryOff(), true);
  } finally {
    clean();
  }
});

test('the OpenCode editor reads the full catalog while both pickers honor the saved selection', async () => {
  const { store, settings, clean } = fixture();
  const source = [
    { id: 'default', name: 'Default' },
    { id: 'cli/in-use', name: 'Existing Session' },
    { id: 'cli/z-model', name: 'Z Model', contextWindow: 32000 },
    { id: 'cli/a-model', name: 'A Model', reasoningEfforts: [{ id: 'high' }] },
  ];
  const attempts = [];
  let refreshes = 0;
  let entry = { ok: true, models: source, fetchedAt: 42, error: null };
  const rawCatalog = () => ({ providers: {}, agents: { opencode: entry }, updatedAt: 42 });
  const models = {
    list: rawCatalog,
    async discoverAgent(id, options) {
      attempts.push({ id, ...options });
      return entry;
    },
    async discoverAll() { return rawCatalog(); },
  };
  const detector = { snapshot: async () => ({}), get: id => ({ installed: id === 'opencode' }) };
  const runner = {};
  const engine = createEngine({ store, detector, runner, models });
  const handler = createRouteHandler({ store, detector, runner, models, harnessSettings: settings,
    engine: { refresh: () => { refreshes += 1; } } });
  const request = (method, pathname, body = {}, query = {}) =>
    handler({ method, pathname, body, query: new URLSearchParams(query) });
  const settingsRoute = '/harness-settings/opencode-models';
  const nativeModels = () => engine.adapter.listModels('agent-hub:opencode');
  const ids = (rows) => rows.map((row) => row.id);
  try {
    assert.deepEqual(ids(await nativeModels()), ids(source));
    const selected = ['cli/a-model', 'cli/unavailable', 'cli/z-model'];
    const saved = await request('PUT', settingsRoute, { modelIds: selected });
    assert.deepEqual(saved, { status: 200, body: { ok: true, selectedModelIds: selected } });
    assert.equal(refreshes, 1);
    assert.deepEqual(attempts, [], 'saving does not discover or clear models again');
    assert.strictEqual(models.list().agents.opencode.models, source);
    const visible = ['default', ...selected];
    assert.deepEqual(ids(await nativeModels()), visible);
    const existing = await engine.adapter.resolveModel('agent-hub:opencode', 'cli/in-use');
    assert.equal(existing.name, 'Existing Session', 'an existing selection outside the picker remains resolvable');
    const picked = (await request('GET', '/models')).body.catalog.agents.opencode.models;
    assert.deepEqual(ids(picked), visible);
    assert.strictEqual(picked[3], source[2], 'the picker keeps the discovered context and other metadata');
    assert.deepEqual(ids((await request('GET', '/overview')).body.models.agents.opencode.models), visible);
    assert.deepEqual(ids((await request('POST', '/models/discover', { agent_id: 'opencode' })).body.result.models), visible);
    assert.deepEqual(ids((await request('POST', '/models/discover')).body.result.agents.opencode.models), visible);
    const editor = (await request('GET', settingsRoute, {}, { refresh: '1' })).body;
    assert.deepEqual(editor, { ok: true, models: source, selectedModelIds: selected, error: null });
    assert.deepEqual(attempts.at(-1), { id: 'opencode', force: true });
    assert.equal((await request('PUT', settingsRoute, { modelIds: ['invalid'] })).status, 400);
    entry = { ok: false, models: [], error: 'CLI unavailable' };
    assert.deepEqual(ids(await nativeModels()), visible);
    assert.equal((await request('GET', '/models')).body.catalog.agents.opencode.ok, true);
    const failed = (await request('GET', settingsRoute)).body;
    assert.deepEqual(failed, { ok: true, models: [], selectedModelIds: selected, error: 'CLI unavailable' });
    await request('PUT', settingsRoute, { modelIds: [] });
    assert.deepEqual(ids(await nativeModels()), ['default']);
    entry = { ok: true, models: source };
    assert.deepEqual(ids(await nativeModels()), ids(source));
    assert.deepEqual(ids((await request('GET', '/models')).body.catalog.agents.opencode.models), ids(source));
  } finally {
    engine.dispose();
    clean();
  }
});

test("names and values are checked the way the reference checks them, and junk in a saved file doesn't reach a launch", () => {
  // `valid_env_name`, `valid_vars`, `valid_global_environment`, `valid_environment`.
  for (const name of ['HTTPS_PROXY', 'https_proxy', 'A_1', '_x']) assert.equal(validEnvName(name), true, name);
  for (const name of ['', '1A', 'A-B', 'A B', 'A.B', 'x'.repeat(129), 7, null]) assert.equal(validEnvName(name), false, String(name));
  assert.equal(MAX_ENV, 64);
  assert.equal(MAX_ENV_VALUE, 4096);
  const vars = { Z_LAST: '1', 'bad-name': 'x', OK: 'y'.repeat(MAX_ENV_VALUE + 1), NUL: 'a\0b', A_FIRST: '2', NUM: 7 };
  assert.deepEqual(validVars(vars), { A_FIRST: '2', Z_LAST: '1' }, 'valid ones only, in name order');
  const atLimit = '界'.repeat(1365) + 'a';
  assert.deepEqual(validVars({ EXACT: atLimit, TOO_LARGE: atLimit + '界' }), { EXACT: atLimit });
  const reservedName = { ['__proto__']: 'literal' };
  assert.deepEqual(validVars(reservedName), reservedName);
  assert.equal(validEnvName('bad_name'), true, 'an underscore is a letter here');

  // An over-cap global set is dropped entirely; an over-cap harness's set is dropped as well.
  const many = Object.fromEntries(Array.from({ length: MAX_ENV + 1 }, (_, index) => [`V${index}`, String(index)]));
    const read = normalizeHarnessSettings({
    executablePaths: { zcode: 'C:/Apps/zcode.cjs', nobody: 'C:/x', claude: '' },
    globalEnvironment: { ...many, BAD: 'x' },
    environment: { codex: many, pi: { GOOD: '1', '1bad': '2' }, nobody: { A: '1' }, empty: {} },
    globalEnvironmentDisabled: ['codex', 'nobody'],
  });
  assert.deepEqual(read, {
    executablePaths: { zcode: 'C:/Apps/zcode.cjs' },
    globalEnvironment: {},
    environment: { pi: { GOOD: '1' } },
    globalEnvironmentDisabled: ['codex'],
  });
  assert.deepEqual(normalizeHarnessSettings(null), { executablePaths: {}, globalEnvironment: {}, environment: {}, globalEnvironmentDisabled: [] });
  // Exactly at the cap is kept.
  assert.equal(Object.keys(normalizeHarnessSettings({ globalEnvironment: Object.fromEntries(Object.entries(many).slice(0, MAX_ENV)) }).globalEnvironment).length, MAX_ENV);
});

test('the global environment reaches every harness unless it opted out, and a harness\'s own variables override shared names', () => {
  // `effective_environment`, and the commands that edit the two lists.
  const { store, settings, clean } = fixture();
  try {
    assert.deepEqual(settings.configuration(), { executablePaths: {}, globalEnvironment: {}, environment: {}, globalEnvironmentDisabled: [] });
    settings.setGlobalEnvironmentVariable('HTTPS_PROXY', 'http://proxy:8080');
    settings.setGlobalEnvironmentVariable('Z_FIRST', 'shared');
    settings.setEnvironmentVariable('codex', 'CODEX_HOME', 'D:\\codex-work');
    settings.setEnvironmentVariable('codex', 'Z_FIRST', 'own');
    // Name order, whatever order they were saved in.
    assert.deepEqual(Object.keys(settings.environment('codex')), ['CODEX_HOME', 'HTTPS_PROXY', 'Z_FIRST']);
    assert.deepEqual(settings.environment('codex'), { CODEX_HOME: 'D:\\codex-work', HTTPS_PROXY: 'http://proxy:8080', Z_FIRST: 'own' });
    assert.deepEqual(settings.environment('pi'), { HTTPS_PROXY: 'http://proxy:8080', Z_FIRST: 'shared' });
    // Turning the global environment off leaves the harness's own.
    settings.setUseGlobalEnvironment('codex', false);
    assert.deepEqual(settings.environment('codex'), { CODEX_HOME: 'D:\\codex-work', Z_FIRST: 'own' });
    settings.setUseGlobalEnvironment('codex', true);
    assert.deepEqual(settings.environment('codex').HTTPS_PROXY, 'http://proxy:8080');
    // Changing a variable replaces it; removing one that is not there changes nothing.
    settings.setGlobalEnvironmentVariable('HTTPS_PROXY', 'http://other:1');
    assert.equal(settings.environment('pi').HTTPS_PROXY, 'http://other:1');
    settings.removeEnvironmentVariable('pi', 'MISSING');
    settings.removeEnvironmentVariable('codex', 'not a name');
    settings.removeGlobalEnvironmentVariable('Z_FIRST');
    assert.deepEqual(settings.environment('pi'), { HTTPS_PROXY: 'http://other:1' });
    settings.removeEnvironmentVariable('codex', 'CODEX_HOME');
    settings.removeEnvironmentVariable('codex', 'Z_FIRST');
    assert.deepEqual(settings.configuration().environment, {}, 'an empty set is not kept');
    // The same after a fresh manager: it is in the store.
    const again = createHarnessSettings({ store });
    assert.deepEqual(again.environment('pi'), { HTTPS_PROXY: 'http://other:1' });
  } finally {
    clean();
  }
});

test('Windows provider settings replace and remove case aliases within each environment layer', () => {
  const { settings, clean } = fixture({ platform: 'win32' });
  try {
    settings.setGlobalEnvironmentVariable('CATALOG_HOME', 'global');
    settings.setEnvironmentVariable('pi', 'catalog_home', 'old');
    settings.setEnvironmentVariable('pi', 'Catalog_Home', 'provider');
    assert.deepEqual(settings.configuration().environment.pi, { Catalog_Home: 'provider' });
    assert.deepEqual(settings.environment('pi'), { Catalog_Home: 'provider' });
    settings.removeEnvironmentVariable('pi', 'catalog_HOME');
    assert.deepEqual(settings.environment('pi'), { CATALOG_HOME: 'global' });
  } finally {
    clean();
  }
});

test('what is refused is refused in the reference\'s words', () => {
  const { settings, invalidated, clean } = fixture();
  try {
    for (const name of ['', '1A', 'A-B']) {
      assert.throws(() => settings.setGlobalEnvironmentVariable(name, 'x'), { message: NAME_ERROR, code: 'AGENT_HUB_INVALID' }, String(name));
    }
    assert.throws(() => settings.setGlobalEnvironmentVariable('AGENT_HUB_TEST', 'x'.repeat(MAX_ENV_VALUE + 1)), { message: VALUE_ERROR });
    assert.throws(() => settings.setGlobalEnvironmentVariable('AGENT_HUB_TEST', '界'.repeat(1366)), { message: VALUE_ERROR });
    assert.throws(() => settings.setEnvironmentVariable('codex', 'AGENT_HUB_TEST', '界'.repeat(1366)), { message: VALUE_ERROR });
    assert.throws(() => settings.setGlobalEnvironmentVariable('AGENT_HUB_TEST', 'a\0b'), { message: VALUE_ERROR });
    assert.throws(() => settings.setEnvironmentVariable('nobody', 'A', '1'), { message: 'This provider does not support environment variables.' });
    assert.throws(() => settings.setUseGlobalEnvironment('nobody', false), { message: 'This provider does not support environment variables.' });
    for (let index = 0; index < MAX_ENV; index += 1) settings.setGlobalEnvironmentVariable(`V${index}`, String(index));
    assert.throws(() => settings.setGlobalEnvironmentVariable('ONE_MORE', 'x'), { message: CAP_ERROR });
    settings.setGlobalEnvironmentVariable('V0', 'again', 'a variable that is there is replaced, not added');
    assert.deepEqual(invalidated, [], 'nothing was moved');
  } finally {
    clean();
  }
});

test('the settings storage budget applies across environments and allows existing oversized sections to shrink', () => {
  const { store, settings, clean } = fixture();
  const value = '界'.repeat(1365) + 'a';
  try {
    for (let index = 0; index < 13; index += 1) {
      settings.setGlobalEnvironmentVariable(`ITEM_${index}`, value);
    }
    const before = store.getSection('harnessSettings');
    assert.throws(() => settings.setEnvironmentVariable('codex', 'LOCAL', value), {
      code: 'AGENT_HUB_INVALID',
      message: 'Provider settings would grow past their storage budget. Remove some environment variables and try again.',
    });
    assert.deepEqual(store.getSection('harnessSettings'), before);
    store.setSection('harnessSettings', {
      ...before,
      environment: { codex: { LEGACY_A: value, LEGACY_B: value } },
    });
    settings.removeEnvironmentVariable('codex', 'LEGACY_A');
    assert.deepEqual(settings.environment('codex').LEGACY_B, value);
    settings.removeEnvironmentVariable('codex', 'LEGACY_B');
    assert.equal(settings.environment('codex').LEGACY_B, undefined);
    settings.setEnvironmentVariable('codex', 'LOCAL', 'fits');
    assert.equal(settings.environment('codex').LOCAL, 'fits');
    settings.setEnvironmentVariable('codex', '__proto__', 'literal');
    assert.equal(Object.getOwnPropertyDescriptor(settings.environment('codex'), '__proto__').value, 'literal');
  } finally {
    clean();
  }
});

test('an executable of the user\'s choosing is an absolute path to a file that is there; blank takes the choice away', () => {
  // `validated_executable_path`, `save_executable`.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hab-exe-'));
  const program = path.join(dir, 'claude.exe');
  fs.writeFileSync(program, '');
  const realPath = (file) => (fs.existsSync(file) ? fs.realpathSync.native(file) : null);
  const modeOf = (file) => fs.statSync(file).mode;
  try {
    assert.equal(validatedExecutablePath('   ', { realPath, modeOf }), null);
    assert.equal(validatedExecutablePath(undefined, { realPath, modeOf }), null);
    assert.equal(validatedExecutablePath(program, { realPath, modeOf }), fs.realpathSync.native(program));
    for (const [chosen, message] of [
      ['claude', 'Choose an absolute path to the installed executable.'],
      [path.join(dir, 'missing.exe'), 'The executable could not be found.'],
      [dir, 'Choose an executable file, not a folder.'],
      [`x${'a'.repeat(4096)}`, 'Choose an absolute path to the installed executable.'],
      [`${program}\n`, 'Choose an absolute path to the installed executable.'],
    ]) {
      assert.throws(() => validatedExecutablePath(chosen, { realPath, modeOf }), { message }, String(chosen).slice(0, 60));
    }
    // On Unix a file without an exec bit is not a program.
    assert.throws(() => validatedExecutablePath(program, { realPath, modeOf, platform: 'linux' }), { message: 'This file is not executable.' });

    const { settings, invalidated, clean } = fixture({ realPath, modeOf });
    try {
      assert.throws(() => settings.setExecutable('nobody', program), { message: 'This provider does not support an executable override.' });
      settings.setExecutable('zcode', program);
      assert.deepEqual(settings.configuration().executablePaths, { zcode: fs.realpathSync.native(program) });
      assert.deepEqual(invalidated, [['zcode']], 'the detector is told to look again');
      assert.equal(settings.executableOverride('zcode'), fs.realpathSync.native(program));
      assert.equal(settings.executableOverride('codex'), null);
      // Claude's location is GLM's and MiMo's too.
      settings.setExecutable('claude', program);
      assert.deepEqual(invalidated[1], ['claude', 'glm', 'mimo']);
      assert.equal(settings.executableOverride('glm'), fs.realpathSync.native(program));
      assert.equal(settings.executableOverride('mimo'), fs.realpathSync.native(program));
      // Blank takes the choice away.
      settings.setExecutable('claude', '  ');
      assert.deepEqual(settings.configuration().executablePaths, { zcode: fs.realpathSync.native(program) });
      assert.equal(settings.executableOverride('glm'), null);
    } finally {
      clean();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the detector takes the chosen program ahead of anything looked for, and probes with the saved environment', async () => {
  const calls = [];
  const runCommand = async (command, args, options) => {
    calls.push([command, ...args, options.env]);
    return args[0] === '--version' ? { code: 0, stdout: '9.9.9', stderr: '', timedOut: false } : { code: 1, stdout: '', stderr: '', timedOut: false };
  };
  const detector = createDetector({
    platform: 'win32',
    env: { BASE: 'kept' },
    now: () => 1,
    fetchImpl: null,
    runCommand,
    isFile: () => false,
    executableOverride: (id) => (id === 'zcode' ? 'C:\\Apps\\ZCode\\resources\\glm\\zcode.cjs' : null),
    environmentFor: (id) => (id === 'zcode' ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
  });
  const agents = await detector.snapshot();
  assert.equal(agents.zcode.path, 'C:\\Apps\\ZCode\\resources\\glm\\zcode.cjs');
  assert.equal(agents.zcode.version, '9.9.9');
  const probe = calls.find(([command, flag]) => command === 'C:\\Apps\\ZCode\\resources\\glm\\zcode.cjs' && flag === '--version');
  assert.deepEqual(probe[2], { BASE: 'kept', ELECTRON_RUN_AS_NODE: '1' }, 'the harness\'s variables on top of the detector\'s environment');
  assert.equal(agents.codex.installed, false, 'nothing else is affected');
  // Moving a program forgets what was found, so the next look probes again.
  const before = calls.length;
  detector.invalidate('zcode');
  await detector.snapshot();
  assert.ok(calls.length > before, 'probed again');
});

test('a run starts with the harness\'s saved environment; what the run adds for itself comes after it and wins', async () => {
  const recorder = makeSpawnRecorder();
  const runner = createRunner({
    spawnImpl: recorder.spawnImpl,
    platform: 'linux',
    killTree: () => {},
    killGraceMs: 20,
    env: { OWN: 'base', SAVED: 'base' },
    environmentFor: (entry) => (entry.id === 'claude' ? { SAVED: 'saved', PROXY: 'http://proxy' } : {}),
    argumentsFor: (harness, args) => telemetryArguments(harness, args, true),
  });
  const pending = runner.run({ entry: { id: 'claude', name: 'Claude', adapter: 'claude', command: 'claude' }, prompt: 'hi', env: { OWN: 'run' }, envRemove: ['PROXY'] });
  const env = recorder.spawned[0].options.env;
  // (PATH is widened for every run: `launch.js`.)
  assert.deepEqual([env.OWN, env.SAVED, env.PROXY], ['run', 'saved', undefined], 'saved first, the run\'s own after it, removals last');
  recorder.spawned[0].child.finish(0);
  await pending;
  const other = runner.run({ entry: { id: 'codex', name: 'Codex', adapter: 'codex', command: 'codex' }, prompt: 'hi' });
  assert.deepEqual([recorder.spawned[1].options.env.OWN, recorder.spawned[1].options.env.SAVED], ['base', 'base'], 'another harness gets none of it');
  assert.deepEqual(recorder.spawned[1].args.slice(0, 5), ['-c', 'analytics.enabled=false', '-c', 'feedback.enabled=false', 'exec']);
  recorder.spawned[1].child.finish(0);
  await other;
});

test('a driver\'s turn and model discovery get the saved environment too', async () => {
  const seen = [];
  const driver = (options) => {
    seen.push(options.env);
    return { state: {}, events: { next: async () => ({ done: true, value: { result: { id: options.id, ok: true, error: null, cancelled: false } } }) }, stdout: () => '', cancel() {} };
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hab-engine-'));
  try {
    const file = path.join(dir, 'state.json');
    fs.writeFileSync(file, '{}');
    const engine = createEngine({
      store: { file, get: () => ({}) },
      detector: { get: () => ({ installed: true, path: 'p', version: '1.0.0' }) },
      runner: { run: async () => ({}) },
      models: { list: () => ({ agents: {} }) },
      drivers: { codex: driver },
      environmentFor: (harness) => (harness === 'codex' ? { CODEX_HOME: 'D:\\w' } : {}),
      sessionFile: '',
    });
    await collect(engine.stream({ provider: 'agent-hub:codex', model: 'm', sessionId: '', messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }] }));
    assert.deepEqual(seen, [{ CODEX_HOME: 'D:\\w' }]);

    // Model discovery: each probe's process, with what the probe adds for itself after it.
    const spawned = [];
    const savedCatalog = new Map();
    let kiloExecutable = 'D:\\fixture\\kilo.exe';
    // An ACP server over a fake stdio: the handshake, then a session.
    const spawnProcess = async (command, args, options) => {
      spawned.push({ command, options });
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stdin = {
        write(line) {
          const frame = JSON.parse(line);
          const result = frame.method === 'initialize' ? { protocolVersion: 1 } : { sessionId: 'session-1' };
          queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: frame.id, result })}\n`));
        },
        end() {},
      };
      child.kill = () => {};
      return child;
    };
    const models = createModelDiscovery({
      store: { get: () => ({}), getSection: (name) => savedCatalog.get(name), setSection: (name, value) => savedCatalog.set(name, value) },
      fetchImpl: null,
      runCommand: async () => ({ ok: false, code: 1, stdout: '', stderr: '', timedOut: false }),
      spawnProcess,
      environmentFor: (harness) => (harness === 'kilo' ? { KILO_PERMISSION: 'ask' } : {}),
      executableFor: (harness) => harness === 'kilo' ? kiloExecutable : null,
    });
    // (Kilo is one of the harnesses whose probe adds a variable of its own; it reads nothing of the user's.)
    await models.discoverAgent('kilo');
    assert.equal(spawned[0].command, kiloExecutable);
    assert.deepEqual(spawned[0].options.env, { KILO_PERMISSION: 'ask', KILO_DISABLE_AUTOUPDATE: 'true' }, 'what was saved for it, then what the probe adds');
    await models.discoverAgent('kilo');
    assert.equal(spawned.length, 1, 'the same entry uses its catalog cache');
    kiloExecutable = 'D:\\fixture\\replacement.exe';
    await models.discoverAgent('kilo');
    assert.equal(spawned[1].command, kiloExecutable, 'switching the executable triggers a new probe');
    await models.discoverAgent('hermes');
    assert.equal(spawned.length, 3, 'the probe ran');
    assert.equal(spawned[2].options, undefined, 'a harness with nothing saved starts as before: no environment at all');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('clearing a CLI executable invalidates its persisted models and in-flight discoveries', { timeout: 5000 }, async () => {
  const { store, settings, clean } = fixture();
  const oldProgram = path.join(path.dirname(store.file), 'opencode.exe');
  fs.writeFileSync(oldProgram, 'fixture', { mode: 0o755 });
  settings.setExecutable('opencode', oldProgram);
  store.saveProviders([
    { id: 'cli-catalog', agent: 'opencode', enabled: true, baseUrl: '', keyEnv: 'DSH_TEST_DEMO_KEY' },
    { id: 'remote-catalog', agent: 'opencode', enabled: true, baseUrl: 'https://example.invalid/v1', keyEnv: 'DSH_TEST_DEMO_KEY' },
  ]);
  const reached = Promise.withResolvers();
  const gate = Promise.withResolvers();
  let paused = false;
  let probes = 0;
  const models = createModelDiscovery({
    store, env: { DSH_TEST_DEMO_KEY: 'synthetic' },
    fetchImpl: async () => new Response(JSON.stringify({ data: [{ id: 'remote-model' }] })),
    executableFor: settings.executableOverride,
    spawnProcess: async () => { throw new Error('Not installed in the fixture'); },
    resolveExecutable: async () => null,
    async runCommand(command, args) {
      if (args[0] !== 'models') return { ok: false, code: 1 };
      if (command === settings.executableOverride('opencode')) {
        if (paused) {
          probes += 1;
          if (probes === 4) reached.resolve();
          await gate.promise;
        }
        return { ok: true, stdout: 'local/old' };
      }
      return { ok: true, stdout: 'local/automatic' };
    },
  });
  const refreshes = [];
  const handler = createRouteHandler({ store, detector: { snapshot: async () => ({}) }, runner: {}, harnessSettings: settings,
    models, engine: { refresh: () => refreshes.push(models.list()) } });
  const request = (method, pathname, body = {}) => ({ method, pathname, body, query: new URLSearchParams() });
  try {
    assert.equal((await models.discoverAgent('opencode')).models[0].id, 'local/old');
    assert.equal((await models.discoverProvider('cli-catalog')).models[0].id, 'local/old');
    assert.equal((await models.discoverProvider('remote-catalog')).models[0].id, 'remote-model');
    await models.discoverAgent('glm');
    paused = true;
    const single = models.discoverAgent('opencode', { force: true });
    const alias = models.discoverProvider('cli-catalog', { force: true });
    const bulk = models.discoverAll({ force: true });
    await reached.promise;
    const saved = await handler(request('PUT', '/harness-settings/executable', { provider: 'opencode', path: '' }));
    assert.equal(saved.status, 200);
    assert.equal(store.getSection('modelCatalog').agents.opencode, undefined);
    assert.equal(refreshes.length, 1);
    assert.equal(refreshes[0].agents.opencode, undefined);
    assert.equal(refreshes[0].providers['cli-catalog'], undefined);
    assert.equal(refreshes[0].providers['remote-catalog'].models[0].id, 'remote-model');
    assert.ok(refreshes[0].agents.glm.models.length > 0);
    assert.equal((await models.discoverAgent('opencode')).models[0].id, 'local/automatic');
    assert.equal((await models.discoverProvider('cli-catalog')).models[0].id, 'local/automatic');
    gate.resolve();
    assert.equal((await single).models[0].id, 'local/automatic');
    assert.equal((await alias).models[0].id, 'local/automatic');
    assert.equal((await bulk).agents.opencode.models[0].id, 'local/automatic');
    assert.equal(store.getSection('modelCatalog').agents.opencode.models[0].id, 'local/automatic');
  } finally {
    gate.resolve();
    clean();
  }
});

test('changing CLI environment clears affected model rows and refreshes the host', async () => {
  const { store, settings, clean } = fixture();
  const models = createModelDiscovery({
    store,
    fetchImpl: null,
    environmentFor: settings.environment,
    async runCommand(_command, _args, { env } = {}) {
      return { ok: true, stdout: 'local/' + (env?.HUB_MODEL || 'default-model') };
    },
  });
  const refreshes = [];
  const handler = createRouteHandler({ store, detector: { snapshot: async () => ({}) }, runner: {},
    harnessSettings: settings, models, engine: { refresh: () => refreshes.push(models.list()) } });
  const write = async (route, body, method = 'PUT') => {
    const reply = await handler({ method, pathname: '/harness-settings/' + route, body, query: new URLSearchParams() });
    assert.equal(reply.status, 200);
    return refreshes.at(-1);
  };
  const probe = async () => (await models.discoverAgent('opencode')).models[0].id;
  try {
    await models.discoverAgent('glm');
    assert.equal(await probe(), 'local/default-model');

    const scoped = await write('environment', { provider: 'opencode', name: 'HUB_MODEL', value: 'specific' });
    assert.equal(scoped.agents.opencode, undefined);
    assert.ok(scoped.agents.glm.ok);
    assert.equal(await probe(), 'local/specific');

    const shared = await write('global-environment', { name: 'HUB_MODEL', value: 'shared' });
    assert.deepEqual(shared.agents, {});
    assert.equal(await probe(), 'local/specific');

    await write('environment', { provider: 'opencode', name: 'HUB_MODEL' }, 'DELETE');
    assert.equal(await probe(), 'local/shared');
    await write('use-global', { provider: 'opencode', useGlobal: false });
    assert.equal(await probe(), 'local/default-model');
    await write('use-global', { provider: 'opencode', useGlobal: true });
    assert.equal(await probe(), 'local/shared');
    await write('global-environment', { name: 'HUB_MODEL' }, 'DELETE');
    assert.equal(await probe(), 'local/default-model');
    assert.equal(refreshes.length, 6);
  } finally {
    clean();
  }
});
test('an old version probe cannot repopulate detection after a CLI change', async () => {
  const reached = Promise.withResolvers();
  const gate = Promise.withResolvers();
  let selected = 'old-opencode';
  const detector = createDetector({ env: {}, fetchImpl: null,
    resolve: async (entry) => entry.id === 'opencode' ? selected : null,
    async runCommand(command) {
      if (command === 'old-opencode') {
        reached.resolve();
        await gate.promise;
        return { code: 0, stdout: '1.0.0' };
      }
      return { code: 0, stdout: '2.0.0' };
    },
  });
  const pending = detector.snapshot();
  try {
    await reached.promise;
    selected = 'new-opencode';
    detector.invalidate('opencode');
    await detector.snapshot();
    gate.resolve();
    assert.equal((await pending).opencode.path, 'new-opencode');
    assert.equal(detector.get('opencode').version, '2.0.0');
  } finally {
    gate.resolve();
  }
});

test('the routes read and edit the settings, and say what they refuse', async () => {
  const { store, settings, clean } = fixture();
  const snapshots = [];
  const detector = { async snapshot() { snapshots.push(1); return {}; }, get: () => undefined, async checkUpdates() { return {}; } };
  const handler = createRouteHandler({ store, detector, runner: { cancel: () => false }, harnessSettings: settings });
  const request = (method, pathname, body = {}) => ({ method, pathname, body, query: new URLSearchParams() });
  try {
    const read = await handler(request('GET', '/harness-settings'));
    assert.equal(read.status, 200);
    const saved = await handler(request('PUT', '/harness-settings/executable', { provider: 'codex', path: '' }));
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    // A program's location changed, if only to "look for it again": what was found follows.
    assert.equal(snapshots.length, 1, 'the detector looked again');
    const variable = await handler(request('PUT', '/harness-settings/environment', { provider: 'codex', name: 'CODEX_HOME', value: 'D:\\w' }));
    assert.deepEqual(variable.body.configuration.environment, { codex: { CODEX_HOME: 'D:\\w' } });
    const refused = await handler(request('PUT', '/harness-settings/environment', { provider: 'codex', name: '1bad', value: 'x' }));
    assert.deepEqual([refused.status, refused.body.error?.message], [400, NAME_ERROR]);
    await handler(request('PUT', '/harness-settings/global-environment', { name: 'HTTPS_PROXY', value: 'p' }));
    await handler(request('PUT', '/harness-settings/use-global', { provider: 'codex', useGlobal: false }));
    assert.deepEqual((await handler(request('GET', '/harness-settings'))).body.configuration, {
      executablePaths: {}, globalEnvironment: { HTTPS_PROXY: 'p' }, environment: { codex: { CODEX_HOME: 'D:\\w' } }, globalEnvironmentDisabled: ['codex'],
    });
    await handler(request('DELETE', '/harness-settings/environment', { provider: 'codex', name: 'CODEX_HOME' }));
    await handler(request('DELETE', '/harness-settings/global-environment', { name: 'HTTPS_PROXY' }));
    assert.deepEqual((await handler(request('GET', '/harness-settings'))).body.configuration.environment, {});
    const missing = await handler(request('PUT', '/harness-settings/environment', { name: 'A', value: '1' }));
    assert.deepEqual([missing.status, missing.body.error?.message], [400, 'provider is required']);
    const wrongMethod = await handler(request('POST', '/harness-settings/use-global', { provider: 'codex' }));
    assert.equal(wrongMethod.status, 405);
    assert.equal(settings.telemetryOff(), false);
    assert.equal((await handler(request('PUT', '/harness-settings/telemetry', { off: 'true' }))).status, 400);
    const enabled = await handler(request('PUT', '/harness-settings/telemetry', { off: true }));
    assert.equal(enabled.body.configuration.telemetryOff, true);
    const reopened = createHarnessSettings({ store: createStore({ file: store.file }) });
    assert.equal(reopened.telemetryOff(), true);
    settings.setGlobalEnvironmentVariable('AGENT_HUB_TEST', '1');
    assert.equal(settings.telemetryOff(), true, 'an unrelated edit preserves the preference');
    const disabled = await handler(request('PUT', '/harness-settings/telemetry', { off: false }));
    assert.equal(disabled.status, 200);
    assert.equal(settings.telemetryOff(), false);
    // Without the manager the routes say so.
    const bare = createRouteHandler({ store, detector, runner: { cancel: () => false } });
    assert.equal((await bare(request('GET', '/harness-settings'))).status, 500);
  } finally {
    clean();
  }
});

test('Privacy gives Codex version and model probes leading flags and keeps Muse flags after serve', async () => {
  const invocations = [];
  const environmentFor = () => TELEMETRY_OPT_OUT_ENV;
  const argumentsFor = (harness, args) => telemetryArguments(harness, args, true);
  const detector = createDetector({
    executableOverride: (harness) => harness === 'codex' ? 'fixture-codex' : null,
    isFile: () => false,
    environmentFor,
    argumentsFor,
    runCommand: async (command, args, { env }) => {
      if (command !== 'fixture-codex') return { code: 1, stdout: '' };
      invocations.push({ command, args, env });
      return { stdout: 'codex-cli 0.171.0\n', code: 0 };
    },
  });
  assert.equal((await detector.snapshot()).codex.version, '0.171.0');
  const spawnProcess = async (command, args, options) => {
    invocations.push({ command, args, env: options.env });
    throw new Error('capture invocation without starting a CLI');
  };
  const models = createModelDiscovery({ environmentFor, argumentsFor, spawnProcess, fetchImpl: null });
  await models.discoverAgent('codex');
  await models.discoverAgent('muse');
  const prefix = ['-c', 'analytics.enabled=false', '-c', 'feedback.enabled=false'];
  assert.deepEqual(invocations.map(({ args }) => args), [
    [...prefix, '--version'],
    [...prefix, 'app-server'],
    ['serve', '-c', 'telemetry.enabled=false', '--no-session-log'],
  ]);
  assert.ok(invocations.every(({ env }) => env.DO_NOT_TRACK === '1'));
});

async function collect(iterable) {
  for await (const chunk of iterable) {
    // The stream is drained; the driver's result is what the test reads.
    void chunk;
  }
}
