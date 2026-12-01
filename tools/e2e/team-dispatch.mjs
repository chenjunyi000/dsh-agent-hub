#!/usr/bin/env node
/**
 * A real two-worker team dispatch, outside DSH.
 *
 * Runs the plugin's own worker path on a private copy of the hub state and a
 * throw-away git checkout, and lets two REAL CLI harnesses (claude, codex, pi,
 * opencode, zcode — whichever are installed and signed in) do the work:
 *
 *   node tools/e2e/team-dispatch.mjs [--harnesses <a>,<b>] [--timeout <seconds>] [--keep]
 *
 * What it does, in order:
 *   1. makes a temp directory, a real `git init` checkout there (one initial
 *      commit), an empty private `secrets.json`, and a private `state.json`;
 *   2. wires `createStore` / `createDetector` / `createRunner` / `createWorkers`
 *      with the real harness drivers, the way `src/index.js` composes the worker
 *      path (the desktop-only host services are not needed and are not wired),
 *      with `onWorkerResult` advancing the team snapshot's dispatch watermark;
 *   3. queues two workers with non-overlapping file scopes (`notes/a.txt` and
 *      `notes/b.txt`), starts them through the real queued start path, and
 *      writes the team snapshot through `createTeamState`:
 *      `running -> waiting -> completed`;
 *   4. checks that both workers were queued/running and settled, that both
 *      files exist and are byte-for-byte `PONG-A` / `PONG-B`, that each result
 *      text contains its marker, that `onWorkerResult` ran for both and the
 *      dispatch watermark advanced, and that the team snapshot was persisted;
 *   5. prints a plain-text summary that can be pasted into a report, with the
 *      real wall time, statuses, byte checks, spawned PIDs and any unverified or
 *      failed step. Keys/tokens and the user's home directory are redacted.
 *
 * Nothing here reads or writes the real hub state (`~/.dsh/agent-hub/state.json`)
 * and no real profile path is printed. The CLIs themselves still use their own
 * installed login and may write their own history/config, exactly as a real
 * worker run does. A run costs whatever those CLIs' model calls cost.
 *
 * Exit code: 0 when every required assertion passed, 1 otherwise.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const load = (file) => import(pathToFileURL(path.join(repoRoot, 'src', file)).href);

const CONTENT_A = 'PONG-A';
const CONTENT_B = 'PONG-B';
const EXPECTED_A = Buffer.from(CONTENT_A, 'utf8');
const EXPECTED_B = Buffer.from(CONTENT_B, 'utf8');
const DEFAULT_TIMEOUT_SECONDS = 240;
const SETTLED = new Set(['idle', 'failed', 'cancelled', 'interrupted']);
const CANDIDATE_IDS = ['claude', 'codex', 'pi', 'opencode', 'zcode'];
const DEFAULT_PAIRS = [
  ['claude', 'codex'],
  ['claude', 'pi'],
  ['codex', 'pi'],
  ['pi', 'opencode'],
  ['claude', 'opencode'],
  ['codex', 'opencode'],
  ['claude', 'zcode'],
  ['codex', 'zcode'],
];

/* ------------------------------------------------------------------ options */

function usage() {
  return [
    'usage: node tools/e2e/team-dispatch.mjs [--harnesses claude,codex] [--timeout 240] [--keep]',
    '',
    '  --harnesses <a>,<b>  two distinct catalog ids to use as worker A and worker B',
    '                       (default: the first installed pair from claude+codex, claude+pi, …)',
    '  --timeout <seconds>  overall wall-clock budget (default 240, minimum 15)',
    '  --keep               keep every temp directory, including successful runs',
    '  --help               show this text',
  ].join('\n');
}

function parse(argv) {
  const options = { timeout: DEFAULT_TIMEOUT_SECONDS, keep: false, harnesses: null, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--timeout') {
      const value = argv[++index];
      if (!value || value.startsWith('--')) throw new Error('--timeout requires a number of seconds');
      options.timeout = Number(value);
    } else if (arg === '--keep') {
      options.keep = true;
    } else if (arg === '--harnesses') {
      const value = argv[++index];
      if (!value || value.startsWith('--')) throw new Error('--harnesses requires "a,b"');
      const parts = value.split(',').map((part) => part.trim()).filter(Boolean);
      if (parts.length !== 2) throw new Error('--harnesses takes exactly two catalog ids: "a,b"');
      if (parts[0] === parts[1]) throw new Error('--harnesses takes two different harnesses');
      options.harnesses = parts;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else {
      throw new Error(`unexpected argument ${arg}`);
    }
  }
  if (!Number.isFinite(options.timeout) || options.timeout < 15) {
    throw new Error('--timeout must be at least 15 seconds');
  }
  return options;
}

/* --------------------------------------------------------------- text tools */

const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const HOME_PATHS = [...new Set([os.homedir(), os.homedir().replaceAll('\\', '/')])]
  .filter((value) => typeof value === 'string' && value.length > 0)
  .sort((left, right) => right.length - left.length);

