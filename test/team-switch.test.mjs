/**
 * "Use a single agent" turns the team off and keeps the saved setups
 * (HANDOFF.md §7 item 6).
 *
 * Reference: `architect/profiles.rs:248-275` (`remember`: no setup only sets
 * `enabled = false`; `last_setup` and `profiles` are untouched),
 * `architect.rs:877-902` (`configure_state` with no config), `architect.ts`
 * `save(true)`, and main.ts "New tasks will use a single agent. Saved profiles
 * are kept."; `architect/profiles/tests.rs:305-357`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore, defaultProfile } from '../src/store.js';
import { createPrompt } from '../src/prompt.js';
import { createRouteHandler } from '../src/routes.js';
import { registerTools } from '../src/tools.js';

function tempState(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return path.join(dir, 'state.json');
}

/** A saved classic setup: a roster, a lead, guidance and a limit. */
function savedSetup() {
  return {
    ...defaultProfile(1000),
    architect: { mode: 'cli', agent: 'claude', providerId: null, model: 'opus', effort: 'high' },
    leadGuidance: 'Only coordinate.',
    maxParallel: 3,
  };
}

function promptFixture() {
  const store = createStore({ file: tempState('agent-hub-switch-prompt-'), now: () => 1000 });
  const sections = [];
  const ctx = {
    systemPrompt: {
      section(section) {
        sections.push(section);
        return () => {
          const index = sections.indexOf(section);
          if (index >= 0) sections.splice(index, 1);
        };
      },
    },
  };
  return { store, ctx, sections };
}

function routesFixture() {
  const store = createStore({ file: tempState('agent-hub-switch-routes-'), now: () => 1000 });
  const handle = createRouteHandler({
    store,
    detector: { async snapshot() { return {}; }, get() { return undefined; } },
    runner: { cancel() { return false; } },
  });
  return { store, handle };
}

