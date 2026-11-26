/**
 * The app-wide lead guidance (HANDOFF.md §7 item 5).
 *
 * Reference: `architect.rs:724-738` (`rules`), `architect/profiles.rs:337-376`
 * (`set_lead_guidance`, `architect_set_lead_guidance`) and their tests in
 * `architect/tests.rs:2401-2470`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore, defaultProfile, normalizeProfile } from '../src/store.js';
import { normalizeLeadGuidance, resolveLeadGuidance } from '../src/lead-guidance.js';
import { createPrompt } from '../src/prompt.js';
import { createArchitect } from '../src/architect.js';
import { createRouteHandler } from '../src/routes.js';

function tempState() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-guidance-'));
  return path.join(dir, 'state.json');
}

function promptFixture() {
  const store = createStore({ file: tempState(), now: () => 1000 });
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

/** The fake harness `test/index.test.mjs` `makeArchitect` runs the architect with. */
function architectFixture(profile) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-guidance-arch-'));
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

function routesFixture() {
  const store = createStore({ file: tempState(), now: () => 1000 });
  const handle = createRouteHandler({
    store,
    detector: { async snapshot() { return {}; }, get() { return undefined; } },
    runner: { cancel() { return false; } },
  });
  return { store, handle };
}

test("a team's own guidance wins, else the app-wide one applies", () => {
  // architect/tests.rs:2437-2455 the_app_wide_lead_guidance_reaches_teams_that_set_none
  const state = { defaults: { leadGuidance: 'Always run the test suite before finishing.' } };
  assert.equal(resolveLeadGuidance(state, { leadGuidance: 'Only coordinate.' }), 'Only coordinate.');
  assert.equal(resolveLeadGuidance(state, { leadGuidance: '   ' }), 'Always run the test suite before finishing.');
  assert.equal(resolveLeadGuidance(state, {}), 'Always run the test suite before finishing.');
  assert.equal(resolveLeadGuidance(state, null), 'Always run the test suite before finishing.');
  // Blank guidance is none (architect/tests.rs:2422-2435 empty_guidance_leaves_the_built_in_rules_alone).
  assert.equal(resolveLeadGuidance({ defaults: { leadGuidance: '   ' } }, { leadGuidance: ' \n ' }), '');
  assert.equal(resolveLeadGuidance({}, { leadGuidance: '' }), '');
  // "A corrupt library must not stop the rules from going out" (architect.rs:725).
  assert.equal(resolveLeadGuidance(null, undefined), '');
  assert.equal(resolveLeadGuidance({ defaults: { leadGuidance: 7 } }, { leadGuidance: {} }), '');
});

test('guidance is plain text: trimmed, blank is none, only a NUL byte is refused', () => {
  // profiles.rs:343-349 set_lead_guidance; architect.rs:426-430 TeamConfig::validate
  assert.equal(normalizeLeadGuidance(undefined), '');
  assert.equal(normalizeLeadGuidance(null), '');
  assert.equal(normalizeLeadGuidance('  \n  '), '');
  assert.equal(
    normalizeLeadGuidance('  You only lead: never edit files yourself.  '),
    'You only lead: never edit files yourself.',
  );
  // There is no length bound: 20 000 characters are plain text
  // (architect/tests.rs:2454 and 2463).
  assert.equal(normalizeLeadGuidance('x'.repeat(20_000)).length, 20_000);
  for (const bad of ['a\0b', '\0']) {
    assert.throws(() => normalizeLeadGuidance(bad), { message: 'Lead guidance must be plain text.' });
  }
  assert.throws(() => normalizeLeadGuidance(7), /lead guidance must be a string/);
});

test('the app-wide guidance is a settings default that survives a reload', () => {
  const file = tempState();
  const store = createStore({ file, now: () => 100 });
  assert.equal(store.get().defaults.leadGuidance, undefined, 'nothing is stored until something is said');
  const saved = store.setDefaults({ leadGuidance: '  Always run the test suite before finishing.  ' });
  assert.equal(saved.leadGuidance, 'Always run the test suite before finishing.');
  // An unrelated patch keeps it (profiles.rs:343-345 trims, blank is none).
  assert.equal(store.setDefaults({ agent: 'codex' }).leadGuidance, 'Always run the test suite before finishing.');
  const reloaded = createStore({ file, now: () => 200 });
  assert.equal(reloaded.get().defaults.leadGuidance, 'Always run the test suite before finishing.');
  assert.equal(reloaded.setDefaults({ leadGuidance: '   ' }).leadGuidance, undefined, 'blank clears it');
  reloaded.setDefaults({ leadGuidance: 'Again.' });
  assert.equal(reloaded.setDefaults({ leadGuidance: null }).leadGuidance, undefined, 'null clears it');
  // A NUL byte changes nothing (profiles.rs:346-350).
  assert.throws(() => reloaded.setDefaults({ leadGuidance: 'a\0b' }), /Lead guidance must be plain text/);
  assert.equal(reloaded.get().defaults.leadGuidance, undefined);
});

