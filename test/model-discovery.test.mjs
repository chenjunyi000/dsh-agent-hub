/**
 * model-discovery.js unit tests — fully offline.
 *
 * No test uses the network or starts a real CLI. The Windows launch test
 * exercises the refusal before spawn. The scripted fake child replays the exact
 * JSON-lines frames Claude (`initialize` control response) and Codex
 * (`app-server` initialize/initialized/model-list) really send.
 */
import test from 'node:test';
import { codexSkills } from '../src/codex-skills.js';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CATALOG } from '../src/catalog.js';
import { acpDiscoveryEnvironment } from '../src/acp-harnesses.js';
import { createModelDiscovery, mapOpencodeSessionId } from '../src/model-discovery.js';
import { reserveKiloStartup } from '../src/kilo-startup.js';
import { acpPromptCommands, kimiConsoleCommands } from '../src/slash-catalog.js';
import { fakeClock } from './helpers.mjs';

const START = 1_700_000_000_000;
const KEY = 'sk-acme-test-secret';

const PROVIDER = {
  id: 'acme',
  enabled: true,
  baseUrl: 'https://api.example.com/v1/',
  keyEnv: 'ACME_KEY',
};

function makeStore({ providers = [], section } = {}) {
  const sections = new Map();
  if (section !== undefined) sections.set('modelCatalog', structuredClone(section));
  let writes = 0;
  return {
    get() {
      return { providers: providers.map((row) => ({ ...row })) };
    },
    getSection(name) {
      if (name !== 'modelCatalog') return undefined;
      const value = sections.get(name);
      return value === undefined ? undefined : structuredClone(value);
    },
    setSection(name, value) {
      if (name !== 'modelCatalog') throw new Error(`unexpected section ${name}`);
      writes += 1;
      sections.set(name, structuredClone(value));
      return structuredClone(value);
    },
    dump() {
      return sections.has('modelCatalog') ? structuredClone(sections.get('modelCatalog')) : undefined;
    },
    writes() {
      return writes;
    },
  };
}

function makeSecrets(values = {}) {
  return {
    get(name) {
      return typeof values[name] === 'string' ? values[name] : '';
    },
  };
}

function jsonResponse(body, { status = 200 } = {}) {
  return {
    ok: status < 400,
    status,
    text: async () => JSON.stringify(body),
    json: async () => body,
  };
}

function streamResponse(chunks, { status = 200 } = {}) {
  let index = 0;
  return {
    ok: status < 400,
    status,
    body: {
      getReader() {
        return {
          async read() {
            if (index >= chunks.length) return { done: true, value: undefined };
            const value = Buffer.from(chunks[index]);
            index += 1;
            return { done: false, value };
          },
          async cancel() {},
          releaseLock() {},
        };
      },
    },
  };
}

/**
 * Scripted `spawnProcess`: one fake child per call. `plan[command]` may be a
 * function `(args) => handlers` returning `{ onStart, onWrite }` where both
 * receive `emit(frame)` — a frame is a string (sent verbatim) or an object
 * (JSON-encoded + newline). Nothing is spawned, nothing touches the disk.
 */
function scriptedSpawn(plan = {}) {
  const calls = [];
  const spawnProcess = async (command, args, options) => {
    calls.push({ command, args, options });
    const emitter = new EventEmitter();
    const writes = [];
    const emit = (frame) => {
      const line = typeof frame === 'string' ? frame : JSON.stringify(frame);
      setImmediate(() => emitter.emit('data', `${line}
`));
    };
    const spec = (plan[command] ?? (() => ({})))(args ?? [], emit) ?? {};
    const child = {
      stdin: {
        write(line) {
          writes.push(line);
          spec.onWrite?.(line, emit);
        },
      },
      stdout: { on: (event, fn) => emitter.on(event, fn) },
      on: (event, fn) => emitter.on(event, fn),
      writes,
      kill() { emitter.emit('exit', 0); },
    };
    spec.onStart?.(emit, child);
    return child;
  };
  return { spawnProcess, calls };
}

/** The exact `initialize` control response Claude Code 2.x sends. */
function claudeFrame(models) {
  return {
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: 'agent-hub-models',
      response: { models },
    },
  };
}

const CLAUDE_MODELS = [
  {
    value: 'default',
    resolvedModel: 'claude-opus-5',
    displayName: 'Default (recommended)',
    description: 'Use the default model (currently Opus 5)',
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  {
    value: 'opus',
    resolvedModel: 'claude-opus-5',
    displayName: 'deepseek-v4.1-flash',
    description: 'OpenCode Go',
    supportsEffort: true,
    supportedEffortLevels: ['low', 'high', 'ultra'],
    contextWindow: 200_000,
  },
  {
    value: 'sonnet',
    resolvedModel: 'claude-sonnet-5-20260101',
    displayName: 'Sonnet',
    description: '',
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high'],
  },
  { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku', supportsEffort: false, supportedEffortLevels: [] },
  { value: 'bad\ncontrol', resolvedModel: 'claude-evil' },
  { value: ' ', resolvedModel: 'claude-blank' },
];

const CODEX_MODELS = [
  { id: 'gpt-6.2-sol', model: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', hidden: false,
    description: 'Fast, go-to model',
    supportedReasoningEfforts: [
      { reasoningEffort: 'low', description: 'Fast' },
      { reasoningEffort: 'medium' },
      { reasoningEffort: 'high' },
      { reasoningEffort: 'xhigh' },
      { reasoningEffort: 'max' },
      { reasoningEffort: 'ultra', description: 'delegates' },
    ], defaultReasoningEffort: 'low' },
  { id: 'gpt-6.2-astra', model: 'gpt-6.2-astra', displayName: 'GPT-6.2-Astra', hidden: false,
    supportedReasoningEfforts: [{ reasoningEffort: 'high' }], defaultReasoningEffort: 'bogus' },
  { id: 'secret-hidden', model: 'secret-hidden', hidden: true },
  { id: 'gpt-5.2-codex', displayName: 'Old Codex' },
];

function codexHandlers(emit) {
  return {
    onWrite(line) {
      let message;
      try { message = JSON.parse(line); } catch { emit('not json'); return; }
      if (message.id === 1) emit({ id: 1, result: { userAgent: 'codex' } });
      if (message.id === 2) emit({ id: 2, result: { data: CODEX_MODELS } });
    },
  };
}

function claudeHandlers(emit) {
  return {
    onWrite(line) {
      let message;
      try { message = JSON.parse(line); } catch { emit('not json'); return; }
      if (message.type !== 'control_request') return;
      emit(claudeFrame(CLAUDE_MODELS));
    },
  };
}

const CLAUDE_PLAN = { claude: (_args, emit) => claudeHandlers(emit) };
const CODEX_PLAN = { codex: (_args, emit) => codexHandlers(emit) };

function makeDiscovery(overrides = {}) {
  const clock = overrides.clock ?? fakeClock(START);
  const store = overrides.store ?? makeStore();
  return createModelDiscovery({
    store,
    secrets: overrides.secrets ?? makeSecrets(),
    fetchImpl: overrides.fetchImpl ?? (async () => { throw new Error('unexpected fetch'); }),
    runCommand: overrides.runCommand ?? (async () => { throw new Error('unexpected command'); }),
    spawnProcess: overrides.spawnProcess ?? (async () => { throw new Error('unexpected spawn'); }),
    // Nothing resolves: the catalog argv variants stay at their defaults.
    resolveExecutable: overrides.resolveExecutable ?? (async () => null),
    env: overrides.env ?? {},
    environmentFor: overrides.environmentFor,
    now: clock.now,
  });
}

/* ---------------------------------------------------------------- provider */

test('empty catalog lists an empty, well-shaped section', () => {
  const models = makeDiscovery();
  assert.deepEqual(models.list(), { updatedAt: 0, providers: {}, agents: {} });
});

test('provider discovery calls GET <base>/models and never returns the key', async () => {
  const clock = fakeClock(START);
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return jsonResponse({
      data: [
        { id: 'b-model', name: 'B Model' },
        { id: 'a-model' },
      ],
    });
  };
  const store = makeStore({ providers: [PROVIDER] });
  const models = makeDiscovery({ clock, store, fetchImpl, secrets: makeSecrets({ ACME_KEY: KEY }) });

  const entry = await models.discoverProvider('acme');

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.example.com/v1/models');
  assert.equal(calls[0].options.method, 'GET');
  assert.equal(calls[0].options.headers.authorization, `Bearer ${KEY}`);
  assert.equal(calls[0].options.headers.accept, 'application/json');
  assert.ok(calls[0].options.signal, 'an AbortController signal is passed');
  assert.equal(entry.ok, true);
  assert.equal(entry.error, null);
  assert.equal(entry.fetchedAt, START);
  assert.deepEqual(entry.models.map((model) => model.id), ['a-model', 'b-model']);
  assert.deepEqual(entry.models.map((model) => model.name), ['a-model', 'B Model']);
  assert.ok(entry.models.every((model) => model.source === 'api'));
  assert.equal(JSON.stringify(entry).includes(KEY), false);
  assert.deepEqual(models.list().providers.acme, entry);
  assert.equal(models.list().updatedAt, START);
  assert.equal(JSON.stringify(store.dump()).includes(KEY), false);
  assert.equal(JSON.stringify(store.dump()).includes('authorization'), false);
});

test('provider discovery accepts models[] with a JSON-only response, dedupes and sorts', async () => {
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      models: [
        { id: 'zeta' },
        { id: 'alpha', name: 'Alpha' },
        { id: 'alpha', name: 'duplicate' },
        { name: 'name-only' },
        { id: '' },
        42,
      ],
    }),
  });
  const models = makeDiscovery({
    store: makeStore({ providers: [PROVIDER] }),
    fetchImpl,
    secrets: makeSecrets({ ACME_KEY: KEY }),
  });

  const entry = await models.discoverProvider('acme');
  assert.deepEqual(entry.models.map((model) => model.id), ['alpha', 'name-only', 'zeta']);
  assert.equal(entry.models[0].name, 'Alpha');
  assert.equal(entry.models.length, 3);
});

test('provider discovery sorts, caps at 200 models and reports HTTP errors', async () => {
  const data = Array.from({ length: 250 }, (_, index) => ({ id: `model-${String(index).padStart(3, '0')}` }));
  const models = makeDiscovery({
    store: makeStore({ providers: [PROVIDER] }),
    secrets: makeSecrets({ ACME_KEY: KEY }),
    fetchImpl: async () => jsonResponse({ data }),
  });
  const entry = await models.discoverProvider('acme');
  assert.equal(entry.ok, true);
  assert.equal(entry.models.length, 200);
  assert.equal(entry.models[0].id, 'model-000');
  assert.equal(entry.models[199].id, 'model-199');

  const failing = makeDiscovery({
    store: makeStore({ providers: [PROVIDER] }),
    secrets: makeSecrets({ ACME_KEY: KEY }),
    fetchImpl: async () => jsonResponse({ error: 'nope' }, { status: 401 }),
  });
  const failure = await failing.discoverProvider('acme');
  assert.deepEqual(failure, { ok: false, models: [], fetchedAt: START, error: 'HTTP 401' });
});

test('failures are cached for one minute, then retried', async () => {
  const clock = fakeClock(START);
  let calls = 0;
  const models = makeDiscovery({
    clock,
    store: makeStore({ providers: [PROVIDER] }),
    secrets: makeSecrets({ ACME_KEY: KEY }),
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({}, { status: 503 });
    },
  });

  assert.equal((await models.discoverProvider('acme')).error, 'HTTP 503');
  clock.advance(59_000);
  assert.equal((await models.discoverProvider('acme')).error, 'HTTP 503');
  assert.equal(calls, 1);
  clock.advance(2_000);
  assert.equal((await models.discoverProvider('acme')).error, 'HTTP 503');
  assert.equal(calls, 2);
});

test('a successful result is cached for ten minutes and force bypasses it', async () => {
  const clock = fakeClock(START);
  let calls = 0;
  const models = makeDiscovery({
    clock,
    store: makeStore({ providers: [PROVIDER] }),
    secrets: makeSecrets({ ACME_KEY: KEY }),
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({ data: [{ id: 'a' }] });
    },
  });

  await models.discoverProvider('acme');
  clock.advance(10 * 60_000 - 1);
  await models.discoverProvider('acme');
  assert.equal(calls, 1);
  clock.advance(2);
  await models.discoverProvider('acme');
  assert.equal(calls, 2);
  await models.discoverProvider('acme', { force: true });
  assert.equal(calls, 3);
  assert.equal(models.list().providers.acme.fetchedAt, clock.now());
});

test('missing key is refused without a network call', async () => {
  let calls = 0;
  const models = makeDiscovery({
    store: makeStore({ providers: [PROVIDER] }),
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({ data: [] });
    },
  });
  const entry = await models.discoverProvider('acme');
  assert.deepEqual(entry, { ok: false, models: [], fetchedAt: START, error: 'no API key' });
  assert.equal(calls, 0);
});

test('the key may come from the injected environment when the secret store is empty', async () => {
  const calls = [];
  const models = makeDiscovery({
    store: makeStore({ providers: [{ ...PROVIDER, keyEnv: 'ENV_KEY' }] }),
    env: { ENV_KEY: 'env-secret' },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return jsonResponse({ data: [{ id: 'env-model' }] });
    },
  });
  const entry = await models.discoverProvider('acme');
  assert.equal(entry.ok, true);
  assert.equal(calls[0].options.headers.authorization, 'Bearer env-secret');
  assert.equal(JSON.stringify(entry).includes('env-secret'), false);
});

test('bad base URLs are refused without a network call', async () => {
  let calls = 0;
  const providers = [
    { id: 'ftp', enabled: true, baseUrl: 'ftp://files.example.com/v1', keyEnv: 'ACME_KEY' },
    { id: 'relative', enabled: true, baseUrl: 'example.com/v1', keyEnv: 'ACME_KEY' },
    { id: 'empty', enabled: true, baseUrl: '', keyEnv: 'ACME_KEY' },
  ];
  const models = makeDiscovery({
    store: makeStore({ providers }),
    secrets: makeSecrets({ ACME_KEY: KEY }),
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({ data: [] });
    },
  });
  for (const id of ['ftp', 'relative', 'empty']) {
    const entry = await models.discoverProvider(id);
    assert.equal(entry.ok, false);
    assert.equal(entry.error, 'invalid base URL');
  }
  assert.equal(calls, 0);
});

test('disabled and unknown providers are reported without a network call', async () => {
  let calls = 0;
  const store = makeStore({
    providers: [{ ...PROVIDER, id: 'off', enabled: false }],
  });
  const models = makeDiscovery({
    store,
    secrets: makeSecrets({ ACME_KEY: KEY }),
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({ data: [] });
    },
  });
  assert.equal((await models.discoverProvider('off')).error, 'provider is disabled');
  const unknown = await models.discoverProvider('nowhere');
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error, 'unknown provider');
  assert.equal('nowhere' in models.list().providers, false);
  assert.equal(calls, 0);
});

test('oversized responses are refused for text and streaming bodies', async () => {
  const huge = JSON.stringify({ data: [{ id: 'x', name: 'y'.repeat(1_100_000) }] });
  const fromText = makeDiscovery({
    store: makeStore({ providers: [PROVIDER] }),
    secrets: makeSecrets({ ACME_KEY: KEY }),
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => huge }),
  });
  assert.equal((await fromText.discoverProvider('acme')).error, 'response too large');

  const fromStream = makeDiscovery({
    store: makeStore({ providers: [PROVIDER] }),
    secrets: makeSecrets({ ACME_KEY: KEY }),
    fetchImpl: async () => streamResponse(['x'.repeat(700_000), 'y'.repeat(700_000)]),
  });
  assert.equal((await fromStream.discoverProvider('acme')).error, 'response too large');
});

test('invalid JSON and network failures produce short, secret-free errors', async () => {
  const invalid = makeDiscovery({
    store: makeStore({ providers: [PROVIDER] }),
    secrets: makeSecrets({ ACME_KEY: KEY }),
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => 'not json' }),
  });
  assert.equal((await invalid.discoverProvider('acme')).error, 'invalid JSON response');

  const offline = makeDiscovery({
    store: makeStore({ providers: [PROVIDER] }),
    secrets: makeSecrets({ ACME_KEY: KEY }),
    fetchImpl: async () => { throw new Error(`failed with ${KEY}`); },
  });
  const entry = await offline.discoverProvider('acme');
  assert.equal(entry.error, 'network error');
  assert.equal(JSON.stringify(entry).includes(KEY), false);
});

/* ------------------------------------------------------------------ agents */

test('opencode: one provider/model per line, invalid lines dropped, 200 cap', async () => {
  const clock = fakeClock(START);
  const calls = [];
  const stdout = [
    'anthropic/claude-sonnet-4-5',
    'openai/gpt-5.4',
    '# a comment',
    'not a model',
    '',
    'openai/gpt-5.4',
    'bad space/model',
    'x/y:2',
  ].join('\n');
  const runCommand = async (command, args, options) => {
    calls.push({ command, args, options });
    return { ok: true, code: 0, stdout, stderr: '' };
  };
  const store = makeStore();
  const models = makeDiscovery({
    clock,
    store,
    fetchImpl: null,
    runCommand,
  });

  const entry = await models.discoverAgent('opencode');
  assert.deepEqual(calls.map(call => call.args), [['--version'], ['models', '--verbose'], ['models']]);
  assert.ok(calls.every(call => call.command === 'opencode'));
  assert.equal(calls.at(-1).options.timeoutMs, 15_000);
  assert.equal(entry.ok, true);
  assert.equal(entry.error, null);
  assert.deepEqual(entry.models.map((model) => model.id), [
    'anthropic/claude-sonnet-4-5',
    'openai/gpt-5.4',
    'x/y:2',
  ]);
  assert.ok(entry.models.every((model) => model.source === 'opencode'));
  assert.deepEqual(models.list().agents.opencode, entry);

  const many = Array.from({ length: 250 }, (_, index) => `provider/model-${index}`).join('\n');
  const capped = makeDiscovery({
    store: makeStore(),
    fetchImpl: null,
    runCommand: async () => ({ ok: true, code: 0, stdout: many, stderr: '' }),
  });
  assert.equal((await capped.discoverAgent('opencode')).models.length, 200);
});

