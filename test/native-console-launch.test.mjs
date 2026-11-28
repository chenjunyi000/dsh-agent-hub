import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { claudeFamilyLaunch } from '../src/claude-family.js';
import { copilotNativeConsoleScopeAllowed } from '../src/native-console-copilot.js';
import { FRESH_NATIVE_CONSOLE_HARNESSES, resolveNativeCodexLaunch, resolveNativeConsoleLaunch } from '../src/native-console-launch.js';

const tools = 'C:\\Test tools';
const codex = path.win32.join(tools, 'codex.exe');
const launch = (given = {}) => resolveNativeCodexLaunch({
  threadId: 'thread-001',
  platform: 'win32',
  baseEnv: { Path: tools },
  io: { isFile: file => file === codex },
  ...given,
});

test('native Codex resumes precisely one thread with the current session sandbox', async () => {
  for (const [sandbox, expectedSandbox, approval] of [
    ['workspace-write', 'workspace-write', 'on-request'],
    ['danger-full-access', 'danger-full-access', 'never'],
    ['read-only', 'read-only', 'never'],
    [null, 'read-only', 'never'],
  ]) {
    const result = await launch({ sandbox, model: 'test/custom-model', effort: 'medium', extraArgs: ['--search', '/dangerous'] });
    assert.deepEqual(result.argv, [codex, 'resume', 'thread-001', '--sandbox', expectedSandbox,
      '--ask-for-approval', approval, '--model=test/custom-model', '--config', 'model_reasoning_effort="medium"']);
  }
  const privateLaunch = await launch({ model: 'default', telemetryOff: true });
  assert.deepEqual(privateLaunch.argv, [codex, '-c', 'analytics.enabled=false', '-c', 'feedback.enabled=false',
    'resume', 'thread-001', '--sandbox', 'read-only', '--ask-for-approval', 'never']);
});

test('named profile environment wins and host PTY scrubbing can still omit unrelated secrets', async () => {
  const result = await launch({
    baseEnv: { Path: tools, OPENAI_API_KEY: 'old', CODEX_API_KEY: 'ambient', OTHER_TOKEN: 'private', DSH_PRIVATE: 'internal' },
    env: { openai_api_key: 'profile', CODEX_HOME: 'C:\\Profile', Drop_me: 'old' },
    envRemove: ['DROP_ME', 'CodeX_API_KEY'],
  });
  assert.deepEqual(result.env, { openai_api_key: 'profile', CODEX_HOME: 'C:\\Profile', DROP_ME: undefined, CodeX_API_KEY: undefined });
});

test('native Codex requires an explicit fresh launch or a valid saved thread', async () => {
  for (const threadId of [undefined, null, '', '--last', 'thread\n', 'a/b', 'a'.repeat(161)]) {
    await assert.rejects(launch({ threadId }), /cannot be resumed/);
  }
  for (const threadId of ['', 'thread-001', '--last']) {
    await assert.rejects(launch({ fresh: true, threadId }), /Invalid fresh console session/);
  }
  await assert.rejects(launch({ fresh: 'true', threadId: undefined }), /Invalid fresh console session/);
  await assert.rejects(launch({ model: 'gpt-5\n' }), /model/);
  await assert.rejects(launch({ effort: 'high\n' }), /effort/);
  await assert.rejects(launch({ command: 'unavailable' }), /Install Codex/);
  const command = path.win32.join(tools, 'codex.ps1');
  await assert.rejects(launch({ command, io: { isFile: file => file === command } }), /native Codex executable/);
});

test('fresh native Codex opens the top-level console with the selected settings', async () => {
  const result = await launch({
    fresh: true,
    threadId: undefined,
    sandbox: 'workspace-write',
    model: 'test/custom-model',
    effort: 'medium',
    telemetryOff: true,
    env: { CODEX_HOME: 'C:\\Profile' },
    prompt: 'unexpected prompt',
    extraArgs: ['resume', '--last'],
  });
  assert.deepEqual(result.argv, [codex, '-c', 'analytics.enabled=false', '-c', 'feedback.enabled=false',
    '--sandbox', 'workspace-write', '--ask-for-approval', 'on-request', '--model=test/custom-model',
    '--config', 'model_reasoning_effort="medium"']);
  assert.deepEqual(result.env, { CODEX_HOME: 'C:\\Profile' });
});

