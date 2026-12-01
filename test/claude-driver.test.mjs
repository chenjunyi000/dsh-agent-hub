/**
 * `src/claude-driver.js`: Claude Code through stream input, with the reference's
 * steering half. The protocol tests are the reference's own
 * (`providers/steering.rs` and `providers/claude_stream_tests.rs`), on the
 * frames it recorded from Claude Code 2.1.308 and 2.1.317. The driver tests
 * run the real runner over a fake process; no real CLI is ever started.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { BY_ID } from '../src/catalog.js';
import { parseOutput, parseUsage } from '../src/adapters.js';
import { createRunner } from '../src/runner.js';
import {
  CHILD_SHELL_HOLD_MS,
  CLAUDE_INPUT_GRACE_MS,
  CLAUDE_TURN_GRACE_MS,
  STREAM_INPUT_ARGS,
  childTranscript,
  createClaudeProtocol,
  startClaudeTurn,
} from '../src/claude-driver.js';
import { waitFor } from './helpers.mjs';
import { withDrivers } from '../src/runner-drivers.js';

/* --------------------------------------------------------- recorded frames */

test('Claude reports typed limits and warnings for its account', () => {
  const protocol = createClaudeProtocol();
  const rate = (status, resetsAt) => protocol.receive({
    type: 'rate_limit_event', rate_limit_info: { status, resetsAt, rateLimitType: 'five_hour' },
  }).events;
  assert.deepEqual(rate('rejected', 200), [{ type: 'account-limit', window: 'five_hour', resetsAt: 200_000 }]);
  assert.deepEqual(rate('allowed_warning', 400), [{ type: 'account-usage', window: 'five_hour', resetsAt: 400_000, percent: 90 }]);
  assert.deepEqual(rate('allowed', null), [{ type: 'account-usage', window: 'five_hour', resetsAt: null, percent: 0 }]);
});

const SESSION = 'e7b99c90-d1ab-4918-bb0f-cca55c156547';
const AGENT_TOOL = 'toolu_01QcnBrfVFeGUfP9zZ57gih3';
const AGENT_TASK = 'a7454d677a51b568a';
const RUN_A = '0mw0njaoj-4b07677a';
const CHILD_SHELL = 'bg7wkbbff';
const FIRST_RUN = '0mw0lwebe-a48ca1f2';
const WOKEN_RUN = '0mw0s43lb-47f282b4';
const SHORT_WAIT = 10_000;
const SHELL_HOLD = 5 * 60_000;
const QUARTER_HOUR = 15 * 60_000;
const INIT = { type: 'control_response', response: { subtype: 'success', request_id: 'agent-hub-init', response: {} } };

test('Claude revalidates a slash command before writing images and text', () => {
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'cG5n' } };
  const prompt = '/local-brief ARG';
  const start = metadata => createClaudeProtocol({ prompt, images: [image], slashName: 'local-brief' }).receive({
    ...INIT, response: { ...INIT.response, response: metadata },
  });
  const denied = start({ commands: [{ name: 'local-brief' }], terminal_slash_commands: ['local-brief'] });
  assert.equal(denied.write.length, 0);
  assert.match(denied.failure, /local-brief/);
  assert.equal(start({ commands: [] }).write.length, 0);
  assert.deepEqual(start({ commands: [{ name: 'local-brief' }] }).write[0].message.content,
    [image, { type: 'text', text: prompt }]);
  assert.deepEqual(start({}).write[0].message.content, [image, { type: 'text', text: prompt }]);
});

test('Claude waits for the selected native MCP prompt and writes it once', () => {
  const slashName = 'mcp__example_server__brief.item';
  const prompt = '/' + slashName + ' retain  spaces';
  const protocol = createClaudeProtocol({ prompt, slashName, mcpPrompt: true });
  assert.deepEqual(protocol.receive(INIT).write, []);
  assert.equal(protocol.waitingForMcpPrompt, true);
  const update = name => ({ type: 'system', subtype: 'commands_changed', commands: [{ name }] });
  assert.deepEqual(protocol.receive(update('elsewhere:brief.item (MCP)')).write, []);
  const ready = update('example.server:brief.item (MCP)');
  assert.equal(protocol.receive(ready).write[0].message.content, prompt);
  assert.equal(protocol.waitingForMcpPrompt, false);
  assert.deepEqual(protocol.receive(ready).write, []);
  assert.deepEqual(protocol.receive(INIT).write, []);
});

const tasks = (list) => ({ type: 'system', subtype: 'background_tasks_changed', tasks: list, session_id: SESSION });
const agentListed = () => tasks([{ task_id: AGENT_TASK, run_id: FIRST_RUN, task_type: 'local_agent', subagent_type: 'general-purpose', description: 'bg' }]);
const reply = (id, body) => ({ type: 'assistant', message: { id, role: 'assistant', content: [{ type: 'text', text: body }] }, session_id: SESSION, parent_tool_use_id: null });
const result = (body) => ({ type: 'result', subtype: 'success', is_error: false, result: body, stop_reason: 'end_turn', session_id: SESSION });
const init = () => ({ type: 'system', subtype: 'init', cwd: '/private/tmp/pc-capture', session_id: SESSION });
const echo = (content) => ({ type: 'user', isReplay: true, session_id: SESSION, parent_tool_use_id: null, message: { role: 'user', content } });
const launch = () => [
  { type: 'assistant', message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: AGENT_TOOL, name: 'Agent', input: { description: 'bg', prompt: 'Run sleep 20, reply BAR', run_in_background: true } }] }, session_id: SESSION, parent_tool_use_id: null },
  agentListed(),
  { type: 'system', subtype: 'task_started', task_id: AGENT_TASK, tool_use_id: AGENT_TOOL, description: 'bg', subagent_type: 'general-purpose', is_backgrounded: true, spawn_depth: 1, task_type: 'local_agent', session_id: SESSION },
  { type: 'user', message: { role: 'user', content: [{ tool_use_id: AGENT_TOOL, type: 'tool_result', content: [{ type: 'text', text: 'Async agent launched successfully.' }] }] }, session_id: SESSION, parent_tool_use_id: null },
];
const agentSettled = () => [
  { type: 'system', subtype: 'task_updated', task_id: AGENT_TASK, patch: { status: 'completed', end_time: 1793705464063 }, session_id: SESSION },
  { type: 'system', subtype: 'task_notification', task_id: AGENT_TASK, tool_use_id: AGENT_TOOL, status: 'completed', summary: 'BAR', session_id: SESSION },
  tasks([]),
];
const listed = (agents) => tasks(agents.map(([name, run]) => ({ task_id: `task-${name}`, run_id: run, task_type: 'local_agent', subagent_type: 'general-purpose', description: name })));
const handBackResult = (run) => ({ type: 'result', subtype: 'success', is_error: false, result: 'GOT', stop_reason: 'end_turn', session_id: SESSION, origin: { kind: 'task-notification', producer: 'session-task', runId: run } });
const agentEnded = (task, run) => ({ type: 'system', subtype: 'task_notification', task_id: task, run_id: run, tool_use_id: `tool-${task}`, status: 'completed', summary: 'BAR' });
const leftoverNotification = () => ({ type: 'system', subtype: 'task_notification', task_id: 'bkxtb3hvz', tool_use_id: 'toolu_01FpT5a29fd39K8hE4FcG5Yy', status: 'stopped', output_file: '', summary: "Background shell command didn't finish before the session ended", session_id: SESSION });
const leftoverResult = () => ({ type: 'result', subtype: 'success', is_error: false, duration_api_ms: 0, num_turns: 0, result: '', stop_reason: null, session_id: SESSION, total_cost_usd: 0, modelUsage: {}, origin: { kind: 'task-notification' } });
const notified = (run, body) => ({ type: 'result', subtype: 'success', is_error: false, result: body, num_turns: 1, origin: { kind: 'task-notification', producer: 'session-task', runId: run }, session_id: SESSION });
const emptyNotification = (run) => ({ type: 'result', subtype: 'success', is_error: false, result: '', num_turns: 0, duration_ms: 33, origin: { kind: 'task-notification', producer: 'session-task', runId: run }, session_id: SESSION });

const steerStatuses = (source) => (Array.isArray(source) ? source : [source]).flatMap((step) => step.events).filter((event) => event.type === 'steer').map((event) => [event.status, event.mode]);
const notes = (source) => (Array.isArray(source) ? source : [source]).flatMap((step) => step.events).filter((event) => event.type === 'note').map((event) => event.text);
const statuses = (source) => (Array.isArray(source) ? source : [source]).flatMap((step) => step.events).filter((event) => event.type === 'status').map((event) => event.text);
const running = (protocol, frames) => frames.map((frame) => protocol.receive(frame));
/** A run past its prompt's echo, with a clock the test moves (`open()` of the reference). */
const open = ({ now } = {}) => createClaudeProtocol({ prompt: '', opened: true, ...(now ? { now } : {}) });
/** A clock the test moves: `at()` is its reading. */
const clock = () => {
  let current = 0;
  return { now: () => current, advance: (ms) => { current += ms; return current; } };
};
const waitLeft = (protocol, time) => protocol.claudeGrace() - time.now();

