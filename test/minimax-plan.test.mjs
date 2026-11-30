import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createStore } from '../src/store.js';
import { createWorkers } from '../src/workers.js';
import { startAcpTurn } from '../src/acp-driver.js';

/*
 * MiniMax plan admission (key minimax-plan-fix-v2):
 *
 *  - `workers.start` admits `approval: 'plan'` for the MiniMax ACP harness
 *    (its turn runs through `src/acp-driver.js`: `minimaxPermissions` sets
 *    `permissionMode` and the Plan session mode is selected), while every
 *    other non-ask mode and every other non-permission-flag adapter stays
 *    rejected as before.
 *  - The ACP driver never falls back to MiniMax's own Default mode on a
 *    Plan task: an mcode build without the advertised Plan mode fails the
 *    run instead, and the existing approval behavior (permissionMode set
 *    before the session mode) is unchanged.
 */

/* ------------------------------------------------------------- workers gate */

function fixture(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-minimax-plan-'));
  const store = createStore({ file: path.join(dir, 'state.json'), now: () => 1000 });
  const calls = [];
  const runner = {
    async run(input) {
      calls.push(input);
      return {
        id: input.id, ok: true, output: 'answer', sessionId: 'mm-native-1',
        usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 },
        exitCode: 0, stderr: '', durationMs: 5, truncated: false, timedOut: false, cancelled: false,
      };
    },
    cancel() { return true; },
  };
  const detector = { get: () => undefined };
  const secrets = { source() { return 'none'; }, get() { return ''; } };
  const workers = createWorkers({ store, detector, runner, secrets, now: () => 2000, ...options });
  return { dir, store, workers, calls };
}

test('a MiniMax plan worker is admitted where the ACP driver runs its turn', async (t) => {
  const { dir, workers, calls } = fixture();
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const worker = await workers.start({ agent: 'minimax', prompt: 'Plan only', approval: 'plan' });
  assert.equal(worker.status, 'idle');
  assert.equal(worker.approval, 'plan');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].approval, 'plan');
});

test('MiniMax ask and full stay admitted and non-plan permission modes stay rejected', async (t) => {
  const { dir, workers } = fixture();
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const asked = await workers.start({ agent: 'minimax', prompt: 'Ask first', approval: 'ask' });
  assert.equal(asked.approval, 'ask');
  for (const mode of ['auto', 'review']) {
    await assert.rejects(
      () => workers.start({ agent: 'minimax', prompt: 'No', approval: mode }),
      /does not support approval mode/,
    );
  }
  // Full access is the `permissionMode` config at `bypassPermissions`; the
  // driver fails the run when mcode does not advertise it, so it is admitted.
  const full = await workers.start({ agent: 'minimax', prompt: 'All in', approval: 'full' });
  assert.equal(full.status, 'idle');
  assert.equal(full.approval, 'full');
});

test('other adapters without permission flags still cannot run plan', async (t) => {
  const { dir, workers } = fixture();
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  for (const agent of ['kimi', 'grok', 'deepseek']) {
    await assert.rejects(
      () => workers.start({ agent, prompt: 'No', approval: 'plan' }),
      /does not support approval mode "plan"/,
    );
  }
});

/* --------------------------------------------------------------- ACP driver */

/** An ACP agent over a fake stdio, after `test/acp-driver.test.mjs`. */
function fakeAgent(reply) {
  const agent = {
    written: [],
    say(frame) { child.stdout.emit('data', `${JSON.stringify(frame)}\n`); },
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
      end() { setImmediate(() => child.emit('close', 0)); },
    };
    return child;
  };
  return agent;
}

const MINIMAX_CAPABILITIES = {
  protocolVersion: 1,
  agentCapabilities: { loadSession: true, promptCapabilities: { image: false }, mcpCapabilities: { http: true } },
};

/** A `session/new` result with MiniMax's `permissionMode` option and the given mode choices. */
const minimaxSession = (modes) => ({
  sessionId: 'mm-remote',
  configOptions: [
    {
      id: 'permissionMode', category: 'permissions', type: 'select', currentValue: 'bypassPermissions',
      options: [{ value: 'default' }, { value: 'auto' }, { value: 'bypassPermissions' }],
    },
    { id: 'mode', category: 'mode', type: 'select', currentValue: 'default', options: modes },
  ],
});

