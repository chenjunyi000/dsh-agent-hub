/**
 * detect.js unit tests — fully offline.
 *
 * Every test injects `runCommand` / `resolve` / `fetchImpl`, so nothing here
 * touches the network or a real CLI.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { BY_ID, CAPABILITY_FEATURES, CATALOG, FEATURE_VERSION_GATES, capabilitiesOf } from '../src/catalog.js';
import {
  claudeListsHookEvents,
  compareVersions,
  createDetector,
  createRunCommand,
  killTree,
  mapLimit,
  parseVersion,
  pathDirectories,
  resolveCommandPath,
  toSpawnTarget,
} from '../src/detect.js';
import { fakeClock, tick } from './helpers.mjs';

const NPM_ENTRIES = CATALOG.filter((entry) => entry.update?.kind === 'npm');
const IS_WINDOWS_HOST = process.platform === 'win32';

test('Windows tree termination waits for taskkill before falling back to killing the root', () => {
  for (const outcome of ['success', 'failure', 'spawn error', 'throw']) {
    let rootKills = 0;
    const child = { pid: 123, kill: () => { rootKills += 1; } };
    const killer = new EventEmitter();
    let invocation;
    killTree(child, {
      platform: 'win32',
      spawnFn(command, args) {
        invocation = [command, ...args];
        if (outcome === 'throw') throw new Error('taskkill unavailable');
        return killer;
      },
    });
    assert.deepEqual(invocation, ['taskkill.exe', '/pid', '123', '/T', '/F']);
    assert.equal(rootKills, outcome === 'throw' ? 1 : 0, 'the root must remain until taskkill reaches its descendants');
    if (outcome === 'success') killer.emit('close', 0);
    if (outcome === 'failure') killer.emit('close', 1);
    if (outcome === 'spawn error') {
      killer.emit('error', new Error('taskkill unavailable'));
      killer.emit('close', -1);
    }
    assert.equal(rootKills, outcome === 'success' ? 0 : 1);
  }
});

function okProbe(stdout = '1.2.3') {
  return { code: 0, stdout, stderr: '', timedOut: false };
}

function makeDetector(overrides = {}) {
  const clock = overrides.clock ?? fakeClock();
  const calls = [];
  const installed = overrides.installed ?? new Set(['claude', 'codex']);
  const runCommand = overrides.runCommand ?? (async (command, args) => {
    calls.push([command, ...args]);
    return okProbe();
  });
  const resolve = overrides.resolve ?? (async (entry) => (
    installed.has(entry.id) ? `C:\\fake\\${entry.command}.cmd` : null
  ));
  const detector = createDetector({
    platform: 'win32',
    env: overrides.env ?? {},
    now: clock.now,
    fetchImpl: overrides.fetchImpl ?? null,
    runCommand,
    resolve,
    isFile: overrides.isFile ?? (() => false),
    ttlMs: overrides.ttlMs,
    updateThrottleMs: overrides.updateThrottleMs,
    pathDirectories: overrides.pathDirectories,
  });
  return { detector, calls, clock };
}

/* ------------------------------------------------------------------ version */

test('parseVersion reads the first semver token and never throws', () => {
  assert.equal(parseVersion('1.2.3'), '1.2.3');
  assert.equal(parseVersion('claude 2.0.1 (build 42)'), '2.0.1');
  assert.equal(parseVersion('v0.9.0-beta.2'), '0.9.0-beta.2');
  assert.equal(parseVersion('@openai/codex 1.2.3+build.7'), '1.2.3+build.7');
  assert.equal(parseVersion('weird 01.02.03 trailing'), '1.2.3');
  assert.equal(parseVersion('version: 3.10.0\ncopyright'), '3.10.0');

  assert.equal(parseVersion('no version here'), null);
  assert.equal(parseVersion('1.2'), null);
  assert.equal(parseVersion(''), null);
  assert.equal(parseVersion(null), null);
  assert.equal(parseVersion(undefined), null);
  assert.equal(parseVersion({ toString: () => '1.2.3' }), null);
  assert.equal(parseVersion(12345), null);
});

