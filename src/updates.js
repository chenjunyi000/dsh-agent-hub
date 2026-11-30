/**
 * Agent release checks and explicitly requested updates.
 *
 * Port of `src-tauri/src/agent_updates.rs` (read-only release checks) and
 * `agent_updates_install.rs` (fixed update commands). A check is a plain
 * anonymous read of each vendor's public release metadata — the npm registry,
 * `npm view`, Homebrew's API / `brew info`, or the vendor's own fixed release
 * URL from `metadata_endpoint` — and nothing about this machine, the workspace
 * or an account is sent anywhere.
 *
 * Per installed catalog agent the snapshot row is exactly:
 *
 *   { id, current, latest, updateAvailable, kind, checkedAt, error }
 *
 * `current` comes from the injected detector (never probed here), `latest` from
 * the update kind's source of truth, and a failed probe keeps the previous
 * numbers while setting a short `error` — a probe never echoes command output.
 *
 * `install(id)` refuses anything the source refuses: manual/unsupported rows,
 * agents configured through another CLI (GLM/MiMo launch Claude Code), rows with
 * no checked release, and preview/legacy versions whose channel has its own
 * updater. When it does run, it runs the source's literal argv (`update`,
 * `upgrade --yes`, `upgrade <version> --method curl`, `npm install --global …`,
 * `brew upgrade --cask|--formula …`) with a bounded timeout and no shell
 * interpolation, then verifies the executable's own `--version` and refuses to
 * report success when the version did not reach the checked release.
 *
 * `check()` answers with the same snapshot shape as `state()` —
 * `{ checkedAt, agents: { id: row } }` — so a caller never has to merge two
 * shapes. Two deliberate differences from the Rust port: this plugin runs the
 * `npm`/`brew` on PATH instead of proving ownership of a `node`+`npm-cli.js`
 * pair (Kimi also checks that the prefix owns its executable), and a failed probe reports
 * `error` beside the last good numbers instead of dropping the row.
 *
 * `store.getSection('updates')` is used when this store knows the section; the
 * shipped `store.js` does not, so the snapshot then lives in memory exactly like
 * a store without the section methods at all.
 */
import fs from 'node:fs';
import path from 'node:path';
import { CATALOG } from './catalog.js';
import {
  compareVersions,
  createDetector,
  createRunCommand,
  lookupAgent,
  mapLimit,
  parseVersion,
} from './detect.js';
import { UPDATE_FETCH_TIMEOUT_MS, UPDATE_THROTTLE_MS, VERSION_CACHE_MS } from './constants.js';
import { resolveLaunch } from './launch.js';

/** Store slot; `store.js` has no `updates` entry in SECTION_NAMES yet. */
const SECTION = 'updates';

/** `agent_updates.rs::check` runs at most three inspections at a time. */
const CHECK_CONCURRENCY = 3;
/** Detector reads are cheap and cached; the release probes stay at three. */
const DETECTION_CONCURRENCY = 4;
/** Release lookups are bounded like the source's 10 s metadata GET. */
const PROBE_TIMEOUT_MS = 15_000;
/** `npm prefix --global` probe (`npm_manager_with`: 3 s inside a 6 s budget). */
const PREFIX_TIMEOUT_MS = 5_000;
/** The updater gets the source's 180 s; the verifying `--version` its 5 s. */
const INSTALL_TIMEOUT_MS = 180_000;
const VERSION_TIMEOUT_MS = 5_000;

/** Release metadata responses above this size are refused (source: 512 KiB). */
const MAX_BODY_CHARS = 512 * 1024;
const MAX_VERSION_TEXT = 80;
const MAX_ERROR = 200;
const MAX_PATH = 4_096;
const MAX_PREFIX = 512;

const KINDS = Object.freeze(['npm', 'brew', 'native', 'uv', 'manual']);

/** Version gates `agent_updates_install.rs::detect` applies before a native upgrade. */
const NATIVE_MINIMUM = Object.freeze({ codex: '0.154.0', kimi: '2.0.2' });

