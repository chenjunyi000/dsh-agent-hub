/**
 * Real end-to-end regression for team lifecycle and control.
 *
 * The plugin's own pieces are wired the way `src/index.js` wires them — a real
 * `createStore`, `createDetector`, `createRunner`, `createWorkers`,
 * `createTeamState` and `createTeamPump` — over a private state file in
 * `os.tmpdir()`. The real hub state (`~/.dsh/agent-hub/state.json`) is never
 * opened: `createStore` is handed the temp path explicitly, and the detector
 * only probes installed CLIs (never their credentials). The optional
 * accounts/connection-pool/harness-driver seams are not used: the worker
 * manager drives the real argv runner, so every turn is still a real CLI
 * process.
 *
 * Phases:
 *   1. lifecycle — create a `running` team, persist a `queued` worker, pause
 *      (snapshot `paused`, generation + 1), apply the HTTP control route's
 *      cancel sweep to the scope's live rows, run a pump tick and assert it
 *      starts nothing, resume (`running`, generation + 1) and assert the pump
 *      launches the requeued worker, which really runs and completes. Then
 *      stop and resume the finished team and check that a settled worker is
 *      not relaunched.
 *   2. cancel — start a long real worker (a Node ticker writing one line every
 *      500 ms), capture the spawned process tree, cancel midway, and assert the
 *      row is `cancelled`/`abandoned`, every captured PID is gone, the file
 *      stopped growing and no retry process appeared.
 *   3. followup — send a follow-up to the completed worker and assert
 *      `attempt + 1`, a real new turn on the same native session, `turns + 1`,
 *      new output and a new file.
 *   4. orphan — insert a stale `running` fixture row (no process; explicitly a
 *      stand-in for a crash) and let the pump's real `reconcileOrphans` settle
 *      it as failed exactly once.
 *   5. pause-gate probe (diagnostic) — pause a snapshot while a queued row
 *      exists and tick the pump. The real HTTP route cancels queued rows during
 *      pause; this probe records whether the snapshot alone gates the pump.
 *
 * Every real turn is bounded (default 180 s; `--timeout` for all of them). The
 * output is a sanitized summary; on failure the last 20 sanitized lines are
 * repeated and the exit code is non-zero. The temp state is removed unless
 * `--keep` is given.
 *
 *   node tools/e2e/team-control.mjs [--agent <id>] [--model <id>] [--timeout <seconds>] [--keep]
 *
 * The runner wraps the real `child_process.spawn` only to record PIDs; it is
 * instrumentation, not a fake. The pulse/architect needed by `createTeamPump`
 * is a stand-in: this regression does not run a lead/architect turn.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawn as nodeSpawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');
const load = (file) => import(pathToFileURL(path.join(repo, 'src', file)).href);

const DEFAULT_TIMEOUT_S = 180;
const MIN_TIMEOUT_S = 30;
const MAX_TIMEOUT_S = 900;
const TERMINAL = new Set(['idle', 'failed', 'cancelled', 'interrupted']);

const FIRST_PROMPT = 'Create a file named first.txt in the current directory containing the single line first-turn, using your file-writing tool. Then reply with exactly: FIRST';
const FOLLOWUP_PROMPT = 'Create a file named followup.txt in the current directory containing the single line second-turn, using your file-writing tool. Then reply with exactly: SECOND';
const LONG_PROMPT = 'Use your Bash tool to run the command `node ticker.js` in the current directory and wait for it to finish. Do not use any other tool before it finishes. It runs for two minutes. After it finishes, reply with exactly: DONE';
const TICKER_SOURCE = [
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "const file = path.join(__dirname, 'progress.txt');",
  'let n = 0;',
  'const timer = setInterval(() => {',
  '  n += 1;',
  "  fs.appendFileSync(file, 'tick ' + n + ' ' + Date.now() + '\\n');",
  '  if (n >= 240) clearInterval(timer);',
  '}, 500);',
  '',
].join('\n');

/* ------------------------------------------------------------------ options */

function usage() {
  return [
    'usage: node tools/e2e/team-control.mjs [--agent <id>] [--model <id>] [--timeout <seconds>] [--keep]',
    '',
    '  --agent <id>       CLI harness to run (default: claude; must be installed)',
    '  --model <id>       model for its turns (default: the hub/harness default)',
    '  --timeout <sec>    bound for each real turn, 30..900 (default: 180)',
    '  --keep             keep the private temp state directory',
    '  --help             show this text',
    '',
    'Real phases: lifecycle (pause/stop/resume), cancel of a long worker, followup.',
    'Fixture phase: orphan reconciliation (stale row; no CLI).',
  ].join('\n');
}

function fail(message) {
  const error = new Error(message);
  error.code = 'E2E_INVALID';
  return error;
}

function parse(argv) {
  const options = { agent: 'claude', model: null, timeout: DEFAULT_TIMEOUT_S, keep: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (raw === '--help' || raw === '-h') { options.help = true; continue; }
    if (raw === '--keep') { options.keep = true; continue; }
    let name = raw;
    let inline = null;
    const equals = raw.indexOf('=');
    if (equals > 1) {
      name = raw.slice(0, equals);
      inline = raw.slice(equals + 1);
    }
    const value = () => {
      if (inline !== null) return inline;
      if (index + 1 >= argv.length || argv[index + 1].startsWith('--')) throw fail(`${name} needs a value`);
      return argv[++index];
    };
    if (name === '--agent' || name === '--harness') options.agent = value();
    else if (name === '--model') options.model = value();
    else if (name === '--timeout') options.timeout = Number(value());
    else throw fail(`unexpected argument ${raw}`);
  }
  if (options.help) return options;
  if (typeof options.agent !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/i.test(options.agent)) {
    throw fail('--agent must be a catalog id');
  }
  if (!Number.isFinite(options.timeout) || options.timeout < MIN_TIMEOUT_S || options.timeout > MAX_TIMEOUT_S) {
    throw fail(`--timeout must be between ${MIN_TIMEOUT_S} and ${MAX_TIMEOUT_S} seconds`);
  }
  options.timeoutSeconds = Math.trunc(options.timeout);
  if (options.model !== null && (typeof options.model !== 'string' || options.model.trim().length === 0)) {
    throw fail('--model must be a non-empty id');
  }
  return options;
}

