import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MINIMAX_USAGE_SOURCE, parseMinimaxUsage, readMinimaxUsage } from '../src/minimax-usage.js';
import { createUsage } from '../src/usage.js';

function writeLogin(directory, {
  region = 'cn', token = 'fixture-token', status = 'authenticated', expiresAtMs = 2_000_000,
} = {}) {
  const folder = path.join(directory, 'auth', 'prod', region, 'mcode-public');
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, 'auth.json'), JSON.stringify({
    schemaVersion: 1,
    records: { 'com.minimax.mcode.oauth.prod.cn fixture': {
      schemaVersion: 1, accessToken: token, refreshToken: 'fixture-refresh', tokenType: 'Bearer',
      clientId: 'fixture', scopes: ['agent.default'], audience: 'agent-backend', expiresAtMs,
    } },
  }));
  writeFileSync(path.join(folder, 'auth-state.json'), JSON.stringify({
    schemaVersion: 1, status, storeKind: 'file', region, expiresAtMs,
  }));
}

const REMAINS = {
  base_resp: { status_code: 0 },
  model_remains: [{
    model_name: 'MiniMax-M3',
    current_interval_status: 1,
    current_interval_remaining_percent: 82.5,
    end_time: 2_000,
    current_weekly_status: 1,
    current_weekly_remaining_percent: 40,
    weekly_end_time: 3_000,
  }],
};

test('MiniMax windows use the reported remaining percentage and reset time', () => {
  assert.deepEqual(parseMinimaxUsage(REMAINS), [
    { key: 'fiveHour', label: '5 hours', usedPercent: 17.5, resetsAt: 2_000 },
    { key: 'weekly', label: '7 days', usedPercent: 60, resetsAt: 3_000 },
  ]);
});

test('MiniMax skips a video quota row and falls back to used/total counts', () => {
  const value = {
    model_remains: [
      { model_name: 'video-1', current_interval_status: 1, current_interval_remaining_percent: 5, end_time: 100 },
      {
        model_name: 'MiniMax-M3',
        current_interval_status: 1,
        current_interval_total_count: 200,
        current_interval_usage_count: 50,
        end_time: 2_000,
      },
    ],
  };
  assert.deepEqual(parseMinimaxUsage(value), [
    { key: 'fiveHour', label: '5 hours', usedPercent: 25, resetsAt: 2_000 },
  ]);
});

test('MiniMax omits an unlimited window and reports the plan as unlimited', () => {
  assert.deepEqual(parseMinimaxUsage({
    model_remains: [{ model_name: 'MiniMax-M3', current_interval_status: 3, current_weekly_status: 3 }],
  }), []);
});

test('MiniMax usage reads the CLI login and sends its bearer token to the Coding Plan endpoint', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'minimax-usage-'));
  try {
    writeLogin(directory);
    const calls = [];
    const usage = createUsage({
      env: { MCODE_CONFIG_DIR: directory },
      now: () => 1_000_000,
      fetchImpl: async (url, init) => {
        calls.push({ url, headers: init.headers });
        return Response.json(REMAINS);
      },
    });
    const quota = await usage.get('minimax');
    assert.equal(quota.status, 'ready');
    assert.equal(quota.source, MINIMAX_USAGE_SOURCE);
    assert.deepEqual(quota.windows.map(window => [window.key, window.usedPercent, window.resetsAt]), [
      ['fiveHour', 17.5, 2_000], ['weekly', 60, 3_000],
    ]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains');
    assert.equal(calls[0].headers.authorization, 'Bearer fixture-token');
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('MiniMax usage uses the global endpoint for the en region', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'minimax-usage-en-'));
  try {
    writeLogin(directory, { region: 'en' });
    const calls = [];
    const usage = createUsage({
      env: { MCODE_CONFIG_DIR: directory },
      now: () => 1_000_000,
      fetchImpl: async url => { calls.push(url); return Response.json(REMAINS); },
    });
    assert.equal((await usage.get('minimax')).status, 'ready');
    assert.equal(calls[0], 'https://platform.minimax.io/v1/api/openplatform/coding_plan/remains');
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('MiniMax usage reports an expired login without calling the endpoint', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'minimax-usage-expired-'));
  try {
    writeLogin(directory, { expiresAtMs: 500_000 });
    let called = false;
    const usage = createUsage({
      env: { MCODE_CONFIG_DIR: directory },
      now: () => 1_000_000,
      fetchImpl: async () => { called = true; return Response.json(REMAINS); },
    });
    const quota = await usage.get('minimax');
    assert.equal(quota.status, 'signedOut');
    assert.match(quota.message, /expired/);
    assert.equal(called, false);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('MiniMax usage never invents a window when the endpoint refuses the account', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'minimax-usage-refused-'));
  try {
    writeLogin(directory);
    const usage = createUsage({
      env: { MCODE_CONFIG_DIR: directory },
      now: () => 1_000_000,
      fetchImpl: async () => Response.json({ base_resp: { status_code: 1004 } }),
    });
    const quota = await usage.get('minimax');
    assert.equal(quota.status, 'unavailable');
    assert.deepEqual(quota.windows, []);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('readMinimaxUsage reports a missing login instead of throwing', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'minimax-usage-empty-'));
  try {
    const result = await readMinimaxUsage({
      env: { MCODE_CONFIG_DIR: directory }, now: 1_000_000,
      getJson: async () => { throw new Error('must not be called'); },
    });
    assert.equal(result.status, 'signedOut');
    assert.deepEqual(result.windows, []);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