/** `metadata_endpoint` — fixed vendor feeds; a kind never names an arbitrary URL. */
const NATIVE_FEEDS = Object.freeze({
  claude: ['https://downloads.claude.ai/claude-code-releases/latest', 'text'],
  'claude:stable': ['https://downloads.claude.ai/claude-code-releases/stable', 'text'],
  codex: ['https://releases.openai.com/codex/channels/latest', 'tag_name'],
  kimi: ['https://cdn.kimi.com/kimi-code/latest', 'text'],
  'kimi-python': ['https://pypi.org/pypi/kimi-cli/json', 'info.version'],
  opencode: ['https://api.github.com/repos/anomalyco/opencode/releases/latest', 'tag_name'],
  grok: ['https://storage.googleapis.com/grok-build-public-artifacts/cli/stable', 'text'],
  'grok:alpha': ['https://storage.googleapis.com/grok-build-public-artifacts/cli/alpha', 'text'],
  'grok:enterprise': [
    'https://storage.googleapis.com/grok-build-public-artifacts/cli/enterprise',
    'text',
  ],
});

/** `update_command` — the exact argument vector per native updater. */
const NATIVE_UPDATE_ARGS = Object.freeze({
  claude: () => ['update'],
  codex: () => ['update'],
  kimi: () => ['upgrade', '--yes'],
  // The version is passed through `stableVersion`, so it can only be `x.y.z`.
  opencode: (target) => ['upgrade', target, '--method', 'curl'],
  grok: () => ['--no-auto-update', 'update'],
});

/** Env the source sets on every CLI invocation so a probe never self-updates. */
const PROBE_ENV = Object.freeze({
  DISABLE_AUTOUPDATER: '1',
  KIMI_CODE_NO_AUTO_UPDATE: '1',
  KIMI_CLI_NO_AUTO_UPDATE: '1',
  OPENCODE_DISABLE_AUTOUPDATE: 'true',
});

/** Longest release-service answer accepted for a bare version string. */
const CORE_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const VERSION_WORD_RE = /^[0-9A-Za-z.+-]+$/;

/* ------------------------------------------------------------- small utils */

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clone(value) {
  if (value === undefined || value === null) return value;
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value));
  }
}

/** Command output is never echoed: keep the message short and strip secrets. */
const SECRET_PATTERNS = Object.freeze([
  /\bgh[pousr]_[A-Za-z0-9]{8,}/g,
  /\b(?:sk|xai|ant|api|key|token)[-_][A-Za-z0-9_-]{8,}/gi,
  /\bbearer\s+[A-Za-z0-9._~+/-]{8,}/gi,
  /\b[A-Za-z0-9_]*(?:TOKEN|SECRET|KEY|PASSWORD|PASSWD|CREDENTIAL)[A-Za-z0-9_]*\s*[:=]\s*\S+/gi,
  /\b[A-Fa-f0-9]{32,}\b/g,
]);

/** One short error line: no stdout, no secrets, bounded length. */
function shortError(value, fallback = 'the update source did not answer') {
  const raw = typeof value === 'string'
    ? value
    : (value && typeof value.message === 'string' ? value.message : '');
  let text = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ');
  for (const pattern of SECRET_PATTERNS) text = text.replace(pattern, '[redacted]');
  text = text.replace(/\s+/g, ' ').trim();
  return text.length > 0 ? text.slice(0, MAX_ERROR) : fallback;
}

/**
 * `parse_version` + `latest_version`: the first bounded word of `raw` that is a
 * stable three-part version. Preview channels (`-beta`) are never "latest", and
 * a tag such as `rust-v0.156.1` loses its prefix like the source does.
 */
function stableVersion(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 4_096) return null;
  for (const word of raw.trim().split(/\s+/).slice(0, 12)) {
    const stripped = word.replace(/^rust-v/, '').replace(/^v/, '');
    if (stripped.length === 0 || stripped.length > MAX_VERSION_TEXT) continue;
    if (!VERSION_WORD_RE.test(stripped)) continue;
    const core = stripped.split('+')[0];
    // `latest` is a stable release: a prerelease tag has its own channel.
    if (core.includes('-') || !CORE_RE.test(core)) continue;
    return parseVersion(core);
  }
  return null;
}

