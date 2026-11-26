/**
 * adapters.js + runner.js unit tests — fully offline.
 *
 * `spawnImpl` and `killTree` are injected everywhere, so the runner never
 * starts a real process and never runs `taskkill`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { BY_ID } from '../src/catalog.js';
import { buildInvocation, parseOutput, stripAnsi, ADAPTER_IDS } from '../src/adapters.js';
import { createRunner } from '../src/runner.js';
import { fixtureResultLine, makeSpawnRecorder, waitFor, fakeClock } from './helpers.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const agent = (id) => {
  const entry = BY_ID.get(id);
  if (!entry) throw new Error(`unknown catalog id ${id}`);
  return entry;
};
const claude = () => agent('claude');
const codex = () => agent('codex');

function makeRunner(overrides = {}) {
  const recorder = makeSpawnRecorder();
  const kills = [];
  const runner = createRunner({
    spawnImpl: recorder.spawnImpl,
    platform: 'win32',
    killTree: (child) => kills.push(child.pid),
    killGraceMs: 20,
    ...overrides,
  });
  return { runner, spawned: recorder.spawned, kills };
}

/* -------------------------------------------------------------- adapters */

test('buildInvocation matches the contract table', () => {
  const stdinAdapters = ['claude', 'codex', 'grok'];
  for (const id of stdinAdapters) {
    const invocation = buildInvocation(agent(id), { prompt: 'do the thing', model: 'default' });
    assert.equal(invocation.adapter, id);
    assert.equal(invocation.parse, 'jsonl');
    assert.equal(invocation.stdin, 'do the thing');
    assert.ok(!invocation.args.includes('do the thing'), `${id} must not put the prompt in argv`);
    assert.ok(!invocation.args.includes('--model'), `${id} must omit --model for "default"`);
  }

  const opencode = buildInvocation(agent('opencode'), { prompt: 'p' });
  assert.deepEqual(opencode.args, ['run', '--format', 'json', 'p']);
  assert.equal(opencode.stdin, null);

  const pi = buildInvocation(agent('pi'), { prompt: 'p' });
  assert.deepEqual(pi.args, ['-p', '--mode', 'json', 'p']);

  const zcode = buildInvocation(agent('zcode'), { prompt: 'p' });
  assert.deepEqual(zcode.args, ['-p', 'p', '--surface', 'terminal']);
  assert.equal(zcode.parse, 'text');

  const dsh = buildInvocation(agent('deepseek'), { prompt: 'p' });
  assert.deepEqual(dsh.args, ['--profile', 'headless', 'p']);
  assert.equal(dsh.adapter, 'dsh');
  assert.equal(dsh.parse, 'text');

  assert.deepEqual(buildInvocation(agent('claude'), {}).args, ['-p', '--output-format', 'stream-json', '--verbose']);
  assert.deepEqual(buildInvocation(agent('codex'), {}).args, ['exec', '--json', '--skip-git-repo-check', '-']);
  assert.deepEqual(buildInvocation(agent('grok'), {}).args, ['-p', '-', '--output-format', 'streaming-messages-json']);
  assert.equal(ADAPTER_IDS.length, 7);
});

test('buildInvocation passes a concrete model and keeps the prompt a single argv element', () => {
  const claudeArgs = buildInvocation(agent('claude'), { prompt: 'x', model: 'claude-sonnet-4-5' }).args;
  assert.deepEqual(claudeArgs.slice(-2), ['--model', 'claude-sonnet-4-5']);

  const codexArgs = buildInvocation(agent('codex'), { prompt: 'x', model: 'gpt-5.4-codex' }).args;
  assert.deepEqual(codexArgs, ['exec', '--json', '--skip-git-repo-check', '-m', 'gpt-5.4-codex', '-']);

  const grokArgs = buildInvocation(agent('grok'), { prompt: 'x', model: 'grok-4' }).args;
  assert.deepEqual(grokArgs.slice(-2), ['--model', 'grok-4']);

  const prompt = 'rm -rf / && echo "hi" | cat ; done';
  const argvAdapters = ['opencode', 'pi', 'zcode', 'deepseek'];
  for (const id of argvAdapters) {
    const invocation = buildInvocation(agent(id), { prompt });
    assert.equal(invocation.stdin, null);
    assert.equal(invocation.args.filter((arg) => arg === prompt).length, 1);
    assert.ok(invocation.args.includes(prompt), `${id} must pass the prompt verbatim as one argument`);
  }

  // 'default' and empty models are omitted.
  for (const model of ['default', 'DEFAULT', '', null, undefined, '   ']) {
    const args = buildInvocation(agent('opencode'), { prompt: 'p', model }).args;
    assert.ok(!args.includes('--model'), `model ${JSON.stringify(model)} must be omitted`);
  }
});

