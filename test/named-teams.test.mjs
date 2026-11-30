/**
 * Named agent teams: a saved setup with `rosterOnly`, whose lead may only use
 * the models the team lists (HANDOFF.md §7 item 7).
 *
 * Reference: `architect.rs:132-161` (`TeamConfig`), `architect.rs:409-462`
 * (`TeamConfig::validate`, `validate_profiles`), `architect.rs:712-714`
 * (`rules`), `architect.rs:1572-1645` (`staff`, `staff_from_roster`,
 * `roster_names`), `architect/routing.rs:44-47, 250-252, 282-303`,
 * `architect/profiles.rs:170-227` (`validate_name`, `save_profile`) and
 * `architect/profiles.rs:248-275` (`remember`); the TS that builds one is
 * `team-mode.ts` `namedTeamSetup`. Tests: `architect/tests.rs:1976-2081`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore, defaultProfile, normalizeProfile, rosterNames, staffNamedTeam } from '../src/store.js';
import { leadBriefing } from '../src/lead-prompt.js';
import { createPrompt } from '../src/prompt.js';
import { createArchitect } from '../src/architect.js';
import { createRouteHandler } from '../src/routes.js';
import { registerTools } from '../src/tools.js';
import { createWorkers } from '../src/workers.js';
import { createSubagents } from '../src/subagents.js';

function tempState(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return path.join(dir, 'state.json');
}

const LUNA = { id: 'luna', name: 'Luna', provider: 'codex', model: 'gpt-luna', effort: 'high', enabled: true };
const HAIKU = { id: 'haiku', name: 'Haiku', provider: 'claude', model: 'haiku', effort: 'low', enabled: true };
const LEAD = { id: 'lead', name: 'Lead', provider: 'codex', model: 'gpt-lead', effort: 'high', enabled: true };

/** What `team-mode.ts` `namedTeamSetup` saves: a lead, the models, each effort. */
function namedProfile({ leadListed = false, name = 'Reviewers' } = {}) {
  return {
    ...defaultProfile(1000),
    id: 'reviewers',
    name,
    rosterOnly: true,
    architect: { mode: 'session', agent: 'codex', providerId: null, model: 'gpt-lead', effort: 'xhigh' },
    workers: [LUNA, HAIKU, ...(leadListed ? [LEAD] : [])],
    maxParallel: 2,
  };
}

function toolsFixture() {
  const store = createStore({ file: tempState('agent-hub-named-tools-'), now: () => 1000 });
  const tools = [];
  const calls = [];
  const runner = {
    async run(input) {
      calls.push(input);
      return {
        ok: true, output: `answer:${input.entry.id}`, adapter: input.entry.adapter, exitCode: 0, stderr: '',
        durationMs: 1, truncated: false, timedOut: false, cancelled: false, error: null,
      };
    },
  };
  const installed = (id) => ({ installed: true, version: '1.0.0', path: `C:\\tools\\${id}.cmd` });
  const detector = {
    get(id) { return id === 'claude' || id === 'codex' ? installed(id) : undefined; },
    async snapshot() { return { claude: installed('claude'), codex: installed('codex') }; },
  };
  registerTools({ tools: { register(tool) { tools.push(tool); } } }, {
    store, detector, runner, secrets: { source() { return 'none'; }, get() { return ''; } }, now: () => 5000,
  });
  return { store, tools, calls };
}

function tool(fixture, name) {
  const found = fixture.tools.find((item) => item.name === name);
  assert.ok(found, `missing tool ${name}`);
  return found;
}

function workersFixture() {
  const store = createStore({ file: tempState('agent-hub-named-workers-'), now: () => 1000 });
  const calls = [];
  const runner = {
    async run(input) {
      calls.push(input);
      return {
        ok: true, output: 'done', sessionId: 'native-1', exitCode: 0, stderr: '', durationMs: 5,
        truncated: false, timedOut: false, cancelled: false,
      };
    },
    cancel() { return true; },
  };
  const detector = {
    get(id) { return id === 'claude' || id === 'codex' ? { installed: true, path: `C:\\bin\\${id}.cmd` } : undefined; },
  };
  const workers = createWorkers({
    store, detector, runner,
    secrets: { source() { return 'none'; }, get() { return ''; } },
    accounts: { pick() { return null; }, listProvider() { return []; }, envFor() { return {}; }, touch() {} },
    now: () => 2000,
  });
  return { store, workers, calls };
}

