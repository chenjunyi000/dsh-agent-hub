import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEngine } from '../src/engine.js';

function engineFor(sessionFile, readState) {
  return createEngine({
    store: { get: readState },
    detector: { get: () => ({ installed: false }), async snapshot() { return {}; } },
    runner: { async run() { throw new Error('unexpected launch'); } },
    models: { list: () => ({ providers: {}, agents: {} }) },
    sessionFile,
  });
}

test('session team bindings persist by DSH session and never fall back when the profile is unavailable', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-session-team-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessionFile = path.join(dir, 'engine-sessions.json');
  const profile = { id: 'team-a', workers: [{ name: 'Reviewer', provider: 'codex', model: 'gpt' }] };
  let state = { profiles: [profile], activeProfileId: 'team-a' };
  const first = engineFor(sessionFile, () => state);

  assert.equal(first.sessionTeamProfileId('plain-session'), null);
  assert.equal(first.setSessionTeamProfileId('session-a', 'team-a'), 'team-a');
  assert.equal(first.sessionTeamProfileId('session-a'), 'team-a');
  assert.equal(first.sessionTeamProfileId('session-b'), null);

  const reloaded = engineFor(sessionFile, () => state);
  assert.equal(reloaded.sessionTeamProfileId('session-a'), 'team-a');
  assert.equal(reloaded.sessionTeamProfileId('session-b'), null);

  state = { profiles: [], activeProfileId: null };
  assert.equal(reloaded.sessionTeamProfileId('session-a'), 'team-a');
  assert.equal(reloaded.setSessionTeamProfileId('session-a', null), null);
  assert.deepEqual(JSON.parse(fs.readFileSync(sessionFile, 'utf8')).sessionTeams, {});
});

test('only an explicitly bound idle session can wake a team lead', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-session-team-wake-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = { profiles: [{ id: 'team-a', workers: [{ name: 'Reviewer', provider: 'codex', model: 'gpt' }] }], activeProfileId: 'team-a' };
  const engine = engineFor(path.join(dir, 'engine-sessions.json'), () => state);
  let wakes = 0;
  const agent = { status: 'idle', session: { id: 'session-a' }, inbox: { nextTurn: [], nextStep: [] }, followup() { wakes += 1; } };
  engine.attach({ get: name => name === 'agents' ? { get: id => id === 'session-a' ? agent : null } : null });

  assert.equal(engine.wakeTeamLead('session-a', 'review'), false, 'the globally active profile does not opt a DSH session in');
  engine.setSessionTeamProfileId('session-a', 'team-a');
  assert.equal(engine.wakeTeamLead('session-a', 'review'), true);
  assert.equal(wakes, 1);
  agent.status = 'running';
  assert.equal(engine.wakeTeamLead('session-a', 'review'), false, 'a busy lead is not woken');
  agent.status = 'idle';
  engine.setSessionTeamProfileId('session-a', null);
  assert.equal(engine.wakeTeamLead('session-a', 'review'), false, 'unlinking removes the team wake capability');
});