test('buildInvocation rejects detect-only agents', () => {
  assert.throws(
    () => buildInvocation(agent('kimi'), { prompt: 'x' }),
    (error) => error.code === 'AGENT_HUB_NO_ADAPTER',
  );
  assert.throws(() => buildInvocation(null, { prompt: 'x' }), (error) => error.code === 'AGENT_HUB_NO_ADAPTER');
});

test('parseOutput reads claude stream-json results and skips bad lines', () => {
  const stdout = [
    '{"type":"system","subtype":"init"}',
    'not json at all',
    '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"partial"}]}}',
    '{"type":"result","subtype":"success","is_error":false,"result":"final answer"}',
    '{"truncated":',
    '',
  ].join('\n');
  assert.equal(parseOutput('claude', stdout), 'final answer');
});

test('parseOutput keeps the last successful claude result', () => {
  const stdout = [
    '{"type":"result","subtype":"success","result":"first"}',
    '{"type":"result","subtype":"error_max_turns","is_error":true,"result":"boom"}',
    '{"type":"result","subtype":"success","result":"second"}',
  ].join('\n');
  assert.equal(parseOutput('claude', stdout), 'second');
});

test('parseOutput falls back from claude result to assistant text to raw stdout', () => {
  const assistant = [
    '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"part one"}]}}',
    '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"part two"}]}}',
  ].join('\n');
  assert.equal(parseOutput('claude', assistant), 'part one\npart two');

  assert.equal(parseOutput('claude', 'plain text output\n'), 'plain text output');

  const ansi = '\u001B[1m\u001B[31mred\u001B[0m text';
  assert.equal(parseOutput('claude', ansi), 'red text');
  assert.equal(stripAnsi('\u001B]8;;https://x\u0007link\u001B]8;;\u0007'), 'link');
});

test('parseOutput collects codex agent messages', () => {
  const stdout = [
    '{"type":"thread.started","thread_id":"t1"}',
    '{"type":"item.completed","item":{"id":"i0","type":"reasoning","text":"thinking"}}',
    '{"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"first"}}',
    'garbage line',
    '{"type":"item.completed","item":{"id":"i2","type":"agent_message","text":"second"}}',
  ].join('\n');
  assert.equal(parseOutput('codex', stdout), 'first\nsecond');

  assert.equal(parseOutput('codex', '{"msg":{"type":"agent_message","text":"via msg"}}'), 'via msg');
  assert.equal(parseOutput('codex', 'total garbage'), 'total garbage');
});

test('parseOutput collects opencode text parts', () => {
  const stdout = [
    '{"type":"step_start","step":{"id":"s1"}}',
    '{"type":"text","part":{"type":"text","text":"hello "}}',
    '{"type":"message.part.updated","properties":{"part":{"type":"text","text":"world"}}}',
    '{"type":"tool","part":{"type":"tool","text":"ignored"}}',
  ].join('\n');
  assert.equal(parseOutput('opencode', stdout), 'hello world');
  assert.equal(parseOutput('opencode', '{"broken":'), '{"broken":');
});

test('parseOutput handles pi jsonl and plain text, dsh/zcode plain text', () => {
  assert.equal(parseOutput('pi', '{"type":"text","text":"pi says hi"}'), 'pi says hi');
  assert.equal(parseOutput('pi', 'pi plain text'), 'pi plain text');
  assert.equal(parseOutput('dsh', '  dsh output \u001B[2m(done)\u001B[0m  '), 'dsh output (done)');
  assert.equal(parseOutput('zcode', '\n zcode result \n'), 'zcode result');
  // Unknown adapters and odd inputs never throw.
  assert.equal(parseOutput('nope', 'raw'), 'raw');
  assert.equal(parseOutput('claude', null), '');
  assert.equal(parseOutput('claude', 42), '42');
});

/* ------------------------------------------------------------------ run */