function toolsFixture() {
  const store = createStore({ file: tempState('agent-hub-switch-tools-'), now: () => 1000 });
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
  const detector = {
    get(id) { return id === 'claude' ? { installed: true, path: 'C:\\tools\\claude.cmd' } : undefined; },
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

test('emptying the applied setup is "Use a single agent": the team turns off and the setup stays', () => {
  const file = tempState('agent-hub-switch-');
  const store = createStore({ file, now: () => 100 });
  store.saveProfiles([savedSetup()], 'default');
  assert.equal(store.get().teamEnabled, true);
  const before = store.get().profiles[0];

  // What client.js `TeamModal` `useSingleAgent` sends today: the active draft
  // with `workers: []`, plus whatever was typed in the form.
  const state = store.saveProfiles([{ ...savedSetup(), workers: [], leadGuidance: 'typed, never saved' }], 'default');
  assert.equal(state.teamEnabled, false);
  // The reference's button sends no setup (architect.ts `save(true)`), so the
  // saved one is kept as it was (profiles.rs:271-273).
  assert.deepEqual(state.profiles[0], before);
  assert.equal(state.activeProfileId, 'default');
  assert.equal(state.profiles[0].workers.length, 2, 'the roster is kept');
  assert.equal(state.profiles[0].architect.model, 'opus', 'the architect is kept');
  assert.equal(state.profiles[0].leadGuidance, 'Only coordinate.', 'the guidance is kept');
  assert.equal(state.profiles[0].maxParallel, 3, 'the limit is kept');

  // profiles/tests.rs:305-357: disabling keeps the last applied setup.
  const reloaded = createStore({ file, now: () => 200 });
  assert.equal(reloaded.get().teamEnabled, false);
  assert.deepEqual(reloaded.get().profiles[0], before);
});

test('an explicit teamEnabled decides, and other setups in the request are saved as sent', () => {
  const store = createStore({ file: tempState('agent-hub-switch-'), now: () => 100 });
  store.saveProfiles([savedSetup()], 'default', false);
  assert.equal(store.get().teamEnabled, false, 'teamEnabled: false turns the team off');
  assert.equal(store.get().profiles[0].workers.length, 2, 'and leaves the setup alone');

  assert.equal(store.saveProfiles([savedSetup()], 'default').teamEnabled, true, 'applying a setup turns it on');

  // The old encoding stays available to a caller that says what it means.
  const explicit = store.saveProfiles([{ ...savedSetup(), workers: [] }], 'default', true);
  assert.equal(explicit.teamEnabled, true);
  assert.equal(explicit.profiles[0].workers.length, 0);

  // A full setup is applied again, so the next emptied one is the button.
  store.saveProfiles([savedSetup()], 'default');
  const other = { ...savedSetup(), id: 'other', name: 'Other team' };
  const mixed = store.saveProfiles([{ ...savedSetup(), workers: [] }, other], 'default');
  assert.equal(mixed.teamEnabled, false);
  assert.equal(mixed.profiles[0].workers.length, 2, 'the applied setup is kept');
  assert.equal(mixed.profiles[1].name, 'Other team', 'the other setup is saved as sent');

  assert.throws(() => store.saveProfiles([savedSetup()], 'default', 'no'), /teamEnabled must be a boolean/);

  // A request that leaves the roster out does not drop it: the saved one is
  // filled in and the rest of the request is kept.
  const filled = store.saveProfiles([{ id: 'default', name: 'Renamed only' }], 'default');
  const applied = filled.profiles.find((profile) => profile.id === 'default');
  assert.equal(applied.name, 'Renamed only');
  assert.equal(applied.workers.length, 2);
  assert.equal(filled.teamEnabled, true);
});

test('PUT /profiles carries the switch and protects the legacy request', async () => {
  const { store, handle } = routesFixture();
  store.saveProfiles([savedSetup()], 'default');
  const legacy = await handle({
    method: 'PUT', pathname: '/profiles', body: { profiles: [{ ...savedSetup(), workers: [] }], activeProfileId: 'default' },
  });
  assert.equal(legacy.status, 200);
  assert.equal(legacy.body.teamEnabled, false);
  assert.equal(legacy.body.profiles[0].workers.length, 2);

  const list = await handle({ method: 'GET', pathname: '/profiles' });
  assert.equal(list.status, 200);
  assert.equal(list.body.teamEnabled, false);
  assert.equal(list.body.profiles[0].workers.length, 2);

  const bad = await handle({
    method: 'PUT', pathname: '/profiles', body: { profiles: [savedSetup()], activeProfileId: 'default', teamEnabled: 'no' },
  });
  assert.equal(bad.status, 400);
  assert.equal(store.get().teamEnabled, false, 'a refused request changes nothing');

  const off = await handle({
    method: 'PUT', pathname: '/profiles', body: { profiles: [savedSetup()], activeProfileId: 'default', teamEnabled: false },
  });
  assert.equal(off.body.teamEnabled, false);
  assert.equal(off.body.profiles[0].workers.length, 2);

  const on = await handle({
    method: 'PUT', pathname: '/profiles', body: { profiles: [savedSetup()], activeProfileId: 'default', teamEnabled: true },
  });
  assert.equal(on.body.teamEnabled, true);
});

test('the team off sends only the tool hint, never the full team rules', () => {
  const { store, ctx, sections } = promptFixture();
  store.saveProfiles([savedSetup()], 'default');
  const prompt = createPrompt({ store });
  prompt.register(ctx);
  assert.equal(sections.length, 1);

  // Emptying the roster is "use a single agent": the full rules stop, and the
  // one section that stays only says which tools exist and what the panel
  // records, so a session cannot mistake a nested CLI process for a worker.
  store.saveProfiles([{ ...savedSetup(), workers: [] }], 'default');
  const hint = prompt.text();
  assert.match(hint, /agent_hub_/);
  assert.match(hint, /only records work started through/);
  assert.match(hint, /nested CLI subprocesses/);
  assert.doesNotMatch(hint, /## Agent Hub team/);
  assert.doesNotMatch(hint, /Only coordinate\./);
  assert.ok(hint.length <= 600, `the hint stays short (${hint.length} chars)`);
  prompt.register(ctx);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].text, hint);

  // Saving the setup again is applying it: the team is back on.
  store.saveProfiles([savedSetup()], 'default');
  prompt.refresh(ctx);
  assert.equal(sections.length, 1);
  assert.match(sections[0].text, /Only coordinate\./);
});

test('with the team off the setup has no parallel limit and the tools say so', async () => {
  const fixture = toolsFixture();
  const state = fixture.store.get();
  const id = state.activeProfileId;
  fixture.store.saveProfiles([{ ...state.profiles[0], maxParallel: 1 }], id);
  const batch = { tasks: [{ prompt: 'a' }, { prompt: 'b' }] };
  const on = JSON.parse(await tool(fixture, 'agent_hub_run_parallel').execute(batch));
  assert.equal(on.maxConcurrency, 1);

  fixture.store.saveProfiles([{ ...fixture.store.get().profiles[0], workers: [] }], id);
  const off = JSON.parse(await tool(fixture, 'agent_hub_run_parallel').execute(batch));
  assert.equal(off.maxConcurrency, 8, 'no team, so no "at once" limit');

  const profile = JSON.parse(await tool(fixture, 'agent_hub_profile').execute({}));
  assert.equal(profile.teamEnabled, false);
  assert.equal(profile.profile.workers.length, 2, 'the saved setup is still there to be applied again');
});
