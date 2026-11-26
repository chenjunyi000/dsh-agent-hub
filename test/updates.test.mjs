/**
 * Offline tests for the agent-update layer.
 *
 * CLI and network calls are injected. Package ownership uses a temporary
 * installation layout, and the update state is kept in memory.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createUpdates } from '../src/updates.js';

const ROW_KEYS = ['id', 'current', 'latest', 'updateAvailable', 'kind', 'checkedAt', 'error'];

/* ------------------------------------------------------------------ fakes */

function makeClock(start = 1_700_000_000_000) {
  let value = start;
  return {
    now: () => value,
    advance(ms) {
      value += ms;
      return value;
    },
    get value() {
      return value;
    },
  };
}

/** A catalog row shaped like `catalog.js`, manual by default. */
function agent(row) {
  return {
    id: row.id,
    name: row.name ?? row.id,
    command: row.command ?? row.id,
    versionArgs: ['--version'],
    adapter: null,
    update: { kind: 'manual' },
    ...row,
    update: { kind: 'manual', ...(row.update ?? {}) },
  };
}

/** `(id) => detection`, the simplest thing `createUpdates` accepts. */
function detectFrom(rows) {
  return (id) => ({ installed: false, version: null, path: null, error: null, ...(rows[id] ?? {}) });
}

/** A detector object with `snapshot()`/`get(id)`, like `detect.js` returns. */
function detectorObject(rows) {
  const read = (id) => ({ installed: false, version: null, path: null, error: null, ...(rows[id] ?? {}) });
  return {
    snapshotCalls: 0,
    getCalls: 0,
    async snapshot() {
      this.snapshotCalls += 1;
      const record = {};
      for (const id of Object.keys(rows)) record[id] = read(id);
      return record;
    },
    async get(id) {
      this.getCalls += 1;
      return read(id);
    },
  };
}

/**
 * Recording `runCommand`. The handler returns `{code, stdout, stderr, timedOut}`
 * or `undefined` for a failure; every call is recorded with its env.
 */
function makeRunner(handler) {
  const calls = [];
  const run = async (program, args = [], options = {}) => {
    calls.push({ program, args: [...args], options });
    const answer = handler ? await handler(program, args, options) : undefined;
    if (answer === undefined) return { code: 1, stdout: '', stderr: '', timedOut: false };
    return { code: 0, stdout: '', stderr: '', timedOut: false, ...answer };
  };
  run.calls = calls;
  run.matching = (predicate) => calls.filter(predicate);
  return run;
}

/** Recording `fetchImpl`; a string body or JSON value, `undefined` = 404. */
function makeFetch(handler) {
  const urls = [];
  const fetchImpl = async (url, options) => {
    urls.push(String(url));
    const answer = await handler(String(url), options);
    if (answer === undefined) return { ok: false, status: 404, text: async () => '' };
    const text = typeof answer === 'string' ? answer : JSON.stringify(answer);
    return { ok: true, status: 200, text: async () => text };
  };
  fetchImpl.urls = urls;
  return fetchImpl;
}

/** Map-backed store that deep clones in and out, no disk. */
function makeStore(initial = {}) {
  const sections = new Map(Object.entries(structuredClone(initial)));
  return {
    sections,
    getSection(name) {
      return sections.has(name) ? structuredClone(sections.get(name)) : undefined;
    },
    setSection(name, value) {
      sections.set(name, structuredClone(value));
      return structuredClone(value);
    },
  };
}

/** A store whose section list is fixed, like the shipped `store.js` today. */
function makeStrictStore() {
  return {
    getSection() {
      return undefined;
    },
    setSection(name) {
      throw new Error(`unknown state section ${JSON.stringify(name)}`);
    },
  };
}

function options(extra = {}) {
  return { platform: 'linux', fetchImpl: null, ...extra };
}

/* ------------------------------------------------------- check and kinds */