test('compareVersions is numeric and prerelease aware', () => {
  assert.equal(compareVersions('1.2.3', '1.2.3'), 0);
  assert.equal(compareVersions('1.10.0', '1.9.9'), 1);
  assert.equal(compareVersions('1.2.3', '1.2.4'), -1);
  assert.equal(compareVersions('2.0.0', '2.0.0-beta.1'), 1);
  assert.equal(compareVersions('garbage', '1.0.0'), 0);
});

/* --------------------------------------------------------------- resolution */

test('detection and launch honor directory order before executable type', async () => {
  const shim = 'C:\\first\\codex.cmd';
  const laterNative = 'C:\\second\\codex.exe';
  const earlierNative = 'C:\\first\\codex.exe';
  const files = new Set([shim, laterNative]);
  const options = {
    platform: 'win32',
    env: { Path: 'C:\\first;C:\\second' },
    isFile: (file) => files.has(file),
  };
  const detector = createDetector({
    ...options,
    fetchImpl: null,
    runCommand: async (command) => {
      if (command === 'where.exe') return okProbe(`${shim}\r\n${laterNative}\r\n`);
      return okProbe(command === shim ? '1.2.3' : '2.3.4');
    },
  });
  assert.equal(await resolveCommandPath('codex', options), shim);
  assert.deepEqual(pickInstallation((await detector.snapshot()).codex), [shim, '1.2.3']);

  files.add(earlierNative);
  assert.equal(await resolveCommandPath('codex', options), earlierNative);
  assert.deepEqual(pickInstallation((await detector.snapshot({ force: true })).codex), [earlierNative, '2.3.4']);
});

function pickInstallation(entry) {
  return [entry.path, entry.version];
}

test('resolveCommandPath scans PATH on Unix', async () => {
  const resolved = await resolveCommandPath('claude', {
    platform: 'linux',
    env: { PATH: '/opt/agents/bin' },
    isFile: (file) => file === '/opt/agents/bin/claude',
  });
  assert.equal(resolved, '/opt/agents/bin/claude');
});

test('resolveCommandPath scans Windows PATH entries and PATHEXT shims', async () => {
  const resolved = await resolveCommandPath('claude', {
    platform: 'win32',
    env: { PATH: 'C:\\one;C:\\two;C:\\three', PATHEXT: '.EXE;.CMD;.PS1' },
    isFile: (file) => file === 'C:\\two\\claude.cmd',
  });
  assert.equal(resolved, 'C:\\two\\claude.cmd');
});

test('resolveCommandPath returns null when nothing matches', async () => {
  const resolved = await resolveCommandPath('does-not-exist', {
    platform: 'linux',
    env: { PATH: '/usr/bin:/bin' },
    isFile: () => false,
  });
  assert.equal(resolved, null);
});

test('resolveCommandPath accepts an absolute command path', async () => {
  const absolute = IS_WINDOWS_HOST ? 'C:\\Program Files\\Claude\\claude.cmd' : '/opt/claude/bin/claude.cmd';
  const resolved = await resolveCommandPath(absolute, {
    platform: 'win32',
    env: {},
    isFile: (file) => file === absolute,
  });
  assert.equal(resolved, absolute);
});

test('pathDirectories splits PATH for the target platform', () => {
  assert.deepEqual(pathDirectories({ PATH: '/usr/bin:/bin::/opt/x' }, 'linux'), ['/usr/bin', '/bin', '/opt/x']);
  assert.deepEqual(pathDirectories({ Path: 'C:\\a;C:\\b' }, 'win32'), ['C:\\a', 'C:\\b']);
  assert.deepEqual(pathDirectories({}, 'linux'), []);
});

