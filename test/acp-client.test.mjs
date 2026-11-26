/**
 * The ACP client side against PandaCode's own tests: every fixture here is
 * transcribed from the Rust test named beside it (`providers/acp.rs`,
 * `providers.rs`, `cline.rs`, `kilo.rs`, `devin.rs`).
 *
 * Nothing touches the disk or starts a process: the `fsImpl` and `terminalImpl`
 * a client is given throw if they were ever called, and the one test that goes
 * through the real transport uses a scripted fake process.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { RpcError, openJsonRpcProcess } from '../src/jsonrpc-stdio.js';
import { ACP_CLIENT_CAPABILITIES, createAcpClient } from '../src/acp-client.js';

const METHOD = 'session/request_permission';

/** `acp.rs` test helper `permission()` (2226): one allow, one reject. */
const PERMISSION = Object.freeze({
  sessionId: 'remote',
  toolCall: { title: 'Run command', kind: 'execute' },
  options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }],
});
const WITH = (kind, options = PERMISSION.options) => ({ ...PERMISSION, toolCall: { ...PERMISSION.toolCall, kind }, options });

const SELECTED = (optionId) => ({ outcome: { outcome: 'selected', optionId } });
const CANCELLED = { outcome: { outcome: 'cancelled' } };
const STRUCTURED_INPUT = 'The agent requested structured input. Answer in chat when the turn finishes.';

/** A client whose `approve` answers `answer` (a value, or a function of the request) and records what it was asked. */
function rigged(options = {}) {
  const asked = [];
  const notes = [];
  let answer = 'once';
  const client = createAcpClient({
    sessionId: 'remote',
    onStatus: (text) => notes.push(text),
    approve: (request) => {
      asked.push(request);
      return typeof answer === 'function' ? answer(request) : answer;
    },
    ...options,
  });
  return { client, asked, notes, answer: (value) => { answer = value; } };
}

test('the reference declares no client capability', () => {
  // `providers.rs` `Protocol::initial` (1980), `acp.rs` `handshake` (973) and
  // `inspect_state` (1111), `devin.rs` `initialize` (72): all send
  // `"clientCapabilities":{}`: no `fs`, no `terminal`, nothing.
  const client = createAcpClient({ harness: 'opencode' });
  assert.deepEqual(client.capabilities, {});
  assert.equal(client.capabilities, ACP_CLIENT_CAPABILITIES);
  assert.ok(Object.isFrozen(client.capabilities));
});

test('every request other than a permission request is declined with -32601, and nothing is executed', async () => {
  // `providers.rs` `Protocol::kimi` (2503): `_ if value.get("id").is_some() &&
  // !method.is_empty()` answers "Client capability not supported". Test:
  // `unsupported_reverse_rpc_gets_error_instead_of_hanging` (5277).
  const forbidden = () => { throw new Error('the reference executes nothing for the agent'); };
  const client = createAcpClient({
    harness: 'opencode',
    sandbox: 'danger-full-access',
    sessionId: 'remote',
    cwd: 'D:/work',
    fsImpl: { readFile: forbidden, readFileSync: forbidden, writeFile: forbidden, writeFileSync: forbidden },
    terminalImpl: { spawn: forbidden, exec: forbidden, output: forbidden, kill: forbidden },
  });
  for (const method of [
    'fs/read_text_file', 'fs/write_text_file',
    'terminal/create', 'terminal/output', 'terminal/wait_for_exit', 'terminal/kill', 'terminal/release',
    'session/request_input', 'session/set_mode', 'something/new',
  ]) {
    await assert.rejects(
      client.handle(method, { path: 'src/app.ts', sessionId: 'remote', line: 1, limit: 100 }),
      (error) => error instanceof RpcError && error.code === -32601
        && error.message === 'Client capability not supported' && error.data === undefined,
      method,
    );
  }
});

test('the client answers what the transport hands it from the agent', async () => {
  // The frame is the one `acp.rs`
  // `readiness_declines_agent_requests_without_authentication_or_prompts`
  // (1423) has an agent send; there discovery answers -32601 too.
  const child = new EventEmitter();
  const written = [];
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { writable: true, write: (line) => written.push(JSON.parse(line)), end() { child.stdin.writable = false; } };
  const notes = [];
  const client = createAcpClient({ harness: 'opencode', sandbox: 'workspace-write', onStatus: (text) => notes.push(text) });
  const rpc = openJsonRpcProcess({ command: 'opencode', args: ['acp'], env: {}, spawnImpl: () => child, platform: 'linux' });
  rpc.onRequest((method, params) => client.handle(method, params));
  const say = (frame) => child.stdout.emit('data', `${JSON.stringify(frame)}\n`);
  const tick = () => new Promise((resolve) => { setTimeout(resolve, 10); });

  // Before the session id is known, a request naming a session is not this run's.
  say({ jsonrpc: '2.0', id: 90, method: 'fs/write_text_file', params: { path: 'unused', content: 'must not write' } });
  await tick();
  say({ jsonrpc: '2.0', id: 'early', method: METHOD, params: PERMISSION });
  await tick();
  client.sessionId = 'remote';
  say({ jsonrpc: '2.0', id: 'later', method: METHOD, params: PERMISSION });
  await tick();

  assert.deepEqual(written, [
    { jsonrpc: '2.0', id: 90, error: { code: -32601, message: 'Client capability not supported' } },
    { jsonrpc: '2.0', id: 'early', result: CANCELLED },
    { jsonrpc: '2.0', id: 'later', result: SELECTED('no') },
  ]);
  assert.deepEqual(notes, ['Declined without asking: Run command']);
  rpc.close();
});

