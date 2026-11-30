import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore, defaultState, normalizeState } from '../src/store.js';
import { leadBriefing } from '../src/lead-prompt.js';import { defaultRegistry, modelHealthClear, recordFailure } from '../src/model-health.js';
import {
  ROUTING_DEFAULTS,
  ROUTING_MODES,
  ROUTING_OFF,
  buildTeamCatalog,
  clipBytes,
  harnessName,
  installedCatalog,
  modelRoutingTierModels,
  normalizeRouting,
  routeTask,
  routeDetectionOf,
  routeDetectionSnapshot,
  routingExclusionsOf,
  routingNote,
  routingPool,
  routingSettings,
  routingStatus,
  routingTiersOf,
  tierModelsOf,
  ratedPool,
  unhealthyModels,
} from '../src/router.js';

/**
 * What a team dispatch routes over (`architect/routing.rs`): the keyword
 * heuristic over the installed models, weighed with the user's tiers.
 */
const installed = (ids) => Object.fromEntries(ids.map((id) => [id, { installed: true, version: '9.9.9', path: `/bin/${id}` }]));
const ALL = installed(['claude', 'codex', 'opencode', 'pi', 'deepseek', 'grok', 'zcode']);

/** A discovered catalog with names, as `providers.rs` reports them; names are what `resolve_card` reads a `default` entry by. */
function discovered() {
  return {
    updatedAt: 1,
    providers: {},
    agents: {
      claude: { ok: true, models: [
        { id: 'default', name: 'Default · Claude Opus 5' },
        { id: 'opus', name: 'Claude Opus 5' },
        { id: 'sonnet', name: 'Claude Sonnet 5' },
        { id: 'haiku', name: 'Claude Haiku 5.5' },
      ] },
      codex: { ok: true, models: [{ id: 'default', name: 'Default' }, { id: 'gpt-5.4', name: 'GPT-5.4' }] },
      opencode: { ok: true, models: [{ id: 'opencode/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }] },
      pi: { ok: true, models: [{ id: 'cc-switch-open-code-go/glm-5.3-flash', name: 'GLM-5.3 Flash' }] },
    },
  };
}

const withCatalog = (state = defaultState(1)) => ({ ...state, modelCatalog: discovered() });
const named = (model) => `${model.agent}/${model.model}`;
const of = (route) => (route.pick ? named(route.pick) : null);

test('the hub\'s old routing settings read as the reference\'s, and a bad value changes nothing else', () => {
  // `Settings::clamped` (`model_routing.rs:54-61`); the hub stored `cheap | balanced | best` and `minSuccess`.
  assert.deepEqual(ROUTING_DEFAULTS, { enabled: true, mode: 'balanced', minP: 0.5, version: 2 });
  assert.deepEqual(ROUTING_MODES, ['balanced', 'cheapest', 'quality']);
  assert.deepEqual(normalizeRouting({ mode: 'cheap', minSuccess: 0.8 }), { enabled: true, mode: 'cheapest', minP: 0.8, version: 2 });
  assert.equal(normalizeRouting({ mode: 'best' }).mode, 'quality');
    assert.equal(normalizeRouting({ minP: 9 }).minP, 0.9);
  assert.equal(normalizeRouting({ minP: 0 }).minP, 0.3);
  assert.equal(normalizeRouting({ enabled: false }).enabled, false);
  // One bad field never resets the others.
  const kept = normalizeRouting({ enabled: false, mode: 'weird', minP: 'x' });
  assert.deepEqual(kept, { enabled: false, mode: 'balanced', minP: 0.5, version: 2 });
  // A state saved before the port reads the same on load.
  const legacy = normalizeState({ ...defaultState(1), routing: { enabled: true, mode: 'best', minSuccess: 0.7 } });
  assert.deepEqual(legacy.routing, { enabled: true, mode: 'quality', minP: 0.7, version: 2 });
  assert.deepEqual(routingSettings({ routing: { enabled: false } }), { enabled: false, mode: 'balanced', minP: 0.5, version: 2 });
  assert.deepEqual(routingSettings({}), ROUTING_DEFAULTS, 'a state without the section keeps the default: on');
});

test('nothing is routed while routing is off', () => {
  // model_routing.rs::route_jobs: "None while routing is off", and the Settings preview answers OFF.
  const state = { ...withCatalog(), routing: { ...ROUTING_DEFAULTS, enabled: false } };
  for (const mode of [undefined, 'cheapest', 'balanced', 'quality']) {
    const route = routeTask({ state, text: 'refactor the checkout module', detection: ALL, mode });
    assert.equal(route.ok, false, `mode ${mode}`);
    assert.equal(route.off, true);
    assert.equal(route.error, ROUTING_OFF);
  }
  // On again: the same task is routed.
  const on = routeTask({ state: { ...state, routing: ROUTING_DEFAULTS }, text: 'refactor the checkout module', detection: ALL });
  assert.equal(on.ok, true);
  assert.equal(on.off, undefined);
  // A task the preview cannot read is refused with the reference's message (`model_routing_route`),
  // and only once routing is on: the switch is read first, as the reference reads it.
  const live = { ...state, routing: ROUTING_DEFAULTS };
  for (const text of ['   ', 'a\0b', 'x'.repeat(64 * 1024 + 1)]) {
    assert.equal(routeTask({ state: live, text, detection: ALL }).error, 'Describe the task in 1-64 KB.');
  }
});

test('the installed catalog names pool entries as the reference does, round-robin, with a short roster', () => {
  // team-catalog.ts `buildTeamCatalog` / `installedCatalog`.
  const state = withCatalog();
  const catalog = installedCatalog({ state, detection: ALL });
  assert.deepEqual(catalog.map((harness) => harness.id), ['claude', 'codex', 'opencode', 'grok', 'pi', 'deepseek', 'zcode'], 'only harnesses this machine has and the hub can run');
  // A protocol harness is one of them once it is installed (GLM and MiMo run as Claude Code with
  // their own provider row, and Harbor is detect-only, so neither is listed).
  assert.deepEqual(installedCatalog({ state, detection: { ...ALL, kimi: { installed: true }, harbor: { installed: true }, glm: { installed: true } } }).map((harness) => harness.id).slice(0, 4), ['claude', 'codex', 'kimi', 'opencode']);
  assert.equal(catalog[0].name, 'Claude Code');
  assert.equal(harnessName('pi'), 'Pi');
  assert.equal(harnessName('zcode'), 'ZCode');
  // A harness whose models were not discovered keeps the built-in list.
  assert.deepEqual(installedCatalog({ state, detection: ALL }).find((harness) => harness.id === 'grok').models, [{ id: 'default', name: 'Default' }]);

  const team = buildTeamCatalog(catalog.slice(0, 3));
  assert.deepEqual(team.catalog.slice(0, 3).map((entry) => [entry.provider, entry.model]), [
    ['claude', 'default'], ['codex', 'default'], ['opencode', 'opencode/deepseek-v4.1-flash'],
  ]);
  assert.equal(team.catalog[0].name, 'Default · Claude Opus 5 · Claude Code');
  assert.equal(team.catalog[0].id, 'claude-default');
  assert.ok(team.roster.length <= 24);
  // A long name is cut by bytes, as the native validation counts them (`clipBytes`).
  assert.equal(Buffer.byteLength(clipBytes('模'.repeat(100), 80)), 78);
  assert.equal(clipBytes('abc', 80), 'abc');
});

test('the pool is the installed catalog, minus switched-off models and a default that its own concrete model covers', () => {
  // routing.rs::pool (`:44-47`) and model_routing.rs::pool_from (`:718-733`).
  const state = withCatalog();
  const pool = routingPool({ state, detection: ALL });
  assert.ok(pool.length > 5);
  // `pool_from`: a `default` goes only when the same harness lists a concrete model with the same
  // card. Here "Default · Claude Opus 5 · Claude Code" is the Opus 5 card while `opus` is Opus 5.5,
  // so both stay; a default that names no card stays too.
  assert.ok(pool.some((entry) => entry.provider === 'claude' && entry.model === 'default'));
  assert.ok(pool.some((entry) => entry.provider === 'claude' && entry.model === 'opus'));
  assert.ok(pool.some((entry) => entry.provider === 'grok' && entry.model === 'default'));
  const shared = { ...state, modelCatalog: { ...state.modelCatalog, agents: { ...state.modelCatalog.agents, pi: { ok: true, models: [{ id: 'default', name: 'Default · GLM-5.3 Flash' }, { id: 'cc-switch-open-code-go/glm-5.3-flash', name: 'GLM-5.3 Flash' }] } } } };
  assert.deepEqual(routingPool({ state: shared, detection: ALL }).filter((entry) => entry.provider === 'pi'), [
    { provider: 'pi', model: 'cc-switch-open-code-go/glm-5.3-flash', name: 'GLM-5.3 Flash · Pi' },
  ], 'the same card: the default is dropped so the pick names a real model');
  // Nothing installed: the applied setup's roster is the pool.
  const roster = defaultState(1);
  roster.profiles[0].workers = [{ id: 'w1', name: 'Worker 1', provider: 'claude', providerId: 'claude', model: 'opus', effort: null, enabled: true }];
  const fallback = routingPool({ state: roster, detection: {} });
  assert.deepEqual(fallback, [{ provider: 'claude', model: 'opus', name: 'Worker 1 · Claude Code' }]);

  // `model_routing_set_exclusions` (`model_routing.rs:325-333`): what the user switched off is never picked.
  const exclusions = { providers: ['grok'], models: [{ provider: 'claude', model: 'haiku' }] };
  const kept = routingPool({ state: { ...state, routingExclusions: exclusions }, detection: ALL });
  assert.equal(kept.some((entry) => entry.provider === 'grok'), false);
  assert.equal(kept.some((entry) => entry.provider === 'claude' && entry.model === 'haiku'), false);
  assert.deepEqual(
    routingExclusionsOf({ routingExclusions: { providers: ['grok', 'nope'], models: [{ provider: 'claude', model: '' }, { provider: 'claude', model: 'haiku' }] } }),
    { providers: ['grok'], models: [{ provider: 'claude', model: 'haiku' }] },
    'entries this version no longer accepts are dropped one by one (`read_exclusions`)',
  );
  assert.deepEqual(routingExclusionsOf({ routingExclusions: { providers: ['grok'], models: [{ provider: 'claude' }] } }), { providers: [], models: [] }, 'a document that cannot be read is the empty list');
});

test('a named agent team routes only within its roster', () => {
  // routing.rs::pool: `roster_only` takes the team's own models.
  const state = withCatalog();
  state.teamEnabled = true;
  state.profiles[0] = {
    ...state.profiles[0],
    rosterOnly: true,
    name: 'Reviewers',
    architect: { mode: 'cli', agent: 'claude', providerId: 'claude', model: 'sonnet', effort: null },
    workers: [
      { id: 'w1', name: 'Cheap', provider: 'claude', providerId: 'claude', model: 'haiku', effort: null, enabled: true },
      { id: 'w2', name: 'Flash', provider: 'pi', providerId: 'pi', model: 'cc-switch-open-code-go/glm-5.3-flash', effort: null, enabled: true },
    ],
  };
  const pool = routingPool({ state, detection: ALL });
  assert.deepEqual(pool.map((entry) => [entry.provider, entry.model]), [['claude', 'haiku'], ['pi', 'cc-switch-open-code-go/glm-5.3-flash']]);
  assert.equal(pool[0].name, 'Claude Haiku 5.5 · Claude Code', 'named as the catalog names the model');
  for (const mode of ROUTING_MODES) {
    const route = routeTask({ state, text: 'refactor the authentication architecture and add security tests', detection: ALL, mode });
    assert.equal(route.ok, true);
    assert.ok(pool.some((entry) => entry.provider === route.pick.agent && entry.model === route.pick.model), `${mode}: the pick is one of the team's models`);
  }
  // The team off: the installed catalog again.
  state.teamEnabled = false;
  assert.ok(routingPool({ state, detection: ALL }).length > 2);
});

test('named-team routing excludes unknown installations and uses the known available peer', () => {
  const state = withCatalog();
  state.teamEnabled = true;
  state.profiles[0] = {
    ...state.profiles[0],
    rosterOnly: true,
    name: 'Reviewers',
    workers: [
      { id: 'claude', name: 'Claude', provider: 'claude', providerId: null, model: 'opus', enabled: true },
      { id: 'minimax', name: 'MiniMax', provider: 'minimax', providerId: null, model: 'minimax/minimax-m3.1-flash', enabled: true },
    ],
  };
  const task = 'fix a typo';
  const unknown = routeTask({ state, text: task, detection: {} });
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /installation status is unknown/i);

  const available = routeTask({
    state,
    text: task,
    detection: { claude: { installed: false }, minimax: { installed: true, path: '/bin/minimax' } },
  });
  assert.equal(available.ok, true, available.error);
  assert.equal(available.pick.agent, 'minimax');
  assert.deepEqual(routingPool({
    state,
    detection: { claude: { installed: false }, minimax: { installed: true, path: '/bin/minimax' } },
  }).map((entry) => entry.provider), ['minimax']);
});

test('named-team route diagnostics separate unavailable, provider, unknown, unsupported and no-candidate causes', () => {
  const teamState = (workers, patch = {}) => {
    const state = { ...withCatalog(), ...patch, teamEnabled: true };
    state.profiles[0] = { ...state.profiles[0], rosterOnly: true, name: 'Reviewers', workers };
    return state;
  };
  const task = 'fix a typo';
  const row = (provider, extra = {}) => ({ id: provider, name: provider, provider, model: 'default', enabled: true, ...extra });

  const absentMiniMax = routeTask({
    state: teamState([row('minimax')]),
    text: task,
    detection: { minimax: { installed: false, path: 'C:\\must-not-be-returned\\mcode.cmd' } },
  });
  assert.equal(absentMiniMax.ok, false);
  assert.equal(absentMiniMax.diagnostic.code, 'TEAM_CLI_UNAVAILABLE');
  assert.match(absentMiniMax.error, /every listed CLI is known to be unavailable/);
  assert.equal(absentMiniMax.diagnostic.evidence.unavailableCliRows, 1);
  assert.doesNotMatch(JSON.stringify(absentMiniMax.diagnostic), /must-not-be-returned|mcode\.cmd/);

  const presentMiniMax = routeTask({
    state: teamState([row('minimax', { model: 'minimax/minimax-m3.1-flash' })]),
    text: task,
    detection: { minimax: { installed: true, path: '/synthetic/mcode' } },
  });
  assert.equal(presentMiniMax.ok, true, presentMiniMax.error);
  assert.equal(presentMiniMax.pick.agent, 'minimax', 'the catalog ID itself resolves the installed CLI');

  const missingProvider = routeTask({
    state: teamState([row('claude', { providerId: 'missing-team-row', model: 'opus' })]),
    text: task,
    detection: { claude: { installed: true } },
  });
  assert.equal(missingProvider.ok, false);
  assert.equal(missingProvider.diagnostic.code, 'TEAM_PROVIDER_UNAVAILABLE');
  assert.equal(missingProvider.diagnostic.evidence.missingProviderRows, 1);

  const providerState = teamState([row('claude', { providerId: 'claude', model: 'opus' })]);
  providerState.providers = providerState.providers.map((provider) => provider.id === 'claude' ? { ...provider, enabled: false } : provider);
  const disabledProvider = routeTask({ state: providerState, text: task, detection: { claude: { installed: true } } });
  assert.equal(disabledProvider.ok, false);
  assert.equal(disabledProvider.diagnostic.code, 'TEAM_PROVIDER_UNAVAILABLE');
  assert.equal(disabledProvider.diagnostic.evidence.disabledProviderRows, 1);

  assert.throws(() => routeTask({
    state: teamState([row('claude', { enabled: false })]),
    text: task,
    detection: { claude: { installed: true } },
  }), (error) => {
    assert.match(error.message, /no enabled roster models/);
    assert.equal(error.routeDiagnostic.code, 'TEAM_ROUTE_NO_CANDIDATE');
    assert.equal(error.routeDiagnostic.evidence.disabledRosterRows, 1);
    return true;
  });

  const misspelled = routeTask({ state: teamState([row('minmax')]), text: task, detection: {} });
  assert.equal(misspelled.ok, false);
  assert.equal(misspelled.diagnostic.code, 'TEAM_UNKNOWN_CLI');
  assert.equal(misspelled.diagnostic.evidence.unknownCliRows, 1);

  const detectOnly = routeTask({ state: teamState([row('harbor')]), text: task, detection: { harbor: { installed: true } } });
  assert.equal(detectOnly.ok, false);
  assert.equal(detectOnly.diagnostic.code, 'TEAM_CLI_NOT_RUNNABLE');
  assert.equal(detectOnly.diagnostic.evidence.nonRunnableCliRows, 1);

  const excludedState = teamState([row('claude', { model: 'opus' })], {
    routingExclusions: { providers: ['claude'], models: [] },
  });
  const excluded = routeTask({ state: excludedState, text: task, detection: { claude: { installed: true } } });
  assert.equal(excluded.ok, false);
  assert.equal(excluded.diagnostic.code, 'TEAM_ROUTE_NO_CANDIDATE');
  assert.equal(excluded.diagnostic.evidence.excludedRows, 1);

  const mixedState = teamState([
    row('minmax'),
    row('harbor'),
    row('claude', { providerId: 'missing-team-row', model: 'opus' }),
    row('minimax', { model: 'minimax/minimax-m3.1-flash' }),
    row('grok'),
  ], { routingExclusions: { providers: ['grok'], models: [] } });
  const mixed = routeTask({ state: mixedState, text: task, detection: {
    claude: { installed: true }, minimax: { installed: false }, grok: { installed: true },
  } });
  assert.equal(mixed.ok, false);
  assert.equal(mixed.diagnostic.code, 'TEAM_ROUTE_NO_CANDIDATE', 'mixed causes keep a neutral primary code');
  assert.deepEqual({
    unknown: mixed.diagnostic.evidence.unknownCliRows,
    nonRunnable: mixed.diagnostic.evidence.nonRunnableCliRows,
    missingProvider: mixed.diagnostic.evidence.missingProviderRows,
    unavailable: mixed.diagnostic.evidence.unavailableCliRows,
    excluded: mixed.diagnostic.evidence.excludedRows,
  }, { unknown: 1, nonRunnable: 1, missingProvider: 1, unavailable: 1, excluded: 1 });
});

test('route installation normalizes Claude aliases and saved executable overrides', () => {
  const detection = routeDetectionOf({
    claude: { installed: false, path: null },
    glm: { installed: false, error: 'configured via Claude' },
    mimo: { installed: false, error: 'configured via Claude' },
  }, (id) => id === 'claude' ? 'C:\\custom\\claude.cmd' : null);
  assert.equal(detection.claude.installed, true);
  assert.equal(detection.claude.path, 'C:\\custom\\claude.cmd');
  assert.equal(detection.glm.installed, true);
  assert.equal(detection.mimo.installed, true);
  assert.equal(detection.glm.configuredExecutable, true);
});

test('concurrent route snapshots share one probe and consume the returned map', async () => {
  let snapshots = 0;
  const detector = {
    async snapshot() {
      snapshots += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { codex: { installed: true, path: '/bin/codex' } };
    },
    get() { return undefined; },
  };
  const [first, second] = await Promise.all([
    routeDetectionSnapshot(detector),
    routeDetectionSnapshot(detector),
  ]);
  assert.equal(snapshots, 1);
  assert.equal(first.codex.installed, true);
  assert.equal(second.codex.installed, true);
});

test('a task is routed by the keyword heuristic, with the pick, the why, the ladder and what is unrated', () => {
  // `panda_router.rs::Route` (`:114-137`); `architect/routing.rs::job` (`:160-164`): every run is a tool-using agent.
  const state = withCatalog();
  const task = 'refactor the authentication architecture and add security tests';
  const balanced = routeTask({ state, text: task, detection: ALL });
  assert.equal(balanced.ok, true);
  assert.equal(balanced.mode, 'balanced');
  assert.equal(balanced.decidedBy, 'policy:max_utility');
  assert.equal(balanced.profiler, 'heuristic', 'this build has no ONNX profiler');
  assert.equal(balanced.category, 'refactor');
  assert.equal(balanced.difficulty, 6);
  assert.equal(balanced.reason, balanced.decidedBy, 'the name the hub reported before');
  assert.equal(of(balanced), 'claude/opus');
  assert.equal(balanced.pick.agentName, 'Claude Code');
  assert.equal(balanced.pick.label, 'Claude Opus 5 · Claude Code');
  assert.equal(balanced.pick.pSuccessLower < balanced.pick.pSuccess, true);
  assert.ok(balanced.ladder.length >= 1);
  assert.ok(balanced.alternatives.every((model) => model.cardId !== balanced.pick.cardId));
  // Models with no card are listed, never picked.
  assert.deepEqual(balanced.unrated.map((model) => `${model.provider}/${model.model}`).sort(), ['codex/default', 'deepseek/default', 'grok/default', 'zcode/default']);
  assert.deepEqual(balanced.ranking.map(named).slice(0, 3), ['claude/opus', 'opencode/opencode/deepseek-v4.1-flash', 'claude/sonnet']);

  // The hub's old mode names read as the reference's, and each mode decides its own way.
  assert.equal(routeTask({ state, text: task, detection: ALL, mode: 'cheap' }).mode, 'cheapest');
  assert.equal(routeTask({ state, text: task, detection: ALL, mode: 'best' }).mode, 'quality');
  assert.equal(routeTask({ state, text: 'fix a typo in the README comment', detection: ALL, mode: 'cheapest' }).decidedBy, 'policy:cheapest_above_threshold:relaxed');
  assert.equal(routeTask({ state, text: 'migrate the database schema and refactor concurrency', detection: ALL, mode: 'quality' }).decidedBy, 'policy:max_quality');
  // A files count and a longer text than the profiler reads are taken, never refused.
  assert.equal(routeTask({ state, text: task, files: ['a', 'b'], detection: ALL }).ok, true);
  assert.equal(routeTask({ state, text: `${task} ${'x'.repeat(9000)}`, detection: ALL }).ok, true);
});

test('models that already failed a task are stepped past, oldest first', () => {
  // `Router::route`: `failed` models are excluded and raise the estimated difficulty (`routing.rs::failed_chain`).
  const state = withCatalog();
  const task = 'refactor the authentication architecture and add security tests';
  const first = routeTask({ state, text: task, detection: ALL });
  const again = routeTask({ state, text: task, detection: ALL, failed: [{ provider: first.pick.agent, model: first.pick.model }] });
  assert.ok(again.decidedBy.startsWith('escalation'), again.decidedBy);
  assert.notEqual(of(again), of(first));
  assert.deepEqual(again.failed.map((model) => `${model.provider}/${model.model}`), [of(first)]);
  // `route_request` (`routing.rs:341-343`).
  const refused = routeTask({ state, text: task, detection: ALL, failed: [{ provider: 'nope', model: 'x' }] });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'Unknown harness "nope".');
});

test('with nothing rated the pick is null and the lead chooses', () => {
  // `panda_router/matcher.rs:246` "none:all_filtered"; the Settings page says "No rated model fits. The lead will choose."
  const route = routeTask({ state: defaultState(1), text: 'refactor the authentication architecture and add security tests', detection: ALL });
  assert.equal(route.ok, true);
  assert.equal(route.pick, null);
  assert.equal(route.decidedBy, 'none:all_filtered');
  assert.equal(route.ladder.length, 0);
  assert.equal(route.unrated.length, 7, 'every installed harness has one entry, and each is unrated: the built-in list names no card');
});

test('the Settings status says the keyword heuristic stands in', () => {
  // `Runtime::status` (`model_routing.rs:436-454`) on a platform without the ONNX profiler.
  const status = routingStatus({ routing: { enabled: false, mode: 'quality', minP: 0.7 } });
  assert.deepEqual(status, {
    enabled: false, mode: 'quality', minP: 0.7, profiler: 'unavailable',
    error: 'This build of DSH Agent Hub has no ONNX profiler; routing uses the keyword heuristic.',
  });
});

test('ranks are kept per card, moved from a model\'s own key, and a default that names no card has nothing to rank', () => {
  // `model_routing_tier_models` / `tier_models` / `canonical_tiers` (`model_routing.rs:239-291`).
  const state = withCatalog();
  const pool = routingPool({ state, detection: ALL });
  const models = tierModelsOf(pool);
  assert.equal(new Set(models.map((model) => model.key)).size, models.length, 'one per tier key');
  assert.equal(models.find((model) => model.key === 'claude-opus-5.5').providers[0], 'claude');
  assert.equal(models.find((model) => model.key === 'claude-opus-5.5').name, 'Claude Opus 5', 'named without its harness');
  assert.equal(models.some((model) => model.providers.includes('grok')), false, '"Default · Grok Build" names no card: nothing stable to rank');
  // A rank saved under `pi/<model>` while the model had no card moves onto its card's key.
  const legacy = 'pi/cc-switch-open-code-go/glm-5.3-flash';
  const moved = modelRoutingTierModels(pool, { tiers: { [legacy]: 'S' } });
  assert.equal(moved.ok, true);
  assert.equal(Object.keys(moved.tiers).length, 1);
  assert.equal(moved.tiers[models.find((model) => model.providers.includes('pi')).key], 'S');
  assert.equal(moved.json.includes('"S"'), true, 'and the text to store');
  // Nothing to move: nothing to store.
  assert.equal(modelRoutingTierModels(pool, { tiers: { 'claude-opus-5.5': 'A' } }).json, null);
  assert.deepEqual(routingTiersOf({ routingTiers: { 'claude-opus-5.5': 'A', 'any/key': 'B', other: 'Z', '': 'S' } }), { 'claude-opus-5.5': 'A', 'any/key': 'B' }, 'a bad tier or key is dropped on its own; any other key ranks a model the router has no card for');
});

test('the store keeps the settings, the switched-off models and the ranks, and refuses what the reference refuses', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-routing-'));
  const store = createStore({ file: path.join(dir, 'state.json'), now: () => 1 });
  // `model_routing_configure`
  const saved = store.saveRouting({ mode: 'cheapest', minP: 0.65 });
  assert.deepEqual(saved, { enabled: true, mode: 'cheapest', minP: 0.65, version: 2 });
  // `model_routing_set_exclusions`: "Unknown harness" is refused; duplicates are dropped.
  assert.throws(() => store.saveRoutingExclusions({ providers: ['nope'], models: [] }), /Unknown harness "nope"\./);
  assert.throws(() => store.saveRoutingExclusions({ providers: [], models: [{ provider: 'claude' }] }), /missing field `model`/);
  const exclusions = store.saveRoutingExclusions({ providers: ['grok', 'grok'], models: [{ provider: 'claude', model: 'haiku' }, { provider: 'claude', model: 'haiku' }] });
  assert.deepEqual(exclusions, { providers: ['grok'], models: [{ provider: 'claude', model: 'haiku' }] });
  assert.deepEqual(store.getRoutingExclusions(), exclusions);
  // `model_routing_set_tiers`: at most the five tiers, at most 1000 models.
  assert.throws(() => store.saveRoutingTiers({ 'claude-opus-5.5': 'X' }), /unknown variant/);
  assert.deepEqual(store.saveRoutingTiers({ 'claude-opus-5.5': 'S', 'openrouter-gpt-5.4': 'B' }), { 'claude-opus-5.5': 'S', 'openrouter-gpt-5.4': 'B' });
  assert.deepEqual(store.getRoutingTiers(), { 'claude-opus-5.5': 'S', 'openrouter-gpt-5.4': 'B' });
  // A state read back keeps all three, and one saved before they existed starts empty.
  const reopened = createStore({ file: path.join(dir, 'state.json'), now: () => 2 });
  assert.equal(reopened.get().routing.mode, 'cheapest');
  assert.deepEqual(reopened.get().routingExclusions, exclusions);
  assert.equal(reopened.get().routingTiers['claude-opus-5.5'], 'S');
  const fresh = createStore({ file: path.join(dir, 'fresh.json') });
  assert.deepEqual(fresh.get().routingExclusions, { providers: [], models: [] });
  assert.deepEqual(fresh.get().routingTiers, {});
});

