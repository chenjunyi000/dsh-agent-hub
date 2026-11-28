import { DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS } from './constants.js';
import { claudeAccountEvent } from './claude-driver.js';
import { mergeChildEnv } from './child-env.js';

const CONTINUE = 'Continue where you left off.';
const JSONL_LINE_LIMIT = 2 * 1024 * 1024;

// Claude's headless invocation already emits stream-json. Read only its protocol
// frames so opting into a pool preserves its existing permission flags and stdin.
function claudeAccountReader(onAccountEvent) {
  let pending = '';
  let oversized = false;
  let failure = null;
  function frame(line) {
    try {
      const value = JSON.parse(line);
      const event = claudeAccountEvent(value);
      if (event) onAccountEvent(event);
      if (value?.type === 'result' && value.is_error === true) {
        failure = typeof value.result === 'string' && value.result ? value.result : 'Claude Code reported an error';
      }
    } catch { /* non-JSON stdout is not a protocol event */ }
  }
  return {
    push(chunk) {
      const lines = String(chunk).split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (!oversized && pending.length + lines[i].length <= JSONL_LINE_LIMIT) pending += lines[i];
        else oversized = true;
        if (i === lines.length - 1) break;
        if (!oversized) frame(pending);
        pending = '';
        oversized = false;
      }
    },
    finish() {
      if (!oversized && pending) frame(pending);
      return failure;
    },
  };
}

function addUsage(total, usage) {
  if (!usage) return total;
  const sum = { ...total };
  for (const name of Object.keys(usage)) {
    if (Number.isFinite(usage[name])) sum[name] = (sum[name] ?? 0) + usage[name];
  }
  return sum;
}

export function createPooledRunner({ connections, pool, now = Date.now }) {
  const active = new Map();
  const activeTasks = new Set();
  const assigned = (harness, task) => connections.find(task, harness);
  const manages = (harness, task) => Boolean(task && (pool.enabled(harness) || assigned(harness, task)));

  async function run(input, harness, next) {
    const task = input.connectionTaskId;
    if (activeTasks.has(task)) throw new Error('This task already has a turn running.');
    const pooled = pool.enabled(harness);
    let connection = assigned(harness, task);
    const legacy = !connection && input.resumeSessionId && input.legacyAccountEnv;
    if (legacy) {
      // An older worker can resume from a home that predates named connections.
      const attached = pooled && pool.attach(harness, legacy, input.resumeSessionId);
      if (!attached) return next({ ...input, env: mergeChildEnv(process.platform, input.env, legacy) });
      connection = attached.connection;
      if (connection) connections.transfer(task, connection.id);
    }

    const start = now();
    const budget = input.timeoutMs > 0 && Number.isFinite(input.timeoutMs)
      ? Math.min(input.timeoutMs, MAX_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;
    const controller = new AbortController();
    const cancel = () => controller.abort(input.signal?.reason);
    if (input.signal?.aborted) cancel();
    input.signal?.addEventListener('abort', cancel, { once: true });
    active.set(input.id, cancel);
    activeTasks.add(task);
    const attempted = new Set();
    let resumeId = input.resumeSessionId ?? null;
    let prompt = input.prompt;
    let usage = null;
    const output = [];

    function move(choice) {
      connection = choice.next.connection;
      connections.transfer(task, connection?.id ?? null);
    }

    try {
      const initial = !input.fixedConnection && pooled && !controller.signal.aborted && pool.choose(harness, connection, resumeId);
      if (initial) move(initial);
      for (;;) {
        const attemptResumeId = resumeId;
        const launch = connections.launch(connection);
        const member = pooled ? pool.memberId(harness, connection) : null;
        const release = pooled ? pool.begin(harness, member) : null;
        if (pooled) attempted.add(member);
        const redact = (value) => typeof value !== 'string' ? value : (launch?.secrets ?? []).reduce(
          (text, secret) => text.replaceAll(secret, '[redacted]'), value,
        );
        let limited = false;
        let workspaceLimit = null;
        const onAccountEvent = (event) => {
          if (event.type === 'account-limit') {
            limited = true;
            if (harness === 'codex' && event.limitKind === 'workspace-credits') {
              workspaceLimit = event;
            }
            pool.noteLimit(harness, member, event);
          } else if (event.type === 'account-usage') {
            pool.noteUsage(harness, member, event);
          }
        };
        const reader = pooled && harness === 'claude' ? claudeAccountReader(onAccountEvent) : null;
        let result;
        let failure;
        try {
          result = await next({
            ...input,
            entry: launch?.executable ? { ...input.entry, command: launch.executable } : input.entry,
            env: mergeChildEnv(process.platform, input.env, launch?.env),
            extraArgs: [...(launch?.args ?? []), ...(input.extraArgs ?? [])],
            resumeSessionId: resumeId,
            prompt,
            signal: controller.signal,
            timeoutMs: Math.max(1, budget - (now() - start)),
            onAccountEvent: pooled ? onAccountEvent : undefined,
            onEvent(event) {
              if (event.type === 'stdout') reader?.push(event.text);
              if (event.type === 'done' && launch?.secrets.length) {
                const { output, stderr, error, ...rest } = event.result;
                input.onEvent?.({ ...event, result: { ...rest, output: redact(output), stderr: redact(stderr), error: redact(error) } });
              } else {
                input.onEvent?.(typeof event.text === 'string' ? { ...event, text: redact(event.text) } : event);
              }
            },
          });
          failure = reader?.finish();
          if (failure && result.ok) result = { ...result, ok: false, error: failure };
        } catch (error) {
          throw new Error(redact(error?.message ?? String(error)));
        } finally {
          release?.();
        }
        usage = addUsage(usage, result.usage);
        resumeId = result.sessionId ?? resumeId;
        const elapsed = now() - start;
        const replay = workspaceLimit?.inputAcceptance === 'not-accepted';
        const canSwitchWorkspace = !input.fixedConnection
          && (replay || (workspaceLimit?.inputAcceptance === 'accepted' && Boolean(result.sessionId)));
        // An unaccepted prompt can be replayed against the history before this attempt.
        // The failed attempt may have created a new, empty native thread.
        const switchResumeId = replay ? attemptResumeId : resumeId;
        const change = !input.images?.length && limited && !result.ok && !result.cancelled && !result.timedOut
          && !controller.signal.aborted && elapsed < budget
          && (!workspaceLimit || canSwitchWorkspace)
          && pool.choose(harness, connection, switchResumeId, {
            failed: true, attempted, ...(workspaceLimit ? { workspaceCreditsExhausted: true } : {}),
          });
        if (result.output && (!change || result.output !== failure)) output.push(redact(result.output));
        if (!change) return {
          ...result, ...(!result.ok && workspaceLimit ? { limitKind: workspaceLimit.limitKind } : {}),
          poolManaged: true, usage, sessionId: resumeId, output: output.join('\n'),
          stderr: redact(result.stderr), error: redact(result.error), durationMs: elapsed,
        };
        move(change);
        resumeId = switchResumeId;
        if (resumeId && !replay) prompt = CONTINUE;
      }
    } finally {
      active.delete(input.id);
      activeTasks.delete(task);
      input.signal?.removeEventListener('abort', cancel);
      if (input.ephemeralConnection && connection) connections.transfer(task, null);
    }
  }

  return {
    manages, run,
    isActive: (task) => activeTasks.has(task),
    activeRuns: () => [...active.keys()],
    cancel(id) {
      const cancel = active.get(id);
      cancel?.();
      return Boolean(cancel);
    },
    dispose() {
      for (const cancel of active.values()) cancel();
    },
  };
}
