import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { resolveOpenCodeUsageKey } from '../src/opencode-usage-auth.js';

const unavailable = { code: 'OPENCODE_USAGE_AUTH_UNAVAILABLE' };
const api = key => ({ type: 'api', key });

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-hub-usage-auth-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const folder = path.join(root, 'opencode');
  await fs.mkdir(folder);
  return {
    env: { XDG_DATA_HOME: root, OPENAI_API_KEY: 'synthetic-unrelated-key' },
    authFile: path.join(folder, 'auth.json'),
    database: path.join(folder, 'opencode.db'),
  };
}

test('OpenCode auth content replaces the file while empty and malformed JSON fall back', async t => {
  const { env, authFile } = await fixture(t);
  env.OPENCODE_API_KEY = 'synthetic-environment-key';
  await fs.writeFile(authFile, JSON.stringify({ 'opencode-go': api('synthetic-file-go-key') }));
  for (const content of ['', 'malformed-json']) {
    assert.equal(await resolveOpenCodeUsageKey({ env: { ...env, OPENCODE_AUTH_CONTENT: content } }), 'synthetic-file-go-key');
  }
  const key = input => resolveOpenCodeUsageKey({ env: { ...env, OPENCODE_AUTH_CONTENT: JSON.stringify(input) } });
  assert.equal(await key({ 'opencode-go': api('synthetic-content-go-key'), opencode: api('synthetic-zen-key') }),
    'synthetic-content-go-key');
  assert.equal(await key({}), 'synthetic-environment-key');
  await assert.rejects(key(null), unavailable);
  await assert.rejects(resolveOpenCodeUsageKey({ env: { ...env, OPENCODE_AUTH_CONTENT: 'é'.repeat(128 * 1024 + 1) } }), unavailable);
});

test('OpenCode rejects ambiguous Zen or invalid Go credentials before falling back to another account', async t => {
  const { env, authFile } = await fixture(t);
  await fs.writeFile(authFile, JSON.stringify({ opencode: api('synthetic-zen-key') }));
  assert.equal(await resolveOpenCodeUsageKey({ env }), 'synthetic-zen-key');
  assert.equal(await resolveOpenCodeUsageKey({ env, savedKey: 'synthetic-zen-key' }), 'synthetic-zen-key');
  await assert.rejects(resolveOpenCodeUsageKey({ env, savedKey: 'synthetic-different-key' }), unavailable);
  await assert.rejects(resolveOpenCodeUsageKey({ env: { ...env, OPENCODE_API_KEY: 'synthetic-different-key' } }), unavailable);
  await assert.rejects(resolveOpenCodeUsageKey({ env: { ...env, OPENCODE_API_KEY: 'synthetic-different-key' },
    savedKey: 'synthetic-zen-key' }), unavailable);
  for (const go of [{ type: 'oauth' }, api('bad\nheader'), api('é'), api(null)]) {
    await fs.writeFile(authFile, JSON.stringify({ 'opencode-go': go, opencode: api('synthetic-zen-key') }));
    await assert.rejects(resolveOpenCodeUsageKey({ env, savedKey: 'synthetic-zen-key' }), unavailable);
  }
  await fs.writeFile(authFile, '{');
  await assert.rejects(resolveOpenCodeUsageKey({ env, savedKey: 'synthetic-zen-key' }), unavailable);
  await fs.writeFile(authFile, ' '.repeat(256 * 1024 + 1));
  await assert.rejects(resolveOpenCodeUsageKey({ env, savedKey: 'synthetic-zen-key' }), unavailable);
});

test('OpenCode reads active credentials from its read-only database and honors the auth file first', async t => {
  const { env, authFile, database } = await fixture(t);
  const db = new DatabaseSync(database);
  try {
    db.exec('CREATE TABLE credential (id TEXT, integration_id TEXT, label TEXT, value TEXT, active INTEGER, time_updated INTEGER);');
    const insert = db.prepare('INSERT INTO credential VALUES (?, ?, ?, ?, ?, ?)');
    insert.run('a', 'opencode-go', '', '{"type":"key","key":"synthetic-old-go"}', 1, 10);
    insert.run('b', 'opencode-go', '', '{"type":"key","key":"synthetic-new-go"}', 1, 20);
    insert.run('c', 'opencode-go', '', '{"type":"key","key":"synthetic-inactive-go"}', 0, 50);
    insert.run('d', 'opencode', '', '{"type":"key","key":"synthetic-zen"}', 1, 30);
    insert.run('e', 'openai', '', '{"type":"key","key":"synthetic-unrelated"}', 1, 80);

    assert.equal(await resolveOpenCodeUsageKey({ env }), 'synthetic-new-go');
    await fs.writeFile(authFile, JSON.stringify({ opencode: api('synthetic-file-zen') }));
    assert.equal(await resolveOpenCodeUsageKey({ env }), 'synthetic-file-zen');
    await fs.unlink(authFile);
    insert.run('f', 'opencode-go', '', '{malformed', 1, 40);
    await assert.rejects(resolveOpenCodeUsageKey({ env, savedKey: 'synthetic-fallback' }), unavailable);
    insert.run('g', 'opencode-go', '', ' '.repeat(256 * 1024 + 1), 1, 50);
    await assert.rejects(resolveOpenCodeUsageKey({ env, savedKey: 'synthetic-fallback' }), unavailable);
  } finally {
    db.close();
  }
});

test('OpenCode does not treat unrelated saved providers or generic environment keys as OpenCode credentials', async t => {
  const { env, authFile } = await fixture(t);
  await fs.writeFile(authFile, JSON.stringify({ openai: api('synthetic-unrelated-key') }));
  assert.equal(await resolveOpenCodeUsageKey({ env }), null);
  assert.equal(await resolveOpenCodeUsageKey({ env, savedKey: 'synthetic-plugin-key' }), 'synthetic-plugin-key');
  assert.equal(await resolveOpenCodeUsageKey({ env: { ...env, OPENCODE_API_KEY: 'synthetic-dedicated-env-key' } }),
    'synthetic-dedicated-env-key');
});
