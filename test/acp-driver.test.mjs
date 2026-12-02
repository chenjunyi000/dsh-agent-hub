import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  GROK_SIGN_IN,
  READ_ONLY_PLAN_PREFIX,
  acpConfiguration,
  acpGrokPermissionMode,
  acpTaskMode,
  acpUpdateEvents,
  cachedAuthMethod,
  createAcpProtocol,
  diagnosticFailure,
  kimiWantedMode,
  startAcpTurn,
} from '../src/acp-driver.js';
import { isAcpPermissionCommand, isAcpReadOnlyDiagnostic } from '../src/slash-catalog.js';
import { VERSION } from '../src/version.js';

/*
 * Fixtures are transcribed from the Rust tests of PandaCode 0.3.100
 * (`src-tauri/src/providers/`), each with its file and test function. Where
 * the Rust tests record nothing for a case, the comment says so.
 */

/** acp.rs tests `capabilities()` (acp.rs:1458): an `initialize` result. */
const CAPABILITIES = {
  protocolVersion: 1,
  agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, mcpCapabilities: { http: true } },
};

/** acp.rs tests `metadata()` (acp.rs:1461): a `session/new` result with a model and a mode option. */
const METADATA = {
  sessionId: 'remote',
  configOptions: [
    { id: 'model', category: 'model', type: 'select', currentValue: 'vendor/a', options: [{ value: 'vendor/a', name: 'Model A' }, { value: 'vendor/b', name: 'Model B' }] },
    { id: 'mode', category: 'mode', type: 'select', currentValue: 'build', options: [{ value: 'build', name: 'Build' }, { value: 'plan', name: 'Plan' }] },
  ],
};

/** acp.rs tests `copilot_session()` (acp.rs:1470). */
const COPILOT_SESSION = {
  sessionId: 'copilot-session',
  configOptions: [
    {
      type: 'select', id: 'mode', category: 'mode', currentValue: 'https://agentclientprotocol.com/protocol/session-modes#agent',
      options: [
        { value: 'https://agentclientprotocol.com/protocol/session-modes#agent', name: 'Agent' },
        { value: 'https://agentclientprotocol.com/protocol/session-modes#plan', name: 'Plan' },
        { value: 'https://agentclientprotocol.com/protocol/session-modes#autopilot', name: 'Autopilot' },
      ],
    },
    { type: 'select', id: 'allow_all', category: 'permissions', currentValue: 'off', options: [{ value: 'on' }, { value: 'off' }] },
  ],
  modes: {
    availableModes: [
      { id: 'https://agentclientprotocol.com/protocol/session-modes#agent', name: 'Agent' },
      { id: 'https://agentclientprotocol.com/protocol/session-modes#plan', name: 'Plan' },
      { id: 'https://agentclientprotocol.com/protocol/session-modes#autopilot', name: 'Autopilot' },
    ],
  },
};

/** acp.rs tests `grok_model_state()` (acp.rs:1870): shapes recorded from `grok agent stdio` 1.0.30/1.0.40. */
const GROK_MODEL_STATE = {
  currentModelId: 'grok-4.7',
  availableModels: [
    {
      modelId: 'grok-4.7', name: 'Grok 4.7', description: "SpaceXAI's latest frontier model",
      _meta: {
        totalContextTokens: 500000, supportsReasoningEffort: true, reasoningEffort: 'high',
        reasoningEfforts: [
          { id: 'xhigh', value: 'xhigh', label: 'Extra High', description: 'Maximum reasoning for the hardest tasks.', default: false },
          { id: 'high', value: 'high', label: 'High', description: 'Thorough reasoning and quality. Recommended.', default: true },
          { id: 'medium', value: 'medium', label: 'Medium', description: 'Strong quality with a faster turnaround.', default: false },
          { id: 'low', value: 'low', label: 'Low', description: 'Fastest responses. Best for simple tasks.', default: false },
        ],
      },
    },
    { modelId: 'grok-4.6', name: 'Grok 4.6', description: '', _meta: { totalContextTokens: 256000, supportsReasoningEffort: false } },
    { modelId: 'my-model', name: 'GLM Coding Plan', description: '', _meta: {} },
  ],
};

/** acp.rs tests `grok_capabilities()` (acp.rs:1864). */
const GROK_CAPABILITIES = {
  protocolVersion: 1,
  agentCapabilities: {
    loadSession: true, promptCapabilities: { image: false, audio: false, embeddedContext: true },
    mcpCapabilities: { http: true, sse: true }, sessionCapabilities: { list: {}, resume: {}, close: {} },
  },
  authMethods: [
    { id: 'cached_token', name: 'cached_token', description: 'Cached token from ~/.grok/auth.json' },
    { id: 'grok.com', name: 'Grok', description: 'Sign in with Grok' },
  ],
  _meta: { defaultAuthMethodId: 'cached_token', agentVersion: '1.0.40', modelState: GROK_MODEL_STATE },
};

/** acp.rs tests `grok_session()` (acp.rs:1880). */
const GROK_SESSION = {
  sessionId: '01a0c6e4-07e8-7751-a18f-902b23e7446c',
  models: GROK_MODEL_STATE,
  configOptions: [
    {
      id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'grok-4.7',
      options: [{ value: 'grok-4.7', name: 'Grok 4.7' }, { value: 'grok-4.7-build-fast', name: 'Grok 4.7 Fast' }, { value: 'grok-4.6', name: 'Grok 4.6' }],
    },
    {
      id: 'reasoning_effort', name: 'Reasoning Effort', category: 'thought_level', type: 'select', currentValue: 'high',
      options: [{ value: 'xhigh', name: 'Extra High' }, { value: 'high', name: 'High' }, { value: 'medium', name: 'Medium' }, { value: 'low', name: 'Low' }],
    },
  ],
};

/**
 * An ACP agent over a fake stdio, after `test/jsonrpc-stdio.test.mjs`: every
 * line the driver writes reaches `reply` in a microtask, and the process
 * exits on EOF as real agents do. No real CLI is ever started.
 */
function fakeAgent(reply) {
  const agent = {
    written: [],
    spawnOptions: null,
    say(frame) {
      child.stdout.emit('data', `${JSON.stringify(frame)}\n`);
    },
    exit(code) {
      child.emit('close', code);
    },
    stderr(text) {
      child.stderr.emit('data', text);
    },
  };
  let child;
  agent.spawnImpl = (command, args, options) => {
    agent.spawnOptions = { command, args, options };
    child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = {
      writable: true,
      write(line) {
        const frame = JSON.parse(line);
        agent.written.push(frame);
        queueMicrotask(() => reply(frame, agent));
      },
      end() {
        child.stdin.writable = false;
        setImmediate(() => child.emit('close', 0));
      },
    };
    return child;
  };
  return agent;
}

/**
 * The answers of a cooperative agent: `initialize`, the session,
 * `authenticate` and every settings request succeed, and the prompt answers
 * `prompt`. Whatever `script` returns true for, it has answered itself.
 */
function cooperative({ capabilities = CAPABILITIES, session = METADATA, prompt = { stopReason: 'end_turn' }, script = () => false } = {}) {
  return (frame, agent) => {
    if (script(frame, agent)) return;
    if (frame.method === 'initialize') agent.say({ jsonrpc: '2.0', id: frame.id, result: capabilities });
    else if (['session/new', 'session/load', 'session/resume'].includes(frame.method)) agent.say({ jsonrpc: '2.0', id: frame.id, result: session });
    else if (frame.method === 'session/prompt') agent.say({ jsonrpc: '2.0', id: frame.id, result: prompt });
    else if (frame.id !== undefined) agent.say({ jsonrpc: '2.0', id: frame.id, result: {} });
  };
}

/** A `session/update` notification; `meta` is the `_meta` Grok Build puts on the frame. */
function update(sessionId, value, meta = undefined) {
  return { jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: value }, ...(meta === undefined ? {} : { _meta: meta }) };
}

/** A turn's options, as `engine.js` passes them, on a fake agent. */
function turn(agent, extra = {}) {
  return startAcpTurn({
    harness: 'opencode',
    id: 'turn-1',
    prompt: 'Explain this project',
    cwd: 'D:/w',
    launch: { command: 'opencode', args: ['acp'] },
    sandbox: 'workspace-write',
    spawnImpl: agent.spawnImpl,
    platform: 'linux',
    ...extra,
  });
}

const pick = (object, keys) => Object.fromEntries(keys.map((key) => [key, object[key]]));
const RESULT = ['ok', 'error', 'cancelled', 'timedOut', 'sessionId'];
const writtenMethod = (agent, index) => agent.written.at(index).method;

/** Everything the driver reports, until its iterator ends. */
async function collect(driver) {
  const events = [];
  for (;;) {
    const next = await driver.events.next();
    if (next.done) return { events, end: next.value };
    events.push(next.value);
  }
}

async function until(predicate, message) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(message);
    await new Promise((resolve) => { setTimeout(resolve, 5); });
  }
}

test('Kilo serializes initial session creation per data directory and releases waiting prompts together', async () => {
  const opening = fakeAgent(cooperative({ script: frame => ['session/new', 'session/prompt'].includes(frame.method) }));
  const second = fakeAgent(cooperative({ script: frame => frame.method === 'session/prompt' }));
  const third = fakeAgent(cooperative({ script: frame => frame.method === 'session/prompt' }));
  const cancelled = fakeAgent(cooperative());
  const timed = fakeAgent(cooperative());
  const independent = fakeAgent(cooperative());
  const env = { XDG_DATA_HOME: 'D:/kilo-startup-same-data' };
  const opts = { harness: 'kilo', sandbox: 'read-only', env, launch: { command: 'kilo', args: ['acp'] } };
  const controller = new AbortController();
  const first = collect(turn(opening, opts));
  const stopped = collect(turn(cancelled, { ...opts, signal: controller.signal }));
  const timedOut = collect(turn(timed, { ...opts, timeoutMs: 20 }));
  const secondResult = collect(turn(second, opts));
  const thirdResult = collect(turn(third, opts));
  const otherResult = collect(turn(independent, { ...opts, env: { XDG_DATA_HOME: 'D:/kilo-startup-other-data' } }));
  await until(() => opening.written.some(frame => frame.method === 'session/new'), 'first initialization did not start');
  assert.equal((await otherResult).end.result.ok, true);
  for (const peer of [cancelled, timed, second, third]) assert.equal(peer.spawnOptions, null);
  controller.abort();
  assert.equal((await stopped).end.result.cancelled, true);
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal((await timedOut).end.result.timedOut, true);
  assert.equal(timed.spawnOptions, null);
  const init = opening.written.find(frame => frame.method === 'session/new');
  opening.say({ jsonrpc: '2.0', id: init.id, result: METADATA });
  const peers = [opening, second, third];
  await until(() => peers.every(agent => agent.written.some(frame => frame.method === 'session/prompt')), 'same directory prompts could not overlap');
  for (const agent of peers) {
    const prompts = agent.written.filter(frame => frame.method === 'session/prompt');
    assert.equal(prompts.length, 1);
    agent.say({ jsonrpc: '2.0', id: prompts[0].id, result: { stopReason: 'end_turn' } });
  }
  for (const result of await Promise.all([first, secondResult, thirdResult])) assert.equal(result.end.result.ok, true);
});

test('a Kilo startup failure permits another session without retrying the failed prompt', async () => {
  const first = fakeAgent(cooperative({ script: frame => frame.method === 'session/new' }));
  const second = fakeAgent(cooperative());
  const opts = { harness: 'kilo', sandbox: 'read-only', env: { XDG_DATA_HOME: 'D:/kilo-startup-failure-data' } };
  const failed = collect(turn(first, opts));
  const next = collect(turn(second, opts));
  await until(() => first.written.some(frame => frame.method === 'session/new'), 'first initialization did not start');
  assert.equal(second.spawnOptions, null);
  const init = first.written.find(frame => frame.method === 'session/new');
  first.say({ jsonrpc: '2.0', id: init.id, error: { code: -32603, message: 'Native startup failed' } });
  assert.match((await failed).end.result.error, /Native startup failed/);
  assert.equal((await next).end.result.ok, true);
  assert.equal(first.written.filter(frame => frame.method === 'session/new').length, 1);
  assert.equal(first.written.filter(frame => frame.method === 'session/prompt').length, 0);
  assert.equal(second.written.filter(frame => frame.method === 'session/prompt').length, 1);
});

/* ------------------------------------------------------------------- one turn */