/** The fake harness `test/index.test.mjs` `makeArchitect` runs the architect with. */
function architectFixture(profile) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-named-arch-'));
  const store = createStore({ file: path.join(dir, 'state.json'), now: () => 1000 });
  store.saveProfiles([{ ...store.get().profiles[0], ...profile }], profile.id);
  const mcp = {
    ready: Promise.resolve({ url: 'http://127.0.0.1:1/mcp' }),
    file: path.join(dir, 'mcp.json'),
    calls: [],
    tools: new Map([['agent_hub_agents', { name: 'agent_hub_agents' }]]),
  };
  const calls = [];
  const runner = {
    async run(input) {
      calls.push(input);
      return { ok: true, output: 'plan', sessionId: null, durationMs: 1 };
    },
    cancel() { return true; },
    dispose() {},
  };
  const detection = {};
  for (const id of ['claude', 'codex']) detection[id] = { installed: true, path: `C:/bin/${id}.cmd`, version: '1.0.0' };
  const detector = { get(id) { return detection[id]; }, async snapshot() { return detection; }, dispose() {} };
  const architect = createArchitect({ store, runner, detector, mcp, now: () => Date.now() });
  return { architect, store, calls };
}

/* ------------------------------------------------------------ storage and validation */

test('a named team is a setup with rosterOnly, its lead and each model with its own effort', () => {
  // team-mode.ts namedTeamSetup: workers carry reasoningEffort, the lead its own.
  const normalized = normalizeProfile(namedProfile({ leadListed: true }));
  assert.equal(normalized.rosterOnly, true);
  assert.equal(normalized.name, 'Reviewers');
  assert.deepEqual(normalized.workers.map((worker) => [worker.id, worker.model, worker.effort]), [
    ['luna', 'gpt-luna', 'high'],
    ['haiku', 'haiku', 'low'],
    ['lead', 'gpt-lead', 'high'],
  ]);
  assert.equal(normalized.architect.effort, 'xhigh', 'the lead effort is its own');

  const file = tempState('agent-hub-named-');
  const store = createStore({ file, now: () => 100 });
  store.saveProfiles([namedProfile()], 'reviewers');
  const reloaded = createStore({ file, now: () => 200 }).get();
  assert.equal(reloaded.profiles[0].rosterOnly, true);
  assert.equal(reloaded.profiles[0].workers[0].effort, 'high');
  assert.equal(reloaded.activeProfileId, 'reviewers');

  // Other setups keep their shape: the flag is stored only when set.
  assert.equal(Object.prototype.hasOwnProperty.call(normalizeProfile(defaultProfile(1000)), 'rosterOnly'), false);
});

test('TeamConfig::validate for a named team: at least one model, 24 at most, a name', () => {
  // architect.rs:420-422; architect/tests.rs:2057-2064
  assert.throws(() => normalizeProfile({ ...namedProfile(), workers: [] }), /A named agent team needs at least one model\./);
  assert.throws(() => normalizeProfile({ ...namedProfile(), rosterOnly: true, workers: [] }), { code: 'AGENT_HUB_INVALID' });

  // architect.rs:35, 411-413; architect/tests.rs:1983-1991
  const many = Array.from({ length: 25 }, (_, index) => ({ ...LUNA, id: `m${index}`, model: `m${index}` }));
  assert.throws(() => normalizeProfile({ ...namedProfile(), workers: many }), {
    message: "A team can list at most 24 models, to keep the lead's prompt short; this one lists 25.",
  });
  assert.equal(normalizeProfile({ ...namedProfile(), workers: many.slice(0, 24) }).workers.length, 24);

  // architect.rs:423-424 `text(name, "Team name")`; architect/tests.rs:2065-2067
  assert.throws(() => normalizeProfile(namedProfile({ name: '  ' })), /Team name must be nonempty text\./);
  assert.throws(() => normalizeProfile(namedProfile({ name: 'a\0b' })), /Team name must be nonempty text\./);
  assert.equal(normalizeProfile(namedProfile({ name: '  Reviewers  ' })).name, 'Reviewers');
});