test('opencode: discovery lists only ids the ACP session accepts, mapping provider namespaces', async () => {
  // The native catalog still prints a removed Zen free row, exactly the real
  // `opencode/beam-free` failure. `session/new` advertises the ids it can
  // switch to (including one the native catalog omitted); the picker must show
  // those, not the stale row.
  const native = [
    'opencode/beam-free',
    'opencode/big-pickle',
    'opencode-go/beam-contributor',
    'opencode-go/deepseek-v4.1-flash',
    'opencodego/glm-5.3',
  ].join('\n');
  const calls = [];
  const runCommand = async (command, args) => {
    calls.push({ command, args });
    if (args[0] === '--version') return { ok: true, code: 0, stdout: '1.19.6\n', stderr: '' };
    return args[1] === '--verbose'
      ? { ok: true, code: 0, stdout: 'no metadata\n', stderr: '' }
      : { ok: true, code: 0, stdout: native, stderr: '' };
  };
  const acp = scriptedSpawn({ opencode: () => ({ onWrite(line, emit) {
    const frame = JSON.parse(line);
    if (frame.method === 'initialize') {
      emit({ id: 1, result: { protocolVersion: 1 } });
      return;
    }
    if (frame.method !== 'session/new') return;
    emit({ id: 2, result: { sessionId: 'opencode-session', configOptions: [{
      id: 'model', category: 'model', type: 'select', currentValue: 'opencode/big-pickle',
      options: [
        { value: 'opencode/big-pickle', name: 'Big Pickle' },
        { value: 'opencode-go/beam-contributor', name: 'Beam Contributor' },
        { value: 'opencode-go/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
        { value: 'opencodego/glm-5.3', name: 'GLM 5.3' },
        { value: 'opencode-go/session-only', name: 'Session Only' },
      ],
    }] } });
  } }) });
  const models = makeDiscovery({ store: makeStore(), fetchImpl: null, runCommand, spawnProcess: acp.spawnProcess });
  const entry = await models.discoverAgent('opencode');

  assert.equal(entry.ok, true, entry.error ?? 'opencode discovery failed');
  assert.deepEqual(calls.map((call) => call.args), [['--version'], ['models', '--verbose'], ['models']]);
  // The plain `opencode models` fallback has no `default` row (unlike the
  // verbose and v2 catalogs); reconciliation keeps that shape.
  assert.deepEqual(entry.models.map((model) => model.id), [
    'opencode/big-pickle',
    'opencode-go/beam-contributor',
    'opencode-go/deepseek-v4.1-flash',
    'opencodego/glm-5.3',
    'opencode-go/session-only',
  ]);
  // A row only the session advertises is listed with the server's own name;
  // its context window and efforts are not invented.
  assert.equal(entry.models.at(-1).name, 'Session Only');
  assert.deepEqual(entry.models.at(-1).reasoningEfforts, []);
  assert.equal(entry.models.at(-1).contextWindow, null);
  assert.equal(acp.calls.length, 1, 'the session is asked once');
  assert.deepEqual(acp.calls[0].args, ['acp']);
  assert.equal(entry.models.some((model) => model.id === 'opencode/beam-free'), false);

  // The provider-namespace map is idempotent, and only an advertised sibling
  // replaces the discovered id.
  const accepted = new Set(['opencode-go/shared', 'opencode/both']);
  assert.equal(mapOpencodeSessionId('opencode/shared', accepted), 'opencode-go/shared');
  assert.equal(mapOpencodeSessionId('opencode-go/shared', accepted), 'opencode-go/shared');
  assert.equal(mapOpencodeSessionId('opencode/both', accepted), 'opencode/both');
  assert.equal(mapOpencodeSessionId('opencode/removed-free', accepted), 'opencode/removed-free');
  // The reverse direction matters when a catalog names the Go provider and the
  // session advertises the Zen spelling.
  const zenOnly = new Set(['opencode/only-here']);
  assert.equal(mapOpencodeSessionId('opencode-go/only-here', zenOnly), 'opencode/only-here');
  assert.equal(mapOpencodeSessionId('opencode/only-here', zenOnly), 'opencode/only-here');
  for (const id of ['opencode/shared', 'opencode-go/only-here', 'opencode/both', 'opencode/removed-free', '']) {
    assert.equal(
      mapOpencodeSessionId(mapOpencodeSessionId(id, accepted), accepted),
      mapOpencodeSessionId(id, accepted),
      id || 'empty id',
    );
  }
});

test('opencode command discovery keeps the nine server names, /help and /compact when published, and blank frames never erase them', async () => {
  // The live 1.19.6 server publishes these nine names and nothing else; /help
  // and /compact are absent server-side, not filtered here. A blank update is
  // "nothing changed", so it must not erase a catalogue already announced.
  const server = [
    'auto-visio-helper', 'customize-opencode', 'find-skills', 'frontend-design',
    'graphify-windows', 'init', 'oil-ui', 'playwright-cli', 'review',
  ];
  const script = scriptedSpawn({ opencode: () => ({ onWrite(line, emit) {
    const frame = JSON.parse(line);
    if (frame.method === 'initialize') {
      emit({ id: 1, result: { protocolVersion: 1 } });
      return;
    }
    if (frame.method !== 'session/new') return;
    const notify = (availableCommands) => emit({ method: 'session/update', params: {
      sessionId: 'opencode-session',
      update: { sessionUpdate: 'available_commands_update', availableCommands },
    } });
    notify(server.map((name) => ({ name })));
    notify([]);
    notify([{ name: 'help' }, { name: 'compact' }]);
    emit({ id: 2, result: { sessionId: 'opencode-session' } });
  } }) });
  const models = makeDiscovery({ spawnProcess: script.spawnProcess });

  assert.deepEqual(await models.readAcpCommands('opencode', { cwd: '/project' }),
    [...server, 'help', 'compact'].map((name) => `/${name}`));
  assert.deepEqual((await models.readAcpCommands('opencode', { cwd: '/project', forCompletion: true }))
    .map((command) => command.name), [...server, 'help', 'compact']);
});

test('opencode v1 parses multiline model records and retains only native variant metadata', async () => {
  const details = {
    name: 'Model with "quotes" and a } brace',
    headers: { Authorization: KEY }, options: { apiKey: KEY },
    variants: { max: { secret: KEY }, off: {}, low: {}, 'Vendor_Turbo': {}, 'invalid effort': {} },
    limit: { context: 200_000 },
  };
  const stdout = `vendor/model:free\r\n${JSON.stringify(details, null, 2)}\r\nvendor/model2\n{}\n`;
  const store = makeStore();
  const calls = [];
  const discovery = makeDiscovery({
    store,
    environmentFor: id => id === 'opencode' ? { OPENCODE_CONFIG: '/isolated/config.json' } : {},
    runCommand: async (command, args, options) => {
      calls.push({ command, args, options });
      assert.ok(fs.existsSync(options.cwd));
      assert.equal(options.env.OPENCODE_CONFIG, '/isolated/config.json');
      return { ok: true, stdout: args[0] === '--version' ? '1.19.6\n' : stdout, stderr: KEY };
    },
  });
  const entry = await discovery.discoverAgent('opencode');
  assert.equal(entry.ok, true);
  assert.deepEqual(calls.map(call => call.args), [['--version'], ['models', '--verbose']]);
  assert.equal(calls[0].options.cwd, calls[1].options.cwd);
  assert.equal(fs.existsSync(calls[0].options.cwd), false);
  assert.deepEqual(entry.models.map(model => model.id), ['default', 'vendor/model:free', 'vendor/model2']);
  assert.equal(entry.models[1].name, details.name);
  assert.equal(entry.models[1].contextWindow, 200_000);
  assert.deepEqual(entry.models[1].reasoningEfforts.map(effort => effort.id), ['off', 'low', 'max', 'Vendor_Turbo']);
  assert.equal(JSON.stringify(entry).includes(KEY), false);
  assert.equal(JSON.stringify(store.getSection('modelCatalog')).includes(KEY), false);
});

test('opencode v2 uses the private standalone API and preserves its variant order for large catalogs', async () => {
  const calls = [];
  const metadata = {
    providerID: 'vendor', id: 'detailed', name: 'Detailed model',
    variants: [{ id: 'low' }, { id: 'Vendor_Turbo', options: { apiKey: KEY } }, { id: 'max' }, { id: 'bad value' }],
    settings: { apiKey: KEY }, headers: { Authorization: KEY }, limit: { context: 123_456 },
  };
  const data = [
    ...Array.from({ length: 201 }, (_, index) => ({ providerID: 'vendor', id: `skeleton-${index}` })),
    metadata,
  ];
  const store = makeStore({
    section: { agents: { opencode: { ok: true, fetchedAt: START, models: [{ id: 'legacy/model', source: 'opencode' }] } } },
  });
  const discovery = makeDiscovery({
    store,
    runCommand: async (command, args, options) => {
      calls.push({ command, args, options });
      return { code: 0, stdout: args[0] === '--version' ? 'opencode v2.2.5' : JSON.stringify({ data }) };
    },
  });
  assert.equal(discovery.list().agents.opencode, undefined, 'legacy bare discovery must refresh even before its old cache expires');
  const entry = await discovery.discoverAgent('opencode');
  assert.deepEqual(calls.map(call => call.args), [
    ['--version'], ['--standalone', 'api', 'model.list', '--param', `directory=${calls[1].options.cwd}`],
  ]);
  assert.equal(calls[1].options.maxBuffer, 16 * 1024 * 1024);
  assert.equal(calls[0].options.cwd, calls[1].options.cwd);
  assert.equal(fs.existsSync(calls[0].options.cwd), false);
  assert.equal(entry.models.length, 203);
  assert.deepEqual(entry.models.slice(0, 2).map(model => model.id), ['default', 'vendor/detailed']);
  const model = entry.models[1];
  assert.equal(model.name, metadata.name);
  assert.equal(model.contextWindow, 123_456);
  assert.deepEqual(model.reasoningEfforts.map(effort => effort.id), ['low', 'Vendor_Turbo', 'max']);
  assert.equal(JSON.stringify(store.getSection('modelCatalog')).includes(KEY), false);
  assert.deepEqual(discovery.list().agents.opencode, entry);
  assert.deepEqual(await discovery.discoverAgent('opencode'), entry);
  assert.equal(calls.length, 2);
});

test('a timed out OpenCode metadata lookup does not start another catalog process', async () => {
  const calls = [];
  const discovery = makeDiscovery({
    runCommand: async (_command, args, options) => {
      calls.push({ args, options });
      return args[0] === '--version' ? { ok: true, stdout: 'v2.2.5' } : { ok: false, timedOut: true, stdout: KEY };
    },
  });
  const entry = await discovery.discoverAgent('opencode');
  assert.equal(entry.ok, false);
  assert.equal(entry.error, 'OpenCode model discovery timed out');
  assert.equal(JSON.stringify(entry).includes(KEY), false);
  assert.deepEqual(calls.map(call => call.args[0]), ['--version', '--standalone']);
  assert.equal(fs.existsSync(calls[1].options.cwd), false);
});

test('opencode failures are short, avoid stderr and respect the cache/force rules', async () => {
  const clock = fakeClock(START);
  let calls = 0;
  const models = makeDiscovery({
    clock,
    store: makeStore(),
    fetchImpl: null,
    runCommand: async () => {
      calls += 1;
      return { ok: false, code: 3, stdout: '', stderr: 'stack trace with secrets' };
    },
  });

  const entry = await models.discoverAgent('opencode');
  assert.equal(entry.ok, false);
  assert.equal(entry.error, 'opencode models exited with code 3');
  assert.equal(JSON.stringify(entry).includes('stack trace'), false);
  clock.advance(30_000);
  await models.discoverAgent('opencode');
  assert.equal(calls, 3);
  await models.discoverAgent('opencode', { force: true });
  assert.equal(calls, 6);
});

test('claude: the initialize control response supplies the live catalog', async () => {
  const script = scriptedSpawn(CLAUDE_PLAN);
  const models = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: script.spawnProcess });
  const entry = await models.discoverAgent('claude');

  assert.equal(entry.ok, true);
  assert.equal(entry.error, null);
  // The default row always comes first, exactly like PandaCode's default_choice.
  assert.deepEqual(entry.models.map((model) => model.id), ['default', 'opus', 'sonnet', 'haiku']);
  assert.deepEqual(entry.models[0], {
    id: 'default',
    name: 'Default',
    description: 'Use the model configured in the CLI',
    source: 'claude',
    reasoningEfforts: [],
    defaultReasoningEffort: null,
    contextWindow: null,
  });
  const opus = entry.models.find((model) => model.id === 'opus');
  // A reseller displayName is replaced by the resolved wire id, never invented.
  assert.equal(opus.name, 'Claude Opus 5');
  assert.equal(opus.contextWindow, 200_000);
  // 'ultra' is not an effort our adapters can pass: it is dropped, not faked.
  assert.deepEqual(opus.reasoningEfforts.map((effort) => effort.id), ['low', 'high']);
  assert.equal(entry.models.find((model) => model.id === 'sonnet').name, 'Claude Sonnet 5');
  // supportsEffort:false keeps the model but advertises no effort levels.
  assert.deepEqual(entry.models.find((model) => model.id === 'haiku').reasoningEfforts, []);
  // Control characters never reach a model id.
  assert.equal(entry.models.some((model) => model.id.includes('\n')), false);

  assert.equal(script.calls.length, 1);
  assert.equal(script.calls[0].command, 'claude');
  assert.deepEqual(script.calls[0].args, [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--permission-prompt-tool', 'stdio', '--no-session-persistence', '--strict-mcp-config',
    '--mcp-config', '{"mcpServers":{}}', '--settings', '{"disableAllHooks":true}',
  ]);
});

test('cold Claude command discovery waits for its initialize reply and declines tool requests', async () => {
  let initializeId;
  const script = scriptedSpawn({ 'named-claude': () => ({ onWrite(line, emit) {
    const frame = JSON.parse(line);
    if (frame.type === 'control_request') {
      initializeId = frame.request_id;
      emit({ type: 'control_response', response: { subtype: 'success', request_id: 'foreign', response: { commands: ['wrong'] } } });
      emit({ type: 'control_request', request_id: 'permission', request: { subtype: 'can_use_tool' } });
    } else {
      assert.equal(frame.response.request_id, 'permission');
      assert.equal(frame.response.subtype, 'error');
      emit({ type: 'control_response', response: { subtype: 'success', request_id: initializeId,
        response: { commands: [
          { name: 'project:brief', aliases: ['brief'], description: 'Write a brief. (project)' },
          { name: 'hidden', userInvocable: false }, { name: 'tty', aliases: ['also-tty'] }, { name: 'focus' },
          { name: 'usage', aliases: ['cost', 'tty-cost'] }, { name: 'doctor', aliases: ['checkup'] },
          { name: 'bad?name' },
        ], terminal_slash_commands: ['tty', '/tty-cost', 'hidden', 'bad?name'] } } });
    }
  } }) });
  const models = makeDiscovery({ spawnProcess(command, args, opts) {
    assert.equal(command, 'named-claude');
    assert.equal(opts.cwd, '/project');
    assert.deepEqual(opts.envRemove, ['CLAUDECODE']);
    assert.ok(args.includes('--no-session-persistence'));
    assert.deepEqual(args.slice(-2), ['--settings', '{"disableAllHooks":true}']);
    return script.spawnProcess(command, args, opts);
  } });
  const request = { cwd: '/project', connection: { executable: 'named-claude' } };
  assert.deepEqual(await models.readClaudeCommands(request), ['/project:brief', '/brief', '/focus', '/usage', '/cost']);
  const prompts = [
    { name: 'project:brief', description: 'Write a brief. (project)', skill: true, maintenance: false },
    { name: 'brief', description: 'Write a brief. (project)', skill: true, maintenance: false },
    { name: 'usage', description: '', skill: false, maintenance: true },
    { name: 'cost', description: '', skill: false, maintenance: true },
  ];
  assert.deepEqual(await models.readClaudeCommands({ ...request, forCompletion: true }), prompts);
  const detailed = await models.readClaudeCommands({ ...request, forCompletion: true, includeTerminal: true });
  assert.deepEqual(detailed.filter(row => !row.terminalOnly), prompts);
  assert.deepEqual(detailed.filter(row => row.terminalOnly), [
    { name: 'tty', description: '', terminalOnly: true },
    { name: 'also-tty', description: '', terminalOnly: true },
    { name: 'tty-cost', description: '', terminalOnly: true },
    { name: 'doctor', description: '', terminalOnly: true },
    { name: 'checkup', description: '', terminalOnly: true },
  ]);
});

test('Claude completion discovery retains terminal tags on metadata refresh until explicitly cleared', async () => {
  for (const clear of [false, true]) {
    let queried = false;
    const commands = [{ name: 'interactive-local', aliases: ['local-alias'] }];
    const script = scriptedSpawn({ claude: () => ({ onWrite(line, emit) {
      const frame = JSON.parse(line);
      const answer = response => emit({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response } });
      if (frame.request.subtype === 'initialize') {
        answer({ commands, terminal_slash_commands: ['interactive-local'] });
      } else if (!queried) {
        queried = true;
        emit({ type: 'system', subtype: 'commands_changed', commands, ...(clear ? { terminal_slash_commands: [] } : {}) });
      } else {
        answer({ mcpServers: [] });
      }
    } }) });
    const models = makeDiscovery({ spawnProcess: script.spawnProcess });
    const rows = await models.readClaudeCommands({ cwd: '/project', connection: { args: ['--mcp-config', 'example.json'] },
      forCompletion: true, includeMcp: true, includeTerminal: true });
    assert.deepEqual(rows.map(row => row.name), ['interactive-local', 'local-alias']);
    assert.ok(rows.every(row => clear ? !row.terminalOnly : row.terminalOnly === true));
  }
});

test('Claude waits for all configured MCP prompts, resolves native spelling and drops ambiguous commands', async () => {
  const writes = [];
  let queries = 0;
  const script = scriptedSpawn({ 'named-claude': () => ({ onWrite(line, emit) {
    const frame = JSON.parse(line);
    writes.push(frame);
    const answer = response => emit({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response } });
    if (frame.request.subtype === 'initialize') answer({ commands: [{ name: 'review' }] });
    if (frame.request.subtype !== 'mcp_status') return;
    queries += 1;
    if (queries < 3) {
      answer({ mcpServers: [{ status: 'connected' }, { status: 'pending' }] });
      const first = [{ name: 'review' }, { name: 'test.catalog:brief.item (MCP)', description: 'Server brief' }];
      const commands = queries === 1 ? first : [...first, { name: 'notes:recent (MCP)' },
        { name: 'collision.one:topic (MCP)' }, { name: 'collision_one:topic (MCP)' }];
      emit({ type: 'system', subtype: 'commands_changed', commands });
    } else answer({ mcpServers: [{ status: 'connected' }, { status: 'connected' }] });
  } }) });
  const models = makeDiscovery({ spawnProcess: script.spawnProcess });
  const connection = { executable: 'named-claude', args: ['--mcp-config', 'mcp.json'] };
  const rows = await models.readClaudeCommands({ cwd: '/project', connection, forCompletion: true, includeMcp: true });
  assert.deepEqual(rows.filter(row => row.mcpPrompt), [
    { name: 'mcp__test_catalog__brief.item', description: 'Server brief', skill: false, mcpPrompt: true },
    { name: 'mcp__notes__recent', description: '', skill: false, mcpPrompt: true },
  ]);
  assert.equal(queries, 3);
  assert.ok(writes.every(frame => frame.type === 'control_request'));
  assert.ok(script.calls[0].args.includes('--strict-mcp-config'));
});

for (const family of ['glm', 'mimo']) {
  test(`${family} command discovery uses its provider settings without credential-bearing environment or hooks`, async () => {
    const cluster = 'https://token-plan-sgp.xiaomimimo.com/anthropic';
    const store = makeStore({ providers: [{ id: 'mimo', baseUrl: cluster }] });
    const script = scriptedSpawn({ claude: () => ({ onWrite(line, emit) {
      const request = JSON.parse(line);
      emit({ type: 'control_response', response: { request_id: request.request_id, subtype: 'success', response: { commands: ['review'] } } });
    } }) });
    const models = makeDiscovery({ store, spawnProcess(command, args, options) {
      assert.equal(args[args.indexOf('--setting-sources') + 1], '');
      const settings = JSON.parse(args.at(-1));
      assert.equal(settings.disableAllHooks, true);
      assert.ok(family === 'mimo' ? settings.env.ANTHROPIC_BASE_URL === cluster : settings.env.ANTHROPIC_BASE_URL.includes('z.ai'));
      for (const key of ['CLAUDECODE', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ZAI_API_KEY', 'MIMO_API_KEY',
        'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) assert.ok(options.envRemove.includes(key));
      return script.spawnProcess(command, args, options);
    } });
    assert.deepEqual(await models.readClaudeCommands({ cwd: '/project' }, family), ['/review']);
  });
}

test('claude: the exact initialize request is written to stdin', async () => {
  const writes = [];
  const plan = {
    claude: () => ({
      onWrite(line) { writes.push(line); },
      onStart: (emit, child) => setImmediate(() => child.kill()),
    }),
  };
  const script = scriptedSpawn(plan);
  const models = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: script.spawnProcess });
  const entry = await models.discoverAgent('claude');
  assert.equal(entry.ok, false);
  assert.equal(entry.error, 'Claude model discovery exited before returning a catalog');
  assert.equal(writes.length, 1);
  assert.deepEqual(JSON.parse(writes[0]), {
    type: 'control_request',
    request_id: 'agent-hub-models',
    request: { subtype: 'initialize', hooks: null },
  });
});

test('claude: failures are short, secret-free and cached', async () => {
  const plan = {
    claude: () => ({ onWrite: (line, emit) => { if (line.includes('control_request')) emit({ type: 'control_response', response: { subtype: 'error', request_id: 'agent-hub-models' } }); } }),
  };
  const clock = fakeClock(START);
  let spawns = 0;
  const base = scriptedSpawn(plan);
  const models = makeDiscovery({
    clock,
    store: makeStore(),
    fetchImpl: null,
    spawnProcess: async (command, args) => { spawns += 1; return base.spawnProcess(command, args); },
  });
  const entry = await models.discoverAgent('claude');
  assert.equal(entry.ok, false);
  assert.equal(entry.models.length, 0);
  assert.equal(entry.error, 'Claude could not load its model catalog');
  assert.equal(JSON.stringify(entry).includes('control_response'), false);
  clock.advance(30_000);
  await models.discoverAgent('claude');
  assert.equal(spawns, 1);
  clock.advance(60_000);
  await models.discoverAgent('claude');
  assert.equal(spawns, 2);
});

test('claude: a missing models array and an oversized frame are refused', async () => {
  const noModels = scriptedSpawn({
    claude: () => ({ onWrite: (line, emit) => { if (line.includes('control_request')) emit(claudeFrame(undefined)); } }),
  });
  const first = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: noModels.spawnProcess });
  const entry = await first.discoverAgent('claude');
  assert.equal(entry.ok, false);
  assert.equal(entry.error, 'Claude did not return a model catalog');

  const huge = scriptedSpawn({
    claude: () => ({ onWrite: (line, emit) => { if (line.includes('control_request')) emit('x'.repeat(300 * 1024)); } }),
  });
  const second = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: huge.spawnProcess });
  const oversized = await second.discoverAgent('claude');
  assert.equal(oversized.ok, false);
  assert.equal(oversized.error, 'Claude model discovery returned an oversized frame');
});

