/**
 * GLM and MiMo: two plans that run through the Claude Code binary.
 *
 * Neither has a program of its own. Each starts `claude` with an
 * Anthropic-compatible endpoint and its own key, and with a `--settings`
 * payload that keeps the user's own Claude configuration out of the way: an
 * inherited Anthropic credential or gateway must never replace this key.
 * Everything is private to that child process; the key never enters argv.
 *
 * Ported from the reference:
 *  - `providers/glm.rs`  (Z.AI Coding Plan): `ENDPOINT`, `DEFAULT_MODEL`,
 *    `HAIKU_MODEL`, `resolve_key`, `apply_environment`, `arguments`;
 *  - `providers/mimo.rs` (Xiaomi MiMo Token Plan): `ENDPOINTS`, `DEFAULT_MODEL`,
 *    `FAST_MODEL`, `endpoint_url`, `resolve_endpoint`, `resolve_key`,
 *    `apply_environment`, `arguments`;
 *  - `provider_settings.rs::validate_key`.
 */
function fail(message) {
  const error = new Error(message);
  error.code = 'AGENT_HUB_CLAUDE_FAMILY';
  return error;
}

/* --------------------------------------------------------------------- GLM */

/** Z.AI's documented Anthropic-compatible Coding Plan endpoint (`glm.rs::ENDPOINT`). */
export const GLM_ENDPOINT = 'https://api.z.ai/api/anthropic';
/** `glm.rs::DEFAULT_MODEL`. */
export const GLM_DEFAULT_MODEL = 'glm-5.3';
/** `glm.rs::HAIKU_MODEL`: Claude Code's Haiku slot runs background work. */
export const GLM_HAIKU_MODEL = 'glm-5.3-flash';
export const GLM_KEY_ENV = 'ZAI_API_KEY';

/** The harnesses that run through the Claude Code binary. */
export const CLAUDE_FAMILIES = Object.freeze(['glm', 'mimo']);

/* -------------------------------------------------------------------- MiMo */

/** `mimo.rs::DEFAULT_MODEL`. */
export const MIMO_DEFAULT_MODEL = 'mimo-v2.6-pro';
/** `mimo.rs::FAST_MODEL`: Flash costs a third of Pro in the Haiku slot. */
export const MIMO_FAST_MODEL = 'mimo-v2.6-flash';
export const MIMO_KEY_ENV = 'MIMO_API_KEY';

/** `mimo.rs::ENDPOINTS`: the Token Plan clusters, plus the pay-as-you-go API. */
export const MIMO_ENDPOINTS = Object.freeze([
  Object.freeze(['token-plan-cn', 'https://token-plan-cn.xiaomimimo.com/anthropic', 'Token Plan · China cluster']),
  Object.freeze(['token-plan-sgp', 'https://token-plan-sgp.xiaomimimo.com/anthropic', 'Token Plan · Singapore cluster']),
  Object.freeze(['token-plan-ams', 'https://token-plan-ams.xiaomimimo.com/anthropic', 'Token Plan · Europe cluster']),
  Object.freeze(['api', 'https://api.xiaomimimo.com/anthropic', 'Pay-as-you-go API']),
]);

/** `mimo.rs::endpoint_url`: the URL of a cluster id, or null for anything else. */
export function mimoEndpointUrl(id) {
  return MIMO_ENDPOINTS.find(([known]) => known === id)?.[1] ?? null;
}

/** The id a cluster is saved as: its id, or the id its URL was entered as. */
function mimoEndpointId(saved) {
  const value = typeof saved === 'string' ? saved.trim() : '';
  if (value.length === 0) return null;
  return MIMO_ENDPOINTS.find(([known, url]) => known === value || url === value)?.[0] ?? null;
}

/** `mimo.rs::resolve_endpoint`. */
export function resolveMimoEndpoint(saved) {
  const id = mimoEndpointId(saved);
  if (id === null) {
    throw fail(`Choose your MiMo Token Plan cluster first: Settings → Providers → MiMo Token Plan → base URL, one of ${MIMO_ENDPOINTS.map(([, url]) => url).join(', ')}.`);
  }
  return mimoEndpointUrl(id);
}

/* -------------------------------------------------------------------- keys */

/**
 * `provider_settings.rs::validate_key`: trimmed, non-empty, at most 4096
 * bytes, no control character.
 */
export function validateKey(key) {
  const value = typeof key === 'string' ? key.trim() : '';
  if (value.length === 0 || Buffer.byteLength(value, 'utf8') > 4096 || /[\u0000-\u001f\u007f-\u009f]/.test(value)) {
    throw fail('Enter a valid API key.');
  }
  return value;
}

/**
 * The key a run uses: the saved one when there is a usable one, else the
 * process environment's (`glm.rs` / `mimo.rs` `resolve_key`). A saved key that
 * is unusable, or a secure store that cannot be read, must not disable an
 * environment credential: the environment is tried next, and only when it has
 * nothing is the saved key's own error reported.
 *
 * `saved` is `{ key }` for a stored value, `{ error }` when the store could
 * not be read, or null for nothing stored. The message never echoes a key.
 */
