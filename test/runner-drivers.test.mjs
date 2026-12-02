import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { sandboxOfApproval, withDrivers } from '../src/runner-drivers.js';
import { getAgent } from '../src/catalog.js';
import { createHarnessDrivers } from '../src/harness-drivers.js';

/** A driver with the shape of `engine-driver.js`, fed by a script of engine events. */
function fakeDriver(started, script, hooks = {}) {
  return (options) => {
    started.push(options);
    const queue = script();
    let cancelled = false;
    const driver = {
      state: {},
      events: {
        next: async () => {
          if (hooks.wait) await hooks.wait(options);
          return queue.length > 0
            ? { done: false, value: queue.shift() }
            : { done: true, value: { result: { id: options.id, ok: true, error: null, cancelled: false, sessionId: 'drv-sess' } } };
        },
        [Symbol.asyncIterator]() { return this; },
      },
      stdout: () => '',
      cancel() { cancelled = true; return true; },
      get cancelled() { return cancelled; },
    };
    (hooks.drivers ??= []).push(driver);
    return driver;
  };
}

test('A worker permission mode is the sandbox it stands for', () => {
  assert.equal(sandboxOfApproval('plan'), 'read-only');
  assert.equal(sandboxOfApproval('auto'), 'workspace-write');
  assert.equal(sandboxOfApproval('full'), 'danger-full-access');
  assert.equal(sandboxOfApproval('something-else'), null);
  assert.equal(sandboxOfApproval(null), null);
  assert.equal(sandboxOfApproval(undefined), null);
});

test('image input reaches the driver and cannot fall back to an argv runner', async () => {
  const started = [];
  const plain = { async run() { assert.fail('an image must not reach an argv-only runner'); } };
  const runner = withDrivers(plain, { drivers: { codex: fakeDriver(started, () => [{ type: 'text', text: 'received' }]) } });
  const images = [{ type: 'localImage', path: 'fixture.png' }];
  await runner.run({ id: 'image', entry: getAgent('codex'), images });
  assert.deepEqual(started[0].images, images);
  await assert.rejects(runner.run({ entry: getAgent('not-a-harness'), images }), /cannot send images/);
});

test('worker questions only reach a trusted driver, with a fresh cancellation signal per attempt', async () => {
  const started = [];
  const plain = [];
  const seen = [];
  const drivers = {
    codex: fakeDriver(started, () => [{ type: 'text', text: 'Codex' }], {
      async wait(options) {
        if (seen.some(({ ask }) => ask === options.askQuestions)) return;
        assert.deepEqual(await options.askQuestions([{ id: 'q' }]), { answers: { q: ['A'] } });
        seen.at(-1).ask = options.askQuestions;
      },
    }),
    muse: fakeDriver(started, () => [{ type: 'text', text: 'Muse' }]),
  };
  const runner = withDrivers({ async run(input) { plain.push(input); return { output: 'plain' }; } }, {
    drivers, trustedWorkerQuestions: ['codex'],
    pooled: {
      manages: (harness) => harness === 'codex',
      async run(input, _harness, next) {
        await next(input);
        return next(input);
      },
    },
  });
  const askQuestions = (questions, signal) => {
    assert.equal(signal.aborted, false);
    seen.push({ questions, signal });
    return { answers: { q: ['A'] } };
  };
  const input = { id: 'same-worker-run', entry: 'codex', askQuestions };
  assert.equal(runner.supportsWorkerQuestions('codex'), true);
  assert.equal(runner.supportsWorkerQuestions('muse'), false);
  assert.equal((await runner.run(input)).output, 'Codex');
  assert.notEqual(seen[0].signal, seen[1].signal);
  assert.equal(seen.length, 2);
  for (const { ask, signal } of seen) {
    assert.equal(signal.aborted, true);
    assert.deepEqual(await ask([{ id: 'q' }]), { answers: {} });
  }
  await runner.run({ ...input, entry: 'muse' });
  assert.equal(started.at(-1).askQuestions, undefined);
  await runner.run({ ...input, fromDriver: true });
  await runner.run({ ...input, entry: 'claude' });
  assert.equal(plain.length, 2);
  assert.ok(plain.every((options) => !Object.hasOwn(options, 'askQuestions')));
  drivers.codex = fakeDriver(started, () => [{ type: 'text', text: 'override' }]);
  assert.equal(runner.supportsWorkerQuestions('codex'), false);
  await runner.run(input);
  assert.equal(started.at(-1).askQuestions, undefined);
});