test('Codex skill inventory resolves enabled native paths, reserved names and duplicate scopes deterministically', () => {
  const file = (part) => path.resolve('fixture', part, 'SKILL.md');
  const skill = (name, part, metadata = {}) => ({ name, path: file(part), enabled: true, description: 'Description', ...metadata });
  const values = [
    skill('compact', 'reserved'), skill('audit', 'a', { scope: 'repo' }), skill('audit', 'b', { pluginId: 'tools@org' }),
    skill('audit', 'b', { description: 'ZZ', scope: 'user' }), skill('dup', 'c'), skill('dup', 'd'),
    skill('off', 'off', { enabled: false }), skill('not enabled', 'bad'), skill('bad', 'bad', { path: 'relative' }),
    skill('bad', 'bad', { path: file('bad') + path.sep + '..' + path.sep + 'SKILL.md' }),
  ];
  const inventory = skills => ({ data: [{ skills }] });
  const rows = codexSkills(inventory(values));
  assert.deepEqual(rows, codexSkills(inventory(values.toReversed())));
  assert.equal(rows.length, 5);
  assert.deepEqual(rows.slice(0, 3), [
    { command: '/audit:repo', name: 'audit', path: file('a') },
    { command: '/audit:tools', name: 'audit', path: file('b') },
    { command: '/skills:compact', name: 'compact', path: file('reserved') },
  ]);
  for (const row of rows.slice(3)) assert.match(row.command, /^\/dup:[a-f0-9]{16}$/);
  assert.equal(new Set(rows.map(row => row.command)).size, rows.length);
  assert.deepEqual(codexSkills(inventory([])), []);
  assert.equal(codexSkills({}), null);
});

test('Codex skill discovery refreshes one project in the active connection without opening a thread', async () => {
  const cwd = path.resolve('project');
  const file = path.join(cwd, '.agents', 'skills', 'demo', 'SKILL.md');
  const executable = 'named-codex';
  const methods = [];
  const script = scriptedSpawn({ [executable]: () => ({ onWrite(line, emit) {
    const frame = JSON.parse(line);
    methods.push(frame.method);
    if (frame.id === 1) emit({ id: 1, result: {} });
    if (frame.id === 2) {
      assert.deepEqual(frame.params, { cwds: [cwd], forceReload: true });
      emit({ id: 2, result: { data: [{ cwd, skills: [{ name: 'demo', path: file, description: 'A project skill', enabled: true }] }] } });
    }
  } }) });
  const models = makeDiscovery({ spawnProcess(command, args, options) {
    assert.equal(command, executable);
    assert.deepEqual(args, ['--config', 'demo=true', 'app-server']);
    assert.equal(options.cwd, cwd);
    assert.equal(options.env.CODEX_HOME, '/named');
    return script.spawnProcess(command, args, options);
  } });
  assert.deepEqual(await models.readCodexSkills({ cwd, connection: { executable, args: ['--config', 'demo=true'], env: { CODEX_HOME: '/named' } } }),
    [{ command: '/demo', name: 'demo', path: file }]);
  assert.deepEqual(methods, ['initialize', 'initialized', 'skills/list']);
});

test('codex: app-server initialize → model/list supplies the live catalog', async () => {
  const script = scriptedSpawn(CODEX_PLAN);
  const models = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: script.spawnProcess });
  const entry = await models.discoverAgent('codex');

  assert.equal(entry.ok, true);
  // Hidden rows are skipped and the default row is always first.
  assert.deepEqual(entry.models.map((model) => model.id), ['default', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-5.2-codex']);
  const sol = entry.models.find((model) => model.id === 'gpt-6.2-sol');
  assert.equal(sol.name, 'GPT-6.2-Sol');
  assert.equal(sol.description, 'Fast, go-to model');
  // 'ultra' is dropped; the rest keep their order and descriptions.
  assert.deepEqual(sol.reasoningEfforts.map((effort) => effort.id), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(sol.reasoningEfforts[0].description, 'Fast');
  assert.equal(sol.defaultReasoningEffort, 'low');
  // An unknown default effort is not echoed back.
  assert.equal(entry.models.find((model) => model.id === 'gpt-6.2-astra').defaultReasoningEffort, null);
  assert.equal(entry.models.some((model) => model.id === 'secret-hidden'), false);

  assert.equal(script.calls.length, 1);
  assert.equal(script.calls[0].command, 'codex');
  assert.deepEqual(script.calls[0].args, ['app-server']);
});

test('codex: task preferences check the actual default or named model across catalog pages', async () => {
  const executable = 'named-codex';
  const queries = [];
  const script = scriptedSpawn({
    [executable]: () => ({
      onWrite(line, emit) {
        const frame = JSON.parse(line);
        if (frame.method === 'initialize') emit({ id: 1, result: {} });
        if (frame.method !== 'model/list') return;
        queries.push(frame.params);
        emit({ id: 2, result: frame.params.cursor
          ? { data: [{ id: 'preferred', model: 'actual', isDefault: true, hidden: true, serviceTiers: [{ id: 'priority', name: 'Fast' }] }] }
          : { data: [{ model: 'standard' }, { id: 'missing-identifier' }], nextCursor: 'next' } });
      },
    }),
  });
  const store = makeStore();
  const models = makeDiscovery({ store, fetchImpl: null, spawnProcess: script.spawnProcess });
  const options = { cwd: '/project', connection: { executable, env: { CODEX_HOME: '/profiles/named' }, args: ['-p', 'named'] } };
  assert.deepEqual(await models.checkCodexPreference('fast', 'default', options), { ok: true });
  assert.deepEqual(queries.slice(), [{ limit: 100, includeHidden: true }, { limit: 100, includeHidden: true, cursor: 'next' }]);
  assert.deepEqual(await models.checkCodexPreference('fast', 'preferred', options), { ok: true });
  assert.match((await models.checkCodexPreference('fast', 'standard', options)).error, /Fast mode is not available/);
  assert.deepEqual(await models.checkCodexPreference('plan', 'default', options), { ok: true, model: 'actual' });
  assert.deepEqual(await models.checkCodexPreference('plan', 'preferred', options), { ok: true, model: 'actual' });
  assert.deepEqual(await models.checkCodexPreference('plan', 'standard', options), { ok: true, model: 'standard' });
  assert.match((await models.checkCodexPreference('plan', 'missing', options)).error, /model was not found/);
  assert.match((await models.checkCodexPreference('plan', 'missing-identifier', options)).error, /did not return the model identifier/);
  assert.match((await models.checkCodexPreference('plan', 'bad\nmodel', options)).error, /Invalid Codex model/);
  assert.equal(script.calls[0].command, executable);
  assert.deepEqual(script.calls[0].args, ['-p', 'named', 'app-server']);
  assert.equal(script.calls[0].options.cwd, '/project');
  assert.equal(script.calls[0].options.env.CODEX_HOME, '/profiles/named');
  assert.equal(store.writes(), 0);
});

test('codex: the JSON-RPC handshake order and payloads are exact', async () => {
  const writes = [];
  const plan = {
    codex: () => ({
      onWrite(line) { writes.push(JSON.parse(line)); },
      onStart: (emit, child) => setImmediate(() => child.kill()),
    }),
  };
  const script = scriptedSpawn(plan);
  const models = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: script.spawnProcess });
  const entry = await models.discoverAgent('codex');
  assert.equal(entry.ok, false);
  assert.equal(entry.error, 'Codex model discovery exited before returning a catalog');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].id, 1);
  assert.equal(writes[0].method, 'initialize');
  assert.equal(writes[0].params.clientInfo.name, 'dsh-agent-deck');
});

test('codex global preferences project only supported settings and follow bounded feature pages', async () => {
  const requests = [];
  const script = scriptedSpawn({ 'named-codex': () => ({
    onWrite(line, emit) {
      const frame = JSON.parse(line);
      requests.push(frame);
      if (frame.method === 'initialize') emit({ id: frame.id, result: {} });
      if (frame.method === 'config/read') emit({ id: frame.id, result: {
        config: { personality: 'friendly', credential: 'SECRET_CONFIG' },
      } });
      if (frame.method === 'experimentalFeature/list') emit({ id: frame.id, result: {
        data: frame.params.cursor ? [
          { name: 'second', stage: 'stable', enabled: false },
          { name: 'first', stage: 'stable', enabled: false },
        ] : [
          { name: 'first', displayName: 'First', description: 'Public description', stage: 'beta', enabled: true },
          { name: 'preview', stage: 'underDevelopment', enabled: true },
          { name: 'nested.hide', stage: 'stable', enabled: true },
          { name: 'invalid_value', stage: 'stable', enabled: 'true' },
        ],
        nextCursor: 'repeat-me',
      } });
    },
  }) });
  const models = makeDiscovery({ spawnProcess: script.spawnProcess });
  const cwd = '/project';
  const connection = { executable: 'named-codex', args: ['--profile', 'preferences'], env: { CODEX_HOME: '/profiles/named' } };
  const result = await models.readCodexGlobalPreferences({ cwd, connection });
  assert.equal(result.ok, true);
  assert.deepEqual(result.fields.map(({ id, value, type }) => [id, value, type]), [
    ['personality', 'friendly', 'select'], ['feature:first', true, 'toggle'], ['feature:second', false, 'toggle'],
  ]);
  assert.deepEqual(result.notes, []);
  assert.ok(!JSON.stringify(result).includes('SECRET_CONFIG'));
  assert.deepEqual(requests.filter(frame => frame.method === 'config/read').map(({ params }) => params), [{ cwd, includeLayers: false }]);
  assert.deepEqual(requests.filter(frame => frame.method === 'experimentalFeature/list').map(({ params }) => params), [
    { limit: 50, cursor: null }, { limit: 50, cursor: 'repeat-me' },
  ]);
  assert.deepEqual(script.calls.map(({ args, options }) => [args, options.env.CODEX_HOME]), [
    [['--profile', 'preferences', 'app-server'], '/profiles/named'],
    [['--profile', 'preferences', 'app-server'], '/profiles/named'],
  ]);
});

test('codex global feature writes validate the current native catalog and use a single process', async () => {
  const requests = [];
  let stage = 'stable';
  let onInventory = () => {};
  const script = scriptedSpawn({ codex: () => ({
    onWrite(line, emit) {
      const frame = JSON.parse(line);
      requests.push(frame);
      if (frame.method === 'initialize') emit({ id: 1, result: {} });
      if (frame.method === 'experimentalFeature/list') {
        onInventory();
        emit({ id: frame.id, result: { data: [{ name: 'example', stage, enabled: false }], nextCursor: null } });
      }
      if (frame.method === 'config/value/write') emit({ id: frame.id, result: { status: 'okOverridden', config: 'SECRET_REPLY' } });
    },
  }) });
  const models = makeDiscovery({ spawnProcess: script.spawnProcess });
  const opts = { cwd: '/project' };
  assert.deepEqual(await models.writeCodexGlobalPreference('feature:example', true, opts), { ok: true, status: 'okOverridden' });
  assert.deepEqual(requests.map(({ method }) => method), [
    'initialize', 'initialized', 'experimentalFeature/list', 'config/value/write',
  ]);
  assert.deepEqual(requests.at(-1).params, { keyPath: 'features.example', value: true, mergeStrategy: 'replace' });
  assert.equal(script.calls.length, 1);
  assert.deepEqual(await models.writeCodexGlobalPreference('personality', 'pragmatic', opts), { ok: true, status: 'okOverridden' });
  assert.deepEqual(requests.at(-1).params, { keyPath: 'personality', value: 'pragmatic', mergeStrategy: 'replace' });
  assert.equal((await models.writeCodexGlobalPreference('feature:unsafe.path', true, opts)).ok, false);
  assert.equal((await models.writeCodexGlobalPreference('personality', false, opts)).ok, false);
  assert.equal(script.calls.length, 2);

  stage = 'removed';
  assert.equal((await models.writeCodexGlobalPreference('feature:example', true, opts)).ok, false);
  stage = 'stable';
  const stale = Object.assign(new Error('Configuration changed'), { code: 'AGENT_HUB_CONFLICT' });
  await assert.rejects(models.writeCodexGlobalPreference('feature:example', true, {
    ...opts, assertCurrent() { throw stale; },
  }), stale);
  const controller = new AbortController();
  onInventory = () => controller.abort();
  assert.equal((await models.writeCodexGlobalPreference('feature:example', true, { ...opts, signal: controller.signal })).ok, false);
  assert.equal(requests.filter(({ method }) => method === 'config/value/write').length, 2);
});

test('codex: saved goal refresh sends only a read and validates the native thread', async () => {
  const goal = { threadId: 'thread', objective: 'Check the implementation', status: 'active', tokensUsed: 4, timeUsedSeconds: 1, createdAt: 1, updatedAt: 2, tokenBudget: 10 };
  const requests = [];
  const script = scriptedSpawn({
    'named-codex': () => ({
      onWrite(line, emit) {
        const frame = JSON.parse(line);
        requests.push(frame);
        if (frame.method === 'initialize') emit({ id: 1, result: {} });
        if (frame.method === 'thread/goal/get') emit({ id: 2, result: { goal } });
      },
    }),
  });
  const models = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: script.spawnProcess });
  const options = { cwd: '/project', connection: { executable: 'named-codex', env: { CODEX_HOME: '/profiles/named' } } };
  assert.deepEqual(await models.readSavedCodexGoal('thread', options), { ok: true, goal });
  assert.deepEqual(requests.map((frame) => frame.method), ['initialize', 'initialized', 'thread/goal/get']);
  assert.deepEqual(requests[2].params, { threadId: 'thread' });
  assert.deepEqual(script.calls[0].args, ['app-server', '--enable', 'goals']);
  assert.equal(script.calls[0].options.env.CODEX_HOME, '/profiles/named');
  const wrong = await models.readSavedCodexGoal('different-thread', options);
  assert.deepEqual(wrong, { ok: false, error: 'Codex returned an invalid goal snapshot.' });
});

const forkParentId = '01aa0000-0000-7000-9000-0123456789ab';
const forkChildId = '01aa0001-0000-7000-9000-0123456789ab';

test('codex: a saved fork selects the named profile and defers the inherited goal', async () => {
  const requests = [];
  const goal = { threadId: forkChildId, objective: 'Complete the check', status: 'paused', tokensUsed: 4,
    timeUsedSeconds: 1, createdAt: 1, updatedAt: 2, tokenBudget: 25 };
  let exits = 0;
  const script = scriptedSpawn({ 'named-codex': () => ({
    onStart(_emit, child) { child.on('exit', () => { exits += 1; }); },
    onWrite(line, emit) {
      const frame = JSON.parse(line);
      requests.push(frame);
      if (frame.method === 'initialize') {
        emit({ id: 2, result: { thread: { id: forkParentId } } });
        emit({ id: 1, result: {} });
        emit({ id: 1, result: {} });
      }
      if (frame.method === 'thread/fork') emit({ id: frame.id, result: {
        thread: { id: forkChildId }, model: 'gpt-6.2-sol', reasoningEffort: 'high',
      } });
      if (frame.method === 'thread/goal/get') emit({ id: frame.id, result: { goal } });
      if (frame.method === 'thread/archive') emit({ id: frame.id, result: {} });
    },
  }) });
  const models = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: script.spawnProcess });
  const cwd = path.resolve('project');
  const options = { cwd, connection: { executable: 'named-codex', args: ['-c', 'model="gpt-6.2-sol"'], env: { CODEX_HOME: 'profile' } } };
  assert.deepEqual(await models.forkSavedCodexThread(forkParentId, options), {
    ok: true, threadId: forkChildId, model: 'gpt-6.2-sol', reasoningEffort: 'high', goal,
  });
  assert.deepEqual(requests.map(frame => frame.method), ['initialize', 'initialized', 'thread/fork', 'thread/goal/get']);
  assert.deepEqual(requests[0].params.capabilities, { experimentalApi: true, requestAttestation: false });
  assert.deepEqual(requests[2].params, { threadId: forkParentId, cwd, excludeTurns: true, deferGoalContinuation: true });
  assert.deepEqual(requests[3].params, { threadId: forkChildId });
  assert.deepEqual(script.calls[0].args, ['-c', 'model="gpt-6.2-sol"', 'app-server', '--enable', 'goals']);
  assert.deepEqual(script.calls[0].options, { cwd, env: { CODEX_HOME: 'profile' } });
  assert.deepEqual(await models.archiveForkedCodexThread(forkChildId, options), { ok: true });
  assert.deepEqual(requests.slice(4).map(frame => frame.method), ['initialize', 'initialized', 'thread/archive']);
  assert.deepEqual(requests.at(-1).params, { threadId: forkChildId });
  assert.equal(exits, 2);
});

test('codex: saved fork rejects the parent or an invalid ID and keeps valid forks after goal errors', async () => {
  let childId = forkParentId.toUpperCase();
  let goalReplies = 0;
  const script = scriptedSpawn({ codex: () => ({ onWrite(line, emit) {
    const frame = JSON.parse(line);
    if (frame.method === 'initialize') emit({ id: frame.id, result: {} });
    if (frame.method === 'thread/fork') emit({ id: frame.id, result: { thread: { id: childId }, model: '\u0000secret' } });
    if (frame.method === 'thread/goal/get') {
      goalReplies += 1;
      emit({ id: frame.id, error: { message: 'synthetic credentials must remain private' } });
    }
  } }) });
  const models = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: script.spawnProcess });
  const options = { cwd: path.resolve('project') };
  assert.deepEqual(await models.forkSavedCodexThread('invalid', options), { ok: false, error: 'Invalid Codex thread identifier.' });
  assert.equal(script.calls.length, 0);
  assert.deepEqual(await models.forkSavedCodexThread(forkParentId, options), { ok: false, error: 'Codex returned an invalid forked thread identifier.' });
  assert.equal(goalReplies, 0);
  childId = forkChildId;
  assert.deepEqual(await models.forkSavedCodexThread(forkParentId, options), { ok: true, threadId: forkChildId });
  assert.equal(goalReplies, 1);
});

test('codex: saved fork cancels before mutation and retains its native ID after mutation', async () => {
  const controller = new AbortController();
  const after = new AbortController();
  const writes = [];
  let first = true;
  const script = scriptedSpawn({ codex: () => ({ onWrite(line, emit) {
    const frame = JSON.parse(line);
    writes.push(frame.method);
    if (frame.method === 'initialize') {
      if (first) controller.abort();
      emit({ id: frame.id, result: {} });
    }
    if (frame.method === 'thread/fork') {
      after.abort();
      emit({ id: frame.id, result: { thread: { id: forkChildId } } });
    }
    if (frame.method === 'thread/goal/get') emit('invalid json after finishing the fork');
  } }) });
  const models = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: script.spawnProcess });
  const cwd = path.resolve('project');
  assert.deepEqual(await models.forkSavedCodexThread(forkParentId, { cwd, signal: controller.signal }), {
    ok: false, error: 'Codex thread fork was cancelled',
  });
  assert.deepEqual(writes, ['initialize']);
  first = false;
  assert.deepEqual(await models.forkSavedCodexThread(forkParentId, { cwd, signal: after.signal }), { ok: true, threadId: forkChildId });
  assert.deepEqual(writes.slice(1), ['initialize', 'initialized', 'thread/fork', 'thread/goal/get']);
});

test('codex: saved thread metadata uses native rename, archive and restore on the selected profile without a turn', async () => {
  const methods = [];
  const requests = [];
  const script = scriptedSpawn({ 'named-codex': () => ({ onWrite(line, emit) {
    const frame = JSON.parse(line);
    methods.push(frame.method);
    if (frame.method === 'initialize') emit({ id: frame.id, result: {} });
    if (frame.method === 'thread/name/set' || frame.method === 'thread/archive' || frame.method === 'thread/unarchive') {
      requests.push([frame.method, frame.params]);
      const result = frame.method === 'thread/unarchive' ? { thread: { id: forkParentId.toUpperCase() } } : {};
      emit({ id: frame.id, result });
    }
  } }) });
  const models = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: script.spawnProcess });
  const cwd = path.resolve('project');
  const env = { CODEX_HOME: 'isolated' };
  const options = { cwd, connection: { executable: 'named-codex', args: ['-c', 'model="gpt-6.2-sol"'], env } };
  assert.deepEqual(await models.renameSavedCodexThread(forkParentId, '  我的 Codex 会话  ', options), { ok: true });
  assert.deepEqual(await models.setSavedCodexArchive(forkParentId, true, options), { ok: true });
  assert.deepEqual(await models.setSavedCodexArchive(forkParentId, false, options), { ok: true });
  assert.deepEqual(requests, [
    ['thread/name/set', { threadId: forkParentId, name: '我的 Codex 会话' }],
    ['thread/archive', { threadId: forkParentId }],
    ['thread/unarchive', { threadId: forkParentId }],
  ]);
  assert.deepEqual(methods, requests.flatMap(([method]) => ['initialize', 'initialized', method]));
  assert.deepEqual(script.calls, requests.map(() => ({ command: 'named-codex', args: ['-c', 'model="gpt-6.2-sol"', 'app-server'], options: { cwd, env } })));
});

