/**
 * One turn of a harness, as the session engine consumes it.
 *
 * A driver starts one CLI turn and reports it as the engine events of
 * `engine-events.js`. The engine only knows this interface, so a harness that
 * speaks over stdout (this module) and one that speaks a request/response
 * protocol (ACP, Codex app-server, Pi RPC) are the same to it:
 *
 *   events   AsyncIterable<Object>  engine events, in arrival order; the
 *            iterator's final `{ done: true }` carries `{ result }` for a run
 *            the runner settled, or `{ error }` when it threw
 *   state    what the parser saw (`decoded`, `textEvents`, `usage`,
 *            `sessionId`, `error`), for the engine's end-of-turn decisions
 *   stdout() the raw output so far, for the engine's final-text fallback
 *   cancel() stops the CLI process tree
 *
 * `startStdoutTurn` is the stdout form: the prompt goes in once (argv or
 * stdin, as `adapters.js` decides) and every stdout line is decoded.
 * `createEventStream` and `cancelledPromise` are the two pieces a protocol
 * driver builds its own turn on.
 */
import { createEngineEventParser } from './engine-events.js';

/** The raw output kept for the fallbacks; the reply text is far smaller than this. */
const STDOUT_KEEP_BYTES = 2 * 1024 * 1024;

/**
 * A queue an async iterator drains; `close(value)` ends the iterator with
 * that value once everything pushed before it was read.
 */
export function createEventStream() {
  const items = [];
  let closed = false;
  let value = null;
  let waiter = null;
  const wake = () => {
    const resolve = waiter;
    waiter = null;
    resolve?.();
  };
  const next = () => {
    if (items.length > 0) return Promise.resolve({ done: false, value: items.shift() });
    if (closed) return Promise.resolve({ done: true, value });
    return new Promise((resolve) => {
      waiter = () => resolve(items.length > 0
        ? { done: false, value: items.shift() }
        : { done: true, value });
    });
  };
  // Both an async iterable and its own iterator: `for await` and `next()` both work.
  const events = {
    next,
    [Symbol.asyncIterator]() { return this; },
  };
  return {
    events,
    push: (item) => {
      items.push(item);
      wake();
    },
    close: (final) => {
      closed = true;
      value = final;
      wake();
    },
    get closed() {
      return closed;
    },
  };
}

/**
 * A promise that settles when a turn is cancelled. `{ next }` never rejects,
 * so it can race the driver's next event; `dispose()` drops the listener.
 */
export function cancelledPromise(signal) {
  let dispose = () => {};
  let next = new Promise(() => {});
  if (signal) {
    next = new Promise((resolve) => {
      const onAbort = () => resolve({ done: true, value: { cancelled: true } });
      if (signal.aborted) onAbort();
      else {
        signal.addEventListener('abort', onAbort, { once: true });
        dispose = () => signal.removeEventListener('abort', onAbort);
      }
    });
  }
  return { next, dispose: () => dispose() };
}

/**
 * startStdoutTurn({ runner, harness, entry, id, prompt, model, effort, cwd,
 *                  resumeSessionId, approval, extraArgs, env, envRemove, signal, timeoutMs })
 * -> { state, events, stdout, cancel }
 *
 * `runner` is `src/runner.js`; the options are its `run()` options. Nothing
 * here throws: a runner that rejects ends `events` with `{ error }`.
 *
 * The run is marked `fromDriver`: on the driver-wrapped runner
 * (`runner-drivers.js`) it goes to the CLI, not back to a driver.
 */
export function startStdoutTurn(options = {}) {
  const { runner, harness } = options;
  const parser = createEngineEventParser(harness);
  const stream = createEventStream();
  const id = typeof options.id === 'string' && options.id.length > 0 ? options.id : `engine-turn-${Date.now().toString(36)}`;
  let stdout = '';
  let settled = false;

  const run = runner.run({
    id,
    fromDriver: true,
    entry: options.entry,
    prompt: options.prompt ?? '',
    model: options.model ?? null,
    effort: options.effort ?? null,
    cwd: options.cwd ?? null,
    resumeSessionId: options.resumeSessionId ?? null,
    approval: options.approval ?? null,
    extraArgs: options.extraArgs ?? [],
    env: options.env ?? null,
    envRemove: options.envRemove ?? null,
    signal: options.signal ?? null,
    timeoutMs: options.timeoutMs,
    onEvent: (event) => {
      if (event?.type === 'stdout' && typeof event.text === 'string') {
        stdout += event.text;
        if (stdout.length > STDOUT_KEEP_BYTES) stdout = stdout.slice(-STDOUT_KEEP_BYTES);
        for (const item of parser.push(event.text)) stream.push(item);
      }
    },
  });
  Promise.resolve(run).then(
    (result) => {
      settled = true;
      // The last line may arrive without its newline; it is decoded before the stream ends.
      for (const item of parser.flush()) stream.push(item);
      stream.close({ result });
    },
    (error) => {
      settled = true;
      for (const item of parser.flush()) stream.push(item);
      stream.close({ error });
    },
  );

  return {
    state: parser.state,
    events: stream.events,
    stdout: () => stdout,
    cancel() {
      if (settled) return false;
      try {
        return runner.cancel(id) !== false;
      } catch {
        return false;
      }
    },
  };
}

export default startStdoutTurn;