test('check reports the seven row fields for npm and manual agents and skips aliases', async () => {
  const clock = makeClock();
  const catalog = [
    agent({ id: 'claude', name: 'Claude Code', update: { kind: 'npm', package: '@anthropic-ai/claude-code' } }),
    agent({ id: 'cline', name: 'Cline' }),
    agent({ id: 'glm', aliasOf: 'claude', command: 'claude' }),
  ];
  const run = makeRunner((program, args) => {
    if (program === 'npm' && args[0] === 'view') return { stdout: '2.1.280\n' };
    return undefined;
  });
  const updates = createUpdates(options({
    catalog,
    detect: detectFrom({
      claude: { installed: true, version: '2.1.200', path: '/usr/local/bin/claude' },
      cline: { installed: true, version: '1.4.0', path: '/usr/local/bin/cline' },
    }),
    runCommand: run,
    now: clock.now,
    store: makeStore(),
  }));

  const snapshot = await updates.check();
  assert.deepEqual(Object.keys(snapshot.agents).sort(), ['claude', 'cline']);
  assert.equal(snapshot.checkedAt, clock.value);

  const claude = snapshot.agents.claude;
  assert.deepEqual(Object.keys(claude).sort(), [...ROW_KEYS].sort());
  assert.deepEqual(claude, {
    id: 'claude',
    current: '2.1.200',
    latest: '2.1.280',
    updateAvailable: true,
    kind: 'npm',
    checkedAt: clock.value,
    error: null,
  });
  // `npm view <package> version` is the npm source of truth.
  const probes = run.matching((call) => call.program === 'npm' && call.args[0] === 'view');
  assert.equal(probes.length, 1);
  assert.deepEqual(probes[0].args, ['view', '@anthropic-ai/claude-code', 'version']);
  assert.equal(probes[0].options.env.DISABLE_AUTOUPDATER, '1');

  // A manual agent is listed with no feed at all, not with an error.
  assert.deepEqual(snapshot.agents.cline, {
    id: 'cline',
    current: '1.4.0',
    latest: null,
    updateAvailable: false,
    kind: 'manual',
    checkedAt: clock.value,
    error: null,
  });
});

test('an uninstalled agent never reaches the snapshot', async () => {
  const clock = makeClock();
  const updates = createUpdates(options({
    catalog: [agent({ id: 'codex', update: { kind: 'npm', package: '@openai/codex' } })],
    detect: detectFrom({}),
    runCommand: makeRunner(() => assert.fail('no probe may run for an uninstalled agent')),
    now: clock.now,
  }));
  const snapshot = await updates.check();
  assert.equal(snapshot.checkedAt, clock.value);
  assert.deepEqual(snapshot.agents, {});
});

test('TTL caches for six hours and a forced check is throttled to ten seconds', async () => {
  const clock = makeClock();
  const run = makeRunner((program, args) => (args[0] === 'view' ? { stdout: '2.0.0' } : undefined));
  const updates = createUpdates(options({
    catalog: [agent({ id: 'claude', update: { kind: 'npm', package: '@anthropic-ai/claude-code' } })],
    detect: detectFrom({ claude: { installed: true, version: '1.0.0', path: '/bin/claude' } }),
    runCommand: run,
    now: clock.now,
    store: makeStore(),
  }));
  const probes = () => run.matching((call) => call.args[0] === 'view').length;

  const first = await updates.check();
  assert.equal(probes(), 1);
  assert.equal(first.agents.claude.checkedAt, clock.value);

  clock.advance(1_000);
  const cached = await updates.check();
  assert.equal(probes(), 1);
  assert.equal(cached.agents.claude.checkedAt, first.agents.claude.checkedAt);

  // A forced check inside the ten-second throttle is the cached snapshot.
  clock.advance(5_000);
  const throttled = await updates.check({ force: true });
  assert.equal(probes(), 1);
  assert.equal(throttled.agents.claude.checkedAt, first.agents.claude.checkedAt);

  // Past the throttle a forced check really probes again.
  clock.advance(20_000);
  await updates.check({ force: true });
  assert.equal(probes(), 2);

  // An unforced check an hour later is still inside the six-hour TTL.
  clock.advance(60 * 60 * 1000);
  await updates.check();
  assert.equal(probes(), 2);

  // Past the TTL even an unforced check probes again.
  clock.advance(6 * 60 * 60 * 1000);
  await updates.check();
  assert.equal(probes(), 3);
});