test('codex: saved thread metadata validates before launch and bounds errors from the native process', async () => {
  const privateMarker = 'SYNTHETIC_PRIVATE_MARKER';
  const titleError = { ok: false, error: 'Choose a Codex thread title of 1–256 UTF-8 bytes.' };
  const script = scriptedSpawn({ codex: () => ({ onWrite(line, emit) {
    const frame = JSON.parse(line);
    if (frame.method === 'initialize') emit({ id: frame.id, result: {} });
    if (frame.method === 'thread/name/set') emit({ id: frame.id, error: { message: privateMarker } });
    if (frame.method === 'thread/unarchive') emit({ id: frame.id, result: { thread: { id: forkChildId } } });
  } }) });
  const models = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: script.spawnProcess });
  const options = { cwd: path.resolve('project') };
  for (const title of [null, '', ' ', 'control\n', '题'.repeat(86)]) {
    assert.deepEqual(await models.renameSavedCodexThread(forkParentId, title, options), titleError);
  }
  assert.deepEqual(await models.renameSavedCodexThread('invalid', 'Title', options), { ok: false, error: 'Invalid Codex thread identifier.' });
  assert.deepEqual(await models.setSavedCodexArchive(forkParentId, 'archive', options), { ok: false, error: 'Choose whether to archive or restore the Codex thread.' });
  assert.deepEqual(await models.setSavedCodexArchive(forkParentId, true, { cwd: 'relative' }), { ok: false, error: 'Invalid Codex project directory.' });
  const signal = AbortSignal.abort();
  assert.deepEqual(await models.renameSavedCodexThread(forkParentId, 'Title', { ...options, signal }), { ok: false, error: 'Codex thread rename was cancelled' });
  assert.equal(script.calls.length, 0);
  assert.deepEqual(await models.renameSavedCodexThread(forkParentId, 'Valid title', options), { ok: false, error: 'Codex thread rename was rejected' });
  assert.deepEqual(await models.setSavedCodexArchive(forkParentId, false, options), { ok: false, error: 'Codex returned an invalid restored thread identifier.' });
});

test('codex: replaying a native archive transition succeeds only with the same thread in the intended store', async () => {
  const methods = [];
  const codexHome = path.resolve('selected-profile');
  const archivedPath = path.join(codexHome, 'archived_sessions', `rollout-${forkParentId}.jsonl`);
  const activePath = path.join(codexHome, 'sessions', '2026', '11', '27', `rollout-${forkParentId}.jsonl`);
  let readThread = { id: forkParentId, path: archivedPath };
  let transientFailure = false;
  const script = scriptedSpawn({ codex: () => ({ onWrite(line, emit) {
    const frame = JSON.parse(line);
    methods.push(frame.method);
    if (frame.method === 'initialize') emit({ id: frame.id, result: { codexHome } });
    if (frame.method === 'thread/archive' || frame.method === 'thread/unarchive') {
      const kind = frame.method === 'thread/archive' ? 'rollout' : 'archived rollout';
      emit({ id: frame.id, error: { code: -32600, message: transientFailure ? 'try again' : `no ${kind} found for thread id ${forkParentId}` } });
    }
    if (frame.method === 'thread/read') {
      assert.deepEqual(frame.params, { threadId: forkParentId, includeTurns: false });
      emit(readThread ? { id: frame.id, result: { thread: readThread } } : { id: frame.id, error: { code: -32600, message: 'thread not loaded' } });
    }
  } }) });
  const models = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: script.spawnProcess });
  const opts = { cwd: path.resolve('project') };
  const archiveError = { ok: false, error: 'Codex thread archive was rejected' };
  assert.deepEqual(await models.setSavedCodexArchive(forkParentId, true, opts), { ok: true });
  assert.deepEqual(methods.splice(0), ['initialize', 'initialized', 'thread/archive', 'thread/read']);
  readThread = { ...readThread, path: activePath };
  assert.deepEqual(await models.setSavedCodexArchive(forkParentId, false, opts), { ok: true });
  assert.deepEqual(methods.splice(0), ['initialize', 'initialized', 'thread/unarchive', 'thread/read']);
  for (const thread of [readThread, { id: forkChildId, path: archivedPath }, { id: forkParentId, path: path.join(path.dirname(codexHome), 'other-profile', 'archived_sessions', 'rollout.jsonl') }, null]) {
    readThread = thread;
    assert.deepEqual(await models.setSavedCodexArchive(forkParentId, true, opts), archiveError);
    assert.deepEqual(methods.splice(0), ['initialize', 'initialized', 'thread/archive', 'thread/read']);
  }
  transientFailure = true;
  assert.deepEqual(await models.setSavedCodexArchive(forkParentId, true, opts), archiveError);
  assert.deepEqual(methods, ['initialize', 'initialized', 'thread/archive']);
});

test('codex: a JSON-RPC error and an invalid frame are short failures', async () => {
  const errored = scriptedSpawn({
    codex: () => ({ onWrite: (line, emit) => { if (JSON.parse(line).id === 1) emit({ id: 1, error: { message: 'boom' } }); } }),
  });
  const first = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: errored.spawnProcess });
  const entry = await first.discoverAgent('codex');
  assert.equal(entry.ok, false);
  assert.equal(entry.error, 'Codex refused model discovery');

  const bad = scriptedSpawn({
    codex: () => ({ onWrite: (line, emit) => { if (JSON.parse(line).id === 1) emit('{not json'); } }),
  });
  const second = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: bad.spawnProcess });
  const invalid = await second.discoverAgent('codex');
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error, 'Codex model discovery returned invalid JSON');
});

test('agents without a verified source are reported and not invented', async () => {
  const store = makeStore();
  const models = makeDiscovery({ store, fetchImpl: null });
  const entry = await models.discoverAgent('harbor');
  assert.deepEqual(entry, { ok: false, models: [], fetchedAt: START, error: 'no verified model source' });
  assert.equal(models.list().agents.harbor.error, 'no verified model source');
  assert.equal((await models.discoverAgent('')).error, 'unknown agent');
});

/* --------------------------------------------------------- plan line-ups */

test('glm: the documented Coding Plan line-up is static and plan-dependent', async () => {
  // No process and no network: the ids are Z.AI's documented plan line-up.
  const models = makeDiscovery({ store: makeStore(), fetchImpl: null });
  const entry = await models.discoverAgent('glm');
  assert.equal(entry.ok, true);
  assert.deepEqual(entry.models.map((model) => model.id), [
    'default', 'glm-5.3', 'glm-5.3-flash', 'glm-5.3[1m]', 'glm-5.3-flash[1m]', 'glm-5-turbo',
  ]);
  assert.deepEqual(entry.models.map((model) => model.name), [
    'Default', 'GLM-5.3', 'GLM-5.3-Flash', 'GLM-5.3 · 1M context', 'GLM-5.3-Flash · 1M context', 'GLM-5-Turbo',
  ]);
  assert.equal(entry.models[1].description, 'Current flagship. Availability depends on your plan.');
  assert.equal(entry.models[3].description, 'Flagship with the extended 1M-token context window. Availability depends on your plan.');
  assert.ok(entry.models.every((model) => model.source === 'glm'));
  assert.ok(entry.models.every((model) => model.reasoningEfforts.length === 0));
  assert.ok(entry.models.every((model) => model.contextWindow === null));
  assert.deepEqual(models.list().agents.glm, entry);
});

test('mimo: the documented Token Plan line-up is static and plan-dependent', async () => {
  const models = makeDiscovery({ store: makeStore(), fetchImpl: null });
  const entry = await models.discoverAgent('mimo');
  assert.equal(entry.ok, true);
  assert.deepEqual(entry.models.map((model) => model.id), [
    'default', 'mimo-v2.6-pro', 'mimo-v2.6-pro[1m]', 'mimo-v2.6-flash', 'mimo-v2.5-pro', 'mimo-v2.5',
  ]);
  assert.equal(entry.models[1].name, 'MiMo-V2.6-Pro');
  assert.equal(entry.models[1].description, 'Flagship. Token Plan and pay-as-you-go. Availability depends on your plan.');
  assert.equal(entry.models[3].description, "Fast and a third of Pro's credit cost. Availability depends on your plan.");
  assert.ok(entry.models.every((model) => model.source === 'mimo'));
  assert.ok(entry.models.every((model) => model.reasoningEfforts.length === 0));
});

/* ----------------------------------------------------------------- Kimi */

const KIMI_STDOUT = JSON.stringify({
  providers: { managed: { api_key: 'PRIVATE_TEST_SECRET' } },
  models: {
    'kimi-code/k3.1-pro': {
      model: 'k3.1-pro',
      capabilities: ['thinking', 'always_thinking'],
      supportEfforts: ['low', 'high', 'max'],
      defaultEffort: 'high',
    },
    'moonshot-ai/kimi-k2.6': {
      model: 'kimi-k2.6',
      displayName: 'Kimi K2.6',
      capabilities: ['thinking'],
      maxContextSize: 262144,
    },
    a: {
      model: 'custom-model-v2',
      displayName: 'Original',
      capabilities: ['thinking'],
      overrides: { displayName: 'Custom v2', supportEfforts: ['low', 'none'], defaultEffort: 'low' },
    },
    default: { model: 'reserved' },
    'bad\n': { model: 'control' },
  },
});

test('kimi: provider list --json argv, alias ids and declared metadata', async () => {
  const calls = [];
  const models = makeDiscovery({
    store: makeStore(),
    fetchImpl: null,
    runCommand: async (command, args, options) => {
      calls.push({ command, args, options });
      return { ok: true, code: 0, stdout: KIMI_STDOUT, stderr: '' };
    },
  });
  const entry = await models.discoverAgent('kimi');

  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, 'kimi');
  assert.deepEqual(calls[0].args, ['provider', 'list', '--json']);
  assert.equal(calls[0].options.timeoutMs, 8_000);
  assert.equal(entry.ok, true);
  // `default` and control-character aliases are skipped; BTreeMap order is kept.
  assert.deepEqual(entry.models.map((model) => model.id), [
    'default', 'a', 'kimi-code/k3.1-pro', 'moonshot-ai/kimi-k2.6',
  ]);
  const custom = entry.models[1];
  assert.equal(custom.name, 'Custom v2');
  assert.equal(custom.description, 'custom-model-v2');
  assert.deepEqual(custom.reasoningEfforts.map((effort) => effort.id), ['low']);
  assert.equal(custom.defaultReasoningEffort, 'low');
  const k3 = entry.models[2];
  assert.equal(k3.name, 'k3.1-pro');
  assert.deepEqual(k3.reasoningEfforts.map((effort) => effort.id), ['low', 'high', 'max']);
  assert.equal(k3.defaultReasoningEffort, 'high');
  const k26 = entry.models[3];
  assert.equal(k26.name, 'Kimi K2.6');
  assert.equal(k26.contextWindow, 262144);
  // A thinking model without declared levels has nothing our adapters can pass.
  assert.deepEqual(k26.reasoningEfforts, []);
  assert.ok(entry.models.every((model) => model.source === 'kimi'));
  assert.equal(JSON.stringify(entry).includes('PRIVATE_TEST_SECRET'), false);
  assert.equal(JSON.stringify(entry).includes('api_key'), false);
});

test('kimi: an exit code or invalid JSON is a short failure', async () => {
  const failing = makeDiscovery({
    store: makeStore(),
    fetchImpl: null,
    runCommand: async () => ({ ok: false, code: 3, stdout: '', stderr: 'stack trace with PRIVATE_TEST_SECRET' }),
  });
  const entry = await failing.discoverAgent('kimi');
  assert.equal(entry.ok, false);
  assert.equal(entry.error, 'Kimi model discovery exited with code 3');
  assert.equal(JSON.stringify(entry).includes('PRIVATE_TEST_SECRET'), false);

  const invalid = makeDiscovery({
    store: makeStore(),
    fetchImpl: null,
    runCommand: async () => ({ ok: true, code: 0, stdout: '{"models":"PRIVATE_TEST_SECRET"}', stderr: '' }),
  });
  const bad = await invalid.discoverAgent('kimi');
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'Kimi returned an invalid model catalog');

  const offline = makeDiscovery({
    store: makeStore(),
    fetchImpl: null,
    runCommand: async () => ({ ok: false, code: null, timedOut: true, stdout: '', stderr: '' }),
  });
  assert.equal((await offline.discoverAgent('kimi')).error, 'Kimi model discovery timed out');
});

/* ------------------------------------------------------------ Pi / omp RPC */

const PI_ARGS = [
  '--mode', 'rpc', '--no-session', '--no-extensions', '--no-skills',
  '--no-prompt-templates', '--no-mcp', '--no-context-files', '--offline',
];
const OMP_ARGS = [
  '--mode', 'rpc', '--no-session', '--no-extensions', '--no-skills',
  '--no-rules', '--no-lsp', '--no-title',
];

const PI_MODELS_RESPONSE = {
  type: 'response',
  id: 'pandacode-models',
  success: true,
  data: {
    models: [
      { provider: 'anthropic', id: 'claude-sonnet-5', name: 'Claude Sonnet 5', reasoning: true, contextWindow: 200_000 },
      { provider: 'openai', id: 'gpt-6.2', name: 'GPT 6.2' },
      { provider: 'openai', id: 'gpt-6.2', name: 'duplicate' },
    ],
  },
};

test('pi: rpc argv, get_available_models request and provider/model ids', async () => {
  const writes = [];
  const script = scriptedSpawn({
    pi: () => ({
      onWrite(line, emit) {
        const message = JSON.parse(line);
        writes.push(message);
        if (message.type === 'get_available_models') emit(PI_MODELS_RESPONSE);
      },
    }),
  });
  const models = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: script.spawnProcess });
  const entry = await models.discoverAgent('pi');

  assert.equal(entry.ok, true, entry.error ?? 'pi discovery failed');
  assert.deepEqual(script.calls[0].args, PI_ARGS);
  assert.deepEqual(writes, [{ type: 'get_available_models', id: 'pandacode-models' }]);
  assert.deepEqual(entry.models.map((model) => model.id), ['default', 'anthropic/claude-sonnet-5', 'openai/gpt-6.2']);
  const sonnet = entry.models[1];
  assert.equal(sonnet.name, 'Claude Sonnet 5');
  assert.equal(sonnet.description, 'anthropic');
  assert.equal(sonnet.contextWindow, 200_000);
  // Pi's own levels, minus the ones our adapters cannot pass (off/minimal).
  assert.deepEqual(sonnet.reasoningEfforts.map((effort) => effort.id), ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(entry.models[2].reasoningEfforts, []);
  assert.ok(entry.models.every((model) => model.source === 'pi'));
});

test('pi: confirms relay credentials against the advertised endpoint and preserves independent auth', async () => {
  const endpoint = 'http://localhost:5555';
  const connection = { executable: 'workspace-pi', args: ['--fixture'], env: {
    PI_CODING_AGENT_DIR: '/fixture/agent', ANTHROPIC_BASE_URL: endpoint, ANTHROPIC_AUTH_TOKEN: 'fixture-secret',
  } };
  const official = 'https://api.anthropic.com';
  const primary = [
    { provider: 'anthropic', id: 'relay-only', baseUrl: official },
    { provider: 'anthropic', id: 'separate-auth', baseUrl: official },
    { provider: 'anthropic', id: 'matching-endpoint', baseUrl: endpoint + '/v1' },
    { provider: 'custom', id: 'configured', baseUrl: endpoint },
  ];
  let probes = 0;
  const script = scriptedSpawn({ 'workspace-pi': () => ({
    onWrite(line, emit) {
      assert.equal(JSON.parse(line).type, 'get_available_models');
      emit({ ...PI_MODELS_RESPONSE, data: { models: ++probes === 1 ? primary : [primary[1]] } });
    },
  }) });
  const discovery = makeDiscovery({ spawnProcess: script.spawnProcess });
  const entry = await discovery.readPiAvailableModels({ cwd: '/fixture/work', connection });
  assert.equal(entry.ok, true, entry.error);
  assert.deepEqual(entry.models.map(row => row.id), ['default', 'anthropic/separate-auth', 'anthropic/matching-endpoint', 'custom/configured']);
  assert.equal(probes, 2);
  assert.deepEqual(script.calls[1].options.envRemove, ['ANTHROPIC_AUTH_TOKEN']);
  for (const call of script.calls) {
    assert.equal(call.options.cwd, '/fixture/work');
    assert.equal(call.options.env.PI_CODING_AGENT_DIR, '/fixture/agent');
    assert.equal(call.args[0], '--fixture');
  }
  assert.doesNotMatch(JSON.stringify(entry), /fixture-secret|localhost/);
  assert.deepEqual(discovery.list().agents, {});
});

test('pi: refreshes legacy cached relay catalogs before showing their models', () => {
  const cached = { ok: true, models: [{ source: 'pi', id: 'anthropic/old' }] };
  const store = makeStore({ section: { agents: { pi: cached }, providers: {} } });
  const env = { ANTHROPIC_BASE_URL: 'http://localhost:5555', ANTHROPIC_API_KEY: 'fixture-only' };
  assert.equal(makeDiscovery({ store, env }).list().agents.pi, undefined);
  assert.equal(makeDiscovery({ store }).list().agents.pi.models[0].id, 'anthropic/old');
});

test('Windows discovery uses saved and named paths for both probe launches and removes relay aliases', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-probe-env-'));
  t.after(() => fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 2 }));
  const fixturePath = `${directory};${path.dirname(process.execPath)}`;
  const saveShim = (name, source) => {
    fs.writeFileSync(path.join(directory, `${name}.cmd`), `@echo off\r\n"%node%" "%~dp0${name}-probe.js" %*\r\n`);
    fs.writeFileSync(path.join(directory, `${name}-probe.js`), source);
  };
  saveShim('opencode', `
    const dir = require('node:path').dirname(__filename).toLowerCase();
    if (process.env.PATH?.split(';')[0].toLowerCase() !== dir) process.exit(1);
    if (process.argv[2] === '--version') console.log('1.19.6');
    else if (process.env.OPENCODE_CONFIG === 'saved-config') console.log('fixture/saved-cli');
  `);
  saveShim('pi', `
    const dir = require('node:path').dirname(__filename).toLowerCase();
    if (process.env.PATH?.split(';')[0].toLowerCase() !== dir) process.exit(1);
    const input = require('node:readline').createInterface({ input: process.stdin });
    input.once('line', (line) => {
      const { id } = JSON.parse(line);
      const models = [{ provider: 'fixture', id: process.env.PI_CODING_AGENT_DIR }];
      if (process.env.ANTHROPIC_AUTH_TOKEN === 'named-token') {
        models.push({ provider: 'anthropic', id: 'relay-only', baseUrl: 'https://api.anthropic.com' });
        models.push({ provider: 'fixture', id: 'named-token-was-used' });
      }
      console.log(JSON.stringify({ type: 'response', id, success: true, data: { models } }));
      input.close();
      process.stdin.destroy();
    });
  `);
  const discovery = createModelDiscovery({
    store: makeStore(),
    environmentFor: (harness) => harness === 'opencode'
      ? { pAtH: fixturePath, opencode_config: 'saved-config' }
      : { PATH: path.join(directory, 'missing'), PI_CODING_AGENT_DIR: 'saved-cli', ANTHROPIC_AUTH_TOKEN: 'saved-token' },
  });
  const opencode = await discovery.discoverAgent('opencode');
  assert.equal(opencode.ok, true, opencode.error);
  assert.ok(opencode.models.some(({ id }) => id === 'fixture/saved-cli'));

  const pi = await discovery.readPiAvailableModels({ connection: { env: {
    pAtH: fixturePath, pi_coding_agent_dir: 'named-cli', anthropic_auth_token: 'named-token',
    anthropic_base_url: 'https://fixture.invalid',
  } } });
  assert.equal(pi.ok, true, pi.error);
  assert.ok(pi.models.some(({ id }) => id === 'fixture/named-cli'));
  assert.ok(pi.models.some(({ id }) => id === 'fixture/named-token-was-used'));
  assert.ok(pi.models.every(({ id }) => id !== 'anthropic/relay-only'));
});