/* ------------------------------------------------------------------ reporting */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

function sanitize(value, { dir, repo: repoPath }) {
  let text = String(value ?? '');
  // The temp directory comes first: on Windows it lives under the home path,
  // so replacing home first would hide the more useful <tmp> marker.
  if (dir) text = text.split(dir).join('<tmp>');
  if (repoPath) text = text.split(repoPath).join('<repo>');
  const home = os.homedir();
  if (home && home.length > 3) text = text.split(home).join('~');
  text = text.replace(/\b(?:sk|ghp|gho|ghu|ghs|ghr|xox[baprs])_[A-Za-z0-9_-]{8,}\b/g, '[redacted]');
  text = text.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[redacted]');
  text = text.replace(/((?:api[_-]?key|access[_-]?token|token|secret|password)\s*["']?\s*[:=]\s*["']?)([^\s"',;]{6,})/gi, '$1[redacted]');
  text = text.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[email]');
  return text;
}

function createReport({ dir, repo: repoPath }) {
  const buffer = [];
  const phases = [];
  const clean = (value) => sanitize(value, { dir, repo: repoPath });

  function log(line = '') {
    const safe = clean(line);
    buffer.push(safe);
    console.log(safe);
    return safe;
  }

  function startPhase(key, title, kind, required) {
    const phase = {
      key,
      title,
      kind,
      required,
      status: 'PASS',
      checks: [],
      evidence: [],
      findings: [],
      skipped: null,
      startedAt: Date.now(),
      durationMs: 0,
    };
    phases.push(phase);
    log('');
    log(`## ${title} [${kind}]`);
    return phase;
  }

  function check(phase, ok, label, detail) {
    const cleanDetail = detail === undefined || detail === null ? '' : clean(String(detail));
    phase.checks.push({ ok: Boolean(ok), label, detail: cleanDetail });
    if (!ok) phase.status = 'FAIL';
    log(`   ${ok ? 'PASS' : 'FAIL'} ${label}${cleanDetail ? ` — ${cleanDetail}` : ''}`);
    return Boolean(ok);
  }

  function evidence(phase, text) {
    const safe = clean(String(text));
    phase.evidence.push(safe);
    log(`   evidence: ${safe}`);
  }

  function finding(phase, text) {
    const safe = clean(String(text));
    phase.findings.push(safe);
    log(`   FINDING: ${safe}`);
  }

  function skip(phase, reason) {
    phase.status = 'SKIP';
    phase.skipped = clean(String(reason));
    log(`   SKIP ${phase.skipped}`);
  }

  function unverified(phase, reason) {
    phase.status = 'UNVERIFIED';
    phase.skipped = clean(String(reason));
    log(`   UNVERIFIED ${phase.skipped}`);
  }

  return { log, check, evidence, finding, skip, unverified, startPhase, phases, buffer, clean };
}

async function runPhase(ctx, key, title, kind, required, body) {
  const phase = ctx.report.startPhase(key, title, kind, required);
  const started = Date.now();
  let value = {};
  try {
    value = (await body(phase)) ?? {};
  } catch (error) {
    ctx.report.check(phase, false, 'phase completed without an unexpected error', error?.message ?? String(error));
  }
  phase.durationMs = Date.now() - started;
  if (phase.checks.length === 0 && phase.status === 'PASS') {
    ctx.report.check(phase, true, 'phase ran to completion');
  }
  return { ...value, phase, ok: phase.status === 'PASS' };
}

/* ------------------------------------------------------------------ helpers */

function bytesOf(file) {
  try { return fs.statSync(file).size; } catch { return 0; }
}

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

function short(value, length = 8) {
  const text = typeof value === 'string' ? value : '';
  return text.length > length ? `${text.slice(0, length)}…` : text || '(none)';
}

function spawnPidsSince(ctx, mark) {
  return ctx.spawnLog.slice(mark).map((entry) => entry.pid).filter((pid) => Number.isFinite(pid));
}

function processAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but cannot be signalled by this user.
    return error?.code !== 'ESRCH';
  }
}

/** The process table as `{ pid, ppid, name }`, or null when it cannot be read. */
function processTable() {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Json -Compress',
      ], { encoding: 'utf8', timeout: 15_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
      const parsed = JSON.parse(out);
      const rows = Array.isArray(parsed) ? parsed : [parsed];
      return rows
        .filter((row) => row && Number.isFinite(Number(row.ProcessId)))
        .map((row) => ({ pid: Number(row.ProcessId), ppid: Number(row.ParentProcessId), name: String(row.Name ?? '') }));
    }
    const out = execFileSync('ps', ['-Ao', 'pid=,ppid=,comm='], { encoding: 'utf8', timeout: 15_000 });
    return out.split(/\r?\n/)
      .map((line) => line.trim().split(/\s+/))
      .filter((parts) => parts.length >= 2 && Number.isFinite(Number(parts[0])) && Number.isFinite(Number(parts[1])))
      .map((parts) => ({ pid: Number(parts[0]), ppid: Number(parts[1]), name: parts.slice(2).join(' ') || '?' }));
  } catch {
    return null;
  }
}

function descendantsOf(rootPid, table) {
  if (!Number.isFinite(rootPid) || !Array.isArray(table)) return [];
  const found = new Set();
  let frontier = [rootPid];
  while (frontier.length > 0) {
    const next = [];
    for (const row of table) {
      if (frontier.includes(row.ppid) && !found.has(row.pid) && row.pid !== rootPid) {
        found.add(row.pid);
        next.push(row.pid);
      }
    }
    frontier = next;
  }
  return [...found];
}

function forceKillTree(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill.exe', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 10_000, windowsHide: true });
    } else {
      // The runner starts each child as its own process group (`detached`), so
      // killing the group also stops its descendants.
      process.kill(-pid, 'SIGKILL');
    }
  } catch {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
}

async function waitForDead(rootPid, descendants, timeoutMs) {
  const pids = [...new Set([rootPid, ...descendants].filter((pid) => Number.isFinite(pid) && pid > 0))];
  const started = Date.now();
  for (;;) {
    const alive = pids.filter(processAlive);
    if (alive.length === 0) return { ok: true, alive: [], waitedMs: Date.now() - started, pids };
    if (Date.now() - started >= timeoutMs) return { ok: false, alive, waitedMs: Date.now() - started, pids };
    await sleep(500);
  }
}