test('a new session, its mode, model and effort, then the prompt and its updates end in end_turn', async () => {
  // The effort option of acp.rs `startup_status_identifies_each_acknowledged_acp_stage` (acp.rs:1620).
  const effort = { id: 'effort', category: 'thought_level', type: 'select', options: [{ value: 'high' }] };
  const updates = [
    // acp.rs `acp_streaming_preserves_boundaries_tools_usage_and_isolation` (acp.rs:2297)
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } },
    // kimi_stream_tests.rs `acp_thought_chunks_surface_as_thinking_events` (kimi_stream_tests.rs:95)
    { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Considering' } },
    // acp.rs `acp_streaming_preserves_boundaries_tools_usage_and_isolation` (acp.rs:2302)
    { sessionUpdate: 'tool_call', toolCallId: 'one', title: 'Read file', status: 'in_progress', rawInput: { path: 'src/main.ts' } },
    // No fixture for this call's update: its shape is kimi_stream_tests.rs:63 of
    // `legacy_acp_separates_text_around_tools_and_ignores_resume_history`, with this call's id.
    { sessionUpdate: 'tool_call_update', toolCallId: 'one', status: 'completed' },
    // providers.rs `usage_uses_current_context_not_cumulative_cost_or_subagent_tokens` (providers.rs:4552)
    { sessionUpdate: 'usage_update', used: 4096, size: 262144 },
    // No fixture in the Rust tests for `plan`, `current_mode_update` and `user_message_chunk`:
    // `Protocol::kimi` (providers.rs:2486) gives `plan` a status line and the other two nothing.
    { sessionUpdate: 'plan', entries: [{ content: 'Read the code', priority: 'high', status: 'pending' }] },
    { sessionUpdate: 'current_mode_update', currentModeId: 'build' },
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'queued' } },
    // slash_command_tests.rs `kimi_early_commands_wait_for_matching_new_session_and_still_sync_before_prompt` (slash_command_tests.rs:121)
    {
      sessionUpdate: 'available_commands_update',
      availableCommands: [{ name: 'fixture-command', description: 'Command from provider', input: { hint: '<message>' } }],
    },
  ];
  const agent = fakeAgent(cooperative({
    script: (frame, me) => {
      // The effort option appears with the model's answer (acp.rs:1651), as recorded from `opencode acp`.
      if (frame.method === 'session/set_config_option' && frame.params.configId === 'model') {
        me.say({ jsonrpc: '2.0', id: frame.id, result: { configOptions: [...METADATA.configOptions, effort] } });
        return true;
      }
      if (frame.method === 'session/prompt') {
        for (const value of updates) me.say(update('remote', value));
        // acp.rs `acp_streaming_preserves_boundaries_tools_usage_and_isolation` (acp.rs:2314)
        me.say({ jsonrpc: '2.0', id: frame.id, result: { stopReason: 'end_turn' } });
        return true;
      }
      return false;
    },
  }));
  const driver = turn(agent, {
    model: 'vendor/b',
    effort: 'high',
    launch: { command: 'opencode', args: ['acp'], env: { OPENCODE_CONFIG_CONTENT: acpConfiguration('auto') } },
  });
  const { events, end } = await collect(driver);

  // acp.rs `opencode_waits_for_mode_model_and_dynamic_effort_before_prompt` (acp.rs:1635): mode, model, effort, then the prompt.
  assert.deepEqual(agent.written, [
    {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'dsh-agent-deck', version: VERSION } },
    },
    { jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: 'D:/w', mcpServers: [] } },
    { jsonrpc: '2.0', id: 3, method: 'session/set_config_option', params: { sessionId: 'remote', configId: 'mode', value: 'build' } },
    { jsonrpc: '2.0', id: 4, method: 'session/set_config_option', params: { sessionId: 'remote', configId: 'model', value: 'vendor/b' } },
    { jsonrpc: '2.0', id: 5, method: 'session/set_config_option', params: { sessionId: 'remote', configId: 'effort', value: 'high' } },
    { jsonrpc: '2.0', id: 6, method: 'session/prompt', params: { sessionId: 'remote', prompt: [{ type: 'text', text: 'Explain this project' }] } },
  ]);
  assert.deepEqual(events, [
    { type: 'session', id: 'remote' },
    { type: 'text', text: 'hello' },
    { type: 'reasoning', text: 'Considering' },
    { type: 'tool-start', callId: 'one', name: 'Read file', input: '{\n  "path": "src/main.ts"\n}' },
    { type: 'tool-end', callId: 'one', name: 'Read file', output: '', isError: false, error: '' },
  ]);
  assert.deepEqual(pick(end.result, RESULT), { ok: true, error: null, cancelled: false, timedOut: false, sessionId: 'remote' });
  assert.equal(end.result.id, 'turn-1');
  assert.equal(end.result.adapter, 'opencode');
  const state = driver.state;
  assert.equal(state.decoded, 5);
  assert.equal(state.textEvents, 1);
  assert.equal(state.toolCalls, 1);
  // ACP reports how full the context is, not a token account, so the engine's usage stays empty.
  assert.equal(state.usage, null);
  assert.deepEqual(state.contextUsage, { usedTokens: 4096, contextWindow: 262144 });
  assert.equal(state.sessionId, 'remote');
  assert.equal(state.stopReason, 'end_turn');
  assert.equal(state.readerErrors, 0);
  assert.deepEqual(state.status, [
    'Starting agent', 'Opening session', 'Applying task mode', 'Applying model settings',
    'Applying reasoning settings', 'Waiting for response', 'Plan updated',
  ]);
  assert.equal(driver.stdout(), '');
  assert.equal(agent.spawnOptions.command, 'opencode');
  assert.deepEqual(agent.spawnOptions.args, ['acp']);
  assert.equal(agent.spawnOptions.options.cwd, 'D:/w');
  const environment = agent.spawnOptions.options.env;
  const pathKey = Object.keys(environment).find((key) => key.toLowerCase() === 'path');
  assert.equal(typeof environment[pathKey], 'string');
  assert.equal(JSON.parse(agent.spawnOptions.options.env.OPENCODE_CONFIG_CONTENT).permission['*'], 'ask');
});

test('ACP attaches HTTP MCP on create and resume, and declines a required unsupported transport', async () => {
  const mcpServer = {
    name: 'agent-hub', type: 'http', url: 'http://127.0.0.1:1234/mcp',
    headers: [{ name: 'Authorization', value: 'Bearer fixture' }], required: true,
  };
  for (const resumeSessionId of [null, 'remote']) {
    const agent = fakeAgent(cooperative());
    const { end } = await collect(turn(agent, { mcpServer, resumeSessionId }));
    assert.equal(end.result.ok, true);
    const method = resumeSessionId ? 'session/load' : 'session/new';
    const { required, ...wire } = mcpServer;
    assert.deepEqual(agent.written.find((frame) => frame.method === method).params.mcpServers, [wire]);
  }
  const capabilities = { ...CAPABILITIES, agentCapabilities: { ...CAPABILITIES.agentCapabilities, mcpCapabilities: {} } };
  const required = fakeAgent(cooperative({ capabilities }));
  assert.match((await collect(turn(required, { mcpServer }))).end.result.error, /HTTP MCP support required/);
  assert.equal(required.written.some((frame) => frame.method === 'session/new'), false);
  const optional = fakeAgent(cooperative({ capabilities }));
  assert.equal((await collect(turn(optional, { mcpServer: { ...mcpServer, required: false } }))).end.result.ok, true);
  assert.deepEqual(optional.written.find((frame) => frame.method === 'session/new').params.mcpServers, []);
});

test('Hermes can register host MCP when its initialization omits the capability field', async () => {
  const mcpServer = {
    name: 'agent-hub', type: 'http', url: 'http://127.0.0.1:1234/mcp',
    headers: [{ name: 'Authorization', value: 'Bearer fixture' }], required: true,
  };
  // Observed with the Hermes v0.23.4 source checkout over stdio.
  const capabilities = {
    protocolVersion: 1,
    agentInfo: { name: 'hermes-agent', version: '0.0.0' },
    agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
  };
  const session = { sessionId: 'remote', modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] } };
  const { required, ...wire } = mcpServer;
  for (const resumeSessionId of [null, 'remote']) {
    const agent = fakeAgent(cooperative({ capabilities, session }));
    assert.equal((await collect(turn(agent, { harness: 'hermes', mcpServer, resumeSessionId }))).end.result.ok, true);
    const method = resumeSessionId ? 'session/resume' : 'session/new';
    assert.deepEqual(agent.written.find((frame) => frame.method === method).params.mcpServers, [wire]);
  }
  const declined = { ...capabilities, agentCapabilities: { ...capabilities.agentCapabilities, mcpCapabilities: { http: false } } };
  const agent = fakeAgent(cooperative({ capabilities: declined, session }));
  assert.match((await collect(turn(agent, { harness: 'hermes', mcpServer }))).end.result.error, /HTTP MCP support required/);
});

test('a resume id takes session/load, or session/resume when the agent can, and an agent that can do neither fails', async () => {
  // acp.rs `resume_uses_capabilities_without_silently_starting_fresh` (acp.rs:2082)
  for (const [agentCapabilities, method] of [
    [CAPABILITIES.agentCapabilities, 'session/load'],
    [{ ...CAPABILITIES.agentCapabilities, sessionCapabilities: { resume: {} } }, 'session/resume'],
  ]) {
    const agent = fakeAgent(cooperative({
      capabilities: { ...CAPABILITIES, agentCapabilities },
      script: (frame, me) => {
        if (frame.method !== 'session/load' && frame.method !== 'session/resume') return false;
        // kimi_stream_tests.rs `legacy_acp_separates_text_around_tools_and_ignores_resume_history` (kimi_stream_tests.rs:52):
        // history replayed before the session answers is not the reply.
        me.say(update('existing', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'history' } }));
        // A bare resumed session: no mode, model or effort is advertised (acp.rs:2213).
        me.say({ jsonrpc: '2.0', id: frame.id, result: { sessionId: 'existing' } });
        return true;
      },
    }));
    const driver = turn(agent, { resumeSessionId: 'existing', sandbox: 'danger-full-access' });
    const { events, end } = await collect(driver);
    assert.equal(writtenMethod(agent, 1), method);
    assert.equal(agent.written[1].params.sessionId, 'existing');
    assert.deepEqual(agent.written[2].params, { sessionId: 'existing', prompt: [{ type: 'text', text: 'Explain this project' }] });
    assert.deepEqual(events, [{ type: 'session', id: 'existing' }]);
    assert.equal(end.result.ok, true);
    assert.equal(end.result.sessionId, 'existing');
    assert.ok(driver.state.status.includes('Restoring session'));
  }
  // acp.rs `antigravity_new_and_resumed_sessions_use_ordinary_windows_cwd` (acp.rs:1442)
  const windows = fakeAgent(cooperative({ session: { sessionId: 'remote' } }));
  await collect(turn(windows, { harness: 'antigravity', resumeSessionId: 'saved-session', sandbox: 'danger-full-access', platform: 'win32', cwd: '\\\\?\\C:\\project' }));
  assert.equal(windows.written[1].params.cwd, 'C:\\project');
  assert.equal(writtenMethod(windows, 1), 'session/load');

  const unsupported = { ...CAPABILITIES, agentCapabilities: { ...CAPABILITIES.agentCapabilities, loadSession: false } };
  const agent = fakeAgent(cooperative({ capabilities: unsupported }));
  const { end } = await collect(turn(agent, { resumeSessionId: 'existing' }));
  assert.match(end.result.error, /cannot resume saved tasks/);
  assert.equal(agent.written.length, 1, 'nothing more is asked of a server that cannot resume');
});

test('a DeepSeek session is saved with the sandbox it ran under, and resumed only while the mode still matches', async () => {
  // deepseek.rs `resumes_only_when_the_saved_sandbox_matches` (deepseek.rs:175); acp.rs:282 and acp.rs:360 (`Protocol::acp`, results 1 and 2).
  const capabilities = { ...CAPABILITIES, agentCapabilities: { ...CAPABILITIES.agentCapabilities, sessionCapabilities: { resume: {} } } };

  // Saved under workspace-write and asked for the same: resumed by its bare id, and reported as saved again.
  const same = fakeAgent(cooperative({ capabilities, session: { sessionId: 'ds-1' } }));
  const kept = turn(same, { harness: 'deepseek', resumeSessionId: 'ds-1#workspace-write', sandbox: 'workspace-write' });
  const keptEnd = await collect(kept);
  assert.equal(writtenMethod(same, 1), 'session/resume');
  assert.equal(same.written[1].params.sessionId, 'ds-1');
  assert.deepEqual(keptEnd.events[0], { type: 'session', id: 'ds-1#workspace-write' });
  assert.equal(keptEnd.end.result.sessionId, 'ds-1#workspace-write');
  assert.equal(same.written[2].params.sessionId, 'ds-1', 'the agent itself is talked to by the bare id');

  // Saved under another access mode: a fresh session starts, and the transcript says why.
  const changed = fakeAgent(cooperative({ capabilities, session: { sessionId: 'ds-2' } }));
  const fresh = turn(changed, { harness: 'deepseek', resumeSessionId: 'ds-1#workspace-write', sandbox: 'read-only' });
  const freshEnd = await collect(fresh);
  assert.equal(writtenMethod(changed, 1), 'session/new');
  assert.equal('sessionId' in changed.written[1].params, false);
  assert.deepEqual(freshEnd.events[0], { type: 'session', id: 'ds-2#read-only' });
  assert.ok(fresh.state.status.includes('Approval mode changed: starting a fresh DeepSeek session'));

  // An id saved before the sandbox was recorded ran under dsh's default.
  const legacy = fakeAgent(cooperative({ capabilities, session: { sessionId: 'ds-3' } }));
  await collect(turn(legacy, { harness: 'deepseek', resumeSessionId: 'ds-old', sandbox: 'workspace-write' }));
  assert.equal(writtenMethod(legacy, 1), 'session/resume');
  assert.equal(legacy.written[1].params.sessionId, 'ds-old');

  // Any other harness saves and reports the bare id.
  const other = fakeAgent(cooperative({ capabilities, session: { sessionId: 'oc-1' } }));
  const otherEnd = await collect(turn(other, { resumeSessionId: 'oc-1', sandbox: 'workspace-write' }));
  assert.deepEqual(otherEnd.events[0], { type: 'session', id: 'oc-1' });
  assert.equal(otherEnd.end.result.sessionId, 'oc-1');
});

test('a stop sends session/cancel and ends the turn cancelled', async () => {
  const controller = new AbortController();
  let promptId = null;
  const agent = fakeAgent(cooperative({
    // The prompt is not answered until the stop comes for it.
    script: (frame, me) => {
      if (frame.method === 'session/prompt') {
        promptId = frame.id;
        me.say(update('remote', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'so far' } }));
        return true;
      }
      if (frame.method === 'session/cancel') {
        // Recorded Kimi Code 0.26 cancel answer (acp.rs:2588 of
        // `steers_before_the_first_prompt_wait_and_cancelled_turns_fail_them`); a stopped run does not read it.
        me.say({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'cancelled' } });
        me.exit(0);
        return true;
      }
      return false;
    },
  }));
  const driver = turn(agent, { signal: controller.signal });
  const collected = collect(driver);
  await until(() => promptId !== null && driver.state.textEvents === 1, 'the prompt was not sent');
  // `engine.js` cancels the driver once the abort is seen.
  assert.equal(driver.cancel(), true);
  controller.abort();
  const { events, end } = await collected;

  // `Protocol::cancel` (providers.rs:2044): a notification.
  assert.deepEqual(agent.written.at(-1), { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'remote' } });
  assert.deepEqual(events, [{ type: 'session', id: 'remote' }, { type: 'text', text: 'so far' }]);
  assert.deepEqual(pick(end.result, RESULT), { ok: false, error: 'cancelled', cancelled: true, timedOut: false, sessionId: 'remote' });
  assert.ok(driver.state.status.includes('Stopping agent'));
  assert.equal(driver.state.error, null);
  assert.equal(driver.cancel(), false);

  // An agent that ignores the cancel gets the run loop's grace to settle, then its process tree is stopped.
  const silent = fakeAgent(cooperative({ script: (frame) => frame.method === 'session/prompt' || frame.method === 'session/cancel' }));
  const slow = turn(silent, { stopGraceMs: 40, finishGraceMs: 40 });
  const pending = collect(slow);
  await until(() => silent.written.some((frame) => frame.method === 'session/prompt'), 'the prompt was not sent');
  assert.equal(slow.cancel(), true);
  const { end: waited } = await pending;
  assert.deepEqual(pick(waited.result, RESULT), { ok: false, error: 'cancelled', cancelled: true, timedOut: false, sessionId: 'remote' });
});

