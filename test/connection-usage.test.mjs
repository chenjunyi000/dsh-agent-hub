import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createConnections } from '../src/connections.js';
import { createRouteHandler } from '../src/routes.js';
import { createSecrets } from '../src/secrets.js';
import { createStore } from '../src/store.js';
import { createUsage } from '../src/usage.js';

function fixture(context) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-named-usage-'));
  const store = createStore({ file: path.join(root, 'state.json') });
  const secrets = createSecrets({ file: path.join(root, 'secrets.json'), env: {} });
  const connections = createConnections({ store, secrets });
  const clock = { now: 1000 };
  const calls = [];
  const response = utilization => Response.json({ five_hour: { utilization } });
  const remote = { fetch: async (_url, init) => {
    const token = init.headers.authorization;
    assert.ok(['Bearer synthetic-a', 'Bearer synthetic-b', 'Bearer synthetic-default'].includes(token));
    return response(token.endsWith('-a') ? 10 : token.endsWith('-b') ? 80 : 50);
  } };
  const config = label => {
    const configDir = path.join(root, label);
    fs.mkdirSync(configDir);
    fs.writeFileSync(path.join(configDir, '.credentials.json'), JSON.stringify({
      claudeAiOauth: {
        accessToken: `synthetic-${label}`,
        refreshToken: 'synthetic-refresh',
        scopes: ['user:profile'],
      },
    }));
    return configDir;
  };
  const defaultFolder = config('default');
  const usage = createUsage({
    store, secrets, connections,
    env: { CLAUDE_CONFIG_DIR: defaultFolder },
    refreshTtlMs: 20,
    now: () => clock.now,
    fetchImpl: async (url, init) => {
      calls.push({ url, authorization: init.headers.authorization, redirect: init.redirect });
      return remote.fetch(url, init);
    },
  });
  const handler = createRouteHandler({ store, secrets, connections, usage, detector: {}, runner: {} });
  const dispatch = (method, pathname, body, query) => handler({ method, pathname, body, query });
  const add = ({ name, configDir, provider = 'claude', env }) => connections.save({ provider, name, configDir, env }).connections.at(-1);
  const read = row => dispatch('GET', '/usage/connection', undefined, new URLSearchParams({
    connectionId: row.id, revision: row.revision,
  }));
  const refresh = row => dispatch('POST', '/usage/connection/refresh', {
    connectionId: row.id, revision: row.revision,
  });
  context.after(() => {
    usage.dispose();
    fs.rmSync(root, { force: true, recursive: true });
  });
  return { usage, connections, config, clock, calls, remote, dispatch, add, read, refresh, response };
}

test('named Claude quota reads only the selected login and isolates the cached result', async (t) => {
  const f = fixture(t);
  const a = f.add({ name: 'Account A', configDir: f.config('a') });
  const b = f.add({ name: 'Account B', configDir: f.config('b') });
  const custom = f.add({ name: 'Custom', configDir: a.configDir, env: [
    { name: 'ANTHROPIC_BASE_URL', value: 'https://example.test' },
    { name: 'ANTHROPIC_AUTH_TOKEN', value: 'synthetic-custom', secret: true },
  ] });
  const other = f.add({ name: 'Pi', provider: 'pi' });
  assert.equal((await f.read(a)).body.usage.status, 'unchecked');
  assert.equal(f.calls.length, 0);
  const [first, coalesced] = await Promise.all([f.refresh(a), f.refresh(a)]);
  assert.deepEqual(first, coalesced);
  assert.equal(first.body.revision, a.revision);
  assert.equal(first.body.connectionId, a.id);
  assert.equal(first.body.usage.provider, 'claude');
  assert.equal(first.body.usage.limits.fiveHour.usedPercent, 10);
  assert.equal((await f.read(b)).body.usage.status, 'unchecked');
  assert.equal(f.usage.cached().providers.claude.status, 'unchecked');
  assert.equal((await f.refresh(b)).body.usage.limits.fiveHour.usedPercent, 80);
  assert.equal((await f.usage.get('claude')).limits.fiveHour.usedPercent, 50);
  const refused = await f.refresh(custom);
  assert.equal(refused.body.usage.status, 'unavailable');
  assert.match(refused.body.usage.message, /custom endpoint/);
  assert.doesNotMatch(JSON.stringify([first, refused]), /synthetic-/);
  assert.equal((await f.refresh(other)).status, 404);
  assert.equal((await f.refresh({ id: 'invalid', revision: 1 })).status, 400);
  assert.deepEqual(f.calls.map(call => call.authorization), [
    'Bearer synthetic-a', 'Bearer synthetic-b', 'Bearer synthetic-default',
  ]);
  for (const call of f.calls) {
    assert.equal(call.url, 'https://api.anthropic.com/api/oauth/usage');
    assert.equal(call.redirect, 'error');
  }
  f.clock.now += 30;
  f.remote.fetch = async () => new Response(null, { status: 503 });
  const stale = await f.refresh(b);
  assert.equal(stale.body.usage.stale, true);
  assert.equal(stale.body.usage.limits.fiveHour.usedPercent, 80);
  assert.equal((await f.read(a)).body.usage.stale, false);
});

test('editing, deleting and changing launch settings retire in-flight named Claude quota', async (t) => {
  const f = fixture(t);
  const a = f.add({ name: 'Account A', configDir: f.config('a') });
  const b = f.add({ name: 'Account B', configDir: f.config('b') });
  let finish;
  f.remote.fetch = () => new Promise(resolve => { finish = resolve; });
  const outstanding = f.refresh(a);
  assert.equal(typeof finish, 'function');
  const saved = await f.dispatch('PUT', '/connections', {
    id: a.id, name: a.name, provider: a.provider, configDir: b.configDir,
  });
  assert.equal(saved.status, 200);
  const edited = saved.body.connections.find(row => row.id === a.id);
  assert.equal(edited.revision, a.revision + 1);
  finish(f.response(10));
  assert.equal((await outstanding).status, 409);
  assert.equal((await f.read(a)).status, 409);
  assert.equal((await f.read(edited)).body.usage.status, 'unchecked');
  const current = f.refresh(edited);
  finish(f.response(80));
  assert.equal((await current).body.usage.limits.fiveHour.usedPercent, 80);

  f.clock.now += 30;
  const globalEdit = f.refresh(edited);
  f.usage.invalidate('claude');
  finish(f.response(7));
  assert.equal((await globalEdit).status, 409);
  assert.equal((await f.read(edited)).body.usage.status, 'unchecked');

  const deleted = f.refresh(edited);
  assert.equal((await f.dispatch('DELETE', '/connections', { id: edited.id })).status, 200);
  finish(f.response(80));
  assert.equal((await deleted).status, 404);
  assert.equal((await f.read(edited)).status, 404);
  assert.deepEqual(f.calls.map(call => call.authorization), [
    'Bearer synthetic-a', 'Bearer synthetic-b', 'Bearer synthetic-b', 'Bearer synthetic-b',
  ]);
});
