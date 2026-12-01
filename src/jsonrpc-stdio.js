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
 *  - `onStderr(text)` receives diagnostic text, decoded as UTF-8; on Windows a
 *    line that is not valid UTF-8 is decoded with the ANSI code page (GBK)
 *    when Node knows it. `stderrText()` returns that text so far;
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

/* ------------------------------------------------ diagnostic text (`stderr`) decoding */

/**
 * `stderr` is diagnostic text, not the protocol: a Windows console program
 * writes it in the console's ANSI code page (CP936/GBK on a Chinese Windows),
 * while Node hands the bytes over undecoded. `String(chunk)` would replace
 * every GBK byte that is not valid UTF-8 with U+FFFD and lose the message.
 *
 * Only this text gets a fallback. `stdout` carries the JSON-RPC frames and is
 * fed to `createFrameReader` as UTF-8, unchanged; nothing here touches it.
 */
const WINDOWS_ANSI = 'gbk';
let windowsAnsiDecoder;
let windowsAnsiDecoderRead = false;

/** The Windows ANSI (CP936) decoder, or null when this Node has no ICU table for it. */
function windowsAnsi() {
  if (windowsAnsiDecoderRead) return windowsAnsiDecoder;
  windowsAnsiDecoderRead = true;
  try {
    windowsAnsiDecoder = new TextDecoder(WINDOWS_ANSI);
  } catch {
    // A Node built without the CP936 table has no fallback; the UTF-8 result stays.
    windowsAnsiDecoder = null;
  }
  return windowsAnsiDecoder;
}

const UTF8_STRICT = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** CJK characters and punctuation, the mark of text the code page decoded correctly. */
function cjkCount(text) {
  let count = 0;
  for (const char of text) {
    const point = char.codePointAt(0);
    if ((point >= 0x3000 && point <= 0x303f) || (point >= 0x3400 && point <= 0x9fff)
      || (point >= 0xf900 && point <= 0xfaff) || (point >= 0xff00 && point <= 0xffef)) count += 1;
  }
  return count;
}

/**
 * Valid UTF-8 can still be GBK bytes that happened to parse: the GBK bytes of
 * “系统” (`CF B5 CD B3`) are two legal UTF-8 sequences and read as “ϵͳ”. That
 * is not what a real diagnostic says: a run of C1 controls, Latin-1 letters or
 * Greek, with no CJK and no other script. A single accented letter (a German or
 * French message) is not enough to trigger this.
 */
function looksLikeMojibake(text) {
  let strong = 0;
  let latin1 = 0;
  let other = 0;
  for (const char of text) {
    const point = char.codePointAt(0);
    if (point < 0x80) continue; // ASCII reads the same in both encodings.
    if ((point >= 0x80 && point <= 0x9f) || (point >= 0x370 && point <= 0x3ff)) strong += 1;
    else if (point >= 0xa0 && point <= 0xff) latin1 += 1;
    else other += 1; // CJK, Cyrillic, Hebrew, emoji: the text is already plausible.
  }
  return other === 0 && (strong >= 2 || (strong >= 1 && latin1 >= 1) || latin1 >= 4);
}

/** Decode one piece of diagnostic text: UTF-8 when valid, else the Windows code page. */
function decodeDiagnosticText(bytes, ansi) {
  let text = null;
  try {
    text = UTF8_STRICT.decode(bytes);
  } catch {
    // Not UTF-8: a Windows program's ANSI code page is the likely encoding.
  }
  if (text !== null && (ansi === null || !looksLikeMojibake(text))) return text;
  if (ansi === null) return text ?? bytes.toString('utf8');
  let fallback;
  try {
    fallback = ansi.decode(bytes);
  } catch {
    return text ?? bytes.toString('utf8');
  }
  // A valid UTF-8 piece is only replaced when the code page finds CJK text;
  // otherwise the UTF-8 result is the more honest diagnostic.
  if (text !== null && cjkCount(fallback) === 0) return text;
  return fallback;
}

/**
 * Decode `stderr` a line at a time, so a multi-byte character (or a GBK pair)
 * split over two chunks is not mistaken for a broken encoding. Complete lines
 * are handed to `onText`; `end()` flushes the last partial line when the
 * process goes away. String chunks were already decoded by the caller.
 *
 * Exported so a line-protocol process (`line-process.js`: Pi, Muse, ZCode)
 * decodes its `stderr` the same way; its stdout frame path never comes here.
 */
export function createDiagnosticReader(platform, onText) {
  const ansi = platform === 'win32' ? windowsAnsi() : null;
  let pending = Buffer.alloc(0);
  let ended = false;
  const write = (bytes) => {
    if (bytes.length === 0) return;
    const text = decodeDiagnosticText(bytes, ansi);
    if (text.length > 0) onText(text);
  };
  return {
    push(chunk) {
      if (ended) return;
      if (typeof chunk === 'string') {
        if (chunk.length > 0) onText(chunk);
        return;
      }
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      if (bytes.length === 0) return;
      pending = pending.length === 0 ? bytes : Buffer.concat([pending, bytes]);
      let end = pending.indexOf(0x0a);
      while (end !== -1) {
        // Taken out before it is decoded, so a reader calling back into
        // `stderrText()` cannot see the same line twice.
        const line = pending.subarray(0, end + 1);
        pending = pending.subarray(end + 1);
        write(line);
        end = pending.indexOf(0x0a);
      }
      // A line that never ends must not grow without bound before it is decoded.
      if (pending.length > 64 * 1024) {
        const partial = pending;
        pending = Buffer.alloc(0);
        write(partial);
      }
    },
    end() {
      if (ended) return;
      ended = true;
      const partial = pending;
      pending = Buffer.alloc(0);
      if (partial.length > 0) write(partial);
    },
    /** Text received but not emitted yet, for a reader that asks before `end()`. */
    peek() {
      return pending.length === 0 ? '' : decodeDiagnosticText(pending, ansi);
    },
  };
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
  const stderrReader = createDiagnosticReader(platform, (text) => {
    stderr += text;
    if (stderr.length > 256 * 1024) stderr = stderr.slice(-256 * 1024);
    options.onStderr?.(text);
  });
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
    // The last stderr line may have no newline: settle it before `closed` does.
    stderrReader.end();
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
    stderrReader.push(chunk);
  });
  // `close` follows the end of the streams; flushing here also settles a last
  // line that the program printed without a newline.
  child.stderr?.on?.('end', () => stderrReader.end());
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
    stderrText: () => {
      const text = stderr + stderrReader.peek();
      return text.length > 256 * 1024 ? text.slice(-256 * 1024) : text;
    },
  };
}

export default openJsonRpcProcess;