test('refusal and max_tokens end the turn as end_turn does; the agent cancelling it ends it cancelled', async () => {
  // No fixture: the Rust tests record only `end_turn` and `cancelled` answers. `Protocol::kimi`
  // (providers.rs:2434) ends the run on any result, and `acp_turn_end` (acp.rs:1278) tells only `cancelled` apart.
  for (const stopReason of ['end_turn', 'refusal', 'max_tokens', 'some_new_reason']) {
    const agent = fakeAgent(cooperative({ prompt: { stopReason } }));
    const { events, end } = await collect(turn(agent));
    assert.deepEqual(pick(end.result, RESULT), { ok: true, error: null, cancelled: false, timedOut: false, sessionId: 'remote' }, stopReason);
    assert.deepEqual(events, [{ type: 'session', id: 'remote' }], stopReason);
  }
  // Recorded Kimi Code 0.26 cancel answer (acp.rs:2588 of `steers_before_the_first_prompt_wait_and_cancelled_turns_fail_them`).
  const agent = fakeAgent(cooperative({ prompt: { stopReason: 'cancelled' } }));
  const { events, end } = await collect(turn(agent));
  assert.deepEqual(pick(end.result, RESULT), { ok: false, error: 'cancelled', cancelled: true, timedOut: false, sessionId: 'remote' });
  assert.deepEqual(events, [{ type: 'session', id: 'remote' }]);
});

test('an authentication error at session/new names the sign-in, and any other error its stage and cause', async () => {
  const refused = (error) => (frame, me) => {
    if (frame.method !== 'session/new') return false;
    me.say({ jsonrpc: '2.0', id: frame.id, error });
    return true;
  };
  // acp.rs `readiness_distinguishes_startup_authentication_and_session_failures` (acp.rs:1396)
  const generic = fakeAgent(cooperative({ script: refused({ code: -32000, message: 'Login required' }) }));
  const first = turn(generic, { harness: 'antigravity' });
  const { events, end } = await collect(first);
  assert.equal(end.result.error, 'antigravity requires authentication. Sign in using its own CLI or official extension, then retry.');
  assert.deepEqual(events.map((event) => event.type), ['error']);
  assert.equal(first.state.error, end.result.error);
  assert.equal(end.result.ok, false);
  assert.equal(end.result.sessionId, null);

  // acp.rs `copilot_authentication_errors_name_its_login_command` (acp.rs:1587)
  const copilot = fakeAgent(cooperative({ script: refused({ code: -32000, message: 'Unauthorized' }) }));
  const second = await collect(turn(copilot, { harness: 'github-copilot' }));
  assert.match(second.end.result.error, /copilot login/);
  // `kilo.rs` SIGN_IN: the same code, the harness's own line.
  const kilo = fakeAgent(cooperative({ script: refused({ code: -32000, message: 'Unauthorized' }) }));
  const third = await collect(turn(kilo, { harness: 'kilo', sandbox: 'read-only' }));
  assert.match(third.end.result.error, /kilo auth login/);

  // acp.rs `acp_errors_preserve_structured_cause_without_serializing_opaque_data` (acp.rs:1355)
  const structured = fakeAgent(cooperative({
    script: refused({
      code: -32603, message: 'Internal error',
      data: { message: 'ValueError: invalid working directory', apiKey: 'fixture-secret', stack: 'private opaque metadata' },
    }),
  }));
  const fourth = await collect(turn(structured, { harness: 'antigravity' }));
  assert.equal(fourth.end.result.error, 'antigravity: ACP session creation or resume: Internal error\nValueError: invalid working directory');

  // acp.rs `readiness_distinguishes_startup_authentication_and_session_failures` (acp.rs:1395)
  const old = fakeAgent(cooperative({ capabilities: { protocolVersion: 2 } }));
  const fifth = await collect(turn(old, { harness: 'antigravity' }));
  assert.equal(fifth.end.result.error, 'This harness does not support ACP protocol v1.');
});

test('Grok Build authenticates with its cached method before any session call', async () => {
  // acp.rs `grok_authenticates_with_cached_credentials_then_sets_model_and_effort_before_prompting` (acp.rs:1904)
  const agent = fakeAgent(cooperative({ capabilities: GROK_CAPABILITIES, session: GROK_SESSION }));
  const { end } = await collect(turn(agent, { harness: 'grok', model: 'grok-4.7-build-fast', effort: 'medium' }));
  assert.deepEqual(agent.written.map((frame) => frame.method), [
    'initialize', 'authenticate', 'session/new', 'session/set_config_option', 'session/set_config_option', 'session/prompt',
  ]);
  assert.deepEqual(agent.written[1].params, { methodId: 'cached_token' });
  assert.deepEqual(agent.written[2].params, { cwd: 'D:/w', mcpServers: [] });
  assert.deepEqual(agent.written[3].params, { sessionId: GROK_SESSION.sessionId, configId: 'model', value: 'grok-4.7-build-fast' });
  assert.deepEqual(agent.written[4].params, { sessionId: GROK_SESSION.sessionId, configId: 'reasoning_effort', value: 'medium' });
  assert.equal(end.result.ok, true);

  // acp.rs `grok_plan_mode_prefixes_the_prompt_and_declines_state_changing_permissions` (acp.rs:1951): no plan mode over ACP.
  for (const [sandbox, prefixed] of [['read-only', true], ['workspace-write', false]]) {
    const planned = fakeAgent(cooperative({ capabilities: GROK_CAPABILITIES, session: GROK_SESSION }));
    const { end: run } = await collect(turn(planned, { harness: 'grok', sandbox }));
    const text = planned.written.at(-1).params.prompt[0].text;
    assert.equal(run.result.ok, true);
    assert.equal(text.startsWith(READ_ONLY_PLAN_PREFIX), prefixed, sandbox);
    assert.ok(text.endsWith('Explain this project'));
    // The default model and effort go straight to the prompt (acp.rs `grok_ready`, acp.rs:1891).
    assert.equal(writtenMethod(planned, 3), 'session/prompt');
  }

  // acp.rs `grok_reports_context_usage_from_frame_metadata_and_follows_model_switches` (acp.rs:1974)
  // and `grok_thoughts_surface_as_one_reasoning_status_per_stretch` (acp.rs:1998)
  const session = GROK_SESSION.sessionId;
  const chunk = (text, total) => update(session, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }, { totalTokens: total });
  const thought = update(session, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'The user' } });
  const observed = fakeAgent(cooperative({
    capabilities: GROK_CAPABILITIES,
    session: GROK_SESSION,
    script: (frame, me) => {
      if (frame.method !== 'session/prompt') return false;
      me.say(thought);
      me.say(thought);
      me.say(chunk('OK', 2281));
      me.say({ jsonrpc: '2.0', method: '_x.ai/session_notification', params: { sessionId: session, update: { sessionUpdate: 'model_changed', model_id: 'grok-4.6', reasoning_effort: 'high' } } });
      me.say(chunk('.', 4000));
      // acp.rs:1992, trimmed to what the reference reads.
      me.say({ jsonrpc: '2.0', id: frame.id, result: { stopReason: 'end_turn', _meta: { totalTokens: 27703, modelId: 'grok-4.7' } } });
      return true;
    },
  }));
  const driver = turn(observed, { harness: 'grok' });
  const { events } = await collect(driver);
  assert.deepEqual(events.filter((event) => event.type === 'text'), [{ type: 'text', text: 'OK' }, { type: 'text', text: '.' }]);
  assert.deepEqual(events.filter((event) => event.type === 'reasoning').map((event) => event.text), ['The user', 'The user']);
  assert.equal(driver.state.status.filter((line) => line === 'Reasoning').length, 1);
  assert.deepEqual(driver.state.contextUsage, { usedTokens: 27703, contextWindow: 256000 });

  // acp.rs `grok_without_cached_credentials_or_with_a_failed_authenticate_asks_to_sign_in` (acp.rs:1934)
  const signedOut = { ...GROK_CAPABILITIES, authMethods: [{ id: 'grok.com', name: 'Grok' }], _meta: { ...GROK_CAPABILITIES._meta, defaultAuthMethodId: null } };
  const noCredentials = fakeAgent(cooperative({ capabilities: signedOut }));
  const { end: first } = await collect(turn(noCredentials, { harness: 'grok' }));
  assert.equal(first.result.error, GROK_SIGN_IN);
  assert.equal(noCredentials.written.length, 1, 'no session is asked of a signed-out agent');
  const expired = fakeAgent(cooperative({
    capabilities: GROK_CAPABILITIES,
    script: (frame, me) => {
      if (frame.method !== 'authenticate') return false;
      me.say({ jsonrpc: '2.0', id: frame.id, error: { code: -32603, message: 'token expired' } });
      return true;
    },
  }));
  const { end: second } = await collect(turn(expired, { harness: 'grok' }));
  assert.equal(second.result.error, GROK_SIGN_IN);
});

test("the agent's requests are answered by handleRequest, or with -32601 without one", async () => {
  // acp.rs `readiness_declines_agent_requests_without_authentication_or_prompts` (acp.rs:1423): a write that must not run.
  const fsWrite = { jsonrpc: '2.0', id: 90, method: 'fs/write_text_file', params: { path: 'unused', content: 'must not write' } };
  // acp.rs tests `permission()` (acp.rs:2226), declined as
  // `acp_approvals_wait_in_standard_and_auto_edit_modes_and_cancel_foreign_requests` (acp.rs:2230) declines it.
  const permission = {
    jsonrpc: '2.0', id: 'p1', method: 'session/request_permission',
    params: {
      sessionId: 'remote', toolCall: { title: 'Run command', kind: 'execute' },
      options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }],
    },
  };
  const script = (frame, me) => {
    if (frame.method !== 'session/prompt') return false;
    me.say(fsWrite);
    me.say(permission);
    setImmediate(() => me.say({ jsonrpc: '2.0', id: frame.id, result: { stopReason: 'end_turn' } }));
    return true;
  };
  const answers = (agent) => agent.written.filter((frame) => frame.id === 90 || frame.id === 'p1');
  const notFound = (id, method) => ({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } });
  const declined = [notFound(90, 'fs/write_text_file'), notFound('p1', 'session/request_permission')];

  const bare = fakeAgent(cooperative({ script }));
  const { end } = await collect(turn(bare));
  assert.equal(end.result.ok, true);
  assert.deepEqual(answers(bare), declined);

  const seen = [];
  const handled = fakeAgent(cooperative({ script }));
  const second = turn(handled, {
    handleRequest: async (method, params, protocol) => {
      seen.push([method, params.sessionId, protocol.sessionId, protocol.mode]);
      return method === 'session/request_permission' ? { outcome: { outcome: 'selected', optionId: 'no' } } : undefined;
    },
  });
  const { end: answered } = await collect(second);
  assert.equal(answered.result.ok, true);
  assert.deepEqual(answers(handled), [
    notFound(90, 'fs/write_text_file'),
    { jsonrpc: '2.0', id: 'p1', result: { outcome: { outcome: 'selected', optionId: 'no' } } },
  ]);
  assert.deepEqual(seen, [['fs/write_text_file', undefined, 'remote', 'auto'], ['session/request_permission', 'remote', 'remote', 'auto']]);
  assert.equal(second.state.handlerErrors, 0);

  const failing = fakeAgent(cooperative({ script }));
  const third = turn(failing, {
    handleRequest() {
      throw new Error('EACCES');
    },
  });
  await collect(third);
  assert.deepEqual(answers(failing), declined);
  assert.equal(third.state.handlerErrors, 2);
});

/* ---------------------------------------------------------- the update mapping */

test('acpUpdateEvents keeps a tool card across sparse updates, and shows nothing for a buffered argument fragment', () => {
  // providers.rs `kimi_sparse_updates_preserve_input_and_replace_cumulative_content` (providers.rs:4950)
  const protocol = createAcpProtocol({ prompted: true });
  assert.deepEqual(acpUpdateEvents({
    sessionUpdate: 'tool_call', toolCallId: '1:t1', title: 'Read', status: 'pending',
    content: [{ type: 'content', content: { type: 'text', text: '{"path":' } }],
  }, protocol), [{ type: 'tool-start', callId: '1:t1', name: 'Read', input: '{"path":' }]);
  assert.deepEqual(acpUpdateEvents({
    sessionUpdate: 'tool_call_update', toolCallId: '1:t1', status: 'in_progress',
    content: [{ type: 'content', content: { type: 'text', text: '{"path":"/tmp/a' } }],
  }, protocol), [], 'argument fragments stay native until a complete input or result');
  const complete = acpUpdateEvents({
    sessionUpdate: 'tool_call_update', toolCallId: '1:t1', status: 'in_progress', rawInput: { path: '/tmp/a.txt' },
    content: [{ type: 'content', content: { type: 'text', text: '{"path":"/tmp/a.txt"}' } }],
  }, protocol);
  assert.equal(complete.length, 1);
  assert.equal(complete[0].type, 'tool-start');
  assert.equal(complete[0].input, '{\n  "path": "/tmp/a.txt"\n}');
  const progress = acpUpdateEvents({ sessionUpdate: 'tool_call_update', toolCallId: '1:t1', title: 'Reading a.txt' }, protocol);
  assert.equal(progress.length, 1);
  assert.equal(progress[0].name, 'Reading a.txt');
  assert.ok(protocol.tools.get('1:t1').input.includes('/tmp/a.txt'));
  const done = {
    sessionUpdate: 'tool_call_update', toolCallId: '1:t1', status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: 'file contents' } }],
  };
  assert.deepEqual(acpUpdateEvents(done, protocol), [
    { type: 'tool-end', callId: '1:t1', name: 'Reading a.txt', output: 'file contents', isError: false, error: '' },
  ]);
  assert.deepEqual(acpUpdateEvents(done, protocol), []);
  assert.equal(protocol.state.toolCalls, 1);
  assert.equal(protocol.state.readerErrors, 0);
});

