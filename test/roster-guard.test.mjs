import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore, defaultProfile } from '../src/store.js';
import { registerTools } from '../src/tools.js';
import { CATALOG } from '../src/catalog.js';

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-roster-guard-'));
  t?.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = createStore({ file: path.join(directory, 'state.json'), now: () => 1000 });
  const tools = [];
  const launches = [];
  const installed = (id) => ({ installed: true, version: '1.0.0', path: `C:\\tools\\${id}.cmd` });
  const detector = {
    get(id) { return installed(id); },
    async snapshot() { return {}; },
  };
  const runner = {
    async run(input) {
      launches.push(input);
      return {
        ok: true, output: 'done', adapter: input.entry.adapter, exitCode: 0, stderr: '',
        durationMs: 1, truncated: false, timedOut: false, cancelled: false, error: null,
      };
    },
  };
  const secrets = { source() { return 'none'; }, get() { return ''; } };
  registerTools({ tools: { register(tool) { tools.push(tool); } } }, {
    store,
    detector,
    runner,
    secrets,
    now: () => 5000,
  });
  return {
    store,
    launches,
    detector,
    runner,
    secrets,
    tools,
    run: tools.find((item) => item.name === 'agent_hub_run'),
    parallel: tools.find((item) => item.name === 'agent_hub_run_parallel'),
  };
}

function profile(id, provider, model, { enabled = true } = {}) {
  return {
    ...defaultProfile(1000),
    id,
    name: id,
    rosterOnly: true,
    workers: [{ id: `${id}-worker`, name: provider, provider, model, enabled }],
  };
}

function parallelTask(key, fields) {
  return { key, prompt: 'work', approval: 'ask', files: ['src/work.js'], ...fields };
}

async function runParallel(f, task, teamProfileId) {
  return JSON.parse(await f.parallel.execute({ tasks: [task] }, { teamProfileId }));
}

function assertParallelRefusal(answer, key, message) {
  assert.equal(answer.ok, false);
  assert.ok(Array.isArray(answer.results));
  assert.equal(answer.failed.length, 1, JSON.stringify(answer));
  assert.equal(answer.failed[0].key, key);
  assert.match(answer.failed[0].error, message);
}

for (const { id } of CATALOG.filter((entry) => entry.adapter)) {
  test(`${id}: dispatch requires the current team's CLI, model and provider`, async (t) => {
    const f = fixture(t);
    const selected = profile('selected', id, 'approved-model');
    const other = profile('other', id === 'codex' ? 'pi' : 'codex', 'other-model');
    f.store.saveProfiles([selected, other], other.id);
    const chosen = { agent: id, model: 'approved-model' };
    const dispatch = async (choice) => JSON.parse(await f.run.execute(
      { prompt: 'work', approval: 'ask', ...choice }, { teamProfileId: selected.id },
    ));
    for (const [choice, error] of [
      [{ agent: other.workers[0].provider, model: 'other-model' }, /own models/],
      [{ ...chosen, model: 'other-model' }, /own models/],
      [{ ...chosen, provider_id: 'other-provider' }, /not listed/],
    ]) {
      const refusal = await dispatch(choice);
      assert.equal(refusal.ok, false);
      assert.match(refusal.error, error);
      assert.equal(f.launches.length, 0);
    }
    f.store.saveProfiles([{ ...selected, workers: [{ ...selected.workers[0], enabled: false }] }, other], other.id);
    const disabled = await dispatch(chosen);
    assert.equal(disabled.ok, false);
    assert.match(disabled.error, /no enabled roster models/);
    assert.equal(f.launches.length, 0);
    f.store.saveProfiles([selected, other], other.id);
    const admitted = await dispatch(chosen);
    assert.equal(admitted.ok, true, admitted.error);
    assert.equal(f.launches.length, 1);
    assert.equal(f.launches[0].entry.id, id);
  });
}

