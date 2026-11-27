import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { childEnvValue } from './child-env.js';
import { createRunCommand } from './detect.js';
import { findInDirectories, searchDirectories } from './launch.js';

export const ANTIGRAVITY_USAGE_SOURCE = 'Antigravity CLI usage report';

const WINDOW_LABELS = new Map([
  ['5h', '5 hours'], ['gemini-5h', '5 hours'], ['3p-5h', '5 hours'],
  ['weekly', '7 days'], ['gemini-weekly', '7 days'], ['3p-weekly', '7 days'],
  ['monthly', 'Monthly'],
]);

function number(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const result = Number(value);
  return Number.isFinite(result) && result >= 0 ? result : null;
}

function remainingFraction(value) {
  if (typeof value === 'string' && !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)) return null;
  const fraction = number(value);
  return fraction !== null && fraction <= 1 ? fraction : null;
}

function parseReport(report) {
  if (report?.status !== 'SUCCESS' || report.command?.name !== 'usage'
    || number(report.num_turns) > 0 || number(report.usage?.total_tokens) > 0) return [];
  const groups = report.command.data?.groups;
  if (!Array.isArray(groups)) return [];
  const windows = [];
  for (const group of groups.slice(0, 8)) {
    if (group?.disabled === true || !Array.isArray(group?.buckets)) continue;
    const name = typeof group.name === 'string' ? group.name : '';
    const label = name.trim() && Buffer.byteLength(name) <= 80 && !/\p{Cc}/u.test(name) ? name : 'Models';
    for (const bucket of group.buckets.slice(0, 8)) {
      if (!bucket || bucket.disabled === true) continue;
      const duration = WINDOW_LABELS.get(typeof bucket.window === 'string' ? bucket.window : bucket.id);
      const remaining = remainingFraction(bucket.remaining_fraction);
      if (!duration || remaining === null) continue;
      const timestamp = bucket.reset_time;
      const reset = typeof timestamp === 'string' && /^\d{4}-\d\d-\d\dT[\d:.+Z-]{9,29}$/.test(timestamp)
        ? Date.parse(timestamp) : NaN;
      windows.push({
        label: `${label} · ${duration}`, usedPercent: (1 - remaining) * 100,
        resetsAt: Number.isFinite(reset) && reset > 0 ? reset : null,
      });
    }
  }
  return windows;
}

const probeCommand = createRunCommand();

/** Probe the standalone CLI, whose native headless /usage starts at 1.1.11. */
export async function readAntigravityUsage(env, {
  find = environment => findInDirectories('agy', searchDirectories({ env: environment })),
  run = probeCommand,
} = {}) {
  const unavailable = message => ({ status: 'unavailable', message });
  if (['ANTIGRAVITY_OAUTH_CREDENTIALS_JSON', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GEMINI_BASE_URL']
    .some(key => childEnvValue(env, key))) {
    return unavailable('This Antigravity configuration uses explicit credentials or a custom endpoint. Open its account dashboard for usage.');
  }
  const executable = find(env);
  const upgrade = { status: 'unsupported', message: 'Account limits need the standalone agy CLI version 1.1.11 or later.' };
  if (!executable) return upgrade;
  let cwd;
  try {
    cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-agy-quota-'));
    const version = await run(executable, ['--version'], { cwd, env, timeoutMs: 3000, maxStdoutBytes: 256 });
    if (version.code !== 0 || version.timedOut || version.stdoutTruncated) {
      return unavailable('The Antigravity CLI version could not be verified.');
    }
    const match = /^(\d{1,5})\.(\d{1,5})\.(\d{1,5})$/.exec(version.stdout?.trim());
    if (!match) return upgrade;
    const [major, minor, patch] = match.slice(1).map(Number);
    if (major < 1 || (major === 1 && (minor < 1 || (minor === 1 && patch < 11)))) return upgrade;
    const result = await run(executable, ['-p', '/usage', '--output-format', 'json', '--print-timeout', '12s'], {
      cwd, env, timeoutMs: 12_000, maxStdoutBytes: 256 * 1024,
    });
    if (result.code !== 0 || result.timedOut || result.stdoutTruncated) {
      return unavailable('Antigravity could not report usage. Check the standalone agy CLI sign-in.');
    }
    const windows = parseReport(JSON.parse(result.stdout));
    return windows.length
      ? { status: 'ready', windows, message: 'From the account signed in to the standalone agy CLI.' }
      : unavailable('Antigravity did not return a supported native usage report.');
  } catch {
    return unavailable('The Antigravity usage check could not finish.');
  } finally {
    if (cwd) await fs.rmdir(cwd).catch(() => {});
  }
}
