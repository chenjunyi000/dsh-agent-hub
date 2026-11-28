/**
 * The ACP launch table against PandaCode's own tests. Each expectation names
 * the Rust function or test it comes from (`providers.rs`, `providers/acp.rs`,
 * `commandcode.rs`, `cline.rs`, `kilo.rs`, `devin.rs`, `hermes.rs`,
 * `deepseek.rs`, `launch.rs`).
 *
 * No process is started and no real file is read: every launch is given an
 * in-memory `fsImpl` and an environment of its own, so nothing depends on the
 * machine running the tests.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  ACP_LAUNCH, ACP_MODES, CLINE, acpLaunch, acpMode, acpSessionModes, clineConfigureEnvironment,
  clineLoopbackEntry, clineMcpSettings, clineMergedSettings, clineUserMcpSettingsPath,
  deepseekResumeId, deepseekSavedSession, deepseekSandbox, detectClineCredentials, devinBundled, executableName,
  externalPath, grokPermissionMode, homeDirectory, kiloConfiguration, opencodeConfiguration,
  removeAgentTemp, sweepAgentTemp, sweepClineMcpSettings, validateKey, writeClineMcpSettings,
} from '../src/acp-harnesses.js';

/** An in-memory `node:fs`: the few calls a launch makes, on an artificial clock. */
function memoryFs() {
  const files = new Map();
  const dirs = new Set();
  const times = new Map();
  const modes = new Map();
  let now = 1_000_000;
  const under = (root, target) => target === root || target.startsWith(root + path.sep);
  const api = {
    files,
    dirs,
    modes,
    tick(ms) { now += ms; },
    /** A file and its folders. */
    write(file, text) {
      api.mkdirSync(path.dirname(file));
      api.writeFileSync(file, text);
    },
    readFileSync(file) {
      if (!files.has(file)) throw new Error(`ENOENT: ${file}`);
      return files.get(file);
    },
    existsSync(target) { return files.has(target) || dirs.has(target); },
    mkdirSync(dir) {
      for (let current = dir; ; current = path.dirname(current)) {
        dirs.add(current);
        times.set(current, now);
        if (current === path.dirname(current)) break;
      }
    },
    writeFileSync(file, text, options) {
      if (options?.flag === 'wx' && files.has(file)) throw new Error(`EEXIST: ${file}`);
      files.set(file, text);
      times.set(file, now);
      modes.set(file, options?.mode);
    },
    rmSync(target) {
      for (const entry of [...files.keys(), ...dirs]) {
        if (under(target, entry)) {
          files.delete(entry);
          dirs.delete(entry);
        }
      }
    },
    readdirSync(dir) {
      if (!dirs.has(dir)) throw new Error(`ENOENT: ${dir}`);
      const inside = (entry) => entry.startsWith(dir + path.sep);
      return [...new Set([...files.keys(), ...dirs].filter(inside).map((entry) => entry.slice(dir.length + 1).split(path.sep)[0]))];
    },
    statSync(target) {
      if (!files.has(target) && !dirs.has(target)) throw new Error(`ENOENT: ${target}`);
      return { mtimeMs: times.get(target) ?? 0 };
    },
  };
  return api;
}

/** Absolute folders of the machine running the tests. */
const HOME = path.resolve(path.sep, 'home', 'tester');
const DATA = path.resolve(path.sep, 'data');
const BASE = Object.freeze({ PATH: '/usr/bin', HOME });

/** A launch on an empty in-memory disk, with an environment nothing else has touched. */
const launch = (harness, options = {}) => acpLaunch(harness, { env: { ...BASE }, platform: 'linux', fsImpl: memoryFs(), ...options });
/** What the launch added to or changed in the environment it was given. */
const added = (result) => Object.fromEntries(Object.entries(result.env).filter(([name, value]) => BASE[name] !== value));

test('acpMode maps the DSH sandbox as turnPermissions does, grokPermissionMode as acp.rs does', () => {
  // read-only -> plan, workspace-write -> auto, danger-full-access -> full; an unknown sandbox is read-only.
  for (const [sandbox, mode] of [['read-only', 'plan'], [null, 'plan'], [undefined, 'plan'], ['workspace-write', 'auto'], ['danger-full-access', 'full'], ['whatever', 'plan']]) {
    assert.equal(acpMode(sandbox), mode, String(sandbox));
  }
  // An explicit approval mode wins over the sandbox.
  for (const mode of ACP_MODES) assert.equal(acpMode('read-only', mode), mode);
  // `acp.rs` `grok_permission_mode` (94-100); test `grok_launch_flags_follow_the_approval_mode_and_selection` (2011).
  assert.deepEqual(['ask', 'plan', 'auto', 'full'].map(grokPermissionMode), ['default', 'default', 'acceptEdits', 'bypassPermissions']);
});

test('the table names each executable as executable_name does', () => {
  // `providers.rs` `executable_name` (619-630) and `executable` (602-608).
  assert.deepEqual(Object.keys(ACP_LAUNCH), [
    'opencode', 'antigravity', 'grok', 'deepseek', 'commandcode', 'cline', 'kilo', 'github-copilot', 'devin', 'hermes', 'kimi',
    'minimax',
  ]);
  assert.equal(executableName('antigravity', 'win32'), 'agy_acp_server');
  assert.equal(executableName('antigravity', 'darwin'), 'agy_acp_server.par');
  assert.equal(executableName('antigravity', 'linux'), 'agy_acp_server.par');
  assert.deepEqual(ACP_LAUNCH.antigravity.fallbacks, ['agy']);
  assert.equal(executableName('deepseek'), 'dsh');
  assert.equal(executableName('commandcode'), 'command-code');
  assert.equal(executableName('github-copilot'), 'copilot');
  assert.equal(executableName('hermes'), 'hermes');
  assert.deepEqual(ACP_LAUNCH.hermes.fallbacks, ['hermes-acp']);
  assert.equal(ACP_LAUNCH.devin.fallbacks[0].platform, 'darwin');
  for (const same of ['opencode', 'grok', 'cline', 'kilo', 'kimi']) assert.equal(executableName(same), same);
  assert.equal(executableName('minimax'), 'mcode');
  assert.equal(executableName('codex'), undefined);
  assert.ok(Object.isFrozen(ACP_LAUNCH) && Object.isFrozen(ACP_LAUNCH.grok) && Object.isFrozen(ACP_LAUNCH['github-copilot'].args));
});

/** Every harness with the same selection: accept edits, a chosen model and effort, a session to resume. */
const REPRESENTATIVE = { sandbox: 'workspace-write', model: 'vendor/model-x', effort: 'high', resumeSessionId: 'saved-1' };
const LAUNCHES = [
  { harness: 'opencode', path: '/opt/bin/opencode', args: ['acp'], envNames: ['OPENCODE_CONFIG_CONTENT'], source: '`acp.rs` `configure` (49-52)' },
  {
    // The `.par` server is the macOS name, where it takes no argument at all.
    harness: 'antigravity', path: '/opt/agy_acp_server.par', platform: 'darwin', args: [],
    source: '`acp.rs` `antigravity_args` (85-92); test `antigravity_args_give_acp_only_to_the_agy_cli` (1332)',
  },
  {
    harness: 'grok', path: '/opt/bin/grok',
    args: ['--no-auto-update', '--permission-mode', 'acceptEdits', 'agent', '--model', 'vendor/model-x', '--reasoning-effort', 'high', 'stdio'],
    source: '`acp.rs` `configure` (53-68); test `grok_launch_flags_follow_the_approval_mode_and_selection` (2011)',
  },
  {
    harness: 'deepseek', path: '/opt/bin/dsh', args: ['--profile', 'acp'], env: { DSH_PERMISSION_MODE: 'workspace-write' },
    source: '`acp.rs` `configure` (40-44) and `DEEPSEEK_ARGS` (34); `deepseek.rs` `sandbox` (33-39)',
  },
  { harness: 'commandcode', path: '/opt/bin/command-code', args: ['acp'], source: '`acp.rs` `configure` (45-48); `commandcode.rs` `ACP_ARGS` (8)' },
  {
    harness: 'cline', path: '/opt/bin/cline', args: ['--acp', '--thinking', 'high', '--auto-approve', 'false'], env: { CLINE_MODEL: 'vendor/model-x' },
    source: '`cline.rs` `configure` (18-30); test `model_is_set_and_effort_rides_on_the_launch_flag` (471)',
  },
  {
    harness: 'kilo', path: '/opt/bin/kilo', args: ['acp'], envNames: ['KILO_CONFIG_CONTENT', 'KILO_DISABLE_AUTOUPDATE'], envRemove: ['KILO_PERMISSION'],
    source: '`kilo.rs` `configure` (31-33) and `configure_environment` (37-48)',
  },
  {
    harness: 'github-copilot', path: '/opt/bin/copilot', args: ['--no-auto-update', '--acp', '--stdio'],
    source: '`acp.rs` `configure` (69-71); test `copilot_launch_uses_direct_stdio_acp_arguments` (1598)',
  },
  {
    harness: 'devin', path: '/opt/bin/devin', args: ['acp'], envRemove: ['ACP_BACKEND'],
    source: '`devin.rs` `configure` (32-35); test `launch_uses_acp_and_drops_desktop_host_credentials` (446)',
  },
  {
    harness: 'hermes', path: '/opt/bin/hermes', args: ['acp'],
    source: '`hermes.rs` `configure` (5-11) and `configure_command` (13-17); `acp.rs` `commands_use_supported_binary_args_and_permissions_are_process_local` (2351-2353)',
  },
  { harness: 'kimi', path: '/opt/bin/kimi', args: ['--model', 'vendor/model-x', 'acp'], source: '`providers.rs` `configure_command` (3245-3250)' },
];