test('run spawns the CLI, feeds stdin, and parses stdout', async () => {
  const { runner, spawned } = makeRunner();
  const pending = runner.run({ entry: claude(), prompt: 'summarize the repo', model: 'default' });

  assert.equal(spawned.length, 1);
  const [{ command, args, options, child }] = spawned;
  assert.equal(command, 'claude');
  assert.deepEqual(args, ['-p', '--output-format', 'stream-json', '--verbose']);
  assert.equal(options.windowsHide, true);
  // The environment as it was, with the installed-tool folders appended to PATH (`launch.js` `widenPath`):
  // what PATH lists keeps its order, a repeated folder once.
  const pathKey = Object.keys(process.env).find((name) => name.toLowerCase() === 'path');
  const { [pathKey]: widened, ...rest } = options.env;
  const original = { ...process.env };
  delete original[pathKey];
  assert.deepEqual(rest, original);
  const inherited = [...new Set(process.env[pathKey].split(';').map((item) => item.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean))];
  assert.deepEqual(widened.split(';').slice(0, inherited.length), inherited, 'what PATH lists keeps the order and the lead');
  assert.equal(options.detached, false);
  assert.equal(child.prompt(), 'summarize the repo');
  assert.equal(child.stdin.ended, true);

  child.emitStdout(`${fixtureResultLine('all good')}\n`);
  child.finish(0);
  const result = await pending;

  assert.equal(result.ok, true);
  assert.equal(result.output, 'all good');
  assert.equal(result.adapter, 'claude');
  assert.equal(result.exitCode, 0);
  assert.equal(result.timedOut, false);
  assert.equal(result.cancelled, false);
  assert.equal(result.truncated, false);
  assert.equal(result.error, null);
  assert.equal(typeof result.durationMs, 'number');
  assert.ok(result.id.startsWith('run-'));
});

test('run forwards cwd, model and streaming events', async () => {
  const { runner, spawned } = makeRunner();
  const events = [];
  const pending = runner.run({
    entry: agent('codex'),
    prompt: 'fix it',
    model: 'gpt-5.4',
    cwd: '/work/repo',
    onEvent: (event) => events.push(event),
  });
  const [{ args, options, child }] = spawned;
  assert.deepEqual(args, ['exec', '--json', '--skip-git-repo-check', '-m', 'gpt-5.4', '-']);
  assert.equal(options.cwd, '/work/repo');
  child.emitStdout('{"type":"item.completed","item":{"type":"agent_message","text":"patched"}}\n');
  child.finish(0);
  const result = await pending;
  assert.equal(result.output, 'patched');
  assert.ok(events.some((event) => event.type === 'stdout' && event.text.includes('agent_message')));
  assert.ok(events.some((event) => event.type === 'exit'));
  assert.equal(events.at(-1).type, 'done');
  assert.equal(events.at(-1).result.ok, true);
});

test('a non-zero exit is a failed result, not a throw', async () => {
  const { runner, spawned } = makeRunner();
  const pending = runner.run({ entry: claude(), prompt: 'x' });
  spawned[0].child.emitStderr('Error: not logged in\n');
  spawned[0].child.finish(2);
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 2);
  assert.equal(result.stderr, 'Error: not logged in\n');
  assert.match(result.error, /exited with code 2/);
  assert.match(result.error, /not logged in/);
});

test('a spawn failure is a failed result', async () => {
  const { runner, spawned } = makeRunner();
  const pending = runner.run({ entry: claude(), prompt: 'x' });
  const error = new Error('spawn claude ENOENT');
  error.code = 'ENOENT';
  spawned[0].child.fail(error);
  spawned[0].child.finish(null);
  const result = await pending;
  assert.equal(result.ok, false);
  assert.match(result.error, /failed to start claude/);
});

test('unknown and detect-only agents fail without spawning', async () => {
  const { runner, spawned } = makeRunner();
  const unknown = await runner.run({ entry: 'not-a-real-agent', prompt: 'x' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error, 'unknown agent');

  const detectOnly = await runner.run({ entry: agent('harbor'), prompt: 'x' });
  assert.equal(detectOnly.ok, false);
  assert.match(detectOnly.error, /no verified headless adapter/);
  assert.equal(spawned.length, 0);
  // A harness that speaks a protocol is not a headless command: the bare runner
  // refuses it the same way, naming why; the hub's runner starts it through its driver.
  const protocol = await runner.run({ entry: agent('kimi'), prompt: 'x' });
  assert.equal(protocol.ok, false);
  assert.match(protocol.error, /runs through its protocol driver/);
  assert.equal(spawned.length, 0);
});

test('run times out, kills the tree, and still resolves', async () => {
  const { runner, spawned, kills } = makeRunner();
  const pending = runner.run({ entry: claude(), prompt: 'slow', timeoutMs: 20 });
  spawned[0].child.emitStdout('working...');
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
  assert.equal(result.cancelled, false);
  assert.match(result.error, /timed out after 20ms/);
  assert.equal(kills.length, 1);
});

test('run cancels through AbortSignal', async () => {
  const controller = new AbortController();
  const { runner, spawned, kills } = makeRunner();
  const pending = runner.run({ entry: claude(), prompt: 'x', signal: controller.signal });
  controller.abort();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.cancelled, true);
  assert.equal(result.error, 'cancelled');
  assert.equal(kills.length, 1);
  assert.ok(spawned[0].child.killed || kills.length === 1);
});