test('toSpawnTarget refuses unrecognized batch files and passes other supported Windows entry points', () => {
  const cmd = toSpawnTarget('C:\\npm\\claude.cmd', ['--version'], 'win32');
  assert.match(cmd.error, /^The npm harness package could not be found/);
  assert.deepEqual(cmd.args, ['--version']);

  const ps1 = toSpawnTarget('C:\\npm\\tool.ps1', ['-p', 'a b'], 'win32');
  assert.equal(ps1.command, 'powershell.exe');
  assert.deepEqual(ps1.args.slice(0, 5), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File']);
  assert.equal(ps1.args[5], 'C:\\npm\\tool.ps1');
  assert.equal(ps1.args[6], '-p');
  assert.equal(ps1.args[7], 'a b');

  const exe = toSpawnTarget('C:\\npm\\tool.exe', ['x'], 'win32');
  assert.equal(exe.command, 'C:\\npm\\tool.exe');
  assert.deepEqual(exe.args, ['x']);

  const posix = toSpawnTarget('/usr/local/bin/claude', ['-p', 'hi there'], 'linux');
  assert.equal(posix.command, '/usr/local/bin/claude');
  assert.deepEqual(posix.args, ['-p', 'hi there']);
});

/* ------------------------------------------------------------- concurrency */

test('mapLimit never exceeds its bound and preserves order', async () => {
  let inFlight = 0;
  let peak = 0;
  const seen = [];
  const results = await mapLimit([1, 2, 3, 4, 5, 6, 7], 3, async (value) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await tick(2);
    seen.push(value);
    inFlight -= 1;
    return value * 2;
  });
  assert.deepEqual(results, [2, 4, 6, 8, 10, 12, 14]);
  assert.ok(peak <= 3, `peak ${peak} exceeded the limit`);
  assert.equal(seen.length, 7);
  assert.deepEqual(await mapLimit([], 4, async () => 1), []);
});

/* --------------------------------------------------- capability matrix */

/**
 * The truth table this repo asserts, feature by feature, for every provider.
 *
 * Values are the three states the source uses: `true`/`false` are stated in
 * `pandacode-.../src-tauri/src/providers.rs` (and the provider modules it
 * names), `null` means the installed CLI answers at run time (ACP initialize
 * capabilities, advertised session modes), so PandaCode must not guess.
 * The citations for each row live next to the row in `src/catalog.js`.
 */
const MATRIX = {
  claude: { headless: true, resume: true, planMode: true, planModeNative: true, effort: true, images: true, mcp: true, fullAccess: true, review: true, systemInstructions: true },
  codex: { headless: true, resume: true, planMode: true, planModeNative: true, effort: true, images: true, mcp: true, fullAccess: true, review: false, systemInstructions: false },
  kimi: { headless: true, resume: null, planMode: true, planModeNative: null, effort: true, images: true, mcp: true, fullAccess: true, review: false, systemInstructions: false },
  opencode: { headless: true, resume: null, planMode: true, planModeNative: true, effort: true, images: true, mcp: true, fullAccess: true, review: false, systemInstructions: false },
  glm: { headless: true, resume: true, planMode: true, planModeNative: true, effort: true, images: true, mcp: true, fullAccess: true, review: true, systemInstructions: true },
  antigravity: { headless: true, resume: null, planMode: true, planModeNative: null, effort: true, images: true, mcp: true, fullAccess: null, review: false, systemInstructions: false },
  grok: { headless: true, resume: null, planMode: true, planModeNative: false, effort: true, images: true, mcp: true, fullAccess: true, review: false, systemInstructions: false },
  mimo: { headless: true, resume: true, planMode: true, planModeNative: true, effort: true, images: true, mcp: true, fullAccess: true, review: true, systemInstructions: true },
  minimax: { headless: true, resume: true, planMode: true, planModeNative: true, effort: true, images: true, mcp: true, fullAccess: true, review: false, systemInstructions: false },
  pi: { headless: true, resume: true, planMode: true, planModeNative: false, effort: true, images: true, mcp: true, fullAccess: true, review: false, systemInstructions: true },
  deepseek: { headless: true, resume: null, planMode: true, planModeNative: false, effort: true, images: true, mcp: true, fullAccess: true, review: false, systemInstructions: false },
  commandcode: { headless: true, resume: null, planMode: true, planModeNative: null, effort: true, images: true, mcp: true, fullAccess: true, review: false, systemInstructions: false },
  cline: { headless: true, resume: null, planMode: true, planModeNative: true, effort: true, images: true, mcp: true, fullAccess: true, review: false, systemInstructions: false },
  kilo: { headless: true, resume: null, planMode: true, planModeNative: true, effort: true, images: true, mcp: true, fullAccess: true, review: false, systemInstructions: false },
  omp: { headless: true, resume: true, planMode: true, planModeNative: false, effort: true, images: true, mcp: true, fullAccess: true, review: false, systemInstructions: true },
  'github-copilot': { headless: true, resume: null, planMode: true, planModeNative: null, effort: true, images: true, mcp: true, fullAccess: true, review: false, systemInstructions: false },
  muse: { headless: true, resume: true, planMode: true, planModeNative: true, effort: true, images: true, mcp: true, fullAccess: true, review: false, systemInstructions: false },
  devin: { headless: true, resume: null, planMode: true, planModeNative: null, effort: true, images: true, mcp: true, fullAccess: true, review: false, systemInstructions: false },
  zcode: { headless: true, resume: true, planMode: true, planModeNative: true, effort: true, images: false, mcp: false, fullAccess: true, review: false, systemInstructions: false },
  hermes: { headless: true, resume: null, planMode: true, planModeNative: false, effort: true, images: true, mcp: true, fullAccess: true, review: false, systemInstructions: false },
  // Not in PandaCode's provider roster: nothing is claimed for it.
  harbor: { headless: null, resume: null, planMode: null, planModeNative: null, effort: null, images: null, mcp: null, fullAccess: null, review: null, systemInstructions: null },
};