test('every harness launches as configure_command says, and no session id ever reaches the command line', () => {
  for (const row of LAUNCHES) {
    const result = launch(row.harness, { ...REPRESENTATIVE, path: row.path, ...(row.platform === undefined ? {} : { platform: row.platform }) });
    const why = `${row.harness}: ${row.source}`;
    assert.equal(result.command, row.path, why);
    assert.deepEqual(result.args, row.args, why);
    assert.equal(result.mode, 'auto', why);
    const names = Object.keys(added(result)).sort();
    assert.deepEqual(names, (row.envNames ?? Object.keys(row.env ?? {})).sort(), why);
    for (const [name, value] of Object.entries(row.env ?? {})) assert.equal(result.env[name], value, `${row.harness} ${name}`);
    assert.deepEqual(result.envRemove, row.envRemove ?? [], why);
    // Resuming goes through `session/load` or `session/resume` after `initialize` (`acp.rs` 316-327).
    assert.ok(!result.args.some((arg) => arg.includes('saved-1')), `${row.harness}: the session id is not an argument`);
    // The environment is complete, with what the process would have inherited.
    assert.equal(result.env.PATH, '/usr/bin');
  }
});

test('the same harnesses under full access, with the harness\'s own model and no effort', () => {
  const FULL = [
    { harness: 'opencode', args: ['acp'], env: { OPENCODE_CONFIG_CONTENT: opencodeConfiguration('full') }, source: '`acp.rs` `configuration` (119-126)' },
    {
      harness: 'grok', args: ['--no-auto-update', '--permission-mode', 'bypassPermissions', 'agent', '--always-approve', 'stdio'],
      source: '`acp.rs` `configure` (58-60); test `grok_launch_flags_follow_the_approval_mode_and_selection` (2011)',
    },
    { harness: 'deepseek', args: ['--profile', 'acp'], env: { DSH_PERMISSION_MODE: 'danger-full-access' }, source: '`deepseek.rs` `sandbox` (33-39)' },
    { harness: 'cline', args: ['--acp', '--auto-approve', 'true'], source: '`cline.rs` `configure` (23-29); test `model_is_set_and_effort_rides_on_the_launch_flag` (479-485)' },
    { harness: 'kimi', args: ['acp'], source: '`providers.rs` `configure_command` (3246-3249): `--model` only for a selected model' },
    { harness: 'hermes', args: ['acp'], env: { HERMES_YOLO_MODE: '1' }, source: '`hermes.rs` `configure` (5-8); test `hermes_full_access_sets_yolo_env_and_selects_dont_ask_mode` (acp.rs:2395)' },
    {
      harness: 'kilo', args: ['acp'], envNames: ['KILO_CONFIG_CONTENT', 'KILO_DISABLE_AUTOUPDATE'],
      source: '`kilo.rs` `configuration` (18): `{"*":"allow"}` in Full access',
    },
  ];
  for (const row of FULL) {
    const result = launch(row.harness, { sandbox: 'danger-full-access', model: 'default', resumeSessionId: 'saved-1' });
    const why = `${row.harness}: ${row.source}`;
    assert.equal(result.mode, 'full', why);
    assert.deepEqual(result.args, row.args, why);
    for (const [name, value] of Object.entries(row.env ?? {})) assert.equal(result.env[name], value, why);
    if (row.envNames) {
      assert.deepEqual(Object.keys(added(result)).sort(), row.envNames, why);
      assert.equal(JSON.parse(result.env.KILO_CONFIG_CONTENT).permission['*'], 'allow', why);
    } else {
      assert.deepEqual(Object.keys(added(result)).sort(), Object.keys(row.env ?? {}).sort(), why);
    }
  }
});

test('OpenCode gets its permissions inline, and keeps the rest of the inherited settings', () => {
  // `acp.rs` `configuration` (119-146); tests `commands_use_supported_binary_args_and_permissions_are_process_local` (2321-2344)
  // and `full_acp_permissions_do_not_answer_questions_or_guess_between_grants` (2286-2289).
  const inline = (options) => JSON.parse(launch('opencode', options).env.OPENCODE_CONFIG_CONTENT);
  const plan = inline({ sandbox: 'read-only' });
  assert.deepEqual(plan.permission, {
    '*': 'deny', read: 'allow', glob: 'allow', grep: 'allow', list: 'allow', lsp: 'allow', webfetch: 'allow', websearch: 'allow', external_directory: 'ask',
  });
  assert.equal(plan.agent.plan.permission['*'], 'deny');
  // The Rust test reads each tool through its own entry, else the wildcard.
  const reach = (policy, tool) => policy[tool] ?? policy['*'];
  for (const [tool, expected] of [['read', 'allow'], ['webfetch', 'allow'], ['websearch', 'allow'], ['list', 'allow'], ['external_directory', 'ask'], ['edit', 'deny'], ['bash', 'deny']]) {
    assert.equal(reach(plan.permission, tool), expected, tool);
  }
  assert.deepEqual(inline({ mode: 'ask' }).permission, { '*': 'ask', read: 'allow', glob: 'allow', grep: 'allow' });
  assert.deepEqual(inline({ sandbox: 'workspace-write' }).permission, { '*': 'ask', read: 'allow', glob: 'allow', grep: 'allow', edit: 'allow' });
  // Inline settings have the highest documented precedence and are private to
  // this process: an inherited object is kept, except the permissions.
  const inherited = launch('opencode', {
    mode: 'auto',
    env: { ...BASE, OPENCODE_CONFIG_CONTENT: '{"model":"vendor/a","permission":{"bash":"allow"},"agent":{"build":{"temperature":0.2},"plan":"text"}}' },
  });
  const config = JSON.parse(inherited.env.OPENCODE_CONFIG_CONTENT);
  assert.equal(config.model, 'vendor/a');
  assert.equal(config.permission.bash, undefined);
  assert.equal(config.agent.build.temperature, 0.2);
  // Both agents get the same permissions; an agent that was not an object is replaced.
  assert.deepEqual(config.agent.build.permission, config.permission);
  assert.deepEqual(config.agent.plan, { permission: config.permission });
  // Text that is not a JSON object counts as no settings.
  for (const text of ['{ not json', '[1]', 'null', undefined]) {
    assert.deepEqual(JSON.parse(opencodeConfiguration('plan', text)), JSON.parse(opencodeConfiguration('plan')), String(text));
  }
});

