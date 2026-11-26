import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readNativeActivity } from '../src/usage-native-activity.js';

const midnight = new Date();
midnight.setHours(0, 0, 0, 0);
const at = (offset) => new Date(+midnight + offset).toISOString();
const day = (offset) => {
  const date = new Date(at(offset));
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
};
const now = +midnight + 120_000;
const since = +midnight - 120_000;

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'hub-native-usage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  async function write(relative, records, trailing = '') {
    const file = path.join(root, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, records.map(record => typeof record === 'string' ? record : JSON.stringify(record)).join('\n') + '\n' + trailing);
  }
  return { root, write };
}

const modelUsage = (model, inputTokens, outputTokens, reportedTurns = 1) =>
  ({ model, inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, reportedTurns });
const codexContext = (turn_id, model) => ({ type: 'turn_context', payload: { turn_id, model } });
const codexMeta = (id) => ({ type: 'session_meta', timestamp: at(-60_000), payload: { id } });
const codexTokens = (offset, input, output, total) => ({
  type: 'event_msg', timestamp: at(offset), payload: { type: 'token_count', info: {
    last_token_usage: { input_tokens: input, output_tokens: output, cached_input_tokens: 2, reasoning_output_tokens: 3 },
    total_token_usage: { total_tokens: total },
  } },
});
const codexRequest = (offset, thread, response, input, output, total, turn_id, model) => ({
  type: 'token_usage_record', timestamp: at(offset), payload: {
    thread_id: thread, response_id: response, turn_id, model,
    usage: { input_tokens: input, output_tokens: output }, thread_token_usage: { total_tokens: total },
  },
});

test('Codex native activity uses last request counts and deduplicates repeated and archived rollouts', async t => {
  const { root, write } = await fixture(t);
  const yesterday = codexTokens(-20_000, 12, 4, 16);
  const today = codexTokens(20_000, 17, 5, 38);
  await write('sessions/2026/11/rollout-a.jsonl', [codexMeta('session-a'), 'damaged\u0000line',
    codexContext('turn-one', '  GPT-5.4  '), yesterday, codexContext('turn-two', 'gpt-5.4-mini'), today,
    codexTokens(30_000, 17, 5, 38), codexTokens(130_000, 500, 500, 1038),
    { type: 'event_msg', timestamp: at(30_000), payload: { type: 'token_count', info: null } },
  ], JSON.stringify(codexTokens(70_000, 500, 500, 2038)));
  await write('archived_sessions/copy.jsonl', [codexMeta('session-a'), yesterday, today]);
  await write('sessions/rollout-b.jsonl', [codexMeta('session-b'), codexTokens(0, 12, 4, 16)]);
  await write('not-sessions/disallowed.jsonl', [codexMeta('wrong-root'), codexTokens(1000, 500, 500, 1000)]);
  assert.deepEqual(await readNativeActivity({ codexHomes: [root, root], since, now }), [
    { date: day(-20_000), provider: 'codex', inputTokens: 12, outputTokens: 4, totalTokens: 16, reportedTurns: 1,
      models: [modelUsage('gpt-5.4', 12, 4)] },
    { date: day(0), provider: 'codex', inputTokens: 29, outputTokens: 9, totalTokens: 38, reportedTurns: 2,
      models: [modelUsage('gpt-5.4-mini', 17, 5), modelUsage(null, 12, 4)] },
  ]);
});

test('modern Codex rollouts prefer explicit API records and suppress copied legacy totals in forks', async t => {
  const { root, write } = await fixture(t);
  const first = codexRequest(-1000, 'first', 'response-1', 12, 4, 16, 'turn-1');
  const legacy = codexTokens(10, 12, 4, 16);
  await write('sessions/first.jsonl', [codexMeta('first'), codexContext('turn-1', 'gpt-5.4'),
    codexContext('turn-unrelated', 'wrong-model'), first, legacy]);
  await write('archived_sessions/first.jsonl', [codexMeta('first'), legacy, first]);
  await write('sessions/fork.jsonl', [codexMeta('fork'), first, legacy,
    codexContext('turn-2', 'configured-model'),
    codexRequest(200, 'fork', 'response-2', 7, 3, 26, 'turn-2', 'reported-model'), codexTokens(201, 7, 3, 26),
    codexRequest(300, 'fork', 'response-3', 5, 5, 36, 'unrecorded-turn'),
  ]);
  assert.deepEqual(await readNativeActivity({ codexHomes: [root], since, now }), [
    { date: day(-1000), provider: 'codex', inputTokens: 12, outputTokens: 4, totalTokens: 16, reportedTurns: 1,
      models: [modelUsage('gpt-5.4', 12, 4)] },
    { date: day(200), provider: 'codex', inputTokens: 12, outputTokens: 8, totalTokens: 20, reportedTurns: 2,
      models: [modelUsage('reported-model', 7, 3), modelUsage(null, 5, 5)] },
  ]);
});