test("a team's own guidance follows the same rule", () => {
  // architect/tests.rs:2459-2470 lead_guidance_takes_any_plain_text
  const base = defaultProfile(1000);
  assert.equal(normalizeProfile({ ...base, leadGuidance: 'x'.repeat(20_000) }).leadGuidance.length, 20_000);
  assert.equal(normalizeProfile({ ...base, leadGuidance: '' }).leadGuidance, '');
  assert.equal(normalizeProfile({ ...base, leadGuidance: '   \n  ' }).leadGuidance, '');
  assert.throws(() => normalizeProfile({ ...base, leadGuidance: 'a\0b' }), /Lead guidance must be plain text/);
});

test('the session prompt carries the app-wide guidance unless the team has its own', () => {
  const { store, ctx, sections } = promptFixture();
  const prompt = createPrompt({ store });
  store.setDefaults({ leadGuidance: 'Always run the test suite before finishing.' });
  prompt.register(ctx);
  assert.equal(sections.length, 1, 'an empty roster still gets the guidance');
  assert.match(sections[0].text, /Always run the test suite before finishing\./);

  store.saveProfiles([{ ...store.get().profiles[0], leadGuidance: 'Only coordinate.' }], 'default');
  prompt.refresh(ctx);
  assert.match(sections[0].text, /Only coordinate\./);
  assert.doesNotMatch(sections[0].text, /Always run the test suite/, 'replaced, not added');

  // Blank own guidance is none: the app-wide one applies again.
  store.saveProfiles([{ ...store.get().profiles[0], leadGuidance: '   ' }], 'default');
  prompt.refresh(ctx);
  assert.match(sections[0].text, /Always run the test suite before finishing\./);
});

test('the external architect is given the resolved guidance', async () => {
  const plain = architectFixture({ id: 'team-a', name: 'Team A' });
  plain.store.setDefaults({ leadGuidance: 'Always run the test suite before finishing.' });
  await plain.architect.start({ goal: 'ship it' });
  assert.match(plain.calls[0].prompt, /Always run the test suite before finishing\./);

  const own = architectFixture({ id: 'team-b', name: 'Team B', leadGuidance: 'Only coordinate.' });
  own.store.setDefaults({ leadGuidance: 'Always run the test suite before finishing.' });
  await own.architect.start({ goal: 'ship it' });
  assert.match(own.calls[0].prompt, /Only coordinate\./);
  assert.doesNotMatch(own.calls[0].prompt, /Always run the test suite/);
});

test('PUT /lead-guidance is architect_set_lead_guidance', async () => {
  // profiles.rs:337-376: "Blank or absent means the built-in rules alone."
  const { store, handle } = routesFixture();
  const saved = await handle({
    method: 'PUT', pathname: '/lead-guidance', body: { guidance: '  Always run the test suite before finishing.  ' },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.leadGuidance, 'Always run the test suite before finishing.');
  assert.equal(store.get().defaults.leadGuidance, 'Always run the test suite before finishing.');

  for (const blank of [null, '', '   ']) {
    const cleared = await handle({ method: 'POST', pathname: '/lead-guidance', body: { guidance: blank } });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.leadGuidance, '');
  }
  store.setDefaults({ leadGuidance: 'Kept.' });
  const absent = await handle({ method: 'PUT', pathname: '/lead-guidance', body: {} });
  assert.equal(absent.body.leadGuidance, '', 'absent clears it too');

  store.setDefaults({ leadGuidance: 'Kept.' });
  const refused = await handle({ method: 'PUT', pathname: '/lead-guidance', body: { guidance: 'a\0b' } });
  assert.equal(refused.status, 400);
  assert.equal(store.get().defaults.leadGuidance, 'Kept.', 'nothing is written');

  const wrongType = await handle({ method: 'PUT', pathname: '/lead-guidance', body: { guidance: 7 } });
  assert.equal(wrongType.status, 400);

  // The generic defaults route carries the same field.
  const viaDefaults = await handle({ method: 'POST', pathname: '/defaults', body: { leadGuidance: 'Via defaults.' } });
  assert.equal(viaDefaults.body.defaults.leadGuidance, 'Via defaults.');
});
