import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { getAgent } from '../src/catalog.js';
import { withDrivers } from '../src/runner-drivers.js';
import {
  CODEX_NO_THREAD_LIMIT,
  codexAppServerArgs,
  codexNotificationEvents,
  codexPermissions,
  codexSandboxPolicy,
  createCodexProtocol,
  startCodexAppServerTurn,
} from '../src/codex-appserver-driver.js';
import { VERSION } from '../src/version.js';

/*
 * Frames are transcribed from PandaCode's `providers/codex_stream_tests.rs` and
 * from the codex tests of `providers.rs`; each test names the one it quotes.
 * No test starts a real Codex: the app-server is scripted below.
 */

const THREAD = 'main';
const TURN = 'turn-main';
const WORKSPACE_CREDITS = 'Your workspace is out of credits. Ask your workspace owner to refill in order to continue.';

/** codex_stream_tests.rs `item`: an `agentMessage` item of the main turn. */
const message = (method, id, phase, text) => ({
  method,
  params: { threadId: THREAD, turnId: TURN, item: { type: 'agentMessage', id, phase, text } },
});

/** codex_stream_tests.rs `delta`. */
const delta = (id, text) => ({
  method: 'item/agentMessage/delta',
  params: { threadId: THREAD, turnId: TURN, itemId: id, delta: text },
});

const turnCompleted = (status = 'completed', threadId = THREAD, turnId = TURN) => ({
  method: 'turn/completed',
  params: { threadId, turn: { id: turnId, status } },
});

const turnStarted = (threadId = THREAD, turnId = TURN) => ({
  method: 'turn/started',
  params: { threadId, turn: { id: turnId } },
});

/** The usage snapshot of `usage_uses_current_context_not_cumulative_cost_or_subagent_tokens`, with the token buckets Codex reports. */
const TOKEN_USAGE = {
  last: { inputTokens: 1000, cachedInputTokens: 600, outputTokens: 40, reasoningOutputTokens: 10, totalTokens: 1040 },
  total: { inputTokens: 5000, cachedInputTokens: 2000, outputTokens: 300, reasoningOutputTokens: 50, totalTokens: 5300 },
  modelContextWindow: 200000,
};
const USAGE_EVENT = {
  type: 'usage',
  usage: { inputTokens: 3000, outputTokens: 300, cacheReadTokens: 2000, totalTokens: 5300 },
};

/** codex_stream_tests.rs `protocol`: the main thread and its turn are already known. */
function protocol(extra = {}) {
  const p = createCodexProtocol({ resumeSessionId: THREAD, cwd: '/tmp/selected-project', prompt: 'Explain this project', ...extra });
  p.turnId = TURN;
  return p;
}

const read = (p, frame) => codexNotificationEvents(frame.method, frame.params, p);

/* --------------------------------------------------------- the launch and the policy */

const PLAIN = ['app-server', '--enable', 'goals'];
const LIFTED = [...PLAIN, '-c', CODEX_NO_THREAD_LIMIT];

/** A file system for the thread-limit rule: `home/` is `$CODEX_HOME`, `project/` the working directory. */
function configFiles(files, options = {}) {
  const reads = [];
  const readFileSync = (file) => {
    reads.push(file);
    if (!Object.hasOwn(files, file)) throw new Error('ENOENT');
    return files[file];
  };
  const home = path.resolve('fixtures', 'home');
  const project = path.resolve('fixtures', 'project');
  const args = codexAppServerArgs({ cwd: project, env: { CODEX_HOME: home }, platform: 'linux', readFileSync, ...options });
  return { args, reads, home, project };
}

const homeConfig = (text) => ({ [path.resolve('fixtures', 'home', 'config.toml')]: text });
const projectConfig = (text) => ({ [path.resolve('fixtures', 'project', '.codex', 'config.toml')]: text });

test('codex launches without its thread limit unless the user set one', () => {
  // providers.rs `codex_launches_without_its_thread_limit_unless_the_user_set_one`
  assert.deepEqual(configFiles({}).args, LIFTED);
  assert.deepEqual(configFiles({ ...homeConfig('model = "x"\n[agents]\nmax_depth = 2\n'), ...projectConfig('') }).args, LIFTED);
  assert.deepEqual(configFiles(homeConfig('not toml [')).args, LIFTED, 'Codex reports a broken config itself');
  assert.deepEqual(configFiles(homeConfig('[agents]\nmax_concurrent_threads_per_session = 3\n')).args, PLAIN);
  assert.deepEqual(configFiles(homeConfig('[agents]\nmax_threads = 3\n')).args, PLAIN, 'its older name');
  assert.deepEqual(configFiles({ ...homeConfig(''), ...projectConfig('[agents]\nmax_threads = 3\n') }).args, PLAIN, "a project's config");

  // The limit reads the same however TOML spells the table.
  assert.deepEqual(configFiles(homeConfig('model = "x"\nagents.max_threads = 4\n')).args, PLAIN, 'dotted keys');
  assert.deepEqual(configFiles(homeConfig('agents = { max_threads = 4 }\n')).args, PLAIN, 'an inline table');
  assert.deepEqual(configFiles(homeConfig('[ agents ]\n"max_threads" = 4 # comment\n')).args, PLAIN);
  assert.deepEqual(configFiles(homeConfig('[tools]\nname = "[agents]"\nmax_threads = 1\n')).args, LIFTED, 'inside a string');
  assert.deepEqual(configFiles(homeConfig('[[agents]]\nmax_threads = 3\n')).args, LIFTED, 'an array of tables is not the table');
  assert.deepEqual(configFiles(homeConfig('[[unrelated]]\nfoo = "bar"\n[agents]\nmax_threads = 3\n')).args, PLAIN);
  assert.deepEqual(configFiles(homeConfig('agents = [{ max_threads = 3 }]\n')).args, LIFTED);

  // The home this launch uses: $CODEX_HOME, else ~/.codex; then the project's .codex.
  const first = configFiles(homeConfig('[agents]\nmax_threads = 3\n'));
  assert.deepEqual(first.reads, [path.join(first.home, 'config.toml')], 'the project is not read once the home sets it');
  assert.deepEqual(first.reads[0], path.join(first.home, 'config.toml'));
  assert.deepEqual(configFiles({}).reads, [path.join(first.home, 'config.toml'), path.join(first.project, '.codex', 'config.toml')]);
  const own = path.resolve('fixtures', 'own-home');
  assert.deepEqual(
    configFiles({ [path.join(own, 'config.toml')]: '[agents]\nmax_threads = 3\n' }, { configDir: own }).args,
    PLAIN,
  );
  const fromEnv = configFiles(
    { [path.join(own, 'config.toml')]: '[agents]\nmax_threads = 3\n' },
    { env: { HOME: first.home, CODEX_HOME: own } },
  );
  assert.deepEqual(fromEnv.args, PLAIN);
  assert.deepEqual(fromEnv.reads[0], path.join(own, 'config.toml'));
  // Without $CODEX_HOME it is the user's own ~/.codex: HOME here, USERPROFILE on Windows.
  const dotCodex = path.join(own, '.codex', 'config.toml');
  const byHome = configFiles({ [dotCodex]: '[agents]\nmax_threads = 3\n' }, { env: { CODEX_HOME: '', HOME: own } });
  assert.deepEqual([byHome.args, byHome.reads[0]], [PLAIN, dotCodex]);
  const windows = configFiles(
    { [dotCodex]: '[agents]\nmax_threads = 3\n' },
    { platform: 'win32', env: { CODEX_HOME: '', USERPROFILE: own, HOME: first.home } },
  );
  assert.deepEqual([windows.args, windows.reads[0]], [PLAIN, dotCodex], 'USERPROFILE is the home on Windows');
});

test('Codex auxiliary threads are ephemeral without changing ordinary or resumed thread requests', () => {
  const auxiliary = createCodexProtocol({ ephemeral: true, prompt: 'Title only' });
  const started = auxiliary.receive({ id: 1, result: {} }).write[1];
  assert.equal(started.method, 'thread/start');
  assert.equal(started.params.ephemeral, true);
  const ordinary = createCodexProtocol({ prompt: 'A conversation' }).receive({ id: 1, result: {} }).write[1];
  assert.equal(ordinary.params.ephemeral, undefined);
  const resumed = createCodexProtocol({ ephemeral: true, resumeSessionId: THREAD, prompt: 'Keep going' });
  const goal = resumed.receive({ id: 1, result: {} }).write[1];
  const load = resumed.receive({ id: goal.id, result: { goal: null } }).write[0];
  assert.equal(load.method, 'thread/resume');
  assert.equal(load.params.ephemeral, undefined);
});