test('omp: ready frame, protocol v2 chunks and a refused catalog', async () => {
  const writes = [];
  const payload = Buffer.from(JSON.stringify(PI_MODELS_RESPONSE), 'utf8');
  const half = Math.ceil(payload.length / 2);
  const parts = [payload.subarray(0, half), payload.subarray(half)];
  const script = scriptedSpawn({
    omp: () => ({
      onStart: (emit) => emit({ type: 'ready', supportedProtocolVersions: [2] }),
      onWrite(line, emit) {
        const message = JSON.parse(line);
        writes.push(message);
        if (message.type === 'negotiate_protocol') {
          emit({ type: 'response', id: 'pandacode-protocol', success: true, result: { protocolVersion: 2 } });
        }
        if (message.type !== 'get_available_models') return;
        parts.forEach((part, index) => emit({
          type: 'rpc_chunk',
          chunkId: 'chunk-1',
          index,
          count: parts.length,
          byteLength: payload.length,
          data: part.toString('base64'),
        }));
      },
    }),
  });
  const spawnProcess = (command, args, options) => {
    assert.equal(path.dirname(options.cwd), os.tmpdir());
    assert.deepEqual(fs.readdirSync(options.cwd), []);
    return script.spawnProcess(command, args, options);
  };
  const models = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess });
  const entry = await models.discoverAgent('omp');

  assert.equal(entry.ok, true, entry.error ?? 'omp discovery failed');
  assert.deepEqual(script.calls[0].args, OMP_ARGS);
  assert.equal(fs.existsSync(script.calls[0].options.cwd), false);
  assert.deepEqual(writes.map((message) => message.type), ['negotiate_protocol', 'get_available_models']);
  assert.equal(writes[0].protocolVersion, 2);
  assert.deepEqual(entry.models.map((model) => model.id), ['default', 'anthropic/claude-sonnet-5', 'openai/gpt-6.2']);
  assert.ok(entry.models.every((model) => model.source === 'omp'));
});

test('Pi command discovery keeps project resources enabled and uses the named connection and actual cwd', async () => {
  const { spawnProcess } = scriptedSpawn({
    'selected-pi': () => ({ onWrite(line, emit) {
      const request = JSON.parse(line);
      emit({ type: 'response', id: request.id, success: true, data: { commands: [
        { name: 'local-brief', aliases: ['brief'], description: 'Write a brief', source: 'prompt' },
        { name: 'model', source: 'builtin' },
      ] } });
    } }),
  });
  const discovery = makeDiscovery({ spawnProcess(command, args, options) {
    assert.equal(command, 'selected-pi');
    assert.deepEqual(args, ['--offline', '--mode', 'rpc', '--no-session']);
    assert.equal(options.cwd, '/work/project');
    assert.equal(options.env.PI_CODING_AGENT_DIR, '/named');
    return spawnProcess(command, args, options);
  } });
  const options = { cwd: '/work/project',
    connection: { executable: 'selected-pi', args: ['--offline'], env: { PI_CODING_AGENT_DIR: '/named' } } };
  assert.deepEqual(await discovery.readPiCommands('pi', options), ['/local-brief', '/brief', '/model']);
  assert.deepEqual(await discovery.readPiCommands('pi', { ...options, forCompletion: true }), [
    { name: 'local-brief', description: 'Write a brief', skill: false },
  ]);
});

test('pi and omp: a refused request, an invalid id and a broken chunk are short failures', async () => {
  const refused = scriptedSpawn({
    pi: () => ({
      onWrite(line, emit) {
        if (JSON.parse(line).type === 'get_available_models') {
          emit({ type: 'response', id: 'pandacode-models', success: false, error: 'not signed in' });
        }
      },
    }),
  });
  const first = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: refused.spawnProcess });
  const entry = await first.discoverAgent('pi');
  assert.equal(entry.ok, false);
  assert.equal(entry.error, 'Pi could not load models');
  assert.equal(JSON.stringify(entry).includes('not signed in'), false);

  const invalidId = scriptedSpawn({
    pi: () => ({
      onWrite(line, emit) {
        if (JSON.parse(line).type !== 'get_available_models') return;
        emit({ type: 'response', id: 'pandacode-models', success: true, data: { models: [{ provider: 'p', id: '' }] } });
      },
    }),
  });
  const second = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: invalidId.spawnProcess });
  assert.equal((await second.discoverAgent('pi')).error, 'Invalid Pi model ID');

  const brokenChunk = scriptedSpawn({
    omp: () => ({
      onStart: (emit) => emit({ type: 'ready', supportedProtocolVersions: [1] }),
      onWrite(line, emit) {
        if (JSON.parse(line).type !== 'get_available_models') return;
        // A second chunk that does not follow the first is fatal, not guessed at.
        emit({ type: 'rpc_chunk', chunkId: 'c', index: 1, count: 2, byteLength: 10, data: 'e30=' });
      },
    }),
  });
  const third = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: brokenChunk.spawnProcess });
  assert.equal((await third.discoverAgent('omp')).error, 'Oh My Pi sent an invalid response chunk');
});

/* -------------------------------------------------------------- Muse Code */

test('muse: serve argv, MUSE_LOGIN=0 and the model/list projection', async () => {
  const writes = [];
  const script = scriptedSpawn({
    muse: () => ({
      onWrite(line, emit) {
        const message = JSON.parse(line);
        writes.push(message);
        if (message.method === 'initialize') emit({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } });
        if (message.method === 'model/list') {
          emit({
            jsonrpc: '2.0',
            id: 2,
            result: {
              models: [
                {
                  modelId: 'muse-code-1',
                  displayLabel: 'Muse Code One',
                  description: 'flagship',
                  variants: ['none', 'low', 'high'],
                  defaultReasoningEffort: 'high',
                  contextLimit: 200_000,
                },
                { modelId: 'muse-code-2', displayLabel: 'Muse Code Two' },
                { modelId: 'bad\ncontrol' },
              ],
            },
          });
        }
      },
    }),
  });
  const models = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: script.spawnProcess });
  const entry = await models.discoverAgent('muse');

  assert.equal(entry.ok, true, entry.error ?? 'muse discovery failed');
  assert.equal(script.calls[0].command, 'muse');
  assert.deepEqual(script.calls[0].args, ['serve', '--no-session-log']);
  // A memory-only host: no session log and never a sign-in prompt.
  assert.deepEqual(script.calls[0].options, { env: { MUSE_LOGIN: '0' } });
  assert.deepEqual(writes.map((message) => message.method ?? 'initialized'), ['initialize', 'initialized', 'model/list']);
  assert.match(writes[0].params.clientInfo.name, /^[a-z0-9_]+$/);
  assert.equal(writes[0].params.capabilities.requestedCapabilities[0], 'sessionMcp');
  assert.deepEqual(entry.models.map((model) => model.id), ['default', 'muse-code-1', 'muse-code-2']);
  assert.equal(entry.models[1].name, 'Muse Code One');
  assert.equal(entry.models[1].description, 'flagship');
  assert.equal(entry.models[1].contextWindow, 200_000);
  assert.deepEqual(entry.models[1].reasoningEfforts.map((effort) => effort.id), ['low', 'high']);
  assert.equal(entry.models[1].defaultReasoningEffort, 'high');
  assert.deepEqual(entry.models[2].reasoningEfforts, []);
  assert.ok(entry.models.every((model) => model.source === 'muse'));
});

for (const harness of ['kimi', 'opencode', 'kilo', 'cline', 'github-copilot']) {
  test(`cold ${harness} command discovery keeps the matching session catalog in either response order`, async () => {
    const nativeName = harness === 'github-copilot' ? 'usage' : 'status';
    const entries = [{ name: nativeName, description: 'Show status' }, { name: 'model', aliases: ['pick'] }];
    for (const early of [true, false]) {
      const writes = [];
      const script = scriptedSpawn({ [harness === 'github-copilot' ? 'copilot' : harness]: () => ({ onWrite(line, emit) {
        const frame = JSON.parse(line);
        writes.push(frame.method);
        if (frame.method === 'initialize') emit({ id: 1, result: { protocolVersion: 1 } });
        if (frame.method !== 'session/new') return;
        assert.deepEqual(frame.params, { cwd: '/project', mcpServers: [] });
        const notify = (id, commands) => emit({ method: 'session/update', params: { sessionId: id,
          update: { sessionUpdate: 'available_commands_update', availableCommands: commands } } });
        if (early) notify('current', entries);
        notify('foreign', [{ name: 'wrong' }]);
        emit({ id: 2, result: { sessionId: 'current' } });
        if (!early) {
          // A blank update is "nothing changed", not a catalogue: it must not
          // end the probe or erase what the session advertises next.
          notify('current', []);
          notify('current', entries);
        }
      } }) });
      const models = makeDiscovery({ spawnProcess: script.spawnProcess });
      assert.deepEqual(await models.readAcpCommands(harness, { cwd: '/project' }), ['/' + nativeName, '/model', '/pick']);
      if (harness === 'github-copilot') assert.deepEqual(script.calls[0].args, ['--no-auto-update', '--acp', '--stdio']);
      if (harness === 'cline') assert.deepEqual(script.calls[0].args, ['--acp']);
      assert.deepEqual(writes, ['initialize', 'session/new']);
      writes.length = 0;
      assert.deepEqual(await models.readAcpCommands(harness, { cwd: '/project', forCompletion: true }),
        [{ name: nativeName, description: 'Show status', skill: false }]);
      assert.deepEqual(writes, ['initialize', 'session/new']);
    }
  });
}

test('MiniMax command discovery reads the catalogue mcode publishes for the new session', async () => {
  const writes = [];
  const script = scriptedSpawn({ mcode: () => ({ onWrite(line, emit) {
    const frame = JSON.parse(line);
    writes.push(frame.method);
    if (frame.method === 'initialize') {
      emit({ id: 1, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: false } } } });
      return;
    }
    if (frame.method !== 'session/new') return;
    assert.deepEqual(frame.params, { cwd: '/project', mcpServers: [] });
    emit({ id: 2, result: { sessionId: 'minimax-session' } });
    emit({ method: 'session/update', params: { sessionId: 'minimax-session', update: {
      sessionUpdate: 'available_commands_update',
      availableCommands: [
        { name: 'review', description: 'Review the working tree' },
        { name: 'status', description: 'Show status' },
        { name: 'internal', userInvocable: false },
      ],
    } } });
  } }) });
  const models = makeDiscovery({ spawnProcess: script.spawnProcess });
  assert.deepEqual(await models.readAcpCommands('minimax', { cwd: '/project' }), ['/review', '/status']);
  assert.equal(script.calls[0].command, 'mcode');
  assert.deepEqual(script.calls[0].args, ['acp']);
  assert.deepEqual(script.calls[0].options, { cwd: '/project' });
  assert.deepEqual(writes, ['initialize', 'session/new']);
  assert.deepEqual(await models.readAcpCommands('minimax', { cwd: '/project', forCompletion: true }), [
    { name: 'review', description: 'Review the working tree', skill: false },
    { name: 'status', description: 'Show status', skill: false },
  ]);
});

test('MiniMax blank command updates neither end discovery nor erase an earlier catalogue', async () => {
  const script = scriptedSpawn({ mcode: () => ({ onWrite(line, emit) {
    const frame = JSON.parse(line);
    if (frame.method === 'initialize') {
      emit({ id: 1, result: { protocolVersion: 1 } });
      return;
    }
    if (frame.method !== 'session/new') return;
    const update = (availableCommands) => emit({ method: 'session/update', params: { sessionId: 'own',
      update: { sessionUpdate: 'available_commands_update', availableCommands } } });
    // `mcode` may announce commands before `session/new` answers, and blank
    // frames can sit between the batches: the commands already read stay.
    update([{ name: 'review', description: 'Review' }]);
    update([]);
    update([{ name: 'status' }]);
    update([]);
    emit({ id: 2, result: { sessionId: 'own' } });
  } }) });
  const models = makeDiscovery({ spawnProcess: script.spawnProcess });
  assert.deepEqual(await models.readAcpCommands('minimax', { cwd: '/project' }), ['/review', '/status']);
  assert.deepEqual(await models.readAcpCommands('minimax', { cwd: '/project', forCompletion: true }), [
    { name: 'review', description: 'Review', skill: false },
    { name: 'status', description: '', skill: false },
  ]);
});

test('a MiniMax session that publishes no catalogue fails instead of reporting an empty menu', async () => {
  const script = scriptedSpawn({ mcode: () => ({ onWrite(line, emit) {
    const frame = JSON.parse(line);
    if (frame.method === 'initialize') emit({ id: 1, result: { protocolVersion: 1 } });
    if (frame.method !== 'session/new') return;
    emit({ id: 2, result: { sessionId: 'own' } });
    // The session opens, but the server never advertises a command catalogue.
    emit({ method: 'session/update', params: { sessionId: 'own', update: {
      sessionUpdate: 'available_commands_update', availableCommands: [] } } });
  } }) });
  // The fake pipe has no OS handle; keep the loop alive while the grace timer runs.
  const keepAlive = setTimeout(() => {}, 5000);
  try {
    const models = makeDiscovery({ spawnProcess: script.spawnProcess });
    // `null` is a failed probe: the caller retries it after its short failure
    // TTL instead of pinning an empty menu for the long success lifetime.
    assert.equal(await models.readAcpCommands('minimax', { cwd: '/project' }), null);
  } finally { clearTimeout(keepAlive); }
});

test('DeepSeek keeps its skill-text completions and starts no ACP command probe', async () => {
  let spawned = 0;
  const models = makeDiscovery({ spawnProcess: async () => { spawned += 1; throw new Error('unexpected spawn'); } });
  // DeepSeek is ACP, but its skills are scanned from the prompt text; forcing
  // a `session/new` catalogue probe would read a menu the engine never uses.
  assert.equal(await models.readAcpCommands('deepseek', { cwd: '/project' }), null);
  assert.equal(spawned, 0);
});

test('Kimi interactive fallbacks preserve advertised ACP names and aliases', () => {
  const promptCatalog = acpPromptCommands([{ name: 'help', aliases: ['?'] }, { name: 'status' }], [], 'kimi');
  const rows = kimiConsoleCommands(promptCatalog);
  assert.ok(rows.every(row => row.terminalOnly === true));
  for (const name of ['help', '?', 'status']) assert.ok(!rows.some(row => row.name === name));
  assert.deepEqual(rows.filter(row => ['editor', 'undo', 'reload-tui', 'sessions'].includes(row.name)).map(row => row.name),
    ['sessions', 'reload-tui', 'undo', 'editor']);
  assert.ok(kimiConsoleCommands(null).some(row => row.name === '?'));
});

test('MiniMax discovery keeps its own models and drops custom-provider models', async () => {
  const calls = [];
  const script = scriptedSpawn({ mcode: () => ({ onWrite(line, emit) {
    const frame = JSON.parse(line);
    calls.push(frame.method);
    if (frame.method === 'initialize') {
      emit({ id: 1, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: false } } } });
      return;
    }
    if (frame.method !== 'session/new') return;
    emit({ id: 2, result: { sessionId: 'minimax', configOptions: [{
      id: 'model', category: 'model', type: 'select', currentValue: 'm:minimax:MiniMax-M3.1-Flash:v:',
      options: [
        { value: 'm:minimax:MiniMax-M3.1-Flash:v:', name: 'M3.1-Flash' },
        { value: 'm:minimax:MiniMax-M3.1-Flash:v:thinking', name: 'M3.1-Flash · thinking' },
        { value: 'm:minimax:MiniMax-M3:v:', name: 'M3' },
        { value: 'm:minimax:MiniMax-M3:v:thinking', name: 'M3 · thinking' },
        { value: 'm:custom_provider%3Aprovider-dae323:glm-5.3:v:', name: 'glm-5.3' },
        { value: 'm:custom_provider%3Aprovider-dae323:glm-5.3-flash:v:', name: 'glm-5.3-flash' },
      ],
    }] } });
  } }) });
  const models = makeDiscovery({ spawnProcess: script.spawnProcess });
  const entry = await models.discoverAgent('minimax');
  assert.deepEqual(entry.models.map((model) => model.id), [
    'default',
    'm:minimax:MiniMax-M3.1-Flash:v:',
    'm:minimax:MiniMax-M3.1-Flash:v:thinking',
    'm:minimax:MiniMax-M3:v:',
    'm:minimax:MiniMax-M3:v:thinking',
  ]);
  assert.deepEqual(entry.models.map((model) => model.name), [
    'Default', 'M3.1-Flash', 'M3.1-Flash · thinking', 'M3', 'M3 · thinking',
  ]);
  assert.equal(entry.models.some((model) => model.id.includes('custom_provider')), false);
  assert.deepEqual(calls, ['initialize', 'session/new']);
  assert.deepEqual(script.calls[0].args, ['acp']);
});

test('Copilot only suggests ACP skills and verified controls, while Antigravity marks maintenance commands', () => {
  const entries = [
    { name: 'project-brief', description: 'Brief the project', input: { hint: 'instructions for the skill' }, aliases: ['allow-all'] },
    { name: 'usage' }, { name: 'allow-all' }, { name: 'share' }, { name: 'compact' },
  ];
  assert.deepEqual(acpPromptCommands(entries, [], 'github-copilot'), [
    { name: 'project-brief', description: 'Brief the project', skill: true },
    { name: 'usage', description: '', skill: false }, { name: 'compact', description: '', skill: false },
  ]);
  const agy = acpPromptCommands(entries, [], 'antigravity');
  assert.equal(agy.find(row => row.name === 'compact').maintenance, true);
  assert.equal(agy.find(row => row.name === 'project-brief').maintenance, undefined);
});

test('Grok skill metadata and Hermes verified diagnostics shape their ACP completion menus', () => {
  const grok = acpPromptCommands([
    { name: 'context' }, { name: 'always-approve' }, { name: 'workflow' }, { name: 'session-info' },
    { name: 'project-skill', _meta: { path: '/private/path', bareName: 'project-skill', qualifiedName: 'project:project-skill' }, aliases: ['always-approve'] },
  ], [], 'grok');
  assert.deepEqual(grok.map(row => [row.name, row.skill]), [['context', false], ['session-info', false], ['project-skill', true]]);
  assert.doesNotMatch(JSON.stringify(grok), /private\/path/);
  assert.deepEqual(acpPromptCommands(['context', 'model', 'steer', 'compress', 'reset', 'version', 'usage', 'status'], [], 'hermes').map(row => row.name),
    ['context', 'compress', 'version', 'usage', 'status']);
});

for (const [harness, binary, prefix] of [
  ['hermes', 'hermes.exe', ['acp']], ['hermes', 'hermes-acp.exe', []],
  ['antigravity', 'agy.exe', ['acp']], ['antigravity', 'agy.mjs', ['acp']], ['antigravity', 'agy_acp_server.exe', []],
]) {
  test(`cold command discovery launches the selected ${binary} entry point`, async () => {
    const executable = '/named/' + binary;
    const script = scriptedSpawn({ [executable]: () => ({ onWrite(line, emit) {
      const frame = JSON.parse(line);
      if (frame.id === 1) emit({ id: 1, result: { protocolVersion: 1 } });
      if (frame.id === 2) {
        emit({ id: 2, result: { sessionId: 'own' } });
        emit({ method: 'session/update', params: { sessionId: 'own', update: {
          sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'review' }],
        } } });
      }
    } }) });
    const models = makeDiscovery({ spawnProcess: script.spawnProcess, resolveExecutable: () => '/elsewhere/other' });
    assert.deepEqual(await models.readAcpCommands(harness, { cwd: '/project', connection: { executable, args: ['--extra'] } }), ['/review']);
    assert.deepEqual(script.calls[0].args, [...prefix, '--extra']);
  });
}

for (const harness of ['grok', 'commandcode']) {
  test(`cold ${harness} command discovery applies its authentication before reading the catalog`, async () => {
    const grok = harness === 'grok';
    const command = grok ? 'grok' : 'command-code';
    const methods = [];
    const script = scriptedSpawn({ [command]: () => ({ onWrite(line, emit) {
      const frame = JSON.parse(line);
      methods.push(frame.method);
      if (frame.method === 'initialize') emit({ id: 1, result: { protocolVersion: 1, authMethods: [{ id: 'cached_token' }] } });
      if (frame.method === 'authenticate') {
        assert.equal(frame.params.methodId, 'cached_token');
        emit({ id: 7, result: {} });
      }
      if (frame.method === 'session/new') {
        emit({ id: 2, result: { sessionId: 'own' } });
        emit({ method: 'session/update', params: { sessionId: 'own',
          update: { sessionUpdate: 'available_commands_update', availableCommands: ['compact'] } } });
      }
    } }) });
    const models = makeDiscovery({
      secrets: { source: name => name === 'COMMAND_CODE_API_KEY' ? 'saved' : null, get: () => 'fixture-key' },
      spawnProcess(executable, args, options) {
        assert.deepEqual(args, grok ? ['--no-auto-update', 'agent', 'stdio'] : ['acp']);
        if (!grok) assert.equal(options.env.COMMAND_CODE_API_KEY, 'fixture-key');
        return script.spawnProcess(executable, args, options);
      },
    });
    assert.deepEqual(await models.readAcpCommands(harness, { cwd: '/project' }), ['/compact']);
    assert.deepEqual(methods, grok ? ['initialize', 'authenticate', 'session/new'] : ['initialize', 'session/new']);
  });
}

