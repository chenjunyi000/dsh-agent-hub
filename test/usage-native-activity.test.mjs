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

const codexMeta = (id) => ({ type: 'session_meta', timestamp: at(-60_000), payload: { id } });
const codexTokens = (offset, input, output, total) => ({
  type: 'event_msg', timestamp: at(offset), payload: { type: 'token_count', info: {
    last_token_usage: { input_tokens: input, output_tokens: output, cached_input_tokens: 2, reasoning_output_tokens: 3 },
    total_token_usage: { total_tokens: total },
  } },
});
const codexRequest = (offset, thread, response, input, output, total) => ({
  type: 'token_usage_record', timestamp: at(offset), payload: {
    thread_id: thread, response_id: response,
    usage: { input_tokens: input, output_tokens: output }, thread_token_usage: { total_tokens: total },
  },
});

test('Codex native activity uses last request counts and deduplicates repeated and archived rollouts', async t => {
  const { root, write } = await fixture(t);
  const yesterday = codexTokens(-20_000, 12, 4, 16);
  const today = codexTokens(20_000, 17, 5, 38);
  await write('sessions/2026/11/rollout-a.jsonl', [codexMeta('session-a'), 'damaged\u0000line', yesterday, today,
    codexTokens(30_000, 17, 5, 38), codexTokens(130_000, 500, 500, 1038),
    { type: 'event_msg', timestamp: at(30_000), payload: { type: 'token_count', info: null } },
  ], JSON.stringify(codexTokens(70_000, 500, 500, 2038)));
  await write('archived_sessions/copy.jsonl', [codexMeta('session-a'), yesterday, today]);
  await write('sessions/rollout-b.jsonl', [codexMeta('session-b'), codexTokens(0, 12, 4, 16)]);
  await write('not-sessions/disallowed.jsonl', [codexMeta('wrong-root'), codexTokens(1000, 500, 500, 1000)]);
  assert.deepEqual(await readNativeActivity({ codexHomes: [root, root], since, now }), [
    { date: day(-20_000), provider: 'codex', inputTokens: 12, outputTokens: 4, totalTokens: 16, reportedTurns: 1 },
    { date: day(0), provider: 'codex', inputTokens: 29, outputTokens: 9, totalTokens: 38, reportedTurns: 2 },
  ]);
});

test('modern Codex rollouts prefer explicit API records and suppress copied legacy totals in forks', async t => {
  const { root, write } = await fixture(t);
  const first = codexRequest(-1000, 'first', 'response-1', 12, 4, 16);
  const legacy = codexTokens(10, 12, 4, 16);
  await write('sessions/first.jsonl', [codexMeta('first'), first, legacy]);
  await write('archived_sessions/first.jsonl', [codexMeta('first'), legacy, first]);
  await write('sessions/fork.jsonl', [codexMeta('fork'), first, legacy,
    codexRequest(200, 'fork', 'response-2', 7, 3, 26), codexTokens(201, 7, 3, 26),
  ]);
  assert.deepEqual(await readNativeActivity({ codexHomes: [root], since, now }), [
    { date: day(-1000), provider: 'codex', inputTokens: 12, outputTokens: 4, totalTokens: 16, reportedTurns: 1 },
    { date: day(200), provider: 'codex', inputTokens: 7, outputTokens: 3, totalTokens: 10, reportedTurns: 1 },
  ]);
});

const claudeTokens = (offset, requestId, id, output) => ({
  type: 'assistant', timestamp: at(offset), requestId,
  message: { id, content: [{ type: 'text', text: 'private prompt data' }], usage: {
    input_tokens: 7, cache_read_input_tokens: 4, cache_creation_input_tokens: 2, output_tokens: output,
  } },
});

test('Claude activity deduplicates streaming snapshots and resumed history, including separately reported caches', async t => {
  const { root, write } = await fixture(t);
  await write('projects/project-a/session-a.jsonl', [
    claudeTokens(-10_000, 'req-a', 'msg-a', 1),
    claudeTokens(10, 'req-a', 'msg-a', 4),
    claudeTokens(-160_000, 'too-old', 'msg-old', 4),
    { ...claudeTokens(10_000, 'not-assistant', 'msg-c', 4), type: 'user' },
  ]);
  await write('projects/project-a/subagents/copied-session.jsonl', [
    claudeTokens(10_000, 'req-a', 'msg-a', 3),
    claudeTokens(20_000, 'req-b', 'msg-a', 5),
  ]);
  const rows = await readNativeActivity({ codexHomes: [path.join(root, 'unavailable')], claudeHomes: [root, 'relative'], since, now });
  assert.deepEqual(rows, [
    { date: day(-10_000), provider: 'claude', inputTokens: 13, outputTokens: 4, totalTokens: 17, reportedTurns: 1 },
    { date: day(20_000), provider: 'claude', inputTokens: 13, outputTokens: 5, totalTokens: 18, reportedTurns: 1 },
  ]);
  assert.doesNotMatch(JSON.stringify(rows), /req-|msg-|private prompt/);
});