test('the capability matrix matches the ported truth table for every provider', () => {
  // Guard the table itself: a provider added to the catalog without a matrix row
  // must fail here rather than silently answer "unknown".
  assert.deepEqual(Object.keys(MATRIX).sort(), CATALOG.map((entry) => entry.id).sort());
  for (const [id, expected] of Object.entries(MATRIX)) {
    const capabilities = capabilitiesOf(id);
    assert.ok(capabilities, `${id} has a matrix row`);
    for (const [feature, value] of Object.entries(expected)) {
      assert.equal(capabilities[feature], value, `${id}.${feature}`);
    }
  }
});

test('every capability row is frozen, complete and reachable through the catalog rows', () => {
  for (const entry of CATALOG) {
    const capabilities = entry.capabilities;
    assert.ok(capabilities, `${entry.id} carries capabilities`);
    assert.equal(Object.isFrozen(capabilities), true, `${entry.id} is frozen`);
    assert.deepEqual(
      Object.keys(capabilities).sort(),
      ['id', ...CAPABILITY_FEATURES].sort(),
      `${entry.id} reports every feature exactly once`,
    );
  }
  // Values that come from the model catalog at run time are null, not a guess.
  assert.equal(capabilitiesOf('claude').effortLevels.join(','), 'low,medium,high,xhigh,max');
  assert.equal(capabilitiesOf('pi').effortLevels.join(','), 'off,minimal,low,medium,high,xhigh');
  assert.equal(capabilitiesOf('codex').effortLevels, null);
  assert.equal(capabilitiesOf('kimi').effortLevels, null);
  // An unknown value never throws, it answers null.
  assert.equal(capabilitiesOf('mystery'), null);
  assert.equal(capabilitiesOf(undefined), null);
  assert.equal(capabilitiesOf({}), null);
});

test('runtime-detected capabilities stay null instead of being guessed', () => {
  // ACP resume follows the advertised sessionCapabilities (providers/acp.rs:319).
  for (const id of ['kimi', 'opencode', 'antigravity', 'grok', 'deepseek', 'commandcode', 'cline', 'kilo', 'github-copilot', 'devin', 'hermes']) {
    assert.equal(capabilitiesOf(id).resume, null, `${id} resume is a run-time answer`);
  }
  // Full access is claimed where a native mechanism carries it, not guessed at run time.
  for (const id of ['kimi', 'minimax', 'commandcode', 'cline', 'github-copilot', 'devin', 'hermes']) {
    assert.equal(capabilitiesOf(id).fullAccess, true, `${id} carries a native full-access mechanism`);
  }
  // Antigravity has no such mechanism, so it advertises no full access.
  assert.equal(capabilitiesOf('antigravity').fullAccess, null, 'antigravity full access is not advertised');
  // Stated refusals, not unknowns.
  assert.equal(capabilitiesOf('zcode').images, false);
  assert.equal(capabilitiesOf('zcode').mcp, false);
  assert.equal(capabilitiesOf('codex').review, false);
  assert.equal(capabilitiesOf('claude').review, true);
});

