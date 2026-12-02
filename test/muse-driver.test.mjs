import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  MUSE_ENV,
  READ_ONLY_PLAN_PREFIX,
  SIGN_IN,
  approvalMode,
  createMuseMapper,
  createMuseProtocol,
  failureDetail,
  mcpServers,
  museArgs,
  museMode,
  questionForm,
  sandboxArgs,
  startMuseTurn,
  startupTimeoutError,
  toolStatus,
  useStartupStep,
  validEffort,
  writePaths,
} from '../src/muse-driver.js';
import { createHarnessDrivers } from '../src/harness-drivers.js';
import { VERSION } from '../src/version.js';

/**
 * A Muse in `serve` mode: an EventEmitter child whose stdin is answered by a
 * script. `start(options, script)` returns the driver and the child. `via` is
 * the turn starter: the driver's own, unless a test goes through
 * `src/harness-drivers.js`.
 */
function start(options, script = () => {}, via = startMuseTurn) {
  const children = [];
  const spawnImpl = (command, args, spawnOptions) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.command = command;
    child.args = args;
    child.options = spawnOptions;
    child.written = [];
    child.stdin = {
      writable: true,
      write(line) {
        child.written.push(line);
        queueMicrotask(() => script(child, JSON.parse(line), child.written.length));
      },
      end() { child.stdin.writable = false; },
    };
    child.say = (frame) => child.stdout.emit('data', `${JSON.stringify(frame)}\n`);
    child.exit = (code) => child.emit('close', code);
    children.push(child);
    return child;
  };
  const driver = via({ id: 'turn-1', prompt: 'hello', spawnImpl, platform: 'linux', ...options });
  return { driver, child: children[0] };
}

async function collect(driver) {
  const events = [];
  for (;;) {
    const next = await driver.events.next();
    if (next.done) return { events, outcome: next.value ?? {} };
    events.push(next.value);
  }
}

const tick = (ms = 10) => new Promise((resolve) => { setTimeout(resolve, ms); });
const joined = (events, type) => events.filter((event) => event.type === type).map((event) => event.text).join('');
const kinds = (step) => step.events.map((event) => event.kind);
const sent = (child) => child.written.map((line) => JSON.parse(line));
const methods = (frames) => frames.map((frame) => frame.method).filter(Boolean);
const isV7 = (id) => /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);

/* ------------------------------------------------------------ recorded frames */

/** `muse.rs` tests: the ids, and frames recorded from `muse serve` 1.4.12. */
const SESSION_ID = '01a16681-4036-7383-ab96-9dd8865524d8';
const TURN_ID = '01a16681-41b4-771e-a65f-9bffe29d423d';
const ITEM = 'ee208876-6212-48ea-85ee-148fbff061a4';

/** `muse.rs` tests `initialized()`: the `initialize` result. */
const INITIALIZED = { jsonrpc: '2.0', id: 1, result: { serverInfo: { name: 'muse', version: '1.4.12' }, userAgent: 'muse-build/1.4.12 (serve; macos-aarch64)', museHome: '/Users/sample/.local/share/muse', platformFamily: 'unix', platformOs: 'macos', schema: { version: 1, fingerprint: 'sha256:cfdb' }, grantedCapabilities: ['sessionMcp'], experimentalApi: false, sessionDurability: 'durable', sandboxAvailability: 'available' } };
/** `muse.rs` tests `session_result()`. */
const SESSION_RESULT = { jsonrpc: '2.0', id: 2, result: { session: { sessionId: SESSION_ID, path: '/s/session.jsonl', status: 'idle', activeTurnId: null, createdAt: '2026-10-23T02:05:09.072691Z', updatedAt: '2026-10-23T02:05:09.082737Z', workspaceRoot: '/tmp', providerId: 'meta', modelId: 'muse-spark-1.3', turnCount: 0, forkedFrom: null, sideFrom: null, approvalMode: { mode: 'promptUnmatched', source: 'startup', lastCommandId: null }, kind: 'root' }, viewCursor: `v4:${SESSION_ID}:1` } };
/** `muse.rs` tests `turn_result()`. */
const TURN_RESULT = { jsonrpc: '2.0', id: 6, result: { commandId: TURN_ID, status: 'accepted', turnId: TURN_ID, startedNewTurn: true, disposition: 'started' } };
/** `muse.rs` tests `started()`: the answers to `session/setApprovalMode` and `session/setModel` of a resumed session. */
const MODE_SET = { jsonrpc: '2.0', id: 3, result: { commandId: 'c', status: 'accepted', applyOutcome: 'completed' } };
const MODEL_SET = { jsonrpc: '2.0', id: 4, result: { commandId: 'c', status: 'accepted' } };
/** `muse.rs` tests `a_leading_slash_runs_a_listed_skill_as_a_skill_part`: the `skill/list` result. */
const SKILLS = { jsonrpc: '2.0', id: 5, result: { skills: [{ selector: 'review', displayName: 'review', description: 'Review', source: 'user' }] } };

/** `muse.rs` tests `frame()`: a notification of the session. */
function frame(method, params) {
  return { jsonrpc: '2.0', method, params: { sessionId: SESSION_ID, ...params } };
}

/** `muse.rs` tests `new_session_starts_with_mode_model_and_tools_then_streams_the_turn`: the end of the recorded turn. */
const COMPLETED = frame('turn/completed', { turnId: TURN_ID, terminal: 'completed', durationMs: 10826 });
const completed = (process) => process.say(COMPLETED);
/** "Muse ends an interrupted turn with `turn/completed` (terminal `cancelled`)" (`pi.rs::stop_settled`); the frame has no recording of its own. */
const CANCELLED = frame('turn/completed', { turnId: TURN_ID, terminal: 'cancelled' });

/** `muse.rs` tests `tool_calls_show_arguments_output_and_write_provenance`. */
const TOOL_ITEM = { itemId: 't1', kind: 'toolCall', turnId: TURN_ID, revision: 1, status: 'inProgress', tool: 'bash', callId: 'call_1', args: '{"command":"touch a.txt","description":"Create empty file a.txt"}' };

/** Recorded `approval/request` for a sandbox escalation (`muse.rs` tests `approval_request()`). */
const approvalRequest = () => ({ jsonrpc: '2.0', id: 1, method: 'approval/request', params: { sessionId: SESSION_ID, approvalId: '01a16683-f9d7-70e2-b1f4-2fb1747918af', turnId: TURN_ID, taskId: '01a16683-f9d7-70e2-b1f4-2fb1747918af', itemId: '01a16683-f9d7-70e2-b1f4-2fb1747918af', toolCallId: 'call_1', toolName: 'bash', rawArgs: '{"command":"git config --global user.musetest yes","sandbox_permissions":"require_escalated"}', viewCursor: 'v4:x:30', subject: { kind: 'shell', command: 'git config --global user.musetest yes', workspaceRoot: '/private/tmp/ws', stages: [] }, currentRequirementId: { approvalId: '01a16683-f9d7-70e2-b1f4-2fb1747918af', sourceIndex: 0 }, availableChoices: [{ choiceId: 'allow_once', label: 'Allow once', decision: 'approved', scope: 'once' }, { choiceId: 'abort', label: 'Reject', decision: 'abort', scope: 'once', acceptsFeedback: true }], protectedWrite: false, judgeEscalated: false } });

/** Recorded `userInput/request` (`muse.rs` tests `questions_use_the_shared_form_and_answer_with_labels_or_free_text`). */
const questionRequest = () => ({ jsonrpc: '2.0', id: 1, method: 'userInput/request', params: { sessionId: SESSION_ID, userInputId: '01a16681-cd7e-76c0-ace5-1e54691d6731', turnId: TURN_ID, itemId: 'i', toolCallId: 'call_2', toolName: 'request_user_input', viewCursor: 'v', questions: [{ id: 'color_pref', header: 'Color', question: 'Do you prefer red or blue?', selection: { mode: 'single' }, options: [{ label: 'Red' }, { label: 'Blue' }] }] } });

/** Recorded `userInput/request` with a multi-select question, Muse 1.4.12 (`muse.rs` tests `multi_select_request()`). */
const multiSelectRequest = () => ({ jsonrpc: '2.0', id: 1, method: 'userInput/request', params: { sessionId: SESSION_ID, userInputId: '01a166a3-7c4a-7a20-963b-428d600daa92', turnId: TURN_ID, itemId: '01a166a3-7c4a-7a20-963b-428d600daa92', toolCallId: 'call_01a166a3772775eea5640b1ef0ec4ef4', toolName: 'request_user_input', viewCursor: 'v4:x:9', questions: [{ id: 'which-fruits', header: 'Fruits', question: 'Which fruits?', selection: { mode: 'multiple', minSelections: 1, maxSelections: 3 }, options: [{ label: 'Apple' }, { label: 'Banana' }, { label: 'Cherry' }] }] } });

/**
 * A Muse that answers the handshake with the recorded frames of `muse.rs`
 * tests `started()`. `handlers` replaces the answer to a method; a `turn/start`
 * is answered with the recorded turn id first, unless `turnResult` is false.
 */
function serve(handlers = {}, { turnResult = true } = {}) {
  const table = {
    initialize: (process) => process.say(INITIALIZED),
    'session/start': (process) => process.say(SESSION_RESULT),
    'session/resume': (process) => process.say(SESSION_RESULT),
    'session/setApprovalMode': (process) => process.say(MODE_SET),
    'session/setModel': (process) => process.say(MODEL_SET),
    'skill/list': (process) => process.say(SKILLS),
    ...handlers,
  };
  return (process, frame) => {
    if (frame.method === 'turn/start' && turnResult) process.say(TURN_RESULT);
    table[frame.method]?.(process, frame);
  };
}

/** The recorded frames of a turn answering "hi", with a tool call in it. */
function answerTurn(process) {
  process.say(frame('turn/started', { turnId: TURN_ID, commandId: TURN_ID }));
  process.say(frame('item/completed', { item: { itemId: 'r', kind: 'reasoning', turnId: TURN_ID, status: 'completed', text: 'Weighing options' } }));
  process.say(frame('item/started', { item: TOOL_ITEM }));
  process.say(frame('item/started', { item: { itemId: 'r', kind: 'reminderChild', turnId: TURN_ID, revision: 1, status: 'inProgress', fallbackText: 'Reminder child session' } }));
  process.say(frame('item/started', { item: { itemId: ITEM, kind: 'agentMessage', turnId: TURN_ID, revision: 1, status: 'inProgress', text: '' } }));
  process.say(frame('item/delta', { itemId: ITEM, field: 'text', delta: 'hi' }));
  process.say(frame('item/completed', { item: { ...TOOL_ITEM, status: 'completed', visibleOutput: '{"exit_code": 0}' } }));
  process.say(frame('item/completed', { item: { itemId: ITEM, kind: 'agentMessage', turnId: TURN_ID, revision: 2, status: 'completed', text: 'hi', messagePhase: 'finalAnswer' } }));
  process.say(frame('session/contextUsage', { windowTokens: 1007997, usedTokens: 31669, pressure: 'normal' }));
  process.say(frame('turn/foregroundCompleted', { turnId: TURN_ID, blockingAgents: ['goal-reminder'] }));
  process.say(COMPLETED);
}

/* ------------------------------------------------------------- pure pieces */

/** `providers.rs` tests `config("muse")`: the folder and the prompt of a test run. */
const PROTOCOL = Object.freeze({ cwd: '/tmp', prompt: 'Explain this project' });

/** `muse.rs` tests `started()`: a session through its handshake, with the turn started. */
function started(mode = 'ask', model = 'default', resume = false) {
  const p = createMuseProtocol({ ...PROTOCOL, mode, model, reasoningEffort: 'low', ...(resume ? { resumeId: SESSION_ID } : {}) });
  const writes = [p.initial()];
  writes.push(...p.receive(INITIALIZED).write);
  const step = p.receive(SESSION_RESULT);
  assert.equal(step.events[0].kind, 'session');
  assert.equal(step.events[0].text, SESSION_ID);
  writes.push(...step.write);
  if (resume) {
    writes.push(...p.receive(MODE_SET).write);
    if (model !== 'default') writes.push(...p.receive(MODEL_SET).write);
  }
  p.receive(TURN_RESULT);
  return { p, writes };
}

