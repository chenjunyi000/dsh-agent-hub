/**
 * Process runner.
 *
 * Spawns a CLI invocation from `adapters.js`, enforces a timeout and an output
 * budget, kills process trees on abort, and normalizes everything into a
 * `RunResult`. Nothing here throws for a failing CLI: a non-zero exit, a
 * timeout and a cancellation are all normal results.
 */
import { spawn } from 'node:child_process';
import {
  DEFAULT_TIMEOUT_MS,
  MAX_OUTPUT_BYTES,
  MAX_PARALLEL,
  MAX_TIMEOUT_MS,
} from './constants.js';
import { adapterSupports, buildInvocation, parseOutput, parseSessionId, parseUsage, stripAnsi } from './adapters.js';
import { killTree, launchEnv, launchFailure, lookupAgent, resolveCommandPath, toSpawnTarget } from './detect.js';
import { widenPath } from './launch.js';

/** Default `runMany` concurrency (contract: 4, capped at 8). */
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_KILL_GRACE_MS = 2_000;
const DEFAULT_STDERR_EXCERPT = 400;

const WINDOWS = (platform) => platform === 'win32';

function positiveNumber(value, fallback) {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function clamp(value, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return min;
  return Math.min(Math.max(Math.trunc(number), min), max);
}

function messageOf(error) {
  if (!error) return 'unknown error';
  if (typeof error === 'string') return error;
  if (typeof error.message === 'string' && error.message.length > 0) return error.message;
  return String(error);
}

function lastLines(text, length = DEFAULT_STDERR_EXCERPT) {
  const cleaned = stripAnsi(text ?? '').trim();
  if (cleaned.length === 0) return '';
  const tail = cleaned.length > length ? cleaned.slice(cleaned.length - length) : cleaned;
  return tail.replace(/\s+/g, ' ').trim();
}

/* ------------------------------------------------------------------ budget */

/**
 * A stdout+stderr byte budget. Two writers share one counter so the 2 MiB cap
 * applies to the combined stream; once exhausted every writer just flags
 * `truncated` and keeps draining the pipe.
 */
function createBudget(cap) {
  const budget = { cap, used: 0, truncated: false };
  const makeSink = () => {
    const chunks = [];
    return {
      push(chunk) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
        if (budget.used >= budget.cap) {
          if (buffer.length > 0) budget.truncated = true;
          return;
        }
        const room = budget.cap - budget.used;
        if (buffer.length > room) {
          chunks.push(buffer.subarray(0, room));
          budget.used = budget.cap;
          budget.truncated = true;
          return;
        }
        chunks.push(buffer);
        budget.used += buffer.length;
      },
      text() {
        return Buffer.concat(chunks).toString('utf8');
      },
    };
  };
  return { budget, stdout: makeSink(), stderr: makeSink() };
}

function failureResult({
  id,
  adapter = null,
  exitCode = null,
  durationMs = 0,
  error,
  timedOut = false,
  cancelled = false,
  truncated = false,
  stderr = '',
  output = '',
}) {
  return {
    id,
    ok: false,
    output,
    adapter,
    exitCode,
    stderr,
    durationMs,
    truncated,
    timedOut,
    cancelled,
    error,
  };
}

/* ------------------------------------------------------------------- runner */

/**
 * createRunner({ spawnImpl, platform, now, maxOutputBytes, maxConcurrency })
 *
 * Extra (test-only) options: `env`, `resolveCommand(command)`, `killTree(child,
 * meta)` and `killGraceMs`.
 *
 * `run({…, approval})` forwards the permission mode to `adapters.js`; when it is
 * absent the argv is exactly what it was before permission modes existed.
 *
 * `run({…, input: { onOpen(stdin) } })` is for a turn that keeps the program's
 * input open (Claude Code's stream input, `claude-driver.js`): the runner
 * hands `stdin` (`{ write(line), end() }`) to `onOpen` right after the spawn
 * and neither writes the one prompt nor closes the stream; the run ends when
 * the program exits, as any run does.
 */
