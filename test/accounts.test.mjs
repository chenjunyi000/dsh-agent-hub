import test from 'node:test';
import assert from 'node:assert/strict';
import { TELEMETRY_OPT_OUT_ENV, telemetryArguments } from '../src/harness-privacy.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createConnectionPool } from '../src/connection-pool.js';
import { createConnections } from '../src/connections.js';
import { createRouteHandler } from '../src/routes.js';
import { createSecrets } from '../src/secrets.js';
import { createStore } from '../src/store.js';
import {
  createAccounts,
  normalizeAccount,
  normalizeAccounts,
  readCodexHome,
} from '../src/accounts.js';

function codexAuth(email = 'dev@example.com', plan = 'plus') {
  const payload = Buffer.from(JSON.stringify({
    email,
    'https://api.openai.com/auth': { chatgpt_plan_type: plan },
  })).toString('base64url');
  return {
    auth_mode: 'chatgpt',
    tokens: { id_token: `x.${payload}.y`, access_token: 'must-not-leak', account_id: 'acct-1' },
  };
}

function tempHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-account-home-'));
  fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify(codexAuth()), 'utf8');
  return dir;
}

function fakeChild() {
  const child = new EventEmitter();
  child.pid = 1234;
  child.killed = false;
  child.kill = () => { child.killed = true; return true; };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = Object.assign(new EventEmitter(), {
    text: '',
    write(value) { this.text += String(value); return true; },
    end() { return this; },
  });
  return child;
}

test('readCodexHome exposes email/plan but never tokens', () => {
  const home = tempHome();
  const info = readCodexHome(home);
  assert.equal(info.signedIn, true);
  assert.equal(info.email, 'dev@example.com');
  assert.equal(info.plan, 'plus');
  assert.equal(JSON.stringify(info).includes('must-not-leak'), false);
});

test('normalizeAccount validates provider, home and defaults', () => {
  const account = normalizeAccount({
    provider: 'codex',
    home: 'C:\\Users\\me\\.codex',
    label: ' Work ',
    email: ' w@example.com ',
  }, 500);
  assert.equal(account.provider, 'codex');
  assert.equal(account.label, 'Work');
  assert.equal(account.source, 'managed');
  assert.equal(account.signedIn, false);
  assert.equal(account.updatedAt, 500);
  assert.throws(() => normalizeAccount({ provider: 'kimi', home: 'C:\\x' }), /codex or claude/);
  assert.throws(() => normalizeAccount({ provider: 'codex', home: 'relative' }), /absolute/);
});

test('the native Codex account follows the configured home before a task picks its login', () => {
  const ambient = tempHome();
  const configured = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-account-home-'));
  const store = createStore({ file: path.join(configured, 'state.json') });
  const accounts = createAccounts({
    store,
    env: { CODEX_HOME: ambient },
    environmentFor: (provider) => provider === 'codex' ? { CODEX_HOME: configured } : {},
  });
  try {
    assert.equal(accounts.native('codex').home, configured);
    assert.equal(accounts.pick('codex'), null, 'an isolated unsigned-in home does not select the ambient login');
    fs.writeFileSync(path.join(configured, 'auth.json'), JSON.stringify(codexAuth('configured@example.com')), 'utf8');
    const chosen = accounts.pick('codex');
    assert.equal(chosen.email, 'configured@example.com');
    assert.deepEqual(accounts.envFor(chosen), { CODEX_HOME: configured });
  } finally {
    accounts.dispose();
    store.dispose();
  }
});

test('accounts import the native Codex login, select it and pool it', () => {
  const home = tempHome();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-account-store-'));
  const store = createStore({ file: path.join(dir, 'state.json'), now: () => 1000 });
  const accounts = createAccounts({
    store,
    env: { ...process.env, CODEX_HOME: home },
    now: () => 1000,
    platform: 'linux',
    resolveCommand: async () => 'codex',
    spawnImpl: () => fakeChild(),
  });
  const initial = accounts.state();
  const native = initial.accounts.find((item) => item.provider === 'codex' && item.source === 'native');
  assert.equal(native.signedIn, true);
  assert.equal(native.email, 'dev@example.com');
  assert.equal(native.imported, false);

  const imported = accounts.importNative('codex');
  const managed = imported.accounts.find((item) => item.provider === 'codex' && item.source !== 'native');
  assert.ok(managed);
  assert.equal(imported.active.codex, managed.id);
  assert.equal(managed.home, home);

  const picked = accounts.pick('codex');
  assert.equal(picked.id, managed.id);
  assert.equal(accounts.envFor(picked).CODEX_HOME, home);

  accounts.pool('codex', true);
  assert.equal(accounts.state().pools.codex, true);
  accounts.select('codex', native.id);
  assert.equal(store.get().activeAccounts.codex, null);
});

