/**
 * A program that speaks one JSON object per line over stdio.
 *
 * `jsonrpc-stdio.js` is JSON-RPC: numeric ids, `jsonrpc` fields, requests
 * and answers. Pi and Oh My Pi's RPC mode is not: its frames are typed
 * (`{ type: 'prompt', id, message }`) with string ids of the caller's own
 * choosing. This module is the layer under both — the process, the line
 * framing and the lifecycle — and leaves every meaning to its caller.
 *
 * openLineProcess({ command, args, cwd, env, envRemove, spawnImpl, platform, onFrame, onStderr })
 *   -> { send, close, closed, stderrText, alive }
 *
 *  - `onFrame(frame)` is called for every JSON object the program prints;
 *    a line that is not one (a banner, a warning) is skipped. A frame the
 *    handler throws on is counted (`frameErrors()`) and passed to
 *    `onFrameError(error)` when there is one, so a driver bug is never
 *    mistaken for a program that fell silent;
 *  - `send(value)` writes one object as one line; it returns false once the
 *    process is closed instead of throwing;
 *  - `closed` settles once with `{ code, error }`, whichever way it ended.
 *
 * Tests pass `spawnImpl`; nothing here starts a real program on its own.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { killTree, launchEnv, launchFailure, toSpawnTarget } from './detect.js';
import { refusedStart, widenPath } from './launch.js';

const MAX_PENDING_CHARS = 64 * 1024 * 1024;

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function openLineProcess(options = {}) {
  const platform = options.platform ?? process.platform;
  const spawnImpl = typeof options.spawnImpl === 'function' ? options.spawnImpl : nodeSpawn;
  const target = toSpawnTarget(options.command, Array.isArray(options.args) ? options.args : [], platform, process.env);
  // Variables taken out of the child's environment: a relay's own key must not
  // be replaced by an inherited credential for the same program.
  // The child inherits this process's environment; what the caller passes is
  // added on top, as `src/runner.js` adds a run's variables. (A caller that
  // passes only its own variables must not lose PATH or HOME.)
  const env = { ...process.env, ...(options.env && typeof options.env === 'object' ? options.env : {}) };
  for (const name of Array.isArray(options.envRemove) ? options.envRemove : []) {
    if (typeof name === 'string' && name.length > 0) delete env[name];
  }

  // A launch `toSpawnTarget` refuses ends as a program that failed to start.
  const refused = launchFailure(target);
  const child = refused ? refusedStart(refused) : spawnImpl(target.command, target.args, {
    cwd: options.cwd ?? undefined,
    env: launchEnv(target, widenPath(env, { platform })),
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: platform !== 'win32',
    windowsVerbatimArguments: Boolean(target.windowsVerbatimArguments),
  });

  let pending = '';
  let stderr = '';
  let closed = false;
  let inputEnded = false;
  let frameErrors = 0;
  let exitCode = null;
  let closedResolve;
  const whenClosed = new Promise((resolve) => { closedResolve = resolve; });

  function close(error) {
    if (closed) return;
    closed = true;
    try {
      child.stdin?.end();
    } catch {
      // The program may already be gone.
    }
    try {
      killTree(child, { platform, spawnFn: spawnImpl });
    } catch {
      // Already gone.
    }
    if (closedResolve) {
      const resolve = closedResolve;
      closedResolve = null;
      resolve({ code: exitCode, error: error ?? null });
    }
  }

  // A write that meets a program already gone is reported as an `error` event
  // on stdin, asynchronously: without a listener it would be an uncaught
  // exception in the host. It only means nothing more can be sent.
  child.stdin?.on?.('error', () => {
    inputEnded = true;
  });

  child.stdout?.on?.('data', (chunk) => {
    pending += String(chunk);
    let end = pending.indexOf('\n');
    while (end !== -1) {
      const line = pending.slice(0, end).replace(/\r$/, '');
      pending = pending.slice(end + 1);
      if (line.trim().length > 0) {
        // Parsing and handling are kept apart: a line that is not a frame is
        // skipped, but a frame the handler fails on must not look like silence.
        let frame = null;
        try {
          const parsed = JSON.parse(line);
          if (isRecord(parsed)) frame = parsed;
        } catch {
          // Not a frame (a banner or a warning): skipped.
        }
        if (frame !== null) {
          try {
            options.onFrame?.(frame);
          } catch (error) {
            frameErrors += 1;
            options.onFrameError?.(error);
          }
        }
      }
      end = pending.indexOf('\n');
    }
    // A line that never ends must not grow without bound.
    if (pending.length > MAX_PENDING_CHARS) pending = pending.slice(-MAX_PENDING_CHARS);
  });
  child.stderr?.on?.('data', (chunk) => {
    stderr += String(chunk);
    if (stderr.length > 256 * 1024) stderr = stderr.slice(-256 * 1024);
    options.onStderr?.(String(chunk));
  });
  child.on?.('error', (error) => close(new Error(error?.message ?? String(error))));
  child.on?.('close', (code) => {
    exitCode = code ?? 0;
    close(null);
  });

  return {
    send(value) {
      if (closed || inputEnded || !child.stdin?.writable) return false;
      try {
        child.stdin.write(`${JSON.stringify(value)}\n`);
        return true;
      } catch {
        return false;
      }
    },
    /**
     * Close the program's input without ending the program: a server that is
     * done flushes its state and exits on EOF, which a kill would cut short.
     * `closed` settles when it does; `close()` still ends it if it does not.
     */
    endInput() {
      if (closed || inputEnded) return false;
      inputEnded = true;
      try {
        child.stdin?.end();
        return true;
      } catch {
        return false;
      }
    },
    close,
    closed: whenClosed,
    stderrText: () => stderr,
    /** How many frames the handler failed on; `onFrameError` saw each one. */
    frameErrors: () => frameErrors,
    get alive() {
      return !closed;
    },
  };
}

export default openLineProcess;