export function createRunner(options = {}) {
  const platform = options.platform ?? process.platform;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const spawnImpl = typeof options.spawnImpl === 'function' ? options.spawnImpl : spawn;
  const env = options.env ?? process.env;
  const killTreeImpl = typeof options.killTree === 'function'
    ? options.killTree
    : (child, meta) => killTree(child, meta);
  const maxOutputBytes = positiveNumber(options.maxOutputBytes, MAX_OUTPUT_BYTES);
  const concurrencyCap = clamp(options.maxConcurrency ?? MAX_PARALLEL, 1, MAX_PARALLEL);
  const killGraceMs = positiveNumber(options.killGraceMs, DEFAULT_KILL_GRACE_MS);
  // An injected spawnImpl owns resolution (tests spawn fake children); the real
  // spawn path resolves the command so Windows npm `.cmd` shims can start.
  const resolveCommand = typeof options.resolveCommand === 'function'
    ? options.resolveCommand
    : options.spawnImpl
      ? null
      : (command) => resolveCommandPath(command, { platform, env });
  // The environment saved for a harness (`harness-settings.js`): every run of it starts with it.
  const environmentFor = typeof options.environmentFor === 'function' ? options.environmentFor : null;
  const argumentsFor = options.argumentsFor ?? ((_, args) => args);

  /** id -> { cancel(): boolean } for in-flight runs. */
  const active = new Map();
  let sequence = 0;
  let disposed = false;

  function normalizeEntry(entry) {
    return lookupAgent(entry);
  }

  function effectiveTimeout(value) {
    if (!Number.isFinite(value) || value <= 0) return DEFAULT_TIMEOUT_MS;
    return Math.min(Math.trunc(value), MAX_TIMEOUT_MS);
  }

  async function run(input = {}) {
    const startedAt = now();
    const id = typeof input.id === 'string' && input.id.length > 0
      ? input.id
      : `run-${startedAt.toString(36)}-${(sequence += 1)}`;

    const entry = normalizeEntry(input.entry);
    if (!entry) {
      return failureResult({ id, error: 'unknown agent', durationMs: now() - startedAt });
    }
    if (!adapterSupports(entry)) {
      return failureResult({
        id,
        adapter: entry.adapter ?? null,
        error: `${entry.name ?? entry.id ?? 'this agent'} has no verified headless adapter`,
        durationMs: now() - startedAt,
      });
    }

    let invocation;
    try {
      invocation = buildInvocation(entry, {
        prompt: input.prompt ?? '',
        model: input.model ?? null,
        cwd: input.cwd ?? null,
        effort: input.effort ?? null,
        resumeSessionId: input.resumeSessionId ?? null,
        approval: input.approval ?? null,
      });
    } catch (error) {
      return failureResult({
        id,
        adapter: entry.adapter ?? null,
        error: messageOf(error),
        durationMs: now() - startedAt,
      });
    }

    if (Array.isArray(input.extraArgs) && input.extraArgs.length > 0) {
      invocation.args.push(...input.extraArgs.map((value) => String(value)));
    }

    if (disposed) {
      return failureResult({
        id,
        adapter: invocation.adapter,
        error: 'runner is disposed',
        durationMs: now() - startedAt,
      });
    }

    const timeoutMs = effectiveTimeout(input.timeoutMs);
    const cwd = input.cwd ?? invocation.cwd ?? undefined;
    const signal = input.signal ?? null;
    const onEvent = typeof input.onEvent === 'function' ? input.onEvent : null;
    // The harness's saved variables first; what this run adds for itself comes
    // after them and wins (a sign-in, an endpoint).
    let childEnv = env;
    const saved = environmentFor === null ? null : environmentFor(entry);
    if (saved && typeof saved === 'object' && Object.keys(saved).length > 0) childEnv = { ...env, ...saved };
    if (input.env && typeof input.env === 'object' && !Array.isArray(input.env)) {
      const extra = {};
      for (const [name, value] of Object.entries(input.env)) {
        if (typeof value === 'string' && value.length > 0) extra[name] = value;
      }
      childEnv = { ...childEnv, ...extra };
    }
    // Variables a caller takes out of the child's environment: a relay's own
    // key must not be replaced by an inherited credential for the same CLI.
    if (Array.isArray(input.envRemove) && input.envRemove.length > 0) {
      childEnv = { ...childEnv };
      for (const name of input.envRemove) {
        if (typeof name === 'string' && name.length > 0) delete childEnv[name];
      }
    }

    let command = invocation.command;
    let args = invocation.args;
    if (resolveCommand) {
      try {
        const resolved = await resolveCommand(command, { platform, env });
        if (typeof resolved === 'string' && resolved.length > 0) {
          command = resolved;
        } else if (resolved && typeof resolved.command === 'string') {
          command = resolved.command;
          if (Array.isArray(resolved.args)) args = resolved.args;
        }
      } catch {
        // Keep the bare command name; spawn reports ENOENT as a normal failure.
      }
    }

    const target = toSpawnTarget(command, argumentsFor(entry.id, args), platform, childEnv);
    // A launch `toSpawnTarget` refuses (a shim whose entry is a shell, an argument
    // cmd.exe would cut off) fails the run before anything is started.
    const refused = launchFailure(target);
    if (refused) {
      return failureResult({
        id,
        adapter: invocation.adapter,
        error: refused,
        durationMs: now() - startedAt,
      });
    }
    const { budget, stdout, stderr } = createBudget(maxOutputBytes);

    return await new Promise((resolve) => {
      let child;
      try {
        child = spawnImpl(target.command, target.args, {
          cwd,
          // What the launch implies (`ELECTRON_RUN_AS_NODE`), and the installed-tool
          // folders appended to PATH: an agent finds `gh`, `node` or `git` where the
          // user's shell does (`launch.js` `widenPath`).
          env: launchEnv(target, widenPath(childEnv, { platform })),
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: !WINDOWS(platform),
          windowsVerbatimArguments: Boolean(target.windowsVerbatimArguments),
        });
      } catch (error) {
        resolve(failureResult({
          id,
          adapter: invocation.adapter,
          error: `failed to start ${target.command}: ${messageOf(error)}`,
          durationMs: now() - startedAt,
        }));
        return;
      }

      let settled = false;
      let timedOut = false;
      let cancelled = false;
      let killed = false;
      let timeoutTimer = null;
      let graceTimer = null;

      const emit = (event) => {
        if (!onEvent) return;
        try { onEvent(event); } catch { /* listeners never break a run */ }
      };

      const grace = () => {
        if (graceTimer) return;
        graceTimer = setTimeout(() => finish(null, 'process did not exit after being killed'), killGraceMs);
        graceTimer.unref?.();
      };

      const kill = () => {
        if (killed) return;
        killed = true;
        try {
          killTreeImpl(child, { platform, spawnFn: spawn });
        } catch { /* best effort */ }
        grace();
      };

      const finish = (exitCode, message) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        clearTimeout(graceTimer);
        active.delete(id);

        const stdoutText = stdout.text();
        const stderrText = stderr.text();
        let output = '';
        try {
          output = parseOutput(invocation.adapter, stdoutText);
        } catch {
          output = stripAnsi(stdoutText).trim();
        }

        const ok = !timedOut && !cancelled && !message && exitCode === 0;
        let error = null;
        if (cancelled) error = 'cancelled';
        else if (timedOut) error = `timed out after ${timeoutMs}ms`;
        else if (message) error = message;
        else if (exitCode !== 0) {
          const detail = lastLines(stderrText);
          error = `exited with code ${exitCode}${detail ? `: ${detail}` : ''}`;
        }

        const result = {
          id,
          ok,
          output,
          sessionId: parseSessionId(invocation.adapter, stdoutText),
          usage: parseUsage(invocation.adapter, stdoutText),
          adapter: invocation.adapter,
          exitCode: exitCode ?? null,
          stderr: stderrText,
          durationMs: now() - startedAt,
          truncated: budget.truncated,
          timedOut,
          cancelled,
          error,
        };
        emit({ type: 'done', result });
        resolve(result);
      };

      const handle = {
        cancel() {
          if (settled || cancelled) return false;
          cancelled = true;
          kill();
          return true;
        },
        kill,
      };
      active.set(id, handle);

      child.stdout?.on?.('data', (chunk) => {
        stdout.push(chunk);
        emit({ type: 'stdout', id, text: String(chunk) });
      });
      child.stderr?.on?.('data', (chunk) => {
        stderr.push(chunk);
        emit({ type: 'stderr', id, text: String(chunk) });
      });
      child.on?.('error', (error) => {
        finish(null, `failed to start ${target.command}: ${messageOf(error)}`);
      });
      child.on?.('close', (code) => {
        emit({ type: 'exit', id, code: code ?? null });
        finish(code);
      });

      if (child.stdin) {
        child.stdin.on?.('error', () => {});
        try {
          const kept = input.input && typeof input.input === 'object' ? input.input : null;
          if (typeof kept?.onOpen === 'function') {
            // The turn keeps the stream: it writes what it wants, and ends it when it is done.
            kept.onOpen({
              write: (line) => { child.stdin.write(line); return true; },
              end: () => { child.stdin.end(); return true; },
            });
          } else {
            if (invocation.stdin != null) child.stdin.write(invocation.stdin);
            child.stdin.end();
          }
        } catch { /* the CLI may have exited already */ }
      }

      timeoutTimer = setTimeout(() => {
        timedOut = true;
        emit({ type: 'timeout', id, timeoutMs });
        kill();
      }, timeoutMs);
      timeoutTimer.unref?.();

      if (signal) {
        if (signal.aborted) {
          cancelled = true;
          kill();
        } else {
          const onAbort = () => {
            cancelled = true;
            kill();
          };
          signal.addEventListener?.('abort', onAbort, { once: true });
        }
      }
    });
  }

  /** Cancel an in-flight run by id. Idempotent: false once nothing is running. */
  function cancel(id) {
    const handle = active.get(id);
    if (!handle) return false;
    try {
      return handle.cancel();
    } catch {
      return false;
    }
  }

  /**
   * Run tasks with bounded concurrency. Results keep task order, and a failed
   * task becomes a failed `RunResult` instead of rejecting the batch.
   */
  async function runMany(input = {}) {
    const startedAt = now();
    const tasks = Array.isArray(input.tasks) ? input.tasks : [];
    const limit = clamp(input.maxConcurrency ?? DEFAULT_CONCURRENCY, 1, concurrencyCap);
    const batchSignal = input.signal ?? null;
    const results = new Array(tasks.length);
    let cursor = 0;

    const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
      for (;;) {
        const index = cursor;
        cursor += 1;
        if (index >= tasks.length) return;
        const task = tasks[index] && typeof tasks[index] === 'object' ? tasks[index] : {};
        const taskId = typeof task.id === 'string' && task.id.length > 0
          ? task.id
          : `run-${startedAt.toString(36)}-${(sequence += 1)}`;
        try {
          results[index] = await run({
            ...task,
            id: taskId,
            signal: task.signal ?? batchSignal,
          });
        } catch (error) {
          results[index] = failureResult({
            id: taskId,
            adapter: task.entry?.adapter ?? null,
            error: messageOf(error),
            durationMs: now() - startedAt,
          });
        }
      }
    });

    await Promise.all(workers);
    return { results, elapsedMs: now() - startedAt };
  }

  /** Ids of runs that are currently in flight (diagnostics only). */
  function activeRuns() {
    return [...active.keys()];
  }

  /** Cancel everything and refuse new runs (plugin teardown). */
  function dispose() {
    disposed = true;
    for (const handle of [...active.values()]) {
      try { handle.cancel(); } catch { /* ignore */ }
    }
    active.clear();
  }

  return { run, runMany, cancel, activeRuns, dispose, supportsStreamInput: true };
}

export default createRunner;
