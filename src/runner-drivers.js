/**
 * A runner that can also run a harness through a protocol driver.
 *
 * `src/runner.js` runs one headless CLI invocation and settles a `RunResult`.
 * Workers, the external architect and the sub-worker roster all start their
 * turns through it, so they only reach the harnesses that have a verified
 * argv. A harness that speaks a request/response protocol (an ACP agent,
 * Codex's app-server) has no such argv; its turn runs through a driver with
 * the shape of `engine-driver.js`.
 *
 * `withDrivers(runner, { drivers, launchFor, now })` returns a runner with the
 * same four methods. `run()` goes to the driver when `drivers[harness]` exists
 * and to the wrapped runner otherwise, and reports the same `RunResult` either
 * way: the reply text in `output`, the harness's own session id in
 * `sessionId`, the usage, and `ok` / `cancelled` / `timedOut` / `error`.
 * So a caller never learns which kind of harness it started.
 *
 * A driver that starts its program through `runner.run` says so with
 * `fromDriver: true`: that run goes to the wrapped runner, whatever the
 * harness, and is never handed back to a driver.
 *
 * `approval` is the plugin's permission mode (PandaCode's). It reaches the
 * driver as DSH's sandbox mode, the narrower of the two where they differ:
 *
 *   plan            -> read-only
 *   ask / auto /
 *   review          -> workspace-write
 *   full            -> danger-full-access
 *   (none)          -> null, which a driver treats as read-only
 */
import { cancelledPromise } from './engine-driver.js';
import { lookupAgent } from './detect.js';
import { startClaudeTurn } from './claude-driver.js';
import { PI_RPC_HARNESSES } from './harness-drivers.js';

const SANDBOX_OF_APPROVAL = Object.freeze({
  plan: 'read-only',
  ask: 'workspace-write',
  auto: 'workspace-write',
  review: 'workspace-write',
  full: 'danger-full-access',
});

/** The sandbox a worker's permission mode stands for. */
export function sandboxOfApproval(approval) {
  return typeof approval === 'string' ? SANDBOX_OF_APPROVAL[approval.trim()] ?? null : null;
}

/** The usage of a driver in the shape `src/runner.js` reports. */
function usageOf(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const inputTokens = Number(usage.inputTokens) || 0;
  const outputTokens = Number(usage.outputTokens) || 0;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens: Number(usage.cacheReadTokens) || 0,
    cacheWriteTokens: Number(usage.cacheWriteTokens) || 0,
    totalTokens: Number(usage.totalTokens) || inputTokens + outputTokens,
    costUsd: 0,
  };
}

function messageOf(error) {
  if (!error) return '';
  if (typeof error === 'string') return error;
  return typeof error.message === 'string' && error.message.length > 0 ? error.message : String(error);
}

/**
 * withDrivers(runner, { drivers, launchFor, now }) -> runner
 *
 * `drivers` maps a harness id to `startXxxTurn(options) -> driver`.
 * `launchFor(harness, input) -> { command, args, env } | null` says how that
 * harness's program is started; a harness without a launch runs through the
 * wrapped runner. The wrapped runner's `cancel`, `activeRuns` and `dispose`
 * are extended, not replaced.
 * `trustedPiRpc` lists the built-in Pi/OMP entries retained after overrides.
 * `trustedWorkerQuestions` lists shipped drivers with a native question ABI
 * enabled for worker runs.
 */