test('each PandaCode mode applies to the thread and again to every turn', () => {
  // providers.rs `codex_modes_apply_to_start_resume_and_every_turn`
  const cases = [
    ['ask', 'workspace-write', 'workspaceWrite', 'on-request', 'user'],
    ['auto', 'workspace-write', 'workspaceWrite', 'on-request', 'auto_review'],
    ['plan', 'read-only', 'readOnly', 'never', 'user'],
    ['full', 'danger-full-access', 'dangerFullAccess', 'never', 'user'],
  ];
  for (const [mode, sandbox, type, policy, reviewer] of cases) {
    for (const resume of [false, true]) {
      const p = createCodexProtocol({
        mode,
        cwd: '/tmp/selected-project',
        prompt: 'Explain this project',
        ...(resume ? { resumeSessionId: 'previously-full-access-thread' } : {}),
      });
      const start = p.receive({ id: 1, result: {} });
      const request = resume
        ? p.receive({ id: start.write[1].id, result: { goal: null } }).write[0]
        : start.write[1];
      assert.equal(request.method, resume ? 'thread/resume' : 'thread/start');
      assert.equal(request.params.sandbox, sandbox);
      assert.equal(request.params.approvalPolicy, policy);
      assert.equal(request.params.approvalsReviewer, reviewer);
      const turn = p.receive({ id: 2, result: { thread: { id: 'same-thread' } } }).write[0].params;
      assert.equal(turn.approvalPolicy, policy);
      assert.equal(turn.approvalsReviewer, reviewer);
      assert.equal(turn.sandboxPolicy.type, type);
      if (mode !== 'full') assert.equal(turn.sandboxPolicy.networkAccess, false);
      if (mode === 'ask' || mode === 'auto') {
        assert.deepEqual(turn.sandboxPolicy.writableRoots, ['/tmp/selected-project']);
      }
    }
  }
  assert.deepEqual(
    codexSandboxPolicy('default', '/w'),
    {
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandboxPolicy: {
        type: 'workspaceWrite', writableRoots: ['/w'], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false,
      },
    },
  );
  assert.deepEqual(codexSandboxPolicy('full'), {
    approvalPolicy: 'never', approvalsReviewer: 'user', sandboxPolicy: { type: 'dangerFullAccess' },
  });
  assert.deepEqual(codexPermissions('auto', { turn: false }), {
    approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandbox: 'workspace-write',
  });
  // `review_supported`: Codex has no agent-reviewed approvals.
  assert.throws(() => codexSandboxPolicy('review'), /Approve for me needs Claude Code's auto mode/);
  assert.throws(() => codexPermissions('nonsense', { turn: false }), /Unknown permission mode/);
});

test('an effort goes with the thread and the turn, checked against the catalog', () => {
  // providers.rs `codex_reasoning_is_validated_then_applied_on_start_resume_and_turn`
  const catalog = { id: 6, result: { data: [{ model: 'actual', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }] } };
  for (const resume of [false, true]) {
    const p = createCodexProtocol({ effort: 'high', prompt: 'x', ...(resume ? { resumeSessionId: 'remote' } : {}) });
    const start = p.receive({ id: 1, result: {} });
    const request = resume ? p.receive({ id: start.write[1].id, result: { goal: null } }).write[0] : start.write[1];
    assert.equal(request.params.config.model_reasoning_effort, 'high');
    const ready = p.receive({ id: 2, result: { thread: { id: 'remote' }, model: 'actual' } });
    assert.equal(ready.write[0].method, 'model/list');
    assert.deepEqual(ready.write[0].params, { limit: 100, includeHidden: false });
    const turn = p.receive(catalog).write[0];
    assert.equal(turn.method, 'turn/start');
    assert.equal(turn.params.effort, 'high');
  }
  const refused = createCodexProtocol({ model: 'actual', effort: 'max', prompt: 'x' });
  assert.throws(() => refused.receive(catalog), /does not support this reasoning effort/);
  // Without an effort the catalog is not read, and nothing is sent for it.
  const plain = createCodexProtocol({ prompt: 'x' });
  assert.equal(plain.receive({ id: 1, result: {} }).write.some((frame) => frame.method === 'model/list'), false);
  const turn = plain.receive({ id: 2, result: { thread: { id: 'remote' } } }).write[0];
  assert.equal(turn.params.threadId, 'remote');
  assert.equal(Object.hasOwn(turn.params, 'effort'), false);
  assert.deepEqual(turn.params.input, [{ type: 'text', text: 'x', text_elements: [] }]);
});

/* --------------------------------------------------------------- pure mapping */

test('text streams once: a snapshot adds only the suffix the deltas did not carry', () => {
  // codex_stream_tests.rs `commentary_and_final_messages_start_separately_before_their_text`
  const p = protocol();
  assert.deepEqual(read(p, message('item/started', 'commentary', 'commentary', '')), []);
  assert.deepEqual(read(p, delta('commentary', 'Checking files.')), [{ type: 'text', text: 'Checking files.', boundary: true }]);
  assert.deepEqual(read(p, message('item/completed', 'commentary', 'commentary', 'Checking files.')), []);
  assert.deepEqual(read(p, message('item/started', 'answer', 'final_answer', '')), []);
  assert.deepEqual(read(p, delta('answer', 'The issue is fixed.')), [{ type: 'text', text: 'The issue is fixed.', boundary: true }]);
  assert.deepEqual(read(p, message('item/completed', 'answer', 'final_answer', 'The issue is fixed.')), []);

  // `completion_recovers_only_the_missing_streamed_suffix` and
  // `repeated_completed_snapshots_are_not_duplicated_without_deltas`
  const q = protocol();
  assert.deepEqual(read(q, delta('answer', 'Hello ')), [{ type: 'text', text: 'Hello ', boundary: true }]);
  assert.deepEqual(read(q, message('item/completed', 'answer', 'final_answer', 'Hello world.')), [{ type: 'text', text: 'world.' }]);
  assert.deepEqual(read(q, message('item/completed', 'answer', 'final_answer', 'Hello world.')), []);
  assert.deepEqual(read(q, message('item/completed', 'answer', 'final_answer', 'Unrelated final text')), [], 'a changed snapshot is not an append');
  const whole = protocol();
  assert.deepEqual(read(whole, message('item/completed', 'answer', 'final_answer', 'A complete answer.')), [{ type: 'text', text: 'A complete answer.', boundary: true }]);
  assert.deepEqual(read(whole, message('item/completed', 'answer', 'final_answer', 'A complete answer.')), []);

  // `empty_delta_does_not_discard_the_completed_answer`
  const empty = protocol();
  assert.deepEqual(read(empty, delta('answer', '')), []);
  assert.deepEqual(read(empty, message('item/completed', 'answer', 'final_answer', 'Answer.')), [{ type: 'text', text: 'Answer.', boundary: true }]);

  const interleaved = protocol();
  assert.deepEqual(read(interleaved, delta('first', 'First ')), [{ type: 'text', text: 'First ', boundary: true }]);
  assert.deepEqual(read(interleaved, delta('second', 'Second.')), [{ type: 'text', text: 'Second.', boundary: true }]);
  assert.deepEqual(read(interleaved, message('item/completed', 'first', 'commentary', 'First again.')), [{ type: 'text', text: 'again.', boundary: true }]);
});

test('reasoning summaries are thinking, and envelopes without routing ids still read', () => {
  // codex_stream_tests.rs `reasoning_summary_deltas_surface_as_thinking_events`
  const p = protocol();
  const thinking = [
    { method: 'item/reasoning/summaryTextDelta', params: { threadId: THREAD, turnId: TURN, itemId: 'r1', delta: 'Plan', summaryIndex: 0 } },
    { method: 'item/reasoning/summaryPartAdded', params: { threadId: THREAD, turnId: TURN, itemId: 'r1', summaryIndex: 1 } },
    { method: 'item/reasoning/summaryTextDelta', params: { threadId: THREAD, turnId: TURN, itemId: 'r1', delta: 'Act', summaryIndex: 1 } },
  ].flatMap((frame) => read(p, frame));
  assert.deepEqual(thinking, [
    { type: 'reasoning', text: 'Plan' },
    { type: 'reasoning', text: '\n\n' },
    { type: 'reasoning', text: 'Act' },
  ]);
  assert.deepEqual(read(p, { method: 'item/reasoning/textDelta', params: { delta: 'Raw' } }), [{ type: 'reasoning', text: 'Raw' }]);
  // A `reasoning` item itself carries no text here.
  assert.deepEqual(read(p, { method: 'item/completed', params: { item: { type: 'reasoning', id: 'r1', summary: [], content: [] } } }), []);

  // codex_stream_tests.rs `notifications_without_routing_ids_keep_legacy_compatibility`
  const legacy = protocol();
  assert.deepEqual(
    read(legacy, { method: 'item/agentMessage/delta', params: { itemId: 'answer', delta: 'Legacy answer.' } }),
    [{ type: 'text', text: 'Legacy answer.', boundary: true }],
  );
  assert.equal(legacy.receive({ method: 'turn/completed', params: { turn: { status: 'completed' } } }).done, true);
});

test("another thread's or an older turn's frames never reach this turn", () => {
  // codex_stream_tests.rs `child_thread_and_stale_turn_events_cannot_change_main_conversation`
  for (const [threadId, turnId] of [['child', 'turn-child'], [THREAD, 'previous-turn']]) {
    const p = protocol();
    for (const frame of [
      turnStarted(threadId, turnId),
      { method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'foreign', delta: 'Foreign response' } },
      { method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', id: 'foreign', text: 'Foreign snapshot' } } },
      { method: 'item/started', params: { threadId, turnId, item: { type: 'commandExecution', id: 'foreign-tool', command: 'pwd' } } },
      { method: 'item/commandExecution/outputDelta', params: { threadId, turnId, itemId: 'foreign-tool', delta: 'Foreign output' } },
      turnCompleted('completed', threadId, turnId),
      { method: 'error', params: { threadId, turnId, error: { message: 'Foreign failure' }, willRetry: false } },
    ]) {
      const step = p.receive(frame);
      assert.deepEqual(step.events, [], 'foreign event reached main conversation');
      assert.equal(step.done, false, 'foreign completion ended main turn');
      assert.equal(p.turnId, TURN);
    }
  }
});

test('a command reports its working directory, its output and a non-zero exit as a failure', () => {
  // providers.rs `codex_tool_details_include_command_output_and_exit_failure`
  const p = protocol();
  const started = read(p, {
    method: 'item/started',
    params: { item: { type: 'commandExecution', id: 'cmd1', command: 'cargo test', cwd: '/tmp/project', status: 'inProgress' } },
  });
  assert.deepEqual(started, [{
    type: 'tool-start', callId: 'cmd1', name: 'Bash', input: '{"command":"cargo test","cwd":"/tmp/project"}',
  }]);
  const done = read(p, {
    method: 'item/completed',
    params: { item: { type: 'commandExecution', id: 'cmd1', status: 'completed', aggregatedOutput: 'test failed: expected 4, got 5', exitCode: 1 } },
  });
  assert.deepEqual(done, [{
    type: 'tool-end',
    callId: 'cmd1',
    name: 'Bash',
    output: 'Exit code: 1\ntest failed: expected 4, got 5',
    isError: true,
    error: '',
  }]);
  // A replay of the finished item does not reopen the call, and an unchanged one is not reported again.
  assert.deepEqual(read(p, { method: 'item/started', params: { item: { type: 'commandExecution', id: 'cmd1', status: 'inProgress' } } }), []);
  assert.deepEqual(read(p, {
    method: 'item/completed',
    params: { item: { type: 'commandExecution', id: 'cmd1', status: 'completed', aggregatedOutput: 'test failed: expected 4, got 5', exitCode: 1 } },
  }), []);

  // `tool_events_bound_output_and_exclude_opaque_payloads`: 2 MiB of output stays within the preview.
  const big = protocol();
  const [, event] = read(big, {
    method: 'item/completed',
    params: { item: { type: 'commandExecution', id: 'tool-1', status: 'completed', command: 'git status', aggregatedOutput: 'x'.repeat(2 * 1024 * 1024), other: { payload: 'large' } } },
  });
  assert.ok(Buffer.byteLength(event.output) <= 8192);
  assert.ok(event.output.endsWith('\n[Preview truncated]'));
  assert.equal(JSON.stringify(big.tools.get('tool-1')).includes('payload'), false);

  // Output streamed before the item completes is what the completed item falls back to.
  const streamed = protocol();
  read(streamed, { method: 'item/commandExecution/outputDelta', params: { itemId: 'c', delta: 'running\n' } });
  assert.deepEqual(read(streamed, {
    method: 'item/completed',
    params: { item: { type: 'commandExecution', id: 'c', status: 'completed', exitCode: 0 } },
  }), [{ type: 'tool-end', callId: 'c', name: 'Bash', output: 'Exit code: 0\nrunning\n', isError: false, error: '' }]);
});

test('file changes and MCP calls keep their useful text, never the binary payloads', () => {
  // providers.rs `codex_file_and_mcp_details_keep_useful_text_without_binary_payloads`
  const p = protocol();
  const [fileStart, fileEnd] = read(p, {
    method: 'item/completed',
    params: { item: { type: 'fileChange', id: 'f1', status: 'completed', changes: [{ path: 'src/main.rs', kind: { type: 'update' }, diff: '- old\n+ new' }] } },
  });
  assert.equal(fileStart.name, 'Edit');
  assert.ok(fileStart.input.includes('src/main.rs'));
  assert.equal(fileEnd.output, 'src/main.rs\n- old\n+ new');
  assert.equal(fileEnd.isError, false);
  const moved = protocol();
  const [rename] = read(moved, {
    method: 'item/started',
    params: { item: { type: 'fileChange', id: 'edit', status: 'inProgress', changes: [{ path: 'old.txt', kind: { type: 'update', move_path: 'new.txt' }, diff: '' }] } },
  });
  assert.ok(rename.input.includes('"move_path":"new.txt"'), 'the move target travels with the change');

  const mcp = read(p, {
    method: 'item/completed',
    params: { item: { type: 'mcpToolCall', id: 'mcp1', server: 'docs', tool: 'search', arguments: { query: 'lifetimes' }, status: 'completed', result: { content: [{ type: 'text', text: 'Three results' }, { type: 'image', data: 'BINARY_SECRET' }], _meta: { private: 'HIDDEN_METADATA' } } } },
  });
  assert.equal(mcp[0].name, 'mcp__docs__search');
  assert.equal(mcp[0].input, '{\n  "query": "lifetimes"\n}');
  assert.equal(mcp[1].output, 'Three results\n[Non-text content omitted]');
  assert.equal(JSON.stringify(mcp).includes('BINARY_SECRET'), false);
  assert.equal(JSON.stringify(mcp).includes('HIDDEN_METADATA'), false);

  // `structured_tool_outputs_are_bounded_and_omit_binary_metadata`
  const [, structured] = read(p, {
    method: 'item/completed',
    params: { item: { type: 'mcpToolCall', id: 'structured', tool: 'query', status: 'completed', result: { content: [], structuredContent: { rows: [{ name: 'Found record' }], _meta: { secret: 'HIDDEN_META' }, attachment: { type: 'image', data: 'HIDDEN_IMAGE' } } } } },
  });
  assert.equal(structured.name, 'query', 'a call without a server is named by its tool');
  assert.ok(structured.output.includes('Found record'));
  assert.equal(structured.output.includes('[Non-text content omitted]'), true);
  assert.equal(structured.output.includes('HIDDEN_'), false);

  // A failed MCP call: the error's message is the output, and the call is a failure.
  const [, failed] = read(p, {
    method: 'item/completed',
    params: { item: { type: 'mcpToolCall', id: 'mcp2', server: 'docs', tool: 'search', arguments: {}, status: 'failed', error: { message: 'server offline' } } },
  });
  assert.deepEqual([failed.output, failed.isError, failed.error], ['server offline', true, 'server offline']);
});

test('other activities keep a label, the stdout reader gave them', () => {
  // providers.rs `Protocol::codex_tool`, its last arm: a label, no payloads.
  const p = protocol();
  const [search] = read(p, { method: 'item/completed', params: { item: { type: 'webSearch', id: 'w', status: 'completed', query: 'rust lifetimes', action: { query: 'rust lifetimes' } } } });
  assert.equal(search.name, 'WebSearch');
  const [todos] = read(p, { method: 'item/completed', params: { item: { type: 'todoList', id: 't', status: 'completed', items: [{ id: '1', text: 'read', status: 'completed' }] } } });
  assert.equal(todos.name, 'TodoWrite');
  const [, compaction] = read(p, { method: 'item/completed', params: { item: { type: 'contextCompaction', id: 'k', status: 'completed' } } });
  assert.equal(compaction.output, 'Conversation context compacted.');
  // An item with no id is nothing to report.
  assert.deepEqual(read(p, { method: 'item/started', params: { item: { type: 'webSearch', status: 'inProgress' } } }), []);
});

test('usage is the thread\'s own, within the bounds the reference keeps', () => {
  // providers.rs `usage_uses_current_context_not_cumulative_cost_or_subagent_tokens`
  const pressure = [];
  const p = createCodexProtocol({ resumeSessionId: THREAD }, { contextUsage: sample => pressure.push(sample) });
  p.turnId = TURN;
  assert.deepEqual(read(p, { method: 'thread/tokenUsage/updated', params: { threadId: 'other', tokenUsage: { last: { totalTokens: 1234 } } } }), []);
  assert.deepEqual(read(p, { method: 'thread/tokenUsage/updated', params: { threadId: THREAD, tokenUsage: TOKEN_USAGE } }), [USAGE_EVENT]);
  // A metric past the bound is dropped, never clipped into a figure of its own.
  const huge = { ...TOKEN_USAGE, last: { ...TOKEN_USAGE.last, totalTokens: 2_000_000_000 } };
  assert.deepEqual(read(p, { method: 'thread/tokenUsage/updated', params: { threadId: THREAD, tokenUsage: huge } }), []);
  const noWindow = { ...TOKEN_USAGE, modelContextWindow: 0 };
  assert.deepEqual(read(p, { method: 'thread/tokenUsage/updated', params: { threadId: THREAD, tokenUsage: noWindow } }), []);
  const noLast = { total: TOKEN_USAGE.total, modelContextWindow: 200000 };
  assert.deepEqual(read(p, { method: 'thread/tokenUsage/updated', params: { threadId: THREAD, tokenUsage: noLast } }), []);
  assert.deepEqual(pressure, [{ usedTokens: 1040, contextWindow: 200000 }]);
});

test('an error ends the turn with its message; one Codex retries from does not', () => {
  // codex_stream_tests.rs `child_thread_and_stale_turn_events_cannot_change_main_conversation`, the error frame
  const failing = protocol();
  assert.deepEqual(read(failing, { method: 'error', params: { threadId: THREAD, turnId: TURN, error: { message: 'Foreign failure' }, willRetry: false } }), [
    { type: 'error', message: 'Foreign failure' },
  ]);
  const retrying = protocol();
  assert.deepEqual(read(retrying, { method: 'error', params: { threadId: THREAD, turnId: TURN, error: { message: 'blip' }, willRetry: true } }), []);
  // providers/limits.rs `codex_limit_errors_use_the_exhausted_window_reset_only`
  const limited = protocol();
  assert.deepEqual(read(limited, { method: 'error', params: { threadId: THREAD, error: { message: 'limit', codexErrorInfo: 'usageLimitExceeded' }, willRetry: false } }), [
    { type: 'account-limit', resetsAt: null, window: null },
    { type: 'error', message: 'limit' },
  ]);
  // `goals.rs` `goal_turn_completed`: a failed turn is the turn's error.
  assert.throws(() => protocol().receive({ method: 'turn/completed', params: { threadId: THREAD, turn: { id: TURN, status: 'failed', error: { message: 'ran out of context' } } } }), /ran out of context/);
  // An interrupted turn is over, not failed.
  assert.equal(protocol().receive(turnCompleted('interrupted')).done, true);
});

test('approvals wait for a decision and keep the rpc id; an unknown request is refused', () => {
  // codex_stream_tests.rs `child_approval_requests_wait_for_the_user_and_preserve_the_rpc_id`
  for (const method of ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval']) {
    for (const approved of [true, false]) {
      const approvals = [];
      const p = createCodexProtocol({ resumeSessionId: THREAD }, { approval: (request) => approvals.push(request) });
      const permissions = { fileSystem: { write: ['/tmp'] } };
      const step = p.receive({
        id: `child-${method}-${approved}`, method, params: { threadId: 'child', turnId: 'child-turn', itemId: 'tool', command: 'pwd', permissions },
      });
      assert.equal(step.write.length, 0, 'nothing is answered before the user decides');
      assert.equal(approvals.length, 1);
      assert.equal(approvals[0].label, 'pwd');
      const response = p.approvalStep(approvals[0].id, approved).write[0];
      assert.equal(response.id, `child-${method}-${approved}`);
      assert.deepEqual(response.result, method === 'item/permissions/requestApproval'
        ? { permissions: approved ? permissions : {}, scope: 'turn' }
        : { decision: approved ? 'accept' : 'decline' });
      assert.equal(p.approvalStep(approvals[0].id, approved).write.length, 0, 'a request is answered once');
    }
  }
  // `unknown_foreign_requests_receive_an_error_without_entering_pending_queue`
  const foreign = protocol().receive({
    id: 77, method: 'item/unknownInteractiveRequest', params: { threadId: 'child', turnId: 'child-turn', itemId: 'tool' },
  });
  assert.deepEqual(foreign.write, [{
    id: 77, error: { code: -32602, message: 'This client is not handling the requested thread or turn' },
  }]);
  // providers.rs `codex_approval_is_pending_until_explicit_response`
  const pending = [];
  const p = createCodexProtocol({}, { approval: (request) => pending.push(request) });
  assert.equal(p.receive({ id: 77, method: 'item/commandExecution/requestApproval', params: { command: 'git status', itemId: 'tool1' } }).write.length, 0);
  assert.equal(pending[0].label, 'git status');
  assert.deepEqual(p.approvalStep(pending[0].id, false).write[0], { id: 77, result: { decision: 'decline' } });
  assert.deepEqual(p.cancelRequests().write, [], 'nothing is left to decline');
  // A request this client does not know is refused with the reference's answer.
  const unknown = createCodexProtocol().receive({ id: 78, method: 'item/unknownInteractiveRequest', params: {} });
  assert.deepEqual(unknown.write, [{
    id: 78, error: { code: -32601, message: 'This client does not support this interactive request' },
  }]);
});

test('a structured question is forwarded, and its answer is checked before it is sent', () => {
  // providers.rs `codex_structured_questions_are_forwarded_before_reply`
  const inputs = [];
  const p = createCodexProtocol({ resumeSessionId: 'thread' }, { input: (request) => inputs.push(request) });
  p.turnId = 'turn';
  const question = { id: 'q', header: 'Choice', question: 'Which?', isOther: false, isSecret: false, options: [{ label: 'A', description: 'First' }] };
  const step = p.receive({
    id: 'question-rpc', method: 'item/tool/requestUserInput',
    params: { threadId: 'thread', turnId: 'turn', itemId: 'question', isBlocking: true, questions: [question] },
  });
  assert.equal(step.write.length, 0, 'must wait for user input');
  assert.deepEqual(inputs[0].data, { kind: 'questions', questions: [question] });
  assert.throws(() => p.userInput(inputs[0].id, { answers: { q: ['Z'] } }), /option that was not offered/);
  assert.deepEqual(p.userInput(inputs[0].id, { answers: { q: ['A'] } }).write[0], {
    id: 'question-rpc', result: { answers: { q: { answers: ['A'] } } },
  });
  // Stop answers what is still open, as `host_tools.rs` `cancel_requests` does.
  p.receive({ id: 'open', method: 'item/tool/requestUserInput', params: { threadId: 'thread', turnId: 'turn', questions: [question] } });
  assert.deepEqual(p.cancelRequests().write, [{ id: 'open', result: { answers: {} } }]);
  // A question Codex may not ask is refused with -32602.
  const refused = p.receive({ id: 'bad', method: 'item/tool/requestUserInput', params: { threadId: 'thread', turnId: 'turn', questions: [] } });
  assert.equal(refused.write[0].error.code, -32602);
});

test('a saved thread is asked for its goal before it is loaded', () => {
  // providers.rs `jev_mcp_config_is_added_to_codex_start_and_resume_without_resetting_history`
  const p = createCodexProtocol({ resumeSessionId: 'existing-conversation', effort: 'high', prompt: 'x' });
  const step = p.receive({ id: 1, result: {} });
  const preflight = step.write[1];
  assert.equal(preflight.method, 'thread/goal/get');
  assert.deepEqual(preflight.params, { threadId: 'existing-conversation' });
  const loaded = p.receive({ id: preflight.id, result: { goal: null } }).write[0];
  assert.equal(loaded.method, 'thread/resume');
  assert.equal(loaded.params.threadId, 'existing-conversation');
  assert.equal(loaded.params.excludeTurns, true);
  assert.equal(loaded.params.config.model_reasoning_effort, 'high');
  assert.equal(p.remoteId, 'existing-conversation');

  // `goals.rs` `goal_response`: an active goal is paused before the thread loads, and must confirm it.
  const goal = (status) => ({
    threadId: 'existing-conversation', objective: 'ship it', status, tokenBudget: null, tokensUsed: 10, timeUsedSeconds: 5, createdAt: 1, updatedAt: 2,
  });
  const pausing = (reply) => {
    const p = createCodexProtocol({ resumeSessionId: 'existing-conversation', prompt: 'x' });
    const get = p.receive({ id: 1, result: {} }).write[1];
    const set = p.receive({ id: get.id, result: { goal: goal('active') } }).write[0];
    assert.equal(set.method, 'thread/goal/set');
    assert.deepEqual(set.params, { threadId: 'existing-conversation', status: 'paused' });
    assert.equal(p.goals.turnRunning, false);
    return { p, step: p.receive({ id: set.id, result: { goal: goal(reply) } }) };
  };
  assert.equal(pausing('paused').step.write[0].method, 'thread/resume');
  assert.throws(() => pausing('active'), /did not confirm the paused goal/);
  // A failed turn on a thread with a goal is read from the goal before it is reported.
  const failed = pausing('paused').p;
  failed.receive({ id: 2, result: { thread: { id: 'existing-conversation' } } });
  const ended = failed.receive({
    method: 'turn/completed',
    params: { threadId: 'existing-conversation', turn: { id: 'turn-1', status: 'failed', error: 'boom' } },
  });
  assert.equal(ended.done, false);
  assert.equal(ended.write[0].method, 'thread/goal/get');
  const reported = failed.receive({ id: ended.write[0].id, result: { goal: goal('blocked') } });
  assert.deepEqual([reported.failure, reported.done], ['boom', true]);
  // Another thread's goal is not a snapshot of this one.
  const other = createCodexProtocol({ resumeSessionId: 'existing-conversation', prompt: 'x' });
  const ask = other.receive({ id: 1, result: {} }).write[1];
  assert.throws(
    () => other.receive({ id: ask.id, result: { goal: { ...goal('paused'), threadId: 'someone-else' } } }),
    /invalid goal snapshot/,
  );
});

test('compact and review go to their native operations and leave ordinary prefixes alone', () => {
  for (const [text, method, params] of [
    ['/compact', 'thread/compact/start', {}],
    ['/review', 'review/start', { target: { type: 'uncommittedChanges' }, delivery: 'inline' }],
    ['/review   Check timers\nand cancellation', 'review/start', { target: { type: 'custom', instructions: 'Check timers\nand cancellation' }, delivery: 'inline' }],
  ]) {
    const p = createCodexProtocol({ prompt: text });
    const pending = p.receive({ id: 2, result: { thread: { id: 'thread' } } });
    assert.deepEqual(pending.write, [{ id: 3, method, params: { threadId: 'thread', ...params } }]);
    assert.equal(pending.done, false);
    assert.equal(p.receive({ id: 3, result: {} }).done, false);
  }
  const thread = { id: 2, result: { thread: { id: 'thread' } } };
  assert.throws(() => createCodexProtocol({ prompt: '/compact details' }).receive(thread), /does not accept arguments/);
  assert.throws(() => createCodexProtocol({ prompt: '/review', images: [{ type: 'localImage', path: '/p' }] }).receive(thread), /do not accept screenshot/);
  assert.equal(createCodexProtocol({ prompt: '/reviewer check' }).receive(thread).write[0].method, 'turn/start');
});

test('saved Codex settings go to the thread and collaboration uses the active model', () => {
  const p = createCodexProtocol({ prompt: 'hello', model: 'alias', codexSettings: { plan: true, fast: true } });
  assert.equal(p.receive({ id: 1, result: {} }).write[1].params.serviceTier, null);
  assert.equal(p.receive({ id: 2, result: { thread: { id: 'thread' }, model: 'chosen', reasoningEffort: 'high' } }).write[0].method, 'model/list');
  const setting = p.receive({
    id: 6,
    result: { data: [{ id: 'chosen', model: 'chosen', serviceTiers: [{ id: 'priority', name: 'Fast' }] }] },
  }).write[0];
  assert.equal(setting.method, 'thread/settings/update');
  assert.deepEqual(setting.params, {
    threadId: 'thread',
    serviceTier: 'priority',
    collaborationMode: { mode: 'plan', settings: { model: 'chosen', reasoning_effort: 'high', developer_instructions: null } },
  });
  const prompt = p.receive({ id: setting.id, result: {} }).write[0];
  assert.equal(prompt.method, 'turn/start');
  assert.deepEqual(prompt.params.collaborationMode, setting.params.collaborationMode);
  const answers = [];
  const live = p.controlSettings('plan', false, (answer) => answers.push(answer)).write[0];
  assert.equal(live.method, 'thread/settings/update');
  assert.equal(live.params.collaborationMode.mode, 'default');
  assert.deepEqual(p.receive({ id: live.id, result: {} }).write, []);
  assert.deepEqual(answers, [{ ok: true }]);
});

test('Codex background jobs only stop a re-listed process on the driver’s own thread', () => {
  const protocol = createCodexProtocol({ prompt: 'hello', resumeSessionId: 'thread' });
  const answers = [];
  const reply = answer => answers.push(answer);
  assert.throws(() => protocol.backgroundJobs(undefined, reply), /当前不可用/);
  protocol.receive({ id: 2, result: { thread: { id: 'thread' } } });
  const data = [
    { itemId: 'item-a', processId: 'native-a', command: 'harmless command', osPid: 1000, cwd: '/private' },
    { itemId: 'item-b', processId: 'native-b', command: 'export API_KEY=fixture-private', osPid: 1001 },
  ];
  const list = protocol.backgroundJobs(undefined, reply).write[0];
  assert.equal(list.method, 'thread/backgroundTerminals/list');
  assert.deepEqual(list.params, { threadId: 'thread', limit: 100 });
  assert.equal(protocol.receive({ id: list.id, result: { data } }).done, false);
  const [first, second] = answers.at(-1).jobs;
  assert.deepEqual(first, { id: first.id, title: 'harmless command', canStop: true });
  assert.match(first.id, /^[a-f0-9]{64}$/);
  assert.equal(second.title, '[Credential detail omitted]');
  assert.throws(() => protocol.backgroundJobs('native-a', reply), /标识无效/);

  const replaced = protocol.backgroundJobs(first.id, reply).write[0];
  assert.deepEqual(protocol.receive({
    id: replaced.id, result: { data: [{ ...data[0], itemId: 'reused-process-id' }] },
  }).write, []);
  assert.match(answers.at(-1).error, /已结束/);

  const anotherDriver = createCodexProtocol({ prompt: 'next turn' });
  anotherDriver.receive({ id: 2, result: { thread: { id: 'thread' } } });
  const stale = anotherDriver.backgroundJobs(first.id, reply).write[0];
  assert.deepEqual(anotherDriver.receive({ id: stale.id, result: { data } }).write, []);
  assert.match(answers.at(-1).error, /已结束/);

  let current = true;
  const revoked = protocol.backgroundJobs(first.id, reply, () => current).write[0];
  current = false;
  assert.deepEqual(protocol.receive({ id: revoked.id, result: { data } }).write, []);
  assert.match(answers.at(-1).error, /线程已变更/);

  const validated = protocol.backgroundJobs(first.id, reply).write[0];
  assert.throws(() => protocol.backgroundJobs(first.id, reply), /正在停止/);
  const stop = protocol.receive({ id: validated.id, result: { data } }).write[0];
  assert.equal(stop.method, 'thread/backgroundTerminals/terminate');
  assert.deepEqual(stop.params, { threadId: 'thread', processId: 'native-a' });
  assert.equal(protocol.receive({ id: stop.id, result: { terminated: true } }).done, false);
  assert.deepEqual(answers.at(-1), { ok: true, jobs: [second] });
});

test('an unsupported Codex background job API replies without failing the turn', () => {
  const protocol = createCodexProtocol({ prompt: 'hello' });
  protocol.receive({ id: 2, result: { thread: { id: 'thread' } } });
  let answer;
  const [list] = protocol.backgroundJobs(undefined, value => { answer = value; }).write;
  const outcome = protocol.receive({ id: list.id, error: { code: -32601, message: 'Unknown method' } });
  assert.equal(outcome.failure, null);
  assert.equal(outcome.done, false);
  assert.deepEqual(answer, { ok: false, supported: false, error: '此 Codex 版本不支持管理后台命令。' });
});

test('Codex manages goal state without manufacturing a regular prompt', () => {
  const p = createCodexProtocol({ prompt: '/goal set --tokens=50 Ship it' });
  const request = p.receive({ id: 2, result: { thread: { id: 'thread' } } }).write[0];
  assert.equal(request.method, 'thread/goal/set');
  assert.deepEqual(request.params, { threadId: 'thread', status: 'active', objective: 'Ship it', tokenBudget: 50 });
  const goal = { threadId: 'thread', status: 'active', objective: 'Ship it', tokenBudget: 50, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 };
  assert.equal(p.receive({ id: request.id, result: { goal } }).done, false);
  const answers = [];
  const pause = p.controlGoal('pause', (answer) => answers.push(answer)).write[0];
  assert.equal(pause.params.status, 'paused');
  const paused = { ...goal, status: 'paused' };
  assert.equal(p.receive({ id: pause.id, result: { goal: paused } }).done, true);
  assert.deepEqual(answers, [{ ok: true, goal: paused }]);
  const inspector = createCodexProtocol({ prompt: '/goal', resumeSessionId: 'thread' });
  const get = inspector.receive({ id: 1, result: {} }).write[1];
  assert.equal(get.method, 'thread/goal/get');
  assert.deepEqual(inspector.receive({ id: get.id, result: { goal: paused } }).write, []);
});

test('Codex handles goal inspection, edits, resume and clear while a turn is active', () => {
  const p = createCodexProtocol({ prompt: 'Continue this ordinary turn' });
  p.receive({ id: 2, result: { thread: { id: 'thread' } } });
  p.receive({ id: 3, result: { turn: { id: 'turn' } } });
  const answers = [];
  const reply = (value) => answers.push(value);
  const read = p.controlGoal('get', reply).write[0];
  assert.equal(read.method, 'thread/goal/get');
  assert.deepEqual(p.receive({ id: read.id, result: { goal: null } }).write, []);
  assert.deepEqual(answers.at(-1), { ok: true, goal: null });

  const set = p.controlGoal('set', reply, { objective: ' --tokens=10 is part of the objective ', tokenBudget: 42 }).write[0];
  assert.deepEqual(set.params, { threadId: 'thread', status: 'active', objective: '--tokens=10 is part of the objective', tokenBudget: 42 });
  const goal = { ...set.params, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 };
  const saved = p.receive({ id: set.id, result: { goal } });
  assert.deepEqual(saved.write, []);
  assert.equal(saved.done, false);

  const paused = { ...goal, status: 'paused' };
  const pause = p.controlGoal('pause', reply).write[0];
  assert.equal(p.receive({ id: pause.id, result: { goal: paused } }).write[0].method, 'turn/interrupt');
  const resume = p.controlGoal('resume', reply).write[0];
  assert.deepEqual(resume.params, { threadId: 'thread', status: 'active' });
  assert.deepEqual(p.receive({ id: resume.id, result: { goal } }).write, []);

  p.receive({ method: 'thread/goal/updated', params: { threadId: 'thread', goal: paused } });
  const clear = p.controlGoal('clear', reply).write[0];
  assert.equal(clear.method, 'thread/goal/clear');
  assert.equal(p.receive({ id: clear.id, result: {} }).write[0].method, 'turn/interrupt');
  assert.deepEqual(answers.at(-1), { ok: true, goal: null });

  const inspector = createCodexProtocol({ prompt: '/goal', resumeSessionId: 'thread' });
  const peek = inspector.receive({ id: 1, result: {} }).write[1];
  const done = inspector.receive({ id: peek.id, result: { goal } });
  assert.equal(done.done, true, 'reading an active saved goal does not wait for it or pause it');
  assert.deepEqual(done.write, []);
});

test('Codex keeps linked child replies out of the parent stream and ignores unrelated threads', () => {
  const p = createCodexProtocol({ resumeSessionId: 'root' });
  p.receive({ id: 3, result: { turn: { id: 'turn' } } });
  p.receive({ method: 'item/completed', params: { threadId: 'root', turnId: 'turn', item: {
    type: 'collabAgentToolCall', id: 'spawn', prompt: 'Review logs', receiverThreadIds: ['child'],
    agentsStates: { child: { status: 'running' } },
  } } });
  p.receive({ method: 'item/agentMessage/delta', params: { threadId: 'foreign', delta: 'foreign activity' } });
  const reply = p.receive({ method: 'item/agentMessage/delta', params: { threadId: 'child', delta: 'found the issue' } });
  assert.deepEqual(reply.events, []);
  assert.equal(p.children.size, 1);
  assert.equal(p.children.get('child').response, 'found the issue');
});

test('Codex records tools under the linked child and keeps them separated across child turns', () => {
  const p = createCodexProtocol({ resumeSessionId: 'root' });
  const notify = (threadId, method, params) => p.receive({ method, params: { threadId, ...params } });
  p.receive({ id: 3, result: { turn: { id: 'parent-turn' } } });
  notify('root', 'item/completed', { turnId: 'parent-turn', item: {
    type: 'collabAgentToolCall', id: 'spawn', tool: 'spawnAgent', receiverThreadIds: ['child'],
  } });
  notify('child', 'turn/started', { turn: { id: 'one' } });
  const command = { id: 'cmd', type: 'commandExecution', command: 'node --version' };
  assert.deepEqual(notify('child', 'item/started', { turnId: 'one', item: command }).events, []);
  notify('child', 'item/commandExecution/outputDelta', { turnId: 'one', itemId: 'cmd', delta: 'v22.19.0' });
  assert.deepEqual(notify('child', 'item/completed', {
    turnId: 'one', item: { ...command, exitCode: 0 },
  }).events, []);
  notify('child', 'item/agentMessage/delta', { turnId: 'one', itemId: 'answer', delta: 'Version ' });
  notify('child', 'item/completed', { turnId: 'one', item: { id: 'answer', type: 'agentMessage', text: 'Version confirmed.' } });
  notify('child', 'turn/completed', { turn: { id: 'one', status: 'completed' } });
  notify('child', 'turn/started', { turn: { id: 'two' } });
  notify('child', 'item/completed', { turnId: 'one', item: { ...command, aggregatedOutput: 'stale' } });
  notify('unrelated', 'item/completed', { turnId: 'two', item: { ...command, aggregatedOutput: 'foreign' } });
  notify('child', 'item/completed', { turnId: 'two', item: { ...command, exitCode: 1, aggregatedOutput: 'failed check' } });
  notify('child', 'turn/completed', { turn: { id: 'two', status: 'failed' } });
  const child = p.children.get('child');
  assert.equal(child.status, 'failed');
  assert.equal(child.response, 'Version confirmed.');
  assert.equal(child.tools[0].input, 'node --version');
  assert.deepEqual(child.tools.map(({ status, output }) => ({ status, output })), [
    { status: 'completed', output: 'Exit code: 0\nv22.19.0' },
    { status: 'failed', output: 'Exit code: 1\nfailed check' },
  ]);
  assert.equal(p.children.size, 1);
  assert.equal(p.tools.size, 1, 'only the delegation itself is a parent tool');
});

test('Codex pool limit uses the latest exhausted window only', () => {
  const p = createCodexProtocol({ resumeSessionId: 'root' });
  const limits = p.receive({ method: 'account/rateLimits/updated', params: { rateLimits: {
    primary: { usedPercent: 100, resetsAt: 200 },
    secondary: { usedPercent: 98, resetsAt: 400 },
  } } });
  assert.deepEqual(limits.events, [
    { type: 'account-usage', window: 'primary', resetsAt: 200_000, percent: 100 },
    { type: 'account-usage', window: 'secondary', resetsAt: 400_000, percent: 98 },
  ]);
  const rejected = p.receive({ method: 'error', params: {
    error: { message: 'rejected', codexErrorInfo: { usageLimitExceeded: {} } },
  } });
  assert.deepEqual(rejected.events, [{ type: 'account-limit', window: null, resetsAt: 200_000 }]);
  assert.equal(rejected.failure, 'rejected');
});

test('a limit reported only inside turn completion reaches the pool before failure', () => {
  const p = createCodexProtocol({ resumeSessionId: 'root' });
  p.receive({ method: 'account/rateLimits/updated', params: { rateLimits: {
    primary: { usedPercent: 100, resetsAt: 400 },
  } } });
  const result = p.receive({ method: 'turn/completed', params: { turn: {
    id: 'turn-limit', status: 'failed', error: { message: 'quota', codexErrorInfo: 'usageLimitExceeded' },
  } } });
  assert.deepEqual(result.events, [{ type: 'account-limit', window: null, resetsAt: 400_000 }]);
  assert.equal(result.failure, 'quota');
});

/* --------------------------------------------------------- a scripted app-server */

/** A scripted app-server over stdio, on the pattern of `jsonrpc-stdio.test.mjs`. */
function fakeCodex(scenario = {}) {
  const calls = [];
  const children = [];
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    children.push(child);
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    const written = [];
    child.stdin = {
      writable: true,
      write(line) {
        written.push(line);
        const frame = JSON.parse(line);
        queueMicrotask(() => answer(child, frame));
        // What the client answered: a turn that waits on it goes on from here.
        scenario.wrote?.(child, frame);
      },
      // The app-server exits once its stdin closes.
      end() {
        child.stdin.writable = false;
        if (scenario.onEnd) scenario.onEnd(child);
        else queueMicrotask(() => child.exit(0));
      },
    };
    child.written = written;
    child.frames = () => written.map((line) => JSON.parse(line));
    child.exit = (code) => child.emit('close', code);
    child.say = (frame) => child.stdout.emit('data', `${JSON.stringify(frame)}\n`);
    return child;
  };
  const answer = (child, frame) => {
    const reply = (result) => child.say({ id: frame.id, result });
    if (scenario.on?.(child, frame, reply)) return;
    switch (frame.method) {
      case 'initialize':
        return reply({});
      case 'thread/start':
      case 'thread/resume':
        return reply({ thread: { id: scenario.threadId ?? THREAD }, ...(scenario.model ? { model: scenario.model } : {}) });
      case 'thread/goal/get':
        return scenario.goal ? scenario.goal(child, frame, reply) : reply({ goal: null });
      case 'thread/goal/set':
        return scenario.goalSet?.(child, frame, reply);
      case 'model/list':
        return reply(scenario.catalog ?? { data: [] });
      case 'turn/start':
        return scenario.turn(child, frame, () => reply({ turn: { id: scenario.turnId ?? TURN } }));
      case 'turn/interrupt':
        return scenario.interrupt?.(child, frame);
      default:
        return undefined;
    }
  };
  spawnImpl.calls = calls;
  spawnImpl.children = children;
  return spawnImpl;
}