test('standard and accept-edits wait for the user, a foreign session is cancelled, full access answers itself', async () => {
  // `acp.rs` `acp_approvals_wait_in_standard_and_auto_edit_modes_and_cancel_foreign_requests` (2230).
  for (const harness of ['opencode', 'antigravity']) {
    for (const mode of ['ask', 'auto']) {
      const { client, asked, answer } = rigged({ harness, mode });
      answer('reject');
      assert.deepEqual(await client.handle(METHOD, PERMISSION), SELECTED('no'));
      assert.deepEqual(asked, [{
        harness, sessionId: 'remote', mode, title: 'Run command', toolCall: PERMISSION.toolCall, options: PERMISSION.options,
      }]);
      // The option the harness offered, by the id it offered:
      // `providers.rs` `kimi_approval_uses_offered_option_id` (5240).
      const custom = rigged({ harness, mode });
      assert.deepEqual(await custom.client.handle(METHOD, {
        sessionId: 'remote',
        toolCall: { title: 'Edit file' },
        options: [{ optionId: 'custom-yes', kind: 'allow_once' }, { optionId: 'custom-no', kind: 'reject_once' }],
      }), SELECTED('custom-yes'));

      const foreign = rigged({ harness, mode });
      assert.deepEqual(await foreign.client.handle(METHOD, { ...PERMISSION, sessionId: 'other' }), CANCELLED);
      assert.deepEqual(foreign.asked, []);
    }
    const full = rigged({ harness, mode: 'full' });
    assert.deepEqual(await full.client.handle(METHOD, PERMISSION), SELECTED('yes'));
    assert.deepEqual(full.asked, []);
  }
});

test('the DSH sandbox picks the mode the way turnPermissions does', async () => {
  const modeOf = (options) => createAcpClient({ harness: 'opencode', ...options }).mode;
  // read-only -> plan, workspace-write -> auto, danger-full-access -> full.
  assert.equal(modeOf({ sandbox: 'read-only' }), 'plan');
  assert.equal(modeOf({ sandbox: null }), 'plan', 'an unreadable sandbox is read-only');
  assert.equal(modeOf({ sandbox: 'nonsense' }), 'plan');
  assert.equal(modeOf({ sandbox: 'workspace-write' }), 'auto');
  assert.equal(modeOf({ sandbox: 'danger-full-access' }), 'full');
  assert.equal(modeOf({ sandbox: 'read-only', mode: 'ask' }), 'ask', 'an explicit mode wins');
  assert.equal(modeOf({ sandbox: 'read-only', mode: 'review' }), 'plan', 'review is not a mode an ACP harness has');

  // What each mode does, on Kilo, whose rules need no session mode (rows of
  // `kilo.rs` `permissions_enforce_plan_and_keep_standard_and_auto_command_approvals`, 190).
  const kilo = (sandbox, sessionId = 'remote') => createAcpClient({ harness: 'kilo', sandbox, sessionId });
  const request = { sessionId: 'remote', toolCall: { toolCallId: 'tool-1', title: 'Tool action', kind: 'execute' }, options: PERMISSION.options };
  assert.deepEqual(await kilo('read-only').handle(METHOD, request), SELECTED('no'));
  assert.deepEqual(await kilo(null).handle(METHOD, request), SELECTED('no'));
  assert.deepEqual(await kilo('danger-full-access').handle(METHOD, request), SELECTED('yes'));
  const notes = [];
  const auto = createAcpClient({ harness: 'kilo', sandbox: 'workspace-write', sessionId: 'remote', onStatus: (text) => notes.push(text) });
  assert.deepEqual(await auto.handle(METHOD, request), SELECTED('no'), 'a command is declined when nobody can approve it');
  assert.deepEqual(notes, ['Declined without asking: Tool action']);

  // `turnPermissions` refuses grok under read-only only because its stdout form
  // has no read-only mode; over ACP the plan rules are the client's.
  const grok = createAcpClient({ harness: 'grok', sandbox: 'read-only', sessionId: 'remote' });
  assert.deepEqual(await grok.handle(METHOD, WITH('edit')), SELECTED('no'));
});