/* ------------------------------------------------------- the steering half */

test('a steer goes on the stream input while the turn runs, and the run waits for a late steer turn', () => {
  // steering.rs `claude_steers_on_stream_input_and_waits_for_a_late_steer_turn` (steering.rs:704).
  const protocol = createClaudeProtocol({ prompted: true, resumeSessionId: 'session' });
  let step = protocol.steer('s1', 'also add tests');
  assert.deepEqual(step.write, [{ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'also add tests' }] }, parent_tool_use_id: null, session_id: 'session' }]);
  assert.deepEqual(steerStatuses(step), [['pending', 'live']]);
  // The opening prompt is echoed first; it is not a steering message.
  step = protocol.receive(echo('original'));
  assert.deepEqual(steerStatuses(step), []);
  // A result before the steer is echoed means Claude will answer it in another turn.
  step = protocol.receive({ type: 'result', subtype: 'success', is_error: false, result: 'first answer' });
  assert.equal(step.done, false, 'the run stays open for the steered turn');
  step = protocol.receive(echo([{ type: 'text', text: 'also add tests' }]));
  assert.deepEqual(steerStatuses(step), [['delivered', 'live']]);
  assert.equal(step.events.find(({ type }) => type === 'steer').boundary, true);
  assert.equal(protocol.receive({ type: 'result', subtype: 'success', is_error: false, result: 'done' }).done, true);
});

test('a steer consumed mid-turn finishes with one result', () => {
  // steering.rs `claude_steer_consumed_mid_turn_finishes_with_one_result` (steering.rs:727).
  const protocol = createClaudeProtocol({ prompted: true });
  protocol.steer('s1', 'steer');
  for (const body of ['prompt', 'steer']) protocol.receive(echo([{ type: 'text', text: body }]));
  assert.equal(protocol.receive({ type: 'result', subtype: 'success', is_error: false, result: 'ok' }).done, true);
});

test('a reworded steer is paired by its echo once the prompt was answered without one', () => {
  // steering.rs `claude_pairs_a_reworded_steer_after_a_prompt_with_no_echo` (steering.rs:740).
  const protocol = createClaudeProtocol({ prompted: true });
  protocol.steer('s1', 'add tests');
  const early = protocol.receive({ type: 'result', subtype: 'success', is_error: false, result: 'cost', num_turns: 0 });
  assert.equal(early.done, false, 'the steer is owed its turn');
  assert.deepEqual(steerStatuses(protocol.receive(echo([{ type: 'text', text: 'please add tests' }]))), [['delivered', 'live']]);
  assert.equal(protocol.receive({ type: 'result', subtype: 'success', is_error: false, result: 'ok', num_turns: 1 }).done, true);
});

test('a steer is held until the opening prompt is written, and a failed run reports what was not delivered', () => {
  // steering.rs `claude_holds_a_steer_until_the_opening_prompt_is_written` (steering.rs:751) and
  // `a_failed_or_stopped_run_reports_undelivered_steers` (steering.rs:768).
  const protocol = createClaudeProtocol({ prompt: 'Explain this project' });
  let step = protocol.steer('early', 'early');
  assert.deepEqual(step.write, [], 'nothing may overtake the opening prompt');
  assert.deepEqual(steerStatuses(step), [['pending', 'next-turn']]);
  step = protocol.receive(INIT);
  assert.deepEqual(step.write.map((frame) => [frame.type, frame.message.content, frame.parent_tool_use_id, frame.session_id]),
    // The held steer rides behind it; `claude_input` names the session only once one is known.
    [['user', 'Explain this project', null, ''], ['user', [{ type: 'text', text: 'early' }], null, undefined]]);
  protocol.receive(echo('Explain this project'));
  assert.equal(protocol.receive({ type: 'result', subtype: 'success', is_error: false, result: 'a' }).done, false);
  assert.deepEqual(steerStatuses(protocol.receive(echo([{ type: 'text', text: 'early' }]))), [['delivered', 'next-turn']]);
  assert.equal(protocol.receive({ type: 'result', subtype: 'success', is_error: false, result: 'b' }).done, true);

  const failed = createClaudeProtocol({ opened: true });
  failed.steer('s1', 'never echoed');
  assert.equal(failed.receive({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'boom' }).failure, 'boom');
  const ended = failed.steersEnded(false);
  assert.deepEqual(ended.events, [{ type: 'steer', id: 's1', text: 'never echoed', status: 'failed', mode: 'live' }]);
  assert.deepEqual(failed.steersEnded(false).events, [], 'reported once');
});

test('a steer written as the turn ends runs as a second turn of the same run', () => {
  // claude_stream_tests.rs `steer_written_as_the_turn_ends_runs_as_a_second_turn_of_the_same_run` (:164),
  // recorded from Claude Code 2.1.308.
  const protocol = createClaudeProtocol({ prompted: true });
  const accepted = protocol.steer('s1', 'Also append the word STEERED to your final reply.');
  const frames = [
    echo('Reply with just the word DONE.'),
    { type: 'assistant', session_id: 's', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'DONE' }] } },
    { type: 'result', subtype: 'success', is_error: false, result: 'DONE', session_id: 's' },
    { type: 'system', subtype: 'init', session_id: 's' },
    echo([{ type: 'text', text: 'Also append the word STEERED to your final reply.' }]),
    { type: 'assistant', session_id: 's', message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'DONE STEERED' }] } },
    { type: 'result', subtype: 'success', is_error: false, result: 'DONE STEERED', session_id: 's' },
  ];
  const steps = running(protocol, frames);
  assert.deepEqual(steps.map((step) => step.done), [false, false, false, false, false, false, true], "only the steered turn's result ends the run");
  assert.deepEqual(steerStatuses([accepted, ...steps]), [['pending', 'live'], ['delivered', 'live']]);
});

/* --------------------------------------------------- the run's bookkeeping */

test("the run stays open for a background agent and ends with its hand-back turn", () => {
  // claude_stream_tests.rs `the_run_stays_open_for_a_background_agent_and_ends_with_its_hand_back_turn` (:262).
  const protocol = open();
  running(protocol, launch());
  const first = running(protocol, [reply('m2', 'LAUNCHED'), result('LAUNCHED')]);
  assert.equal(first[1].done, false, 'the first result keeps the run open while the agent runs');
  assert.equal(protocol.claudeGrace(), null, 'a running agent holds the run for as long as it runs');
  assert.equal(protocol.agentsCount, 1);
  running(protocol, agentSettled());
  assert.equal(protocol.settledCount, 1, 'the agent waits for its hand-back');
  assert.notEqual(protocol.claudeGrace(), null);
  running(protocol, [init(), reply('m3', 'GOT')]);
  assert.equal(protocol.claudeGrace(), null, 'the new turn took the hand-back');
  assert.equal(protocol.receive(result('GOT')).done, true, "the hand-back turn's result ends the run");
});

test('a background command of the parent never holds the run, and only agents and workflows do', () => {
  // claude_stream_tests.rs `a_background_command_never_holds_the_run` (:284) and `only_agents_and_workflows_hold_the_run` (:752).
  const protocol = open();
  protocol.receive(tasks([{ task_id: 'bhe85a3pb', run_id: '0mw0m233i-f04a52ed', task_type: 'local_bash', description: 'Sleep 30 seconds in background' }]));
  protocol.receive({ type: 'system', subtype: 'task_started', task_id: 'bhe85a3pb', tool_use_id: 'toolu_01Pe1EfccUVRhY2MsAT9sE5j', description: 'Sleep 30 seconds in background', is_backgrounded: true, task_type: 'local_bash' });
  assert.equal(protocol.receive(result('LAUNCHED')).done, true);
  for (const taskType of ['local_agent', 'remote_agent', 'local_workflow', 'local_bash', 'monitor', 'monitor_mcp', 'monitor_ws', 'in_process_teammate', 'dream', 'post_turn_memory', 'mcp_task', 'something_new', '']) {
    const other = open();
    other.receive(tasks([{ task_id: 't', run_id: 'r', task_type: taskType, description: 'x' }]));
    assert.equal(other.agentsCount, ['local_agent', 'remote_agent', 'local_workflow'].includes(taskType) ? 1 : 0, taskType);
  }
});