test('the modes map to wire approval modes and process sandbox flags', () => {
  // `muse.rs` tests `modes_map_to_wire_approval_modes_and_process_sandbox_flags`
  assert.equal(approvalMode('ask'), 'promptUnmatched');
  assert.equal(approvalMode('auto'), 'onRequest');
  assert.equal(approvalMode('plan'), 'denyUnmatched');
  assert.equal(approvalMode('full'), 'allowAll');
  assert.deepEqual(sandboxArgs('plan'), ['--disable-write', '--disable-shell']);
  assert.deepEqual(sandboxArgs('full'), ['--disable-sandbox']);
  assert.deepEqual(sandboxArgs('ask'), []);
  assert.deepEqual(sandboxArgs('auto'), []);
  // `muse.rs::configure` on a `Command::new("muse")`, for a full-access task.
  assert.deepEqual(museArgs({ mode: 'full' }), ['serve', '--disable-sandbox']);
  // With telemetry off, the opt-out follows `serve`: Muse refuses root options before it.
  assert.deepEqual(museArgs({ mode: 'full', telemetryOff: true }), ['serve', '-c', 'telemetry.enabled=false', '--disable-sandbox']);
  assert.deepEqual(museArgs({ mode: 'plan' }), ['serve', '--disable-write', '--disable-shell']);
  assert.deepEqual(museArgs(), ['serve']);
  // The launcher must never wait for a device login on the pipes.
  assert.deepEqual(MUSE_ENV, { MUSE_LOGIN: '0' });
  // `muse.rs` tests `tool_calls_show_arguments_output_and_write_provenance` (`tool_status` through it) and `write_paths`.
  assert.deepEqual(['inProgress', 'completed', 'failed', ''].map(toolStatus), ['running', 'completed', 'failed', 'failed']);
  assert.deepEqual(writePaths('write_file', { path: 'src/a.rs' }), ['src/a.rs']);
  assert.deepEqual(writePaths('apply_patch', { input: '*** Begin Patch\n*** Update File: b.rs\n*** End Patch' }), ['b.rs']);
  assert.equal(writePaths('read_file', { path: 'a' }), null);
  // No fixture of its own: `engine.js` `turnPermissions` reads the sandbox this way, and `muse.rs::EFFORTS` is the list.
  assert.equal(museMode(null), 'plan');
  assert.equal(museMode('read-only'), 'plan');
  assert.equal(museMode('workspace-write'), 'auto');
  assert.equal(museMode('danger-full-access'), 'full');
  assert.equal(museMode('nonsense'), 'plan');
  assert.deepEqual(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map(validEffort), new Array(8).fill(true));
  assert.deepEqual(['turbo', '', 'High', undefined].map(validEffort), new Array(4).fill(false));
});

test('failureDetail keeps the cause of a failed run visible after noisy stderr', () => {
  // `diagnostics.rs` tests `startup_warnings_never_hide_the_final_exception`
  const noise = 'Python DeprecationWarning: startup compatibility warning\n'.repeat(400);
  const result = failureDetail('Provider exited before responding', `${noise}Traceback (most recent call last):\n  File runtime.py, line 42\nValueError: invalid cwd \\\\?\\C:\\project\n`);
  assert.ok(result.split('\n')[1].startsWith('ValueError: invalid cwd'));
  assert.ok(result.endsWith('ValueError: invalid cwd \\\\?\\C:\\project'));
  assert.ok(Array.from(result).length < 3500);

  // `diagnostics.rs` tests `node_error_properties_and_structured_provider_error_are_preserved`
  const node = failureDetail('ACP session/new: Internal error', "\u{1b}[31mError: EISDIR: illegal operation on a directory, lstat 'C:'\u{1b}[0m\n at realpathSync (node:fs:2706)\n code: 'EISDIR',\n syscall: 'lstat',\n path: 'C:'\n");
  assert.ok(node.startsWith('ACP session/new: Internal error\nError: EISDIR:'));
  assert.ok(node.includes("path: 'C:'"));
  assert.equal(node.includes('\u{1b}'), false);
  assert.equal(failureDetail('An explicit provider error', ''), 'An explicit provider error');

  // `diagnostics.rs` tests `bounded_tail_is_unicode_safe_and_warnings_are_not_promoted`
  assert.ok(failureDetail('Provider failed', 'DeprecationWarning: ErrorClass is deprecated').startsWith('Provider failed\nDetails:'));

  // `diagnostics.rs` tests `diagnostic_credentials_are_not_sent_to_the_ui`
  const redacted = failureDetail('Authentication failed', 'Authorization: Bearer fixture-secret\napi_key=fixture-key\nrefresh_token: fixture-refresh\nError: credentials expired');
  assert.equal(redacted.includes('fixture-'), false);
  assert.ok(redacted.includes('credentials expired'));
});

test('startupTimeoutError says how far the session got', () => {
  // `providers.rs` tests `startup_timeout_says_how_far_it_got_and_keeps_stderr` and `startup_deadline_renews_with_progress_up_to_the_limit`; the wording is `startup_timeout_error`'s.
  assert.equal(startupTimeoutError(4999, false), 'Agent initialization timed out after 4 s: the agent never answered after it was launched. A first run or a busy computer can be this slow, so send again. If it keeps happening, check the CLI\'s login and configuration in a terminal.');
  assert.equal(startupTimeoutError(121_000, true), 'Agent initialization timed out after 121 s: the agent stopped answering while its session was opening. A first run or a busy computer can be this slow, so send again. If it keeps happening, check the CLI\'s login and configuration in a terminal.');
});

test('the host\'s tool server is an MSP mcpServers entry', () => {
  // `muse.rs` tests `new_session_starts_with_mode_model_and_tools_then_streams_the_turn` (the `pandacode_architect` entry)
  assert.deepEqual(mcpServers({ type: 'http', name: 'pandacode_architect', url: 'http://127.0.0.1:9/mcp', headers: [{ name: 'Authorization', value: 'Bearer t' }] }), {
    pandacode_architect: { transport: 'streamableHttp', url: 'http://127.0.0.1:9/mcp', headers: { Authorization: 'Bearer t' } },
  });
});

/* ---------------------------------------------------------------- protocol */

test('completed reasoning items surface as reasoning', () => {
  // `muse.rs` tests `completed_reasoning_items_surface_as_thinking_events`
  const { p } = started();
  const step = p.receive(frame('item/completed', { item: { itemId: 'r', kind: 'reasoning', turnId: TURN_ID, status: 'completed', text: 'Weighing options' } }));
  assert.ok(step.events.some((event) => event.kind === 'thinking' && event.text === 'Weighing options'));
  // A reasoning item that started says so; the engine has no event for a status.
  assert.deepEqual(kinds(p.receive(frame('item/started', { item: { itemId: 'r2', kind: 'reasoning', turnId: TURN_ID, status: 'inProgress' } }))), ['status']);
});

test('a new session starts with mode, model and tools, then streams the turn', () => {
  // `muse.rs` tests `new_session_starts_with_mode_model_and_tools_then_streams_the_turn`
  const p = createMuseProtocol({ ...PROTOCOL, mode: 'ask', model: 'muse-spark-1.3', reasoningEffort: 'low', mcpServer: { type: 'http', name: 'pandacode_architect', url: 'http://127.0.0.1:9/mcp', headers: [{ name: 'Authorization', value: 'Bearer t' }] } });
  assert.equal(p.initial().params.capabilities.requestedCapabilities[0], 'sessionMcp');
  assert.deepEqual(p.initial().params.clientInfo, { name: 'dsh_agent_deck', title: 'DSH Agent Deck', version: VERSION });
  const writes = p.receive(INITIALIZED).write;
  assert.equal(writes[0].method, 'initialized');
  const start = writes[1];
  assert.equal(start.method, 'session/start');
  assert.ok(isV7(start.params.commandId));
  // The first 48 bits are the millisecond timestamp (`Uuid::now_v7`).
  const stamp = parseInt(start.params.commandId.replace(/-/g, '').slice(0, 12), 16);
  assert.ok(Math.abs(stamp - Date.now()) < 60_000);
  assert.equal(start.params.approvalMode, 'promptUnmatched');
  assert.equal(start.params.modelId, 'muse-spark-1.3');
  assert.equal(start.params.workspaceRoot, '/tmp');
  const server = start.params.config.mcpServers.pandacode_architect;
  assert.equal(server.transport, 'streamableHttp');
  assert.equal(server.headers.Authorization, 'Bearer t');

  const turn = p.receive(SESSION_RESULT).write;
  assert.equal(turn[0].method, 'turn/start');
  assert.equal(turn[0].params.sessionId, SESSION_ID);
  assert.equal(turn[0].params.reasoningEffort, 'low');
  assert.deepEqual(turn[0].params.input, [{ type: 'text', text: 'Explain this project' }]);
  assert.equal(p.phase, 1);
  p.receive(TURN_RESULT);
  assert.equal(p.turnId, TURN_ID);

  // Recorded frames of a turn answering "hi".
  p.receive(frame('turn/started', { turnId: TURN_ID, commandId: TURN_ID }));
  p.receive(frame('item/started', { item: { itemId: 'r', kind: 'reminderChild', turnId: TURN_ID, revision: 1, status: 'inProgress', fallbackText: 'Reminder child session' } }));
  p.receive(frame('item/started', { item: { itemId: ITEM, kind: 'agentMessage', turnId: TURN_ID, revision: 1, status: 'inProgress', text: '' } }));
  let step = p.receive(frame('item/delta', { itemId: ITEM, field: 'text', delta: 'hi' }));
  assert.ok(step.events.some((event) => event.kind === 'text' && event.text === 'hi'));
  step = p.receive(frame('item/completed', { item: { itemId: ITEM, kind: 'agentMessage', turnId: TURN_ID, revision: 2, status: 'completed', text: 'hi', messagePhase: 'finalAnswer' } }));
  assert.equal(step.events.some((event) => event.kind === 'text'), false, 'the snapshot does not repeat streamed text');
  step = p.receive(frame('session/contextUsage', { windowTokens: 1007997, usedTokens: 31669, pressure: 'normal' }));
  assert.equal(step.events[0].kind, 'usage');
  assert.equal(step.events[0].data.usedTokens, 31669);
  step = p.receive(frame('turn/foregroundCompleted', { turnId: TURN_ID, blockingAgents: ['goal-reminder'] }));
  assert.equal(step.done, false, 'blocking reminders still run');
  step = p.receive(COMPLETED);
  assert.equal(step.done, true);
});

test('a resume applies the mode and the model before the turn', () => {
  // `muse.rs` tests `resume_applies_mode_and_model_before_the_turn`
  const { writes } = started('plan', 'muse-wonder-1.0', true);
  assert.deepEqual(writes.map((frame) => frame.method), ['initialize', 'initialized', 'session/resume', 'session/setApprovalMode', 'session/setModel', 'turn/start']);
  assert.equal(writes[2].params.sessionId, SESSION_ID);
  assert.equal(writes[2].params.excludeItems, true);
  assert.equal(writes[3].params.mode, 'denyUnmatched');
  assert.equal(writes[4].params.model.modelId, 'muse-wonder-1.0');
  // Plan mode also tells the model to stay read-only.
  assert.ok(writes[5].params.input[0].text.startsWith(READ_ONLY_PLAN_PREFIX));
  // `started()` only answers `session/setModel` for a named model: `default` goes straight to the turn.
  const unnamed = started('ask', 'default', true).writes;
  assert.deepEqual(unnamed.map((frame) => frame.method), ['initialize', 'initialized', 'session/resume', 'session/setApprovalMode', 'turn/start']);
});

test('a missing login fails with the muse login hint; a quota failure reports its reset', () => {
  // `muse.rs` tests `missing_login_fails_with_the_muse_login_hint`
  const { p } = started();
  assert.throws(() => p.receive(frame('turn/completed', { turnId: TURN_ID, terminal: 'failed', reason: 'not logged in: run /login to add an API key', error: { kind: 'authRequired', message: 'not logged in: run /login to add an API key', retryable: false } })), (error) => error.message === SIGN_IN);
  const again = started().p;
  const step = again.receive(frame('turn/completed', { turnId: TURN_ID, terminal: 'failed', error: { kind: 'modelError', message: 'quota', retryable: false, quota: { limitKind: 'tierLimit', resetsAtMs: 1792739112000 } } }));
  assert.equal(step.events[0].kind, 'limited');
  assert.equal(step.events[0].data.resetsAt, 1792739112000);
  assert.equal(step.failure, 'quota');
});

