import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createArchitect } from '../src/architect.js';
import { createConnectionPool } from '../src/connection-pool.js';
import { createConnections } from '../src/connections.js';
import { createPooledRunner } from '../src/pooled-runner.js';
import { withDrivers } from '../src/runner-drivers.js';
import { createSecrets } from '../src/secrets.js';
import { createStore } from '../src/store.js';
import { registerTools } from '../src/tools.js';
import { createWorkers } from '../src/workers.js';

function fixture(t, harness) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-headless-pool-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'default');
  const alternate = path.join(dir, 'alternate');
  const store = createStore({ file: path.join(dir, 'state.json') });
  const secrets = createSecrets({ file: path.join(dir, 'secrets.json') });
  const connections = createConnections({ store, secrets });
  const variable = harness === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME';
  const login = harness === 'claude' ? '.credentials.json' : 'auth.json';
  fs.mkdirSync(alternate);
  fs.writeFileSync(path.join(alternate, login), 'alternate-login-fixture');
  const [connection] = connections.save({
    name: 'Alternate', provider: harness, configDir: alternate, args: ['--fixture-switch'],
  }).connections;
  connections.setPool(harness, true);
  const pool = createConnectionPool({ connections, environmentFor: () => ({ [variable]: home }) });
  const pooled = createPooledRunner({ connections, pool });
  const found = { installed: true, path: process.execPath, version: '9.0.0' };
  const detector = { get: () => found, async snapshot() { return { [harness]: found }; } };
  return { dir, home, alternate, store, secrets, connections, connection, pool, pooled, detector, variable, login };
}