const NO_CONFIG = () => { throw new Error('ENOENT'); };

/** A turn of the scripted app-server, with no Codex config on disk. */
const start = (spawnImpl, options = {}) => startCodexAppServerTurn({
  prompt: 'Explain this project',
  sandbox: 'workspace-write',
  cwd: '/tmp/project',
  spawnImpl,
  platform: 'linux',
  readFileSync: NO_CONFIG,
  ...options,
});

/** Reads the stream to its end: the events, and the final `{ result }`. */
const drain = async (driver) => {
  const events = [];
  for (;;) {
    const next = await driver.events.next();
    if (next.done) return { events, final: next.value };
    events.push(next.value);
  }
};

const tick = (ms = 10) => new Promise((resolve) => { setTimeout(resolve, ms); });

test('a handshake that never returns a native thread fails fast with its last request and stderr', async () => {
  // The real 0.169 answer is `{ thread: { id } }`; this is the failure a
  // version that never answers at all leaves, and it must not consume the
  // worker's whole budget in silence.
  const output = [];
  const spawnImpl = fakeCodex({
    on(child, frame) {
      if (frame.method === 'initialize') child.stderr.emit('data', 'Error: version mismatch\n');
      return true;
    },
  });
  const began = Date.now();
  const { events, final } = await drain(start(spawnImpl, {
    startupTimeoutMs: 40,
    firstOutputTimeoutMs: 0,
    onEvent: (event) => output.push(event),
  }));
  assert.equal(final.result.ok, false);
  assert.equal(final.result.timedOut, false);
  assert.match(final.result.error, /did not return a native session within 1s/);
  assert.match(final.result.error, /the last request was initialize/);
  assert.match(final.result.error, /initialize answered: no/);
  assert.match(final.result.error, /Error: version mismatch/);
  assert.equal(events.some(({ type }) => type === 'text'), false);
  assert.ok(output.some(({ type, text }) => type === 'stderr' && text.includes('version mismatch')));
  assert.ok(Date.now() - began < 3000, 'the gate failed before the worker budget');
});

