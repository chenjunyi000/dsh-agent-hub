import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parseKimiUsage, readKimiUsage } from '../src/kimi-usage.js';

const LOCAL_BASE = 'https://api.kimi.com/coding/v1';
const GLOBAL_BASE = 'https://api.kimi.ai/coding/v1';
const NOW = Date.parse('2026-11-27T10:00:00Z');
const RESET = '2026-11-27T14:00:00.123456789Z';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-kimi-usage-'));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const env = { USERPROFILE: root, HOME: root };
  const calls = [];
  const query = overrides => readKimiUsage({
    env: { ...env, ...overrides },
    now: NOW,
    async getJson(url, headers) {
      calls.push({ url, headers });
      return { ok: true, value: { usages: { limit_5h: { used_ratio: 0.2, reset_time: RESET } } } };
    },
  });
  const write = async (name, value) => {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
  };
  return { root, env, calls, query, write };
}

function config(selected) {
  return {
    default_model: 'selected',
    models: { selected: { provider: 'plan' } },
    providers: {
      plan: { type: 'kimi', base_url: LOCAL_BASE, api_key: 'synthetic-selected', ...selected },
      unrelated: { type: 'openai', api_key: 'synthetic-unrelated' },
    },
  };
}

test('uses only the TOML default-model provider on a fixed Kimi Code endpoint', async t => {
  const f = await fixture(t);
  await f.write('.kimi-code/config.toml', `
defaultModel = "kimi-code/k3"
[models."kimi-code/k3"]
provider = "managed:kimi-code"
[providers."managed:kimi-code"]
type = 'kimi'
baseUrl = "${GLOBAL_BASE}/"
apiKey = "synthetic-plan"
[providers.unrelated]
type = "openai"
api_key = "synthetic-unrelated"
`);
  await f.write('.kimi-code/config.json', config());
  const answer = await f.query();
  assert.equal(answer.status, 'ready');
  assert.equal(answer.dashboardUrl, 'https://www.kimi.ai/code/console');
  assert.deepEqual(answer.windows, [{
    key: 'fiveHour', label: '5 hours', usedPercent: 20, resetsAt: Date.parse(RESET),
  }]);
  assert.deepEqual(f.calls, [{ url: `${GLOBAL_BASE}/usages`, headers: { authorization: 'Bearer synthetic-plan' } }]);
  assert.doesNotMatch(JSON.stringify(answer), /synthetic/);
});

test('limits OAuth to an unexpired access token and the expected login file and issuer', async t => {
  const f = await fixture(t);
  await f.write('.kimi-code/config.toml', `
default_model = "selected"
models.selected = { provider = "main" }
providers.main = { type = "kimi", base_url = "${LOCAL_BASE}", oauth = { storage = "file", key = "oauth/kimi-code" } }
`);
  const filename = '.kimi-code/credentials/kimi-code.json';
  assert.equal((await f.query()).status, 'signedOut');
  await f.write(filename, { expires_at: NOW / 1000 + 20, access_token: 'synthetic-expired', refresh_token: 'synthetic-refresh' });
  assert.equal((await f.query()).status, 'signedOut');
  assert.equal(f.calls.length, 0);
  await f.write(filename, { expires_at: NOW / 1000 + 3600, access_token: 'synthetic-fresh', refresh_token: 'synthetic-refresh' });
  assert.equal((await f.query({ KIMI_CODE_OAUTH_HOST: 'https://example.test' })).status, 'unavailable');
  assert.equal((await f.query({ KIMI_OAUTH_HOST: 'https://example.test' })).status, 'unavailable');
  assert.equal((await f.query({ KIMI_CODE_BASE_URL: GLOBAL_BASE })).status, 'unavailable');
  assert.equal(f.calls.length, 0);
  const answer = await f.query({ KIMI_API_KEY: 'synthetic-other' });
  assert.equal(answer.status, 'ready');
  assert.deepEqual(f.calls, [{ url: `${LOCAL_BASE}/usages`, headers: { authorization: 'Bearer synthetic-fresh' } }]);
  assert.doesNotMatch(JSON.stringify(answer), /synthetic/);
});

test('an explicit home is authoritative and ambiguous or malformed defaults send no requests', async t => {
  const f = await fixture(t);
  await f.write('.kimi/config.json', config());
  await f.write('.kimi-code/config.json', config({ api_key: 'synthetic-second' }));
  assert.equal((await f.query()).status, 'unavailable');
  assert.equal((await f.query({ KIMI_CODE_HOME: 'relative' })).status, 'unavailable');
  assert.equal((await f.query({ KIMI_CODE_HOME: path.join(f.root, 'missing') })).status, 'signedOut');
  await f.write('.kimi-code/config.toml', 'BROKEN_CONFIG synthetic-marker');
  const broken = await f.query({ KIMI_CODE_HOME: path.join(f.root, '.kimi-code') });
  assert.equal(broken.status, 'unavailable');
  assert.doesNotMatch(JSON.stringify(broken), /synthetic-marker/);
  assert.equal(f.calls.length, 0);
  assert.equal((await f.query({ KIMI_SHARE_DIR: path.join(f.root, '.kimi') })).status, 'ready');
  assert.equal(f.calls.length, 1);
});

test('an ordinary platform key, an unrelated provider, and custom URLs never trigger an account request', async t => {
  const f = await fixture(t);
  const candidate = 'synthetic-platform-key';
  assert.equal((await f.query({ KIMI_API_KEY: candidate })).status, 'signedOut');
  await f.write('.kimi-code/config.json', config({ type: 'openai' }));
  assert.equal((await f.query({ KIMI_API_KEY: candidate })).status, 'unsupported');
  await f.write('.kimi-code/config.json', config());
  for (const base of [
    'https://api.moonshot.ai/v1', 'https://api.kimi.com.example.test/coding/v1',
    'https://private@api.kimi.com/coding/v1', `${LOCAL_BASE}?key=synthetic`,
  ]) {
    assert.equal((await f.query({ KIMI_API_KEY: candidate, KIMI_BASE_URL: base })).status, 'unsupported');
  }
  assert.equal(f.calls.length, 0);
  const answer = await f.query({ KIMI_API_KEY: 'synthetic-coding-plan-key' });
  assert.equal(answer.status, 'ready');
  assert.equal(f.calls[0].headers.authorization, 'Bearer synthetic-coding-plan-key');
});

test('normalizes current and legacy quota windows and rejects unreported ratios', () => {
  const windows = parseKimiUsage({
    usages: {
      limit_5h: { used_ratio: '0.0125', reset_time: RESET },
      limit_month_total: { used_ratio: 1.4, reset_time: 'synthetic' },
      limit_month_code: { used_ratio: 'NaN' },
    },
    usage: { limit: '2048', remaining: '1834', resetTime: RESET },
  });
  assert.deepEqual(windows.map(({ key, usedPercent, resetsAt }) => [key, usedPercent, resetsAt]), [
    ['fiveHour', 1.25, Date.parse(RESET)],
    ['monthlyTotal', 100, null],
    ['weekly', 214 / 2048 * 100, Date.parse(RESET)],
  ]);
  assert.equal(parseKimiUsage({ limits: [{
    window: { timeUnit: 'TIME_UNIT_SECOND', duration: '18000' }, detail: { limit: 200, used: 139 },
  }] })[0].usedPercent, 69.5);
  assert.deepEqual(parseKimiUsage({ usage: { used: 0, limit: 0 }, usages: {
    limit_5h: { used_ratio: null }, limit_7d: { used_ratio: '0x23' },
  } }), []);
});