test('two concurrent checks share one pass instead of probing twice', async () => {
  const clock = makeClock();
  let probes = 0;
  const run = makeRunner(async (program, args) => {
    if (args[0] !== 'view') return undefined;
    probes += 1;
    await new Promise((resolve) => setTimeout(resolve, 10));
    return { stdout: '2.0.0' };
  });
  const updates = createUpdates(options({
    catalog: [agent({ id: 'claude', update: { kind: 'npm', package: '@anthropic-ai/claude-code' } })],
    detect: detectFrom({ claude: { installed: true, version: '1.0.0', path: '/bin/claude' } }),
    runCommand: run,
    now: clock.now,
  }));
  const [first, second] = await Promise.all([updates.check(), updates.check({ force: true })]);
  assert.equal(probes, 1);
  assert.deepEqual(first, second);
});

test('npm compares numerically through the registry when `npm view` fails', async () => {
  const clock = makeClock();
  const fetchImpl = makeFetch((url) => (
    url === 'https://registry.npmjs.org/%40openai%2Fcodex/latest' ? { version: '0.156.1' } : undefined
  ));
  const run = makeRunner(() => ({ code: 1 }));
  const updates = createUpdates(options({
    catalog: [agent({ id: 'codex', update: { kind: 'npm', package: '@openai/codex' } })],
    detect: detectFrom({ codex: { installed: true, version: '0.154.0', path: '/bin/codex' } }),
    runCommand: run,
    now: clock.now,
    fetchImpl,
  }));
  const snapshot = await updates.check();
  assert.equal(snapshot.agents.codex.latest, '0.156.1');
  assert.equal(snapshot.agents.codex.updateAvailable, true);
  assert.equal(snapshot.agents.codex.error, null);
  assert.equal(run.matching((call) => call.program === 'npm').length, 1);
  assert.equal(fetchImpl.urls.length, 1);
});

test('a newer local version is never a downgrade', async () => {
  const clock = makeClock();
  const updates = createUpdates(options({
    catalog: [agent({ id: 'claude', update: { kind: 'npm', package: '@anthropic-ai/claude-code' } })],
    detect: detectFrom({ claude: { installed: true, version: '2.2.0', path: '/bin/claude' } }),
    runCommand: makeRunner(() => ({ stdout: '2.1.280' })),
    now: clock.now,
  }));
  const snapshot = await updates.check();
  assert.equal(snapshot.agents.claude.current, '2.2.0');
  assert.equal(snapshot.agents.claude.latest, '2.1.280');
  assert.equal(snapshot.agents.claude.updateAvailable, false);
});

test('brew casks read `brew info --json=v2` and formulas fall back to the Homebrew API', async () => {
  const clock = makeClock();
  const run = makeRunner((program, args) => {
    if (program !== 'brew') return undefined;
    if (args[2] === '--cask' && args[3] === 'codex') {
      return { stdout: JSON.stringify({ casks: [{ version: '0.156.1' }] }) };
    }
    return { code: 1 };
  });
  const fetchImpl = makeFetch((url) => (
    url === 'https://formulae.brew.sh/api/formula/opencode.json'
      ? { versions: { stable: '1.18.32' } }
      : undefined
  ));
  const catalog = [
    agent({ id: 'codex', update: { kind: 'brew', package: 'codex', cask: true } }),
    agent({ id: 'opencode', update: { kind: 'brew', package: 'opencode', cask: false } }),
  ];
  const updates = createUpdates(options({
    catalog,
    detect: detectFrom({
      codex: { installed: true, version: '0.154.0', path: '/opt/homebrew/bin/codex' },
      opencode: { installed: true, version: '1.18.0', path: '/opt/homebrew/bin/opencode' },
    }),
    runCommand: run,
    now: clock.now,
    fetchImpl,
  }));
  const snapshot = await updates.check();
  assert.equal(snapshot.agents.codex.latest, '0.156.1');
  assert.equal(snapshot.agents.codex.updateAvailable, true);
  assert.equal(snapshot.agents.opencode.latest, '1.18.32');
  assert.equal(snapshot.agents.opencode.updateAvailable, true);
  assert.deepEqual(
    run.matching((call) => call.program === 'brew').map((call) => call.args),
    [
      ['info', '--json=v2', '--cask', 'codex'],
      ['info', '--json=v2', '--formula', 'opencode'],
    ],
  );
});