function trace(home, relative, text) {
  const file = path.join(home, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function workspaceLogin(home, workspace) {
  trace(home, 'auth.json', JSON.stringify({
    auth_mode: 'chatgpt', tokens: { account_id: workspace, access_token: `synthetic-${workspace}` },
  }));
}

function workspaceLimit(inputAcceptance) {
  return { type: 'account-limit', limitKind: 'workspace-credits', resetsAt: null, window: null, inputAcceptance };
}

test('a Claude worker continues its native turn on another account with its original permissions', async (t) => {
  const f = fixture(t, 'claude');
  const relative = 'projects/project/native-worker.jsonl';
  const calls = [];
  const runner = withDrivers({
    async run(input) {
      const index = calls.push(input);
      if (index === 1) {
        trace(f.home, relative, 'worker-history');
        fs.writeFileSync(path.join(f.home, f.login), 'original-login-fixture');
        // One CLI frame can span stdout chunks, and the result may have no newline.
        input.onEvent({ type: 'stdout', text: '{"type":"rate_limit_' });
        input.onEvent({ type: 'stdout', text: 'event","rate_limit_info":{"status":"rejected","rateLimitType":"five_hour"}}\n' });
        input.onEvent({ type: 'stdout', text: '{"type":"result","is_error":true,"result":"Account limit"}' });
      }
      return { ok: true, output: index === 1 ? 'Account limit' : `answer ${index}`, sessionId: 'native-worker', usage: { inputTokens: 3 } };
    },
  }, { pooled: f.pooled });
  const workers = createWorkers({ ...f, runner, accounts: {
    listProvider: () => [],
    pick() { assert.fail('legacy account selected'); },
  } });
  const worker = await workers.start({ agent: 'claude', cwd: f.dir, approval: 'plan', prompt: 'Original work', extraArgs: ['--fixture-worker'] });
  assert.equal(worker.lastOutput, 'answer 2', worker.error);
  assert.equal(worker.sessionId, 'native-worker');
  assert.equal(worker.usage.inputTokens, 6);
  assert.equal(worker.turns, 1);
  assert.equal(calls[0].prompt, 'Original work');
  assert.equal(calls[1].prompt, 'Continue where you left off.');
  assert.equal(calls[1].resumeSessionId, 'native-worker');
  assert.equal(calls[1].approval, 'plan');
  assert.deepEqual(calls[1].extraArgs, ['--fixture-switch', '--fixture-worker']);
  assert.equal(calls[1].env[f.variable], f.alternate);
  assert.equal(fs.readFileSync(path.join(f.alternate, relative), 'utf8'), 'worker-history');
  assert.equal(fs.readFileSync(path.join(f.alternate, f.login), 'utf8'), 'alternate-login-fixture');
  assert.equal(f.connections.find(worker.id, 'claude').id, f.connection.id);
  assert.ok(f.pool.status('claude')[0].limitedUntil);

  f.connections.setPool('claude', false);
  await workers.followup({ id: worker.id, prompt: 'Follow up' });
  assert.equal(calls[2].env[f.variable], f.alternate);
  assert.equal(calls[2].prompt, 'Follow up');
  assert.equal(calls[2].resumeSessionId, 'native-worker');
});

test('a one-off dispatch uses the named pool and releases its temporary assignment', async (t) => {
  const f = fixture(t, 'claude');
  const calls = [];
  const runner = withDrivers({ async run(input) {
    const index = calls.push(input);
    if (index === 1) {
      input.onEvent({ type: 'stdout', text: '{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","rateLimitType":"five_hour"}}\n' });
      return { ok: false, error: 'limited', output: '' };
    }
    return { ok: true, output: 'backup answer' };
  } }, { pooled: f.pooled });
  const tools = registerTools({ tools: { register() {} } }, { ...f, runner, accounts: {
    pick() { assert.fail('the legacy account pool should not be used'); },
  } });
  const result = JSON.parse(await tools.get('agent_hub_run').execute({ agent: 'claude', model: 'default', prompt: 'Check work', cwd: f.dir }));
  assert.equal(result.output, 'backup answer');
  assert.deepEqual(calls.map(({ prompt }) => prompt), ['Check work', 'Check work']);
  assert.equal(calls[1].env[f.variable], f.alternate);
  assert.equal(f.connections.find(result.id, 'claude'), null);
  assert.ok(f.pool.status('claude')[0].limitedUntil);
});

test('a worker that changes connections sends its recovered history only once across a quota switch', async (t) => {
  const f = fixture(t, 'claude');
  const id = 'worker-rotate-recovery';
  const nativeId = 'native-recovery-worker';
  const relative = `projects/project/${nativeId}.jsonl`;
  fs.mkdirSync(f.home);
  fs.writeFileSync(path.join(f.home, f.login), 'default-login-fixture');
  f.store.upsertWorker({
    id, agent: 'claude', cwd: f.dir, sessionId: 'old-worker',
    transcript: [{ role: 'user', text: 'Remember the prior prompt.' }, { role: 'assistant', text: 'The prior answer is BLUE.' }],
  });
  f.connections.assign(id, f.connection.id);
  const calls = [];
  const runner = withDrivers({
    async run(input) {
      const attempt = calls.push(input);
      if (attempt === 1) {
        trace(f.alternate, relative, 'new native history');
        input.onEvent({ type: 'stdout', text: '{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","rateLimitType":"five_hour"}}\n' });
        return { ok: false, sessionId: nativeId, error: 'limited', output: '' };
      }
      return { ok: true, sessionId: nativeId, output: 'Recovered answer' };
    },
  }, { pooled: f.pooled });
  const workers = createWorkers({ ...f, runner });
  const result = await workers.followup({ id, prompt: 'Continue the work.' });
  assert.equal(calls.length, 2);
  assert.match(calls[0].prompt, /Earlier conversation.*The prior answer is BLUE.*Continue the work/s);
  assert.equal(calls[0].resumeSessionId, null);
  assert.equal(calls[0].env[f.variable], f.alternate);
  assert.equal(calls[1].prompt, 'Continue where you left off.');
  assert.equal(calls[1].resumeSessionId, nativeId);
  assert.equal(fs.readFileSync(path.join(f.home, relative), 'utf8'), 'new native history');
  assert.equal(result.sessionId, nativeId);
  assert.equal(f.connections.find(id, 'claude'), null);
});

test('the Codex architect rotates on a typed limit and retains its selected account across wakes', async (t) => {
  const f = fixture(t, 'codex');
  const relative = 'sessions/2026/11/26/rollout-native-architect.jsonl';
  const calls = [];
  const drivers = {
    codex(input) {
      const index = calls.push(input);
      return {
        events: (async function* () {
          yield { type: 'session', id: index >= 4 ? 'recovered-architect' : 'native-architect' };
          if (index === 1) {
            trace(f.home, relative, 'architect-history');
            yield { type: 'account-limit', window: null, resetsAt: Date.now() + 60_000 };
            yield { type: 'error', message: 'limited' };
            return { result: { ok: false } };
          }
          yield { type: 'text', text: `architect answer ${index}` };
          return { result: { ok: true } };
        })(),
      };
    },
  };
  const runner = withDrivers({ run() { assert.fail('expected Codex app-server driver'); } }, { pooled: f.pooled, drivers });
  const mcp = { ready: Promise.resolve({ url: 'http://127.0.0.1:1/mcp' }), file: path.join(f.dir, 'mcp.json'), calls: [], tools: new Map() };
  const options = { ...f, mcp, runner };
  const architect = createArchitect(options);
  await architect.start({ goal: 'Make a plan', agent: 'codex', cwd: f.dir });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].resumeSessionId, null);
  assert.equal(calls[1].prompt, 'Continue where you left off.');
  assert.equal(calls[1].resumeSessionId, 'native-architect');
  assert.equal(calls[1].env[f.variable], f.alternate);
  assert.equal(fs.readFileSync(path.join(f.alternate, relative), 'utf8'), 'architect-history');
  assert.equal(Object.values(f.connections.list().tasks)[0], f.connection.id);

  const reopened = createArchitect(options);
  await reopened.start({ goal: 'Review the plan', agent: 'codex', cwd: f.dir });
  assert.equal(calls.length, 3);
  assert.match(calls[2].prompt, /Review the plan/);
  assert.equal(calls[2].resumeSessionId, 'native-architect');
  assert.equal(calls[2].env[f.variable], f.alternate);

  f.connections.setPool('codex', false);
  f.connections.remove(f.connection.id);
  const result = await createArchitect(options).start({ goal: 'Continue that review', agent: 'codex', cwd: f.dir });
  assert.equal(result.sessionId, 'recovered-architect');
  assert.equal(calls[3].resumeSessionId, null);
  assert.equal(calls[3].env[f.variable], undefined);
  assert.match(calls[3].prompt, /Earlier conversation \(JSON\):.*Make a plan.*architect answer 3.*Current request:.*Continue that review/s);
  await createArchitect(options).start({ goal: 'Finish the review', agent: 'codex', cwd: f.dir });
  assert.equal(calls[4].resumeSessionId, 'recovered-architect');
  assert.doesNotMatch(calls[4].prompt, /Earlier conversation/);
});

