/**
 * The ACP harnesses through the driver table: how `src/harness-drivers.js`
 * puts `acp-driver.js`, `acp-harnesses.js` and `acp-client.js` together for a
 * turn, and what it adds on top of them. The three modules have their own
 * tests; this file is only the join.
 *
 * No real CLI is ever started: the agent is the fake stdio of
 * `test/acp-driver.test.mjs`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHarnessDrivers } from '../src/harness-drivers.js';

/** acp.rs tests `capabilities()` (acp.rs:1458). */
const CAPABILITIES = {
  protocolVersion: 1,
  agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, mcpCapabilities: { http: true } },
};

/** acp.rs tests `metadata()` (acp.rs:1461). */
const METADATA = {
  sessionId: 'remote',
  configOptions: [
    { id: 'model', category: 'model', type: 'select', currentValue: 'vendor/a', options: [{ value: 'vendor/a', name: 'Model A' }] },
    { id: 'mode', category: 'mode', type: 'select', currentValue: 'build', options: [{ value: 'build', name: 'Build' }, { value: 'plan', name: 'Plan' }] },
  ],
};

/** An ACP agent over a fake stdio: every line the driver writes reaches `reply` in a microtask. */
function fakeAgent(reply) {
  const agent = { written: [], spawnOptions: null };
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
  agent.say = (frame) => child.stdout.emit('data', `${JSON.stringify(frame)}\n`);
  agent.exit = (code) => child.emit('close', code);
  agent.stderr = (text) => child.stderr.emit('data', text);
  return agent;
}

/** The answers of a cooperative agent; whatever `script` returns true for, it has answered itself. */
function cooperative(script = () => false) {
  return (frame, agent) => {
    if (script(frame, agent)) return;
    if (frame.method === 'initialize') agent.say({ jsonrpc: '2.0', id: frame.id, result: CAPABILITIES });
    else if (['session/new', 'session/load', 'session/resume'].includes(frame.method)) agent.say({ jsonrpc: '2.0', id: frame.id, result: METADATA });
    else if (frame.method === 'session/prompt') agent.say({ jsonrpc: '2.0', id: frame.id, result: { stopReason: 'end_turn' } });
    else if (frame.id !== undefined) agent.say({ jsonrpc: '2.0', id: frame.id, result: {} });
  };
}

async function collect(driver) {
  const events = [];
  for (;;) {
    const next = await driver.events.next();
    if (next.done) return { events, outcome: next.value ?? {} };
    events.push(next.value);
  }
}

/** A turn's options, as `engine.js` passes them, on a fake agent. */
function turn(drivers, harness, agent, extra = {}) {
  return drivers[harness]({
    harness,
    entry: { id: harness, adapter: null, command: `path-of-${harness}` },
    id: 'turn-1',
    prompt: 'Explain this project',
    cwd: 'D:/w',
    sandbox: 'workspace-write',
    spawnImpl: agent.spawnImpl,
    platform: 'linux',
    ...extra,
  });
}

