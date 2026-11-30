import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore, defaultProfile } from '../src/store.js';
import { CATALOG } from '../src/catalog.js';
import { supportsResume } from '../src/adapters.js';
import { createWorkers } from '../src/workers.js';

const WORKER_CLI = CATALOG.filter(entry => entry.adapter && supportsResume(entry));

function profile(id, provider, model) {
  return {
    ...defaultProfile(1000),
    id,
    name: id,
    rosterOnly: true,
    workers: [{ id: `${id}-worker`, name: provider, provider, model, enabled: true }],
  };
}

function fixture(t, { runnerResult, failoverWorker } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-roster-worker-'));
  const store = createStore({ file: path.join(directory, 'state.json'), now: () => 1000 });
  const calls = [];
  const runner = {
    async run(input) {
      calls.push(input);
      return runnerResult ? runnerResult(input, calls.length) : {
        id: input.id,
        ok: true,
        output: 'done',
        sessionId: `native-${calls.length}`,
        exitCode: 0,
        stderr: '',
        durationMs: 1,
        truncated: false,
        timedOut: false,
        cancelled: false,
        error: null,
      };
    },
    cancel() { return true; },
  };
  const detector = {
    get(id) { return { installed: true, version: '1.0.0', path: `C:\\tools\\${id}.cmd` }; },
  };
  const workers = createWorkers({
    store,
    detector,
    runner,
    secrets: { source() { return 'none'; }, get() { return ''; } },
    failoverWorker,
    now: () => 2000,
  });
  t.after(() => {
    workers.dispose();
    store.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { directory, store, workers, calls };
}

for (const { id } of WORKER_CLI) {
  test(`${id}: persistent followup rechecks the bound roster`, async t => {
    const f = fixture(t);
    f.store.saveProfiles([profile('selected', id, 'approved-model')], 'selected');
    const worker = await f.workers.start({ agent: id, model: 'approved-model', prompt: 'first', exec: { teamProfileId: 'selected' } });
    assert.equal(worker.status, 'idle');
    assert.equal(f.calls.length, 1);

    f.store.saveProfiles([profile('selected', id, 'replacement-model')], 'selected');
    await assert.rejects(f.workers.followup({ id: worker.id, prompt: 'second' }), /This team can only orchestrate its own models/);
    assert.equal(f.calls.length, 1, 'a rejected followup must not start the runner');
  });

  test(`${id}: a queued persistent start rechecks the roster when admitted`, async t => {
    const f = fixture(t);
    f.store.saveProfiles([profile('selected', id, 'approved-model')], 'selected');
    const holder = f.store.upsertWorker({
      id: `holder-${id}`,
      name: 'Parked holder',
      status: 'parked',
      agent: id,
      model: 'approved-model',
      cwd: f.directory,
      approval: 'ask',
      files: ['src'],
    });
    const queued = await f.workers.start({
      agent: id,
      model: 'approved-model',
      prompt: 'queued work',
      cwd: f.directory,
      files: ['src/worker.js'],
      wait: false,
      exec: { teamProfileId: 'selected' },
    });
    assert.equal(queued.status, 'queued');
    assert.equal(f.calls.length, 0);

    f.store.saveProfiles([profile('selected', id, 'replacement-model')], 'selected');
    f.workers.cancel(holder.id);
    const settled = await f.workers.whenSettled(queued.id);
    assert.equal(settled.status, 'failed');
    assert.match(settled.error, /This team can only orchestrate its own models/);
    assert.equal(f.calls.length, 0, 'a stale queued assignment must be refused before runner start');
  });

  test(`${id}: failover to an unlisted model is refused before the retry starts`, async t => {
    const f = fixture(t, {
      failoverWorker() { return { agent: id, model: 'unconfigured-retry-model', providerId: null, effort: null }; },
      runnerResult(input, attempt) {
        return {
          id: input.id,
          ok: false,
          output: '',
          sessionId: null,
          exitCode: 1,
          stderr: '',
          durationMs: 1,
          truncated: false,
          timedOut: false,
          cancelled: false,
          error: `attempt ${attempt} failed`,
        };
      },
    });
    f.store.saveProfiles([profile('selected', id, 'approved-model')], 'selected');

    const worker = await f.workers.start({ agent: id, model: 'approved-model', prompt: 'retry me', exec: { teamProfileId: 'selected' } });
    assert.equal(worker.status, 'failed');
    assert.match(worker.error, /This team can only orchestrate its own models/);
    assert.equal(f.calls.length, 1, 'the unlisted retry must be rejected before a second runner start');
  });
}
