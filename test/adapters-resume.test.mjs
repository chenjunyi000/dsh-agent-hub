import test from 'node:test';
import assert from 'node:assert/strict';
import { buildInvocation, parseSessionId, parseUsage, supportsResume } from '../src/adapters.js';
import { getAgent } from '../src/catalog.js';

test('resume flags are added for supported adapters', () => {
  const claude = buildInvocation('claude', { prompt: 'next', resumeSessionId: 'sess-1' });
  assert.deepEqual(claude.args.slice(0, 6), ['-p', '--output-format', 'stream-json', '--verbose', '--resume', 'sess-1']);

  const codex = buildInvocation('codex', { prompt: 'next', resumeSessionId: 'thread-1' });
  assert.deepEqual(codex.args.slice(0, 4), ['exec', 'resume', 'thread-1', '--json']);

  const opencode = buildInvocation('opencode', { prompt: 'next', resumeSessionId: 'oc-1' });
  assert.ok(opencode.args.includes('--session'));
  assert.ok(opencode.args.includes('oc-1'));

  const pi = buildInvocation('pi', { prompt: 'next', resumeSessionId: 'pi-1' });
  assert.ok(pi.args.includes('--session-id'));
  assert.ok(pi.args.includes('pi-1'));

  const zcode = buildInvocation('zcode', { prompt: 'next', resumeSessionId: 'z-1' });
  assert.deepEqual(zcode.args.slice(0, 2), ['--resume', 'z-1']);
});

test('fresh invocations do not carry resume flags', () => {
  for (const id of ['claude', 'codex', 'opencode', 'pi', 'zcode']) {
    const invocation = buildInvocation(id, { prompt: 'hello' });
    assert.equal(invocation.args.includes('--resume'), false, id);
    assert.equal(invocation.args.includes('--session'), false, id);
    assert.equal(invocation.args.includes('--session-id'), false, id);
  }
});

test('session ids are parsed from Claude and Codex JSONL', () => {
  const claude = [
    JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-sess' }),
    JSON.stringify({ type: 'result', subtype: 'success', result: 'done', session_id: 'claude-sess' }),
  ].join('\n');
  assert.equal(parseSessionId('claude', claude), 'claude-sess');

  const codex = [
    JSON.stringify({ type: 'thread.started', thread_id: 'codex-thread' }),
    JSON.stringify({ type: 'item.completed', item: { text: 'done' } }),
  ].join('\n');
  assert.equal(parseSessionId('codex', codex), 'codex-thread');
  assert.equal(parseSessionId('dsh', '{"session_id":"nope"}'), null);
});

test('usage is normalized from Claude and Codex event streams', () => {
  const claude = [
    JSON.stringify({ type: 'result', usage: { input_tokens: 120, output_tokens: 30, cache_read_input_tokens: 40 }, total_cost_usd: 0.012 }),
  ].join('\n');
  assert.deepEqual(parseUsage('claude', claude), {
    inputTokens: 120, outputTokens: 30, cacheReadTokens: 40, cacheWriteTokens: 0, totalTokens: 150, costUsd: 0.012,
  });
  const codex = JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 10, output_tokens: 20 } });
  assert.equal(parseUsage('codex', codex).totalTokens, 120);
  assert.equal(parseUsage('codex', 'not json'), null);
});

test('supportsResume marks only the adapters with a resume flag', () => {
  for (const id of ['claude', 'codex', 'opencode', 'pi', 'zcode']) assert.equal(supportsResume(id), true, id);
  // A harness that speaks a protocol keeps its session through its driver (`capable`).
  assert.equal(supportsResume('grok'), true);
  assert.equal(supportsResume(getAgent('deepseek')), true);
  // The bare adapter id is not a harness: the headless `dsh` form has no resume flag.
  assert.equal(supportsResume('dsh'), false);
  assert.equal(supportsResume(getAgent('harbor')), false);
  assert.equal(supportsResume('unknown'), false);
});