export function withDrivers(runner, {
  drivers = null, launchFor = null, pooled = null, trustedPiRpc = [], trustedWorkerQuestions = [], now = () => Date.now(),
} = {}) {
  if (!runner || typeof runner.run !== 'function') throw new Error('withDrivers requires a runner');
  const table = drivers && typeof drivers === 'object' ? drivers : {};
  // The composition root knows which entries still point to the shipped RPC
  // drivers after overrides. Pin those functions so replacing a table entry
  // later immediately invalidates its capability.
  const trusted = new Map(PI_RPC_HARNESSES
    .filter((id) => Array.isArray(trustedPiRpc) && trustedPiRpc.includes(id) && typeof table[id] === 'function')
    .map((id) => [id, table[id]]));
  function supportsSubagentApproval(entry, mode) {
    const id = lookupAgent(entry)?.id;
    return (mode === 'plan' || mode === 'full') && typeof launchFor !== 'function'
      && trusted.has(id) && table[id] === trusted.get(id);
  }
  const questionDrivers = new Map(trustedWorkerQuestions
    .filter((id) => typeof table[id] === 'function')
    .map((id) => [id, table[id]]));
  function supportsWorkerQuestions(entry) {
    const id = lookupAgent(entry)?.id;
    return questionDrivers.has(id) && table[id] === questionDrivers.get(id);
  }
  /** id -> cancel() of a driver-backed run in flight. */
  const active = new Map();

  async function runThroughDriver(input, harness, start) {
    const startedAt = now();
    const id = input.id;
    const parts = [];
    let sessionId = input.resumeSessionId ?? null;
    let usage = null;
    let failure = '';
    const extraArgs = Array.isArray(input.extraArgs) ? input.extraArgs.map((value) => String(value)) : [];
    const questionTurn = start === questionDrivers.get(harness) && typeof input.askQuestions === 'function'
      ? new AbortController() : null;
    const attemptSignal = questionTurn && (input.signal
      ? AbortSignal.any([questionTurn.signal, input.signal]) : questionTurn.signal);
    let nativeQuestionTurn = questionTurn ? new AbortController() : null;
    let nativeTurnId = null;
    const driverOptions = {
      runner,
      harness,
      entry: input.entry,
      id,
      prompt: input.prompt ?? '',
      ...(input.images?.length ? { images: input.images } : {}),
      model: input.model ?? null,
      effort: input.effort ?? null,
      cwd: input.cwd ?? null,
      // A protocol driver that speaks its own wire (the Codex app-server) reports
      // bounded, redacted output lines through `options.onEvent` instead of the
      // event stream, so a worker's live output shows what its session is doing.
      // The CLI drivers keep using the stream's `text` events; both reach the
      // same listener and neither is forwarded twice.
      ...(typeof input.onEvent === 'function' ? { onEvent: input.onEvent } : {}),
      resumeSessionId: input.resumeSessionId ?? null,
      approval: input.approval ?? null,
      ...(input.liveInput === true && runner.supportsStreamInput === true ? { liveInput: true,
        ...(input.permissionPrompt === false ? { permissionPrompt: false } : {}),
        ...(input.hookEvents === true ? { hookEvents: true } : {}),
      } : {}),
      ...(typeof input.approve === 'function' ? { approve: input.approve } : {}),
      ...(attemptSignal ? {
        askQuestions(questions) {
          const signal = AbortSignal.any([attemptSignal, nativeQuestionTurn.signal]);
          return signal.aborted ? { answers: {} } : input.askQuestions(questions, signal);
        },
        onTurnStarted({ turnId }) {
          if (nativeTurnId !== null && turnId !== nativeTurnId) {
            nativeQuestionTurn.abort();
            nativeQuestionTurn = new AbortController();
          }
          nativeTurnId = turnId;
        },
      } : {}),
      sandbox: input.sandbox ?? sandboxOfApproval(input.approval),
      signal: input.signal ?? null,
      timeoutMs: input.timeoutMs,
      launch: typeof launchFor === 'function' ? launchFor(harness, input) : null,
      env: input.env ?? null,
      envRemove: input.envRemove ?? null,
      ...(input.mcpServer ? { mcpServer: input.mcpServer } : {}),
      // A worker's per-start argv: a driver puts it where its CLI takes it, or has no place for it.
      extraArgs: [
        ...(harness === 'claude' && input.liveInput === true && !extraArgs.includes('--include-partial-messages')
          ? ['--include-partial-messages'] : []),
        ...extraArgs,
      ],
    };
    let driver;
    try {
      driver = start(driverOptions);
    } catch (error) {
      questionTurn?.abort();
      throw error;
    }
    // Most drivers can be abandoned after cancel. A driver that owns an
    // exclusive native session must settle only after it releases that session.
    const waitsForExit = driver.waitsForExitOnCancel === true;
    let stop = () => {};
    const stopped = new Promise((resolve) => {
      if (!waitsForExit) stop = () => resolve({ done: true, value: { cancelled: true } });
    });
    const deliveries = new Map();
    active.set(id, { driver, stop, deliveries, questionTurn });
    let outcome = null;
    const cancelledRace = cancelledPromise(waitsForExit ? null : input.signal ?? null);
    const notify = (event) => {
      try { input.onEvent?.(event); } catch { /* listeners never break a run */ }
    };
    try {
      for (;;) {
        const waiting = [driver.events.next(), stopped];
        if (!waitsForExit && input.signal) waiting.push(cancelledRace.next);
        const next = await Promise.race(waiting);
        if (next.done) {
          outcome = next.value ?? {};
          break;
        }
        const event = next.value;
        if (input.onToolActivity && (event.type === 'tool-start' || event.type === 'tool-end')) {
          try { await input.onToolActivity(event); } catch { /* File capture is best effort. */ }
        }
        if (event.type === 'text') {
          parts.push(event.text);
          notify({ type: 'stdout', id, text: event.text });
        } else if (event.type === 'session') {
          sessionId = event.id;
        } else if (event.type === 'usage') {
          usage = event.usage;
        } else if (event.type === 'error') {
          failure = event.message;
        } else if (event.type === 'steer') {
          const receipt = deliveries.get(event.id);
          if (event.status === 'delivered' || event.status === 'failed') deliveries.delete(event.id);
          try {
            if (event.status === 'delivered') receipt?.onDelivered?.(event);
            else if (event.status === 'failed') receipt?.onRejected?.(event);
          } catch { /* the persisted message remains available */ }
        } else {
          if (event.type === 'account-usage' || event.type === 'account-limit') {
            input.onAccountEvent?.(event);
          }
          // Thinking and tools are activity too: a silence watchdog must see them.
          notify({ type: 'stdout', id, text: '' });
        }
      }
    } finally {
      questionTurn?.abort();
      cancelledRace.dispose();
      active.delete(id);
      for (const receipt of deliveries.values()) {
        try { receipt.onUncertain?.(); } catch { /* the persisted message remains available */ }
      }
      deliveries.clear();
      if (outcome === null || input.signal?.aborted) driver.cancel?.();
    }
    const result = outcome.result && typeof outcome.result === 'object' ? outcome.result : {};
    if (result.sessionId) sessionId = result.sessionId;
    const cancelled = input.signal?.aborted === true || outcome.cancelled === true || result.cancelled === true;
    const timedOut = result.timedOut === true;
    const error = cancelled
      ? 'cancelled'
      : failure || result.error || messageOf(outcome.error)
        || (result.ok === false ? 'the agent ended without a result' : '');
    const output = parts.join('').trim();
    const hasReply = output.length > 0 || input.allowEmptyOutput === true;
    return {
      id,
      ok: result.ok === true && !cancelled && !timedOut && !failure && hasReply,
      output,
      sessionId,
      usage: usageOf(usage),
      adapter: harness,
      exitCode: null,
      stderr: '',
      durationMs: now() - startedAt,
      truncated: false,
      timedOut,
      cancelled,
      error: error || (!hasReply ? 'the agent returned no text' : null),
    };
  }

  return {
    supportsSubagentApproval,
    supportsWorkerQuestions,
    async run(input = {}) {
      const entry = lookupAgent(input.entry);
      const harness = typeof entry?.id === 'string' ? entry.id : typeof entry?.adapter === 'string' ? entry.adapter : null;
      const needsPiBridge = input.requireSubagentApproval === true && input.approval !== 'ask'
        && PI_RPC_HARNESSES.includes(harness);
      function checkPiBridge(options) {
        if (!needsPiBridge) return;
        if (options.fromDriver === true || options.approval !== input.approval
          || !supportsSubagentApproval(entry, input.approval)
          || options.extraArgs?.length
          || (options.sandbox != null && options.sandbox !== sandboxOfApproval(input.approval))) {
          throw new Error(`The ${harness} RPC permission bridge cannot enforce approval mode "${input.approval}" on this runner path.`);
        }
      }
      checkPiBridge(input);
      // A driver starts the CLI through the runner itself (a Claude turn on its
      // stream input, a stdout turn). That run is the turn already: handed back
      // to the driver, it would start the turn a second time inside the first.
      function runPlain(options) {
        if (!Object.hasOwn(options, 'askQuestions')) return runner.run(options);
        const { askQuestions: _hostQuestions, ...plainOptions } = options;
        return runner.run(plainOptions);
      }
      if (input?.fromDriver === true) return runPlain(input);
      const start = needsPiBridge ? trusted.get(harness)
        : harness === 'claude' && input.liveInput === true && runner.supportsStreamInput === true
          ? startClaudeTurn : harness ? table[harness] : null;
      if (input.images?.length && (typeof start !== 'function' ||
        input.liveInput === true && runner.supportsStreamInput !== true)) {
        throw new Error('This architect cannot send images using its installed CLI.');
      }
      const next = (options) => {
        // Connection launch options can add argv after the initial route check.
        checkPiBridge(options);
        return typeof start === 'function' ? runThroughDriver(options, harness, start) : runPlain(options);
      };
      if (pooled?.manages(harness, input.connectionTaskId)) return pooled.run(input, harness, next);
      return next(input);
    },
    runMany(options = {}) {
      return typeof runner.runMany === 'function'
        ? runner.runMany(options)
        : Promise.resolve({ results: [], elapsedMs: 0 });
    },
    cancel(id) {
      if (pooled?.cancel(id)) return true;
      const entry = active.get(id);
      if (entry) {
        entry.questionTurn?.abort();
        // Stop the driver; only non-owning drivers can be abandoned here.
        try { entry.driver.cancel?.(); } catch { /* it may already be gone */ }
        entry.stop();
        return true;
      }
      return runner.cancel ? runner.cancel(id) : false;
    },
    steer(id, { id: messageId, text, onDelivered, onRejected, onUncertain }) {
      const entry = active.get(id);
      if (typeof entry?.driver.steer !== 'function' || entry.deliveries.has(messageId)) return false;
      try {
        if (entry.driver.steer({ id: messageId, text })?.ok !== true) return false;
        entry.deliveries.set(messageId, { onDelivered, onRejected, onUncertain });
        return true;
      } catch {
        try { onUncertain?.(); } catch { /* the persisted message remains available */ }
        return false;
      }
    },
    activeRuns() {
      const own = [...active.keys()];
      const wrapped = typeof runner.activeRuns === 'function' ? runner.activeRuns() : [];
      return [...new Set([...own, ...wrapped, ...(pooled?.activeRuns() ?? [])])];
    },
    dispose() {
      pooled?.dispose();
      for (const entry of active.values()) {
        entry.questionTurn?.abort();
        try { entry.driver.cancel?.(); } catch { /* best effort */ }
        entry.stop();
      }
      active.clear();
      runner.dispose?.();
    },
  };
}

export default withDrivers;