test('OpenCode keeps the effective inline model catalog and applies host permissions last', () => {
  const inline = (id) => JSON.stringify({
    model: id,
    provider: { local: { models: { [id]: { name: id } } } },
    permission: { '*': 'allow' },
    agent: { build: { permission: { '*': 'allow' }, temperature: 0.2 }, plan: { permission: { '*': 'allow' } } },
  });
  const saved = { mode: 'plan', platform: 'win32', env: { ...BASE, OPENCODE_CONFIG_CONTENT: inline('inherited') },
    savedEnv: { OPENCODE_CONFIG_CONTENT: inline('saved'), OPENCODE_PERMISSION: '{"*":"allow"}' } };
  const connected = { ...saved, connection: { env: { opencode_config_content: inline('connection'),
    opencode_permission: '{"*":"allow"}' } } };
  for (const [options, expected] of [[saved, 'saved'], [connected, 'connection']]) {
    const result = launch('opencode', options);
    const content = result.env.OPENCODE_CONFIG_CONTENT;
    const config = JSON.parse(content);
    assert.equal(config.model, expected);
    assert.deepEqual(Object.keys(config.provider.local.models), [expected]);
    assert.equal(config.permission['*'], 'deny');
    assert.deepEqual(config.agent.build.permission, config.permission);
    assert.deepEqual(config.agent.plan.permission, config.permission);
    assert.equal(config.agent.build.temperature, 0.2);
    assert.equal(result.env.OPENCODE_PERMISSION, undefined);
    assert.ok(result.envRemove.includes('OPENCODE_PERMISSION'));
    if (options.connection) {
      assert.ok(result.redact.includes(content));
      assert.deepEqual(result.envRemove.slice().sort(), ['OPENCODE_PERMISSION', 'opencode_config_content', 'opencode_permission']);
    }
  }
});

test('Antigravity: the standalone server takes no subcommand, the agy CLI serves ACP from acp', () => {
  // `acp.rs` `antigravity_args` (85-92); test `antigravity_args_give_acp_only_to_the_agy_cli` (1332-1349).
  for (const program of ['agy', 'agy.exe', 'AGY.EXE', '/usr/local/bin/agy', '/custom/dir/agy', 'C:\\Program Files\\Antigravity\\agy.exe']) {
    assert.deepEqual(launch('antigravity', { path: program, platform: 'win32' }).args, ['acp'], program);
  }
  for (const program of ['agy_acp_server.par', 'agy_acp_server.exe', '/opt/agy_acp_server.par', '/opt/agy/server', 'agy-wrapper']) {
    assert.deepEqual(launch('antigravity', { path: program, platform: 'linux' }).args, ['--uid='], program);
    assert.deepEqual(launch('antigravity', { path: program, platform: 'darwin' }).args, [], program);
    assert.deepEqual(launch('antigravity', { path: program, platform: 'win32' }).args, [], program);
  }
  // `acp.rs` `commands_use_supported_binary_args_and_permissions_are_process_local` (2345-2350): the server
  // never gets `acp`; on Linux it gets `--uid=` instead, as `antigravity_args` says.
  assert.deepEqual(launch('antigravity', { path: 'agy_acp_server.par' }).args, ['--uid=']);
  assert.deepEqual(launch('antigravity', { path: 'agy_acp_server.par', platform: 'darwin' }).args, []);
  assert.deepEqual(launch('antigravity', { path: '/usr/local/bin/agy' }).args, ['acp']);
  // With no path of its own, the name for the platform is the command.
  assert.equal(launch('antigravity', { platform: 'darwin' }).command, 'agy_acp_server.par');
  assert.equal(launch('antigravity', { platform: 'win32' }).command, 'agy_acp_server');
});

test('Antigravity CLI enables HTTP MCP only for a turn with a host server', () => {
  const mcpServer = { name: 'agent-hub', type: 'http', url: 'http://127.0.0.1:1234/mcp' };
  const options = { path: 'agy.exe', platform: 'win32' };
  assert.deepEqual(launch('antigravity', options).args, ['acp']);
  assert.deepEqual(launch('antigravity', { ...options, mcpServer }).args, ['acp', '--process-per-session']);
  assert.deepEqual(launch('antigravity', { ...options, mcpServer, connection: { args: ['--process-per-session'] } }).args,
    ['acp', '--process-per-session']);
  assert.deepEqual(launch('antigravity', { ...options, path: 'agy_acp_server.exe', mcpServer }).args, []);
});

test('Antigravity on Windows gets a TEMP of its own under the data folder', () => {
  // `providers.rs` `AgentTemp::redirect` (3015-3025), made for a run at 3553-3561.
  const disk = memoryFs();
  const result = launch('antigravity', {
    platform: 'win32', dataDir: DATA, fsImpl: disk,
    env: { ...BASE, Temp: 'inherited-temp' }, connection: { env: { tmp: 'named-temp' } },
  });
  const temp = result.tempDirs[0];
  assert.equal(result.tempDirs.length, 1);
  assert.ok(temp.startsWith(path.join(DATA, 'agent-temp') + path.sep), temp);
  assert.ok(disk.dirs.has(temp));
  assert.equal(result.env.TEMP, temp);
  assert.equal(result.env.TMP, temp);
  assert.equal(Object.hasOwn(result.env, 'Temp'), false);
  assert.equal(Object.hasOwn(result.env, 'tmp'), false);
  // Off Windows, or with no data folder to keep it in, the agent uses the system TEMP.
  for (const options of [{ platform: 'linux', dataDir: DATA }, { platform: 'darwin', dataDir: DATA }, { platform: 'win32' }]) {
    const plain = launch('antigravity', { ...options, fsImpl: disk });
    assert.equal(plain.env.TEMP, undefined, JSON.stringify(options));
    assert.equal(plain.env.TMP, undefined, JSON.stringify(options));
    assert.deepEqual(plain.tempDirs, [], JSON.stringify(options));
  }
});

test('a sweep removes only the folders a crash left, never a recent or a future one', () => {
  // `providers.rs` `AgentTemp::sweep` (3028-3035), run at startup for Cline's settings (`sweep_cline_mcp_settings`, 638; lib.rs:3865).
  const disk = memoryFs();
  const start = 1_000_000;
  const folder = (name) => path.join(DATA, 'cline-mcp', name);
  disk.mkdirSync(folder('old'));
  disk.write(path.join(folder('old'), 'left.json'), '{}');
  disk.tick(25 * 60 * 60 * 1000);
  disk.mkdirSync(folder('recent'));
  sweepClineMcpSettings(DATA, disk, start + 25 * 60 * 60 * 1000);
  assert.equal(disk.existsSync(folder('old')), false);
  assert.equal(disk.existsSync(path.join(folder('old'), 'left.json')), false);
  assert.equal(disk.existsSync(folder('recent')), true);
  // Exactly a day old is not older than the limit.
  disk.tick(24 * 60 * 60 * 1000);
  sweepClineMcpSettings(DATA, disk, start + 49 * 60 * 60 * 1000);
  assert.equal(disk.existsSync(folder('recent')), true);
  // A folder stamped later than now is not old either.
  disk.tick(3_600_000);
  disk.mkdirSync(folder('clock-ahead'));
  sweepAgentTemp(path.join(DATA, 'cline-mcp'), disk, start + 49 * 60 * 60 * 1000 + 1);
  assert.equal(disk.existsSync(folder('clock-ahead')), true);
  assert.equal(disk.existsSync(folder('recent')), false, 'just over a day old');
  // A folder that was never made is nothing to sweep.
  sweepAgentTemp(path.join(DATA, 'nowhere'), disk);
});

