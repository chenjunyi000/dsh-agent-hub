import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createConnectionPool } from '../src/connection-pool.js';

const now = 1_700_000_000_000;
const exhausted = { failed: true, workspaceCreditsExhausted: true };
const login = (workspace, access = `synthetic-${workspace}`) => ({
  auth_mode: 'chatgpt',
  tokens: { account_id: workspace, access_token: access },
});

function fixture(t, defaultAuth, { namedEnabled = true, legacyEnabled = false, cannotCarry = [], cannotMaterialize = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-workspace-credits-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rows = [];
  const legacyRows = [];
  const launches = [];
  const carries = [];
  const materializations = [];
  const holds = {};
  const pools = namedEnabled ? ['codex', 'claude'] : ['claude'];
  const legacy = { enabled: legacyEnabled, candidates: legacyRows };
  function mkHome(name, auth, config) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    if (auth) fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify(auth));
    if (config) fs.writeFileSync(path.join(dir, 'config.toml'), config);
    return dir;
  }
  const defaultHome = mkHome('default', defaultAuth);
  const add = (id, auth, { config, projected = false, ...connection } = {}) => {
    const row = {
      id, name: id, provider: 'codex', env: {}, secretEnv: [],
      configDir: mkHome(id, auth, config), ...connection,
    };
    (projected ? legacyRows : rows).push(row);
    return row;
  };
  const pool = createConnectionPool({
    connections: {
      list: () => ({ pools, connections: rows, poolHolds: holds }),
      launch: (row) => launches.push(row?.id ?? ''),
      setPoolHold: (provider, id, until) => { holds[`${provider}/${id}`] = until; },
      legacyWorkspaceCredits: () => legacy,
      materializeWorkspaceCredit: (row) => {
        materializations.push(row.id);
        if (cannotMaterialize.includes(row.id)) throw new Error('Synthetic save failure');
        const saved = { ...row, id: `named-${row.id}` };
        rows.push(saved);
        legacyRows[legacyRows.indexOf(row)] = saved;
        return saved;
      },
    },
    environmentFor: (provider) => ({ [provider === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR']: defaultHome }),
    now: () => now,
    carry: (...args) => {
      carries.push(args);
      return !cannotCarry.includes(path.basename(args[2]));
    },
  });
  return { add, pool, defaultHome, launches, carries, holds, rows, pools, legacy, materializations };
}

test('workspace exhaustion moves from the default login to an independent authenticated workspace', (t) => {
  const current = login('workspace-a');
  const { add, pool, defaultHome, launches, carries } = fixture(t, current);
  add('same-directory', null, { configDir: defaultHome });
  add('copied-auth', current);
  add('same-workspace', login('WORKSPACE-A', 'synthetic-another-user'));
  add('unsigned', null);
  add('empty-auth', {});
  add('unknown-identity', { auth_mode: 'chatgpt', tokens: { access_token: 'synthetic' } });
  add('api-key', { auth_mode: 'apikey', OPENAI_API_KEY: 'synthetic-key' });
  add('key-with-metadata', { ...login('workspace-b', ''), OPENAI_API_KEY: 'synthetic-key' });
  add('loopback-env', login('workspace-b'), { env: { OPENAI_BASE_URL: 'http://127.0.0.1:1234/v1' } });
  add('loopback-config', login('workspace-c'), { config: '"chatgpt_base_url" = "http://127.0.0.1:1234/backend-api"' });
  add('loopback-arg', login('workspace-d'), { args: ['-c', 'chatgpt_base_url="http://127.0.0.1:1234"'] });
  add('mock', login('workspace-e'), { env: { CODEX_TEST_MODE: '1' } });
  add('secret-override', login('workspace-f'), { secretEnv: ['CODEX_API_KEY'] });
  const spare = add('spare', login('workspace-independent'), {
    config: 'model_provider = "openai"\ncli_auth_credentials_store = "file"\nmodel = "synthetic-model"\n',
  });

  const move = pool.choose('codex', null, 'resume-1', exhausted);
  assert.equal(move.current.id, '');
  assert.equal(move.next.id, spare.id);
  assert.equal(move.reason, 'limit');
  assert.deepEqual(launches, [spare.id]);
  assert.deepEqual(carries, [['codex', defaultHome, spare.configDir, 'resume-1']]);
  assert.doesNotMatch(JSON.stringify(move), /synthetic-workspace/);
});

test('named workspace can move to default, and attempted workspace aliases cannot be retried', (t) => {
  const { add, pool, launches } = fixture(t, login('workspace-a'));
  const current = add('work', login('workspace-b'));
  const previous = add('previous', login('workspace-c'));
  add('previous-alias', login('workspace-c', 'synthetic-new-login'));
  add('same-workspace', login('workspace-b'));
  const move = pool.choose('codex', current, null, { ...exhausted, attempted: new Set([current.id, previous.id]) });
  assert.equal(move.current.id, current.id);
  assert.equal(move.next.id, '');
  assert.equal(pool.choose('codex', current, null, {
    ...exhausted, attempted: new Set(['', current.id, previous.id]),
  }), null);
  assert.deepEqual(launches, ['']);
});

test('no proven workspace means no switch or transcript carry', (t) => {
  const { add, pool, carries, launches } = fixture(t, {});
  const work = add('work', login('workspace-a'));
  const expired = `x.${Buffer.from(JSON.stringify({ exp: now / 1000 })).toString('base64url')}.y`;
  add('expired', login('workspace-b', expired));
  add('loopback', login('workspace-c'), { config: 'openai_base_url = "http://localhost:9999/v1"' });
  add('same', login('workspace-a'));

  assert.equal(pool.choose('codex', null, 'resume-2', exhausted), null);
  assert.equal(pool.choose('codex', work, 'resume-2', exhausted), null);
  assert.deepEqual(launches, []);
  assert.deepEqual(carries, []);
});

test('workspace failures leave timed pool records alone and ordinary limits retain their behavior', (t) => {
  const { add, pool, holds } = fixture(t, {});
  const ordinary = add('ordinary', {}, { env: { CODEX_API_KEY: 'synthetic-key' } });
  assert.equal(pool.choose('codex', null, null, { failed: true }).next.id, ordinary.id);
  pool.noteLimit('codex', '', { limitKind: 'workspace-credits' });
  pool.noteLimit('codex', '', { limitKind: 'workspace-credits', window: 'primary', resetsAt: now + 10_000 });
  assert.deepEqual(holds, {});
  assert.equal(pool.status('codex')[0].nearUntil, null);
  pool.noteLimit('codex', '', { window: 'primary' });
  assert.equal(holds['codex/'], now + 60 * 60_000);
  pool.noteLimit('codex', '', { limitKind: 'workspace-credits' });
  assert.equal(holds['codex/'], now + 60 * 60_000);
  pool.noteLimit('claude', '', { window: 'seven_day_opus', resetsAt: now + 20_000 });
  assert.equal(pool.status('claude')[0].nearUntil, now + 20_000);
  assert.equal(pool.status('claude')[0].limitedUntil, null);
});

test('the enabled legacy pool supplies a workspace fallback with the named pool disabled', (t) => {
  const { add, pool, rows, legacy, pools, materializations, carries, launches, defaultHome, holds } = fixture(
    t, login('workspace-a'), { namedEnabled: false, legacyEnabled: true, cannotCarry: ['no-carry'], cannotMaterialize: ['no-save'] },
  );
  add('unrelated-named', login('workspace-b'));
  add('same-workspace', login('workspace-a'), { projected: true });
  add('mock-legacy', login('workspace-c'), {
    projected: true, config: 'chatgpt_base_url = "http://localhost:9999/backend-api"',
  });
  const noCarry = add('no-carry', login('workspace-d'), { projected: true });
  const noSave = add('no-save', login('workspace-e'), { projected: true });
  const spare = add('legacy-spare', login('workspace-f'), { projected: true });
  add('unused-legacy', login('workspace-g'), { projected: true });

  assert.equal(pool.choose('codex', null, null, { failed: true }), null);
  assert.equal(pool.enabled('codex'), false);
  const move = pool.choose('codex', null, 'resume-legacy', exhausted);
  assert.equal(move.current.id, '');
  assert.equal(move.next.id, 'named-legacy-spare');
  assert.equal(move.next.connection, rows.at(-1));
  assert.deepEqual(rows.map(({ id }) => id), ['unrelated-named', move.next.id]);
  assert.deepEqual(launches, [move.next.id]);
  assert.deepEqual(materializations, [noSave.id, spare.id]);
  assert.deepEqual(carries, [noCarry, noSave, spare].map(({ configDir }) => ['codex', defaultHome, configDir, 'resume-legacy']));
  assert.equal(legacy.enabled, true);
  assert.deepEqual(pools, ['claude']);
  assert.deepEqual(holds, {});
});

test('the legacy pool reuses its registered match and ignores unrelated named connections', (t) => {
  const { add, pool, legacy, materializations, launches } = fixture(
    t, login('workspace-a'), { namedEnabled: false, legacyEnabled: true },
  );
  const assigned = add('assigned', login('workspace-a'));
  add('unrelated', login('workspace-b'));
  const matching = add('matching', login('workspace-c'));
  legacy.candidates.push(matching);
  assert.equal(pool.choose('codex', assigned, null, exhausted).next.connection, matching);
  assert.equal(pool.choose('codex', assigned, null, { ...exhausted, attempted: new Set([matching.id]) }), null);
  legacy.enabled = false;
  assert.equal(pool.choose('codex', assigned, null, exhausted), null);
  assert.deepEqual(launches, [matching.id]);
  assert.deepEqual(materializations, []);
});

test('manual alternatives expose only registered, safe connections even with automatic pools disabled', (t) => {
  const { add, pool, materializations, carries } = fixture(t, login('workspace-a'), { namedEnabled: false });
  add('copy', login('workspace-a'));
  add('custom', login('workspace-b'), { env: { CODEX_BASE_URL: 'http://localhost:9999' } });
  add('unregistered', login('workspace-c'), { projected: true });
  const independent = add('independent', login('workspace-d'));

  assert.deepEqual(pool.workspaceCreditAlternatives('codex', null), [{ id: independent.id, name: independent.name }]);
  assert.deepEqual(pool.workspaceCreditAlternatives('claude', null), []);
  assert.deepEqual(materializations, []);
  assert.deepEqual(carries, []);
});
