/**
 * Codex through the driver table: how `src/harness-drivers.js` puts
 * `codex-appserver-driver.js` behind the harness, and what the host adds —
 * the approval card and the question card. The driver's own tests cover the
 * protocol; this file is
 * only the join. The app-server is a fake stdio, as in
 * `test/codex-appserver-driver.test.mjs`; no real Codex is ever started.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHarnessDrivers } from '../src/harness-drivers.js';
import { openTurnMcp } from '../src/turn-mcp.js';
import { TELEMETRY_OPT_OUT_ENV } from '../src/harness-privacy.js';
import { progressMcpServer, progressSnapshotTool } from '../src/visual-progress-tool.js';

const THREAD = 'main';
const TURN = 'turn-main';
const APPROVAL_ID = 77;
/**
 * codex_stream_tests.rs
 * `child_approval_requests_wait_for_the_user_and_preserve_the_rpc_id`: the
 * app-server asks whether it may run a command.
 */
const APPROVAL = {
  id: APPROVAL_ID,
  method: 'item/commandExecution/requestApproval',
  params: { threadId: THREAD, turnId: TURN, itemId: 'tool1', command: 'git status' },
};

/**
 * An app-server over a fake stdio. Its turn asks to run one command; once the
 * client has answered, the answer streams and the turn completes.
 */
function fakeCodex(request = APPROVAL) {
  const fake = { spawned: null, child: null };
  fake.spawnImpl = (command, args, options) => {
    fake.spawned = { command, args, options };
    const child = new EventEmitter();
    fake.child = child;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.written = [];
    child.stdin = {
      writable: true,
      write(line) {
        const frame = JSON.parse(line);
        child.written.push(frame);
        queueMicrotask(() => answer(frame));
      },
      end() {
        child.stdin.writable = false;
        queueMicrotask(() => child.emit('close', 0));
      },
    };
    child.say = (frame) => child.stdout.emit('data', `${JSON.stringify(frame)}\n`);
    const answer = (frame) => {
      const reply = (result) => child.say({ id: frame.id, result });
      if (frame.method === 'initialize') return reply({});
      if (frame.method === 'thread/start' || frame.method === 'thread/resume') return reply({ thread: { id: THREAD } });
      if (frame.method === 'thread/goal/get') return reply({ goal: null });
      if (frame.method === 'turn/start') {
        reply({ turn: { id: TURN } });
        child.say(request);
        return undefined;
      }
      // The client's answer to the request (a response has no method).
      if (frame.id === request.id && frame.method === undefined) {
        child.say({ method: 'item/agentMessage/delta', params: { threadId: THREAD, turnId: TURN, itemId: 'commentary', delta: 'Checked.' } });
        child.say({ method: 'turn/completed', params: { threadId: THREAD, turn: { id: TURN, status: 'completed' } } });
      }
      return undefined;
    };
    return child;
  };
  return fake;
}

const NO_CONFIG = () => { throw new Error('ENOENT'); };

async function collect(driver) {
  const events = [];
  for (;;) {
    const next = await driver.events.next();
    if (next.done) return { events, outcome: next.value ?? {} };
    events.push(next.value);
  }
}

/** A Codex turn as `engine.js` passes it, on the fake app-server. */
function turn(extra = {}, request = APPROVAL, driverOptions = {}) {
  const fake = fakeCodex(request);
  const { drivers } = createHarnessDrivers(driverOptions);
  const driver = drivers.codex({
    harness: 'codex',
    entry: { id: 'codex', adapter: 'codex', command: 'path-of-codex' },
    id: 'turn-1',
    prompt: 'Explain this project',
    cwd: 'D:/w',
    sandbox: 'workspace-write',
    spawnImpl: fake.spawnImpl,
    platform: 'linux',
    readFileSync: NO_CONFIG,
    ...extra,
  });
  return { driver, fake };
}

test('Codex runs as the app-server of the program the detector found', async () => {
  const { driver, fake } = turn();
  const { events, outcome } = await collect(driver);
  assert.equal(fake.spawned.command, 'path-of-codex');
  // `providers.rs` `configure_command`: the app-server with goals, and no thread
  // limit unless the user's own config sets one.
  assert.deepEqual(fake.spawned.args, ['app-server', '--enable', 'goals', '-c', 'agents.max_threads=1024']);
  assert.equal(events.filter((event) => event.type === 'text').map((event) => event.text).join(''), 'Checked.');
  assert.equal(outcome.result.ok, true);
  assert.equal(outcome.result.sessionId, THREAD, 'the thread is what a later turn resumes');
});