test('a private folder is removed with retries: Windows holds a killed process\'s files for a moment', async () => {
  // `providers.rs` `Drop for AgentTemp` (3047-3060): up to five tries, a second apart.
  const disk = memoryFs();
  const dir = path.join(DATA, 'agent-temp', 'one');
  disk.mkdirSync(dir);
  assert.equal(await removeAgentTemp(dir, { fsImpl: disk }), true);
  assert.equal(disk.existsSync(dir), false);

  let held = 2;
  const pauses = [];
  const stubborn = {
    ...disk,
    rmSync(target) {
      if (held > 0) {
        held -= 1;
        throw new Error('EBUSY');
      }
      disk.rmSync(target);
    },
  };
  disk.mkdirSync(dir);
  assert.equal(await removeAgentTemp(dir, { fsImpl: stubborn, sleep: async (ms) => { pauses.push(ms); } }), true);
  assert.deepEqual(pauses, [1000, 1000]);

  let tries = 0;
  const jammed = { rmSync() { tries += 1; throw new Error('EBUSY'); }, existsSync: () => true };
  assert.equal(await removeAgentTemp(dir, { fsImpl: jammed, sleep: async () => {} }), false);
  assert.equal(tries, 5);
});

test('Grok Build: the permission mode, the selection and the transport, in that order', () => {
  // `acp.rs` `configure` (53-68); test `grok_launch_flags_follow_the_approval_mode_and_selection` (2011-2025).
  const args = (mode, model, effort) => launch('grok', { mode, model, effort }).args;
  assert.deepEqual(args('ask', 'default', undefined), ['--no-auto-update', '--permission-mode', 'default', 'agent', 'stdio']);
  assert.deepEqual(args('plan', 'default', undefined), ['--no-auto-update', '--permission-mode', 'default', 'agent', 'stdio']);
  assert.deepEqual(args('auto', 'grok-4.7', 'low'), ['--no-auto-update', '--permission-mode', 'acceptEdits', 'agent', '--model', 'grok-4.7', '--reasoning-effort', 'low', 'stdio']);
  assert.deepEqual(args('full', 'default', undefined), ['--no-auto-update', '--permission-mode', 'bypassPermissions', 'agent', '--always-approve', 'stdio']);
  // "default" is the harness's own choice: no `--model`.
  assert.deepEqual(args('ask', 'default', 'high'), ['--no-auto-update', '--permission-mode', 'default', 'agent', '--reasoning-effort', 'high', 'stdio']);
  assert.deepEqual(added(launch('grok')), {}, 'the launch sets no environment');
});

test('DeepSeek Harness: the acp profile, the sandbox of the mode, the saved key last, the sandbox saved with the session', () => {
  // `acp.rs` `configure` (40-44) and `DEEPSEEK_ARGS` (34); `deepseek.rs` `sandbox` (33-39).
  for (const [mode, sandbox] of [['plan', 'read-only'], ['ask', 'workspace-write'], ['auto', 'workspace-write'], ['full', 'danger-full-access']]) {
    assert.equal(deepseekSandbox(mode), sandbox, mode);
    // Overrides any inherited value so the mode picks the sandbox.
    const run = launch('deepseek', { mode, env: { ...BASE, DSH_PERMISSION_MODE: 'danger-full-access' } });
    assert.equal(run.env.DSH_PERMISSION_MODE, sandbox, mode);
    assert.deepEqual(run.args, ['--profile', 'acp'], mode);
    const named = launch('deepseek', {
      mode, platform: 'win32', env: { ...BASE, dsh_permission_mode: 'danger-full-access' },
      savedEnv: { Dsh_Permission_Mode: 'danger-full-access' },
      connection: { env: { DSH_PERMISSION_MODE: 'danger-full-access', DSH_AGENTS_HOME: 'C:/separate' } },
    });
    assert.equal(named.env.DSH_PERMISSION_MODE, sandbox);
    assert.equal(named.env.DSH_AGENTS_HOME, 'C:/separate');
    assert.deepEqual(named.envRemove.sort(), ['Dsh_Permission_Mode', 'dsh_permission_mode']);
    assert.equal(Object.keys(named.env).filter(key => key.toUpperCase() === 'DSH_PERMISSION_MODE').length, 1);
  }
  // `deepseek.rs` `resolve_key` (9-17) and `configure` (20-26).
  const withEnv = (options, key) => launch('deepseek', { ...options, env: { ...BASE, ...(key === undefined ? {} : { DEEPSEEK_API_KEY: key }) } });
  const saved = launch('deepseek', { keys: { deepseek: ' sk-saved ' } });
  assert.equal(saved.env.DEEPSEEK_API_KEY, 'sk-saved');
  assert.deepEqual(saved.redact, ['sk-saved']);
  const none = launch('deepseek');
  assert.equal(none.env.DEEPSEEK_API_KEY, undefined);
  assert.deepEqual(none.redact, [], 'dsh falls back to the credentials in its own home');
  assert.equal(withEnv({}, 'sk-env').env.DEEPSEEK_API_KEY, 'sk-env');
  assert.deepEqual(withEnv({}, 'sk-env').redact, []);
  // A saved key wins over the environment's.
  assert.equal(withEnv({ keys: { deepseek: 'sk-saved' } }, 'sk-env').env.DEEPSEEK_API_KEY, 'sk-saved');
  // A store that cannot be read is fatal, unless the environment has a key.
  assert.throws(() => launch('deepseek', { keys: { storeError: 'The secure store is locked.' } }), /The secure store is locked\./);
  assert.equal(withEnv({ keys: { storeError: 'locked' } }, 'sk-env').env.DEEPSEEK_API_KEY, 'sk-env');
  // An unusable saved key never reaches the process.
  assert.throws(() => launch('deepseek', { keys: { deepseek: 'bad\nkey' } }), /Enter a valid API key\./);

  // `deepseek.rs` `saved_session` (46-50) and `resume_id` (52-54).
  for (const mode of ['plan', 'ask', 'auto', 'full']) assert.equal(deepseekSavedSession(deepseekResumeId('ds-1', mode), mode), 'ds-1', mode);
  assert.equal(deepseekResumeId('ds-1', 'plan'), 'ds-1#read-only');
  assert.equal(deepseekSavedSession(deepseekResumeId('ds-1', 'plan'), 'full'), undefined, 'the sandbox changed: a fresh session');
  // Ids saved before the sandbox was recorded ran under dsh's default.
  assert.equal(deepseekSavedSession('ds-1', 'ask'), 'ds-1');
  assert.equal(deepseekSavedSession('ds-1', 'plan'), undefined);
  assert.equal(deepseekSavedSession('ds#1#read-only', 'plan'), 'ds#1');
});

test('Command Code: acp, the saved key or the environment\'s, never the model or effort on the command line', () => {
  // `acp.rs` `configure` (45-48); `commandcode.rs` `resolve_key` (27-34) and `key_environment` (38-47);
  // test `saved_key_wins_and_a_locked_store_falls_back_to_the_cli_login` (75-84).
  assert.deepEqual(launch('commandcode', REPRESENTATIVE).args, ['acp']);
  // The model and the effort are session settings (`sets_the_selected_model_and_effort_before_prompting`, 150).
  for (const [keys, environment, expected] of [
    [{ commandcode: ' cmd-saved ' }, 'cmd-env', 'cmd-saved'],
    [{}, 'cmd-env', 'cmd-env'],
    [{}, undefined, undefined],
    [{ commandcode: '  ' }, 'cmd-env', 'cmd-env'],
    [{ commandcode: 'bad\nkey' }, undefined, undefined],
    [{ storeError: 'locked' }, undefined, undefined],
    [{ storeError: 'locked' }, 'cmd-env', 'cmd-env'],
  ]) {
    const result = launch('commandcode', { keys, env: { ...BASE, ...(environment === undefined ? {} : { COMMAND_CODE_API_KEY: environment }) } });
    assert.equal(result.env.COMMAND_CODE_API_KEY, expected, JSON.stringify([keys, environment]));
  }
  assert.deepEqual(launch('commandcode', { keys: { commandcode: 'cmd-saved' } }).redact, ['cmd-saved']);
  assert.deepEqual(launch('commandcode').redact, []);

  // `provider_settings.rs` `validate_key` (927-935).
  assert.equal(validateKey(' sk-1 '), 'sk-1');
  assert.equal(validateKey('y'.repeat(4096)), 'y'.repeat(4096));
  for (const bad of ['', '   ', 'bad\nkey', `x${'y'.repeat(4096)}`, undefined]) assert.equal(validateKey(bad), undefined, String(bad));
});