test('full access never answers a question or guesses between grants', async () => {
  // `acp.rs` `full_acp_permissions_do_not_answer_questions_or_guess_between_grants` (2269).
  for (const harness of ['opencode', 'antigravity']) {
    for (const options of [
      [{ optionId: 'q0_opt_0', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }],
      [{ optionId: 'one', kind: 'allow_once' }, { optionId: 'two', kind: 'allow_once' }],
    ]) {
      const { client, asked, notes } = rigged({ harness, mode: 'full' });
      assert.deepEqual(await client.handle(METHOD, { ...PERMISSION, options }), CANCELLED, JSON.stringify(options));
      assert.deepEqual(asked, []);
      assert.deepEqual(notes, [STRUCTURED_INPUT]);
    }
  }
  // `providers.rs` `kimi_questions_never_silently_select_first_answer` (5251).
  const { client, asked, notes } = rigged({ harness: 'opencode', mode: 'full' });
  assert.deepEqual(await client.handle(METHOD, {
    toolCall: { title: 'Choose a database' },
    options: [
      { kind: 'allow_once', optionId: 'q0_opt_0', name: 'Postgres' },
      { kind: 'allow_once', optionId: 'q0_opt_1', name: 'SQLite' },
      { kind: 'reject_once', optionId: 'q0_skip', name: 'Skip' },
    ],
  }), CANCELLED);
  assert.deepEqual(asked, []);
  assert.deepEqual(notes, [STRUCTURED_INPUT]);
});

test('auto answers an edit itself and leaves everything else to the user', async () => {
  // `commandcode.rs` `permissions_follow_the_task_mode` (169).
  const edit = {
    sessionId: 'cc-1',
    toolCall: { toolCallId: 'c1', kind: 'edit' },
    options: [
      { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
    ],
  };
  for (const mode of ['auto', 'full']) {
    const { client, asked } = rigged({ harness: 'commandcode', mode, sessionId: 'cc-1' });
    assert.deepEqual(await client.handle(METHOD, edit), SELECTED('allow-once'), mode);
    assert.deepEqual(asked, []);
  }
  const standard = rigged({ harness: 'commandcode', mode: 'ask', sessionId: 'cc-1' });
  await standard.client.handle(METHOD, edit);
  assert.equal(standard.asked.length, 1);

  // Rows of `cline.rs` `permissions_follow_the_task_mode` (506): a command is
  // not an edit, so accept-edits still asks.
  const cline = (mode) => rigged({ harness: 'cline', mode, sessionId: 'remote' });
  assert.deepEqual(await cline('auto').client.handle(METHOD, WITH('edit')), SELECTED('yes'));
  for (const [mode, kind] of [['auto', 'execute'], ['ask', 'edit']]) {
    const { client, asked } = cline(mode);
    await client.handle(METHOD, WITH(kind));
    assert.equal(asked.length, 1, `${mode} ${kind}`);
  }
});

test('a harness with no plan mode runs in its own mode and the client enforces the plan rules', async () => {
  // `acp.rs` `a_generic_harness_without_the_selected_mode_runs_in_its_own_mode` (2135).
  const client = (harness, extra = {}) => createAcpClient({
    harness, mode: 'plan', sessionId: 'remote', planFallback: true, onStatus: () => {}, ...extra,
  });
  const request = (kind, title, options) => ({ sessionId: 'remote', toolCall: { title, kind }, options });
  const ALLOW_REJECT = [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }];

  const notes = [];
  const antigravity = client('antigravity', { onStatus: (text) => notes.push(text) });
  assert.deepEqual(await antigravity.handle(METHOD, request('edit', 'Edit src/main.rs', ALLOW_REJECT)), SELECTED('reject'));
  assert.deepEqual(notes, ['Plan mode declined: Edit src/main.rs']);
  assert.deepEqual(await antigravity.handle(METHOD, request('read', 'Read Cargo.toml', ALLOW_REJECT)), SELECTED('allow'));
  // A read without an allow option keeps the ordinary approval path: asked,
  // and "once" takes the only allow the harness offers.
  const fetch = rigged({ harness: 'antigravity', mode: 'plan', planFallback: true });
  assert.deepEqual(
    await fetch.client.handle(METHOD, request('fetch', 'Fetch docs', [{ optionId: 'always', kind: 'allow_always' }, { optionId: 'reject', kind: 'reject_once' }])),
    SELECTED('always'),
  );
  assert.deepEqual(fetch.asked.map((entry) => entry.title), ['Fetch docs']);
  assert.deepEqual(await antigravity.handle(METHOD, request('execute', 'Run deploy', [{ optionId: 'allow', kind: 'allow_once' }])), CANCELLED);

  // Hermes reaches the same fallback; its own plan rules apply first
  // (`acp.rs` 2161-2172).
  assert.deepEqual(await client('hermes').handle(METHOD, request('read', 'Read Cargo.toml', ALLOW_REJECT)), SELECTED('allow'));

  // Without the fallback the harness's own plan mode is trusted: the user is asked.
  const trusted = rigged({ harness: 'antigravity', mode: 'plan', planFallback: false });
  await trusted.client.handle(METHOD, request('edit', 'Edit src/main.rs', ALLOW_REJECT));
  assert.equal(trusted.asked.length, 1);

  // A title that is missing falls back to the tool's name; a blank one to the text itself.
  const named = [];
  await createAcpClient({ harness: 'antigravity', mode: 'plan', sessionId: 'remote', planFallback: true, toolName: () => 'Write', onStatus: (text) => named.push(text) })
    .handle(METHOD, request('edit', undefined, ALLOW_REJECT));
  await createAcpClient({ harness: 'antigravity', mode: 'plan', sessionId: 'remote', planFallback: true, toolName: () => 'Write', onStatus: (text) => named.push(text) })
    .handle(METHOD, request('edit', '', ALLOW_REJECT));
  await createAcpClient({ harness: 'antigravity', mode: 'plan', sessionId: 'remote', planFallback: true, onStatus: (text) => named.push(text) })
    .handle(METHOD, request('edit', undefined, ALLOW_REJECT));
  assert.deepEqual(named, ['Plan mode declined: Write', 'Plan mode declined: a state-changing action', 'Plan mode declined: a state-changing action']);
});

