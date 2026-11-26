import path from 'node:path';
import { randomUUID } from 'node:crypto';

const conflict = message => Object.assign(new Error(message), { code: 'AGENT_HUB_CONFLICT' });
const outcomeText = {
  reset: '已使用一张重置卡。',
  alreadyRedeemed: '这次用卡请求已处理。',
  nothingToReset: 'Codex 表示当前没有需要重置的额度。',
  noCredit: 'Codex 表示该账号没有可用的重置卡。',
};

function windowLabel(win) {
  const minutes = win.windowDurationMins;
  const bucket = win.limitName || win.limitId || 'Codex';
  if (!(minutes > 0)) return bucket + (win.kind === 'primary' ? ' · 主窗口' : ' · 次窗口');
  const duration = minutes % 1440 === 0 ? minutes / 1440 + ' 天' :
    minutes % 60 === 0 ? minutes / 60 + ' 小时' : minutes + ' 分钟';
  return bucket + ' · ' + duration;
}

export function createAccountQuotaPanel({ accounts, connections, connectionPool, quota }) {
  const tickets = new Map();
  const uncertainAttempts = new Map();
  const inFlight = new Set();

  function find(id) {
    const saved = accounts.listProvider('codex').find(account => account.id === id);
    if (saved) return saved;
    const named = connections?.list().connections.find(row => row.provider === 'codex' && row.id === id);
    if (!named) return null;
    const launch = connections.launch(named);
    const home = launch.env.CODEX_HOME;
    return home && path.isAbsolute(home) ? { id, provider: 'codex', home, launch, revision: named.revision } : null;
  }

  function present(account, data) {
    const windows = data.windows.map(win => ({
      label: windowLabel(win), remainingPercent: win.remainingPercent,
      resetsAt: Number.isFinite(win.resetsAt) ? win.resetsAt * 1000 : null,
    }));
    const existing = tickets.get(account.id);
    const same = existing?.home === account.home && existing?.identity === data.usageAccountId &&
      existing?.revision === account.revision;
    let ticket = same ? existing : null;
    if (data.eligible && !ticket) {
      const attemptScope = JSON.stringify([process.platform === 'win32' ? account.home.toLowerCase() : account.home, data.usageAccountId]);
      const key = randomUUID();
      ticket = { key, attemptScope, attempt: uncertainAttempts.get(attemptScope) ?? key,
        home: account.home, identity: data.usageAccountId, revision: account.revision };
      tickets.set(account.id, ticket);
    } else if (!data.eligible || !same) {
      tickets.delete(account.id);
    }
    const resetCredits = data.availableCount ?? data.credits?.filter(item => item.status === 'available').length ?? null;
    return { windows, resetCredits, canReset: data.eligible, confirmation: data.eligible ? ticket.key : null,
      message: data.status === 'signedOut' ? '此账号尚未登录 Codex。' : data.status === 'unsupported'
        ? '此登录方式没有 ChatGPT 订阅额度。' : null };
  }

  async function read(account) {
    return present(account, await quota.read(account));
  }

  async function use(account, confirmation) {
    const ticket = tickets.get(account.id);
    if (!ticket || ticket.key !== confirmation || ticket.home !== account.home || ticket.revision !== account.revision) {
      throw conflict('账号或重置卡状态已变化，请刷新额度后再确认。');
    }
    if (inFlight.has(ticket)) throw conflict('正在处理这次用卡请求。');
    inFlight.add(ticket);
    try {
      const { outcome } = await quota.redeem(account, {
        idempotencyKey: ticket.attempt, expectedUsageAccountId: ticket.identity,
      });
      uncertainAttempts.delete(ticket.attemptScope);
      tickets.delete(account.id);
      let updated;
      try { updated = await read(account); }
      catch { updated = { windows: [], resetCredits: null, canReset: false, confirmation: null,
        message: outcomeText[outcome] + ' 最新额度暂时无法读取，请刷新。' }; }
      if ((outcome === 'reset' || outcome === 'alreadyRedeemed') && updated.windows.length &&
        updated.windows.every(win => win.remainingPercent > 0)) {
        try {
          if (account.launch) connectionPool?.clear('codex', account.id);
          else accounts.clearLimit?.('codex', account.id);
        } catch { /* The remote result remains authoritative if local pool storage is unavailable. */ }
      }
      return { outcome, message: outcomeText[outcome], quota: updated };
    } catch (error) {
      if (error.uncertain) uncertainAttempts.set(ticket.attemptScope, error.idempotencyKey ?? ticket.attempt);
      tickets.delete(account.id);
      throw error;
    } finally { inFlight.delete(ticket); }
  }

  return { find, read, use };
}
