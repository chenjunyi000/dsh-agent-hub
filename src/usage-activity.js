import { ACCOUNT_ENV, defaultHome } from './accounts.js';
import { getAgent } from './catalog.js';
import { ENGINE_PROVIDER_PREFIX } from './engine.js';
import { localActivityDate, readNativeActivity, readNativeSessionUsage } from './usage-native-activity.js';

const PROVIDERS = ['codex', 'claude'];
const REFRESH_MS = 15_000;

function activityHomeSet(provider, { environmentFor, accounts, connections, env }) {
  const variable = ACCOUNT_ENV[provider];
  const envHome = source => Object.entries(source ?? {})
    .find(([name]) => process.platform === 'win32' ? name.toUpperCase() === variable : name === variable)?.[1];
  return new Set([
    defaultHome(provider, env),
    ...[envHome(environmentFor(provider))].filter(Boolean),
    ...accounts.filter(row => row.provider === provider).map(row => row.home),
    ...connections.filter(row => row.provider === provider).map(row => row.configDir ?? envHome(row.env)),
  ].filter(Boolean));
}

function providerId(value) {
  if (typeof value !== 'string') return null;
  const id = value.startsWith(ENGINE_PROVIDER_PREFIX) ? value.slice(ENGINE_PROVIDER_PREFIX.length) : value;
  return getAgent(id)?.id ?? null;
}

function countPrompts(days, { inheritedEventCount = 0, events }, since, now) {
  let provider = null;
  let pending = [];
  const record = id => {
    if (id) for (const time of pending) {
      const date = localActivityDate(time);
      const key = id + ':' + date;
      const day = days.get(key) ?? { date, provider: id, turns: 0 };
      day.turns += 1;
      days.set(key, day);
    }
    pending = [];
  };
  for (let index = inheritedEventCount; index < events.length; index += 1) {
    const event = events[index];
    if (event.type === 'turn/start' || event.type === 'turn/end') {
      record(provider);
      provider = null;
    } else if (event.type === 'user/message' && event.data?.role === 'user' && event.data.source?.kind === 'user') {
      if (Number.isFinite(event.time) && event.time >= since && event.time <= now) pending.push(event.time);
    } else if (event.type === 'request/context') {
      provider = providerId(event.data?.provider);
      record(provider);
    } else if (event.type === 'assistant/message' && event.data?.message?.source?.kind === 'model') {
      provider = providerId(event.data.message.source.provider);
      record(provider);
    }
  }
  record(provider);
}

async function readPromptActivity(ctx, since, now) {
  const sessionQuery = ctx.get?.('sessionQuery');
  if (typeof sessionQuery?.listSessions !== 'function' || typeof sessionQuery?.readSession !== 'function') return [];
  const remoteAccess = ctx.get?.('remoteAccess');
  const sessions = (await sessionQuery.listSessions()).filter(({ header }) => header?.id &&
    remoteAccess?.allows?.({ kind: 'session', id: header.id }) !== false);
  const days = new Map();
  let next = 0;
  async function worker() {
    while (next < sessions.length) {
      const { header } = sessions[next++];
      const journal = await sessionQuery.readSession(header.id).catch(error => {
        if (error?.code === 'ENOENT') return null;
        throw error;
      });
      if (Array.isArray(journal?.events)) countPrompts(days, journal, since, now);
    }
  }
  await Promise.all(Array.from({ length: Math.min(sessions.length, 4) }, worker));
  return [...days.values()];
}

export function createUsageActivity({
  ctx, store, connections, environmentFor = () => ({}), env = process.env, now = Date.now,
  readNative = readNativeActivity, readSessionNative = readNativeSessionUsage, prices, engine, tokenSaverSince,
}) {
  let cached;
  let active;

  function homes() {
    const options = { environmentFor, env, accounts: store.get().accounts ?? [], connections: connections.list().connections };
    const [codexHomes, claudeHomes] = PROVIDERS.map(provider => activityHomeSet(provider, options));
    return { codexHomes, claudeHomes };
  }

  async function read({ refresh = false } = {}) {
    const time = now();
    if (active) return active;
    if (!refresh && cached && time >= cached.time && time - cached.time < REFRESH_MS &&
        cached.result.today === localActivityDate(time)) return cached.result;
    const date = new Date(time);
    const start = new Date(date.getFullYear(), date.getMonth(), date.getDate() - date.getDay() - 52 * 7);
    const today = localActivityDate(time);
    const locations = homes();
    const since = start.getTime();
    active = (async () => {
      const book = prices?.load();
      const [native, prompts, pricing] = await Promise.all([
        Promise.resolve(book).then(pricing => readNative({ ...locations, since, now: time, pricing, includeCache: true })),
        readPromptActivity(ctx, since, time),
        book,
      ]);
      const days = new Map(native.map(row => [row.provider + ':' + row.date, { turns: 0, ...row }]));
      for (const row of prompts) {
        const key = row.provider + ':' + row.date;
        const nativeDay = days.get(key);
        days.set(key, { inputTokens: 0, outputTokens: 0, totalTokens: 0, reportedTurns: 0, ...nativeDay, ...row });
      }
      const result = { available: true, today,
        ...(pricing ? { pricing: { source: pricing.source, fetchedAt: pricing.fetchedAt } } : {}),
        days: [...days.values()].sort((a, b) => a.date.localeCompare(b.date) || a.provider.localeCompare(b.provider)) };
      cached = { time, result };
      return result;
    })();
    try { return await active; }
    finally { active = null; }
  }

  async function readSession(sessionId) {
    if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_:-]{1,160}$/.test(sessionId) ||
        ctx.get?.('remoteAccess')?.allows?.({ kind: 'session', id: sessionId }) === false) {
      throw Object.assign(new Error('请选择一个会话。'), { code: 'AGENT_HUB_INVALID' });
    }
    const links = engine?.usageLinksOf?.(sessionId) ?? [];
    const changedAt = tokenSaverSince?.(sessionId) ?? null;
    const historyLimited = engine?.usageHistoryLimited?.(sessionId) === true;
    if (!links.length) return { usage: null, measured: null, changedAt, historyLimited };
    const options = { ...homes(), links, now: now() };
    const result = changedAt === null
      ? { usage: await readSessionNative(options), measured: null }
      : await readSessionNative({ ...options, measureSince: changedAt });
    return { usage: result.usage ? { ...result.usage, historyLimited } : null,
      measured: result.measured, changedAt, historyLimited };
  }

  return { read, readSession };
}