test('native and uv feeds use the source\'s fixed release endpoints', async () => {
  const clock = makeClock();
  const fetchImpl = makeFetch((url) => {
    if (url === 'https://releases.openai.com/codex/channels/latest') return { tag_name: 'rust-v0.156.1' };
    if (url === 'https://pypi.org/pypi/kimi-cli/json') return { info: { version: '1.28.0' } };
    if (url === 'https://downloads.claude.ai/claude-code-releases/stable') return ' 2.1.280\n';
    return undefined;
  });
  const catalog = [
    agent({ id: 'codex', update: { kind: 'native' } }),
    agent({ id: 'kimi', update: { kind: 'uv' } }),
    agent({ id: 'claude', update: { kind: 'native', channel: 'claude:stable' } }),
  ];
  const updates = createUpdates(options({
    catalog,
    detect: detectFrom({
      codex: { installed: true, version: '0.150.0', path: '/bin/codex' },
      kimi: { installed: true, version: '1.27.0', path: '/bin/kimi' },
      claude: { installed: true, version: '2.1.0', path: '/bin/claude' },
    }),
    runCommand: makeRunner(() => ({ code: 1 })),
    now: clock.now,
    fetchImpl,
  }));
  const snapshot = await updates.check();
  assert.equal(snapshot.agents.codex.latest, '0.156.1');
  assert.equal(snapshot.agents.codex.updateAvailable, true);
  assert.equal(snapshot.agents.kimi.latest, '1.28.0');
  assert.equal(snapshot.agents.kimi.kind, 'uv');
  assert.equal(snapshot.agents.claude.latest, '2.1.280');
  // A prerelease tag is never "latest".
  assert.deepEqual(fetchImpl.urls.sort(), [
    'https://downloads.claude.ai/claude-code-releases/stable',
    'https://pypi.org/pypi/kimi-cli/json',
    'https://releases.openai.com/codex/channels/latest',
  ]);
});

test('a failing probe keeps the previous snapshot and never echoes command output', async () => {
  const clock = makeClock();
  const catalog = [agent({ id: 'claude', update: { kind: 'npm', package: '@anthropic-ai/claude-code' } })];
  const detect = detectFrom({ claude: { installed: true, version: '2.1.200', path: '/bin/claude' } });
  let mode = 'good';
  const secret = 'ghp_abcdefghijklmnopqrstuvwxyz012345';
  const run = makeRunner((program, args) => {
    if (args[0] !== 'view') return undefined;
    return mode === 'good'
      ? { stdout: '2.1.280' }
      : {
        code: 1,
        stdout: `${secret} TOKEN=super-secret-value\n`,
        stderr: `GITHUB_TOKEN=${secret}`,
      };
  });
  const updates = createUpdates(options({ catalog, detect, runCommand: run, now: clock.now }));
  const first = await updates.check();
  assert.equal(first.agents.claude.latest, '2.1.280');

  mode = 'bad';
  clock.advance(7 * 60 * 60 * 1000);
  const second = await updates.check();
  const row = second.agents.claude;
  assert.ok(typeof row.error === 'string' && row.error.length > 0);
  assert.equal(row.current, '2.1.200');
  assert.equal(row.latest, '2.1.280');
  assert.equal(row.updateAvailable, true);
  for (const marker of [secret, 'super-secret-value', 'GITHUB_TOKEN', 'abcdefghijklmnop']) {
    assert.equal(row.error.includes(marker), false, row.error);
  }
  // The pass still counts as attempted, so it is cached like the source does.
  clock.advance(1_000);
  await updates.check();
  assert.equal(run.matching((call) => call.args[0] === 'view').length, 2);
});

test('checks run at most three release probes at a time', async () => {
  const clock = makeClock();
  const ids = ['a1', 'a2', 'a3', 'a4', 'a5'];
  const catalog = ids.map((id) => agent({ id, update: { kind: 'npm', package: `pkg-${id}` } }));
  const detections = {};
  for (const id of ids) detections[id] = { installed: true, version: '1.0.0', path: `/bin/${id}` };
  let inFlight = 0;
  let peak = 0;
  const run = makeRunner(async (program, args) => {
    if (args[0] !== 'view') return undefined;
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 10));
    inFlight -= 1;
    return { stdout: '2.0.0' };
  });
  const updates = createUpdates(options({
    catalog, detect: detectFrom(detections), runCommand: run, now: clock.now,
  }));
  const snapshot = await updates.check();
  assert.equal(Object.keys(snapshot.agents).length, 5);
  assert.equal(peak, 3);
});

