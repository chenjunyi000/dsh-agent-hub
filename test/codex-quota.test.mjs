import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCodexQuota } from '../src/codex-quota.js';
import { openJsonRpcProcess } from '../src/jsonrpc-stdio.js';

const account = { id: 'codex-1', provider: 'codex', home: path.resolve('quota-test-account'), email: 'first@example.test' };
const available = { id: 'card-a', title: 'Usage reset', description: null, status: 'available', resetType: 'codexRateLimits', grantedAt: 1800, expiresAt: null };
const consumption = 'account/rateLimitResetCredit/consume';
const usage = 'account/rateLimits/read';
function fixture(overrides = {}) {
  const events = [], launches = [];
  const state = {
    identity: { account: { type: 'chatgpt', email: account.email, planType: 'plus' } },
    limits: {
      accountId: 'wire-42', ordinaryUsageAllowed: true,
      rateLimits: { primary: { usedPercent: 99 } },
      rateLimitsByLimitId: {
        codex: { limitName: 'Core', primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 12345 }, secondary: { usedPercent: 108 } },
        other: { limitId: 'other', primary: { usedPercent: 6 } },
      },
      rateLimitResetCredits: { availableCount: 3, credits: [available] },
    },
    consume: async () => ({ outcome: 'reset' }),
  };
  const openRpc = opts => {
    launches.push(opts);
    return {
      async request(method, params) {
        events.push({ method, params });
        if (method === 'initialize') return {};
        if (method === 'account/read') return state.identity;
        if (method === usage) return state.limits;
        if (method === consumption) return state.consume(opts);
        assert.fail('Unexpected RPC '+method);
      },
      notify(method, params) { events.push({ method, params }); },
      close() { events.push({ method: 'closed' }); },
    };
  };
  return { state, events, launches, service: createCodexQuota({ command: 'codex-fixture', now: () => 700, openRpc, ...overrides }) };
}

test('reads current settings per call and binds detailed rate limits and reset inventory to the selected account home', async () => {
  let command = 'codex-v1';
  const { service, launches, events } = fixture({ command: () => command, args: a => ['--profile', a.id], env: () => ({ CUSTOM: command, CODEX_HOME: 'incorrect' }) });
  const q = await service.read(account);
  command = 'codex-v2';
  const second = { ...account, id: 'codex-2', home: path.resolve('quota-other-account') };
  assert.equal((await service.read(second)).accountId, second.id);
  assert.deepEqual(launches.map(opts => opts.args), [
    ['--profile',account.id,'app-server'], ['--profile',second.id,'app-server'],
  ]);
  assert.deepEqual(launches.map(opts => [opts.command, opts.env.CUSTOM, opts.env.CODEX_HOME]), [
    ['codex-v1','codex-v1',account.home], ['codex-v2','codex-v2',second.home],
  ]);
  assert.deepEqual(events.slice(0, 5).map(e => e.method), ['initialize','initialized','account/read',usage,'closed']);
  assert.deepEqual(events[3].params, { excludeResetCreditDetails: false });
  assert.equal(q.checkedAt, 700);
  assert.equal(q.planType, 'plus');
  assert.equal(q.usageAccountId, 'wire-42');
  assert.deepEqual(q.windows.map(w => [w.limitId,w.kind,w.remainingPercent,w.resetsAt]), [
    ['codex','primary',80,12345], ['codex','secondary',0,null], ['other','primary',94,null],
  ]);
  assert.equal(q.availableCount, 3);
  assert.deepEqual(q.credits, [available]);
  assert.ok(q.eligible);
  assert.equal(events.some(e => e.method === consumption), false);
});

test('unknown data never becomes zero and remaining percentages never imply manual redemption eligibility', async () => {
  const { service, state } = fixture();
  state.limits = { rateLimits: { primary: { usedPercent: 100 } } };
  const unavailable = await service.read(account);
  assert.equal(unavailable.ordinaryUsageAllowed, null);
  assert.equal(unavailable.availableCount, null);
  assert.equal(unavailable.credits, null);
  assert.equal(unavailable.eligible, false);
  state.limits.rateLimits.primary.usedPercent = 0;
  state.limits.ordinaryUsageAllowed = true;
  state.limits.rateLimitResetCredits = { availableCount: 1 };
  assert.ok((await service.read(account)).eligible);
  state.limits.rateLimitResetCredits = { availableCount: 0, credits: [] };
  assert.deepEqual((await service.read(account)).credits, []);
  assert.equal((await service.read(account)).eligible, false);
});