test('an agent settling mid-turn waits for the following turn, and one handed back inside the turn finishes with it', () => {
  // claude_stream_tests.rs (:295) and (:309).
  const protocol = open();
  running(protocol, launch());
  running(protocol, agentSettled());
  protocol.receive(reply('m2', 'Step 1 ran'));
  assert.equal(protocol.receive(result('Step 1 ran')).done, false, 'the hand-back turn is still to come');
  assert.notEqual(protocol.claudeGrace(), null, 'but it may not come, so the wait is bounded');
  running(protocol, [init(), reply('m3', 'GOT')]);
  assert.equal(protocol.receive(result('GOT')).done, true);

  const inside = open();
  inside.receive(echo('prompt'));
  running(inside, launch());
  running(inside, agentSettled());
  inside.steer('s1', 'steer');
  const taken = inside.receive({ ...echo(`<task-notification>\n<task-id>${AGENT_TASK}</task-id>\n<tool-use-id>${AGENT_TOOL}</tool-use-id>\n<status>completed</status>\n<summary>Agent "bg" finished</summary>\n<result>BAR</result>\n</task-notification>`), origin: { kind: 'task-notification', producer: 'session-task' } });
  assert.deepEqual(steerStatuses(taken), [], "a hand-back is not the steer's echo");
  assert.equal(inside.settledCount, 0, 'the notification was taken inside the turn');
  inside.receive(echo([{ type: 'text', text: 'steer' }]));
  assert.equal(inside.receive(result('The background agent finished')).done, true);
});

test('a following turn that never comes ends the run cleanly after the grace, and so does a process that dies with agents running', () => {
  // claude_stream_tests.rs (:323) and (:336).
  const protocol = open();
  running(protocol, launch());
  protocol.receive(result('LAUNCHED'));
  running(protocol, agentSettled());
  assert.equal(protocol.claudeIdle, true);
  assert.notEqual(protocol.claudeGrace(), null);
  const end = protocol.claudeEndIdle();
  assert.equal(end.done, true);
  assert.equal(end.failure, null);
  assert.ok(notes(end).some((note) => note.includes('The report from "bg" did not reach the agent')), 'the loss is said, not silent');
  assert.equal(protocol.claudeGrace(), null);

  const died = open();
  running(died, launch());
  died.receive(result('LAUNCHED'));
  assert.equal(died.claudeIdle, true, 'the run loop treats this EOF as a clean end');
  assert.ok(notes(died.claudeEndIdle()).some((note) => note.includes('"bg"')));
});

test("an agent's end without the list still lets the run finish", () => {
  // claude_stream_tests.rs `an_agents_end_without_the_list_still_lets_the_run_finish` (:644).
  const protocol = open();
  protocol.receive(listed([['a', RUN_A]]));
  assert.equal(protocol.receive(result('LAUNCHED')).done, false);
  assert.equal(protocol.claudeGrace(), null, 'it runs');
  protocol.receive(agentEnded('task-a', RUN_A));
  assert.notEqual(protocol.claudeGrace(), null, 'it settled though no list came');
  protocol.receive(init());
  assert.equal(protocol.receive(handBackResult(RUN_A)).done, true);
});

test('only input gets the long wait; a settled agent keeps ten seconds', () => {
  // claude_stream_tests.rs `only_input_gets_the_long_wait_and_a_settled_agent_keeps_ten_seconds` (:600)
  // and `a_late_unechoed_steer_waits_as_long_as_a_prompt` (:616).
  const time = clock();
  const protocol = open({ now: time.now });
  protocol.receive(listed([['a', RUN_A]]));
  protocol.receive(listed([]));
  assert.equal(protocol.receive(result('first')).done, false);
  assert.ok(waitLeft(protocol, time) <= SHORT_WAIT, 'a settled agent: the short wait');
  protocol.steer('s1', 'late');
  assert.ok(waitLeft(protocol, time) > QUARTER_HOUR - 5000, 'a hook may delay the steer turn');
  running(protocol, [init(), echo([{ type: 'text', text: 'late' }]), reply('m1', 'ok')]);
  assert.equal(protocol.receive(result('ok')).done, false, "the agent's report is still owed");
  assert.ok(waitLeft(protocol, time) <= SHORT_WAIT, 'the steer was taken, so the short wait is back');

  const late = open({ now: time.now });
  late.steer('s1', 'steer');
  assert.equal(late.receive(result('first')).done, false);
  assert.ok(waitLeft(late, time) > QUARTER_HOUR - 5000, 'a late unechoed steer waits as long as a prompt');
  // …until the wait runs out: the steer is reported failed, once, and never delivered.
  time.advance(CLAUDE_INPUT_GRACE_MS + 1);
  const over = late.claudeWaitOver();
  assert.equal(over.done, true);
  assert.deepEqual(steerStatuses(over), [['failed', 'live']]);
  assert.deepEqual(late.steersEnded(true).events, [], 'a clean end must not call it delivered');
});

test('a steer during the wait for an agent is not timed until the agent ends', () => {
  // claude_stream_tests.rs `a_steer_never_echoed_is_bounded_and_reported_failed_once` (:764) and (:780).
  const protocol = open();
  protocol.steer('s1', 'urgent');
  assert.equal(protocol.claudeIdle, false);
  assert.equal(protocol.receive(result('done')).done, false);
  assert.notEqual(protocol.claudeGrace(), null, 'bounded');
  const end = protocol.claudeEndIdle();
  assert.equal(end.done, true);
  assert.deepEqual(steerStatuses(end), [['failed', 'live']]);

  const waiting = open();
  running(waiting, launch());
  waiting.receive(result('LAUNCHED'));
  waiting.steer('s1', 'look at the tests too');
  assert.equal(waiting.claudeGrace(), null);
  running(waiting, [init(), echo([{ type: 'text', text: 'look at the tests too' }]), reply('m9', 'ok')]);
  assert.equal(waiting.receive(result('ok')).done, false, 'the agent still runs');
  assert.equal(waiting.claudeGrace(), null);
});

test('a leftover notification does not end the run before the prompt is answered', () => {
  // claude_stream_tests.rs `a_leftover_notification_result_does_not_end_the_run_before_the_prompt_is_answered` (:436),
  // `a_prompt_never_taken_after_a_leftover_fails_rather_than_finishing_with_no_reply` (:539),
  // `a_slow_prompt_hook_after_a_leftover_is_waited_out_and_answered` (:566) and `a_local_slash_command_without_an_echo_still_ends_the_run_at_once` (:549).
  const time = clock();
  const resumed = () => {
    const protocol = createClaudeProtocol({ prompt: 'Explain this project', now: time.now });
    protocol.receive(leftoverNotification());
    const started = protocol.receive(INIT);
    assert.ok(started.write.some((frame) => frame.type === 'user'), 'the prompt is written');
    return protocol;
  };
  const protocol = resumed();
  protocol.receive(init());
  assert.equal(protocol.receive(leftoverResult()).done, false, 'the prompt has not been taken');
  assert.notEqual(protocol.claudeGrace(), null, 'the wait is bounded');
  assert.ok(waitLeft(protocol, time) > QUARTER_HOUR - 5000, 'the wait for the prompt outlasts any hook');
  // A UserPromptSubmit hook counts as the owed turn starting, and the wait restarts from there.
  protocol.receive({ type: 'system', subtype: 'hook_started', hook_event: 'UserPromptSubmit', session_id: SESSION });
  assert.ok(waitLeft(protocol, time) > QUARTER_HOUR - 5000, 'still the long wait while the hook runs');
  protocol.receive({ type: 'system', subtype: 'hook_response', hook_event: 'UserPromptSubmit', session_id: SESSION });
  protocol.receive(init());
  assert.equal(protocol.claudeGrace(), null, "the prompt's turn began");
  protocol.receive(echo('Explain this project'));
  assert.equal(protocol.receive({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, result: 'ANSWERED', stop_reason: 'end_turn', session_id: SESSION }).done, true);

  // The prompt never taken: the run fails rather than finishing with no reply.
  const lost = resumed();
  lost.receive(leftoverResult());
  const end = lost.claudeEndIdle();
  assert.equal(end.done, true);
  assert.match(end.failure, /never took this message/);

  // A local slash command neither echoes nor names an origin: its result ends the run at once.
  const slash = createClaudeProtocol({ prompt: '/compact' });
  slash.receive(INIT);
  slash.receive(init());
  slash.receive(reply('m1', 'Not enough messages to compact.'));
  assert.equal(slash.receive({ type: 'result', subtype: 'success', is_error: false, duration_api_ms: 0, num_turns: 0, result: 'Not enough messages to compact.', stop_reason: null, session_id: SESSION }).done, true);
});

