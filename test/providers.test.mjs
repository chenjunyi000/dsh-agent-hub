import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSecrets } from '../src/secrets.js';
import { createStore } from '../src/store.js';
import { providerEnv, providerRows, resolveProviderId, selectProvider } from '../src/providers.js';

function tempSecrets() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-secrets-'));
  return createSecrets({ file: path.join(dir, 'secrets.json'), env: {} });
}

test('secrets are stored, returned, and never listed as values', () => {
  const secrets = tempSecrets();
  assert.equal(secrets.source('ANTHROPIC_API_KEY'), 'none');
  assert.equal(secrets.get('ANTHROPIC_API_KEY'), '');
  secrets.set('ANTHROPIC_API_KEY', 'sk-test');
  assert.equal(secrets.source('ANTHROPIC_API_KEY'), 'saved');
  assert.equal(secrets.get('ANTHROPIC_API_KEY'), 'sk-test');
  assert.deepEqual(secrets.names(), ['ANTHROPIC_API_KEY']);
  assert.equal(secrets.remove('ANTHROPIC_API_KEY'), true);
  assert.equal(secrets.source('ANTHROPIC_API_KEY'), 'none');
});

test('environment values are used when no saved value exists', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-secrets-env-'));
  const secrets = createSecrets({ file: path.join(dir, 'secrets.json'), env: { DEEPSEEK_API_KEY: 'env-key' } });
  assert.equal(secrets.source('DEEPSEEK_API_KEY'), 'env');
  assert.equal(secrets.get('DEEPSEEK_API_KEY'), 'env-key');
  secrets.set('DEEPSEEK_API_KEY', 'saved-key');
  assert.equal(secrets.source('DEEPSEEK_API_KEY'), 'saved');
  assert.equal(secrets.get('DEEPSEEK_API_KEY'), 'saved-key');
});

test('provider rows expose key presence and installed state without secrets', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-provider-rows-'));
  const store = createStore({ file: path.join(dir, 'state.json'), now: () => 1 });
  const secrets = createSecrets({ file: path.join(dir, 'secrets.json'), env: {} });
  secrets.set('ANTHROPIC_API_KEY', 'sk-test');
  const rows = providerRows(store.get(), secrets, {
    claude: { installed: true, version: '2.1.0' },
    deepseek: { installed: true, version: '0.2.0' },
  });
  const claude = rows.find((row) => row.id === 'claude');
  assert.equal(claude.keyState, 'saved');
  assert.equal(claude.installed, true);
  assert.equal(claude.version, '2.1.0');
  assert.equal(JSON.stringify(rows).includes('sk-test'), false);
});

test('providerEnv applies the selected base URL and key', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-provider-env-'));
  const store = createStore({ file: path.join(dir, 'state.json'), now: () => 1 });
  const secrets = createSecrets({ file: path.join(dir, 'secrets.json'), env: {} });
  secrets.set('DEEPSEEK_API_KEY', 'ds-key');
  const state = store.get();
  const provider = state.providers.find((item) => item.id === 'deepseek');
  provider.baseUrl = 'https://example.test/v1';
  state.providers = state.providers.map((item) => (item.id === 'deepseek' ? provider : item));

  const result = providerEnv(state, secrets, 'deepseek');
  assert.equal(result.provider.id, 'deepseek');
  assert.equal(result.env.DEEPSEEK_BASE_URL, 'https://example.test/v1');
  assert.equal(result.env.DEEPSEEK_API_KEY, 'ds-key');
});

test('selectProvider prefers the exact provider id and respects enabled=false', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-provider-select-'));
  const store = createStore({ file: path.join(dir, 'state.json'), now: () => 1 });
  const state = store.get();
  assert.equal(selectProvider(state, 'claude').id, 'claude');
  assert.equal(selectProvider(state, 'claude', 'glm').id, 'glm');
  state.providers = state.providers.map((item) => (item.id === 'claude' ? { ...item, enabled: false } : item));
  assert.equal(selectProvider(state, 'claude', 'claude'), undefined);
});

test('a provider id belongs to one harness: mismatched and unknown ids resolve to null', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-provider-owner-'));
  const store = createStore({ file: path.join(dir, 'state.json'), now: () => 1 });
  const state = store.get();

  assert.equal(resolveProviderId(state, 'claude', 'glm'), 'glm', 'GLM is a Claude Code provider row');
  assert.equal(resolveProviderId(state, 'claude', '  MIMO '), 'mimo', 'ids are trimmed and case-folded');
  assert.equal(resolveProviderId(state, 'codex', 'glm'), null, 'codex does not own the GLM row');
  assert.equal(resolveProviderId(state, 'claude', 'not-a-provider'), null, 'an unknown id is null, never fatal');
  assert.equal(resolveProviderId(state, 'claude', ''), null);
  assert.equal(resolveProviderId(state, 'claude', null), null);
  assert.equal(resolveProviderId(state, 'claude', 7), null);
  assert.equal(resolveProviderId({}, 'claude', 'glm'), null, 'a state without providers is not fatal');

  assert.equal(selectProvider(state, 'codex', 'glm'), undefined, 'selectProvider refuses a foreign row');
  assert.equal(selectProvider(state, 'claude', 'nope'), undefined);
  assert.equal(selectProvider(state, 'claude', 'glm').id, 'glm');
});

test('providerEnv selects the GLM environment for claude and falls back on a mismatch', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-provider-glm-'));
  const store = createStore({ file: path.join(dir, 'state.json'), now: () => 1 });
  const secrets = createSecrets({ file: path.join(dir, 'secrets.json'), env: {} });
  secrets.set('ZAI_API_KEY', 'zai-key');
  secrets.set('OPENAI_API_KEY', 'openai-key');
  const state = store.get();

  const glm = providerEnv(state, secrets, 'claude', 'glm');
  assert.equal(glm.provider.id, 'glm');
  assert.equal(glm.env.ANTHROPIC_BASE_URL, 'https://api.z.ai/api/anthropic');
  assert.equal(glm.env.ZAI_API_KEY, 'zai-key');
  assert.equal(glm.env.ANTHROPIC_AUTH_TOKEN, 'zai-key', 'anthropic-compatible providers set the token variable');
  assert.equal(JSON.stringify(glm.env).includes('ANTHROPIC_API_KEY'), false);

  // The Claude row itself is used when the id is absent or unknown.
  const own = providerEnv(state, secrets, 'claude', null);
  assert.equal(own.provider.id, 'claude');
  assert.equal(own.env.ANTHROPIC_BASE_URL, undefined);
  assert.equal(providerEnv(state, secrets, 'claude', 'not-a-provider').provider.id, 'claude');

  // A codex assignment never receives the Claude-compatible GLM environment.
  const foreign = providerEnv(state, secrets, 'codex', 'glm');
  assert.equal(foreign.provider.id, 'codex');
  assert.equal(foreign.env.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(foreign.env.ZAI_API_KEY, undefined);
  assert.equal(foreign.env.OPENAI_API_KEY, 'openai-key');

  // An unknown agent id must not throw either.
  const unknownAgent = providerEnv(state, secrets, 'not-an-agent', 'glm');
  assert.equal(unknownAgent.provider, null);
  assert.deepEqual(unknownAgent.env, {});
});