test('signed-out, API-key and changed identities cannot consume a credit', async () => {
  const { service, state, events } = fixture();
  for (const [login, status] of [[null,'signedOut'],[{type:'apiKey'},'unsupported'],[{type:'gcp'},'unsupported']]) {
    state.identity = { account: login };
    assert.equal((await service.read(account)).status, status);
    await assert.rejects(service.redeem(account), {code:'NOT_ELIGIBLE'});
  }
  state.identity = { account: {type:'chatgpt',email:'changed@example.test'} };
  await assert.rejects(service.redeem(account), {code:'ACCOUNT_CHANGED'});
  await assert.rejects(service.read({...account,home:'relative'}), {code:'INVALID_ACCOUNT'});
  assert.ok(events.every(e => e.method !== consumption && e.method !== usage));
});

test('preflights on each redemption and preserves all four native outcomes without treating refusals as success', async () => {
  const { service, state, events } = fixture();
  for (const outcome of ['reset','alreadyRedeemed','noCredit','nothingToReset']) {
    state.consume = () => ({ outcome });
    assert.deepEqual(await service.redeem(account,{idempotencyKey:'verify-'+outcome,creditId:available.id}), {
      outcome,idempotencyKey:'verify-'+outcome,
    });
    assert.deepEqual(events.filter(e=>e.method===consumption).at(-1).params,{idempotencyKey:'verify-'+outcome,creditId:available.id});
  }
  state.limits.rateLimitResetCredits = {availableCount:2,credits:null};
  await assert.rejects(service.redeem(account,{creditId:'gone'}), {code:'CREDIT_UNAVAILABLE'});
  await service.redeem(account,{idempotencyKey:'automatic'});
  assert.deepEqual(events.filter(e=>e.method===consumption).at(-1).params,{idempotencyKey:'automatic'});
});

test('redemption pins the confirmed backend account, including an explicitly unknown account ID', async () => {
  const { service, state, events } = fixture();
  for (const expectedUsageAccountId of [null, 'old']) {
    await assert.rejects(service.redeem(account, { expectedUsageAccountId }), {code:'ACCOUNT_CHANGED'});
  }
  state.limits.accountId = null;
  await assert.rejects(service.redeem(account, { expectedUsageAccountId:'wire-42' }), {code:'ACCOUNT_CHANGED'});
  assert.equal(events.some(e => e.method === consumption), false);
  assert.equal((await service.redeem(account, { expectedUsageAccountId:null })).outcome, 'reset');
});

test('an ambiguous response requires the same logical key and cannot consume a second card on retry', async () => {
  const { service, state, events } = fixture();
  let entered = Promise.withResolvers(), settle = Promise.withResolvers();
  state.consume = () => { entered.resolve(); return settle.promise; };
  const attempt = service.redeem(account,{idempotencyKey:'same-key'});
  await entered.promise;
  await assert.rejects(service.redeem(account),{code:'BUSY'});
  settle.reject(Error('sensitive text from transport'));
  await assert.rejects(attempt,e=>e.uncertain && e.idempotencyKey==='same-key' && !e.message.includes('sensitive'));
  await assert.rejects(service.redeem(account,{idempotencyKey:'different'}),{code:'ATTEMPT_PENDING'});
  state.limits.rateLimitResetCredits = {availableCount:0,credits:[]};
  state.consume = () => ({outcome:'alreadyRedeemed'});
  assert.equal((await service.redeem(account)).outcome,'alreadyRedeemed');
  assert.deepEqual(events.filter(e=>e.method===consumption).map(e=>e.params.idempotencyKey),['same-key','same-key']);
});