const PLAN_AND_DEFAULT = [{ value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' }];
const DEFAULT_ONLY = [{ value: 'default', name: 'Default' }];

/** A `session/update` notification, as `test/acp-driver.test.mjs` builds them. */
function update(sessionId, value) {
  return { jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: value } };
}

function cooperative({ session, prompt = { stopReason: 'end_turn' } } = {}) {
  return (frame, agent) => {
    if (frame.method === 'initialize') agent.say({ jsonrpc: '2.0', id: frame.id, result: MINIMAX_CAPABILITIES });
    else if (frame.method === 'session/new') agent.say({ jsonrpc: '2.0', id: frame.id, result: session });
    else if (frame.method === 'session/prompt') {
      agent.say(update('mm-remote', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Plan ready' } }));
      agent.say({ jsonrpc: '2.0', id: frame.id, result: prompt });
    } else if (frame.id !== undefined) agent.say({ jsonrpc: '2.0', id: frame.id, result: {} });
  };
}

function minimaxTurn(agent, extra = {}) {
  return startAcpTurn({
    harness: 'minimax',
    id: 'mm-turn',
    prompt: 'Investigate, then plan',
    cwd: 'D:/w',
    launch: { command: 'mcode', args: ['acp'] },
    sandbox: 'read-only',
    spawnImpl: agent.spawnImpl,
    platform: 'linux',
    ...extra,
  });
}

async function collect(driver) {
  const events = [];
  for (;;) {
    const next = await driver.events.next();
    if (next.done) return { events, end: next.value };
    events.push(next.value);
  }
}

test('MiniMax plan sets permissionMode first, then the Plan session mode, with no read-only prefix', async () => {
  const agent = fakeAgent(cooperative({ session: minimaxSession(PLAN_AND_DEFAULT) }));
  const { events, end } = await collect(minimaxTurn(agent));
  assert.equal(end.result.ok, true);

  const methods = agent.written.map((frame) => frame.method);
  // The permissionMode setting goes out before the session mode, and Plan
  // resets the CLI's own bypassPermissions default.
  const settings = agent.written.filter((frame) => frame.method === 'session/set_config_option');
  assert.equal(settings.length, 2);
  assert.deepEqual(settings[0].params, { sessionId: 'mm-remote', configId: 'permissionMode', value: 'default' });
  assert.deepEqual(settings[1].params, { sessionId: 'mm-remote', configId: 'mode', value: 'plan' });
  assert.ok(methods.indexOf('session/set_config_option') < methods.indexOf('session/prompt'));

  // Native Plan mode: the prompt carries no read-only prefix.
  const sent = agent.written.find((frame) => frame.method === 'session/prompt');
  assert.equal(sent.params.prompt.at(-1).text, 'Investigate, then plan');
  assert.ok(events.some((event) => event.type === 'text'));
});

test('MiniMax plan fails instead of falling back to its Default mode', async () => {
  const agent = fakeAgent(cooperative({ session: minimaxSession(DEFAULT_ONLY) }));
  const { end } = await collect(minimaxTurn(agent));
  assert.equal(end.result.ok, false);
  assert.match(end.result.error, /does not advertise the Plan mode/);
  // No prompt was sent, and no permissionMode note can make Default read-only.
  assert.equal(agent.written.some((frame) => frame.method === 'session/prompt'), false);
});

test('MiniMax non-plan modes keep the existing fallback behavior', async () => {
  // An mcode build advertising only Plan beside the modes a Standard task
  // wants: the generic fallback still applies outside Plan.
  const agent = fakeAgent(cooperative({ session: minimaxSession([{ value: 'plan', name: 'Plan' }]) }));
  const { end } = await collect(minimaxTurn(agent, { sandbox: 'workspace-write' }));
  assert.equal(end.result.ok, true);
  const settings = agent.written.filter((frame) => frame.method === 'session/set_config_option');
  assert.equal(settings.length, 1);
  assert.deepEqual(settings[0].params, { sessionId: 'mm-remote', configId: 'permissionMode', value: 'auto' });
  assert.equal(agent.written.some((frame) => frame.method === 'session/prompt'), true);
});