export function resolveKey(saved, environment, missing) {
  let stored = null;
  if (saved?.error) {
    stored = { error: saved.error };
  } else if (saved?.key != null) {
    try {
      stored = { key: validateKey(saved.key) };
    } catch (error) {
      stored = { error: error?.message ?? String(error) };
    }
  }
  if (stored?.key !== undefined) return stored.key;
  if (typeof environment === 'string' && environment.trim().length > 0) return validateKey(environment);
  if (stored?.error) throw fail(stored.error);
  throw fail(missing);
}

/* ------------------------------------------------------------------ launch */

/** Variables a family sets, and those it takes out of the child's environment. */
const SHARED_BLANKED = Object.freeze({
  ANTHROPIC_API_KEY: '',
  CLAUDE_CODE_OAUTH_TOKEN: '',
  CLAUDE_CODE_USE_BEDROCK: '',
  CLAUDE_CODE_USE_VERTEX: '',
  CLAUDE_CODE_USE_FOUNDRY: '',
});

function settingsPayload(family, endpoint, disableAllHooks = false) {
  const env = family === 'glm'
    ? { ANTHROPIC_BASE_URL: endpoint, ...SHARED_BLANKED, ANTHROPIC_DEFAULT_SONNET_MODEL: GLM_DEFAULT_MODEL, ANTHROPIC_DEFAULT_OPUS_MODEL: GLM_DEFAULT_MODEL, ANTHROPIC_DEFAULT_HAIKU_MODEL: GLM_HAIKU_MODEL, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1' }
    : { ANTHROPIC_BASE_URL: endpoint, ...SHARED_BLANKED, ANTHROPIC_DEFAULT_SONNET_MODEL: MIMO_DEFAULT_MODEL, ANTHROPIC_DEFAULT_OPUS_MODEL: MIMO_DEFAULT_MODEL, ANTHROPIC_DEFAULT_HAIKU_MODEL: MIMO_FAST_MODEL, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
  return JSON.stringify(disableAllHooks ? { env, disableAllHooks: true } : { env });
}

/** Command metadata needs provider-specific settings but no account credentials. */
export function familyDiscoverySettings(family, endpoint) {
  const url = family === 'glm' ? GLM_ENDPOINT : resolveMimoEndpoint(endpoint);
  return ['--setting-sources', '', '--settings', settingsPayload(family, url, true)];
}

/**
 * claudeFamilyLaunch(family, { key, endpoint }) -> { args, env, envRemove, defaultModel }
 *
 * `family` is `'glm'` or `'mimo'`; `key` is an already resolved key. GLM's
 * endpoint is the documented one and takes no `endpoint`; MiMo's is the
 * cluster chosen for it (an id or a URL). `args` goes in front of the Claude
 * argv (`glm.rs` / `mimo.rs` `arguments()`), `env` is added to the child's
 * environment and `envRemove` names what is taken out of it
 * (`apply_environment`).
 */
export function claudeFamilyLaunch(family, { key, endpoint = null } = {}) {
  if (family !== 'glm' && family !== 'mimo') throw fail(`unknown Claude family ${String(family)}`);
  const secret = validateKey(key);
  const url = family === 'glm' ? GLM_ENDPOINT : resolveMimoEndpoint(endpoint);
  const sonnet = family === 'glm' ? GLM_DEFAULT_MODEL : MIMO_DEFAULT_MODEL;
  const haiku = family === 'glm' ? GLM_HAIKU_MODEL : MIMO_FAST_MODEL;
  const env = {
    ANTHROPIC_BASE_URL: url,
    ANTHROPIC_AUTH_TOKEN: secret,
    CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1',
    ANTHROPIC_MODEL: sonnet,
    ANTHROPIC_DEFAULT_SONNET_MODEL: sonnet,
    ANTHROPIC_DEFAULT_OPUS_MODEL: sonnet,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: haiku,
    ...(family === 'mimo' ? { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } : {}),
  };
  const envRemove = [
    'ANTHROPIC_API_KEY',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'ZAI_API_KEY',
    ...(family === 'mimo' ? ['MIMO_API_KEY'] : []),
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_FOUNDRY',
  ];
  return {
    // Claude applies settings.json env after the inherited env, so the blanked
    // variables there win over whatever the user's shell holds.
    args: ['--setting-sources', '', '--settings', settingsPayload(family, url)],
    env,
    envRemove,
    endpoint: url,
    defaultModel: sonnet,
  };
}

/**
 * The launch of a family for one run, with its key resolved the way the
 * reference resolves it (`glm.rs` / `mimo.rs` `environment()`): a saved key
 * first, else the environment. Throws the reference's message when there is
 * none, naming where to add it.
 */
export function claudeFamilyFor(family, { saved = null, environment = null, endpoint = null } = {}) {
  if (family === 'glm') {
    const key = resolveKey(saved, environment, `Add your Z.AI Coding Plan API key in Settings → Providers, or set ${GLM_KEY_ENV}.`);
    return claudeFamilyLaunch('glm', { key });
  }
  if (family === 'mimo') {
    const url = resolveMimoEndpoint(endpoint);
    const key = resolveKey(saved, environment, `Add your MiMo API key in Settings → Providers, or set ${MIMO_KEY_ENV}.`);
    return claudeFamilyLaunch('mimo', { key, endpoint: url });
  }
  throw fail(`unknown Claude family ${String(family)}`);
}

export default claudeFamilyLaunch;