test('acpUpdateEvents reads the frames recorded from Kilo, and a sparse structured result', () => {
  // kilo.rs `recorded_tool_text_and_usage_frames_use_the_shared_stream` (kilo.rs:238), recorded from Kilo 7.3.41.
  const protocol = createAcpProtocol({ prompted: true });
  assert.deepEqual(acpUpdateEvents({
    sessionUpdate: 'tool_call', toolCallId: 'call_smoke', title: 'bash', kind: 'execute', status: 'pending', locations: [], rawInput: {},
  }, protocol), [{ type: 'tool-start', callId: 'call_smoke', name: 'bash', input: '{}', writePaths: [] }]);
  const completed = acpUpdateEvents({
    sessionUpdate: 'tool_call_update', toolCallId: 'call_smoke', status: 'completed', kind: 'execute', title: 'Harmless integration smoke test',
    rawInput: { command: 'echo kilo-smoke', description: 'Harmless integration smoke test' },
    content: [{ type: 'content', content: { type: 'text', text: 'kilo-smoke\r\n' } }],
    rawOutput: { output: 'kilo-smoke\r\n', metadata: { exit: 0, truncated: false } },
  }, protocol);
  assert.equal(completed.length, 1);
  assert.deepEqual(pick(completed[0], ['type', 'callId', 'name', 'isError', 'error']), {
    type: 'tool-end', callId: 'call_smoke', name: 'Harmless integration smoke test', isError: false, error: '',
  });
  assert.equal(completed[0].output, 'kilo-smoke\r\n');
  assert.equal(protocol.tools.get('call_smoke').input, '{\n  "command": "echo kilo-smoke",\n  "description": "Harmless integration smoke test"\n}');
  assert.deepEqual(acpUpdateEvents({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Kilo smoke complete.' } }, protocol), [
    { type: 'text', text: 'Kilo smoke complete.' },
  ]);
  assert.deepEqual(acpUpdateEvents({ sessionUpdate: 'usage_update', used: 0, size: 100000, cost: { amount: 0, currency: 'USD' } }, protocol), []);
  assert.deepEqual(protocol.state.contextUsage, { usedTokens: 0, contextWindow: 100000 });

  // providers.rs `structured_tool_outputs_are_bounded_and_omit_binary_metadata` (providers.rs:4999), its ACP half.
  const sparse = acpUpdateEvents({
    sessionUpdate: 'tool_call_update', toolCallId: 'sparse', status: 'completed', rawOutput: { stdout: 'command output', exitCode: 0 },
  }, protocol);
  assert.deepEqual(sparse.map((event) => event.type), ['tool-start', 'tool-end']);
  assert.ok(sparse[1].output.includes('command output'));
  const late = acpUpdateEvents({
    sessionUpdate: 'tool_call_update', toolCallId: 'sparse',
    content: [{ type: 'content', content: { type: 'text', text: 'final output' } }],
  }, protocol);
  assert.equal(late.at(-1).output, 'final output');
  assert.equal(protocol.tools.get('sparse').input, '');
});

test('acpUpdateEvents keeps the files an edit writes with its card, and marks a failed call', () => {
  // providers.rs `provider_write_provenance_survives_sparse_completions_and_large_arguments` (providers.rs:4829), its ACP half.
  const protocol = createAcpProtocol({ prompted: true });
  assert.deepEqual(acpUpdateEvents({
    sessionUpdate: 'tool_call', toolCallId: 'edit', title: 'Editing source', kind: 'edit', status: 'in_progress',
  }, protocol), [{ type: 'tool-start', callId: 'edit', name: 'Editing source', input: '', writePaths: [] }]);
  const paths = acpUpdateEvents({
    sessionUpdate: 'tool_call', toolCallId: 'edit', status: 'in_progress',
    locations: [{ path: 'source.rs', line: 1 }], rawInput: { path: 'source.rs' },
  }, protocol);
  assert.deepEqual(paths[0].writePaths, ['source.rs']);
  assert.deepEqual(acpUpdateEvents({ sessionUpdate: 'tool_call_update', toolCallId: 'edit', kind: 'edit', status: 'completed' }, protocol), [
    { type: 'tool-end', callId: 'edit', name: 'Editing source', output: '', isError: false, error: '', writePaths: ['source.rs'] },
  ]);
  // No fixture for a failed ACP call: `kimi_tool` (providers.rs:1909) maps `failed` as the mirror of `completed`.
  assert.deepEqual(acpUpdateEvents({
    sessionUpdate: 'tool_call_update', toolCallId: 'edit', status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'EACCES: source.rs' } }],
  }, protocol), [
    { type: 'tool-end', callId: 'edit', name: 'Editing source', output: 'EACCES: source.rs', isError: true, error: 'EACCES: source.rs', writePaths: ['source.rs'] },
  ]);
});

test('acpUpdateEvents lets only this session\'s text and thoughts through, and only once the prompt was sent', () => {
  // kimi_stream_tests.rs `foreign_sessions_nontext_content_and_thoughts_do_not_become_answer_text` (kimi_stream_tests.rs:72)
  const protocol = createAcpProtocol({ prompted: true });
  assert.deepEqual(acpUpdateEvents({ sessionUpdate: 'agent_message_chunk', content: { type: 'image', data: 'AA==' } }, protocol), []);
  assert.deepEqual(acpUpdateEvents({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'internal thought' } }, protocol), [
    { type: 'reasoning', text: 'internal thought' },
  ]);
  // A thought is only text; a message chunk may also come without a type.
  assert.deepEqual(acpUpdateEvents({ sessionUpdate: 'agent_thought_chunk', content: { type: 'image', data: 'AA==' } }, protocol), []);
  assert.deepEqual(acpUpdateEvents({ sessionUpdate: 'agent_message_chunk', content: { text: 'untyped' } }, protocol), [{ type: 'text', text: 'untyped' }]);
  assert.deepEqual(acpUpdateEvents({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '' } }, protocol), []);
  assert.deepEqual(acpUpdateEvents({ sessionUpdate: 'something_new', content: 'x' }, protocol), []);
  assert.deepEqual(acpUpdateEvents(null, protocol), []);
  assert.equal(protocol.state.readerErrors, 0);
  // kimi_stream_tests.rs `legacy_acp_separates_text_around_tools_and_ignores_resume_history` (kimi_stream_tests.rs:52):
  // before the prompt, a chunk is replayed history.
  assert.deepEqual(acpUpdateEvents({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'history' } }, createAcpProtocol()), []);
  // providers.rs `usage_uses_current_context_not_cumulative_cost_or_subagent_tokens` (providers.rs:4557): a malformed figure.
  assert.deepEqual(acpUpdateEvents({ sessionUpdate: 'usage_update', used: -1, size: 262144 }, protocol), []);
  assert.deepEqual(acpUpdateEvents({ sessionUpdate: 'usage_update', used: 4096, size: 0 }, protocol), []);
  assert.deepEqual(acpUpdateEvents({ sessionUpdate: 'usage_update', used: 4096, size: 262144 }, protocol), []);
  assert.deepEqual(protocol.state.contextUsage, { usedTokens: 4096, contextWindow: 262144 });
  // No fixture for a diff in an ACP tool's content: `content_preview` (providers.rs:409) is what reads one.
  const diff = acpUpdateEvents({
    sessionUpdate: 'tool_call_update', toolCallId: 'edit', status: 'completed',
    content: [{ type: 'diff', path: 'src/main.rs', oldText: 'let a = 1;', newText: 'let a = 2;' }],
  }, createAcpProtocol({ prompted: true }));
  assert.equal(diff.at(-1).output, 'src/main.rs\n--- Before\nlet a = 1;\n+++ After\nlet a = 2;');
});

/* ---------------------------------------------------------------- session setup */

test('a harness without a plan mode runs in its own mode with the plan prefix, unless that mode approves more', async () => {
  // acp.rs `a_generic_harness_without_the_selected_mode_runs_in_its_own_mode` (acp.rs:2135), issue #269.
  const own = (currentModeId, name = currentModeId) => ({ sessionId: 'remote', modes: { currentModeId, availableModes: [{ id: currentModeId, name }] } });
  const planned = fakeAgent(cooperative({ session: own('agent', 'Agent') }));
  const driver = turn(planned, { harness: 'antigravity', sandbox: 'read-only' });
  const { end } = await collect(driver);
  assert.equal(end.result.ok, true);
  assert.equal(writtenMethod(planned, 2), 'session/prompt');
  assert.ok(planned.written[2].params.prompt[0].text.startsWith(READ_ONLY_PLAN_PREFIX));
  assert.ok(planned.written[2].params.prompt[0].text.endsWith('Explain this project'));
  assert.ok(driver.state.status.includes('This harness has no Plan mode; it runs in its Agent mode, and PandaCode asks for a plan and declines changes.'));

  // acp.rs:2184: the same fallback when the harness advertises its modes as a mode option.
  const optioned = fakeAgent(cooperative({
    session: { sessionId: 'remote', configOptions: [{ id: 'mode', category: 'mode', type: 'select', currentValue: 'agent', options: [{ value: 'agent', name: 'Agent' }] }] },
  }));
  const second = turn(optioned, { harness: 'antigravity', sandbox: 'read-only' });
  await collect(second);
  assert.ok(optioned.written[2].params.prompt[0].text.startsWith(READ_ONLY_PLAN_PREFIX));
  assert.ok(second.state.status.some((line) => line.includes('no Plan mode; it runs in its Agent mode')));

  // acp.rs:2198: its own mode never approves more than the task allows; Accept edits runs in its own mode with a note (acp.rs:2175).
  for (const [sandbox, current, fails] of [
    ['read-only', 'autoEdit', true],
    ['workspace-write', 'accept-edits', false],
    ['workspace-write', 'bypassPermissions', true],
    ['danger-full-access', 'yolo', false],
  ]) {
    const agent = fakeAgent(cooperative({ session: own(current) }));
    const run = turn(agent, { harness: 'antigravity', sandbox });
    const { end: outcome } = await collect(run);
    assert.equal(outcome.result.ok, !fails, `${sandbox} in ${current}`);
    if (fails) {
      assert.match(outcome.result.error, /approves more than/);
      assert.equal(agent.written.length, 2, 'no prompt is sent');
    } else {
      assert.equal(agent.written.at(-1).params.prompt[0].text, 'Explain this project');
    }
  }
  // acp.rs:2208: with no mode information at all the run fails rather than guess.
  const bare = fakeAgent(cooperative({ session: { sessionId: 'remote' } }));
  const { end: guessed } = await collect(turn(bare, { harness: 'antigravity', sandbox: 'read-only' }));
  assert.match(guessed.result.error, /does not advertise a read-only planning mode/);
  // acp.rs:2220: a harness whose mode is its approval policy fails rather than widen access.
  const buildOnly = fakeAgent(cooperative({ session: { sessionId: 'remote', modes: { availableModes: [{ id: 'build' }] } } }));
  const { end: widened } = await collect(turn(buildOnly, { sandbox: 'read-only' }));
  assert.match(widened.result.error, /does not advertise the selected task mode/);
});

test('GitHub Copilot CLI and Hermes select the modes their fixtures record', async () => {
  // acp.rs `copilot_initializes_via_acp_and_applies_only_advertised_mode_and_permission_values` (acp.rs:1483)
  for (const [sandbox, suffix, allowAll] of [['read-only', '#plan', 'off'], ['danger-full-access', '#agent', 'on']]) {
    const agent = fakeAgent(cooperative({ session: COPILOT_SESSION }));
    const driver = turn(agent, { harness: 'github-copilot', sandbox });
    const { end } = await collect(driver);
    const settings = agent.written.filter((frame) => frame.method === 'session/set_config_option').map((frame) => frame.params);
    assert.equal(settings[0].configId, 'mode');
    assert.ok(settings[0].value.endsWith(suffix));
    assert.deepEqual(pick(settings[1], ['configId', 'value']), { configId: 'allow_all', value: allowAll });
    assert.equal(writtenMethod(agent, -1), 'session/prompt');
    assert.equal(end.result.ok, true);
    assert.deepEqual(driver.state.status, ['Starting agent', 'Opening session', 'Applying task mode', 'Applying model settings', 'Waiting for response']);
  }
  // acp.rs `copilot_requires_advertised_permission_and_model_settings` (acp.rs:1563): no Allow All setting.
  const partial = { ...COPILOT_SESSION, configOptions: [COPILOT_SESSION.configOptions[0]] };
  const agent = fakeAgent(cooperative({ session: partial }));
  const { end } = await collect(turn(agent, { harness: 'github-copilot', sandbox: 'read-only' }));
  assert.match(end.result.error, /Allow All/);

  // acp.rs `hermes_full_access_sets_yolo_env_and_selects_dont_ask_mode` (acp.rs:2395)
  const hermes = fakeAgent(cooperative({
    session: {
      sessionId: 'hermes-123',
      modes: {
        availableModes: [{ id: 'default', name: 'Default' }, { id: 'accept_edits', name: 'Accept Edits' }, { id: 'dont_ask', name: "Don't Ask" }],
        currentModeId: 'default',
      },
    },
  }));
  await collect(turn(hermes, { harness: 'hermes', sandbox: 'danger-full-access' }));
  assert.deepEqual(agentFrame(hermes, 'session/set_mode'), {
    jsonrpc: '2.0', id: 3, method: 'session/set_mode', params: { sessionId: 'hermes-123', modeId: 'dont_ask' },
  });
});

test('MiniMax Code applies its own permissionMode and sends images when ACP advertises support', async () => {
  const session = {
    sessionId: 'minimax',
    modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'plan', name: 'Plan' }] },
    configOptions: [{
      id: 'permissionMode', category: '_permission', type: 'select', currentValue: 'bypassPermissions',
      options: [{ value: 'default' }, { value: 'auto' }, { value: 'bypassPermissions' }],
    }],
  };
  const image = { type: 'image', mimeType: 'image/png', data: 'AA==' };
  for (const [sandbox, permission, sessionMode] of [
    ['read-only', 'default', 'plan'],
    ['workspace-write', 'auto', 'default'],
    ['danger-full-access', 'bypassPermissions', 'default'],
  ]) {
    const agent = fakeAgent(cooperative({ session }));
    const driver = turn(agent, { harness: 'minimax', sandbox, images: [image] });
    const { end } = await collect(driver);
    assert.equal(end.result.ok, true, sandbox);
    const settings = agent.written.filter((frame) => frame.method === 'session/set_config_option').map((frame) => frame.params);
    assert.deepEqual(pick(settings[0], ['configId', 'value']), { configId: 'permissionMode', value: permission });
    assert.deepEqual(agentFrame(agent, 'session/set_mode').params, { sessionId: 'minimax', modeId: sessionMode });
    assert.deepEqual(agentFrame(agent, 'session/prompt').params.prompt[0], image);
    assert.ok(driver.state.status.includes('Applying task mode'));
  }

  // Without the advertised option the run fails instead of trusting the CLI's own default.
  const partial = fakeAgent(cooperative({ session: { sessionId: 'minimax', modes: session.modes } }));
  const { end } = await collect(turn(partial, { harness: 'minimax', sandbox: 'workspace-write' }));
  assert.match(end.result.error, /does not advertise its permission mode/);
  assert.equal(partial.written.some((frame) => frame.method === 'session/prompt'), false, 'no prompt is sent');

  const capabilities = { ...CAPABILITIES, agentCapabilities: { ...CAPABILITIES.agentCapabilities, promptCapabilities: { image: false } } };
  const older = fakeAgent(cooperative({ capabilities, session }));
  const { end: { result } } = await collect(turn(older, { harness: 'minimax', images: [image] }));
  assert.match(result.error, /请更新 MiniMax Code/);
  assert.deepEqual(older.written.map(frame => frame.method), ['initialize']);
});

