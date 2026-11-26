import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createUsageActivity } from '../src/usage-activity.js';

const time = new Date(2026, 10, 27, 12).getTime();
const today = '2026-11-27';
const event = (type, data, at = time - 100) => ({ type, time: at, data });
const start = event('turn/start', { turn: 1 });
const end = event('turn/end', { turn: 1 });
const user = (kind = 'user', at) => event('user/message', { role: 'user', source: { kind }, content: 'private' }, at);
const request = provider => event('request/context', { provider: 'agent-hub:' + provider });

test('usage activity combines native token rows with visible host prompts without inherited or injected copies', async () => {
  const journals = {
    main: { inheritedEventCount: 0, events: [start, user(), user('runtime-context'), request('codex'), end] },
    branch: { inheritedEventCount: 5, events: [start, user(), user('runtime-context'), request('codex'), end,
      start, user(), request('pi'), user(), request('pi'), end] },
    future: { inheritedEventCount: 0, events: [start, user('user', time + 100), request('pi'), end] },
    unsubmitted: { inheritedEventCount: 0, events: [start, user(), end] },
    hidden: { events: [start, user(), request('claude'), end] },
  };
  const reads = [];
  const services = {
    sessionQuery: {
      listSessions: async () => Object.keys(journals).map(id => ({ header: { id } })),
      async readSession(id) { reads.push(id); return journals[id]; },
    },
    remoteAccess: { allows: ({ id }) => id !== 'hidden' },
  };
  const native = {
    date: today, provider: 'codex', inputTokens: 10, outputTokens: 4, totalTokens: 14, reportedTurns: 2,
    models: [
      { model: 'gpt-5.4', inputTokens: 6, outputTokens: 3, totalTokens: 9, reportedTurns: 1 },
      { model: null, inputTokens: 4, outputTokens: 1, totalTokens: 5, reportedTurns: 1 },
    ],
  };
  const activity = createUsageActivity({
    ctx: { get: name => services[name] },
    store: { get: () => ({}) },
    connections: { list: () => ({ connections: [] }) },
    env: {},
    now: () => time,
    readNative: async () => [native],
  });
  const expected = { available: true, today, days: [{ ...native, turns: 1 },
    { date: today, provider: 'pi', inputTokens: 0, outputTokens: 0, totalTokens: 0, reportedTurns: 0, turns: 2 }] };
  assert.deepEqual(await activity.read(), expected);
  assert.deepEqual(await activity.read(), expected);
  assert.deepEqual(reads.sort(), ['branch', 'future', 'main', 'unsubmitted']);
  await activity.read({ refresh: true });
  assert.equal(reads.length, 8);
  assert.doesNotMatch(JSON.stringify(expected), /private|branch|hidden/);
});

test('usage activity supplies configured CLI homes and merges concurrent refreshes', async () => {
  const home = name => path.join(os.tmpdir(), name);
  const nativeHomes = { CODEX_HOME: home('codex-native'), CLAUDE_CONFIG_DIR: home('claude-native') };
  const options = [];
  const activity = createUsageActivity({
    ctx: {},
    store: { get: () => ({ accounts: [{ provider: 'codex', home: home('codex-account') }] }) },
    connections: { list: () => ({ connections: [
      { provider: 'codex', env: { CODEX_HOME: home('codex-unused') }, configDir: home('codex-connection') },
      { provider: 'claude', env: { CLAUDE_CONFIG_DIR: home('claude-connection') } },
    ] }) },
    env: nativeHomes,
    environmentFor: provider => provider === 'claude' ? { CLAUDE_CONFIG_DIR: home('claude-configured') } : {},
    now: () => time,
    async readNative(config) { options.push(config); return []; },
  });
  assert.deepEqual(await Promise.all([activity.read(), activity.read({ refresh: true })]),
    [{ available: true, today, days: [] }, { available: true, today, days: [] }]);
  assert.equal(options.length, 1);
  assert.deepEqual([...options[0].codexHomes], [nativeHomes.CODEX_HOME, home('codex-account'), home('codex-connection')]);
  assert.deepEqual([...options[0].claudeHomes], [nativeHomes.CLAUDE_CONFIG_DIR, home('claude-configured'), home('claude-connection')]);
  assert.equal(new Date(options[0].since).getDay(), 0);
});

test('conversation usage scopes native links to the requested session and keeps the active settings window', async () => {
  const checked = [];
  const range = { inputTokens: 30, outputTokens: 12, totalTokens: 42, reportedTurns: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const service = createUsageActivity({
    ctx: { get: name => name === 'remoteAccess' ? { allows: ({ id }) => id !== 'hidden' } : null },
    store: { get: () => ({}) },
    connections: { list: () => ({ connections: [] }) },
    engine: {
      usageLinksOf: sessionId => sessionId === 'main' ? [{ provider: 'codex', id: 'owned' }] : [],
      usageHistoryLimited: sessionId => sessionId === 'main',
    },
    tokenSaverSince: sessionId => sessionId === 'main' ? time - 100 : null,
    now: () => time,
    async readSessionNative(options) {
      checked.push(options);
      return { usage: range, measured: range };
    },
  });
  assert.deepEqual(await service.readSession('main'),
    { usage: { ...range, historyLimited: true }, measured: range, changedAt: time - 100, historyLimited: true });
  assert.deepEqual(await service.readSession('branch'), { usage: null, measured: null, changedAt: null, historyLimited: false });
  await assert.rejects(service.readSession('hidden'), { code: 'AGENT_HUB_INVALID' });
  assert.equal(checked.length, 1);
  assert.equal(checked[0].measureSince, time - 100);
  assert.deepEqual(checked[0].links, [{ provider: 'codex', id: 'owned' }]);
});