test('two named teams may not share a name', () => {
  // profiles.rs:190-196 save_profile; architect/profiles/tests.rs:400-408
  const store = createStore({ file: tempState('agent-hub-named-'), now: () => 100 });
  store.saveProfiles([namedProfile()], 'reviewers');
  const before = JSON.stringify(store.get());
  assert.throws(
    () => store.saveProfiles([namedProfile(), { ...namedProfile(), id: 'copy', name: ' reviewers ' }], 'copy'),
    /A team profile with this name already exists\./,
  );
  assert.equal(JSON.stringify(store.get()), before, 'nothing is written');
  // Renaming a team in place keeps its own name.
  store.saveProfiles([{ ...namedProfile(), name: 'Reviewers' }], 'reviewers');
  assert.equal(store.get().profiles.length, 1);
});

/* ------------------------------------------------------------ staffing */

test('staff_from_roster: only the team\'s models, recorded as their roster entry', () => {
  // architect.rs:1628-1645
  const team = namedProfile({ leadListed: true });
  const own = { agent: 'codex', model: 'gpt-lead' };
  const outside = /This team can only orchestrate its own models: Luna \(luna\), Haiku \(haiku\), Lead \(lead\)\. Pick one by naming its agent and model\./;
  assert.throws(() => staffNamedTeam(team, { agent: 'claude', model: 'opus', own }), outside);
  assert.equal(rosterNames(team), 'Luna (luna), Haiku (haiku), Lead (lead)');
  // An unlisted lead cannot staff itself (architect/tests.rs:2023-2035).
  assert.throws(() => staffNamedTeam(namedProfile(), { own }), /This team can only orchestrate its own models/);

  // A direct pick of a listed model is that roster entry.
  const direct = staffNamedTeam(team, { agent: 'codex', model: 'gpt-luna', own });
  assert.equal(direct.id, 'luna');
  assert.equal(direct.name, 'Luna');
  assert.equal(direct.effort, 'high', "the entry's effort");

  // The assignment's effort wins over the entry's.
  assert.equal(staffNamedTeam(team, { agent: 'codex', model: 'gpt-luna', effort: 'low', own }).effort, 'low');

  // architect/tests.rs:2037-2055: a listed lead staffs itself with the roster's
  // effort, never its own.
  const self = staffNamedTeam(team, { own });
  assert.equal(self.id, 'lead');
  assert.equal(self.effort, 'high');

  // architect.rs:1632: one of the two is not a model.
  assert.throws(() => staffNamedTeam(team, { agent: 'codex', own }), /Set provider and model together, or omit both to use your own model\./);
  assert.throws(() => staffNamedTeam(team, { model: 'gpt-luna', own }), /Set provider and model together/);
  assert.throws(() => staffNamedTeam(team, { effort: 'low', own }), /Set provider and model together/);

  // routing.rs:250-252: the router's own safety net.
  assert.throws(
    () => staffNamedTeam(team, { agent: 'claude', model: 'opus', own, outside: 'Panda Router picked a model outside this team.' }),
    /Panda Router picked a model outside this team\./,
  );
});