test('tool calls show arguments, output and write provenance', () => {
  // `muse.rs` tests `tool_calls_show_arguments_output_and_write_provenance`
  const { p } = started();
  const item = { ...TOOL_ITEM };
  let step = p.receive(frame('item/started', { item }));
  assert.deepEqual([step.events[0].kind, step.events[0].tool.name, step.events[0].tool.status], ['tool', 'bash', 'running']);
  assert.ok(step.events[0].tool.input.includes('touch a.txt'));
  assert.deepEqual(step.events[0].tool.writePaths, []);
  step = p.receive(frame('item/completed', { item: { ...item, status: 'completed', visibleOutput: '{"exit_code": 0}' } }));
  assert.equal(step.events[0].tool.status, 'completed');
  assert.ok(step.events[0].tool.output.includes('exit_code'));
});

test('approvals are acknowledged, shown and decided with an offered choice', () => {
  // `muse.rs` tests `approvals_are_acknowledged_shown_and_decided_with_an_offered_choice`
  for (const approved of [true, false]) {
    const { p } = started();
    const step = p.receive(approvalRequest());
    assert.deepEqual(step.write[0], { jsonrpc: '2.0', id: 1, result: {} });
    assert.equal(step.events[0].kind, 'approval');
    assert.equal(step.events[0].text, 'Run `git config --global user.musetest yes`');
    const decide = p.approvalStep(step.events[0].requestId, approved).write[0];
    assert.equal(decide.method, 'approval/decide');
    assert.equal(decide.params.choiceId, approved ? 'allow_once' : 'abort');
    assert.equal(decide.params.requirementId.sourceIndex, 0);
    assert.ok(isV7(decide.params.commandId));
    assert.equal(p.pending.size, 0);
  }
  // Muse's judge resolving first closes the prompt.
  const { p } = started();
  p.receive(approvalRequest());
  const step = p.receive(frame('approval/resolved', { approvalId: '01a16683-f9d7-70e2-b1f4-2fb1747918af', decision: 'approved', resolvedBy: 'llmJudge' }));
  assert.equal(step.events[0].kind, 'approval_cancelled');
  assert.equal(p.pending.size, 0);
});

test('questions use the shared form and answer with labels or free text', () => {
  // `muse.rs` tests `questions_use_the_shared_form_and_answer_with_labels_or_free_text`
  const { p } = started();
  const request = questionRequest();
  let step = p.receive(request);
  assert.deepEqual(step.write[0].result, {});
  assert.equal(step.events[0].kind, 'input_request');
  assert.equal(step.events[0].data.questions[0].options[1].label, 'Blue');
  const first = p.userInput(step.events[0].requestId, { answers: { color_pref: ['Red'] } });
  assert.equal(first.events[0].kind, 'input_cancelled');
  const answer = first.write[0];
  assert.equal(answer.method, 'userInput/answer');
  assert.equal(answer.params.userInputId, '01a16681-cd7e-76c0-ace5-1e54691d6731');
  assert.deepEqual(answer.params.answers, [{ questionId: 'color_pref', selectedLabel: 'Red' }]);
  assert.ok(isV7(answer.params.commandId));

  step = p.receive(request);
  const typed = p.userInput(step.events[0].requestId, { answers: { color_pref: ['Green'] } }).write[0];
  assert.equal(typed.params.answers[0].freeText, 'Green');
  assert.deepEqual(Object.keys(typed.params.answers[0]), ['questionId', 'freeText']);

  // Stopping cancels an open question instead of sending a malformed reply.
  const other = started().p;
  step = other.receive({ jsonrpc: '2.0', id: 2, method: 'userInput/request', params: { sessionId: SESSION_ID, userInputId: 'u2', questions: [{ id: 'q', header: '', question: 'Which?', selection: { mode: 'single' }, options: [{ label: 'A' }] }] } });
  assert.equal(step.events[0].kind, 'input_request');
  const stopped = other.cancelRequests();
  assert.equal(stopped.write[0].method, 'userInput/cancel');
  assert.equal(stopped.write[0].params.userInputId, 'u2');
  assert.deepEqual(kinds(stopped), ['input_cancelled']);
  assert.equal(other.inputs.size, 0);
});

test('multi-select questions keep their mode and answer with every label', () => {
  // `muse.rs` tests `multi_select_questions_keep_their_mode_and_answer_with_every_label`
  const { p } = started();
  let step = p.receive(multiSelectRequest());
  const question = step.events[0].data.questions[0];
  assert.equal(question.multiSelect, true);
  assert.equal(question.minSelections, 1);
  assert.equal(question.maxSelections, 3);
  const id = step.events[0].requestId;
  // An empty selection is refused before anything is sent.
  assert.throws(() => p.userInput(id, { answers: { 'which-fruits': [] } }), /Choose the requested number of answers for “Fruits”/);
  assert.equal(p.inputs.size, 1, 'a refused answer leaves the question open');
  step = p.userInput(id, { answers: { 'which-fruits': ['Apple', 'Cherry', 'Kiwi'] } });
  // The answer Muse accepted in the recording, plus the typed one as free text.
  assert.equal(step.write[0].method, 'userInput/answer');
  assert.deepEqual(step.write[0].params.answers, [{ questionId: 'which-fruits', selectedLabels: ['Apple', 'Cherry'], freeText: 'Kiwi' }]);
  // A single-answer question still takes exactly one.
  const single = started().p;
  const request = multiSelectRequest();
  request.params.questions[0].selection = { mode: 'single' };
  const singleId = single.receive(request).events[0].requestId;
  assert.throws(() => single.userInput(singleId, { answers: { 'which-fruits': ['Apple', 'Banana'] } }), /Choose the requested number of answers/);
  const chosen = single.userInput(singleId, { answers: { 'which-fruits': ['Banana'] } }).write[0];
  assert.deepEqual(chosen.params.answers, [{ questionId: 'which-fruits', selectedLabel: 'Banana' }]);
});

test('decisions use only offered choices and keep the prompt otherwise', () => {
  // `muse.rs` tests `decisions_use_only_offered_choices_and_keep_the_prompt_otherwise`
  // Recorded choices without a one-time approval: only session and lasting rules.
  const sessionOnly = approvalRequest();
  sessionOnly.params.availableChoices = [
    { choiceId: 'allow_session', label: 'Allow for this session', decision: 'approvedForSession', scope: 'session' },
    { choiceId: 'allow_local_prefix', label: 'Always allow in this workspace: git config ...', decision: 'approvedPolicyAmendment', scope: 'localPersistent' },
  ];
  let p = started().p;
  let id = p.receive(sessionOnly).events[0].requestId;
  assert.equal(p.approvalStep(id, true).write[0].params.choiceId, 'allow_session');
  // No reject choice is offered: nothing is sent and the prompt stays.
  p = started().p;
  id = p.receive(sessionOnly).events[0].requestId;
  assert.deepEqual(p.approvalStep(id, false).write, []);
  assert.equal(p.pending.has(id), true);
  // A lasting rule is never chosen for a one-time approval.
  const onlyRule = approvalRequest();
  onlyRule.params.availableChoices = [{ choiceId: 'allow_local_prefix', label: 'Always allow', decision: 'approvedPolicyAmendment', scope: 'localPersistent' }];
  p = started().p;
  id = p.receive(onlyRule).events[0].requestId;
  assert.deepEqual(p.approvalStep(id, true).write, []);
  assert.equal(p.pending.has(id), true);
});

test('a leading slash runs a listed skill as a skill part', () => {
  // `muse.rs` tests `a_leading_slash_runs_a_listed_skill_as_a_skill_part`
  let p = createMuseProtocol({ ...PROTOCOL, prompt: '/review focus on tests' });
  p.receive(INITIALIZED);
  let step = p.receive(SESSION_RESULT);
  assert.equal(step.write[0].method, 'skill/list');
  step = p.receive(SKILLS);
  assert.deepEqual(step.write[0].params.input, [{ type: 'skill', selector: 'review', arguments: 'focus on tests' }]);
  p = createMuseProtocol({ ...PROTOCOL, prompt: '/unknown thing' });
  p.receive(INITIALIZED);
  p.receive(SESSION_RESULT);
  step = p.receive({ jsonrpc: '2.0', id: 5, result: { skills: [] } });
  assert.equal(step.write[0].params.input[0].text, '/unknown thing');
});

test('frames for other sessions and unknown requests are ignored or refused', () => {
  // `muse.rs` tests `frames_for_other_sessions_and_unknown_requests_are_ignored_or_refused`
  const { p } = started();
  assert.deepEqual(p.receive({ jsonrpc: '2.0', method: 'item/delta', params: { sessionId: 'child', itemId: 'x', field: 'text', delta: 'no' } }).events, []);
  const step = p.receive({ jsonrpc: '2.0', id: 9, method: 'computerUse/whatever', params: {} });
  assert.equal(step.write[0].error.code, -32601);
});

test('a resume reattaches the host tools as session MCP', () => {
  // `muse.rs` tests `resume_reattaches_pandacode_tools_as_session_mcp`
  const p = createMuseProtocol({ ...PROTOCOL, resumeId: SESSION_ID, mcpServer: { type: 'http', name: 'pandacode_architect', url: 'http://127.0.0.1:9/mcp', headers: [{ name: 'Authorization', value: 'Bearer fresh' }] } });
  const writes = p.receive(INITIALIZED).write;
  assert.equal(writes[1].method, 'session/resume');
  const server = writes[1].params.config.mcpServers.pandacode_architect;
  assert.equal(server.url, 'http://127.0.0.1:9/mcp');
  assert.equal(server.headers.Authorization, 'Bearer fresh');
});

test('streamed text and snapshots never repeat each other', () => {
  // `text_stream.rs` tests `suffix_reconciliation_is_independent_of_chunk_boundaries_and_utf8`
  const { p } = started();
  p.receive(frame('item/started', { item: { itemId: 'message', kind: 'agentMessage', messagePhase: 'commentary' } }));
  let step = p.receive(frame('item/delta', { itemId: 'message', field: 'text', delta: 'Hello ' }));
  assert.deepEqual(kinds(step), ['message_start', 'text']);
  assert.equal(step.events[0].data.phase, 'commentary');
  step = p.receive(frame('item/delta', { itemId: 'message', field: 'text', delta: '🦀' }));
  assert.deepEqual(kinds(step), ['text']);
  step = p.receive(frame('item/completed', { item: { itemId: 'message', kind: 'agentMessage', text: 'Hello 🦀!\n' } }));
  assert.deepEqual(step.events.filter((event) => event.kind === 'text').map((event) => event.text), ['!\n']);

  // `text_stream.rs` tests `interleaved_message_ids_open_distinct_contiguous_segments`
  const other = started().p;
  other.receive(frame('item/delta', { itemId: 'first', field: 'text', delta: 'Part ' }));
  other.receive(frame('item/delta', { itemId: 'second', field: 'text', delta: 'Other' }));
  const resumed = other.receive(frame('item/delta', { itemId: 'first', field: 'text', delta: 'two' }));
  assert.deepEqual(kinds(resumed), ['message_start', 'text']);
  assert.equal(resumed.events[0].data.messageId, 'first');
  assert.equal(resumed.events[1].text, 'two');
  assert.equal(other.receive(frame('item/completed', { item: { itemId: 'first', kind: 'agentMessage', text: 'Part two' } })).events.length, 0);

  // `text_stream.rs` tests `empty_updates_do_not_open_messages_and_tracking_stays_bounded`
  const empty = started().p;
  assert.equal(empty.receive(frame('item/delta', { itemId: 'empty', field: 'text', delta: '' })).events.length, 0);
  assert.equal(empty.receive(frame('item/completed', { item: { itemId: 'empty', kind: 'agentMessage', text: '' } })).events.length, 0);
  // The cache's bound itself is not visible through the protocol; each whole snapshot opens a message once.
  for (let index = 0; index < 300; index += 1) {
    const itemId = `message-${index}`;
    const first = empty.receive(frame('item/completed', { item: { itemId, kind: 'agentMessage', text: 'whole response' } }));
    assert.deepEqual(kinds(first), ['message_start', 'text']);
    assert.equal(empty.receive(frame('item/completed', { item: { itemId, kind: 'agentMessage', text: 'whole response' } })).events.length, 0);
  }
});

