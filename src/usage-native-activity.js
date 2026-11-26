import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

const DAY_MS = 86_400_000;
const MAX_DEPTH = 8;
const SESSION_ID = /[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.jsonl$/i;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;

function tokens(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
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

async function* nativeLogs(homes, childDirs, since) {
  const roots = new Set();
  for (const home of homes ?? []) {
    if (typeof home !== 'string' || !path.isAbsolute(home)) continue;
    for (const name of childDirs) roots.add(path.join(home, name));
  }
  async function* scan(directory, depth) {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory() && depth < MAX_DEPTH) yield* scan(file, depth + 1);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        const metadata = await stat(file).catch(() => null);
        if (metadata?.isFile() && metadata.mtimeMs >= since) yield file;
      }
    }
  }
  for (const root of roots) yield* scan(root, 0);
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

function accumulate(days, provider, { time, input, output, model, buckets }, pricing) {
  if (!add(input, output)) return;
  const date = localActivityDate(time);
  const row = days.get(date) ?? { date, provider, ...emptyUsage(), models: new Map() };
  const bucket = row.models.get(model) ?? { model, ...emptyUsage() };
  const estimate = pricing ? pricing.estimate(provider, model, { ...buckets, output }) : undefined;
  addUsage(row, input, output, estimate);
  addUsage(bucket, input, output, estimate);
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

async function codexActivity(homes, since, now, pricing) {
  const days = new Map();
  const requests = new Map();
  for await (const file of nativeLogs(homes, ['sessions', 'archived_sessions'], since)) {
    let session = path.basename(file).match(SESSION_ID)?.[0].toLowerCase().slice(0, -6) ?? file;
    const explicitTotals = new Set();
    const turnModels = new Map();
    let activeModel = null;
    await readLines(file, line => {
      if (!line.includes('"session_meta"') && !line.includes('"turn_context"')
          && !line.includes('"token_count"') && !line.includes('"token_usage_record"')) return;
      const row = json(line);
      const payload = row?.payload;
      if (row?.type === 'session_meta' && typeof payload?.id === 'string' && payload.id) {
        session = payload.id;
        return;
      }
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
      if (!(time >= since && time <= now) || !add(input, output)) return;
      const total = tokens(explicit ? payload.thread_token_usage?.total_tokens : payload.info?.total_token_usage?.total_tokens);
      // Modern rollouts write the explicit API record and then a legacy
      // cumulative notification. A fork can copy both with the original thread
      // ID on the explicit record. Ignore the copied notification too.
      if (!explicit && explicitTotals.has(total)) return;
      if (explicit && total) explicitTotals.add(total);
      const thread = explicit && typeof payload.thread_id === 'string' && payload.thread_id ? payload.thread_id : session;
      const response = explicit && typeof payload.response_id === 'string' && payload.response_id;
      const key = JSON.stringify([thread, total || response || `${time}:${input}:${output}`]);
      const namedModel = modelName(payload.model);
      const turnId = typeof payload.turn_id === 'string' && payload.turn_id;
      const model = namedModel ?? (turnId ? turnModels.get(turnId) ?? null : activeModel);
      const rank = model === null ? 0 : namedModel ? 3 : turnId ? 2 : 1;
      const previous = requests.get(key);
      const usageRecord = !previous || (explicit && !previous.explicit) ? { time, input, output, buckets, explicit } : previous;
      // Copies may omit the turn context. The most specific model attribution
      // survives deduplication independently of which usage record wins.
      const attribution = previous?.rank >= rank ? previous : { model, rank };
      requests.set(key, { ...usageRecord, model: attribution.model, rank: attribution.rank });
    }).catch(() => {});
  }
  for (const request of requests.values()) accumulate(days, 'codex', request, pricing);
  return dailyRows(days);
}

async function claudeActivity(homes, since, now, pricing) {
  const days = new Map();
  const replies = new Map();
  for await (const file of nativeLogs(homes, ['projects'], since)) {
    await readLines(file, line => {
      if (!line.includes('"assistant"') || !line.includes('"usage"')) return;
      const row = json(line);
      if (row?.type !== 'assistant') return;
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
      if (!(time >= since && time <= now) || !add(input, output)) return;
      const request = row.requestId;
      const message = row.message?.id;
      const model = modelName(row.message?.model);
      if (typeof request !== 'string' || !request || typeof message !== 'string' || !message) {
        accumulate(days, 'claude', { time, input, output, model, buckets }, pricing);
        return;
      }
      const key = JSON.stringify([request, message]);
      const previous = replies.get(key);
      // Streaming snapshots and resumed history can repeat a request. Keep
      // one observation with the largest reported usage on its original day.
      const observed = !previous || add(input, output) > add(previous.input, previous.output) ? { input, output, model, buckets } : previous;
      replies.set(key, { ...observed, model: observed.model ?? previous?.model ?? model,
        time: Math.min(time, previous?.time ?? time) });
    }).catch(() => {});
  }
  for (const reply of replies.values()) accumulate(days, 'claude', reply, pricing);
  return dailyRows(days);
}

/**
 * Daily local-calendar totals from the CLIs' own complete usage records.
 * Provider logs may contain prompts and credentials elsewhere in their homes.
 * The fold retains only usage numbers, model names and request identities.
 * Only daily usage totals and model breakdowns leave it. The two scans each read one file at a time.
 */
export async function readNativeActivity({ codexHomes, claudeHomes, pricing, now = Date.now(), since = now - 371 * DAY_MS } = {}) {
  const [codex, claude] = await Promise.all([
    codexActivity(codexHomes, since, now, pricing),
    claudeActivity(claudeHomes, since, now, pricing),
  ]);
  return [...codex, ...claude].sort((a, b) => a.date.localeCompare(b.date) || a.provider.localeCompare(b.provider));
}
