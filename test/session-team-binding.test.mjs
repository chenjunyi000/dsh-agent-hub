import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEngine } from '../src/engine.js';
import { createRouteHandler } from '../src/routes.js';
import { createStore } from '../src/store.js';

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

test('session team commits wake shared overview polls while repeated and failed writes keep them waiting', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-session-team-revision-'));
  const sessionFile = path.join(dir, 'engine-sessions.json');
  const store = createStore({ file: path.join(dir, 'state.json') });
  const detector = { get: () => ({ installed: false }), async snapshot() { return {}; } };
  const runner = { async run() { throw new Error('unexpected launch'); } };
  const engine = createEngine({ store, detector, runner, models: { list: () => ({}) }, sessionFile });
  t.after(() => { engine.dispose(); store.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const handle = createRouteHandler({ store, detector, runner, engine, teamSessionAllowed: id => ['session-a', 'session-b'].includes(id) });
  const get = (pathname, params) => handle({ method: 'GET', pathname, query: new URLSearchParams(params) });
  const poll = (teamSessionId, since) => get('/overview/revision', { teamSessionId, since });
  const overview = async (teamSessionId) => {
    const result = await get('/overview', teamSessionId ? { teamSessionId } : {});
    assert.equal(result.status, 200);
    return result.body;
  };
  const setTeam = (sessionId, profileId) => handle({ method: 'PUT', pathname: '/session-team', body: { sessionId, profileId } });
  const profile = store.activeProfile().id;
  const initial = store.getRevision();
  const first = poll('session-a', initial);
  const other = poll('session-b', initial);
  assert.deepEqual(await setTeam('session-a', profile), { status: 200, body: { ok: true, sessionTeamProfileId: profile } });
  const changed = store.getRevision();
  assert.notEqual(changed, initial);
  const changedResponse = { status: 200, body: { ok: true, revision: changed } };
  assert.deepEqual(await Promise.all([first, other]), [changedResponse, changedResponse]);
  assert.equal((await overview('session-a')).sessionTeamProfileId, profile);
  assert.equal((await overview('session-b')).sessionTeamProfileId, null);
  assert.equal(Object.hasOwn(await overview(), 'sessionTeamProfileId'), false);
  assert.equal((await get('/overview/revision', { teamSessionId: 'hidden', since: changed })).status, 404);

  const saved = fs.readFileSync(sessionFile, 'utf8');
  let finished = false;
  const unchanged = poll('session-a', changed).then(result => { finished = true; return result; });
  const rename = fs.renameSync;
  let writes = 0;
  const failedRename = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to !== sessionFile) return rename(from, to);
    writes += 1;
    throw Object.assign(new Error('fixture cannot replace this sidecar'), { code: 'EACCES' });
  });
  assert.equal((await setTeam('session-a', profile)).status, 200);
  assert.equal((await setTeam('session-b', null)).status, 200);
  assert.equal(writes, 0);
  assert.throws(() => engine.setSessionTeamProfileId('session-a', null), { code: 'AGENT_HUB_SESSION_TEAM' });
  assert.equal(writes, 1);
  assert.equal(fs.readFileSync(sessionFile, 'utf8'), saved);
  assert.equal(store.getRevision(), changed);
  assert.equal((await overview('session-a')).sessionTeamProfileId, profile);
  assert.equal((await overview('session-b')).sessionTeamProfileId, null);
  assert.equal(finished, false);
  t.mock.timers.runAll();
  assert.deepEqual(await unchanged, changedResponse);

  failedRename.mock.restore();
  const unlink = poll('session-a', changed);
  assert.equal((await setTeam('session-a', null)).body.sessionTeamProfileId, null);
  const unlinked = store.getRevision();
  assert.notEqual(unlinked, changed);
  assert.deepEqual(await unlink, { status: 200, body: { ok: true, revision: unlinked } });
  assert.equal((await overview('session-a')).sessionTeamProfileId, null);
  assert.deepEqual(JSON.parse(fs.readFileSync(sessionFile, 'utf8')).sessionTeams, {});
  assert.equal(fs.existsSync(store.file), false, 'binding changes only write the session sidecar');
});
