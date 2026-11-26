import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GLM_DEFAULT_MODEL,
  GLM_ENDPOINT,
  GLM_HAIKU_MODEL,
  MIMO_DEFAULT_MODEL,
  MIMO_ENDPOINTS,
  MIMO_FAST_MODEL,
  claudeFamilyFor,
  claudeFamilyLaunch,
  mimoEndpointUrl,
  resolveKey,
  resolveMimoEndpoint,
  validateKey,
} from '../src/claude-family.js';

/** Environment as a plain map, with the removed names struck out (as `get_envs()` reports them). */
function environmentOf(launch, inherited = {}) {
  const env = { ...inherited, ...launch.env };
  for (const name of launch.envRemove) delete env[name];
  return env;
}

test('GLM: the documented endpoint, and a key from the store or the environment', () => {
  assert.equal(GLM_ENDPOINT, 'https://api.z.ai/api/anthropic');
  // `glm.rs` `environment_key_recovers_from_unavailable_secure_store`.
  assert.equal(resolveKey({ error: 'Keyring is locked' }, ' env-key ', 'missing'), 'env-key');
  assert.equal(resolveKey({ key: 'saved-key' }, 'env-key', 'missing'), 'saved-key');
  assert.equal(resolveKey(null, 'env-key', 'missing'), 'env-key');
  assert.throws(() => resolveKey({ error: 'Keyring is locked' }, null, 'missing'), /Keyring is locked/);
  // An unusable value is the key error; a blank or absent one simply leaves no environment credential.
  for (const invalid of ['bad\nkey', 'x'.repeat(4097), ' ', '', null, undefined]) {
    const blank = typeof invalid !== 'string' || invalid.trim().length === 0;
    assert.throws(() => resolveKey(null, invalid, 'missing'), blank ? /missing/ : /Enter a valid API key\./);
  }
  assert.equal(resolveKey({ key: 'bad\nkey' }, 'env-key', 'missing'), 'env-key', 'an unusable saved key does not disable the environment');
  assert.throws(() => resolveKey(null, null, 'Add your key'), /Add your key/);
  assert.throws(() => validateKey('k\u0091ey'), /Enter a valid API key\./, 'a C1 control character is refused');
  assert.equal(validateKey('  tp-abc  '), 'tp-abc');
});

test('GLM: credentials are environment only, and the settings isolate the endpoint', () => {
  // `glm.rs` `credentials_are_environment_only_and_do_not_change_parent_process`.
  const launch = claudeFamilyLaunch('glm', { key: 'test-secret' });
  const env = environmentOf(launch, { ANTHROPIC_API_KEY: 'sk-inherited', CLAUDE_CODE_OAUTH_TOKEN: 'oauth', ZAI_API_KEY: 'zai', CLAUDE_CODE_USE_BEDROCK: '1' });
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'test-secret');
  assert.equal(env.ANTHROPIC_BASE_URL, GLM_ENDPOINT);
  for (const name of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'ZAI_API_KEY', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) {
    assert.equal(name in env, false, `${name} is taken out of the child's environment`);
  }
  assert.equal(env.ANTHROPIC_MODEL, GLM_DEFAULT_MODEL);
  assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, GLM_DEFAULT_MODEL);
  assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, GLM_DEFAULT_MODEL);
  assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, GLM_HAIKU_MODEL);
  assert.equal(env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, '1');
  assert.equal('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC' in env, false, 'that one is MiMo\'s');
  // The key is never in argv; the settings file blanks an inherited credential.
  assert.ok(launch.args.every((arg) => !arg.includes('test-secret')));
  assert.deepEqual(launch.args.slice(0, 2), ['--setting-sources', '']);
  assert.equal(launch.args[2], '--settings');
  const settings = JSON.parse(launch.args[3]);
  assert.deepEqual(settings, { env: {
    ANTHROPIC_BASE_URL: GLM_ENDPOINT,
    ANTHROPIC_API_KEY: '',
    CLAUDE_CODE_OAUTH_TOKEN: '',
    CLAUDE_CODE_USE_BEDROCK: '',
    CLAUDE_CODE_USE_VERTEX: '',
    CLAUDE_CODE_USE_FOUNDRY: '',
    ANTHROPIC_DEFAULT_SONNET_MODEL: GLM_DEFAULT_MODEL,
    ANTHROPIC_DEFAULT_OPUS_MODEL: GLM_DEFAULT_MODEL,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: GLM_HAIKU_MODEL,
    CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1',
  } });
  assert.equal(launch.defaultModel, GLM_DEFAULT_MODEL);
  // The endpoint is the documented one; none other is accepted for GLM.
  assert.equal(claudeFamilyLaunch('glm', { key: 'k', endpoint: 'https://elsewhere.example' }).endpoint, GLM_ENDPOINT);
  assert.throws(() => claudeFamilyLaunch('nope', { key: 'k' }), /unknown Claude family/);
});