test('an unrouted "auto" in a named team uses the lead\'s entry, else the first usable one', () => {
  // routing.rs:282-303; architect/tests.rs:2717-2735
  const listed = namedProfile({ leadListed: true });
  assert.equal(staffNamedTeam(listed, { anyUsable: true, own: { agent: 'codex', model: 'gpt-lead' } }).id, 'lead');
  // Off: the lead is not listed, so the team's first model works instead.
  const unlisted = namedProfile();
  assert.equal(staffNamedTeam(unlisted, { anyUsable: true, own: { agent: 'codex', model: 'gpt-lead' } }).id, 'luna');
  const disabled = { ...unlisted, workers: [{ ...LUNA, enabled: false }, HAIKU] };
  assert.equal(staffNamedTeam(disabled, { anyUsable: true, own: { agent: 'codex', model: 'gpt-lead' } }).id, 'haiku');
  // With none usable, the lead's own model runs (`routing.rs:295-301`).
  const none = { ...unlisted, workers: [{ ...LUNA, enabled: false }] };
  assert.equal(staffNamedTeam(none, { anyUsable: true, own: { agent: 'codex', model: 'gpt-lead' } }), null);
});

test('agent_hub_run in a named team dispatches only the team\'s models', async () => {
  // architect/tests.rs:2023-2035 roster_only_team_dispatches_only_its_models
  const fixture = toolsFixture();
  // The task default is not the lead's effort or model.
  fixture.store.setDefaults({ effort: 'max' });
  fixture.store.saveProfiles([namedProfile({ leadListed: true })], 'reviewers');
  const run = tool(fixture, 'agent_hub_run');

  const outside = JSON.parse(await run.execute({ prompt: 'x', agent: 'claude', model: 'opus' }));
  assert.equal(outside.ok, false);
  assert.match(outside.error, /This team can only orchestrate its own models: Luna \(luna\), Haiku \(haiku\), Lead \(lead\)\./);
  assert.equal(fixture.calls.length, 0, 'a refused model never reaches the runner');

  // A direct pick runs as its roster entry.
  const direct = JSON.parse(await run.execute({ prompt: 'x', agent: 'codex', model: 'gpt-luna' }));
  assert.equal(direct.ok, true);
  assert.equal(fixture.calls[0].model, 'gpt-luna');
  assert.equal(fixture.calls[0].effort, 'high', "the roster entry's effort, not the task default's");

  const override = JSON.parse(await run.execute({ prompt: 'x', agent: 'codex', model: 'gpt-luna', effort: 'low' }));
  assert.equal(override.effort, 'low');

  // With routing enabled the only rated entry of this named team is Haiku.
  const automatic = JSON.parse(await run.execute({ prompt: 'x' }));
  assert.equal(automatic.model, 'haiku');
  assert.equal(automatic.effort, 'low');
  assert.match(automatic.routing.note, /^routed: /);

  // A named team requires an explicit member while routing is off.
  fixture.store.saveRouting({ enabled: false });
  const before = fixture.calls.length;
  const own = JSON.parse(await run.execute({ prompt: 'x' }));
  assert.equal(own.ok, false);
  assert.match(own.error, /Model routing is off/);
  assert.equal(fixture.calls.length, before);

  const half = JSON.parse(await run.execute({ prompt: 'x', agent: 'codex' }));
  assert.match(half.error, /Set provider and model together, or omit both to use your own model\./);

  // A batch reports the refused assignment and runs the rest.
  fixture.calls.length = 0;
  // A keyed batch reports the refused assignment and runs the rest.
  const batch = JSON.parse(await tool(fixture, 'agent_hub_run_parallel').execute({
    tasks: [
      { key: 'outside', prompt: 'a', agent: 'claude', model: 'opus' },
      { key: 'inside', prompt: 'b', agent: 'claude', model: 'haiku' },
    ],
  }));
  assert.equal(batch.ok, false);
  assert.equal(batch.results.length, 1);
  assert.equal(batch.failed.length, 1);
  assert.equal(batch.failed[0].key, 'outside');
  assert.match(batch.failed[0].error, /only orchestrate its own models/);
  assert.equal(fixture.calls.length, 1);
  assert.equal(fixture.calls[0].model, 'haiku');

  // A batch without keys keeps the hub's rule that one refusal fails the call.
  fixture.calls.length = 0;
  const whole = JSON.parse(await tool(fixture, 'agent_hub_run_parallel').execute({
    tasks: [{ prompt: 'a', agent: 'claude', model: 'opus' }],
  }));
  assert.equal(whole.ok, false);
  assert.match(whole.error, /only orchestrate its own models/);
  assert.equal(fixture.calls.length, 0);
});