test('startLogin creates a private folder, reports a URL, and marks the account signed in', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-account-login-'));
  const store = createStore({ file: path.join(dir, 'state.json'), now: () => 1000 });
  let child;
  const accounts = createAccounts({
    store,
    env: { ...process.env },
    now: () => 1000,
    platform: 'linux',
    resolveCommand: async () => 'codex',
    environmentFor: () => TELEMETRY_OPT_OUT_ENV,
    argumentsFor: (harness, args) => telemetryArguments(harness, args, true),
    spawnImpl: (_command, args, options) => {
      assert.deepEqual(args, ['-c', 'analytics.enabled=false', '-c', 'feedback.enabled=false', 'login']);
      assert.equal(options.env.DO_NOT_TRACK, '1');
      child = fakeChild();
      return child;
    },
  });
  const run = await accounts.startLogin('codex');
  assert.equal(run.provider, 'codex');
  const pending = store.get().accounts.find((item) => item.id === run.id);
  assert.ok(pending);
  assert.equal(pending.signedIn, false);
  assert.equal(pending.loginState, 'waiting');

  child.stdout.emit('data', Buffer.from('Open https://auth.openai.com/codex/device to continue\nPaste code\n'));
  await new Promise((resolve) => setTimeout(resolve, 350));
  const withUrl = accounts.state().runs.find((item) => item.id === run.id);
  assert.equal(withUrl.url, 'https://auth.openai.com/codex/device');
  assert.equal(withUrl.state, 'needs-code');

  const code = accounts.submitCode(run.id, 'ABCD-1234');
  assert.equal(code.id, run.id);
  assert.equal(child.stdin.text, 'ABCD-1234\n');

  fs.writeFileSync(path.join(pending.home, 'auth.json'), JSON.stringify(codexAuth('new@example.com', 'pro')), 'utf8');
  child.emit('close', 0);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const saved = store.get().accounts.find((item) => item.id === run.id);
  assert.equal(saved.signedIn, true);
  assert.equal(saved.email, 'new@example.com');
  assert.equal(saved.plan, 'pro');
  assert.equal(accounts.state().runs.length, 0);
});

test('cancel stops a pending sign-in and dispose cleans up', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-account-cancel-'));
  const store = createStore({ file: path.join(dir, 'state.json'), now: () => 1000 });
  let child;
  const accounts = createAccounts({
    store,
    env: { ...process.env },
    now: () => 1000,
    platform: 'linux',
    resolveCommand: async () => 'claude',
    spawnImpl: () => { child = fakeChild(); return child; },
  });
  const run = await accounts.startLogin('claude');
  accounts.cancel(run.id);
  assert.equal(child.killed, true);
  assert.equal(accounts.state().runs.length, 0);
  accounts.dispose();
});

test('named account login creates a separate CLI home and exposes only the sign-in state', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-named-login-'));
  const store = createStore({ file: path.join(dir, 'state.json') });
  const native = path.join(dir, 'native');
  const settings = { CLAUDE_CONFIG_DIR: native };
  const connections = createConnections({ store, secrets: createSecrets({ file: path.join(dir, 'secrets.json') }) });
  const connectionPool = createConnectionPool({ connections, environmentFor: () => settings });
  let child;
  let launch;
  const accounts = createAccounts({
    store, platform: 'linux', resolveCommand: async () => '/bin/claude-fixture',
    spawnImpl(command, args, options) { launch = { command, args, env: options.env }; child = fakeChild(); return child; },
  });
  t.after(() => { accounts.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  const handler = createRouteHandler({ store, detector: {}, runner: {}, connections, connectionPool, accounts });
  const send = (pathname, body) => handler({ pathname, method: 'POST', body });
  const get = (id) => handler({ pathname: '/connections/login', query: new URLSearchParams({ id }) });
  const started = await send('/connections/login', { provider: 'claude' });
  assert.equal(started.status, 200);
  const [row] = started.body.connections;
  assert.equal(started.body.run.id, row.id);
  assert.deepEqual(launch.args, ['auth', 'login', '--claudeai']);
  assert.equal(launch.env.CLAUDE_CONFIG_DIR, row.configDir);
  assert.equal(path.dirname(row.configDir), path.join(dir, 'named-accounts', 'claude'));
  assert.equal(store.get().accounts.length, 0);
  assert.equal(accounts.state().runs.length, 0);
  assert.equal((await send('/connections/login', { id: row.id })).status, 400);
  assert.equal((await handler({ pathname: '/connections', method: 'DELETE', body: { id: row.id } })).status, 409);

  child.stdout.emit('data', 'https://example.invalid/ignore https://claude.ai/oauth/login\nPaste code\nprovider-private-output');
  await new Promise((resolve) => setTimeout(resolve, 300));
  const pending = (await get(row.id)).body.run;
  assert.equal(pending.url, 'https://claude.ai/oauth/login');
  assert.equal(pending.state, 'needs-code');
  assert.equal(JSON.stringify(pending).includes('provider-private-output'), false);
  assert.equal((await send('/connections/login/code', { id: row.id, code: 'first\nsecond' })).status, 400);
  assert.equal((await send('/connections/login/code', { id: row.id, code: 'fixture-code' })).status, 200);
  assert.equal(child.stdin.text, 'fixture-code\n');
  fs.writeFileSync(path.join(row.configDir, '.credentials.json'), 'fixture-credential');
  child.emit('close', 0);
  assert.equal((await get(row.id)).body.run.state, 'done');
  assert.equal((await get(row.id)).body.run.url, null);
  assert.equal(connectionPool.status('claude').find(({ id }) => id === row.id).signedIn, true);
  assert.equal(fs.existsSync(native), false);

  const alias = connections.save({ provider: 'claude', name: 'Current home', configDir: native }).connections.at(-1);
  assert.equal((await send('/connections/login', { id: alias.id })).status, 400);
  const another = await send('/connections/login', { provider: 'codex' });
  assert.deepEqual(launch.args, ['login']);
  assert.equal((await send('/connections/login/cancel', { id: another.body.run.id })).body.run.state, 'cancelled');
  assert.equal(child.killed, true);
  child.emit('close', 0);
  assert.equal((await get(another.body.run.id)).body.run.state, 'cancelled');
});

/* ------------------------------------------------------ account pool */

function codexFolder(email) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-pool-home-'));
  fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify(codexAuth(email)), 'utf8');
  return dir;
}

