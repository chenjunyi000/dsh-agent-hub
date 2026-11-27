import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

const DAY_MS = 86_400_000;
const MAX_DEPTH = 8;
const SESSION_ID = /[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.jsonl$/i;
const NATIVE_ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;

function isTokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function tokens(value) {
  return isTokenCount(value) ? value : 0;
}

function add(left, right) {
  return Math.min(Number.MAX_SAFE_INTEGER, left + right);
}

export function localActivityDate(time) {
  const date = new Date(time);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function modelName(value) {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  return name && name.length <= 128 && !name.startsWith('<') && !/[\u0000-\u001f\u007f-\u009f]/.test(name)
    ? name.toLowerCase() : null;
}

function timestamp(value) {
  return typeof value === 'string' && RFC3339.test(value) ? Date.parse(value) : NaN;
}

async function* nativeLogs(homes, childDirs, since, ownerFor) {
  const roots = new Map();
  for (const home of homes ?? []) {
    if (typeof home !== 'string' || !path.isAbsolute(home)) continue;
    for (const name of childDirs) roots.set(path.join(home, name), home);
  }
  async function* scan(directory, depth, home) {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory() && depth < MAX_DEPTH) yield* scan(file, depth + 1, home);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        const owner = ownerFor?.(home, entry.name);
        if (ownerFor && !owner) continue;
        const metadata = await stat(file).catch(() => null);
        if (metadata?.isFile() && metadata.mtimeMs >= since) yield { file, owner };
      }
    }
  }
  for (const [root, home] of roots) yield* scan(root, 0, home);
}

/** Ignore incomplete trailing records while a CLI is still writing the log. */
async function readLines(file, consume) {
  const decoder = new StringDecoder('utf8');
  let tail = '';
  for await (const chunk of createReadStream(file)) {
    const text = tail + decoder.write(chunk);
    let start = 0;
    for (let end = text.indexOf('\n'); end >= 0; end = text.indexOf('\n', start)) {
      consume(text.slice(start, end));
      start = end + 1;
    }
    tail = text.slice(start);
  }
}

function json(line) {
  try { return JSON.parse(line); } catch { return null; }
}

function emptyUsage() {
  return { inputTokens: 0, outputTokens: 0, totalTokens: 0, reportedTurns: 0 };
}

function addUsage(usage, input, output, estimate) {
  usage.inputTokens = add(usage.inputTokens, input);
  usage.outputTokens = add(usage.outputTokens, output);
  usage.totalTokens = add(usage.totalTokens, add(input, output));
  usage.reportedTurns += 1;
  if (estimate !== undefined) {
    usage.estimatedUsd ??= null;
    usage.pricedRequests ??= 0;
    if (Number.isFinite(estimate)) {
      usage.estimatedUsd = (usage.estimatedUsd ?? 0) + estimate;
      usage.pricedRequests += 1;
    }
  }
}

function accumulate(days, provider, record, pricing, includeCache) {
  const { time, input, output, model, buckets } = record;
  if (!add(input, output)) return;
  const date = localActivityDate(time);
  const row = days.get(date) ?? { date, provider, ...emptyUsage(), models: new Map() };
  const bucket = row.models.get(model) ?? { model, ...emptyUsage() };
  const estimate = pricing ? pricing.estimate(provider, model, { ...buckets, output }) : undefined;
  addUsage(row, input, output, estimate);
  addUsage(bucket, input, output, estimate);
  if (includeCache && record.cacheReadReported) {
    row.cacheReadTokens = add(row.cacheReadTokens ?? 0, buckets.cacheRead);
  }
  if (includeCache && record.cacheWriteReported) {
    row.cacheWriteTokens = add(row.cacheWriteTokens ?? 0, add(buckets.cacheWrite, buckets.cacheWriteLong));
  }
  row.models.set(model, bucket);
  days.set(date, row);
}

function dailyRows(days) {
  return [...days.values()].map(row => ({
    ...row,
    models: [...row.models.values()].sort((a, b) =>
      Number(a.model === null) - Number(b.model === null) || (a.model ?? '').localeCompare(b.model ?? '')),
  }));
}

function mergeCodexRequest(requests, key, record) {
  const previous = requests.get(key);
  const usage = !previous || (record.explicit && !previous.explicit) ? record : previous;
  // Copies may omit the turn context. Keep the most specific attribution
  // independently of which usage record wins.
  const attribution = previous?.rank >= record.rank ? previous : record;
  requests.set(key, { ...usage, model: attribution.model, rank: attribution.rank });
}

