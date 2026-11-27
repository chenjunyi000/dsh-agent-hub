import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { childEnvValue } from './child-env.js';
import { visitTomlKeys } from './toml-config.js';

const LOCAL_BASE = 'https://api.kimi.com/coding/v1';
const GLOBAL_BASE = 'https://api.kimi.ai/coding/v1';
const OAUTH_HOST = 'https://auth.kimi.com';
const MAX_BYTES = 256 * 1024;
const SOURCE = 'Kimi Code usage API';
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const DECIMAL = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const DURATIONS = new Map([['TIME_UNIT_MINUTE', 300], ['TIME_UNIT_HOUR', 5], ['TIME_UNIT_SECOND', 18000]]);
const WINDOWS = [
  ['limit_5h', 'fiveHour', '5 hours'],
  ['limit_7d', 'weekly', '7 days'],
  ['limit_month_total', 'monthlyTotal', 'Monthly total'],
  ['limit_month_code', 'monthlyCoding', 'Monthly coding'],
];

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const field = (value, key) => object(value) && Object.hasOwn(value, key) ? value[key] : undefined;
const urlKey = value => typeof value === 'string' ? value.trim().replace(/\/+$/, '') : null;
const localPath = value => path.isAbsolute(value) && (process.platform !== 'win32' || /^[a-z]:[/\\]/i.test(value));

function keyOf(value) {
  const key = typeof value === 'string' ? value.trim() : '';
  return key.length <= 16 * 1024 && /^[\x21-\x7e]+$/.test(key) ? key : null;
}

/** Read exactly one bounded CLI config or credential file. */
async function readText(filename, signal) {
  signal.throwIfAborted();
  const initial = await fs.lstat(filename).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!initial) return null;
  if (!initial.isFile() || initial.size > MAX_BYTES) throw Error('Unreadable Kimi file');
  signal.throwIfAborted();
  const file = await fs.open(filename, READ_FLAGS);
  const bytes = Buffer.alloc(MAX_BYTES + 1);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || initial.dev !== stat.dev || initial.ino !== stat.ino || stat.size > MAX_BYTES) {
      throw Error('Kimi file changed');
    }
    let length = 0;
    while (length < bytes.length) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    signal.throwIfAborted();
    if (length > MAX_BYTES) throw Error('Kimi file exceeds size limit');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length));
  } finally {
    bytes.fill(0);
    await file.close();
  }
}

function tomlBasic(text) {
  if (/[\x00-\x08\x0b-\x1f\x7f]/.test(text)) throw Error('Invalid TOML string');
  const escapes = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };
  return text.replace(/\\(?:u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|[\s\S]?)/g, match => {
    const code = match.slice(1);
    if (Object.hasOwn(escapes, code)) return escapes[code];
    if (code.length === 5 || code.length === 9) {
      const point = Number.parseInt(code.slice(1), 16);
      if (point <= 0x10ffff && (point < 0xd800 || point > 0xdfff)) return String.fromCodePoint(point);
    }
    throw Error('Invalid TOML escape');
  });
}

function relevantKey(keys) {
  if (keys[0] === 'default_model' || keys[0] === 'defaultModel') return keys.length === 1;
  if (keys[0] === 'models') return keys.length <= 2 || keys.length === 3 && keys[2] === 'provider';
  if (keys[0] !== 'providers') return false;
  if (keys.length <= 2) return true;
  if (keys[2] === 'oauth') {
    return keys.length === 3 || keys.length === 4 && ['storage', 'key', 'oauth_host', 'oauthHost'].includes(keys[3]);
  }
  if (keys[2] === 'env') return keys.length === 3 || keys.length === 4 && ['KIMI_API_KEY', 'KIMI_BASE_URL'].includes(keys[3]);
  return keys.length === 3 && ['type', 'base_url', 'baseUrl', 'api_key', 'apiKey'].includes(keys[2]);
}