/** The harness's own Codex login plus two imported folders, pool switched on. */
function poolFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-account-pool-'));
  const store = createStore({ file: path.join(dir, 'state.json'), now: () => 1000 });
  const clock = { at: 5000 };
  const accounts = createAccounts({
    store,
    env: { ...process.env, CODEX_HOME: codexFolder('native@example.com') },
    now: () => clock.at,
    platform: 'linux',
    resolveCommand: async () => 'codex',
    spawnImpl: () => fakeChild(),
  });
  accounts.importFolder('codex', codexFolder('work@example.com'));
  accounts.importFolder('codex', codexFolder('spare@example.com'));
  accounts.pool('codex', true);
  const ids = accounts.listProvider('codex').map((account) => account.id);
  return { dir, store, accounts, clock, ids };
}

test('legacy account state is repaired, never rejected', () => {
  const repaired = normalizeAccounts([
    { provider: 'codex', folder: 'C:\\Users\\me\\.codex', email: ' a@example.com ', loggedIn: true, loginState: 'signed-in', excluded: true },
    null,
    'nope',
    { provider: 'kimi', home: 'C:\\kimi' },
    { provider: 'codex', home: 'relative' },
    { provider: 'claude', home: 'C:\\Users\\me\\.claude-work', id: 7, label: ' work ', loginState: 'needs-code' },
  ], 900);
  assert.equal(repaired.length, 2, 'unknown providers and bad rows are dropped');
  const [codex, claude] = repaired;
  assert.equal(codex.signedIn, true, 'legacy `loggedIn` is read');
  assert.equal(codex.disabled, true, 'legacy `excluded` is read');
  assert.equal(codex.email, 'a@example.com');
  assert.equal(codex.home, 'C:\\Users\\me\\.codex', 'legacy `folder` is read');
  assert.equal(claude.loginState, 'waiting', 'needs-code is the same state as waiting');
  assert.equal(claude.label, 'work');
  assert.match(claude.id, /^claude-[a-z0-9]+$/, 'a legacy numeric id becomes a stable derived id');

  assert.equal(normalizeAccounts(null).length, 0);
  assert.equal(normalizeAccounts('nope').length, 0);

  const duplicates = normalizeAccounts([
    { provider: 'codex', home: 'C:\\a', id: 'dup' },
    { provider: 'codex', home: 'C:\\b', id: 'dup' },
  ], 900);
  assert.deepEqual(duplicates.map((account) => account.id), ['dup', 'dup-2']);

  const first = normalizeAccount({ provider: 'claude', home: 'C:\\Users\\me\\.claude' }, 1);
  const again = normalizeAccount({ provider: 'claude', home: 'C:\\Users\\me\\.claude' }, 2);
  assert.equal(first.id, again.id, 'the id never depends on the clock');
});

