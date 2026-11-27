import assert from 'node:assert/strict';
import test from 'node:test';
import { createUsage } from '../src/usage.js';

test('GLM usage displays the reported reset periods and distinguishes monthly MCP tools', async () => {
  const usage = createUsage({ env: { ZAI_API_KEY: 'fixture-glm' }, fetchImpl: async () => Response.json({ data: { limits: [
    { type: 'TOKENS_LIMIT', unit: 3, number: 5, usage: 100, remaining: 30, nextResetTime: 2000 },
    { type: 'TOKENS_LIMIT', unit: 1, number: 7, percentage: 55 },
    { type: 'CREDIT_LIMIT', unit: 1, number: 1, percentage: 25 },
    { type: 'TIME_LIMIT', unit: 1, number: 1, percentage: 63, nextResetTime: -5 },
  ] } }) });
  const quota = await usage.get('glm');
  assert.deepEqual(quota.windows.map(window => [window.label, window.usedPercent, window.resetsAt]), [
    ['5 hours', 70, 2000], ['7 days', 55, null], ['Daily', 25, null], ['Monthly MCP tools', 63, null],
  ]);
});

test('GLM falls back to reported usage and omits windows without a valid percentage', async () => {
  const usage = createUsage({ env: { ZAI_API_KEY: 'fixture-glm' }, fetchImpl: async () => Response.json({ data: { limits: [
    { type: 'TOKENS_LIMIT', usage: 100, currentValue: -1, remaining: 60 },
    { type: 'TOKENS_LIMIT', usage: 100, currentValue: '0x00', remaining: -1, percentage: '17' },
    { type: 'TIME_LIMIT', usage: 100, currentValue: -1, percentage: -2 },
    { type: 'CREDIT_LIMIT', usage: 0.01, currentValue: Number.MAX_VALUE, percentage: 12 },
  ] } }) });
  assert.deepEqual((await usage.get('glm')).windows.map(window => window.usedPercent), [40, 17]);
});

test('DeepSeek preserves balance precision and shows the provider-reported split', async () => {
  const usage = createUsage({ env: { DEEPSEEK_API_KEY: 'fixture-deepseek' }, fetchImpl: async () => Response.json({ balance_infos: [
    { currency: 'USD', total_balance: '0.00137', granted_balance: '0.001', topped_up_balance: '0.00037' },
    { currency: 'CNY', total_balance: '37.42', granted_balance: '19e9' },
    { currency: 'ABCDEFGHI', total_balance: '22.0' },
  ] }) });
  const quota = await usage.get('deepseek');
  assert.equal(quota.status, 'ready');
  assert.equal(quota.message, 'Balance 0.00137 USD (granted 0.001, topped up 0.00037) · 37.42 CNY.');
  assert.deepEqual(quota.windows, []);
});

test('DeepSeek keeps the complete balance summary for four reported currencies', async () => {
  const currencies = ['USD', 'CNY', 'EUR', 'GBP'];
  const balanceInfos = currencies.map(currency => ({ currency, total_balance: '1234567890123.0000000000',
    granted_balance: '0.0000000001', topped_up_balance: '1234567890122.9999999999' }));
  const usage = createUsage({ env: { DEEPSEEK_API_KEY: 'fixture-deepseek' },
    fetchImpl: async () => Response.json({ balance_infos: balanceInfos }) });
  const quota = await usage.get('deepseek');
  const expected = currencies.map(currency => '1234567890123.0000000000 ' + currency
    + ' (granted 0.0000000001, topped up 1234567890122.9999999999)');
  assert.equal(quota.message, 'Balance ' + expected.join(' · ') + '.');
});