test('native Codex can reuse a verified npm shim without a command shell', async () => {
  const command = path.win32.join(tools, 'codex.cmd');
  const node = path.win32.join(tools, 'node.exe');
  const pkg = path.win32.join(tools, 'node_modules', '@openai', 'codex');
  const metadata = path.win32.join(pkg, 'package.json');
  const entry = path.win32.join(pkg, 'bin', 'codex.js');
  const files = new Set([command, node, metadata, entry]);
  const result = await launch({ command, io: {
    isFile: file => files.has(file),
    readText: file => file === metadata ? '{"bin":{"codex":"bin/codex.js"}}' : null,
    realPath: file => file === pkg || files.has(file) ? file : null,
  } });
  assert.deepEqual(result.argv.slice(0, 5), [node, entry, 'resume', 'thread-001', '--sandbox']);
});

function launchHarness(harness, command = harness, options = {}) {
  const executable = path.win32.join(tools, command + '.exe');
  return resolveNativeConsoleLaunch({
    harness, threadId: 'thread-001', command: executable, platform: 'win32', baseEnv: { Path: tools },
    io: { isFile: file => file === executable }, ...options,
  });
}

test('fresh native launch preserves each harness settings and omits its resume request', async () => {
  for (const harness of FRESH_NATIVE_CONSOLE_HARNESSES.filter(id => !['codex', 'hermes', 'github-copilot'].includes(id))) {
    const family = ['glm', 'mimo'].includes(harness);
    const command = family ? 'claude' : harness;
    const options = {
      sandbox: ['pi', 'omp'].includes(harness) ? 'danger-full-access' : 'read-only',
      effort: 'low',
      telemetryOff: true,
      ...(family ? { familyLaunch: claudeFamilyLaunch(harness, { key: 'fixture', endpoint: 'token-plan-sgp' }) }
        : { model: 'fixture-model' }),
    };
    const resumed = await launchHarness(harness, command, options);
    const fresh = await launchHarness(harness, command, { ...options, threadId: null, fresh: true, prompt: 'ignored' });
    assert.deepEqual(fresh.argv, [resumed.argv[0], ...resumed.argv.slice(3)], harness);
    assert.deepEqual(fresh.env, resumed.env, harness);
    await assert.rejects(launchHarness(harness, command, { ...options, fresh: true }), /Invalid fresh console session/);
  }
  for (const harness of ['pi', 'omp']) {
    await assert.rejects(launchHarness(harness, harness, { fresh: true, threadId: null, sandbox: 'workspace-write' }), /require Full access/);
  }
});

const copilot = path.win32.join(tools, 'copilot.exe');
const copilotCwd = 'C:\\Test Workspace';
const copilotHome = 'C:\\Copilot Profile';
const copilotThreadId = 'c718e4a6-fb0c-4791-92ef-3e0bea6d52b9';
const workspaceYaml = path.win32.join(copilotHome, 'session-state', copilotThreadId, 'workspace.yaml');
const copilotVersion = { code: 0, stdout: 'GitHub Copilot CLI 1.0.116.\r\nRun copilot update to check for updates.\r\n' };
const yamlFor = (cwd = copilotCwd, id = copilotThreadId) => `id: ${id}\r\ncwd: ${cwd}\r\nname: Copilot session\r\n`;