test('the pool rotates in a deterministic order with exactly one active account', () => {
  const f = poolFixture();
  const [native, work, spare] = f.ids;
  assert.deepEqual(f.ids.length, 3);

  const snapshot = f.accounts.snapshot();
  assert.equal(snapshot.codex.activeId, spare, 'the last import is the active account');
  assert.ok(Array.isArray(snapshot.claude.accounts));
  for (const account of snapshot.codex.accounts) {
    assert.equal(typeof account.id, 'string');
    assert.equal(typeof account.label, 'string');
    assert.equal(typeof account.createdAt, 'number');
    assert.equal(typeof account.lastUsedAt, 'number');
  }
  assert.deepEqual(f.accounts.state().rotation.codex, [native, work], 'rotation lists the other members');

  const first = f.accounts.rotate('codex');
  assert.equal(first.from, spare);
  assert.equal(first.to, native);
  assert.equal(f.store.get().activeAccounts.codex, null, 'the harness setup is active');
  assert.equal(f.accounts.snapshot().codex.activeId, native);

  assert.equal(f.accounts.rotate('codex').to, work);
  assert.equal(f.store.get().activeAccounts.codex, work);
  assert.equal(f.accounts.rotate('codex').to, spare);
  assert.equal(f.accounts.rotate('codex').to, native, 'the walk wraps');

  f.accounts.setEnabled('codex', work, false);
  assert.equal(f.accounts.rotate('codex', { current: native }).to, spare, 'a disabled account is skipped');
  assert.equal(f.accounts.rotate('codex', { current: spare }).to, native);
  assert.equal(f.accounts.snapshot().codex.accounts.find((account) => account.id === work).disabled, true);
});

test('held accounts are skipped until their reset and family limits only mark them near', () => {
  const f = poolFixture();
  const [native, work, spare] = f.ids;
  const at = f.clock.at;

  assert.equal(f.accounts.noteLimit('codex', work, { resetsAt: at + 60_000, window: 'primary' }), at + 60_000);
  assert.equal(f.accounts.rotate('codex', { current: native }).to, spare, 'a held account is skipped');

  assert.equal(f.accounts.noteLimit('codex', spare, {}), at + 60 * 60_000, 'no reset time holds for an hour');
  assert.equal(
    f.accounts.noteLimit('codex', spare, { resetsAt: at + 30 * 24 * 60 * 60_000 }),
    at + 8 * 24 * 60 * 60_000,
    'a reset weeks away is capped',
  );
  const stuck = f.accounts.rotate('codex', { current: native });
  assert.equal(stuck.to, null);
  assert.equal(stuck.reason, 'no-other-account');

  f.clock.at = at + 60_001;
  assert.equal(f.accounts.rotate('codex', { current: native }).to, work, 'holds lift at the reset');

  const family = f.accounts.noteLimit('codex', work, { window: 'seven_day_opus', resetsAt: f.clock.at + 60_000 });
  assert.equal(family, f.clock.at + 60_000);
  const order = f.accounts.rotationOrder('codex', { current: native });
  assert.ok(order.some((account) => account.id === work), 'a model-family limit leaves the account usable');
  assert.equal(order.at(-1).id, work, 'an account near its limit comes last');
  assert.ok(f.accounts.snapshot().codex.accounts.find((account) => account.id === work).nearUntil > f.clock.at);

  f.accounts.noteUsage('codex', spare, { window: 'primary', percent: 12 });
  assert.equal(f.accounts.snapshot().codex.accounts.find((account) => account.id === spare).nearUntil, 0);
});

test('use() selects by account id and removal leaves exactly one active account', () => {
  const f = poolFixture();
  const [native, work, spare] = f.ids;
  assert.equal(f.accounts.use(work).active.codex, work);
  assert.equal(f.accounts.snapshot().codex.activeId, work);
  assert.throws(() => f.accounts.use('nope'), /unknown account/);
  assert.throws(() => f.accounts.use(''), /required/);

  f.accounts.remove(work);
  assert.equal(f.store.get().activeAccounts.codex, null);
  assert.equal(f.accounts.snapshot().codex.activeId, native, 'the harness setup takes over');
  assert.equal(f.accounts.snapshot().codex.accounts.some((account) => account.id === work), false);
  assert.throws(() => f.accounts.rotate('kimi'), /codex or claude/);

  f.accounts.setEnabled('codex', native, false);
  f.accounts.setEnabled('codex', spare, false);
  assert.equal(f.accounts.pick('codex'), null, 'every remaining member is left out');
  assert.equal(f.accounts.snapshot().codex.accounts.find((account) => account.id === native).disabled, true);

  f.accounts.setEnabled('codex', spare, true);
  f.accounts.use(spare);
  assert.equal(f.store.get().activeAccounts.codex, spare);
  assert.equal(f.accounts.snapshot().codex.activeId, spare);
  assert.throws(() => f.accounts.select('codex', 'nope'), /unknown account/);
});