/** The one frame an agent was sent for a method, if there is exactly one. */
function agentFrame(agent, method) {
  const frames = agent.written.filter((frame) => frame.method === method);
  assert.equal(frames.length, 1, `${method} was asked once`);
  return frames[0];
}

test('Hermes setup errors say what to fix, ahead of the generic sign-in line', async () => {
  const at = (method, error) => (frame, me) => {
    if (frame.method !== method) return false;
    me.say({ jsonrpc: '2.0', id: frame.id, error });
    return true;
  };
  const failure = async (script) => {
    const agent = fakeAgent(cooperative({ script }));
    const { end } = await collect(turn(agent, { harness: 'hermes', sandbox: 'workspace-write' }));
    return end.result.error;
  };
  // acp.rs `hermes_storage_unavailable_reports_setup_and_model_guidance` (acp.rs:2357)
  const stored = await failure(at('session/new', { code: -32603, message: 'Internal error', data: { details: 'storage_unavailable' } }));
  assert.ok(stored.includes('Hermes Agent is not configured with a default model'));
  assert.ok(stored.includes('hermes model'));
  // acp.rs `hermes_provider_not_configured_reports_provider_guidance` (acp.rs:2376): the cause is a string in `data`.
  const provider = await failure(at('session/prompt', {
    code: -32603, message: 'Internal error', data: 'admitted_turn_failed\nagent.auxiliary_unavailable.ProviderNotConfiguredError: No LLM provider configured.',
  }));
  assert.ok(provider.includes('Hermes Agent has no inference provider configured'), provider);
  assert.ok(provider.includes('model.provider'));
  // acp.rs `hermes_specific_errors_not_masked_by_code_32000` (acp.rs:2422)
  const masked = await failure(at('session/prompt', {
    code: -32000, message: 'Server error', data: 'agent.auxiliary_unavailable.ProviderNotConfiguredError: No LLM provider configured.',
  }));
  assert.ok(masked.includes('Hermes Agent has no inference provider configured'), masked);
  const quota = await failure(at('session/prompt', { code: -32000, message: 'Key limit exceeded', data: 'Key limit exceeded (total limit)' }));
  assert.ok(quota.includes('API key quota or credit limit exceeded'), quota);
});

test('a setting the harness does not offer fails before any prompt, and a legacy server gets session/set_model', async () => {
  // acp.rs `unsupported_images_mcp_or_effort_fail_before_any_prompt` (acp.rs:2107): an effort nobody advertises.
  const noOption = fakeAgent(cooperative());
  const { end: { result: first } } = await collect(turn(noOption, { effort: 'ultra' }));
  assert.equal(first.error, 'This model does not advertise an adjustable reasoning effort. Choose harness settings.');
  assert.equal(writtenMethod(noOption, -1), 'session/set_config_option');

  // acp.rs `choice_request_names_the_rejected_setting_value_and_offered_choices` (acp.rs:1747)
  const narrow = fakeAgent(cooperative({
    session: {
      ...METADATA,
      configOptions: [...METADATA.configOptions, { id: 'effort', category: 'thought_level', type: 'select', options: [{ value: 'low' }, { value: 'high' }] }],
    },
  }));
  const { end: { result: second } } = await collect(turn(narrow, { effort: 'ultra' }));
  assert.equal(second.error, 'The harness does not advertise the selected effort "ultra". It offers: low, high. Refresh its models or choose the harness default.');

  // acp.rs `copilot_requires_advertised_permission_and_model_settings` (acp.rs:1574): an unadvertised model.
  const missing = fakeAgent(cooperative());
  const { end: { result: third } } = await collect(turn(missing, { model: 'vendor/missing' }));
  assert.match(third.error, /does not advertise the selected model "vendor\/missing"/);

  // acp.rs `metadata_survives_missing_commands_after_slow_startup` (acp.rs:1373): the legacy catalog, served to `session/set_model`.
  const legacy = fakeAgent(cooperative({
    session: { sessionId: 'fixture', models: { availableModels: [{ modelId: 'model-fixture', name: 'Model fixture' }] } },
  }));
  await collect(turn(legacy, { harness: 'antigravity', sandbox: 'danger-full-access', model: 'model-fixture' }));
  assert.deepEqual(agentFrame(legacy, 'session/set_model'), {
    jsonrpc: '2.0', id: 3, method: 'session/set_model', params: { sessionId: 'fixture', modelId: 'model-fixture' },
  });

  // acp.rs `grok_without_cached_credentials_or_with_a_failed_authenticate_asks_to_sign_in` (acp.rs:1944): images it does not take.
  const grok = fakeAgent(cooperative({ capabilities: GROK_CAPABILITIES }));
  const { end: { result: refused } } = await collect(turn(grok, { harness: 'grok', images: [{ type: 'image' }] }));
  assert.match(refused.error, /does not accept images/);
  assert.equal(grok.written.length, 1, 'nothing follows a refused capability');
  // acp.rs `unsupported_images_mcp_or_effort_fail_before_any_prompt` (acp.rs:2113): a harness that does not advertise them.
  const blind = fakeAgent(cooperative({ capabilities: { ...CAPABILITIES, agentCapabilities: { ...CAPABILITIES.agentCapabilities, promptCapabilities: { image: false } } } }));
  const { end: { result: unadvertised } } = await collect(turn(blind, { harness: 'antigravity', images: [{ type: 'image' }] }));
  assert.match(unadvertised.error, /does not advertise image input/);
  // The block shape is devin.rs:505's; `prompt_content` (providers.rs:1591) puts the images before the text.
  const devin = fakeAgent(cooperative({ session: { sessionId: 'remote' } }));
  const { end: { result: sent } } = await collect(turn(devin, { harness: 'antigravity', sandbox: 'danger-full-access', images: [{ type: 'image', mimeType: 'image/png', data: 'AA==' }] }));
  assert.equal(sent.ok, true);
  assert.deepEqual(devin.written.at(-1).params.prompt, [
    { type: 'image', mimeType: 'image/png', data: 'AA==' },
    { type: 'text', text: 'Explain this project' },
  ]);
});

test('an agent that never answers fails the startup deadline; one that exits fails with its stderr cause', async () => {
  // No fixture for the text: `providers.rs::startup_timeout_error` (providers.rs:3165).
  const silent = fakeAgent(() => {});
  const { events, end } = await collect(turn(silent, { startupStepMs: 30, startupLimitMs: 30, finishGraceMs: 30 }));
  assert.ok(end.result.error.startsWith('Agent initialization timed out after 0 s: the agent never answered after it was launched.'), end.result.error);
  assert.deepEqual(pick(end.result, ['ok', 'cancelled', 'timedOut']), { ok: false, cancelled: false, timedOut: false });
  assert.deepEqual(events.map((event) => event.type), ['error']);

  // The turn's own `timeoutMs`, as `src/runner.js` reports one: the prompt is cancelled, then the run is timed out.
  const slow = fakeAgent(() => {});
  const { end: expired } = await collect(turn(slow, { timeoutMs: 30, stopGraceMs: 30, finishGraceMs: 30 }));
  assert.deepEqual(pick(expired.result, ['ok', 'error', 'cancelled', 'timedOut']), {
    ok: false, error: 'timed out after 30ms', cancelled: false, timedOut: true,
  });
  assert.deepEqual(slow.written.at(-1), { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: '' } });

  // The stderr lines are acp.rs `readiness_reports_timeout_and_stderr_cause_without_credentials` (acp.rs:2412);
  // the wording is the run loop's (`Agent exited before completing its response`, providers.rs:3685).
  const crashed = fakeAgent((frame, me) => {
    if (frame.method !== 'initialize') return;
    me.stderr('FutureWarning: Python is deprecated\nAuthorization: Bearer fixture-secret\nValueError: invalid cwd\n');
    me.exit(1);
  });
  const { end: exited } = await collect(turn(crashed, { finishGraceMs: 30 }));
  assert.ok(exited.result.error.startsWith('Agent exited before completing its response\nValueError: invalid cwd'), exited.result.error);
  assert.ok(!exited.result.error.includes('fixture-secret'));

  // A turn cancelled before it started opens no process.
  const controller = new AbortController();
  controller.abort();
  const idle = fakeAgent(() => {});
  const { events: none, end: never } = await collect(turn(idle, { signal: controller.signal }));
  assert.deepEqual(pick(never.result, RESULT), { ok: false, error: 'cancelled', cancelled: true, timedOut: false, sessionId: null });
  assert.deepEqual(none, []);
  assert.equal(idle.spawnOptions, null);
});

test('the launch settings and the smaller readers port as they are', () => {
  // acp.rs `full_acp_permissions_do_not_answer_questions_or_guess_between_grants` (acp.rs:2286)
  const full = JSON.parse(acpConfiguration('full'));
  assert.equal(full.permission['*'], 'allow');
  assert.equal(full.agent.build.permission['*'], 'allow');
  assert.equal(full.agent.plan.permission['*'], 'allow');
  // acp.rs `commands_use_supported_binary_args_and_permissions_are_process_local` (acp.rs:2321)
  const plan = JSON.parse(acpConfiguration('plan'));
  assert.equal(plan.permission['*'], 'deny');
  assert.equal(plan.permission.read, 'allow');
  for (const [tool, expected] of [['webfetch', 'allow'], ['websearch', 'allow'], ['list', 'allow'], ['external_directory', 'ask'], ['edit', 'deny'], ['bash', 'deny']]) {
    assert.equal(plan.permission[tool] ?? plan.permission['*'], expected, tool);
  }
  assert.equal(plan.agent.plan.permission['*'], 'deny');
  // Inline settings already there are kept, except permissions.
  const kept = JSON.parse(acpConfiguration('auto', '{"model":"vendor/a","permission":{"*":"allow"},"agent":{"build":{"model":"vendor/b"}}}'));
  assert.equal(kept.model, 'vendor/a');
  assert.equal(kept.agent.build.model, 'vendor/b');
  assert.equal(kept.agent.build.permission['*'], 'ask');
  assert.equal(kept.agent.plan.permission['*'], 'ask');
  assert.equal(kept.permission['*'], 'ask');
  assert.equal(JSON.parse(acpConfiguration('ask', 'not json')).permission['*'], 'ask');

  // acp.rs `grok_launch_flags_follow_the_approval_mode_and_selection` (acp.rs:2011)
  assert.deepEqual(['ask', 'plan', 'auto', 'full'].map(acpGrokPermissionMode), ['default', 'default', 'acceptEdits', 'bypassPermissions']);
  // DSH's three sandboxes: read-only is plan, and so is one that cannot be read (ENGINE.md §3.3).
  assert.deepEqual(['read-only', 'workspace-write', 'danger-full-access', null, 'unknown'].map(acpTaskMode), ['plan', 'auto', 'full', 'plan', 'plan']);

  // acp.rs `grok_authenticates_with_cached_credentials_then_sets_model_and_effort_before_prompting` (acp.rs:1904) and
  // `grok_without_cached_credentials_or_with_a_failed_authenticate_asks_to_sign_in` (acp.rs:1934)
  assert.equal(cachedAuthMethod(GROK_CAPABILITIES), 'cached_token');
  assert.equal(cachedAuthMethod({ ...GROK_CAPABILITIES, _meta: {} }), 'cached_token');
  assert.equal(cachedAuthMethod({ authMethods: [{ id: 'grok.com', name: 'Grok' }], _meta: { defaultAuthMethodId: null } }), null);
  assert.equal(cachedAuthMethod({ authMethods: [{ id: 'oauth' }], _meta: { defaultAuthMethodId: 'grok.com' } }), null);
  assert.equal(cachedAuthMethod({}), null);

  // diagnostics.rs `diagnostic_credentials_are_not_sent_to_the_ui` (diagnostics.rs:134)
  const redacted = diagnosticFailure('Authentication failed', 'Authorization: Bearer fixture-secret\napi_key=fixture-key\nrefresh_token: fixture-refresh\nError: credentials expired');
  assert.ok(!redacted.includes('fixture-'));
  assert.ok(redacted.includes('credentials expired'));
  // diagnostics.rs `startup_warnings_never_hide_the_final_exception` (diagnostics.rs:98): the cause line follows the error.
  const warned = diagnosticFailure('Provider exited before responding', `${'Python DeprecationWarning: startup compatibility warning\n'.repeat(400)}Traceback (most recent call last):\n  File runtime.py, line 42\nValueError: invalid cwd \\\\?\\C:\\project\n`);
  assert.ok(warned.split('\n')[1].startsWith('ValueError: invalid cwd'));
});

/* ------------------------------------------------------------------- Kimi itself */

/** providers.rs `kimi_requires_image_capability_and_delivers_images_after_mode_selection` (providers.rs:4767): an `initialize` result. */
const KIMI_CAPABILITIES = { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } };

/** The session modes of providers.rs `kimi_modes_use_engine_semantics_and_wait_for_confirmation_before_prompt` (providers.rs:4683). */
const KIMI_MODES = { currentModeId: 'auto', availableModes: [{ id: 'default' }, { id: 'plan' }, { id: 'auto' }, { id: 'yolo' }] };

/** A turn of Kimi Code on a fake agent. */
function kimiTurn(agent, extra = {}) {
  return turn(agent, { harness: 'kimi', launch: { command: 'kimi', args: ['acp'] }, ...extra });
}

const INITIALIZE = {
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'dsh-agent-deck', version: VERSION } },
};