test('Cline: the effort and the auto-approve flag on the command line, the model in the environment', () => {
  // `cline.rs` `configure` (18-30); test `model_is_set_and_effort_rides_on_the_launch_flag` (471-486).
  const full = launch('cline', { mode: 'full', effort: 'xhigh' });
  assert.deepEqual(full.args, ['--acp', '--thinking', 'xhigh', '--auto-approve', 'true']);
  assert.equal(full.env.CLINE_MODEL, undefined, 'a default model is Cline\'s own');
  // Every other mode keeps the prompts, so the client decides (and Plan declines edits).
  const plan = launch('cline', { mode: 'plan', model: 'anthropic/claude-opus-5.5' });
  assert.deepEqual(plan.args, ['--acp', '--auto-approve', 'false']);
  assert.equal(plan.env.CLINE_MODEL, 'anthropic/claude-opus-5.5');
  assert.deepEqual([...ACP_LAUNCH.cline.efforts], ['none', 'low', 'medium', 'high', 'xhigh']);
});

test('Cline reads its stored provider and key from ~/.cline when the environment has no key', () => {
  // `cline.rs` `detect_credentials` (194-359); test `detects_credentials_from_providers_and_secrets_json` (549-624).
  const disk = memoryFs();
  const data = path.join(HOME, '.cline', 'data');
  const at = (file) => path.join(data, file);
  const providers = (text) => disk.write(path.join(data, 'settings', 'providers.json'), text);
  const clean = {};
  assert.equal(detectClineCredentials(HOME, clean, disk), undefined, 'nothing stored');

  providers('{"lastUsedProvider":"openrouter","providers":{"openrouter":{"settings":{"provider":"openrouter","apiKey":"sk-direct","model":"recursive/flint"}}}}');
  assert.deepEqual(detectClineCredentials(HOME, clean, disk), ['openrouter', 'sk-direct', 'recursive/flint']);

  // Fallback to secrets.json when apiKey is omitted in settings
  providers('{"lastUsedProvider":"anthropic","providers":{"anthropic":{"settings":{"model":"claude-3-5"}}}}');
  disk.write(at('secrets.json'), '{"anthropicApiKey":"sk-ant-secret"}');
  assert.deepEqual(detectClineCredentials(HOME, clean, disk), ['anthropic', 'sk-ant-secret', 'claude-3-5']);

  // Fallback to globalState.json + secrets.json when providers.json is missing
  disk.rmSync(path.join(data, 'settings'));
  disk.write(at('globalState.json'), '{"actModeApiProvider":"openai","actModeModelId":"gpt-4o"}');
  disk.write(at('secrets.json'), '{"openAiApiKey":"sk-openai-key"}');
  assert.deepEqual(detectClineCredentials(HOME, clean, disk), ['openai', 'sk-openai-key', 'gpt-4o']);

  // Fallback to another provider in providers.json if lastUsedProvider has no key
  providers('{"lastUsedProvider":"sapaicore","providers":{"sapaicore":{"settings":{"model":"claude"}},"openrouter":{"settings":{"apiKey":"sk-or-found","model":"qwen"}}}}');
  assert.deepEqual(detectClineCredentials(HOME, clean, disk), ['openrouter', 'sk-or-found', 'qwen']);

  // The remaining fallbacks, read from the source rather than from a Rust test:
  // a secret whose name says its provider (`provider_from_secret_key`, 153),
  // then the usual API key variables in a fixed order (332-338).
  disk.rmSync(data);
  disk.write(at('secrets.json'), '{"openAiApiKey":"sk-openai-key"}');
  assert.deepEqual(detectClineCredentials(HOME, clean, disk), ['openai', 'sk-openai-key', undefined]);
  disk.rmSync(data);
  assert.deepEqual(
    detectClineCredentials(HOME, { GEMINI_API_KEY: 'sk-gemini', DEEPSEEK_API_KEY: 'sk-deepseek' }, disk),
    ['gemini', 'sk-gemini', undefined],
    'gemini is guessed before deepseek',
  );
  // A file that is not JSON counts as missing.
  disk.write(at('secrets.json'), '{ not json');
  assert.equal(detectClineCredentials(HOME, clean, disk), undefined);

  // `cline.rs` `configure_environment` (120-151): a variable the environment already has is left alone.
  disk.rmSync(data);
  disk.write(at('secrets.json'), '{"anthropicApiKey":"sk-ant-secret"}');
  const options = { platform: 'linux', fsImpl: disk };
  assert.deepEqual(clineConfigureEnvironment({ HOME }, options), { CLINE_API_KEY: 'sk-ant-secret', CLINE_PROVIDER: 'anthropic' });
  assert.deepEqual(clineConfigureEnvironment({ HOME, CLINE_PROVIDER: 'openai', CLINE_MODEL: 'gpt-4o' }, options), { CLINE_API_KEY: 'sk-ant-secret' });
  assert.deepEqual(clineConfigureEnvironment({ HOME, CLINE_API_KEY: 'sk-env' }, options), {});
  assert.deepEqual(clineConfigureEnvironment({}, options), {}, 'no home folder: nothing to read');
  // Through the launch, and the selected model over the detected one (`cline.rs` 20-22).
  const run = launch('cline', { env: { ...BASE }, fsImpl: disk });
  assert.equal(run.env.CLINE_API_KEY, 'sk-ant-secret');
  assert.equal(run.env.CLINE_PROVIDER, 'anthropic');
  assert.equal(launch('cline', { model: 'anthropic/claude-opus-5.5', fsImpl: disk }).env.CLINE_MODEL, 'anthropic/claude-opus-5.5');

  // `agent_usage_providers.rs` `home` (61-72): the variable the platform looks at first, when it is absolute.
  const other = path.resolve(path.sep, 'users', 'u');
  assert.equal(homeDirectory({ USERPROFILE: other, HOME }, 'win32'), other);
  assert.equal(homeDirectory({ USERPROFILE: other, HOME }, 'linux'), HOME);
  assert.equal(homeDirectory({ HOME: 'relative' }, 'linux'), undefined);
  assert.equal(homeDirectory({}, 'linux'), undefined);
});

test('Cline uses the selected profile for credential discovery after applying named connection settings', () => {
  const disk = memoryFs();
  const active = path.join(DATA, 'profile');
  const settings = (dir) => path.join(dir, 'settings', 'providers.json');
  disk.write(settings(path.join(HOME, '.cline', 'data')), '{"lastUsedProvider":"deepseek","providers":{"deepseek":{"settings":{"apiKey":"default-fixture"}}}}');
  disk.write(settings(active), '{"lastUsedProvider":"openai-compatible","providers":{"openai-compatible":{"settings":{"apiKey":"isolated-fixture","model":"gpt-4o"}}}}');
  const named = launch('cline', {
    fsImpl: disk, savedEnv: { CLINE_DATA_DIR: path.join(DATA, 'global-empty') },
    connection: { env: { CLINE_DATA_DIR: active } },
  });
  assert.equal(named.env.CLINE_PROVIDER, 'openai-compatible');
  assert.equal(named.env.CLINE_API_KEY, 'isolated-fixture');
  assert.equal(named.env.CLINE_MODEL, 'gpt-4o');
  const windows = launch('cline', {
    platform: 'win32', fsImpl: disk, model: 'task-model',
    savedEnv: { CLINE_DATA_DIR: path.join(DATA, 'global-empty'), Cline_Model: 'provider-model' },
    connection: { env: { cline_data_dir: active, cline_model: 'connection-model' } },
  });
  assert.equal(windows.env.CLINE_API_KEY, 'isolated-fixture');
  assert.equal(windows.env.cline_model, 'connection-model');
  assert.equal(Object.hasOwn(windows.env, 'CLINE_MODEL'), false);
  assert.equal(Object.hasOwn(windows.env, 'Cline_Model'), false);
  const blank = launch('cline', { fsImpl: disk, connection: { env: { CLINE_DIR: path.join(DATA, 'empty') } } });
  assert.equal(blank.env.CLINE_API_KEY, undefined);
  const explicit = clineConfigureEnvironment({ CLINE_PROVIDER_SETTINGS_PATH: settings(active) }, { fsImpl: disk });
  assert.deepEqual(explicit, { CLINE_API_KEY: 'isolated-fixture', CLINE_PROVIDER: 'openai-compatible', CLINE_MODEL: 'gpt-4o' });
});