const PERMISSION_ID = 500;
/** The agent asks whether it may run a tool, and finishes the prompt once it has the answer. */
function asksPermission(kind, title = 'Edit src/a.ts') {
  let promptId = null;
  return (frame, agent) => {
    if (frame.method === 'session/prompt') {
      promptId = frame.id;
      agent.say({
        jsonrpc: '2.0', id: PERMISSION_ID, method: 'session/request_permission',
        params: {
          sessionId: 'remote',
          toolCall: { toolCallId: 'call-1', kind, title },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' }],
        },
      });
      return true;
    }
    if (frame.id === PERMISSION_ID) {
      agent.say({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
      return true;
    }
    return false;
  };
}
const permissionAnswer = (agent) => agent.written.find((frame) => frame.id === PERMISSION_ID);

test('An ACP turn starts with its launch table entry, and the variables the launch removes stay out', async () => {
  const { drivers } = createHarnessDrivers({});
  const opencode = fakeAgent(cooperative());
  const { outcome } = await collect(turn(drivers, 'opencode', opencode));
  assert.equal(outcome.result.ok, true);
  // `acp.rs` `configure`: OpenCode serves ACP from `acp`, with its permissions in the config content.
  assert.equal(opencode.spawnOptions.args[0], 'acp');
  assert.match(opencode.spawnOptions.options.env.OPENCODE_CONFIG_CONTENT, /permission/);
  assert.equal(opencode.written[0].method, 'initialize');
  assert.deepEqual(opencode.written[0].params.clientCapabilities, {}, 'the reference declares no client capability');

  // Kilo's launch takes `KILO_PERMISSION` out of the environment (kilo.rs); a merged environment could not.
  const kilo = fakeAgent(cooperative());
  await collect(turn(drivers, 'kilo', kilo, { env: { KILO_PERMISSION: 'yolo', OWN: '1' } }));
  assert.equal(kilo.spawnOptions.args[0], 'acp');
  assert.equal('KILO_PERMISSION' in kilo.spawnOptions.options.env, false);
  assert.equal(kilo.spawnOptions.options.env.OWN, '1');
  assert.equal(kilo.spawnOptions.options.env.KILO_DISABLE_AUTOUPDATE, 'true');

  const devin = fakeAgent(cooperative((frame, peer) => {
    if (frame.method !== 'session/new') return false;
    peer.say({ jsonrpc: '2.0', id: frame.id, result: {
      sessionId: 'remote',
      modes: { currentModeId: 'accept-edits', availableModes: [{ id: 'accept-edits', name: 'Accept edits' }] },
    } });
    return true;
  }));
  const devinTurn = await collect(turn(drivers, 'devin', devin, {
    platform: process.platform,
    env: { Acp_Backend: 'saved-marker' },
    connection: { env: { ACP_Backend: 'named-marker', ACP_BACKEND: 'canonical', OTHER: '1' } },
  }));
  assert.equal(devinTurn.outcome.result.ok, true);
  const devinEnv = devin.spawnOptions.options.env;
  assert.equal(Object.hasOwn(devinEnv, 'ACP_BACKEND'), false);
  assert.equal(devinEnv.Acp_Backend, process.platform === 'win32' ? undefined : 'saved-marker');
  assert.equal(devinEnv.ACP_Backend, process.platform === 'win32' ? undefined : 'named-marker');
  assert.equal(devinEnv.OTHER, '1');

  const { required, ...server } = {
    name: 'agent-hub', type: 'http', url: 'http://127.0.0.1:1234/mcp', headers: [], required: true,
  };
  const antigravity = fakeAgent(cooperative());
  const result = await collect(turn(drivers, 'antigravity', antigravity, {
    entry: { id: 'antigravity', command: 'agy.exe' },
    mcpServer: { ...server, required },
  }));
  assert.equal(result.outcome.result.ok, true);
  assert.deepEqual(antigravity.spawnOptions.args, ['acp', '--process-per-session']);
  assert.deepEqual(antigravity.written.find((frame) => frame.method === 'session/new').params.mcpServers, [server]);
});

const answerOf = (agent) => permissionAnswer(agent)?.result;

test('A permission request is answered by the reference rules: full access allows, a plan task with no plan mode declines', async () => {
  const { drivers } = createHarnessDrivers({});
  const asked = [];
  const approve = async (request) => { asked.push(request); return true; };

  // Full access: "Keep user prompts intact unless Full access" (`acp.rs` `Protocol::acp`).
  const full = fakeAgent(cooperative(asksPermission('edit')));
  assert.equal((await collect(turn(drivers, 'opencode', full, { sandbox: 'danger-full-access', approve }))).outcome.result.ok, true);
  assert.deepEqual(answerOf(full), { outcome: { outcome: 'selected', optionId: 'allow' } });
  // Auto edits: an explicit edit call is allowed in `auto` too; a command is not.
  const autoEdit = fakeAgent(cooperative(asksPermission('edit')));
  await collect(turn(drivers, 'opencode', autoEdit, { sandbox: 'workspace-write' }));
  assert.deepEqual(answerOf(autoEdit), { outcome: { outcome: 'selected', optionId: 'allow' } });
  const autoCommand = fakeAgent(cooperative(asksPermission('execute', 'Run npm test')));
  await collect(turn(drivers, 'opencode', autoCommand, { sandbox: 'workspace-write' }));
  assert.deepEqual(answerOf(autoCommand), { outcome: { outcome: 'selected', optionId: 'reject' } }, 'without a host, what would be asked is declined');
  assert.deepEqual(asked, [], 'none of these asked');

  // DeepSeek has no plan mode of its own: "dsh runs read-only here and asks only
  // to escalate past it" (`acp.rs`), so a plan task declines every request.
  for (const kind of ['edit', 'read']) {
    const plan = fakeAgent(cooperative(asksPermission(kind, `Tool ${kind}`)));
    assert.equal((await collect(turn(drivers, 'deepseek', plan, { sandbox: 'read-only', approve }))).outcome.result.ok, true, kind);
    assert.deepEqual(answerOf(plan), { outcome: { outcome: 'selected', optionId: 'reject' } }, kind);
  }
  assert.deepEqual(asked, [], 'a plan task on DeepSeek declines without asking');
});

test('A request the rules pass on goes to the host, which decides it', async () => {
  const { drivers } = createHarnessDrivers({});
  const asked = [];
  // OpenCode has a plan mode of its own, which is what stops edits there; a
  // request that still comes is the user's to decide, as in Standard mode.
  const allowed = fakeAgent(cooperative(asksPermission('read', 'Read src/a.ts')));
  const driver = turn(drivers, 'opencode', allowed, { sandbox: 'read-only', approve: async (request) => { asked.push(request); return true; } });
  assert.equal((await collect(driver)).outcome.result.ok, true);
  assert.deepEqual(answerOf(allowed), { outcome: { outcome: 'selected', optionId: 'allow' } });
  assert.deepEqual(asked, [{ toolName: 'Read src/a.ts', title: 'Read src/a.ts' }]);

  const denied = fakeAgent(cooperative(asksPermission('read', 'Read src/a.ts')));
  await collect(turn(drivers, 'opencode', denied, { sandbox: 'read-only', approve: async () => false }));
  assert.deepEqual(answerOf(denied), { outcome: { outcome: 'selected', optionId: 'reject' } });

  // Without a host the request is declined rather than left hanging.
  const hostless = fakeAgent(cooperative(asksPermission('edit')));
  assert.equal((await collect(turn(drivers, 'opencode', hostless, { sandbox: 'read-only' }))).outcome.result.ok, true);
  assert.deepEqual(answerOf(hostless), { outcome: { outcome: 'selected', optionId: 'reject' } });
});

test('A failure reports no key: what the launch marked as secret is replaced', async () => {
  const secrets = {
    source: (name) => (name === 'DEEPSEEK_API_KEY' ? 'saved' : 'none'),
    get: (name) => (name === 'DEEPSEEK_API_KEY' ? 'sk-deepseek-secret' : ''),
  };
  const { drivers } = createHarnessDrivers({ secrets });
  // The agent echoes its environment on failure, as a misconfigured CLI might.
  const leaky = fakeAgent((frame, agent) => {
    if (frame.method === 'initialize') {
      agent.stderr(`refused: key ${agent.spawnOptions.options.env.DEEPSEEK_API_KEY} is not accepted\n`);
      agent.exit(1);
    }
  });
  const { outcome } = await collect(turn(drivers, 'deepseek', leaky));
  assert.equal(outcome.result.ok, false);
  assert.equal(outcome.result.error.includes('sk-deepseek-secret'), false, 'the key is not in the failure');
  assert.match(outcome.result.error, /\[redacted\]/);
});

test('A worker turn on an ACP harness runs through the same driver and reports a RunResult', async () => {
  const { drivers } = createHarnessDrivers({});
  const agent = fakeAgent(cooperative((frame, value) => {
    if (frame.method !== 'session/prompt') return false;
    value.say({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'remote', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'From ACP.' } } } });
    return false;
  }));
  const driver = drivers.opencode({
    harness: 'opencode',
    entry: { id: 'opencode', adapter: null, command: 'path-of-opencode' },
    id: 'w1',
    prompt: 'do it',
    cwd: 'D:/w',
    sandbox: 'workspace-write',
    spawnImpl: agent.spawnImpl,
    platform: 'linux',
  });
  const { events, outcome } = await collect(driver);
  assert.equal(events.filter((event) => event.type === 'text').map((event) => event.text).join(''), 'From ACP.');
  assert.equal(outcome.result.ok, true);
  assert.deepEqual(agent.spawnOptions.args, ['acp']);

  // `acp.rs` `configure`: Copilot's ACP flags, seen at the spawn before anything else.
  const copilot = fakeAgent((frame, value) => {
    if (frame.method === 'initialize') value.exit(0);
  });
  await collect(drivers['github-copilot']({
    harness: 'github-copilot',
    entry: { id: 'github-copilot', adapter: null, command: 'path-of-copilot' },
    id: 'w2', prompt: 'do it', cwd: 'D:/w', sandbox: 'workspace-write', spawnImpl: copilot.spawnImpl, platform: 'linux',
  }));
  assert.deepEqual(copilot.spawnOptions.args, ['--no-auto-update', '--acp', '--stdio']);
});