test('a limited image request is not sent again on the alternate account', async t => {
  const f = fixture(t, 'codex');
  const calls = [];
  const response = await f.pooled.run({
    id: 'image-request', connectionTaskId: 'image-request', entry: { id: 'codex' }, prompt: 'Describe the picture', images: [{ type: 'localImage' }],
  }, 'codex', async input => {
    calls.push(input);
    input.onAccountEvent({ type: 'account-limit', resetsAt: Date.now() + 60_000 });
    return { ok: false, error: 'limited' };
  });
  assert.equal(response.ok, false);
  assert.equal(calls.length, 1);
});

for (const { title, acceptance, before, current, saveHistory = true, nextId, options, flags, unsigned } of [
  { title: 'replays against the pre-attempt history', acceptance: 'not-accepted', before: 'previous', current: 'new-thread', nextId: 'previous' },
  { title: 'replays a fresh prompt without carrying the empty thread', acceptance: 'not-accepted', current: 'new-thread', nextId: null },
  { title: 'continues the accepted turn on its current native history', acceptance: 'accepted', before: 'previous', current: 'new-thread', nextId: 'new-thread' },
  { title: 'does not switch with uncertain acceptance', acceptance: 'unknown', before: 'previous', current: 'new-thread' },
  { title: 'requires a native ID for an accepted turn', acceptance: 'accepted' },
  { title: 'requires a successful carry for an accepted turn', acceptance: 'accepted', current: 'new-thread', saveHistory: false },
  { title: 'requires a successful carry before replaying a resumed turn', acceptance: 'not-accepted', before: 'previous', saveHistory: false },
  { title: 'rejects a destination without a verified workspace', acceptance: 'not-accepted', unsigned: true },
  { title: 'honors a fixed connection', acceptance: 'not-accepted', options: { fixedConnection: true } },
  { title: 'does not retry with attachments', acceptance: 'not-accepted', options: { images: [{ type: 'localImage' }] } },
  { title: 'does not retry a cancelled attempt', acceptance: 'not-accepted', flags: { cancelled: true } },
  { title: 'does not retry a timed-out attempt', acceptance: 'not-accepted', flags: { timedOut: true } },
]) {
  test(`Codex workspace credit handling ${title}`, async (t) => {
    const f = fixture(t, 'codex');
    workspaceLogin(f.home, 'workspace-a');
    if (!unsigned) workspaceLogin(f.alternate, 'workspace-b');
    const historyPath = (id) => `sessions/2026/11/26/rollout-${id}.jsonl`;
    for (const id of [before, current].filter(Boolean)) {
      if (saveHistory) trace(f.home, historyPath(id), `history for ${id}`);
    }
    const calls = [];
    const done = [];
    const prompt = '  Original prompt\nwith its exact spacing.  ';
    const result = await f.pooled.run({
      id: 'workspace-run', connectionTaskId: 'workspace-run', entry: { id: 'codex' },
      prompt, resumeSessionId: before, ...options,
      onEvent(event) { if (event.type === 'done') done.push(event.result); },
    }, 'codex', async (input) => {
      const count = calls.push(input);
      const attempt = count === 1
        ? { ok: false, sessionId: current, error: 'workspace credit failure', ...flags }
        : { ok: true, sessionId: input.resumeSessionId ?? 'replayed', output: 'answer' };
      if (count === 1) input.onAccountEvent(workspaceLimit(acceptance));
      input.onEvent({ type: 'done', result: attempt });
      return attempt;
    });

    const switched = nextId !== undefined;
    assert.equal(calls.length, switched ? 2 : 1);
    assert.deepEqual(done.map(({ ok }) => ok), switched ? [false, true] : [false]);
    assert.equal(f.pool.status('codex')[0].limitedUntil, null);
    assert.equal(result.ok, switched);
    assert.equal(result.limitKind, switched ? undefined : 'workspace-credits');
    assert.equal(f.connections.find('workspace-run', 'codex')?.id, switched ? f.connection.id : undefined);
    if (switched) {
      assert.equal(calls[1].env[f.variable], f.alternate);
      assert.equal(calls[1].resumeSessionId, nextId);
      assert.equal(calls[1].prompt, acceptance === 'accepted' ? 'Continue where you left off.' : prompt);
      assert.equal(result.sessionId, nextId ?? 'replayed');
    }
    for (const id of [before, current].filter(Boolean)) {
      const carried = path.join(f.alternate, historyPath(id));
      if (id === nextId) assert.equal(fs.readFileSync(carried, 'utf8'), `history for ${id}`);
      else assert.equal(fs.existsSync(carried), false);
    }
  });
}