test('a question the shared form refuses is cancelled, so the turn does not wait', () => {
  // `host_inputs.rs` tests `question_requests_reject_duplicate_and_oversize_correlators_or_options`, `count_limits_and_aggregate_payload_budget_are_enforced` and `partial_question_answers_and_unsafe_object_keys_are_rejected`. The Muse frames are made up: `muse_question` drops its own refusal (-32602) and cancels in its place, so `questionForm` is what shows the message.
  /** The form `muse_question` builds from an MSP question. */
  const form = (question) => ({
    questions: [{
      id: question.id,
      header: question.header,
      question: question.question,
      isOther: true,
      isSecret: false,
      options: (question.options ?? []).map((option) => ({ label: option.label, description: option.description ?? '' })),
    }],
  });
  for (const field of ['id', 'header', 'question']) {
    const request = questionRequest();
    request.params.questions[0][field] = 'x'.repeat(5000);
    const step = started().p.receive(request);
    // Acknowledged where it arrived, then cancelled; no form is shown.
    assert.deepEqual(step.write[0], { jsonrpc: '2.0', id: 1, result: {} }, field);
    assert.deepEqual([step.write[1].method, step.write[1].params.userInputId], ['userInput/cancel', '01a16681-cd7e-76c0-ace5-1e54691d6731'], field);
    assert.equal(questionForm(form(request.params.questions[0])).error, 'Structured input contains an invalid or oversized text field', field);
    assert.equal(step.events.length, 0, 'no form is shown for a refused one');
  }
  const twins = questionRequest();
  twins.params.questions = [twins.params.questions[0], twins.params.questions[0]];
  const pair = form(twins.params.questions[0]).questions;
  assert.deepEqual([started().p.receive(twins).write[1].method, questionForm({ questions: [...pair, ...pair] }).error], ['userInput/cancel', 'Structured input contains duplicate question IDs']);
  const many = questionRequest();
  many.params.questions[0].options = Array.from({ length: 21 }, (_, index) => ({ label: `option-${index}` }));
  assert.deepEqual([started().p.receive(many).write[1].method, questionForm(form(many.params.questions[0])).error], ['userInput/cancel', 'Structured input has too many or invalid options']);
  const twenty = questionRequest();
  twenty.params.questions[0].options = Array.from({ length: 20 }, (_, index) => ({ label: `option-${index}`, description: 'x'.repeat(1024) }));
  assert.equal(questionForm(form(twenty.params.questions[0])).error, null);
  // Individually valid questions must still fit the form together.
  const full = form(twenty.params.questions[0]).questions;
  assert.equal(questionForm({ questions: [...full, ...full.map((question) => ({ ...question, id: 'second' }))] }).error, 'Structured input exceeds the size limit');
  // A field id the form cannot store is refused too.
  assert.equal(questionForm(form({ ...questionRequest().params.questions[0], id: '__proto__' })).error, 'Structured input contains an unsupported field ID');
  const accepted = started().p.receive(twenty);
  assert.equal(accepted.events[0].kind, 'input_request');
  assert.deepEqual(accepted.write[0].result, {});
});

test('the interrupt names the running turn; a cancelled turn is a failure', () => {
  // `muse.rs` tests `steers_target_the_turn_and_a_late_steer_keeps_the_run_open` (the `cancel()` frames) and `a_failed_run_reports_steers_it_never_delivered` (the cancelled terminal)
  const { p } = started();
  const interrupt = p.cancel();
  assert.equal(interrupt.method, 'turn/interrupt');
  assert.deepEqual(interrupt, { jsonrpc: '2.0', id: 900, method: 'turn/interrupt', params: { commandId: interrupt.params.commandId, sessionId: SESSION_ID, turnId: TURN_ID } });
  assert.ok(isV7(interrupt.params.commandId));
  // With no turn to name (`muse_cancel` omits it); there is no recorded frame for this case.
  const early = createMuseProtocol({ ...PROTOCOL, mode: 'full', resumeId: SESSION_ID });
  const bare = early.cancel();
  assert.deepEqual([bare.params.sessionId, 'turnId' in bare.params], [SESSION_ID, false]);
  assert.throws(() => p.receive(CANCELLED), /Muse Code cancelled the turn/);
  // The end of another turn is not this run's (`Protocol::muse` matches the turn id); no recorded frame.
  const other = started().p;
  assert.equal(other.receive(frame('turn/completed', { turnId: 'some-other-turn', terminal: 'completed' })).done, false);
});

test('a tool snapshot opens a card and a finished one closes it, once', () => {
  // No fixture of its own: the reference shows tool rows by snapshot, where the engine has a start and an end.
  const state = {};
  const map = createMuseMapper(state);
  const step = (tool) => ({ events: [{ kind: 'tool', text: `${tool.name} · ${tool.status}`, requestId: null, data: null, tool }], write: [], done: false, failure: null });
  const bash = (status, extra = {}) => ({ id: 't1', name: 'bash', status, input: '{}', output: '', writePaths: null, ...extra });
  assert.deepEqual(map(step(bash('running', { writePaths: [] }))), [{ type: 'tool-start', callId: 't1', name: 'bash', writePaths: [], input: '{}' }]);
  assert.deepEqual(map(step(bash('running', { output: 'partial' }))), [], 'a later running snapshot only updates the reference\'s row');
  assert.deepEqual(map(step(bash('failed', { output: 'boom', writePaths: [] }))), [{ type: 'tool-end', callId: 't1', name: 'bash', writePaths: [], output: 'boom', isError: true, error: 'boom' }]);
  assert.deepEqual(map(step(bash('failed', { output: 'boom', writePaths: [] }))), [], 'a finished card is closed once');
  // A tool first seen finished still gets its card, as one completed call.
  assert.deepEqual(createMuseMapper({})(step({ id: 't2', name: 'Web search', status: 'completed', input: '', output: 'hits', writePaths: null })), [
    { type: 'tool-start', callId: 't2', name: 'Web search', input: '' },
    { type: 'tool-end', callId: 't2', name: 'Web search', output: 'hits', isError: false, error: '' },
  ]);
  // Occupancy and limits are kept in the state, not emitted as tokens.
  const notes = {};
  const kept = createMuseMapper(notes);
  kept({ events: [{ kind: 'usage', data: { usedTokens: 31669, contextWindow: 1007997 } }, { kind: 'limited', data: { resetsAt: 1792739112000, window: null } }, { kind: 'status' }, { kind: 'message_start' }], write: [], done: false, failure: null }, null);
  assert.deepEqual(notes, { contextUsage: { usedTokens: 31669, contextWindow: 1007997 }, limited: { resetsAt: 1792739112000, window: null } });
});

/* ------------------------------------------------------------------ driver */

test('a new session streams a turn and ends well', async () => {
  // `muse.rs` tests `new_session_starts_with_mode_model_and_tools_then_streams_the_turn` (the recorded "hi" turn), `completed_reasoning_items_surface_as_thinking_events` and `tool_calls_show_arguments_output_and_write_provenance`
  const { driver, child } = start({ sandbox: 'workspace-write', cwd: 'D:/work', env: { OWN: '1' }, envRemove: ['GONE'], model: 'muse-spark-1.3', effort: 'low' }, serve({ 'turn/start': answerTurn }));
  const { events, outcome } = await collect(driver);
  // `muse.rs::configure`: a workspace-write task adds no flag.
  assert.equal(child.command, 'muse');
  assert.deepEqual(child.args, ['serve']);
  assert.equal(child.options.cwd, 'D:/work');
  assert.equal(child.options.env.MUSE_LOGIN, '0');
  assert.equal(child.options.env.OWN, '1');
  assert.equal('GONE' in child.options.env, false);
  const frames = sent(child);
  assert.deepEqual(methods(frames), ['initialize', 'initialized', 'session/start', 'turn/start']);
  const open = frames.find((frame) => frame.method === 'session/start');
  assert.equal(open.params.workspaceRoot, 'D:/work');
  assert.equal(open.params.modelId, 'muse-spark-1.3');
  // A workspace-write task is `auto` here. (The recorded run was an ask task: promptUnmatched, as the protocol test shows.)
  assert.equal(open.params.approvalMode, 'onRequest');
  assert.equal('config' in open.params, false, 'no tool server was given, so none is attached');
  const turn = frames.find((frame) => frame.method === 'turn/start');
  assert.equal(turn.params.reasoningEffort, 'low');
  assert.deepEqual(turn.params.input, [{ type: 'text', text: 'hello' }]);
  assert.deepEqual(events, [
    { type: 'session', id: SESSION_ID },
    { type: 'reasoning', text: 'Weighing options' },
    { type: 'tool-start', callId: 't1', name: 'bash', writePaths: [], input: '{"command":"touch a.txt","description":"Create empty file a.txt"}' },
    { type: 'text', text: 'hi' },
    { type: 'tool-end', callId: 't1', name: 'bash', writePaths: [], output: '{"exit_code": 0}', isError: false, error: '' },
  ]);
  // `Protocol::usage`: how full the context is, not a token account.
  assert.deepEqual(driver.state.contextUsage, { usedTokens: 31669, contextWindow: 1007997 });
  assert.equal(driver.state.usage, null);
  assert.deepEqual(outcome.result, { id: 'turn-1', ok: true, error: null, cancelled: false, timedOut: false, sessionId: SESSION_ID });
  assert.deepEqual([driver.state.decoded, driver.state.textEvents, driver.state.toolCalls, driver.state.readerErrors, driver.state.sessionId, driver.state.error], [5, 1, 1, 0, SESSION_ID, null]);
  assert.equal(child.stdin.writable, false, 'the end of the turn closes Muse\'s stdin');
  assert.equal(driver.stdout(), '');
  assert.equal(driver.cancel(), false);
});

test('the environment is inherited, a launch leads, and telemetry can be turned off', async () => {
  // `muse.rs` tests `modes_map_to_wire_approval_modes_and_process_sandbox_flags` for the telemetry opt-out; `launch` and `extraArgs` are the plugin's own (no fixture).
  const plain = start({}, serve({ 'turn/start': completed }));
  await collect(plain.driver);
  assert.ok(Object.keys(plain.child.options.env).length > 1, 'without an env of its own, Muse inherits the plugin\'s');
  assert.equal(plain.child.options.env.MUSE_LOGIN, '0');

  const wrapped = start({
    sandbox: 'workspace-write',
    launch: { command: 'node', args: ['/opt/muse/dist/cli.js'], env: { MUSE_TOKEN: 'x' } },
    telemetryOff: true,
    extraArgs: ['--verbose'],
  }, serve({ 'turn/start': completed }));
  await collect(wrapped.driver);
  assert.equal(wrapped.child.command, 'node');
  assert.deepEqual(wrapped.child.args, ['/opt/muse/dist/cli.js', 'serve', '-c', 'telemetry.enabled=false', '--verbose']);
  assert.equal(wrapped.child.options.env.MUSE_TOKEN, 'x');
  assert.equal(wrapped.child.options.env.MUSE_LOGIN, '0');
});

test('the sandbox picks the approval mode, the process flags and the plan prefix', async () => {
  // `muse.rs` tests `modes_map_to_wire_approval_modes_and_process_sandbox_flags` (the flags), `resume_applies_mode_and_model_before_the_turn` (denyUnmatched, the read-only prefix) and `new_session_starts_with_mode_model_and_tools_then_streams_the_turn` (promptUnmatched). onRequest and allowAll have no recorded frame: `approval_mode` is their source.
  for (const [sandbox, flags, wire] of [
    ['read-only', ['--disable-write', '--disable-shell'], 'denyUnmatched'],
    [null, ['--disable-write', '--disable-shell'], 'denyUnmatched'],
    ['workspace-write', [], 'onRequest'],
    ['danger-full-access', ['--disable-sandbox'], 'allowAll'],
  ]) {
    const { driver, child } = start({ sandbox }, serve({ 'turn/start': completed }));
    const { outcome } = await collect(driver);
    assert.deepEqual(child.args, ['serve', ...flags], String(sandbox));
    const frames = sent(child);
    assert.equal(frames.find((frame) => frame.method === 'session/start').params.approvalMode, wire);
    const prefix = wire === 'denyUnmatched' ? `${READ_ONLY_PLAN_PREFIX}\n\n` : '';
    assert.equal(frames.find((frame) => frame.method === 'turn/start').params.input[0].text, `${prefix}hello`, String(sandbox));
    assert.equal(outcome.result.ok, true);
  }
});