test('switching identities in one home keeps uncertain attempts bound to the initiating remote account', async () => {
  const { service, state, events } = fixture();
  const redeem = (expectedUsageAccountId, idempotencyKey, extra) => service.redeem(account, {
    expectedUsageAccountId, idempotencyKey, ...extra,
  });
  state.consume = () => { throw new Error('lost response'); };
  await assert.rejects(redeem('wire-42','attempt-A',{creditId:'card-a'}), { uncertain:true, idempotencyKey:'attempt-A' });

  state.limits.accountId = 'wire-other';
  await assert.rejects(redeem('wire-42','attempt-A'), {code:'ACCOUNT_CHANGED'});
  await assert.rejects(service.redeem(account), {code:'ACCOUNT_CHANGED'});
  await assert.rejects(redeem('wire-other','attempt-A'), {code:'ACCOUNT_CHANGED'});
  state.limits.rateLimitResetCredits = { availableCount:0, credits:[] };
  await assert.rejects(redeem('wire-other','attempt-B'), {code:'NOT_ELIGIBLE'});
  state.limits.rateLimitResetCredits = { availableCount:1, credits:null };
  // Both identities can have independent uncertain attempts concurrently in the same home.
  await assert.rejects(redeem('wire-other','attempt-B'), { uncertain:true, idempotencyKey:'attempt-B' });
  state.consume = () => ({ outcome:'alreadyRedeemed' });
  state.limits.accountId = 'wire-42';
  await assert.rejects(redeem('wire-42','new-key'), {code:'ATTEMPT_PENDING', idempotencyKey:'attempt-A'});
  state.limits.rateLimitResetCredits = { availableCount:0, credits:[] };
  assert.deepEqual(await redeem('wire-42'), {outcome:'alreadyRedeemed',idempotencyKey:'attempt-A'});
  state.limits.accountId = 'wire-other';
  assert.deepEqual(await redeem('wire-other'), {outcome:'alreadyRedeemed',idempotencyKey:'attempt-B'});
  assert.deepEqual(events.filter(e=>e.method===consumption).map(e=>e.params), [
    {idempotencyKey:'attempt-A',creditId:'card-a'}, {idempotencyKey:'attempt-B'},
    {idempotencyKey:'attempt-A',creditId:'card-a'}, {idempotencyKey:'attempt-B'},
  ]);
});

test('malformed or unknown native results are not reported as an applied reset', async () => {
  const { service, state, events } = fixture();
  state.limits = {};
  await assert.rejects(service.read(account), { code:'PROTOCOL' });
  assert.equal(events.some(e => e.method === consumption), false);
  state.limits = { rateLimits:{}, rateLimitResetCredits:{ availableCount:1 } };
  state.consume = () => ({ outcome:'future-outcome' });
  await assert.rejects(service.redeem(account, { idempotencyKey:'unknown-result' }),
    { code:'PROTOCOL', uncertain:true, idempotencyKey:'unknown-result' });
});

test('a native stdio peer sees the private CODEX_HOME and closes on success, cancellation and deadline', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'codex-quota-test-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const script = path.join(dir,'server.cjs');
  await fs.writeFile(script,`
    const rl = require('node:readline').createInterface({ input:process.stdin });
    rl.on('line',line=>{
      const frame=JSON.parse(line);
      if(!frame.id)return;
      const result=frame.method==='initialize'?{}:frame.method==='account/read'?{account:{type:'chatgpt'}}:
        frame.method==='account/rateLimits/read'?{accountId:process.env.CODEX_HOME,rateLimits:{}}:null;
      if(result && process.env.QUOTA_STALL!=='yes')console.log(JSON.stringify({id:frame.id,result}));
    });`);
  let stall = false, started = Promise.withResolvers();
  const active = [];
  const makeService = timeoutMs => createCodexQuota({
    command:'fixture', timeoutMs, env:()=>({QUOTA_STALL:stall?'yes':'no'}),
    openRpc(opts) {
      const rpc=openJsonRpcProcess({...opts,command:process.execPath,args:[script]});
      active.push(rpc);started.resolve();return rpc;
    },
  });
  const service = makeService(10000);
  assert.equal((await service.read({...account,home:dir})).usageAccountId,dir);
  stall=true;started=Promise.withResolvers();
  const abort=new AbortController();
  const pending=service.read({...account,home:dir},{signal:abort.signal});
  await started.promise;abort.abort();
  await assert.rejects(pending,{code:'ABORTED'});
  await assert.rejects(makeService(200).read({...account,home:dir}),{code:'TIMEOUT'});
  await Promise.all(active.map(rpc=>rpc.closed));
});