async function waitForTerminal(ctx, id, timeoutMs) {
  const started = Date.now();
  for (;;) {
    const row = ctx.workers.read(id);
    if (!row) return { row: null, timedOut: false, waitedMs: Date.now() - started };
    if (TERMINAL.has(row.status)) return { row, timedOut: false, waitedMs: Date.now() - started };
    if (Date.now() - started >= timeoutMs) {
      let cancelled = null;
      try { cancelled = ctx.workers.cancel(id, 'e2e: the turn exceeded the test timeout'); } catch { /* best effort */ }
      return { row: cancelled ?? ctx.workers.read(id), timedOut: true, waitedMs: Date.now() - started };
    }
    await sleep(500);
  }
}

function looksLikeAuthFailure(text) {
  return /(login|log in|sign in|auth|credential|api key|unauthori[sz]ed|forbidden|401|403|quota|rate limit|usage limit|credit)/i.test(String(text ?? ''));
}

function describeRow(row) {
  if (!row) return 'missing';
  return `${row.status}${row.abandoned ? '/abandoned' : ''}${row.runId ? `/run ${short(row.runId)}` : ''}${row.error ? `/error ${String(row.error).slice(0, 160)}` : ''}`;
}

function controlWorkers(ctx, team) {
  const rows = [];
  try {
    if (typeof team.sessionId === 'string' && team.sessionId.length > 0 && typeof ctx.workers.listForSession === 'function') {
      const scoped = ctx.workers.listForSession(team.sessionId, 200);
      if (Array.isArray(scoped)) rows.push(...scoped);
    }
  } catch { /* the global list below is authoritative for architect scopes */ }
  try {
    const all = ctx.workers.list(200);
    if (Array.isArray(all)) rows.push(...all);
  } catch { /* the snapshot rows below still answer */ }
  const byId = new Map();
  for (const worker of ctx.teamState.selectTeamWorkers(rows, team.scope)) {
    if (typeof worker?.id === 'string' && worker.id.length > 0) byId.set(worker.id, worker);
  }
  for (const worker of Array.isArray(team.workers) ? team.workers : []) {
    if (typeof worker?.id === 'string' && worker.id.length > 0 && !byId.has(worker.id)) byId.set(worker.id, worker);
  }
  return [...byId.values()];
}

/* ------------------------------------------------------------------- phases */