const claudeTokens = (offset, requestId, id, output, model) => ({
  type: 'assistant', timestamp: at(offset), requestId,
  message: { id, model, content: [{ type: 'text', text: 'private prompt data' }], usage: {
    input_tokens: 7, cache_read_input_tokens: 4, cache_creation_input_tokens: 2, output_tokens: output,
  } },
});

test('Claude activity deduplicates streaming snapshots and resumed history, including separately reported caches', async t => {
  const { root, write } = await fixture(t);
  await write('projects/project-a/session-a.jsonl', [
    claudeTokens(-10_000, 'req-a', 'msg-a', 1, 'Claude-Sonnet-4-5'),
    claudeTokens(10, 'req-a', 'msg-a', 4),
    claudeTokens(-160_000, 'too-old', 'msg-old', 4),
    { ...claudeTokens(10_000, 'not-assistant', 'msg-c', 4), type: 'user' },
  ]);
  await write('projects/project-a/subagents/copied-session.jsonl', [
    claudeTokens(10_000, 'req-a', 'msg-a', 3),
    claudeTokens(20_000, 'req-b', 'msg-a', 5, 'Claude-Opus-4-6'),
    claudeTokens(30_000, 'req-c', 'msg-c', 6, '<synthetic>'),
  ]);
  const rows = await readNativeActivity({ codexHomes: [path.join(root, 'unavailable')], claudeHomes: [root, 'relative'], since, now });
  assert.deepEqual(rows, [
    { date: day(-10_000), provider: 'claude', inputTokens: 13, outputTokens: 4, totalTokens: 17, reportedTurns: 1,
      models: [modelUsage('claude-sonnet-4-5', 13, 4)] },
    { date: day(20_000), provider: 'claude', inputTokens: 26, outputTokens: 11, totalTokens: 37, reportedTurns: 2,
      models: [modelUsage('claude-opus-4-6', 13, 5), modelUsage(null, 13, 6)] },
  ]);
  assert.doesNotMatch(JSON.stringify(rows), /req-|msg-|private prompt/);
});

test('native price estimates use winning request cache buckets and omit unpriced requests from the subtotal', async t => {
  const { root, write } = await fixture(t);
  const record = codexRequest(0, 'session-prices', 'response-a', 12, 4, 16);
  record.payload.model = 'priced-model';
  Object.assign(record.payload.usage, {
    cached_input_tokens: 3, cache_write_input_tokens: 2, reasoning_output_tokens: 2,
  });
  await write('sessions/price.jsonl', [codexMeta('session-prices'), record,
    codexTokens(50, 12, 4, 16), codexTokens(65, 8, 1, 25)]);
  const reply = claudeTokens(100, 'request-priced', 'msg-priced', 4);
  reply.message.model = 'priced-claude';
  reply.message.usage.cache_creation = { ephemeral_1h_input_tokens: 1 };
  await write('projects/project/price.jsonl', [reply, reply]);
  const calls = [];
  const pricing = { estimate(provider, model, buckets) {
    calls.push({ provider, model, buckets });
    return model ? 0.001 : null;
  } };
  const rows = await readNativeActivity({ codexHomes: [root], claudeHomes: [root], since, now, pricing });
  assert.deepEqual(calls.filter(call => call.model).sort((a, b) => a.provider.localeCompare(b.provider)), [
    { provider: 'claude', model: 'priced-claude', buckets: { uncachedInput: 7, cacheRead: 4, cacheWrite: 1, cacheWriteLong: 1, output: 4 } },
    { provider: 'codex', model: 'priced-model', buckets: { uncachedInput: 7, cacheRead: 3, cacheWrite: 2, cacheWriteLong: 0, output: 4 } },
  ]);
  const codex = rows.find(row => row.provider === 'codex');
  assert.deepEqual([codex.totalTokens, codex.reportedTurns, codex.pricedRequests, codex.estimatedUsd], [25, 2, 1, 0.001]);
  assert.deepEqual(codex.models.find(row => row.model === null), {
    model: null, inputTokens: 8, outputTokens: 1, totalTokens: 9, reportedTurns: 1, pricedRequests: 0, estimatedUsd: null,
  });
});