test('the lead itself is never staffed, and an off team restricts nothing', async () => {
  const fixture = toolsFixture();
  // The saved lead is a session here, so the planner is the task default
  // (claude), which this team does not list.
  fixture.store.saveProfiles([namedProfile()], 'reviewers');
  const plan = JSON.parse(await tool(fixture, 'agent_hub_plan').execute({ goal: 'plan the work' }));
  assert.equal(plan.ok, true, plan.error);
  assert.equal(fixture.calls[0].entry.id, 'claude');

  // "Use a single agent" (the team off): a named team is no longer applied.
  const { store } = fixture;
  store.saveProfiles([{ ...store.get().profiles[0], workers: [] }], 'reviewers');
  const plain = JSON.parse(await tool(fixture, 'agent_hub_run').execute({ prompt: 'x', agent: 'claude', model: 'opus' }));
  assert.equal(plain.ok, true, plain.error);
});

test('a persistent worker in a named team is staffed from the roster', async () => {
  const { store, workers, calls } = workersFixture();
  store.saveProfiles([namedProfile({ leadListed: true })], 'reviewers');
  await assert.rejects(
    workers.start({ agent: 'claude', prompt: 'outside', model: 'opus' }),
    /This team can only orchestrate its own models/,
  );
  assert.equal(calls.length, 0);

  const worker = await workers.start({ agent: 'codex', model: 'gpt-luna', prompt: 'Do it' });
  assert.equal(calls[0].model, 'gpt-luna');
  assert.equal(calls[0].effort, 'high');
  assert.equal(worker.name, 'Luna', 'the roster entry names the worker');

  // Omitting both is the lead's own entry.
  const own = await workers.start({ prompt: 'Yourself' });
  assert.equal(own.model, 'gpt-lead');
  assert.equal(own.effort, 'high');
  assert.equal(own.name, 'Lead');
});

test('a sub-worker in a named team is staffed from the roster too', () => {
  const store = createStore({ file: tempState('agent-hub-named-'), now: () => 1000 });
  const other = {
    ...defaultProfile(1000),
    id: 'pi-team',
    name: 'Pi team',
    rosterOnly: true,
    workers: [{ id: 'pi', name: 'Pi', provider: 'pi', model: 'pi-model', enabled: true }],
  };
  store.saveProfiles([namedProfile({ leadListed: true }), other], 'pi-team');
  const roster = createSubagents({ store, now: () => 1000 });
  assert.throws(
    () => roster.spawn('architect', { name: 'Sub', agent: 'claude', model: 'opus' }, { teamProfileId: 'reviewers' }),
    /This team can only orchestrate its own models/,
  );
  const row = roster.spawn('architect', { name: 'Sub', agent: 'codex', model: 'gpt-luna' }, { teamProfileId: 'reviewers' });
  assert.equal(row.model, 'gpt-luna');
  assert.equal(row.effort, 'high');
  assert.equal(row.teamProfileId, 'reviewers');
  assert.equal(roster.roster('architect').find((item) => item.id === row.id).teamProfileId, 'reviewers');
  const own = roster.spawn('architect', { name: 'Own' }, { teamProfileId: 'reviewers' });
  assert.equal(own.provider, 'codex');
  assert.equal(own.model, 'gpt-lead');
  assert.equal(own.effort, 'high');
});

/* ------------------------------------------------------------ the lead's side */

