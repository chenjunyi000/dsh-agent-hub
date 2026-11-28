/**
 * MiniMax Code Token Plan limits, read from the CLI's own login and the
 * Coding Plan endpoint it uses (`/v1/api/openplatform/coding_plan/remains`).
 *
 * The CLI keeps one OAuth record per region under
 * `~/.minimax/auth/prod/<region>/mcode-public/auth.json`; the access token in
 * it is a plain bearer token. We only read it, never refresh or write it: a
 * refresh would rotate the login the CLI itself is using.
 *
 * How MiniMax reports a window (the CLI's `wxe`): a status of 3 means the
 * window is unlimited, `*_remaining_percent` is what is left, and `end_time`
 * is a millisecond timestamp. Nothing here is guessed: a window without a
 * readable percentage is left out.
 */
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { childEnvValue } from './child-env.js';

export const MINIMAX_USAGE_SOURCE = 'MiniMax Coding Plan usage API';

const CN_BASE = 'https://www.minimaxi.com';
const EN_BASE = 'https://platform.minimax.io';
const MAX_BYTES = 256 * 1024;
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const DECIMAL = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const numberAt = value => {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && DECIMAL.test(value.trim()) ? Number(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
};
const localPath = value => path.isAbsolute(value) && (process.platform !== 'win32' || /^[a-z]:[/\\]/i.test(value));

/** Read exactly one bounded CLI file; a missing file is `null`. */
async function readText(filename) {
  const initial = await fs.lstat(filename).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!initial) return null;
  if (!initial.isFile() || initial.size > MAX_BYTES) throw Error('Unreadable MiniMax file');
  const file = await fs.open(filename, READ_FLAGS);
  const bytes = Buffer.alloc(MAX_BYTES + 1);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || initial.dev !== stat.dev || initial.ino !== stat.ino || stat.size > MAX_BYTES) {
      throw Error('MiniMax file changed');
    }
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > MAX_BYTES) throw Error('MiniMax file exceeds size limit');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length));
  } finally {
    bytes.fill(0);
    await file.close();
  }
}

function homeDirectory(env) {
  const configured = childEnvValue(env, 'MCODE_CONFIG_DIR');
  if (configured) return localPath(configured) ? configured : null;
  for (const name of process.platform === 'win32' ? ['USERPROFILE', 'HOME'] : ['HOME', 'USERPROFILE']) {
    const home = childEnvValue(env, name);
    if (home && localPath(home)) return path.join(home, '.minimax');
  }
  return null;
}

/** The login record, its auth state and the region it belongs to. */
async function readLogin(directory) {
  const root = path.join(directory, 'auth', 'prod');
  let regions;
  try {
    regions = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return null;
  }
  const found = [];
  for (const region of regions.slice(0, 4)) {
    if (!region.isDirectory()) continue;
    const folder = path.join(root, region.name, 'mcode-public');
    let auth;
    try { auth = JSON.parse(await readText(path.join(folder, 'auth.json')) ?? 'null'); } catch { auth = null; }
    if (!object(auth) || !object(auth.records)) continue;
    let state = null;
    try { state = JSON.parse(await readText(path.join(folder, 'auth-state.json')) ?? 'null'); } catch { state = null; }
    const record = Object.values(auth.records).find(value => object(value) && typeof value.accessToken === 'string' && value.accessToken.trim());
    if (!record) continue;
    found.push({
      region: region.name === 'en' ? 'en' : 'cn',
      status: typeof state?.status === 'string' ? state.status : null,
      accessToken: record.accessToken.trim(),
      expiresAtMs: numberAt(record.expiresAtMs) ?? numberAt(state?.expiresAtMs),
    });
  }
  if (found.length > 1) {
    const authenticated = found.filter(row => row.status === 'authenticated' || row.status === null);
    return authenticated.length === 1 ? authenticated[0] : null;
  }
  return found[0] ?? null;
}

