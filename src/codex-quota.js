import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { openJsonRpcProcess } from './jsonrpc-stdio.js';
import { resolveCommandPath } from './detect.js';
import { mergeChildEnv } from './child-env.js';
import { VERSION } from './version.js';

const outcomes = new Set(['reset', 'alreadyRedeemed', 'noCredit', 'nothingToReset']);
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const string = (value) => typeof value === 'string' ? value : null;
const integer = (value) => Number.isSafeInteger(value) ? value : null;
const boolean = (value) => typeof value === 'boolean' ? value : null;

function failure(code, message, fields) {
  return Object.assign(new Error(message), { code, ...fields });
}

function accountHome(account) {
  if (account?.provider !== 'codex' || !account.id || typeof account.home !== 'string' || !path.isAbsolute(account.home)) {
    throw failure('INVALID_ACCOUNT', 'Select a stored Codex account with an absolute configuration directory.');
  }
  return path.resolve(account.home);
}

function creditRows(rows) {
  if (!Array.isArray(rows)) return null;
  return rows.filter((row) => record(row) && typeof row.id === 'string' && row.id.length > 0).map((row) => ({
    id: row.id, status: string(row.status), resetType: string(row.resetType),
    grantedAt: integer(row.grantedAt), expiresAt: integer(row.expiresAt),
    title: string(row.title), description: string(row.description),
  }));
}

function summarize(account, login, limits, now) {
  const subscription = login?.type === 'chatgpt';
  if (subscription && !record(limits?.rateLimits)) throw failure('PROTOCOL', 'Codex returned an invalid usage response.');
  const resetCredits = limits?.rateLimitResetCredits;
  const availableCount = integer(resetCredits?.availableCount);
  const credits = creditRows(resetCredits?.credits);
  const byId = limits?.rateLimitsByLimitId;
  const buckets = record(byId) && Object.keys(byId).length
    ? Object.entries(byId) : limits?.rateLimits ? [[null, limits.rateLimits]] : [];
  const windows = [];
  for (const [key, bucket] of buckets) {
    if (!record(bucket)) continue;
    for (const kind of ['primary', 'secondary']) {
      const row = bucket[kind];
      if (!Number.isFinite(row?.usedPercent)) continue;
      windows.push({
        limitId: string(bucket.limitId) ?? key, limitName: string(bucket.limitName), kind,
        usedPercent: row.usedPercent, remainingPercent: Math.min(100, Math.max(0, 100 - row.usedPercent)),
        windowDurationMins: integer(row.windowDurationMins), resetsAt: integer(row.resetsAt),
      });
    }
  }
  return {
    accountId: account.id, usageAccountId: string(limits?.accountId) || null,
    status: subscription ? 'ready' : login ? 'unsupported' : 'signedOut',
    planType: string(login?.planType), ordinaryUsageAllowed: boolean(limits?.ordinaryUsageAllowed),
    availableCount: availableCount !== null && availableCount >= 0 ? availableCount : null, credits,
    // The settings UI offers a manual reset against server-reported inventory.
    // The consume result decides if any window actually needed a reset.
    eligible: subscription && (availableCount > 0 || credits?.some((credit) => credit.status === 'available') === true),
    windows, checkedAt: now(),
  };
}

const configured = (value, account) => typeof value === 'function' ? value(account) : value;

