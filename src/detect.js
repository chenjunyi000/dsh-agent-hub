/**
 * CLI detection.
 *
 * Resolves catalog commands on this machine, probes `--version` and checks the
 * npm registry for newer releases. Everything here is dependency-free and uses
 * only `node:` builtins; the exported helpers (`resolveCommandPath`,
 * `toSpawnTarget`, `killTree`, `parseVersion`, `mapLimit`) are shared with
 * `runner.js` so command resolution and shim handling have one implementation.
 * Where a program is looked for and how it is started is `launch.js`, the port
 * of the reference's `providers/launch.rs`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { BY_ID, CATALOG, capabilitiesOf, getAgent } from './catalog.js';
import { bundledCommand, resolveLaunch, searchDirectories } from './launch.js';
import { childEnvValue, mergeChildEnv } from './child-env.js';
import {
  DETECT_TIMEOUT_MS,
  UPDATE_FETCH_TIMEOUT_MS,
  UPDATE_THROTTLE_MS,
  VERSION_CACHE_MS,
} from './constants.js';

/**
 * Resolve a catalog row from an id, command or alias.
 *
 * Ids win over aliases on purpose: `glm`/`mimo` reuse the `claude` command, so
 * a shared alias map would shadow real ids like `claude`.
 */
export function lookupAgent(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string') return undefined;
  const key = value.trim().toLowerCase();
  if (key.length === 0) return undefined;
  return BY_ID.get(key) ?? getAgent(key);
}

/** Detection probes run at most this many at a time (contract: 6). */
const PROBE_CONCURRENCY = 6;

/** Windows candidates in preference order; `.exe` wins over npm shims. */
// In cmd.exe's order, as the reference looks (`launch.rs` `find_in_directories`), then PowerShell's.
const WIN_EXTENSIONS = ['.exe', '.com', '.cmd', '.bat', '.ps1'];

const IS_WINDOWS = (platform) => platform === 'win32';

/* ------------------------------------------------------------------ version */