async function codexRequests(homes, since, now, ownerFor) {
  const requests = new Map();
  for await (const { file, owner } of nativeLogs(homes, ['sessions', 'archived_sessions'], since, ownerFor)) {
    let session = owner ? null : path.basename(file).match(SESSION_ID)?.[0].toLowerCase().slice(0, -6) ?? file;
    const explicitTotals = new Set();
    const scopedRecords = owner ? [] : null;
    let conflictingOwner = false;
    const turnModels = new Map();
    let activeModel = null;
    await readLines(file, line => {
      if (!line.includes('"session_meta"') && !line.includes('"turn_context"')
          && !line.includes('"token_count"') && !line.includes('"token_usage_record"')) return;
      const row = json(line);
      const payload = row?.payload;
      if (row?.type === 'session_meta' && typeof payload?.id === 'string' && payload.id) {
        session = owner ? payload.id.toLowerCase() : payload.id;
        if (owner && session !== owner.id) conflictingOwner = true;
        return;
      }
      if (owner && session !== owner.id) return;
      if (row?.type === 'turn_context') {
        activeModel = modelName(payload?.model);
        if (typeof payload?.turn_id === 'string' && payload.turn_id) turnModels.set(payload.turn_id, activeModel);
        return;
      }
      const explicit = row?.type === 'token_usage_record';
      if (!explicit && (row?.type !== 'event_msg' || payload?.type !== 'token_count')) return;
      const usage = explicit ? payload?.usage : payload.info?.last_token_usage;
      const time = timestamp(row.timestamp);
      const input = tokens(usage?.input_tokens);
      const cacheRead = Math.min(input, tokens(usage?.cached_input_tokens));
      const cacheWrite = Math.min(input - cacheRead, tokens(usage?.cache_write_input_tokens));
      const buckets = { uncachedInput: input - cacheRead - cacheWrite, cacheRead, cacheWrite, cacheWriteLong: 0 };
      const output = tokens(usage?.output_tokens);
      const total = tokens(explicit ? payload.thread_token_usage?.total_tokens : payload.info?.total_token_usage?.total_tokens);
      if (owner && explicit && total) explicitTotals.add(total);
      if (!(time >= Math.max(since, owner?.startedAt ?? 0) && time <= now) || !add(input, output)) return;
      // Modern rollouts write the explicit API record and then a legacy
      // cumulative notification. A fork can copy both with the original thread
      // ID on the explicit record. Ignore the copied notification too.
      if (!owner && !explicit && explicitTotals.has(total)) return;
      if (explicit && total) explicitTotals.add(total);
      const explicitThread = explicit && typeof payload.thread_id === 'string' ? payload.thread_id : '';
      const thread = explicitThread ? (owner ? explicitThread.toLowerCase() : explicitThread) : session;
      if (owner && thread !== owner.id) return;
      const response = explicit && typeof payload.response_id === 'string' && payload.response_id;
      const key = JSON.stringify([thread, total || response || `${time}:${input}:${output}`]);
      const namedModel = modelName(payload.model);
      const turnId = typeof payload.turn_id === 'string' && payload.turn_id;
      const model = namedModel ?? (turnId ? turnModels.get(turnId) ?? null : activeModel);
      const rank = model === null ? 0 : namedModel ? 3 : turnId ? 2 : 1;
      const record = { time, input, output, buckets, explicit, model, rank,
        cacheReadReported: isTokenCount(usage?.cached_input_tokens),
        cacheWriteReported: isTokenCount(usage?.cache_write_input_tokens) };
      if (scopedRecords) scopedRecords.push({ key, record, total });
      else mergeCodexRequest(requests, key, record);
    }).catch(() => {});
    // A copied explicit record may appear after its legacy partner. Read the
    // complete rollout before admitting scoped legacy events.
    if (scopedRecords && !conflictingOwner) for (const { key, record, total } of scopedRecords) {
      if (record.explicit || !explicitTotals.has(total)) mergeCodexRequest(requests, key, record);
    }
  }
  return requests.values();
}

async function claudeRequests(homes, since, now, ownerFor) {
  const replies = new Map();
  const unidentified = [];
  for await (const { file, owner } of nativeLogs(homes, ['projects'], since, ownerFor)) {
    await readLines(file, line => {
      if (!line.includes('"assistant"') || !line.includes('"usage"')) return;
      const row = json(line);
      if (row?.type !== 'assistant') return;
      if (owner && row.sessionId != null && (typeof row.sessionId !== 'string' || row.sessionId.toLowerCase() !== owner.id)) return;
      const time = timestamp(row.timestamp);
      const usage = row.message?.usage;
      // Claude reports uncached input, cache reads, and writes separately.
      const uncachedInput = tokens(usage?.input_tokens);
      const cacheRead = tokens(usage?.cache_read_input_tokens);
      const totalCacheWrite = tokens(usage?.cache_creation_input_tokens);
      const cacheWriteLong = Math.min(totalCacheWrite, tokens(usage?.cache_creation?.ephemeral_1h_input_tokens));
      const buckets = { uncachedInput, cacheRead, cacheWrite: totalCacheWrite - cacheWriteLong, cacheWriteLong };
      const input = add(add(uncachedInput, cacheRead), totalCacheWrite);
      const output = tokens(usage?.output_tokens);
      if (!(time >= Math.max(since, owner?.startedAt ?? 0) && time <= now) || !add(input, output)) return;
      const request = row.requestId;
      const message = row.message?.id;
      const model = modelName(row.message?.model);
      const record = { input, output, model, buckets,
        cacheReadReported: isTokenCount(usage?.cache_read_input_tokens),
        cacheWriteReported: isTokenCount(usage?.cache_creation_input_tokens) };
      if (typeof request !== 'string' || !request || typeof message !== 'string' || !message) {
        unidentified.push({ time, ...record });
        return;
      }
      const key = JSON.stringify([request, message]);
      const previous = replies.get(key);
      // Streaming snapshots and resumed history can repeat a request. Keep
      // one observation with the largest reported usage on its original day.
      const observed = !previous || add(input, output) > add(previous.input, previous.output) ? record : previous;
      replies.set(key, { ...observed, model: observed.model ?? previous?.model ?? model,
        time: Math.min(time, previous?.time ?? time) });
    }).catch(() => {});
  }
  return (function* () { yield* unidentified; yield* replies.values(); })();
}