test('a version gate closes below its version and opens at or above it', () => {
  const gate = FEATURE_VERSION_GATES.opencode.catalogEfforts;
  assert.equal(gate, '2.0.0');

  // Below: OpenCode 1.x has no `api` subcommand (providers.rs:879-897).
  assert.equal(capabilitiesOf('opencode', { version: '1.19.6' }).catalogEfforts, false);
  assert.equal(capabilitiesOf('opencode', { version: '1.0.0' }).catalogEfforts, false);
  // At and above: the v2 API reports each model's variants.
  assert.equal(capabilitiesOf('opencode', { version: '2.0.0' }).catalogEfforts, true);
  assert.equal(capabilitiesOf('opencode', { version: '2.2.5' }).catalogEfforts, true);
  // The gate only touches the gated feature, and only that provider.
  assert.equal(capabilitiesOf('opencode', { version: '1.19.6' }).effort, true);
  assert.equal(capabilitiesOf('claude', { version: '0.0.1' }).effort, true);
  // No version yet (or an unparsable one): the source's own answer stands.
  assert.equal(capabilitiesOf('opencode').catalogEfforts, true);
  assert.equal(capabilitiesOf('opencode', { version: 'unknown' }).catalogEfforts, true);
});

/* ---------------------------------------------------------------- snapshot */

test('snapshot reports installed CLIs with version and path', async () => {
  const { detector, calls, clock } = makeDetector();
  const agents = await detector.snapshot();

  const claude = agents.claude;
  assert.equal(claude.installed, true);
  assert.equal(claude.version, '1.2.3');
  assert.equal(claude.path, 'C:\\fake\\claude.cmd');
  assert.equal(claude.error, null);
  assert.equal(claude.latestVersion, null);
  assert.equal(claude.updateAvailable, false);
  assert.equal(claude.checkedAt, clock.now());

  assert.equal(agents.codex.installed, true);
  assert.equal(agents.kimi.installed, false);
  assert.equal(agents.kimi.path, null);
  assert.equal(agents.kimi.version, null);
  assert.equal(agents.kimi.error, null);
  assert.equal(agents.kimi.installed, false);

  // Every installed entry was probed with `--version` on the resolved path.
  assert.ok(calls.some(([command, flag]) => command === 'C:\\fake\\claude.cmd' && flag === '--version'));
  // All 19 catalog rows are reported.
  assert.equal(Object.keys(agents).length, CATALOG.length);
});

test('snapshot survives per-CLI failures without rejecting', async () => {
  const runCommand = async (command) => {
    if (command.includes('codex')) throw new Error('codex exploded');
    if (command.includes('claude')) return { code: null, stdout: '', stderr: '', timedOut: true };
    return okProbe('2.5.0');
  };
  const { detector } = makeDetector({ runCommand, installed: new Set(['claude', 'codex', 'pi']) });

  const agents = await detector.snapshot();
  assert.equal(agents.claude.installed, true);
  assert.equal(agents.claude.version, null);
  assert.equal(agents.claude.error, 'version probe timed out');

  assert.equal(agents.codex.installed, true);
  assert.equal(agents.codex.version, null);
  assert.match(agents.codex.error, /codex exploded/);

  assert.equal(agents.pi.version, '2.5.0');
  assert.equal(agents.pi.error, null);
});

test('snapshot handles unparsable and failing --version output', async () => {
  const runCommand = async (command) => {
    if (command.includes('claude')) return { code: 1, stdout: '', stderr: 'not logged in', timedOut: false };
    return okProbe('no digits at all');
  };
  const { detector } = makeDetector({ runCommand, installed: new Set(['claude', 'codex']) });
  const agents = await detector.snapshot();
  assert.equal(agents.claude.installed, true);
  assert.equal(agents.claude.version, null);
  assert.match(agents.claude.error, /exited with code 1/);
  assert.equal(agents.codex.version, null);
  assert.match(agents.codex.error, /could not parse/);
});