for (const mode of ['early', 'late', 'silent', 'refused']) {
  test(`Devin command discovery cleans up its own temporary session: ${mode}`, async () => {
    const methods = [];
    const commands = (sessionId) => ({ method: 'session/update', params: { sessionId, update: {
      sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'review' }, { name: 'login' }, { name: 'bypass' }],
    } } });
    const script = scriptedSpawn({ devin: () => ({ onWrite(line, emit) {
      const frame = JSON.parse(line);
      methods.push(frame.method);
      if (frame.method === 'initialize') emit({ id: 1, result: { protocolVersion: 1 } });
      if (frame.method === 'session/new') {
        if (mode === 'refused') { emit({ id: 2, error: { code: -32000, message: 'Authentication required' } }); return; }
        if (mode === 'early') emit(commands('own'));
        emit(commands('unrelated'));
        emit({ id: 2, result: { sessionId: 'own' } });
        if (mode === 'late') emit(commands('own'));
      }
      if (frame.method === 'session/delete') {
        assert.equal(frame.params.sessionId, 'own');
        emit({ id: 3, result: {} });
      }
    } }) });
    // The fake pipe has no OS handle to keep Node alive while the grace timer runs.
    const keepAlive = setTimeout(() => {}, 5000);
    try {
      const models = makeDiscovery({ spawnProcess: script.spawnProcess });
      const list = await models.readAcpCommands('devin', { cwd: '/project' });
      assert.deepEqual(list, ['early', 'late'].includes(mode) ? ['/review'] : null);
      assert.deepEqual(methods, mode === 'refused' ? ['initialize', 'session/new'] : ['initialize', 'session/new', 'session/delete']);
    } finally { clearTimeout(keepAlive); }
  });
}

test('Muse command discovery binds skill selectors to the project using a memory-only UUIDv7 session', async () => {
  const writes = [];
  const script = scriptedSpawn({ muse: () => ({ onWrite(line, emit) {
    const frame = JSON.parse(line);
    writes.push(frame.method);
    if (frame.method === 'initialize') emit({ id: 1, result: {} });
    if (frame.method === 'session/start') {
      assert.match(frame.params.commandId, /^[0-9a-f-]{14}7[0-9a-f-]{21}$/);
      assert.equal(frame.params.workspaceRoot, '/project');
      emit({ id: 2, result: { session: { sessionId: 'native' } } });
    }
    if (frame.method === 'skill/list') {
      assert.equal(frame.params.sessionId, 'native');
      emit({ id: 3, result: { skills: [{ selector: 'review', description: 'Review changes' }, { selector: 'bad name' }, { selector: 'review' }] } });
    }
  } }) });
  const models = makeDiscovery({ spawnProcess(command, args, options) {
    assert.deepEqual(args, ['serve', '--no-session-log']);
    assert.equal(options.cwd, '/project');
    assert.equal(options.env.MUSE_LOGIN, '0');
    return script.spawnProcess(command, args, options);
  } });
  assert.deepEqual(await models.readMuseCommands({ cwd: '/project' }), ['/review']);
  assert.deepEqual(writes, ['initialize', 'initialized', 'session/start', 'skill/list']);
  writes.length = 0;
  assert.deepEqual(await models.readMuseCommands({ cwd: '/project', forCompletion: true }), [
    { name: 'review', description: 'Review changes', skill: true },
  ]);
  assert.deepEqual(writes, ['initialize', 'initialized', 'session/start', 'skill/list']);
});

test('muse: an error result is a short failure', async () => {
  const script = scriptedSpawn({
    muse: () => ({
      onWrite(line, emit) {
        const message = JSON.parse(line);
        if (message.method === 'initialize') emit({ jsonrpc: '2.0', id: 1, result: {} });
        if (message.method === 'model/list') emit({ jsonrpc: '2.0', id: 2, error: { code: -32603, message: 'boom' } });
      },
    }),
  });
  const models = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: script.spawnProcess });
  const entry = await models.discoverAgent('muse');
  assert.equal(entry.ok, false);
  assert.equal(entry.error, 'Muse could not list its models');
  assert.equal(JSON.stringify(entry).includes('boom'), false);
});

/* ----------------------------------------------------------------- ZCode */

test('Windows ZCode discovery reports a refused batch launcher before spawning', {
  skip: process.platform !== 'win32',
}, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-zcode-refused-'));
  const launcher = path.join(directory, 'zcode.cmd');
  try {
    fs.writeFileSync(launcher, '@echo off\r\nexit /b 17\r\n');
    const discovery = createModelDiscovery({
      store: makeStore(),
      fetchImpl: null,
      executableFor: () => launcher,
    });
    const entry = await discovery.discoverAgent('zcode', { force: true });
    assert.equal(entry.ok, false);
    assert.equal(entry.error, 'This batch launcher is unsupported. Select the native harness executable instead.');
  } finally {
    fs.unlinkSync(launcher);
    fs.rmdirSync(directory);
  }
});

const ZCODE_SESSION = {
  id: 1,
  result: {
    session: { sessionId: 'zcode-session-1' },
    settings: {
      model: {
        current: { label: 'zcode-flagship' },
        available: [
          {
            label: 'zcode-flagship',
            providerLabel: 'ZCode',
            contextWindow: 200_000,
            reasoning: { levels: [{ value: 'low' }, { value: 'high', description: 'deep' }, { value: 'ultra' }], defaultLevel: 'high' },
          },
          { label: 'zcode-fast', providerLabel: 'ZCode Fast' },
          { label: 'zcode-flagship' },
          { label: '' },
        ],
      },
    },
  },
};

test('zcode: app-server session/create argv, declined requests and the settings projection', async () => {
  const writes = [];
  const script = scriptedSpawn({
    zcode: () => ({
      onWrite(line, emit) {
        const message = JSON.parse(line);
        writes.push(message);
        if (message.method !== 'session/create') return;
        // The server blocks on client requests; declining unblocks the create.
        emit({ id: 99, method: 'runtime/preferences', params: {} });
        setImmediate(() => emit(ZCODE_SESSION));
      },
    }),
  });
  const models = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: script.spawnProcess });
  const entry = await models.discoverAgent('zcode');

  assert.equal(entry.ok, true, entry.error ?? 'zcode discovery failed');
  assert.equal(script.calls[0].command, 'zcode');
  assert.deepEqual(script.calls[0].args, ['app-server']);
  const create = writes[0];
  assert.equal(create.id, 1);
  assert.equal(create.method, 'session/create');
  assert.equal(create.params.mode, 'plan');
  assert.equal(create.params.persistence, 'deferred');
  assert.equal(create.params.titleGenerationEnabled, false);
  assert.equal(create.params.workspace.workspaceKey, create.params.workspace.workspacePath);
  assert.deepEqual(writes.find((message) => message.id === 99), {
    id: 99, error: { code: -32601, message: 'Method not found' },
  });
  assert.deepEqual(writes.find((message) => message.method === 'session/close'), {
    id: 2, method: 'session/close', params: { sessionId: 'zcode-session-1' },
  });
  assert.deepEqual(entry.models.map((model) => model.id), ['default', 'zcode-flagship', 'zcode-fast']);
  assert.equal(entry.models[1].name, 'zcode-flagship');
  assert.equal(entry.models[1].description, 'ZCode');
  assert.equal(entry.models[1].contextWindow, 200_000);
  assert.deepEqual(entry.models[1].reasoningEfforts.map((effort) => effort.id), ['low', 'high']);
  assert.equal(entry.models[1].reasoningEfforts[1].description, 'deep');
  assert.equal(entry.models[1].defaultReasoningEffort, 'high');
  assert.ok(entry.models.every((model) => model.source === 'zcode'));
});

test('zcode: a session/create error is a short failure', async () => {
  const script = scriptedSpawn({
    zcode: () => ({
      onWrite(line, emit) {
        if (JSON.parse(line).method !== 'session/create') return;
        emit({ id: 1, error: { message: 'PRIVATE_TEST_SECRET' } });
      },
    }),
  });
  const models = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: script.spawnProcess });
  const entry = await models.discoverAgent('zcode');
  assert.equal(entry.ok, false);
  assert.equal(entry.error, 'ZCode could not open a discovery session');
  assert.equal(JSON.stringify(entry).includes('PRIVATE_TEST_SECRET'), false);
});

/* ------------------------------------------------------------ ACP harnesses */

/** A `session/new` result shaped like the recorded ACP catalogs. */
const ACP_SESSION = {
  sessionId: 'acp-session-1',
  configOptions: [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'model-b',
      options: [
        {
          group: 'group-a',
          name: 'Group A',
          options: [
            { value: 'model-a', name: 'Model A', description: 'first' },
            { value: 'model-b', name: 'Model B', description: 'second' },
          ],
        },
        { value: 'bad\ncontrol', name: 'Bad' },
        { value: ' ', name: 'Blank' },
      ],
    },
    {
      id: 'thought_level',
      name: 'Reasoning effort',
      category: 'thought_level',
      type: 'select',
      currentValue: 'high',
      options: [
        { value: 'off', name: 'Off' },
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High', description: 'deep' },
        { value: 'max', name: 'Max' },
      ],
    },
  ],
};

/** Scripted ACP server: `initialize` → `session/new` → `session`. */
function acpPlan(command, session = ACP_SESSION, initialize = { protocolVersion: 1, authMethods: [] }) {
  return {
    [command]: () => ({
      onWrite(line, emit) {
        let message;
        try { message = JSON.parse(line); } catch { emit('not json'); return; }
        if (message.method === 'initialize') {
          emit({ jsonrpc: '2.0', id: message.id, result: initialize });
        }
        if (message.method === 'session/new') {
          emit({ jsonrpc: '2.0', id: message.id, result: session });
        }
      },
    }),
  };
}

/** The models of the Devin server below, as a recorded `session/new` lists them (shortened from 112). */
const DEVIN_MODELS = [
  { value: 'devin-model-1', name: 'Devin One', _meta: { 'cognition.ai/supportsImages': false } },
  { value: 'devin-model-2', name: 'Devin Two' },
  { value: 'fusion-2', name: 'Fusion' },
];
const devinLevel = (currentValue, values) => ({ id: 'thought_level', category: 'thought_level', type: 'select', currentValue, options: values.map((value) => ({ value })) });

/**
 * Devin's ACP server as discovery talks to it (`devin.rs` `probe`): four
 * sessions, a `thought_level` option in the answer to a model switch
 * (`levels[model]`), and the sessions deleted at the end. One server per
 * process; `servers` says what each did.
 */
function devinPlan({ models = DEVIN_MODELS, levels = {}, initialize = { protocolVersion: 1 }, sessionError = null, switchError = {}, answerDeletes = true } = {}) {
  const servers = [];
  return {
    servers,
    plan: {
      devin: () => {
        const server = { sessions: 0, switches: [], deleted: [], wrote: [] };
        servers.push(server);
        return {
          onWrite(line, emit) {
            server.wrote.push(line);
            let message;
            try { message = JSON.parse(line); } catch { return; }
            if (message.method === 'initialize') return emit({ jsonrpc: '2.0', id: message.id, result: initialize });
            if (message.method === 'session/new') {
              if (sessionError) return emit({ jsonrpc: '2.0', id: message.id, error: sessionError });
              server.sessions += 1;
              return emit({
                jsonrpc: '2.0', id: message.id,
                result: {
                  sessionId: `devin-${servers.indexOf(server)}-${server.sessions}`,
                  configOptions: [
                    { id: 'model', category: 'model', type: 'select', currentValue: 'devin-model-2', options: models },
                    devinLevel('medium', ['low', 'medium', 'high']),
                  ],
                },
              });
            }
            if (message.method === 'session/set_config_option') {
              server.switches.push([message.params.configId, message.params.value]);
              if (switchError[message.params.value]) return emit({ jsonrpc: '2.0', id: message.id, error: switchError[message.params.value] });
              const option = levels[message.params.value];
              return emit({ jsonrpc: '2.0', id: message.id, result: option === undefined ? {} : { configOptions: [option] } });
            }
            if (message.method === 'session/delete') {
              server.deleted.push(message.params.sessionId);
              if (answerDeletes) emit({ jsonrpc: '2.0', id: message.id, result: {} });
            }
          },
        };
      },
    },
  };
}

/** Antigravity's standalone ACP server on this platform (`providers.rs` `executable_name`). */
const ACP_SERVER = process.platform === 'win32' ? 'agy_acp_server' : 'agy_acp_server.par';

const ACP_ARGV = [
  ['deepseek', 'dsh', ['--profile', 'acp']],
  ['commandcode', 'command-code', ['acp']],
  ['cline', 'cline', ['--acp']],
  ['kilo', 'kilo', ['acp']],
  ['github-copilot', 'copilot', ['--no-auto-update', '--acp', '--stdio']],
  ['devin', 'devin', ['acp']],
  ['hermes', 'hermes', ['acp']],
  ['antigravity', ACP_SERVER, []],
];

test('Kilo model and command discovery share the startup gate with conversation turns', async t => {
  const env = { XDG_DATA_HOME: 'D:/kilo-discovery-shared-data' };
  const held = reserveKiloStartup(env);
  t.after(() => held.finish());
  const script = scriptedSpawn({ kilo: () => ({ onWrite(line, emit) {
    const frame = JSON.parse(line);
    if (frame.method === 'initialize') emit({ id: 1, result: { protocolVersion: 1 } });
    if (frame.method !== 'session/new') return;
    emit({ method: 'session/update', params: { sessionId: 'probe',
      update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'status' }] } } });
    emit({ id: 2, result: { sessionId: 'probe' } });
  } }) });
  const models = makeDiscovery({ environmentFor: () => env, spawnProcess: script.spawnProcess });
  const catalog = models.discoverAgent('kilo');
  const commands = models.readAcpCommands('kilo', { cwd: '/project' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(script.calls.length, 0);
  const otherEnv = { XDG_DATA_HOME: 'D:/kilo-discovery-other-data' };
  assert.deepEqual(await models.readAcpCommands('kilo', { cwd: '/other', connection: { env: otherEnv } }), ['/status']);
  assert.equal(script.calls.length, 1);
  assert.equal(script.calls[0].options.env.XDG_DATA_HOME, otherEnv.XDG_DATA_HOME);
  held.finish(true);
  assert.equal((await catalog).ok, true);
  assert.deepEqual(await commands, ['/status']);
  assert.equal(script.calls.length, 3);
  for (const call of script.calls.slice(1)) assert.equal(call.options.env.XDG_DATA_HOME, env.XDG_DATA_HOME);
});

test('ACP harnesses: the exact discovery argv and the advertised catalog', async () => {
  for (const [id, command, args] of ACP_ARGV) {
    // Devin asks each model for its own levels in a second process (`devin.rs` `models`).
    const devin = devinPlan({ models: [{ value: 'model-a', name: 'Model A' }, { value: 'model-b', name: 'Model B' }] });
    const script = scriptedSpawn(id === 'devin' ? devin.plan : acpPlan(command));
    const models = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: script.spawnProcess });
    const entry = await models.discoverAgent(id);
    assert.equal(entry.ok, true, `${id}: ${entry.error ?? 'discovery failed'}`);
    assert.equal(script.calls.length, id === 'devin' ? 2 : 1, `${id}: probes`);
    assert.equal(script.calls[0].command, command, `${id}: command`);
    assert.deepEqual(script.calls[0].args, args, `${id}: argv`);
    assert.deepEqual(
      entry.models.map((model) => model.id),
      ['default', 'model-a', 'model-b'],
      `${id}: ids`,
    );
    assert.equal(entry.models[1].name, 'Model A', `${id}: name`);
    assert.ok(entry.models.every((model) => model.source === id), `${id}: source`);
    // kilo disables its auto-update in the probe environment only, and Devin's
    // host-credentials variable is cleared so its own sign-in is used.
    if (id === 'kilo') assert.deepEqual(script.calls[0].options, { env: { KILO_DISABLE_AUTOUPDATE: 'true' } });
    else if (id === 'devin') assert.deepEqual(script.calls[0].options, { envRemove: ['ACP_BACKEND'], cwd: path.join(os.tmpdir(), 'agent-hub-devin-discovery') });
    else assert.equal(script.calls[0].options, undefined, `${id}: no environment override`);
  }
});

test('ACP harnesses: model options, per-provider efforts and default-only catalogs', async () => {
  // dsh shares one effort option across every model; others report the current model's.
  const deepseek = makeDiscovery({
    store: makeStore(),
    fetchImpl: null,
    spawnProcess: scriptedSpawn(acpPlan('dsh')).spawnProcess,
  });
  const dshEntry = await deepseek.discoverAgent('deepseek');
  for (const model of dshEntry.models.slice(1)) {
    assert.deepEqual(model.reasoningEfforts.map((effort) => effort.id), ['off', 'low', 'high', 'max']);
    assert.equal(model.defaultReasoningEffort, 'high');
  }
  assert.equal(dshEntry.models[1].name, 'Model A');
  assert.equal(dshEntry.models[1].description, 'first');

  // Only the current model advertises its levels elsewhere.
  const kilo = makeDiscovery({
    store: makeStore(),
    fetchImpl: null,
    spawnProcess: scriptedSpawn(acpPlan('kilo')).spawnProcess,
  });
  const kiloEntry = await kilo.discoverAgent('kilo');
  assert.deepEqual(kiloEntry.models[1].reasoningEfforts, []);
  assert.deepEqual(kiloEntry.models[2].reasoningEfforts.map((effort) => effort.id), ['off', 'low', 'high', 'max']);

  // Cline takes `--thinking` for every model, so every row (Default included) offers it.
  const cline = makeDiscovery({
    store: makeStore(),
    fetchImpl: null,
    spawnProcess: scriptedSpawn(acpPlan('cline')).spawnProcess,
  });
  const clineEntry = await cline.discoverAgent('cline');
  for (const model of clineEntry.models) {
    assert.deepEqual(model.reasoningEfforts.map((effort) => effort.id), ['none', 'low', 'medium', 'high', 'xhigh']);
  }

  // Copilot CLI advertises no model option: the Default choice stays alone.
  const copilot = makeDiscovery({
    store: makeStore(),
    fetchImpl: null,
    spawnProcess: scriptedSpawn(acpPlan('copilot', {
      sessionId: 'copilot-session',
      configOptions: [{
        type: 'select', id: 'allow_all', name: 'Allow All', category: 'permissions', currentValue: 'off',
        options: [{ value: 'on', name: 'On' }, { value: 'off', name: 'Off' }],
      }],
    })).spawnProcess,
  });
  const copilotEntry = await copilot.discoverAgent('github-copilot');
  assert.deepEqual(copilotEntry.models.map((model) => model.id), ['default']);
});

test('ACP discovery refreshes the old cache and keeps 10,000 models in grouped and legacy catalogs', async () => {
  const choices = Array.from({ length: 10_001 }, (_, i) => ({
    value: `model-${i}`, name: `Advertised model ${i}`,
  }));
  const grouped = {
    sessionId: 'grouped-catalog',
    configOptions: [
      {
        id: 'model', type: 'select', currentValue: 'model-0',
        options: [{ options: choices.slice(0, 5_000) }, { options: choices.slice(5_000) }],
      },
      {
        id: 'effort', type: 'select', currentValue: 'Vendor_Turbo',
        options: [
          { value: 'Vendor_Turbo', name: 'Vendor Turbo', description: 'Native effort' },
          { value: 'none', name: 'None' },
          { value: 'bad effort', name: 'Invalid' },
        ],
      },
    ],
  };
  const legacy = {
    sessionId: 'legacy-catalog',
    models: { availableModels: choices.map(({ value, name }) => ({ modelId: value, name })) },
  };
  assert.ok(Buffer.byteLength(JSON.stringify(grouped)) > 256 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(legacy)) > 256 * 1024);

  const store = makeStore({ section: {
    updatedAt: START,
    agents: { deepseek: { ok: true, fetchedAt: START, models: [{ id: 'old', source: 'deepseek' }] } },
  } });
  const models = makeDiscovery({
    store,
    fetchImpl: null,
    spawnProcess: scriptedSpawn({ ...acpPlan('dsh', grouped), ...acpPlan('kilo', legacy) }).spawnProcess,
  });
  assert.equal(models.list().agents.deepseek, undefined);
  for (const harness of ['deepseek', 'kilo']) {
    const entry = await models.discoverAgent(harness);
    assert.equal(entry.ok, true, entry.error);
    assert.equal(entry.models.length, 10_001);
    assert.equal(entry.models.at(-1).id, 'model-9999');
  }
  const cached = makeDiscovery({ store }).list().agents.deepseek.models.at(-1);
  assert.deepEqual(cached.reasoningEfforts, [
    { id: 'Vendor_Turbo', name: 'Vendor Turbo', description: 'Native effort' },
    { id: 'none', name: 'None', description: null },
  ]);
  assert.equal(cached.defaultReasoningEffort, 'Vendor_Turbo');
});