test('Kimi opens or resumes its session, is put in the mode its engine means, and only then is prompted', async () => {
  // providers.rs `kimi_modes_use_engine_semantics_and_wait_for_confirmation_before_prompt` (providers.rs:4672). Its
  // `ask` row is the rule of providers.rs `kimi_restores_manual_mode_before_sending_prompt` (providers.rs:5286), which
  // no DSH sandbox selects: it is read from `kimiWantedMode`.
  assert.deepEqual(['ask', 'auto', 'plan', 'full'].map(kimiWantedMode), ['default', 'yolo', 'plan', 'auto']);
  for (const [sandbox, modeId] of [['workspace-write', 'yolo'], ['read-only', 'plan'], ['danger-full-access', 'auto']]) {
    // No resume capability and no `loadSession` either: `Protocol::kimi` (providers.rs:2379-2388) loads the session regardless.
    const agent = fakeAgent(cooperative({
      capabilities: KIMI_CAPABILITIES,
      session: { sessionId: 'same-session', modes: KIMI_MODES },
      script: (frame, me) => {
        if (frame.method !== 'session/prompt') return false;
        me.say(update('same-session', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'from Kimi' } }));
        return false;
      },
    }));
    const driver = kimiTurn(agent, { sandbox, resumeSessionId: 'previously-full-access-session' });
    const { events, end } = await collect(driver);
    assert.deepEqual(agent.written, [
      INITIALIZE,
      { jsonrpc: '2.0', id: 2, method: 'session/load', params: { cwd: 'D:/w', mcpServers: [], sessionId: 'previously-full-access-session' } },
      { jsonrpc: '2.0', id: 3, method: 'session/set_mode', params: { sessionId: 'same-session', modeId } },
      { jsonrpc: '2.0', id: 4, method: 'session/prompt', params: { sessionId: 'same-session', prompt: [{ type: 'text', text: 'Explain this project' }] } },
    ], `${sandbox}: ${modeId}`);
    assert.deepEqual(events, [{ type: 'session', id: 'same-session' }, { type: 'text', text: 'from Kimi' }]);
    assert.deepEqual(pick(end.result, RESULT), { ok: true, error: null, cancelled: false, timedOut: false, sessionId: 'same-session' });
    // `acp_startup_status` is `Protocol::acp`'s: Kimi's path shows no stage line.
    assert.deepEqual(driver.state.status, ['Starting agent']);
  }

  // providers.rs `resume_and_cwd_are_preserved_for_kimi` (providers.rs:5260): with the resume capability the saved
  // session is resumed, and the cwd is sent as given.
  const resumable = fakeAgent(cooperative({
    capabilities: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } },
    session: { sessionId: 'same-session', modes: KIMI_MODES },
  }));
  await collect(kimiTurn(resumable, { sandbox: 'workspace-write', resumeSessionId: 'saved-session' }));
  assert.deepEqual(resumable.written[1], {
    jsonrpc: '2.0', id: 2, method: 'session/resume', params: { cwd: 'D:/w', mcpServers: [], sessionId: 'saved-session' },
  });
  // A first run has no session to resume: it opens one.
  const fresh = fakeAgent(cooperative({ capabilities: KIMI_CAPABILITIES, session: { sessionId: 'new', modes: KIMI_MODES } }));
  await collect(kimiTurn(fresh, { sandbox: 'workspace-write' }));
  assert.deepEqual(fresh.written[1], { jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: 'D:/w', mcpServers: [] } });
  // No fixture for the Windows form: `Protocol::kimi` sends `config.cwd` as it is (providers.rs:2378), where `Protocol::acp`
  // simplifies the path (acp.rs:315, `antigravity_new_and_resumed_sessions_use_ordinary_windows_cwd`).
  const windows = fakeAgent(cooperative({ capabilities: KIMI_CAPABILITIES, session: { sessionId: 's', modes: KIMI_MODES } }));
  await collect(kimiTurn(windows, { sandbox: 'workspace-write', platform: 'win32', cwd: '\\\\?\\C:\\project' }));
  assert.equal(windows.written[1].params.cwd, '\\\\?\\C:\\project');
});

const KIMI_RESUME_CAPABILITIES = {
  ...KIMI_CAPABILITIES, agentCapabilities: { ...KIMI_CAPABILITIES.agentCapabilities, sessionCapabilities: { resume: {} } },
};
const KIMI_ALREADY_IN_PLAN = { code: -32603, message: 'Internal error', data: { details: 'Already in plan mode' } };

test('Kimi resumes the same Plan session when the mode request confirms it is already in Plan', async () => {
  const image = { type: 'image', mimeType: 'image/png', data: 'FIXTURE_IMAGE' };
  const agent = fakeAgent(cooperative({
    capabilities: KIMI_RESUME_CAPABILITIES,
    // Kimi 2.7.3 reports default on resume and omits the session ID.
    session: { modes: { ...KIMI_MODES, currentModeId: 'default' } },
    script: (frame, me) => {
      if (frame.method === 'session/set_mode') {
        me.say({ jsonrpc: '2.0', id: frame.id, error: KIMI_ALREADY_IN_PLAN });
        return true;
      }
      if (frame.method !== 'session/set_model') return false;
      me.say({ jsonrpc: '2.0', id: frame.id, result: { configOptions: [{ id: 'thinking', options: [{ value: 'on' }] }] } });
      return true;
    },
  }));
  const { end } = await collect(kimiTurn(agent, {
    sandbox: 'read-only', resumeSessionId: 'saved-plan', model: 'custom', effort: 'on', images: [image],
  }));
  assert.deepEqual(agent.written.slice(1), [
    { jsonrpc: '2.0', id: 2, method: 'session/resume', params: { cwd: 'D:/w', mcpServers: [], sessionId: 'saved-plan' } },
    { jsonrpc: '2.0', id: 3, method: 'session/set_mode', params: { sessionId: 'saved-plan', modeId: 'plan' } },
    { jsonrpc: '2.0', id: 4, method: 'session/set_model', params: { sessionId: 'saved-plan', modelId: 'custom' } },
    { jsonrpc: '2.0', id: 5, method: 'session/set_config_option', params: { sessionId: 'saved-plan', configId: 'thinking', value: 'on' } },
    { jsonrpc: '2.0', id: 6, method: 'session/prompt', params: { sessionId: 'saved-plan', prompt: [image, { type: 'text', text: 'Explain this project' }] } },
  ]);
  assert.deepEqual(pick(end.result, RESULT), { ok: true, error: null, cancelled: false, timedOut: false, sessionId: 'saved-plan' });
});

test('Kimi still requests a different mode on resume before prompting', async () => {
  const agent = fakeAgent(cooperative({
    capabilities: KIMI_RESUME_CAPABILITIES,
    session: { modes: { ...KIMI_MODES, currentModeId: 'plan' } },
  }));
  const { end } = await collect(kimiTurn(agent, { sandbox: 'workspace-write', resumeSessionId: 'saved-plan' }));
  assert.equal(end.result.ok, true);
  assert.deepEqual(agent.written.slice(2).map((frame) => frame.method), ['session/set_mode', 'session/prompt']);
  assert.deepEqual(agent.written[2].params, { sessionId: 'saved-plan', modeId: 'yolo' });
});

test('Kimi refuses to prompt without confirmation of the requested mode', async (t) => {
  const resumedPlan = { sandbox: 'read-only', resumeSessionId: 'saved' };
  const missingDetails = { code: -32603, message: 'Internal error', data: { message: 'Already in plan mode' } };
  const session = { modes: { ...KIMI_MODES, currentModeId: 'default' } };
  const cases = [
    { name: 'missing details', error: missingDetails },
    { name: 'unrelated request ID', error: missingDetails, unrelated: true },
    { name: 'unrelated failure', error: { ...KIMI_ALREADY_IN_PLAN, data: { details: 'Cannot enter plan mode' } } },
    { name: 'different error code', error: { ...KIMI_ALREADY_IN_PLAN, code: -32602 } },
    { name: 'different requested mode', options: { sandbox: 'workspace-write' } },
    { name: 'different returned session ID', result: { ...session, sessionId: 'different' } },
    { name: 'new session', options: { resumeSessionId: null }, result: { ...session, sessionId: 'new' }, method: 'session/new' },
    { name: 'loaded session', capabilities: KIMI_CAPABILITIES, method: 'session/load' },
    { name: 'missing mode catalog', result: { modes: { currentModeId: 'plan' } }, unavailable: true },
  ];
  for (const entry of cases) {
    await t.test(entry.name, async () => {
      const agent = fakeAgent(cooperative({
        capabilities: entry.capabilities ?? KIMI_RESUME_CAPABILITIES,
        session: entry.result ?? session,
        script: (frame, me) => {
          if (frame.method !== 'session/set_mode') return false;
          if (entry.unrelated) me.say({ jsonrpc: '2.0', id: 99, error: KIMI_ALREADY_IN_PLAN });
          me.say({ jsonrpc: '2.0', id: frame.id, error: entry.error ?? KIMI_ALREADY_IN_PLAN });
          return true;
        },
      }));
      const { end } = await collect(kimiTurn(agent, { ...resumedPlan, ...entry.options }));
      const methods = ['initialize', entry.method ?? 'session/resume'];
      if (!entry.unavailable) methods.push('session/set_mode');
      assert.deepEqual(agent.written.map((frame) => frame.method), methods);
      assert.equal(end.result.ok, false);
      assert.equal(end.result.error, entry.unavailable
        ? 'This Kimi version does not advertise the required plan permission mode'
        : 'Internal error');
    });
  }
});

test('a Kimi version without the wanted permission mode is refused before any prompt', async () => {
  // providers.rs `unsupported_kimi_mode_or_failed_selection_never_sends_prompt` (providers.rs:4694)
  for (const [sandbox, wanted] of [['workspace-write', 'yolo'], ['read-only', 'plan'], ['danger-full-access', 'auto']]) {
    const agent = fakeAgent(cooperative({
      capabilities: KIMI_CAPABILITIES,
      session: { sessionId: 's', modes: { availableModes: [{ id: 'default' }] } },
    }));
    const { events, end } = await collect(kimiTurn(agent, { sandbox }));
    assert.equal(end.result.error, `This Kimi version does not advertise the required ${wanted} permission mode`);
    assert.deepEqual(agent.written.map((frame) => frame.method), ['initialize', 'session/new']);
    // The session was learned before its mode was refused.
    assert.deepEqual(events.map((event) => event.type), ['session', 'error']);
    assert.equal(end.result.sessionId, 's');
  }
  // No fixture for either: `Protocol::kimi` result 2 (providers.rs:2394-2400) takes the session id as it comes, with
  // no length cap (`Protocol::acp` has one, acp.rs:346), and will not prompt without one.
  const named = fakeAgent(cooperative({ capabilities: KIMI_CAPABILITIES, session: { sessionId: 'k'.repeat(300), modes: KIMI_MODES } }));
  const { end: long } = await collect(kimiTurn(named, { sandbox: 'workspace-write' }));
  assert.equal(long.result.ok, true);
  assert.equal(long.result.sessionId, 'k'.repeat(300));
  const nameless = fakeAgent(cooperative({ capabilities: KIMI_CAPABILITIES, session: { modes: KIMI_MODES } }));
  const { end: anonymous } = await collect(kimiTurn(nameless, { sandbox: 'workspace-write' }));
  assert.equal(anonymous.result.error, 'Kimi did not return a session ID');
  assert.equal(writtenMethod(nameless, -1), 'session/new');
});

test('Kimi takes the thinking setting a switched model advertises, and refuses one it does not', async () => {
  const session = { sessionId: 'remote', modes: KIMI_MODES };
  // Kimi pushes the options of the model it was just switched to, before it answers `session/set_model`.
  const pushing = (configOptions) => (frame, me) => {
    if (frame.method !== 'session/set_model') return false;
    me.say(update('remote', { sessionUpdate: 'config_option_update', configOptions }));
    return false;
  };
  // providers.rs `kimi_thinking_waits_for_advertised_option_and_confirmation_after_model_change` (providers.rs:4485):
  // the model is switched unasked, and the setting waits for an option that lists it.
  const agent = fakeAgent(cooperative({
    capabilities: KIMI_CAPABILITIES, session, script: pushing([{ id: 'thinking', options: [{ value: 'on' }, { value: 'off' }] }]),
  }));
  const { end } = await collect(kimiTurn(agent, { sandbox: 'workspace-write', model: 'custom', effort: 'off' }));
  assert.deepEqual(agent.written.slice(2), [
    { jsonrpc: '2.0', id: 3, method: 'session/set_mode', params: { sessionId: 'remote', modeId: 'yolo' } },
    { jsonrpc: '2.0', id: 4, method: 'session/set_model', params: { sessionId: 'remote', modelId: 'custom' } },
    { jsonrpc: '2.0', id: 5, method: 'session/set_config_option', params: { sessionId: 'remote', configId: 'thinking', value: 'off' } },
    { jsonrpc: '2.0', id: 6, method: 'session/prompt', params: { sessionId: 'remote', prompt: [{ type: 'text', text: 'Explain this project' }] } },
  ]);
  assert.equal(end.result.ok, true);
  // providers.rs `kimi_sets_a_recorded_thinking_level` (providers.rs:4513), recorded from Kimi Code 2.3.1 `acp`.
  const recorded = [{
    type: 'select', id: 'thinking', name: 'Thinking', category: 'thought_level', currentValue: 'max',
    options: [{ value: 'low', name: 'Thinking Low' }, { value: 'high', name: 'Thinking High' }, { value: 'max', name: 'Thinking Max' }],
  }];
  const latest = fakeAgent(cooperative({ capabilities: KIMI_CAPABILITIES, session, script: pushing(recorded) }));
  await collect(kimiTurn(latest, { sandbox: 'workspace-write', model: 'kimi-code/k3.1-pro', effort: 'low' }));
  assert.deepEqual(pick(agentFrame(latest, 'session/set_config_option').params, ['configId', 'value']), { configId: 'thinking', value: 'low' });
  // Without a pushed update, the switched model's options are read from the answer itself (`Protocol::kimi` result 5, providers.rs:2429).
  const answered = fakeAgent(cooperative({
    capabilities: KIMI_CAPABILITIES,
    session,
    script: (frame, me) => {
      if (frame.method !== 'session/set_model') return false;
      me.say({ jsonrpc: '2.0', id: frame.id, result: { configOptions: [{ id: 'thinking', options: [{ value: 'on' }] }] } });
      return true;
    },
  }));
  await collect(kimiTurn(answered, { sandbox: 'workspace-write', model: 'custom', effort: 'on' }));
  assert.deepEqual(pick(agentFrame(answered, 'session/set_config_option').params, ['configId', 'value']), { configId: 'thinking', value: 'on' });
  // The second half of the first test (providers.rs:4502): a setting the options do not list is refused, after the mode is set.
  const narrow = fakeAgent(cooperative({
    capabilities: KIMI_CAPABILITIES,
    session: { ...session, configOptions: [{ id: 'thinking', options: [{ value: 'on' }] }] },
  }));
  const { end: refused } = await collect(kimiTurn(narrow, { sandbox: 'workspace-write', effort: 'off' }));
  assert.equal(refused.result.error, 'This Kimi model does not advertise the selected thinking setting. Choose another setting or use harness settings.');
  assert.deepEqual(narrow.written.map((frame) => frame.method), ['initialize', 'session/new', 'session/set_mode']);
});