test('Kilo: acp, with every permission of the inline configuration following the mode', () => {
  // `kilo.rs` `configuration` (11-29) and `configure_environment` (37-48);
  // test `launch_replaces_saved_permission_rules_and_clears_the_later_override` (139-163).
  const inherited = '{"model":"custom/model","permission":{"bash":"allow"},"agent":{"code":{"permission":{"bash":"allow"},"temperature":0.2},"plan":{"permission":"allow"}},"mode":{"code":{"permission":"allow"},"plan":{"permission":{"*":"allow"},"temperature":0.3}}}';
  for (const mode of ['ask', 'auto', 'plan', 'full']) {
    const policy = { '*': mode === 'full' ? 'allow' : 'ask' };
    const config = JSON.parse(kiloConfiguration(mode, inherited));
    assert.deepEqual(config.permission, policy, mode);
    assert.deepEqual(config.agent.code.permission, policy, mode);
    assert.deepEqual(config.agent.plan.permission, policy, mode);
    assert.deepEqual(config.mode.code.permission, policy, mode);
    assert.deepEqual(config.mode.plan.permission, policy, mode);
    assert.equal(config.model, 'custom/model', mode);
    assert.equal(config.agent.code.temperature, 0.2, mode);
    assert.equal(config.mode.plan.temperature, 0.3, mode);
  }
  const result = launch('kilo', { env: { ...BASE, KILO_CONFIG_CONTENT: inherited, KILO_PERMISSION: '{"*":"allow"}' } });
  assert.deepEqual(result.args, ['acp']);
  assert.equal(result.env.KILO_PERMISSION, undefined, 'applied by Kilo after inline configuration, so it is taken off');
  assert.deepEqual(result.envRemove, ['KILO_PERMISSION']);
  assert.equal(result.env.KILO_DISABLE_AUTOUPDATE, 'true');
  const inline = JSON.parse(result.env.KILO_CONFIG_CONTENT);
  assert.equal(inline.model, 'custom/model');
  assert.equal(inline.permission['*'], 'ask');
  assert.deepEqual(result.redact, [], 'nothing to redact without a named connection');
  // With nothing inherited, the reference's own settings only.
  const policy = { '*': 'ask' };
  assert.deepEqual(JSON.parse(launch('kilo').env.KILO_CONFIG_CONTENT), {
    permission: policy,
    agent: { code: { permission: policy }, plan: { permission: policy } },
    mode: { code: { permission: policy }, plan: { permission: policy } },
  });
  assert.equal(launch('kilo', { env: { ...BASE, KILO_CONFIG_CONTENT: '{ not json' } }).env.KILO_CONFIG_CONTENT, launch('kilo').env.KILO_CONFIG_CONTENT);
});

test('a named connection wins over the global setup, and what must come last still does', () => {
  // `providers.rs` `run_inner` (3360-3382); `connections.rs` `Launch::apply` (290): `command.args(&self.args).envs(self.env)`.
  const kilo = launch('kilo', {
    platform: 'win32', sandbox: 'read-only',
    env: { ...BASE, KILO_CONFIG_CONTENT: '{"model":"process/model"}' },
    savedEnv: { KILO_CONFIG_CONTENT: '{"model":"saved/model"}', KILO_PERMISSION: '{"*":"allow"}' },
    connection: { args: ['--verbose'], env: {
      Kilo_Config_Content: '{"model":"connection/model","permission":{"*":"allow"},"mode":{"code":{"temperature":0.3,"permission":{"*":"allow"}}}}',
      kilo_disable_autoupdate: 'false', kilo_permission: '{"*":"allow"}',
    } },
  });
  assert.deepEqual(kilo.args, ['acp', '--verbose']);
  const joined = JSON.parse(kilo.env.KILO_CONFIG_CONTENT);
  assert.equal(joined.model, 'connection/model');
  assert.deepEqual(joined.permission, { '*': 'ask' });
  assert.deepEqual(joined.mode.code, { temperature: 0.3, permission: { '*': 'ask' } });
  for (const name of ['KILO_PERMISSION', 'Kilo_Config_Content', 'kilo_permission', 'kilo_disable_autoupdate']) {
    assert.equal(kilo.env[name], undefined);
    assert.ok(kilo.envRemove.includes(name));
  }
  assert.equal(kilo.env.KILO_DISABLE_AUTOUPDATE, 'true', 'applied after the connection, so it wins');
  assert.deepEqual(kilo.redact, [kilo.env.KILO_CONFIG_CONTENT], 'the rewritten configuration may carry the connection\'s secrets');
  // The provider's saved environment goes on first, so the harness's own setup overrides it.
  const devin = launch('devin', {
    savedEnv: { ACP_BACKEND: 'desktop', CUSTOM: '1' },
    connection: { args: ['--extra'], env: { CUSTOM: '2' } },
  });
  assert.equal(devin.env.ACP_BACKEND, undefined);
  assert.equal(devin.env.CUSTOM, '2');
  assert.deepEqual(devin.args, ['acp', '--extra']);
  // The keys are the last thing a launch adds.
  const deepseek = launch('deepseek', { connection: { env: { DEEPSEEK_API_KEY: 'sk-connection' } }, keys: { deepseek: 'sk-saved' } });
  assert.equal(deepseek.env.DEEPSEEK_API_KEY, 'sk-saved');
});

test('Windows ACP launches use the newest environment layer across different spellings', () => {
  const options = {
    env: { ...BASE, DSH_PARITY_PROBE: 'host-marker', DSH_SECOND_PROBE: 'host-marker' },
    savedEnv: { DSH_PARITY_PROBE: 'provider-marker', dsh_second_probe: 'provider-marker' },
    connection: { env: { dsh_parity_probe: 'named-marker', DSH_SECOND_PROBE: 'named-marker' } },
  };
  const windows = launch('commandcode', { ...options, platform: 'win32' });
  assert.equal(windows.env.dsh_parity_probe, 'named-marker');
  assert.equal(windows.env.DSH_SECOND_PROBE, 'named-marker');
  assert.equal(Object.hasOwn(windows.env, 'DSH_PARITY_PROBE'), false);
  assert.equal(Object.hasOwn(windows.env, 'dsh_second_probe'), false);

  const posix = launch('commandcode', { ...options, platform: 'linux' });
  assert.equal(posix.env.DSH_PARITY_PROBE, 'provider-marker');
  assert.equal(posix.env.dsh_parity_probe, 'named-marker');
  assert.equal(posix.env.DSH_SECOND_PROBE, 'named-marker');
  assert.equal(posix.env.dsh_second_probe, 'provider-marker');

  const withKey = launch('commandcode', {
    platform: 'win32', connection: { env: { command_code_api_key: 'named-fixture' } },
    keys: { commandcode: 'saved-fixture' },
  });
  assert.equal(withKey.env.COMMAND_CODE_API_KEY, 'saved-fixture');
  assert.equal(Object.hasOwn(withKey.env, 'command_code_api_key'), false);
  assert.deepEqual(withKey.redact, ['saved-fixture']);
});

test('Devin: acp without the desktop host\'s credentials; the bundled CLI is the one in a macOS app folder', () => {
  // `devin.rs` `HIDDEN_COMMANDS` (18), `configure` (32-35) and `bundled` (48-55);
  // test `launch_uses_acp_and_drops_desktop_host_credentials` (446-452).
  const run = launch('devin', { env: { ...BASE, ACP_BACKEND: 'desktop' } });
  assert.deepEqual(run.args, ['acp']);
  assert.equal(run.env.ACP_BACKEND, undefined);
  assert.deepEqual(run.envRemove, ['ACP_BACKEND']);
  assert.deepEqual([...ACP_LAUNCH.devin.hiddenCommands], ['login', 'logout', 'ask', 'plan', 'code', 'bypass', 'normal']);

  const disk = memoryFs();
  const inside = (root) => path.join(root, 'Devin.app', 'Contents', 'Resources', 'app', 'extensions', 'windsurf', 'devin', 'bin', 'devin');
  const system = inside('/Applications');
  const mine = inside(path.join(HOME, 'Applications'));
  assert.equal(devinBundled({ home: HOME, platform: 'darwin', fsImpl: disk }), undefined, 'not installed');
  disk.write(mine, '');
  assert.equal(devinBundled({ home: HOME, platform: 'darwin', fsImpl: disk }), mine);
  disk.write(system, '');
  assert.equal(devinBundled({ home: HOME, platform: 'darwin', fsImpl: disk }), system, '/Applications is looked at first');
  assert.equal(devinBundled({ platform: 'darwin', fsImpl: disk }), system, 'without a home folder, the system bundle still counts');
  for (const platform of ['win32', 'linux']) assert.equal(devinBundled({ home: HOME, platform, fsImpl: disk }), undefined, platform);
});