/* ---------------------------------------------------------------- install */

function installFixture({ kind = 'npm', catalogRow, version = '0.150.0', latest = '0.156.1', handler, detect } = {}) {
  const clock = makeClock();
  const catalog = [catalogRow ?? agent({ id: 'codex', name: 'Codex', update: { kind: 'npm', package: '@openai/codex' } })];
  const detector = detect ?? detectFrom({
    codex: { installed: true, version, path: '/opt/tools/codex' },
    cline: { installed: true, version: '1.4.0', path: '/opt/tools/cline' },
    kimi: { installed: true, version: '1.27.0', path: '/opt/tools/kimi' },
  });
  const run = makeRunner(async (program, args) => {
    if (typeof handler === 'function') {
      const answer = await handler(program, args);
      if (answer !== undefined) return answer;
    }
    if (program === 'npm' && args[0] === 'view') return { stdout: latest };
    if (program === 'npm' && args[0] === 'prefix') return { stdout: '/opt/global\n' };
    if (program === 'brew' && args[0] === 'info') {
      return {
        stdout: args.includes('--formula')
          ? JSON.stringify({ formulae: [{ versions: { stable: latest } }] })
          : JSON.stringify({ casks: [{ version: latest }] }),
      };
    }
    // Every installer reports success; verification reports the new version.
    if (args[0] === 'install' || args[0] === 'upgrade' || args[0] === 'tool') return { stdout: 'installed' };
    if (args.at(-1) === '--version') return { stdout: latest };
    return { code: 1 };
  });
  const updates = createUpdates(options({
    catalog,
    detect: detector,
    runCommand: run,
    now: clock.now,
    store: makeStore(),
  }));
  return { updates, run, clock, catalog: catalog[0] };
}

test('install runs the exact npm argv and verifies the executable version', async () => {
  const { updates, run } = installFixture();
  await updates.check();
  const result = await updates.install('codex');

  assert.equal(result.ok, true);
  assert.equal(result.from, '0.150.0');
  assert.equal(result.to, '0.156.1');
  assert.equal(result.error, null);
  assert.equal(result.commands.length, 1);
  assert.match(result.commands[0].command, /^npm(\.cmd)?$/);
  assert.deepEqual(result.commands[0].args, [
    'install',
    '--global',
    '--no-audit',
    '--no-fund',
    '--registry=https://registry.npmjs.org',
    '--prefix=/opt/global',
    '@openai/codex@0.156.1',
    '--@openai:registry=https://registry.npmjs.org',
  ]);
  // No shell metacharacter is ever a separate command word.
  assert.equal(result.commands[0].args.some((arg) => arg === '-c' || arg.includes('&&')), false);

  const installer = run.matching((call) => call.args[0] === 'install')[0];
  assert.ok(installer);
  // The installer may self-update; the probe may not.
  assert.equal(installer.options.env.DISABLE_AUTOUPDATER, undefined);
  const verify = run.matching((call) => call.program === '/opt/tools/codex' && call.args.at(-1) === '--version');
  assert.equal(verify.length, 1);
  assert.deepEqual(verify[0].args, ['--version']);
  assert.equal(verify[0].options.timeoutMs, 5_000);
});

test('the Kimi npm updater runs only if its prefix owns the selected executable', async (t) => {
  const prefix = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-kimi-update-'));
  t.after(() => fs.rmSync(prefix, { recursive: true, force: true }));
  const packageName = '@moonshot-ai/kimi-code';
  const folder = path.join(prefix, 'lib', 'node_modules', packageName);
  const entry = path.join(folder, 'main.mjs');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(entry, '');
  fs.writeFileSync(path.join(folder, 'package.json'), JSON.stringify({ name: packageName, bin: { kimi: 'main.mjs' } }));
  const external = path.join(prefix, 'other-kimi');
  fs.writeFileSync(external, '');
  const fixture = (executable) => installFixture({
    catalogRow: agent({ id: 'kimi', name: 'Kimi Code', update: { kind: 'npm', package: packageName } }),
    detect: detectFrom({ kimi: { installed: true, version: '2.7.2', path: executable } }),
    latest: '2.7.3',
    handler: (program, args) => program === 'npm' && args[0] === 'prefix' ? { stdout: prefix } : undefined,
  });
  const outside = fixture(external);
  const refused = await outside.updates.install('kimi');
  assert.equal(refused.ok, false);
  assert.match(refused.error, /not owned by this npm installation/);
  assert.equal(outside.run.matching((call) => call.args[0] === 'install').length, 0);
  const managed = fixture(entry);
  const installed = await managed.updates.install('kimi');
  assert.equal(installed.ok, true, installed.error);
  assert.ok(installed.commands[0].args.includes(`${packageName}@2.7.3`));
});