test('older thread and turn answers, and a thread/started notification, still open the session', async () => {
  // Shapes older versions may use: the thread is announced before the answer,
  // the answer names threadId at the top level, and the turn is `{ turnId }`.
  const spawnImpl = fakeCodex({
    on(child, frame, reply) {
      if (frame.method === 'initialize') {
        reply({});
        return true;
      }
      if (frame.method === 'thread/start') {
        child.say({ method: 'thread/started', params: { thread: { id: 'legacy-thread' } } });
        reply({ threadId: 'legacy-thread' });
        return true;
      }
      if (frame.method === 'turn/start') {
        reply({ turnId: 'legacy-turn' });
        queueMicrotask(() => child.say({
          method: 'turn/completed',
          params: { turnId: 'legacy-turn', status: 'completed' },
        }));
        return true;
      }
      return false;
    },
  });
  const driver = start(spawnImpl, { startupTimeoutMs: 1000, firstOutputTimeoutMs: 0 });
  const { events, final } = await drain(driver);
  assert.deepEqual(events.filter(({ type }) => type === 'session'), [{ type: 'session', id: 'legacy-thread' }]);
  assert.deepEqual(final.result, {
    ok: true, error: null, cancelled: false, timedOut: false, sessionId: 'legacy-thread',
  });
  assert.equal(driver.state.sessionId, 'legacy-thread');
});