test('the lead rules carry the routing note where the reference puts it', () => {
  // `routing.rs::prompt_note` (`:65-76`) and `architect.rs:712-722` `rules`.
  const state = withCatalog();
  assert.equal(routingNote({ state: { ...state, routing: { ...ROUTING_DEFAULTS, enabled: false } }, detection: ALL }), '', 'routing off: nothing');
  assert.equal(routingNote({ state: defaultState(1), detection: ALL }), '', 'nothing rated: nothing');
  const note = routingNote({ state, detection: ALL });
  assert.match(note, /^ Router first: use model "auto" or omit agent, model and provider_id so Panda Router picks from 7 rated models, starting on the cheapest model likely to pass; agent_hub_route_models previews picks\. Pick a model yourself only when the user names models or harnesses\. /);
  assert.ok(note.endsWith(' At most 2 retries, then report the failure to the user. Only when routing has nothing left, use your own model.'));
  assert.ok(routingNote({ state: { ...state, routing: { ...ROUTING_DEFAULTS, mode: 'quality' } }, detection: ALL }).includes('starting on the strongest fit'), 'Best opens on the strongest fit');

  // Placement: after "parallel workers." for a configured team, after "never any other." for a named one.
  const workers = [{ name: 'W', provider: 'claude', model: 'opus' }];
  const configured = leadBriefing({ maxParallel: 0, workers, closing: 'END.', routingNote: note });
  assert.ok(configured.includes(`does not limit parallel workers.${note} Available profiles:`));
  const named = leadBriefing({ maxParallel: 0, workers, teamName: 'Reviewers', rosterOnly: true, closing: 'END.', routingNote: note });
  assert.ok(named.includes(`never any other.${note} To pick one, name the agent and model of an enabled entry.`));
  assert.equal(named.includes('or omit them'), false);
  assert.ok(leadBriefing({ maxParallel: 0, workers, teamName: 'Reviewers', rosterOnly: true, closing: 'END.', lead: { agent: 'claude', model: 'opus' } }).includes('name the agent and model of an enabled entry'));
});
test('a model paused after a failure is not routed until it is allowed again', () => {
  // `model_routing.rs::available` (`:316-318`) with model_health.rs `healthy`: the pool without the paused models.
  const state = withCatalog();
  const task = 'refactor the authentication architecture and add security tests';
  const first = routeTask({ state, text: task, detection: ALL });
  const now = Date.now();
  const paused = { ...state, modelHealth: recordFailure(defaultRegistry(), first.pick.agent, first.pick.model, 'failed', now).registry };
  const next = routeTask({ state: paused, text: task, detection: ALL });
  assert.notEqual(of(next), of(first));
  assert.equal(next.ranking.some((model) => model.agent === first.pick.agent && model.model === first.pick.model), false, 'the paused model is not ranked');
  assert.equal(unhealthyModels(paused, now).length, 1);
  assert.equal(ratedPool({ state: paused, detection: ALL }) + 1, ratedPool({ state, detection: ALL }), 'one rated model fewer');
  // Two paused models of one harness pause the harness: nothing of it is routed.
  const other = next.pick;
  const outage = { ...paused, modelHealth: recordFailure(paused.modelHealth, first.pick.agent, other.model, 'failed', now).registry };
  const during = routeTask({ state: outage, text: task, detection: ALL });
  assert.equal(during.ranking.some((model) => model.agent === first.pick.agent), false);
  assert.ok(unhealthyModels(outage, now).every((entry) => entry.providerDown));
  // Allowed again: routed as before.
  const allowed = { ...paused, modelHealth: modelHealthClear(paused.modelHealth, first.pick.agent, first.pick.model, now).registry };
  assert.equal(of(routeTask({ state: allowed, text: task, detection: ALL })), of(first));
});