test('the host answer picks the option of its own kind, and the harness offers the ids', async () => {
  // `Protocol::approve` for the ACP harnesses (`providers.rs` 2016-2030):
  // approved is `["allow_once", "allow_always"]`, declined `["reject_once", "reject_always"]`.
  // Cline's recorded options (`cline.rs` `permission_step`, 499).
  const cline = {
    sessionId: 'remote',
    toolCall: { toolCallId: 'c1', title: 'editor: a.txt', kind: 'execute', status: 'pending' },
    options: [
      { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'allow_always', name: 'Allow always', kind: 'allow_always' },
      { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
    ],
  };
  for (const [answer, expected] of [['once', 'allow_once'], ['always', 'allow_always'], ['reject', 'reject_once'], [undefined, 'reject_once'], ['yes', 'reject_once']]) {
    const { client, answer: set } = rigged({ harness: 'cline', mode: 'ask' });
    set(answer);
    assert.deepEqual(await client.handle(METHOD, cline), SELECTED(expected), String(answer));
  }
  const standing = rigged({ harness: 'cline', mode: 'ask' });
  standing.answer('reject');
  assert.deepEqual(await standing.client.handle(METHOD, { ...cline, options: [{ optionId: 'never', kind: 'reject_always' }] }), SELECTED('never'));
  // When the harness offers only a standing grant, approving takes it, as the reference's approved answer does.
  const onlyAlways = rigged({ harness: 'antigravity', mode: 'ask' });
  assert.deepEqual(
    await onlyAlways.client.handle(METHOD, { sessionId: 'remote', toolCall: { title: 'Fetch docs' }, options: [{ optionId: 'always', kind: 'allow_always' }, { optionId: 'reject', kind: 'reject_once' }] }),
    SELECTED('always'),
  );
  const nothing = rigged({ harness: 'opencode', mode: 'ask' });
  assert.deepEqual(await nothing.client.handle(METHOD, { sessionId: 'remote', toolCall: { title: 'Run command' } }), CANCELLED);
});

test('with nobody to approve, the request is declined the way a declined approval is', async () => {
  const notes = [];
  const client = createAcpClient({ harness: 'opencode', mode: 'ask', sessionId: 'remote', onStatus: (text) => notes.push(text) });
  assert.deepEqual(await client.handle(METHOD, PERMISSION), SELECTED('no'));
  assert.deepEqual(notes, ['Declined without asking: Run command']);
  // Nothing to decline with: cancelled, as `approve` answers when no option fits.
  assert.deepEqual(await client.handle(METHOD, { ...PERMISSION, options: [{ optionId: 'yes', kind: 'allow_once' }] }), CANCELLED);
  // What the mode decides still holds without an approver.
  assert.deepEqual(await createAcpClient({ harness: 'opencode', mode: 'full', sessionId: 'remote' }).handle(METHOD, PERMISSION), SELECTED('yes'));
  assert.deepEqual(await createAcpClient({ harness: 'opencode', mode: 'auto', sessionId: 'remote' }).handle(METHOD, WITH('edit')), SELECTED('yes'));
});

test('a question goes to the host ask only when there is one, and is cancelled otherwise', async () => {
  // The reference always cancels (`providers.rs`
  // `kimi_questions_never_silently_select_first_answer`, 5251); routing a
  // question to `ask` is this plugin's extension.
  const question = {
    toolCall: { title: 'Choose a database' },
    options: [
      { kind: 'allow_once', optionId: 'q0_opt_0', name: 'Postgres' },
      { kind: 'allow_once', optionId: 'q0_opt_1', name: 'SQLite' },
      { kind: 'reject_once', optionId: 'q0_skip', name: 'Skip' },
    ],
  };
  for (const [answers, expected, note] of [
    [[1], SELECTED('q0_opt_1'), undefined],
    [['q0_opt_0'], SELECTED('q0_opt_0'), undefined],
    [[null], CANCELLED, STRUCTURED_INPUT],
    [[5], CANCELLED, STRUCTURED_INPUT],
    [[], CANCELLED, STRUCTURED_INPUT],
    [undefined, CANCELLED, STRUCTURED_INPUT],
  ]) {
    const seen = [];
    const notes = [];
    const client = createAcpClient({ harness: 'opencode', mode: 'ask', ask: async (list) => { seen.push(list); return answers; }, onStatus: (text) => notes.push(text) });
    assert.deepEqual(await client.handle(METHOD, question), expected, JSON.stringify(answers));
    assert.deepEqual(notes, note === undefined ? [] : [note]);
    assert.deepEqual(seen, [[{ title: 'Choose a database', options: [question.options[0], question.options[1]] }]]);
  }
  // An ordinary permission request is not a question.
  const asked = [];
  await createAcpClient({ harness: 'opencode', mode: 'ask', approve: () => 'reject', ask: async (list) => { asked.push(list); return []; } })
    .handle(METHOD, PERMISSION);
  assert.deepEqual(asked, []);
});

test('GitHub Copilot plan mode allows think, declines the rest, and leaves read, search and fetch to the user', async () => {
  // `acp.rs` `copilot_plan_mode_allows_think_and_declines_other_permissions` (1515).
  const request = (kind, options) => ({
    sessionId: 'copilot-session', toolCall: { title: 'Requested action', kind }, options,
  });
  const YES_NO = [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }];
  const client = () => rigged({ harness: 'github-copilot', mode: 'plan', sessionId: 'copilot-session' });
  for (const [kind, expected] of [['think', 'yes'], ['execute', 'no'], ['edit', 'no']]) {
    const { client: c, asked, notes } = client();
    assert.deepEqual(await c.handle(METHOD, request(kind, YES_NO)), SELECTED(expected), kind);
    assert.deepEqual(asked, [], kind);
    assert.deepEqual(notes, expected === 'no' ? ['Plan mode declined: Requested action'] : [], kind);
  }
  const other = client();
  assert.deepEqual(await other.client.handle(METHOD, request('other', [])), CANCELLED);
  assert.deepEqual(other.asked, []);
  assert.deepEqual(other.notes, []);

  // `acp.rs` `copilot_plan_mode_sends_read_search_and_fetch_through_normal_approval` (1551).
  for (const kind of ['read', 'search', 'fetch']) {
    const { client: c, asked } = client();
    await c.handle(METHOD, request(kind, YES_NO));
    assert.equal(asked.length, 1, `${kind} must wait for the user`);
  }
});