test('a resumed session gets the mode and the model before its turn', async () => {
  // `muse.rs` tests `resume_applies_mode_and_model_before_the_turn`
  const { driver, child } = start({ sandbox: 'read-only', resumeSessionId: SESSION_ID, model: 'muse-wonder-1.0', effort: 'low' }, serve({ 'turn/start': completed }));
  const { outcome } = await collect(driver);
  const frames = sent(child);
  assert.deepEqual(methods(frames), ['initialize', 'initialized', 'session/resume', 'session/setApprovalMode', 'session/setModel', 'turn/start']);
  assert.equal(frames[2].params.sessionId, SESSION_ID);
  assert.equal(frames[2].params.excludeItems, true);
  assert.equal(frames[3].params.mode, 'denyUnmatched');
  assert.equal(frames[4].params.model.modelId, 'muse-wonder-1.0');
  assert.ok(frames[5].params.input[0].text.startsWith(READ_ONLY_PLAN_PREFIX));
  assert.equal(outcome.result.sessionId, SESSION_ID);

  // No fixture: `muse_response` words a refused resume, and reports any other refused request with Muse's message.
  const refused = await collect(start({ resumeSessionId: SESSION_ID }, serve({
    'session/resume': (process) => process.say({ jsonrpc: '2.0', id: 2, error: { code: -32000, message: 'session not found' } }),
  })).driver);
  assert.equal(refused.outcome.result.error, "Muse Code could not resume this task's session: session not found");
  const broken = await collect(start({}, serve({
    'session/start': (process) => process.say({ jsonrpc: '2.0', id: 2, error: { code: -32000, message: 'workspace is not a directory' } }),
  })).driver);
  assert.deepEqual([broken.outcome.result.ok, broken.outcome.result.error], [false, 'workspace is not a directory']);
});

test('the model and the effort go out as asked, and an effort Muse does not take is refused', async () => {
  // `muse.rs` tests `new_session_starts_with_mode_model_and_tools_then_streams_the_turn` (modelId, reasoningEffort) and `started()` (no `session/setModel` for `default`). The refusal is `providers.rs::validate_reasoning_effort`; it has no Muse test.
  for (const model of ['default', '', null, undefined]) {
    const { driver, child } = start({ model }, serve({ 'turn/start': completed }));
    await collect(driver);
    const frames = sent(child);
    assert.equal('modelId' in frames.find((frame) => frame.method === 'session/start').params, false, String(model));
    assert.equal('reasoningEffort' in frames.find((frame) => frame.method === 'turn/start').params, false, String(model));
  }
  const ultra = start({ model: 'muse-wonder-1.0', effort: 'ultra' }, serve({ 'turn/start': completed }));
  await collect(ultra.driver);
  const frames = sent(ultra.child);
  assert.equal(frames.find((frame) => frame.method === 'session/start').params.modelId, 'muse-wonder-1.0');
  assert.equal(frames.find((frame) => frame.method === 'turn/start').params.reasoningEffort, 'ultra');

  const refused = start({ effort: 'turbo', spawnImpl: () => assert.fail('an effort Muse does not take must not start it') });
  const { outcome } = await collect(refused.driver);
  assert.deepEqual(outcome.result, { id: 'turn-1', ok: false, error: 'Unsupported reasoning effort for this provider', cancelled: false, timedOut: false });
  assert.equal(refused.driver.cancel(), false);
});

test('a failed turn says why', async () => {
  // `muse.rs` tests `missing_login_fails_with_the_muse_login_hint` for the first two; the others are `muse_completed`, `Protocol::muse` and `muse_response` wordings without a recorded frame.
  const failed = (params) => serve({ 'turn/start': (process) => process.say(frame('turn/completed', { turnId: TURN_ID, ...params })) });
  const ended = async (script) => {
    const { outcome } = await collect(start({}, script).driver);
    return [outcome.result.ok, outcome.result.error, outcome.result.cancelled];
  };
  assert.deepEqual(await ended(failed({ terminal: 'failed', reason: 'not logged in: run /login to add an API key', error: { kind: 'authRequired', message: 'not logged in: run /login to add an API key', retryable: false } })), [false, SIGN_IN, false]);
  const limited = start({}, failed({ terminal: 'failed', error: { kind: 'modelError', message: 'quota', retryable: false, quota: { limitKind: 'tierLimit', resetsAtMs: 1792739112000 } } }));
  const quota = await collect(limited.driver);
  assert.deepEqual([quota.outcome.result.ok, quota.outcome.result.error], [false, 'quota']);
  assert.deepEqual(limited.driver.state.limited, { resetsAt: 1792739112000, window: null });
  assert.deepEqual(await ended(failed({ terminal: 'failed', reason: 'provider unavailable' })), [false, 'provider unavailable', false]);
  assert.deepEqual(await ended(failed({ terminal: 'failed' })), [false, 'Muse Code could not finish the turn', false]);
  // Muse cancelled the turn and the run was not stopping: a failure, as the reference's `Err` says.
  assert.deepEqual(await ended(failed({ terminal: 'cancelled' })), [false, 'Muse Code cancelled the turn', false]);
  assert.deepEqual(await ended(serve({ 'turn/start': (process) => process.say(frame('session/closed', {})) })), [false, 'Muse Code closed the session', false]);
  assert.deepEqual(await ended(serve({ 'session/start': (process) => process.say({ jsonrpc: '2.0', id: 2, result: { session: { status: 'idle' } } }) })), [false, 'Muse Code did not return a session ID', false]);
  assert.deepEqual(await ended(serve({ 'turn/start': (process) => process.say({ jsonrpc: '2.0', id: 6, result: { commandId: 'c', status: 'rejected' } }) }, { turnResult: false })), [false, 'Muse Code did not start a turn', false]);
  // A failed run's error is cut where `diagnostics::failure` cuts it.
  const long = await collect(start({}, failed({ terminal: 'failed', reason: 'x'.repeat(5000) })).driver);
  assert.equal(long.outcome.result.error.length, 1200);
});

test('an approval is acknowledged at once, then decided by the host or declined', async () => {
  // `muse.rs` tests `approvals_are_acknowledged_shown_and_decided_with_an_offered_choice` (the recorded request) and `decisions_use_only_offered_choices_and_keep_the_prompt_otherwise` (a lasting rule is never picked). The host hook has no fixture; a decline without one is what `cancel_requests` does (`approval_step(id, false)`).
  const asking = () => serve({
    'turn/start': (process) => {
      process.say(approvalRequest());
      setTimeout(() => process.say(COMPLETED), 20);
    },
  });
  for (const [allowed, choiceId] of [[true, 'allow_once'], [false, 'abort']]) {
    const asked = [];
    const { driver, child } = start({ approve: async (request) => { asked.push(request); return allowed; } }, asking());
    const { outcome } = await collect(driver);
    const frames = sent(child);
    const ack = frames.findIndex((frame) => frame.id === 1 && frame.result !== undefined);
    const decideAt = frames.findIndex((frame) => frame.method === 'approval/decide');
    assert.ok(ack > frames.findIndex((frame) => frame.method === 'turn/start') && decideAt > ack, 'acknowledged where it arrived, then decided');
    const decide = frames[decideAt];
    assert.deepEqual(decide, { jsonrpc: '2.0', id: 100, method: 'approval/decide', params: { commandId: decide.params.commandId, sessionId: SESSION_ID, approvalId: '01a16683-f9d7-70e2-b1f4-2fb1747918af', choiceId, requirementId: { approvalId: '01a16683-f9d7-70e2-b1f4-2fb1747918af', sourceIndex: 0 } } });
    assert.ok(isV7(decide.params.commandId));
    assert.deepEqual(asked.map((request) => [request.toolName, request.reason]), [['bash', 'Run `git config --global user.musetest yes`']]);
    assert.equal(outcome.result.ok, true);
  }
  // Without a host to ask, the request is declined.
  const bare = start({}, asking());
  await collect(bare.driver);
  assert.equal(sent(bare.child).find((frame) => frame.method === 'approval/decide').params.choiceId, 'abort');
  // A host that fails to answer declines it too.
  const broken = start({ approve: async () => { throw new Error('approval UI is gone'); } }, asking());
  await collect(broken.driver);
  assert.equal(sent(broken.child).find((frame) => frame.method === 'approval/decide').params.choiceId, 'abort');
  // Muse's own judge decided it first: a late answer sends nothing.
  const judged = start({ approve: () => new Promise((resolve) => { setTimeout(() => resolve(true), 30); }) }, serve({
    'turn/start': (process) => {
      process.say(approvalRequest());
      setTimeout(() => process.say(frame('approval/resolved', { approvalId: '01a16683-f9d7-70e2-b1f4-2fb1747918af', decision: 'approved', resolvedBy: 'llmJudge' })), 10);
      setTimeout(() => process.say(COMPLETED), 40);
    },
  }));
  assert.equal((await collect(judged.driver)).outcome.result.ok, true);
  assert.equal(sent(judged.child).some((frame) => frame.method === 'approval/decide'), false);
  // No offered choice fits: nothing is sent and the prompt stays.
  const lasting = approvalRequest();
  lasting.params.availableChoices = [{ choiceId: 'allow_local_prefix', label: 'Always allow', decision: 'approvedPolicyAmendment', scope: 'localPersistent' }];
  const kept = start({ approve: async () => true }, serve({
    'turn/start': (process) => {
      process.say(lasting);
      setTimeout(() => process.say(COMPLETED), 20);
    },
  }));
  await collect(kept.driver);
  assert.deepEqual(sent(kept.child).filter((frame) => frame.method === 'approval/decide'), []);
});

test('a question goes to the host, or is cancelled', async () => {
  // `muse.rs` tests `questions_use_the_shared_form_and_answer_with_labels_or_free_text` (the recorded request) and `multi_select_questions_keep_their_mode_and_answer_with_every_label`. The host hook, and a cancel without one, have no fixture: `muse_user_input` cancels on an empty response.
  const asking = () => serve({
    'turn/start': (process) => {
      process.say(questionRequest());
      setTimeout(() => process.say(COMPLETED), 20);
    },
  });
  const seen = [];
  const { driver, child } = start({ handleRequest: async (question) => { seen.push(question); return { answers: { color_pref: ['Red'] } }; } }, asking());
  const { outcome } = await collect(driver);
  const frames = sent(child);
  const ack = frames.findIndex((frame) => frame.id === 1 && frame.result !== undefined);
  const answerAt = frames.findIndex((frame) => frame.method === 'userInput/answer');
  assert.ok(ack > frames.findIndex((frame) => frame.method === 'turn/start') && answerAt > ack, 'acknowledged where it arrived, then answered');
  assert.deepEqual(frames[ack], { jsonrpc: '2.0', id: 1, result: {} });
  const answer = frames[answerAt];
  assert.deepEqual(answer, { jsonrpc: '2.0', id: 100, method: 'userInput/answer', params: { commandId: answer.params.commandId, sessionId: SESSION_ID, userInputId: '01a16681-cd7e-76c0-ace5-1e54691d6731', answers: [{ questionId: 'color_pref', selectedLabel: 'Red' }] } });
  assert.ok(isV7(answer.params.commandId));
  assert.deepEqual(seen, [{ kind: 'questions', questions: [{ id: 'color_pref', header: 'Color', question: 'Do you prefer red or blue?', isOther: true, isSecret: false, options: [{ label: 'Red', description: '' }, { label: 'Blue', description: '' }] }] }]);
  assert.equal(outcome.result.ok, true);

  // Without a host to ask, the question is cancelled at once.
  const bare = start({}, asking());
  await collect(bare.driver);
  const cancel = sent(bare.child).find((frame) => frame.method === 'userInput/cancel');
  assert.deepEqual(cancel.params, { commandId: cancel.params.commandId, sessionId: SESSION_ID, userInputId: '01a16681-cd7e-76c0-ace5-1e54691d6731' });
  assert.equal(sent(bare.child).some((frame) => frame.method === 'userInput/answer'), false);
  // A host that gives nothing, fails, or answers outside the form cancels it as well.
  const poor = [
    async () => undefined,
    async () => { throw new Error('no question UI'); },
    async () => ({ answers: { color_pref: ['Red', 'Blue'] } }),
    async () => ({ answers: { nope: ['x'] } }),
    async () => 'Red',
  ];
  for (const [index, handleRequest] of poor.entries()) {
    const { driver, child } = start({ handleRequest }, asking());
    await collect(driver);
    assert.ok(sent(child).some((frame) => frame.method === 'userInput/cancel'), String(index));
    assert.equal(sent(child).some((frame) => frame.method === 'userInput/answer'), false, String(index));
  }

  // A multi-select question keeps its mode on the way to the host.
  const multi = [];
  const many = start({ handleRequest: async (question) => { multi.push(question); return { answers: { 'which-fruits': ['Apple', 'Cherry', 'Kiwi'] } }; } }, serve({
    'turn/start': (process) => {
      process.say(multiSelectRequest());
      setTimeout(() => process.say(COMPLETED), 20);
    },
  }));
  await collect(many.driver);
  assert.equal(multi[0].questions[0].multiSelect, true);
  assert.equal(multi[0].questions[0].maxSelections, 3);
  assert.deepEqual(sent(many.child).find((frame) => frame.method === 'userInput/answer').params.answers, [{ questionId: 'which-fruits', selectedLabels: ['Apple', 'Cherry'], freeText: 'Kiwi' }]);

  // A question the shared form refuses is cancelled where it arrives, so the turn does not wait (the frames are made up; see the protocol test).
  const twins = questionRequest();
  twins.params.questions = [twins.params.questions[0], twins.params.questions[0]];
  const shown = [];
  const refused = start({ handleRequest: async (question) => { shown.push(question); } }, serve({
    'turn/start': (process) => {
      process.say(twins);
      setTimeout(() => process.say(COMPLETED), 20);
    },
  }));
  const refusedRun = await collect(refused.driver);
  assert.deepEqual(sent(refused.child).filter((frame) => frame.method === 'userInput/cancel').map((frame) => frame.params.userInputId), ['01a16681-cd7e-76c0-ace5-1e54691d6731']);
  assert.deepEqual(shown, []);
  assert.deepEqual(refusedRun.events, [{ type: 'session', id: SESSION_ID }]);
  assert.equal(refusedRun.outcome.result.ok, true);
});

