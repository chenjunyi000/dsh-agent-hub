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

function accumulate(days, provider, time, input, output) {
  const total = add(input, output);
  if (!total) return;
  const date = localActivityDate(time);
  const row = days.get(date) ?? { date, provider, inputTokens: 0, outputTokens: 0, totalTokens: 0, reportedTurns: 0 };
  row.inputTokens = add(row.inputTokens, input);
  row.outputTokens = add(row.outputTokens, output);
  row.totalTokens = add(row.totalTokens, total);
  row.reportedTurns += 1;
  days.set(date, row);
}

async function codexActivity(homes, since, now) {
  const days = new Map();
  const requests = new Map();
  for await (const file of nativeLogs(homes, ['sessions', 'archived_sessions'], since)) {
    let session = path.basename(file).match(SESSION_ID)?.[0].toLowerCase().slice(0, -6) ?? file;
    const explicitTotals = new Set();
    await readLines(file, line => {
      if (!line.includes('"session_meta"') && !line.includes('"token_count"') && !line.includes('"token_usage_record"')) return;
      const row = json(line);
      const payload = row?.payload;
      if (row?.type === 'session_meta' && typeof payload?.id === 'string' && payload.id) {
        session = payload.id;
        return;
      }
      const explicit = row?.type === 'token_usage_record';
      if (!explicit && (row?.type !== 'event_msg' || payload?.type !== 'token_count')) return;
      const usage = explicit ? payload?.usage : payload.info?.last_token_usage;
      const time = timestamp(row.timestamp);
      const input = tokens(usage?.input_tokens);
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
      const previous = requests.get(key);
      if (!previous || (explicit && !previous.explicit)) requests.set(key, { time, input, output, explicit });
    }).catch(() => {});
  }
  for (const { time, input, output } of requests.values()) accumulate(days, 'codex', time, input, output);
  return [...days.values()];
}

async function claudeActivity(homes, since, now) {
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
      const input = add(add(tokens(usage?.input_tokens), tokens(usage?.cache_read_input_tokens)), tokens(usage?.cache_creation_input_tokens));
      const output = tokens(usage?.output_tokens);
      if (!(time >= since && time <= now) || !add(input, output)) return;
      const request = row.requestId;
      const message = row.message?.id;
      if (typeof request !== 'string' || !request || typeof message !== 'string' || !message) {
        accumulate(days, 'claude', time, input, output);
        return;
      }
      const key = JSON.stringify([request, message]);
      const previous = replies.get(key);
      // Streaming snapshots and resumed history can repeat a request. Keep
      // one observation with the largest reported usage on its original day.
      const observed = !previous || add(input, output) > add(previous.input, previous.output) ? { input, output } : previous;
      replies.set(key, { ...observed, time: Math.min(time, previous?.time ?? time) });
    }).catch(() => {});
  }
  for (const { time, input, output } of replies.values()) accumulate(days, 'claude', time, input, output);
  return [...days.values()];
}

/**
 * Daily local-calendar totals from the CLIs' own complete usage records.
 * Provider logs may contain prompts and credentials elsewhere in their homes.
 * Only usage numbers and request identities are read into the fold, and only
 * daily totals leave it. The two scans each read one file at a time.
 */
export async function readNativeActivity({ codexHomes, claudeHomes, now = Date.now(), since = now - 371 * DAY_MS } = {}) {
  const [codex, claude] = await Promise.all([codexActivity(codexHomes, since, now), claudeActivity(claudeHomes, since, now)]);
  return [...codex, ...claude].sort((a, b) => a.date.localeCompare(b.date) || a.provider.localeCompare(b.provider));
}