test('starting a replacement native Codex turn invalidates only the previous question signal', async () => {
  const started = [];
  const end = Promise.withResolvers();
  const signals = [];
  const runner = withDrivers({ run() { assert.fail('missing Codex driver'); } }, {
    trustedWorkerQuestions: ['codex'],
    drivers: { codex: fakeDriver(started, () => [{ type: 'text', text: 'done' }], { wait: () => end.promise }) },
  });
  const run = runner.run({ id: 'codex-run', entry: 'codex', askQuestions(_questions, signal) { signals.push(signal); } });
  const { askQuestions, onTurnStarted } = started[0];
  onTurnStarted({ turnId: 'turn-1' });
  askQuestions([{ id: 'q' }]);
  onTurnStarted({ turnId: 'turn-1' });
  assert.equal(signals[0].aborted, false);
  onTurnStarted({ turnId: 'turn-2' });
  assert.equal(signals[0].aborted, true);
  askQuestions([{ id: 'q' }]);
  assert.equal(signals[1].aborted, false);
  end.resolve();
  assert.equal((await run).ok, true);
  assert.equal(signals[1].aborted, true);
});

test('A harness with a driver runs through it and reports a RunResult', async () => {
  const started = [];
  const plain = { runs: [], async run(options) { this.runs.push(options); return { id: options.id, ok: true, output: 'plain' }; }, cancel() { return false; }, dispose() {} };
  const runner = withDrivers(plain, {
    now: () => 7,
    drivers: { kimi: fakeDriver(started, () => [
      { type: 'reasoning', text: 'thinking' },
      { type: 'tool-start', callId: 't', name: 'Bash', input: '{}' },
      { type: 'session', id: 'kimi-session-1' },
      { type: 'text', text: 'Hello ' },
      { type: 'text', text: 'there.' },
      { type: 'usage', usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 2 } },
    ]) },
    launchFor: (harness) => ({ command: harness, args: ['acp'], env: { A: '1' } }),
  });
  const events = [];
  const result = await runner.run({
    id: 'run-1',
    entry: { ...getAgent('kimi'), command: 'kimi' },
    prompt: 'do it',
    model: 'kimi-k2',
    effort: 'high',
    cwd: 'D:/w',
    resumeSessionId: 'old-session',
    approval: 'auto',
    signal: new AbortController().signal,
    timeoutMs: 5000,
    onEvent: (event) => events.push(event),
  });
  assert.deepEqual(result, {
    id: 'run-1',
    ok: true,
    output: 'Hello there.',
    sessionId: 'drv-sess',
    usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 2, cacheWriteTokens: 0, totalTokens: 14, costUsd: 0 },
    adapter: 'kimi',
    exitCode: null,
    stderr: '',
    durationMs: 0,
    truncated: false,
    timedOut: false,
    cancelled: false,
    error: null,
  });
  assert.equal(started.length, 1, 'the driver ran the turn');
  assert.equal(plain.runs.length, 0, 'the wrapped runner did not');
  assert.deepEqual(started[0], {
    runner: plain,
    harness: 'kimi',
    entry: { ...getAgent('kimi'), command: 'kimi' },
    id: 'run-1',
    prompt: 'do it',
    model: 'kimi-k2',
    effort: 'high',
    cwd: 'D:/w',
    resumeSessionId: 'old-session',
    approval: 'auto',
    sandbox: 'workspace-write',
    signal: started[0].signal,
    timeoutMs: 5000,
    launch: { command: 'kimi', args: ['acp'], env: { A: '1' } },
    env: null,
    envRemove: null,
    extraArgs: [],
    // A protocol driver reports its own wire lines through this listener.
    onEvent: started[0].onEvent,
  });
  assert.equal(typeof started[0].onEvent, 'function');
  // The live output the worker shows: the reply, and a sign of life for the rest.
  assert.deepEqual(events.map((event) => event.type), ['stdout', 'stdout', 'stdout', 'stdout']);
  assert.deepEqual(events.filter((event) => event.text).map((event) => event.text), ['Hello ', 'there.']);

  // A harness without a driver, or an unknown entry, goes to the wrapped runner untouched.
  assert.equal((await runner.run({ id: 'run-2', entry: { ...getAgent('claude'), command: 'claude' }, prompt: 'x' })).output, 'plain');
  assert.equal((await runner.run({ id: 'run-3', entry: 'nope', prompt: 'x' })).output, 'plain');
  assert.equal(plain.runs.length, 2);
});