export function createCodexQuota({
  command, args = [], env = {}, timeoutMs = 15_000, now = Date.now, openRpc = openJsonRpcProcess,
} = {}) {
  const pending = new Map();
  const busy = new Set();

  async function exchange(account, signal, work) {
    const home = accountHome(account);
    if (signal?.aborted) throw failure('ABORTED', 'The Codex account request was cancelled.');
    const launchEnv = mergeChildEnv(process.platform, process.env, configured(env, account), { CODEX_HOME: home });
    const extraArgs = configured(args, account) ?? [];
    if (!Array.isArray(extraArgs) || extraArgs.some((arg) => typeof arg !== 'string' || arg.includes('\0'))) {
      throw failure('INVALID_ARGS', 'Codex account launch arguments must be strings.');
    }
    const executable = configured(command, account) || await resolveCommandPath('codex', { env: launchEnv }) || 'codex';
    const deadline = AbortSignal.timeout(timeoutMs);
    const lifetime = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let rpc;
    try {
      lifetime.throwIfAborted();
      rpc = openRpc({ command: executable, args: [...extraArgs, 'app-server'], env: launchEnv, signal: lifetime, timeoutMs });
      await rpc.request('initialize', { clientInfo: { name: 'dsh-agent-deck', version: VERSION }, capabilities: { experimentalApi: true } });
      rpc.notify('initialized', {});
      const identity = await rpc.request('account/read', { refreshToken: false });
      if (!record(identity) || !Object.hasOwn(identity, 'account') || identity.account !== null && !record(identity.account)) {
        throw failure('PROTOCOL', 'Codex returned an invalid account response.');
      }
      const login = identity.account;
      if (login?.type === 'chatgpt' && account.email?.trim() && login.email?.trim()
        && account.email.trim().toLowerCase() !== login.email.trim().toLowerCase()) {
        throw failure('ACCOUNT_CHANGED', 'The Codex login in this directory changed. Refresh the account before continuing.');
      }
      const limits = login?.type === 'chatgpt'
        ? await rpc.request('account/rateLimits/read', { excludeResetCreditDetails: false }) : null;
      lifetime.throwIfAborted();
      return await work(summarize(account, login, limits, now), rpc, lifetime);
    } catch (error) {
      if (deadline.aborted) throw failure('TIMEOUT', 'The Codex account request timed out.');
      if (signal?.aborted) throw failure('ABORTED', 'The Codex account request was cancelled.');
      if (['PROTOCOL', 'ACCOUNT_CHANGED', 'NOT_ELIGIBLE', 'CREDIT_UNAVAILABLE', 'ATTEMPT_PENDING'].includes(error?.code)) throw error;
      // Native process and RPC errors can contain account data. Report the
      // stage to the UI without forwarding stderr, stack traces or wire data.
      throw failure('CODEX_RPC', 'Codex could not complete the account request.');
    } finally { rpc?.close(); }
  }

  async function redeem(account, options = {}) {
    const home = accountHome(account);
    const key = process.platform === 'win32' ? home.toLowerCase() : home;
    const requestedKey = options.idempotencyKey;
    if (requestedKey !== undefined && (typeof requestedKey !== 'string' || !requestedKey.trim() || requestedKey.length > 256)
      || options.creditId != null && (typeof options.creditId !== 'string' || !options.creditId || options.creditId.length > 1024)) {
      throw failure('INVALID_ATTEMPT', 'Provide a valid reset attempt and credit identifier.');
    }
    if (busy.has(key)) throw failure('BUSY', 'A reset is already being checked for this account.');
    const attempts = pending.get(key) ?? new Map();
    // A supplied logical key always belongs to the identity which first sent it.
    const retry = requestedKey === undefined ? null : [...attempts.values()].find((a) => a.idempotencyKey === requestedKey);
    let uncertain = retry;
    busy.add(key);
    try {
      return await exchange(account, options.signal, async (quota, rpc, lifetime) => {
        const confirmed = Object.hasOwn(options, 'expectedUsageAccountId');
        if (confirmed && options.expectedUsageAccountId !== quota.usageAccountId) {
          throw failure('ACCOUNT_CHANGED', 'The usage account changed after the reset was confirmed. Refresh it before continuing.');
        }
        const previous = attempts.get(quota.usageAccountId);
        const unknownSwitch = !previous && attempts.size > 0
          && (!confirmed || quota.usageAccountId === null || attempts.has(null));
        if ((retry && retry !== previous) || unknownSwitch) {
          throw failure('ACCOUNT_CHANGED', 'Confirm the current usage account before starting a separate reset.');
        }
        uncertain = previous;
        const idempotencyKey = requestedKey ?? previous?.idempotencyKey ?? randomUUID();
        const creditId = options.creditId === undefined ? previous?.creditId ?? null : options.creditId;
        if (previous && (previous.idempotencyKey !== idempotencyKey || previous.creditId !== creditId)) {
          throw failure('ATTEMPT_PENDING', 'Retry the unconfirmed reset with its original identifiers.', previous);
        }
        if (quota.status !== 'ready' || (!previous && !quota.eligible)) {
          throw failure('NOT_ELIGIBLE', 'Codex does not report an available reset for this account.');
        }
        if (creditId && !previous && !quota.credits?.some((credit) => credit.id === creditId && credit.status === 'available')) {
          throw failure('CREDIT_UNAVAILABLE', 'This reset credit is no longer available.');
        }
        lifetime.throwIfAborted();
        uncertain = { idempotencyKey, creditId, usageAccountId: quota.usageAccountId };
        attempts.set(quota.usageAccountId, uncertain);
        pending.set(key, attempts);
        const reply = await rpc.request('account/rateLimitResetCredit/consume', {
          idempotencyKey, ...(creditId === null ? {} : { creditId }),
        });
        if (!outcomes.has(reply?.outcome)) throw failure('PROTOCOL', 'Codex returned an unknown reset outcome.');
        attempts.delete(quota.usageAccountId);
        if (!attempts.size) pending.delete(key);
        return { outcome: reply.outcome, idempotencyKey };
      });
    } catch (error) {
      if (uncertain) Object.assign(error, { uncertain: true, idempotencyKey: uncertain.idempotencyKey, creditId: uncertain.creditId });
      throw error;
    } finally { busy.delete(key); }
  }
  return {
    read: (account, { signal } = {}) => exchange(account, signal, (quota) => quota),
    redeem,
  };
}
