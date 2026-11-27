/**
 * A JSON-RPC process over stdio: one JSON object per line, both ways.
 *
 * The harnesses that speak a request/response protocol (ACP agents, Codex's
 * app-server) are the same shape underneath: start the program, write a
 * request as one line, read answers and the other side's own requests as
 * lines. This module owns the process and the framing; a driver owns the
 * methods (`acp-driver.js`, `codex-appserver-driver.js`).
 *
 * openJsonRpcProcess({ command, args, cwd, env, signal, timeoutMs, spawnImpl,
 *                      platform, onStderr })
 *   -> { request, notify, onRequest, onNotification, closed, close, stderrText }
 *
 *  - `request(method, params)` resolves with the other side's `result`, or
 *    rejects with an `RpcError` (`code`, `message`, `data`) for an error answer;
 *    every pending request rejects with `RpcError` code `CLOSED` when the
 *    process goes away;
 *  - `onRequest(handler)` receives the other side's requests —
 *    `(method, params) -> result`, a thrown `Error` answering with an error;
 *  - `onNotification(handler)` receives its notifications `(method, params)`;
 *  - `closed` settles once with `{ code, error }`.
 *
 * Frames that are not a JSON object (a banner, a warning line) are skipped, so
 * a chatty program does not break the exchange. Nothing here starts a real
 * process by itself in tests: pass `spawnImpl`.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { killTree, launchEnv, launchFailure, toSpawnTarget } from './detect.js';
import { mergeChildEnv, removeChildEnv } from './child-env.js';
import { refusedStart, widenPath } from './launch.js';

/** A failed request: the other side's error answer, or the process going away. */
export class RpcError extends Error {
  constructor(code, message, data = undefined) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    this.data = data;
  }
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** The stdout of a spawned process as an async stream of JSON objects. */
function createFrameReader() {
    const queue = [];
    const waiters = [];
    let ended = false;
    let pending = '';
    const decode = (chunk) => {
      pending += chunk;
      let end = pending.indexOf('\n');
      while (end !== -1) {
        const line = pending.slice(0, end).replace(/\r$/, '');
        pending = pending.slice(end + 1);
        if (line.trim().length > 0) {
          try {
            const frame = JSON.parse(line);
            if (isRecord(frame)) queue.push(frame);
          } catch {
            // Not a frame (a banner or a warning): skipped.
          }
        }
        end = pending.indexOf('\n');
      }
      // A line that never ends must not grow without bound.
      if (pending.length > 16 * 1024 * 1024) pending = pending.slice(-16 * 1024 * 1024);
      drain();
    };
    const drain = () => {
      while (queue.length > 0 && waiters.length > 0) waiters.shift()({ done: false, value: queue.shift() });
      if (ended) {
        while (waiters.length > 0) waiters.shift()({ done: true, value: undefined });
      }
    };
    return {
      decode,
      end() {
        ended = true;
        drain();
      },
      [Symbol.asyncIterator]() {
        return {
          next: () => (queue.length > 0
            ? Promise.resolve({ done: false, value: queue.shift() })
            : ended
              ? Promise.resolve({ done: true, value: undefined })
              : new Promise((resolve) => { waiters.push(resolve); })),
        };
      },
    };
}

/**
 * openJsonRpcProcess(options) -> client (see the module comment).
 *
 * `spawnImpl(command, args, options)` defaults to `child_process.spawn`; the
 * command is started as `src/runner.js` starts a CLI (`detect.js`
 * `toSpawnTarget`, `launch.js`). A launch that is refused ends as a program
 * that failed to start.
 * `timeoutMs` closes the process when no frame has arrived for that long; a
 * non-positive value disables the watch. `signal` aborts like `close()`.
 */