test('an empty notification keeps the run open for the real hand-back, and ends cleanly when nothing follows', () => {
  // claude_stream_tests.rs `an_empty_batched_notification_keeps_the_run_open_for_the_real_hand_back` (:474),
  // `an_empty_notification_with_no_turn_after_it_ends_cleanly_at_the_grace` (:499) and `a_notification_message_settles_every_task_it_names` (:527).
  const time = clock();
  const BATCH_AGENT_RUN = '0mw0xkeh3-e71bf11c';
  const BATCH_SHELL_RUN = '0mw0xkf4i-28e2adea';
  const agent = { task_id: 'aee8efb075ceb8904', run_id: BATCH_AGENT_RUN, task_type: 'local_agent', subagent_type: 'general-purpose', description: 'a' };
  const shell = { task_id: 'bh6crv2jo', run_id: BATCH_SHELL_RUN, task_type: 'local_bash', description: 'Sleep 11 seconds then echo S' };
  const protocol = createClaudeProtocol({ opened: true, now: time.now });
  running(protocol, [init(), tasks([agent]), tasks([agent, shell]),
    { type: 'system', subtype: 'task_notification', task_id: 'aee8efb075ceb8904', run_id: BATCH_AGENT_RUN, status: 'completed', session_id: SESSION }, tasks([shell])]);
  protocol.receive(reply('m1', '1\n2\n3'));
  assert.equal(protocol.receive({ type: 'result', subtype: 'success', is_error: false, result: '1\n2\n3', num_turns: 3, session_id: SESSION }).done, false);
  protocol.receive(init());
  const empty = protocol.receive(emptyNotification(BATCH_AGENT_RUN));
  assert.equal(empty.done, false, 'the turn that answers both is on its way');
  assert.equal(protocol.settledCount, 0, 'the agent was named, so nothing is lost if none comes');
  assert.ok(waitLeft(protocol, time) <= SHORT_WAIT, 'the ordinary turn grace');
  running(protocol, [init(), reply('m2', 'GOT')]);
  assert.equal(protocol.claudeGrace(), null, 'the turn began');
  const last = protocol.receive(notified(BATCH_SHELL_RUN, 'GOT'));
  assert.equal(last.done, true, 'the real hand-back ends the run');
  assert.equal(notes([empty, last]).some((note) => note.includes('did not reach')), false);

  // With no turn after it, the empty result costs the grace at most: the run ends cleanly.
  const quiet = createClaudeProtocol({ opened: true, now: time.now });
  running(quiet, [init(), tasks([agent]), tasks([]), reply('m1', 'Started.')]);
  assert.equal(quiet.receive(result('Started.')).done, false);
  quiet.receive(init());
  assert.equal(quiet.receive(emptyNotification(BATCH_AGENT_RUN)).done, false);
  assert.ok(waitLeft(quiet, time) <= SHORT_WAIT);
  const over = quiet.claudeWaitOver();
  assert.deepEqual([over.done, over.failure, over.write], [true, null, []]);
  assert.equal(notes(over).some((note) => note.includes('did not reach')), false);

  // One replayed message can carry several notifications, each naming its task.
  const several = open();
  running(several, [init(), tasks(['a', 'b'].map((id) => ({ task_id: id, run_id: `run-${id}`, task_type: 'local_agent', description: id }))), tasks([])]);
  assert.equal(several.settledCount, 2);
  several.receive(echo([{ type: 'text', text: '<task-notification><task-id>a</task-id><summary>A</summary></task-notification>\n<task-notification><task-id>b</task-id><summary>B</summary></task-notification>' }]));
  assert.equal(several.settledCount, 0);
  assert.equal(several.receive(result('Both in.')).done, true);
});

test("a subagent's background command holds the run for its real report", () => {
  // claude_stream_tests.rs `a_subagents_background_command_holds_the_run_for_its_real_report` (:1069).
  const time = clock();
  const protocol = open({ now: time.now });
  running(protocol, launch());
  running(protocol, [reply('m2', 'LAUNCHED')]);
  assert.equal(protocol.receive(result('LAUNCHED')).done, false);
  const shell = { task_id: CHILD_SHELL, run_id: '0mw0s3ka5-89099bf7', task_type: 'local_bash', description: 'Sleep for 25 seconds in background', parent_task_id: AGENT_TASK };
  const steps = running(protocol, [
    tasks([{ task_id: AGENT_TASK, run_id: FIRST_RUN, task_type: 'local_agent', description: 'bg' }, shell]),
    { type: 'system', subtype: 'task_started', task_id: CHILD_SHELL, run_id: '0mw0s3ka5-89099bf7', owned_by_subagent: true, description: 'Sleep for 25 seconds in background', is_backgrounded: true, parent_task_id: AGENT_TASK, task_type: 'local_bash', session_id: SESSION },
  ]);
  steps.push(...running(protocol, [
    { type: 'system', subtype: 'task_updated', task_id: AGENT_TASK, run_id: FIRST_RUN, patch: { status: 'completed' }, session_id: SESSION },
    { type: 'system', subtype: 'task_notification', task_id: AGENT_TASK, tool_use_id: AGENT_TOOL, status: 'completed', run_id: FIRST_RUN, session_id: SESSION },
    tasks([shell]),
  ]));
  steps.push(...running(protocol, [init(), reply('m3', 'Not finished yet.')]));
  const handed = protocol.receive(notified(FIRST_RUN, 'Not finished yet.'));
  assert.equal(handed.done, false, "the child's command is still running, and its real report comes after");
  assert.equal(protocol.settledCount, 0, 'the command is not an agent that owes a report');
  assert.ok(waitLeft(protocol, time) > SHORT_WAIT && waitLeft(protocol, time) <= SHELL_HOLD, "bounded: a child's dev server may never exit");
  const status = statuses(handed)[0];
  assert.ok(status.includes('Sleep for 25 seconds in background') && status.includes('up to 5 minutes'), status);

  running(protocol, [
    { type: 'system', subtype: 'task_updated', task_id: CHILD_SHELL, run_id: '0mw0s3ka5-89099bf7', patch: { status: 'completed' }, session_id: SESSION },
    { type: 'system', subtype: 'task_notification', task_id: CHILD_SHELL, tool_use_id: 'toolu_shell', status: 'completed', run_id: '0mw0s3ka5-89099bf7' },
    tasks([]),
  ]);
  assert.equal(protocol.claudeIdle, true);
  assert.equal(protocol.settledCount, 0);
  assert.ok(waitLeft(protocol, time) <= SHORT_WAIT, 'the child is relisted about 10 ms later, if at all');
  running(protocol, [
    tasks([{ task_id: AGENT_TASK, run_id: WOKEN_RUN, task_type: 'local_agent', description: 'bg' }]),
    { type: 'system', subtype: 'task_started', task_id: AGENT_TASK, run_id: WOKEN_RUN, tool_use_id: AGENT_TOOL, is_backgrounded: true, task_type: 'local_agent', description: 'bg', session_id: SESSION },
  ]);
  assert.equal(protocol.claudeGrace(), null, 'a running agent waits without a clock');
  running(protocol, agentSettled());
  running(protocol, [init(), reply('m4', 'GOT')]);
  const last = protocol.receive(notified(WOKEN_RUN, 'GOT'));
  assert.equal(last.done, true, 'the real report ends the run');
  assert.equal(notes([...steps, handed, last]).some((note) => note.includes('did not reach')), false);
});

test('a hold that runs out gives the main agent one turn, then ends', () => {
  // claude_stream_tests.rs `a_hold_that_runs_out_gives_the_main_agent_one_turn_then_ends` (:1229).
  const time = clock();
  const protocol = open({ now: time.now });
  running(protocol, launch());
  protocol.receive(result('LAUNCHED'));
  const shell = { task_id: CHILD_SHELL, run_id: '0mw0s3ka5-89099bf7', task_type: 'local_bash', description: 'Sleep for 25 seconds in background', parent_task_id: AGENT_TASK };
  running(protocol, [
    tasks([{ task_id: AGENT_TASK, run_id: FIRST_RUN, task_type: 'local_agent', description: 'bg' }, shell]),
    { type: 'system', subtype: 'task_started', task_id: CHILD_SHELL, run_id: '0mw0s3ka5-89099bf7', owned_by_subagent: true, description: 'Sleep for 25 seconds in background', is_backgrounded: true, parent_task_id: AGENT_TASK, task_type: 'local_bash', session_id: SESSION },
  ]);
  running(protocol, [
    { type: 'system', subtype: 'task_updated', task_id: AGENT_TASK, run_id: FIRST_RUN, patch: { status: 'completed' }, session_id: SESSION },
    { type: 'system', subtype: 'task_notification', task_id: AGENT_TASK, tool_use_id: AGENT_TOOL, status: 'completed', run_id: FIRST_RUN, session_id: SESSION },
    tasks([shell]),
  ]);
  running(protocol, [init(), reply('m3', 'Not finished yet.')]);
  protocol.receive(notified(FIRST_RUN, 'Not finished yet.'));
  // Five minutes with only the command holding the run: the main agent is told, once.
  time.advance(CHILD_SHELL_HOLD_MS + 1);
  const over = protocol.claudeWaitOver();
  assert.equal(over.write.length, 1, 'one plain turn');
  assert.equal(over.write[0].message.content[0].text,
    'Still running: subagent "bg"\'s command "Sleep for 25 seconds in background". The report that would follow it will not arrive, because this run is ending. Rerun the command in the foreground if you need its result, or say so in your report.');
  // The turn it starts ends the run, with the note about what was stopped.
  running(protocol, [init(), reply('m4', 'Understood.')]);
  const end = protocol.receive(result('Understood.'));
  assert.equal(end.done, true);
  assert.ok(notes(end).some((note) => note.startsWith('A background command a subagent started ("Sleep for 25 seconds in background") was still running')));
});