test('the Codex driver runner replays the current continuation after a second workspace limit', async (t) => {
  const f = fixture(t, 'codex');
  const spare = path.join(f.dir, 'spare');
  workspaceLogin(f.home, 'workspace-a');
  workspaceLogin(f.alternate, 'workspace-b');
  workspaceLogin(spare, 'workspace-c');
  f.connections.save({ name: 'Spare', provider: 'codex', configDir: spare });
  const relative = 'sessions/2026/11/26/rollout-current-thread.jsonl';
  trace(f.home, relative, 'accepted history');
  const calls = [];
  const events = [];
  const runner = withDrivers({ run() { assert.fail('expected the synthetic driver'); } }, {
    pooled: f.pooled,
    drivers: {
      codex(input) {
        const attempt = calls.push(input);
        return { events: (async function* () {
          yield { type: 'session', id: attempt === 2 ? 'empty-thread' : 'current-thread' };
          if (attempt < 3) {
            yield workspaceLimit(attempt === 1 ? 'accepted' : 'not-accepted');
            yield { type: 'error', message: 'workspace credit failure' };
            return { result: { ok: false } };
          }
          yield { type: 'text', text: 'answer' };
          return { result: { ok: true } };
        })() };
      },
    },
  });
  const result = await runner.run({
    id: 'workspace-driver', connectionTaskId: 'workspace-driver', entry: { id: 'codex' },
    prompt: 'Original work', onEvent: (event) => events.push(event),
  });
  assert.equal(result.ok, true);
  assert.equal(result.output, 'answer');
  assert.deepEqual(calls.map(({ env, prompt, resumeSessionId }) => [env[f.variable], prompt, resumeSessionId]), [
    [undefined, 'Original work', null],
    [f.alternate, 'Continue where you left off.', 'current-thread'],
    [spare, 'Continue where you left off.', 'current-thread'],
  ]);
  assert.equal(fs.readFileSync(path.join(spare, relative), 'utf8'), 'accepted history');
  assert.equal(events.filter(({ type }) => type === 'done').length, 0);
});