test('the briefing tells a named team it uses only its own models', () => {
  // architect.rs:712-714; architect/tests.rs:2074-2081
  const workers = namedProfile({ leadListed: true }).workers;
  const said = leadBriefing({
    workers, teamName: 'Reviewers', rosterOnly: true, lead: { agent: 'codex', model: 'gpt-lead' },
  });
  assert.match(
    said,
    /You lead the Reviewers team with your own model \(gpt-lead via codex\)\. Use only these models for workers, never any other\. To pick one, name the agent and model of an enabled entry\./,
  );
  assert.doesNotMatch(said, /Team: Reviewers\./);
  assert.doesNotMatch(said, /if the user's request names models/);

  // `own` is said only while the team lists the lead's model.
  const unlisted = leadBriefing({
    workers: namedProfile().workers, teamName: 'Reviewers', rosterOnly: true, lead: { agent: 'codex', model: 'gpt-lead' },
  });
  assert.match(unlisted, /an enabled entry\./);
  assert.doesNotMatch(unlisted, /omit them/);

  // Other setups are told nothing of the kind.
  assert.doesNotMatch(leadBriefing({ workers, teamName: 'Reviewers' }), /Use only these models/);
});

test('the session prompt names the team and its rule', () => {
  const store = createStore({ file: tempState('agent-hub-named-'), now: () => 1000 });
  store.saveProfiles([namedProfile()], 'reviewers');
  const text = createPrompt({ store }).text();
  assert.match(text, /You lead the Reviewers team with your own model\. Use only these models for workers, never any other/);
});

test('a named team is led by its saved architect, and by no other selection', async () => {
  // profiles.rs:265-267 remember: "The selected profile does not match this team setup."
  const fixture = architectFixture(namedProfile());
  await fixture.architect.start({ goal: 'ship it' });
  assert.equal(fixture.calls[0].entry.id, 'codex', 'the saved lead runs, session mode or not');
  assert.equal(fixture.calls[0].model, 'gpt-lead');
  assert.match(fixture.calls[0].prompt, /You lead the Reviewers team with your own model \(gpt-lead via codex\)\. Use only these models/);
  assert.doesNotMatch(fixture.calls[0].prompt, /omit them to use your own model/);

  const same = architectFixture(namedProfile());
  await same.architect.start({ goal: 'ship it', agent: 'codex', model: 'gpt-lead' });
  assert.equal(same.calls[0].model, 'gpt-lead');

  for (const other of [{ agent: 'claude' }, { model: 'opus' }, { agent: 'codex', model: 'gpt-luna' }, { effort: 'low' }]) {
    await assert.rejects(
      fixture.architect.start({ goal: 'ship it', ...other }),
      /The selected profile does not match this team setup\. Save it as a custom setup or update the profile first\./,
    );
  }
  assert.equal(fixture.calls.length, 1, 'a refused selection never reaches the runner');

  // With the team off there is no team to lead.
  fixture.store.saveProfiles([{ ...fixture.store.get().profiles[0], workers: [] }], 'reviewers');
  await fixture.architect.start({ goal: 'ship it', agent: 'claude' });
  assert.equal(fixture.calls[1].entry.id, 'claude');
});

test('POST /profiles/activate applies a named team and turns the team on', async () => {
  // main.ts onTeamSelect -> architect_configure -> remember (profiles.rs:248-275)
  const store = createStore({ file: tempState('agent-hub-named-'), now: () => 1000 });
  store.saveProfiles([{ ...defaultProfile(1000), name: 'Classic' }, namedProfile()], 'default', false);
  const handle = createRouteHandler({
    store,
    detector: { async snapshot() { return {}; }, get() { return undefined; } },
    runner: { cancel() { return false; } },
  });
  const applied = await handle({ method: 'POST', pathname: '/profiles/activate', body: { id: 'reviewers' } });
  assert.equal(applied.status, 200);
  assert.equal(applied.body.activeProfileId, 'reviewers');
  assert.equal(applied.body.teamEnabled, true);
  assert.equal(applied.body.activeProfile.rosterOnly, true);
  assert.equal(store.get().teamEnabled, true);

  const missing = await handle({ method: 'POST', pathname: '/profiles/activate', body: { id: 'nope' } });
  assert.ok(missing.status >= 400);

  const empty = await handle({ method: 'POST', pathname: '/profiles/activate', body: {} });
  assert.equal(empty.status, 400);
});