async function phaseLifecycle(ctx, phase) {
  const { store, workers, teamState, pump, options, report } = ctx;
  const leadId = `e2e-life-${ctx.runId}`;
  const scope = `lead:${leadId}`;
  const workDir = path.join(ctx.dir, 'life');
  fs.mkdirSync(workDir, { recursive: true });

  report.check(
    phase,
    path.resolve(ctx.stateFile).startsWith(`${path.resolve(os.tmpdir())}${path.sep}`),
    'state file is isolated under os.tmpdir()',
    'private store; the real ~/.dsh state is never opened',
  );
  report.check(
    phase,
    path.resolve(ctx.stateFile) !== path.resolve(ctx.defaultStateFile),
    'private state is not the machine default state',
    'state path differs from defaultStateFile()',
  );

  const team = teamState.ensureTeam(scope, { sessionId: leadId, objective: 'E2E lifecycle: pause, stop and resume' });
  report.check(phase, team?.status === 'running', 'team created running', `scope ${scope}, generation ${team?.generation ?? 0}`);
  const generation0 = Number(team?.generation) || 0;
  const spawnMark = ctx.spawnLog.length;

  const worker = workers.createQueued({
    key: `e2e-life-${ctx.runId}`,
    agent: options.agent,
    model: options.model ?? undefined,
    prompt: FIRST_PROMPT,
    cwd: workDir,
    approval: 'full',
    leadSessionId: leadId,
    timeoutSeconds: options.timeoutSeconds,
  });
  report.check(phase, worker.status === 'queued' && !worker.runId, 'queued worker persisted without a process', `id ${worker.id}, attempt ${worker.attempt}, model ${worker.model}`);
  report.check(phase, ctx.spawnLog.length === spawnMark, 'createQueued started no CLI process', `${ctx.spawnLog.length - spawnMark} spawn(s)`);

  const paused = teamState.pauseTeam(scope, ctx.PAUSE_REASON);
  report.check(
    phase,
    paused?.status === 'paused' && Number(paused.generation) === generation0 + 1 && paused.pendingTurn === null,
    'pause -> paused, generation + 1, pendingTurn cleared',
    `generation ${generation0} -> ${paused?.generation}, error ${JSON.stringify(paused?.error ?? null)}`,
  );

  // The real HTTP control route (src/routes.js) follows the snapshot transition
  // with a cancel sweep over the scope's running/queued/parked rows.
  const sweep = controlWorkers(ctx, paused);
  const cancelledIds = [];
  for (const row of sweep) {
    if (!['running', 'queued', 'parked'].includes(row.status)) continue;
    try {
      workers.cancel(row.id);
      cancelledIds.push(row.id);
    } catch (error) {
      report.finding(phase, `pause sweep could not cancel ${row.id}: ${error?.message ?? error}`);
    }
  }
  const afterPause = workers.read(worker.id);
  report.check(
    phase,
    cancelledIds.includes(worker.id) && afterPause.status === 'cancelled' && afterPause.abandoned === true && afterPause.runId === null,
    'pause sweep cancelled the queued worker and abandoned the row',
    describeRow(afterPause),
  );

  const callsBeforeTick = ctx.architect.calls;
  const pausedTick = await pump.tick();
  await sleep(1000);
  const afterPausedTick = workers.read(worker.id);
  const pumped = Array.isArray(pausedTick.pumped) ? pausedTick.pumped : [];
  report.check(phase, pumped.length === 0, 'pump tick on the paused team pumped no worker', `pumped ${JSON.stringify(pumped)}`);
  report.check(
    phase,
    afterPausedTick.status === 'cancelled' && ctx.spawnLog.length === spawnMark,
    'paused tick started no CLI process and changed no row',
    describeRow(afterPausedTick),
  );
  report.check(phase, ctx.architect.calls === callsBeforeTick, 'paused tick woke no lead turn (architect stand-in)', `call delta ${ctx.architect.calls - callsBeforeTick}`);
  const pausedSkip = Array.isArray(pausedTick.skipped)
    ? pausedTick.skipped.find((row) => row?.scope === scope)?.skipped ?? null
    : null;
  report.check(phase, pausedSkip === 'status:paused', 'pump skipped the paused scope for a lead turn', `skip ${pausedSkip ?? '(none)'}`);
  report.evidence(phase, `paused tick: checked=${pausedTick.checked}, skipped=${pausedSkip}, pumped=0, spawns=${ctx.spawnLog.length - spawnMark}`);

  const resumed = teamState.resumeTeam(scope);
  report.check(
    phase,
    resumed?.status === 'running' && Number(resumed.generation) === Number(paused?.generation) + 1,
    'resume -> running, generation + 1',
    `generation ${paused?.generation} -> ${resumed?.generation}, error ${JSON.stringify(resumed?.error ?? null)}`,
  );
  const requeued = workers.read(worker.id);
  report.check(
    phase,
    requeued.status === 'queued' && requeued.attempt === worker.attempt && Boolean(requeued.queuedStart),
    'resume requeued the cancelled worker without bumping attempt',
    `status ${requeued.status}, attempt ${worker.attempt} -> ${requeued.attempt}`,
  );
  if (requeued.queuedStart) {
    const actual = Number(requeued.queuedStart.timeoutMs);
    const wanted = options.timeoutSeconds * 1000;
    if (Number.isFinite(actual) && actual !== wanted) {
      report.finding(
        phase,
        `resume after cancel wrote queuedStart.timeoutMs=${actual} instead of the original ${wanted}; a requeued turn silently falls back to the 10-minute default.`,
      );
    }
  }

  const resumeTick = await pump.tick();
  report.check(
    phase,
    (Array.isArray(resumeTick.pumped) ? resumeTick.pumped : []).includes(worker.id),
    'pump tick after resume pumped the requeued worker',
    `pumped ${JSON.stringify(resumeTick.pumped ?? [])}`,
  );

  const waited = await waitForTerminal(ctx, worker.id, options.timeoutSeconds * 1000);
  const final = waited.row;
  report.check(phase, !waited.timedOut, 'worker turn ended within the timeout', `${waited.waitedMs} ms of ${options.timeoutSeconds}s`);
  report.check(phase, final?.status === 'idle', 'worker completed (idle)', describeRow(final));
  report.check(phase, Number(final?.turns) === 1, 'one settled worker turn', `turns ${final?.turns}`);
  report.check(phase, typeof final?.lastOutput === 'string' && final.lastOutput.includes('FIRST'), 'final output is FIRST', JSON.stringify((final?.lastOutput ?? '').slice(0, 120)));
  const firstFile = path.join(workDir, 'first.txt');
  const firstText = readText(firstFile);
  report.check(phase, firstText?.trim() === 'first-turn', 'first.txt really written with first-turn', `${bytesOf(firstFile)} B, ${JSON.stringify((firstText ?? '').slice(0, 80))}`);
  const firstPids = spawnPidsSince(ctx, spawnMark);
  report.check(phase, firstPids.length > 0, 'a real CLI process was spawned for the turn', `pids ${firstPids.join(', ') || '(none)'}`);
  if (final?.sessionId) {
    report.evidence(phase, `real ${options.agent} pid(s) ${firstPids.join(', ') || '(none)'}; native session ${short(final.sessionId)}; turns=${final.turns}; output=${JSON.stringify((final.lastOutput ?? '').slice(0, 60))}`);
  }

  if (final?.status === 'idle') {
    const stopped = teamState.stopTeam(scope, ctx.STOP_REASON);
    report.check(
      phase,
      stopped?.status === 'paused' && Number(stopped.generation) === Number(resumed.generation) + 1 && stopped.error === ctx.STOP_REASON,
      'stop -> paused with its own reason, generation + 1',
      `generation ${resumed.generation} -> ${stopped?.generation}, error ${JSON.stringify(stopped?.error ?? null)}`,
    );
    const resumedAfterStop = teamState.resumeTeam(scope);
    report.check(
      phase,
      resumedAfterStop?.status === 'running' && Number(resumedAfterStop.generation) === Number(stopped.generation) + 1,
      'resume after stop -> running, generation + 1',
      `generation ${stopped.generation} -> ${resumedAfterStop?.generation}`,
    );
    const settled = workers.read(worker.id);
    report.check(
      phase,
      settled.status === 'idle' && settled.attempt === worker.attempt,
      'stop/resume leaves a completed worker settled (not requeued)',
      describeRow(settled),
    );
  }

  return { workerId: worker.id, workDir, scope, final, generation: teamState.getTeam(scope)?.generation ?? null };
}