test('Claude Code is asked once with --help whether it takes --include-hook-events', async () => {
  // `providers.rs` `claude_lists_hook_events`: the flag is absent in 2.1.0 and present
  // by 2.1.100, and the detection carries the answer for the stream input of a
  // conversation turn (`claude-driver.js`). Every program is asked with a name of its
  // own: the answer is kept per program for the life of the process.
  const program = (name) => `C:\\fake\\claude-${name}.cmd`;
  const helps = { [program('new')]: 'Usage: claude [options]\n  --include-hook-events', [program('old')]: 'Usage: claude [options]' };
  const asked = [];
  const runCommand = async (command, args, options) => {
    if (args[0] !== '--help') return okProbe('2.1.308');
    asked.push(command);
    assert.equal(options.timeoutMs, 2000, '`--help` has two seconds');
    if (command === program('slow')) return { code: null, stdout: '', stderr: '', timedOut: true };
    if (command === program('dead')) throw new Error('spawn failed');
    return okProbe(helps[command] ?? '');
  };
  const snap = async (name, options) => {
    const { detector } = makeDetector({
      runCommand,
      installed: new Set(['claude', 'codex']),
      resolve: async (entry) => (entry.id === 'claude' ? program(name) : 'C:\\fake\\codex.cmd'),
    });
    return detector.snapshot(options);
  };
  const count = (name) => asked.filter((command) => command === program(name)).length;

  assert.equal((await snap('new')).claude.hookEvents, true);
  assert.equal((await snap('old')).claude.hookEvents, false);
  assert.equal((await snap('new')).codex.hookEvents, null, 'Claude Code alone is asked');
  // An answer is kept for the program: a new detector does not ask again.
  assert.deepEqual([count('new'), count('old')], [1, 1]);

  // A `--help` that does not finish, or a program that cannot start, says nothing: not
  // taken to list the flag, and asked again.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.equal((await snap('slow', { force: true })).claude.hookEvents, false);
    assert.equal((await snap('dead', { force: true })).claude.hookEvents, false);
  }
  assert.deepEqual([count('slow'), count('dead')], [2, 2]);

  // Nothing to ask of.
  assert.equal(await claudeListsHookEvents(''), false);
  assert.equal(await claudeListsHookEvents(null), false);
  assert.equal(asked.length, count('new') + count('old') + count('slow') + count('dead'));
});

test('A harness with nothing on PATH is found through the copy its desktop app ships', async () => {
  // `providers.rs` `executable`: `zcode::bundled` (`launch.js` `bundledCommand`), read off a disk that has only it.
  const bundled = path.win32.join('C:\\Program Files', 'ZCode', 'resources', 'glm', 'zcode.cjs');
  const calls = [];
  // Only the bundled program is available to probe.
  const runCommand = async (command, args) => {
    calls.push([command, ...args]);
    return args[0] === '--version' ? okProbe('3.16.3') : { code: 1, stdout: '', stderr: '', timedOut: false };
  };
  // The detector's own resolver, on a disk that holds the bundled copy and nothing else.
  const detector = createDetector({
    platform: 'win32',
    env: { ProgramFiles: 'C:\\Program Files' },
    now: () => 1,
    fetchImpl: null,
    runCommand,
    isFile: (file) => file === bundled,
  });
  const agents = await detector.snapshot();
  assert.deepEqual([agents.zcode.installed, agents.zcode.path, agents.zcode.version], [true, bundled, '3.16.3']);
  assert.ok(calls.some(([command, flag]) => command === bundled && flag === '--version'), 'probed where it was found');
  assert.equal(agents.codex.installed, false, 'no other harness has a bundled copy on this platform');
});

test('The detector finds installed CLIs outside the desktop process PATH', async () => {
  const home = 'C:\\Users\\test';
  const appData = path.win32.join(home, 'AppData', 'Roaming');
  const claude = path.win32.join(appData, 'npm', 'claude.cmd');
  const opencode = path.win32.join(home, '.local', 'bin', 'opencode.exe');
  const detector = createDetector({
    platform: 'win32',
    env: { Path: 'C:\\Windows\\System32', USERPROFILE: home, APPDATA: appData },
    fetchImpl: null,
    isFile: (file) => file === claude || file === opencode,
    runCommand: async (_command, args) => (args[0] !== '--version'
      ? { code: 1, stdout: '', stderr: '', timedOut: false }
      : okProbe('3.16.3')),
  });
  const agents = await detector.snapshot();
  assert.deepEqual([agents.claude.path, agents.claude.version], [claude, '3.16.3']);
  assert.deepEqual([agents.opencode.path, agents.opencode.version], [opencode, '3.16.3']);
});