test('Grok Build plan mode declines state-changing tools and keeps read-only tools automatic', async () => {
  // `acp.rs` `grok_permission` (1885) and
  // `grok_plan_mode_prefixes_the_prompt_and_declines_state_changing_permissions` (1951).
  const grokPermission = (kind, readOnly, options) => ({
    sessionId: '01a0c6e4-07e8-7751-a18f-902b23e7446c',
    toolCall: {
      toolCallId: 'call-1', kind, title: 'Write `hello.txt`', rawInput: { file_path: 'hello.txt' },
      _meta: { 'x.ai/tool': { name: 'write', read_only: readOnly } },
    },
    options: options ?? [
      { optionId: 'allow-edits-session', name: 'Yes, allow all edits during this session', kind: 'allow_always' },
      { optionId: 'allow-once', name: 'Yes', kind: 'allow_once' },
      { optionId: 'reject-once', name: 'No, and tell Grok what to do differently', kind: 'reject_once' },
    ],
  });
  const grok = (mode) => rigged({ harness: 'grok', mode, sessionId: '01a0c6e4-07e8-7751-a18f-902b23e7446c' });
  const plan = grok('plan');
  assert.deepEqual(await plan.client.handle(METHOD, grokPermission('edit', false)), SELECTED('reject-once'));
  assert.deepEqual(plan.notes, ['Plan mode declined: Write `hello.txt`']);
  assert.deepEqual(plan.asked, [], 'nothing waits on the user');
  assert.deepEqual(await plan.client.handle(METHOD, grokPermission('read', true)), SELECTED('allow-once'));
  assert.deepEqual(plan.notes, ['Plan mode declined: Write `hello.txt`'], 'an allowed tool is not announced');

  // `acp.rs` `grok_read_only` (114): the tool's own flag, or its kind.
  for (const [kind, readOnly] of [['other', true], ['think', false], ['search', false]]) {
    assert.deepEqual(await grok('plan').client.handle(METHOD, grokPermission(kind, readOnly)), SELECTED('allow-once'), kind);
  }
  // No reject option to answer with: the request goes on to the user.
  const unoffered = grok('plan');
  await unoffered.client.handle(METHOD, grokPermission('execute', false, [
    { optionId: 'allow-once', name: 'Yes', kind: 'allow_once' },
  ]));
  assert.equal(unoffered.asked.length, 1);

  // Other modes keep the user in the loop for edits.
  const standard = grok('ask');
  await standard.client.handle(METHOD, grokPermission('edit', false));
  assert.equal(standard.asked.length, 1);
  assert.deepEqual(await grok('auto').client.handle(METHOD, grokPermission('edit', false)), SELECTED('allow-once'));
});