test('the npm prefix probe is best effort: without it the argv omits --prefix', async () => {
  const { updates, run } = installFixture({
    handler: (program, args) => (program === 'npm' && args[0] === 'prefix' ? { code: 1 } : undefined),
  });
  await updates.check();
  const result = await updates.install('codex');
  assert.equal(result.ok, true);
  const installer = run.matching((call) => call.args[0] === 'install')[0];
  assert.deepEqual(installer.args, [
    'install',
    '--global',
    '--no-audit',
    '--no-fund',
    '--registry=https://registry.npmjs.org',
    '@openai/codex@0.156.1',
    '--@openai:registry=https://registry.npmjs.org',
  ]);
});

test('install uses `brew upgrade --cask|--formula <package>`', async () => {
  const cask = installFixture({
    catalogRow: agent({ id: 'codex', name: 'Codex', update: { kind: 'brew', package: 'codex', cask: true } }),
  });
  await cask.updates.check();
  const caskResult = await cask.updates.install('codex');
  assert.equal(caskResult.ok, true);
  assert.deepEqual(caskResult.commands, [{ command: 'brew', args: ['upgrade', '--cask', 'codex'] }]);

  const formula = installFixture({
    catalogRow: agent({ id: 'codex', name: 'Codex', update: { kind: 'brew', package: 'codex', cask: false } }),
  });
  await formula.updates.check();
  const formulaResult = await formula.updates.install('codex');
  assert.equal(formulaResult.ok, true);
  assert.deepEqual(formulaResult.commands, [{ command: 'brew', args: ['upgrade', '--formula', 'codex'] }]);
});

test('install refuses manual, alias, unknown, uninstalled and current agents without running anything', async () => {
  const clock = makeClock();
  const catalog = [
    agent({ id: 'cline', name: 'Cline' }),
    agent({ id: 'glm', name: 'GLM Coding Plan', aliasOf: 'claude', command: 'claude' }),
    agent({ id: 'claude', name: 'Claude Code', update: { kind: 'npm', package: '@anthropic-ai/claude-code' } }),
    agent({ id: 'codex', name: 'Codex', update: { kind: 'npm', package: '@openai/codex' } }),
  ];
  const run = makeRunner((program, args) => {
    if (args[0] === 'view') return { stdout: '2.1.280' };
    return undefined;
  });
  const updates = createUpdates(options({
    catalog,
    detect: detectFrom({
      cline: { installed: true, version: '1.4.0', path: '/bin/cline' },
      claude: { installed: true, version: '2.1.280', path: '/bin/claude' },
    }),
    runCommand: run,
    now: clock.now,
  }));
  await updates.check();
  const before = run.calls.length;

  const manual = await updates.install('cline');
  assert.equal(manual.ok, false);
  assert.deepEqual(manual.commands, []);
  assert.match(manual.error, /no supported updater/);

  const alias = await updates.install('glm');
  assert.equal(alias.ok, false);
  assert.match(alias.error, /Claude Code/);

  const unknown = await updates.install('nope');
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /unknown agent/);

  const missing = await updates.install('codex');
  assert.equal(missing.ok, false);
  assert.match(missing.error, /not installed/);

  const current = await updates.install('claude');
  assert.equal(current.ok, false);
  assert.match(current.error, /already up to date/);
  assert.equal(run.calls.length, before, 'no process may be started for a refusal');
});