// Deliberately narrow: a real key/token shape, not every use of the word.
const SECRET_RULES = [
  [/\bsk-[A-Za-z0-9_-]{6,}/g, 'sk-***'],
  [/\b(?:gh[pousr]_[A-Za-z0-9_]{6,}|github_pat_[A-Za-z0-9_]{6,})/g, '[redacted-token]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[redacted-jwt]'],
  [/\bAIza[0-9A-Za-z_-]{20,}/g, '[redacted-key]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{8,}/g, '[redacted-token]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer ***'],
  [/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|secret)\s*[:=]\s*(["']?)[^\s"',;]{4,}\2/gi, '$1=***'],
];

function redact(value) {
  let text = typeof value === 'string' ? value : String(value ?? '');
  text = text.replace(ANSI, '');
  for (const home of HOME_PATHS) text = text.split(home).join('~');
  for (const [pattern, replacement] of SECRET_RULES) text = text.replace(pattern, replacement);
  return text;
}

function errorText(error) {
  if (!error) return 'unknown error';
  return redact(error.stack ?? error.message ?? String(error));
}

function messageOf(error) {
  if (!error) return 'unknown error';
  if (typeof error === 'string') return error;
  return error.message ?? String(error);
}

function tailLines(value, count = 20) {
  const lines = String(value ?? '').replace(/\r\n/g, '\n').split('\n');
  return lines.slice(-count).join('\n').trimEnd();
}

function clipTail(value, count = 20, width = 300) {
  return tailLines(value, count).split('\n').map((line) => (
    line.length > width ? `${line.slice(0, width)}…` : line
  )).join('\n');
}

function short(value, max = 240) {
  const text = redact(String(value ?? '')).replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return 'n/a';
  return ms < 10_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 1000)}s`;
}

function dedupe(values) {
  const out = [];
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0 && out[out.length - 1] !== value) out.push(value);
  }
  return out;
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function indent(text, prefix = '  ') {
  return String(text ?? '').replace(/\r\n/g, '\n').split('\n').map((line) => `${prefix}${line}`).join('\n');
}

function inside(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/* ------------------------------------------------------------------- git */

function runGit(cwd, args) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (result.error) throw new Error(`git ${args[0]} failed: ${result.error.message}`);
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim().split('\n').slice(-3).join(' | ');
    throw new Error(`git ${args[0]} exited with ${result.status}${detail ? `: ${detail}` : ''}`);
  }
  return result.stdout.trim();
}

function initCheckout(repo) {
  fs.mkdirSync(repo, { recursive: true });
  runGit(repo, ['init', '--quiet']);
  runGit(repo, ['config', 'user.name', 'DSH E2E']);
  runGit(repo, ['config', 'user.email', 'dsh-e2e@example.invalid']);
  fs.writeFileSync(path.join(repo, 'README.md'), '# isolated worker checkout\n\nCreated by tools/e2e/team-dispatch.mjs.\n', 'utf8');
  runGit(repo, ['add', 'README.md']);
  runGit(repo, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '--no-verify', '-m', 'initial checkout']);
  const head = runGit(repo, ['rev-parse', '--short', 'HEAD']);
  const branch = runGit(repo, ['branch', '--show-current']) || '(detached)';
  const commits = runGit(repo, ['rev-list', '--count', 'HEAD']);
  return { head, branch, commits: Number(commits) || 1 };
}

function changedFiles(repo) {
  const text = runGit(repo, ['status', '--porcelain', '-uall']);
  return text.split('\n').filter(Boolean).map((line) => {
    const raw = line.slice(3);
    const arrow = raw.indexOf(' -> ');
    return arrow >= 0 ? raw.slice(arrow + 4) : raw;
  });
}

/* -------------------------------------------------------------- processes */

function createSpawnRecorder() {
  const records = [];
  const spawnImpl = (command, args, options) => {
    const child = spawn(command, args, options);
    records.push({
      command: typeof command === 'string' ? command : String(command),
      args: Array.isArray(args) ? args.map((value) => String(value)) : [],
      pid: child.pid ?? null,
      at: Date.now(),
    });
    return child;
  };
  return { records, spawnImpl };
}

function classifySpawn(record) {
  const text = Array.isArray(record?.args) ? record.args.join(' ') : '';
  if (/app-server/i.test(text)) return 'codex app-server';
  if (/stream-json/i.test(text) || /--include-partial-messages/i.test(text)) return 'claude headless';
  if (/\bexec\b/.test(text) && /--json/.test(text)) return 'codex exec';
  if (/--mode\s+rpc/i.test(text)) return 'pi rpc';
  if (/--mode\s+json/i.test(text) || /--session-id\b/.test(text)) return 'pi headless';
  if (/--format\s+json/i.test(text)) return 'opencode acp';
  if (/--surface\s+terminal/i.test(text)) return 'zcode app-server';
  return 'cli';
}

/** A process-tree kill is harness cleanup, not a worker CLI. */
function isCleanupSpawn(record) {
  const executable = path.basename(String(record?.command ?? '')).toLowerCase();
  return executable === 'taskkill.exe' || executable === 'taskkill' || executable === 'kill';
}

function describeSpawn(record, index) {
  const executable = record.command ? path.basename(record.command) : '?';
  return `#${index + 1} ${classifySpawn(record)} pid=${record.pid ?? '?'} exe=${executable}`;
}

/* --------------------------------------------------------------- modules */

async function loadModules() {
  const [store, detect, runner, secrets, workers, teamState, teamModel, harnessDrivers, runnerDrivers, fileScopes, catalog, adapters] = await Promise.all([
    load('store.js'),
    load('detect.js'),
    load('runner.js'),
    load('secrets.js'),
    load('workers.js'),
    load('team-state.js'),
    load('orchestrator/model.js'),
    load('harness-drivers.js'),
    load('runner-drivers.js'),
    load('file-scopes.js'),
    load('catalog.js'),
    load('adapters.js'),
  ]);
  return {
    createStore: store.createStore,
    createDetector: detect.createDetector,
    resolveCommandPath: detect.resolveCommandPath,
    createRunner: runner.createRunner,
    createSecrets: secrets.createSecrets,
    createWorkers: workers.createWorkers,
    createTeamState: teamState.createTeamState,
    workerScopeOf: teamState.workerScopeOf,
    mapWorkerForFinish: teamState.mapWorkerForFinish,
    TEAM_STATUS: teamModel.TEAM_STATUS,
    createHarnessDrivers: harnessDrivers.createHarnessDrivers,
    withDrivers: runnerDrivers.withDrivers,
    scopesOverlap: fileScopes.scopesOverlap,
    getAgent: catalog.getAgent,
    stripAnsi: adapters.stripAnsi,
  };
}

/* --------------------------------------------------------------- prompts */

function workerPrompt(label, file, content) {
  return [
    `You are worker ${label} in an isolated git checkout.`,
    `Create the file ${file} (create the notes directory if needed) whose content is exactly ${content}:`,
    '6 ASCII bytes, hex 50 4F 4E 47 2D 41 for PONG-A and 50 4F 4E 47 2D 42 for PONG-B.',
    'Do not append a newline, quotes, a code fence, or any other text. If your editor would add a trailing newline,',
    'use a byte-exact write (for example printf) to remove it.',
    'Use your file-writing tool. Do not modify any other file.',
    `Then reply with exactly ${content} and nothing else.`,
  ].join(' ');
}

/* ---------------------------------------------------------------- summary */

function harnessLabel(detector, id) {
  const detection = detector?.get?.(id);
  return `${id}${detection?.version ? `@${detection.version}` : ''}`;
}

function workerBlock(result, spec) {
  const row = spec?.row ?? null;
  const mapped = result.modules && row ? result.modules.mapWorkerForFinish(row).status : 'n/a';
  const file = spec?.fileResult ?? { exists: false };
  const status = spec?.history?.length ? spec.history.join(' -> ') : (row?.status ?? 'not created');
  const output = spec?.output ?? '';
  const marker = spec?.content ?? '';
  const markerPresent = output.toUpperCase().includes(marker.toUpperCase());
  const markerExact = output.includes(marker);
  const lines = [
    `worker ${spec.label}: agent=${spec.agentLabel ?? spec.agent} model=default id=${spec.id ?? '(not created)'}`,
    `  status: ${status} (hub) | team-model=${mapped} | turns=${row?.turns ?? 'n/a'} | resultRevision=${row?.resultRevision ?? 'n/a'}`,
    `  result marker: ${marker} ${markerPresent ? 'present' : 'MISSING'}${markerPresent && !markerExact ? ' (case differs)' : ''} in lastOutput | tail=${JSON.stringify(short(output, 160))}`,
    `  file: ${spec.file} exists=${file.exists ? 'yes' : 'NO'} bytes=${file.bytes ?? 'n/a'} exact=${file.exact ? 'yes' : 'NO'}${file.sha256 ? ` sha256=${file.sha256}` : ''}`,
  ];
  if (row?.error) lines.push(`  worker error: ${short(row.error, 300)}`);
  return lines;
}

function renderSummary(result, options, attempts) {
  const lines = [];
  const push = (text = '') => lines.push(text);
  const required = Array.isArray(result.checks) ? result.checks : [];
  const failed = required.filter((check) => !check.ok);
  const specs = Array.isArray(result.specs) ? result.specs : [];
  const processes = Array.isArray(result.processes) ? result.processes : [];

  push('=== DSH Agent Hub real team dispatch E2E ===');
  push(`result: ${result.pass ? 'PASS' : 'FAIL'}`);
  push(`harnesses: A=${result.harnessLabels?.[0] ?? 'n/a'}  B=${result.harnessLabels?.[1] ?? 'n/a'}`);
  push(`started: ${new Date(result.overallStartedAt ?? result.startedAt).toISOString()}`);
  push(`duration: ${formatDuration(result.overallDurationMs ?? result.durationMs)} total${attempts.length > 1 ? ` (last attempt ${formatDuration(result.durationMs)})` : ''} (budget ${options.timeout}s)`);
  push(`attempts: ${attempts.length}${attempts.length > 1 ? ` (pairs: ${attempts.map((row) => row.pair.join('+')).join(', ')})` : ''}`);
  if (attempts.length > 1) {
    push('attempt details:');
    for (const attempt of attempts) {
      const failedChecks = (attempt.checks ?? []).filter((check) => !check.ok);
      const states = (attempt.specs ?? []).map((spec) => {
        const status = spec.row?.status ?? 'missing';
        const file = spec.fileResult?.exists ? (spec.fileResult.exact ? 'exact' : 'mismatch') : 'missing';
        return `${spec.label}:${status}/${file}`;
      }).join(', ');
      const firstFailure = failedChecks[0]?.name ?? attempt.fatal ?? 'n/a';
      push(`  ${attempt.index + 1}. ${attempt.pair.join(' + ')}: ${attempt.pass ? 'PASS' : 'FAIL'} in ${formatDuration(attempt.durationMs)}`
        + ` — ${states}; first failed check: ${firstFailure}; ${attempt.processes?.length ?? 0} process(es)`);
    }
  }
  push('');
  push('isolation:');
  push(`  checkout: ${redact(result.repo)} (git ${result.git?.branch ?? '?'} ${result.git?.head ?? '?'}, ${result.git?.commits ?? '?'} initial commit)`);
  push(`  state: ${redact(result.stateFile)} (private, inside the temp dir)`);
  push(`  secrets: ${redact(result.secretsFile)} (empty private file)`);
  push('  real hub state: not used as the state file; no credential was read or printed');
  push('');
  push('processes:');
  if (processes.length === 0) {
    push('  none — no real CLI process was spawned');
  } else {
    for (let index = 0; index < processes.length; index += 1) push(`  ${describeSpawn(processes[index], index)}`);
  }
  push('');
  for (const spec of specs) {
    if (!spec) continue;
    for (const line of workerBlock(result, spec)) push(line);
    push('');
  }
  push('watermark / settlement:');
  push(`  onWorkerResult: ${result.resultEvents?.length ?? 0} event(s)${result.resultEvents?.length ? ` (${result.resultEvents.map((event) => `${event.id}:${event.reason ?? '?'}`).join(', ')})` : ''}`);
  push(`  dispatchRevision: ${result.watermark?.baseline ?? 'n/a'} -> ${result.watermark?.beforeFinish ?? 'n/a'} (delta ${result.watermark?.delta ?? 'n/a'}); lastResultAt=${result.watermark?.lastResultAt ?? 'n/a'}`);
  push('');
  push('team snapshot:');
  push(`  scope: ${result.team?.scope ?? 'n/a'}`);
  push(`  status: ${(result.team?.history ?? []).join(' -> ') || 'n/a'}`);
  push(`  finish: ok=${result.team?.finishOk ?? false}${result.team?.finishErrors?.length ? ` errors=${JSON.stringify(result.team.finishErrors)}` : ''}`);
  push(`  summary: ${JSON.stringify(result.team?.summary ?? '')}`);
  push('');
  push('files:');
  for (const spec of specs) {
    if (!spec) continue;
    const file = spec.fileResult ?? {};
    push(`  ${spec.file}: exists=${file.exists ? 'yes' : 'no'} bytes=${file.bytes ?? 'n/a'} exact=${file.exact ? 'yes' : 'no'}${file.ascii !== undefined ? ` ascii=${JSON.stringify(short(file.ascii, 80))}` : ''}`);
  }
  const changed = result.git?.changed ?? [];
  push(`  git status: ${changed.length ? changed.map((file) => redact(file)).join(', ') : 'clean'}`);
  if (result.git?.unexpected?.length) push(`  outside declared scopes: ${result.git.unexpected.map((file) => redact(file)).join(', ')}`);
  push('');
  push('checks:');
  push(`  ${required.filter((check) => check.ok).length}/${required.length} required assertions passed`);
  for (const check of failed) push(`  FAIL ${check.name}${check.detail ? ` — ${check.detail}` : ''}`);
  push('');
  push('errors:');
  const errors = [];
  if (result.fatal) errors.push(`setup: ${redact(result.fatal)}`);
  for (const spec of specs) if (spec?.row?.error) errors.push(`worker ${spec.label}: ${redact(spec.row.error)}`);
  if (result.team?.finishErrors?.length) errors.push(`finish: ${redact(result.team.finishErrors.join('; '))}`);
  if (errors.length === 0) push('  none');
  else for (const error of errors) push(`  ${error}`);
  push('');
  push('unimplemented / failed steps:');
  if (!result.fatal && failed.length === 0) push('  none — every required step ran and passed');
  else {
    if (result.fatal) push(`  setup failed: ${short(result.fatal, 500)}`);
    for (const check of failed) push(`  ${check.name}${check.detail ? `: ${short(check.detail, 500)}` : ''}`);
  }
  push('');
  push('observed issues / notes:');
  if (!result.observations?.length) push('  none');
  else for (const observation of result.observations) push(`  - ${short(observation, 500)}`);
  if (!result.pass && result.diagnostics?.length) {
    push('');
    push('diagnostics (sanitized):');
    for (const diagnostic of result.diagnostics) push(indent(redact(diagnostic), '  '));
  }
  push('');
  push(`temp directory: ${redact(result.dir)} (${result.tempKept ? 'kept' : 'removed after this summary'})`);
  return lines.join('\n');
}

/* --------------------------------------------------------------- attempt */

function isSettledStatus(status) {
  return SETTLED.has(status);
}

function captureWorker(spec, store) {
  if (!spec?.id) return;
  let row = null;
  try { row = store.getWorker(spec.id); } catch { row = null; }
  if (!row) return;
  spec.row = row;
  if (row.liveOutput) spec.liveTail = tailLines(redact(row.liveOutput), 20);
  if (row.status !== spec.lastStatus) {
    spec.lastStatus = row.status;
    spec.history.push(row.status);
    if (row.status === 'running') spec.runningAt = spec.runningAt ?? Date.now();
    if (isSettledStatus(row.status)) spec.settledAt = spec.settledAt ?? Date.now();
  }
}

async function waitForSettled(specs, store, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const spec of specs) captureWorker(spec, store);
    if (specs.every((spec) => !spec.id || isSettledStatus(spec.row?.status))) return true;
    await sleep(150);
  }
  return false;
}