test('Devin removes the Windows desktop backend alias after every launch layer', () => {
  const inputs = {
    env: { ...BASE, Acp_Backend: 'process-marker', ACP_BACKEND_URL: 'unrelated' },
    savedEnv: { acp_backend: 'saved-marker' },
    connection: { env: { ACP_Backend: 'named-marker', ACP_BACKEND: 'named-canonical', OTHER: '1' } },
  };
  const windows = launch('devin', { ...inputs, platform: 'win32' });
  const names = ['ACP_BACKEND', 'Acp_Backend', 'acp_backend', 'ACP_Backend'];
  for (const name of names) {
    assert.equal(Object.hasOwn(windows.env, name), false);
    assert.ok(windows.envRemove.includes(name));
  }
  assert.equal(windows.env.ACP_BACKEND_URL, 'unrelated');
  assert.equal(windows.env.OTHER, '1');

  const posix = launch('devin', { ...inputs, platform: 'linux' });
  assert.deepEqual(posix.envRemove, ['ACP_BACKEND']);
  assert.equal(Object.hasOwn(posix.env, 'ACP_BACKEND'), false);
  assert.equal(posix.env.Acp_Backend, 'process-marker');
  assert.equal(posix.env.acp_backend, 'saved-marker');
  assert.equal(posix.env.ACP_Backend, 'named-marker');
});

test('Hermes: hermes acp, or nothing for hermes-acp; yolo only for full access', () => {
  // `hermes.rs` `configure` (5-11) and `configure_command` (13-17); tests
  // `configure_command_handles_hermes_and_hermes_acp_binary` (91-103) and `hermes_full_access_sets_yolo_env_and_selects_dont_ask_mode` (acp.rs:2395-2400).
  for (const mode of ['ask', 'plan', 'auto']) {
    const run = launch('hermes', { path: '/usr/local/bin/hermes', mode });
    assert.deepEqual(run.args, ['acp'], mode);
    assert.equal(run.env.HERMES_YOLO_MODE, undefined, mode);
  }
  assert.equal(launch('hermes', { path: '/usr/local/bin/hermes', mode: 'full' }).env.HERMES_YOLO_MODE, '1');
  assert.deepEqual(launch('hermes', { path: '/usr/local/bin/hermes-acp', mode: 'full' }).args, []);
  assert.deepEqual(launch('hermes', { path: 'C:/bin/hermes-acp.exe', mode: 'full' }).args, []);
  assert.deepEqual(launch('hermes').args, ['acp'], 'the bare name is `hermes`');
  assert.deepEqual(added(launch('hermes', { path: '/usr/local/bin/hermes-acp' })), {});
});

test('the session modes asked of each harness are the candidates of Protocol::acp_mode', () => {
  // `acp.rs` `Protocol::acp_mode` (678-739); tests `recorded_session_modes_map_onto_the_approval_choice`
  // (`commandcode.rs:117`), `plan_and_act_follow_the_approval_choice` (`cline.rs:459`),
  // `modes_map_to_devin_session_modes_and_unchanged_settings_skip_round_trips` (`devin.rs:455`).
  const modes = (harness) => ['ask', 'auto', 'plan', 'full'].map((mode) => acpSessionModes(harness, mode));
  assert.deepEqual(modes('commandcode'), [['default'], ['auto-accept'], ['plan'], ['bypass']]);
  assert.deepEqual(modes('cline'), [['act'], ['act'], ['plan'], ['act']]);
  assert.deepEqual(modes('kilo'), [['code'], ['code'], ['plan'], ['code']]);
  assert.deepEqual(modes('devin'), [['accept-edits'], ['accept-edits'], ['plan'], ['bypass']]);
  assert.deepEqual(modes('hermes'), [['default'], ['accept_edits', 'default'], ['default'], ['dont_ask', 'default']]);
  assert.deepEqual(modes('opencode'), [['build'], ['build'], ['plan'], ['build']]);
  assert.deepEqual(modes('antigravity'), [['default', 'ask', 'code'], ['default', 'ask', 'code'], ['plan', 'planning'], ['default', 'ask', 'code']]);
  assert.deepEqual(modes('github-copilot'), [['#agent'], ['#agent'], ['#plan'], ['#agent']]);
  // No session modes over ACP: plan mode lives in the permission policy.
  assert.deepEqual(modes('grok'), [[], [], [], []]);
  assert.deepEqual(modes('deepseek'), [[], [], [], []]);
  // Kimi's own ids (`providers.rs` `Protocol::kimi`, 2414-2419).
  assert.deepEqual(modes('kimi'), [['default'], ['yolo'], ['plan'], ['auto']]);
  // `mcode acp` exposes Default and Plan; approval policy stays in its config.
  assert.deepEqual(modes('minimax'), [['default'], ['default'], ['plan'], ['default']]);
  assert.equal(ACP_LAUNCH['github-copilot'].modeMatch, 'suffix');
  // On these harnesses the ACP mode is the approval policy.
  assert.deepEqual(Object.keys(ACP_LAUNCH).filter((harness) => ACP_LAUNCH[harness].permissionModes).sort(), ['cline', 'commandcode', 'devin', 'kilo', 'opencode']);
  assert.deepEqual(acpSessionModes('codex', 'plan'), []);
});

test('a canonical Windows path is handed on in its ordinary form, when it has one', () => {
  // `launch.rs` `external_path` (20-33) and `ordinary_windows_path` (35-66); the test that
  // depends on it is `acp.rs` `antigravity_new_and_resumed_sessions_use_ordinary_windows_cwd` (1442-1450).
  assert.equal(externalPath(String.raw`\\?\C:\project`, true), String.raw`C:\project`);
  assert.equal(externalPath(String.raw`\\?\UNC\server\share\a.txt`, true), String.raw`\\server\share\a.txt`);
  assert.equal(externalPath(String.raw`\\?\C:\com10\x`, true), String.raw`C:\com10\x`);
  // Device paths, reserved names, trailing dots and spaces, and MAX_PATH keep their prefix.
  for (const kept of [
    String.raw`\\?\UNC\share`, String.raw`\\?\GLOBALROOT\Device\x`, String.raw`\\?\C:x`, String.raw`\\?\C:\CON`,
    String.raw`\\?\C:\aux.txt`, String.raw`\\?\C:\com1\x`, String.raw`\\?\C:\COM¹`, String.raw`\\?\C:\conin$.txt`,
    String.raw`\\?\C:\x.`, String.raw`\\?\C:\x `, String.raw`\\?\C:\a?b`, String.raw`\\?\C:\a/b`,
    `\\\\?\\C:\\${'a'.repeat(260)}`,
  ]) {
    assert.equal(externalPath(kept, true), kept, kept);
  }
  // Off Windows nothing changes, and neither does a path without the prefix.
  assert.equal(externalPath(String.raw`\\?\C:\project`, false), String.raw`\\?\C:\project`);
  assert.equal(externalPath('/tmp/a', true), '/tmp/a');
  assert.equal(externalPath(undefined, true), undefined);
});