async function phaseFollowup(ctx, phase, lifecycle) {
  const { workers, teamState, options, report } = ctx;
  if (lifecycle.final?.status !== 'idle') {
    if (lifecycle.scope) {
      try { teamState.pauseTeam(lifecycle.scope, 'e2e: lifecycle did not complete'); } catch { /* advisory */ }
    }
    report.skip(phase, 'lifecycle worker did not complete, so there is nothing to resume');
    return {};
  }
  const workerId = lifecycle.workerId;
  const workDir = lifecycle.workDir;
  const scope = lifecycle.scope;
  const team = teamState.getTeam(scope);
  report.check(phase, team?.status === 'running', 'team is running when the follow-up is sent', `status ${team?.status ?? 'missing'}`);

  const before = workers.read(workerId);
  report.check(phase, before.status === 'idle' && before.attempt === 1 && before.turns === 1, 'worker is settled before the follow-up', describeRow(before));
  const spawnMark = ctx.spawnLog.length;
  let returned = null;
  try {
    returned = await workers.followup({
      id: workerId,
      prompt: FOLLOWUP_PROMPT,
      timeoutSeconds: options.timeoutSeconds,
      wait: false,
    });
  } catch (error) {
    report.check(phase, false, 'followup accepted the turn', error?.message ?? String(error));
    try { teamState.pauseTeam(scope, 'e2e: follow-up did not start'); } catch { /* advisory */ }
    return {};
  }
  report.check(phase, returned.status === 'running', 'followup started a new turn', describeRow(returned));
  report.check(phase, returned.attempt === before.attempt + 1, 'followup advanced attempt by one', `attempt ${before.attempt} -> ${returned.attempt}`);
  const latestUser = Array.isArray(returned.transcript)
    ? [...returned.transcript].reverse().find((entry) => entry?.role === 'user')
    : null;
  report.check(phase, typeof latestUser?.text === 'string' && latestUser.text.includes('followup.txt'), 'followup prompt is in the transcript', JSON.stringify((latestUser?.text ?? '').slice(0, 100)));

  const waited = await waitForTerminal(ctx, workerId, options.timeoutSeconds * 1000);
  const final = waited.row;
  const followPids = spawnPidsSince(ctx, spawnMark);
  report.check(phase, !waited.timedOut, 'follow-up turn ended within the timeout', `${waited.waitedMs} ms of ${options.timeoutSeconds}s`);
  report.check(phase, final?.status === 'idle', 'follow-up turn completed (idle)', describeRow(final));
  report.check(phase, final?.attempt === before.attempt + 1, 'attempt stays at +1 after settlement', `attempt ${final?.attempt}`);
  report.check(phase, Number(final?.turns) === Number(before.turns) + 1, 'turns advanced by one', `turns ${before.turns} -> ${final?.turns}`);
  report.check(
    phase,
    Boolean(before.sessionId) && final?.sessionId === before.sessionId,
    'the follow-up resumed the same native session',
    `session ${short(before.sessionId)} -> ${short(final?.sessionId)}`,
  );
  report.check(phase, typeof final?.lastOutput === 'string' && final.lastOutput.includes('SECOND'), 'final output is SECOND', JSON.stringify((final?.lastOutput ?? '').slice(0, 120)));
  const followFile = path.join(workDir, 'followup.txt');
  const followText = readText(followFile);
  report.check(phase, followText?.trim() === 'second-turn', 'followup.txt really written with second-turn', `${bytesOf(followFile)} B, ${JSON.stringify((followText ?? '').slice(0, 80))}`);
  report.check(phase, followPids.length > 0, 'a real CLI process was spawned for the follow-up', `pids ${followPids.join(', ') || '(none)'}`);

  report.evidence(phase, `real ${options.agent} pid(s) ${followPids.join(', ') || '(none)'}; attempt ${before.attempt}->${final?.attempt}; turns ${before.turns}->${final?.turns}; native session kept=${final?.sessionId === before.sessionId}`);

  // Keep every real team out of the later pump ticks: their worker work is done.
  try { teamState.pauseTeam(scope, 'e2e: lifecycle/follow-up phase finished'); } catch { /* advisory */ }
  return { final };
}

async function phaseCancel(ctx, phase) {
  const { workers, teamState, options, report } = ctx;
  const leadId = `e2e-cancel-${ctx.runId}`;
  const scope = `lead:${leadId}`;
  const workDir = path.join(ctx.dir, 'cancel');
  fs.mkdirSync(workDir, { recursive: true });
  const ticker = path.join(workDir, 'ticker.js');
  const progress = path.join(workDir, 'progress.txt');
  fs.writeFileSync(ticker, TICKER_SOURCE, 'utf8');

  const team = teamState.ensureTeam(scope, { sessionId: leadId, objective: 'E2E cancel: stop a long real worker' });
  report.check(phase, team?.status === 'running', 'cancel team created running', `scope ${scope}`);
  const spawnMark = ctx.spawnLog.length;
  let worker = null;
  try {
    worker = await workers.start({
      agent: options.agent,
      model: options.model ?? undefined,
      prompt: LONG_PROMPT,
      cwd: workDir,
      approval: 'full',
      leadSessionId: leadId,
      timeoutSeconds: options.timeoutSeconds,
      wait: false,
    });
  } catch (error) {
    report.check(phase, false, 'long worker accepted the start', error?.message ?? String(error));
    return {};
  }
  report.check(phase, worker.status === 'running', 'long worker is running', describeRow(worker));

  const progressWaitMs = Math.min(90_000, options.timeoutSeconds * 1000);
  const progressStarted = Date.now();
  let row = workers.read(worker.id);
  let size = 0;
  while (Date.now() - progressStarted < progressWaitMs) {
    size = bytesOf(progress);
    row = workers.read(worker.id);
    if (size > 0) break;
    if (TERMINAL.has(row?.status)) break;
    await sleep(500);
  }
  if (size <= 0) {
    if (row?.status === 'running' || row?.status === 'queued') {
      try { workers.cancel(worker.id, 'e2e: the long task never started'); } catch { /* best effort */ }
    }
    const detail = `${describeRow(row)}; progress ${size} B after ${Date.now() - progressStarted} ms`;
    if (looksLikeAuthFailure(row?.error)) report.unverified(phase, `the real CLI did not run the long task (login/auth?): ${detail}`);
    else report.check(phase, false, 'long worker wrote progress.txt before the cancel', detail);
    try { teamState.pauseTeam(scope, 'e2e: cancel phase finished'); } catch { /* advisory */ }
    return {};
  }

  const entry = ctx.spawnLog.slice(spawnMark).find((spawned) => Number.isFinite(spawned.pid));
  report.check(phase, Boolean(entry), 'the spawned CLI process was observed', entry ? `pid ${entry.pid}, ${entry.command}` : 'no spawn recorded');
  const table = processTable();
  const tree = entry ? descendantsOf(entry.pid, table ?? []) : [];
  if (table === null) report.evidence(phase, 'process table unavailable: the tree check is limited to the root PID');
  else report.evidence(phase, `process tree before cancel: root ${entry?.pid}, ${tree.length} descendant(s) [${tree.join(', ')}]`);
  report.check(phase, entry ? processAlive(entry.pid) : false, 'the long worker process is alive before cancel', entry ? `pid ${entry.pid}` : 'missing PID');

  const sizeBefore = bytesOf(progress);
  const cancelAt = Date.now();
  const cancelReason = 'e2e: cancel the long worker';
  const cancelReturn = workers.cancel(worker.id, cancelReason);
  const spawnsAtCancel = ctx.spawnLog.length;
  report.check(
    phase,
    cancelReturn?.status === 'cancelled' && cancelReturn.abandoned === true && cancelReturn.runId === null,
    'worker_cancel settled the row cancelled/abandoned immediately',
    describeRow(cancelReturn),
  );
  const immediate = workers.read(worker.id);
  report.check(phase, immediate.status === 'cancelled' && immediate.abandoned === true, 'persisted row is cancelled/abandoned', describeRow(immediate));

  const dead = await waitForDead(entry?.pid, tree, Math.min(30_000, options.timeoutSeconds * 1000));
  report.check(
    phase,
    Boolean(entry) && dead.ok,
    'every captured worker PID ended',
    `${dead.pids.length} pid(s) checked after ${dead.waitedMs} ms${dead.alive.length ? `; still alive ${dead.alive.join(', ')}` : ''}`,
  );
  if (!dead.ok) {
    report.finding(phase, `cancel left ${dead.alive.length} live process(es): ${dead.alive.join(', ')}`);
    for (const pid of dead.alive) forceKillTree(pid);
  }
  // Re-read the table: a process spawned between the snapshot and the cancel
  // would still name the dead root as its parent.
  const tableAfter = processTable();
  const late = entry && tableAfter ? descendantsOf(entry.pid, tableAfter).filter(processAlive) : [];
  report.check(phase, late.length === 0, 'no late descendant still names the cancelled root', late.length ? `alive ${late.join(', ')}` : 'none');
  for (const pid of late) forceKillTree(pid);

  const sizeAtDeath = bytesOf(progress);
  await sleep(3000);
  const sizeLater = bytesOf(progress);
  report.check(
    phase,
    sizeLater === sizeAtDeath,
    'progress.txt stopped growing after the process tree ended',
    `${sizeBefore} B before cancel, ${sizeAtDeath} B at death, ${sizeLater} B 3 s later`,
  );
  report.check(
    phase,
    ctx.spawnLog.length === spawnsAtCancel,
    'no retry process was spawned after the cancel',
    `${ctx.spawnLog.length - spawnsAtCancel} new spawn(s)`,
  );
  const settled = workers.read(worker.id);
  report.check(phase, settled.status === 'cancelled' && settled.abandoned === true, 'row stays cancelled after the runner settles', describeRow(settled));
  report.check(phase, settled.error === cancelReason, 'cancel kept the caller reason', JSON.stringify((settled.error ?? '').slice(0, 140)));
  report.evidence(
    phase,
    `root pid ${entry?.pid} + ${tree.length} descendant(s) dead after ${dead.waitedMs} ms; cancel call took ${Date.now() - cancelAt} ms; progress ${sizeBefore}->${sizeAtDeath} B then stable for 3 s; spawns ${spawnMark}->${spawnsAtCancel}->${ctx.spawnLog.length}`,
  );

  try { teamState.pauseTeam(scope, 'e2e: cancel phase finished'); } catch { /* advisory */ }
  return { workerId: worker.id, rootPid: entry?.pid ?? null, treeSize: tree.length, sizeBefore, sizeAtDeath };
}