const SEMVER_RE = /v?(\d+)\.(\d+)\.(\d+)((?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)/;

/**
 * First semver-shaped token in `text` (`1.2.3`, `v1.2.3`, `1.2.3-beta.1+build`).
 * Returns null instead of throwing for anything that is not 3-part semver.
 */
export function parseVersion(text) {
  if (typeof text !== 'string') return null;
  const match = SEMVER_RE.exec(text);
  if (!match) return null;
  const [, major, minor, patch, suffix] = match;
  return `${Number(major)}.${Number(minor)}.${Number(patch)}${suffix ?? ''}`;
}

/** Numeric semver comparison; unparsable sides compare equal. */
export function compareVersions(a, b) {
  const left = splitVersion(a);
  const right = splitVersion(b);
  if (!left || !right) return 0;
  for (let index = 0; index < 3; index += 1) {
    if (left.parts[index] !== right.parts[index]) return left.parts[index] > right.parts[index] ? 1 : -1;
  }
  if (left.pre === right.pre) return 0;
  if (!left.pre) return 1;
  if (!right.pre) return -1;
  return left.pre > right.pre ? 1 : -1;
}

function splitVersion(value) {
  const normalized = parseVersion(value);
  if (!normalized) return null;
  const [core, pre] = normalized.split('+')[0].split('-');
  const parts = core.split('.').map(Number);
  return { parts, pre: pre ?? '' };
}

/* -------------------------------------------------------------- concurrency */

/** Run `tasks` (array of thunks) with at most `limit` in flight, in order. */
export async function mapLimit(items, limit, worker) {
  const list = Array.isArray(items) ? items : [];
  const size = Math.max(1, Math.min(Number(limit) || 1, list.length || 1));
  const results = new Array(list.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(size, list.length) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= list.length) return;
      results[index] = await worker(list[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

/* ------------------------------------------------------------- process kill */

/**
 * Best-effort process-tree kill. Windows uses `taskkill /T /F`; POSIX kills the
 * process group created by `detached: true`, falling back to the child itself.
 */
export function killTree(child, { platform = process.platform, spawnFn = spawn } = {}) {
  const pid = child?.pid;
  if (!pid) {
    try { child?.kill?.('SIGKILL'); } catch { /* ignore */ }
    return;
  }
  if (IS_WINDOWS(platform)) {
    const killRoot = () => {
      try { child.kill?.(); } catch { /* ignore */ }
    };
    try {
      const killer = spawnFn('taskkill.exe', ['/pid', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      // Keep the root alive while taskkill enumerates the tree. Killing it
      // first can leave its descendants running with no live parent PID.
      killer.on('error', () => {});
      killer.once('close', (code) => { if (code !== 0) killRoot(); });
      killer.unref?.();
    } catch { killRoot(); }
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
    return;
  } catch { /* fall through */ }
  try { child.kill?.('SIGKILL'); } catch { /* ignore */ }
}

/* -------------------------------------------------------------- spawn shims */

/**
 * Map `command` + `args` onto something `spawn(…, { shell: false })` can start.
 *
 * A native program starts directly. A Node script starts under its runtime
 * (`launch.js`: ZCode's bundled CLI on its app's Electron, another under node).
 * An npm `.cmd` / `.bat` shim is not run through cmd.exe when what it starts
 * can be read (`resolveLaunch`): the entry its package declares is started
 * directly, so a path, a model name or a prompt is never shell syntax (a line
 * break ends a cmd.exe command, and `%name%` is expanded there). Batch files
 * without a verified entry are refused. `.ps1` uses `powershell -File`.
 *
 * The target carries `env` when the launch choice implies one
 * (`ELECTRON_RUN_AS_NODE`) and `error` when the launch is refused; a spawn
 * site reads both (`launchEnv`, `launchFailure`).
 */
export function toSpawnTarget(command, args = [], platform = process.platform, env = process.env) {
  const list = (Array.isArray(args) ? args : []).map((value) => String(value));
  if (typeof command !== 'string') return { command, args: list };
  const launch = resolveLaunch(command, { platform, env });
  const lower = command.toLowerCase();
  if (launch?.error) return { command, args: list, error: launch.error };
  if (IS_WINDOWS(platform) && lower.endsWith('.ps1')) {
    return {
      command: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', command, ...list],
    };
  }
  // A native program, a declared entry, a script under its runtime: as it says.
  if (launch) return {
    command: launch.command,
    args: [...launch.args, ...list],
    ...(launch.env ? { env: launch.env } : {}),
    ...(launch.envDefaults ? { envDefaults: launch.envDefaults } : {}),
  };
  return { command, args: list };
}

/** The environment a target starts with: the caller's, and what the launch choice implies (`target.env`). */
export function launchEnv(target, env, platform = process.platform) {
  if (!target?.env && !target?.envDefaults) return env;
  const result = mergeChildEnv(platform, env, target?.env);
  if (!target?.envDefaults) return result;
  const defaults = {};
  for (const [name, value] of Object.entries(target.envDefaults)) {
    const existing = childEnvValue(result, name, platform);
    if (typeof existing !== 'string' || existing.trim().length === 0) defaults[name] = value;
  }
  return mergeChildEnv(platform, result, defaults);
}

/** Why a launch is refused (`toSpawnTarget`'s `error`), or null when it is not. */
export function launchFailure(target) {
  return typeof target?.error === 'string' ? target.error : null;
}

/* -------------------------------------------------------- path resolution */

export function defaultIsFile(file, { executable = false } = {}) {
  try {
    const metadata = fs.statSync(file);
    return metadata.isFile() && (!executable || (metadata.mode & 0o111) !== 0);
  } catch {
    return false;
  }
}

/** PATH entries from an environment object, in order, without empty slots. */
export function pathDirectories(env = process.env, platform = process.platform) {
  const raw = childEnvValue(env, 'PATH', platform) ?? env?.Path ?? env?.path ?? '';
  if (typeof raw !== 'string' || raw.length === 0) return [];
  const separator = IS_WINDOWS(platform) ? ';' : ':';
  return raw
    .split(separator)
    .map((item) => item.trim().replace(/^"(.*)"$/, '$1'))
    .filter((item) => item.length > 0);
}

function extensionsFor(env, platform) {
  if (!IS_WINDOWS(platform)) return [''];
  const pathExt = childEnvValue(env, 'PATHEXT', platform);
  const fromEnv = typeof pathExt === 'string' ? pathExt.split(';') : [];
  const normalized = fromEnv
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.startsWith('.') && item.length > 1);
  const ordered = [];
  for (const extension of [...WIN_EXTENSIONS, ...normalized]) {
    if (!ordered.includes(extension)) ordered.push(extension);
  }
  return [...ordered, ''];
}

function isAbsoluteCommand(value) {
  return value.includes('/') || value.includes('\\') || /^[A-Za-z]:/.test(value);
}

/**
 * Resolve `name` to an existing executable file.
 *
 * Use the first installed tool directory with a match. On Windows the native
 * executable wins over a shim only when both are in that same directory.
 */
export async function resolveCommandPath(name, options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const isFile = options.isFile ?? defaultIsFile;
  const fileOptions = { platform, env, executable: !IS_WINDOWS(platform) };
  // Where a program is looked for: PATH, then every folder an installer uses (`launch.js`).
  const dirs = options.pathDirectories ?? searchDirectories({ platform, env, io: { isFile } });
  const extensions = extensionsFor(env, platform);
  if (typeof name !== 'string' || name.trim().length === 0) return null;
  const command = name.trim();

  if (isAbsoluteCommand(command)) {
    for (const candidate of candidateFiles(command, extensions)) {
      if (isFile(candidate, fileOptions)) return candidate;
    }
    return null;
  }

  const paths = IS_WINDOWS(platform) ? path.win32 : path.posix;
  for (const directory of dirs) {
    for (const candidate of candidateFiles(paths.join(directory, command), extensions)) {
      if (isFile(candidate, fileOptions)) return candidate;
    }
  }
  return null;
}

function candidateFiles(base, extensions) {
  const existingExtension = path.extname(base).toLowerCase();
  const candidates = [];
  // A command that already carries a known extension (claude.cmd) wins over
  // appending another suffix to it.
  if (existingExtension && extensions.includes(existingExtension)) candidates.push(base);
  for (const extension of extensions) {
    const candidate = extension.length === 0 ? base : `${base}${extension}`;
    if (!candidates.includes(candidate)) candidates.push(candidate);
  }
  return candidates;
}

/* ---------------------------------------------------------- default runner */

/** Spawn-based command runner used for `--version`, `--help` and other probes. */
export function createRunCommand({ platform = process.platform, spawnFn = spawn } = {}) {
  return function runCommand(command, args = [], options = {}) {
    const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DETECT_TIMEOUT_MS;
    const maxStdoutBytes = options.maxStdoutBytes;
    const boundedStdout = Number.isSafeInteger(maxStdoutBytes) && maxStdoutBytes > 0;
    const env = mergeChildEnv(platform, options.env ?? process.env);
    const target = toSpawnTarget(command, args, platform, env);
    const refused = launchFailure(target);
    if (refused) return Promise.resolve({ code: null, stdout: '', stderr: '', timedOut: false, launchError: refused });

    return new Promise((resolve) => {
      let child;
      try {
        child = spawnFn(target.command, target.args, {
          cwd: options.cwd,
          env: launchEnv(target, env, platform),
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: !IS_WINDOWS(platform),
          windowsVerbatimArguments: Boolean(target.windowsVerbatimArguments),
        });
      } catch (error) {
        resolve({ code: null, stdout: '', stderr: messageOf(error), timedOut: false });
        return;
      }

      let stdout = '';
      const stdoutChunks = [];
      let stdoutBytes = 0;
      let stdoutTruncated = false;
      let stderr = '';
      let timedOut = false;
      let settled = false;
      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child, { platform, spawnFn });
      }, timeoutMs);
      timer.unref?.();

      const onAbort = () => killTree(child, { platform, spawnFn });
      if (options.signal) {
        if (options.signal.aborted) onAbort();
        else options.signal.addEventListener?.('abort', onAbort, { once: true });
      }

      const finish = (code, extra) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener?.('abort', onAbort);
        if (boundedStdout) {
          const decoder = new StringDecoder('utf8');
          stdout = decoder.write(Buffer.concat(stdoutChunks, stdoutBytes));
          if (!stdoutTruncated) stdout += decoder.end();
          extra = { ...extra, stdoutTruncated };
        }
        resolve({ code: code ?? null, stdout, stderr, timedOut, ...extra });
      };

      child.stdout?.on?.('data', (chunk) => {
        if (!boundedStdout) {
          if (stdout.length < 64 * 1024) stdout += String(chunk);
          return;
        }
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
        const length = Math.min(bytes.length, maxStdoutBytes - stdoutBytes);
        if (length < bytes.length) stdoutTruncated = true;
        if (length > 0) {
          stdoutChunks.push(bytes.subarray(0, length));
          stdoutBytes += length;
        }
      });
      child.stderr?.on?.('data', (chunk) => {
        if (stderr.length < 64 * 1024) stderr += String(chunk);
      });
      child.on?.('error', (error) => finish(null, { error }));
      child.on?.('close', (code) => finish(code));
      child.stdin?.on?.('error', () => {});
    });
  };
}

/** `providers.rs` `claude_lists_hook_events`: how long `--help` has to answer. */
const HOOK_EVENTS_TIMEOUT_MS = 2000;
/** Answers of `--help`, once per program: an update asks again only in a later process. */
const hookEventAnswers = new Map();

/**
 * claudeListsHookEvents(executable, { runCommand, env, timeoutMs }) -> Promise<boolean>
 *
 * Whether this Claude CLI takes `--include-hook-events` (absent in 2.1.0,
 * present by 2.1.100): an unknown flag ends the CLI at launch. `--help` has
 * `timeoutMs` to answer; a program that does not answer is taken not to list
 * it, and is asked again next time.
 */
export async function claudeListsHookEvents(executable, { runCommand = createRunCommand(), env = process.env, timeoutMs = HOOK_EVENTS_TIMEOUT_MS } = {}) {
  const key = typeof executable === 'string' ? executable : '';
  if (key.length === 0) return false;
  if (!hookEventAnswers.has(key)) {
    try {
      const result = await runCommand(key, ['--help'], { timeoutMs, env });
      const answer = result?.timedOut ? null : `${result?.stdout ?? ''}${result?.stderr ?? ''}`.includes('--include-hook-events');
      // Only an answer is kept: a probe that did not finish asks again.
      if (answer !== null) hookEventAnswers.set(key, answer);
    } catch {
      // Asked again next time.
    }
  }
  return hookEventAnswers.get(key) ?? false;
}

function messageOf(error) {
  if (!error) return 'unknown error';
  return typeof error.message === 'string' && error.message.length > 0 ? error.message : String(error);
}

/* -------------------------------------------------------------- detector */

function emptyDetection(overrides = {}) {
  return {
    installed: false,
    version: null,
    path: null,
    error: null,
    latestVersion: null,
    updateAvailable: false,
    checkedAt: null,
    // Per-provider capability matrix (catalog.js), re-answered with the probed
    // version so a version-gated feature reflects this machine. `null` while
    // the provider is unknown; individual features are `null` when the CLI
    // itself decides at run time (an ACP handshake), never a guess.
    capabilities: null,
    // Claude Code only: whether its CLI takes `--include-hook-events` (`claudeListsHookEvents`).
    hookEvents: null,
    ...overrides,
  };
}

/**
 * createDetector({ env, platform, now, ttlMs, updateThrottleMs, fetchImpl, runCommand })
 *
 * Extra (test-only) options: `resolve(entry)`, `isFile(file)` and
 * `pathDirectories` let unit tests run fully offline.
 */
export function createDetector(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : VERSION_CACHE_MS;
  const updateThrottleMs = Number.isFinite(options.updateThrottleMs)
    ? options.updateThrottleMs
    : UPDATE_THROTTLE_MS;
  // The program the user chose for a harness comes ahead of anything looked for
  // (`providers.rs` `executable`), and its `--version` probe runs with the
  // environment saved for it (`harness-settings.js`).
  const executableOverride = typeof options.executableOverride === 'function' ? options.executableOverride : null;
  const environmentFor = typeof options.environmentFor === 'function' ? options.environmentFor : null;
  const argumentsFor = options.argumentsFor ?? ((_, args) => args);
  // `fetchImpl: null` explicitly disables update checks (and keeps tests offline).
  const fetchImpl = options.fetchImpl === undefined
    ? (typeof globalThis.fetch === 'function' ? globalThis.fetch : null)
    : options.fetchImpl;
  const runCommand = options.runCommand ?? createRunCommand({ platform });
  const isFile = options.isFile ?? defaultIsFile;
  const pathDirs = options.pathDirectories ?? searchDirectories({ platform, env, io: { isFile } });

  /** id -> { detection, probedAt, updateAt } */
  const cache = new Map();
  const revisions = new Map();
  let lastForcedAt = 0;
  let disposed = false;

  const defaultResolve = (entry) => resolveEntryCommand(entry);

  async function resolveEntryCommand(entry) {
    const chosen = executableOverride === null ? null : executableOverride(entry.id);
    if (typeof chosen === 'string' && chosen.length > 0) return chosen;
    const names = [entry.command, ...(Array.isArray(entry.aliases) ? entry.aliases : [])];
    for (const name of names) {
      if (typeof name !== 'string' || name.length === 0) continue;
      const resolved = await resolveCommandPath(name, {
        platform,
        env,
        isFile,
        pathDirectories: pathDirs,
      });
      if (resolved) return resolved;
    }
    // An install with none of its names on PATH: the copy its desktop app ships
    // (`providers.rs` `executable`: `zcode::bundled`, `devin::bundled`).
    return bundledCommand(entry.id, { platform, env, io: { isFile } });
  }

  const resolve = options.resolve ?? defaultResolve;

  async function probe(entry, previous) {
    const checkedAt = now();
    // GLM/MiMo launch the same Claude Code binary; they are configuration
    // aliases, not separate installations. Reporting them installed would
    // inflate the count and mislead the settings page.
    if (entry.aliasOf) {
      const owner = getAgent(entry.aliasOf);
      return emptyDetection({
        checkedAt,
        error: owner ? `通过 ${owner.name} 配置使用` : '通过一个已安装的 CLI 配置使用',
        // The alias has its own provider row (GLM/MiMo are Claude Code relays).
        capabilities: capabilitiesOf(entry.id),
      });
    }
    const keep = {
      latestVersion: previous?.detection?.latestVersion ?? null,
      updateAvailable: Boolean(previous?.detection?.updateAvailable),
    };

    let executable = null;
    let error = null;
    try {
      executable = await resolve(entry, { platform, env });
    } catch (failure) {
      error = messageOf(failure);
    }
    if (!executable) {
      return emptyDetection({ checkedAt, error, ...keep, capabilities: capabilitiesOf(entry.id) });
    }

    let version = null;
    // The environment the harness's own processes get is what its probe runs with too.
    const saved = environmentFor === null ? {} : environmentFor(entry.id);
    const probeEnv = mergeChildEnv(platform, env, saved);
    try {
      const result = await runCommand(executable, argumentsFor(entry.id, entry.versionArgs ?? ['--version']), {
        timeoutMs: DETECT_TIMEOUT_MS,
        env: probeEnv,
      });
      if (typeof result?.launchError === 'string') {
        error = result.launchError;
      } else if (result?.timedOut) {
        error = 'version probe timed out';
      } else {
        version = parseVersion(result?.stdout) ?? parseVersion(result?.stderr);
        if (!version) {
          error = result?.code === 0 || result?.code === null
            ? 'could not parse a version from --version output'
            : `--version exited with code ${result.code}`;
        }
      }
    } catch (failure) {
      error = messageOf(failure);
    }

    // `providers.rs` `configure_command`: the Claude family's stream input asks for hook events only from a CLI that lists the flag.
    const hookEvents = entry.id === 'claude' ? await claudeListsHookEvents(executable, { runCommand, env: probeEnv }) : null;

    return emptyDetection({
      installed: true,
      version,
      path: executable,
      error,
      checkedAt,
      capabilities: capabilitiesOf(entry.id, { version }),
      hookEvents,
      ...keep,
    });
  }

  /** Forget what was found for these harnesses (their program was moved): the next look probes again. */
  function invalidate(ids) {
    for (const id of Array.isArray(ids) ? ids : [ids]) {
      revisions.set(id, (revisions.get(id) ?? 0) + 1);
      cache.delete(id);
    }
  }

  async function ensure(entry, { force = false } = {}) {
    const cached = cache.get(entry.id);
    // A disposed detector stops touching the machine but still answers from cache.
    if (disposed) return cached ? cached.detection : emptyDetection({ error: 'detector is disposed' });
    if (cached && !force && now() - cached.probedAt < ttlMs) return cached.detection;
    const revision = revisions.get(entry.id);
    const detection = await probe(entry, cached);
    if (revision !== revisions.get(entry.id)) return ensure(entry);
    cache.set(entry.id, { detection, probedAt: now(), updateAt: cached?.updateAt ?? 0 });
    return detection;
  }

  function collect() {
    const record = {};
    for (const entry of CATALOG) {
      const cached = cache.get(entry.id);
      if (cached) record[entry.id] = { ...cached.detection };
    }
    return record;
  }

  async function snapshot({ force = false } = {}) {
    await mapLimit(CATALOG, PROBE_CONCURRENCY, (entry) => ensure(entry, { force: Boolean(force) }));
    return collect();
  }

  function get(id) {
    const entry = lookupAgent(id);
    if (!entry) return undefined;
    const cached = cache.get(entry.id);
    return cached ? { ...cached.detection } : undefined;
  }

  async function fetchLatest(pkg) {
    if (typeof pkg !== 'string' || pkg.trim().length === 0) return null;
    if (typeof fetchImpl !== 'function') return null;
    const url = `https://registry.npmjs.org/${encodeURIComponent(pkg.trim())}/latest`;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = setTimeout(() => controller?.abort(), UPDATE_FETCH_TIMEOUT_MS);
    timer.unref?.();
    try {
      const response = await fetchImpl(url, {
        headers: { accept: 'application/json', 'user-agent': 'dsh-agent-deck' },
        signal: controller?.signal,
      });
      if (!response || response.ok === false) return null;
      const body = typeof response.json === 'function' ? await response.json() : response;
      const latest = body?.['dist-tags']?.latest ?? body?.version;
      return typeof latest === 'string' && latest.trim().length > 0 ? latest.trim() : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function updateOne(entry, force) {
    if (!cache.has(entry.id)) await ensure(entry);
    const state = cache.get(entry.id);
    if (!state) return;
    if (!force && state.updateAt > 0 && now() - state.updateAt < ttlMs) return;
    const latest = await fetchLatest(entry.update.package);
    state.updateAt = now();
    if (!latest) return;
    const current = state.detection.version;
    state.detection.latestVersion = latest;
    state.detection.updateAvailable = current ? compareVersions(latest, current) > 0 : false;
  }

  async function checkUpdates({ force = false, ids } = {}) {
    const requested = Array.isArray(ids) && ids.length > 0
      ? ids.map((id) => lookupAgent(id)).filter(Boolean)
      : CATALOG;
    const targets = requested.filter((entry) => entry?.update?.kind === 'npm');
    if (force) {
      if (lastForcedAt > 0 && now() - lastForcedAt < updateThrottleMs) return collect();
      lastForcedAt = now();
    }
    await mapLimit(targets, PROBE_CONCURRENCY, (entry) => updateOne(entry, Boolean(force)));
    return collect();
  }

  function dispose() {
    disposed = true;
  }

  return { snapshot, get, checkUpdates, invalidate, dispose };
}

export default createDetector;