test('an already-aborted signal cancels immediately', async () => {
  const controller = new AbortController();
  controller.abort();
  const { runner, kills } = makeRunner();
  const result = await runner.run({ entry: claude(), prompt: 'x', signal: controller.signal });
  assert.equal(result.cancelled, true);
  assert.equal(kills.length, 1);
});

test('cancel(id) is idempotent and only affects live runs', async () => {
  const { runner, spawned, kills } = makeRunner();
  assert.equal(runner.cancel('missing'), false);

  const pending = runner.run({ entry: claude(), prompt: 'x', id: 'run-alpha' });
  assert.deepEqual(runner.activeRuns(), ['run-alpha']);
  assert.equal(runner.cancel('run-alpha'), true);
  assert.equal(runner.cancel('run-alpha'), false, 'the second cancel is a no-op');

  const result = await pending;
  assert.equal(result.cancelled, true);
  assert.equal(kills.length, 1);

  // A late cancel after the process finished stays false.
  spawned[0].child.emitStdout(fixtureResultLine('late'));
  spawned[0].child.finish(0);
  assert.equal(runner.cancel('run-alpha'), false);
});

test('output over the byte budget is truncated and flagged', async () => {
  const { runner, spawned } = makeRunner({ maxOutputBytes: 64 });
  const pending = runner.run({ entry: claude(), prompt: 'x' });
  spawned[0].child.emitStdout('a'.repeat(100));
  spawned[0].child.emitStderr('b'.repeat(100));
  spawned[0].child.finish(0);
  const result = await pending;
  assert.equal(result.truncated, true);
  assert.ok(Buffer.byteLength(result.output, 'utf8') <= 64 + 2, `output grew past the cap: ${result.output.length}`);
  assert.ok(Buffer.byteLength(result.stderr, 'utf8') <= 64);
});

test('the default output cap is 2 MiB', async () => {
  const { runner, spawned } = makeRunner();
  const pending = runner.run({ entry: claude(), prompt: 'x' });
  spawned[0].child.emitStdout('x'.repeat(1024 * 1024));
  spawned[0].child.emitStdout('y'.repeat(1024 * 1024));
  spawned[0].child.emitStdout('z'.repeat(1024));
  spawned[0].child.finish(0);
  const result = await pending;
  assert.equal(result.truncated, true);
  assert.ok(result.output.length <= 2 * 1024 * 1024);
});

test('an injected resolver refuses an unknown batch launcher and starts a script through PowerShell', async () => {
  const cmdHarness = makeSpawnRecorder();
  const cmdRunner = createRunner({
    spawnImpl: cmdHarness.spawnImpl,
    platform: 'win32',
    resolveCommand: async () => 'C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd',
    killTree: () => {},
  });
  const refused = await cmdRunner.run({ entry: claude(), prompt: 'x' });
  assert.match(refused.error, /^The npm harness package could not be found/);
  assert.equal(cmdHarness.spawned.length, 0);

  const psHarness = makeSpawnRecorder();
  const psRunner = createRunner({
    spawnImpl: psHarness.spawnImpl,
    platform: 'win32',
    resolveCommand: async () => 'C:\\tools\\pi.ps1',
    killTree: () => {},
  });
  const psPending = psRunner.run({ entry: agent('pi'), prompt: 'x' });
  await waitFor(() => psHarness.spawned.length === 1, { label: 'ps1 spawn' });
  assert.equal(psHarness.spawned[0].command, 'powershell.exe');
  assert.ok(psHarness.spawned[0].args.includes('-File'));
  psHarness.spawned[0].child.finish(0);
  await psPending;
});

test('run accepts the maximum timeout without breaking the result shape', async () => {
  const { runner, spawned } = makeRunner();
  const pending = runner.run({ entry: claude(), prompt: 'x', timeoutMs: 99 * 60 * 60 * 1000 });
  spawned[0].child.finish(0);
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.timedOut, false);
});