test('A --version probe that cannot be started says why, and starts nothing', async () => {
  // `launch.js`: a shim whose package declares a shell as its entry is refused (`toSpawnTarget`);
  // the detector reports the refusal instead of a failed probe. Real files in a private folder.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-detect-launch-'));
  try {
    const shim = path.join(root, 'cline.cmd');
    fs.mkdirSync(path.join(root, 'node_modules', 'cline'), { recursive: true });
    fs.writeFileSync(path.join(root, 'node_modules', 'cline', 'package.json'), JSON.stringify({ bin: { cline: 'CMD.exe' } }));
    fs.writeFileSync(path.join(root, 'node_modules', 'cline', 'CMD.exe'), '');
    fs.writeFileSync(shim, '');
    const runCommand = createRunCommand({ platform: 'win32', spawnFn: () => { throw new Error('nothing may be started'); } });
    const { detector } = makeDetector({ resolve: async () => shim, runCommand, installed: new Set(['cline']) });
    const agents = await detector.snapshot();
    assert.equal(agents.cline.installed, true);
    assert.equal(agents.cline.error, 'The npm harness executable must not be a shell.');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('snapshot caches for the TTL and re-probes when forced', async () => {
  const { detector, calls, clock } = makeDetector();
  await detector.snapshot();
  const first = calls.length;
  assert.ok(first > 0);

  await detector.snapshot();
  assert.equal(calls.length, first, 'a second snapshot inside the TTL must not probe again');

  clock.advance(6 * 60 * 60 * 1000 + 1);
  await detector.snapshot();
  assert.ok(calls.length > first, 'an expired cache must be re-probed');

  const beforeForce = calls.length;
  await detector.snapshot({ force: true });
  assert.ok(calls.length > beforeForce, 'force must re-probe');
});

test('snapshot probes at most 6 CLIs at a time', async () => {
  const allInstalled = new Set(CATALOG.map((entry) => entry.id));
  let inFlight = 0;
  let peak = 0;
  const runCommand = async () => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await tick(2);
    inFlight -= 1;
    return okProbe();
  };
  const { detector } = makeDetector({ runCommand, installed: allInstalled });
  const agents = await detector.snapshot();
  assert.equal(Object.values(agents).filter((item) => item.installed).length, CATALOG.filter((entry) => !entry.aliasOf).length);
  assert.equal(agents.glm.installed, false, 'configuration aliases are not separate installations');
  assert.equal(agents.mimo.installed, false, 'configuration aliases are not separate installations');
  assert.ok(peak <= 6, `peak concurrency ${peak} exceeded 6`);
  assert.ok(peak > 1, 'probes should run in parallel');
});

test('snapshot reports a capabilities matrix answered with the probed version', async () => {
  const runCommand = async (command) => {
    if (command.includes('opencode')) return okProbe('opencode v1.19.6');
    return okProbe('1.2.3');
  };
  const { detector } = makeDetector({ runCommand, installed: new Set(['claude', 'opencode', 'kimi']) });
  const agents = await detector.snapshot();

  // Every row has the matrix; a runtime-only feature stays null. Harbor is the
  // one catalog row outside PandaCode's roster, so its matrix is all unknown.
  for (const row of Object.values(agents)) {
    assert.ok(row.capabilities, 'each detection carries capabilities');
    assert.equal(typeof row.capabilities.headless, row.capabilities.id === 'harbor' ? 'object' : 'boolean');
  }
  assert.deepEqual(Object.keys(agents.claude).sort(), [
    'capabilities', 'checkedAt', 'error', 'hookEvents', 'installed', 'latestVersion', 'path', 'updateAvailable', 'version',
  ]);
  assert.equal(agents.claude.capabilities.resume, true);
  assert.equal(agents.kimi.capabilities.resume, null);

  // The installed version reaches the gate: 1.x reports no catalog efforts.
  assert.equal(agents.opencode.version, '1.19.6');
  assert.equal(agents.opencode.capabilities.catalogEfforts, false);

  // An alias reports its own row even though it is not a separate install.
  assert.equal(agents.glm.installed, false);
  assert.equal(agents.glm.capabilities.review, true);
});

test('the version gate opens on a newer installed CLI', async () => {
  const { detector } = makeDetector({
    runCommand: async (command) => okProbe(command.includes('opencode') ? '2.2.5' : '1.2.3'),
    installed: new Set(['opencode']),
  });
  const agents = await detector.snapshot();
  assert.equal(agents.opencode.version, '2.2.5');
  assert.equal(agents.opencode.capabilities.catalogEfforts, true);
});

test('get() answers only after a snapshot', async () => {
  const { detector } = makeDetector();
  assert.equal(detector.get('claude'), undefined);
  await detector.snapshot();
  assert.equal(detector.get('claude').installed, true);
  assert.equal(detector.get('not-a-real-agent'), undefined);
  // Returned objects are copies, not live cache entries.
  detector.get('claude').version = 'tampered';
  assert.equal(detector.get('claude').version, '1.2.3');
});

test('dispose stops probing and keeps answering from cache', async () => {
  const { detector, calls } = makeDetector();
  await detector.snapshot();
  const before = calls.length;
  detector.dispose();
  const agents = await detector.snapshot({ force: true });
  assert.equal(calls.length, before);
  assert.equal(agents.claude.installed, true);
});

/* ------------------------------------------------------------ update checks */

test('checkUpdates only queries npm entries and compares versions', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    return { ok: true, json: async () => ({ version: '9.9.9' }) };
  };
  const { detector } = makeDetector({ fetchImpl });

  const agents = await detector.checkUpdates({ force: true });
  assert.equal(urls.length, NPM_ENTRIES.length);
  for (const entry of NPM_ENTRIES) {
    assert.ok(urls.some((url) => url.includes(encodeURIComponent(entry.update.package))), `no fetch for ${entry.id}`);
  }
  assert.equal(agents.claude.latestVersion, '9.9.9');
  assert.equal(agents.claude.updateAvailable, true);
});

