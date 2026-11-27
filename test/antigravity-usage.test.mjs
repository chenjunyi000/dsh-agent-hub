import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import { readAntigravityUsage } from '../src/antigravity-usage.js';

test('Antigravity invokes only the standalone native report with a bounded temporary cwd', async () => {
  const calls = [];
  const groups = [{
    name: 'Gemini', buckets: [
      { window: 300, id: 'gemini-5h', remaining_fraction: '0.625', reset_time: '2026-11-27T18:00:00Z' },
      { window: 'weekly', remaining_fraction: 0, disabled: true },
      { window: 'monthly', remaining_fraction: 1.5 },
      { window: 'monthly', remaining_fraction: '0x00' },
    ],
  }];
  const result = await readAntigravityUsage({}, {
    find: () => 'standalone-agy',
    run: async (command, args, options) => {
      calls.push({ command, args, options });
      assert.deepEqual(await fs.readdir(options.cwd), []);
      const stdout = args[0] === '--version' ? '1.5.17\n' : JSON.stringify({
        status: 'SUCCESS', command: { name: 'usage', data: { groups } }, num_turns: 0, usage: { total_tokens: 0 },
      });
      return { code: 0, stdout };
    },
  });
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.windows, [{
    label: 'Gemini · 5 hours', usedPercent: 37.5, resetsAt: Date.parse('2026-11-27T18:00:00Z'),
  }]);
  assert.deepEqual(calls.map(({ command, args }) => [command, args]), [
    ['standalone-agy', ['--version']],
    ['standalone-agy', ['-p', '/usage', '--output-format', 'json', '--print-timeout', '12s']],
  ]);
  assert.equal(calls[0].options.cwd, calls[1].options.cwd);
  assert.deepEqual(calls.map(({ options }) => [options.timeoutMs, options.maxStdoutBytes]), [[3000, 256], [12000, 262144]]);
  await assert.rejects(fs.stat(calls[0].options.cwd), { code: 'ENOENT' });
});

test('Antigravity avoids print mode on old versions and avoids all probes for explicit credentials', async () => {
  for (const version of ['1.1.10', '1.5.17-alpha', 'agy 1.5.17']) {
    const calls = [];
    const result = await readAntigravityUsage({}, {
      find: () => 'standalone-agy',
      run: async (command, args) => {
        calls.push(args);
        return { code: 0, stdout: version };
      },
    });
    assert.equal(result.status, 'unsupported');
    assert.deepEqual(calls, [['--version']]);
  }
  const result = await readAntigravityUsage({ GEMINI_API_KEY: 'synthetic' }, {
    find: () => assert.fail('explicit credentials must not start a probe'),
  });
  assert.equal(result.status, 'unavailable');
  assert.doesNotMatch(result.message, /synthetic/);
});

test('Antigravity discards inference output and hides raw CLI messages', async () => {
  const result = await readAntigravityUsage({}, {
    find: () => 'standalone-agy',
    run: async (command, args) => ({
      code: 0,
      stdout: args[0] === '--version' ? '1.5.17' : JSON.stringify({
        status: 'SUCCESS', command: { name: 'usage', data: { groups: [] } },
        usage: { total_tokens: 20 }, response: 'sensitive diagnostic',
      }),
    }),
  });
  assert.equal(result.status, 'unavailable');
  assert.doesNotMatch(result.message, /diagnostic/);
});