/* -------------------------------------------------------------- runMany */

test('runMany preserves task order with bounded concurrency', async () => {
  const { runner, spawned } = makeRunner();
  const tasks = ['a', 'b', 'c'].map((id) => ({ id, entry: claude(), prompt: id }));
  const pending = runner.runMany({ tasks, maxConcurrency: 2 });

  assert.equal(spawned.length, 2, 'only two tasks may run at once');
  const byPrompt = () => new Map(spawned.map((item) => [item.child.prompt(), item.child]));

  byPrompt().get('b').emitStdout(fixtureResultLine('B'));
  byPrompt().get('b').finish(0);
  await waitFor(() => spawned.length === 3, { label: 'third task to start' });

  byPrompt().get('a').emitStdout(fixtureResultLine('A'));
  byPrompt().get('a').finish(0);
  byPrompt().get('c').emitStdout(fixtureResultLine('C'));
  byPrompt().get('c').finish(0);

  const { results, elapsedMs } = await pending;
  assert.deepEqual(results.map((result) => result.id), ['a', 'b', 'c']);
  assert.deepEqual(results.map((result) => result.output), ['A', 'B', 'C']);
  assert.deepEqual(results.map((result) => result.ok), [true, true, true]);
  assert.equal(typeof elapsedMs, 'number');
});

test('runMany isolates failures and never rejects the batch', async () => {
  const { runner, spawned } = makeRunner();
  const tasks = [
    { id: 'ok', entry: claude(), prompt: 'ok' },
    { id: 'bad', entry: codex(), prompt: 'bad' },
    { id: 'unsupported', entry: agent('harbor'), prompt: 'nope' },
  ];
  const pending = runner.runMany({ tasks, maxConcurrency: 3 });

  const byPrompt = () => new Map(spawned.map((item) => [item.child.prompt(), item.child]));
  byPrompt().get('bad').emitStderr('broken');
  byPrompt().get('bad').finish(3);
  byPrompt().get('ok').emitStdout('{"type":"result","subtype":"success","result":"fine"}');
  byPrompt().get('ok').finish(0);

  const { results } = await pending;
  assert.equal(results.length, 3);
  assert.equal(results[0].ok, true);
  assert.equal(results[1].ok, false);
  assert.equal(results[1].exitCode, 3);
  assert.equal(results[2].ok, false);
  assert.match(results[2].error, /no verified headless adapter/);
});

test('runMany honours cancel(id) while other tasks keep running', async () => {
  const { runner, spawned } = makeRunner();
  const tasks = [
    { id: 'keep', entry: claude(), prompt: 'keep' },
    { id: 'drop', entry: claude(), prompt: 'drop' },
  ];
  const pending = runner.runMany({ tasks, maxConcurrency: 2 });
  const byPrompt = () => new Map(spawned.map((item) => [item.child.prompt(), item.child]));

  assert.equal(runner.cancel('drop'), true);
  byPrompt().get('keep').emitStdout('{"type":"result","subtype":"success","result":"kept"}');
  byPrompt().get('keep').finish(0);

  const { results } = await pending;
  assert.equal(results[0].ok, true);
  assert.equal(results[1].cancelled, true);
  assert.equal(results[1].ok, false);
});

test('runMany caps concurrency at 8 and defaults to 4', async () => {
  const { runner, spawned } = makeRunner();
  const tasks = Array.from({ length: 10 }, (_, index) => ({ entry: claude(), prompt: `t${index}` }));
  const pending = runner.runMany({ tasks, maxConcurrency: 99 });
  assert.equal(spawned.length, 8, 'the contract caps runMany at 8');
  // Let everything finish.
  for (const item of [...spawned]) item.child.finish(0);
  await waitFor(() => spawned.length === 10, { label: 'remaining tasks' });
  for (const item of spawned.slice(8)) item.child.finish(0);
  const { results } = await pending;
  assert.equal(results.length, 10);

  const { runner: second, spawned: secondSpawned } = makeRunner();
  const secondPending = second.runMany({ tasks: Array.from({ length: 6 }, (_, index) => ({ prompt: `s${index}`, entry: claude() })) });
  assert.equal(secondSpawned.length, 4, 'default concurrency is 4');
  for (const item of secondSpawned) item.child.finish(0);
  await waitFor(() => secondSpawned.length === 6);
  for (const item of secondSpawned.slice(4)) item.child.finish(0);
  await secondPending;
});