test('a turn with no assistant activity fails at its own gate, naming the last app-server frame', async () => {
  // The real block: the handshake, thread and turn all succeed, then the
  // model request retries "workspace routing discovery timed out" forever.
  const output = [];
  const spawnImpl = fakeCodex({
    turn(child, frame, done) {
      done();
      for (const retry of [2, 3]) {
        child.say({ method: 'error', params: {
          threadId: THREAD,
          turnId: TURN,
          willRetry: true,
          error: {
            message: `Reconnecting... ${retry}/5`,
            codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
            additionalDetails: 'workspace routing discovery timed out',
          },
        } });
      }
    },
  });
  const began = Date.now();
  const { events, final } = await drain(start(spawnImpl, {
    startupTimeoutMs: 1000,
    firstOutputTimeoutMs: 50,
    onEvent: (event) => output.push(event),
  }));
  assert.equal(final.result.ok, false);
  assert.equal(final.result.timedOut, false);
  assert.match(final.result.error, /produced no assistant text, reasoning or tool activity within 1s/);
  assert.ok(final.result.error.includes(
    'Last app-server frame: error: Reconnecting... 3/5 (workspace routing discovery timed out) [will retry]',
  ));
  assert.equal(events.some(({ type }) => type === 'text'), false, 'no fake reply');
  assert.ok(output.some(({ type, text }) => type === 'stdout' && text.includes('workspace routing discovery timed out')));
  assert.ok(Date.now() - began < 3000);
});

test('app-server output is bounded and redacted, and a live-output observer cannot fail the turn', async () => {
  const output = [];
  const spawnImpl = fakeCodex({
    turn(child, frame, done) {
      child.stderr.emit('data', 'Authorization: Bearer sk-fixture-secret-123456\n');
      child.stderr.emit('data', `${'x'.repeat(6000)}\n`);
      child.say(turnStarted());
      child.say(delta('answer', 'ok'));
      done();
      child.say(turnCompleted());
    },
  });
  const driver = start(spawnImpl, {
    startupTimeoutMs: 1000,
    firstOutputTimeoutMs: 1000,
    onEvent: (event) => {
      output.push(event);
      throw new Error('the observer must not break the turn');
    },
  });
  const { final } = await drain(driver);
  assert.equal(final.result.ok, true);
  assert.equal(driver.state.error, null);
  assert.equal(output.some(({ type }) => type === 'stderr'), true);
  const forwarded = output.map(({ text }) => text).join('');
  assert.equal(forwarded.includes('fixture-secret'), false);
  assert.equal(forwarded.includes('Bearer sk-'), false);
  assert.ok(output.every(({ text }) => text.length <= 2049), 'each live line is bounded');
  assert.ok(forwarded.includes('[Credential detail omitted]'));
  const kept = driver.diagnostics();
  assert.ok(kept.includes('[Credential detail omitted]'), 'the failure-message copy redacts too');
  assert.ok(kept.length <= 16 * 1024 + 4096, 'the kept copy is bounded');
});