test('ACP discovery decodes a model name whose UTF-8 bytes span two stdout chunks', async () => {
  const stdout = new EventEmitter();
  const spawnProcess = async () => ({
    stdout,
    on() {},
    kill() {},
    stdin: {
      write(line) {
        const { id, method } = JSON.parse(line);
        const result = method === 'initialize' ? { protocolVersion: 1 } : {
          sessionId: 'utf8-catalog',
          configOptions: [{ id: 'model', type: 'select', options: [{ value: 'model-a', name: '模型' }] }],
        };
        const bytes = Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
        const split = bytes.indexOf(Buffer.from('模')) + 1;
        queueMicrotask(() => {
          if (split === 0) stdout.emit('data', bytes);
          else {
            stdout.emit('data', bytes.subarray(0, split));
            stdout.emit('data', bytes.subarray(split));
          }
        });
      },
    },
  });
  const models = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess });
  const entry = await models.discoverAgent('kilo');
  assert.equal(entry.ok, true, entry.error);
  assert.equal(entry.models[1].name, '模型');
});

test('devin: the plan default row, text-only rows and the current model efforts', async () => {
  // `devin.rs` `probe`: each process takes every other model (Fusion left out: it
  // is listed without efforts), and the answer to its switch is that model's own levels.
  const devin = devinPlan({
    levels: {
      'devin-model-1': devinLevel('Plan_Turbo', ['low', 'high', 'Plan_Turbo']),
      'devin-model-2': devinLevel('high', ['low', 'medium', 'high']),
    },
  });
  const script = scriptedSpawn(devin.plan);
  const models = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: script.spawnProcess });
  const entry = await models.discoverAgent('devin');

  assert.equal(entry.ok, true, entry.error ?? 'devin discovery failed');
  assert.equal(script.calls.length, 2, 'two processes');
  assert.equal(devin.servers.length, 2);
  for (const server of devin.servers) {
    const first = JSON.parse(server.wrote[1]);
    assert.equal(first.method, 'session/new');
    assert.equal(first.params.cwd, path.join(os.tmpdir(), 'agent-hub-devin-discovery'), 'an empty folder of discovery\'s own');
    assert.deepEqual(first.params.mcpServers, []);
    assert.equal(server.sessions, 4, 'four empty sessions');
    assert.equal(server.deleted.length, 4, 'and all four deleted afterwards');
  }
  // Model one is one process's share, model two the other's; none is switched to twice.
  assert.deepEqual(devin.servers.map((server) => server.switches), [[['model', 'devin-model-1']], [['model', 'devin-model-2']]]);
  assert.equal(entry.models[0].description, "Use the model set in Devin (agent.model, or your plan's default)");
  assert.equal(entry.models[1].description, 'Text only');
  assert.deepEqual(entry.models[1].reasoningEfforts.map((effort) => effort.id), ['low', 'high', 'Plan_Turbo'], 'its own levels, not the ones the session opened with');
  assert.equal(entry.models[1].defaultReasoningEffort, 'Plan_Turbo');
  assert.deepEqual(entry.models[2].reasoningEfforts.map((effort) => effort.id), ['low', 'medium', 'high']);
  assert.equal(entry.models[2].defaultReasoningEffort, 'high');
  assert.equal(entry.models[3].id, 'fusion-2');
  assert.deepEqual(entry.models[3].reasoningEfforts, [], 'Fusion is never switched to');
  assert.ok(entry.models.every((model) => model.source === 'devin'));
});

test('devin: a model the account cannot switch to, a server that leaves, and nobody signed in', async () => {
  // A switch that is refused keeps the model's name without efforts.
  const refused = devinPlan({ levels: { 'devin-model-2': devinLevel('high', ['low', 'high']) }, switchError: { 'devin-model-1': { code: 100, message: 'not on your plan' } } });
  const refusedEntry = await makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: scriptedSpawn(refused.plan).spawnProcess }).discoverAgent('devin');
  assert.deepEqual([refusedEntry.ok, refusedEntry.models.map((model) => [model.id, model.reasoningEfforts.length])], [true, [['default', 0], ['devin-model-1', 0], ['devin-model-2', 2], ['fusion-2', 0]]]);
  assert.equal(refused.servers[0].deleted.length + refused.servers[1].deleted.length, 8);

  // The sessions need not answer their deletion: the catalog is ready all the same.
  const silent = devinPlan({ answerDeletes: false });
  const silentEntry = await makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: scriptedSpawn(silent.plan).spawnProcess }).discoverAgent('devin');
  assert.deepEqual([silentEntry.ok, silentEntry.models.length], [true, 4]);

  // One process failing costs nothing while another learned the catalog: its share
  // (model one) is simply listed without efforts.
  const failing = devinPlan({ levels: { 'devin-model-2': devinLevel('high', ['low', 'high']) } });
  let spawns = 0;
  const mixedPlan = {
    devin: () => {
      spawns += 1;
      return spawns > 1 ? failing.plan.devin() : { onWrite: (line, emit) => emit({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'ACP host has not authenticated.' } }) };
    },
  };
  const mixed = await makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: scriptedSpawn(mixedPlan).spawnProcess }).discoverAgent('devin');
  assert.deepEqual([mixed.ok, mixed.models.map((model) => [model.id, model.defaultReasoningEffort])], [true, [['default', null], ['devin-model-1', null], ['devin-model-2', 'high'], ['fusion-2', null]]]);

  // Nobody is signed in (`devin.rs` `session_error`), or a Devin too old for protocol v1.
  const signedOut = devinPlan({ sessionError: { code: -32000, message: 'ACP host has not authenticated.' } });
  const signedOutEntry = await makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: scriptedSpawn(signedOut.plan).spawnProcess }).discoverAgent('devin');
  assert.equal(signedOutEntry.error, 'Devin is not signed in. Run `devin auth login` in a terminal, then send again.');
  const old = devinPlan({ initialize: { protocolVersion: 2 } });
  const oldEntry = await makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: scriptedSpawn(old.plan).spawnProcess }).discoverAgent('devin');
  assert.equal(oldEntry.error, 'This Devin version does not support ACP protocol v1. Update Devin.');
});

test('Hermes console rebind loads exactly the requested session with a scoped loopback bridge', async () => {
  const cwd = path.join(os.tmpdir(), 'project');
  const command = 'hermes';
  const env = { HERMES_HOME: path.join(os.tmpdir(), 'hermes-profile') };
  const threadId = 'local-' + 'a'.repeat(64);
  const token = 'b'.repeat(48);
  const mcpServer = { name: 'agent-hub', type: 'http', url: 'http://127.0.0.1:21042/mcp',
    headers: [{ name: 'Authorization', value: 'Bearer ' + token }], required: true };
  const frames = [];
  let checked = false;
  const script = scriptedSpawn({ [command]: () => ({
    onWrite(line, emit) {
      const frame = JSON.parse(line);
      frames.push(frame);
      if (frame.method === 'initialize') emit({ jsonrpc: '2.0', id: 1, result: {
        protocolVersion: 1, agentInfo: { name: 'hermes-agent' }, agentCapabilities: { loadSession: true },
      } });
      if (frame.method === 'session/load') {
        assert.equal(checked, true);
        emit({ jsonrpc: '2.0', method: 'session/request_permission', id: 'tool-1' });
        emit({ jsonrpc: '2.0', id: 2, result: {} });
      }
    },
  }) });
  const models = makeDiscovery({ store: makeStore(), spawnProcess: script.spawnProcess });
  assert.deepEqual(await models.rebindHermesConsoleMcp({
    threadId, cwd, command, env, mcpServer, assertCurrent() { checked = true; },
  }), { ok: true });
  assert.deepEqual(script.calls[0], { command, args: ['acp'], options: { cwd, env } });
  assert.deepEqual(frames.map(frame => frame.method ?? frame.error?.code), ['initialize', 'session/load', -32601]);
  assert.deepEqual(frames[1].params, { cwd, sessionId: threadId, mcpServers: [{
    name: 'agent-hub', type: 'http', url: mcpServer.url, headers: mcpServer.headers,
  }] });
});

test('Hermes console rebind refuses unsafe transport, changed sessions, and different ACP identities', async () => {
  const cwd = path.join(os.tmpdir(), 'project');
  const command = 'hermes-acp';
  const threadId = 'local-' + 'a'.repeat(64);
  const token = 'b'.repeat(48);
  const mcpServer = { name: 'agent-hub', type: 'http', url: 'http://127.0.0.1:32142/mcp',
    headers: [{ name: 'Authorization', value: 'Bearer ' + token }] };
  let identity = 'unexpected';
  let returnedId = 'local-' + 'c'.repeat(64);
  const frames = [];
  const script = scriptedSpawn({ [command]: () => ({
    onWrite(line, emit) {
      const frame = JSON.parse(line);
      frames.push(frame.method);
      if (frame.method === 'initialize') emit({ id: frame.id, result: {
        protocolVersion: 1, agentInfo: { name: identity }, agentCapabilities: { loadSession: true },
      } });
      if (frame.method === 'session/load') emit({ id: frame.id, result: { sessionId: returnedId } });
    },
  }) });
  const models = makeDiscovery({ store: makeStore(), spawnProcess: script.spawnProcess });
  const options = { cwd, command, threadId, mcpServer };
  assert.equal((await models.rebindHermesConsoleMcp({
    ...options, mcpServer: { ...mcpServer, url: 'http://example.test:32142/mcp' },
  })).ok, false);
  assert.equal((await models.rebindHermesConsoleMcp({ ...options, signal: AbortSignal.abort() })).ok, false);
  assert.equal(script.calls.length, 0);
  assert.equal((await models.rebindHermesConsoleMcp(options)).ok, false);
  assert.deepEqual(script.calls[0].args, []);
  assert.deepEqual(frames.splice(0), ['initialize']);
  identity = 'hermes-agent';
  const stale = await models.rebindHermesConsoleMcp({ ...options, assertCurrent() { throw new Error(token); } });
  assert.equal(stale.ok, false);
  assert.ok(!JSON.stringify(stale).includes(token));
  assert.deepEqual(frames.splice(0), ['initialize']);
  assert.equal((await models.rebindHermesConsoleMcp(options)).ok, false);
  assert.deepEqual(frames.splice(0), ['initialize', 'session/load']);
  returnedId = threadId;
  assert.deepEqual(await models.rebindHermesConsoleMcp(options), { ok: true });
});

test('hermes and antigravity: argv follows the resolved executable', async () => {
  // `hermes-acp` takes no subcommand; the `hermes` CLI needs `acp`.
  const plainHermes = scriptedSpawn(acpPlan('hermes'));
  const first = makeDiscovery({
    store: makeStore(),
    fetchImpl: null,
    spawnProcess: plainHermes.spawnProcess,
    resolveExecutable: async (name) => (name === 'hermes' ? 'C:/bin/hermes.exe' : null),
  });
  const plainEntry = await first.discoverAgent('hermes');
  assert.equal(plainEntry.ok, true, plainEntry.error ?? 'hermes discovery failed');
  assert.equal(plainHermes.calls[0].command, 'hermes');
  assert.deepEqual(plainHermes.calls[0].args, ['acp']);

  const hermesAcp = scriptedSpawn(acpPlan('hermes-acp'));
  const second = makeDiscovery({
    store: makeStore(),
    fetchImpl: null,
    spawnProcess: hermesAcp.spawnProcess,
    resolveExecutable: async (name) => (name === 'hermes-acp' ? 'C:/bin/hermes-acp.exe' : null),
  });
  assert.equal((await second.discoverAgent('hermes')).ok, true);
  assert.equal(hermesAcp.calls[0].command, 'hermes-acp');
  assert.deepEqual(hermesAcp.calls[0].args, []);

  // The standalone ACP server takes no subcommand; the `agy` CLI serves ACP from `acp`.
  const standalone = scriptedSpawn(acpPlan('agy_acp_server'));
  const third = makeDiscovery({
    store: makeStore(),
    fetchImpl: null,
    spawnProcess: standalone.spawnProcess,
    resolveExecutable: async (name) => (name === 'agy_acp_server' ? 'C:/bin/agy_acp_server.exe' : null),
  });
  assert.equal((await third.discoverAgent('antigravity')).ok, true);
  assert.equal(standalone.calls[0].command, 'agy_acp_server');
  assert.deepEqual(standalone.calls[0].args, []);

  const agy = scriptedSpawn(acpPlan('agy'));
  const fourth = makeDiscovery({
    store: makeStore(),
    fetchImpl: null,
    spawnProcess: agy.spawnProcess,
    resolveExecutable: async (name) => (name === 'agy' ? 'C:/bin/agy.cmd' : null),
  });
  assert.equal((await fourth.discoverAgent('antigravity')).ok, true);
  assert.equal(agy.calls[0].command, 'agy');
  assert.deepEqual(agy.calls[0].args, ['acp']);
});


test('explicit Antigravity check opens only a scoped metadata session through the configured CLI', async () => {
  const program = 'C:/fixture/agy.cmd';
  const store = makeStore();
  const writes = [];
  let childClosed = false;
  const planned = scriptedSpawn({
    [program]: () => ({
      onStart(_emit, child) { child.on('exit', () => { childClosed = true; }); },
      onWrite(line, emit) {
        const frame = JSON.parse(line);
        writes.push(frame);
        if (frame.method === 'initialize') {
          emit({ id: 2, result: { sessionId: 'not-our-request' } });
          emit({ id: 1, result: { protocolVersion: 1, authMethods: [{ id: 'cached' }] } });
        }
        if (frame.method === 'session/new') {
          emit({ id: 77, method: 'fs/write_text_file', params: { path: 'ignored', content: 'ignored' } });
          emit({ id: 2, result: { sessionId: 'owned-session', configOptions: ACP_SESSION.configOptions } });
        }
      },
    }),
  });
  const discovery = createModelDiscovery({
    store,
    env: { BASE: 'fixture' },
    executableFor: () => program,
    environmentFor: () => ({ AGY_CHECK_FLAG: 'yes' }),
    fetchImpl: null,
    async resolveExecutable(name, env) {
      assert.equal(name, program);
      assert.equal(env.AGY_CHECK_FLAG, 'yes');
      return name;
    },
    spawnProcess: planned.spawnProcess,
  });
  const answer = await discovery.checkAntigravity();
  assert.deepEqual([answer.installed, answer.acpReady, answer.sessionReady, answer.state], [true, true, true, 'ready']);
  assert.deepEqual(writes.map(({ method, id }) => [method, id]), [['initialize', 1], ['session/new', 2], [undefined, 77]]);
  assert.equal(writes[2].error?.code, -32601);
  const { command, args, options } = planned.calls[0];
  assert.equal(command, program);
  assert.deepEqual(args, ['acp']);
  assert.equal(options.env.AGY_CHECK_FLAG, 'yes');
  assert.equal(writes[1].params.cwd, options.cwd);
  assert.deepEqual(writes[1].params.mcpServers, []);
  assert.equal(fs.existsSync(options.cwd), false, 'remove isolated working directory after the check');
  assert.equal(childClosed, true);
  assert.equal(discovery.list().agents.antigravity.ok, true);
});

test('explicit Antigravity check separates missing, startup, sign-in and metadata session failure', async () => {
  const missing = makeDiscovery({ resolveExecutable: () => null, spawnProcess: () => assert.fail('missing CLI must not spawn') });
  assert.deepEqual(await missing.checkAntigravity(), {
    installed: false, acpReady: false, sessionReady: false, state: 'missing',
    message: '请安装 agy CLI，或选择 Antigravity ACP 服务端程序。',
  });

  const program = 'C:/fixture/agy_acp_server.exe';
  const build = init => makeDiscovery({ resolveExecutable: () => program,
    spawnProcess: scriptedSpawn({ [program]: init }).spawnProcess });
  const responses = (hello, metadata) => () => ({
    onWrite(line, emit) {
      const frame = JSON.parse(line);
      if (frame.method === 'initialize') emit({ id: 1, ...hello });
      if (frame.method === 'session/new') emit({ id: 2, ...metadata });
    },
  });
  const valid = { result: { protocolVersion: 1 } };
  const signIn = { error: { code: -32000, message: 'SECRET-RAW-RPC' } };
  const probes = [
    [responses({ result: { protocolVersion: 2 } }), false, 'startupFailed'],
    [responses(signIn), false, 'authenticationRequired'],
    [responses(valid, signIn), true, 'authenticationRequired'],
    [responses(valid, { error: { code: -32099, message: 'SECRET-RAW-RPC' } }), true, 'sessionFailed'],
    [responses(valid, { result: { sessionId: '' } }), true, 'sessionFailed'],
  ];
  for (const [scenario, acpReady, state] of probes) {
    const result = await build(scenario).checkAntigravity();
    assert.deepEqual([result.installed, result.acpReady, result.sessionReady, result.state], [true, acpReady, false, state]);
    assert.doesNotMatch(JSON.stringify(result), /SECRET-RAW-RPC|C:\/fixture/);
  }
});

test('ACP harnesses: sign-in, no session, a refused handshake and an early exit are short failures', async () => {
  const signIn = scriptedSpawn({
    cline: () => ({
      onWrite(line, emit) {
        const message = JSON.parse(line);
        if (message.method === 'initialize') emit({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } });
        if (message.method === 'session/new') {
          emit({ jsonrpc: '2.0', id: 2, error: { code: -32000, message: 'Authentication is required' } });
        }
      },
    }),
  });
  const first = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: signIn.spawnProcess });
  const entry = await first.discoverAgent('cline');
  assert.equal(entry.ok, false);
  // `cline.rs::SIGN_IN`, the line the reference answers when nobody is signed in.
  assert.equal(entry.error, 'Cline is not signed in. Run `cline auth` in a terminal, then send again.');
  assert.equal(JSON.stringify(entry).includes('Authentication'), false, 'the server\'s own words are not shown');

  const noSession = scriptedSpawn({
    kilo: () => ({
      onWrite(line, emit) {
        const message = JSON.parse(line);
        if (message.method === 'initialize') emit({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } });
        if (message.method === 'session/new') emit({ jsonrpc: '2.0', id: 2, result: { sessionId: '' } });
      },
    }),
  });
  const second = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: noSession.spawnProcess });
  assert.equal((await second.discoverAgent('kilo')).error, 'Kilo model discovery did not return a session ID');

  const refused = scriptedSpawn({
    copilot: () => ({
      onWrite(line, emit) {
        const message = JSON.parse(line);
        emit({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'PRIVATE_TEST_SECRET' } });
      },
    }),
  });
  const third = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: refused.spawnProcess });
  const refusedEntry = await third.discoverAgent('github-copilot');
  assert.equal(refusedEntry.error, 'GitHub Copilot CLI model discovery refused the ACP handshake');
  assert.equal(JSON.stringify(refusedEntry).includes('PRIVATE_TEST_SECRET'), false);

  const exited = scriptedSpawn({
    kilo: () => ({ onStart: (emit, child) => setImmediate(() => child.kill()) }),
  });
  const fourth = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: exited.spawnProcess });
  assert.equal(
    (await fourth.discoverAgent('kilo')).error,
    'Kilo model discovery exited before returning a catalog (ACP initialize)',
  );
});

test('Hermes catalog timeout identifies session creation after a successful ACP handshake', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const methods = [];
  const probe = scriptedSpawn({
    hermes: () => ({
      onWrite(line, emit) {
        const message = JSON.parse(line);
        methods.push(message.method);
        if (message.method === 'initialize') {
          emit({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1 } });
        } else {
          t.mock.timers.tick(60_000);
        }
      },
    }),
  });
  const discovery = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: probe.spawnProcess });
  const result = await discovery.discoverAgent('hermes');
  assert.equal(result.ok, false);
  assert.equal(result.error, 'Hermes Agent model discovery timed out (ACP session/new)');
  assert.deepEqual(methods, ['initialize', 'session/new']);
  assert.equal(probe.calls.length, 1);
});

/* ------------------------------------------------------------- Grok Build */

const GROK_ARGS = ['--no-auto-update', 'agent', 'stdio'];