async function phasePauseGate(ctx, phase) {
  const { workers, teamState, pump, options, report } = ctx;
  const leadId = `e2e-gate-${ctx.runId}`;
  const scope = `lead:${leadId}`;
  const workDir = path.join(ctx.dir, 'gate');
  fs.mkdirSync(workDir, { recursive: true });
  const team = teamState.ensureTeam(scope, { sessionId: leadId, objective: 'E2E pause-gate probe' });
  report.check(phase, team?.status === 'running', 'probe team created running', `scope ${scope}`);

  const worker = workers.createQueued({
    key: `e2e-gate-${ctx.runId}`,
    agent: options.agent,
    model: options.model ?? undefined,
    prompt: 'Reply with exactly OK and nothing else. Do not read files and do not use any tools.',
    cwd: workDir,
    approval: 'full',
    leadSessionId: leadId,
    timeoutSeconds: options.timeoutSeconds,
  });
  report.check(phase, worker.status === 'queued', 'probe persisted a queued row', `id ${worker.id}`);
  const paused = teamState.pauseTeam(scope, 'e2e: pause-gate probe');
  report.check(phase, paused?.status === 'paused', 'probe snapshot is paused', `generation ${paused?.generation}`);
  const callsBefore = ctx.architect.calls;
  const spawnMark = ctx.spawnLog.length;
  const tick = await pump.tick();
  const pumped = Array.isArray(tick.pumped) ? tick.pumped : [];
  const row = workers.read(worker.id);
  const startedWhilePaused = pumped.includes(worker.id) || row.status === 'running' || Boolean(row.runId);
  if (startedWhilePaused) {
    report.finding(
      phase,
      `a paused snapshot does not stop the pump's durable queue: tick pumped queued worker ${worker.id} while the team was paused. The HTTP control route compensates by cancelling queued rows during pause (exercised in the lifecycle phase).`,
    );
    phase.status = 'FINDING';
    report.evidence(phase, `paused tick pumped=${JSON.stringify(pumped)}, row=${describeRow(row)}, spawns=${ctx.spawnLog.length - spawnMark}`);
    try { workers.cancel(worker.id, 'e2e: pause-gate probe cleanup'); } catch { /* best effort */ }
    await sleep(1000);
    for (const pid of spawnPidsSince(ctx, spawnMark)) {
      if (processAlive(pid)) forceKillTree(pid);
    }
    const stopped = workers.read(worker.id);
    report.check(phase, stopped.status !== 'running', 'the probe worker was stopped after the observation', describeRow(stopped));
  } else {
    report.check(phase, true, 'a paused snapshot alone did not start the queued row', `pumped ${JSON.stringify(pumped)}, row ${describeRow(row)}`);
    // Leave no queued row behind for a later pump tick.
    try { workers.cancel(worker.id, 'e2e: pause-gate probe cleanup'); } catch { /* best effort */ }
    await sleep(500);
  }
  report.check(phase, ctx.architect.calls === callsBefore, 'the probe tick woke no lead turn (architect stand-in)', `call delta ${ctx.architect.calls - callsBefore}`);
  return {};
}