function launchCopilot({ files = {}, paths = {}, ...options } = {}) {
  return launchHarness('github-copilot', 'copilot', {
    cwd: copilotCwd, sandbox: 'read-only', threadId: copilotThreadId,
    baseEnv: { Path: tools, USERPROFILE: 'C:\\User', Copilot_Home: copilotHome },
    runCopilotCommand: async () => copilotVersion,
    io: {
      exists: file => Object.hasOwn(files, file),
      isFile: file => file === copilot || typeof files[file] === 'string',
      readText: (file, limit) => files[file]?.slice(0, limit),
      realPath: file => paths[file] ?? (file === copilotCwd ? copilotCwd : null),
    },
    ...options,
  });
}

test('fresh Copilot Standard and Plan preserve the native argument contract and selected credentials', async () => {
  const baseEnv = { Path: tools, USERPROFILE: 'C:\\User', copilot_home: 'relative profile',
    copilot_allow_all: 'true', COPILOT_ASSISTED_APPROVAL: 'true', GH_TOKEN: 'github',
    COPILOT_PROVIDER_API_KEY: 'user-key', COPILOT_PROVIDER_BASE_URL: 'http://127.0.0.1:123/v1', UNRELATED_TOKEN: 'other' };
  const options = { fresh: true, threadId: null, baseEnv,
    env: { copilot_provider_api_key: 'selected-key', copilot_allow_all: 'on' } };
  for (const [sandbox, flags] of [['workspace-write', []], ['read-only', ['--plan']]]) {
    const checked = [];
    const launch = await launchCopilot({ ...options, sandbox, model: 'test-model', effort: 'default', telemetryOff: true,
      runCopilotCommand: async (...call) => { checked.push(call); return copilotVersion; },
    });
    assert.deepEqual(launch.argv, [copilot, '--no-auto-update', ...flags, '--model=test-model']);
    assert.deepEqual(launch.env, { GH_TOKEN: 'github', copilot_provider_api_key: 'selected-key',
      COPILOT_ALLOW_ALL: undefined, COPILOT_ASSISTED_APPROVAL: undefined, COPILOT_HOME: `${copilotCwd}\\relative profile` });
    assert.equal(checked.length, 1);
    const [[file, args, query]] = checked;
    assert.equal(file, copilot);
    assert.deepEqual(args, ['--no-auto-update', '--version']);
    assert.equal(query.cwd, copilotCwd);
    assert.deepEqual(Object.keys(query.env).filter(name => name.toUpperCase() === 'COPILOT_HOME'), ['COPILOT_HOME']);
    assert.equal(query.env.COPILOT_HOME, launch.env.COPILOT_HOME);
    assert.equal(query.env.COPILOT_PROVIDER_BASE_URL, baseEnv.COPILOT_PROVIDER_BASE_URL);
    assert.equal(Object.keys(query.env).some(name => name.toUpperCase() === 'COPILOT_ALLOW_ALL'), false);
    assert.equal(Object.keys(query.env).some(name => /key|token/i.test(name)), false);
  }
});

test('Copilot Plan resumes only the exact UUID inside its canonical persisted worktree', async () => {
  const alias = 'C:\\Alias';
  const files = { [workspaceYaml]: yamlFor(JSON.stringify(alias)) };
  const launch = await launchCopilot({ files, paths: { [alias]: copilotCwd } });
  assert.deepEqual(launch.argv, [copilot, '--no-auto-update', '--plan', `--resume=${copilotThreadId}`]);
  assert.equal(launch.env.COPILOT_HOME, copilotHome);
  for (const [reason, bad] of [['drift', yamlFor(alias)], ['missing', undefined], ['different id', yamlFor(copilotCwd, 'other')],
    ['relative', yamlFor('some folder')], ['duplicate', yamlFor() + `cwd: ${alias}\n`], ['alias', yamlFor('*old')],
    ['mapping', yamlFor(`${copilotCwd} # content`)], ['root relative', yamlFor('\\Workspace')],
    ['Unicode suffix', yamlFor(`${copilotCwd}\u00A0`)],
    ['truncated', yamlFor() + 'name: '.padEnd(65_536, 'x')]]) {
    await assert.rejects(launchCopilot({ files: { [workspaceYaml]: bad }, paths: { [alias]: alias } }),
      { code: 'AGENT_HUB_CONFLICT', message: /工作区/ }, reason);
  }
  await assert.rejects(launchCopilot({ files, paths: { [alias]: copilotCwd }, env: { copilot_home: 'C:\\Other' } }), /工作区/);
  assert.equal(copilotNativeConsoleScopeAllowed({ sandbox: 'read-only', threadId: copilotThreadId }), true);
  for (const [reason, options] of [['Standard resume', { sandbox: 'workspace-write' }],
    ['Full', { fresh: true, threadId: null, sandbox: 'danger-full-access' }], ['partial id', { threadId: 'c718e4a6' }],
    ['upper id', { threadId: copilotThreadId.toUpperCase() }], ['effort', { effort: 'low' }]]) {
    assert.equal(copilotNativeConsoleScopeAllowed({ fresh: false, sandbox: 'read-only', threadId: copilotThreadId, ...options }), false, reason);
    await assert.rejects(launchCopilot(options), { code: 'AGENT_HUB_CONFLICT' }, reason);
  }
});