const GROK_INITIALIZE = {
  protocolVersion: 1,
  authMethods: [{ id: 'cached_token', name: 'Cached token' }],
  _meta: {
    modelState: {
      availableModels: [
        {
          modelId: 'grok-4.1',
          name: 'Grok 4.1',
          description: 'flagship',
          _meta: {
            totalContextTokens: 256_000,
            reasoningEfforts: [
              { id: 'high', label: 'High', description: 'deepest' },
              { id: 'low', label: 'Low' },
              { id: 'medium', label: 'Medium' },
              { id: 'Native_Turbo', label: 'Native Turbo', default: true },
            ],
          },
        },
        { modelId: 'grok-4.1-mini', name: 'Grok 4.1 Mini' },
      ],
    },
  },
};

test('grok: initialize modelState supplies the catalog without a session', async () => {
  const writes = [];
  const script = scriptedSpawn({
    grok: () => ({
      onWrite(line, emit) {
        const message = JSON.parse(line);
        writes.push(message);
        if (message.method === 'initialize') emit({ jsonrpc: '2.0', id: message.id, result: GROK_INITIALIZE });
      },
    }),
  });
  const models = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: script.spawnProcess });
  const entry = await models.discoverAgent('grok');

  assert.equal(entry.ok, true, entry.error ?? 'grok discovery failed');
  assert.deepEqual(script.calls[0].args, GROK_ARGS);
  assert.deepEqual(writes.map((message) => message.method), ['initialize']);
  assert.deepEqual(entry.models.map((model) => model.id), ['default', 'grok-4.1', 'grok-4.1-mini']);
  const flagship = entry.models[1];
  assert.equal(flagship.name, 'Grok 4.1');
  assert.equal(flagship.description, 'flagship');
  assert.equal(flagship.contextWindow, 256_000);
  assert.deepEqual(flagship.reasoningEfforts.map((effort) => effort.id), ['low', 'medium', 'high', 'Native_Turbo']);
  assert.equal(flagship.defaultReasoningEffort, 'Native_Turbo');
  assert.deepEqual(models.list().agents.grok.models[1], flagship);
  assert.deepEqual(entry.models[2].reasoningEfforts, []);
  assert.ok(entry.models.every((model) => model.source === 'grok'));
});

test('grok: without a modelState it falls back to an authenticated metadata session', async () => {
  const first = [];
  const second = [];
  let spawned = 0;
  const base = scriptedSpawn({
    grok: () => {
      spawned += 1;
      const writes = spawned === 1 ? first : second;
      return {
        onWrite(line, emit) {
          const message = JSON.parse(line);
          writes.push(message);
          if (message.method === 'initialize') {
            emit({
              jsonrpc: '2.0',
              id: message.id,
              result: { protocolVersion: 1, authMethods: [{ id: 'cached_token', name: 'Cached token' }] },
            });
          }
          if (message.method === 'authenticate') emit({ jsonrpc: '2.0', id: message.id, result: {} });
          if (message.method === 'session/new') {
            emit({
              jsonrpc: '2.0',
              id: message.id,
              result: {
                sessionId: 'grok-session',
                configOptions: [{
                  id: 'model', category: 'model', type: 'select', currentValue: 'grok-4.1',
                  options: [{ value: 'grok-4.1', name: 'Grok 4.1' }],
                }],
              },
            });
          }
        },
      };
    },
  });
  const models = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: base.spawnProcess });
  const entry = await models.discoverAgent('grok');

  assert.equal(entry.ok, true, entry.error ?? 'grok fallback failed');
  assert.equal(spawned, 2);
  assert.deepEqual(first.map((message) => message.method), ['initialize']);
  // Grok Build refuses sessions without `authenticate` for its cached sign-in.
  assert.deepEqual(second.map((message) => message.method), ['initialize', 'authenticate', 'session/new']);
  assert.equal(second[1].params.methodId, 'cached_token');
  assert.deepEqual(entry.models.map((model) => model.id), ['default', 'grok-4.1']);
});

test('grok: a refused handshake is a short failure', async () => {
  const script = scriptedSpawn({
    grok: () => ({
      onWrite(line, emit) {
        const message = JSON.parse(line);
        emit({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'PRIVATE_TEST_SECRET' } });
      },
    }),
  });
  const models = makeDiscovery({ store: makeStore(), fetchImpl: null, spawnProcess: script.spawnProcess });
  const entry = await models.discoverAgent('grok');
  assert.equal(entry.ok, false);
  assert.equal(entry.error, 'Grok model discovery refused the ACP handshake');
  assert.equal(JSON.stringify(entry).includes('PRIVATE_TEST_SECRET'), false);
});

/* ------------------------------------------------------------ discoverAll */

test('discoverAll fills providers and agents once, in one bounded pass', async () => {
  const clock = fakeClock(START);
  const fetchCalls = [];
  const runCalls = [];
  const providers = [
    PROVIDER,
    { id: 'beta', enabled: true, baseUrl: 'https://beta.example.com', keyEnv: 'BETA_KEY' },
  ];
  const base = scriptedSpawn({
    claude: (_args, emit) => claudeHandlers(emit),
    codex: (_args, emit) => codexHandlers(emit),
    pi: (_args, emit) => ({
      onWrite(line, e) {
        if (JSON.parse(line).type === 'get_available_models') e(PI_MODELS_RESPONSE);
      },
    }),
    omp: (_args, emit) => ({
      onStart: (e) => e({ type: 'ready', supportedProtocolVersions: [1] }),
      onWrite(line, e) {
        if (JSON.parse(line).type === 'get_available_models') e(PI_MODELS_RESPONSE);
      },
    }),
    muse: () => ({
      onWrite(line, emit) {
        const message = JSON.parse(line);
        if (message.method === 'initialize') emit({ jsonrpc: '2.0', id: 1, result: {} });
        if (message.method === 'model/list') {
          emit({ jsonrpc: '2.0', id: 2, result: { models: [{ modelId: 'muse-code-1', displayLabel: 'Muse One' }] } });
        }
      },
    }),
    zcode: () => ({
      onWrite(line, emit) {
        const message = JSON.parse(line);
        if (message.method === 'session/create') emit(ZCODE_SESSION);
      },
    }),
    grok: () => ({
      onWrite(line, emit) {
        const message = JSON.parse(line);
        if (message.method === 'initialize') emit({ jsonrpc: '2.0', id: message.id, result: GROK_INITIALIZE });
      },
    }),
    dsh: acpPlan('dsh').dsh,
    'command-code': acpPlan('command-code')['command-code'],
    cline: acpPlan('cline').cline,
    kilo: acpPlan('kilo').kilo,
    copilot: acpPlan('copilot').copilot,
    mcode: acpPlan('mcode', {
      sessionId: 'minimax',
      configOptions: [{
        id: 'model', category: 'model', type: 'select', currentValue: 'm:minimax:MiniMax-M3:v:',
        options: [
          { value: 'm:minimax:MiniMax-M3:v:', name: 'M3' },
          { value: 'm:custom_provider%3Aprovider-dae323:glm-5.3:v:', name: 'glm-5.3' },
        ],
      }],
    }).mcode,
    devin: devinPlan({ models: [{ value: 'model-a', name: 'Model A' }, { value: 'model-b', name: 'Model B' }] }).plan.devin,
    hermes: acpPlan('hermes').hermes,
    // Antigravity is reached through its standalone ACP server (`providers.rs` `executable_name`).
    [ACP_SERVER]: acpPlan(ACP_SERVER)[ACP_SERVER],
  });
  // Count how many probes are inside a spawn at once: the pass stays bounded.
  let active = 0;
  let peak = 0;
  const spawnProcess = async (command, args, options) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      active -= 1;
    };
    const child = await base.spawnProcess(command, args, options);
    const kill = child.kill?.bind(child);
    child.kill = () => {
      settle();
      return kill?.();
    };
    return child;
  };
  const models = makeDiscovery({
    clock,
    store: makeStore({ providers }),
    secrets: makeSecrets({ ACME_KEY: KEY, BETA_KEY: 'beta-secret' }),
    spawnProcess,
    fetchImpl: async (url) => {
      fetchCalls.push(url);
      return url.includes('beta')
        ? jsonResponse({ models: [{ id: 'beta-1' }] })
        : jsonResponse({ data: [{ id: 'acme-1', name: 'Acme One' }] });
    },
    runCommand: async (command, args) => {
      runCalls.push(command);
      if (command === 'kimi') return { ok: true, code: 0, stdout: KIMI_STDOUT, stderr: '' };
      return { ok: true, code: 0, stdout: 'openai/gpt-5.4' + String.fromCharCode(10), stderr: '' };
    },
  });

  const catalog = await models.discoverAll();
  assert.equal(catalog.updatedAt, START);
  assert.deepEqual(Object.keys(catalog.providers).sort(), ['acme', 'beta']);
  assert.deepEqual(catalog.providers.acme.models.map((model) => model.id), ['acme-1']);
  assert.deepEqual(catalog.providers.beta.models.map((model) => model.id), ['beta-1']);
  assert.deepEqual(catalog.agents.opencode.models.map((model) => model.id), ['openai/gpt-5.4']);
  // Every live catalog lands in the same pass.
  assert.deepEqual(catalog.agents.claude.models.map((model) => model.id), ['default', 'opus', 'sonnet', 'haiku']);
  assert.deepEqual(catalog.agents.codex.models.map((model) => model.id), ['default', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-5.2-codex']);
  assert.equal(catalog.agents.glm.ok, true);
  assert.equal(catalog.agents.mimo.ok, true);
  assert.deepEqual(catalog.agents.kimi.models.map((model) => model.id), [
    'default', 'a', 'kimi-code/k3.1-pro', 'moonshot-ai/kimi-k2.6',
  ]);
  assert.deepEqual(catalog.agents.pi.models.map((model) => model.id), ['default', 'anthropic/claude-sonnet-5', 'openai/gpt-6.2']);
  assert.deepEqual(catalog.agents.omp.models.map((model) => model.id), ['default', 'anthropic/claude-sonnet-5', 'openai/gpt-6.2']);
  assert.deepEqual(catalog.agents.muse.models.map((model) => model.id), ['default', 'muse-code-1']);
  assert.deepEqual(catalog.agents.zcode.models.map((model) => model.id), ['default', 'zcode-flagship', 'zcode-fast']);
  assert.deepEqual(catalog.agents.grok.models.map((model) => model.id), ['default', 'grok-4.1', 'grok-4.1-mini']);
  assert.deepEqual(catalog.agents.minimax.models.map((model) => model.id), ['default', 'm:minimax:MiniMax-M3:v:']);
  for (const id of ['deepseek', 'commandcode', 'cline', 'kilo', 'github-copilot', 'devin', 'hermes', 'antigravity']) {
    assert.equal(catalog.agents[id].ok, true, `${id}: ${catalog.agents[id].error ?? 'not filled'}`);
    assert.deepEqual(catalog.agents[id].models.map((model) => model.id), ['default', 'model-a', 'model-b'], id);
  }
  assert.equal(catalog.agents.harbor.ok, false);
  assert.equal(catalog.agents.harbor.error, 'no verified model source');
  assert.deepEqual(Object.keys(catalog.agents).sort(), CATALOG.map((row) => row.id).sort());

  // No more than three CLI probes run at once; more than one does (it is a pass, not a queue).
  // Devin's probe is two processes (`devin.rs`), so four programs at most.
  assert.ok(peak <= 4, `at most 4 concurrent programs, saw ${peak}`);
  assert.ok(peak > 1, `probes run concurrently, saw ${peak}`);

  assert.equal(fetchCalls.length, 2);
  assert.equal(runCalls.filter((command) => command === 'kimi').length, 1);
  const firstPass = base.calls.length;
  await models.discoverAll();
  assert.equal(fetchCalls.length, 2);
  assert.equal(runCalls.filter((command) => command === 'kimi').length, 1);
  assert.equal(base.calls.length, firstPass);
  await models.discoverAll({ force: true });
  assert.equal(fetchCalls.length, 4);
  assert.equal(runCalls.filter((command) => command === 'kimi').length, 2);
  assert.equal(base.calls.length, firstPass * 2);

  const snapshot = models.list();
  snapshot.providers.acme.models[0].id = 'mutated';
  snapshot.agents.claude.models[0].name = 'mutated';
  snapshot.providers.injected = { ok: true, models: [], fetchedAt: 0, error: null };
  const fresh = models.list();
  assert.equal(fresh.providers.acme.models[0].id, 'acme-1');
  assert.equal(fresh.agents.claude.models[0].name, 'Default');
  assert.equal('injected' in fresh.providers, false);
  assert.equal(fresh.providers.acme.models[0].name, 'Acme One');
});

test('an existing section is reused while its entries are fresh', async () => {
  const section = {
    updatedAt: START,
    providers: {
      acme: { ok: true, models: [{ id: 'cached', name: 'Cached', source: 'api' }], fetchedAt: START, error: null },
    },
    agents: {},
  };
  let calls = 0;
  const models = makeDiscovery({
    store: makeStore({ providers: [PROVIDER], section }),
    secrets: makeSecrets({ ACME_KEY: KEY }),
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({ data: [{ id: 'fresh' }] });
    },
  });
  const entry = await models.discoverProvider('acme');
  assert.deepEqual(entry.models.map((model) => model.id), ['cached']);
  assert.equal(calls, 0);
});

test('a CLI provider with no Base URL falls back to the installed CLI source', async () => {
  let fetches = 0;
  const calls = [];
  const models = makeDiscovery({
    store: makeStore({
      providers: [{ id: 'opencode', agent: 'opencode', enabled: true, baseUrl: '', keyEnv: 'OPENAI_API_KEY' }],
    }),
    fetchImpl: async () => {
      fetches += 1;
      throw new Error('CLI provider must not call /models');
    },
    runCommand: async (command, args) => {
      calls.push({ command, args });
      return { ok: true, code: 0, stdout: 'opencode-go/deepseek-v4.1-flash\nopencode-go/kimi-k3\n', stderr: '' };
    },
  });

  const entry = await models.discoverProvider('opencode');
  assert.equal(entry.ok, true);
  assert.equal(fetches, 0);
  assert.ok(calls.every(call => call.command === 'opencode'));
  assert.deepEqual(calls.map(call => call.args), [['--version'], ['models', '--verbose'], ['models']]);
  assert.deepEqual(entry.models.map((model) => model.id), ['opencode-go/deepseek-v4.1-flash', 'opencode-go/kimi-k3']);
  assert.ok(entry.models.every((model) => model.source === 'opencode'));
  assert.deepEqual(models.list().providers.opencode.models.map((model) => model.id), entry.models.map((model) => model.id));
});

test('a provider with a Base URL but no key falls back to the CLI source too', async () => {
  let fetches = 0;
  const script = scriptedSpawn(CODEX_PLAN);
  const models = makeDiscovery({
    store: makeStore({
      providers: [{ id: 'codex', agent: 'codex', enabled: true, baseUrl: 'https://api.example.com/v1', keyEnv: 'OPENAI_API_KEY' }],
    }),
    spawnProcess: script.spawnProcess,
    fetchImpl: async () => {
      fetches += 1;
      throw new Error('no key must not call /models');
    },
  });

  const entry = await models.discoverProvider('codex');
  assert.equal(entry.ok, true);
  assert.equal(fetches, 0);
  assert.equal(script.calls[0].command, 'codex');
  assert.deepEqual(script.calls[0].args, ['app-server']);
  assert.ok(entry.models.some((model) => model.id === 'gpt-6.2-astra'));
  assert.equal(entry.models.find((model) => model.id === 'gpt-6.2-astra').source, 'codex');
});

test('a CLI provider with no verified source still reports the missing endpoint', async () => {
  const models = makeDiscovery({
    store: makeStore({
      providers: [{ id: 'kimi', agent: 'kimi', enabled: true, baseUrl: '', keyEnv: 'KIMI_KEY' }],
    }),
  });
  const entry = await models.discoverProvider('kimi');
  assert.equal(entry.ok, false);
  assert.equal(entry.error, 'invalid base URL');
});

test('ACP discovery gives its server what the reference gives it: a key saved in the hub, or Cline\'s stored sign-in', async (t) => {
  // deepseek.rs:63-66 and commandcode.rs:55-62 `models` hand the saved key to the
  // process they ask; cline.rs:372-374 gives Cline its stored sign-in.
  const saved = { DEEPSEEK_API_KEY: 'sk-saved-deepseek', COMMAND_CODE_API_KEY: 'cmd-saved' };
  const secrets = {
    source: (name) => (name in saved ? 'saved' : 'none'),
    get: (name) => saved[name] ?? '',
  };
  const none = { source: () => 'none', get: () => '' };
  const ask = async (id, command, overrides) => {
    const script = scriptedSpawn(acpPlan(command));
    const models = makeDiscovery({ spawnProcess: script.spawnProcess, secrets: none, ...overrides });
    return { entry: await models.discoverAgent(id), options: script.calls[0]?.options };
  };

  // A saved key wins over the environment's.
  const both = await ask('deepseek', 'dsh', { secrets, env: { DEEPSEEK_API_KEY: 'sk-from-env' } });
  assert.equal(both.entry.ok, true, both.entry.error);
  assert.deepEqual(both.options, { env: { DEEPSEEK_API_KEY: 'sk-saved-deepseek' } });
  const command = await ask('commandcode', 'command-code', { secrets });
  assert.equal(command.entry.ok, true, command.entry.error);
  assert.deepEqual(command.options, { env: { COMMAND_CODE_API_KEY: 'cmd-saved' } });


  // The environment\'s key reaches the process by inheritance, so nothing is added for it.
  assert.equal((await ask('deepseek', 'dsh', { env: { DEEPSEEK_API_KEY: 'sk-from-env' } })).options, undefined);
  assert.equal((await ask('deepseek', 'dsh')).options, undefined);
  // Nothing saved and nothing in the environment: nothing is added.
  assert.deepEqual((await ask('kilo', 'kilo', { secrets })).options, { env: { KILO_DISABLE_AUTOUPDATE: 'true' } }, 'another harness gets what it always got');

  // A saved key that is no key is refused before anything starts (deepseek.rs:9-17).
  const bad = makeDiscovery({
    spawnProcess: async () => { throw new Error('must not start'); },
    secrets: { source: () => 'saved', get: () => 'a control character' + String.fromCharCode(1) },
  });
  const refused = await bad.discoverAgent('deepseek');
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'Enter a valid API key.');

  // The same answers, straight from the launch table's helper.
  assert.deepEqual(acpDiscoveryEnvironment('commandcode', { baseEnv: { COMMAND_CODE_API_KEY: 'sk-from-env' }, keys: { commandcode: ' cmd-saved ' } }), { env: { COMMAND_CODE_API_KEY: 'cmd-saved' }, redact: ['cmd-saved'] });
  assert.deepEqual(acpDiscoveryEnvironment('commandcode', { baseEnv: {}, keys: {} }), { env: {}, redact: [] });
  assert.deepEqual(acpDiscoveryEnvironment('kilo', { baseEnv: {}, keys: { deepseek: 'sk-x' } }), { env: {}, redact: [] }, 'not its key to give');

  // Cline: with no key in the environment, the sign-in it stored itself is given.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-cline-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const data = path.join(home, '.cline', 'data');
  fs.mkdirSync(path.join(data, 'settings'), { recursive: true });
  fs.writeFileSync(path.join(data, 'settings', 'providers.json'), '{"lastUsedProvider":"openrouter","providers":{"openrouter":{"settings":{"apiKey":"sk-direct","model":"recursive/flint"}}}}');
  const homeEnv = { USERPROFILE: home, HOME: home };
  const cline = await ask('cline', 'cline', { env: homeEnv });
  assert.equal(cline.entry.ok, true, cline.entry.error);
  assert.deepEqual(cline.options, { env: { CLINE_API_KEY: 'sk-direct', CLINE_PROVIDER: 'openrouter', CLINE_MODEL: 'recursive/flint' } });
  const active = path.join(home, 'alternate');
  fs.mkdirSync(path.join(active, 'settings'), { recursive: true });
  fs.writeFileSync(path.join(active, 'settings', 'providers.json'), '{"lastUsedProvider":"openai-compatible","providers":{"openai-compatible":{"settings":{"apiKey":"selected-fixture","model":"gpt-4o"}}}}');
  const configured = await ask('cline', 'cline', { env: homeEnv, environmentFor: () => ({ CLINE_DATA_DIR: active }) });
  assert.equal(configured.entry.ok, true, configured.entry.error);
  assert.deepEqual(configured.options, { env: { CLINE_DATA_DIR: active, CLINE_API_KEY: 'selected-fixture', CLINE_PROVIDER: 'openai-compatible', CLINE_MODEL: 'gpt-4o' } });
  // A key already in the environment is left alone.
  assert.deepEqual((await ask('cline', 'cline', { env: { ...homeEnv, CLINE_API_KEY: 'sk-from-env' } })).options, undefined);
});