test('install refuses a target without a checked release instead of guessing one', async () => {
  const clock = makeClock();
  const updates = createUpdates(options({
    catalog: [agent({ id: 'codex', name: 'Codex', update: { kind: 'npm', package: '@openai/codex' } })],
    detect: detectFrom({ codex: { installed: true, version: '0.150.0', path: '/bin/codex' } }),
    runCommand: makeRunner(() => undefined),
    now: clock.now,
    fetchImpl: null,
  }));
  const result = await updates.install('codex');
  assert.equal(result.ok, false);
  assert.match(result.error, /check for updates/);
  assert.deepEqual(result.commands, []);
});

test('a failed or unverifiable updater never claims success', async () => {
  const failing = installFixture({
    handler: (program, args) => (args[0] === 'install'
      ? { code: 1, stdout: 'GH_TOKEN=super-secret-value\n' }
      : undefined),
  });
  await failing.updates.check();
  const failed = await failing.updates.install('codex');
  assert.equal(failed.ok, false);
  assert.equal(failed.error.includes('super-secret-value'), false);
  assert.equal(failed.error.includes('GH_TOKEN'), false);
  assert.equal(failed.commands.length, 1, 'the attempted argv is reported');

  const unchanged = installFixture({
    handler: (program, args) => {
      if (args[0] === 'install') return { code: 0, stdout: 'ok' };
      if (args.at(-1) === '--version') return { stdout: '0.150.0 (Codex)' };
      return undefined;
    },
  });
  await unchanged.updates.check();
  const stale = await unchanged.updates.install('codex');
  assert.equal(stale.ok, false);
  assert.match(stale.error, /without changing this executable/);
  assert.equal(stale.to, '0.156.1');

  // A native preview version is refused before any argv is built.
  const preview = createUpdates(options({
    catalog: [agent({ id: 'codex', name: 'Codex', update: { kind: 'native' } })],
    detect: detectFrom({ codex: { installed: true, version: '0.156.1-beta.1', path: '/bin/codex' } }),
    runCommand: makeRunner(() => undefined),
    now: makeClock().now,
  }));
  const previewResult = await preview.install('codex');
  assert.equal(previewResult.ok, false);
  assert.match(previewResult.error, /preview versions/);
});

test('a native updater runs the source argv for the checked release', async () => {
  const clock = makeClock();
  const fetchImpl = makeFetch((url) => (
    url === 'https://api.github.com/repos/anomalyco/opencode/releases/latest'
      ? { tag_name: 'v1.19.0' }
      : undefined
  ));
  const run = makeRunner((program, args) => {
    if (program === '/opt/tools/opencode' && args[0] === 'upgrade') return { stdout: 'upgraded' };
    if (program === '/opt/tools/opencode' && args.at(-1) === '--version') return { stdout: '1.19.0' };
    return undefined;
  });
  const updates = createUpdates(options({
    catalog: [agent({ id: 'opencode', name: 'OpenCode', update: { kind: 'native' } })],
    detect: detectFrom({ opencode: { installed: true, version: '1.18.0', path: '/opt/tools/opencode' } }),
    runCommand: run,
    now: clock.now,
    fetchImpl,
  }));
  await updates.check();
  const result = await updates.install('opencode');
  assert.equal(result.ok, true);
  assert.equal(result.from, '1.18.0');
  assert.equal(result.to, '1.19.0');
  assert.deepEqual(result.commands, [
    { command: '/opt/tools/opencode', args: ['upgrade', '1.19.0', '--method', 'curl'] },
  ]);
  assert.equal(run.matching((call) => call.command === 'brew' || call.args.includes('npm')).length, 0);
});

/* ------------------------------------------------------- state and store */

test('state is safe when empty and returns deep clones', async () => {
  const clock = makeClock();
  const updates = createUpdates(options({
    catalog: [agent({ id: 'claude', update: { kind: 'npm', package: '@anthropic-ai/claude-code' } })],
    detect: detectFrom({ claude: { installed: true, version: '2.1.0', path: '/bin/claude' } }),
    runCommand: makeRunner(() => ({ stdout: '2.1.280' })),
    now: clock.now,
  }));
  assert.deepEqual(updates.state(), { checkedAt: null, agents: {} });

  const snapshot = await updates.check();
  snapshot.agents.claude.current = '9.9.9';
  snapshot.agents.claude.latest = '9.9.9';
  snapshot.agents.extra = { id: 'extra' };

  const again = updates.state();
  assert.equal(again.agents.claude.current, '2.1.0');
  assert.equal(again.agents.claude.latest, '2.1.280');
  assert.equal(again.agents.extra, undefined);
});