export function openJsonRpcProcess(options = {}) {
  const platform = options.platform ?? process.platform;
  const spawnImpl = typeof options.spawnImpl === 'function' ? options.spawnImpl : nodeSpawn;
  const idleMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 0;
  // The child inherits this process's environment; what the caller passes is
  // added on top (a caller that passes only its own variables must not lose PATH or HOME).
  const env = mergeChildEnv(platform, process.env, options.env);
  for (const name of Array.isArray(options.envRemove) ? options.envRemove : []) {
    removeChildEnv(env, name, platform);
  }
  const target = toSpawnTarget(options.command, Array.isArray(options.args) ? options.args : [], platform, env);

  // A launch `toSpawnTarget` refuses ends the exchange as a program that failed to start.
  const refused = launchFailure(target);
  const child = refused ? refusedStart(refused) : spawnImpl(target.command, target.args, {
    cwd: options.cwd ?? undefined,
    env: launchEnv(target, widenPath(env, { platform }), platform),
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: platform !== 'win32',
    windowsVerbatimArguments: Boolean(target.windowsVerbatimArguments),
  });

  const frames = createFrameReader();
  const pending = new Map(); // request id -> { resolve, reject, method }
  const requestHandlers = [];
  const notificationHandlers = [];
  const emitter = new EventEmitter();
  let nextId = 0;
  let stderr = '';
  let closed = false;
  let idleTimer = null;
  let closedResolve;
  const whenClosed = new Promise((resolve) => { closedResolve = resolve; });

  const touch = () => {
    if (!idleMs) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => close(new RpcError('IDLE', `no ${options.command} frame for ${idleMs}ms`)), idleMs);
    idleTimer.unref?.();
  };

  function close(error, code = null) {
    if (closed) return;
    closed = true;
    if (idleTimer) clearTimeout(idleTimer);
    frames.end();
    const failure = error instanceof RpcError ? error : new RpcError('CLOSED', error?.message ?? 'the process closed');
    for (const { reject } of pending.values()) reject(failure);
    pending.clear();
    try {
      child.stdin?.end();
    } catch {
      // The process may already be gone.
    }
    try {
      killTree(child, { platform, spawnFn: spawnImpl });
    } catch {
      // Already gone.
    }
    // `closed` settles whichever way the process ended: by exit, by abort or by close().
    // `error` is why it was cut short; a plain exit carries none.
    if (closedResolve) {
      const resolve = closedResolve;
      closedResolve = null;
      resolve({ code, error: error instanceof RpcError ? error : null });
    }
    emitter.emit('closed');
  }

  /** The process went away on its own (or failed to start). */
  const settle = (code, error) => close(error, code);

  child.stdout?.on?.('data', (chunk) => {
    touch();
    frames.decode(String(chunk));
  });
  child.stderr?.on?.('data', (chunk) => {
    stderr += String(chunk);
    if (stderr.length > 256 * 1024) stderr = stderr.slice(-256 * 1024);
    options.onStderr?.(String(chunk));
  });
  child.on?.('error', (error) => settle(null, new RpcError('SPAWN', error?.message ?? String(error))));
  child.on?.('close', (code) => settle(code ?? 0));
  // A write that meets a program already gone is reported as an `error` event
  // on stdin, asynchronously: without a listener it would be an uncaught
  // exception in the host. It only means the exchange is over.
  child.stdin?.on?.('error', () => {
    // The pending requests are rejected by the `close` event that follows.
  });

  const write = (value) => {
    if (closed || !child.stdin?.writable) throw new RpcError('CLOSED', 'the process is closed');
    child.stdin.write(`${JSON.stringify(value)}\n`);
  };

  const serve = async () => {
    for await (const frame of frames) {
      const isResponse = frame.method === undefined && frame.id !== undefined;
      if (isResponse) {
        const entry = pending.get(frame.id);
        if (!entry) continue;
        pending.delete(frame.id);
        if (isRecord(frame.error)) {
          const data = isRecord(frame.error.data) ? frame.error.data : undefined;
          entry.reject(new RpcError(frame.error.code, frame.error.message ?? 'request failed', data));
        } else {
          entry.resolve(frame.result);
        }
      } else if (frame.method !== undefined && frame.id !== undefined) {
        // The other side's request: answered in arrival order.
        void (async () => {
          try {
            const result = await Promise.resolve(runRequestHandlers(frame.method, frame.params));
            write({ jsonrpc: '2.0', id: frame.id, result: result ?? {} });
          } catch (error) {
            write({ jsonrpc: '2.0', id: frame.id, error: toRpcError(error) });
          }
        })();
      } else if (frame.method !== undefined) {
        for (const handler of notificationHandlers) {
          try {
            handler(frame.method, frame.params);
          } catch {
            // A notification handler must not break the exchange.
          }
        }
      }
    }
  };

  function runRequestHandlers(method, params) {
    let answer;
    for (const handler of requestHandlers) {
      try {
        answer = handler(method, params);
      } catch (error) {
        return Promise.reject(error);
      }
      if (answer !== undefined) return answer;
      // The next handler may know this method.
    }
    return Promise.reject(new RpcError(-32601, `method not found: ${method}`));
  }

  function toRpcError(error) {
    if (error instanceof RpcError) return { code: error.code, message: error.message, ...(error.data === undefined ? {} : { data: error.data }) };
    return { code: -32603, message: error?.message ?? String(error) };
  }

  void serve().catch(() => close(new RpcError('CLOSED', 'the frame reader failed')));

  if (options.signal?.aborted) close(new RpcError('ABORTED', 'cancelled'));
  else options.signal?.addEventListener?.('abort', () => close(new RpcError('ABORTED', 'cancelled')), { once: true });
  touch();

  return {
    request(method, params) {
      if (closed) return Promise.reject(new RpcError('CLOSED', 'the process is closed'));
      nextId += 1;
      const id = nextId;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject, method });
        try {
          write({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
        } catch (error) {
          pending.delete(id);
          reject(error);
        }
      });
    },
    notify(method, params) {
      try {
        write({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) });
      } catch {
        // A notification to a closed process is dropped.
      }
    },
    onRequest(handler) {
      if (typeof handler === 'function') requestHandlers.push(handler);
      return () => {
        const index = requestHandlers.indexOf(handler);
        if (index >= 0) requestHandlers.splice(index, 1);
      };
    },
    onNotification(handler) {
      if (typeof handler === 'function') notificationHandlers.push(handler);
      return () => {
        const index = notificationHandlers.indexOf(handler);
        if (index >= 0) notificationHandlers.splice(index, 1);
      };
    },
    closed: whenClosed,
    close,
    stderrText: () => stderr,
  };
}

export default openJsonRpcProcess;