/* ------------------------------------------------------------- the driver */

/** A Claude over a fake stdio: every line the driver writes reaches `script` in a microtask. */
function fakeClaude(script = () => {}) {
  const children = [];
  const killed = [];
  const spawnImpl = (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.args = args;
    child.written = [];
    child.ended = false;
    child.stdin = {
      writable: true,
      write(line) {
        child.written.push(line);
        queueMicrotask(() => script(child, JSON.parse(line), child.written.length));
        return true;
      },
      end() {
        child.stdin.writable = false;
        child.ended = true;
      },
    };
    child.say = (frame) => child.stdout.emit('data', `${JSON.stringify(frame)}\n`);
    child.exit = (code = 0) => child.emit('close', code);
    children.push(child);
    return child;
  };
  const runner = createRunner({ spawnImpl, platform: 'linux', killTree: (child) => { killed.push(child); queueMicrotask(() => child.emit('close', null)); }, killGraceMs: 20 });
  return { runner, children, killed };
}

/** A Claude that answers the handshake and nothing else until the test says so. */
const HANDSHAKE = (child, frame) => {
  if (frame.type === 'control_request') child.say({ type: 'control_response', response: { subtype: 'success', request_id: 'agent-hub-init', response: {} } });
};
const claude = BY_ID.get('claude');
const TURN = { runner: null, entry: claude, id: 'turn-1', prompt: 'Reply with OK', hookEvents: false, extraArgs: ['--include-partial-messages'] };
const lines = (child) => child.written.map((line) => JSON.parse(line));

async function collect(driver) {
  const events = [];
  for (;;) {
    const next = await driver.events.next();
    if (next.done) return { events, end: next.value ?? {} };
    events.push(next.value);
  }
}
const text = (events) => events.filter((event) => event.type === 'text').map((event) => event.text).join('');

test('the handshake, then the prompt as a user message on stream input; a finished turn closes the input and the exit ends the run', async () => {
  const fake = fakeClaude(HANDSHAKE);
  const driver = startClaudeTurn({ ...TURN, runner: fake.runner });
  const run = collect(driver);
  await waitFor(() => fake.children[0]?.written.length >= 2, { label: 'the prompt' });
  const child = fake.children[0];
  // `providers.rs` `configure_command`: stream input, and the echoes steering reads.
  assert.deepEqual(child.args.slice(0, 4), ['-p', '--output-format', 'stream-json', '--verbose']);
  for (const flag of STREAM_INPUT_ARGS) assert.ok(child.args.includes(flag), flag);
  assert.ok(child.args.includes('--include-partial-messages'));
  assert.equal(child.args.includes('--include-hook-events'), false, 'not asked for: this CLI was said not to list it');
  assert.equal(child.args.includes('Reply with OK'), false, 'the prompt is not in argv');
  assert.deepEqual(lines(child)[0], { type: 'control_request', request_id: 'agent-hub-init', request: { subtype: 'initialize', hooks: null } });
  assert.deepEqual(lines(child)[1], { type: 'user', message: { role: 'user', content: 'Reply with OK' }, parent_tool_use_id: null, session_id: '' });
  child.say({ type: 'system', subtype: 'init', session_id: 'ses_1' });
  child.say({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } } });
  child.say({ type: 'result', subtype: 'success', is_error: false, result: 'OK', num_turns: 1, session_id: 'ses_1' });
  assert.equal(child.ended, true, 'the run ended with its result: the input is closed');
  child.exit(0);
  const { events, end } = await run;
  assert.equal(text(events), 'OK', 'streamed once; the result does not repeat it');
  assert.deepEqual([end.result.ok, end.result.sessionId, end.result.cancelled], [true, 'ses_1', false]);
  assert.deepEqual(driver.steer({ id: 'late', text: 'too late' }), { ok: false, error: 'The turn is over; the message stays queued.' });
});

test('control frames and result metadata never become the reply text', async () => {
  const fake = fakeClaude(HANDSHAKE);
  const driver = startClaudeTurn({ ...TURN, runner: fake.runner });
  const run = collect(driver);
  await waitFor(() => fake.children[0]?.written.length >= 2, { label: 'the prompt' });
  const child = fake.children[0];
  // The handshake's control response came first; these follow it. Protocol
  // frames advance the run, but only the assistant's own text is a reply.
  child.say({ type: 'control_response', response: { subtype: 'success', request_id: 'unasked', response: {} } });
  child.say(init());
  // A tool-only message is a card and usage, never a reply; only the text is.
  child.say({ type: 'assistant', message: { id: 'm0', role: 'assistant', usage: { input_tokens: 12, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, content: [{ type: 'tool_use', id: 'toolu_keep', name: 'Read', input: { file_path: 'a' } }] }, session_id: SESSION, parent_tool_use_id: null });
  child.say(reply('m1', 'ANSWER'));
  child.say(result('ANSWER'));
  child.exit(0);
  const { events, end } = await run;
  assert.equal(text(events), 'ANSWER');
  assert.equal(end.result.ok, true);
  assert.ok(events.some((event) => event.type === 'tool-start' && event.callId === 'toolu_keep'), 'the tool card survives');
  assert.ok(events.some((event) => event.type === 'usage' && event.usage?.outputTokens === 2), 'the usage survives');
  assert.doesNotMatch(driver.stdout(), /control_response|"subtype":"init"/,
    'the fallback output keeps reply lines, not control or system frames');
  assert.doesNotMatch(driver.stdout(), /toolu_keep/, 'a tool-only message has no reply text to keep');
  assert.equal(parseOutput('claude', driver.stdout()).trim(), 'ANSWER', "the engine's fallback reads the reply, not protocol JSON");
});

test('a result that carries usage is the turn\'s account, and its reply survives', async () => {
  const fake = fakeClaude(HANDSHAKE);
  const driver = startClaudeTurn({ ...TURN, runner: fake.runner });
  const run = collect(driver);
  await waitFor(() => fake.children[0]?.written.length >= 2, { label: 'the prompt' });
  const child = fake.children[0];
  child.say(init());
  // The per-message account the reader sums, then the result's cumulative one, which replaces it.
  child.say({ type: 'assistant', message: { id: 'm1', role: 'assistant', usage: { input_tokens: 120, output_tokens: 7, cache_read_input_tokens: 30, cache_creation_input_tokens: 10 }, content: [{ type: 'text', text: 'ANSWER' }] }, session_id: SESSION, parent_tool_use_id: null });
  child.say({ type: 'result', subtype: 'success', is_error: false, result: 'ANSWER', num_turns: 1, session_id: SESSION, total_cost_usd: 0.25,
    usage: { input_tokens: 200, output_tokens: 9, cache_read_input_tokens: 50, cache_creation_input_tokens: 20 } });
  child.exit(0);
  const { events, end } = await run;
  const account = { inputTokens: 200, outputTokens: 9, cacheReadTokens: 50, cacheWriteTokens: 20 };
  assert.deepEqual(events.filter((event) => event.type === 'usage').at(-1)?.usage, account, 'the result\'s account is what the turn used');
  assert.deepEqual(driver.state.usage, account);
  assert.deepEqual(parseUsage('claude', driver.stdout()), { ...account, totalTokens: 209, costUsd: 0.25 }, 'the fallback reads the real account');
  assert.deepEqual([end.result.ok, end.result.usage], [true, { ...account, totalTokens: 209, costUsd: 0.25 }]);
  assert.equal(end.result.usageNote, undefined, 'a real account needs no note');
  assert.equal(parseOutput('claude', driver.stdout()).trim(), 'ANSWER');
});

test('a turn that makes no model call reports no usage instead of an all-zero account', async () => {
  // `claude /context` on 2.1.325: the reply has the CLI's own numbers, while the
  // frames name every token bucket as zero and repeat the session's cost.
  const contextReply = '## Context Usage\n\n**Model:** claude-opus-5  \n**Tokens:** 17.9k / 1m (2%)';
  const zeroUsage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const fake = fakeClaude(HANDSHAKE);
  const driver = startClaudeTurn({ ...TURN, runner: fake.runner });
  const run = collect(driver);
  await waitFor(() => fake.children[0]?.written.length >= 2, { label: 'the prompt' });
  const child = fake.children[0];
  child.say(init());
  child.say({ type: 'assistant', message: { id: 'm1', role: 'assistant', usage: zeroUsage, content: [{ type: 'text', text: contextReply }] }, session_id: SESSION, parent_tool_use_id: null });
  child.say({ type: 'result', subtype: 'success', is_error: false, result: contextReply, num_turns: 0, local_command: 'context',
    session_id: SESSION, total_cost_usd: 0.25,
    modelUsage: { 'claude-opus-5': { inputTokens: 24937, outputTokens: 3, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.25 } },
    usage: zeroUsage });
  child.exit(0);
  const { events, end } = await run;
  assert.equal(events.some((event) => event.type === 'usage'), false, 'no zero usage event');
  assert.equal(driver.state.usage, null, 'no account was reported');
  assert.equal(text(events), contextReply, 'the readable reply is kept as it is');
  assert.equal(parseOutput('claude', driver.stdout()).trim(), contextReply, 'the engine\'s text fallback keeps the reply');
  assert.equal(parseUsage('claude', driver.stdout()), null, 'the fallback does not invent a zero token account');
  assert.doesNotMatch(driver.stdout(), /"total_cost_usd"/, 'the session\'s cumulative cost is not charged to this turn');
  assert.deepEqual([end.result.ok, end.result.usage], [true, null]);
  assert.match(end.result.usageNote, /local command without a model call/);
});

test('a run that ends after only a control response fails without quoting it as the reply', async () => {
  const fake = fakeClaude(HANDSHAKE);
  const driver = startClaudeTurn({ ...TURN, runner: fake.runner });
  const run = collect(driver);
  await waitFor(() => fake.children[0]?.written.length >= 2, { label: 'the prompt' });
  const child = fake.children[0];
  assert.ok(child.written[0].includes('control_request'), 'the handshake went out');
  child.exit(0);
  const { events, end } = await run;
  assert.equal(text(events), '', 'no assistant text arrived');
  assert.equal(driver.stdout(), '', 'the control response is protocol, not reply text');
  assert.equal(end.result.ok, false);
  assert.match(end.result.error, /Agent exited before completing its response/);
  assert.equal(parseOutput('claude', driver.stdout()).trim(), '', 'the fallback has nothing to quote');
});

test('a Claude worker keeps native Plan permissions and acknowledges urgent input on the existing process', async () => {
  const fake = fakeClaude(HANDSHAKE);
  const runner = withDrivers(fake.runner);
  const run = runner.run({ ...TURN, approval: 'plan', permissionPrompt: false, liveInput: true, resumeSessionId: 'ses_1' });
  await waitFor(() => fake.children[0]?.written.length >= 2, { label: 'resumed worker prompt' });
  const child = fake.children[0];
  assert.ok(child.args.includes('--resume'));
  assert.ok(child.args.includes('ses_1'));
  assert.equal(child.args[child.args.indexOf('--permission-mode') + 1], 'plan');
  assert.equal(child.args.includes('--permission-prompt-tool'), false);
  assert.equal(lines(child)[1].session_id, 'ses_1');
  child.say(echo('Reply with OK'));
  let acknowledged = false;
  assert.equal(runner.steer('turn-1', { id: 'team-mail-1', text: 'Reply with RECEIVED', onDelivered: () => { acknowledged = true; } }), true);
  assert.equal(acknowledged, false);
  assert.equal(lines(child).at(-1).message.content[0].text, 'Reply with RECEIVED');
  child.say(echo([{ type: 'text', text: 'Reply with RECEIVED' }]));
  child.say({ type: 'assistant', message: { id: 'notice', role: 'assistant', content: [{ type: 'text', text: 'RECEIVED' }] }, session_id: 'ses_1', parent_tool_use_id: null });
  child.say({ type: 'result', subtype: 'success', is_error: false, result: 'RECEIVED', num_turns: 1, session_id: 'ses_1' });
  child.exit(0);
  const result = await run;
  assert.equal(result.ok, true, result.error);
  assert.equal(result.output, 'RECEIVED');
  assert.equal(result.sessionId, 'ses_1');
  assert.equal(fake.children.length, 1);
  assert.equal(acknowledged, true);
});

test('a Claude worker with a host approver returns its decision to the running CLI', async () => {
  const fake = fakeClaude(HANDSHAKE);
  const runner = withDrivers(fake.runner);
  const requests = [];
  const run = runner.run({ ...TURN, approval: 'ask', liveInput: true, approve: async (request) => {
    requests.push(request);
    return false;
  } });
  await waitFor(() => fake.children[0]?.written.length >= 2, { label: 'worker prompt' });
  const child = fake.children[0];
  assert.equal(child.args[child.args.indexOf('--permission-prompt-tool') + 1], 'stdio');
  child.say({ type: 'control_request', request_id: 'worker-permission', request: {
    subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'node -e "console.log(42)"' },
  } });
  await waitFor(() => lines(child).some((frame) => frame.response?.request_id === 'worker-permission'), { label: 'host decision' });
  assert.equal(requests[0].toolName, 'node -e "console.log(42)"');
  assert.equal(lines(child).find((frame) => frame.response?.request_id === 'worker-permission').response.response.behavior, 'deny');
  child.say({ type: 'result', subtype: 'success', is_error: false, result: 'Command declined.', session_id: 'worker-host-approval' });
  child.exit(0);
  assert.equal((await run).ok, true);
});