test('through the driver table a question goes to the card the engine provides, answered in the question form', async () => {
  // `src/harness-drivers.js`: the engine's `askQuestions` (engine.js `hostQuestions`) is the driver's `handleRequest`.
  const asking = () => serve({
    'turn/start': (process) => {
      process.say(questionRequest());
      setTimeout(() => process.say(COMPLETED), 20);
    },
  });
  const { drivers } = createHarnessDrivers({});
  const seen = [];
  const answered = start({ askQuestions: async (questions) => { seen.push(questions); return { answers: { color_pref: ['Blue'] } }; } }, asking(), drivers.muse);
  assert.equal((await collect(answered.driver)).outcome.result.ok, true);
  // The shared question form, as `muse.rs` `muse_question` makes it.
  assert.deepEqual(seen, [[{ id: 'color_pref', header: 'Color', question: 'Do you prefer red or blue?', isOther: true, isSecret: false, options: [{ label: 'Red', description: '' }, { label: 'Blue', description: '' }] }]]);
  const answer = sent(answered.child).find((frame) => frame.method === 'userInput/answer');
  assert.equal(answer.params.userInputId, '01a16681-cd7e-76c0-ace5-1e54691d6731');
  assert.deepEqual(answer.params.answers, [{ questionId: 'color_pref', selectedLabel: 'Blue' }]);

  // A card the user dismisses is the cancel, as is a turn with nobody to ask.
  for (const askQuestions of [async () => ({ answers: {} }), undefined]) {
    const dismissed = start({ askQuestions }, asking(), drivers.muse);
    assert.equal((await collect(dismissed.driver)).outcome.result.ok, true, String(askQuestions));
    assert.equal(sent(dismissed.child).some((frame) => frame.method === 'userInput/cancel'), true);
    assert.equal(sent(dismissed.child).some((frame) => frame.method === 'userInput/answer'), false);
  }
});

test('requests this client does not support are refused, and other sessions are not read', async () => {
  // `muse.rs` tests `frames_for_other_sessions_and_unknown_requests_are_ignored_or_refused` (the `computerUse/whatever` request and the `child` session's delta). An approval of another session has no recorded frame: the same `sessionId` check refuses it.
  const { driver, child } = start({}, serve({
    'turn/start': (process) => {
      process.say({ jsonrpc: '2.0', id: 9, method: 'computerUse/whatever', params: {} });
      process.say({ ...approvalRequest(), id: 10, params: { ...approvalRequest().params, sessionId: 'child' } });
      process.say({ jsonrpc: '2.0', method: 'item/delta', params: { sessionId: 'child', itemId: 'x', field: 'text', delta: 'no' } });
      setTimeout(() => process.say(COMPLETED), 10);
    },
  }));
  const { events, outcome } = await collect(driver);
  const refusal = { code: -32601, message: 'This client does not support this request' };
  assert.deepEqual(sent(child).filter((frame) => frame.error !== undefined).map((frame) => [frame.id, frame.error]), [[9, refusal], [10, refusal]]);
  assert.deepEqual(events, [{ type: 'session', id: SESSION_ID }]);
  assert.equal(outcome.result.ok, true);
});

test('cancel interrupts the turn, and the run ends cancelled once Muse reports it', async () => {
  // `muse.rs` tests `steers_target_the_turn_and_a_late_steer_keeps_the_run_open` (the `cancel()` frame: its method and its turn) and `pi.rs::stop_settled` ("Muse ends an interrupted turn with `turn/completed` (terminal `cancelled`)"). The Stop sequence is the run loop's; it has no recorded frame.
  const interruptible = serve({
    'turn/start': (process) => process.say(frame('item/delta', { itemId: ITEM, field: 'text', delta: 'half' })),
    'turn/interrupt': (process) => {
      // While the run is stopping, nothing else it says is read or answered.
      process.say(frame('item/delta', { itemId: ITEM, field: 'text', delta: ' late' }));
      process.say(questionRequest());
      process.say(CANCELLED);
    },
  });
  const { driver, child } = start({}, interruptible);
  await tick(5);
  assert.equal(driver.cancel(), true);
  assert.equal(driver.cancel(), false, 'a run is stopped once');
  const stopped = await collect(driver);
  const frames = sent(child);
  const interrupt = frames.find((frame) => frame.method === 'turn/interrupt');
  assert.equal(interrupt.id, 900);
  assert.deepEqual([interrupt.params.sessionId, interrupt.params.turnId], [SESSION_ID, TURN_ID]);
  assert.ok(isV7(interrupt.params.commandId));
  assert.equal(joined(stopped.events, 'text'), 'half');
  assert.equal(frames.some((frame) => frame.id === 1 && frame.result !== undefined), false, 'a request that arrives while stopping is not answered');
  assert.deepEqual(stopped.outcome.result, { id: 'turn-1', ok: false, error: 'cancelled', cancelled: true, timedOut: false, sessionId: SESSION_ID });
  assert.equal(driver.state.sessionId, SESSION_ID, 'the session it opened is kept for a resume');
  assert.equal(child.stdin.writable, false);

  // The abort signal stops the run the same way.
  const controller = new AbortController();
  const signalled = start({ signal: controller.signal }, interruptible);
  await tick(5);
  controller.abort();
  const aborted = await collect(signalled.driver);
  assert.equal(aborted.outcome.result.cancelled, true);
  assert.ok(sent(signalled.child).some((frame) => frame.method === 'turn/interrupt'));

  // Stopping closes what Muse asked before it interrupts (`cancel_requests`): an open approval is declined, an open question cancelled.
  const busy = start({}, serve({
    'turn/start': (process) => {
      process.say(approvalRequest());
      process.say({ ...questionRequest(), id: 2 });
    },
    'turn/interrupt': (process) => process.say(CANCELLED),
  }));
  await tick(5);
  assert.equal(busy.driver.state.decoded, 1, 'only the session reached the engine');
  busy.driver.cancel();
  const closed = await collect(busy.driver);
  const order = methods(sent(busy.child));
  assert.deepEqual(order.slice(order.indexOf('turn/start') + 1), ['approval/decide', 'userInput/cancel', 'turn/interrupt']);
  assert.equal(closed.outcome.result.cancelled, true);

  // A stop before the session opened interrupts a session with no name and no turn, and the run ends cancelled when Muse leaves.
  const early = start({}, serve({ initialize: () => {}, 'turn/interrupt': (process) => process.exit(0) }));
  await tick(5);
  early.driver.cancel();
  const stoppedEarly = await collect(early.driver);
  assert.equal(stoppedEarly.outcome.result.cancelled, true);
  const bare = sent(early.child).find((frame) => frame.method === 'turn/interrupt');
  assert.deepEqual([bare.params.sessionId, 'turnId' in bare.params], ['', false]);
  assert.deepEqual(methods(sent(early.child)), ['initialize', 'turn/interrupt'], 'the handshake is opened before the stop acts');

  // A signal that already arrived is acted on at once, in the same order.
  const gone = new AbortController();
  gone.abort();
  const instant = start({ signal: gone.signal }, serve({ 'turn/interrupt': (process) => process.exit(0) }));
  const atOnce = await collect(instant.driver);
  assert.equal(atOnce.outcome.result.cancelled, true);
  assert.deepEqual(methods(sent(instant.child)), ['initialize', 'turn/interrupt']);
});

test('a Muse that does not report the interrupted turn is ended after the grace', async () => {
  // No fixture: the run loop gives a stopped run three seconds (`deadline = Instant::now() + Duration::from_secs(3)`) before it ends.
  const { driver, child } = start({}, serve());
  await tick(5);
  const begun = Date.now();
  driver.cancel();
  const { outcome } = await collect(driver);
  assert.equal(outcome.result.cancelled, true);
  assert.equal(sent(child).some((frame) => frame.method === 'turn/interrupt'), true);
  assert.ok(Date.now() - begun >= 2900, 'Muse is given the grace to settle first');
});

test('a Muse that leaves early, or cannot be started, is reported', async () => {
  // No recorded frame: the run loop's "Agent exited before completing its response" and `Could not start {provider}`, the first through `diagnostics::failure`.
  const left = start({}, serve({
    'session/start': (process) => {
      process.stderr.emit('data', 'DeprecationWarning: old option\nError: session store is read-only\n');
      process.exit(1);
    },
  }));
  const leftRun = await collect(left.driver);
  assert.equal(leftRun.outcome.result.error, 'Agent exited before completing its response\nError: session store is read-only\nDetails:\nDeprecationWarning: old option\nError: session store is read-only');
  assert.deepEqual([leftRun.outcome.result.ok, leftRun.outcome.result.cancelled, leftRun.outcome.result.timedOut], [false, false, false]);
  assert.equal(left.driver.state.sessionId, null);
  assert.equal(left.child.stdin.writable, false, 'a failed run also ends the process');

  // An exit without stderr carries no details.
  const silent = await collect(start({}, serve({ 'session/start': (process) => process.exit(0) })).driver);
  assert.equal(silent.outcome.result.error, 'Agent exited before completing its response');

  // The program could not be started at all: named, with nothing added.
  const failing = (command, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { writable: true, write() {}, end() {} };
    queueMicrotask(() => child.emit('error', Object.assign(new Error('spawn muse ENOENT'), { code: 'ENOENT' })));
    return child;
  };
  const gone = await collect(startMuseTurn({ id: 'turn-1', prompt: 'hello', spawnImpl: failing, platform: 'linux' }));
  assert.deepEqual(gone.outcome.result, { id: 'turn-1', ok: false, error: 'Could not start muse: spawn muse ENOENT', cancelled: false, timedOut: false });
});

test('a turn past its timeout is interrupted and reported as timed out', async () => {
  // No fixture: `timeoutMs` is the plugin's own (as `pi-rpc-driver.js` uses it); the interrupt is the Stop sequence.
  const { driver, child } = start({ timeoutMs: 30 }, serve());
  const { outcome } = await collect(driver);
  assert.deepEqual(outcome.result, { id: 'turn-1', ok: false, error: 'timed out after 30ms', cancelled: false, timedOut: true, sessionId: SESSION_ID });
  assert.equal(sent(child).some((frame) => frame.method === 'turn/interrupt'), true);
  assert.equal(child.stdin.writable, false);
});