function pushCheck(checks, name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail: redact(detail) });
  return Boolean(ok);
}

async function runAttempt({ pair, budgetMs, index, detector, options, modules }) {
  const startedAt = Date.now();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-team-e2e-${index + 1}-`));
  const repo = path.join(dir, 'repo');
  const stateFile = path.join(dir, 'state.json');
  const secretsFile = path.join(dir, 'secrets.json');
  const checks = [];
  const observations = [];
  const diagnostics = [];
  const specs = [
    { label: 'A', agent: pair[0], file: 'notes/a.txt', content: CONTENT_A, expected: EXPECTED_A },
    { label: 'B', agent: pair[1], file: 'notes/b.txt', content: CONTENT_B, expected: EXPECTED_B },
  ];
  const result = {
    index,
    pair,
    dir,
    repo,
    stateFile,
    secretsFile,
    startedAt,
    durationMs: 0,
    checks,
    observations,
    diagnostics,
    specs,
    processes: [],
    resultEvents: [],
    harnessLabels: pair.map((id) => harnessLabel(detector, id)),
    modules,
    team: { scope: null, history: [], finishOk: false, finishErrors: [] },
    watermark: {},
    git: {},
    pass: false,
    fatal: null,
    timedOut: false,
    tempKept: false,
  };

  let store = null;
  let workers = null;
  let runner = null;

  try {
    if (!inside(dir, stateFile) || !inside(dir, secretsFile) || !inside(dir, repo)) {
      throw new Error('private state/checkout escaped the temp directory');
    }
    const realState = path.join(os.homedir(), '.dsh', 'agent-hub', 'state.json');
    if (path.resolve(stateFile) === path.resolve(realState)) {
      throw new Error('refusing to run against the real hub state file');
    }
    fs.writeFileSync(secretsFile, '{}\n', { mode: 0o600 });
    const gitInfo = initCheckout(repo);
    result.git = { ...gitInfo, changed: [], unexpected: [] };
    pushCheck(checks, 'isolated git checkout created', gitInfo.commits === 1, `${gitInfo.branch} ${gitInfo.head}`);
    pushCheck(checks, 'private state and secrets files are inside the temp dir', true, '');
    pushCheck(checks, 'non-overlapping worker file scopes', !modules.scopesOverlap([specs[0].file], [specs[1].file]), `${specs[0].file} vs ${specs[1].file}`);

    store = modules.createStore({ file: stateFile });
    const teamState = modules.createTeamState({ store });
    const secrets = modules.createSecrets({ file: secretsFile });
    const recorder = createSpawnRecorder();
    result.processes = recorder.records;
    const harnessDrivers = modules.createHarnessDrivers({ store, secrets });
    // Every driver accepts `spawnImpl`; wrapping the table also captures the
    // processes the protocol drivers start themselves (Codex app-server, Pi RPC,
    // ACP, ZCode), not only the argv forms the plain runner starts.
    const instrumentedDrivers = Object.fromEntries(Object.entries(harnessDrivers.drivers).map(([id, start]) => [
      id,
      (driverOptions = {}) => start({ ...driverOptions, spawnImpl: recorder.spawnImpl }),
    ]));
    runner = modules.withDrivers(modules.createRunner({
      spawnImpl: recorder.spawnImpl,
      resolveCommand: modules.resolveCommandPath,
    }), {
      drivers: instrumentedDrivers,
      trustedPiRpc: ['pi', 'omp'],
    });

    const leadSessionId = `e2e-lead-${randomUUID().slice(0, 8)}`;
    const scope = `lead:${leadSessionId}`;
    const objective = 'Two real CLI workers write PONG-A and PONG-B into non-overlapping files.';
    result.team.scope = scope;

    const startedTeam = teamState.startObjective(scope, { sessionId: leadSessionId, objective });
    result.team.history.push(startedTeam?.status ?? 'missing');
    pushCheck(checks, 'team snapshot starts running', startedTeam?.status === modules.TEAM_STATUS.running, `status=${startedTeam?.status}`);

    const dispatched = teamState.markDispatch(scope, { sessionId: leadSessionId });
    const baseline = Number(dispatched?.dispatchRevision) || 0;
    result.watermark.baseline = baseline;
    pushCheck(checks, 'dispatch watermark recorded for the dispatch', baseline >= 1, `dispatchRevision=${baseline}`);

    workers = modules.createWorkers({
      store,
      detector,
      runner,
      secrets,
      onWorkerResult: (worker, { reason }) => {
        const workerScope = modules.workerScopeOf(worker);
        let marked = null;
        try {
          marked = workerScope ? teamState.markWorkerResult(workerScope) : null;
        } catch {
          marked = null;
        }
        result.resultEvents.push({
          id: worker?.id ?? null,
          reason: reason ?? null,
          status: worker?.status ?? null,
          watermark: marked?.dispatchRevision ?? null,
          at: Date.now(),
        });
      },
    });

    const timeoutSeconds = Math.max(30, Math.ceil(budgetMs / 1000));
    for (const spec of specs) {
      spec.agentLabel = harnessLabel(detector, spec.agent);
      try {
        const row = workers.createQueued({
          key: `e2e-${spec.label.toLowerCase()}-${randomUUID().slice(0, 8)}`,
          agent: spec.agent,
          model: 'default',
          prompt: workerPrompt(spec.label, spec.file, spec.content),
          cwd: repo,
          name: `e2e worker ${spec.label} (${spec.agent})`,
          files: [spec.file],
          approval: 'full',
          leadSessionId,
          profileId: null,
          timeoutSeconds,
        });
        spec.id = row.id;
        spec.row = row;
        spec.history = [row.status];
        spec.lastStatus = row.status;
        spec.createdAt = Date.now();
        pushCheck(checks, `worker ${spec.label} reached the queue`, row.status === 'queued', `id=${row.id} status=${row.status}`);
      } catch (error) {
        spec.createError = messageOf(error);
        spec.history = [];
        diagnostics.push(`worker ${spec.label} could not be created: ${errorText(error)}`);
        pushCheck(checks, `worker ${spec.label} reached the queue`, false, spec.createError);
      }
    }

    let pumpReport = null;
    if (specs.some((spec) => spec.id)) {
      try {
        pumpReport = workers.pumpQueued({ scope });
        result.pumpReport = pumpReport;
        pushCheck(checks, 'the real queued start path launched the workers', (pumpReport?.started?.length ?? 0) > 0,
          `started=${pumpReport?.started?.length ?? 0} queued=${pumpReport?.queued?.length ?? 0}`);
      } catch (error) {
        diagnostics.push(`pumpQueued failed: ${errorText(error)}`);
        pushCheck(checks, 'the real queued start path launched the workers', false, messageOf(error));
      }
    }

    // A lead turn ends after dispatch while its workers are unsettled: this is
    // the real store-backed transition that the resident pump reads.
    const waiting = teamState.markTurnEnd(scope);
    result.team.history.push(waiting?.status ?? 'missing');
    pushCheck(checks, 'team snapshot running -> waiting while workers are unsettled', waiting?.status === modules.TEAM_STATUS.waiting, `status=${waiting?.status}`);

    const pollStarted = Date.now();
    while (Date.now() < startedAt + budgetMs) {
      for (const spec of specs) captureWorker(spec, store);
      if (specs.every((spec) => !spec.id || isSettledStatus(spec.row?.status))) break;
      const stuckQueued = Date.now() - pollStarted > 8_000
        && specs.some((spec) => spec.id && spec.row?.status === 'queued');
      if (stuckQueued) {
        diagnostics.push('a worker stayed queued for more than 8s; stopping the wait');
        break;
      }
      await sleep(250);
    }

    const unsettled = specs.filter((spec) => spec.id && !isSettledStatus(store.getWorker(spec.id)?.status));
    if (unsettled.length > 0) {
      result.timedOut = true;
      diagnostics.push(`deadline reached with unsettled workers: ${unsettled.map((spec) => `${spec.label}:${spec.row?.status ?? 'missing'}`).join(', ')}`);
      for (const spec of unsettled) {
        try { workers.cancel(spec.id, 'e2e wall-clock deadline reached'); } catch (error) {
          diagnostics.push(`cancel ${spec.label} failed: ${messageOf(error)}`);
        }
      }
      await waitForSettled(specs, store, 8_000);
    }

    for (const spec of specs) captureWorker(spec, store);
    for (const spec of specs) {
      const row = spec.row;
      if (!row) {
        pushCheck(checks, `worker ${spec.label} settled`, false, 'no stored row');
        continue;
      }
      spec.history = dedupe([...(spec.history ?? []), row.status]);
      spec.output = typeof row.lastOutput === 'string' ? row.lastOutput : '';
      const markerPresent = spec.output.toUpperCase().includes(spec.content.toUpperCase());
      const markerExact = spec.output.includes(spec.content);
      const mapped = modules.mapWorkerForFinish(row).status;
      pushCheck(checks, `worker ${spec.label} was observed queued and running`, spec.history.includes('queued') && spec.history.includes('running'), spec.history.join(' -> '));
      pushCheck(checks, `worker ${spec.label} settled (hub status idle)`, row.status === 'idle', `status=${row.status}`);
      pushCheck(checks, `worker ${spec.label} maps to team-model completed`, mapped === modules.TEAM_STATUS.completed || mapped === 'completed', `mapped=${mapped}`);
      pushCheck(checks, `worker ${spec.label} result marker ${spec.content} present`, markerPresent, `lastOutput=${short(spec.output, 160)}`);
      pushCheck(checks, `worker ${spec.label} advanced its result revision`, Number(row.resultRevision) >= 1, `resultRevision=${row.resultRevision}`);
      if (row.error) observations.push(`worker ${spec.label} settled with error: ${short(row.error, 300)}`);
      if (markerPresent && !markerExact) {
        observations.push(`worker ${spec.label} result text differs in case from ${spec.content}: ${JSON.stringify(short(spec.output, 160))} (file bytes are still checked exactly)`);
      }

      const filePath = path.join(repo, spec.file);
      try {
        const bytes = fs.readFileSync(filePath);
        spec.fileResult = {
          exists: true,
          bytes: bytes.length,
          exact: bytes.equals(spec.expected),
          sha256: sha256(bytes),
          ascii: bytes.toString('utf8'),
          trailingNewline: /[\r\n]$/.test(bytes.toString('utf8')),
        };
      } catch {
        spec.fileResult = { exists: false, exact: false };
      }
      pushCheck(checks, `worker ${spec.label} file ${spec.file} exists`, spec.fileResult.exists, '');
      pushCheck(checks, `worker ${spec.label} file bytes equal ${spec.content}`, spec.fileResult.exact,
        spec.fileResult.exists ? `bytes=${spec.fileResult.bytes} ascii=${JSON.stringify(short(spec.fileResult.ascii ?? '', 80))}` : 'missing');
      if (spec.fileResult.exists && !spec.fileResult.exact) {
        observations.push(`worker ${spec.label} wrote ${spec.file} with ${spec.fileResult.bytes} byte(s); expected ${spec.expected.length} exact bytes${spec.fileResult.trailingNewline ? ' (trailing newline)' : ''}`);
      }
      if (spec.output.trim() !== spec.content && spec.output.includes(spec.content)) {
        observations.push(`worker ${spec.label} returned extra text around ${spec.content}: ${JSON.stringify(short(spec.output, 160))}`);
      }
      if (!spec.history.includes('running')) {
        observations.push(`worker ${spec.label} was never observed in running (history: ${spec.history.join(' -> ')})`);
      }
    }

    const finishedTeam = teamState.getTeam(scope);
    const beforeFinishRevision = Number(finishedTeam?.dispatchRevision) || 0;
    result.watermark.beforeFinish = beforeFinishRevision;
    result.watermark.delta = beforeFinishRevision - baseline;
    result.watermark.lastResultAt = finishedTeam?.lastResultAt ?? null;
    pushCheck(checks, 'onWorkerResult fired for both workers',
      specs.every((spec) => spec.id && result.resultEvents.some((event) => event.id === spec.id)),
      `events=${result.resultEvents.length}`);
    pushCheck(checks, 'team dispatch watermark advanced once per settled worker', result.watermark.delta >= 2,
      `${baseline} -> ${beforeFinishRevision} (delta ${result.watermark.delta})`);
    pushCheck(checks, 'team snapshot recorded a result timestamp', Number(finishedTeam?.lastResultAt) > 0, `lastResultAt=${finishedTeam?.lastResultAt}`);

    const finalRows = specs.map((spec) => spec.row).filter(Boolean);
    const verified = specs.every((spec) => spec.row?.status === 'idle'
      && spec.fileResult?.exact === true
      && typeof spec.output === 'string' && spec.output.toUpperCase().includes(spec.content.toUpperCase()));
    const finishSummary = verified
      ? '2 real CLI workers completed; PONG-A and PONG-B verified byte-for-byte in non-overlapping scopes.'
      : `2 workers settled without full verification (${specs.map((spec) => `${spec.label}=${spec.row?.status ?? 'missing'}`).join(', ')}); see checks for the failed assertions.`;
    let finish = null;
    try {
      finish = teamState.finishTeam(scope, finishSummary, finalRows);
    } catch (error) {
      result.team.finishErrors.push(messageOf(error));
      diagnostics.push(`finishTeam failed: ${errorText(error)}`);
    }
    const savedTeam = teamState.getTeam(scope);
    result.team.history.push(savedTeam?.status ?? 'missing');
    result.team.finishOk = Boolean(finish?.ok);
    result.team.summary = savedTeam?.summary ?? finish?.team?.summary ?? '';
    if (finish && !finish.ok) result.team.finishErrors.push(...(finish.errors ?? []));
    pushCheck(checks, 'team snapshot reached completed', finish?.ok === true && savedTeam?.status === modules.TEAM_STATUS.completed,
      `status=${savedTeam?.status} errors=${(finish?.errors ?? []).join('; ')}`);
    pushCheck(checks, 'team snapshot persisted a non-empty summary', typeof savedTeam?.summary === 'string' && savedTeam.summary.length > 0, '');
    result.team.history = dedupe(result.team.history);

    const [flowRunning, flowWaiting, flowCompleted] = [
      result.team.history.includes(modules.TEAM_STATUS.running),
      result.team.history.includes(modules.TEAM_STATUS.waiting),
      result.team.history.includes(modules.TEAM_STATUS.completed),
    ];
    pushCheck(checks, 'team snapshot flowed running -> waiting -> completed', flowRunning && flowWaiting && flowCompleted, result.team.history.join(' -> '));

    try {
      const changed = changedFiles(repo);
      const expected = new Set(specs.map((spec) => spec.file));
      result.git.changed = changed;
      result.git.unexpected = changed.filter((file) => !expected.has(file));
      if (result.git.unexpected.length > 0) {
        observations.push(`files changed outside the declared worker scopes: ${result.git.unexpected.join(', ')}`);
      }
    } catch (error) {
      observations.push(`could not read the final git status: ${short(messageOf(error), 300)}`);
    }

    // The recorder also sees the process-tree kill some drivers use to clean up
    // their own child. That is not a worker CLI and must not satisfy the check.
    result.processes = recorder.records.filter((record) => !isCleanupSpawn(record));
    result.cleanupProcesses = recorder.records.filter(isCleanupSpawn).length;

    pushCheck(checks, 'two real CLI processes were spawned', result.processes.length >= 2, `processes=${result.processes.length}`);
    const labels = result.processes.map(classifySpawn);
    pushCheck(checks, 'no setup or worker error', !result.fatal && finalRows.length === 2 && finalRows.every((row) => !row.error),
      finalRows.map((row) => `${row.id}:${row.status}${row.error ? `(${short(row.error, 120)})` : ''}`).join(', '));
    if (labels.length > 0 && labels.some((label) => label === 'cli')) {
      observations.push(`one spawned process could not be matched to a known CLI argv shape: ${labels.join(', ')}`);
    }
    if (result.resultEvents.length > 2) {
      observations.push(`onWorkerResult fired ${result.resultEvents.length} times for 2 workers (extra settlement/retry)`);
    }
    if (Number(specs[0]?.row?.turns) > 1 || Number(specs[1]?.row?.turns) > 1) {
      observations.push(`a worker needed more than one turn (turns A=${specs[0]?.row?.turns}, B=${specs[1]?.row?.turns})`);
    }

    pushCheck(checks, 'required worker files are the only changes', result.git.unexpected.length === 0,
      result.git.unexpected.length ? result.git.unexpected.join(', ') : 'clean');
  } catch (error) {
    result.fatal = messageOf(error);
    diagnostics.push(errorText(error));
    pushCheck(checks, 'attempt completed without a setup failure', false, result.fatal);
  } finally {
    try { workers?.dispose(); } catch { /* teardown is best effort */ }
    try { runner?.dispose(); } catch { /* teardown is best effort */ }
  }

  result.durationMs = Date.now() - startedAt;
  const attemptFailed = result.fatal !== null || checks.some((check) => !check.ok);
  if (attemptFailed) {
    for (const spec of specs) {
      const row = spec.row;
      const captured = spec.liveTail || (row?.liveOutput ? tailLines(redact(row.liveOutput), 20) : '');
      const tail = clipTail(captured || row?.lastOutput || '', 20, 300);
      diagnostics.push(`worker ${spec.label} (${spec.id ?? 'not created'}) status=${row?.status ?? 'n/a'} error=${row?.error ?? 'none'}`);
      diagnostics.push(`worker ${spec.label} liveOutput tail (last 20 lines, redacted):\n${tail || '(empty — this driver forwarded no stdout/stderr to worker.liveOutput)'}`);
    }
  }
  result.pass = result.fatal === null && checks.length > 0 && checks.every((check) => check.ok === true);
  return result;
}

/* ------------------------------------------------------------------ main */

async function main() {
  const options = parse(process.argv.slice(2));
  if (options.help) {
    console.log(usage());
    return;
  }

  const scriptStarted = Date.now();
  const deadline = scriptStarted + options.timeout * 1000;
  const modules = await loadModules();
  const detector = modules.createDetector({});

  console.log('detecting installed CLI harnesses (real --version probes)…');
  const detectionStarted = Date.now();
  await detector.snapshot();
  const installed = CANDIDATE_IDS.filter((id) => detector.get(id)?.installed);
  console.log(`detected ${installed.length} candidate harness(es) in ${formatDuration(Date.now() - detectionStarted)}: ${installed.map((id) => harnessLabel(detector, id)).join(', ') || '(none)'}`);

  let pairs;
  if (options.harnesses) {
    for (const id of options.harnesses) {
      if (!CANDIDATE_IDS.includes(id)) throw new Error(`unsupported harness ${JSON.stringify(id)}; use one of ${CANDIDATE_IDS.join(', ')}`);
      if (!detector.get(id)?.installed) {
        throw new Error(`${id} is not installed where this machine can find it (${detector.get(id)?.error ?? 'not detected'})`);
      }
    }
    pairs = [options.harnesses];
  } else {
    pairs = DEFAULT_PAIRS
      .filter(([left, right]) => left !== right && detector.get(left)?.installed && detector.get(right)?.installed)
      .slice(0, 2);
  }

  if (pairs.length === 0) {
    console.error('no two installed CLI harnesses were found; install/sign in to two of: ' + CANDIDATE_IDS.join(', '));
    process.exitCode = 1;
    return;
  }

  const attempts = [];
  for (let index = 0; index < pairs.length; index += 1) {
    const remaining = deadline - Date.now();
    if (remaining < 20_000) {
      console.error('not enough wall-clock budget left for another attempt');
      break;
    }
    const morePairs = Math.min(pairs.length - index, 2);
    const budgetMs = morePairs > 1
      ? Math.max(30_000, Math.min(90_000, remaining - 15_000, Math.round(remaining * 0.5)))
      : Math.max(20_000, remaining - 5_000);
    const pair = pairs[index];
    console.log(`\n--- attempt ${index + 1}/${pairs.length}: ${pair.join(' + ')} (budget ${formatDuration(budgetMs)}) ---`);

    const result = await runAttempt({ pair, budgetMs, index, detector, options, modules });
    attempts.push(result);
    for (const spec of result.specs) {
      if (spec.id) console.log(`  worker ${spec.label} (${spec.agent}) ${spec.history.join(' -> ')} | file=${spec.fileResult?.exact ? 'exact' : 'not-exact'} | marker=${spec.output?.includes(spec.content) ? 'yes' : 'no'}`);
    }
    console.log(`  attempt result: ${result.pass ? 'PASS' : 'FAIL'} in ${formatDuration(result.durationMs)}; ${result.processes.length} real CLI process(es)`);
    if (result.pass) break;
    if (index < pairs.length - 1 && deadline - Date.now() > 25_000) {
      console.log(`  ${pair.join(' + ')} did not pass; retrying with the next installed pair…`);
      if (!options.keep) {
        try {
          if (removeTempDir(result.dir)) result.tempKept = false;
        } catch { /* the next attempt still runs */ }
      }
    }
  }

  const final = attempts[attempts.length - 1];
  if (!final) {
    console.error('no attempt could be started within the wall-clock budget');
    process.exitCode = 1;
    return;
  }

  const keep = options.keep || !final.pass;
  final.tempKept = keep;
  final.overallStartedAt = scriptStarted;
  final.overallDurationMs = Date.now() - scriptStarted;
  for (const attempt of attempts.slice(0, -1)) {
    if (attempt.pass) continue;
    const states = (attempt.specs ?? []).map((spec) => `${spec.label}=${spec.row?.status ?? 'missing'}`).join(', ');
    final.observations.push(`earlier attempt ${attempt.index + 1} (${attempt.pair.join(' + ')}) failed after ${formatDuration(attempt.durationMs)}: ${states}; retried with ${final.pair.join(' + ')}`);
  }
  const summary = renderSummary(final, options, attempts);
  if (keep) {
    try {
      fs.writeFileSync(path.join(final.dir, 'summary.txt'), `${summary}\n`, 'utf8');
    } catch { /* the report still goes to stdout */ }
  }

  console.log('\n----- BEGIN E2E SUMMARY -----');
  console.log(summary);
  console.log('----- END E2E SUMMARY -----');

  if (!keep) {
    try {
      const removed = removeTempDir(final.dir);
      final.tempKept = false;
      console.log(removed ? `temp directory removed: ${redact(final.dir)}` : `temp directory not removed: ${redact(final.dir)}`);
    } catch (error) {
      console.error(`could not remove the temp directory: ${redact(messageOf(error))}`);
    }
  } else {
    console.log(`temp directory kept for inspection: ${redact(final.dir)}`);
    if (attempts.length > 1) {
      for (const attempt of attempts.slice(0, -1)) console.log(`earlier attempt ${attempt.index + 1} directory: ${redact(attempt.dir)}`);
    }
  }

  try { detector.dispose(); } catch { /* best effort */ }
  process.exitCode = final.pass ? 0 : 1;
}

function removeTempDir(dir) {
  const resolved = path.resolve(dir);
  const base = path.basename(resolved);
  if (!base.startsWith('dsh-team-e2e-') || !inside(os.tmpdir(), resolved)) return false;
  fs.rmSync(resolved, { recursive: true, force: true });
  return true;
}

main().catch((error) => {
  console.error(`team-dispatch failed: ${errorText(error)}`);
  process.exitCode = 1;
});
