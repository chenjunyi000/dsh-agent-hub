/**
 * Model-provider rows and the environment they contribute to CLI runs.
 *
 * A provider is a sign-in/key/endpoint pair attached to one harness. It is not
 * a new inference stack: the CLI still owns its request format. The plugin only
 * supplies a base URL and a key from the local secret store when the user chose
 * that provider for an assignment.
 */
import { getAgent } from './catalog.js';

const PROTOCOLS = new Set(['anthropic', 'openai', 'deepseek', 'xai', 'zai']);
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const DEFAULT_PROVIDERS = Object.freeze([
  {
    id: 'claude', agent: 'claude', name: 'Claude Code', protocol: 'anthropic',
    baseUrl: '', keyEnv: 'ANTHROPIC_API_KEY', models: [], enabled: true,
  },
  {
    id: 'codex', agent: 'codex', name: 'Codex', protocol: 'openai',
    baseUrl: '', keyEnv: 'OPENAI_API_KEY', models: [], enabled: true,
  },
  {
    id: 'opencode', agent: 'opencode', name: 'OpenCode', protocol: 'openai',
    baseUrl: '', keyEnv: 'OPENAI_API_KEY', models: [], enabled: true,
  },
  {
    id: 'pi', agent: 'pi', name: 'Pi', protocol: 'openai',
    baseUrl: '', keyEnv: 'OPENAI_API_KEY', models: [], enabled: true,
  },
  {
    id: 'deepseek', agent: 'deepseek', name: 'DeepSeek', protocol: 'deepseek',
    baseUrl: 'https://api.deepseek.com', keyEnv: 'DEEPSEEK_API_KEY',
    models: ['deepseek-v4.1-flash', 'deepseek-v4.1'], enabled: true,
  },
  {
    id: 'grok', agent: 'grok', name: 'Grok Build', protocol: 'xai',
    baseUrl: '', keyEnv: 'XAI_API_KEY', models: ['grok-4.1', 'grok-4'], enabled: true,
  },
  {
    id: 'zcode', agent: 'zcode', name: 'ZCode', protocol: 'zai',
    baseUrl: '', keyEnv: 'ZAI_API_KEY', models: [], enabled: true,
  },
  {
    id: 'glm', agent: 'claude', name: 'GLM Coding Plan', protocol: 'anthropic',
    baseUrl: 'https://api.z.ai/api/anthropic', keyEnv: 'ZAI_API_KEY',
    models: ['glm-5', 'glm-4.7'], enabled: true,
  },
  {
    id: 'mimo', agent: 'claude', name: 'MiMo Token Plan', protocol: 'anthropic',
    baseUrl: '', keyEnv: 'MIMO_API_KEY', models: ['mimo-v2-flash'], enabled: true,
  },
  {
    id: 'minimax', agent: 'minimax', name: 'MiniMax Code', protocol: 'anthropic',
    baseUrl: '', keyEnv: 'MINIMAX_API_KEY', models: [], enabled: true,
  },
  {
    id: 'commandcode', agent: 'commandcode', name: 'Command Code', protocol: 'openai',
    baseUrl: '', keyEnv: 'COMMAND_CODE_API_KEY', models: [], enabled: true,
  },
]);

function fail(message) {
  const error = new Error(message);
  error.code = 'AGENT_HUB_INVALID';
  return error;
}