test('a session that stops opening in time is reported', async () => {
  // `providers.rs` tests `startup_deadline_renews_with_progress_up_to_the_limit` and `startup_steps_each_get_their_own_time_limit` (its `TEST_STARTUP_STEP` shortens the step, as `useStartupStep` does here). The frames are made up; the wording is `startup_timeout_error`'s.
  useStartupStep(40);
  try {
    const mute = start({}, serve({ initialize: () => {} }));
    const silent = await collect(mute.driver);
    assert.match(silent.outcome.result.error, /^Agent initialization timed out after \d+ s: the agent never answered after it was launched\. A first run/);
    assert.equal(mute.driver.state.sessionId, null);
    const stuck = start({}, serve({ 'session/start': () => {} }));
    const stalled = await collect(stuck.driver);
    assert.match(stalled.outcome.result.error, /^Agent initialization timed out after \d+ s: the agent stopped answering while its session was opening\. A first run/);
    assert.equal(stuck.driver.state.sessionId, null);
    // Each step gets its own time, so an agent slower than one step still opens.
    const slow = (answer) => (process) => { setTimeout(() => answer(process), 25); };
    const patient = await collect(start({}, serve({
      initialize: slow((process) => process.say(INITIALIZED)),
      'session/start': slow((process) => process.say(SESSION_RESULT)),
      'turn/start': completed,
    })).driver);
    assert.equal(patient.outcome.result.ok, true);
    // The limit only watches a session that is still opening: the turn itself may take longer.
    const long = await collect(start({}, serve({ 'turn/start': (process) => { setTimeout(() => process.say(COMPLETED), 90); } })).driver);
    assert.equal(long.outcome.result.ok, true);
  } finally {
    useStartupStep(0);
  }
});

test('a repeated answer does not start a second turn', async () => {
  // No fixture: Muse never repeats an answer, and the reference has no guard. A second answer to `session/start` would send `turn/start` again.
  const twice = (answer) => (process) => { process.say(answer); process.say(answer); };
  const { driver, child } = start({}, serve({ initialize: twice(INITIALIZED), 'session/start': twice(SESSION_RESULT), 'turn/start': twice(COMPLETED) }));
  const { events, outcome } = await collect(driver);
  assert.deepEqual(methods(sent(child)), ['initialize', 'initialized', 'session/start', 'turn/start']);
  assert.deepEqual(events, [{ type: 'session', id: SESSION_ID }]);
  assert.equal(outcome.result.ok, true);
});

test('a leading slash that is a listed skill runs as a skill part', async () => {
  // `muse.rs` tests `a_leading_slash_runs_a_listed_skill_as_a_skill_part`
  const listed = start({ prompt: '/review focus on tests' }, serve({ 'turn/start': completed }));
  const { outcome } = await collect(listed.driver);
  assert.deepEqual(methods(sent(listed.child)), ['initialize', 'initialized', 'session/start', 'skill/list', 'turn/start']);
  assert.deepEqual(sent(listed.child).find((frame) => frame.method === 'skill/list').params, { sessionId: SESSION_ID });
  assert.deepEqual(sent(listed.child).find((frame) => frame.method === 'turn/start').params.input, [{ type: 'skill', selector: 'review', arguments: 'focus on tests' }]);
  assert.equal(outcome.result.ok, true);
  // A slash command that is no skill is sent as text.
  const unknown = start({ sandbox: 'workspace-write', prompt: '/unknown thing' }, serve({
    'skill/list': (process) => process.say({ jsonrpc: '2.0', id: 5, result: { skills: [] } }),
    'turn/start': completed,
  }));
  await collect(unknown.driver);
  assert.equal(sent(unknown.child).find((frame) => frame.method === 'turn/start').params.input[0].text, '/unknown thing');
});

test('a leading slash with surrounding space, multi-line arguments and images is still a skill part', async () => {
  // The leading blank is Muse's own trim (`muse_turn`); the arguments keep
  // their interior lines, and no text part is added beside the skill.
  const image = { type: 'image', mimeType: 'image/png', data: 'cG5n' };
  const { driver, child } = start({
    prompt: '  /review first\n  second  ',
    images: [image, 'not a block'],
  }, serve({ 'turn/start': completed }));
  assert.equal((await collect(driver)).outcome.result.ok, true);
  const turn = sent(child).find((frame) => frame.method === 'turn/start');
  assert.deepEqual(turn.params.input, [image, { type: 'skill', selector: 'review', arguments: 'first\n  second' }]);
  assert.equal(turn.params.input.some((part) => part.type === 'text'), false, 'the command is not downgraded to text');
});

test('an explicit Muse skill rechecks the native catalog and sends exact arguments beside images', async () => {
  const image = { type: 'image', mimeType: 'image/png', data: 'cG5n' };
  const skill = { selector: 'review', arguments: 'focus\n  on tests' };
  const options = { prompt: 'team briefing', museSkill: skill, images: [image], sandbox: 'read-only' };
  const live = start(options, serve({ 'turn/start': completed }));
  assert.equal((await collect(live.driver)).outcome.result.ok, true);
  const calls = sent(live.child);
  assert.ok(calls.some(frame => frame.method === 'skill/list' && frame.params.sessionId === SESSION_ID));
  assert.deepEqual(calls.find(frame => frame.method === 'turn/start').params.input, [image, { type: 'skill', ...skill }]);
  const removed = start(options, serve({ 'skill/list': process => process.say({ jsonrpc: '2.0', id: 5, result: { skills: [] } }) }));
  assert.match((await collect(removed.driver)).outcome.result.error, /review/);
  assert.ok(!methods(sent(removed.child)).includes('turn/start'));
});

test('the host\'s tool server rides along as session MCP', async () => {
  // `muse.rs` tests `new_session_starts_with_mode_model_and_tools_then_streams_the_turn` and `resume_reattaches_pandacode_tools_as_session_mcp`. A Muse that grants no `sessionMcp` has no recorded frame: `muse_response` attaches nothing then, or fails when the server is required.
  const server = { type: 'http', name: 'pandacode_architect', url: 'http://127.0.0.1:9/mcp', headers: [{ name: 'Authorization', value: 'Bearer t' }] };
  const attached = { mcpServers: { pandacode_architect: { transport: 'streamableHttp', url: 'http://127.0.0.1:9/mcp', headers: { Authorization: 'Bearer t' } } } };
  const fresh = start({ mcpServer: server }, serve({ 'turn/start': completed }));
  await collect(fresh.driver);
  assert.deepEqual(sent(fresh.child).find((frame) => frame.method === 'session/start').params.config, attached);
  const resumed = start({ mcpServer: server, resumeSessionId: SESSION_ID }, serve({ 'turn/start': completed }));
  await collect(resumed.driver);
  assert.deepEqual(sent(resumed.child).find((frame) => frame.method === 'session/resume').params.config, attached);

  const ungranted = { ...INITIALIZED, result: { ...INITIALIZED.result, grantedCapabilities: [] } };
  const optional = start({ mcpServer: server }, serve({ initialize: (process) => process.say(ungranted), 'turn/start': completed }));
  assert.equal((await collect(optional.driver)).outcome.result.ok, true);
  assert.equal('config' in sent(optional.child).find((frame) => frame.method === 'session/start').params, false);
  const strict = await collect(start({ mcpServer: { ...server, required: true } }, serve({ initialize: (process) => process.say(ungranted) })).driver);
  assert.equal(strict.outcome.result.error, "This Muse Code version cannot attach PandaCode's agent tools. Update Muse Code and retry.");
});

test('Muse 1.4.25 must confirm admission of the required MCP server on start and resume', () => {
  const mcpServer = { name: 'agent-hub', url: 'http://127.0.0.1:9/mcp', required: true };
  const initialized = {
    ...INITIALIZED,
    result: { ...INITIALIZED.result, serverInfo: { name: 'muse', version: '1.4.25' }, experimentalApi: true },
  };
  for (const resumeId of [null, SESSION_ID]) {
    const p = createMuseProtocol({ ...PROTOCOL, resumeId, mcpServer });
    assert.equal(p.initial().params.capabilities.experimentalApi, true);
    const opening = p.receive(initialized).write[1];
    assert.equal(opening.method, resumeId ? 'session/resume' : 'session/start');
    assert.equal(opening.params.config.admitSessionMcpServers, true);
    const result = { session: { sessionId: SESSION_ID } };
    const admitted = p.receive({ jsonrpc: '2.0', id: opening.id, result: { ...result, admittedSessionMcpServers: ['agent-hub'] } });
    assert.equal(admitted.failure, null);

    const withheld = createMuseProtocol({ ...PROTOCOL, resumeId, mcpServer });
    withheld.receive(initialized);
    assert.throws(() => withheld.receive({
      jsonrpc: '2.0', id: opening.id, result: { ...result, admittedSessionMcpServers: [] },
    }), /did not admit the required agent tools/);
  }
});

test('an error on Muse\'s stdin is not left uncaught', async () => {
  // No fixture: a write that reaches Muse after it left fails on the stream Node gave its stdin.
  const spawnImpl = (command, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = Object.assign(new EventEmitter(), { writable: true, write: () => true, end() { this.writable = false; } });
    queueMicrotask(() => {
      child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
      child.emit('close', 1);
    });
    return child;
  };
  const { outcome } = await collect(startMuseTurn({ id: 'turn-1', prompt: 'hello', spawnImpl, platform: 'linux' }));
  assert.equal(outcome.result.error, 'Agent exited before completing its response');
});

test('a turn that says nothing still ends well; a tool may stream its output before it completes', async () => {
  // No recorded frame for a tool's `item/delta` or for the status lines: `Protocol::muse` is their source. A run that settles cleanly is a success with or without text, as `pi-rpc-driver.js` also holds.
  const hush = start({}, serve({ 'turn/start': completed }));
  const quiet = await collect(hush.driver);
  assert.deepEqual(quiet.events, [{ type: 'session', id: SESSION_ID }]);
  assert.deepEqual([quiet.outcome.result.ok, hush.driver.state.textEvents, hush.driver.state.toolCalls], [true, 0, 0]);

  const { events, outcome } = await collect(start({}, serve({
    'turn/start': (process) => {
      // Status lines carry no engine event.
      process.say(frame('turn/retryScheduled', { turnId: TURN_ID }));
      process.say(frame('item/started', { item: { itemId: 'r', kind: 'reasoning', turnId: TURN_ID, status: 'inProgress' } }));
      process.say(frame('item/started', { item: { itemId: 't1', kind: 'toolCall', turnId: TURN_ID, status: 'inProgress', tool: 'bash', args: '{"command":"long"}' } }));
      process.say(frame('item/delta', { itemId: 't1', field: 'output', delta: 'li' }));
      process.say(frame('item/delta', { itemId: 't1', field: 'output', delta: 'nes' }));
      process.say(frame('item/completed', { item: { itemId: 't1', kind: 'toolCall', turnId: TURN_ID, status: 'completed' } }));
      process.say(frame('item/completed', { item: { itemId: 's', kind: 'webSearch', turnId: TURN_ID, status: 'completed' } }));
      process.say(frame('item/completed', { item: { itemId: 'f', kind: 'userShell', turnId: TURN_ID, status: 'failed', commandText: 'rm -rf x', visibleOutput: 'permission denied' } }));
      process.say(frame('item/completed', { item: { itemId: 'c', kind: 'compaction', turnId: TURN_ID, status: 'completed' } }));
      process.say(COMPLETED);
    },
  })).driver);
  assert.deepEqual(events, [
    { type: 'session', id: SESSION_ID },
    { type: 'tool-start', callId: 't1', name: 'bash', writePaths: [], input: '{"command":"long"}' },
    { type: 'tool-end', callId: 't1', name: 'bash', writePaths: [], output: 'lines', isError: false, error: '' },
    { type: 'tool-start', callId: 's', name: 'Web search', input: '' },
    { type: 'tool-end', callId: 's', name: 'Web search', output: '', isError: false, error: '' },
    { type: 'tool-start', callId: 'f', name: 'Shell', input: 'rm -rf x' },
    { type: 'tool-end', callId: 'f', name: 'Shell', output: 'permission denied', isError: true, error: 'permission denied' },
  ]);
  assert.deepEqual([outcome.result.ok, outcome.result.sessionId], [true, SESSION_ID]);
});