test('Kimi is asked for image input up front, and gets the screenshots once its mode is set', async () => {
  // providers.rs `kimi_requires_image_capability_and_delivers_images_after_mode_selection` (providers.rs:4755). Its
  // session lists only `default`, the mode of a Standard task; DSH's read-only sandbox asks for `plan`, so it is added.
  const image = { type: 'image', mimeType: 'image/png', data: 'PRIVATE_IMAGE' };
  const modes = { availableModes: [{ id: 'default' }, { id: 'plan' }] };
  const blind = fakeAgent(cooperative({ capabilities: { protocolVersion: 1, agentCapabilities: {} }, session: { sessionId: 'remote-kimi', modes } }));
  const { end: unsupported } = await collect(kimiTurn(blind, { sandbox: 'read-only', images: [image] }));
  assert.ok(unsupported.result.error.includes('does not support screenshot input'));
  assert.deepEqual(blind.written.map((frame) => frame.method), ['initialize']);
  const agent = fakeAgent(cooperative({ capabilities: KIMI_CAPABILITIES, session: { sessionId: 'remote-kimi', modes } }));
  const { end } = await collect(kimiTurn(agent, { sandbox: 'read-only', images: [image] }));
  assert.equal(end.result.ok, true);
  assert.deepEqual(agent.written.map((frame) => frame.method), ['initialize', 'session/new', 'session/set_mode', 'session/prompt']);
  assert.deepEqual(agent.written[3].params.prompt, [image, { type: 'text', text: 'Explain this project' }]);
});

test("a Kimi error keeps its reason: a screenshot the model cannot take, else the agent's own message", async () => {
  // No fixture in the Rust tests for these lines: the error branch of `Protocol::kimi` (providers.rs:2335-2351).
  const failing = async (error, extra = {}) => {
    const agent = fakeAgent(cooperative({
      capabilities: KIMI_CAPABILITIES,
      session: { sessionId: 'remote', modes: KIMI_MODES },
      script: (frame, me) => {
        if (frame.method !== 'session/prompt') return false;
        me.say({ jsonrpc: '2.0', id: frame.id, error });
        return true;
      },
    }));
    const { events, end } = await collect(kimiTurn(agent, extra));
    assert.deepEqual(events.map((event) => event.type), ['session', 'error']);
    return end.result.error;
  };
  const internal = 'Internal error';
  const data = { error: 'This model does not support image input' };
  const image = { type: 'image', mimeType: 'image/png', data: 'AA==' };
  assert.equal(await failing({ code: -32603, message: internal, data }, { images: [image] }),
    'Kimi could not process the screenshot: This model does not support image input');
  // Without a screenshot the same answer is its message; one without a message names the sign-in.
  assert.equal(await failing({ code: -32603, message: internal, data }), 'Internal error');
  assert.equal(await failing({ code: -32000 }), 'Kimi request failed; run kimi login if authentication is required');
  // The version line is Kimi's own too (providers.rs:2359).
  const old = fakeAgent(cooperative({ capabilities: { protocolVersion: 2 }, session: { sessionId: 'remote', modes: KIMI_MODES } }));
  const { end } = await collect(kimiTurn(old, { sandbox: 'read-only' }));
  assert.equal(end.result.error, 'Unsupported Kimi ACP protocol version');
});

test('on the Kimi path the protocol object still carries what the permission client reads', async () => {
  // The request is providers.rs:5280, an fs write that must not run; `Protocol::kimi` answers it -32601 (providers.rs:2503).
  const seen = [];
  const agent = fakeAgent(cooperative({
    capabilities: KIMI_CAPABILITIES,
    session: { sessionId: 'remote', modes: KIMI_MODES },
    script: (frame, me) => {
      if (frame.method !== 'session/prompt') return false;
      me.say({ jsonrpc: '2.0', id: 99, method: 'fs/write_text_file', params: {} });
      setImmediate(() => me.say({ jsonrpc: '2.0', id: frame.id, result: { stopReason: 'end_turn' } }));
      return true;
    },
  }));
  const driver = kimiTurn(agent, {
    sandbox: 'read-only',
    handleRequest: async (method, params, protocol) => {
      seen.push([protocol.harness, protocol.mode, protocol.sessionId, protocol.planFallback, protocol.prompted, protocol.resume, protocol.thinking]);
      return undefined;
    },
  });
  const { end } = await collect(driver);
  assert.equal(end.result.ok, true);
  assert.deepEqual(seen, [['kimi', 'plan', 'remote', false, true, false, []]]);
  assert.deepEqual(agent.written.find((frame) => frame.id === 99), {
    jsonrpc: '2.0', id: 99, error: { code: -32601, message: 'method not found: fs/write_text_file' },
  });
});

/* ------------------------------------------------------------------ steering */

/** The steer events of a run as `(id, status, mode)`: acp.rs `steer_statuses` (acp.rs:2542). */
const steerStatuses = (events) => events.filter((event) => event.type === 'steer').map((event) => [event.id, event.status, event.mode]);
/** Every `session/prompt` a run sent, with the id its request was given. */
const promptsOf = (agent) => agent.written.filter((frame) => frame.method === 'session/prompt');
const END_TURN = { stopReason: 'end_turn' };
/** A run whose prompt waits to be answered by the test (`initialize` too with `gated`). */
function waiting(gated = false) {
  const agent = fakeAgent(cooperative({ script: (frame) => frame.method === 'session/prompt' || (gated && frame.method === 'initialize') }));
  return agent;
}
const answer = (agent, index, result) => agent.say({ jsonrpc: '2.0', id: promptsOf(agent)[index].id, result });

test('held steers go out as the next prompt and keep the run open', async () => {
  // acp.rs `held_steers_go_out_as_the_next_prompt_and_keep_the_run_open` (acp.rs:2555), on a harness that
  // takes no input mid-turn: nothing is written for a steer; both go out together when the turn ends.
  const agent = fakeAgent(cooperative({
    session: { sessionId: 'remote', modes: { currentModeId: 'agent', availableModes: [{ id: 'agent', name: 'Agent' }] } },
    script: (frame) => frame.method === 'session/prompt',
  }));
  const images = Object.freeze([{ type: 'image', mimeType: 'image/png', data: 'fixture' }]);
  const driver = turn(agent, { harness: 'antigravity', sandbox: 'read-only', images });
  const collected = collect(driver);
  await until(() => promptsOf(agent).length === 1, 'the opening prompt was not sent');
  assert.deepEqual(promptsOf(agent)[0].params.prompt[0], images[0]);
  assert.equal(driver.steer({ id: 's1', text: '  use the parser  ' }).mode, 'next-turn');
  assert.equal(driver.steer({ id: 's2', text: 'and add tests' }).ok, true);
  assert.equal(promptsOf(agent).length, 1, 'a harness that takes no input mid-turn is written nothing');
  answer(agent, 0, END_TURN);
  await until(() => promptsOf(agent).length === 2, 'the held steers did not go out');
  const next = promptsOf(agent)[1];
  assert.equal(next.params.sessionId, 'remote');
  const text = next.params.prompt[0].text;
  assert.ok(text.startsWith(READ_ONLY_PLAN_PREFIX) && text.endsWith('use the parser\n\nand add tests'), text);
  assert.equal(promptsOf(agent)[1].params.prompt.some(block => block.type === 'image'), false);
  assert.equal(images.length, 1, 'the caller retains its attachment array');
  answer(agent, 1, END_TURN);
  const { events, end } = await collected;
  assert.deepEqual(pick(end.result, RESULT), { ok: true, error: null, cancelled: false, timedOut: false, sessionId: 'remote' });
  assert.deepEqual(steerStatuses(events), [
    ['s1', 'pending', 'next-turn'], ['s2', 'pending', 'next-turn'],
    ['s1', 'delivered', 'next-turn'], ['s2', 'delivered', 'next-turn'],
  ]);
});

test('steers before the first prompt wait, and a cancelled turn or a lost process fails them', async () => {
  // acp.rs `steers_before_the_first_prompt_wait_and_cancelled_turns_fail_them` (acp.rs:2580).
  const early = waiting(true);
  const driver = turn(early, { harness: 'deepseek' });
  const collected = collect(driver);
  await until(() => early.written.length === 1, 'initialize was not sent');
  assert.deepEqual(driver.steer({ id: 'early', text: 'hi' }), { ok: true, mode: 'next-turn' }, 'before the opening prompt it follows the prompt');
  assert.equal(promptsOf(early).length, 0, 'nothing is written');
  early.say({ jsonrpc: '2.0', id: early.written[0].id, result: CAPABILITIES });
  await until(() => promptsOf(early).length === 1, 'the opening prompt was not sent');
  // Recorded Kimi Code 0.26 cancel answer: a cancelled turn fails what waited for it.
  answer(early, 0, { stopReason: 'cancelled' });
  const first = await collected;
  // A DeepSeek session is saved with the sandbox it ran under.
  assert.deepEqual(pick(first.end.result, RESULT), { ok: false, error: 'cancelled', cancelled: true, timedOut: false, sessionId: 'remote#workspace-write' });
  assert.deepEqual(steerStatuses(first.events), [['early', 'pending', 'next-turn'], ['early', 'failed', 'next-turn']]);

  const agent = waiting();
  const run = turn(agent, { harness: 'deepseek' });
  const second = collect(run);
  await until(() => promptsOf(agent).length === 1, 'the opening prompt was not sent');
  run.steer({ id: 'k', text: 'next' });
  answer(agent, 0, END_TURN);
  await until(() => promptsOf(agent).length === 2, 'the held steer did not go out');
  assert.equal(promptsOf(agent)[1].params.prompt[0].text, 'next');
  // What waits when the process is gone never reaches the agent: it is reported failed.
  run.steer({ id: 'lost', text: 'never sent' });
  agent.exit(1);
  const lost = await second;
  assert.equal(lost.end.result.ok, false);
  assert.deepEqual(steerStatuses(lost.events).filter(([id]) => id !== 'k'), [['lost', 'pending', 'next-turn'], ['lost', 'failed', 'next-turn']]);
  // After the run nothing is taken: the message stays with the caller.
  assert.deepEqual(run.steer({ id: 'late', text: 'too late' }), { ok: false, error: 'The turn is over; the message stays queued.' });
});

test('steers are bounded and validated', async () => {
  // acp.rs `steers_are_bounded_and_validated` (acp.rs:2604).
  const agent = waiting(true);
  const driver = turn(agent, { harness: 'deepseek' });
  const collected = collect(driver);
  await until(() => agent.written.length === 1, 'initialize was not sent');
  const write = /Write a steering message under 16 MiB\./;
  assert.match(driver.steer({ id: 'a', text: '   ' }).error, write);
  assert.match(driver.steer({ id: 'a', text: 'x'.repeat(16 * 1024 * 1024 + 1) }).error, write);
  assert.match(driver.steer({ id: 'a' }).error, write, 'no text at all');
  for (let n = 0; n < 16; n += 1) assert.equal(driver.steer({ id: String(n), text: 'ok' }).ok, true);
  assert.match(driver.steer({ id: 'over', text: 'ok' }).error, /Too many steering messages are waiting; the message stays queued\./);
  agent.say({ jsonrpc: '2.0', id: agent.written[0].id, result: CAPABILITIES });
  await until(() => promptsOf(agent).length === 1, 'the opening prompt was not sent');
  // The turn is cancelled: the sixteen that waited are reported failed, and nothing else is.
  answer(agent, 0, { stopReason: 'cancelled' });
  const { events } = await collected;
  assert.deepEqual(steerStatuses(events).filter(([, status]) => status === 'failed').map(([id]) => id), new Array(16).fill(0).map((_, n) => String(n)));
  assert.equal(steerStatuses(events).some(([id]) => id === 'over' || id === 'a'), false, 'what was refused reports nothing');
});

test('OpenCode steers live and the run ends when both prompts have answered', async () => {
  // acp.rs `opencode_steers_live_and_finishes_when_both_prompts_answer` (acp.rs:2616).
  const agent = waiting();
  const driver = turn(agent);
  const collected = collect(driver);
  await until(() => promptsOf(agent).length === 1, 'the opening prompt was not sent');
  assert.deepEqual(driver.steer({ id: 'live', text: 'The codeword is BANANA.' }), { ok: true, mode: 'live' });
  await until(() => promptsOf(agent).length === 2, 'the steer was not sent into the running turn');
  assert.equal(promptsOf(agent)[1].params.sessionId, 'remote');
  assert.equal(promptsOf(agent)[1].params.prompt[0].text, 'The codeword is BANANA.');
  // Recorded from OpenCode 1.19.0: both requests answer together at turn end. The opening prompt
  // answering first does not end the run while the live steer is still open.
  answer(agent, 0, END_TURN);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(promptsOf(agent).length, 2, 'the run is still open');
  assert.deepEqual(driver.steer({ id: 'late', text: 'one more' }), { ok: true, mode: 'next-turn' }, 'after the turn answered, a steer waits for the next turn');
  assert.equal(promptsOf(agent).length, 2, 'nothing is written for it yet');
  answer(agent, 1, END_TURN);
  await until(() => promptsOf(agent).length === 3, 'the late steer did not go out');
  assert.equal(promptsOf(agent)[2].params.prompt[0].text, 'one more');
  answer(agent, 2, END_TURN);
  const { events, end } = await collected;
  assert.deepEqual(pick(end.result, RESULT), { ok: true, error: null, cancelled: false, timedOut: false, sessionId: 'remote' });
  assert.deepEqual(steerStatuses(events), [
    ['live', 'pending', 'live'], ['live', 'delivered', 'live'],
    ['late', 'pending', 'next-turn'], ['late', 'delivered', 'next-turn'],
  ]);

  // A refused live steer never fails the run: it goes with the next turn instead.
  const busy = waiting();
  const retry = turn(busy);
  const retried = collect(retry);
  await until(() => promptsOf(busy).length === 1, 'the opening prompt was not sent');
  retry.steer({ id: 'busy', text: 'retry me' });
  await until(() => promptsOf(busy).length === 2, 'the steer was not sent');
  busy.say({ jsonrpc: '2.0', id: promptsOf(busy)[1].id, error: { code: -32603, message: 'busy' } });
  answer(busy, 0, END_TURN);
  await until(() => promptsOf(busy).length === 3, 'the refused steer did not go with the next turn');
  assert.equal(promptsOf(busy)[2].params.prompt[0].text, 'retry me');
  answer(busy, 2, END_TURN);
  const retriedRun = await retried;
  assert.equal(retriedRun.end.result.ok, true);
  assert.deepEqual(steerStatuses(retriedRun.events), [['busy', 'pending', 'live'], ['busy', 'delivered', 'live'], ['busy', 'delivered', 'next-turn']]);
  assert.deepEqual(retriedRun.events.filter(({ boundary }) => boundary).map(({ mode }) => mode), ['live', 'next-turn']);
});