test('a corrupted bound team with an empty roster fails before any runner can start', async t => {
  const f = fixture(t);
  const empty = { ...profile('empty-team', 'codex', 'model'), workers: [] };
  const invalidState = { ...f.store.get(), activeProfileId: empty.id, profiles: [empty] };
  const scopedStore = Object.create(f.store);
  scopedStore.get = () => invalidState;
  const tools = [];
  registerTools({ tools: { register(tool) { tools.push(tool); } } }, {
    store: scopedStore,
    detector: f.detector,
    runner: f.runner,
    secrets: f.secrets,
  });

  const result = JSON.parse(await tools.find(item => item.name === 'agent_hub_run').execute(
    { prompt: 'must not run', agent: 'codex', model: 'model', approval: 'ask' },
    { teamProfileId: empty.id },
  ));
  assert.equal(result.ok, false);
  assert.match(result.error, /has no roster models/);
  assert.equal(f.launches.length, 0);
});

test('a DSH-bound Codex-only team refuses Pi before launching even when Pi is globally active', async () => {
  const f = fixture();
  f.store.saveProfiles([
    profile('codex-only', 'codex', 'gpt-luna'),
    profile('pi-team', 'pi', 'pi-model'),
  ], 'pi-team');

  const result = JSON.parse(await f.run.execute(
    { prompt: 'work', agent: 'pi', model: 'pi-model', approval: 'ask' },
    { teamProfileId: 'codex-only' },
  ));

  assert.equal(result.ok, false);
  assert.match(result.error, /This team can only orchestrate its own models/);
  assert.equal(f.launches.length, 0);
});

test('an explicitly standalone DSH turn remains independent of the active team', async () => {
  const f = fixture();
  f.store.saveProfiles([profile('codex-only', 'codex', 'gpt-luna')], 'codex-only');

  const result = JSON.parse(await f.run.execute(
    { prompt: 'work', agent: 'pi', model: 'pi-model', approval: 'ask' },
    { teamProfileId: null },
  ));

  assert.equal(result.ok, true, result.error);
  assert.equal(f.launches.length, 1);
  assert.equal(f.launches[0].entry.id, 'pi');
});

test('direct and parallel route refusals distinguish unknown spellings from detect-only catalog entries', async (t) => {
  const f = fixture(t);
  const selected = profile('codex-only', 'codex', 'gpt-luna');
  f.store.saveProfiles([selected], selected.id);

  const unknown = JSON.parse(await f.run.execute({
    prompt: 'work', agent: 'minmax', model: 'model', approval: 'ask',
  }, { teamProfileId: selected.id }));
  assert.equal(unknown.ok, false);
  assert.equal(unknown.diagnostic.code, 'TEAM_UNKNOWN_CLI');

  const detectOnly = await runParallel(f, parallelTask('detect-only', {
    agent: 'harbor', model: 'default',
  }), selected.id);
  assert.equal(detectOnly.ok, false);
  assert.equal(detectOnly.failed[0].diagnostic.code, 'TEAM_CLI_NOT_RUNNABLE');
  assert.match(detectOnly.failed[0].error, /no verified headless adapter/);
  assert.equal(f.launches.length, 0);
});

