import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { hermesEditorBridgeFingerprint, resolveHermesConsoleHome, verifyFreshHermesConsole,
  verifyHermesConsolePolicy } from '../src/native-console-hermes.js';
import { resolveNativeConsoleLaunch } from '../src/native-console-launch.js';

const threadId = 'local-' + 'a'.repeat(64);
const route = `agent:main:local:dm:${threadId}`;

async function testFolder(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-hermes-policy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function fixture(t) {
  const root = await testFolder(t);
  const home = path.join(root, 'profiles', 'team');
  const cwd = path.join(root, 'workspace');
  await mkdir(home, { recursive: true });
  await mkdir(cwd);
  await writeFile(path.join(root, 'active_profile'), 'Team\n');
  const filename = path.join(home, 'state.db');
  const entry = { session_id: threadId, session_key: route, origin: { chat_id: threadId, platform: 'local', chat_type: 'dm' } };
  const policy = {
    source: 'acp', platform: 'acp', cwd, model: 'gpt-4o', edit_approval_policy: 'ask',
    request_json: JSON.stringify({ source: 'acp', cwd, yolo: true }),
    config_json: JSON.stringify({ model: { provider: 'custom:relay' }, agent: { reasoning_effort: 'high' } }),
    terminal_json: JSON.stringify({ TERMINAL_ENV: 'local', TERMINAL_CWD: cwd }),
  };
  const receipt = { session_id: threadId, route, profile_id: home, entry, policy };
  const mutation = (action) => {
    const db = new DatabaseSync(filename);
    try { action(db); } finally { db.close(); }
  };
  mutation(db => {
    db.exec(`CREATE TABLE state_meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE gateway_routing (scope TEXT, session_key TEXT, entry_json TEXT, PRIMARY KEY(scope,session_key));`);
    db.prepare('INSERT INTO state_meta VALUES (?,?)').run(`gateway.local_policy.v1:${threadId}`, JSON.stringify(receipt));
    db.prepare('INSERT INTO gateway_routing VALUES (?,?,?)').run('', route, JSON.stringify(entry));
  });
  const update = () => mutation(db => db.prepare('UPDATE state_meta SET value=?').run(JSON.stringify(receipt)));
  const options = { threadId, cwd, model: 'custom:relay:gpt-4o', effort: 'high', sandbox: 'danger-full-access', env: { HERMES_HOME: root } };
  return { filename, root, home, cwd, receipt, options, update, mutation };
}

test('Hermes resolves the profile selected by the local CLI without creating storage', async t => {
  const nativePlatform = process.platform;
  const root = await testFolder(t);
  const native = process.platform === 'win32' ? path.join(root, 'hermes-test') : path.join(root, '.hermes-test');
  const env = process.platform === 'win32' ? { LOCALAPPDATA: root, HERMES_DATA_DIR_SUFFIX: '-test' }
    : { HOME: root, HERMES_DATA_DIR_SUFFIX: '-test' };
  assert.equal(resolveHermesConsoleHome({ env, platform: nativePlatform }), native);
  await mkdir(native);
  await writeFile(path.join(native, 'active_profile'), '\ufeffMy-team\n');
  const profile = path.join(native, 'profiles', 'my-team');
  assert.equal(resolveHermesConsoleHome({ env }), profile);
  assert.equal(resolveHermesConsoleHome({ env: { ...env, HERMES_HOME: native } }), profile);
  const explicit = path.join(native, 'profiles', 'explicit');
  assert.equal(resolveHermesConsoleHome({ env: { ...env, HERMES_HOME: explicit } }), explicit);
  assert.equal(resolveHermesConsoleHome({ env: { ...env, HERMES_HOME: 'relative' } }), null);
  assert.equal(resolveHermesConsoleHome({ env: { ...env, PROFILE_PARENT: native, HERMES_HOME: '${PROFILE_PARENT}' } }), profile);
});

test('Hermes resumes the exact Full policy without changing the database or passing creation overrides', async t => {
  const { filename, root, home, options } = await fixture(t);
  const before = await readFile(filename);
  assert.deepEqual(await verifyHermesConsolePolicy(options), { home, hasEditorMcp: false });
  const command = path.join(root, process.platform === 'win32' ? 'hermes.exe' : 'hermes');
  const launch = await resolveNativeConsoleLaunch({ harness: 'hermes', ...options, command, baseEnv: {},
    io: { isFile: file => file === command, mode: () => 0o755 } });
  assert.deepEqual(launch.argv, [command, '--resume', threadId, '--no-restore-cwd']);
  assert.deepEqual(launch.env, { HERMES_HOME: home });
  assert.deepEqual(await readFile(filename), before);
});

test('fresh Hermes validates the local Full-access launch without opening or creating a database', async t => {
  const root = await testFolder(t);
  const cwd = path.join(root, 'workspace');
  const home = path.join(root, 'new-profile');
  const options = { cwd, sandbox: 'danger-full-access', env: { HERMES_HOME: home } };
  await mkdir(cwd);
  assert.deepEqual(verifyFreshHermesConsole(options), { home });
  await assert.rejects(stat(home), { code: 'ENOENT' });
  await mkdir(home);
  const database = path.join(home, 'state.db');
  await writeFile(database, 'not a database');
  assert.deepEqual(verifyFreshHermesConsole(options), { home });
  assert.equal(await readFile(database, 'utf8'), 'not a database');
  for (const changes of [
    { sandbox: 'workspace-write' },
    { cwd: 'relative' },
    { cwd: path.join(root, 'work\u0000space') },
    { env: { HERMES_HOME: 'relative' } },
    { env: { HERMES_HOME: home, HERMES_TUI_GATEWAY_URL: 'ws://127.0.0.1:3500' } },
    { env: { HERMES_HOME: home, HERMES_TUI_SIDECAR_URL: 'http://127.0.0.1:3500' } },
  ]) {
    assert.throws(() => verifyFreshHermesConsole({ ...options, ...changes }), { code: 'AGENT_HUB_CONFLICT' });
  }
});

test('Hermes rejects changed permission, model, effort, workspace, owner and external gateway', async t => {
  const { root, options, receipt, update, mutation } = await fixture(t);
  for (const [changes, pattern] of [
    [{ sandbox: 'read-only' }, /仅支持完全访问/],
    [{ sandbox: 'workspace-write' }, /仅支持完全访问/],
    [{ threadId: 'missing' }, /可验证的本机网关记录/],
    [{ threadId: 'local-' + 'b'.repeat(64) }, /无法读取/],
    [{ cwd: root }, /工作区不一致/],
    [{ model: 'other:gpt-4o' }, /模型不一致/],
    [{ effort: 'low' }, /推理强度/],
    [{ env: { HERMES_HOME: root, HERMES_TUI_GATEWAY_URL: 'ws://other.invalid' } }, /外部终端网关/],
  ]) {
    await assert.rejects(verifyHermesConsolePolicy({ ...options, ...changes }), { message: pattern, code: 'AGENT_HUB_CONFLICT' });
  }
  receipt.policy.request_json = JSON.stringify({ source: 'acp', yolo: false });
  receipt.policy.edit_approval_policy = 'session';
  update();
  await assert.rejects(verifyHermesConsolePolicy(options), /未保存完全访问/);
  receipt.policy.request_json = JSON.stringify({ source: 'acp', yolo: true });
  receipt.profile_id = root;
  update();
  await assert.rejects(verifyHermesConsolePolicy(options), /无法读取/);
  receipt.profile_id = path.join(root, 'profiles', 'team');
  update();
  mutation(db => db.prepare('DELETE FROM gateway_routing WHERE session_key=?').run(route));
  await assert.rejects(verifyHermesConsolePolicy(options), /无法读取/);
});

test('Hermes reports only the owned host editor manifest and rejects another editor or fingerprint', async t => {
  const { home, receipt, options, update } = await fixture(t);
  const sha256 = value => createHash('sha256').update(value).digest('hex');
  const scope = `editor-session:${sha256(`${home}:${threadId}`)}`;
  const name = `editor_agent_hub_${sha256(`${scope}:0`).slice(0, 8)}`;
  const descriptor = { name: 'agent-hub', type: 'http', url: 'http://127.0.0.1:12345/mcp',
    headers: [{ name: 'Authorization', value: 'Bearer local-token' }] };
  const fingerprint = hermesEditorBridgeFingerprint(descriptor);
  // Obtained from Hermes 0.23.4's LoadSessionRequest and gateway fingerprint function.
  assert.equal(fingerprint, '1495a07bbc7a6db96f08179f978014464c7510227a3682fb83f39ae58c5f8f0b');
  assert.equal(hermesEditorBridgeFingerprint({ ...descriptor, name: 'agent_hub' }), null);
  const editor = { scope, fingerprint, names: { 0: name }, schemas: { [`mcp__${name}__track`]: {} } };
  receipt.policy.toolsets = [`mcp-${name}`];
  receipt.policy.editor_mcp_json = JSON.stringify(editor);
  update();
  assert.deepEqual(await verifyHermesConsolePolicy({ ...options, editorMcpFingerprint: fingerprint }), { home, hasEditorMcp: true });
  await assert.rejects(verifyHermesConsolePolicy(options), /无法核对归属/);
  await assert.rejects(verifyHermesConsolePolicy({ ...options, editorMcpFingerprint: 'f'.repeat(64) }), /无法核对归属/);
  editor.names['1'] = 'editor_user_custom_01234567';
  receipt.policy.editor_mcp_json = JSON.stringify(editor);
  update();
  await assert.rejects(verifyHermesConsolePolicy({ ...options, editorMcpFingerprint: fingerprint }), /无法核对归属/);
});