test('fresh Copilot refuses elevated or invalid defaults and stale or unverified CLI versions', async () => {
  const scope = { fresh: true, threadId: undefined, sandbox: 'workspace-write' };
  const homeSettings = path.win32.join(copilotHome, 'settings.json');
  const repoSettings = path.win32.join(copilotCwd, '.github', 'copilot', 'settings.local.json');
  for (const [file, settings] of [[homeSettings, '{"defaultPermissionMode":"allow-all"}'],
    [homeSettings, '{"defaultMode":"autopilot"}'], [repoSettings, '{"defaultPermissionMode":"assisted"}'],
    [repoSettings, '{truncated'], [homeSettings, 'null']]) {
    await assert.rejects(launchCopilot({ ...scope, files: { [file]: settings } }), { code: 'AGENT_HUB_CONFLICT' });
  }
  await launchCopilot({ ...scope, files: { [homeSettings]: '{"defaultMode":"interactive","defaultPermissionMode":"manual"}' } });
  for (const version of [{ ...copilotVersion, stdout: 'GitHub Copilot CLI 1.0.115.\n' },
    { ...copilotVersion, stdout: 'GitHub Copilot CLI 1.0.116-beta.1.\n' },
    { ...copilotVersion, stdout: 'Node.js v24.2.0\n' }, { ...copilotVersion, timedOut: true },
    { ...copilotVersion, stdoutTruncated: true }, { ...copilotVersion, code: 1 }]) {
    await assert.rejects(launchCopilot({ ...scope, runCopilotCommand: async () => version }), /CLI 1\.0\.116/);
  }
});

test('native Muse uses the MSP thread and applies its model, permissions and privacy flags once', async () => {
  const launch = await launchHarness('muse', 'muse', {
    sandbox: 'read-only', model: 'muse-spark-1.3', effort: 'low', telemetryOff: true,
    baseEnv: { Path: tools, META_API_KEY: 'muse-only', OTHER_API_KEY: 'unrelated' },
  });
  assert.deepEqual(launch.argv.slice(1), ['resume', 'thread-001', '--approval-mode', 'untrusted',
    '--disable-write', '--disable-shell', '-c', 'telemetry.enabled=false',
    '--model', 'muse-spark-1.3', '--reasoning-effort', 'low']);
  assert.deepEqual(launch.env, { META_API_KEY: 'muse-only' });
});

test('native Grok resumes its ACP thread in the selected console permission mode', async () => {
  for (const [sandbox, permission] of [
    ['read-only', 'plan'], ['workspace-write', 'acceptEdits'], ['danger-full-access', 'bypassPermissions'],
  ]) {
    const launch = await launchHarness('grok', 'grok', { sandbox, model: 'grok-build', effort: 'high' });
    assert.deepEqual(launch.argv.slice(1), ['--resume', 'thread-001', '--no-auto-update',
      '--permission-mode', permission, '--model', 'grok-build', '--reasoning-effort', 'high']);
  }
});