test('A failed, empty, cancelled or timed-out driver turn is a failed RunResult that says why', async () => {
  const run = async (script, extra = {}, hooks = { drivers: [] }) => {
    const started = [];
    const runner = withDrivers({ async run() { throw new Error('must not reach the wrapped runner'); } }, { drivers: { kimi: fakeDriver(started, script, hooks) } });
    const result = await runner.run({ id: 'r', entry: getAgent('kimi'), prompt: 'go', ...extra });
    return { result, hooks };
  };
  const failed = await run(() => [{ type: 'text', text: 'partial' }, { type: 'error', message: 'not logged in' }]);
  assert.equal(failed.result.ok, false);
  assert.equal(failed.result.error, 'not logged in');
  assert.equal(failed.result.output, 'partial', 'what arrived before the failure is kept');

  const empty = await run(() => []);
  assert.equal(empty.result.ok, false);
  assert.equal(empty.result.error, 'the agent returned no text');

  // Cancelling stops waiting at once, even for a driver that never settles on its own.
  const gate = new Promise(() => {});
  const controller = new AbortController();
  const slow = { drivers: [], wait: () => gate };
  const pending = run(() => [], { signal: controller.signal }, slow);
  await new Promise((resolve) => { setTimeout(resolve, 10); });
  controller.abort();
  const { result: cancelled } = await pending;
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.error, 'cancelled');
  assert.equal(cancelled.ok, false);
  assert.equal(slow.drivers[0].cancelled, true, 'the driver is told to stop');

  // A driver reports a timeout in its result.
  const timed = await withDrivers({ async run() { throw new Error('wrapped'); } }, {
    drivers: { kimi: () => ({ events: { next: async () => ({ done: true, value: { result: { ok: false, timedOut: true, error: null } } }) }, cancel() { return true; } }) },
  }).run({ id: 't', entry: getAgent('kimi'), prompt: 'go' });
  assert.equal(timed.timedOut, true);
  assert.equal(timed.ok, false);
});

test('A worker\'s extra argv reaches the driver as it was given', async () => {
  // A driver that has a place for it puts it where its CLI takes it (`harness-drivers.js`, codex).
  const started = [];
  const runner = withDrivers({ async run() { throw new Error('must not reach the wrapped runner'); } }, {
    drivers: { kimi: fakeDriver(started, () => []) },
  });
  await runner.run({ id: 'with', entry: getAgent('kimi'), prompt: 'go', extraArgs: ['-c', 'a=1', 7] });
  await runner.run({ id: 'without', entry: getAgent('kimi'), prompt: 'go' });
  assert.deepEqual(started.map((options) => options.extraArgs), [['-c', 'a=1', '7'], []]);
});

test('cancel, activeRuns and dispose cover the driver-backed runs too', async () => {
  const hooks = { drivers: [] };
  const started = [];
  const gate = new Promise(() => {});
  const wrapped = {
    async run() { return { ok: true }; },
    cancel() { return 'wrapped'; },
    activeRuns() { return ['wrapped-1']; },
    disposed: 0,
    dispose() { this.disposed += 1; },
  };
  hooks.wait = () => gate;
  const runner = withDrivers(wrapped, { drivers: { kimi: fakeDriver(started, () => [], hooks) } });
  assert.deepEqual(runner.activeRuns(), ['wrapped-1']);
  const run = runner.run({ id: 'live', entry: getAgent('kimi'), prompt: 'go' });
  await new Promise((resolve) => { setTimeout(resolve, 10); });
  assert.deepEqual(runner.activeRuns(), ['live', 'wrapped-1']);
  assert.equal(runner.cancel('live'), true, 'the driver-backed run is cancelled through its driver');
  assert.equal(hooks.drivers[0].cancelled, true);
  assert.equal(runner.cancel('other'), 'wrapped', 'anything else goes to the wrapped runner');
  // Cancelling ends the run at once, even for a driver that ignores the cancel.
  const stopped = await run;
  assert.equal(stopped.cancelled, true);
  assert.deepEqual(runner.activeRuns(), ['wrapped-1']);

  const again = runner.run({ id: 'live-2', entry: getAgent('kimi'), prompt: 'go' });
  await new Promise((resolve) => { setTimeout(resolve, 10); });
  runner.dispose();
  assert.equal(wrapped.disposed, 1);
  assert.equal((await again).cancelled, true, 'dispose ends the runs it started');
  assert.deepEqual(runner.activeRuns(), ['wrapped-1']);
});