test('the idle watch reports the last frame and stderr instead of an empty timeout', async () => {
  const spawnImpl = fakeCodex({
    turn: (child, frame, done) => {
      child.stderr.emit('data', 'Error: model refresh timed out\n');
      done();
    },
  });
  const { final } = await drain(start(spawnImpl, { timeoutMs: 30, firstOutputTimeoutMs: 0 }));
  assert.equal(final.result.timedOut, true);
  assert.match(final.result.error, /^timed out after 30ms/);
  assert.match(final.result.error, /Last app-server frame: response #3/);
  assert.match(final.result.error, /stderr: Error: model refresh timed out/);
  assert.doesNotMatch(final.result.error, /^timed out after 30ms$/);
});

test('a configured gate yields to the existing cancel signal', async () => {
  const controller = new AbortController();
  const spawnImpl = fakeCodex({
    // The handshake is left unanswered; the interrupt is the one request it answers.
    on: (child, frame) => frame.method !== 'turn/interrupt',
    interrupt: (child) => child.exit(0),
  });
  const driver = start(spawnImpl, {
    startupTimeoutMs: 30,
    firstOutputTimeoutMs: 0,
    signal: controller.signal,
  });
  const run = drain(driver);
  await tick(5);
  controller.abort();
  const { final } = await run;
  assert.equal(final.result.cancelled, true);
  assert.equal(final.result.error, 'cancelled');
  assert.doesNotMatch(final.result.error, /native session/);
});

test('Codex app-server confirms goal continuation only after the bound resumed thread starts', async () => {
  let current = { threadId: THREAD, objective: 'Continue the saved work', status: 'active', tokensUsed: 0,
    timeUsedSeconds: 0, createdAt: 1, updatedAt: 1, tokenBudget: null };
  const starts = [];
  const spawnImpl = fakeCodex({
    goal(_child, frame, reply) {
      reply({ goal: current });
    },
    goalSet(child, frame, reply) {
      current = { ...current, status: frame.params.status, updatedAt: current.updatedAt + 1 };
      reply({ goal: current });
      if (frame.params.status === 'active') {
        queueMicrotask(() => {
          child.say(turnStarted());
          current = { ...current, status: 'complete', updatedAt: current.updatedAt + 1 };
          child.say(turnCompleted());
        });
      }
    },
    turn(_child, _frame, ack) { ack(); },
  });
  const driver = start(spawnImpl, {
    prompt: '/goal resume', resumeSessionId: THREAD,
    onTurnStarted: turn => starts.push(turn),
  });
  const { final } = await drain(driver);
  assert.equal(final.result.ok, true);
  assert.deepEqual(starts, [{ threadId: THREAD, turnId: TURN }]);
  const frames = spawnImpl.children.flatMap(child => child.frames());
  const methods = frames.flatMap(frame => frame?.method ? [frame.method] : []);
  assert.ok(methods.includes('thread/resume'));
  assert.ok(!methods.includes('thread/start'), 'the existing thread is resumed without creating another');
  assert.deepEqual(frames.filter(frame => frame.method === 'thread/goal/set')
    .map(frame => frame.params.status), ['paused', 'active']);
});

test('Codex classifies terminal workspace credit refusals and reports how far the opening input got', async (t) => {
  const refusal = { message: WORKSPACE_CREDITS, codexErrorInfo: 'usageLimitExceeded' };
  const reject = (child, request) => child.say({ id: request.id, error: { code: -32000, ...refusal } });
  const notify = (child, params = {}) => child.say({
    method: 'error', params: { threadId: THREAD, turnId: TURN, error: refusal, willRetry: false, ...params },
  });
  const cases = [
    ['thread creation RPC', 'not-accepted', { on(child, frame) {
      if (frame.method !== 'thread/start') return false;
      reject(child, frame);
      return true;
    } }],
    ['matching turn/start RPC rejection', 'not-accepted', { turn: reject }],
    ['terminal error before input acknowledgement', 'unknown', { turn: (child) => notify(child) }],
    ['terminal error after matching turn started', 'accepted', { turn(child) {
      child.say(turnStarted());
      notify(child);
    } }],
    ['failed completion with bare error after acknowledgement', 'accepted', { turn(child, _frame, ack) {
      ack();
      queueMicrotask(() => child.say({ method: 'turn/completed', params: { threadId: THREAD, turn: {
        id: TURN, status: 'failed', error: WORKSPACE_CREDITS,
      } } }));
    } }],
    ['rejection following unacknowledged tool activity', 'unknown', { turn(child, frame) {
      child.say({ method: 'item/completed', params: { threadId: THREAD, turnId: TURN, item: {
        type: 'commandExecution', id: 'ran-command', command: 'fixture', exitCode: 0,
      } } });
      reject(child, frame);
    } }],
    ['terminal error with an unsettled tool', 'unknown', { turn(child) {
      child.say(turnStarted());
      child.say({ method: 'item/started', params: { threadId: THREAD, turnId: TURN, item: {
        type: 'commandExecution', id: 'active-command', command: 'fixture',
      } } });
      notify(child);
    } }],
  ];
  for (const [name, inputAcceptance, scenario] of cases) {
    await t.test(name, async () => {
      const spawnImpl = fakeCodex({
        ...scenario,
        turn(child, frame, ack) {
          child.say({ method: 'account/rateLimits/updated', params: { rateLimits: {
            primary: { usedPercent: 100, resetsAt: 200 },
          } } });
          scenario.turn(child, frame, ack);
        },
      });
      const { events, final } = await drain(start(spawnImpl));
      assert.deepEqual(events.filter(({ type }) => type === 'account-limit'), [
        { type: 'account-limit', limitKind: 'workspace-credits', resetsAt: null, window: null, inputAcceptance },
      ]);
      assert.equal(final.result.ok, false);
      assert.equal(final.result.error, WORKSPACE_CREDITS);
    });
  }
});

test('Codex ignores credit phrases from tool output, foreign turns, or notifications the server will retry', async () => {
  const spawnImpl = fakeCodex({ turn(child) {
    child.say(turnStarted());
    for (const [turnId, willRetry] of [['foreign', false], [TURN, true]]) {
      child.say({ method: 'error', params: { threadId: THREAD, turnId, willRetry, error: { message: WORKSPACE_CREDITS } } });
    }
    child.say(delta('text', WORKSPACE_CREDITS));
    child.say({ method: 'item/completed', params: { threadId: THREAD, turnId: TURN, item: {
      type: 'commandExecution', id: 'prints-error', command: 'fixture', exitCode: 0, aggregatedOutput: WORKSPACE_CREDITS,
    } } });
    child.say(turnCompleted());
  } });
  const { events, final } = await drain(start(spawnImpl));
  assert.equal(events.some(({ type }) => type === 'account-limit'), false);
  assert.equal(final.result.ok, true);
});

/** What the client answered a request of Codex's, by id, whatever order the answers came in. */
const answersFor = (child) => child.frames()
  .filter((frame) => frame.jsonrpc === '2.0' && frame.method === undefined)
  .sort((a, b) => Number(a.id) - Number(b.id));

/** One turn, from the frames the reference's tests record. */
const TURN_FRAMES = [
  turnStarted(),
  message('item/started', 'commentary', 'commentary', ''),
  delta('commentary', 'Checking files.'),
  message('item/completed', 'commentary', 'commentary', 'Checking files.'),
  message('item/started', 'answer', 'final_answer', ''),
  delta('answer', 'The issue is fixed.'),
  { method: 'item/reasoning/summaryTextDelta', params: { threadId: THREAD, turnId: TURN, itemId: 'r1', delta: 'Plan', summaryIndex: 0 } },
  { method: 'item/reasoning/summaryPartAdded', params: { threadId: THREAD, turnId: TURN, itemId: 'r1', summaryIndex: 1 } },
  { method: 'item/reasoning/summaryTextDelta', params: { threadId: THREAD, turnId: TURN, itemId: 'r1', delta: 'Act', summaryIndex: 1 } },
  { method: 'item/started', params: { item: { type: 'commandExecution', id: 'cmd1', command: 'cargo test', cwd: '/tmp/project', status: 'inProgress' } } },
  { method: 'item/completed', params: { item: { type: 'commandExecution', id: 'cmd1', status: 'completed', aggregatedOutput: 'test failed: expected 4, got 5', exitCode: 1 } } },
  { method: 'item/completed', params: { item: { type: 'fileChange', id: 'f1', status: 'completed', changes: [{ path: 'src/main.rs', kind: { type: 'update' }, diff: '- old\n+ new' }] } } },
  message('item/completed', 'answer', 'final_answer', 'The issue is fixed.'),
  { method: 'thread/tokenUsage/updated', params: { threadId: THREAD, tokenUsage: TOKEN_USAGE } },
  turnCompleted(),
];

const EDIT_INPUT = '{"type":"fileChange","id":"f1","status":"completed","changes":[{"path":"src/main.rs","kind":{"type":"update"},"diff":"- old\\n+ new"}]}';

test('a turn: the handshake, thread/start, the catalog, turn/start, its items, turn/completed', async () => {
  const spawnImpl = fakeCodex({
    model: 'actual',
    catalog: { data: [{ model: 'actual', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }] },
    turn: (child, frame, done) => {
      for (const item of TURN_FRAMES) child.say(item);
      done();
    },
  });
  const driver = start(spawnImpl, { model: 'actual', effort: 'high' });
  const { events, final } = await drain(driver);
  const child = spawnImpl.children[0];

  // providers.rs `configure_command`: app-server, with the thread limit lifted while no config sets it.
  assert.equal(spawnImpl.calls[0].command, 'codex');
  assert.deepEqual(spawnImpl.calls[0].args, ['app-server', '--enable', 'goals', '-c', 'agents.max_threads=1024']);
  assert.equal(spawnImpl.calls[0].options.cwd, '/tmp/project');

  assert.deepEqual(events, [
    { type: 'session', id: THREAD },
    { type: 'text', text: 'Checking files.', boundary: true },
    { type: 'text', text: 'The issue is fixed.', boundary: true },
    { type: 'reasoning', text: 'Plan' },
    { type: 'reasoning', text: '\n\n' },
    { type: 'reasoning', text: 'Act' },
    { type: 'tool-start', callId: 'cmd1', name: 'Bash', input: '{"command":"cargo test","cwd":"/tmp/project"}' },
    { type: 'tool-end', callId: 'cmd1', name: 'Bash', output: 'Exit code: 1\ntest failed: expected 4, got 5', isError: true, error: '' },
    { type: 'tool-start', callId: 'f1', name: 'Edit', input: EDIT_INPUT },
    { type: 'tool-end', callId: 'f1', name: 'Edit', output: 'src/main.rs\n- old\n+ new', isError: false, error: '' },
    USAGE_EVENT,
  ]);

  const frames = child.frames();
  assert.deepEqual(frames.map((frame) => frame.method), ['initialize', 'initialized', 'thread/start', 'model/list', 'turn/start']);
  // `Protocol::initial`: the handshake, with the experimental API the turn needs.
  assert.deepEqual(frames[0].params, {
    clientInfo: { name: 'dsh-agent-deck', title: 'DSH Agent Deck', version: VERSION },
    capabilities: { experimentalApi: true, requestAttestation: false },
  });
  assert.deepEqual(frames[1], { jsonrpc: '2.0', method: 'initialized', params: {} });
  // providers.rs `codex_reasoning_is_validated_then_applied_on_start_resume_and_turn`
  assert.deepEqual(frames[2], {
    jsonrpc: '2.0',
    id: 2,
    method: 'thread/start',
    params: {
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandbox: 'workspace-write',
      cwd: '/tmp/project',
      config: { model_reasoning_effort: 'high' },
      model: 'actual',
    },
  });
  assert.deepEqual(frames[3], { jsonrpc: '2.0', id: 3, method: 'model/list', params: { limit: 100, includeHidden: false } });
  assert.deepEqual(frames[4], {
    jsonrpc: '2.0',
    id: 4,
    method: 'turn/start',
    params: {
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandboxPolicy: {
        type: 'workspaceWrite',
        writableRoots: ['/tmp/project'],
        networkAccess: false,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      },
      threadId: THREAD,
      input: [{ type: 'text', text: 'Explain this project', text_elements: [] }],
      effort: 'high',
    },
  });

  assert.deepEqual(final, { result: { ok: true, error: null, cancelled: false, timedOut: false, sessionId: THREAD } });
  assert.deepEqual(driver.state, {
    decoded: 11,
    textEvents: 2,
    toolCalls: 2,
    sessionId: THREAD,
    error: null,
    readerErrors: 0,
    usage: USAGE_EVENT.usage,
    contextUsage: { usedTokens: 1040, contextWindow: 200000 },
    children: new Map(),
  });
  // The raw output is kept for the engine's fallback; a finished turn has nothing left to cancel.
  assert.equal(driver.stdout().includes('"method":"turn/completed"'), true);
  assert.equal(driver.cancel(), false);
});

test('a known thread is resumed: its goal first, then thread/resume, then the turn', async () => {
  // providers.rs `codex_modes_apply_to_start_resume_and_every_turn`, resuming a thread that was full access
  const id = 'previously-full-access-thread';
  const spawnImpl = fakeCodex({
    threadId: id,
    turn: (child, frame, done) => {
      child.say(turnStarted(id));
      done();
      child.say(turnCompleted('completed', id));
    },
  });
  const driver = start(spawnImpl, { resumeSessionId: id, sandbox: 'danger-full-access' });
  const events = [];
  for await (const event of driver.events) events.push(event);
  assert.deepEqual(events, [{ type: 'session', id: id }]);
  // An iterator as well as an async iterable: the final value is the iterator's.
  const last = await driver.events.next();
  const frames = spawnImpl.children[0].frames();
  assert.deepEqual(frames.map((frame) => frame.method), ['initialize', 'initialized', 'thread/goal/get', 'thread/resume', 'turn/start']);
  assert.deepEqual(frames[2], { jsonrpc: '2.0', id: 2, method: 'thread/goal/get', params: { threadId: id } });
  assert.deepEqual(frames[3], {
    jsonrpc: '2.0',
    id: 3,
    method: 'thread/resume',
    params: {
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      sandbox: 'danger-full-access',
      cwd: '/tmp/project',
      threadId: id,
      excludeTurns: true,
    },
  });
  assert.deepEqual(frames[4].params, {
    approvalPolicy: 'never',
    approvalsReviewer: 'user',
    sandboxPolicy: { type: 'dangerFullAccess' },
    threadId: id,
    input: [{ type: 'text', text: 'Explain this project', text_elements: [] }],
  });
  assert.deepEqual(last, { done: true, value: { result: { ok: true, error: null, cancelled: false, timedOut: false, sessionId: id } } });
  // No effort was asked for, so the catalog was never read.
  assert.equal(driver.state.decoded, 1);
});

test("the DSH session's sandbox picks the mode; an unreadable one is read-only", async () => {
  // `engine.js` `turnPermissions` maps the sandbox; `Protocol::codex_permissions` applies it.
  for (const sandbox of ['read-only', null, 'a-typo']) {
    const spawnImpl = fakeCodex({
      turn: (child, frame, done) => {
        done();
        child.say(turnCompleted());
      },
    });
    const { final } = await drain(start(spawnImpl, { sandbox }));
    const frames = spawnImpl.children[0].frames();
    const turn = frames.find((frame) => frame.method === 'turn/start').params;
    assert.deepEqual(turn.sandboxPolicy, { type: 'readOnly', networkAccess: false }, String(sandbox));
    assert.equal(turn.approvalPolicy, 'never');
    assert.equal(frames[2].params.sandbox, 'read-only');
    assert.equal(final.result.ok, true);
  }
});

test('a thread with an active goal has it paused before it loads, and read again when the turn ends', async () => {
  // providers.rs `jev_mcp_config_is_added_to_codex_start_and_resume_without_resetting_history`; goals.rs `goal_response`
  const goal = (status) => ({
    threadId: THREAD, objective: 'ship it', status, tokenBudget: null, tokensUsed: 10, timeUsedSeconds: 5, createdAt: 1, updatedAt: 2,
  });
  let reads = 0;
  const spawnImpl = fakeCodex({
    goal: (child, frame, reply) => reply({ goal: goal(reads++ === 0 ? 'active' : 'paused') }),
    goalSet: (child, frame, reply) => reply({ goal: goal('paused') }),
    turn: (child, frame, done) => {
      child.say(turnStarted());
      done();
      child.say(turnCompleted());
    },
  });
  const { final } = await drain(start(spawnImpl, { resumeSessionId: THREAD }));
  const frames = spawnImpl.children[0].frames();
  assert.deepEqual(frames.map((frame) => frame.method), [
    'initialize', 'initialized', 'thread/goal/get', 'thread/goal/set', 'thread/resume', 'turn/start', 'thread/goal/get',
  ]);
  assert.deepEqual(frames[3].params, { threadId: THREAD, status: 'paused' });
  assert.deepEqual(final.result, { ok: true, error: null, cancelled: false, timedOut: false, sessionId: THREAD });
});


test('an abort interrupts the turn and ends it cancelled', async () => {
  const controller = new AbortController();
  const spawnImpl = fakeCodex({
    turn: (child) => {
      child.say(turnStarted());
      child.say(delta('answer', 'Partial answer'));
    },
    interrupt: (child) => {
      // Codex ends the interrupted turn; what it says after Stop is not read.
      child.say(delta('answer', 'Too late'));
      child.say(turnCompleted('interrupted'));
      child.exit(0);
    },
  });
  const driver = start(spawnImpl, { signal: controller.signal });
  assert.deepEqual(await driver.events.next(), { done: false, value: { type: 'session', id: THREAD } });
  assert.deepEqual(await driver.events.next(), { done: false, value: { type: 'text', text: 'Partial answer', boundary: true } });
  controller.abort();
  // `Protocol::cancel`: the turn is interrupted where it runs.
  assert.deepEqual(spawnImpl.children[0].frames().at(-1), {
    jsonrpc: '2.0', id: 4, method: 'turn/interrupt', params: { threadId: THREAD, turnId: TURN },
  });
  assert.deepEqual(await driver.events.next(), {
    done: true,
    value: { result: { ok: false, error: 'cancelled', cancelled: true, timedOut: false, sessionId: THREAD } },
  });
  assert.equal(driver.cancel(), false, 'answered once');
});

test('cancel() stops the turn the same way, declining what waited for the user first', async () => {
  // `run_process_with_tools`, its Stop arm: `cancel_requests`, then `protocol.cancel()`.
  const spawnImpl = fakeCodex({
    turn: (child) => {
      child.say(turnStarted());
      child.say({ id: 77, method: 'item/commandExecution/requestApproval', params: { command: 'git status', itemId: 'tool1' } });
    },
    interrupt: (child) => child.exit(0),
  });
  const driver = start(spawnImpl, { handleRequest: () => new Promise(() => {}) });
  await driver.events.next();
  await tick();
  assert.equal(driver.cancel(), true);
  assert.equal(driver.cancel(), false, 'answered once');
  assert.deepEqual(await driver.events.next(), {
    done: true,
    value: { result: { ok: false, error: 'cancelled', cancelled: true, timedOut: false, sessionId: THREAD } },
  });
  // The decline is answered before the process is closed; the interrupt went out at once.
  assert.deepEqual(spawnImpl.children[0].frames().slice(-2), [
    { jsonrpc: '2.0', id: 4, method: 'turn/interrupt', params: { threadId: THREAD, turnId: TURN } },
    { jsonrpc: '2.0', id: 77, result: { decision: 'decline' } },
  ]);
});

test('worker cancellation waits for native Codex exit after the RPC transport closes', async () => {
  const controller = new AbortController();
  const opening = Promise.withResolvers();
  const closing = Promise.withResolvers();
  const spawnImpl = fakeCodex({
    turn: (child) => {
      child.say(turnStarted());
      child.say(delta('answer', 'Running'));
    },
    onEnd: (child) => closing.resolve(child),
  });
  const runner = withDrivers({ async run() { throw new Error('expected Codex driver'); } }, {
    drivers: { codex: options => start(spawnImpl, { ...options, timeoutMs: 60 }) },
  });
  let returned = false;
  const result = runner.run({
    id: 'codex-worker', entry: getAgent('codex'), prompt: 'First request', signal: controller.signal,
    onEvent: (event) => { if (event?.text === 'Running') opening.resolve(); },
  }).finally(() => { returned = true; });
  await opening.promise;
  controller.abort();
  assert.equal(runner.cancel('codex-worker'), true);
  // A scripted idle timeout closes RPC without ending its app-server process.
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('RPC never closed')), 2000); });
  const child = await Promise.race([closing.promise, limit]).finally(() => clearTimeout(timer));
  assert.equal(returned, false);
  assert.ok(runner.activeRuns().includes('codex-worker'));
  child.exit(0);
  assert.equal((await result).sessionId, THREAD);
  assert.equal((await result).cancelled, true);
  assert.deepEqual(runner.activeRuns(), []);
});