test('native Cline uses the archived ACP task and enforces Plan and approval defaults', async () => {
  const plan = await launchHarness('cline', 'cline', {
    threadId: '1795802579002_O0BZ7_cli', sandbox: 'read-only', model: 'gpt-4o', effort: 'high',
    baseEnv: { Path: tools, CLINE_API_KEY: 'cline-only' }, env: { CLINE_DIR: 'C:\\Isolated' },
  });
  assert.deepEqual(plan.argv.slice(1), ['--id', '1795802579002_O0BZ7_cli', '-i', '--plan',
    '--auto-approve', 'false', '--model', 'gpt-4o', '--thinking', 'high']);
  assert.deepEqual(plan.env, { CLINE_DIR: 'C:\\Isolated', CLINE_API_KEY: 'cline-only' });
  const full = await launchHarness('cline', 'cline', { sandbox: 'danger-full-access' });
  assert.deepEqual(full.argv.slice(1), ['--id', 'thread-001', '-i', '--auto-approve', 'true']);
  await assert.rejects(launchHarness('cline', 'cline', { effort: 'ultra' }), /effort/);
});

test('native Hermes rejects the standalone ACP executable before consulting a policy', async () => {
  await assert.rejects(launchHarness('hermes', 'hermes-acp', {
    threadId: 'local-' + 'a'.repeat(64), sandbox: 'danger-full-access', cwd: 'C:\\Project',
  }), /没有交互终端/);
});

test('fresh Hermes uses new-session permissions and model with no saved policy or MCP preflight', async () => {
  const options = { fresh: true, threadId: null, sandbox: 'danger-full-access', model: 'gpt-4o',
    cwd: 'C:\\Project', env: { HERMES_HOME: 'C:\\FixtureHermesHome' } };
  const launch = await launchHarness('hermes', 'hermes', options);
  assert.deepEqual(launch.argv.slice(1), ['--no-restore-cwd', '--yolo', '--in', options.cwd, '--model', 'gpt-4o']);
  assert.equal(launch.env.HERMES_HOME, options.env.HERMES_HOME);
  assert.equal(launch.hermesEditor, undefined);
  await assert.rejects(launchHarness('hermes', 'hermes', { ...options, sandbox: 'workspace-write' }), { code: 'AGENT_HUB_CONFLICT' });
  await assert.rejects(launchHarness('hermes', 'hermes-acp', options), /没有交互终端/);
});

test('native Claude resumes with the selected permission and strips its nested-process marker', async () => {
  for (const [sandbox, expected] of [
    ['read-only', ['plan']],
    ['workspace-write', ['acceptEdits']],
    ['danger-full-access', ['bypassPermissions', '--allow-dangerously-skip-permissions']],
  ]) {
    const result = await launchHarness('claude', 'claude', {
      sandbox, model: 'sonnet', effort: 'high',
      baseEnv: { ANTHROPIC_API_KEY: 'claude-key', CLAUDECODE: '1', OTHER_TOKEN: 'unrelated' },
    });
    assert.deepEqual(result.argv, [path.win32.join(tools, 'claude.exe'), '--resume', 'thread-001',
      '--permission-mode', ...expected, '--model', 'sonnet', '--effort', 'high']);
    assert.deepEqual(result.env, { ANTHROPIC_API_KEY: 'claude-key', CLAUDECODE: undefined });
  }
  await assert.rejects(launchHarness('claude', 'claude', { effort: 'ultra' }), /Unsupported reasoning effort/);
  await assert.rejects(launchHarness('claude', 'claude', { model: '--allow-dangerously-skip-permissions' }), /Invalid.*model/);
});