test('a turn that keeps the agent waiting is ended after a grace, with the stored images ahead of the prompt and hook events when the CLI lists them', async () => {
  const slow = fakeClaude(HANDSHAKE);
  const driver = startClaudeTurn({ ...TURN, runner: slow.runner, images: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }], finishGraceMs: 40 });
  const run = collect(driver);
  await waitFor(() => slow.children[0]?.written.length >= 2, { label: 'the prompt' });
  const child = slow.children[0];
  assert.deepEqual(lines(child)[1].message.content, [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }, { type: 'text', text: 'Reply with OK' }]);
  child.say({ type: 'result', subtype: 'success', is_error: false, result: '', num_turns: 1, session_id: 'ses_1' });
  // The input is closed and the agent does not leave: the turn is over all the same, and its tree is stopped.
  const { end } = await run;
  assert.deepEqual([end.result.ok, slow.killed.length], [true, 1]);
});

test('a steer reaches the running turn as a user message, and its echo says it was taken', async () => {
  const fake = fakeClaude(HANDSHAKE);
  const driver = startClaudeTurn({ ...TURN, runner: fake.runner, hookEvents: true });
  const run = collect(driver);
  await waitFor(() => fake.children[0]?.written.length >= 2, { label: 'the prompt' });
  const child = fake.children[0];
  assert.ok(child.args.includes('--include-hook-events'), 'a CLI that lists the flag gets it');
  child.say({ type: 'system', subtype: 'init', session_id: 'ses_1' });
  assert.deepEqual(driver.steer({ id: 's1', text: '  and say HI  ' }), { ok: true, mode: 'live' });
  // `claude_input` names the session once Claude reported one.
  assert.deepEqual(lines(child)[2], { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'and say HI' }] }, parent_tool_use_id: null, session_id: 'ses_1' });
  child.say({ type: 'user', isReplay: true, message: { role: 'user', content: [{ type: 'text', text: 'and say HI' }] } });
  child.say({ type: 'result', subtype: 'success', is_error: false, result: 'OK HI', num_turns: 2, session_id: 'ses_1' });
  child.exit(0);
  const { events } = await run;
  assert.deepEqual(events.filter((event) => event.type === 'steer').map((event) => [event.id, event.status, event.mode]), [['s1', 'pending', 'live'], ['s1', 'delivered', 'live']]);
});

test('steers are validated and bounded, child transcripts are not the reply, and a failed or dead turn fails the run', async () => {
  const fake = fakeClaude(HANDSHAKE);
  const driver = startClaudeTurn({ ...TURN, runner: fake.runner });
  const run = collect(driver);
  await waitFor(() => fake.children[0]?.written.length >= 2, { label: 'the prompt' });
  const child = fake.children[0];
  const write = /Write a steering message under 16 MiB\./;
  assert.match(driver.steer({ id: 'a', text: '   ' }).error, write);
  assert.match(driver.steer({ id: 'a', text: 'x'.repeat(16 * 1024 * 1024 + 1) }).error, write);
  for (let n = 0; n < 16; n += 1) assert.deepEqual(driver.steer({ id: String(n), text: `steer ${n}` }), { ok: true, mode: 'live' });
  assert.match(driver.steer({ id: 'over', text: 'one more' }).error, /Too many steering messages are waiting; the message stays queued\./);
  // A subagent's transcript on the same stdout is not the parent's reply.
  child.say({ type: 'assistant', session_id: 'ses_1', parent_tool_use_id: 'toolu_child', message: { id: 'c1', role: 'assistant', content: [{ type: 'text', text: 'from the child' }] } });
  child.say({ type: 'assistant', session_id: 'ses_1', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'from the parent' }] } });
  // The turn fails: the run fails with Claude's words, and the steers it never echoed are reported.
  child.say({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'boom', session_id: 'ses_1' });
  const { events, end } = await run;
  assert.equal(text(events), 'from the parent');
  assert.deepEqual([end.result.ok, end.result.error, end.result.cancelled], [false, 'boom', false]);
  assert.equal(events.filter((event) => event.type === 'steer' && event.status === 'failed').length, 16);
  assert.ok(fake.killed.length >= 1, 'the process is stopped');

  // A process that leaves mid-turn fails the run; one that leaves after a finished turn is the reference's clean end.
  for (const [frames, ok, error] of [
    [[], false, 'Agent exited before completing its response'],
    [[{ type: 'result', subtype: 'success', is_error: false, result: '', num_turns: 1, session_id: 'ses_1' }], true, null],
  ]) {
    const dead = fakeClaude(HANDSHAKE);
    const run2 = collect(startClaudeTurn({ ...TURN, runner: dead.runner }));
    await waitFor(() => dead.children[0]?.written.length >= 2, { label: 'the prompt' });
    for (const frame of frames) dead.children[0].say(frame);
    dead.children[0].exit(0);
    const ended = await run2;
    assert.deepEqual([ended.end.result.ok, ended.end.result.error], [ok, error]);
  }
});