async function phaseOrphan(ctx, phase) {
  const { store, workers, teamState, pump, report } = ctx;
  const leadId = `e2e-orphan-${ctx.runId}`;
  const scope = `lead:${leadId}`;
  const team = teamState.ensureTeam(scope, { sessionId: leadId, objective: 'E2E orphan reconciliation fixture' });
  report.check(phase, team?.status === 'running', 'orphan team created running', `scope ${scope}`);
  // A paused snapshot keeps processScope from asking the architect stub for a
  // lead turn; reconcileOrphans still runs on every tick.
  teamState.pauseTeam(scope, 'e2e: orphan fixture');

  const staleAt = Date.now() - 10 * 60_000;
  const id = `worker-orphan-${ctx.runId}`;
  const fixture = store.upsertWorker({
    id,
    name: 'E2E orphan fixture',
    agent: ctx.options.agent,
    model: ctx.options.model ?? 'default',
    cwd: ctx.dir,
    status: 'running',
    runId: `wrun-orphan-${ctx.runId}`,
    leadSessionId: leadId,
    attempt: 1,
    transcript: [{ role: 'user', text: 'stale fixture row (no process)', at: staleAt }],
    createdAt: staleAt,
    updatedAt: staleAt,
  });
  report.check(phase, fixture?.status === 'running' && fixture.updatedAt === staleAt, 'stale running fixture inserted (stand-in for a crash)', `id ${id}, updatedAt ${new Date(staleAt).toISOString()}`);
  report.evidence(phase, 'this row is a fixture: no CLI process was ever started for it; the reconciler and pump are the real implementations');

  const resultsBefore = ctx.workerResults.filter((row) => row.id === id).length;
  const callsBefore = ctx.architect.calls;
  const tick1 = await pump.tick();
  const after1 = workers.read(id);
  const reconciled1 = Array.isArray(tick1.reconciled) ? tick1.reconciled : [];
  report.check(phase, reconciled1.includes(id), 'pump reconcileOrphans reported the stale row', `reconciled ${JSON.stringify(reconciled1)}`);
  report.check(phase, after1?.status === 'failed', 'stale running row settled failed', describeRow(after1));
  report.check(phase, after1?.error === ctx.ORPHAN_RUN_ERROR, 'the failure is the orphan wording', JSON.stringify((after1?.error ?? '').slice(0, 120)));
  report.check(phase, after1?.runId === null && after1?.abandoned === false, 'run id cleared and not marked as a user abandon', describeRow(after1));
  report.check(phase, Number(after1?.updatedAt) > staleAt, 'the settlement stamped the row', `updatedAt ${after1?.updatedAt}`);
  const settledAt = after1?.updatedAt;
  const count1 = ctx.workerResults.filter((row) => row.id === id).length;
  report.check(phase, count1 === resultsBefore + 1, 'onWorkerResult fired once for the orphan', `calls ${resultsBefore} -> ${count1}`);

  const tick2 = await pump.tick();
  const after2 = workers.read(id);
  const reconciled2 = Array.isArray(tick2.reconciled) ? tick2.reconciled : [];
  report.check(phase, !reconciled2.includes(id), 'a second tick does not reconcile the row again', `reconciled ${JSON.stringify(reconciled2)}`);
  report.check(phase, after2?.status === 'failed' && after2?.updatedAt === settledAt, 'the row is unchanged by the second tick', `status ${after2?.status}, updatedAt ${after2?.updatedAt}`);
  const count2 = ctx.workerResults.filter((row) => row.id === id).length;
  report.check(phase, count2 === count1, 'onWorkerResult did not fire a second time', `calls ${count1} -> ${count2}`);
  report.check(phase, ctx.architect.calls === callsBefore, 'orphan reconciliation woke no lead turn', `call delta ${ctx.architect.calls - callsBefore}`);
  report.evidence(phase, `tick1 reconciled=${JSON.stringify(reconciled1)}; tick2 reconciled=${JSON.stringify(reconciled2)}; status failed; updatedAt stable=${after2?.updatedAt === settledAt}`);
  return {};
}

/* --------------------------------------------------------------------- main */

async function cleanup(ctx) {
  const { report, options } = ctx;
  try { ctx.pump?.dispose?.(); } catch { /* ignore */ }
  try { ctx.workers?.dispose?.(); } catch { /* ignore */ }
  await sleep(500);
  const leftovers = ctx.spawnLog
    .map((entry) => entry.pid)
    .filter((pid) => Number.isFinite(pid) && processAlive(pid));
  if (leftovers.length > 0) {
    report.log(`cleanup: force-stopping ${leftovers.length} leftover process(es): ${leftovers.join(', ')}`);
    for (const pid of leftovers) forceKillTree(pid);
    await sleep(500);
  }
  if (options.keep) {
    report.log(`kept private state under os.tmpdir(): ${path.basename(ctx.dir)}`);
    return;
  }
  try {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
    report.log('cleanup: private temp state removed');
  } catch (error) {
    report.log(`cleanup: could not remove the temp directory: ${error?.message ?? error}`);
  }
}

function finalize(ctx) {
  const { report } = ctx;
  report.log('');
  report.log('== result ==');
  for (const phase of report.phases) {
    const label = phase.kind === 'real' ? 'real CLI'
      : phase.kind === 'fixture' ? 'fixture row (no CLI)'
        : phase.kind === 'diagnostic' ? 'diagnostic (real, brief)'
          : 'state only';
    report.log(`${phase.key.padEnd(12)} ${phase.status.padEnd(11)} ${label.padEnd(24)} ${phase.durationMs} ms`);
  }
  const findings = report.phases.flatMap((phase) => phase.findings.map((text) => ({ phase: phase.key, text })));
  report.log('');
  if (findings.length > 0) {
    report.log('== findings ==');
    for (const finding of findings) report.log(`- [${finding.phase}] ${finding.text}`);
  } else {
    report.log('== findings ==');
    report.log('- none in the exercised paths');
  }
  report.log(`findings recorded: ${findings.length} (a finding is reported behavior; only a failed check fails a phase)`);
  const requiredKeys = ['lifecycle', 'followup', 'cancel', 'orphan'];
  const required = requiredKeys.map((key) => report.phases.find((phase) => phase.key === key) ?? { key, status: 'MISSING', checks: [], findings: [] });
  const failed = required.filter((phase) => !['PASS', 'FINDING'].includes(phase.status));
  report.log('');
  report.log(`required phases: ${required.length}; passed: ${required.length - failed.length}; failed/unverified: ${failed.length}`);
  report.log(`worker result callbacks: ${ctx.workerResults.length}; real CLI spawns observed: ${ctx.spawnLog.length}; architect stand-in calls: ${ctx.architect.calls}`);
  if (failed.length > 0) report.log(`failed/unverified: ${failed.map((phase) => `${phase.key}=${phase.status}`).join(', ')}`);
  const ok = failed.length === 0;
  report.log(ok ? 'OVERALL PASS' : 'OVERALL FAIL');
  return ok ? 0 : 1;
}