test('a stop while a live steer is unanswered ends the turn cancelled', async () => {
  // No fixture: `Protocol::cancel` with `turn_over` set. The run must not wait for an answer a stopped agent will not give.
  const agent = fakeAgent(cooperative({ script: (frame) => frame.method === 'session/prompt' || frame.method === 'session/cancel' }));
  const driver = turn(agent, { stopGraceMs: 40, finishGraceMs: 40 });
  const collected = collect(driver);
  await until(() => promptsOf(agent).length === 1, 'the opening prompt was not sent');
  driver.steer({ id: 'live', text: 'still there?' });
  await until(() => promptsOf(agent).length === 2, 'the steer was not sent');
  answer(agent, 0, END_TURN);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(driver.cancel(), true);
  const { events, end } = await collected;
  assert.deepEqual(pick(end.result, RESULT), { ok: false, error: 'cancelled', cancelled: true, timedOut: false, sessionId: 'remote' });
  assert.deepEqual(agent.written.at(-1), { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'remote' } });
  assert.deepEqual(steerStatuses(events), [['live', 'pending', 'live'], ['live', 'delivered', 'live']], 'a live steer was sent: it is not reported failed');
});

test('ACP command catalogs merge batches, ignore empty frames, and stay idempotent', async () => {
  const catalog = (owner, entries) => update(owner, { sessionUpdate: 'available_commands_update', availableCommands: entries });
  const agent = fakeAgent(cooperative({ script(frame, peer) {
    if (frame.method === 'session/new') {
      // A batch from the same session, and an empty frame, both arrive before the session is confirmed.
      for (const entries of [
        [],
        [{ name: 'test', aliases: ['verify'] }, { name: 'hidden', userInvocable: false }],
        [{ name: 'task-brief', description: 'Draft a brief' }],
      ]) peer.say(catalog('remote', entries));
      peer.say(catalog('unrelated', [{ name: 'foreign' }]));
    }
    if (frame.method === 'session/prompt') {
      // Empty, repeated, and revised frames all arrive after the first snapshot.
      for (const entries of [
        [],
        [{ name: 'test', aliases: ['verify'] }, { name: 'hidden', userInvocable: false }],
        [{ name: 'task-brief', description: 'Draft a brief' }],
        [{ name: 'task-brief', description: 'Draft a concise brief' }],
      ]) peer.say(catalog('remote', entries));
      peer.say(catalog('unrelated', [{ name: 'late' }]));
    }
    return false;
  } }));
  const driver = turn(agent);
  await collect(driver);
  assert.deepEqual(driver.state.slashCommands, ['/test', '/verify', '/task-brief']);
  assert.deepEqual(driver.state.slashCatalog.map(row => row.name), ['test', 'verify', 'task-brief']);
  assert.equal(driver.state.slashCatalog.find(row => row.name === 'task-brief').description, 'Draft a concise brief');
  assert.ok(!driver.state.slashCommands.includes('/foreign'));
  assert.ok(!driver.state.slashCommands.includes('/late'));
});

test('Devin hides only its own account and mode controls, including their aliases', async () => {
  const entries = [
    { name: 'login' }, { name: 'logout' }, { name: 'ask' }, { name: 'plan' }, { name: 'code' },
    { name: 'bypass' }, { name: 'normal' }, { name: 'review' },
    { name: 'brief', aliases: ['plan', 'login-help', 'bypass'] },
  ];
  const devinSession = {
    sessionId: 'remote',
    configOptions: [{
      id: 'mode', category: 'mode', type: 'select', currentValue: 'accept-edits',
      options: ['accept-edits', 'plan', 'bypass'].map(value => ({ value })),
    }],
  };
  const run = async (harness, session) => {
    const agent = fakeAgent(cooperative({ session, script(frame, peer) {
      if (frame.method === 'session/new') {
        peer.say(update('remote', { sessionUpdate: 'available_commands_update', availableCommands: entries }));
      }
      return false;
    } }));
    const driver = turn(agent, {
      harness, launch: { command: harness, args: ['acp'] }, sandbox: 'workspace-write',
    });
    const { end } = await collect(driver);
    assert.equal(end.result.ok, true, `${harness}: ${end.result.error}`);
    return driver.state;
  };
  const devin = await run('devin', devinSession);
  assert.deepEqual(devin.slashCommands, ['/review', '/brief', '/login-help']);
  assert.deepEqual(devin.slashCatalog.map(row => row.name), ['review', 'brief', 'login-help']);
  // The same catalogue is untouched on a harness without hidden controls.
  const opencode = await run('opencode', METADATA);
  assert.deepEqual(opencode.slashCommands, [
    '/login', '/logout', '/ask', '/plan', '/code', '/bypass', '/normal', '/review', '/brief', '/login-help',
  ]);
  assert.ok(opencode.slashCatalog.some(row => row.name === 'plan'));
});

test('every ACP harness receives its native command verbatim as one text block', async () => {
  const modeOption = (current, values) => ({
    id: 'mode', category: 'mode', type: 'select', currentValue: current,
    options: values.map(value => ({ value })),
  });
  const cases = [
    { harness: 'opencode', session: METADATA, prompt: '/fixture-command ARG one' },
    { harness: 'antigravity', session: { sessionId: 'remote' }, prompt: '/fixture-command ARG one' },
    { harness: 'grok', capabilities: GROK_CAPABILITIES, session: { sessionId: 'remote' },
      entry: { name: 'fixture-command', _meta: { bareName: 'fixture-command', qualifiedName: 'project:fixture-command' } },
      prompt: '/fixture-command ARG one' },
    { harness: 'deepseek', session: { sessionId: 'remote' }, prompt: '/fixture-command ARG one' },
    { harness: 'commandcode', session: { sessionId: 'remote', configOptions: [modeOption('auto-accept', ['auto-accept', 'plan'])] }, prompt: '/fixture-command ARG one' },
    { harness: 'cline', session: { sessionId: 'remote', configOptions: [modeOption('act', ['act', 'plan'])] }, prompt: '/fixture-command ARG one' },
    { harness: 'kilo', session: { sessionId: 'remote', configOptions: [modeOption('code', ['code', 'plan'])] }, prompt: '/fixture-command ARG one' },
    { harness: 'github-copilot', session: COPILOT_SESSION,
      entry: { name: 'fixture-command', input: { hint: 'instructions for the skill' } }, prompt: '/fixture-command ARG one' },
    { harness: 'devin', session: { sessionId: 'remote', configOptions: [modeOption('accept-edits', ['accept-edits', 'plan'])] }, prompt: '/fixture-command ARG one' },
    { harness: 'hermes', session: { sessionId: 'remote', modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] } },
      entry: { name: 'context' }, prompt: '/context ARG one' },
    { harness: 'kimi', capabilities: KIMI_CAPABILITIES, session: { sessionId: 'remote', modes: KIMI_MODES },
      entry: { name: 'status' }, prompt: '/status ARG one' },
    { harness: 'minimax', session: { sessionId: 'remote', configOptions: [
      { id: 'permissionMode', category: 'permissions', type: 'select', currentValue: 'auto',
        options: [{ value: 'auto' }, { value: 'default' }, { value: 'bypassPermissions' }] },
      modeOption('default', ['default', 'plan', 'ask', 'code']),
    ] }, prompt: '/fixture-command ARG one' },
  ];
  for (const item of cases) {
    const entry = item.entry ?? { name: 'fixture-command', description: 'Fixture command' };
    const slashName = entry.name;
    const agent = fakeAgent(cooperative({
      ...(item.capabilities === undefined ? {} : { capabilities: item.capabilities }),
      session: item.session,
      script(frame, peer) {
        if (frame.method === 'session/new') {
          peer.say(update(item.session.sessionId, { sessionUpdate: 'available_commands_update', availableCommands: [entry] }));
        }
        return false;
      },
    }));
    const { end } = await collect(turn(agent, {
      harness: item.harness,
      launch: { command: item.harness, args: [] },
      sandbox: 'workspace-write',
      prompt: item.prompt,
      slashName,
    }));
    assert.equal(end.result.ok, true, `${item.harness}: ${end.result.error}`);
    const prompts = agent.written.filter(frame => frame.method === 'session/prompt');
    assert.equal(prompts.length, 1, item.harness);
    assert.deepEqual(prompts[0].params.prompt, [{ type: 'text', text: item.prompt }], item.harness);
  }
});

test('permission and diagnostic predicates only claim their own controls', () => {
  for (const name of ['allow-all', 'permissions', 'autopilot', 'add-dir', 'sandbox', 'reset-allowed-tools']) {
    assert.equal(isAcpPermissionCommand('github-copilot', ` /${name} now`), true, name);
    assert.equal(isAcpPermissionCommand('github-copilot', `/${name}-extra`), false, `${name}-extra`);
    assert.equal(isAcpPermissionCommand('opencode', `/${name}`), false, `opencode /${name}`);
  }
  assert.equal(isAcpPermissionCommand('github-copilot', '/Permissions'), true);
  assert.equal(isAcpPermissionCommand('github-copilot', '/permissionsx'), false);
  assert.equal(isAcpPermissionCommand('github-copilot', 'text /permissions'), false);
  assert.equal(isAcpPermissionCommand('grok', '/always-approve'), true);
  assert.equal(isAcpPermissionCommand('grok', '  /ALWAYS-APPROVE now'), true);
  assert.equal(isAcpPermissionCommand('grok', '/always-approve-extra'), false);
  assert.equal(isAcpPermissionCommand('grok', '/always-approvex'), false);
  for (const name of ['help', 'tools', 'context', 'usage', 'status', 'version']) {
    assert.equal(isAcpReadOnlyDiagnostic('hermes', name), true, name);
  }
  for (const name of ['help-me', 'compact', 'compress', '']) {
    assert.equal(isAcpReadOnlyDiagnostic('hermes', name), false, name);
  }
  for (const name of ['context', 'session-info']) assert.equal(isAcpReadOnlyDiagnostic('grok', name), true, name);
  for (const name of ['compact', 'usage', 'always-approve']) assert.equal(isAcpReadOnlyDiagnostic('grok', name), false, name);
  assert.equal(isAcpReadOnlyDiagnostic('opencode', 'context'), false);
});

test('ordinary native commands are not taken for permission or diagnostic requests', async () => {
  const promptFrame = agent => agent.written.find(frame => frame.method === 'session/prompt');
  const blocked = fakeAgent(cooperative({ session: COPILOT_SESSION }));
  const denied = await collect(turn(blocked, {
    harness: 'github-copilot', sandbox: 'workspace-write', prompt: '/Permissions now',
  }));
  assert.match(denied.end.result.error, /桌面权限/);
  assert.equal(promptFrame(blocked), undefined);

  // A Copilot skill whose name only starts with a blocked control is still dispatched verbatim.
  const allowed = fakeAgent(cooperative({ session: COPILOT_SESSION, script(frame, peer) {
    if (frame.method === 'session/new') {
      peer.say(update(COPILOT_SESSION.sessionId, {
        sessionUpdate: 'available_commands_update',
        availableCommands: [{ name: 'allow-all-extra', input: { hint: 'instructions for the skill' } }],
      }));
    }
    return false;
  } }));
  const accepted = await collect(turn(allowed, {
    harness: 'github-copilot', sandbox: 'workspace-write',
    prompt: '/allow-all-extra go', slashName: 'allow-all-extra',
  }));
  assert.equal(accepted.end.result.ok, true, accepted.end.result.error);
  assert.deepEqual(promptFrame(allowed).params.prompt, [{ type: 'text', text: '/allow-all-extra go' }]);

  // Grok's diagnostic bypasses the plan prefix but is still the same single prompt.
  const grok = fakeAgent(cooperative({ capabilities: GROK_CAPABILITIES, session: { sessionId: 'remote' }, script(frame, peer) {
    if (frame.method === 'session/new') {
      peer.say(update('remote', {
        sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'session-info' }],
      }));
    }
    return false;
  } }));
  const diagnostic = await collect(turn(grok, {
    harness: 'grok', launch: { command: 'grok', args: [] }, sandbox: 'read-only',
    prompt: '/session-info', slashName: 'session-info',
  }));
  assert.equal(diagnostic.end.result.ok, true, diagnostic.end.result.error);
  assert.deepEqual(promptFrame(grok).params.prompt, [{ type: 'text', text: '/session-info' }]);
});

test('ACP rejects a stale native slash or a text-based plan fallback before prompting', async () => {
  const command = '/task-brief ARG';
  const scenario = async (entries, extra = {}, session) => {
    const agent = fakeAgent(cooperative({ session, script(frame, peer) {
      if (frame.method === 'session/new') peer.say(update('remote', {
        sessionUpdate: 'available_commands_update', availableCommands: entries,
      }));
      return false;
    } }));
    const { end } = await collect(turn(agent, { prompt: command, slashName: 'task-brief', ...extra }));
    return { result: end.result, calls: agent.written.filter(row => row.method === 'session/prompt') };
  };
  const stale = await scenario([{ name: 'other' }]);
  assert.match(stale.result.error, /task-brief/);
  assert.deepEqual(stale.calls, []);
  const offered = [{ name: 'task-brief' }];
  const fallback = await scenario(offered, { harness: 'antigravity', sandbox: 'read-only' }, {
    sessionId: 'remote', modes: { currentModeId: 'agent', availableModes: [{ id: 'agent', name: 'Agent' }] },
  });
  assert.match(fallback.result.error, /提示前缀/);
  assert.deepEqual(fallback.calls, []);
  const native = await scenario(offered);
  assert.equal(native.result.ok, true);
  assert.deepEqual(native.calls[0].params.prompt, [{ type: 'text', text: command }]);
});

test('Copilot cannot change the selected access mode through typed slash controls', async () => {
  const agent = fakeAgent(cooperative({ session: COPILOT_SESSION }));
  const { end } = await collect(turn(agent, { harness: 'github-copilot', sandbox: 'read-only', prompt: '  /allow-all show' }));
  assert.match(end.result.error, /桌面权限/);
  assert.ok(!agent.written.some(frame => frame.method === 'session/prompt'));
  assert.ok(agent.written.some(frame => frame.method === 'session/set_config_option' && frame.params.value === 'off'));
});

test('an exact advertised Hermes diagnostic works in read-only while other prompts keep the plan guard', async () => {
  const run = async (prompt, advertise) => {
    const agent = fakeAgent(cooperative({
      session: { sessionId: 'remote', modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] } },
      script(frame, peer) {
        if (advertise && frame.method === 'session/new') peer.say(update('remote', {
          sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'context' }],
        }));
        return false;
      },
    }));
    const { end } = await collect(turn(agent, { harness: 'hermes', sandbox: 'read-only', prompt, slashName: 'context' }));
    return { result: end.result, calls: agent.written.filter(frame => frame.method === 'session/prompt') };
  };
  const local = await run('/context', true);
  assert.equal(local.result.ok, true);
  assert.deepEqual(local.calls[0].params.prompt, [{ type: 'text', text: '/context' }]);
  for (const [prompt, advertise] of [['/context', false], ['/context extra', true]]) {
    const blocked = await run(prompt, advertise);
    assert.match(blocked.result.error, /提示前缀/);
    assert.deepEqual(blocked.calls, []);
  }
});