test('a steer sent before the handshake is answered follows the prompt', async () => {
  // Nothing is answered until the test says so: a steer that early waits for the opening prompt.
  const fake = fakeClaude();
  const driver = startClaudeTurn({ ...TURN, runner: fake.runner });
  const run = collect(driver);
  await waitFor(() => fake.children[0]?.written.length >= 1, { label: 'the handshake' });
  assert.deepEqual(driver.steer({ id: 'early', text: 'early' }), { ok: true, mode: 'next-turn' });
  assert.equal(fake.children[0].written.length, 1, 'nothing may overtake the opening prompt');
  fake.children[0].say({ type: 'control_response', response: { subtype: 'success', request_id: 'agent-hub-init', response: {} } });
  await waitFor(() => fake.children[0].written.length >= 3, { label: 'the prompt' });
  // The prompt goes as a string when it carries no image; the held steer as a text block behind it.
  assert.deepEqual(lines(fake.children[0]).slice(1).map((frame) => (typeof frame.message.content === 'string' ? frame.message.content : frame.message.content[0].text)), ['Reply with OK', 'early']);
  fake.children[0].say({ type: 'result', subtype: 'success', is_error: false, result: '', num_turns: 1, session_id: 'ses_1' });
  fake.children[0].exit(0);
  const { events } = await run;
  // It went out behind the prompt and was never echoed before the process left: reported failed, as the composer needs.
  assert.deepEqual(events.filter((event) => event.type === 'steer').map((event) => event.status), ['pending', 'failed']);

  // `--help` is the detector's to read (`detect.js` `claudeListsHookEvents`): the driver
  // takes the answer as it is given, so no test here starts a program by accident.
  const plain = fakeClaude(HANDSHAKE);
  const unflagged = collect(startClaudeTurn({ ...TURN, runner: plain.runner, hookEvents: undefined }));
  await waitFor(() => plain.children[0]?.written.length >= 2, { label: 'the prompt' });
  assert.equal(plain.children[0].args.includes('--include-hook-events'), false);
  plain.children[0].say({ type: 'result', subtype: 'success', is_error: false, result: '', num_turns: 1, session_id: 'ses_1' });
  plain.children[0].exit(0);
  assert.equal((await unflagged).end.result.ok, true);

  // A subagent's transcript is not the parent's.
  assert.equal(childTranscript({ type: 'assistant', parent_tool_use_id: 'toolu_1' }), true);
  assert.equal(childTranscript({ type: 'assistant', parent_tool_use_id: null }), false);
  assert.equal(childTranscript({ type: 'result', parent_tool_use_id: 'toolu_1' }), false, 'a result is never a child frame');
});

const permission = (requestId, toolName, input) => ({ type: 'control_request', request_id: requestId, request: { subtype: 'can_use_tool', tool_name: toolName, input } });
const response = (requestId, body) => ({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: body } });

test('a tool Claude asks about goes to the host, a question is declined with advice, and other control requests are refused', async () => {
  // `providers.rs` 2788-2820: `can_use_tool` on the stream, which only comes with the prompt tool named.
  const asked = [];
  const fake = fakeClaude(HANDSHAKE);
  const driver = startClaudeTurn({
    ...TURN,
    runner: fake.runner,
    approve: async (request) => { asked.push(request); return request.reason === 'npm test'; },
  });
  const run = collect(driver);
  await waitFor(() => fake.children[0]?.written.length >= 2, { label: 'the prompt' });
  const child = fake.children[0];
  const flag = child.args.indexOf('--permission-prompt-tool');
  assert.deepEqual(flag === -1 ? [] : child.args.slice(flag, flag + 2), ['--permission-prompt-tool', 'stdio']);
  child.say(permission('perm-1', 'Bash', { command: 'npm test' }));
  await waitFor(() => child.written.length >= 3, { label: 'the first answer' });
  assert.deepEqual(asked, [{ toolName: 'npm test', title: 'npm test', reason: 'npm test' }], 'the command is what the card shows');
  assert.deepEqual(lines(child)[2], response('perm-1', { behavior: 'allow', updatedInput: { command: 'npm test' } }));
  child.say(permission('perm-2', 'Bash', { command: 'rm -rf build' }));
  await waitFor(() => child.written.length >= 4, { label: 'the second answer' });
  assert.deepEqual(lines(child)[3], response('perm-2', { behavior: 'deny', message: 'Declined by the user' }));
  // A question needs structured answers, which a boolean allow must not submit: declined with a word of advice.
  child.say(permission('perm-3', 'AskUserQuestion', { questions: [{ question: 'Which?' }] }));
  await waitFor(() => child.written.length >= 5, { label: 'the question' });
  assert.deepEqual(lines(child)[4], response('perm-3', { behavior: 'deny', message: 'Ask the user in your response; this UI supports free-text replies.' }));
  assert.equal(asked.length, 2, 'the host was not asked about the question');
  // Anything else Claude asks of its client is not supported, and is said so instead of left waiting.
  child.say({ type: 'control_request', request_id: 'hook-1', request: { subtype: 'hook_callback', callback_id: 'cb-1', output: {} } });
  await waitFor(() => child.written.length >= 6, { label: 'the refusal' });
  assert.deepEqual(lines(child)[5], { type: 'control_response', response: { subtype: 'error', request_id: 'hook-1', error: 'Control request unsupported' } });
  // A tool with no command is named by its tool.
  child.say(permission('perm-4', 'Write', { file_path: '/w/a.txt', content: 'x' }));
  await waitFor(() => child.written.length >= 7, { label: 'the third answer' });
  assert.deepEqual(lines(child)[6], response('perm-4', { behavior: 'deny', message: 'Declined by the user' }));
  assert.equal(asked[2].toolName, 'Write');
  child.say({ type: 'result', subtype: 'success', is_error: false, result: '', num_turns: 1, session_id: 'ses_1' });
  child.exit(0);
  assert.equal((await run).end.result.ok, true);

  // Nobody to ask: declined, as the sandbox policy already allows what the session permits.
  const alone = fakeClaude(HANDSHAKE);
  const unattended = collect(startClaudeTurn({ ...TURN, runner: alone.runner }));
  await waitFor(() => alone.children[0]?.written.length >= 2, { label: 'the prompt' });
  alone.children[0].say(permission('perm-5', 'Bash', { command: 'npm test' }));
  await waitFor(() => alone.children[0].written.length >= 3, { label: 'the answer' });
  assert.deepEqual(lines(alone.children[0])[2], response('perm-5', { behavior: 'deny', message: 'Declined by the user' }));
  alone.children[0].say({ type: 'result', subtype: 'success', is_error: false, result: '', num_turns: 1, session_id: 'ses_1' });
  alone.children[0].exit(0);
  assert.equal((await unattended).end.result.ok, true);
});

test('a question Claude takes back is not answered when the host\'s answer comes', async () => {
  const answers = [];
  const fake = fakeClaude(HANDSHAKE);
  // The first question waits for the test; every later one is allowed at once.
  const driver = startClaudeTurn({ ...TURN, runner: fake.runner, approve: () => (answers.length === 0 ? new Promise((resolve) => { answers.push(resolve); }) : true) });
  const run = collect(driver);
  await waitFor(() => fake.children[0]?.written.length >= 2, { label: 'the prompt' });
  const child = fake.children[0];
  child.say(permission('perm-9', 'Bash', { command: 'sleep 1' }));
  await waitFor(() => answers.length === 1, { label: 'the host being asked' });
  child.say({ type: 'control_cancel_request', request_id: 'perm-9' });
  answers[0](true);
  await new Promise((resolve) => { setTimeout(resolve, 10); });
  assert.equal(child.written.length, 2, 'nothing was written for a question no longer open');
  child.say(permission('perm-10', 'Bash', { command: 'npm test' }));
  await waitFor(() => child.written.length >= 3, { label: 'the answer' });
  assert.deepEqual(lines(child)[2], response('perm-10', { behavior: 'allow', updatedInput: { command: 'npm test' } }));
  child.say({ type: 'result', subtype: 'success', is_error: false, result: '', num_turns: 1, session_id: 'ses_1' });
  child.exit(0);
  assert.equal((await run).end.result.ok, true);
});