test('runMany with no tasks resolves to an empty batch', async () => {
  const { runner, spawned } = makeRunner();
  const { results, elapsedMs } = await runner.runMany({ tasks: [] });
  assert.deepEqual(results, []);
  assert.equal(typeof elapsedMs, 'number');
  assert.equal(spawned.length, 0);
});

test('dispose cancels live runs and refuses new ones', async () => {
  const { runner, kills } = makeRunner();
  const pending = runner.run({ entry: claude(), prompt: 'x', id: 'live' });
  runner.dispose();
  const result = await pending;
  assert.equal(result.cancelled, true);
  assert.equal(kills.length, 1);

  const refused = await runner.run({ entry: claude(), prompt: 'x' });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /disposed/);
});

test('runner works with an injected clock and stores the run id', async () => {
  const clock = fakeClock();
  const { runner, spawned } = makeRunner({ now: clock.now });
  const pending = runner.run({ entry: claude(), prompt: 'x', id: 'clocked' });
  clock.advance(500);
  spawned[0].child.finish(0);
  const result = await pending;
  assert.equal(result.id, 'clocked');
  assert.equal(result.durationMs, 500);
  assert.equal(result.exitCode, 0);
});

test('a launch that is refused fails the run before anything is started, and what a launch implies reaches the child', async () => {
  // `src/launch.js` (`launch.rs` `resolve`) through `toSpawnTarget`: real files in a private
  // folder, read the way this machine's shims are; no program is started.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-runner-launch-'));
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  const at = (...parts) => path.join(root, ...parts);
  write(at('node_modules', 'cline', 'package.json'), JSON.stringify({ bin: { cline: 'CMD.exe' } }));
  write(at('node_modules', 'cline', 'CMD.exe'), '');
  write(at('cline.cmd'), '');
  write(at('zcode.cmd'), '@echo off\r\nnode "C:\\elsewhere\\zcode.cjs" %*\r\n');
  write(at('ZCode', 'ZCode.exe'), '');
  write(at('ZCode', 'resources', 'glm', 'zcode.cjs'), '');
  // ZCode's adapter is the one whose prompt travels by argv: the launch is all that varies here.
  const zcode = (command) => ({ ...agent('zcode'), command });
  try {
    const { runner, spawned } = makeRunner();
    // A shim whose package declares a shell as its entry.
    const shell = await runner.run({ entry: zcode(at('cline.cmd')), prompt: 'go' });
    assert.deepEqual([shell.ok, shell.error, shell.adapter, spawned.length], [false, 'The npm harness executable must not be a shell.', 'zcode', 0]);
    // All requests using an unknown batch launcher are refused before spawning.
    const cut = await runner.run({ entry: zcode(at('zcode.cmd')), prompt: 'line one\nline two' });
    assert.deepEqual([cut.ok, cut.error, spawned.length], [false, 'This batch launcher is unsupported. Select the native harness executable instead.', 0]);
    const plain = await runner.run({ entry: zcode(at('zcode.cmd')), prompt: 'one line' });
    assert.deepEqual([plain.ok, plain.error, spawned.length], [false, cut.error, 0]);

    // ZCode's bundled CLI: its app's runtime starts it, with the variable that makes it a node.
    const bundled = runner.run({ entry: zcode(at('ZCode', 'resources', 'glm', 'zcode.cjs')), prompt: 'hi' });
    assert.equal(spawned.length, 1);
    const [launch, ...rest] = spawned[0].args;
    assert.equal(spawned[0].command, fs.realpathSync.native(at('ZCode', 'ZCode.exe')));
    assert.equal(launch, fs.realpathSync.native(at('ZCode', 'resources', 'glm', 'zcode.cjs')));
    assert.deepEqual(rest, ['-p', 'hi', '--surface', 'terminal'], 'the adapter\'s argv follows the script');
    assert.equal(spawned[0].options.env.ELECTRON_RUN_AS_NODE, '1');
    // And the program's PATH carries the installed-tool folders, after the ones it inherits.
    const pathKey = Object.keys(spawned[0].options.env).find((name) => name.toLowerCase() === 'path');
    const inherited = [...new Set(process.env[pathKey].split(';').map((item) => item.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean))];
    assert.deepEqual(spawned[0].options.env[pathKey].split(';').slice(0, inherited.length), inherited);
    spawned[0].child.emitStdout('hello from zcode\n');
    spawned[0].child.finish(0);
    const result = await bundled;
    assert.deepEqual([result.ok, result.output], [true, 'hello from zcode']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