test('A worker\'s per-start argv leads the app-server\'s own, where the real CLI takes it', async () => {
  // `workers.js` forwards `extraArgs` for codex and `runner-drivers.js` hands them to the
  // driver; on the real Codex 0.169.1 `codex -c … app-server` answers `initialize`.
  const { driver, fake } = turn({ extraArgs: ['-c', 'model_reasoning_effort="low"'] });
  const { outcome } = await collect(driver);
  assert.deepEqual(fake.spawned.args, ['-c', 'model_reasoning_effort="low"', 'app-server', '--enable', 'goals', '-c', 'agents.max_threads=1024']);
  assert.equal(outcome.result.ok, true);
});

test('Codex reads telemetry preferences for each app-server launch', async () => {
  let off = true;
  const driverOptions = {
    telemetryOff: () => off,
    environmentFor: () => off ? TELEMETRY_OPT_OUT_ENV : {},
  };
  const extra = { env: { DO_NOT_TRACK: '0' }, extraArgs: ['-c', 'model_reasoning_effort="low"'] };
  const optedOut = turn({ ...extra, env: {} }, APPROVAL, driverOptions);
  assert.equal((await collect(optedOut.driver)).outcome.result.ok, true);
  assert.deepEqual(optedOut.fake.spawned.args.slice(0, 7), [
    '-c', 'analytics.enabled=false', '-c', 'feedback.enabled=false', ...extra.extraArgs, 'app-server',
  ]);
  for (const [key, value] of Object.entries(TELEMETRY_OPT_OUT_ENV)) {
    assert.equal(optedOut.fake.spawned.options.env[key], value, key);
  }

  off = false;
  const restored = turn(extra, APPROVAL, driverOptions);
  assert.equal((await collect(restored.driver)).outcome.result.ok, true);
  assert.deepEqual(restored.fake.spawned.args.slice(0, 3), [...extra.extraArgs, 'app-server']);
  assert.equal(restored.fake.spawned.options.env.DO_NOT_TRACK, '0');
});

test('Codex advertises dynamic team tools on create and dispatches existing tools on resume', async (t) => {
  const tool = {
    name: 'agent_hub_worker_list',
    execute: async (_args, exec) => ({ cwd: exec.agent.session.header.cwd }),
  };
  const mcpServer = await openTurnMcp({
    mcp: { tools: new Map([[tool.name, tool]]) }, cwd: 'D:/w', sandbox: 'workspace-write', dynamic: true,
  });
  t.after(mcpServer.close);
  const request = {
    id: 96,
    method: 'item/tool/call',
    params: { threadId: THREAD, turnId: TURN, namespace: null, tool: tool.name, arguments: {}, callId: 'worker-list' },
  };
  for (const resumeSessionId of [null, THREAD]) {
    const { driver, fake } = turn({ mcpServer, resumeSessionId }, request);
    assert.equal((await collect(driver)).outcome.result.ok, true);
    const open = fake.child.written.find((frame) => frame.method === (resumeSessionId ? 'thread/resume' : 'thread/start'));
    assert.deepEqual(open.params.dynamicTools, resumeSessionId ? undefined : mcpServer.dynamicTools);
    assert.deepEqual(fake.child.written.find(({ id }) => id === request.id).result, {
      success: true,
      contentItems: [{ type: 'inputText', text: '{"cwd":"D:/w"}' }],
    });
  }
});

test('An approval goes to the host and is answered with its decision', async () => {
  const asked = [];
  const allowed = turn({ approve: async (request) => { asked.push(request); return true; } });
  assert.equal((await collect(allowed.driver)).outcome.result.ok, true);
  assert.deepEqual(asked, [{ toolName: 'git status', reason: 'git status' }], 'the card names the command');
  assert.deepEqual(
    allowed.fake.child.written.find((frame) => frame.id === APPROVAL_ID),
    { jsonrpc: '2.0', id: APPROVAL_ID, result: { decision: 'accept' } },
  );

  const denied = turn({ approve: async () => false });
  assert.equal((await collect(denied.driver)).outcome.result.ok, true);
  assert.equal(denied.fake.child.written.find((frame) => frame.id === APPROVAL_ID).result.decision, 'decline');

  // Without a host nobody can approve: the command is declined, never left waiting.
  const hostless = turn();
  const { outcome } = await collect(hostless.driver);
  assert.equal(outcome.result.ok, true);
  assert.equal(hostless.fake.child.written.find((frame) => frame.id === APPROVAL_ID).result.decision, 'decline');
});