test('in Plan mode a safe read runs without asking, and a path that may hold credentials is asked', async () => {
  // `providers/plan_reads.rs` through `can_use_tool`: a read-only session (`approval: 'plan'`).
  const asked = [];
  const fake = fakeClaude(HANDSHAKE);
  const driver = startClaudeTurn({
    ...TURN,
    runner: fake.runner,
    approval: 'plan',
    cwd: '/Users/Me/project',
    env: { HOME: '/Users/Me' },
    approve: async (request) => { asked.push(request.reason); return false; },
  });
  const run = collect(driver);
  await waitFor(() => fake.children[0]?.written.length >= 2, { label: 'the prompt' });
  const child = fake.children[0];
  child.say(permission('p-1', 'Read', { file_path: 'src/main.rs' }));
  await waitFor(() => child.written.length >= 3, { label: 'the read' });
  assert.deepEqual(lines(child)[2], response('p-1', { behavior: 'allow', updatedInput: { file_path: 'src/main.rs' } }));
  child.say(permission('p-2', 'Grep', { pattern: 'token', path: '~' }));
  await waitFor(() => child.written.length >= 4, { label: 'the search from home' });
  // A search from home could walk into a credential folder: the host decides, shown the tool's name.
  assert.deepEqual(lines(child)[3], response('p-2', { behavior: 'deny', message: 'Declined by the user' }));
  child.say(permission('p-3', 'WebSearch', { query: 'anything' }));
  await waitFor(() => child.written.length >= 5, { label: 'the web search' });
  assert.deepEqual(lines(child)[4], response('p-3', { behavior: 'allow', updatedInput: { query: 'anything' } }));
  assert.deepEqual(asked, ['Grep']);
  child.say({ type: 'result', subtype: 'success', is_error: false, result: '', num_turns: 1, session_id: 'ses_1' });
  child.exit(0);
  assert.equal((await run).end.result.ok, true);

  // Outside Plan mode a read is asked for like anything else.
  const auto = fakeClaude(HANDSHAKE);
  const askedToo = [];
  const editing = collect(startClaudeTurn({ ...TURN, runner: auto.runner, approval: 'auto', cwd: '/Users/Me/project', env: { HOME: '/Users/Me' }, approve: async (request) => { askedToo.push(request.reason); return true; } }));
  await waitFor(() => auto.children[0]?.written.length >= 2, { label: 'the prompt' });
  auto.children[0].say(permission('a-1', 'Read', { file_path: 'src/main.rs' }));
  await waitFor(() => auto.children[0].written.length >= 3, { label: 'the read' });
  assert.deepEqual(askedToo, ['Read']);
  auto.children[0].say({ type: 'result', subtype: 'success', is_error: false, result: '', num_turns: 1, session_id: 'ses_1' });
  auto.children[0].exit(0);
  assert.equal((await editing).end.result.ok, true);
});

/* ------------------------------------------------- native commands and catalog */

test('a slash command steer is its own untouched message, and a zero-turn result does not consume prose that starts with /', () => {
  const protocol = open();
  const command = '/review   Check timers\nand cancellation';
  const prose = '/tmp/notes are not a command';
  const cmdStep = protocol.steer('review', command);
  assert.deepEqual(cmdStep.write, [{
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text: command }] },
    parent_tool_use_id: null,
  }], 'the command is not merged with or wrapped around other text');
  const proseStep = protocol.steer('prose', prose);
  assert.deepEqual(proseStep.write[0].message.content, [{ type: 'text', text: prose }], 'each steer is a separate user message');
  assert.equal(protocol.steerCount(), 2);
  // A local command answers with num_turns 0 and no echo: the result belongs to the command-shaped steer only.
  const first = protocol.receive({ type: 'result', subtype: 'success', is_error: false, result: '', num_turns: 0 });
  assert.deepEqual(first.events.filter((event) => event.type === 'steer').map((event) => [event.id, event.status]),
    [['review', 'delivered']]);
  assert.equal(first.done, false, 'the prose steer is still owed its turn');
  assert.equal(protocol.steerCount(), 1);
  // A second zero-turn result must not take a steer that is merely a slash-prefixed path.
  const second = protocol.receive({ type: 'result', subtype: 'success', is_error: false, result: '', num_turns: 0 });
  assert.deepEqual(second.events.filter((event) => event.type === 'steer'), []);
  assert.equal(second.done, false);
  // Its echo delivers it as usual.
  const echoed = protocol.receive(echo([{ type: 'text', text: prose }]));
  assert.deepEqual(echoed.events.filter((event) => event.type === 'steer').map((event) => [event.id, event.status]),
    [['prose', 'delivered']]);
  assert.equal(protocol.receive({ type: 'result', subtype: 'success', is_error: false, result: 'ok', num_turns: 1 }).done, true);
});

test('a native slash prompt reaches stdin word for word as its own user message', async () => {
  const fake = fakeClaude(HANDSHAKE);
  const prompt = '/project:brief\tARG  with spaces\nand a second line';
  const driver = startClaudeTurn({ ...TURN, prompt, runner: fake.runner });
  const run = collect(driver);
  await waitFor(() => fake.children[0]?.written.length >= 2, { label: 'the prompt' });
  const child = fake.children[0];
  assert.deepEqual(lines(child)[1], {
    type: 'user', message: { role: 'user', content: prompt }, parent_tool_use_id: null, session_id: '',
  });
  assert.equal(child.args.includes(prompt), false, 'the prompt is not in argv');
  child.say({ type: 'result', subtype: 'success', is_error: false, result: 'ok', num_turns: 1, session_id: 'ses_1' });
  child.exit(0);
  assert.equal((await run).end.result.ok, true);
});

test('a slash command sent while the turn runs stays its own message and its result delivers it', async () => {
  const fake = fakeClaude(HANDSHAKE);
  const driver = startClaudeTurn({ ...TURN, runner: fake.runner, prompt: 'Explain this project' });
  const run = collect(driver);
  await waitFor(() => fake.children[0]?.written.length >= 2, { label: 'the prompt' });
  const child = fake.children[0];
  child.say({ type: 'system', subtype: 'init', session_id: 'ses_1' });
  child.say(echo('Explain this project'));
  assert.deepEqual(driver.steer({ id: 'compact', text: '/compact' }), { ok: true, mode: 'live' });
  assert.deepEqual(lines(child).at(-1), {
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text: '/compact' }] },
    parent_tool_use_id: null,
    session_id: 'ses_1',
  });
  // A local slash command answers with no turns and no echo; the result ends the run.
  child.say({ type: 'result', subtype: 'success', is_error: false, num_turns: 0, result: 'Compacted', session_id: 'ses_1' });
  child.exit(0);
  const { events, end } = await run;
  assert.deepEqual(events.filter((event) => event.type === 'steer').map((event) => [event.id, event.status, event.mode]),
    [['compact', 'pending', 'live'], ['compact', 'delivered', 'live']]);
  assert.equal(end.result.ok, true);
});

test('the recipe catalog keeps stream commands, drops local and terminal ones, and follows commands_changed', async () => {
  const fake = fakeClaude(HANDSHAKE);
  const driver = startClaudeTurn({ ...TURN, runner: fake.runner });
  const run = collect(driver);
  await waitFor(() => fake.children[0]?.written.length >= 2, { label: 'the prompt' });
  const child = fake.children[0];
  child.say({
    type: 'system', subtype: 'init', session_id: 'ses_1',
    commands: [
      { name: 'review' }, { name: 'compact' }, { name: 'usage' },
      { name: 'model' }, { name: 'clear' }, { name: 'help' }, { name: 'focus' },
      { name: 'project:brief', aliases: ['brief'] }, { name: 'tty' },
    ],
    terminal_slash_commands: ['tty', 'focus'],
  });
  await waitFor(() => driver.state.slashCommands?.length === 5, { label: 'the recipe catalog' });
  // Stream-invocable commands and their aliases stay; local desktop/terminal commands are not dispatchable here.
  assert.deepEqual(driver.state.slashCommands, ['/review', '/compact', '/usage', '/project:brief', '/brief']);
  child.say({ type: 'system', subtype: 'commands_changed', session_id: 'ses_1', commands: [{ name: 'review' }, { name: 'brief' }] });
  await waitFor(() => driver.state.slashCommands?.length === 2, { label: 'the refreshed catalog' });
  assert.deepEqual(driver.state.slashCommands, ['/review', '/brief']);
  child.say({ type: 'system', subtype: 'commands_changed', session_id: 'ses_1', commands: [] });
  await waitFor(() => Array.isArray(driver.state.slashCommands) && driver.state.slashCommands.length === 0, { label: 'the empty catalog' });
  child.say({ type: 'result', subtype: 'success', is_error: false, result: '', num_turns: 1, session_id: 'ses_1' });
  child.exit(0);
  assert.equal((await run).end.result.ok, true);
});