function parseToml(text) {
  const config = Object.create(null);
  const defined = new Set();
  visitTomlKeys(text, (keys, kind, tableValue, rawValue) => {
    if (keys.includes(null)) return;
    if (keys.some(key => key.includes('\\'))) throw Error('Unsupported Kimi config key escape');
    if (!relevantKey(keys)) return;
    const id = JSON.stringify(keys);
    if (defined.has(id)) throw Error('Duplicate Kimi config field');
    defined.add(id);
    let target = config;
    for (const part of keys.slice(0, -1)) {
      target[part] ??= Object.create(null);
      if (!object(target[part])) throw Error('Invalid Kimi config parent');
      target = target[part];
    }
    const name = keys.at(-1);
    if (kind === 'table' || tableValue) {
      target[name] ??= Object.create(null);
      if (!object(target[name])) throw Error('Invalid Kimi config table');
      return;
    }
    const value = rawValue?.trim();
    if (value?.startsWith('"""') && value.endsWith('"""')) {
      target[name] = tomlBasic(value.slice(3, -3).replace(/^\r?\n/, '').replace(/\\[ \t]*\r?\n[\t \r\n]*/g, ''));
    } else if (value?.startsWith("'''") && value.endsWith("'''")) {
      target[name] = value.slice(3, -3).replace(/^\r?\n/, '');
    } else if (value?.startsWith('"') && value.endsWith('"')) {
      target[name] = tomlBasic(value.slice(1, -1));
    } else if (value?.startsWith("'") && value.endsWith("'")) {
      target[name] = value.slice(1, -1);
    } else {
      throw Error('Invalid Kimi config value');
    }
  }, { includeValues: true });
  return config;
}

function directoriesFor(env) {
  for (const name of ['KIMI_CODE_HOME', 'KIMI_SHARE_DIR']) {
    const value = childEnvValue(env, name);
    if (value) return localPath(value) ? [value] : null;
  }
  for (const name of process.platform === 'win32' ? ['USERPROFILE', 'HOME'] : ['HOME', 'USERPROFILE']) {
    const home = childEnvValue(env, name);
    if (home && localPath(home)) return [path.join(home, '.kimi-code'), path.join(home, '.kimi')];
  }
  return null;
}

async function readConfig(directory, signal) {
  const toml = await readText(path.join(directory, 'config.toml'), signal);
  const json = toml === null ? await readText(path.join(directory, 'config.json'), signal) : null;
  if (toml === null && json === null) return null;
  const config = toml === null ? JSON.parse(json) : parseToml(toml);
  if (!object(config)) throw Error('Invalid Kimi config');
  return config;
}