async function run(ctx) {
  const [storeModule, detectModule, runnerModule, workersModule, teamStateModule, pumpModule] = await Promise.all([
    load('store.js'),
    load('detect.js'),
    load('runner.js'),
    load('workers.js'),
    load('team-state.js'),
    load('team-pump.js'),
  ]);
  const { createStore, defaultStateFile } = storeModule;
  const { createDetector, resolveCommandPath } = detectModule;
  const { createRunner } = runnerModule;
  const { createWorkers, ORPHAN_RUN_ERROR } = workersModule;
  const { createTeamState, PAUSE_REASON, STOP_REASON, workerScopeOf } = teamStateModule;
  const { createTeamPump } = pumpModule;
  ctx.defaultStateFile = defaultStateFile();
  ctx.PAUSE_REASON = PAUSE_REASON;
  ctx.STOP_REASON = STOP_REASON;
  ctx.ORPHAN_RUN_ERROR = ORPHAN_RUN_ERROR;

  // The runner is the real process runner. `spawnImpl` only wraps the real
  // node:child_process.spawn to record PIDs; `resolveCommand` is the real shim
  // resolver. No process is faked.
  ctx.runner = createRunner({
    resolveCommand: resolveCommandPath,
    spawnImpl(command, args, spawnOptions) {
      const child = nodeSpawn(command, args, spawnOptions);
      ctx.spawnLog.push({ pid: child.pid, command: path.basename(command), at: Date.now() });
      return child;
    },
  });

  const store = createStore({ file: ctx.stateFile });
  const detector = createDetector({});
  await detector.snapshot();
  const detection = detector.get(ctx.options.agent);
  ctx.report.log(`CLI ${ctx.options.agent}: ${detection?.installed ? `installed v${detection.version}` : 'NOT INSTALLED'}${ctx.options.model ? ` | model ${ctx.options.model}` : ' | model from hub defaults'}`);
  ctx.report.log(`timeout: ${ctx.options.timeoutSeconds}s per real turn`);
  if (!detection?.installed) {
    throw new Error(`${ctx.options.agent} is not installed where the detector can find it`);
  }

  const teamState = createTeamState({ store });
  const workerResults = [];
  let architect = null;
  const workers = createWorkers({
    store,
    detector,
    runner: ctx.runner,
    now: () => Date.now(),
    onWorkerResult: (worker, meta) => {
      workerResults.push({ id: worker?.id ?? null, status: worker?.status ?? null, reason: meta?.reason ?? null, at: Date.now() });
      if (!worker) return;
      const scope = workerScopeOf(worker);
      if (scope === null) return;
      try { teamState.markWorkerResult(scope); } catch { /* advisory, like index.js */ }
    },
  });
  architect = {
    calls: 0,
    start: async () => {
      architect.calls += 1;
      return { ok: true };
    },
    isRunning: () => false,
  };
  const pump = createTeamPump({
    architect,
    teamState,
    store,
    // The same seams src/index.js passes: the manager's orphan sweep and the
    // durable-queue drain, not a duplicate implementation.
    reconcileOrphans: (options) => workers.reconcileOrphans(options),
    pumpQueued: (options) => workers.pumpQueued(options),
    intervalMs: 600_000,
    cooldownMs: 0,
  });
  Object.assign(ctx, { store, detector, teamState, workers, pump, architect, workerResults });

  const lifecycle = await runPhase(ctx, 'lifecycle', 'Lifecycle: pause, stop, resume', 'real', true, (phase) => phaseLifecycle(ctx, phase));
  await runPhase(ctx, 'followup', 'Follow-up on a completed worker', 'real', true, (phase) => phaseFollowup(ctx, phase, lifecycle));
  await runPhase(ctx, 'cancel', 'Cancel a long real worker', 'real', true, (phase) => phaseCancel(ctx, phase));
  await runPhase(ctx, 'pause-gate', 'Diagnostic: paused snapshot vs. pump queue', 'diagnostic', false, (phase) => phasePauseGate(ctx, phase));
  await runPhase(ctx, 'orphan', 'Orphan reconciliation (stale row fixture)', 'fixture', true, (phase) => phaseOrphan(ctx, phase));
}

async function main() {
  let options;
  try {
    options = parse(process.argv.slice(2));
  } catch (error) {
    console.error(`team-control: ${error?.message ?? error}`);
    console.error(usage());
    return 2;
  }
  if (options.help) {
    console.log(usage());
    return 0;
  }

  const runId = randomUUID().slice(0, 8);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ah-team-control-${runId}-`));
  const report = createReport({ dir, repo });
  const ctx = {
    dir,
    repo,
    runId,
    options,
    report,
    stateFile: path.join(dir, 'state.json'),
    spawnLog: [],
    workerResults: [],
    architect: { calls: 0, start: async () => ({ ok: true }), isRunning: () => false },
  };

  report.log('== DSH Agent Hub team lifecycle/control e2e ==');
  report.log(`run ${runId} | agent ${options.agent} | timeout ${options.timeoutSeconds}s | keep ${options.keep}`);
  report.log(`state: ${ctx.stateFile} (private temp; the real ~/.dsh state is not opened)`);
  report.log(`repo: ${repo}`);

  let code = 1;
  let fatal = null;
  try {
    await run(ctx);
  } catch (error) {
    report.log('');
    report.log(`FATAL ${error?.stack ?? error}`);
    ctx.fatal = error;
    fatal = error;
  } finally {
    try { await cleanup(ctx); } catch (error) { report.log(`cleanup failed: ${error?.message ?? error}`); }
  }
  code = fatal ? 1 : finalize(ctx);

  if (code !== 0) {
    report.log('');
    report.log('--- last 20 sanitized lines ---');
    // Print the tail on stdout: on Windows a piped stderr block is rendered as
    // a PowerShell error record, which hides it from a tail of the output.
    for (const line of report.buffer.slice(-20)) console.log(line);
  }
  return code;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((error) => {
    console.error(`team-control failed: ${error?.stack ?? error}`);
    process.exitCode = 1;
  });