test('the host\'s tools server becomes an entry in a private copy of the user\'s Cline MCP settings', () => {
  // `cline.rs` `loopback_entry` (50-57); test `mcp_entry_is_loopback_only` (647-655).
  const server = (url) => ({ type: 'http', name: 'pandacode_architect', url, headers: [{ name: 'Authorization', value: 'Bearer t' }] });
  const entry = { transport: { type: 'streamableHttp', url: 'http://127.0.0.1:9/mcp' } };
  const loopback = clineLoopbackEntry(server('http://127.0.0.1:4310/mcp'));
  assert.equal(loopback.name, 'pandacode_architect');
  assert.equal(loopback.entry.transport.headers.Authorization, 'Bearer t');
  assert.equal(loopback.entry.transport.url, 'http://127.0.0.1:4310/mcp');
  assert.equal(loopback.entry.transport.type, 'streamableHttp');
  for (const url of ['http://example.com/mcp', 'https://127.0.0.1:4310/mcp', 'http://127.0.0.1:1@example.com/mcp', 'http://127.0.0.1.example.com:1/mcp', 'http://127.0.0.1:4310/other', 'http://127.0.0.1:99999/mcp', 'http://127.0.0.1:/mcp']) {
    assert.equal(clineLoopbackEntry(server(url)), undefined, url);
  }
  assert.equal(clineLoopbackEntry(undefined), undefined);
  assert.equal(clineLoopbackEntry({ name: 'x', url: 'http://127.0.0.1:4310/mcp', headers: 'none' }), undefined);

  // `cline.rs` `merged_mcp_settings` (61-66); tests `mcp_settings_keep_the_users_servers_and_win_a_name_clash` (627-634)
  // and `malformed_user_mcp_settings_count_as_empty` (637-644).
  const merged = clineMergedSettings('{"theme":"x","mcpServers":{"mine":{"command":"run-me"},"pandacode_architect":{"command":"impostor"}}}', 'pandacode_architect', entry);
  assert.equal(merged.theme, 'x');
  assert.equal(merged.mcpServers.mine.command, 'run-me');
  assert.deepEqual(merged.mcpServers.pandacode_architect, entry);
  for (const user of [undefined, '{ not json SECRET', '[1]', '{"mcpServers":[1]}']) {
    const settings = clineMergedSettings(user, 'pandacode_architect', entry);
    assert.deepEqual(settings.mcpServers, { pandacode_architect: entry }, String(user));
    assert.equal(JSON.stringify(settings).includes('SECRET'), false);
  }

  // `cline.rs` `user_mcp_settings_path` (69-79); test `user_mcp_settings_path_follows_clines_own_lookup` (658-666).
  const settingsFile = path.join('settings', 'cline_mcp_settings.json');
  const lookup = { CLINE_DIR: '/c', CLINE_DATA_DIR: '', CLINE_MCP_SETTINGS_PATH: ' ' };
  assert.equal(clineUserMcpSettingsPath(lookup, HOME), path.join('/c', 'data', settingsFile));
  assert.equal(clineUserMcpSettingsPath({ ...lookup, CLINE_DATA_DIR: '/d' }, HOME), path.join('/d', settingsFile));
  assert.equal(clineUserMcpSettingsPath({ ...lookup, CLINE_MCP_SETTINGS_PATH: '/e.json' }, HOME), '/e.json');
  // With none of them: ~/.cline/data, Cline's own default.
  assert.equal(clineUserMcpSettingsPath({}, HOME), path.join(HOME, '.cline', 'data', settingsFile));
  assert.equal(clineUserMcpSettingsPath({}, undefined), undefined);
  // A variable the launch takes off counts as unset, even when the process has it.
  assert.equal(clineUserMcpSettingsPath({ CLINE_MCP_SETTINGS_PATH: '/mine.json' }, HOME, ['CLINE_MCP_SETTINGS_PATH']), path.join(HOME, '.cline', 'data', settingsFile));

  // `cline.rs` `write_mcp_settings` (81-91) and `mcp_settings` (36-43); tests
  // `mcp_settings_file_is_private_and_removed_on_drop` (669-687) and
  // `the_token_reaches_cline_only_through_the_settings_file` (691-710).
  const disk = memoryFs();
  disk.write(path.join(HOME, '.cline', 'data', 'settings', 'cline_mcp_settings.json'), '{"theme":"x","mcpServers":{"mine":{"command":"run-me"}}}');
  const bare = writeClineMcpSettings(path.join(DATA, 'other'), { mcpServers: {} }, disk);
  assert.equal(disk.readFileSync(path.join(bare, 'cline_mcp_settings.json')), '{"mcpServers":{}}');
  assert.equal(disk.modes.get(path.join(bare, 'cline_mcp_settings.json')), 0o600);

  const token = 'Bearer token-7741';
  const host = { name: 'pandacode_architect', url: 'http://127.0.0.1:4310/mcp', headers: [{ name: 'Authorization', value: token }] };
  const run = launch('cline', { dataDir: DATA, mcpServer: host, fsImpl: disk });
  const file = run.env[CLINE.MCP_SETTINGS_ENV];
  const folder = path.dirname(file);
  assert.equal(path.basename(file), 'cline_mcp_settings.json');
  assert.ok(folder.startsWith(path.join(DATA, 'cline-mcp') + path.sep), folder);
  assert.deepEqual(run.tempDirs, [folder], 'to remove once the run is over');
  assert.deepEqual(JSON.parse(disk.readFileSync(file)), {
    theme: 'x',
    mcpServers: {
      mine: { command: 'run-me' },
      pandacode_architect: { transport: { type: 'streamableHttp', url: host.url, headers: { Authorization: token } } },
    },
  });
  // The user's own file is never touched, and the token is in the copy only.
  assert.equal(disk.readFileSync(path.join(HOME, '.cline', 'data', 'settings', 'cline_mcp_settings.json')), '{"theme":"x","mcpServers":{"mine":{"command":"run-me"}}}');
  assert.equal(run.args.join(' ').includes(token), false);
  assert.equal(Object.values(run.env).some((value) => String(value).includes(token)), false);
  assert.deepEqual(Object.keys(added(run)).sort(), ['CLINE_MCP_SETTINGS_PATH']);
  // A user file that cannot be read counts as empty.
  const missing = launch('cline', { dataDir: DATA, mcpServer: host, fsImpl: disk, env: { ...BASE, CLINE_MCP_SETTINGS_PATH: '/nonexistent/settings.json' } });
  assert.deepEqual(Object.keys(JSON.parse(disk.readFileSync(missing.env[CLINE.MCP_SETTINGS_ENV])).mcpServers), ['pandacode_architect']);

  // A server that is not on the loopback host gets no file and leaves the
  // launch alone; host tools the run requires fail it (`providers.rs:3544-3548).
  const remote = { name: 'pandacode_architect', url: 'http://example.com/mcp', headers: [] };
  const optional = launch('cline', { dataDir: DATA, mcpServer: remote, fsImpl: disk });
  assert.equal(optional.env[CLINE.MCP_SETTINGS_PATH], undefined);
  assert.deepEqual(optional.tempDirs, []);
  assert.throws(() => launch('cline', { dataDir: DATA, mcpServer: { ...remote, required: true }, fsImpl: disk }), new RegExp(CLINE.MCP_SETTINGS_FAILED.replace(/[.]/g, '\\.')));
  // Without a data folder to keep the copy in, it cannot be made.
  assert.throws(() => clineMcpSettings({ server: host, env: BASE, fsImpl: disk }), /Could not prepare/);
  assert.throws(() => clineMcpSettings({ server: remote, dataDir: DATA, env: BASE, fsImpl: disk }), /Could not prepare/);
  // Only Cline reads the server this way.
  assert.deepEqual(added(launch('kilo', { dataDir: DATA, mcpServer: host, fsImpl: disk })), added(launch('kilo')));
});

test('a harness that does not speak ACP is refused, and an id is recognized in any case', () => {
  assert.throws(() => acpLaunch('codex'), /not an ACP harness/);
  assert.equal(executableName('codex'), undefined);
  const copilot = launch(' GitHub-Copilot ', { env: { ...BASE } });
  assert.equal(copilot.harness, 'github-copilot');
  assert.equal(copilot.command, 'copilot');
  assert.deepEqual(copilot.args, ['--no-auto-update', '--acp', '--stdio']);
});