test('ZCode runs through its app-server, started with the program and the inherited environment', async (t) => {
  const inherited = 'DSH_TEST_INHERITED_' + process.pid;
  const prior = process.env[inherited];
  process.env[inherited] = 'from-parent';
  t.after(() => {
    if (prior === undefined) delete process.env[inherited];
    else process.env[inherited] = prior;
  });
  const { drivers } = createHarnessDrivers({});
  const seen = {};
  // The program is started and is gone at once: nothing is asked of it.
  const spawnImpl = (command, args, options) => {
    Object.assign(seen, { command, args, env: options.env });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { writable: true, write: () => true, end() {} };
    setImmediate(() => child.emit('close', 0));
    return child;
  };
  const driver = drivers.zcode({
    harness: 'zcode',
    entry: { id: 'zcode', adapter: 'zcode', command: 'path-of-zcode' },
    id: 't1',
    prompt: 'go',
    cwd: 'D:/w',
    sandbox: 'read-only',
    env: { OWN: '1' },
    spawnImpl,
    platform: 'linux',
  });
  const { outcome } = await collect(driver);
  assert.equal(outcome.result.ok, false, 'a program that exits before its handshake fails the turn');
  assert.equal(seen.command, 'path-of-zcode', "the detector's program is the one started");
  assert.deepEqual(seen.args, ['app-server'], '`zcode.rs` `configure`');
  // A caller that passes a few variables must not strip the rest of the environment.
  assert.equal(seen.env[inherited], 'from-parent');
  assert.equal(seen.env.OWN, '1');
});