test('A run a driver starts through the runner goes to the CLI, not back to a driver', async () => {
  // `engine-driver.js` and `claude-driver.js` start the CLI with `runner.run` on the runner
  // the engine was given, which is this driver-wrapped one (`index.js`). Marked `fromDriver`,
  // that run reaches the wrapped runner even for a harness that has a driver: handed back,
  // the driver would start the turn a second time inside the first.
  const started = [];
  const runs = [];
  const plain = { async run(options) { runs.push(options); return { id: options.id, ok: true, output: 'frames' }; }, cancel() { return false; } };
  const runner = withDrivers(plain, { drivers: { kimi: fakeDriver(started, () => [{ type: 'text', text: 'twice' }]) } });
  const input = { id: 'turn-1', entry: { ...getAgent('kimi'), adapter: 'claude' }, prompt: 'hello', extraArgs: ['--verbose'] };
  assert.deepEqual(await runner.run({ ...input, fromDriver: true }), { id: 'turn-1', ok: true, output: 'frames' });
  assert.deepEqual(runs, [{ ...input, fromDriver: true }], 'the wrapped runner got the run as it was, flags and all');
  assert.equal(started.length, 0, 'no driver was started');
  // Without the mark the same run is the driver's, as for a worker.
  assert.equal((await runner.run(input)).output, 'twice');
  assert.equal(started.length, 1);
});

test('guarded Pi and OMP turns launch the shipped RPC driver with the required bridge mode', async () => {
  const launches = [];
  const spawnImpl = (command, args, options) => {
    launches.push({ command, args, mode: JSON.parse(options.env.DSH_AGENT_HUB_PI_BRIDGE).mode });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    const send = (frame) => child.stdout.emit('data', `${JSON.stringify(frame)}\n`);
    child.stdin = {
      writable: true,
      write(line) {
        const frame = JSON.parse(line);
        queueMicrotask(() => {
          if (frame.type === 'get_state') {
            send({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'agent-hub-bridge', statusText: 'ready' });
            send({ type: 'response', id: frame.id, success: true,
              data: { sessionId: '01a15ba3-9096-76db-bd69-35168c0ecfa9' } });
          }
          if (frame.type === 'prompt') {
            send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'done' } });
            send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], stopReason: 'stop' } });
            send({ type: 'agent_end', messages: [], willRetry: false });
            if (command === 'omp') {
              send({ type: 'prompt_result', id: frame.id, agentInvoked: true, status: 'completed', sessionSettled: true });
            } else {
              send({ type: 'agent_settled', aborted: false });
            }
          }
        });
      },
      end() { this.writable = false; },
    };
    return child;
  };
  const { drivers } = createHarnessDrivers();
  for (const harness of ['pi', 'omp']) {
    const start = drivers[harness];
    drivers[harness] = (options) => start({ ...options, platform: 'linux', spawnImpl });
  }
  const runner = withDrivers({ async run() { assert.fail('guarded turns must not reach raw CLI'); } }, {
    drivers, trustedPiRpc: ['pi', 'omp'],
  });
  for (const harness of ['pi', 'omp']) {
    for (const approval of ['plan', 'full']) {
      assert.equal(runner.supportsSubagentApproval(harness, approval), true);
      const result = await runner.run({ id: `${harness}-${approval}`, entry: getAgent(harness), prompt: 'go',
        timeoutMs: 1000, approval, requireSubagentApproval: true });
      assert.equal(result.ok, true, result.error);
      const { command, args, mode } = launches.at(-1);
      assert.equal(command, harness);
      assert.deepEqual(args.slice(0, 2), ['--mode', 'rpc']);
      assert.match(args[args.indexOf('--extension') + 1], /agent-hub-pi-bridge\.mjs$/);
      assert.equal(mode, approval);
    }
  }
  assert.equal(launches.length, 4);
});