/**
 * Daily local-calendar totals from the CLIs' own complete usage records.
 * Provider logs may contain prompts and credentials elsewhere in their homes.
 * The fold retains only usage numbers, model names and request identities.
 * Only daily usage totals and model breakdowns leave it. The two scans each read one file at a time.
 */
export async function readNativeActivity({ codexHomes, claudeHomes, pricing, includeCache, now = Date.now(), since = now - 371 * DAY_MS } = {}) {
  const [codex, claude] = await Promise.all([
    codexRequests(codexHomes, since, now),
    claudeRequests(claudeHomes, since, now),
  ]);
  const daily = (records, provider) => {
    const days = new Map();
    for (const record of records) accumulate(days, provider, record, pricing, includeCache);
    return dailyRows(days);
  };
  return [...daily(codex, 'codex'), ...daily(claude, 'claude')]
    .sort((a, b) => a.date.localeCompare(b.date) || a.provider.localeCompare(b.provider));
}

function homeKey(home) {
  if (typeof home !== 'string' || !path.isAbsolute(home)) return null;
  const key = path.resolve(home);
  return process.platform === 'win32' ? key.toLowerCase() : key;
}

function usageScope(provider, homes, links) {
  const known = new Map();
  const roots = new Set(homes ?? []);
  for (const link of links ?? []) {
    if (link?.provider !== provider || typeof link.id !== 'string' || !NATIVE_ID.test(link.id)) continue;
    const id = link.id.toLowerCase();
    const home = homeKey(link.home);
    if (link.home != null && !home) continue;
    if (home) roots.add(link.home);
    const entries = known.get(id) ?? new Map();
    const startedAt = tokens(link.startedAt);
    entries.set(home, Math.min(entries.get(home) ?? startedAt, startedAt));
    known.set(id, entries);
  }
  const defaults = new Set(Array.from(homes ?? [], homeKey));
  const ownerFor = (home, name) => {
    if (provider === 'codex' && !/^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-/i.test(name)) return null;
    const id = name.match(SESSION_ID)?.[0].toLowerCase().slice(0, -6);
    if (!id || (provider === 'claude' && name.toLowerCase() !== id + '.jsonl')) return null;
    const entries = known.get(id);
    if (!entries) return null;
    const key = homeKey(home);
    const direct = entries.get(key);
    const inherited = defaults.has(key) ? entries.get(null) : undefined;
    if (direct === undefined && inherited === undefined) return null;
    return { id, startedAt: Math.min(direct ?? Infinity, inherited ?? Infinity) };
  };
  return { roots: known.size ? roots : [], ownerFor };
}

/** Measured counts from the exact native sessions linked to one DSH conversation. */
export async function readNativeSessionUsage({ codexHomes, claudeHomes, links, since = 0, measureSince, now = Date.now() } = {}) {
  const codex = usageScope('codex', codexHomes, links);
  const claude = usageScope('claude', claudeHomes, links);
  const records = await Promise.all([
    codexRequests(codex.roots, since, now, codex.ownerFor),
    claudeRequests(claude.roots, since, now, claude.ownerFor),
  ]);
  const empty = () => ({ ...emptyUsage(), cacheReadTokens: 0, cacheWriteTokens: 0, firstUsed: Infinity, lastUsed: -Infinity });
  const usage = empty();
  const measured = measureSince === undefined ? null : empty();
  function include(target, { time, input, output, buckets }) {
    addUsage(target, input, output);
    target.cacheReadTokens = add(target.cacheReadTokens, buckets.cacheRead);
    target.cacheWriteTokens = add(target.cacheWriteTokens, add(buckets.cacheWrite, buckets.cacheWriteLong));
    target.firstUsed = Math.min(target.firstUsed, time);
    target.lastUsed = Math.max(target.lastUsed, time);
  }
  for (const source of records) for (const record of source) {
    include(usage, record);
    if (measured && record.time >= measureSince) include(measured, record);
  }
  const total = usage.reportedTurns ? usage : null;
  return measured ? { usage: total, measured: measured.reportedTurns ? measured : null } : total;
}