test('Muse starts as `muse serve` from the program the detector found, with the mode of the session', async () => {
  const { drivers } = createHarnessDrivers({});
  for (const [sandbox, flags] of [['read-only', ['--disable-write', '--disable-shell']], ['danger-full-access', ['--disable-sandbox']], ['workspace-write', []]]) {
    const seen = {};
    const spawnImpl = (command, args, options) => {
      Object.assign(seen, { command, args, env: options.env });
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = { writable: true, write: () => true, end() {} };
      setImmediate(() => child.emit('close', 0));
      return child;
    };
    const driver = drivers.muse({
      harness: 'muse',
      entry: { id: 'muse', adapter: null, command: 'path-of-muse' },
      id: 't1',
      prompt: 'go',
      cwd: 'D:/w',
      sandbox,
      spawnImpl,
      platform: 'linux',
    });
    assert.equal((await collect(driver)).outcome.result.ok, false, 'a program that exits before its handshake fails the turn');
    assert.equal(seen.command, 'path-of-muse');
    // `muse.rs` `configure` / `sandbox_args`: `serve`, then the flags of the mode.
    assert.deepEqual(seen.args, ['serve', ...flags]);
    // `muse.rs` `configure`: the launcher must never wait for a device login.
    assert.equal(seen.env.MUSE_LOGIN, '0');
  }
});