test('removing a worker connection sends prior history to a fresh session until recovery succeeds', async (t) => {
  const f = fixture(t, 'claude');
  f.connections.setPool('claude', false);
  const id = 'worker-recover';
  f.connections.transfer(id, f.connection.id); // a worker bound by an older release
  f.store.upsertWorker({ id, agent: 'claude', cwd: f.dir, sessionId: 'old-worker', connectionManaged: true,
    transcript: [{ role: 'user', text: 'Remember the unique requirements.' }, { role: 'assistant', text: 'Requirement is BLUE.' }],
  });
  f.connections.remove(f.connection.id);
  const store = createStore({ file: f.store.file });
  const connections = createConnections({ store, secrets: f.secrets });
  const calls = [];
  const runner = { async run(input) {
    const index = calls.push(input);
    return index === 1 ? { ok: false, sessionId: 'unaccepted-worker', error: 'failed to start' }
      : { ok: true, sessionId: 'new-worker', output: 'done' };
  } };
  const workers = createWorkers({ ...f, store, connections, runner });
  const failed = await workers.followup({ id, prompt: 'Continue the work' });
  assert.equal(failed.sessionId, 'old-worker');
  const recovered = await workers.followup({ id, prompt: 'Try it again' });
  assert.equal(recovered.sessionId, 'new-worker');
  assert.equal(recovered.connectionEpoch, connections.contextEpoch(id));
  await workers.followup({ id, prompt: 'Next step' });
  assert.deepEqual(calls.map(({ resumeSessionId }) => resumeSessionId), [null, null, 'new-worker']);
  assert.match(calls[0].prompt, /Earlier conversation.*Requirement is BLUE.*Current request:\s*Continue the work$/s);
  assert.match(calls[1].prompt, /Requirement is BLUE.*Continue the work.*Current request:\s*Try it again$/s);
  assert.equal(calls[2].prompt, 'Next step');
});

test('a legacy worker adopts the default pool home and stays there if pooling is disabled', async (t) => {
  const f = fixture(t, 'claude');
  const legacyHome = path.join(f.dir, 'legacy-home');
  const legacy = { id: 'legacy', limitedUntil: 0 };
  const relative = 'projects/project/legacy-thread.jsonl';
  trace(legacyHome, relative, 'old worker history');
  f.store.upsertWorker({ id: 'worker-legacy', agent: 'claude', cwd: f.dir, accountId: legacy.id, sessionId: 'legacy-thread' });
  const calls = [];
  const runner = withDrivers({
    async run(input) {
      calls.push(input);
      return { ok: true, output: 'done', sessionId: 'legacy-thread' };
    },
  }, { pooled: f.pooled });
  const workers = createWorkers({ ...f, runner, accounts: {
    listProvider: () => [legacy],
    envFor: () => ({ [f.variable]: legacyHome }),
    pick() { assert.fail('legacy pool selected after migration'); },
  } });

  const worker = await workers.followup({ id: 'worker-legacy', prompt: 'Use existing progress' });
  assert.equal(fs.readFileSync(path.join(f.home, relative), 'utf8'), 'old worker history');
  assert.equal(worker.accountId, null);
  assert.equal(worker.connectionManaged, true);
  f.connections.setPool('claude', false);
  await workers.followup({ id: worker.id, prompt: 'Resume again' });
  assert.deepEqual(calls.map(({ env, resumeSessionId }) => [env[f.variable], resumeSessionId]), [
    [undefined, 'legacy-thread'], [undefined, 'legacy-thread'],
  ]);
});