function numberOf(value) {
  const number = typeof value === 'string' && DECIMAL.test(value.trim()) ? Number(value) : value;
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function usageWindow(key, label, fraction, reset) {
  const date = typeof reset === 'string' && /^\d{4}-\d{2}-\d{2}T[0-9:Z+.-]{9,53}$/.test(reset) ? Date.parse(reset) : NaN;
  return { key, label, usedPercent: Math.min(fraction * 100, 100), resetsAt: Number.isFinite(date) ? date : null };
}

function legacyWindow(key, label, detail) {
  const total = numberOf(detail?.limit);
  if (!(total > 0)) return null;
  const remaining = numberOf(detail?.remaining);
  const used = numberOf(detail?.used) ?? (remaining !== null && remaining <= total ? total - remaining : null);
  return used === null ? null : usageWindow(key, label, used / total, detail.resetTime);
}

export function parseKimiUsage(value) {
  const windows = [];
  for (const [field, key, label] of WINDOWS) {
    const detail = value?.usages?.[field];
    const ratio = numberOf(detail?.used_ratio);
    if (ratio !== null) windows.push(usageWindow(key, label, ratio, detail.reset_time));
  }
  if (!windows.some(window => window.key === 'fiveHour') && Array.isArray(value?.limits)) {
    for (const limit of value.limits.slice(0, 16)) {
      const expected = DURATIONS.get(limit?.window?.timeUnit);
      if (expected === undefined || numberOf(limit.window.duration) !== expected) continue;
      const window = legacyWindow('fiveHour', '5 hours', limit.detail);
      if (window) { windows.unshift(window); break; }
    }
  }
  if (!windows.some(window => window.key === 'weekly')) {
    const weekly = legacyWindow('weekly', '7 days', value?.usage);
    if (weekly) windows.push(weekly);
  }
  return windows;
}

export async function readKimiUsage({ env, now = Date.now(), getJson }) {
  let dashboardUrl = 'https://www.kimi.com/code/console';
  const result = (status, message, windows = []) => ({ status, message, windows, source: SOURCE, dashboardUrl });
  const read = name => childEnvValue(env, name);
  const directories = directoriesFor(env);
  if (!directories) return result('unavailable', 'Set an absolute Kimi CLI configuration directory to read its limits.');

  let selected;
  const signal = AbortSignal.timeout(2000);
  try {
    for (const directory of directories) {
      const config = await readConfig(directory, signal);
      if (!config) continue;
      if (selected) return result('unavailable', 'Both Kimi CLI configurations are present. Set the active CLI’s home directory explicitly.');
      selected = { directory, config };
    }
  } catch {
    return result('unavailable', 'The Kimi CLI configuration could not be read.');
  }
  if (!selected) return result('signedOut', 'Configure a Kimi Code account in the Kimi CLI to read its limits.');

  const { directory, config } = selected;
  const model = config.default_model ?? config.defaultModel;
  const providerId = typeof model === 'string' ? field(field(config.models, model), 'provider') : null;
  const provider = typeof providerId === 'string' ? field(config.providers, providerId) : null;
  if (!object(provider) || typeof provider.type !== 'string') {
    return result('unavailable', 'Kimi’s default model does not identify a configured account.');
  }
  if (provider.type !== 'kimi') {
    return result('unsupported', 'Kimi’s configured model uses another provider. Check that provider’s account limits.');
  }
  if ((Object.hasOwn(config, 'default_model') && Object.hasOwn(config, 'defaultModel'))
    || (Object.hasOwn(provider, 'base_url') && Object.hasOwn(provider, 'baseUrl'))
    || (Object.hasOwn(provider, 'api_key') && Object.hasOwn(provider, 'apiKey'))) {
    return result('unavailable', 'The selected Kimi account contains conflicting settings.');
  }
  const base = urlKey(read('KIMI_BASE_URL') ?? read('KIMI_CODE_BASE_URL') ?? provider.env?.KIMI_BASE_URL ?? provider.base_url ?? provider.baseUrl);
  if (base !== LOCAL_BASE && base !== GLOBAL_BASE) {
    return result('unsupported', 'Kimi’s configured endpoint does not expose supported Code subscription limits.');
  }
  if (base === GLOBAL_BASE) dashboardUrl = 'https://www.kimi.ai/code/console';

  let key;
  if (provider.oauth != null) {
    const oauth = provider.oauth;
    const host = read('KIMI_CODE_OAUTH_HOST') ?? oauth.oauth_host ?? oauth.oauthHost;
    const legacyHost = read('KIMI_OAUTH_HOST');
    if (base !== LOCAL_BASE || oauth.storage !== 'file' || oauth.key !== 'oauth/kimi-code'
      || [host, legacyHost].some(value => value != null && urlKey(value) !== OAUTH_HOST)) {
      return result('unavailable', 'This Kimi login uses a credential scope that cannot be reused for usage.');
    }
    let saved;
    try {
      saved = await readText(path.join(directory, 'credentials', 'kimi-code.json'), signal);
    } catch {
      return result('unavailable', 'The Kimi CLI credential could not be read.');
    }
    if (saved === null) return result('signedOut', 'Sign in with Kimi Code CLI to read account limits.');
    let token;
    try { token = JSON.parse(saved); } catch { token = null; }
    key = Number.isFinite(token?.expires_at) && token.expires_at > now / 1000 + 30 ? keyOf(token.access_token) : null;
    if (!key) return result('signedOut', 'Sign in with Kimi Code again, then refresh usage.');
  } else {
    key = keyOf(read('KIMI_API_KEY')) ?? keyOf(provider.env?.KIMI_API_KEY) ?? keyOf(provider.api_key ?? provider.apiKey);
    if (!key) return result('signedOut', 'Kimi’s selected provider has no readable account credential.');
  }

  const answer = await getJson(`${base}/usages`, { authorization: `Bearer ${key}` });
  if (!answer.ok) return result(answer.status, answer.message);
  const windows = parseKimiUsage(answer.value);
  return windows.length
    ? result('ready', null, windows)
    : result('unavailable', 'Kimi did not return a supported account quota window.');
}