test('Codex asks the host to approve tools only for its bound session MCP server and thread', async () => {
  const reason = 'Allow the progress MCP tool to run?';
  const params = { threadId: THREAD, turnId: TURN, serverName: progressMcpServer, mode: 'form',
    message: reason, requestedSchema: { type: 'object', properties: {} } };
  const asked = [];
  const options = { mcpServer: { name: progressMcpServer, url: 'http://127.0.0.1:3000/mcp', headers: [] },
    approve: async request => { asked.push(request); return true; } };
  const request = { id: 99, method: 'mcpServer/elicitation/request', params };
  const approved = turn(options, request);
  await collect(approved.driver);
  assert.deepEqual(approved.fake.child.written.find(frame => frame.id === 99).result,
    { action: 'accept', content: {}, _meta: null });
  const declined = turn({ ...options, approve: async () => false }, request);
  await collect(declined.driver);
  assert.equal(declined.fake.child.written.find(frame => frame.id === 99).result.action, 'decline');
  const unrelated = turn(options, { ...request, params: { ...params, serverName: 'different-server' } });
  await collect(unrelated.driver);
  assert.equal(unrelated.fake.child.written.find(frame => frame.id === 99).error.code, -32601);
  const designReason = `Allow the ${progressMcpServer} MCP server to run tool "pandacode_design_resolve"?`;
  const design = turn(options, { ...request, params: { ...params, message: designReason } });
  await collect(design.driver);
  assert.equal(design.fake.child.written.find(frame => frame.id === 99).result.action, 'accept');
  assert.deepEqual(asked, [
    { toolName: progressSnapshotTool, reason },
    { toolName: 'pandacode_design_resolve', reason: designReason },
  ]);
});

/**
 * `host_tools.rs` `input_request`: Codex asks the user a question, in the
 * recorded shape of `providers.rs` `codex_structured_questions_are_forwarded_before_reply`.
 */
const QUESTION = {
  id: 'approach',
  header: 'Approach',
  question: 'How should this be done?',
  isOther: false,
  isSecret: false,
  options: [{ label: 'Small change', description: 'Stay focused' }, { label: 'Full revision', description: 'Rework the module' }],
};
const QUESTION_ID = 78;
const ASKING = {
  id: QUESTION_ID,
  method: 'item/tool/requestUserInput',
  params: { threadId: THREAD, turnId: TURN, itemId: 'question', isBlocking: true, questions: [QUESTION] },
};

test('A question goes to the host\'s question card, and its answer goes back in the question form', async () => {
  const asked = [];
  const answered = turn({
    askQuestions: async (questions) => { asked.push(questions); return { answers: { approach: ['Full revision'] } }; },
  }, ASKING);
  assert.equal((await collect(answered.driver)).outcome.result.ok, true, 'the turn waits for the answer, then goes on');
  // The card gets the reference's question form (`host_inputs.rs` `questions`), as the driver normalized it.
  assert.deepEqual(asked, [[QUESTION]]);
  assert.deepEqual(
    answered.fake.child.written.find((frame) => frame.id === QUESTION_ID),
    { jsonrpc: '2.0', id: QUESTION_ID, result: { answers: { approach: { answers: ['Full revision'] } } } },
  );

  // A card the user dismisses is the cancel (`host_tools.rs` `user_input` with no answers).
  const dismissed = turn({ askQuestions: async () => ({ answers: {} }) }, ASKING);
  assert.equal((await collect(dismissed.driver)).outcome.result.ok, true);
  assert.deepEqual(dismissed.fake.child.written.find((frame) => frame.id === QUESTION_ID).result, { answers: {} });

  // Nobody to ask (a worker's turn, a host without the card): cancelled at once, never left waiting.
  const bare = turn({}, ASKING);
  assert.equal((await collect(bare.driver)).outcome.result.ok, true);
  assert.deepEqual(bare.fake.child.written.find((frame) => frame.id === QUESTION_ID).result, { answers: {} });

  // What the driver does with an answer that is not one is its own rule: refused, never left open.
  const nothing = turn({ askQuestions: async () => undefined }, ASKING);
  await collect(nothing.driver);
  assert.equal(nothing.fake.child.written.find((frame) => frame.id === QUESTION_ID).error.code, -32601);
  const broken = turn({ askQuestions: async () => { throw new Error('no question UI'); } }, ASKING);
  await collect(broken.driver);
  assert.deepEqual(broken.fake.child.written.find((frame) => frame.id === QUESTION_ID).error, { code: -32603, message: 'no question UI' });
});
