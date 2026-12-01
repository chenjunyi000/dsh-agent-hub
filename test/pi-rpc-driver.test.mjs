import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  bridgeMode,
  contentPreview,
  modelApplied,
  piRpcArgs,
  startPiRpcTurn,
} from '../src/pi-rpc-driver.js';
import { piPromptCommands } from '../src/slash-catalog.js';
import { ARCHITECT_SILENCE_MS } from '../src/constants.js';

/**
 * A Pi (or omp) in RPC mode: an EventEmitter child whose stdin is answered by
 * a script. `start(options, script)` returns the driver and the child.
 */
function start(options, script = () => {}) {
  const children = [];
  const spawnImpl = (command, args, spawnOptions) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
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
  const driver = startPiRpcTurn({ id: 'turn-1', prompt: 'hello', extensionPath: '/tmp/agent-hub-pi-bridge.mjs', spawnImpl, platform: 'linux', ...options });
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

/** The `get_state` answer of the reference tests (`pi.rs` tests `state()`). */
const STATE = {
  type: 'response', command: 'get_state', id: 'agent-hub-init', success: true,
  data: { sessionId: '01a15ba3-9096-76db-bd69-35168c0ecfa9', thinkingLevel: 'medium' },
};
/** A Pi that reports its bridge ready as soon as it is asked for its state. */
// Called with the frame a write carried, or with none to answer at once.
const READY_THEN_STATE = (child, frame) => {
  if (frame && frame.type !== 'get_state') return;
  child.say({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'agent-hub-bridge', statusText: 'ready' });
  child.say(STATE);
};
/** A Pi that runs the prompt to a plain answer. */
const ANSWER = (child, frame) => {
  READY_THEN_STATE(child);
  if (frame.type === 'prompt') {
    child.say({ type: 'message_start', message: { role: 'assistant' } });
    child.say({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Hmm' } });
    child.say({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'Hello' } });
    child.say({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Hello' }], stopReason: 'stop', usage: { input: 12, output: 3, cacheRead: 2, cacheWrite: 0, totalTokens: 15 } } });
    child.say({ type: 'agent_end', messages: [], willRetry: false });
    child.say({ type: 'agent_settled', aborted: false });
  }
};

test('piRpcArgs is the reference RPC-mode argv, for Pi and for omp', () => {
  const base = { extensionPath: '/bridge.mjs' };
  // `pi.rs::configure`
  assert.deepEqual(piRpcArgs({ ...base }), ['--mode', 'rpc', '--extension', '/bridge.mjs']);
  assert.deepEqual(piRpcArgs({ ...base, model: 'default' }), ['--mode', 'rpc', '--extension', '/bridge.mjs']);
  assert.deepEqual(piRpcArgs({ ...base, model: 'sonnet' }), ['--mode', 'rpc', '--model', 'sonnet', '--extension', '/bridge.mjs']);
  assert.deepEqual(piRpcArgs({ ...base, model: 'anthropic/sonnet' }), ['--mode', 'rpc', '--provider', 'anthropic', '--model', 'sonnet', '--extension', '/bridge.mjs']);
  assert.deepEqual(piRpcArgs({ ...base, model: 'sonnet', effort: 'high' }), ['--mode', 'rpc', '--model', 'sonnet', '--thinking', 'high', '--extension', '/bridge.mjs']);
  assert.deepEqual(piRpcArgs({ ...base, instructions: 'Be brief.' }), ['--mode', 'rpc', '--append-system-prompt', 'Be brief.', '--extension', '/bridge.mjs']);
  // `pi.rs` tests `resumed_sessions_must_exist_in_this_folder`
  assert.deepEqual(piRpcArgs({ ...base, resumeSessionId: '01a15ba3-9096-76db-bd69-35168c0ecfa9' }), ['--mode', 'rpc', '--session-id', '01a15ba3-9096-76db-bd69-35168c0ecfa9', '--extension', '/bridge.mjs']);
  // `pi.rs` tests `omp_resumes_with_its_own_flag_and_owns_no_approvals`
  const omp = piRpcArgs({ ...base, harness: 'omp', resumeSessionId: '01a15ba3-9096-76db-bd69-35168c0ecfa9' });
  assert.ok(omp.includes('--resume') && omp[omp.indexOf('--resume') + 1] === '01a15ba3-9096-76db-bd69-35168c0ecfa9');
  assert.ok(omp.includes('--approval-mode') && omp[omp.indexOf('--approval-mode') + 1] === 'yolo');
  assert.equal(omp.includes('--session-id'), false);
});

test('bridgeMode and modelApplied follow the reference', () => {
  assert.equal(bridgeMode(null), 'plan');
  assert.equal(bridgeMode('read-only'), 'plan');
  assert.equal(bridgeMode('workspace-write'), 'auto');
  assert.equal(bridgeMode('danger-full-access'), 'full');
  // `pi.rs` tests `selected_models_are_verified_with_or_without_a_provider`
  const reported = { provider: 'anthropic', id: 'sonnet' };
  for (const [model, applied] of [['default', true], ['sonnet', true], ['anthropic/sonnet', true], ['opus', false], ['openai/sonnet', false], ['', true]]) {
    assert.equal(modelApplied(model, reported), applied, model);
  }
  assert.equal(modelApplied('sonnet', undefined), false);
  assert.deepEqual(contentPreview({ content: [{ type: 'text', text: 'saved' }] }), 'saved');
  assert.deepEqual(contentPreview(['a', 'b']), 'a\nb');
  assert.equal(contentPreview('x'.repeat(9000)).length, 8193, 'a tool output is cut at the reference bound');
  assert.equal(contentPreview({ detail: 1 }), '{"detail":1}');
});

test('thinking deltas are reasoning, and a plain answer ends the turn', async () => {
  // `pi.rs` tests `thinking_deltas_surface_as_thinking_events`
  const { driver } = start({}, ANSWER);
  const { events, outcome } = await collect(driver);
  assert.equal(joined(events, 'reasoning'), 'Hmm');
  assert.equal(joined(events, 'text'), 'Hello', 'the message snapshot does not repeat the streamed delta');
  assert.deepEqual(events.find((event) => event.type === 'usage'), { type: 'usage', usage: { inputTokens: 12, outputTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 0, totalTokens: 15 } });
  assert.deepEqual(events.find((event) => event.type === 'session'), { type: 'session', id: '01a15ba3-9096-76db-bd69-35168c0ecfa9' });
  assert.deepEqual(outcome.result, { id: 'turn-1', ok: true, error: null, cancelled: false, timedOut: false, sessionId: '01a15ba3-9096-76db-bd69-35168c0ecfa9' });
  assert.equal(driver.state.decoded, 4, 'session, thinking, text, usage');
  assert.equal(driver.state.readerErrors, 0);
  assert.equal(driver.state.sessionId, '01a15ba3-9096-76db-bd69-35168c0ecfa9');
});

test('The bridge must report ready before any prompt is sent', async () => {
  // `pi.rs` tests `bridge_must_be_ready_before_any_prompt`
  const { driver, child } = start({}, (process, frame) => {
    // `get_state` answers before the bridge is ready: it waits.
    if (frame.type !== 'get_state') return;
    process.say(STATE);
    setTimeout(() => process.say({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'agent-hub-bridge', statusText: 'ready' }), 20);
  });
  await tick(5);
  assert.deepEqual(child.written.map((line) => JSON.parse(line).type), ['get_state'], 'nothing was prompted yet');
  await tick(30);
  const prompt = child.written.map((line) => JSON.parse(line)).find((frame) => frame.type === 'prompt');
  assert.deepEqual(prompt, { type: 'prompt', id: 'agent-hub-prompt', message: 'hello', images: [] });
  // Cancelling asks Pi to abort.
  assert.equal(driver.cancel(), true);
  assert.equal(JSON.parse(child.written.at(-1)).type, 'abort');
  const { outcome } = await collect(driver);
  assert.equal(outcome.result.cancelled, true);
  assert.equal(child.stdin.writable, false, 'the process is ended once the turn is over');
});

test('A resumed session must exist, and the model and thinking level must be the ones asked for', async () => {
  // `pi.rs` tests `resumed_sessions_must_exist_in_this_folder`
  const missing = await collect(start({ resumeSessionId: '01a15ba3-9096-76db-bd69-35168c0ecfa9' }, (child) => {
    child.say({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'agent-hub-bridge', statusText: 'ready' });
    child.say({ ...STATE, data: { ...STATE.data, messageCount: 0 } });
  }).driver);
  assert.match(missing.outcome.result.error, /could not find this session's saved session/);

  // `pi.rs` tests `clamped_thinking_is_reported_instead_of_silently_changed`
  const clamped = await collect(start({ effort: 'high' }, READY_THEN_STATE).driver);
  assert.match(clamped.outcome.result.error, /did not apply the selected thinking level/);

  // `pi.rs` tests `selected_models_are_verified_with_or_without_a_provider`
  const other = await collect(start({ model: 'opus' }, (child) => {
    child.say({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'agent-hub-bridge', statusText: 'ready' });
    child.say({ ...STATE, data: { ...STATE.data, model: { provider: 'anthropic', id: 'sonnet' } } });
  }).driver);
  assert.match(other.outcome.result.error, /did not apply the selected model/);

  const badId = await collect(start({}, (child) => {
    child.say({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'agent-hub-bridge', statusText: 'ready' });
    child.say({ ...STATE, data: { ...STATE.data, sessionId: 'not-a-uuid' } });
  }).driver);
  assert.match(badId.outcome.result.error, /did not return a valid session ID/);
});

test('A failed answer is retried before the turn settles; a standing failure fails it', async () => {
  // `pi.rs` tests `a_failed_turn_is_retried_before_settling`
  let settledEarly = false;
  const { driver, child } = start({}, (process, frame) => {
    READY_THEN_STATE(process);
    if (frame.type !== 'prompt') return;
    process.say({ type: 'message_start', message: { role: 'assistant' } });
    process.say({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: '529 overloaded' } });
    process.say({ type: 'agent_end', messages: [], willRetry: true });
    process.say({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: '529 overloaded' });
    process.say({ type: 'compaction_start', reason: 'overflow' });
    process.say({ type: 'auto_retry_end', success: true, attempt: 2 });
    process.say({ type: 'message_start', message: { role: 'assistant' } });
    process.say({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Done' } });
    process.say({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Done' }], stopReason: 'stop' } });
    process.say({ type: 'agent_end', messages: [], willRetry: false });
    setTimeout(() => { settledEarly = driver.events === null; process.say({ type: 'agent_settled', aborted: false }); }, 20);
  });
  const { events, outcome } = await collect(driver);
  assert.equal(joined(events, 'text'), 'Done');
  assert.equal(outcome.result.ok, true, 'the retry cleared the failure');
  assert.equal(child.written.some((line) => JSON.parse(line).type === 'abort'), false);

  const stillDown = await collect(start({}, (process) => {
    READY_THEN_STATE(process);
    process.say({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: '529 overloaded' } });
    process.say({ type: 'auto_retry_end', success: false, attempt: 3, finalError: 'Still overloaded' });
    process.say({ type: 'agent_settled', aborted: false });
  }).driver);
  assert.equal(stillDown.outcome.result.error, 'Still overloaded');

  const aborted = await collect(start({}, (process) => {
    READY_THEN_STATE(process);
    process.say({ type: 'agent_settled', aborted: true });
  }).driver);
  assert.deepEqual([aborted.outcome.result.ok, aborted.outcome.result.cancelled], [false, true]);
  assert.equal(settledEarly, false);
});

test('Tools are reported with their outcome, and deltas are not repeated by the snapshot', async () => {
  // `pi.rs` tests `stream_snapshots_do_not_duplicate_deltas_and_tools_keep_write_paths`
  const { events, outcome } = await collect(start({}, (process, frame) => {
    READY_THEN_STATE(process);
    if (frame.type !== 'prompt') return;
    process.say({ type: 'message_start', message: { role: 'assistant' } });
    process.say({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Hello' } });
    process.say({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Hello' }], stopReason: 'stop' } });
    process.say({ type: 'tool_execution_start', toolCallId: 'call', toolName: 'write', args: { path: 'src/app.ts', content: 'ok' } });
    process.say({ type: 'tool_execution_update', toolCallId: 'call', toolName: 'write', partialResult: { content: [] } });
    process.say({ type: 'tool_execution_end', toolCallId: 'call', toolName: 'write', result: { content: [{ type: 'text', text: 'saved' }] }, isError: false });
    process.say({ type: 'tool_execution_start', toolCallId: 'call-2', toolName: 'bash', args: { command: 'npm test' } });
    process.say({ type: 'tool_execution_end', toolCallId: 'call-2', toolName: 'bash', result: { content: [{ type: 'text', text: '1 failing' }] }, isError: true });
    process.say({ type: 'agent_end', messages: [] });
    process.say({ type: 'agent_settled', aborted: false });
  }).driver);
  assert.equal(joined(events, 'text'), 'Hello');
  assert.deepEqual(events.find((event) => event.type === 'tool-start'), { type: 'tool-start', callId: 'call', name: 'write', input: '{"path":"src/app.ts","content":"ok"}' });
  assert.deepEqual(events.filter((event) => event.type === 'tool-end'), [
    { type: 'tool-end', callId: 'call', name: 'write', output: 'saved', isError: false, error: '' },
    { type: 'tool-end', callId: 'call-2', name: 'bash', output: '1 failing', isError: true, error: '1 failing' },
  ]);
  assert.equal(outcome.result.ok, true, 'a turn that only ran tools still ended well');
});

test('A confirmation goes to the host, or is declined; other dialogs are cancelled', async () => {
  // `pi.rs` tests `confirmations_and_errors_use_native_protocol`
  const asked = [];
  const { child } = start({ approve: async (request) => { asked.push(request); return request.title === 'Allow bash?'; } }, (process, frame) => {
    READY_THEN_STATE(process);
    if (frame.type !== 'prompt') return;
    process.say({ type: 'extension_ui_request', id: 'dialog', method: 'confirm', title: 'Allow bash?', message: 'pwd' });
    process.say({ type: 'extension_ui_request', id: 'pick', method: 'select', title: 'Pick', options: ['A'] });
    process.say({ type: 'extension_ui_request', id: 'no', method: 'confirm', title: 'Allow edit?', message: 'x' });
    setTimeout(() => process.say({ type: 'agent_settled', aborted: false }), 20);
  });
  await tick(40);
  const answers = child.written.map((line) => JSON.parse(line)).filter((frame) => frame.type === 'extension_ui_response');
  // A confirmation is answered once the host has decided, so it may follow a dialog asked later.
  assert.deepEqual(answers.sort((left, right) => left.id.localeCompare(right.id)), [
    { type: 'extension_ui_response', id: 'no', confirmed: false },
    { type: 'extension_ui_response', id: 'pick', cancelled: true },
    { type: 'extension_ui_response', id: 'dialog', confirmed: true },
  ].sort((left, right) => left.id.localeCompare(right.id)));
  assert.deepEqual(asked.map((request) => request.title), ['Allow bash?', 'Allow edit?']);

  const declined = start({}, (process, frame) => {
    READY_THEN_STATE(process);
    if (frame.type !== 'prompt') return;
    process.say({ type: 'extension_ui_request', id: 'd', method: 'confirm', title: 'Allow bash?', message: 'pwd' });
    // The run settles a moment later, as it does while a tool waits for its answer.
    setTimeout(() => process.say({ type: 'agent_settled', aborted: false }), 20);
  });
  await tick(40);
  assert.ok(declined.child.written.some((line) => line.includes('"confirmed":false')), 'without a host the confirmation is declined');
});

test('The bridge mode reaches the extension through the environment, and a failing bridge fails the turn', async () => {
  const { child } = start({ sandbox: 'workspace-write', env: { OWN: '1' }, envRemove: ['GONE'] }, () => {});
  assert.equal(child.args.at(-2), '--extension');
  assert.equal(child.args.at(-1), '/tmp/agent-hub-pi-bridge.mjs');
  assert.equal(child.options.env.DSH_AGENT_HUB_PI_BRIDGE, '{"mode":"auto"}');
  assert.equal(child.options.env.OWN, '1');
  assert.equal('GONE' in child.options.env, false);

  const broken = await collect(start({}, (process) => {
    process.say({ type: 'extension_error', extensionPath: '/tmp/agent-hub-pi-bridge.mjs', error: 'cannot load' });
  }).driver);
  assert.match(broken.outcome.result.error, /Pi extension failed: cannot load/);
  const other = await collect(start({}, (process, frame) => {
    READY_THEN_STATE(process);
    if (frame.type !== 'prompt') return;
    process.say({ type: 'extension_error', extensionPath: '/elsewhere/ext.mjs', error: 'boom' });
    process.say({ type: 'agent_settled', aborted: false });
  }).driver);
  assert.equal(other.outcome.result.ok, true, "another extension's failure is not the turn's");
});

test('omp: the prompt result ends the turn once the session settles', async () => {
  // `pi.rs` tests `omp_finishes_on_prompt_result_once_the_session_settles` (frames from omp 18.12)
  const frames = (process, frame) => {
    process.say({ type: 'ready', protocolVersion: 1, supportedProtocolVersions: [1, 2] });
    process.say({ type: 'extension_ui_request', id: 's', method: 'setStatus', statusKey: 'agent-hub-bridge', statusText: 'ready' });
    process.say(STATE);
    if (frame.type !== 'prompt') return;
    process.say({ type: 'response', command: 'prompt', id: 'agent-hub-prompt', success: true, data: { agentInvoked: true } });
    process.say({ type: 'message_start', message: { role: 'assistant' } });
    process.say({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Hi' } });
    process.say({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Hi' }], stopReason: 'stop' } });
    process.say({ type: 'agent_end', messages: [] });
    process.say({ type: 'session_settled' });
    process.say({ type: 'prompt_result', id: 'agent-hub-prompt', agentInvoked: true, status: 'completed', sessionSettled: false });
    setTimeout(() => process.say({ type: 'session_settled' }), 20);
  };
  let driver;
  driver = start({ harness: 'omp' }, frames).driver;
  await tick(5);
  const { events, outcome } = await collect(driver);
  assert.equal(joined(events, 'text'), 'Hi');
  assert.equal(outcome.result.ok, true);

  const direct = await collect(start({ harness: 'omp' }, (process) => {
    process.say({ type: 'ready', protocolVersion: 1, supportedProtocolVersions: [1, 2] });
    process.say({ type: 'extension_ui_request', id: 's', method: 'setStatus', statusKey: 'agent-hub-bridge', statusText: 'ready' });
    process.say(STATE);
    process.say({ type: 'prompt_result', id: 'agent-hub-prompt', agentInvoked: false, status: 'completed', sessionSettled: true });
  }).driver);
  assert.equal(direct.outcome.result.ok, true);

  const local = await collect(start({ harness: 'omp' }, (process, frame) => {
    process.say({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'agent-hub-bridge', statusText: 'ready' });
    process.say(STATE);
    if (frame.type !== 'prompt') return;
    process.say({ type: 'command_output', text: 'Local command output' });
    process.say({ type: 'response', command: 'prompt', id: 'agent-hub-prompt', success: true, data: { agentInvoked: false } });
  }).driver);
  assert.equal(local.outcome.result.ok, true);
  assert.equal(joined(local.events, 'text'), 'Local command output');

  // `pi.rs` tests `omp_failures_and_aborts_fail_the_run`
  const failed = await collect(start({ harness: 'omp' }, (process) => {
    process.say({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'agent-hub-bridge', statusText: 'ready' });
    process.say(STATE);
    process.say({ type: 'prompt_result', id: 'agent-hub-prompt', agentInvoked: true, status: 'error', error: { message: '429 rate limited', retryable: true }, sessionSettled: true });
  }).driver);
  assert.match(failed.outcome.result.error, /429/);
  const aborted = await collect(start({ harness: 'omp' }, (process) => {
    process.say({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'agent-hub-bridge', statusText: 'ready' });
    process.say(STATE);
    process.say({ type: 'prompt_result', id: 'agent-hub-prompt', agentInvoked: true, status: 'aborted', sessionSettled: true });
  }).driver);
  assert.equal(aborted.outcome.result.cancelled, true);
  // omp's launch carries its own flags.
  assert.ok(start({ harness: 'omp', resumeSessionId: 'abc' }, () => {}).child.args.includes('--approval-mode'));
});

test('A process that exits early, a cancelled turn and the abort signal are all reported', async () => {
  const early = start({}, (process) => {
    process.say({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'agent-hub-bridge', statusText: 'ready' });
    setTimeout(() => {
      process.stderr.emit('data', 'no provider configured\n');
      process.exit(1);
    }, 10);
  });
  const exited = await collect(early.driver);
  assert.match(exited.outcome.result.error, /exited with code 1: no provider configured/);

  const controller = new AbortController();
  const cancelled = start({ signal: controller.signal }, (process) => {
    process.say({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'agent-hub-bridge', statusText: 'ready' });
    process.say(STATE);
  });
  await tick(5);
  controller.abort();
  const stopped = await collect(cancelled.driver);
  assert.equal(stopped.outcome.result.cancelled, true);
  assert.equal(JSON.parse(cancelled.child.written.at(-1)).type, 'abort', 'Pi is asked to abort first');
  assert.equal(cancelled.driver.state.sessionId, '01a15ba3-9096-76db-bd69-35168c0ecfa9', 'the session it opened is kept for a resume');

  // A `response` that is not a success fails the turn with Pi's own message.
  const refused = await collect(start({}, (process) => {
    process.say({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'agent-hub-bridge', statusText: 'ready' });
    process.say({ type: 'response', command: 'get_state', id: 'agent-hub-init', success: false, error: 'Not signed in' });
  }).driver);
  assert.equal(refused.outcome.result.error, 'Not signed in');
  assert.equal(ARCHITECT_SILENCE_MS, 20 * 60 * 1000, 'a silent turn is ended after the reference watchdog interval');
});

test('A prompt an extension consumed, and a Pi that answers with a whole message, both end well', async () => {
  // `pi.rs` tests `failed_stats_and_handled_prompts_still_finish`
  const handled = await collect(start({}, (process, frame) => {
    READY_THEN_STATE(process);
    if (frame.type === 'prompt') process.say({ type: 'response', command: 'prompt', id: 'agent-hub-prompt', success: true, data: { disposition: 'handled' } });
  }).driver);
  assert.equal(handled.outcome.result.ok, true);

  const whole = await collect(start({}, (process, frame) => {
    READY_THEN_STATE(process);
    if (frame.type !== 'prompt') return;
    process.say({ type: 'message_start', message: { role: 'assistant' } });
    process.say({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Whole message.' }], stopReason: 'stop' } });
    process.say({ type: 'agent_settled', aborted: false });
  }).driver);
  assert.equal(joined(whole.events, 'text'), 'Whole message.', 'text that did not stream is taken from the message');
});

test('the images of the prompt travel with it, as the RPC prompt takes them', async () => {
  // `pi.rs`: `{"type":"prompt","id":"pandacode-prompt","message":prompt,"images":image_blocks}`, where the blocks are
  // `attachments.rs` `load("pi", ..)`: `{ type: "image", mimeType, data }`.
  const prompts = (child) => child.written.map((line) => JSON.parse(line)).filter((frame) => frame.type === 'prompt');
  const images = [
    { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
    { type: 'image', mimeType: 'image/jpeg', data: '/9j/' },
  ];
  const withImages = start({ images: [...images, 'not a block'] }, ANSWER);
  assert.equal((await collect(withImages.driver)).outcome.result.ok, true);
  assert.deepEqual(prompts(withImages.child), [{ type: 'prompt', id: 'agent-hub-prompt', message: 'hello', images }], 'nothing that is not a block travels');
  // Without images the list is there and empty, as before.
  const bare = start({}, ANSWER);
  await collect(bare.driver);
  assert.deepEqual(prompts(bare.child), [{ type: 'prompt', id: 'agent-hub-prompt', message: 'hello', images: [] }]);
});

test('a native command reaches Pi and omp as the exact prompt, with its arguments, lines and images', async () => {
  // `pi.rs::pi_started`: the prompt is the turn's own text and images; nothing
  // splits, trims, or rewrites a leading `/`.
  const prompt = '/local-brief  ARG with\ttabs\n  and lines ';
  const image = { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' };
  const finish = (harness) => (child, frame) => {
    READY_THEN_STATE(child, frame);
    if (frame.type !== 'prompt') return;
    // Pi ends a run at `agent_settled`; omp reports the prompt's own outcome.
    if (harness === 'pi') child.say({ type: 'agent_settled', aborted: false });
    else child.say({ type: 'prompt_result', id: 'agent-hub-prompt', agentInvoked: false, status: 'completed', sessionSettled: true });
  };
  for (const harness of ['pi', 'omp']) {
    const { driver, child } = start({ harness, prompt, images: [image, 'not a block'] }, finish(harness));
    const { outcome } = await collect(driver);
    assert.equal(outcome.result.ok, true, harness);
    assert.deepEqual(promptsOf(child), [{ type: 'prompt', id: 'agent-hub-prompt', message: prompt, images: [image] }], harness);
  }
});

test('the RPC completion catalog keeps the command sources the prompt runs', () => {
  // `piPromptCommands`: Pi publishes prompt/skill/extension commands; omp adds
  // its file, custom and MCP-prompt commands. The CLI marks commands it does
  // not let a user invoke with `userInvocable: false`, which is its own hide
  // list; no name-based list drops a user command.
  const entries = [
    { name: 'local-brief', source: 'prompt' },
    { name: 'skill:review', source: 'skill' },
    { name: 'deploy', source: 'extension' },
    { name: 'file-brief', source: 'file' },
    { name: 'custom-brief', source: 'custom' },
    { name: 'mcp-brief', source: 'mcp_prompt' },
    { name: 'hidden', source: 'prompt', userInvocable: false },
  ];
  const names = (harness) => piPromptCommands(entries, harness).map((command) => command.name);
  const pi = names('pi');
  for (const name of ['local-brief', 'skill:review', 'deploy']) assert.ok(pi.includes(name), name);
  assert.equal(pi.includes('hidden'), false, 'the CLI hide flag is honored');
  assert.equal(pi.includes('file-brief'), false, 'Pi has no file source');
  const omp = names('omp');
  for (const name of ['local-brief', 'skill:review', 'deploy', 'file-brief', 'custom-brief', 'mcp-brief']) {
    assert.ok(omp.includes(name), name);
  }
  assert.equal(omp.includes('hidden'), false, 'the CLI hide flag is honored');
  assert.equal(piPromptCommands(entries, 'pi').find((command) => command.name === 'skill:review').skill, true);
});

/* ------------------------------------------------------------------ steering */

/** The steer events of a run as `(id, status, mode)`: `steer_events` (steering.rs:688). */
const steerStatuses = (events) => events.filter((event) => event.type === 'steer').map((event) => [event.id, event.status, event.mode]);
/** Every frame a run wrote; the fake keeps the raw lines. */
const framesOf = (child) => child.written.map((line) => JSON.parse(line));
/** The `prompt` commands a run sent. */
const promptsOf = (child) => framesOf(child).filter((frame) => frame.type === 'prompt');
/** The `steer` commands a run sent. */
const steerCommandsOf = (child) => framesOf(child).filter((frame) => frame.type === 'steer').map((frame) => [frame.id, frame.message]);
/** Waits until the process was written a frame `test` takes. */
async function untilWritten(child, test) {
  const deadline = Date.now() + 5000;
  while (!framesOf(child).some(test)) {
    if (Date.now() > deadline) assert.fail('the frame was not written');
    await tick(5);
  }
}
const outcomeOf = (result) => Object.fromEntries(['ok', 'error', 'cancelled'].map((key) => [key, result[key]]));
/** A run whose prompt is open until the test ends it. */
const OPEN = (child, frame) => READY_THEN_STATE(child, frame);

test('a steer goes to Pi as a steer command while its run is open, and waits for the next turn when Pi refuses it', async () => {
  // steering.rs `pi_steers_live_and_holds_when_not_streaming` (steering.rs:829) and `pi.rs::pi_steer` (pi.rs:606),
  // without the reference's `get_session_stats` round trip.
  // Too early: nothing may overtake the prompt.
  const idle = start({}, () => {});
  const idleRun = collect(idle.driver);
  assert.deepEqual(idle.driver.steer({ id: 'too-early', text: 'too early' }), { ok: true, mode: 'next-turn' });
  assert.deepEqual(steerCommandsOf(idle.child), []);
  idle.driver.cancel();
  assert.equal((await idleRun).outcome.result.cancelled, true);

  // The prompt's run is open.
  const steered = start({}, OPEN);
  const run = collect(steered.driver);
  await untilWritten(steered.child, (frame) => frame.type === 'prompt');
  assert.deepEqual(steered.driver.steer({ id: 's1', text: ' check the docs ' }), { ok: true, mode: 'live' });
  assert.deepEqual(steered.driver.steer({ id: 's2', text: 'second' }), { ok: true, mode: 'live' });
  assert.deepEqual(steerCommandsOf(steered.child), [['agent-hub-steer-1', 'check the docs'], ['agent-hub-steer-2', 'second']]);
  // Pi took the first. It refused the second, which never fails the run: it waits for the next turn.
  steered.child.say({ type: 'response', command: 'steer', id: 'agent-hub-steer-1', success: true, data: { disposition: 'queued' } });
  steered.child.say({ type: 'response', command: 'steer', id: 'agent-hub-steer-2', success: false, error: 'Not Streaming' });
  // Pi takes a queued steer as a user message before its next model call: that echo says it was delivered.
  steered.child.say({ type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: 'check the docs' }] } });
  // The run settles: what waits goes out as the next prompt of this process.
  steered.child.say({ type: 'agent_settled', aborted: false });
  await untilWritten(steered.child, (frame) => frame.type === 'prompt' && frame.message === 'second');
  // The steered turn runs in the same process; its settle ends the run.
  steered.child.say({ type: 'agent_settled', aborted: false });
  const { events, outcome } = await run;
  assert.deepEqual(outcomeOf(outcome.result), { ok: true, error: null, cancelled: false });
  assert.deepEqual(steerStatuses(events), [
    ['s1', 'pending', 'live'], ['s2', 'pending', 'next-turn'],
    ['s1', 'delivered', 'live'], ['s2', 'delivered', 'next-turn'],
  ]);
  assert.deepEqual(events.filter(({ type }) => type === 'steer').map(({ boundary }) => boundary === true), [false, false, true, true]);
  // Nothing is taken once the run is over.
  assert.deepEqual(steered.driver.steer({ id: 'late', text: 'too late' }), { ok: false, error: 'The turn is over; the message stays queued.' });
});

test('a native command is steered on Pi, and stays queued for its own prompt on omp', async () => {
  // Pi's `steer` expands prompt/skill templates itself, and refuses extension
  // commands (the fallback below then holds them). omp's `steer` bypasses its
  // builtin and custom-command dispatch, so a leading `/` would become text;
  // refused, it stays queued and the engine runs it as its own prompt.
  const pi = start({}, OPEN);
  const piRun = collect(pi.driver);
  await untilWritten(pi.child, (frame) => frame.type === 'prompt');
  assert.deepEqual(pi.driver.steer({ id: 'cmd', text: '/local-brief ARG\nline' }), { ok: true, mode: 'live' });
  assert.deepEqual(steerCommandsOf(pi.child), [['agent-hub-steer-1', '/local-brief ARG\nline']], 'Pi receives the command unchanged');
  pi.driver.cancel();
  pi.child.say({ type: 'agent_settled', aborted: true });
  assert.equal((await piRun).outcome.result.cancelled, true);

  const omp = start({ harness: 'omp' }, OPEN);
  const ompRun = collect(omp.driver);
  await untilWritten(omp.child, (frame) => frame.type === 'prompt');
  assert.deepEqual(omp.driver.steer({ id: 'cmd', text: '/local-brief ARG\nline' }), {
    ok: false, error: 'Native commands run as their own turn; the message stays queued.',
  });
  assert.deepEqual(steerCommandsOf(omp.child), [], 'the command was not sent into the running turn');
  assert.deepEqual(omp.driver.steer({ id: 's1', text: 'ordinary' }), { ok: true, mode: 'live' });
  assert.deepEqual(steerCommandsOf(omp.child), [['agent-hub-steer-1', 'ordinary']], 'ordinary steering is unaffected');
  omp.child.say({ type: 'prompt_result', id: 'agent-hub-prompt', status: 'aborted', sessionSettled: true });
  assert.equal((await ompRun).outcome.result.cancelled, true);
});

test('a steer that arrives while the run settles waits for the steered turn, and both go out together', async () => {
  // `steering.rs::steer_turn_end` (steering.rs:616) with `steer_answered` (steering.rs:607): the turn settled while
  // Pi had not answered a steer; the run stays open for that answer, and what came meanwhile waits with it.
  const steered = start({}, OPEN);
  const run = collect(steered.driver);
  await untilWritten(steered.child, (frame) => frame.type === 'prompt');
  steered.driver.steer({ id: 'a', text: 'first' });
  steered.child.say({ type: 'agent_settled', aborted: false });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(promptsOf(steered.child).length, 1, 'the run waits for the steer Pi has not answered');
  assert.deepEqual(steered.driver.steer({ id: 'late', text: 'after settling' }), { ok: true, mode: 'next-turn' }, 'the run has settled: it waits for the next turn');
  assert.equal(steerCommandsOf(steered.child).length, 1, 'nothing more is sent into a settled run');
  // Pi answers the open steer: the run continues with the steered turn. Pi takes a queued steer before its next
  // model call, so the one it did not echo waits with the rest (`next_steered_turn`).
  steered.child.say({ type: 'response', command: 'steer', id: 'agent-hub-steer-1', success: true, data: { disposition: 'queued' } });
  await untilWritten(steered.child, (frame) => frame.type === 'prompt' && frame.message === 'after settling\n\nfirst');
  steered.child.say({ type: 'agent_settled', aborted: false });
  const { events, outcome } = await run;
  assert.deepEqual(outcomeOf(outcome.result), { ok: true, error: null, cancelled: false });
  assert.deepEqual(steerStatuses(events), [
    ['late', 'pending', 'next-turn'], ['a', 'pending', 'live'],
    ['late', 'delivered', 'next-turn'], ['a', 'delivered', 'next-turn'],
  ]);
});

test('steers are validated, and a run that is aborted reports what it did not deliver', async () => {
  // steering.rs `acp_harnesses_steer_and_empty_messages_are_refused` (steering.rs:865) and `steers_ended` (steering.rs:662).
  const agent = start({}, OPEN);
  const run = collect(agent.driver);
  await untilWritten(agent.child, (frame) => frame.type === 'prompt');
  const write = /Write a steering message under 16 MiB\./;
  assert.match(agent.driver.steer({ id: 'a', text: '   ' }).error, write);
  assert.match(agent.driver.steer({ id: 'a', text: 'x'.repeat(16 * 1024 * 1024 + 1) }).error, write);
  assert.match(agent.driver.steer({ id: 'a' }).error, write, 'no text at all');
  for (let n = 0; n < 16; n += 1) assert.equal(agent.driver.steer({ id: String(n), text: `steer ${n}` }).ok, true);
  assert.match(agent.driver.steer({ id: 'over', text: 'one more' }).error, /Too many steering messages are waiting; the message stays queued\./);
  // Pi queues every one; then the run is aborted: each is reported failed, once, and nothing that was refused reports.
  for (let n = 1; n <= 16; n += 1) agent.child.say({ type: 'response', command: 'steer', id: `agent-hub-steer-${n}`, success: true, data: { disposition: 'queued' } });
  agent.child.say({ type: 'agent_settled', aborted: true });
  const { events, outcome } = await run;
  assert.equal(outcome.result.cancelled, true);
  const ids = new Array(16).fill(0).map((_, n) => String(n));
  assert.deepEqual(steerStatuses(events), [...ids.map((id) => [id, 'pending', 'live']), ...ids.map((id) => [id, 'failed', 'live'])]);
});