function versionText(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_VERSION_TEXT
    ? value
    : null;
}

function kindOf(entry) {
  const kind = entry?.update?.kind;
  return KINDS.includes(kind) ? kind : 'manual';
}

/** GLM/MiMo are Claude Code relays, as `agent_updates.rs::family` says. */
function familyOf(entry) {
  const id = entry?.aliasOf ?? entry?.id;
  return id === 'glm' || id === 'mimo' ? 'claude' : id;
}

function packageOf(entry) {
  const name = entry?.update?.package;
  return typeof name === 'string' && name.trim().length > 0 && name.trim().length <= 200
    ? name.trim()
    : null;
}

function caskOf(entry) {
  return entry?.update?.cask !== false;
}

/* ---------------------------------------------------------- release feeds */

function npmFeedUrl(packageName) {
  return `https://registry.npmjs.org/${encodeURIComponent(packageName)}/latest`;
}

function brewFeed(packageName, cask) {
  return cask
    ? [`https://formulae.brew.sh/api/cask/${encodeURIComponent(packageName)}.json`, 'version']
    : [
        `https://formulae.brew.sh/api/formula/${encodeURIComponent(packageName)}.json`,
        'versions.stable',
      ];
}

function jsonField(body, dotted) {
  if (!isObject(body)) return undefined;
  let value = body;
  for (const key of dotted.split('.')) {
    if (!isObject(value) && !Array.isArray(value)) return undefined;
    value = value[key];
  }
  return value;
}

/* ------------------------------------------------------------- normalize */

function normalizeDetection(value) {
  const raw = isObject(value) ? value : {};
  return {
    installed: raw.installed === true || (raw.installed !== false && Boolean(raw.installed)),
    version: typeof raw.version === 'string' ? parseVersion(raw.version) : null,
    path: typeof raw.path === 'string' && raw.path.length > 0 && raw.path.length <= MAX_PATH
      ? raw.path
      : null,
    error: typeof raw.error === 'string' && raw.error.length > 0 ? raw.error : null,
  };
}

function normalizeRow(id, value) {
  if (!isObject(value)) return null;
  const kind = KINDS.includes(value.kind) ? value.kind : 'manual';
  const checkedAt = Number.isFinite(value.checkedAt) && value.checkedAt > 0
    ? Math.trunc(value.checkedAt)
    : 0;
  return {
    id,
    current: versionText(value.current),
    latest: versionText(value.latest),
    updateAvailable: value.updateAvailable === true,
    kind,
    checkedAt,
    error: typeof value.error === 'string' && value.error.length > 0
      ? value.error.slice(0, MAX_ERROR)
      : null,
  };
}

/**
 * createUpdates({ store, detect, runCommand, env, now, fetchImpl })
 *
 * `detect` is the injected detector (an object with `snapshot()`/`get(id)`, or a
 * `(id) => detection` function); without one a private detector is created and
 * its own registry check stays disabled (`fetchImpl: null`) because this module
 * is what asks the release services.
 *
 * Extra, test-only options: `platform` (program names) and `catalog` (agent
 * rows) — the same escape hatch `createDetector` gives its unit tests.
 */