test('native Claude relays isolate credentials and keep each provider default model', async () => {
  const endpoint = 'token-plan-sgp';
  for (const [harness, model] of [['glm', 'glm-5.3'], ['mimo', 'mimo-v2.6-pro']]) {
    const key = 'relay-key';
    const familyLaunch = claudeFamilyLaunch(harness, { key, endpoint });
    const result = await launchHarness(harness, 'claude', {
      familyLaunch, env: { ANTHROPIC_API_KEY: 'old', ANTHROPIC_AUTH_TOKEN: 'old', ZAI_API_KEY: 'old', MIMO_API_KEY: 'old' },
    });
    assert.ok(result.argv.includes(model));
    assert.equal(result.argv.some(arg => arg.includes(key)), false);
    assert.equal(result.env.ANTHROPIC_AUTH_TOKEN, key);
    for (const name of ['ANTHROPIC_API_KEY', 'ZAI_API_KEY', 'MIMO_API_KEY', 'CLAUDECODE']) {
      assert.equal(Object.hasOwn(result.env, name), true);
      assert.equal(result.env[name], undefined);
    }
  }
  await assert.rejects(launchHarness('mimo', 'claude'), /credentials/);
});

test('native Kimi resumes while its persisted thinking remains authoritative', async () => {
  for (const [sandbox, permission] of [
    ['read-only', '--plan'], ['workspace-write', '--yolo'], ['danger-full-access', '--auto'],
  ]) {
    const result = await launchHarness('kimi', 'kimi', { model: 'kimi-test', effort: 'high', sandbox });
    assert.deepEqual(result.argv, [path.win32.join(tools, 'kimi.exe'), '--session', 'thread-001', permission, '--model', 'kimi-test']);
  }
});

test('native OpenCode preserves connection settings under the selected inline policy', async () => {
  const result = await launchHarness('opencode', 'opencode', {
    sandbox: 'read-only', model: 'openai/model-a', effort: 'future',
    env: { opencode_permission: '{"*":"allow"}', OPENCODE_CONFIG_CONTENT: '{"agent":{"plan":{"description":"existing"}},"share":"disabled"}' },
    baseEnv: { OPENAI_API_KEY: 'selected-provider', GEMINI_API_KEY: 'unrelated-provider' },
  });
  assert.deepEqual(result.argv, [path.win32.join(tools, 'opencode.exe'), '--session', 'thread-001', '--agent', 'plan', '--model', 'openai/model-a']);
  const policy = JSON.parse(result.env.OPENCODE_CONFIG_CONTENT);
  assert.equal(policy.share, 'disabled');
  assert.equal(policy.agent.plan.description, 'existing');
  assert.equal(policy.permission['*'], 'deny');
  assert.deepEqual(policy.agent.plan.permission, policy.permission);
  assert.deepEqual(policy.agent.build.permission, policy.permission);
  assert.equal(Object.hasOwn(result.env, 'OPENCODE_PERMISSION'), true);
  assert.equal(result.env.OPENCODE_PERMISSION, undefined);
  assert.equal(result.env.OPENAI_API_KEY, 'selected-provider');
  assert.equal(Object.hasOwn(result.env, 'GEMINI_API_KEY'), false);
});

test('native Pi and Oh My Pi require Full access and pass a qualified model and thinking level', async () => {
  for (const harness of ['pi', 'omp']) {
    for (const sandbox of [undefined, 'read-only', 'workspace-write']) {
      await assert.rejects(launchHarness(harness, harness, { sandbox }), /require Full access/);
    }
    const result = await launchHarness(harness, harness, {
      sandbox: 'danger-full-access', model: 'openrouter/provider/model', effort: 'xhigh', env: { SITE_KEY: 'explicit' },
    });
    assert.deepEqual(result.argv, [path.win32.join(tools, harness + '.exe'),
      harness === 'omp' ? '--resume' : '--session', 'thread-001', '--model', 'openrouter/provider/model', '--thinking', 'xhigh',
      ...(harness === 'omp' ? ['--approval-mode', 'yolo'] : [])]);
    assert.deepEqual(result.env, { SITE_KEY: 'explicit' });
  }
  await assert.rejects(launchHarness('kilo'), /supported coding harness/);
});