test('checkUpdates respects the forced-check throttle', async () => {
  let fetches = 0;
  const fetchImpl = async () => {
    fetches += 1;
    return { ok: true, json: async () => ({ 'dist-tags': { latest: '1.2.4' } }) };
  };
  const { detector, clock } = makeDetector({ fetchImpl });

  await detector.checkUpdates({ force: true });
  assert.equal(fetches, NPM_ENTRIES.length);

  await detector.checkUpdates({ force: true });
  assert.equal(fetches, NPM_ENTRIES.length, 'a second forced check inside 10s must be throttled');

  clock.advance(10_000 + 1);
  await detector.checkUpdates({ force: true });
  assert.equal(fetches, NPM_ENTRIES.length * 2);
});

test('checkUpdates uses the 6h cache for non-forced checks', async () => {
  let fetches = 0;
  const fetchImpl = async () => {
    fetches += 1;
    return { ok: true, json: async () => ({ version: '1.0.1' }) };
  };
  const { detector } = makeDetector({ fetchImpl });
  await detector.checkUpdates();
  const first = fetches;
  assert.ok(first > 0);
  await detector.checkUpdates();
  assert.equal(fetches, first);
});

test('checkUpdates never rejects on network or payload problems', async () => {
  const failing = makeDetector({
    fetchImpl: async () => { throw new Error('offline'); },
  });
  const agents = await failing.detector.checkUpdates({ force: true });
  assert.equal(agents.claude.latestVersion, null);
  assert.equal(agents.claude.updateAvailable, false);

  const badPayload = makeDetector({
    fetchImpl: async () => ({ ok: true, json: async () => ({ nothing: true }) }),
  });
  const result = await badPayload.detector.checkUpdates({ force: true, ids: ['claude'] });
  assert.equal(result.claude.latestVersion, null);

  const failingStatus = makeDetector({
    fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }),
  });
  const notFound = await failingStatus.detector.checkUpdates({ force: true, ids: ['claude'] });
  assert.equal(notFound.claude.latestVersion, null);

  // No fetch implementation at all must be a no-op, not a crash.
  const offline = makeDetector({ fetchImpl: null });
  const noFetch = await offline.detector.checkUpdates({ force: true, ids: ['claude'] });
  assert.equal(noFetch.claude.latestVersion, null);
});

test('checkUpdates ignores unknown ids and manual-update agents', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    return { ok: true, json: async () => ({ version: '2.0.0' }) };
  };
  const { detector, clock } = makeDetector({ fetchImpl });
  await detector.checkUpdates({ force: true, ids: ['zcode', 'not-a-real-agent'] });
  assert.equal(urls.length, 0);

  clock.advance(10_000 + 1);
  await detector.checkUpdates({ force: true, ids: ['zcode', 'claude'] });
  assert.equal(urls.length, 1);
  assert.ok(urls[0].includes(encodeURIComponent(BY_ID.get('claude').update.package)));
});