test('a store without an `updates` section falls back to memory and never throws', async () => {
  const clock = makeClock();
  const catalog = [agent({ id: 'claude', update: { kind: 'npm', package: '@anthropic-ai/claude-code' } })];
  const run = makeRunner((program, args) => (args[0] === 'view' ? { stdout: '2.1.280' } : undefined));
  const updates = createUpdates(options({
    catalog,
    detect: detectFrom({ claude: { installed: true, version: '2.1.0', path: '/bin/claude' } }),
    runCommand: run,
    now: clock.now,
    store: makeStrictStore(),
  }));
  const snapshot = await updates.check();
  assert.equal(snapshot.agents.claude.latest, '2.1.280');
  assert.equal(updates.state().agents.claude.updateAvailable, true);
  // The TTL still applies even though nothing could be persisted.
  clock.advance(1_000);
  await updates.check();
  assert.equal(run.matching((call) => call.args[0] === 'view').length, 1);
});

test('a store that knows the section keeps the snapshot and its TTL across instances', async () => {
  const clock = makeClock();
  const store = makeStore();
  const catalog = [agent({ id: 'claude', update: { kind: 'npm', package: '@anthropic-ai/claude-code' } })];
  const detect = detectFrom({ claude: { installed: true, version: '2.1.0', path: '/bin/claude' } });
  const first = createUpdates(options({
    catalog, detect, runCommand: makeRunner(() => ({ stdout: '2.1.280' })), now: clock.now, store,
  }));
  const snapshot = await first.check();
  assert.deepEqual(store.sections.get('updates'), snapshot);

  const second = createUpdates(options({
    catalog,
    detect,
    runCommand: makeRunner(() => assert.fail('the persisted snapshot is still fresh')),
    now: clock.now,
    store,
  }));
  assert.deepEqual(second.state(), snapshot);
  const cached = await second.check();
  assert.deepEqual(cached, snapshot);
});

test('install also works when the detector only offers snapshot()', async () => {
  const snapshotOnly = {
    async snapshot() {
      return { codex: { installed: true, version: '0.150.0', path: '/opt/tools/codex' } };
    },
  };
  const { updates } = installFixture({ detect: snapshotOnly });
  await updates.check();
  const result = await updates.install('codex');
  assert.equal(result.ok, true);
  assert.equal(result.to, '0.156.1');
  assert.equal(result.commands[0].command.endsWith('npm'), true);
});

test('a detector object with snapshot() answers the whole list in one pass', async () => {
  const clock = makeClock();
  const detector = detectorObject({
    claude: { installed: true, version: '2.1.0', path: '/bin/claude' },
    cline: { installed: true, version: '1.4.0', path: '/bin/cline' },
    codex: { installed: false },
  });
  const updates = createUpdates(options({
    catalog: [
      agent({ id: 'claude', update: { kind: 'npm', package: '@anthropic-ai/claude-code' } }),
      agent({ id: 'cline' }),
      agent({ id: 'codex', update: { kind: 'npm', package: '@openai/codex' } }),
    ],
    detect: detector,
    runCommand: makeRunner(() => ({ stdout: '2.1.280' })),
    now: clock.now,
  }));
  const snapshot = await updates.check();
  assert.equal(detector.snapshotCalls, 1);
  assert.deepEqual(Object.keys(snapshot.agents).sort(), ['claude', 'cline']);
});

test('nothing throws when the detector, the store and the feed all fail', async () => {
  const clock = makeClock();
  const updates = createUpdates(options({
    catalog: [
      agent({ id: 'claude', update: { kind: 'npm', package: '@anthropic-ai/claude-code' } }),
      agent({ id: 'codex', update: { kind: 'npm', package: '@openai/codex' } }),
    ],
    detect: () => {
      throw new Error('detector exploded');
    },
    runCommand: () => {
      throw new Error('spawn exploded');
    },
    now: clock.now,
    store: makeStrictStore(),
  }));
  const snapshot = await updates.check();
  assert.deepEqual(snapshot.agents, {});
  assert.ok(snapshot.checkedAt !== undefined);
  assert.deepEqual(updates.state().agents, {});
});