test('Hermes plan mode declines state-changing tools and allows reads', async () => {
  // `acp.rs` `hermes_plan_mode_declines_state_changing_tools_and_allows_reads` (2453).
  const request = (toolCallId, title, kind) => ({
    sessionId: 'hermes-session-plan',
    toolCall: { toolCallId, title, kind },
    options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }],
  });
  const { client, asked, notes } = rigged({ harness: 'hermes', mode: 'plan', sessionId: 'hermes-session-plan' });
  assert.deepEqual(await client.handle(METHOD, request('call-1', 'Edit src/main.rs', 'edit')), SELECTED('reject'));
  assert.deepEqual(notes, ['Plan mode declined: Edit src/main.rs']);
  assert.deepEqual(await client.handle(METHOD, request('call-2', 'Read Cargo.toml', 'read')), SELECTED('allow'));
  assert.deepEqual(notes, ['Plan mode declined: Edit src/main.rs']);
  assert.deepEqual(asked, []);
  // A read without an allow option is left to the user.
  const unoffered = rigged({ harness: 'hermes', mode: 'plan', sessionId: 'hermes-session-plan' });
  await unoffered.client.handle(METHOD, { ...request('call-3', 'Read Cargo.toml', 'read'), options: [{ optionId: 'reject', kind: 'reject_once' }] });
  assert.equal(unoffered.asked.length, 1);
});

test('Kilo enforces plan and keeps standard and accept-edits command approvals', async () => {
  // `kilo.rs` `permission_request` (182) and
  // `permissions_enforce_plan_and_keep_standard_and_auto_command_approvals` (190).
  const permissionRequest = (kind, reject) => ({
    sessionId: 'ses_kilo_test',
    toolCall: { toolCallId: 'tool-1', title: 'Tool action', kind, status: 'pending' },
    options: [
      { optionId: 'once', kind: 'allow_once', name: 'Allow once' },
      ...(reject ? [{ optionId: 'reject', kind: 'reject_once', name: 'Reject' }] : []),
    ],
  });
  const kilo = (mode) => rigged({ harness: 'kilo', mode, sessionId: 'ses_kilo_test' });
  for (const [mode, kind, expected] of [
    ['ask', 'read', 'once'], ['auto', 'edit', 'once'],
    ['full', 'execute', 'once'], ['plan', 'search', 'once'],
    ['plan', 'edit', 'reject'], ['plan', 'execute', 'reject'],
    ['plan', 'other', 'reject'], ['ask', 'edit', null], ['auto', 'execute', null],
  ]) {
    const { client, asked } = kilo(mode);
    const outcome = await client.handle(METHOD, permissionRequest(kind, true));
    if (expected !== null) assert.deepEqual(outcome, SELECTED(expected), `${mode} ${kind}`);
    else assert.equal(asked.length, 1, `${mode} ${kind}`);
  }
  // Plan has no reject option to answer with: cancelled, and still not the user's to decide.
  const unoffered = kilo('plan');
  assert.deepEqual(await unoffered.client.handle(METHOD, permissionRequest('execute', false)), CANCELLED);
  assert.deepEqual(unoffered.asked, []);
});