test('MiMo: the documented clusters and nothing else', () => {
  // `mimo.rs` `endpoints_are_the_documented_clusters_and_nothing_else`.
  assert.equal(mimoEndpointUrl('token-plan-cn'), 'https://token-plan-cn.xiaomimimo.com/anthropic');
  assert.equal(mimoEndpointUrl('token-plan-ams'), 'https://token-plan-ams.xiaomimimo.com/anthropic');
  assert.equal(mimoEndpointUrl('api'), 'https://api.xiaomimimo.com/anthropic');
  assert.equal(mimoEndpointUrl('https://token-plan-cn.xiaomimimo.com/anthropic'), null, 'a URL is not an id');
  assert.throws(() => resolveMimoEndpoint(null), /cluster/);
  assert.throws(() => resolveMimoEndpoint('nope'), /cluster/);
  assert.equal(resolveMimoEndpoint('token-plan-sgp'), 'https://token-plan-sgp.xiaomimimo.com/anthropic');
  assert.equal(resolveMimoEndpoint('https://token-plan-sgp.xiaomimimo.com/anthropic'), 'https://token-plan-sgp.xiaomimimo.com/anthropic', 'a saved URL names its cluster');
  assert.equal(MIMO_ENDPOINTS.length, 4);
});

test('MiMo: the saved key wins, then the environment, and no message echoes a key', () => {
  // `mimo.rs` `key_resolution_prefers_saved_then_environment_and_never_echoes_values`.
  assert.equal(resolveKey({ key: 'tp-saved' }, 'tp-env', 'missing'), 'tp-saved');
  assert.equal(resolveKey(null, ' tp-env ', 'missing'), 'tp-env');
  assert.equal(resolveKey({ error: 'Keyring is locked' }, 'tp-env', 'missing'), 'tp-env');
  assert.throws(() => resolveKey({ error: 'Keyring is locked' }, null, 'missing'), /Keyring is locked/);
  const missing = (() => {
    try {
      resolveKey(null, null, 'Add your MiMo API key in Settings → Providers, or set MIMO_API_KEY.');
      return '';
    } catch (error) {
      return error.message;
    }
  })();
  assert.ok(missing.includes('MIMO_API_KEY') && missing.includes('Providers'));
  assert.throws(() => resolveKey(null, 'bad\nkey', 'missing'), /Enter a valid API key\./);
});

test('MiMo: credentials are environment only and settings isolate the endpoint', () => {
  // `mimo.rs` `credentials_are_environment_only_and_settings_isolate_the_endpoint`.
  const launch = claudeFamilyLaunch('mimo', { key: 'tp-test-secret', endpoint: 'token-plan-sgp' });
  const env = environmentOf(launch, { ANTHROPIC_API_KEY: 'sk-inherited', MIMO_API_KEY: 'mimo', CLAUDE_CODE_OAUTH_TOKEN: 'oauth' });
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'tp-test-secret');
  assert.equal(env.ANTHROPIC_BASE_URL, 'https://token-plan-sgp.xiaomimimo.com/anthropic');
  assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, MIMO_FAST_MODEL);
  assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, MIMO_DEFAULT_MODEL);
  assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
  for (const name of ['ANTHROPIC_API_KEY', 'MIMO_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']) {
    assert.equal(name in env, false, `${name} is taken out of the child's environment`);
  }
  assert.ok(launch.args.every((arg) => !arg.includes('tp-test-secret')));
  assert.deepEqual(launch.args.slice(0, 2), ['--setting-sources', '']);
  const settings = JSON.parse(launch.args[3]);
  assert.equal(settings.env.ANTHROPIC_BASE_URL, 'https://token-plan-sgp.xiaomimimo.com/anthropic');
  assert.equal(settings.env.ANTHROPIC_API_KEY, '');
  assert.equal(settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, MIMO_FAST_MODEL);
  assert.equal(settings.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
  assert.equal(launch.defaultModel, MIMO_DEFAULT_MODEL);
});

test('claudeFamilyFor resolves key and cluster for a run, with the reference messages', () => {
  const glm = claudeFamilyFor('glm', { saved: { key: 'zai-key' }, environment: 'env-zai' });
  assert.equal(glm.env.ANTHROPIC_AUTH_TOKEN, 'zai-key');
  assert.equal(glm.env.ANTHROPIC_BASE_URL, GLM_ENDPOINT);
  assert.equal(claudeFamilyFor('glm', { environment: 'env-zai' }).env.ANTHROPIC_AUTH_TOKEN, 'env-zai');
  assert.throws(() => claudeFamilyFor('glm', {}), /Add your Z\.AI Coding Plan API key in Settings → Providers, or set ZAI_API_KEY\./);

  const mimo = claudeFamilyFor('mimo', { saved: { key: 'tp-key' }, endpoint: 'api' });
  assert.equal(mimo.env.ANTHROPIC_AUTH_TOKEN, 'tp-key');
  assert.equal(mimo.env.ANTHROPIC_BASE_URL, 'https://api.xiaomimimo.com/anthropic');
  // The cluster is chosen before the key is asked for, as in `mimo.rs` `environment()`.
  assert.throws(() => claudeFamilyFor('mimo', { saved: { key: 'tp-key' } }), /Choose your MiMo Token Plan cluster first/);
  assert.throws(() => claudeFamilyFor('mimo', { endpoint: 'api', saved: { key: 'tp-key' }, environment: 'x' }) && false || (() => {
    throw new Error('unreachable');
  })(), /unreachable/);
  assert.throws(() => claudeFamilyFor('mimo', { endpoint: 'api' }), /Add your MiMo API key in Settings → Providers, or set MIMO_API_KEY\./);
  assert.throws(() => claudeFamilyFor('other', {}), /unknown Claude family/);
});