test('guarded Pi routing refuses untrusted drivers, raw reentry, and permission-altering launch options', async () => {
  const started = [];
  const raw = { async run() { return { output: 'raw' }; } };
  const drivers = { pi: fakeDriver(started, () => [{ type: 'text', text: 'driver' }]) };
  const input = { id: 'pi-plan', entry: getAgent('pi'), approval: 'plan', requireSubagentApproval: true };
  const untrusted = withDrivers(raw, { drivers });
  const missing = withDrivers(raw, { trustedPiRpc: ['pi'] });
  const trusted = withDrivers(raw, { drivers, trustedPiRpc: ['pi'] });
  const pooled = withDrivers(raw, { drivers, trustedPiRpc: ['pi'], pooled: {
    manages: () => true,
    run: (options, _harness, next) => next({ ...options, extraArgs: ['--no-extensions'] }),
  } });
  await assert.rejects(untrusted.run(input), /RPC permission bridge/);
  await assert.rejects(missing.run(input), /RPC permission bridge/);
  await assert.rejects(trusted.run({ ...input, fromDriver: true }), /RPC permission bridge/);
  await assert.rejects(trusted.run({ ...input, sandbox: 'danger-full-access' }), /RPC permission bridge/);
  await assert.rejects(pooled.run(input), /RPC permission bridge/);
  assert.equal(started.length, 0);

  drivers.pi = fakeDriver(started, () => [{ type: 'text', text: 'replacement' }]);
  assert.equal(trusted.supportsSubagentApproval('pi', 'plan'), false);
  await assert.rejects(trusted.run(input), /RPC permission bridge/);
  assert.equal((await trusted.run({ ...input, requireSubagentApproval: false })).output, 'replacement');
  assert.equal((await missing.run({ ...input, requireSubagentApproval: false })).output, 'raw');
});

test('a driver that reports its own output lines reaches the run listener once', async () => {
  // The Codex app-server calls `options.onEvent` directly instead of pushing
  // `text` events, so the runner has to pass the listener down; a driver that
  // uses the stream must not be forwarded twice.
  const started = [];
  const seen = [];
  const drivers = {
    codex: fakeDriver(started, () => [{ type: 'session', id: 'srv-sess' }, { type: 'text', text: 'served' }]),
    pi: fakeDriver(started, () => [{ type: 'text', text: 'stream-text' }]),
  };
  const runner = withDrivers({ async run() { assert.fail('driver-backed turns must not reach the raw CLI'); } }, { drivers });
  const result = await runner.run({ id: 'wire', entry: getAgent('codex'), prompt: 'go', timeoutMs: 1000,
    onEvent: (event) => seen.push(event) });
  assert.equal(result.ok, true, result.error);
  // The listener is handed to the driver so it can report its own protocol lines.
  assert.equal(typeof started[0].onEvent, 'function');
  started[0].onEvent({ type: 'stdout', text: 'app-server: turn/started\n' });
  started[0].onEvent({ type: 'stderr', text: 'backend closed\n' });
  // The stream's own text arrives once, then the driver's protocol lines: no
  // line is forwarded twice and none is dropped.
  assert.deepEqual(seen.map((event) => `${event.type}:${event.text}`),
    ['stdout:served', 'stdout:app-server: turn/started\n', 'stderr:backend closed\n']);

  // A listener-less run still works, and a stream driver's text event produces
  // exactly one stdout line for the same listener.
  const silent = await runner.run({ id: 'wire-none', entry: getAgent('codex'), prompt: 'go', timeoutMs: 1000 });
  assert.equal(silent.ok, true, silent.error);
  seen.length = 0;
  const streamed = await runner.run({ id: 'wire-pi', entry: getAgent('pi'), prompt: 'go', timeoutMs: 1000,
    onEvent: (event) => seen.push(event) });
  assert.equal(streamed.ok, true, streamed.error);
  assert.equal(streamed.output, 'stream-text');
  assert.deepEqual(seen.filter((event) => event.type === 'stdout').map((event) => event.text), ['stream-text']);
});