export function createUpdates({
  store,
  detect,
  runCommand,
  env = process.env,
  now = () => Date.now(),
  fetchImpl,
  platform = process.platform,
  catalog = CATALOG,
} = {}) {
  const isWindows = platform === 'win32';
  const npmProgram = isWindows ? 'npm.cmd' : 'npm';
  const uvProgram = isWindows ? 'uv.exe' : 'uv';
  const fetch = fetchImpl === undefined
    ? (typeof globalThis.fetch === 'function' ? globalThis.fetch : null)
    : fetchImpl;
  const run = typeof runCommand === 'function' ? runCommand : createRunCommand({ platform });

  /** Last snapshot read or written; the source of truth when the store has no slot. */
  let snapshot = { checkedAt: null, agents: {} };
  /** Stamp of the last completed pass, so the TTL survives a restart via the store. */
  let attemptedAt = 0;
  let loaded = false;
  let installing = false;
  let fallbackDetector = null;

  function stamp() {
    let value;
    try {
      value = Number(typeof now === 'function' ? now() : Date.now());
    } catch {
      value = Date.now();
    }
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : Date.now();
  }

  /* ----------------------------------------------------------- store slot */

  function ensureLoaded() {
    if (loaded) return;
    loaded = true;
    let raw;
    if (store && typeof store.getSection === 'function') {
      try {
        raw = store.getSection(SECTION);
      } catch {
        raw = undefined;
      }
    }
    if (!isObject(raw)) return;
    const agents = {};
    if (isObject(raw.agents)) {
      for (const [id, value] of Object.entries(raw.agents)) {
        if (typeof id !== 'string' || id.length === 0 || id.length > 40) continue;
        const row = normalizeRow(id, value);
        if (row) agents[id] = row;
      }
    }
    const checkedAt = Number.isFinite(raw.checkedAt) && raw.checkedAt > 0
      ? Math.trunc(raw.checkedAt)
      : 0;
    snapshot = { checkedAt: checkedAt > 0 ? checkedAt : null, agents };
    attemptedAt = checkedAt;
  }

  function writeSnapshot() {
    if (!store || typeof store.setSection !== 'function') return;
    try {
      store.setSection(SECTION, clone(snapshot));
    } catch {
      // No `updates` slot in this store yet: in-memory mode, as documented.
    }
  }

  /* ------------------------------------------------------------ detection */

  function detector() {
    if (detect) return detect;
    if (!fallbackDetector) {
      fallbackDetector = createDetector({ env, now, fetchImpl: null, platform });
    }
    return fallbackDetector;
  }

  async function detectionMap(entries) {
    const map = new Map();
    const source = detector();
    // One probe pass answers the whole list; a single agent is read directly
    // when the detector can, and a snapshot-only detector is read as a list.
    if (entries.length > 0 && source && typeof source !== 'function'
      && typeof source.snapshot === 'function'
      && (entries.length > 1 || typeof source.get !== 'function')) {
      let record;
      try {
        record = await source.snapshot();
      } catch {
        record = undefined;
      }
      for (const entry of entries) map.set(entry.id, normalizeDetection(record?.[entry.id]));
      return map;
    }
    await mapLimit(entries, DETECTION_CONCURRENCY, async (entry) => {
      let value;
      try {
        value = typeof source === 'function'
          ? await source(entry.id)
          : (source && typeof source.get === 'function' ? await source.get(entry.id) : undefined);
      } catch {
        value = undefined;
      }
      map.set(entry.id, normalizeDetection(value));
    });
    return map;
  }

  /* --------------------------------------------------------- update source */

  function commandEnv(extra) {
    return { ...env, ...PROBE_ENV, ...(extra ?? {}) };
  }

  function installEnv(extra) {
    const next = { ...env, ...(extra ?? {}) };
    // `update_command` removes the self-update opt-out so the installer can run.
    delete next.DISABLE_AUTOUPDATER;
    return next;
  }

  async function call(program, args, { timeoutMs, extraEnv, installer = false } = {}) {
    const childEnv = installer ? installEnv(extraEnv) : commandEnv(extraEnv);
    try {
      const result = await run(program, args, { timeoutMs, env: childEnv });
      return result ?? { code: null, stdout: '', stderr: '', timedOut: false };
    } catch {
      // A refused spawn is an exit the caller turns into a short message.
      return { code: null, stdout: '', stderr: '', timedOut: false };
    }
  }

  /** A `--version`-shaped CLI answer; its output never reaches a row or a throw. */
  async function cliVersion(program, args, label) {
    const result = await call(program, args, { timeoutMs: PROBE_TIMEOUT_MS });
    if (result.timedOut) throw new Error(`${label} timed out`);
    if (result.code !== 0) {
      throw new Error(`${label} exited with code ${result.code === null ? 'unknown' : result.code}`);
    }
    const version = stableVersion(result.stdout);
    if (!version) throw new Error(`${label} did not return a stable version`);
    return version;
  }

  function readBody(response) {
    if (!response || response.ok === false) {
      throw new Error('the official release service is unavailable or rate limited');
    }
    if (typeof response.text === 'function') return response.text();
    if (typeof response.json === 'function') return response.json();
    return response;
  }

  async function fetchFeed(url) {
    if (typeof fetch !== 'function') throw new Error('no release feed client is available');
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = setTimeout(() => controller?.abort(), UPDATE_FETCH_TIMEOUT_MS);
    timer.unref?.();
    try {
      const response = await fetch(url, {
        headers: { accept: 'application/json', 'user-agent': 'dsh-agent-deck' },
        signal: controller?.signal,
        redirect: 'error',
      });
      const body = await readBody(response);
      const text = typeof body === 'string' ? body : JSON.stringify(body ?? null);
      if (text.length > MAX_BODY_CHARS) throw new Error('the release response exceeded its size limit');
      return { text, json: isObject(body) ? body : null };
    } finally {
      clearTimeout(timer);
    }
  }

  async function httpVersion(url, dotted, label) {
    const body = await fetchFeed(url);
    let value;
    if (dotted === 'text') {
      value = body.text;
    } else {
      const parsed = body.json ?? (() => {
        try {
          return JSON.parse(body.text);
        } catch {
          return null;
        }
      })();
      value = jsonField(parsed, dotted);
    }
    if (typeof value !== 'string') throw new Error(`${label} did not return a version`);
    const version = stableVersion(value);
    if (!version) throw new Error(`${label} did not return a stable version`);
    return version;
  }

  /** Try each route in order; the last real reason is what the row reports. */
  async function firstVersion(routes) {
    let reason = null;
    for (const route of routes) {
      try {
        return await route();
      } catch (failure) {
        reason = failure;
      }
    }
    throw reason ?? new Error('the update source did not answer');
  }

  async function latestNpm(packageName) {
    const routes = [() => cliVersion(npmProgram, ['view', packageName, 'version'], 'npm view')];
    if (typeof fetch === 'function') {
      routes.push(() => httpVersion(npmFeedUrl(packageName), 'version', 'the npm registry'));
    }
    return firstVersion(routes);
  }

  async function latestBrew(packageName, cask) {
    const flag = cask ? '--cask' : '--formula';
    const routes = [async () => {
      const result = await call('brew', ['info', '--json=v2', flag, packageName], {
        timeoutMs: PROBE_TIMEOUT_MS,
      });
      if (result.timedOut) throw new Error('brew info timed out');
      if (result.code !== 0) {
        throw new Error(
          `brew info exited with code ${result.code === null ? 'unknown' : result.code}`,
        );
      }
      let body;
      try {
        body = JSON.parse(result.stdout);
      } catch {
        throw new Error('brew info did not return a version');
      }
      const value = cask ? body?.casks?.[0]?.version : body?.formulae?.[0]?.versions?.stable;
      if (typeof value !== 'string') throw new Error('brew info did not return a version');
      const version = stableVersion(value);
      if (!version) throw new Error('brew info did not return a stable version');
      return version;
    }];
    if (typeof fetch === 'function') {
      const [url, dotted] = brewFeed(packageName, cask);
      routes.push(() => httpVersion(url, dotted, 'the Homebrew API'));
    }
    return firstVersion(routes);
  }

  async function latestNative(entry, kind) {
    const channel = kind === 'uv'
      ? 'kimi-python'
      : (typeof entry?.update?.channel === 'string' && entry.update.channel.length > 0
        ? entry.update.channel
        : familyOf(entry));
    const feed = NATIVE_FEEDS[channel];
    if (!feed) throw new Error('this agent does not expose a supported release feed');
    const [url, format] = feed;
    return httpVersion(url, format, 'the official release service');
  }

  /** `source` decides the feed, exactly like `install::source`. */
  async function latestFor(entry, kind) {
    if (kind === 'npm') {
      const packageName = packageOf(entry);
      if (!packageName) throw new Error('this agent has no npm package configured');
      return latestNpm(packageName);
    }
    if (kind === 'brew') {
      const packageName = packageOf(entry);
      if (!packageName) throw new Error('this agent has no Homebrew package configured');
      return latestBrew(packageName, caskOf(entry));
    }
    if (kind === 'native' || kind === 'uv') return latestNative(entry, kind);
    throw new Error('this agent does not expose a supported release feed');
  }

  /* ---------------------------------------------------------------- rows */

  function inspect(entry, detection, previous) {
    const kind = kindOf(entry);
    const row = {
      id: entry.id,
      current: detection.version ?? previous?.current ?? null,
      latest: previous?.latest ?? null,
      updateAvailable: previous?.updateAvailable === true,
      kind,
      checkedAt: stamp(),
      error: null,
    };
    if (!detection.installed) return null;
    if (!detection.version) {
      // Keep the last readable version so the page does not lose it on a flake.
      row.error = shortError(detection.error ?? 'the installed version could not be read');
      row.latest = previous?.latest ?? null;
      row.updateAvailable = row.current && row.latest
        ? compareVersions(row.latest, row.current) > 0
        : row.updateAvailable;
      return row;
    }
    if (kind === 'manual') {
      row.latest = null;
      row.updateAvailable = false;
      return row;
    }
    return latestFor(entry, kind).then((latest) => {
      row.latest = latest;
      row.updateAvailable = compareVersions(latest, detection.version) > 0;
      return row;
    }, (failure) => {
      // A failing probe keeps the previous snapshot and only adds an error.
      row.latest = previous?.latest ?? null;
      row.current = detection.version ?? previous?.current ?? null;
      row.updateAvailable = row.current && row.latest
        ? compareVersions(row.latest, row.current) > 0
        : Boolean(previous?.updateAvailable);
      row.error = shortError(failure);
      return row;
    });
  }

  /** Agents this module reports on: installed catalog rows, aliases excluded. */
  function entriesFor() {
    return (Array.isArray(catalog) ? catalog : []).filter((entry) => isObject(entry)
      && typeof entry.id === 'string' && entry.id.length > 0 && !entry.aliasOf);
  }

  /** The row `install` is about: the injected catalog first, then the real one. */
  function entryFor(value) {
    if (typeof value !== 'string') return undefined;
    const key = value.trim().toLowerCase();
    if (key.length === 0) return undefined;
    const rows = Array.isArray(catalog) ? catalog : [];
    return rows.find((entry) => isObject(entry)
      && typeof entry.id === 'string' && entry.id.toLowerCase() === key) ?? lookupAgent(key);
  }

  function isFresh(force) {
    if (!attemptedAt || attemptedAt <= 0) return false;
    const age = stamp() - attemptedAt;
    // `reusable_at`: six hours normally, ten seconds for a forced refresh.
    return age >= 0 && age < (force ? UPDATE_THROTTLE_MS : VERSION_CACHE_MS);
  }

  function state() {
    ensureLoaded();
    return { checkedAt: snapshot.checkedAt ?? null, agents: clone(snapshot.agents) };
  }

  /* --------------------------------------------------------------- check */

  /** One pass at a time, like `cache()` in `agent_updates.rs`. */
  let pending = null;

  function check({ force = false } = {}) {
    ensureLoaded();
    if (pending) return pending;
    pending = runCheck(Boolean(force)).finally(() => {
      pending = null;
    });
    return pending;
  }

  async function runCheck(force) {
    try {
      if (isFresh(force)) return state();
      const checkedAt = stamp();
      const entries = entriesFor();
      const detections = await detectionMap(entries);
      const installed = entries.filter((entry) => detections.get(entry.id)?.installed);
      const rows = await mapLimit(installed, CHECK_CONCURRENCY, async (entry) => {
        try {
          return await inspect(entry, detections.get(entry.id), snapshot.agents[entry.id]);
        } catch (failure) {
          const previous = snapshot.agents[entry.id];
          return {
            id: entry.id,
            current: detections.get(entry.id)?.version ?? previous?.current ?? null,
            latest: previous?.latest ?? null,
            updateAvailable: previous?.updateAvailable === true,
            kind: kindOf(entry),
            checkedAt,
            error: shortError(failure),
          };
        }
      });
      const agents = {};
      for (const row of rows) if (row) agents[row.id] = row;
      snapshot = { checkedAt, agents };
      attemptedAt = stamp();
      writeSnapshot();
      return state();
    } catch {
      // A check never throws: the previous snapshot is the answer.
      return state();
    }
  }

  /* -------------------------------------------------------------- install */

  function outcome(from, to, commands, error) {
    return {
      ok: error === null,
      from: versionText(from),
      to: versionText(to),
      commands: commands.map((command) => ({ command: command.command, args: [...command.args] })),
      error,
    };
  }

  function refuse(from, to, commands, message) {
    return outcome(from, to, commands, shortError(message, 'this agent cannot be updated here'));
  }

  /** `npm prefix --global`, verified like `npm_manager_with` before it is used. */
  async function globalPrefix() {
    const result = await call(npmProgram, ['prefix', '--global'], { timeoutMs: PREFIX_TIMEOUT_MS });
    if (result.timedOut || result.code !== 0) return null;
    const text = String(result.stdout ?? '').trim();
    if (text.length === 0 || text.length > MAX_PREFIX) return null;
    if (/[\u0000-\u001f\u007f]/.test(text)) return null;
    return text;
  }

  /** An npm update must reach the selected Kimi, including when a native or uv install is present. */
  function ownsKimiPackage(prefix, packageName, executable) {
    if (!prefix || !executable) return false;
    try {
      const folder = fs.realpathSync(path.join(prefix, ...(platform === 'win32' ? [] : ['lib']), 'node_modules', packageName));
      const manifest = path.join(folder, 'package.json');
      const info = fs.statSync(manifest);
      if (!info.isFile() || info.size > 64 * 1024) return false;
      const { name, bin } = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      if (name !== packageName || typeof bin?.kimi !== 'string') return false;
      const entry = fs.realpathSync(path.join(folder, bin.kimi));
      const relative = path.relative(folder, entry);
      if (!relative || relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) return false;
      const launch = resolveLaunch(executable, { platform });
      return !launch.error && path.relative(entry, fs.realpathSync(launch.args?.[0] ?? executable)) === '';
    } catch {
      return false;
    }
  }

  async function planFor(entry, kind, target, current, detection) {
    if (kind === 'npm') {
      const packageName = packageOf(entry);
      if (!packageName) throw new Error('this agent has no npm package configured');
      const args = [
        'install',
        '--global',
        '--no-audit',
        '--no-fund',
        '--registry=https://registry.npmjs.org',
      ];
      const prefix = await globalPrefix();
      if (familyOf(entry) === 'kimi' && !ownsKimiPackage(prefix, packageName, detection.path)) {
        throw new Error('The selected Kimi is not owned by this npm installation. Use the updater for the selected installation.');
      }
      if (prefix) args.push(`--prefix=${prefix}`);
      args.push(`${packageName}@${target}`);
      if (packageName.startsWith('@')) {
        const scope = packageName.slice(1).split('/')[0];
        if (scope) args.push(`--@${scope}:registry=https://registry.npmjs.org`);
      }
      return [{ command: npmProgram, args }];
    }
    if (kind === 'brew') {
      const packageName = packageOf(entry);
      if (!packageName) throw new Error('this agent has no Homebrew package configured');
      return [{
        command: 'brew',
        args: ['upgrade', caskOf(entry) ? '--cask' : '--formula', packageName],
        env: { HOMEBREW_NO_ENV_HINTS: '1' },
      }];
    }
    if (kind === 'uv') {
      const tool = packageOf(entry) ?? 'kimi-cli';
      return [{ command: uvProgram, args: ['tool', 'upgrade', tool, '--no-progress'] }];
    }
    if (kind === 'native') {
      const family = familyOf(entry);
      const argsFor = NATIVE_UPDATE_ARGS[family];
      if (!argsFor) throw new Error('this agent has no verified native updater');
      if (!detection.path) {
        throw new Error('the agent installation could not be verified; check for updates again');
      }
      const minimum = NATIVE_MINIMUM[family];
      if (minimum && compareVersions(current, minimum) < 0) {
        throw new Error(
          `this ${entry.name} version predates the verified native update command; use the official installation guide`,
        );
      }
      if (family === 'opencode' && current.split('.')[0] !== '1') {
        throw new Error(
          'this OpenCode major version uses a different updater; use its official installation guide',
        );
      }
      return [{ command: detection.path, args: argsFor(target) }];
    }
    throw new Error('this agent has no supported updater here; use its own updater or package manager');
  }

  async function runInstall(id) {
    const entry = entryFor(id);
    if (!entry || typeof entry.id !== 'string') {
      return refuse(null, null, [], 'unknown agent');
    }
    if (entry.aliasOf) {
      const owner = entryFor(entry.aliasOf);
      return refuse(null, null, [], owner
        ? `${entry.name} runs ${owner.name}; update ${owner.name} instead`
        : 'this agent runs another CLI; update that CLI instead');
    }
    const kind = kindOf(entry);
    if (kind === 'manual') {
      return refuse(null, null, [],
        `${entry.name} has no supported updater in this plugin; use its own updater or package manager`);
    }

    const detection = normalizeDetection((await detectionMap([entry])).get(entry.id));
    if (!detection.installed) return refuse(null, null, [], `${entry.name} is not installed`);
    const current = detection.version;
    if (!current) return refuse(null, null, [], 'the installed version could not be read');
    if (current.includes('-')) {
      return refuse(current, null, [],
        'preview versions use their own release channel; update this installation with its official CLI or package manager');
    }

    let checked = state().agents[entry.id];
    if (!checked || !checked.latest) {
      await check();
      checked = state().agents[entry.id];
    }
    if (!checked) return refuse(current, null, [], 'check for updates before installing this agent');
    const target = stableVersion(checked.latest);
    if (!target) {
      return refuse(current, checked.latest, [], 'check for updates before installing this agent');
    }
    if (compareVersions(target, current) <= 0) {
      return refuse(current, target, [], `${entry.name} is already up to date`);
    }


    let commands;
    try {
      commands = await planFor(entry, kind, target, current, detection);
    } catch (failure) {
      return refuse(current, target, [], shortError(failure));
    }

    const startedAt = stamp();
    for (const command of commands) {
      const result = await call(command.command, command.args, {
        timeoutMs: INSTALL_TIMEOUT_MS,
        extraEnv: command.env,
        installer: true,
      });
      if (result.timedOut || result.code !== 0) {
        // Invalidate so the next check re-reads the executable that may have moved.
        attemptedAt = 0;
        return refuse(current, target, commands,
          'the agent updater did not finish; check its installation before trying again');
      }
    }

    const versionArgs = familyOf(entry) === 'grok' ? ['--no-auto-update', '--version'] : ['--version'];
    const verified = detection.path
      ? await call(detection.path, versionArgs, { timeoutMs: VERSION_TIMEOUT_MS })
      : { code: null, stdout: '', timedOut: false };
    const after = verified.timedOut ? null : stableVersion(verified.stdout);
    if (!after) {
      attemptedAt = 0;
      return refuse(current, target, commands, 'could not verify the updated executable\'s version');
    }
    if (compareVersions(after, target) < 0) {
      attemptedAt = 0;
      return refuse(current, target, commands, compareVersions(after, current) === 0
        ? 'the updater finished without changing this executable; it may be pinned or on a different release channel'
        : 'the executable changed, but did not reach the checked release');
    }

    const row = {
      id: entry.id,
      current: after,
      latest: target,
      updateAvailable: compareVersions(target, after) > 0,
      kind,
      checkedAt: stamp(),
      error: null,
    };
    snapshot = {
      checkedAt: snapshot.checkedAt ?? startedAt,
      agents: { ...snapshot.agents, [entry.id]: row },
    };
    attemptedAt = stamp();
    writeSnapshot();
    return outcome(current, after, commands, null);
  }

  /**
   * `install(id)` → { ok, from, to, commands, error }.
   *
   * `commands` lists the exact program and argv that ran (never its output), and
   * only one install may be in flight — `agent_updates.rs::reserve_install`.
   */
  async function install(id) {
    if (installing) return refuse(null, null, [], 'an agent update is already being installed');
    installing = true;
    try {
      return await runInstall(id);
    } catch (failure) {
      return refuse(null, null, [], shortError(failure, 'the update could not be installed'));
    } finally {
      installing = false;
    }
  }

  return { check, install, state };
}