test('Cline answers reads and searches, declines file changes in plan, and skips prompts for registered host tools', async () => {
  // `cline.rs` `permission_step` (499) and `permissions_follow_the_task_mode` (506).
  const permissionStep = (kind) => ({
    sessionId: '1792719287191_NBdt7_cli',
    toolCall: { toolCallId: 'c1', title: 'editor: a.txt', kind, status: 'pending' },
    options: [
      { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'allow_always', name: 'Allow always', kind: 'allow_always' },
      { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
    ],
  });
  const cline = (mode) => rigged({ harness: 'cline', mode, sessionId: '1792719287191_NBdt7_cli' });
  for (const [mode, kind, expected] of [
    ['ask', 'read', 'allow_once'],
    ['plan', 'search', 'allow_once'],
    ['plan', 'edit', 'reject_once'],
    ['plan', 'fetch', 'allow_once'],
    ['ask', 'fetch', null],
    ['auto', 'edit', 'allow_once'],
    ['full', 'execute', 'allow_once'],
    ['ask', 'edit', null],
    ['auto', 'execute', null],
    ['plan', 'execute', null],
  ]) {
    const { client, asked, notes } = cline(mode);
    const outcome = await client.handle(METHOD, permissionStep(kind));
    if (expected !== null) assert.deepEqual(outcome, SELECTED(expected), `${mode} ${kind}`);
    else assert.equal(asked.length, 1, `${mode} ${kind}`);
    assert.deepEqual(notes, mode === 'plan' && kind === 'edit' ? ['Plan mode declined: editor: a.txt'] : [], `${mode} ${kind}`);
  }

  // `cline.rs` `permission_titles_name_host_tools_only_for_pandacode` (725)
  // and `registered_self_scoped_tools_skip_the_prompt_and_others_keep_it` (732).
  const permission = (title) => ({
    sessionId: 's',
    toolCall: { toolCallId: 'c', title, kind: 'other' },
    options: [{ optionId: 'y', kind: 'allow_once' }, { optionId: 'n', kind: 'reject_once' }],
  });
  // Only a tool that cannot touch the checkout skips the prompt
  // (`providers.rs` `self_scoped_host_tool`): `pandacode_title` is one,
  // `pandacode_run_project` is not.
  const registered = rigged({ harness: 'cline', mode: 'ask', sessionId: 's', hostTools: ['pandacode_title'] });
  assert.deepEqual(await registered.client.handle(METHOD, permission('pandacode_architect__pandacode_title: {}')), SELECTED('y'));
  assert.deepEqual(registered.asked, []);
  // A tool that can touch the checkout, another server's tool, or an ordinary
  // tool keeps the prompt.
  for (const title of ['pandacode_architect__pandacode_run_project: {}', 'other__pandacode_title: {}', 'run_commands: {}']) {
    await registered.client.handle(METHOD, permission(title));
  }
  assert.deepEqual(registered.asked.map((entry) => entry.toolCall.title), [
    'pandacode_architect__pandacode_run_project: {}',
    'other__pandacode_title: {}',
    'run_commands: {}',
  ]);
  // Not registered for this run: the host would refuse it, so it never skips the prompt.
  const unregistered = rigged({ harness: 'cline', mode: 'ask', sessionId: 's' });
  await unregistered.client.handle(METHOD, permission('pandacode_architect__pandacode_title: {}'));
  assert.equal(unregistered.asked.length, 1);
  // This plugin's host server has its own name.
  const plugin = rigged({ harness: 'cline', mode: 'ask', sessionId: 's', hostTools: ['pandacode_title'], hostToolPrefix: 'agent-hub__' });
  assert.deepEqual(await plugin.client.handle(METHOD, permission('agent-hub__pandacode_title: {}')), SELECTED('y'));
});

test("Devin's approvals grant one action, never a standing rule or a bypass", async () => {
  // `devin.rs` `exec_request` (512), `plan_exit_request` (519),
  // `approvals_grant_one_action_never_a_standing_rule_or_bypass` (533).
  const execRequest = {
    sessionId: 'garnet-sweater',
    toolCall: { toolCallId: 'exec:0#a9a2', _meta: { 'cognition.ai/editableCommand': 'python3 -c \'import os; os.remove("hello.txt")\'' } },
    options: [
      { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
      { optionId: 'allow_session', name: 'Yes, allow `python3` commands (this session)', kind: 'allow_always' },
      { optionId: 'allow_always', name: 'Yes, always allow `python3` commands in `devin-probe`', kind: 'allow_always' },
      { optionId: 'allow_always_global', name: 'Yes, always allow `python3` commands in all projects', kind: 'allow_always' },
      { optionId: 'switch_bypass', name: 'Yes, switch to bypass mode', kind: 'allow_always' },
      { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
    ],
  };
  const planExitRequest = {
    sessionId: 'garnet-sweater',
    toolCall: { toolCallId: 'exit_plan_mode:2#7c96' },
    options: [
      { optionId: 'plan_accept_edits', name: 'Yes, implement plan and accept edits', kind: 'allow_once' },
      { optionId: 'plan_bypass', name: 'Yes, implement plan and bypass permissions', kind: 'allow_once' },
      { optionId: 'reject_once', name: 'No, plan needs changes', kind: 'reject_once' },
    ],
  };
  const devin = (mode) => rigged({ harness: 'devin', mode, sessionId: 'garnet-sweater' });

  const code = devin('ask');
  assert.deepEqual(await code.client.handle(METHOD, execRequest), SELECTED('allow_once'));
  assert.deepEqual(code.asked.map((entry) => entry.title), ['Run `python3 -c \'import os; os.remove("hello.txt")\'`?']);
  const declined = devin('ask');
  declined.answer('reject');
  assert.deepEqual(await declined.client.handle(METHOD, execRequest), SELECTED('reject_once'));
  // Even when the host says "always": the user approves this one action.
  const standing = devin('ask');
  standing.answer('always');
  assert.deepEqual(await standing.client.handle(METHOD, execRequest), SELECTED('allow_once'));

  const plan = devin('plan');
  assert.deepEqual(await plan.client.handle(METHOD, planExitRequest), SELECTED('plan_accept_edits'));
  assert.ok(plan.asked[0].title.startsWith('Implement this plan?'));
  const changes = devin('plan');
  changes.answer('reject');
  assert.deepEqual(await changes.client.handle(METHOD, planExitRequest), SELECTED('reject_once'));

  // `devin.rs` `full_access_answers_commands_itself_but_still_asks_before_implementing_a_plan` (550).
  const full = devin('full');
  assert.deepEqual(await full.client.handle(METHOD, execRequest), SELECTED('allow_once'));
  assert.deepEqual(full.asked, []);
  assert.deepEqual(await full.client.handle(METHOD, planExitRequest), SELECTED('plan_accept_edits'));
  assert.equal(full.asked.length, 1);

  // `devin.rs` `approval_label` (317): without a command, the title, else the tool's name.
  const labelled = devin('ask');
  await labelled.client.handle(METHOD, { sessionId: 'garnet-sweater', toolCall: { toolCallId: 'c' }, options: execRequest.options });
  assert.deepEqual(labelled.asked.map((entry) => entry.title), ['Allow this Devin action?']);
  const named = rigged({ harness: 'devin', mode: 'ask', sessionId: 'garnet-sweater', toolName: () => 'exec' });
  await named.client.handle(METHOD, { sessionId: 'garnet-sweater', toolCall: { toolCallId: 'c' }, options: execRequest.options });
  assert.deepEqual(named.asked.map((entry) => entry.title), ['exec']);
});

test('DeepSeek Harness in plan mode declines every escalation, and knows an edit by the tool name', async () => {
  // `acp.rs` `DEEPSEEK_EDIT_TOOLS` (36), the deepseek arms of `Protocol::acp` (445-453, 561-564).
  const escalation = {
    sessionId: 'ds-1',
    toolCall: { toolCallId: 'c1', title: 'Write app.ts', kind: 'other' },
    options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }],
  };
  const deepseek = (mode, extra = {}) => rigged({ harness: 'deepseek', mode, sessionId: 'ds-1', ...extra });
  const plan = deepseek('plan', { toolName: () => 'edit' });
  assert.deepEqual(await plan.client.handle(METHOD, escalation), SELECTED('reject'));
  assert.deepEqual(plan.notes, ['Plan mode declined: edit']);
  assert.deepEqual(plan.asked, []);
  const unnamed = deepseek('plan');
  assert.deepEqual(await unnamed.client.handle(METHOD, escalation), SELECTED('reject'));
  assert.deepEqual(unnamed.notes, ['Plan mode declined: a state-changing action']);

  // dsh reports every tool as kind "other": an edit is known by its name.
  for (const [name, expected] of [['edit', 'yes'], ['write', 'yes'], ['str_replace_editor', 'yes'], ['read_file', null]]) {
    const { client, asked } = deepseek('auto', { toolName: () => name });
    const outcome = await client.handle(METHOD, { ...escalation, toolCall: { toolCallId: 'c1', title: 'Tool', kind: 'other' }, options: PERMISSION.options });
    if (expected !== null) assert.deepEqual(outcome, SELECTED(expected), name);
    else assert.equal(asked.length, 1, name);
  }
});

test('Kimi takes the shared arm only: its access level is its own session mode', async () => {
  // `providers.rs` `receive_inner` (2083) sends Kimi to `kimi_steered`, never
  // to `Protocol::acp`: no auto-allow in full access (Kimi's modes are set
  // over `session/set_mode`, 2414-2419) and no foreign-session check.
  const full = rigged({ harness: 'kimi', mode: 'full' });
  await full.client.handle(METHOD, PERMISSION);
  assert.equal(full.asked.length, 1);
  const foreign = rigged({ harness: 'kimi', mode: 'full' });
  await foreign.client.handle(METHOD, { ...PERMISSION, sessionId: 'other' });
  assert.equal(foreign.asked.length, 1);
  // `providers.rs` `kimi_approval_uses_offered_option_id` (5240).
  assert.deepEqual(
    await rigged({ harness: 'kimi', mode: 'ask' }).client.handle(METHOD, {
      toolCall: { title: 'Edit file' },
      options: [{ optionId: 'custom-yes', kind: 'allow_once' }, { optionId: 'custom-no', kind: 'reject_once' }],
    }),
    SELECTED('custom-yes'),
  );
});

test('a missing title asks a plain question, a failing approve fails the request, and a malformed frame is harmless', async () => {
  // `providers.rs` `Protocol::kimi` (2501): an empty title is "Allow this agent action?".
  const untitled = rigged({ harness: 'opencode', mode: 'ask' });
  await untitled.client.handle(METHOD, { sessionId: 'remote', toolCall: { kind: 'execute' }, options: PERMISSION.options });
  assert.deepEqual(untitled.asked.map((entry) => entry.title), ['Allow this agent action?']);
  const blank = rigged({ harness: 'opencode', mode: 'ask' });
  await blank.client.handle(METHOD, { sessionId: 'remote', toolCall: { title: '', kind: undefined }, options: PERMISSION.options });
  assert.deepEqual(blank.asked.map((entry) => entry.title), ['Allow this agent action?']);

  const failure = new Error('the approval UI is gone');
  const broken = createAcpClient({ harness: 'opencode', mode: 'ask', sessionId: 'remote', approve: () => Promise.reject(failure) });
  await assert.rejects(broken.handle(METHOD, PERMISSION), (error) => error === failure);

  // No `params`, a `toolCall` that is not an object, `options` that are not a
  // list: the request goes to the user, and is declined when nobody answers.
  const notes = [];
  const bare = createAcpClient({ harness: 'grok', mode: 'plan', onStatus: (text) => notes.push(text) });
  assert.deepEqual(await bare.handle(METHOD, undefined), CANCELLED);
  assert.deepEqual(await bare.handle(METHOD, { toolCall: 'x', options: 'y' }), CANCELLED);
  assert.deepEqual(notes, ['Declined without asking: Allow this agent action?', 'Declined without asking: Allow this agent action?']);
  // An option that is not an object is skipped, not a crash.
  assert.deepEqual(
    await bare.handle(METHOD, { toolCall: { kind: 'edit' }, options: ['reject_once', { optionId: 'r', kind: 'reject_once' }, null] }),
    SELECTED('r'),
  );
});