test('an error notification fails the turn with its message, and the cause stderr names', async () => {
  // providers.rs `Protocol::codex`, its `error` arm; providers/diagnostics.rs `failure`
  const spawnImpl = fakeCodex({
    turn: (child, frame, done) => {
      child.stderr.emit('data', 'warning: experimental feature\nError: login required\n');
      child.say({ method: 'error', params: { threadId: THREAD, turnId: TURN, error: { message: 'Unauthorized' }, willRetry: false } });
      done();
      child.say(turnStarted());
      child.say(turnCompleted());
    },
  });
  const driver = start(spawnImpl);
  const { events, final } = await drain(driver);
  const error = 'Unauthorized\nError: login required\nDetails:\nwarning: experimental feature\nError: login required';
  // The turn's own completion, after the error, changes nothing.
  assert.deepEqual(events, [{ type: 'session', id: THREAD }, { type: 'error', message: error }]);
  assert.deepEqual(final, { result: { ok: false, error, cancelled: false, timedOut: false, sessionId: THREAD } });
  assert.equal(driver.state.error, error);
});

test('what Codex asks of its client goes to handleRequest', async () => {
  // providers.rs `codex_approval_is_pending_until_explicit_response`;
  // codex_stream_tests.rs `child_approval_requests_wait_for_the_user_and_preserve_the_rpc_id`
  const asked = [];
  const spawnImpl = fakeCodex({
    turn: (child, frame, done) => {
      child.say({ id: 77, method: 'item/commandExecution/requestApproval', params: { command: 'git status', itemId: 'tool1' } });
      child.say({
        id: 78,
        method: 'item/permissions/requestApproval',
        params: { threadId: 'child', turnId: 'child-turn', itemId: 'tool', command: 'pwd', permissions: { fileSystem: { write: ['/tmp'] } } },
      });
      child.say({ id: 79, method: 'item/fileChange/requestApproval', params: { reason: 'Edit src/main.rs', itemId: 'tool2' } });
      done();
    },
    // Codex waits for the decisions before the turn goes on.
    wrote: (child, frame) => {
      if (frame.id !== 79) return;
      child.say(turnStarted());
      child.say(turnCompleted());
    },
  });
  const { final } = await drain(start(spawnImpl, {
    handleRequest: (request) => {
      asked.push(request);
      return request.label !== 'Edit src/main.rs';
    },
  }));
  assert.deepEqual(answersFor(spawnImpl.children[0]), [
    { jsonrpc: '2.0', id: 77, result: { decision: 'accept' } },
    { jsonrpc: '2.0', id: 78, result: { permissions: { fileSystem: { write: ['/tmp'] } }, scope: 'turn' } },
    { jsonrpc: '2.0', id: 79, result: { decision: 'decline' } },
  ]);
  assert.deepEqual(asked.map((request) => [request.type, request.method, request.label]), [
    ['approval', 'item/commandExecution/requestApproval', 'git status'],
    ['approval', 'item/permissions/requestApproval', 'pwd'],
    ['approval', 'item/fileChange/requestApproval', 'Edit src/main.rs'],
  ]);
  assert.deepEqual(final.result, { ok: true, error: null, cancelled: false, timedOut: false, sessionId: THREAD });
});

test('without a handler a request Codex makes is refused: -32601, or -32602 for another thread', async () => {
  // codex_stream_tests.rs `unknown_foreign_requests_receive_an_error_without_entering_pending_queue`
  const spawnImpl = fakeCodex({
    turn: (child, frame, done) => {
      child.say({ id: 77, method: 'item/unknownInteractiveRequest', params: { threadId: 'child', turnId: 'child-turn', itemId: 'tool' } });
      child.say({ id: 78, method: 'item/commandExecution/requestApproval', params: { command: 'git status', itemId: 'tool1' } });
      child.say({
        id: 79,
        method: 'item/tool/requestUserInput',
        params: { threadId: THREAD, turnId: TURN, questions: [{ id: 'q', header: 'H', question: 'Which?', options: [{ label: 'A', description: 'a' }] }] },
      });
      done();
      child.say(turnStarted());
      child.say(turnCompleted());
    },
  });
  const { final } = await drain(start(spawnImpl));
  assert.deepEqual(answersFor(spawnImpl.children[0]), [
    { jsonrpc: '2.0', id: 77, error: { code: -32602, message: 'This client is not handling the requested thread or turn' } },
    { jsonrpc: '2.0', id: 78, error: { code: -32601, message: 'This client does not support this interactive request' } },
    { jsonrpc: '2.0', id: 79, error: { code: -32601, message: 'This client does not support this interactive request' } },
  ]);
  // A refused request is not a failed turn.
  assert.deepEqual(final.result, { ok: true, error: null, cancelled: false, timedOut: false, sessionId: THREAD });
});

test('a client-side tool call is answered by handleRequest, or as a client without host tools does', async () => {
  // providers/host_tools.rs `host_tool_request` and `reply`
  const call = (id, params) => ({ id, method: 'item/tool/call', params });
  const spawnImpl = fakeCodex({
    turn: (child, frame, done) => {
      child.say(turnStarted());
      child.say(call(5, { threadId: THREAD, turnId: TURN, namespace: 'hub', tool: 'note', arguments: { text: 'hi' }, callId: 'c1' }));
      child.say(call(6, { turnId: TURN, namespace: 'hub', tool: 'note', arguments: {}, callId: 'c2' }));
      child.say(call(7, { threadId: THREAD, turnId: TURN, namespace: 'hub', tool: 'boom', arguments: {}, callId: 'c3' }));
      done();
    },
    wrote: (child, frame) => {
      if (frame.id === 7) child.say(turnCompleted());
    },
  });
  const asked = [];
  const { final } = await drain(start(spawnImpl, {
    handleRequest: async (request) => {
      asked.push(request);
      if (request.params.tool === 'boom') throw new Error('tool exploded');
      return { ok: true, echo: request.params.arguments };
    },
  }));
  assert.deepEqual(answersFor(spawnImpl.children[0]), [
    { jsonrpc: '2.0', id: 5, result: { contentItems: [{ type: 'inputText', text: '{"ok":true,"echo":{"text":"hi"}}' }], success: true } },
    { jsonrpc: '2.0', id: 6, result: { contentItems: [{ type: 'inputText', text: 'Host tool request does not belong to the active turn' }], success: false } },
    { jsonrpc: '2.0', id: 7, result: { contentItems: [{ type: 'inputText', text: 'tool exploded' }], success: false } },
  ]);
  assert.deepEqual(asked.map((request) => [request.type, request.method, request.params.tool]), [
    ['tool', 'item/tool/call', 'note'],
    ['tool', 'item/tool/call', 'boom'],
  ]);
  assert.equal(final.result.ok, true);

  const bare = fakeCodex({
    turn: (child, frame, done) => {
      child.say(turnStarted());
      child.say(call(5, { threadId: THREAD, turnId: TURN, namespace: 'hub', tool: 'note', arguments: {}, callId: 'c1' }));
      done();
      child.say(turnCompleted());
    },
  });
  await drain(start(bare));
  assert.deepEqual(answersFor(bare.children[0]), [{
    jsonrpc: '2.0',
    id: 5,
    result: { contentItems: [{ type: 'inputText', text: 'Host tools are unavailable in this client' }], success: false },
  }]);
});

test('a question from Codex is forwarded to handleRequest, and a wrong answer is refused', async () => {
  // providers.rs `codex_structured_questions_are_forwarded_before_reply`; providers/host_inputs.rs `answer`
  const question = { id: 'q', header: 'Choice', question: 'Which?', isOther: false, isSecret: false, options: [{ label: 'A', description: 'First' }] };
  const asking = () => fakeCodex({
    threadId: 'thread',
    turnId: 'turn',
    turn: (child, frame, done) => {
      child.say(turnStarted('thread', 'turn'));
      child.say({
        id: 'question-rpc',
        method: 'item/tool/requestUserInput',
        params: { threadId: 'thread', turnId: 'turn', itemId: 'question', isBlocking: true, questions: [question] },
      });
      done();
    },
    // Codex waits for the answer before the turn goes on.
    wrote: (child, frame) => {
      if (frame.id === 'question-rpc') child.say(turnCompleted('completed', 'thread', 'turn'));
    },
  });
  const asked = [];
  const answered = asking();
  const { events, final } = await drain(start(answered, {
    handleRequest: (request) => {
      asked.push(request);
      return { answers: { q: ['A'] } };
    },
  }));
  assert.deepEqual(asked, [{ type: 'input', method: 'item/tool/requestUserInput', data: { kind: 'questions', questions: [question] } }]);
  assert.deepEqual(events, [{ type: 'session', id: 'thread' }]);
  assert.deepEqual(final.result, { ok: true, error: null, cancelled: false, timedOut: false, sessionId: 'thread' });
  assert.deepEqual(answersFor(answered.children[0]), [{
    jsonrpc: '2.0', id: 'question-rpc', result: { answers: { q: { answers: ['A'] } } },
  }]);

  const refused = asking();
  await drain(start(refused, { handleRequest: () => ({ answers: { q: ['Z'] } }) }));
  assert.deepEqual(answersFor(refused.children[0]), [{
    jsonrpc: '2.0',
    id: 'question-rpc',
    error: { code: -32602, message: 'Response contains an option that was not offered' },
  }]);
});

test('a silent process is timed out by the idle watch; one that quits or cannot start fails the turn', async () => {
  const silent = fakeCodex({ turn: () => {} });
  const timedOut = await drain(start(silent, { timeoutMs: 30 }));
  assert.deepEqual(timedOut.final, {
    result: { ok: false, error: 'timed out after 30ms', cancelled: false, timedOut: true, sessionId: THREAD },
  });

  // `run_process_with_tools`: stdout closing before the turn completed.
  const quitting = fakeCodex({
    on: (child, frame) => {
      if (frame.method !== 'thread/start') return false;
      child.stderr.emit('data', 'Error: config invalid\n');
      child.exit(2);
      return true;
    },
  });
  const quit = await drain(start(quitting));
  // The failure also reaches the engine as an `error` event, so raw frames are never read as a reply.
  assert.deepEqual(quit.events, [{
    type: 'error',
    message: `Agent exited before completing its response
Error: config invalid`,
  }]);
  assert.deepEqual(quit.final, {
    result: { ok: false, error: 'Agent exited before completing its response\nError: config invalid', cancelled: false, timedOut: false, sessionId: null },
  });

  const missing = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { writable: true, write() {}, end() {} };
    queueMicrotask(() => child.emit('error', new Error('spawn codex ENOENT')));
    return child;
  };
  const lost = await drain(start(missing));
  assert.deepEqual(lost.final, {
    result: { ok: false, error: 'Could not start codex: spawn codex ENOENT', cancelled: false, timedOut: false, sessionId: null },
  });
});