function text(value, label, max) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw fail(`${label} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw fail(`${label} must be at most ${max} characters`);
  if (trimmed.includes('\0')) throw fail(`${label} must not contain NUL`);
  return trimmed;
}

function providerId(value) {
  return text(value, 'provider id', 64).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'provider';
}

function baseUrl(value) {
  const url = text(value, 'base URL', 500);
  if (url.length === 0) return '';
  let parsed;
  try { parsed = new URL(url); } catch { throw fail('base URL must be a valid URL'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw fail('base URL must use http or https');
  return url.replace(/\/+$/, '');
}

export function normalizeProviders(input) {
  const source = Array.isArray(input) && input.length > 0 ? input : DEFAULT_PROVIDERS;
  if (source.length > 40) throw fail('at most 40 providers');
  const ids = new Set();
  return source.map((item, index) => {
    if (!item || typeof item !== 'object') throw fail(`provider ${index + 1} must be an object`);
    const agent = getAgent(item.agent ?? item.id);
    if (!agent) throw fail(`provider ${index + 1} uses an unknown agent`);
    const id = providerId(item.id);
    if (ids.has(id)) throw fail(`duplicate provider id ${id}`);
    ids.add(id);
    const protocol = PROTOCOLS.has(item.protocol) ? item.protocol : 'openai';
    const keyEnv = text(item.keyEnv, 'key environment name', 128) || 'OPENAI_API_KEY';
    if (!ENV_NAME.test(keyEnv)) throw fail(`${keyEnv} is not a valid environment variable name`);
    const models = Array.isArray(item.models)
      ? [...new Set(item.models.map((model) => text(model, 'model', 200)).filter(Boolean))].slice(0, 50)
      : [];
    return {
      id,
      agent: agent.id,
      name: text(item.name, 'provider name', 80) || agent.name,
      protocol,
      baseUrl: baseUrl(item.baseUrl),
      keyEnv,
      models,
      enabled: item.enabled !== false,
    };
  });
}

function envName(protocol, baseUrlValue) {
  if (!baseUrlValue) return null;
  if (protocol === 'anthropic') return 'ANTHROPIC_BASE_URL';
  if (protocol === 'deepseek') return 'DEEPSEEK_BASE_URL';
  if (protocol === 'xai') return 'XAI_BASE_URL';
  if (protocol === 'zai') return 'ZAI_BASE_URL';
  return 'OPENAI_BASE_URL';
}

function providerList(state) {
  return Array.isArray(state?.providers) ? state.providers.filter((provider) => provider && typeof provider.id === 'string') : [];
}

/**
 * The provider row a saved id names, when that row still belongs to `agentId`.
 *
 * This is the persistence-side check for the `providerId` dimension (defaults,
 * profile architect/workers, tasks, worker records): a saved choice survives a
 * reload even while its row is disabled, but an unknown id — or one owned by a
 * different harness — is not a valid choice for that assignment. Never throws.
 */
export function matchProviderId(state, agentId, value) {
  const wanted = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (wanted.length === 0) return undefined;
  const exact = providerList(state).find((provider) => provider.id === wanted);
  if (!exact) return undefined;
  if (typeof agentId === 'string' && agentId.length > 0 && exact.agent !== agentId) return undefined;
  return exact;
}

/** `matchProviderId` reduced to the id, or null when the choice is unusable. */
export function resolveProviderId(state, agentId, value) {
  const provider = matchProviderId(state, agentId, value);
  return provider ? provider.id : null;
}

/**
 * The provider a run should use: explicit id first, then the provider that
 * owns the agent id, then the first enabled provider for that harness.
 *
 * An explicit id only wins when the row exists, is enabled and belongs to the
 * requested agent; anything else returns undefined instead of throwing.
 */
export function selectProvider(state, agentId, providerIdValue) {
  const providers = providerList(state);
  if (typeof providerIdValue === 'string' && providerIdValue.trim().length > 0) {
    const exact = matchProviderId(state, agentId, providerIdValue);
    return exact && exact.enabled !== false ? exact : undefined;
  }
  return providers.find((provider) => provider.enabled !== false && provider.agent === agentId && provider.id === agentId)
    ?? providers.find((provider) => provider.enabled !== false && provider.agent === agentId);
}

/**
 * Environment overrides for one CLI run. Values are never logged.
 *
 * An unknown, mismatched or disabled `providerIdValue` is ignored (never fatal):
 * the run falls back to the agent's own provider row, exactly like an absent id.
 */
export function providerEnv(state, secrets, agentId, providerIdValue, { roster = false } = {}) {
  if (roster && providerIdValue && !selectProvider(state, agentId, providerIdValue)) {
    throw fail(`Provider ${JSON.stringify(providerIdValue)} is unavailable or disabled for this team worker.`);
  }
  const explicit = typeof providerIdValue === 'string' && providerIdValue.trim().length > 0
    ? selectProvider(state, agentId, providerIdValue)
    : undefined;
  const provider = explicit ?? selectProvider(state, agentId, roster ? agentId : undefined);
  if (!provider || provider.enabled === false) return { env: {}, provider: null };
  const env = {};
  const base = envName(provider.protocol, provider.baseUrl);
  if (base && provider.baseUrl) env[base] = provider.baseUrl;
  const key = secrets?.get?.(provider.keyEnv) ?? '';
  if (key) {
    env[provider.keyEnv] = key;
    if (provider.protocol === 'anthropic' && provider.keyEnv !== 'ANTHROPIC_API_KEY') {
      // GLM/MiMo read the Anthropic-compatible token variable.
      env.ANTHROPIC_AUTH_TOKEN = key;
    }
  }
  return { env, provider };
}

/** Redacted rows for the Providers page and overview. */
export function providerRows(state, secrets, detection = {}) {
  const providers = normalizeProviders(state.providers);
  return providers.map((provider) => {
    const agent = getAgent(provider.agent);
    const detectionRow = detection[provider.agent] ?? {};
    const models = provider.models.length > 0
      ? provider.models
      : (agent?.models ?? []).filter((model) => model !== 'default');
    return {
      id: provider.id,
      agent: provider.agent,
      name: provider.name,
      protocol: provider.protocol,
      baseUrl: provider.baseUrl,
      keyEnv: provider.keyEnv,
      keyState: secrets?.source?.(provider.keyEnv) ?? 'none',
      models,
      enabled: provider.enabled,
      installed: Boolean(detectionRow.installed),
      version: detectionRow.version ?? null,
      alias: Boolean(agent?.aliasOf),
    };
  });
}