function percent(value) {
  const parsed = numberAt(value);
  return parsed !== null && parsed >= 0 && parsed <= 100 ? parsed : null;
}

/** One of MiniMax's interval/weekly groups, in the snapshot's `usedPercent` form. */
function windowOf(statusKey, remainingKey, totalKey, usageKey, resetKey, key, label, value) {
  if (numberAt(value?.[statusKey]) === 3) return null;
  let remaining = percent(value?.[remainingKey]);
  if (remaining === null) {
    const total = numberAt(value?.[totalKey]);
    const used = numberAt(value?.[usageKey]);
    if (!(total > 0) || used === null || used < 0 || used > total) return null;
    remaining = 100 - (used / total) * 100;
  }
  const reset = numberAt(value?.[resetKey]);
  return {
    key,
    label,
    usedPercent: Math.round((100 - remaining) * 10) / 10,
    resetsAt: reset !== null && reset > 0 ? reset : null,
  };
}

/** The readable windows of a `coding_plan/remains` answer. */
export function parseMinimaxUsage(value) {
  const rows = Array.isArray(value?.model_remains) ? value.model_remains.slice(0, 16) : [];
  if (rows.length === 0) return [];
  const row = rows.find(item => object(item) && !/video/iu.test(String(item.model_name ?? ''))) ?? rows[0];
  if (!object(row)) return [];
  const windows = [
    windowOf('current_interval_status', 'current_interval_remaining_percent',
      'current_interval_total_count', 'current_interval_usage_count', 'end_time',
      'fiveHour', '5 hours', row),
    windowOf('current_weekly_status', 'current_weekly_remaining_percent',
      'current_weekly_total_count', 'current_weekly_usage_count', 'weekly_end_time',
      'weekly', '7 days', row),
  ].filter(Boolean);
  return windows;
}

export async function readMinimaxUsage({ env = process.env, now = Date.now(), getJson } = {}) {
  const directory = homeDirectory(env);
  const result = (status, message, windows = []) => ({
    status, message, windows,
    source: MINIMAX_USAGE_SOURCE,
    dashboardUrl: 'https://platform.minimaxi.com/',
  });
  if (!directory) return result('unavailable', 'Set an absolute MiniMax CLI configuration directory to read its limits.');

  let login;
  try {
    login = await readLogin(directory);
  } catch {
    return result('unavailable', 'The MiniMax Code login could not be read.');
  }
  if (!login) return result('signedOut', 'Sign in with MiniMax Code to read the Token Plan limits.');
  if (login.status !== null && login.status !== 'authenticated') {
    return result('signedOut', 'Sign in with MiniMax Code again to read the Token Plan limits.');
  }
  if (login.expiresAtMs !== null && login.expiresAtMs <= now + 30_000) {
    return result('signedOut', 'The MiniMax Code login has expired. Open mcode once to refresh it.');
  }

  const base = login.region === 'en' ? EN_BASE : CN_BASE;
  const answer = await getJson(`${base}/v1/api/openplatform/coding_plan/remains`, {
    authorization: `Bearer ${login.accessToken}`,
  });
  if (!answer.ok) return result(answer.status, answer.message);
  const statusCode = numberAt(answer.value?.base_resp?.status_code);
  if (statusCode !== null && statusCode !== 0) {
    return result('unavailable', 'MiniMax did not return Coding Plan limits for this account.');
  }
  const windows = parseMinimaxUsage(answer.value);
  if (windows.length === 0) {
    const unlimited = (Array.isArray(answer.value?.model_remains) ? answer.value.model_remains : [])
      .some(row => numberAt(row?.current_interval_status) === 3 || numberAt(row?.current_weekly_status) === 3);
    return result('ready', unlimited ? 'MiniMax reports an unlimited Token Plan for this account.' : 'MiniMax did not return a readable Coding Plan window.');
  }
  return result('ready', null, windows);
}
