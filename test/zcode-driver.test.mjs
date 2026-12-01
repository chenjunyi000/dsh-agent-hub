import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  contentPreview,
  contextWindowOf,
  createZCodeProtocol,
  eventKind,
  listsLevel,
  parseModels,
  permissionDecision,
  previewJson,
  startZCodeTurn,
  stopSettled,
  validEffort,
  workspaceOf,
  zcodeLaunchArgs,
  zcodeMode,
  zcodeSessionMode,
  zcodeStop,
} from '../src/zcode-driver.js';

/**
 * A ZCode app-server: an EventEmitter child whose stdin is answered by a
 * script. `start(options, script)` returns the driver and the child.
 */
function start(options, script = () => {}) {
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
  const driver = startZCodeTurn({
    id: 'turn-1', prompt: 'hello', cwd: '/tmp', entry: { command: 'zcode' },
    spawnImpl, platform: 'linux', ...options,
  });
  return { driver, child: children[0], children };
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
/** A turn run to its end through the fake: its driver, its events and its result. */
async function turn(options, script) {
  const { driver } = start(options, script);
  const { events, outcome } = await collect(driver);
  return { driver, events, outcome, result: outcome.result, state: driver.state };
}
const joined = (events, type) => events.filter((event) => event.type === type).map((event) => event.text).join('');
const sent = (child) => child.written.map((line) => JSON.parse(line));
/** What went out to the server's own requests (their ids are strings). */
const replies = (child) => new Map(sent(child).filter((frame) => typeof frame.id === 'string').map((frame) => [frame.id, frame]));
const byId = (left, right) => left.id.localeCompare(right.id);

/* ------------------------------------------------------------ recorded frames */

/** `zcode.rs` tests: two of the run's own request ids. */
const ID_CREATE = 1;
const ID_SUBSCRIBE = 4;
/** The session of the recorded snapshot. */
const SESSION = 'sess_540e3d16-8f19-449f-8576-7b0133fea47a';
const LOST_HISTORY = 'The saved ZCode session is gone, so a new session started without its history';
const READ_ONLY_UNSUPPORTED = 'ZCode cannot run a read-only session: its plan mode was not applied (0.18.0 keeps the session in build). Allow workspace-write for this session, or pick another agent.';
const SESSION_EVENT = { type: 'session', id: SESSION };
const USAGE = { type: 'usage', usage: { inputTokens: 49003, outputTokens: 27, cacheReadTokens: 64, cacheWriteTokens: 0, totalTokens: 49030 } };
const OK = { id: 'turn-1', ok: true, error: null, cancelled: false, timedOut: false, sessionId: SESSION };
const STOPPED = { id: 'turn-1', ok: false, error: 'ZCode run was stopped', cancelled: true, timedOut: false, sessionId: SESSION };

/** `zcode.rs` tests `snapshot()`: a recorded create snapshot, catalog shortened to one entry. */
function snapshot() {
  return {
    protocol: { name: 'ZCode Protocol', version: 1 },
    session: {
      createdAt: 1792931010147, mode: 'build',
      model: { providerId: 'omnirouter', modelId: 'zcproxy/GLM-5.3' },
      sessionId: SESSION,
      sessionKind: 'interactive', status: 'idle', title: '',
    },
    settings: {
      mode: { current: 'build' },
      model: {
        available: [{
          ref: { providerId: 'omnirouter', modelId: 'zcproxy/GLM-5.3' },
          label: 'zcproxy/GLM-5.3', providerLabel: 'OmniRouter',
          contextWindow: 200000, maxOutputTokens: 131072,
          reasoning: { levels: [{ value: 'low' }, { value: 'high' }, { value: 'max' }], defaultLevel: 'max' },
        }],
      },
      thoughtLevel: { enabled: true, current: 'max', available: [{ value: 'low' }, { value: 'high' }, { value: 'max' }] },
    },
    messages: [],
  };
}

/** A snapshot with one setting changed, as the tests of `zcode.rs` build `applied`. */
function applied(path, value) {
  const copy = snapshot();
  const keys = path.split('.');
  keys.slice(0, -1).reduce((node, key) => node[key], copy)[keys.at(-1)] = value;
  return copy;
}

/** `zcode.rs` tests `event(kind, payload)`: a recorded `session/event` frame. */
function event(kind, payload) {
  return {
    method: 'session/event',
    params: {
      type: kind, payload, seq: 1, sessionId: SESSION, turnId: 'turn_test', eventId: 'evt', timestamp: 1,
    },
  };
}

/** `zcode.rs` tests `recorded_turn_completed_finishes_with_usage_and_reports_failures`: a turn that ended well. */
const COMPLETED = () => event('turn.completed', {
  response: 'ok', tokenCount: 49030,
  usage: { inputTokens: 49003, outputTokens: 27, totalTokens: 49030, cacheReadTokens: 64 },
  resultType: 'success', duration: 17944, inputId: 'pandacode-1',
});
/** Same test: a turn ZCode cancelled. */
const CANCELLED = () => event('turn.completed', { resultType: 'cancelled', inputId: 'pandacode-1' });

/** `zcode.rs` tests `permissions_round_trip_through_the_offered_response`: two recorded permission requests. */
const PERMISSION_1 = {
  id: 'perm_1', method: 'interaction/requestPermission',
  params: {
    requestId: 'perm_1', sessionId: 'sess_test', toolCallId: 'call_1',
    toolName: 'Bash', reason: 'High risk tools require explicit approval',
    riskLevel: 'high', input: { command: "printf 'ok' > out.txt" },
    options: [
      { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once', response: { decision: 'allow', reason: 'Approved once' } },
      { optionId: 'deny_once', kind: 'deny_once', name: 'Deny', response: { decision: 'deny', reason: 'Denied' } },
    ],
  },
};
const PERMISSION_2 = {
  id: 'perm_2', method: 'interaction/requestPermission',
  params: {
    requestId: 'perm_2', sessionId: 'sess_test', toolCallId: 'call_2',
    toolName: 'Bash', reason: 'risk', riskLevel: 'high', input: {},
    options: [{ optionId: 'allow_once', kind: 'allow_once', name: 'Allow once', response: { decision: 'allow' } }],
  },
};
/** Same test: a question and an unknown reverse request. */
const QUESTION = { id: 'q_1', method: 'interaction/requestUserInput', params: { requestId: 'q_1' } };
const RUNTIME = { id: 'r_1', method: 'session/requestRuntimePreferences', params: {} };
/** `zcode.rs` tests `full_access_answers_policy_requests_with_the_offered_once_allow`: a policy request that offers a standing grant. */
const POLICY = {
  id: 'perm_1', method: 'interaction/requestPermission',
  params: {
    requestId: 'perm_1', sessionId: 'sess_test', toolCallId: 'call_1',
    toolName: 'Bash', reason: 'Organization policy', riskLevel: 'medium', input: { command: 'ls' },
    options: [
      { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once', response: { decision: 'allow', reason: 'Approved once' } },
      { optionId: 'allow_project', kind: 'allow_always', name: 'Always', response: { decision: 'allow', permissionUpdates: [{ type: 'addRules' }] } },
    ],
  },
};

/* ------------------------------------------------------- protocol-level helpers */

/** `zcode.rs` tests `created()`: a protocol whose create was answered with the snapshot. */
function created(options = {}) {
  const protocol = createZCodeProtocol({ cwd: '/tmp', ...options });
  const request = protocol.initial();
  assert.equal(request.method, 'session/create');
  assert.equal(request.params.workspace.workspaceKey, '/tmp');
  return { protocol, step: protocol.receive({ id: ID_CREATE, result: snapshot() }) };
}

/** `zcode.rs` tests `subscribe_acked()`. */
const subscribeAcked = (protocol) => protocol.receive({ id: ID_SUBSCRIBE, result: { eventSeq: 0, events: [] } });

/** `zcode.rs` tests `set_model_sends_an_explicit_effort_only_when_the_catalog_lists_it` (its `chain`). */
function chain(model, effort, value = snapshot()) {
  const protocol = createZCodeProtocol({ cwd: '/tmp', model, effort });
  return protocol.receive({ id: ID_CREATE, result: value }).write;
}

/** `created()` and `subscribe_acked()`: a protocol whose prompt is about to go out. */
function ready(options = {}) {
  const { protocol } = created(options);
  subscribeAcked(protocol);
  return protocol;
}

/**
 * A ZCode that answers the session chain the way the tests of `zcode.rs`
 * build their `applied` snapshots (the mode and the thinking level come back
 * as they were asked) and hands the prompt to `turn`.
 */
function server(turn = () => {}) {
  return (child, frame) => {
    if (frame.method === 'session/create' || frame.method === 'session/resume') child.say({ id: 1, result: snapshot() });
    if (frame.method === 'session/setMode') child.say({ id: 5, result: applied('settings.mode.current', frame.params.mode) });
    if (frame.method === 'session/setModel') child.say({ id: 2, result: snapshot() });
    if (frame.method === 'session/setThoughtLevel') child.say({ id: 3, result: applied('settings.thoughtLevel.current', frame.params.thoughtLevel) });
    if (frame.method === 'session/subscribe') child.say({ id: 4, result: { eventSeq: 0, events: [] } });
    if (frame.method === 'session/send') turn(child, frame);
  };
}

/** A ZCode that answers `session/stop` with `reply` and runs the rest like `server()`. */
function stopping(reply, turn = () => {}) {
  const base = server(turn);
  return (child, frame) => (frame.method === 'session/stop' ? reply(child) : base(child, frame));
}

/* --------------------------------------------------------------------- tests */

test('The launch, the modes and the small frame pieces follow the reference', () => {
  // `zcode.rs::configure`
  assert.deepEqual(zcodeLaunchArgs(), ['app-server']);
  // `zcode.rs::mode`: auto is Accept edits; Standard (ask) and the reviewer mode run build.
  assert.deepEqual(['plan', 'auto', 'full', 'ask', 'review', '', 'bogus'].map(zcodeMode), ['plan', 'edit', 'yolo', 'build', 'build', 'build', 'build']);
  // DSH's sandbox, as `engine.js`'s `turnPermissions` reads it: read-only (and an unreadable mode) is plan.
  assert.deepEqual([null, 'read-only', 'workspace-write', 'danger-full-access', 'bogus'].map(zcodeSessionMode), ['plan', 'plan', 'auto', 'full', 'plan']);
  // `zcode.rs::workspace_of`
  assert.deepEqual(workspaceOf('/tmp'), { workspacePath: '/tmp', workspaceKey: '/tmp' });
  assert.deepEqual(workspaceOf(undefined), { workspacePath: '', workspaceKey: '' });
  // `zcode.rs::event_kind`: `payload.type` carries the discriminator; `type` is the fallback.
  assert.equal(eventKind({ type: 'a', payload: { type: 'b' } }), 'b');
  assert.equal(eventKind({ type: 'a', payload: {} }), 'a');
  assert.equal(eventKind({ payload: { value: 1 } }), '');
  assert.equal(eventKind(undefined), '');
  // `zcode.rs::stop_settled` and `zcode.rs::stop`
  assert.equal(stopSettled(COMPLETED()), true);
  assert.equal(stopSettled(CANCELLED()), true, 'a cancelled run settles on the same event');
  assert.equal(stopSettled(event('turn.failed', {})), false);
  assert.equal(stopSettled({ method: 'other', params: { type: 'turn.completed' } }), false);
  assert.equal(stopSettled(undefined), false);
  assert.deepEqual(zcodeStop('sess_saved'), { id: 2 ** 40, method: 'session/stop', params: { sessionId: 'sess_saved' } });
  assert.deepEqual(zcodeStop(''), { id: 2 ** 40, method: 'session/stop', params: { sessionId: '' } });

  // `zcode.rs::lists_level`
  const [entry] = snapshot().settings.model.available;
  assert.equal(listsLevel(entry, 'high'), true);
  assert.equal(listsLevel(entry, 'medium'), false);
  assert.equal(listsLevel(applied('settings.model.available.0.reasoning', { levels: [] }).settings.model.available[0], 'high'), false);
  assert.equal(listsLevel({}, 'max'), false);
  // `zcode.rs::context_window_of`
  assert.equal(contextWindowOf(snapshot().settings, entry.ref), 200000);
  assert.equal(contextWindowOf(snapshot().settings, { providerId: 'omnirouter', modelId: 'other' }), null);
  assert.equal(contextWindowOf({ model: { available: [{ ref: entry.ref, contextWindow: 0 }] } }, entry.ref), null);
  assert.equal(contextWindowOf({ model: { available: [{ ref: entry.ref, contextWindow: 1_000_000_001 }] } }, entry.ref), null);
  assert.equal(contextWindowOf({}, entry.ref), null);
  // `providers.rs::validate_reasoning_effort("zcode", …)`: the schema permits the catalog's own effort ids.
  for (const value of ['low', 'max', 'xhigh', 'future_effort', 'a-b_c9']) assert.equal(validEffort(value), true, value);
  for (const value of ['', 'with space', '高', 'x'.repeat(65), 'bad\nflag', null, 5]) assert.equal(validEffort(value), false, String(value));

  // `zcode.rs::permission_decision`, on the recorded requests
  assert.deepEqual(permissionDecision(PERMISSION_1, true), { id: 'perm_1', result: { decision: 'allow', reason: 'Approved once' } });
  assert.deepEqual(permissionDecision(PERMISSION_1, false), { id: 'perm_1', result: { decision: 'deny', reason: 'Denied' } });
  // Only an allow is offered: the denial falls back to a plain one.
  assert.deepEqual(permissionDecision(PERMISSION_2, false), { id: 'perm_2', result: { decision: 'deny', reason: 'Declined by the user' } });
  assert.deepEqual(permissionDecision({ id: 7, params: {} }, true), { id: 7, result: { decision: 'allow', reason: 'Approved' } });
  // `full_access_answers_policy_requests_with_the_offered_once_allow`: never a standing grant.
  assert.deepEqual(permissionDecision(POLICY, true), { id: 'perm_1', result: { decision: 'allow', reason: 'Approved once' } });
});

test('The session chain: create, then model, effort and subscribe, and only then the prompt', async () => {
  // `zcode.rs` tests `create_chains_model_effort_and_subscribe_before_prompting`
  const protocol = createZCodeProtocol({ cwd: '/tmp', model: 'zcproxy/GLM-5.3', effort: 'high' });
  assert.equal(protocol.initial().method, 'session/create');
  let step = protocol.receive({ id: ID_CREATE, result: snapshot() });
  assert.equal(step.failure, null);
  assert.equal(step.events[0].type, 'session');
  assert.equal(step.write.length, 3);
  assert.equal(step.write[0].method, 'session/setModel');
  assert.equal(step.write[0].params.model.modelId, 'zcproxy/GLM-5.3');
  assert.equal(step.write[0].params.model.options.reasoningLevel, 'high');
  assert.equal(step.write[1].method, 'session/setThoughtLevel');
  assert.equal(step.write[1].params.thoughtLevel, 'high');
  assert.equal(step.write[2].method, 'session/subscribe');

  step = protocol.receive({ id: 2, result: snapshot() });
  assert.equal(step.failure, null, 'the snapshot reports the model that was asked for');
  assert.equal(step.write.length, 0);
  assert.equal(protocol.receive({ id: 3, result: snapshot() }).failure, 'ZCode did not apply the selected thinking level', 'thought not applied yet');
  step = protocol.receive({ id: 3, result: applied('settings.thoughtLevel.current', 'high') });
  assert.equal(step.failure, null);
  assert.equal(step.write.length, 0);
  step = subscribeAcked(protocol);
  assert.equal(step.write[0].method, 'session/send');
  assert.equal(step.write[0].params.inputId, 'pandacode-1');
  assert.equal(protocol.phase, 1);

  // The same chain on the wire, with the mode the turn asked for.
  const { driver, child } = start({ sandbox: 'workspace-write', model: 'zcproxy/GLM-5.3', effort: 'high' }, server((zcode) => {
    zcode.stdout.emit('data', 'ZCode app-server\nnot json\n');
    zcode.say(COMPLETED());
  }));
  const { outcome } = await collect(driver);
  assert.equal(child.command, 'zcode');
  assert.deepEqual(child.args, ['app-server'], '`configure` adds app-server, and nothing else');
  assert.equal(child.options.cwd, '/tmp');
  assert.deepEqual(sent(child), [
    // `zcode.rs::zcode_create` and `mode`: workspace-write is auto, which ZCode calls edit.
    { id: 1, method: 'session/create', params: { workspace: { workspacePath: '/tmp', workspaceKey: '/tmp' }, mode: 'edit', persistence: 'deferred', titleGenerationEnabled: false } },
    { id: 5, method: 'session/setMode', params: { sessionId: SESSION, mode: 'edit' } },
    { id: 2, method: 'session/setModel', params: { sessionId: SESSION, model: { providerId: 'omnirouter', modelId: 'zcproxy/GLM-5.3', options: { reasoningLevel: 'high' } } } },
    { id: 3, method: 'session/setThoughtLevel', params: { sessionId: SESSION, thoughtLevel: 'high' } },
    { id: 4, method: 'session/subscribe', params: { sessionId: SESSION, deliveryKind: 'desktop-continuous' } },
    { id: 6, method: 'session/send', params: { sessionId: SESSION, content: 'hello', inputId: 'pandacode-1' } },
  ]);
  assert.equal(child.written.some((line) => line.includes('"jsonrpc"')), false, 'the frames carry no jsonrpc field, as the recorded ones');
  assert.deepEqual(outcome.result, OK);
});

test('A model without an effort is sent with the catalog default level', () => {
  // `zcode.rs` tests `set_model_without_an_effort_sends_the_catalog_default_level`
  let write = chain('zcproxy/GLM-5.3', null);
  assert.equal(write[0].params.model.options.reasoningLevel, 'max');
  // The default level rides the model selection; no thought level is set without one.
  assert.deepEqual(write.slice(1).map((frame) => frame.method), ['session/subscribe']);
  // A custom id has no catalog entry to default from; the bare reference stands and the server validates it.
  write = chain('pandacode/custom-model', null);
  assert.equal(write[0].method, 'session/setModel');
  assert.equal('options' in write[0].params.model, false);
  assert.equal(write.length, 2, 'no thought level to set: only the subscribe follows');
});

test('A model is sent with an explicit effort only when the catalog lists it', () => {
  // `zcode.rs` tests `set_model_sends_an_explicit_effort_only_when_the_catalog_lists_it`
  const glm = 'zcproxy/GLM-5.3';

  let write = chain(glm, 'low', snapshot());
  assert.equal(write[0].params.model.options.reasoningLevel, 'low');
  assert.equal(write[1].params.thoughtLevel, 'low');

  // An unlisted effort takes the model's default, and setThoughtLevel is skipped: the server would not apply it and the run would fail.
  write = chain(glm, 'medium', snapshot());
  assert.equal(write[0].params.model.options.reasoningLevel, 'max');
  assert.equal(write[1].method, 'session/subscribe');

  // A model with no levels has no default to fall back to.
  write = chain(glm, 'high', applied('settings.model.available.0.reasoning', { levels: [] }));
  assert.equal('options' in write[0].params.model, false);
  assert.equal(write[1].method, 'session/subscribe');

  // A default the entry does not list is not sent either.
  write = chain(glm, 'medium', applied('settings.model.available.0.reasoning.defaultLevel', 'ultra'));
  assert.equal('options' in write[0].params.model, false);
  assert.equal(write[1].method, 'session/subscribe');

  // A custom id has no entry to check: no options, setThoughtLevel still runs.
  write = chain('pandacode/custom-model', 'high', snapshot());
  assert.equal('options' in write[0].params.model, false);
  assert.equal(write[1].params.thoughtLevel, 'high');
});

test('The default model sends directly, and a custom id rides the current provider', async () => {
  // `zcode.rs` tests `default_model_sends_directly_and_custom_ids_ride_the_current_provider`
  const { protocol, step } = created();
  assert.equal(step.write.length, 1, 'no model or effort is configured');
  assert.equal(step.write[0].method, 'session/subscribe');
  assert.equal(subscribeAcked(protocol).write[0].method, 'session/send');
  const custom = createZCodeProtocol({ cwd: '/tmp', model: 'pandacode/custom-model' });
  assert.equal(custom.initial().method, 'session/create');
  const customStep = custom.receive({ id: ID_CREATE, result: snapshot() });
  assert.equal(customStep.write[0].params.model.providerId, 'omnirouter');
  assert.equal(customStep.write[0].params.model.modelId, 'pandacode/custom-model');
  // `default` is the session's own model, as an empty name is.
  assert.equal(chain('default', null)[0].method, 'session/subscribe');
  assert.equal(chain('', null)[0].method, 'session/subscribe');

  // Through the process: the server that took the custom id reports it; another answer fails the turn.
  const customServer = (script) => (child, frame) => {
    if (frame.method === 'session/setModel') child.say({ id: 2, result: applied('session.model.modelId', 'pandacode/custom-model') });
    else script(child, frame);
  };
  const taken = await turn({ model: 'pandacode/custom-model', effort: 'high' }, customServer(server((zcode) => zcode.say(COMPLETED()))));
  assert.deepEqual(taken.result, OK);
  const other = await collect(start({ model: 'pandacode/custom-model' }, server((zcode) => zcode.say(COMPLETED()))).driver);
  assert.equal(other.outcome.result.error, 'ZCode did not apply the selected model');
});

test('A resume attaches by the saved id, and a stop before the snapshot already names it', async () => {
  // `zcode.rs` tests `resume_reuses_the_saved_session`
  const protocol = createZCodeProtocol({ resumeId: 'sess_saved' });
  const request = protocol.initial();
  assert.equal(request.method, 'session/resume');
  assert.equal(request.params.sessionId, 'sess_saved');
  assert.equal(protocol.cancel().method, 'session/stop');
  // `Protocol::new` pre-seeds the resume id, so a stop before the snapshot already names the saved session.
  assert.equal(protocol.cancel().params.sessionId, 'sess_saved');
  // A fresh run has no session yet: its stop names none.
  assert.equal(createZCodeProtocol({ cwd: '/tmp' }).cancel().params.sessionId, '');

  // The same through the process, stopped before ZCode answered the resume.
  const { driver, child } = start({ resumeSessionId: 'sess_saved', stopGraceMs: 30 }, () => {});
  await tick(5);
  assert.deepEqual(sent(child)[0], { id: 1, method: 'session/resume', params: { sessionId: 'sess_saved', workspace: { workspacePath: '/tmp', workspaceKey: '/tmp' } } });
  assert.equal(driver.cancel(), true);
  assert.deepEqual(sent(child).at(-1), zcodeStop('sess_saved'));
  const { outcome } = await collect(driver);
  assert.deepEqual(outcome.result, { id: 'turn-1', ok: false, error: 'ZCode run was stopped', cancelled: true, timedOut: false });
  assert.equal(driver.state.sessionId, null, 'no session answered, so none is kept');
});

test('A resumed session gets the selected mode re-applied', async () => {
  // `zcode.rs` tests `resumed_sessions_get_the_selected_mode_reapplied`
  const protocol = createZCodeProtocol({ cwd: '/tmp', resumeId: 'sess_saved', mode: 'plan' });
  assert.equal(protocol.initial().method, 'session/resume');
  let step = protocol.receive({ id: ID_CREATE, result: snapshot() });
  // The saved session ran as build; Plan re-applies before subscribing.
  const setMode = step.write.find((frame) => frame.method === 'session/setMode');
  assert.deepEqual(setMode, { id: 5, method: 'session/setMode', params: { sessionId: SESSION, mode: 'plan' } });
  assert.equal(step.write.at(-1).method, 'session/subscribe', 'the chain still ends with the subscribe');
  assert.equal(protocol.receive({ id: 5, result: snapshot() }).failure, READ_ONLY_UNSUPPORTED, '0.18.0 leaves the session in build, so read-only is refused');
  step = protocol.receive({ id: 5, result: applied('settings.mode.current', 'plan') });
  assert.equal(step.failure, null);
  assert.equal(step.write.some((frame) => frame.method === 'session/setMode'), false);
  // A server that applies plan on the create itself needs no setMode.
  const direct = createZCodeProtocol({ cwd: '/tmp', mode: 'plan' }).receive({ id: ID_CREATE, result: applied('settings.mode.current', 'plan') });
  assert.equal(direct.failure, null);
  assert.equal(direct.write.some((frame) => frame.method === 'session/setMode'), false);
  // A create whose snapshot already matches sends no setMode.
  assert.equal(created({ mode: 'ask' }).step.write.some((frame) => frame.method === 'session/setMode'), false);

  // Every DSH sandbox mode reaches `session/create` as ZCode's own mode word.
  // This fake honors plan, as a future server may; 0.18.0 does not (next test).
  for (const [sandbox, mode] of [[null, 'plan'], ['read-only', 'plan'], ['workspace-write', 'edit'], ['danger-full-access', 'yolo']]) {
    const run = start({ sandbox }, server((zcode) => zcode.say(COMPLETED())));
    const { outcome } = await collect(run.driver);
    assert.equal(sent(run.child)[0].params.mode, mode, String(sandbox));
    assert.deepEqual(sent(run.child)[1], { id: 5, method: 'session/setMode', params: { sessionId: SESSION, mode } });
    assert.equal(outcome.result.ok, true);
  }
});

test('ZCode 0.18.0 keeps plan as build, so read-only fails with an explicit boundary', async () => {
  // Measured against the real zcode 0.18.0 app-server: session/create with
  // mode "plan" answers settings.mode.current "build", and session/setMode
  // "plan" answers "build" too. Continuing would run the turn writable.
  const { driver, child } = start({ sandbox: 'read-only' }, (zcode, frame) => {
    if (frame.method === 'session/create' || frame.method === 'session/setMode') zcode.say({ id: frame.id, result: snapshot() });
  });
  const { events, outcome } = await collect(driver);
  assert.equal(outcome.result.ok, false);
  assert.equal(outcome.result.error, READ_ONLY_UNSUPPORTED);
  assert.equal(joined(events, 'text'), '');
  assert.deepEqual(sent(child).map((frame) => frame.method), ['session/create', 'session/setMode', 'session/subscribe'], 'the prompt waits for the mode and the subscribe');
  assert.equal(sent(child)[0].params.mode, 'plan');
  assert.equal(sent(child)[1].params.mode, 'plan');
  assert.equal(sent(child).some((frame) => frame.method === 'session/send'), false);
  assert.equal(driver.state.sessionId, SESSION, 'the session ZCode opened is still reported for diagnosis');

  // A malformed mode answer is not evidence of the read-only boundary.
  const incomplete = await collect(start({ sandbox: 'read-only' }, (zcode, frame) => {
    if (frame.method === 'session/create') zcode.say({ id: 1, result: snapshot() });
    if (frame.method === 'session/setMode') zcode.say({ id: 5, result: {} });
  }).driver);
  assert.equal(incomplete.outcome.result.error, 'ZCode did not apply the selected access mode');
});

test('A dead resume id falls back to a fresh create and reports the lost history', async () => {
  // `zcode.rs` tests `a_dead_resume_id_falls_back_to_a_fresh_create`
  const protocol = createZCodeProtocol({ cwd: '/tmp', resumeId: 'sess_gone' });
  assert.equal(protocol.initial().method, 'session/resume');
  let step = protocol.receive({ id: ID_CREATE, error: { code: -32004, message: 'Session not found: sess_gone' } });
  assert.equal(step.failure, null);
  assert.equal(step.write[0].method, 'session/create');
  assert.equal(step.write[0].params.mode, 'build', 'the fresh session is created in the mode asked for');
  assert.equal(protocol.resumeId, null, 'the dead id is dropped');
  assert.equal(protocol.remoteId, '');
  assert.equal(protocol.cancel().params.sessionId, '', 'nothing names the dead session any more');
  // `zcode.rs` tests `a_dead_resume_id_reports_the_lost_history`
  assert.equal(step.events.length, 0);
  assert.equal(step.status.length, 1);
  assert.ok(step.status[0].includes('without its history'), step.status[0]);
  // The fresh create answers like any other and runs the chain.
  step = protocol.receive({ id: ID_CREATE, result: snapshot() });
  assert.equal(step.events[0].type, 'session');
  assert.equal(step.write[0].method, 'session/subscribe');
  // A create's own error is never swallowed into another create.
  step = protocol.receive({ id: ID_CREATE, error: { code: -32004, message: `Session not found: ${SESSION}` } });
  assert.equal(step.failure, `Session not found: ${SESSION}`, "a fresh create's error must fail the run");
  assert.equal(step.write.length, 0);
  // Another code with the same words is a dead resume too (`Protocol::zcode`: the message is enough).
  const worded = createZCodeProtocol({ resumeId: 'sess_gone' });
  step = worded.receive({ id: ID_CREATE, error: { code: -32000, message: 'Session Not Found: sess_gone' } });
  assert.equal(step.write[0].method, 'session/create');

  // The same recovery through the process.
  const { driver, child } = start({ resumeSessionId: 'sess_gone' }, (zcode, frame) => {
    if (frame.method === 'session/resume') zcode.say({ id: 1, error: { code: -32004, message: 'Session not found: sess_gone' } });
    else server((run) => run.say(COMPLETED()))(zcode, frame);
  });
  const { events, outcome } = await collect(driver);
  assert.deepEqual(sent(child).map((frame) => frame.method), ['session/resume', 'session/create', 'session/setMode', 'session/subscribe', 'session/send']);
  assert.deepEqual(events.find((item) => item.type === 'session'), SESSION_EVENT, 'the session that answered is the fresh one');
  assert.deepEqual(driver.state.status, [LOST_HISTORY]);
  assert.equal(outcome.result.ok, true);
});

test('Recorded stream and tool frames drive the transcript', async () => {
  // `zcode.rs` tests `recorded_stream_and_tool_frames_drive_the_shared_transcript`
  const { driver, child } = start({}, server((zcode) => {
    zcode.say(event('model.streaming', { assistantMessageId: 'msg_a', delta: 'th', kind: 'reasoning_delta' }));
    zcode.say(event('model.streaming', { assistantMessageId: 'msg_a', delta: 'Hello', kind: 'text_delta' }));
    zcode.say(event('model.streaming', { assistantMessageId: 'msg_a', delta: ' world', kind: 'text_delta' }));
    zcode.say(event('tool.updated', { toolCallId: 'call_1', toolName: 'Bash', kind: 'started', readOnly: false }));
    zcode.say(event('tool.updated', { toolCallId: 'call_1', toolName: 'Bash', kind: 'result', result: { success: true, content: '(Bash completed with no output)' }, duration: 1275 }));
    zcode.say(COMPLETED());
  }));
  const { events, outcome } = await collect(driver);
  assert.equal(joined(events, 'text'), 'Hello world');
  assert.deepEqual(driver.state.status, ['Reasoning'], 'a reasoning stream is noted, not shown');
  assert.deepEqual(events, [
    SESSION_EVENT,
    { type: 'text', text: 'Hello' },
    { type: 'text', text: ' world' },
    { type: 'tool-start', callId: 'call_1', name: 'Bash', input: '' },
    { type: 'tool-end', callId: 'call_1', name: 'Bash', output: '(Bash completed with no output)', isError: false, error: '' },
    USAGE,
  ]);
  assert.deepEqual(outcome.result, OK);
  assert.deepEqual([driver.state.decoded, driver.state.textEvents, driver.state.toolCalls, driver.state.sessionId, driver.state.readerErrors], [6, 2, 1, SESSION, 0]);
  assert.deepEqual(driver.state.contextUsage, { usedTokens: 49067, contextWindow: 200000 });
  assert.equal(child.stdin.writable, false, 'the process is ended once the turn is over');
});

test('Tool snapshots: a scheduled call, a failing result, an error, and a replayed start', async () => {
  // The started and result frames are recorded in `zcode.rs` tests `recorded_stream_and_tool_frames_drive_the_shared_transcript`
  // and its permission fixtures. The scheduled and error frames and the failing result follow `Protocol::zcode_event`'s
  // other `tool.updated` arms, which have no recorded frame of their own.
  const { driver } = start({}, server((zcode) => {
    zcode.say(event('tool.updated', { toolCallId: 'call_1', toolName: 'Bash', kind: 'scheduled', input: { command: "printf 'ok' > out.txt" } }));
    zcode.say(event('tool.updated', { toolCallId: 'call_1', toolName: 'Bash', kind: 'started', readOnly: false }));
    zcode.say(event('tool.updated', { toolCallId: 'call_1', toolName: 'Bash', kind: 'result', result: { success: true, content: '(Bash completed with no output)' }, duration: 1275 }));
    zcode.say(event('tool.updated', { toolCallId: 'call_1', toolName: 'Bash', kind: 'started', readOnly: false }));
    zcode.say(event('tool.updated', { toolCallId: 'call_2', toolName: 'Bash', kind: 'result', result: { success: false, content: 'ls: no such file' } }));
    zcode.say(event('tool.updated', { toolCallId: 'call_3', toolName: 'Write', kind: 'error', error: 'EACCES: permission denied' }));
    zcode.say(COMPLETED());
  }));
  const { events, outcome } = await collect(driver);
  assert.deepEqual(events.filter((item) => item.type.startsWith('tool')), [
    { type: 'tool-start', callId: 'call_1', name: 'Bash', input: '{\n  "command": "printf \'ok\' > out.txt"\n}' },
    { type: 'tool-end', callId: 'call_1', name: 'Bash', output: '(Bash completed with no output)', isError: false, error: '' },
    // A result with no start before it still gets its card, as one completed call.
    { type: 'tool-start', callId: 'call_2', name: 'Bash', input: '' },
    { type: 'tool-end', callId: 'call_2', name: 'Bash', output: 'ls: no such file', isError: true, error: 'ls: no such file' },
    { type: 'tool-start', callId: 'call_3', name: 'Write', input: '' },
    { type: 'tool-end', callId: 'call_3', name: 'Write', output: 'EACCES: permission denied', isError: true, error: 'EACCES: permission denied' },
  ]);
  assert.equal(driver.state.toolCalls, 3, 'a start repeated with the same snapshot, or replayed after the result, is not another call');
  assert.equal(outcome.result.ok, true, 'a turn that only ran tools still ended well');
});

test('A completed turn finishes with its usage; a stale, failed or cancelled one is told apart', async () => {
  // `zcode.rs` tests `recorded_turn_completed_finishes_with_usage_and_reports_failures`
  let step = ready().receive(COMPLETED());
  assert.equal(step.done, true);
  assert.deepEqual(step.usage, { usedTokens: 49067, contextWindow: 200000 });
  assert.deepEqual(step.events, [USAGE]);

  // A stale completed frame from an earlier input never ends the run.
  const stale = event('turn.completed', { resultType: 'success', inputId: 'pandacode-9' });
  stale.params.payload.tokenCount = 1;
  step = ready().receive(stale);
  assert.equal(step.done, false);
  assert.equal(step.failure, null);
  assert.deepEqual([step.events.length, step.usage], [0, null]);

  const protocol = ready();
  protocol.receive(event('turn.failed', { error: '429 rate limited', turnPhase: 'model' }));
  assert.equal(protocol.receive(event('turn.completed', { resultType: 'error_during_execution', inputId: 'pandacode-1' })).failure, '429 rate limited', 'an errored turn must fail the run');
  assert.equal(protocol.receive(CANCELLED()).failure, 'ZCode run was stopped', 'a cancelled turn must fail the run');

  // `Protocol::zcode_event`: a turn that ran into one of ZCode's limits, and one that gave no reason (no recorded frame).
  for (const [resultType, error] of [
    ['error_max_turns', 'ZCode reached its turn limit'],
    ['error_max_budget', 'ZCode reached its budget limit'],
    ['error_max_tool_calls', 'ZCode reached its tool-call limit'],
    ['error_other', 'ZCode could not finish the response'],
  ]) {
    step = ready().receive(event('turn.completed', { resultType, inputId: 'pandacode-1' }));
    assert.equal(step.failure, error, resultType);
    assert.deepEqual([step.done, step.events.length, step.write.length], [false, 0, 0], 'a failed frame carries nothing else');
  }

  // Through the process: a turn that ends well is a success, with or without text.
  const done = await turn({}, server((zcode) => zcode.say(COMPLETED())));
  assert.deepEqual(done.events, [SESSION_EVENT, USAGE]);
  assert.deepEqual(done.result, OK);
  assert.deepEqual(done.state.usage, USAGE.usage);
  // The frame of `zcode.rs` tests `steered_messages_wait_for_the_next_turn`: no usage figure at all.
  const bare = await turn({}, server((zcode) => zcode.say(event('turn.completed', { resultType: 'success', inputId: 'pandacode-1' }))));
  assert.deepEqual(bare.events, [SESSION_EVENT], 'no usage figure: only the context occupancy is known');
  assert.deepEqual(bare.state.contextUsage, { usedTokens: 0, contextWindow: 200000 });
  assert.equal(bare.result.ok, true, 'a run that settled cleanly is a success, with or without text');
  // `turn.completed`'s `tokenCount` stands in when the frame carries no usage (no recorded frame).
  const tokens = await turn({}, server((zcode) => zcode.say(event('turn.completed', { tokenCount: 12, resultType: 'success', inputId: 'pandacode-1' }))));
  assert.deepEqual(tokens.state.contextUsage, { usedTokens: 12, contextWindow: 200000 });
  assert.equal(tokens.state.usage, null, 'a total alone is not a token account');

  // A failed turn ends the run with ZCode's own message.
  const failed = await turn({}, server((zcode) => {
    zcode.say(event('turn.failed', { error: '429 rate limited', turnPhase: 'model' }));
    zcode.say(event('turn.completed', { resultType: 'error_during_execution', inputId: 'pandacode-1' }));
  }));
  assert.deepEqual(failed.result, { id: 'turn-1', ok: false, error: '429 rate limited', cancelled: false, timedOut: false, sessionId: SESSION });
  assert.equal(failed.state.usage, null);
  // A turn ZCode cancelled on its own is a failure, not a run this driver stopped.
  const own = await turn({}, server((zcode) => zcode.say(CANCELLED())));
  assert.deepEqual([own.result.ok, own.result.error, own.result.cancelled], [false, 'ZCode run was stopped', false]);
  assert.deepEqual(own.state.status, [], 'nobody stopped it from here');
});

test('Permissions round-trip through the offered response, by way of the host', async () => {
  // `zcode.rs` tests `permissions_round_trip_through_the_offered_response`
  const asked = [];
  const { driver, child } = start({
    approve: async (request) => {
      asked.push(request);
      return asked.length === 1;
    },
  }, server((zcode) => {
    zcode.say(PERMISSION_1);
    zcode.say(PERMISSION_2);
    zcode.say(QUESTION);
    zcode.say(RUNTIME);
    setTimeout(() => zcode.say(COMPLETED()), 20);
  }));
  const { outcome } = await collect(driver);
  assert.deepEqual(asked, [
    { toolName: 'Bash', reason: 'High risk tools require explicit approval' },
    { toolName: 'Bash', reason: 'risk' },
  ]);
  assert.deepEqual([...replies(child).values()].sort(byId), [
    { id: 'perm_1', result: { decision: 'allow', reason: 'Approved once' } },
    // Falls back to a plain denial when only an allow is offered.
    { id: 'perm_2', result: { decision: 'deny', reason: 'Declined by the user' } },
    // Interactive questions decline for now; unknown reverse requests get -32601.
    { id: 'q_1', result: { action: 'decline', reason: 'PandaCode cannot answer interactive questions yet' } },
    { id: 'r_1', error: { code: -32601, message: 'Method not found' } },
  ].sort(byId));
  assert.equal(child.written.some((line) => line.includes('"jsonrpc"')), false);
  assert.equal(outcome.result.ok, true);

  // Without a host, or when it fails or refuses, the request is declined with the option the server offered.
  for (const approve of [undefined, async () => { throw new Error('no approval service'); }, async () => false]) {
    const run = start({ approve }, server((zcode) => {
      zcode.say(PERMISSION_1);
      setTimeout(() => zcode.say(COMPLETED()), 20);
    }));
    const { outcome: denied } = await collect(run.driver);
    assert.deepEqual(replies(run.child).get('perm_1'), { id: 'perm_1', result: { decision: 'deny', reason: 'Denied' } });
    assert.equal(denied.result.ok, true, 'a declined tool is not a failed turn');
  }
});

test('Full access answers policy requests with the offered once-allow', async () => {
  // `zcode.rs` tests `full_access_answers_policy_requests_with_the_offered_once_allow`
  const protocol = createZCodeProtocol({ cwd: '/tmp', mode: 'full' });
  protocol.initial();
  protocol.receive({ id: ID_CREATE, result: snapshot() });
  const step = protocol.receive(POLICY);
  assert.equal(step.approval, null, 'Full access does not prompt');
  assert.equal(step.write[0].result.decision, 'allow');
  assert.equal('permissionUpdates' in step.write[0].result, false, 'never a standing grant');
  assert.deepEqual(step.write[0], { id: 'perm_1', result: { decision: 'allow', reason: 'Approved once' } });

  const asked = [];
  const { driver, child } = start({
    sandbox: 'danger-full-access',
    approve: async (request) => {
      asked.push(request);
      return true;
    },
  }, server((zcode) => {
    zcode.say(POLICY);
    setTimeout(() => zcode.say(COMPLETED()), 20);
  }));
  const { outcome } = await collect(driver);
  assert.deepEqual(asked, [], 'Full access does not prompt');
  assert.deepEqual(replies(child).get('perm_1'), { id: 'perm_1', result: { decision: 'allow', reason: 'Approved once' } });
  assert.deepEqual(sent(child)[0].params.mode, 'yolo');
  assert.equal(outcome.result.ok, true);
});

test('cancel() sends session/stop, and the run settles through turn.completed', async () => {
  // `zcode.rs::stop` and `zcode.rs::stop_settled`; the cancelled frame is recorded in
  // `recorded_turn_completed_finishes_with_usage_and_reports_failures`.
  const { driver, child } = start({}, stopping(
    (zcode) => setTimeout(() => zcode.say(CANCELLED()), 20),
    (zcode) => zcode.say(event('model.streaming', { assistantMessageId: 'msg_a', delta: 'Hello', kind: 'text_delta' })),
  ));
  await tick(5);
  assert.equal(driver.cancel(), true);
  assert.deepEqual(sent(child).at(-1), zcodeStop(SESSION));
  assert.equal(driver.cancel(), false, 'a run is stopped once');
  const { events, outcome } = await collect(driver);
  assert.equal(joined(events, 'text'), 'Hello', 'what was said before the stop is kept');
  assert.deepEqual(outcome.result, STOPPED);
  assert.deepEqual(driver.state.status, ['Stopping agent']);
  assert.equal(driver.state.error, null);
  assert.equal(child.stdin.writable, false);
});

test('A stopped run drops what ZCode says on the way, and ends by EOF or when its grace runs out', async () => {
  // `providers.rs` run loop: a stopped run reads only `stop_settled`, and ends on EOF.
  const late = start({}, stopping((zcode) => {
    zcode.say(event('model.streaming', { assistantMessageId: 'msg_a', delta: 'late', kind: 'text_delta' }));
    zcode.say(event('turn.failed', { error: 'Interrupted by user', turnPhase: 'model' }));
    zcode.say(CANCELLED());
  }));
  await tick(5);
  late.driver.cancel();
  const first = await collect(late.driver);
  assert.equal(joined(first.events, 'text'), '', 'what arrives after the stop is not shown');
  assert.deepEqual(first.outcome.result, STOPPED);

  const exited = start({}, stopping((zcode) => setTimeout(() => zcode.exit(0), 10)));
  await tick(5);
  exited.driver.cancel();
  assert.deepEqual((await collect(exited.driver)).outcome.result, STOPPED);

  // A ZCode that never settles is ended when its grace runs out, and its tree after the turn.
  const silent = start({ stopGraceMs: 40, finishGraceMs: 60 }, server());
  const killed = [];
  silent.child.kill = (signal) => killed.push(signal);
  await tick(5);
  const before = Date.now();
  silent.driver.cancel();
  assert.deepEqual((await collect(silent.driver)).outcome.result, STOPPED);
  assert.ok(Date.now() - before >= 30, 'the run waits for its grace');
  assert.equal(silent.child.stdin.writable, false, 'stdin is closed as soon as the turn is over');
  assert.deepEqual(killed, [], 'the tree is ended after the finish grace, not at once');
  await tick(100);
  assert.deepEqual(killed, ['SIGKILL']);
});

test('The abort signal stops the turn, and its timeout is reported as one', async () => {
  const controller = new AbortController();
  const { driver, child } = start({ signal: controller.signal, stopGraceMs: 30 }, server((zcode) => {
    zcode.say(event('model.streaming', { assistantMessageId: 'msg_a', delta: 'Hello', kind: 'text_delta' }));
  }));
  await tick(5);
  controller.abort();
  assert.deepEqual(sent(child).at(-1), zcodeStop(SESSION));
  const { outcome } = await collect(driver);
  assert.deepEqual(outcome.result, STOPPED);
  assert.equal(driver.state.sessionId, SESSION, 'the session it opened is kept for a resume');

  // The time ran out: ZCode is asked to stop first.
  const timed = start({ timeoutMs: 30, stopGraceMs: 30 }, server());
  const { outcome: timeout } = await collect(timed.driver);
  assert.deepEqual(timeout.result, { id: 'turn-1', ok: false, error: 'timed out after 30ms', cancelled: false, timedOut: true, sessionId: SESSION });
  assert.deepEqual(sent(timed.child).at(-1), zcodeStop(SESSION));
  // A ZCode that settles the stop before the grace reports the same.
  const settled = start({ timeoutMs: 30 }, stopping((zcode) => zcode.say(CANCELLED())));
  assert.equal((await collect(settled.driver)).outcome.result.timedOut, true);
});

test('An error answer fails the turn with ZCode\'s own message, or asks for a sign-in', async () => {
  // The not-found message is recorded in `a_dead_resume_id_falls_back_to_a_fresh_create`; the other answers
  // follow `Protocol::zcode` (no recorded frame of their own).
  const refused = await collect(start({}, (zcode) => zcode.say({ id: 1, error: { code: -32004, message: `Session not found: ${SESSION}` } })).driver);
  assert.equal(refused.outcome.result.error, `Session not found: ${SESSION}`);
  const noSession = await collect(start({}, (zcode) => zcode.say({ id: 1, result: {} })).driver);
  assert.equal(noSession.outcome.result.error, 'ZCode did not return a session ID');
  const SIGN_IN = 'ZCode requires sign-in. Run `zcode` in a terminal and sign in, then send again.';
  for (const error of [{ code: -32000, message: 'Unauthorized', data: 'auth required' }, { code: -32000, message: 'No account found' }, { code: -32000, message: 'Please sign in' }]) {
    const run = await collect(start({}, (zcode) => zcode.say({ id: 1, error })).driver);
    assert.equal(run.outcome.result.error, SIGN_IN, error.message);
  }
  // A later error answer (the prompt's own) fails the turn the same way, and keeps the session it opened.
  const late = await collect(start({}, server((zcode) => zcode.say({ id: 6, error: { code: -32000, message: 'Workspace is closed' } }))).driver);
  assert.deepEqual(late.outcome.result, { id: 'turn-1', ok: false, error: 'Workspace is closed', cancelled: false, timedOut: false, sessionId: SESSION });
});

test('A process that exits early, or cannot start, is reported', async () => {
  // `providers.rs` run loop ("Agent exited before completing its response") and `providers/diagnostics.rs::failure`.
  const noisy = await collect(start({}, (zcode) => {
    setTimeout(() => {
      zcode.stderr.emit('data', 'ZCode 0.18.0\nwarn: experimental\nError: session store unavailable\n');
      zcode.exit(1);
    }, 10);
  }).driver);
  // The last line that names a cause follows the error, and never hides behind warnings.
  assert.match(noisy.outcome.result.error, /^Agent exited before completing its response \(exit code 1\)\nError: session store unavailable\nDetails:\n/);
  assert.equal(noisy.outcome.result.ok, false);

  const quiet = await collect(start({}, (zcode) => {
    setTimeout(() => {
      zcode.stderr.emit('data', 'no provider configured\n');
      zcode.exit(1);
    }, 10);
  }).driver);
  assert.equal(quiet.outcome.result.error, 'Agent exited before completing its response (exit code 1)\nDetails:\nno provider configured');

  // A credential on stderr is not repeated in the error (`diagnostics.rs::clean`).
  const secret = await collect(start({}, (zcode) => {
    setTimeout(() => {
      zcode.stderr.emit('data', 'Error: login failed\nAPI_KEY=sk-secret\n');
      zcode.exit(2);
    }, 10);
  }).driver);
  assert.equal(secret.outcome.result.error, 'Agent exited before completing its response (exit code 2)\nError: login failed\nDetails:\nError: login failed\n[Credential detail omitted]');

  const failing = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { writable: true, write() {}, end() {} };
    queueMicrotask(() => child.emit('error', new Error('spawn zcode ENOENT')));
    return child;
  };
  const lost = await collect(startZCodeTurn({ id: 'turn-1', prompt: 'hello', cwd: '/tmp', spawnImpl: failing, platform: 'linux' }));
  assert.deepEqual(lost.outcome.result, { id: 'turn-1', ok: false, error: 'Could not start ZCode: spawn zcode ENOENT', cancelled: false, timedOut: false });
});

test('A startup that stalls is cut off: a step per frame, within a ceiling', async () => {
  // `providers.rs`: `STARTUP_STEP`, `STARTUP_LIMIT` and `startup_timeout_error`.
  const never = await turn({ startupStepMs: 30 }, () => {});
  assert.match(never.result.error, /^Agent initialization timed out after 0 s: the agent never answered after it was launched\. A first run or a busy computer can be this slow, so send again\. If it keeps happening, check the CLI's login and configuration in a terminal\.$/);
  // The create was answered; nothing after it.
  const stalled = await turn({ startupStepMs: 30 }, (zcode, frame) => {
    if (frame.method === 'session/create') zcode.say({ id: 1, result: snapshot() });
  });
  assert.match(stalled.result.error, /^Agent initialization timed out after 0 s: the agent stopped answering while its session was opening\./);
  // The run that never answered decoded nothing, so the engine may still read the raw output; the stalled one had its session event.
  assert.deepEqual([never.state.decoded, never.state.sessionId], [0, null]);
  assert.deepEqual([stalled.state.decoded, stalled.state.sessionId], [1, SESSION]);

  // Any frame renews the step, and the ceiling ends a chatty startup that never reaches the prompt.
  const chatty = start({ startupStepMs: 80, startupLimitMs: 1000 }, (zcode, frame) => {
    if (frame.method === 'session/create') zcode.say({ id: 1, result: snapshot() });
  });
  const chatter = setInterval(() => chatty.child.say(event('unknown.kind', {})), 30);
  const before = Date.now();
  const { outcome } = await collect(chatty.driver);
  clearInterval(chatter);
  assert.ok(Date.now() - before >= 900, 'the step timer alone would have ended it at 80 ms');
  assert.match(outcome.result.error, /^Agent initialization timed out after 1 s: /);
});

test('A repeated answer does not send the chain or the prompt again', async () => {
  // A server that repeats itself (no recorded frame): one prompt per turn, as in `pi-rpc-driver.js`.
  const { driver, child } = start({ model: 'zcproxy/GLM-5.3', effort: 'high' }, server((zcode) => {
    zcode.say({ id: ID_SUBSCRIBE, result: { eventSeq: 0, events: [] } });
    zcode.say({ id: ID_CREATE, result: snapshot() });
    zcode.say({ id: ID_SUBSCRIBE, result: { eventSeq: 0, events: [] } });
    // The prompt's own answer: `{"id": 7, "result": {"accepted": true}}` in `steered_messages_wait_for_the_next_turn`, here for the first prompt.
    zcode.say({ id: 6, result: { accepted: true } });
    zcode.say(COMPLETED());
  }));
  const { events, outcome } = await collect(driver);
  assert.deepEqual(sent(child).map((frame) => frame.method), [
    'session/create', 'session/setMode', 'session/setModel', 'session/setThoughtLevel', 'session/subscribe', 'session/send',
  ]);
  assert.deepEqual(events.filter((item) => item.type === 'session'), [SESSION_EVENT]);
  assert.deepEqual(outcome.result, OK);
});

test('handleRequest answers the server first; a method it leaves takes the driver\'s own answer', async () => {
  // The question and the runtime request are recorded in `permissions_round_trip_through_the_offered_response`;
  // a host that answers them has no counterpart in the reference, which declines the question.
  const { driver, child } = start({
    approve: async () => true,
    handleRequest: (method) => {
      if (method === 'interaction/requestUserInput') return { action: 'accept', answers: {} };
      if (method === 'session/requestRuntimePreferences') return Promise.resolve({ theme: 'dark' });
      if (method === 'session/explode') throw new Error('boom');
      return undefined;
    },
  }, server((zcode) => {
    zcode.say(QUESTION);
    zcode.say(RUNTIME);
    zcode.say({ id: 'x_1', method: 'session/explode', params: {} });
    zcode.say(PERMISSION_1);
    setTimeout(() => zcode.say(COMPLETED()), 20);
  }));
  const { outcome } = await collect(driver);
  assert.deepEqual([...replies(child).values()].sort(byId), [
    { id: 'q_1', result: { action: 'accept', answers: {} } },
    { id: 'r_1', result: { theme: 'dark' } },
    { id: 'x_1', error: { code: -32601, message: 'Method not found' } },
    { id: 'perm_1', result: { decision: 'allow', reason: 'Approved once' } },
  ].sort(byId));
  assert.equal(driver.state.handlerErrors, 1);
  assert.equal(outcome.result.ok, true);
});

test('The catalog is read from a create snapshot, and its effort values are validated first', () => {
  // `zcode.rs` tests `parse_models_reads_labels_efforts_and_context_windows`
  const models = parseModels(snapshot());
  assert.equal(models.length, 2);
  assert.deepEqual(models[0], { id: 'default', name: 'Default', description: 'Use the model configured in the CLI', reasoningEfforts: [], defaultReasoningEffort: null, contextWindow: null });
  assert.equal(models[1].id, 'zcproxy/GLM-5.3');
  assert.equal(models[1].name, 'zcproxy/GLM-5.3');
  assert.equal(models[1].description, 'OmniRouter');
  assert.equal(models[1].contextWindow, 200000);
  assert.deepEqual(models[1].reasoningEfforts.map((effort) => effort.id), ['low', 'high', 'max']);
  assert.equal(models[1].defaultReasoningEffort, 'max');
  const broken = snapshot();
  broken.settings.model = 'not-a-catalog';
  assert.throws(() => parseModels(broken), /Invalid ZCode model catalog/);

  // `zcode.rs` tests `catalog_effort_values_are_validated_before_use`
  const mixed = applied('settings.model.available.0.reasoning.levels', [{ label: 'no value' }, { value: '高' }, { value: 'with space' }, { value: 'max' }]);
  mixed.settings.model.available[0].reasoning.defaultLevel = '高';
  const catalog = parseModels(mixed);
  assert.deepEqual(catalog[1].reasoningEfforts.map((effort) => effort.id), ['max']);
  assert.equal(catalog[1].defaultReasoningEffort, null);
});

test('Previews are cut where the reference cuts them', () => {
  // `providers.rs::content_preview`, `preview_json` and `limited`
  assert.equal(contentPreview('(Bash completed with no output)'), '(Bash completed with no output)');
  assert.deepEqual(contentPreview(['a', 'b']), 'a\nb');
  // Only a block typed `content` is opened; an untyped object is named, not shown.
  assert.deepEqual(contentPreview({ type: 'content', content: [{ type: 'text', text: 'saved' }] }), 'saved');
  assert.equal(contentPreview({ content: [{ type: 'text', text: 'saved' }] }), '[Non-text content omitted]');
  assert.equal(contentPreview({ type: 'resource', resource: { text: 'file' } }), 'file');
  assert.equal(contentPreview({ type: 'resource', resource: { blob: 'AAA' } }), '[Binary resource omitted]');
  assert.equal(contentPreview({ type: 'image', data: 'AAA' }), '[Non-text content omitted]');
  assert.equal(contentPreview(null), '');
  const cut = contentPreview('x'.repeat(9000));
  assert.equal(cut.length, 8192, 'a tool output is cut at the reference bound');
  assert.ok(cut.endsWith('\n[Preview truncated]'));
  // A cut never ends inside a character.
  assert.equal(Array.from(contentPreview('🦀'.repeat(5000))).length, 2043 + 20);
  assert.equal(previewJson({ path: 'a', command: 'ls', nested: { deep: 1 } }), '{\n  "command": "ls",\n  "path": "a",\n  "nested": {\n    "deep": 1\n  }\n}');
  assert.equal(previewJson(['a']), '[\n  "a"\n]');
  assert.equal(previewJson('plain'), 'plain');
  assert.equal(previewJson(null), '');
  assert.equal(previewJson(undefined), '');
});

test('The launch, the environment and an effort ZCode cannot take', async () => {
  const inherited = 'ZCODE_DRIVER_INHERITED';
  process.env[inherited] = '1';
  process.env.GONE = 'x';
  try {
    const { driver, child } = start({
      launch: { command: 'electron', args: ['/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs', 'app-server'], env: { BUNDLED: '1' } },
      env: { OWN: '1' },
      envRemove: ['GONE'],
    }, server((zcode) => zcode.say(COMPLETED())));
    const { outcome } = await collect(driver);
    assert.equal(child.command, 'electron');
    assert.deepEqual(child.args, ['/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs', 'app-server']);
    assert.deepEqual([child.options.env.BUNDLED, child.options.env.OWN, child.options.env[inherited]], ['1', '1', '1'], "the caller's variables are added to the inherited environment");
    assert.equal('GONE' in child.options.env, false);
    assert.equal(outcome.result.ok, true);
  } finally {
    delete process.env[inherited];
    delete process.env.GONE;
  }

  // `providers.rs` refuses an effort the provider cannot take before anything starts.
  const refused = start({ effort: 'very high' }, server((zcode) => zcode.say(COMPLETED())));
  assert.equal(refused.child, undefined, 'nothing was started');
  assert.deepEqual((await collect(refused.driver)).outcome.result, { id: 'turn-1', ok: false, error: 'Unsupported reasoning effort for this provider', cancelled: false, timedOut: false });
  assert.equal(refused.driver.cancel(), false);
});

/* ------------------------------------------- what ZCode 0.18 adds to the recorded protocol */

/** Recorded from ZCode 0.18.0 (2026-11-25) with a session that has no model: the turn fails before a model answers. */
const NO_MODEL_ERROR = () => ({
  method: 'session/event',
  params: {
    deliveryKind: 'desktop-continuous', eventId: 'evt_0134ad09-c03e-4e09-a40e-eb1ee86aa5c6', seq: 3, sessionId: SESSION,
    payload: {
      error: {
        type: 'unknown_error', attribution: { retryable: false, highspeedCardId: null },
        code: 'CONFIGURATION_ERROR', message: 'Select a model before continuing',
        detail: 'Model creation failed', underlyingErrorMessage: 'Select a model before continuing',
        stack: 'Error: Model creation failed\n    at createCoreError (zcode.cjs:130:2875)',
      },
      turnPhase: 'model_creation', inputId: 'pandacode-1',
    },
  },
});
/** Same recording: the state frame that ends the prompt. No `turn.completed` follows it. */
const PROMPT_FAILED = (sessionId = SESSION) => ({
  method: 'state.updated',
  params: {
    patch: { mode: { current: 'edit' }, model: { available: [] }, permission: { mode: 'edit' }, thoughtLevel: { available: [], enabled: false } },
    reason: 'prompt_failed', revision: 2, scope: 'session', sessionId, type: 'state.updated',
  },
});
/** Same recording: how a request is answered while the session restarts. */
const NOT_READY_ERROR = { code: -32004, data: { code: 'runtimeNotReady' }, message: 'Session runtime is not ready' };
const LIFECYCLE = (state, sessionId = SESSION) => ({ method: 'session/lifecycle/changed', params: { sessionId, state, generation: 1, revision: 3, lastError: null } });

test('A prompt that fails before a model answers ends the run with ZCode\'s message, not with a timeout', async () => {
  // The run used to wait for the `turn.completed` that 0.18 never sends here, until its time ran out.
  const { driver } = start({ timeoutMs: 3000 }, server((zcode) => {
    zcode.say(event('', { input: 'hello', inputId: 'pandacode-1', messageId: 'msg_1', turnNumber: 0 }));
    zcode.say({ method: 'computer-use/operation-event', params: { eventId: 'evt_0134ad09', sequenceNumber: 3, sessionId: SESSION, timestamp: 1, kind: 'turn-failed', turnId: 'turn_bcb896b0' } });
    zcode.say(NO_MODEL_ERROR());
    zcode.say(PROMPT_FAILED());
  }));
  const { events, outcome } = await collect(driver);
  assert.deepEqual(outcome.result, { id: 'turn-1', ok: false, error: 'Select a model before continuing', cancelled: false, timedOut: false, sessionId: SESSION });
  assert.deepEqual(events.map((one) => one.type), ['session'], 'nothing of a reply was made up');

  // With no error held, the run still ends, as a turn that did not succeed.
  const bare = await collect(start({ timeoutMs: 3000 }, server((zcode) => zcode.say(PROMPT_FAILED()))).driver);
  assert.equal(bare.outcome.result.error, 'ZCode could not finish the response');
  assert.equal(bare.outcome.result.timedOut, false);
});

test('A failure of another input, of another session, or before the prompt is not this run\'s', async () => {
  // An error event that names another input is a late frame of an earlier turn: it is not held.
  const late = { ...NO_MODEL_ERROR(), params: { ...NO_MODEL_ERROR().params, payload: { ...NO_MODEL_ERROR().params.payload, inputId: 'pandacode-9' } } };
  const other = await collect(start({ timeoutMs: 3000 }, server((zcode) => { zcode.say(late); zcode.say(PROMPT_FAILED()); })).driver);
  assert.equal(other.outcome.result.error, 'ZCode could not finish the response');
  assert.equal(other.outcome.result.timedOut, false);

  // The prompt's own state frame of another session leaves the run going.
  const stranger = await turn({}, server((zcode) => { zcode.say(PROMPT_FAILED('sess_8c1f0d52-4c0b-4c6a-9a7d-1f0f2c3d4e5f')); zcode.say(COMPLETED()); }));
  assert.deepEqual(stranger.result, OK);

  // Before the prompt is out (while the session opens) the same frame means nothing yet.
  const early = await turn({}, (zcode, frame) => {
    server((z) => z.say(COMPLETED()))(zcode, frame);
    if (frame.method === 'session/create') zcode.say(PROMPT_FAILED());
  });
  assert.deepEqual(early.result, OK);
});

test('A request the session could not take yet is asked again, as it was, once the session is ready', async () => {
  // Protocol level: the subscribe is held, not failed.
  const { protocol } = created();
  const step = protocol.receive({ id: ID_SUBSCRIBE, error: NOT_READY_ERROR });
  assert.equal(step.failure, null);
  assert.equal(step.notReady, true);
  assert.equal(protocol.held.method, 'session/subscribe');
  // Another session's readiness, or a session that is starting, is not this one's.
  assert.deepEqual(protocol.receive(LIFECYCLE('ready', 'sess_other')).write, []);
  assert.deepEqual(protocol.receive(LIFECYCLE('starting')).write, []);
  assert.equal(protocol.receive(LIFECYCLE('ready')).write[0], protocol.held, 'the very frame goes out again');
  const again = protocol.receive({ id: ID_SUBSCRIBE, error: NOT_READY_ERROR });
  assert.equal(again.failure, null, 'asked again and still not ready: it keeps waiting');
  // Any other answer for the held request ends the wait.
  assert.equal(subscribeAcked(protocol).write[0].method, 'session/send');
  assert.equal(protocol.held, null);

  // Through the run: create answered, subscribe not ready, ready again, the turn completes.
  let asks = 0;
  const { driver, child } = start({ notReadyRetryMs: 200, notReadyRetries: 20 }, (zcode, frame) => {
    if (frame.method === 'session/subscribe') {
      asks += 1;
      if (asks === 1) {
        zcode.say({ id: 4, error: NOT_READY_ERROR });
        setTimeout(() => zcode.say(LIFECYCLE('ready')), 20);
        return;
      }
    }
    server((z) => z.say(COMPLETED()))(zcode, frame);
  });
  const { outcome } = await collect(driver);
  assert.deepEqual(outcome.result, OK);
  assert.equal(asks, 2, 'asked once more');
  assert.deepEqual(sent(child).filter((frame) => frame.method === 'session/subscribe').map((frame) => frame.id), [4, 4], 'the same request, as it was');
  assert.deepEqual(sent(child).filter((frame) => frame.method === 'session/send').map((frame) => frame.id), [6], 'the prompt went out once');

  // Without a readiness frame the run asks again by itself.
  let unready = 0;
  const ticking = await turn({ notReadyRetryMs: 5, notReadyRetries: 20 }, (zcode, frame) => {
    if (frame.method === 'session/subscribe') {
      unready += 1;
      if (unready <= 3) { zcode.say({ id: 4, error: NOT_READY_ERROR }); return; }
    }
    server((z) => z.say(COMPLETED()))(zcode, frame);
  });
  assert.deepEqual(ticking.result, OK);
  assert.equal(unready, 4);

  // It gives up after its bound, with ZCode's own message.
  let endless = 0;
  const worn = await collect(start({ notReadyRetryMs: 5, notReadyRetries: 3 }, (zcode, frame) => {
    if (frame.method === 'session/subscribe') {
      endless += 1;
      zcode.say({ id: 4, error: NOT_READY_ERROR });
      return;
    }
    server()(zcode, frame);
  }).driver);
  assert.equal(worn.outcome.result.error, 'Session runtime is not ready: the session did not become ready again');
  assert.equal(endless, 4, 'the first ask and three more');
});

test('The prompt itself can meet a session that is not ready, and is then asked again', async () => {
  let prompts = 0;
  const { driver, child } = start({ notReadyRetryMs: 5, notReadyRetries: 20 }, (zcode, frame) => {
    if (frame.method === 'session/send') {
      prompts += 1;
      if (prompts === 1) { zcode.say({ id: frame.id, error: NOT_READY_ERROR }); return; }
      zcode.say({ id: frame.id, result: { accepted: true, sessionId: SESSION, stateRevision: 1 } });
      zcode.say(COMPLETED());
      return;
    }
    server()(zcode, frame);
  });
  const { outcome } = await collect(driver);
  assert.deepEqual(outcome.result, OK);
  assert.deepEqual(sent(child).filter((frame) => frame.method === 'session/send').map((frame) => [frame.id, frame.params.inputId]), [[6, 'pandacode-1'], [6, 'pandacode-1']], 'the same prompt, not a second one');
});

test('A native command reaches ZCode as the exact session/send content', async () => {
  // `zcode.rs::zcode_prompt`: the prompt is `params.content`, unchanged; ZCode's
  // app-server resolves a leading custom command from that text.
  const prompt = '/local-brief  ARG with\ttabs\n  and lines ';
  const agent = start({ prompt }, server((child) => child.say(COMPLETED())));
  const { outcome } = await collect(agent.driver);
  assert.deepEqual(outcome.result, OK);
  assert.deepEqual(sent(agent.child).filter((frame) => frame.method === 'session/send'), [{
    id: 6,
    method: 'session/send',
    params: { sessionId: SESSION, content: prompt, inputId: 'pandacode-1' },
  }]);
});

/* ------------------------------------------------------------------ steering */

/** The steer events of a step or a run as `(id, status, mode)`. */
const steerEvents = (source) => (source.events ?? source).filter((event) => event.type === 'steer').map((event) => [event.id, event.status, event.mode]);
const promptsSent = (child) => sent(child).filter((frame) => frame.method === 'session/send');

test('A steer for ZCode is held, and goes out as the next prompt of the session when the turn ends', () => {
  // steering.rs `steer` for "zcode" takes `accept(.., "next-turn")`: a busy ZCode session queues a `session/send`
  // server-side, but the queue's delivery is not observable enough to report live. `steer_turn_end` then
  // `next_steered_turn` sends what waited through `zcode.rs::zcode_prompt`.
  const protocol = ready();
  protocol.steer('s1', 'use the parser');
  protocol.steer('s2', 'and add tests');
  assert.equal(protocol.steerCount(), 2);
  // The opening prompt's completion does not end the run: the held steers are the next prompt of this session.
  const step = protocol.receive(COMPLETED());
  assert.equal(step.done, false, 'the run waits for the steered turn');
  assert.deepEqual(step.write.map((frame) => [frame.method, frame.id, frame.params.inputId, frame.params.sessionId]),
    [['session/send', 7, 'pandacode-2', SESSION]]);
  assert.equal(step.write[0].params.content, 'use the parser\n\nand add tests');
  assert.deepEqual(steerEvents(step), [['s1', 'delivered', 'next-turn'], ['s2', 'delivered', 'next-turn']]);
  assert.deepEqual(step.events.filter(({ boundary }) => boundary).map(({ id }) => id), ['s1', 's2']);
  // A late frame for the first input is not this turn's; the steered turn's own completion ends the run.
  assert.equal(protocol.receive(COMPLETED()).done, false, 'the first input\'s frame is late');
  const second = COMPLETED();
  second.params.payload.inputId = 'pandacode-2';
  assert.equal(protocol.receive(second).done, true);
  // A turn that failed or was cancelled reports what it held, once.
  const failed = ready();
  failed.steer('lost', 'never sent');
  assert.equal(failed.receive(CANCELLED()).failure !== null, true);
  assert.deepEqual(steerEvents(failed.steersEnded()), [['lost', 'failed', 'next-turn']]);
  assert.deepEqual(failed.steersEnded().events, []);
});

test('A native command held for ZCode keeps its exact text as the next session/send', () => {
  // `steering.rs` holds a ZCode steer for the next prompt; the command text
  // travels as one content string, so the app-server can resolve it again.
  const protocol = ready();
  protocol.steer('cmd', '/local-brief ARG\nsecond line');
  const step = protocol.receive(COMPLETED());
  assert.equal(step.write[0].method, 'session/send');
  assert.equal(step.write[0].params.content, '/local-brief ARG\nsecond line');
  assert.deepEqual(steerEvents(step), [['cmd', 'delivered', 'next-turn']]);
});

test('A steer reaches a running ZCode turn as its next prompt, and steers are validated', async () => {
  const agent = start({}, server((child, frame) => {
    // The opening prompt is not completed until the test says so; the steered turn ends at once.
    if (frame.params.inputId === 'pandacode-2') {
      const done = COMPLETED();
      done.params.payload.inputId = 'pandacode-2';
      child.say(done);
    }
  }));
  const run = collect(agent.driver);
  const deadline = Date.now() + 5000;
  while (promptsSent(agent.child).length === 0) {
    if (Date.now() > deadline) assert.fail('the prompt was not sent');
    await tick(5);
  }
  // One steer: the opening turn ends, and the steered turn runs at once in the same process.
  assert.deepEqual(agent.driver.steer({ id: 's1', text: '  use the parser  ' }), { ok: true, mode: 'next-turn' });
  assert.equal(promptsSent(agent.child).length, 1, 'nothing is sent into the running turn');
  agent.child.say(COMPLETED());
  const { events, outcome } = await run;
  assert.deepEqual([outcome.result.ok, outcome.result.cancelled], [true, false]);
  assert.deepEqual(promptsSent(agent.child).map((frame) => frame.params.content), ['hello', 'use the parser']);
  assert.deepEqual(steerEvents(events), [['s1', 'pending', 'next-turn'], ['s1', 'delivered', 'next-turn']]);
  assert.deepEqual(agent.driver.steer({ id: 'late', text: 'too late' }), { ok: false, error: 'The turn is over; the message stays queued.' });

  // The bound: `MAX_STEERS` wait, and the next is refused; a stopped run reports each it held as failed.
  const crowded = start({}, server());
  const stopped = collect(crowded.driver);
  const limit = Date.now() + 5000;
  while (promptsSent(crowded.child).length === 0) {
    if (Date.now() > limit) assert.fail('the prompt was not sent');
    await tick(5);
  }
  const write = /Write a steering message under 16 MiB\./;
  assert.match(crowded.driver.steer({ id: 'a', text: '   ' }).error, write);
  assert.match(crowded.driver.steer({ id: 'a', text: 'x'.repeat(16 * 1024 * 1024 + 1) }).error, write);
  for (let n = 0; n < 16; n += 1) assert.deepEqual(crowded.driver.steer({ id: String(n), text: `steer ${n}` }), { ok: true, mode: 'next-turn' });
  assert.match(crowded.driver.steer({ id: 'over', text: 'one more' }).error, /Too many steering messages are waiting; the message stays queued\./);
  crowded.child.say(CANCELLED());
  const cut = await stopped;
  // A turn ZCode cancelled on its own is a failed run, in the reference's words.
  assert.deepEqual([cut.outcome.result.ok, cut.outcome.result.error], [false, 'ZCode run was stopped']);
  const ids = new Array(16).fill(0).map((_, n) => String(n));
  assert.deepEqual(steerEvents(cut.events), [...ids.map((id) => [id, 'pending', 'next-turn']), ...ids.map((id) => [id, 'failed', 'next-turn'])]);
});
