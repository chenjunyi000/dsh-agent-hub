/**
 * Offline test helpers for the CLI core (detect / adapters / runner).
 *
 * No network, no real child processes: `makeFakeChild()` is a minimal
 * EventEmitter that satisfies the shape `runner.js` expects from
 * `child_process.spawn`.
 */
import { EventEmitter } from 'node:events';

/** A controllable stand-in for a spawned child process. */
export function makeFakeChild({ pid = 4000 } = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.killed = false;
  child.killSignals = [];
  child.kill = (signal) => {
    child.killed = true;
    child.killSignals.push(signal ?? 'SIGTERM');
    return true;
  };

  child.stdin = Object.assign(new EventEmitter(), {
    written: [],
    ended: false,
    write(chunk) {
      child.stdin.written.push(String(chunk));
      return true;
    },
    end() {
      child.stdin.ended = true;
      return child.stdin;
    },
  });
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();

  /** Push a stdout chunk (string or Buffer). */
  child.emitStdout = (chunk) => child.stdout.emit('data', Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  /** Push a stderr chunk (string or Buffer). */
  child.emitStderr = (chunk) => child.stderr.emit('data', Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  /** Finish the process. */
  child.finish = (code = 0) => child.emit('close', code);
  /** Emit a spawn failure (ENOENT etc.). */
  child.fail = (error) => child.emit('error', error);
  /** Everything written to stdin, joined. */
  child.prompt = () => child.stdin.written.join('');

  return child;
}

/**
 * spawnImpl that records every call and hands back a fake child.
 * `spawned[i] = { command, args, options, child }`.
 */
export function makeSpawnRecorder({ pidsFrom = 4000 } = {}) {
  const spawned = [];
  const spawnImpl = (command, args, options = {}) => {
    const child = makeFakeChild({ pid: pidsFrom + spawned.length });
    spawned.push({ command, args, options, child });
    return child;
  };
  return { spawnImpl, spawned };
}

export const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** A claude/grok style `result` JSONL line. */
export function fixtureResultLine(text) {
  return JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text });
}

/** Wait until `predicate()` is true (or fail after `timeoutMs`). */
export async function waitFor(predicate, { timeoutMs = 500, intervalMs = 2, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await tick(intervalMs);
  }
}

/** A controllable clock for `now()` injection. */
export function fakeClock(start = 1_700_000_000_000) {
  let current = start;
  return {
    now: () => current,
    advance(ms) {
      current += ms;
      return current;
    },
    set(value) {
      current = value;
      return current;
    },
  };
}