test('what run_inner refuses never starts a process', async () => {
  // providers.rs `review_supported`, `validate_reasoning_effort`
  const spawnImpl = fakeCodex({});
  const review = await drain(start(spawnImpl, { sandbox: 'review' }));
  assert.match(review.final.result.error, /^Approve for me needs Claude Code's auto mode/);
  const effort = await drain(start(spawnImpl, { effort: 'high level' }));
  assert.equal(effort.final.result.error, 'Unsupported reasoning effort for this provider');
  const aborted = await drain(start(spawnImpl, { signal: AbortSignal.abort() }));
  assert.deepEqual(aborted.final, {
    result: { ok: false, error: 'cancelled', cancelled: true, timedOut: false, sessionId: null },
  });
  assert.equal(spawnImpl.calls.length, 0);
  assert.deepEqual([review.events, effort.events, aborted.events], [[], [], []]);
});

test('an explicit Codex skill is a typed input after images and optional text, including command-like arguments', async () => {
  const skill = { name: 'review', path: 'C:/workspace/.agents/skills/review/SKILL.md' };
  const image = { type: 'localImage', path: 'C:/store/screenshot.png' };
  for (const prompt of ['', '$review Check cancellation', '/review', '/compact', '/goal pause']) {
    const received = [];
    const spawnImpl = fakeCodex({ turn: (child, frame, done) => {
      received.push(frame.params.input);
      child.say(turnStarted());
      child.say(turnCompleted('completed'));
      done();
    } });
    const images = prompt ? [image] : [];
    const { final } = await drain(start(spawnImpl, { prompt, skill, images }));
    assert.equal(final.result.ok, true);
    const text = prompt ? [{ type: 'text', text: prompt, text_elements: [] }] : [];
    assert.deepEqual(received, [[...images, ...text, { type: 'skill', ...skill }]]);
  }
});

test('the images of the prompt go ahead of its text, as localImage elements', async () => {
  // `providers.rs` `prompt_content` with `attachments.rs` `load("codex", ..)`: the app-server's v2
  // `TurnStartParams` takes a stored image by its path (`LocalImageUserInput`).
  const seen = [];
  const spawnImpl = fakeCodex({
    turn: (child, frame, done) => {
      seen.push(frame.params.input);
      child.say(turnStarted());
      child.say(turnCompleted('completed'));
      done();
    },
  });
  const images = [{ type: 'localImage', path: 'C:/store/9f/img-1.png' }, { type: 'localImage', path: 'C:/store/9f/img-2.png' }];
  const text = { type: 'text', text: 'Explain this project', text_elements: [] };
  const { final } = await drain(start(spawnImpl, { images }));
  assert.deepEqual(seen, [[...images, text]], 'the images, then the prompt as its own text element');
  assert.equal(final.result.ok, true);
  // Without images the input is the text alone, as before.
  await drain(start(spawnImpl, {}));
  assert.deepEqual(seen.at(-1), [text]);
  // A prompt of images alone is sent as such, and nothing that is not a block is sent.
  await drain(start(spawnImpl, { images: [images[0], 'not a block', null], prompt: '' }));
  assert.deepEqual(seen.at(-1), [images[0]]);
});

/* ------------------------------------------------------------------ steering */

/** The steer events of a run as `(id, status, mode)`: `steer_events` (steering.rs:688). */
const steerStatuses = (events) => events.filter((event) => event.type === 'steer').map((event) => [event.id, event.status, event.mode]);
const pick = (object, keys) => Object.fromEntries(keys.map((key) => [key, object[key]]));
const steersSent = (child) => child.frames().filter((frame) => frame.method === 'turn/steer');
const turnsSent = (child) => child.frames().filter((frame) => frame.method === 'turn/start');
async function until(predicate, message) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(message);
    await tick(5);
  }
}
/** An open turn: `turn/start` answered, and not completed until the test says so. */
const OPEN = { turn: (child, frame, done) => done() };

test('background job management uses the live app-server without interrupting or starting a turn', async () => {
  let pending = [{ itemId: 'item', processId: 'native-job', command: 'short test command', osPid: 1000 }];
  const spawnImpl = fakeCodex({
    ...OPEN,
    on(child, frame, reply) {
      if (frame.method === 'thread/backgroundTerminals/list') {
        reply({ data: pending, nextCursor: null });
        return true;
      }
      if (frame.method === 'thread/backgroundTerminals/terminate') {
        const terminated = pending.some(job => job.processId === frame.params.processId);
        pending = pending.filter(job => job.processId !== frame.params.processId);
        reply({ terminated });
        return true;
      }
      return false;
    },
  });
  const driver = start(spawnImpl);
  const run = drain(driver);
  const child = spawnImpl.children[0];
  await until(() => turnsSent(child).length === 1, 'the turn did not open');
  const list = await driver.backgroundJobs();
  assert.equal(list.ok, true);
  assert.equal(list.jobs.length, 1);
  const stop = await driver.backgroundJobs(list.jobs[0].id);
  assert.deepEqual(stop, { ok: true, jobs: [] });
  child.say(turnCompleted('completed'));
  assert.equal((await run).final.result.ok, true);
  assert.equal((await driver.backgroundJobs()).ok, false);
  assert.deepEqual(child.frames().filter(frame => frame.method).map(frame => frame.method), [
    'initialize', 'initialized', 'thread/start', 'turn/start',
    'thread/backgroundTerminals/list', 'thread/backgroundTerminals/list', 'thread/backgroundTerminals/terminate',
  ]);
});

test('Codex steers the active turn live, and the echo of the steer says it was taken', async () => {
  // steering.rs `codex_steers_the_active_turn_live` (steering.rs:781).
  const inputs = [];
  const spawnImpl = fakeCodex({ turn: (child, frame, done) => { inputs.push(frame.params.input); done(); } });
  const driver = start(spawnImpl);
  const run = drain(driver);
  const child = spawnImpl.children[0];
  await until(() => turnsSent(child).length === 1, 'the turn did not open');
  await tick(10);
  assert.deepEqual(driver.steer({ id: 's1', text: '  focus on the parser  ' }), { ok: true, mode: 'live' });
  const steer = steersSent(child)[0];
  assert.equal(steer.params.expectedTurnId, TURN);
  assert.equal(steer.params.threadId, THREAD);
  assert.deepEqual(steer.params.input, [{ type: 'text', text: 'focus on the parser', text_elements: [] }]);
  child.say({ id: steer.id, result: { turnId: TURN } });
  // Recorded from codex app-server: the steer is echoed as a userMessage item when consumed.
  child.say({ method: 'item/started', params: { threadId: THREAD, turnId: TURN, item: { type: 'userMessage', id: 'u2', content: [{ type: 'text', text: 'focus on the parser', text_elements: [] }] } } });
  await until(() => driver.state.decoded >= 2, 'the steer answer and its echo were not read');
  child.say(turnCompleted('completed'));
  const { events, final } = await run;
  assert.deepEqual(pick(final.result, ['ok', 'error', 'cancelled']), { ok: true, error: null, cancelled: false });
  assert.deepEqual(steerStatuses(events), [['s1', 'pending', 'live'], ['s1', 'delivered', 'live']]);
  assert.deepEqual(inputs, [[{ type: 'text', text: 'Explain this project', text_elements: [] }]], 'one turn: the steer never started another');
  assert.deepEqual(driver.steer({ id: 'late', text: 'too late' }), { ok: false, error: 'The turn is over; the message stays queued.' });
});

test('Codex holds a steer for the next turn of the same thread', async () => {
  // steering.rs `codex_holds_a_steer_for_the_next_turn_of_the_same_thread` (steering.rs:803).
  const inputs = [];
  const spawnImpl = fakeCodex({
    // Initialize waits until the test has steered into the opening turn.
    on: (child, frame) => frame.method === 'initialize',
    turn: (child, frame, done) => { inputs.push(frame.params.input); done(); },
  });
  const skill = { name: 'brief', path: '/workspace/.agents/skills/brief/SKILL.md' };
  const driver = start(spawnImpl, { skill });
  const run = drain(driver);
  const child = spawnImpl.children[0];
  await until(() => child.frames().some((frame) => frame.method === 'initialize'), 'initialize was not sent');
  // No turn yet: held instead of refused.
  assert.deepEqual(driver.steer({ id: 'first', text: 'first steer' }), { ok: true, mode: 'next-turn' });
  assert.deepEqual(steersSent(child), []);
  child.say({ id: child.frames().find((frame) => frame.method === 'initialize').id, result: {} });
  await until(() => turnsSent(child).length === 1, 'the turn did not open');
  await tick(10);
  // A turn/steer that loses the race with the turn's end is refused, then held.
  assert.deepEqual(driver.steer({ id: 'second', text: 'second steer' }), { ok: true, mode: 'live' });
  const steer = steersSent(child)[0];
  child.say(turnCompleted('completed'));
  await tick(20);
  // Decoded so far: the session, and the second steer's acceptance; the first has not been sent yet.
  assert.deepEqual([driver.state.decoded, turnsSent(child).length], [2, 1], 'the run waits for the steer answer: only its acceptance is reported so far');
  child.say({ id: steer.id, error: { code: -32600, message: 'no active turn' } });
  await until(() => turnsSent(child).length === 2, 'the steered turn did not start');
  const turn = turnsSent(child)[1];
  assert.equal(turn.params.threadId, THREAD);
  assert.deepEqual(turn.params.input, [{ type: 'text', text: 'first steer\n\nsecond steer', text_elements: [] }]);
  child.say(turnStarted());
  child.say(turnCompleted('completed'));
  const { events, final } = await run;
  assert.deepEqual(pick(final.result, ['ok', 'error', 'cancelled']), { ok: true, error: null, cancelled: false });
  assert.deepEqual(steerStatuses(events), [
    ['first', 'pending', 'next-turn'], ['second', 'pending', 'next-turn'],
    ['first', 'delivered', 'next-turn'], ['second', 'delivered', 'next-turn'],
  ]);
  assert.deepEqual(events.filter(({ boundary }) => boundary).map(({ id }) => id), ['first', 'second']);
  assert.equal(inputs.length, 2, 'the steered turn ran on the same thread');
  assert.deepEqual(inputs.flat().filter((part) => part.type === 'skill'), [{ type: 'skill', ...skill }]);
});

test('a Codex run that ends before a live steer was echoed reports it, and steers are validated', async () => {
  // steering.rs `a_failed_or_stopped_run_reports_undelivered_steers` (steering.rs:768) and `steers_ended` (steering.rs:662).
  const spawnImpl = fakeCodex(OPEN);
  const driver = start(spawnImpl);
  const run = drain(driver);
  const child = spawnImpl.children[0];
  await until(() => turnsSent(child).length === 1, 'the turn did not open');
  await tick(10);
  const write = /Write a steering message under 16 MiB\./;
  assert.match(driver.steer({ id: 'a', text: '   ' }).error, write);
  assert.match(driver.steer({ id: 'a', text: 'x'.repeat(16 * 1024 * 1024 + 1) }).error, write);
  for (let n = 0; n < 16; n += 1) assert.equal(driver.steer({ id: String(n), text: `steer ${n}` }).ok, true);
  assert.match(driver.steer({ id: 'over', text: 'one more' }).error, /Too many steering messages are waiting; the message stays queued\./);
  // Codex takes them all; then the turn fails before echoing any: each is reported failed, and nothing that was refused reports.
  for (const steer of steersSent(child)) child.say({ id: steer.id, result: { turnId: TURN } });
  await until(() => driver.state.decoded >= 16, 'the steer answers were not read');
  child.say({ method: 'turn/completed', params: { threadId: THREAD, turnId: TURN, turn: { id: TURN, status: 'failed', error: 'boom' } } });
  const { events, final } = await run;
  assert.deepEqual(pick(final.result, ['ok', 'error', 'cancelled']), { ok: false, error: 'boom', cancelled: false });
  const ids = new Array(16).fill(0).map((_, n) => String(n));
  assert.deepEqual(steerStatuses(events), [...ids.map((id) => [id, 'pending', 'live']), ...ids.map((id) => [id, 'failed', 'live'])]);
});

/* ------------------------------------------------ steered native commands */

test('a native command steered while a turn runs waits for the boundary and uses its own RPC', () => {
  const p = protocol();
  const steer = p.steer('compact', '/compact');
  assert.equal(steer.mode, 'next-turn', 'turn/steer would give the command to the model as text');
  assert.deepEqual(steer.step.write, []);
  assert.deepEqual(steer.step.events, [{ type: 'steer', id: 'compact', text: '/compact', status: 'pending', mode: 'next-turn' }]);
  const ended = p.receive(turnCompleted());
  assert.equal(ended.done, false);
  assert.deepEqual(ended.write, [{ id: 3, method: 'thread/compact/start', params: { threadId: THREAD } }]);
  assert.deepEqual(ended.events.filter((event) => event.type === 'steer').map((event) => [event.id, event.status, event.mode]),
    [['compact', 'delivered', 'next-turn']]);
  assert.equal(p.steerCount(), 0);
});

test('a held native command is never joined with text, and opening-prompt images do not block it', () => {
  const p = createCodexProtocol({
    resumeSessionId: THREAD,
    prompt: 'Explain this project',
    images: [{ type: 'localImage', path: '/tmp/screenshot.png' }],
  });
  // No turn is open: both steers wait, in order.
  assert.equal(p.steer('review', '/review   Check timers\nand cancellation').mode, 'next-turn');
  assert.equal(p.steer('text', 'then fix them').mode, 'next-turn');
  const review = p.receive(turnCompleted());
  assert.equal(review.done, false);
  assert.deepEqual(review.write, [{
    id: 3,
    method: 'review/start',
    params: {
      threadId: THREAD,
      target: { type: 'custom', instructions: 'Check timers\nand cancellation' },
      delivery: 'inline',
    },
  }], 'the command ran alone: the following text is not review instructions');
  assert.deepEqual(review.events.filter((event) => event.type === 'steer').map((event) => [event.id, event.status]),
    [['review', 'delivered']]);
  // The text after the command runs only after the review turn.
  const text = p.receive(turnCompleted());
  const turn = text.write.find((frame) => frame.method === 'turn/start');
  assert.ok(turn);
  assert.deepEqual(turn.params.input, [{ type: 'text', text: 'then fix them', text_elements: [] }]);
  assert.deepEqual(text.events.filter((event) => event.type === 'steer').map((event) => [event.id, event.status]),
    [['text', 'delivered']]);
  assert.equal(p.steerCount(), 0);
});

test('skills/changed and serverRequest/resolved are notifications with no reply and do not block a native command', () => {
  const p = createCodexProtocol({ prompt: '/compact' });
  for (const frame of [{ method: 'skills/changed', params: {} }, { method: 'serverRequest/resolved', params: { requestId: 7 } }]) {
    const step = p.receive(frame);
    assert.deepEqual([step.write, step.failure, step.done], [[], null, false]);
  }
  const sent = p.receive({ id: 2, result: { thread: { id: THREAD } } });
  assert.deepEqual(sent.write, [{ id: 3, method: 'thread/compact/start', params: { threadId: THREAD } }]);
});