test('MiniMax is routed by its catalog ID and absent installs never start direct, parallel or preview work', async (t) => {
  const f = fixture(t);
  const selected = profile('minimax-only', 'minimax', 'minimax/minimax-m3.1-flash');
  f.store.saveProfiles([selected], selected.id);
  f.detector.get = (id) => id === 'minimax' ? { installed: false, version: null, path: null } : {
    installed: true, version: '1.0.0', path: `C:\\tools\\${id}.cmd`,
  };

  const direct = JSON.parse(await f.run.execute({ prompt: 'fix a typo', model: 'auto' }, { teamProfileId: selected.id }));
  assert.equal(direct.ok, false);
  assert.equal(direct.diagnostic.code, 'TEAM_CLI_UNAVAILABLE');
  assert.match(direct.error, /every listed CLI is known to be unavailable/);
  assert.equal(f.launches.length, 0);

  const parallel = await runParallel(f, parallelTask('minimax-absent', { model: 'auto' }), selected.id);
  assert.equal(parallel.ok, false);
  assert.equal(parallel.failed[0].key, 'minimax-absent');
  assert.equal(parallel.failed[0].diagnostic.code, 'TEAM_CLI_UNAVAILABLE');
  assert.match(parallel.failed[0].error, /every listed CLI is known to be unavailable/);
  assert.equal(f.launches.length, 0, 'an absent MiniMax CLI never reaches the runner');

  const previewTool = f.tools.find((item) => item.name === 'agent_hub_route_models');
  const preview = JSON.parse(await previewTool.execute({ tasks: [{ text: 'fix a typo' }] }, { teamProfileId: selected.id }));
  assert.equal(preview.ok, false);
  assert.equal(preview.diagnostic.code, 'TEAM_CLI_UNAVAILABLE');
  assert.match(preview.error, /every listed CLI is known to be unavailable/);
  assert.equal(f.launches.length, 0);
});

test('a stale DSH team binding fails closed instead of falling back to the active team', async () => {
  const f = fixture();
  f.store.saveProfiles([profile('pi-team', 'pi', 'pi-model')], 'pi-team');

  const result = JSON.parse(await f.run.execute(
    { prompt: 'work', agent: 'pi', model: 'pi-model', approval: 'ask' },
    { teamProfileId: 'deleted-team' },
  ));

  assert.equal(result.ok, false);
  assert.match(result.error, /selected team setup .* is unavailable/);
  assert.equal(f.launches.length, 0);
});

for (const { id } of CATALOG.filter((entry) => entry.adapter)) {
  test(`${id}: parallel dispatch enforces the roster and keeps the original roster on retries`, async (t) => {
    const f = fixture(t);
    const selectedId = `selected-${id}`;
    const selectedModel = `approved-${id}`;
    const otherAgent = id === 'codex' ? 'pi' : 'codex';
    const otherId = `other-${id}`;
    const otherModel = `other-model-${id}`;
    const selected = profile(selectedId, id, selectedModel);
    const other = profile(otherId, otherAgent, otherModel);
    f.store.saveProfiles([selected, other], other.id);

    const validKey = `valid-${id}`;
    const valid = await runParallel(f, parallelTask(validKey, { agent: id, model: selectedModel }), selected.id);
    assert.equal(valid.ok, true, valid.failed?.[0]?.error);
    assert.equal(valid.results.length, 1);
    assert.equal(valid.results[0].key, validKey);
    assert.equal(f.launches.length, 1);
    assert.equal(f.launches[0].entry.id, id);

    const reject = async (task, teamProfileId, key, message) => {
      const before = f.launches.length;
      const answer = await runParallel(f, parallelTask(key, task), teamProfileId);
      assertParallelRefusal(answer, key, message);
      assert.equal(f.launches.length, before, `${key} must be refused before the runner starts`);
    };

    await reject({ agent: otherAgent, model: otherModel }, selected.id, `outside-${id}`, /own models/);
    await reject({ agent: id, model: `unconfigured-${id}` }, selected.id, `model-${id}`, /own models/);
    await reject({ agent: id, model: selectedModel, provider_id: `unlisted-${id}` }, selected.id, `provider-${id}`, /not listed/);

    f.store.saveProfiles([profile(selectedId, id, selectedModel, { enabled: false }), other], other.id);
    await reject({ agent: id, model: selectedModel }, selected.id, `disabled-${id}`, /no enabled roster models/);
    f.store.saveProfiles([selected, other], other.id);

    // Even if the replacement call arrives in a different team-bound session,
    // the retry inherits the original assignment's trusted roster.
    const retryKey = `retry-${id}`;
    await reject({
      key: retryKey,
      replaces: validKey,
      replaceReason: 'check failed',
      agent: otherAgent,
      model: otherModel,
    }, other.id, retryKey, /own models/);
    assert.equal(f.launches.length, 1, 'a retry outside the original team must never start a runner');
  });
}