test('the images of the prompt go ahead of its text, as inline image parts', async () => {
  // `providers.rs` `prompt_content` with `attachments.rs` `load("muse", ..)`: MSP `TurnInputPart`, an inline base64 image.
  const scripted = (inputs) => serve({
    'turn/start': (process, frame) => {
      inputs.push(frame.params.input);
      setTimeout(() => process.say(COMPLETED), 20);
    },
  });
  const image = { type: 'image', mediaType: 'image/png', base64Data: 'iVBORw0KGgo=' };
  const inputs = [];
  const answered = start({ sandbox: 'workspace-write', images: [image, 'not a part'] }, scripted(inputs));
  assert.equal((await collect(answered.driver)).outcome.result.ok, true);
  assert.deepEqual(inputs, [[image, { type: 'text', text: 'hello' }]], 'the image, then the text; nothing that is not a part');
  // Without images the text alone, as before.
  const plain = [];
  await collect(start({ sandbox: 'workspace-write' }, scripted(plain)).driver);
  assert.deepEqual(plain, [[{ type: 'text', text: 'hello' }]]);
  // A prompt of an image alone.
  const only = [];
  const jpeg = { type: 'image', mediaType: 'image/jpeg', base64Data: '/9j/' };
  await collect(start({ sandbox: 'workspace-write', prompt: '', images: [jpeg] }, scripted(only)).driver);
  assert.deepEqual(only, [[jpeg]]);
  // In a plan task the text is told to stay read-only (`prompt_content`); the image still goes first.
  const plan = [];
  await collect(start({ images: [image] }, scripted(plan)).driver);
  assert.deepEqual(plan, [[image, { type: 'text', text: `${READ_ONLY_PLAN_PREFIX}\n\nhello` }]]);
});

/* ------------------------------------------------------------------ steering */

/** The steer events of a run as `(id, status, mode)`: `steer_statuses` (muse.rs:975). */
const steerStatuses = (events) => events.filter((event) => event.type === 'steer').map((event) => [event.id, event.status, event.mode]);
const steersSent = (child) => sent(child).filter((frame) => frame.method === 'turn/steer');
const turnsSent = (child) => sent(child).filter((frame) => frame.method === 'turn/start');
async function untilSent(child, test, message) {
  const deadline = Date.now() + 5000;
  while (!sent(child).some(test)) {
    if (Date.now() > deadline) assert.fail(message);
    await tick(5);
  }
}
/** The run's collection, with whether it has ended. */
const running = (driver) => {
  const run = { ended: false };
  run.done = collect(driver).then((value) => { run.ended = true; return value; });
  return run;
};

test('a steer targets the running turn, and a late steer keeps the run open', async () => {
  // muse.rs `steers_target_the_turn_and_a_late_steer_keeps_the_run_open` (muse.rs:987).
  const steered = start({}, serve({ 'turn/start': () => {} }));
  const run = running(steered.driver);
  await untilSent(steered.child, (frame) => frame.method === 'turn/start', 'the turn was not started');
  assert.deepEqual(steered.driver.steer({ id: 's1', text: 'Actually keep it to 4 lines.' }), { ok: true, mode: 'live' });
  const steer = steersSent(steered.child)[0];
  assert.equal(steer.params.expectedTurnId, TURN_ID);
  assert.equal(steer.params.sessionId, SESSION_ID);
  assert.deepEqual(steer.params.input, [{ type: 'text', text: 'Actually keep it to 4 lines.' }]);
  const command = steer.params.commandId;
  steered.child.say({ jsonrpc: '2.0', id: steer.id, result: { commandId: command, status: 'accepted', turnId: TURN_ID } });
  // Recorded: the turn ended before taking the steer, which then ran as its own turn.
  steered.child.say(COMPLETED);
  await tick(20);
  assert.equal(run.ended, false, 'the run stays open: the accepted steer has not run yet');
  steered.child.say(frame('turn/started', { turnId: command, commandId: command }));
  steered.child.say(frame('turn/completed', { turnId: command, terminal: 'completed' }));
  const { events, outcome } = await run.done;
  assert.deepEqual(outcome.result, { id: 'turn-1', ok: true, error: null, cancelled: false, timedOut: false, sessionId: SESSION_ID });
  assert.deepEqual(steerStatuses(events), [['s1', 'pending', 'live'], ['s1', 'delivered', 'live']]);
  assert.deepEqual(steered.driver.steer({ id: 'late', text: 'too late' }), { ok: false, error: 'The turn is over; the message stays queued.' });
});

test('a native command is not steered: it stays queued for its own turn', async () => {
  // `turn/steer` carries text only; a command sent through it would lose the
  // skill part `turn/start` builds. Refused, it stays queued for the next turn.
  const steered = start({}, serve({ 'turn/start': () => {} }));
  const run = running(steered.driver);
  await untilSent(steered.child, (frame) => frame.method === 'turn/start', 'the turn was not started');
  assert.deepEqual(steered.driver.steer({ id: 'cmd', text: '/review focus on tests' }), {
    ok: false, error: 'Native commands run as their own turn; the message stays queued.',
  });
  assert.deepEqual(steersSent(steered.child), [], 'the command was not sent as turn/steer text');
  assert.deepEqual(steered.driver.steer({ id: 's1', text: 'ordinary' }), { ok: true, mode: 'live' });
  const steer = steersSent(steered.child)[0];
  assert.deepEqual(steer.params.input, [{ type: 'text', text: 'ordinary' }], 'ordinary steering is unaffected');
  const command = steer.params.commandId;
  steered.child.say({ jsonrpc: '2.0', id: steer.id, result: { commandId: command, status: 'accepted', turnId: TURN_ID } });
  steered.child.say(COMPLETED);
  steered.child.say(frame('turn/started', { turnId: command, commandId: command }));
  steered.child.say(frame('turn/completed', { turnId: command, terminal: 'completed' }));
  const { events, outcome } = await run.done;
  assert.equal(outcome.result.ok, true);
  assert.deepEqual(steerStatuses(events), [['s1', 'pending', 'live'], ['s1', 'delivered', 'live']]);
});

test('a steer echoed into the running turn is delivered, before or after its acknowledgement', async () => {
  // muse.rs:473 `userMessage` with `steered`, and `muse_steer_seen` (muse.rs:689): either order relative to the answer.
  for (const [effort, echoFirst] of [[undefined, true], ['low', false]]) {
    const steered = start({ ...(effort ? { effort } : {}) }, serve({ 'turn/start': () => {} }));
    const run = running(steered.driver);
    await untilSent(steered.child, (frame) => frame.method === 'turn/start', 'the turn was not started');
    steered.driver.steer({ id: 's1', text: 'Keep it short.' });
    const steer = steersSent(steered.child)[0];
    assert.equal(steer.params.reasoningEffort, effort, 'the steered turn takes the reasoning effort when one is set');
    const command = steer.params.commandId;
    const answer = () => steered.child.say({ jsonrpc: '2.0', id: steer.id, result: { commandId: command, status: 'accepted', turnId: TURN_ID } });
    const echo = () => steered.child.say(frame('item/started', { item: { kind: 'userMessage', itemId: `u-${effort}`, steered: true, commandId: command, content: [{ type: 'text', text: 'Keep it short.' }] } }));
    if (echoFirst) { echo(); answer(); } else { answer(); echo(); }
    steered.child.say(COMPLETED);
    const { events, outcome } = await run.done;
    assert.equal(outcome.result.ok, true, `effort ${effort}: with the steer taken, the turn's end is the run's end`);
    assert.deepEqual(steerStatuses(events), [['s1', 'pending', 'live'], ['s1', 'delivered', 'live']]);
    assert.deepEqual(events.filter(({ boundary }) => boundary).map(({ id }) => id), ['s1']);
  }
});

test('steers without a running turn become the next turn of the session', async () => {
  // muse.rs `steers_without_a_running_turn_become_the_next_turn_of_the_session` (muse.rs:1010).
  const steered = start({ effort: 'low', sandbox: 'workspace-write' }, serve({ 'turn/start': () => {} }, { turnResult: false }));
  const run = running(steered.driver);
  await untilSent(steered.child, (frame) => frame.method === 'turn/start', 'the turn was not started');
  // Before the opening turn has an id: held, not refused.
  assert.deepEqual(steered.driver.steer({ id: 's1', text: 'first steer' }), { ok: true, mode: 'next-turn' });
  assert.deepEqual(steersSent(steered.child), []);
  steered.child.say(TURN_RESULT);
  await tick(10);
  // A steer that loses the race with the turn's end is refused by Muse, then held too.
  assert.deepEqual(steered.driver.steer({ id: 's2', text: 'second steer' }), { ok: true, mode: 'live' });
  const steer = steersSent(steered.child)[0];
  steered.child.say(COMPLETED);
  await tick(20);
  assert.equal(run.ended, false, 'the run waits for the steer answer');
  steered.child.say({ jsonrpc: '2.0', id: steer.id, error: { code: -32030, message: 'expected turn is not running', data: { kind: 'commandRejected' } } });
  // The steered turn is started on the same request id as the opening one (`muse.rs` `TURN`).
  const deadline = Date.now() + 5000;
  while (turnsSent(steered.child).length < 2) {
    if (Date.now() > deadline) assert.fail('the steered turn was not started');
    await tick(5);
  }
  const turn = turnsSent(steered.child).at(-1);
  assert.equal(turn.params.sessionId, SESSION_ID);
  assert.deepEqual(turn.params.input, [{ type: 'text', text: 'first steer\n\nsecond steer' }]);
  assert.equal(turn.params.reasoningEffort, 'low');
  const nextTurn = '01a166b0-0000-7000-8000-000000000001';
  steered.child.say({ jsonrpc: '2.0', id: turn.id, result: { commandId: nextTurn, status: 'accepted', turnId: nextTurn, startedNewTurn: true, disposition: 'started' } });
  steered.child.say(frame('turn/completed', { turnId: nextTurn, terminal: 'completed' }));
  const { events, outcome } = await run.done;
  assert.equal(outcome.result.ok, true);
  assert.deepEqual(steerStatuses(events), [
    ['s1', 'pending', 'next-turn'], ['s2', 'pending', 'next-turn'],
    ['s1', 'delivered', 'next-turn'], ['s2', 'delivered', 'next-turn'],
  ]);
  assert.deepEqual(events.filter(({ boundary }) => boundary).map(({ id }) => id), ['s1', 's2']);
});

test('a failed run reports the steers it never delivered, and steers are validated', async () => {
  // muse.rs `a_failed_run_reports_steers_it_never_delivered` (muse.rs:1042); steering.rs `steers_ended` (steering.rs:662).
  const steered = start({}, serve({ 'turn/start': () => {} }));
  const run = running(steered.driver);
  await untilSent(steered.child, (frame) => frame.method === 'turn/start', 'the turn was not started');
  const write = /Write a steering message under 16 MiB\./;
  assert.match(steered.driver.steer({ id: 'a', text: '   ' }).error, write);
  assert.match(steered.driver.steer({ id: 'a', text: 'x'.repeat(16 * 1024 * 1024 + 1) }).error, write);
  steered.driver.steer({ id: 's1', text: 'never taken' });
  const steer = steersSent(steered.child)[0];
  steered.child.say({ jsonrpc: '2.0', id: steer.id, result: { commandId: steer.params.commandId, status: 'accepted', turnId: TURN_ID } });
  for (let n = 0; n < 15; n += 1) assert.equal(steered.driver.steer({ id: String(n), text: `steer ${n}` }).ok, true, String(n));
  assert.match(steered.driver.steer({ id: 'over', text: 'one more' }).error, /Too many steering messages are waiting; the message stays queued\./);
  // The turn is cancelled: the accepted steer that was never taken is reported failed, once.
  steered.child.say(frame('turn/completed', { turnId: TURN_ID, terminal: 'cancelled' }));
  const { events, outcome } = await run.done;
  assert.equal(outcome.result.cancelled !== true && outcome.result.ok, false);
  assert.match(outcome.result.error, /Muse Code cancelled the turn/);
  assert.deepEqual(steerStatuses(events), [['s1', 'pending', 'live'], ['s1', 'failed', 'live']], 'the unanswered requests report nothing: their messages stay queued');
});
