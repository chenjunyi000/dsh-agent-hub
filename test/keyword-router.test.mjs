/**
 * Tests for src/keyword-router.js, the port of PandaCode's keyword-heuristic router.
 *
 * Three kinds, each naming where its expectations come from:
 *  1. the cases of panda_router/tests.rs (pandacode 0.3.100), transcribed test by test;
 *  2. parity.json's heuristic half (tests.rs `heuristic_profiles_match_python` and
 *     `heuristic_routes_match_python`): 31 tasks, transcribed at the bottom of this file;
 *  3. the port's own: one test per exported function, and the Chinese keyword extension.
 * The ONNX half of tests.rs cannot run here and is marked skipped with the reason.
 * No I/O, no process, no network: the fixture and the digests of the embedded tables
 * are in this file.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  CATEGORIES, CHINESE_KEYWORDS, DEFAULT_CARD, DEFAULT_PREFERENCES, ENGLISH_KEYWORDS, FLAG_AMBIGUOUS_SPEC,
  FLAG_NEEDS_TOOLS, FLAG_NEEDS_VISION, GH_W, GH_X, LADDER_LAMBDA, MODES, N_CHECKLIST, N_DIFFICULTY,
  SKILL_AXES, TIERS, TIER_WEIGHT,
  buildCatalog, blend, validateCard, cardById, cardTable, catalog, catalogMedians, cascade, choose, compileCard, createDemand,
  createHeuristicRouter, createSuccessHead, decide, discreteGaussian, erfc, expectedCost, formatInput,
  freeGuard, harnessTable, heuristicProfile, keywordRules, ladder, logit, meanLevel, nextStepCost, npSum,
  nWords, pAtLevel, provenancePenalty, pyRound, pySpace, quantileLevel, ratio, resolveCard, shrunkCardP,
  sigmoid, successHead, synthetic, taskContext, expectedSkill, tierAbility, tierKey, topCategory, v4P,
} from '../src/keyword-router.js';

/** `Router::heuristic()` with the reference's English keyword lists alone: what every parity check runs. */
const reference = createHeuristicRouter({ chineseKeywords: false });
/** The same router as the plugin uses it: English lists plus the Chinese table. */
const extended = createHeuristicRouter();

/* ------------------------------------------------------ tests.rs helpers, transcribed */

/** `tests.rs` `card_model`: a pool entry that names a card by its id (provider "test" has no harness entry). */
function cardModel(id) {
  return { provider: 'test', model: id, name: id };
}

/** `tests.rs` `close`. */
function close(label, got, want, tol) {
  assert.ok(Math.abs(got - want) <= tol, `${label}: got ${got}, want ${want} (tol ${tol})`);
}

/** `tests.rs` `check_profile`: category, difficulty, flags, checklist, every skill level and out_p50. */
function checkProfile(label, got, want, tol) {
  const pairs = [['category', got.category, want.category], ['difficulty', got.difficulty, want.difficulty], ['flags', got.flags, want.flags], ['checklist', got.checklist, want.checklist]];
  for (const [name, g, w] of pairs) {
    assert.equal(g.length, w.length, `${label} ${name} length`);
    g.forEach((value, i) => close(`${label} ${name}[${i}]`, value, w[i], tol));
  }
  want.skills.forEach((axis, k) => {
    axis.forEach((w, i) => close(`${label} skills[${k}][${i}]`, got.skills[k][i], w, tol));
  });
  close(`${label} out_p50`, got.outP50, want.outP50, tol);
}

/**
 * `tests.rs` `check_route`: pick, decided_by, difficulty, category, ranking, ladder, and the
 * numbers at upstream's rounding (p to 4 places, costs to 6, latency to 1) plus `p_tol`.
 * A fixture row is `[id, p, p_lo, cost, exp_cost, latency]` (`FixtureRow`).
 */
function checkRoute(label, got, want, pTol = 0) {
  assert.equal(got.pick ? got.pick.cardId : null, want.pick, `${label} pick`);
  assert.equal(got.decidedBy, want.decidedBy, `${label} decided_by`);
  assert.equal(got.difficulty, want.difficulty, `${label} difficulty`);
  assert.equal(got.category, want.category, `${label} category`);
  assert.deepEqual(got.ranking.map((row) => row.cardId), want.ranking.map((row) => row[0]), `${label} ranking`);
  assert.deepEqual(got.ladder.map((row) => row.cardId), want.ladder, `${label} ladder`);
  got.distribution.forEach((value, i) => close(`${label} distribution[${i}]`, value, want.distribution[i], 5e-7 + pTol));
  got.ranking.forEach((row, i) => {
    const [id, p, pLo, cost, expCost, latency] = want.ranking[i];
    close(`${label} ${id} p`, row.pSuccess, p, 5e-5 + pTol);
    close(`${label} ${id} p_lo`, row.pSuccessLower, pLo, 5e-5 + pTol);
    close(`${label} ${id} cost`, row.estCostUsd, cost, 5e-7 + 1e-3 * cost);
    close(`${label} ${id} expected cost`, row.expectedCostUsd, expCost, 5e-7 + 1e-3 * expCost);
    close(`${label} ${id} latency`, row.estLatencyMs, latency, 0.05 + 1e-3 * latency);
  });
}

/** A route without its timing (`latency_ms` is the one field that measures the clock). */
function stable(route) {
  const rows = (list) => list.map((row) => ({ ...row }));
  return {
    pick: route.pick,
    decidedBy: route.decidedBy,
    ranking: rows(route.ranking),
    ladder: rows(route.ladder),
    failed: route.failed.map((row) => ({ ...row })),
    distribution: route.distribution,
    unrated: route.unrated.map((row) => ({ ...row })),
    difficulty: route.difficulty,
    category: route.category,
    profiler: route.profiler,
  };
}

/* ------------------------------------------------------ tests.rs: catalog and resolution */

test('tests.rs catalog_loads_every_card', () => {
  assert.equal(catalog().cards.length, 156);
  assert.notEqual(cardById(DEFAULT_CARD), null);
});

test('tests.rs resolves_pandacode_models', () => {
  const cases = [
    [['claude', 'opus', 'Opus'], 'claude-opus-5.5'],
    [['claude', 'sonnet', 'Sonnet'], 'claude-sonnet-5.5'],
    [['claude', 'haiku', 'Haiku'], 'claude-haiku-5.5'],
    [['claude', 'fable', 'Fable'], 'claude-fable-5.1'],
    [['claude', 'claude-haiku-4-5-20251001', 'Haiku 4.5'], 'claude-haiku-4.5'],
    [['claude', 'default', 'Default · Claude Opus 5.5 · Claude Code'], 'claude-opus-5.5'],
    [['claude', 'default', 'Default'], null],
    [['codex', 'gpt-6-luna', 'GPT-6 Luna'], 'codex-gpt-6-luna'],
    [['codex', 'gpt-5.6-terra', 'GPT-5.6 Terra'], 'codex-gpt-5.6-terra'],
    [['codex', 'gpt-5.6-luna', 'GPT-5.6 Luna'], 'codex-gpt-5.6-luna'],
    [['codex', 'default', 'Default · GPT-6 Luna · Codex'], 'codex-gpt-6-luna'],
    [['kimi', 'kimi-code/k3', 'K3'], 'kimi-k3'],
    [['kimi', 'kimi-code/k3-256k', 'K3 256k'], 'kimi-k3'],
    [['kimi', 'kimi-code/kimi-for-coding', 'K2.7 Coding'], 'kimi-k2.7-code'],
    [['kimi', 'moonshot-ai/kimi-k3.1-pro', 'Kimi K3.1 Pro'], 'openrouter-kimi-k3.1-pro'],
    [['glm', 'glm-5.1', 'GLM-5.1'], 'glm-5.1'],
    [['glm', 'glm-5-turbo', 'GLM-5-Turbo'], 'glm-5-turbo'],
    [['glm', 'glm-4.7', 'GLM-4.7'], 'glm-4.7'],
    [['glm', 'glm-4.5-air', 'GLM-4.5-Air'], 'glm-4.5-air'],
    [['grok', 'grok-4.6', 'Grok 4.6'], 'grok-4.6'],
    [['grok', 'grok-4.5', 'Grok 4.5'], 'grok-4.5'],
    [['grok', 'default', 'Default'], null],
    [['muse', 'muse-wonder-1.0', 'Muse Wonder'], 'muse-wonder-1.0'],
    [['muse', 'muse-spark-1.3', 'Muse Spark 1.3'], 'openrouter-muse-spark-1.3'],
    [['kimi', 'moonshot-ai/kimi-k3.1-pro-highspeed', 'K3.1 Pro HS'], 'kimi-k3.1-pro-highspeed'],
    [['opencode', 'openrouter/deepseek/deepseek-v4-flash', 'DeepSeek V4 Flash'], 'openrouter-deepseek-v4-flash'],
    [['opencode', 'openrouter/qwen/qwen3.8-27b', 'Qwen 3.8 27B'], 'openrouter-qwen3.8-27b'],
    [['opencode', 'ollama/qwen3.8:27b', 'qwen3.8:27b'], 'ollama-qwen3.8-27b'],
    [['pi', 'gpt-oss:20b', 'gpt-oss'], 'ollama-gpt-oss-20b'],
    [['opencode', 'qwen3.8-27b', 'ambiguous'], null],
    [['opencode', 'claude/sonnet-5-5', 'loose'], 'claude-sonnet-5.5'],
    [['opencode', 'unknown/model-x', 'nope'], null],
  ];
  for (const [[provider, model, name], want] of cases) {
    assert.equal(resolveCard(provider, model, name), want, `${provider} ${model} ${name}`);
  }
});

test('tests.rs unrated_and_duplicate_pool_entries', () => {
  const pool = [
    { provider: 'claude', model: 'opus', name: 'Opus' },
    { provider: 'claude', model: 'default', name: 'Default · Claude Opus 5.5' },
    { provider: 'opencode', model: 'unknown/model-x', name: 'Mystery' },
  ];
  const route = reference.routeJob('Fix the bug', {}, pool, DEFAULT_PREFERENCES, []);
  assert.deepEqual(route.unrated, [pool[2]]);
  assert.equal(route.ranking.length, 1);
  assert.equal(route.pick.model, 'opus');
  assert.equal(route.profiler, 'heuristic');
  const after = reference.routeJob('Fix the bug', {}, pool, DEFAULT_PREFERENCES, [pool[0]]);
  assert.ok(after.pick === null && after.ranking.length === 0);
});

test('tests.rs load_rejects_wrong_checksum', { skip: 'needs Router::load (the ONNX profiler asset loader with its sha256 check) and a temporary directory holding model.int8.onnx and tokenizer.json. The plugin has no ONNX path: on the reference\'s own x86_64 Windows build onnx_stub.rs refuses every load before reading a file.' }, () => {});

test('tests.rs onnx_matches_python', { skip: 'needs the ONNX profiler (PANDA_ROUTER_ASSETS: model.int8.onnx and tokenizer.json) for parity.json tasks[*].ids (31 token lists) and tasks[*].onnx (31 profiles, 248 routes at p_tol 1e-4). The plugin has no ONNX path; this port is the keyword heuristic the reference falls back to.' }, () => {});

test('tests.rs onnx_routes_are_fast', { skip: 'times Router::load(dir), the ONNX profiler. The plugin has no ONNX path.' }, () => {});

test('tests.rs requires_tools_matches_python', (t) => {
  // Python (83e408c): format_input / HeuristicProfiler on the same task. The ONNX half of the
  // test (profile flags 0.9952313216327713 and bugfix 0.9209576043029076) needs PANDA_ROUTER_ASSETS.
  const c = { repoLanguages: ['rust', 'typescript'], filesInScope: 3, requiresTools: true };
  assert.equal(formatInput('  Fix bug ', c), '[ctx] langs=rust,typescript files_in_scope=3 requires_tools\n[task] Fix bug');
  const text = 'Fix the flaky test in queue.rs and run the suite';
  const profile = reference.profile(text, { repoLanguages: ['rust'], filesInScope: 3, requiresTools: true });
  close('heuristic needs_tools', profile.flags[FLAG_NEEDS_TOOLS], 0.95, 1e-12);
  t.diagnostic('the ONNX half of this test is not reproducible without PANDA_ROUTER_ASSETS');
});

test('tests.rs tool_tasks_skip_models_without_tools', () => {
  const toolless = catalog().cards.filter((c) => !c.tools).map((c) => c.id);
  assert.ok(toolless.length > 0, 'the catalog has cards without tools');
  const pool = [cardModel(toolless[0]), cardModel('claude-sonnet-5.5')];
  const route = reference.routeJob('Write a haiku about autumn', { requiresTools: true }, pool, DEFAULT_PREFERENCES, []);
  assert.equal(route.pick.cardId, 'claude-sonnet-5.5');
});

test('tests.rs fuzzy_alias_needs_matching_version_digits', () => {
  // Misspelled, same digits: resolves (upstream difflib ratio > 0.75).
  assert.equal(resolveCard('opencode', 'claude-sonet-5.5', 'x'), 'claude-sonnet-5.5');
  assert.equal(resolveCard('opencode', 'anthropic/claude-opsu-5-5', 'x'), 'claude-opus-5.5');
  // Version near-misses never fuzz into another version.
  assert.equal(resolveCard('opencode', 'claude-sonnet-5.6', 'x'), null);
  assert.equal(resolveCard('opencode', 'gpt-6.2-luna', 'x'), null);
  // Size and speed tiers are other models, not misspellings.
  assert.equal(resolveCard('opencode', 'gpt-6-luna-mini', 'x'), null);
  assert.equal(resolveCard('opencode', 'claude-sonnet-5.5-flash', 'x'), null);
  // A tier word inside another word is not a tier: "gemni" (gemini) still fuzzes.
  const gemini = catalog().cards.find((c) => c.id.includes('gemini') && c.id.includes('flash'));
  assert.ok(gemini, 'the catalog has a gemini flash card');
  assert.equal(resolveCard('opencode', gemini.id.replace('gemini', 'gemni'), 'x'), gemini.id);
  close('ratio abcd/bcde', ratio('abcd', 'bcde'), 0.75, 1e-12);
  close('ratio claudesonet55', ratio('claudesonet55', 'claudesonnet55'), 26.0 / 27.0, 1e-12);
});

test('tests.rs every_harness_map_entry_names_a_card', () => {
  for (const entry of harnessTable()) {
    assert.notEqual(cardById(entry.card), null, JSON.stringify(entry));
  }
  const known = [
    ['claude', 'sonnet'], ['codex', 'gpt-6-luna'], ['kimi', 'kimi-code/k3'], ['glm', 'glm-5.1'], ['mimo', 'mimo-v2.6-pro'],
    ['grok', 'grok-4.7'], ['muse', 'muse-wonder-1.0'], ['pi', 'claude-sonnet-4-5'], ['omp', 'claude-sonnet-4-5'],
    ['commandcode', 'claude-sonnet-5-5'], ['cline', 'cline-pass/kimi-k3'], ['opencode', 'openrouter/deepseek/deepseek-v4-flash'],
    ['deepseek', '["deepseek-official","deepseek-v4-pro"]'], ['deepseek', '["deepseek-official","deepseek-flash"]'],
    ['antigravity', 'gemini-3.1-pro'], ['github-copilot', 'claude-sonnet-4.6'], ['github-copilot', 'gpt-5.4'],
  ];
  for (const [provider, model] of known) {
    assert.notEqual(resolveCard(provider, model, ''), null, `${provider} ${model}`);
  }
});

/* ------------------------------------------------------ tests.rs: parity with Python */

test('tests.rs heuristic_profiles_match_python: parity.json tasks[*].heuristic', async (t) => {
  // tests.rs checks every number within 2e-6. The port agrees far closer (3.4e-16 over the
  // fixture when it was written), so the rounded fields are held to equality and the rest to 1e-9.
  for (const [n, task] of parityFixture().tasks.entries()) {
    await t.test(`tasks[${n}]`, () => {
      const got = reference.profile(task.text, task.context);
      checkProfile(`task ${n}`, got, task, 2e-6);
      assert.deepEqual(got.flags, task.flags, `task ${n} flags are rounded to 4 places on both sides`);
      assert.deepEqual(got.checklist, task.checklist, `task ${n} checklist is rounded to 4 places on both sides`);
      assert.equal(got.outP50, task.outP50, `task ${n} out_p50 is rounded to 3 places on both sides`);
      const pairs = [[got.category, task.category, 'category'], [got.difficulty, task.difficulty, 'difficulty']];
      for (const [g, w, name] of pairs) g.forEach((value, i) => close(`task ${n} ${name}[${i}]`, value, w[i], 1e-9));
      task.skills.forEach((axis, k) => axis.forEach((w, i) => close(`task ${n} skills[${k}][${i}]`, got.skills[k][i], w, 1e-9)));
    });
  }
});

test('tests.rs heuristic_routes_match_python: parity.json tasks[*].routes.heuristic, p_tol 0', async (t) => {
  const fx = parityFixture();
  const pool = fx.pool.map(cardModel);
  for (const [n, task] of fx.tasks.entries()) {
    const c = task.context;
    const routes = task.routes;
    const modes = [
      ['balanced', MODES.BALANCED, 0.5, routes.balanced],
      ['cheapest', MODES.CHEAPEST, 0.5, routes.cheapest],
      ['cheapest75', MODES.CHEAPEST, 0.75, routes.cheapest75],
      ['quality', MODES.QUALITY, 0.5, routes.quality],
    ];
    for (const [name, mode, minP, want] of modes) {
      await t.test(`tasks[${n}] ${name}`, () => {
        checkRoute(`task ${n} ${name}`, reference.routeJob(task.text, c, pool, { mode, minP }, []), want);
      });
    }
    // The chain both ways: `escalate` step by step, and `route` with every failure at once.
    let prev = null;
    const failed = [];
    for (const [k, want] of routes.escalate.entries()) {
      const m = cardModel(want.failed);
      prev ??= reference.routeJob(task.text, c, pool, DEFAULT_PREFERENCES, []);
      prev = reference.escalate(task.text, c, pool, DEFAULT_PREFERENCES, prev, [m]);
      await t.test(`tasks[${n}] escalate ${k}`, () => {
        checkRoute(`task ${n} escalate ${k}`, prev, want);
      });
      failed.push(m);
      const all = reference.routeJob(task.text, c, pool, DEFAULT_PREFERENCES, failed);
      await t.test(`tasks[${n}] route failed=${k}`, () => {
        checkRoute(`task ${n} route failed=${k}`, all, want);
      });
    }
  }
});

/* ------------------------------------------------------ tests.rs: tiers and escalation */

const MID_TASK = 'Refactor the session store so drafts and published tasks share one query path, update the callers in three modules and keep the tests passing.';

/** `tests.rs` `tiered`. */
const tiered = (pairs) => Object.fromEntries(pairs);

/** `tests.rs` `route_mid`. */
function routeMid(pool, mode, failed, tiers) {
  return reference.routeJob(MID_TASK, { requiresTools: true, filesInScope: 3 }, pool, { mode, minP: 0.5 }, failed, tiers);
}

const WEAK = 'openrouter-qwen3.8-flash';
const STRONG = 'claude-opus-5.5';

/** `tests.rs` `tier_pool`. */
const tierPool = () => [WEAK, 'claude-haiku-5.5', 'claude-sonnet-5.5', STRONG].map(cardModel);

/** `tests.rs` `flipped`. */
const flipped = () => tiered([[WEAK, 'S'], [STRONG, 'D']]);

/** `tests.rs` `find`. */
const find = (rows, id) => rows.find((row) => row.cardId === id);

const ALL_TIERS = ['S', 'A', 'B', 'C', 'D'];

test('tests.rs flipped_tiers_flip_pick_and_ladder', () => {
  const pool = [WEAK, STRONG].map(cardModel);
  for (const mode of [MODES.BALANCED, MODES.CHEAPEST, MODES.QUALITY]) {
    const plain = routeMid(pool, mode, [], {});
    const ranked = routeMid(pool, mode, [], flipped());
    assert.equal(plain.pick.cardId, STRONG, mode);
    assert.equal(plain.ladder[0].cardId, STRONG, mode);
    assert.equal(ranked.pick.cardId, WEAK, mode);
    assert.equal(ranked.ladder[0].cardId, WEAK, mode);
    assert.equal(ranked.pick.tier, 'S');
    assert.equal(plain.pick.tier, null);
  }
});

test('tests.rs tiers_dominate_p_at_every_level_and_in_the_final_p', () => {
  const { cards } = catalog();
  const demand = createDemand(heuristicProfile(MID_TASK, {}, keywordRules(false)));
  for (const id of [WEAK, STRONG]) {
    const card = cards[cardById(id)];
    const [s] = demand.pByLevel(card, tierAbility('S'));
    const [d] = demand.pByLevel(card, tierAbility('D'));
    assert.ok(s.every((value, i) => value > d[i]), `${card.id}: ${s} vs ${d}`);
  }
  // The success head covers both cards, so the final P is the head's: the tier must still win it.
  assert.ok(successHead().covers(WEAK) && successHead().covers(STRONG));
  const plain = routeMid(tierPool(), MODES.QUALITY, [], {});
  const ranked = routeMid(tierPool(), MODES.QUALITY, [], flipped());
  const p = (route, id) => find(route.ranking, id).pSuccess;
  assert.ok(p(plain, STRONG) > p(plain, WEAK));
  assert.ok(p(ranked, WEAK) > p(ranked, STRONG));
  assert.ok(p(ranked, WEAK) > p(plain, WEAK) && p(ranked, STRONG) < p(plain, STRONG));
  // Unranked cards keep exactly their P.
  for (const id of ['claude-haiku-5.5', 'claude-sonnet-5.5']) {
    assert.equal(p(ranked, id), p(plain, id), id);
  }
});

test('tests.rs escalation_never_steps_down_by_tiered_strength', () => {
  const pool = tierPool();
  const failed = [cardModel(WEAK)];
  // Untiered, the strongest card is fair game after the weak one fails.
  const plain = routeMid(pool, MODES.BALANCED, failed, {});
  assert.ok(find(plain.ladder, STRONG) !== undefined || plain.pick.cardId === STRONG);
  // Ranked S, the failed card sets a floor (0.7·8.9 + 0.3·6.59) that only Sonnet clears: Opus (D) and Haiku are below it.
  const ranked = routeMid(pool, MODES.BALANCED, failed, flipped());
  assert.ok(ranked.decidedBy.startsWith('escalation'), ranked.decidedBy);
  assert.equal(ranked.pick.cardId, 'claude-sonnet-5.5');
  assert.ok(ranked.ladder.length > 0);
  assert.ok(ranked.ladder.every((row) => row.cardId === 'claude-sonnet-5.5'), JSON.stringify(ranked.ladder));
});

test('tests.rs ranked_unrated_models_get_a_synthetic_card', () => {
  const secret = { provider: 'opencode', model: 'acme/secret-1', name: 'Secret' };
  const pool = [WEAK, 'claude-haiku-5.5'].map(cardModel);
  pool.push({ ...secret }, { ...secret });
  const plain = routeMid(pool, MODES.QUALITY, [], {});
  assert.deepEqual(plain.unrated, [secret, secret]);
  const tiers = tiered([['opencode/acme/secret-1', 'S']]);
  for (const mode of [MODES.BALANCED, MODES.QUALITY]) {
    const ranked = routeMid(pool, mode, [], tiers);
    assert.deepEqual(ranked.unrated, []);
    assert.equal(ranked.ranking.length, 3);
    const row = find(ranked.ranking, 'opencode/acme/secret-1');
    assert.deepEqual([row.model, row.tier], ['acme/secret-1', 'S']);
    // Without Haiku it beats the weak card outright.
    const duo = [pool[0], pool[2]];
    assert.equal(routeMid(duo, mode, [], tiers).pick.cardId, 'opencode/acme/secret-1', mode);
  }
  // It can fail and be escalated past like any rated model.
  const after = routeMid(pool, MODES.BALANCED, [secret], tiers);
  assert.deepEqual(after.failed, [secret]);
  assert.ok(after.pick === null || after.pick.model !== 'acme/secret-1');
});

test('tests.rs ability_is_exactly_the_tier_blend', () => {
  const { cards } = catalog();
  const demand = createDemand(heuristicProfile(MID_TASK, {}, keywordRules(false)));
  for (const id of [WEAK, 'claude-haiku-5.5', STRONG]) {
    const card = cards[cardById(id)];
    const [mu, sd] = demand.moments(card, null);
    for (const tier of ALL_TIERS) {
      const ability = tierAbility(tier);
      const [tierMu, tierSd] = demand.moments(card, [ability, TIER_WEIGHT]);
      assert.ok(Math.abs(tierMu - (0.7 * ability + 0.3 * mu)) < 1e-12, `${id} ${tier}: ${tierMu} vs ${mu}`);
      assert.equal(tierSd, sd, `${id} ${tier}: a tier moves only the mean`);
    }
  }
});

test('tests.rs final_p_is_exactly_the_tier_blend_on_route', () => {
  const plain = routeMid(tierPool(), MODES.QUALITY, [], {});
  for (const tier of ALL_TIERS) {
    const ranked = routeMid(tierPool(), MODES.QUALITY, [], tiered([[WEAK, tier], [STRONG, tier]]));
    for (const row of ranked.ranking) {
      const v4 = find(plain.ranking, row.cardId).pSuccess;
      if (row.tierP !== null) {
        assert.ok(Math.abs(row.pSuccess - (0.7 * row.tierP + 0.3 * v4)) < 1e-12, `${row.cardId} ${tier}`);
      } else {
        assert.equal(row.pSuccess, v4, row.cardId);
      }
      assert.equal(row.tierP !== null, [WEAK, STRONG].includes(row.cardId));
    }
  }
});

test('tests.rs a_strong_unranked_card_still_beats_a_weaker_s_card', () => {
  // An S rank puts Sonnet at S ability, but on this task S's P (head scale) is below Opus's own P,
  // so the rank lifts Sonnet without overtaking a stronger unranked card: ranks are not overrides.
  const pool = [STRONG, 'claude-sonnet-5.5'].map(cardModel);
  const tiers = tiered([['claude-sonnet-5.5', 'S']]);
  const plain = routeMid(pool, MODES.BALANCED, [], {});
  const ranked = routeMid(pool, MODES.BALANCED, [], tiers);
  const p = (route, id) => find(route.ranking, id).pSuccess;
  assert.ok(p(ranked, 'claude-sonnet-5.5') > p(plain, 'claude-sonnet-5.5'));
  assert.equal(p(ranked, STRONG), p(plain, STRONG));
  for (const mode of [MODES.BALANCED, MODES.CHEAPEST, MODES.QUALITY]) {
    assert.equal(routeMid(pool, mode, [], tiers).pick.cardId, STRONG, mode);
  }
});

test('tests.rs cheap_mode_prefers_a_costly_s_over_a_cheap_d', () => {
  const cheap = 'claude-haiku-5.5';
  const pool = [cheap, STRONG].map(cardModel);
  const context = { requiresTools: true, filesInScope: 3 };
  const tiers = tiered([[cheap, 'D'], [STRONG, 'S']]);
  const route = (minP, t) => reference.routeJob(MID_TASK, context, pool, { mode: MODES.CHEAPEST, minP }, [], t);
  const r = route(0.3, tiers);
  const pick = r.pick;
  assert.deepEqual([pick.cardId, r.decidedBy], [STRONG, 'policy:cheapest_above_threshold']);
  assert.ok(pick.pSuccessLower >= 0.3 && find(r.ranking, cheap).pSuccessLower < 0.3);
  assert.ok(find(r.ranking, cheap).estCostUsd < pick.estCostUsd);
  // At a bar the cheap card clears unranked, its D rank alone hands the pick to the S card.
  assert.equal(route(0.25, {}).pick.cardId, cheap);
  assert.equal(route(0.25, tiers).pick.cardId, STRONG);
});

test('tests.rs escalate_matches_route_under_ranks', () => {
  const pool = tierPool();
  const context = { requiresTools: true, filesInScope: 3 };
  const tiers = tiered([[WEAK, 'S'], [STRONG, 'D'], ['claude-haiku-5.5', 'B']]);
  let prev = reference.routeJob(MID_TASK, context, pool, DEFAULT_PREFERENCES, [], tiers);
  const failed = [];
  while (prev.pick !== null) {
    const m = { provider: prev.pick.provider, model: prev.pick.model, name: prev.pick.name };
    prev = reference.escalate(MID_TASK, context, pool, DEFAULT_PREFERENCES, prev, [m], tiers);
    failed.push(m);
    const all = reference.routeJob(MID_TASK, context, pool, DEFAULT_PREFERENCES, failed, tiers);
    const ids = (route) => [route.pick ? route.pick.cardId : null, route.ladder.map((row) => row.cardId)];
    assert.deepEqual(ids(prev), ids(all), `after ${failed.length} failed`);
    assert.equal(prev.decidedBy, all.decidedBy);
    const ps = (route) => route.ranking.map((row) => [row.pSuccess, row.tierP]);
    assert.deepEqual(ps(prev), ps(all));
  }
  assert.equal(failed.length, pool.length, 'every model was tried once');
  assert.equal(failed[0].model, WEAK, 'the S rank opens');
});

test('tests.rs synthetic_only_pools_route_with_a_stable_cost', () => {
  const unknown = (m) => ({ provider: 'opencode', model: m, name: m });
  const pool = [unknown('acme/one'), unknown('acme/two')];
  const tiers = tiered([['opencode/acme/one', 'C'], ['opencode/acme/two', 'S']]);
  const r = routeMid(pool, MODES.BALANCED, [], tiers);
  assert.deepEqual(r.unrated, []);
  assert.equal(r.ranking.length, 2);
  assert.equal(r.pick.cardId, 'opencode/acme/two');
  const cost = r.pick.estCostUsd;
  assert.ok(cost > 0.0);
  const medians = catalogMedians();
  assert.ok(medians.costIn > 0.0 && medians.costOut > 0.0);
  // Toggling unrelated rated models never moves a synthetic card's cost.
  for (const extra of [[WEAK], [STRONG], [WEAK, 'claude-haiku-5.5', STRONG]]) {
    const more = [...pool, ...extra.map(cardModel)];
    const route = routeMid(more, MODES.QUALITY, [], tiers);
    assert.equal(find(route.ranking, 'opencode/acme/two').estCostUsd, cost, JSON.stringify(extra));
  }
  // Both fail: nothing left.
  const after = routeMid(pool, MODES.BALANCED, pool, tiers);
  assert.equal(after.pick, null);
});

test('tests.rs legacy_provider_model_tiers_apply_to_rated_cards', () => {
  const first = cardModel('claude-sonnet-5.5');
  const second = { provider: 'opencode', model: 'anthropic/claude-sonnet-5.5', name: 'Sonnet' };
  assert.equal(resolveCard(second.provider, second.model, second.name), 'claude-sonnet-5.5');
  const pool = [first, second];
  const tierOf = (t) => routeMid(pool, MODES.QUALITY, [], t).ranking[0].tier;
  assert.equal(tierOf({}), null);
  // Saved under either entry's old key, even the duplicate's.
  assert.equal(tierOf(tiered([['test/claude-sonnet-5.5', 'A']])), 'A');
  assert.equal(tierOf(tiered([['opencode/anthropic/claude-sonnet-5.5', 'B']])), 'B');
  // The card-id tier wins over an old key.
  assert.equal(tierOf(tiered([['claude-sonnet-5.5', 'D'], ['test/claude-sonnet-5.5', 'S']])), 'D');
});

/* ------------------------------------------------- unit tests: one per exported piece */

function sum(values) {
  return values.reduce((a, b) => a + b, 0.0);
}

function sumIsOne(values) {
  assert.ok(Math.abs(sum(values) - 1) < 1e-12, `sums to 1: ${sum(values)}`);
}

test('profile.rs: the taxonomy and the TaskProfile helpers', () => {
  assert.deepEqual(CATEGORIES, ['implementation', 'bugfix', 'refactor', 'test_writing', 'code_review', 'research', 'planning', 'docs_writing', 'ui_frontend', 'data_analysis', 'devops_infra', 'math_reasoning', 'chat_simple']);
  assert.deepEqual(SKILL_AXES, ['coding', 'debugging', 'reasoning', 'math', 'writing', 'research', 'review', 'planning', 'ui_frontend', 'data_analysis']);
  assert.deepEqual([FLAG_NEEDS_TOOLS, FLAG_NEEDS_VISION, FLAG_AMBIGUOUS_SPEC, N_CHECKLIST, N_DIFFICULTY], [0, 1, 4, 24, 10]);
  assert.deepEqual(taskContext(), { repoLanguages: [], filesInScope: null, requiresTools: false });
  const profile = heuristicProfile('hi', {}, keywordRules(false));
  assert.deepEqual(
    [profile.category.length, profile.difficulty.length, profile.skills.length, profile.skills[0].length, profile.flags.length, profile.checklist.length],
    [13, 10, 10, 11, 7, 24],
  );
  sumIsOne(profile.category);
  sumIsOne(profile.difficulty);
  profile.skills.forEach(sumIsOne);
  assert.ok(profile.flags.every((f) => f >= 0 && f <= 1) && profile.checklist.every((f) => f >= 0 && f <= 1), 'flags and checklist stay in 0..1');
  assert.equal(topCategory({ category: [0.5, 0.5, 0] }), 0, 'first maximum wins');
  assert.equal(expectedSkill({ skills: [[0, 0.25, 0.75, 0]] }, 0), 1.75);
});

test('profile.rs: py_space is the whitespace of Python str.split', () => {
  for (const c of [' ', '\n', '\t', '\u00a0', '\u3000', '\x1c', '\x1f']) assert.equal(pySpace(c), true, JSON.stringify(c));
  for (const c of ['a', '\u200b', '\x1b', '\ufeff']) assert.equal(pySpace(c), false, JSON.stringify(c));
  assert.equal(formatInput('\u00a0 Fix bug \x1c', {}), '[ctx] none\n[task] Fix bug');
  // Over MAX_CHARS (6000 code points): 3000 from the head and 3000 from the tail around an ellipsis.
  const long = `${'a'.repeat(3000)}${'b'.repeat(100)}${'c'.repeat(3000)}`;
  assert.equal(formatInput(long, {}), `[ctx] none\n[task] ${'a'.repeat(3000)}\n[...]\n${'c'.repeat(3000)}`);
  assert.equal(formatInput('x'.repeat(6000), {}), `[ctx] none\n[task] ${'x'.repeat(6000)}`);
});

test('heuristic.rs: the English rows are the reference\'s lists and the Chinese rows sit beside them', () => {
  const rows = ['category', 'hard', 'easy', 'tools', 'vision', 'web', 'long', 'multi', 'vague', 'security', 'stakes', 'criteria', 'concurrency', 'codeHint'];
  assert.deepEqual(Object.keys(ENGLISH_KEYWORDS), rows);
  assert.deepEqual(Object.keys(CHINESE_KEYWORDS), rows);
  assert.equal(ENGLISH_KEYWORDS.category.length, CATEGORIES.length);
  assert.equal(CHINESE_KEYWORDS.category.length, CATEGORIES.length);
  // Spot checks against heuristic.rs RULES, verbatim.
  assert.deepEqual(ENGLISH_KEYWORDS.easy, ['typo', 'rename', 'one-?liner', 'hello world', 'simple', 'trivial', 'quick', 'spelling', 'bump (?:the )?version', 'small change', 'just ', 'minor']);
  assert.deepEqual(ENGLISH_KEYWORDS.criteria, ['should return', 'must', 'acceptance', 'expected output', 'so that', 'passes?', 'given .* when']);
  assert.deepEqual(ENGLISH_KEYWORDS.category[11], ['prove', 'proof', 'theorem', 'lemma', 'integral', 'derivative', 'equation', 'probability', 'combinatori', 'complexity of', 'big-?o', 'undecidab', 'halting problem', 'asymptotic']);
  assert.equal(ENGLISH_KEYWORDS.category[7][1], 'docs?\\b');
  assert.equal(ENGLISH_KEYWORDS.hard.length, 29);
  assert.deepEqual(ENGLISH_KEYWORDS.concurrency, ['concurren', 'distributed', 'race condition', 'deadlock', 'lock-?free']);
  assert.equal(ENGLISH_KEYWORDS.codeHint[0], '`');
  assert.equal(ENGLISH_KEYWORDS.codeHint[3], '\\bfunction\\b');
  // Every Chinese alternative carries a Chinese character, so none can match an English text.
  const han = /\p{Script=Han}/u;
  for (const [row, list] of Object.entries(CHINESE_KEYWORDS)) {
    for (const entry of row === 'category' ? list.flat() : list) assert.match(entry, han, `${row}: ${entry}`);
  }
});

test('heuristic.rs: the Rust regex dialect, ported', () => {
  const profile = (text) => heuristicProfile(text, {}, keywordRules(false));
  const sig = (x) => pyRound(1 / (1 + Math.exp(-x)), 4);
  // `\b` is a Unicode word boundary in Rust regex: before "run" there is none when a Chinese character precedes it.
  assert.equal(profile('修复run').flags[FLAG_NEEDS_TOOLS], sig(-1));
  assert.equal(profile('修复 run').flags[FLAG_NEEDS_TOOLS], sig(0));
  // `.` matches every character but "\n" in Rust, so it crosses "\r" (JS's own "." stops there).
  assert.equal(profile('given a\r when').checklist[13], 0.7);
  assert.equal(profile('given a\n when').checklist[13], 0.3);
  // `\d` is a Unicode digit in Rust.
  close('pr with a fullwidth digit', profile('pr \uFF15').category[4], Math.exp(2) / (Math.exp(2) + 12), 1e-12);
  assert.equal(profile('pr 12').category[4], profile('pr \uFF15').category[4]);
  // Words split on Python's whitespace.
  assert.deepEqual(profile('hi\u00a0there'), profile('hi there'));
  // The rules object is shared per keyword setting.
  assert.equal(keywordRules(true), keywordRules(true));
  assert.notEqual(keywordRules(true), keywordRules(false));
});

test('heuristic.rs: py_round is Python\'s round on the double\'s exact value', () => {
  assert.equal(pyRound(0.123456789, 4), 0.1235);
  assert.equal(pyRound(2.5e-7, 6), 0);
  assert.equal(pyRound(0.15 + 0.3, 4), 0.45);
  assert.equal(pyRound(1.00015, 4), 1.0002, 'the double nearest 1.00015 is a hair above it: the exact binary value decides');
  assert.equal(pyRound(0.2689414213699951, 4), 0.2689);
  assert.equal(pyRound(-0, 4), 0);
});

test('heuristic.rs: discrete_gaussian is a normalised density', () => {
  const d = discreteGaussian(10, 3.0, 1.1, 1.0);
  assert.equal(d.length, 10);
  sumIsOne(d);
  assert.equal(d.indexOf(Math.max(...d)), 2, 'centred on level 3');
  close('symmetric around the centre', d[0], d[4], 1e-15);
  const levels = discreteGaussian(11, 4.5, 1.2, 0.0);
  assert.equal(levels.length, 11);
  sumIsOne(levels);
  assert.equal(levels.indexOf(Math.max(...levels)), 4, 'levels 4 and 5 tie: the first wins');
});

test('success.rs: nWords, mean_level and quantile_level', () => {
  assert.equal(nWords('Fix the bug'), 3);
  // Rust regex \w+ is Unicode: a run of Chinese characters is one word.
  assert.equal(nWords('修复登录页面的错误：控制台显示 TypeError。'), 3);
  assert.equal(nWords(''), 0);
  close('mean level', meanLevel([0, 0, 1, 0, 0, 0, 0, 0, 0, 0]), 3, 0);
  const uniform = new Array(10).fill(0.1);
  close('q75 of a uniform distribution', quantileLevel(uniform, 0.75), 7.5, 1e-12);
  assert.equal(quantileLevel(uniform, 0.1), 1.0);
  assert.equal(quantileLevel([1, 0, 0, 0, 0, 0, 0, 0, 0, 0], 0.75), 1.0);
});

test('success.rs: the head refuses shapes that disagree and exposes what predict needs', () => {
  const head = successHead();
  const { params } = head;
  assert.throws(() => createSuccessHead({ ...params, mu: params.mu.slice(1) }), /success head: coef\/bias shapes do not match cards\/features/);
  assert.throws(() => createSuccessHead({ ...params, coef: [] }), /success head: coef\/bias shapes do not match cards\/features/);
  assert.deepEqual([...params.featureNames].slice(0, 3), ['cat:implementation', 'cat:bugfix', 'cat:refactor']);
  assert.equal(params.featureNames.length, 69);
  assert.equal(head.quantile(), 0.75);
  assert.deepEqual(head.cardCalibration().length, 2);
  assert.equal(head.covers('claude-opus-5.5'), true);
  assert.equal(head.covers('kimi-k3'), false);
  const task = parityFixture().tasks[14];
  const profile = reference.profile(task.text, task.context);
  const [dec, vague] = head.decisionDifficulty(profile, task.text, profile.difficulty);
  assert.equal(dec.length, 10);
  assert.equal(vague, head.vagueness(profile, task.text));
  assert.equal(head.features(profile, task.text, dec, vague).length, 69);
  const [calibrated, lower] = head.predict(head.features(profile, task.text, dec, vague), 'claude-opus-5.5', head.failureOffset(['claude-sonnet-5.5'], 'claude-opus-5.5'));
  assert.ok(0 <= lower && lower <= calibrated && calibrated <= 1);
  // A card never shifts its own log-odds by failing; a pair the table does not know gets the mean shift.
  assert.equal(head.failureOffset(['claude-opus-5.5'], 'claude-opus-5.5'), 0);
  assert.ok(head.failureOffset(['claude-opus-5.5'], 'claude-sonnet-5.5') < 0);
  assert.ok(head.failureOffset(['kimi-k3'], 'claude-sonnet-5.5') < 0);
  // Gauss-Hermite: the non-negative half of hermgauss(20); weights sum to sqrt(pi).
  assert.equal(GH_X.length, 10);
  assert.equal(GH_W.length, 10);
  close('weights', 2 * sum(GH_W), Math.sqrt(Math.PI), 1e-15);
});

test('matcher.rs: erfc is libm 0.2.16 erfc', () => {
  assert.equal(erfc(0), 1);
  assert.equal(erfc(Number.POSITIVE_INFINITY), 0);
  assert.equal(erfc(Number.NEGATIVE_INFINITY), 2);
  assert.ok(Number.isNaN(erfc(Number.NaN)));
  assert.equal(erfc(28), 0, 'tiny*tiny underflows');
  assert.equal(erfc(-28), 2);
  const known = [
    [1, 0.15729920705028513], [-1, 1.8427007929497148], [Math.SQRT2, 0.04550026389635842],
    [Math.SQRT2 / 2, 0.31731050786291415], [3, 0.000022090496998585438], [2, 0.004677734981047266],
  ];
  for (const [x, want] of known) close(`erfc(${x})`, erfc(x), want, 1e-15 * want);
  // erfc(-x) = 2 - erfc(x) for 0.84375 <= x < 28, by construction.
  for (const x of [0.9, 1.2, 1.25, 2, 2.8, 2.9, 5, 10, 27.5]) close(`erfc(-${x})`, erfc(-x), 2 - erfc(x), 1e-15);
});

test('matcher.rs: Demand, the task-side quantities every card shares', () => {
  const demand = createDemand(heuristicProfile('Fix the bug', {}, keywordRules(false)));
  sumIsOne(demand.w);
  const card = catalog().cards[cardById(STRONG)];
  const [levels, mu] = demand.pByLevel(card, null);
  assert.equal(levels.length, N_DIFFICULTY);
  assert.ok(levels.every((p, i) => i === 0 || p < levels[i - 1]), 'P falls with the level');
  assert.equal(mu, demand.moments(card, null)[0]);
  // A failure raises the difficulty: the posterior puts more mass on high levels than the prior.
  const prior = new Array(10).fill(0.1);
  const post = demand.afterFailure(prior, card, null);
  assert.ok(meanLevel(post) > meanLevel(prior));
  sumIsOne(post);
  // A card that cannot fail leaves the prior's values (as a copy).
  const infallible = { theta: new Array(10).fill(11), se: new Array(10).fill(0.01), a: 50 };
  assert.deepEqual(demand.afterFailure(prior, infallible, null), prior);
  assert.notEqual(demand.afterFailure(prior, infallible, null), prior);
  // No skill signal at all: the demand is reasoning alone.
  const flat = createDemand({ skills: Array.from({ length: 10 }, () => new Array(11).fill(0)) });
  assert.deepEqual([...flat.w], [0, 0, 1, 0, 0, 0, 0, 0, 0, 0]);
});

test('matcher.rs: v4_p and cascade return what the Rust tuples do', () => {
  const task = parityFixture().tasks[6];
  const profile = reference.profile(task.text, task.context);
  const pool = ['claude-haiku-5.5', 'claude-sonnet-5.5', STRONG].map((id) => catalog().cards[cardById(id)]);
  const demand = createDemand(profile);
  const pLevels = pool.map((c) => demand.pByLevel(c, null)[0]);
  const tierLevels = [null, null, demand.pByAbility(pool[2], [6, 1])[0]];
  const cost = [0.001, 0.01, 0.1];
  const request = { profile, text: task.text, difficulty: profile.difficulty, pool, failed: [1], prevLadder: [], tiers: [null, null, 6], requiresTools: false, mode: MODES.BALANCED, minP: 0.5 };
  const [p, pLo, tierP, dec] = v4P(request, pLevels, tierLevels, cost, profile.difficulty);
  assert.equal(p.length, 3);
  assert.equal(pLo.length, 3);
  assert.deepEqual(tierP.map((v) => v === null), [true, true, false]);
  p.forEach((value, i) => assert.ok(0 <= pLo[i] && pLo[i] <= value && value <= 1, `card ${i}`));
  assert.equal(dec.length, 10);
  sumIsOne(dec);
  const order = [0, 2];
  assert.ok(cascade(pool, order, pLo, cost, [5, 8.8]).every((i) => order.includes(i)), 'the ladder stays inside the candidates');
});

test('matcher.rs: decide over an empty pool filters everything', () => {
  const task = parityFixture().tasks[0];
  const profile = reference.profile(task.text, task.context);
  const d = decide({ profile, text: task.text, difficulty: profile.difficulty, pool: [], failed: [], prevLadder: [], tiers: [], requiresTools: false, mode: MODES.BALANCED, minP: 0.5 });
  assert.deepEqual([d.chosen, d.decidedBy, d.scored.length, d.order.length, d.ladder.length], [null, 'none:all_filtered', 0, 0, 0]);
  assert.deepEqual(d.difficulty, profile.difficulty.map((x) => x / sum(profile.difficulty)));
});

test('policy.rs: np_sum is numpy\'s pairwise sum', () => {
  const big = [1e16, 1, 1, 1, 1, 1, 1, 1];
  assert.equal(npSum(big), 1e16 + 6, 'eight accumulators keep the small terms');
  assert.equal(sum(big), 1e16, 'a plain fold loses them');
  assert.equal(npSum([1, 2, 3]), 6);
  assert.equal(npSum(Array.from({ length: 200 }, (_v, i) => i + 1)), 200 * 201 / 2, 'over 128 values: two halves');
  close('a remainder term is added in sequence', npSum(new Array(9).fill(0.1)), 0.9, 1e-15);
});

test('policy.rs: logit, sigmoid, p_at_level and the provenance penalty', () => {
  assert.equal(logit(0.5), 0);
  assert.equal(logit(0), logit(1e-6));
  assert.equal(logit(1), logit(1 - 1e-6));
  assert.equal(sigmoid(0), 0.5);
  close('sigmoid round trip', sigmoid(logit(0.3)), 0.3, 1e-15);
  const levels = [0.9, 0.8, 0.6, 0.4, 0.2, 0.1, 0.05, 0.02, 0.01, 0];
  close('level 2.5', pAtLevel(levels, 2.5), 0.7, 0);
  close('level 2', pAtLevel(levels, 2), 0.8, 0);
  assert.equal(pAtLevel(levels, 0), 0.9, 'clamped to level 1');
  assert.equal(pAtLevel(levels, 10), 0);
  assert.equal(pAtLevel(levels, 12), 0, 'clamped to level 10');
  assert.deepEqual(['verified', 'benchmark-informed', 'estimated', 'anything else'].map(provenancePenalty), [0, 0.5, 1, 1]);
});

test('policy.rs: expected cost, next step and the free guard', () => {
  assert.deepEqual(nextStepCost([0.9], [0.5], [5]), [0.5]);
  assert.deepEqual(nextStepCost([0.9, 0.5], [1, 0.1], [5, 3]), [0.1, 1]);
  assert.deepEqual(nextStepCost([0.5, 0.9], [1, 0.1], [5, 3]), [0.1, 1], 'the best other candidate, not the next index');
  // E = c + (1 - P)·(c_next + L), L = FAILURE_PENALTY_USD.
  assert.deepEqual(expectedCost([0.9], [0.5], [5]), [0.5 + 0.1 * (0.5 + LADDER_LAMBDA * 0 + 0.02)]);
  assert.deepEqual(freeGuard([0.9, 0.9], [1, 0]), [true, true]);
  assert.deepEqual(freeGuard([0.9, 0.86], [1, 0]), [true, true]);
  assert.deepEqual(freeGuard([0.9, 0.84], [1, 0]), [true, false]);
  assert.deepEqual(freeGuard([0.5, 0.5], [0, 0]), [true, true]);
  assert.deepEqual(freeGuard([0.5, 0.5], [1, 2]), [true, true]);
});

test('policy.rs: choose names its rule the way upstream does', () => {
  // Candidate 0: strong and costly. Candidate 1: nearly as good and nearly free.
  const a = { p: [0.9, 0.85], pMean: [0.92, 0.87], cost: [1, 0.01], latency: [10, 10], strength: [8, 6] };
  assert.deepEqual(choose(MODES.QUALITY, a, 0.5).slice(0, 2), [0, 'policy:max_quality']);
  assert.deepEqual(choose(MODES.BALANCED, a, 0.5).slice(0, 2), [1, 'policy:max_utility']);
  // A costly card with the best utility gives way to one with nearly the same P for less.
  const b = { p: [0.9, 0.88, 0.85], pMean: [0.9, 0.88, 0.85], cost: [10, 1, 0.01], latency: [10, 10, 10], strength: [9, 8, 6] };
  assert.deepEqual(choose(MODES.BALANCED, b, 0.5).slice(0, 2), [2, 'policy:max_utility:equal_p_cheaper']);
  assert.deepEqual(choose(MODES.CHEAPEST, a, 0.5).slice(0, 2), [1, 'policy:cheapest_above_threshold']);
  assert.deepEqual(choose(MODES.CHEAPEST, a, 0.95).slice(0, 2), [0, 'policy:cheapest_above_threshold:relaxed']);
  assert.equal(choose(MODES.QUALITY, a, 0.5)[2].length, 2);
  // A $0 candidate may only win within FREE_MARGIN (0.05) of the best paid P.
  const free = { p: [0.9, 0.86], pMean: [0.9, 0.86], cost: [1, 0], latency: [10, 10], strength: [5, 5] };
  assert.equal(choose(MODES.BALANCED, free, 0.5)[0], 1);
  const far = { p: [0.9, 0.84], pMean: [0.9, 0.84], cost: [1, 0], latency: [10, 10], strength: [5, 5] };
  assert.equal(choose(MODES.BALANCED, far, 0.5)[0], 0);
  assert.throws(() => choose('fastest', a, 0.5), /unknown routing mode "fastest"/);
});

test('policy.rs: ladder takes the best pair, then the most likely remaining card', () => {
  const zero = [[0, 0], [0, 0]];
  assert.deepEqual(ladder([0.9], [1], [5], [[0]], [true]), [0]);
  // Opening with the strong card costs more than it gains; the cheap card opens.
  assert.deepEqual(ladder([0.9, 0.5], [1, 0.1], [5, 3], zero, [true, true]), [1, 0]);
  // Masked as an opener, the strong card has to open.
  assert.deepEqual(ladder([0.9, 0.5], [1, 0.1], [5, 3], zero, [true, false]), [0, 1]);
  const three = ladder([0.9, 0.5, 0.4], [1, 0.1, 0.05], [5, 3, 1], [[0, 0, 0], [0, 0, 0], [0, 0, 0]], [true, true, true]);
  assert.equal(three.length, 3);
  assert.deepEqual([...three].sort(), [0, 1, 2]);
});

test('tiers.rs: ability, blend and the synthetic card', () => {
  assert.deepEqual(TIERS, ['S', 'A', 'B', 'C', 'D']);
  assert.deepEqual(TIERS.map(tierAbility), [8.9, 8.0, 7.0, 6.0, 4.5]);
  assert.throws(() => tierAbility('F'), /unknown tier "F"/);
  assert.equal(TIER_WEIGHT, 0.7);
  assert.equal(blend(8.9, 5), 0.7 * 8.9 + 0.3 * 5);
  const card = synthetic('opencode/acme/one', 'C');
  assert.deepEqual([...card.theta], new Array(10).fill(6));
  assert.deepEqual([...card.se], new Array(10).fill(1));
  const medians = catalogMedians();
  assert.deepEqual([card.a, card.costIn, card.costOut], [medians.a, medians.costIn, medians.costOut]);
  assert.deepEqual(
    [card.id, card.context, card.ttftMs, card.tps, card.tools, card.vision, card.local, card.strength, card.priorPenalty],
    ['opencode/acme/one', 200_000, 1500, 50, true, false, false, 6, 1],
  );
});

const rawCard = (overrides) => ({
  id: 'test-card', provider: 'p', model: 'm', skills: {}, discrimination: null, tools: false, vision: false,
  contextTokens: 1000, costIn: 1, costOut: 2, ttftMsP50: null, tokensPerSec: null, local: false,
  supersedes: [], provenance: null, fieldProvenanceSkills: null, ...overrides,
});

test('cards.rs: validate refuses what the schema refuses', () => {
  assert.throws(() => validateCard(rawCard({ id: 'Bad-Id' })), /invalid model card "Bad-Id": id must match/);
  assert.throws(() => validateCard(rawCard({ skills: { telepathy: { theta: 1, se: 1 } } })), /unknown skill axis telepathy/);
  assert.throws(() => validateCard(rawCard({ skills: { coding: { theta: 11, se: 1 } } })), /skill coding out of range/);
  assert.throws(() => validateCard(rawCard({ skills: { coding: { theta: 1, se: 0 } } })), /skill coding out of range/);
  assert.throws(() => validateCard(rawCard({ discrimination: 6 })), /discrimination must be in \(0, 5\]/);
  assert.throws(() => validateCard(rawCard({ contextTokens: 0 })), /limits\.context_tokens must be an integer >= 1/);
  assert.throws(() => validateCard(rawCard({ contextTokens: 1.5 })), /limits\.context_tokens must be an integer >= 1/);
  assert.throws(() => validateCard(rawCard({ costIn: -1 })), /negative cost/);
  assert.throws(() => validateCard(rawCard({ tokensPerSec: 0 })), /latency out of range/);
  assert.throws(() => validateCard(rawCard({ provenance: 'guessed' })), /unknown provenance/);
  assert.doesNotThrow(() => validateCard(rawCard({})));
});

test('cards.rs: compile fills the axes a card does not rate', () => {
  const bare = compileCard(rawCard({}));
  assert.deepEqual([...bare.theta], new Array(10).fill(5));
  assert.deepEqual([...bare.se], new Array(10).fill(2.5));
  assert.deepEqual([bare.a, bare.ttftMs, bare.tps, bare.provider, bare.model, bare.priorPenalty, bare.strength], [1.2, 1500, 50, 'p', 'm', 1, 5]);
  const partial = compileCard(rawCard({
    skills: { coding: { theta: 6, se: 0.4 }, math: { theta: 8, se: 0.2 } },
    discrimination: 1.5,
    provenance: 'verified',
    supersedes: ['old-card'],
  }));
  assert.deepEqual([...partial.theta], [6, 6.5, 6.5, 8, 6.5, 6.5, 6.5, 6.5, 6.5, 6.5]);
  assert.deepEqual([...partial.se], [0.4, 2, 2, 0.2, 2, 2, 2, 2, 2, 2]);
  assert.equal(partial.a, 1.5);
  assert.equal(partial.priorPenalty, 0);
  assert.deepEqual(partial.supersedes, ['old-card']);
  assert.equal(compileCard(rawCard({ provenance: 'verified', fieldProvenanceSkills: 'benchmark-informed' })).priorPenalty, 0.5, 'the skills field provenance wins over the card one');
});

test('cards.rs: build_catalog, the alias index and the resolution order', () => {
  const card = rawCard({ id: 'alpha-1', model: 'alpha/one' });
  assert.throws(() => buildCatalog([[card, card]], []), /duplicate card id "alpha-1"/);
  assert.throws(() => buildCatalog([[card]], [{ provider: 'p', model: 'm', card: 'nope' }]), /harness map names unknown card "nope"/);
  const cat = buildCatalog([[card]], [{ provider: 'harness', model: 'alias', card: 'alpha-1' }]);
  assert.equal(cat.resolve('harness', 'alias', ''), 0, 'the harness table first');
  assert.equal(cat.resolve('x', 'alpha-1', ''), 0, 'exact id');
  assert.equal(cat.resolve('x', 'alpha/one', ''), 0, 'exact model');
  assert.equal(cat.resolve('x', 'ALPHA_ONE', ''), 0, 'case and separator insensitive');
  assert.equal(cat.resolve('x', 'alpha-on', ''), 0, 'a misspelling with the same digits');
  assert.equal(cat.resolve('x', 'nope', ''), null);
  assert.deepEqual([...cat.keys], ['alpha1', 'alphaone', 'one']);
  assert.equal(cat.resolve('x', 'default', 'Default · Alpha One · More'), 0, 'exactly one segment names a card');
  assert.equal(cat.resolve('x', 'default', 'Default'), null);
  // A key two cards share is ambiguous, until a vendor prefix picks one.
  const beta = rawCard({ id: 'beta-2', provider: 'beta', model: 'shared/model' });
  const gamma = rawCard({ id: 'gamma-3', provider: 'gamma', model: 'shared/model' });
  const shared = buildCatalog([[beta, gamma]], []);
  assert.equal(shared.resolve('x', 'shared/model', ''), null);
  assert.equal(shared.index.get('sharedmodel'), null);
  assert.equal(shared.resolve('x', 'beta/shared-model', ''), 0, 'a vendor prefix picks one card');
  assert.equal(shared.resolve('x', 'gamma/shared/model', ''), 1);
});

test('cards.rs: ratio is difflib SequenceMatcher.ratio', () => {
  close('empty', ratio('', ''), 1.0, 0);
  assert.equal(ratio('abcd', 'abcd'), 1);
  close('kitten/sitting', ratio('kitten', 'sitting'), 0.6153846153846154, 1e-15);
  assert.equal(ratio('abc', 'xyz'), 0);
});

test('the embedded tables are the reference files, value for value', () => {
  // sha256 over a canonical projection of each table: the expected digests were computed from
  // cards.json + pandacode_cards.json, harness_map.json and success_head.json by the script that
  // transcribed them, so every number here is the same double as in the JSON.
  const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  // (bootstrap, card, feature) and (bootstrap, card) as plain numbers.
  const flat = (bootstraps) => bootstraps.flatMap((bootstrap) => Array.from(bootstrap).flatMap((row) => Array.from(row)));
  const byText = (a, b) => {
    const x = a.join('|');
    const y = b.join('|');
    return x < y ? -1 : (x > y ? 1 : 0);
  };
  const { params } = successHead();
  const cards = cardTable().map((c) => [
    c.id, c.provider, c.model,
    Object.keys(c.skills).sort().map((axis) => [axis, c.skills[axis].theta, c.skills[axis].se]),
    c.discrimination, c.tools, c.vision, c.contextTokens, c.costIn, c.costOut, c.ttftMsP50, c.tokensPerSec,
    c.local, c.supersedes, c.provenance, c.fieldProvenanceSkills,
  ]);
  const harness = harnessTable().map((e) => [e.provider, e.model, e.card]).sort(byText);
  const escalation = [...params.escalationLogit.keys()].sort().map((failed) => [
    failed,
    [...params.escalationLogit.get(failed).keys()].sort().map((card) => [card, params.escalationLogit.get(failed).get(card)]),
  ]);
  const head = [
    params.cards, params.featureNames, Array.from(params.mu), Array.from(params.sd), flat(params.coef), flat(params.bias),
    Array.from(params.priorDifficulty),
    [params.difficultyQuantile, params.lcbZ, params.omegaMax, params.shortWords],
    params.cards.map((card) => params.platt.get(card) ?? null),
    escalation,
    [params.cardCalibration.alpha, params.cardCalibration.beta],
  ];
  assert.deepEqual({ cards: digest(cards), harness: digest(harness), head: digest(head) }, dataDigests());
  assert.equal(cards.length, 156);
  assert.equal(harness.length, 889);
  assert.equal(flat(params.coef).length, 16 * params.cards.length * params.featureNames.length);
});

/* ---------------------------------------------------------- panda_router.rs: the public shapes */

test('panda_router.rs: modes, preferences, route and escalate', () => {
  assert.deepEqual(MODES, { BALANCED: 'balanced', CHEAPEST: 'cheapest', QUALITY: 'quality' });
  assert.deepEqual(DEFAULT_PREFERENCES, { mode: 'balanced', minP: 0.5 });
  assert.ok(Object.isFrozen(MODES) && Object.isFrozen(DEFAULT_PREFERENCES) && Object.isFrozen(CATEGORIES));
  assert.ok(Object.isFrozen(ENGLISH_KEYWORDS) && Object.isFrozen(CHINESE_KEYWORDS) && Object.isFrozen(TIERS));
  assert.equal(reference.isOnnx(), false);
  const pool = parityFixture().pool.map(cardModel);
  const route = reference.routeJob('Fix the bug', {}, pool, undefined, undefined, undefined);
  assert.deepEqual(
    Object.keys(route),
    ['pick', 'decidedBy', 'ranking', 'ladder', 'failed', 'distribution', 'unrated', 'difficulty', 'category', 'profiler', 'latencyMs'],
  );
  assert.deepEqual(
    Object.keys(route.pick),
    ['provider', 'model', 'name', 'cardId', 'pSuccess', 'pSuccessLower', 'estCostUsd', 'expectedCostUsd', 'estLatencyMs', 'tier', 'tierP'],
  );
  assert.equal(route.ranking.length, 5, 'TOP_K');
  assert.equal(route.pick.cardId, route.ranking[0].cardId, 'the chosen card leads the ranking');
  assert.ok(route.ranking.every((row) => Number.isFinite(row.expectedCostUsd)), 'candidates carry an expected cost');
  assert.ok(route.ladder.length > 0 && route.ladder.length <= 3);
  assert.equal(route.distribution.length, 10);
  assert.equal(typeof route.latencyMs, 'number');
  assert.deepEqual(tierKey('claude', 'opus', 'Opus'), ['claude-opus-5.5', 'claude-opus-5.5']);
  assert.deepEqual(tierKey('opencode', 'unknown/model-x', 'x'), ['opencode/unknown/model-x', null]);
  // `route` ignores a failed model that is not a rated pool entry; `escalate` refuses it.
  const stranger = { provider: 'opencode', model: 'unknown/model-x', name: 'Mystery' };
  assert.deepEqual(stable(reference.routeJob('Fix the bug', {}, pool, DEFAULT_PREFERENCES, [stranger])), stable(route));
  assert.throws(() => reference.escalate('Fix the bug', {}, pool, DEFAULT_PREFERENCES, route, [stranger]), /failed model Mystery is not a rated pool entry/);
  assert.throws(() => reference.escalate('Fix the bug', {}, pool, DEFAULT_PREFERENCES, route, []), /escalate needs at least one failed model/);
  assert.throws(() => reference.routeJob('Fix the bug', {}, pool, { mode: 'fastest', minP: 0.5 }, []), /unknown routing mode "fastest"/);
});

test('model_routing.rs route_with: route(prefs, pool, tiers, jobs) answers one Route per job', () => {
  const fx = parityFixture();
  const pool = fx.pool.map(cardModel);
  const [chat, hard] = [fx.tasks[3], fx.tasks[6]];
  const routes = reference.route(DEFAULT_PREFERENCES, pool, {}, [{ text: chat.text, ctx: chat.context }, { text: hard.text, ctx: hard.context, failed: [] }]);
  assert.equal(routes.length, 2);
  assert.deepEqual(stable(routes[0]), stable(reference.routeJob(chat.text, chat.context, pool, DEFAULT_PREFERENCES, [])));
  assert.deepEqual(stable(routes[1]), stable(reference.routeJob(hard.text, hard.context, pool, DEFAULT_PREFERENCES, [])));
  // Every job is routed with the tier list the batch was given.
  const tiers = tiered([[STRONG, 'S']]);
  const [ranked] = reference.route(DEFAULT_PREFERENCES, tierPool(), tiers, [{ text: MID_TASK, ctx: { requiresTools: true, filesInScope: 3 } }]);
  assert.equal(find(ranked.ranking, STRONG).tier, 'S');
  assert.deepEqual(ranked.unrated, []);
  // Defaults: the reference's preferences, an empty pool and no jobs.
  assert.deepEqual(reference.route(), []);
});

/* -------------------------------------------------------- the extension: Chinese keywords */

test('the Chinese table reads a Chinese task where the reference reads none', () => {
  // parity.json tasks[19] is Chinese. With the English lists alone no keyword hits, so the
  // reference files it as code of an unknown kind.
  const fx = parityFixture();
  const task = fx.tasks[19];
  const before = reference.profile(task.text, task.context);
  const after = extended.profile(task.text, task.context);
  assert.equal(CATEGORIES[topCategory(before)], 'implementation');
  assert.equal(CATEGORIES[topCategory(after)], 'bugfix');
  assert.ok(after.category[1] > 0.8);
  assert.equal(extended.routeJob(task.text, task.context, fx.pool.map(cardModel), DEFAULT_PREFERENCES, []).category, 'bugfix');
  // Without a code hint the reference would have called it simple chat.
  const plain = '修复登录页面上的错误';
  assert.equal(CATEGORIES[topCategory(reference.profile(plain, {}))], 'chat_simple');
  assert.equal(CATEGORIES[topCategory(extended.profile(plain, {}))], 'bugfix');
  // The table adds to the English rows and does not replace them.
  const mixed = extended.profile('修复 bug 并 run 测试', {});
  assert.ok(mixed.category[1] > 0.5);
  assert.equal(mixed.flags[FLAG_NEEDS_TOOLS], 0.7311, '"run" and "测试" are two tool words');
});

test('the Chinese table leaves every non-Chinese fixture exactly where the reference has it', () => {
  const fx = parityFixture();
  const pool = fx.pool.map(cardModel);
  for (const [n, task] of fx.tasks.entries()) {
    if (n === 19) continue;
    assert.deepEqual(extended.profile(task.text, task.context), reference.profile(task.text, task.context), `tasks[${n}] profile`);
    assert.deepEqual(
      stable(extended.routeJob(task.text, task.context, pool, DEFAULT_PREFERENCES, [])),
      stable(reference.routeJob(task.text, task.context, pool, DEFAULT_PREFERENCES, [])),
      `tasks[${n}] route`,
    );
  }
  // Keywords of every row, alone and together, read the same with the table switched on.
  const samples = ['implement build create', 'fix the bug it fails', 'refactor and clean up', 'unit tests with pytest', 'review this pull request', 'research and evaluate', 'design doc and roadmap', 'write docs and readme', 'ui component layout', 'dataset csv pandas', 'deploy docker kubernetes', 'prove the theorem', "what's this hello thanks", 'flaky intermittent root cause', 'typo rename simple quick', 'run the test file', 'screenshot png mockup', 'search the web for the latest news', 'entire codebase monorepo', 'across multiple files', 'somehow make it better', 'security password token', 'production payment billing', 'must pass acceptance', 'distributed deadlock lock-free', 'def class function .py =>'];
  for (const text of samples) {
    assert.deepEqual(heuristicProfile(text, {}, keywordRules(true)), heuristicProfile(text, {}, keywordRules(false)), text);
  }
});

/**
 * The reference's own difficulty bands (heuristic.rs): a point estimate up to 2.0 is "simple"
 * (checklist 0.8), up to 3.0 light (0.3), from 7.0 hard (two checklist items switch on).
 */
function band(level) {
  return level <= 2 ? 'easy' : (level === 3 ? 'light' : (level <= 6 ? 'moderate' : 'hard'));
}

/** parity.json tasks with a Chinese translation: same task, same context, balanced route. */
const TRANSLATIONS = [
  [1, '你好'],
  [3, '法国的首都是什么？'],
  [4, '谢谢！这样可以了。'],
  [5, '把 utils.py 里的变量 `cnt` 重命名为 `count`'],
  [6, '我们的结算服务在生产环境高负载下会间歇性死锁。找出支付 worker 和库存锁之间竞态条件的根因，并在不停机的前提下修复它。'],
  [7, '把我们的 Express 认证中间件迁移成 JWT 刷新令牌，并更新所有调用处'],
  [9, '证明停机问题不可判定，然后给出归约的渐近复杂度。'],
  [11, '为 `parse_config` 函数编写 pytest 单元测试，覆盖空文件和无效的 YAML。'],
  [12, '用 React 和 Tailwind 做一个响应式的定价页面：三档、月付/年付切换和一个 FAQ 折叠面板，照着附件里的 Figma 设计稿做。'],
  [14, '审查这个合并请求的安全问题：它添加了 OAuth 登录并把令牌存在 localStorage 里。'],
  [15, '用 pandas 读取 sales.csv，按地区和月份汇总收入，并画出趋势图表。'],
  [16, '用 Helm 把服务部署到 Kubernetes，再加一条 GitHub Actions 流水线，用 Terraform 管理 AWS 基础设施。'],
  [17, '调研向量数据库领域的最新进展，并针对我们的延迟预算比较各个选项。'],
  [18, '写一份设计文档和路线图，包含把我们的架构迁移到事件溯源的里程碑。'],
  [21, '随便怎么弄，好看一点就行'],
  [25, '上网搜索 Rust 2027 版的最新消息并总结一下。'],
  [26, '训练一个模型'],
  [27, '一个模型训练器'],
  [28, '做一个应用'],
  [30, '修复线程池里的竞态条件：高并发下任务有时会被处理两次；添加一个回归测试。'],
];

test('the Chinese table: a Chinese task routes like its English fixture', async (t) => {
  const fx = parityFixture();
  const pool = fx.pool.map(cardModel);
  for (const [n, text] of TRANSLATIONS) {
    await t.test(`parity.json tasks[${n}] in Chinese`, () => {
      const want = fx.tasks[n].routes.balanced;
      const route = extended.routeJob(text, fx.tasks[n].context, pool, DEFAULT_PREFERENCES, []);
      assert.equal(route.category, want.category, 'same category');
      assert.equal(route.pick.cardId, want.pick, 'same card');
      assert.equal(band(route.difficulty), band(want.difficulty), `same difficulty band (${route.difficulty} vs ${want.difficulty})`);
    });
  }
});

test('known limit: the reference counts words by whitespace, so unspaced Chinese reads as short', (t) => {
  // This is the reference's own rule (heuristic.rs: `words < 8 && !codey` is a vague request;
  // success.rs counts words with Unicode \w+), kept as it is because it is not a keyword list.
  // Chinese is not spaced, so a Chinese sentence is a handful of "words": the request is
  // marked vague and its difficulty is mixed toward the population prior. The category and
  // usually the band survive; the card can move.
  const fx = parityFixture();
  const pool = fx.pool.map(cardModel);
  const cases = [
    [0, '修复 README.md 里的拼写错误：recieve 应为 receive。'],
    [10, '计算 x^2 * e^x dx 的积分并验证导数。'],
    [13, '给新的 CLI 参数写文档，更新 README 并添加一条变更记录。'],
    [29, '修复 README.md 里的拼写错误 recieve'],
  ];
  const notes = [];
  for (const [n, text] of cases) {
    const task = fx.tasks[n];
    const english = extended.profile(task.text, task.context);
    const chinese = extended.profile(text, task.context);
    const route = extended.routeJob(text, task.context, pool, DEFAULT_PREFERENCES, []);
    const want = task.routes.balanced;
    assert.equal(route.category, want.category, `tasks[${n}] keeps its category`);
    if (nWords(task.text) >= 8) assert.equal(english.flags[FLAG_AMBIGUOUS_SPEC], 0.15, `tasks[${n}] English is not short`);
    assert.equal(chinese.flags[FLAG_AMBIGUOUS_SPEC], 0.7, `tasks[${n}] Chinese reads as vague`);
    assert.ok(nWords(text) < nWords(task.text), `tasks[${n}] fewer word runs in Chinese`);
    notes.push(`tasks[${n}]: English ${want.pick} at ${want.difficulty}, Chinese ${route.pick.cardId} at ${route.difficulty}`);
  }
  t.diagnostic(`the card or the level moves where the English fixture is not short: ${notes.join('; ')}`);
});
/* @@FIXTURE-BEGIN@@ */
/* ------------------------------------------------------------------------- parity.json (transcribed)
 * panda_router/data/parity.json of pandacode 0.3.100, heuristic half only: per task the
 * profile Python's HeuristicProfiler produced and the routes for the four mode settings plus
 * two escalations from balanced. A script copied the values; nothing here is rounded by hand.
 * Field names are camelCase for route fields, as the reference serializes them.
 * ranking rows are [id, p, p_lo, cost, exp_cost, latency] (tests.rs FixtureRow).
 */

/** sha256 of the reference tables the port embeds (see the data test for the projection). */
function dataDigests() {
  return {
  "cards": "07bb26a03bd3eea2b8cead60b56eed7dcefd71d06870750548857d7a667fbde2",
  "harness": "73cb24bd375619b7072ee079e050f88eaf183ee69c62c62e7f119135ac9ed95e",
  "head": "7abf83eeb9a4acab6d4dbe5f8e74627d2974e604885fd74731760c6da8a70115"
};
}

/** parity.json: 31 tasks over one pool. */
function parityFixture() {
  return {
    source: "PandaOrchestrator 83e408c794ef1d09b6d13b6ad8734e984f552402",
    pool: ["claude-opus-5.5","claude-sonnet-5.5","claude-haiku-5.5","codex-gpt-6-luna","codex-gpt-5.6-luna","glm-5.1","glm-4.7","grok-4.6","kimi-k3","openrouter-deepseek-v4-flash","openrouter-gemini-3.8-flash","ollama-qwen3-coder-30b","claude-fable-5","muse-wonder-1.0"],
    tasks: [
  {
    text: "Fix the typo in README.md: 'recieve' should be 'receive'.",
    context: {"repoLanguages":[],"filesInScope":null,"requiresTools":false},
    category: [0.03879260018439076,0.2866406989858508,0.03879260018439076,0.03879260018439076,0.03879260018439076,0.03879260018439076,0.03879260018439076,0.2866406989858508,0.03879260018439076,0.03879260018439076,0.03879260018439076,0.03879260018439076,0.03879260018439076],
    difficulty: [0.39546260025657315,0.39546260025657315,0.17305508228814354,0.033139216731046625,0.0027770203423402623,0.00010183447373690744,0.0000016341409993844627,1.1475276788749858e-8,3.526271553886501e-11,4.7418441763177467e-14],
    skills: [
      [0.41358655039005937,0.37440525630647814,0.1692482071555827,0.038204350993862976,0.004306338709211183,0.00024238746393011838,0.000006812691663562251,9.561673772412243e-8,6.701248463878587e-10,2.345222914530939e-12,4.0984453356856655e-15],
      [0.3910484954017483,0.37753492218814383,0.18200790517059132,0.043815722944843344,0.005267157709717422,0.0003161762705651945,0.0000094773917461589,1.4185838206104215e-7,1.0602976085283614e-9,3.957374684568039e-12,7.375528922911788e-15],
      [0.44178407533444136,0.3688814459906222,0.15380490149820697,0.03202286245572429,0.0033293291544473137,0.00017284623638456274,0.000004480946213493948,5.80077665303874e-8,3.7498091735309255e-10,1.2104275502734714e-12,1.951079845018742e-15],
      [0.48532253060001557,0.35709448754858814,0.13120260213031465,0.024071788593647947,0.0022053670552428174,0.00010089276271828418,0.0000023048663948876397,2.6292876847920813e-8,1.4977422063570856e-10,4.2603241039675014e-13,6.05138549592938e-16],
      [0.3910484954017483,0.37753492218814383,0.18200790517059132,0.043815722944843344,0.005267157709717422,0.0003161762705651945,0.0000094773917461589,1.4185838206104215e-7,1.0602976085283614e-9,3.957374684568039e-12,7.375528922911788e-15],
      [0.48532253060001557,0.35709448754858814,0.13120260213031465,0.024071788593647947,0.0022053670552428174,0.00010089276271828418,0.0000023048663948876397,2.6292876847920813e-8,1.4977422063570856e-10,4.2603241039675014e-13,6.05138549592938e-16],
      [0.48532253060001557,0.35709448754858814,0.13120260213031465,0.024071788593647947,0.0022053670552428174,0.00010089276271828418,0.0000023048663948876397,2.6292876847920813e-8,1.4977422063570856e-10,4.2603241039675014e-13,6.05138549592938e-16],
      [0.48532253060001557,0.35709448754858814,0.13120260213031465,0.024071788593647947,0.0022053670552428174,0.00010089276271828418,0.0000023048663948876397,2.6292876847920813e-8,1.4977422063570856e-10,4.2603241039675014e-13,6.05138549592938e-16],
      [0.48532253060001557,0.35709448754858814,0.13120260213031465,0.024071788593647947,0.0022053670552428174,0.00010089276271828418,0.0000023048663948876397,2.6292876847920813e-8,1.4977422063570856e-10,4.2603241039675014e-13,6.05138549592938e-16],
      [0.48532253060001557,0.35709448754858814,0.13120260213031465,0.024071788593647947,0.0022053670552428174,0.00010089276271828418,0.0000023048663948876397,2.6292876847920813e-8,1.4977422063570856e-10,4.2603241039675014e-13,6.05138549592938e-16],
    ],
    flags: [0.2689,0.03,0.05,0.15,0.15,0.1,0.05],
    checklist: [0.4806,0.1,0.0582,0.2866,0.1147,0.2689,0.05,0.03,0.05,0.05,0.05,0.0388,0.15,0.3,0.105,0.0388,0.0388,0.3603,0.0388,0.0388,0.1388,0.0388,0.8,0.1],
    outP50: 2.772,
    routes: {
      balanced: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:max_utility", difficulty: 1, category: "bugfix",
      distribution: [0.395463,0.395463,0.173055,0.033139,0.002777,0.000102,0.000002,0,0,0],
      ranking: [["claude-opus-5.5",0.4426,0.4037,0.013887,0.02752,11359.4], ["claude-haiku-5.5",0.3082,0.2481,0.000347,0.025826,4393.7], ["openrouter-gemini-3.8-flash",0.2994,0.2483,0.002864,0.028337,4743.7], ["claude-sonnet-5.5",0.2897,0.2213,0.006944,0.033331,7859.5], ["codex-gpt-6-luna",0.2401,0.1963,0.000347,0.027581,9394.5]],
      ladder: ["claude-opus-5.5","codex-gpt-6-luna","claude-sonnet-5.5"] },
      cheapest: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 1, category: "bugfix",
      distribution: [0.395463,0.395463,0.173055,0.033139,0.002777,0.000102,0.000002,0,0,0],
      ranking: [["claude-opus-5.5",0.4426,0.4037,0.013887,0.02752,11359.4], ["claude-haiku-5.5",0.3082,0.2481,0.000347,0.025826,4393.7], ["openrouter-gemini-3.8-flash",0.2994,0.2483,0.002864,0.028337,4743.7], ["claude-sonnet-5.5",0.2897,0.2213,0.006944,0.033331,7859.5], ["codex-gpt-6-luna",0.2401,0.1963,0.000347,0.027581,9394.5]],
      ladder: ["claude-opus-5.5","codex-gpt-6-luna","claude-sonnet-5.5"] },
      cheapest75: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 1, category: "bugfix",
      distribution: [0.395463,0.395463,0.173055,0.033139,0.002777,0.000102,0.000002,0,0,0],
      ranking: [["claude-opus-5.5",0.4426,0.4037,0.013887,0.02752,11359.4], ["claude-haiku-5.5",0.3082,0.2481,0.000347,0.025826,4393.7], ["openrouter-gemini-3.8-flash",0.2994,0.2483,0.002864,0.028337,4743.7], ["claude-sonnet-5.5",0.2897,0.2213,0.006944,0.033331,7859.5], ["codex-gpt-6-luna",0.2401,0.1963,0.000347,0.027581,9394.5]],
      ladder: ["claude-opus-5.5","codex-gpt-6-luna","claude-sonnet-5.5"] },
      quality: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:max_quality", difficulty: 1, category: "bugfix",
      distribution: [0.395463,0.395463,0.173055,0.033139,0.002777,0.000102,0.000002,0,0,0],
      ranking: [["claude-opus-5.5",0.4426,0.4037,0.013887,0.02752,11359.4], ["claude-haiku-5.5",0.3082,0.2481,0.000347,0.025826,4393.7], ["openrouter-gemini-3.8-flash",0.2994,0.2483,0.002864,0.028337,4743.7], ["claude-sonnet-5.5",0.2897,0.2213,0.006944,0.033331,7859.5], ["codex-gpt-6-luna",0.2401,0.1963,0.000347,0.027581,9394.5]],
      ladder: ["claude-opus-5.5","codex-gpt-6-luna","claude-sonnet-5.5"] },
      escalate: [
        { failed: "claude-opus-5.5", pick: "claude-fable-5", decidedBy: "escalation:strongest_left", difficulty: 3, category: "bugfix",
      distribution: [0.061985,0.227418,0.365026,0.256135,0.078364,0.010372,0.0007,0,0,0],
      ranking: [["claude-fable-5",0.1512,0.1275,0.034718,0.058226,10759.4], ["claude-sonnet-5.5",0.3249,0.2658,0.006944,0.021882,7859.5], ["claude-haiku-5.5",0.2968,0.259,0.000347,0.020314,4393.7], ["codex-gpt-6-luna",0.228,0.1998,0.000347,0.021908,9394.5], ["openrouter-gemini-3.8-flash",0.2205,0.1742,0.002864,0.025114,4743.7]],
      ladder: ["codex-gpt-6-luna","claude-sonnet-5.5","grok-4.6"] },
        { failed: "claude-fable-5", pick: "muse-wonder-1.0", decidedBy: "escalation:strongest_left", difficulty: 5, category: "bugfix",
      distribution: [0.002192,0.02669,0.14208,0.329812,0.331081,0.140094,0.02805,0,0,0],
      ranking: [["muse-wonder-1.0",0.1041,0.0841,0.013887,0.038565,10759.4], ["claude-sonnet-5.5",0.2582,0.2084,0.006944,0.023051,7859.5], ["claude-haiku-5.5",0.2103,0.1751,0.000347,0.022573,4393.7], ["codex-gpt-6-luna",0.1583,0.1269,0.000347,0.023871,9394.5], ["openrouter-gemini-3.8-flash",0.156,0.1158,0.002864,0.026688,4743.7]],
      ladder: ["codex-gpt-6-luna","claude-sonnet-5.5","grok-4.6"] },
      ],
    },
  },
  {
    text: "hi",
    context: {"repoLanguages":[],"filesInScope":null,"requiresTools":false},
    category: [0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.38109416266726737],
    difficulty: [0.07010225187509027,0.2421662173081949,0.3660783857773686,0.2421662173081949,0.07010225187509027,0.008880334407509348,0.0004922725420170774,0.000011941553947424021,1.2676373244629106e-7,5.88854681153794e-10],
    skills: [
      [0.2769251116623408,0.37286576404651184,0.25069708730458706,0.08416909880223511,0.014111158696214925,0.001181351901404415,0.000049385846593414664,0.0000010309374857341197,1.0746542713570103e-8,5.593862885983999e-11,1.453990183761346e-13],
      [0.41879383867653064,0.3735166418282562,0.16635131518225962,0.036995519571053646,0.00410845593202745,0.00022783201166897305,0.00000630895553326684,8.723822042519947e-8,6.023691741001332e-10,2.0769464055601533e-12,3.575974808726034e-15],
      [0.21930569633384156,0.3542536614936753,0.28574944323397933,0.1150967466153666,0.02314980368883175,0.0023250815344705335,0.00011660996670797183,0.0000029203826891650632,3.652165665890336e-8,2.2806980068163434e-10,7.111999320694086e-13],
      [0.4561769252098568,0.3654083849618908,0.1461605988775989,0.029193672292206395,0.0029117477813082604,0.00014501916079607142,0.0000036066469491634056,4.479076559112827e-8,2.7776655306369227e-10,8.601575843218658e-13,1.3300951392299053e-15],
      [0.25620971467492454,0.36765797239568,0.2634504789870633,0.09426719989927004,0.01684336388868766,0.0015028085784748563,0.00006695532298650134,0.0000014896120028630417,1.654885026862304e-8,9.180558446640447e-11,2.5431793167574744e-13],
      [0.46235816442412486,0.3637862777919207,0.1429291152344242,0.02804153008682105,0.0027471939343458834,0.0001343951326851178,0.0000032831019696638657,4.0049012563890745e-8,2.439528316919175e-10,7.420386458483687e-13,1.1270775379876265e-15],
      [0.43130009011342235,0.3711371220503271,0.15947619031155758,0.03421873250211055,0.0036663894536086996,0.0001961642585061748,0.000005240922972371522,6.992013889644541e-8,4.658041974445611e-10,1.5495697256830935e-12,2.5741002562053524e-15],
      [0.4250511875064853,0.3723689786678504,0.16289672879506223,0.03558425210607824,0.0038815924242127727,0.00021143098373922062,0.000005750875148433869,7.81098596842363e-8,5.29766370544677e-10,1.7941945121459833e-12,3.0343192466699784e-15],
      [0.46235816442412486,0.3637862777919207,0.1429291152344242,0.02804153008682105,0.0027471939343458834,0.0001343951326851178,0.0000032831019696638657,4.0049012563890745e-8,2.439528316919175e-10,7.420386458483687e-13,1.1270775379876265e-15],
      [0.46235816442412486,0.3637862777919207,0.1429291152344242,0.02804153008682105,0.0027471939343458834,0.0001343951326851178,0.0000032831019696638657,4.0049012563890745e-8,2.439528316919175e-10,7.420386458483687e-13,1.1270775379876265e-15],
    ],
    flags: [0.2689,0.03,0.05,0.15,0.7,0.1,0.05],
    checklist: [0.3095,0.1,0.0774,0.0516,0.0206,0.2689,0.05,0.03,0.05,0.05,0.05,0.0516,0.15,0.3,0.49,0.0516,0.0516,0.4132,0.0516,0.0516,0.1516,0.0516,0.3,0.1],
    outP50: 2.645,
    routes: {
      balanced: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:max_utility", difficulty: 3, category: "chat_simple",
      distribution: [0.058976,0.189918,0.286148,0.202235,0.083106,0.047964,0.046134,0.046011,0.026306,0.013203],
      ranking: [["openrouter-gemini-3.8-flash",0.7305,0.6266,0.002234,0.011724,3743.8], ["claude-sonnet-5.5",0.7519,0.6125,0.005416,0.01403,6094.9], ["claude-haiku-5.5",0.5951,0.5054,0.000271,0.011268,3393.8], ["claude-opus-5.5",0.5761,0.5216,0.010831,0.021467,8859.5], ["grok-4.6",0.4853,0.401,0.003649,0.016967,8308.1]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","grok-4.6"] },
      cheapest: { failed: null, pick: "claude-haiku-5.5", decidedBy: "policy:cheapest_above_threshold", difficulty: 3, category: "chat_simple",
      distribution: [0.058976,0.189918,0.286148,0.202235,0.083106,0.047964,0.046134,0.046011,0.026306,0.013203],
      ranking: [["claude-haiku-5.5",0.5951,0.5054,0.000271,0.011268,3393.8], ["claude-sonnet-5.5",0.7519,0.6125,0.005416,0.01403,6094.9], ["openrouter-gemini-3.8-flash",0.7305,0.6266,0.002234,0.011724,3743.8], ["claude-opus-5.5",0.5761,0.5216,0.010831,0.021467,8859.5], ["grok-4.6",0.4853,0.401,0.003649,0.016967,8308.1]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","grok-4.6"] },
      cheapest75: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 3, category: "chat_simple",
      distribution: [0.058976,0.189918,0.286148,0.202235,0.083106,0.047964,0.046134,0.046011,0.026306,0.013203],
      ranking: [["openrouter-gemini-3.8-flash",0.7305,0.6266,0.002234,0.011724,3743.8], ["claude-sonnet-5.5",0.7519,0.6125,0.005416,0.01403,6094.9], ["claude-haiku-5.5",0.5951,0.5054,0.000271,0.011268,3393.8], ["claude-opus-5.5",0.5761,0.5216,0.010831,0.021467,8859.5], ["grok-4.6",0.4853,0.401,0.003649,0.016967,8308.1]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","grok-4.6"] },
      quality: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:max_quality", difficulty: 3, category: "chat_simple",
      distribution: [0.058976,0.189918,0.286148,0.202235,0.083106,0.047964,0.046134,0.046011,0.026306,0.013203],
      ranking: [["openrouter-gemini-3.8-flash",0.7305,0.6266,0.002234,0.011724,3743.8], ["claude-sonnet-5.5",0.7519,0.6125,0.005416,0.01403,6094.9], ["claude-haiku-5.5",0.5951,0.5054,0.000271,0.011268,3393.8], ["claude-opus-5.5",0.5761,0.5216,0.010831,0.021467,8859.5], ["grok-4.6",0.4853,0.401,0.003649,0.016967,8308.1]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","grok-4.6"] },
      escalate: [
        { failed: "openrouter-gemini-3.8-flash", pick: "claude-sonnet-5.5", decidedBy: "escalation_ladder", difficulty: 8, category: "chat_simple",
      distribution: [0.000267,0.002851,0.014211,0.032941,0.04321,0.073488,0.171862,0.304652,0.229156,0.127361],
      ranking: [["claude-sonnet-5.5",0.8323,0.7149,0.005416,0.014205,6094.9], ["claude-haiku-5.5",0.6123,0.5251,0.000271,0.012341,3393.8], ["claude-opus-5.5",0.6031,0.5502,0.010831,0.022262,8859.5], ["grok-4.6",0.5304,0.4443,0.003649,0.017773,8308.1], ["kimi-k3",0.5237,0.4376,0.008124,0.022417,13539.3]],
      ladder: ["claude-sonnet-5.5","grok-4.6","kimi-k3"] },
        { failed: "claude-sonnet-5.5", pick: "claude-opus-5.5", decidedBy: "policy:max_utility", difficulty: 9, category: "chat_simple",
      distribution: [0,0.000003,0.000055,0.000425,0.001825,0.009874,0.067386,0.2845,0.370329,0.265602],
      ranking: [["claude-opus-5.5",0.4811,0.4236,0.010831,0.024462,8859.5], ["grok-4.6",0.3745,0.2753,0.003649,0.025993,8308.1], ["kimi-k3",0.3677,0.2695,0.008124,0.030646,13539.3], ["claude-haiku-5.5",0.3471,0.2634,0.000271,0.022983,3393.8], ["glm-5.1",0.3466,0.2518,0.002643,0.025711,10831.4]],
      ladder: ["claude-opus-5.5"] },
      ],
    },
  },
  {
    text: "",
    context: {"repoLanguages":[],"filesInScope":null,"requiresTools":false},
    category: [0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.5037732659212077],
    difficulty: [0.26042241504100716,0.39367595686200485,0.26042241504100716,0.0753870541318737,0.009549796658185963,0.0005293835187891202,0.000012841792521261797,1.363200768060148e-7,6.332467008769843e-10,1.2872561938229209e-12],
    skills: [
      [0.3997656021167745,0.37646474621467807,0.17703120022997698,0.04157018182915476,0.0048743941540525795,0.000285407889553304,0.00000834483807381734,1.218362331728279e-7,8.882631031755749e-10,3.2338017503091143e-12,5.878841761825174e-15],
      [0.4696855671013764,0.36176387395190757,0.13913929102797062,0.026722740008830556,0.0025628240826931826,0.0001227335274092928,0.000002935041496359852,3.5048697668272385e-8,2.089951146284622e-10,6.223103059980141e-13,9.253040479653792e-16],
      [0.3787355893939613,0.3787355893939613,0.18912229397007563,0.047158061730467465,0.005871861130698477,0.00036509191464740524,0.000011335358607111568,1.7574174033692802e-7,1.3605709418210282e-9,5.2598586051673696e-12,1.0153915800318296e-14],
      [0.47951949381616477,0.35888283686647526,0.13412376037929807,0.025030260109401185,0.0023325535029811947,0.00010854366346505101,0.0000025222256990054468,2.9266448733491254e-8,1.6957534832024078e-10,4.906389454058291e-13,7.088721730781908e-16],
      [0.35776563026766456,0.37990912572483493,0.20145008028671993,0.053341076191906665,0.007052818573791364,0.00046566142262679784,0.000015352687809141847,2.527581609304215e-7,2.0779379008805215e-9,8.530344136202813e-12,1.7486671413529027e-14],
      [0.47951949381616477,0.35888283686647526,0.13412376037929807,0.025030260109401185,0.0023325535029811947,0.00010854366346505101,0.0000025222256990054468,2.9266448733491254e-8,1.6957534832024078e-10,4.906389454058291e-13,7.088721730781908e-16],
      [0.4746094006290453,0.3603450307763566,0.13661781922543317,0.025864421522659733,0.0024451460238906117,0.00011542860332778155,0.000002721000935471194,3.202952891558079e-8,1.8826908897260122e-10,5.526040973900832e-13,8.09945487640396e-16],
      [0.47951949381616477,0.35888283686647526,0.13412376037929807,0.025030260109401185,0.0023325535029811947,0.00010854366346505101,0.0000025222256990054468,2.9266448733491254e-8,1.6957534832024078e-10,4.906389454058291e-13,7.088721730781908e-16],
      [0.47951949381616477,0.35888283686647526,0.13412376037929807,0.025030260109401185,0.0023325535029811947,0.00010854366346505101,0.0000025222256990054468,2.9266448733491254e-8,1.6957534832024078e-10,4.906389454058291e-13,7.088721730781908e-16],
      [0.47951949381616477,0.35888283686647526,0.13412376037929807,0.025030260109401185,0.0023325535029811947,0.00010854366346505101,0.0000025222256990054468,2.9266448733491254e-8,1.6957534832024078e-10,4.906389454058291e-13,7.088721730781908e-16],
    ],
    flags: [0.2689,0.03,0.05,0.15,0.7,0.1,0.05],
    checklist: [0.2481,0.1,0.062,0.0414,0.0165,0.2689,0.05,0.03,0.05,0.05,0.05,0.0414,0.15,0.3,0.49,0.0414,0.0414,0.4899,0.0414,0.0414,0.1414,0.0414,0.8,0.1],
    outP50: 2.465,
    routes: {
      balanced: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:max_utility", difficulty: 2, category: "chat_simple",
      distribution: [0.196006,0.299005,0.210075,0.082154,0.039508,0.041951,0.045789,0.046003,0.026306,0.013203],
      ranking: [["openrouter-gemini-3.8-flash",0.6682,0.5662,0.001616,0.013689,2745], ["claude-sonnet-5.5",0.6449,0.4796,0.003917,0.015166,4332.3], ["claude-opus-5.5",0.5512,0.497,0.007835,0.018708,6362.4], ["claude-haiku-5.5",0.5118,0.4262,0.000196,0.0126,2395], ["grok-4.6",0.4303,0.3508,0.00275,0.016784,6167.8]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      cheapest: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:cheapest_above_threshold", difficulty: 2, category: "chat_simple",
      distribution: [0.196006,0.299005,0.210075,0.082154,0.039508,0.041951,0.045789,0.046003,0.026306,0.013203],
      ranking: [["openrouter-gemini-3.8-flash",0.6682,0.5662,0.001616,0.013689,2745], ["claude-sonnet-5.5",0.6449,0.4796,0.003917,0.015166,4332.3], ["claude-opus-5.5",0.5512,0.497,0.007835,0.018708,6362.4], ["claude-haiku-5.5",0.5118,0.4262,0.000196,0.0126,2395], ["grok-4.6",0.4303,0.3508,0.00275,0.016784,6167.8]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      cheapest75: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 2, category: "chat_simple",
      distribution: [0.196006,0.299005,0.210075,0.082154,0.039508,0.041951,0.045789,0.046003,0.026306,0.013203],
      ranking: [["openrouter-gemini-3.8-flash",0.6682,0.5662,0.001616,0.013689,2745], ["claude-sonnet-5.5",0.6449,0.4796,0.003917,0.015166,4332.3], ["claude-opus-5.5",0.5512,0.497,0.007835,0.018708,6362.4], ["claude-haiku-5.5",0.5118,0.4262,0.000196,0.0126,2395], ["grok-4.6",0.4303,0.3508,0.00275,0.016784,6167.8]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      quality: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:max_quality", difficulty: 2, category: "chat_simple",
      distribution: [0.196006,0.299005,0.210075,0.082154,0.039508,0.041951,0.045789,0.046003,0.026306,0.013203],
      ranking: [["openrouter-gemini-3.8-flash",0.6682,0.5662,0.001616,0.013689,2745], ["claude-sonnet-5.5",0.6449,0.4796,0.003917,0.015166,4332.3], ["claude-opus-5.5",0.5512,0.497,0.007835,0.018708,6362.4], ["claude-haiku-5.5",0.5118,0.4262,0.000196,0.0126,2395], ["grok-4.6",0.4303,0.3508,0.00275,0.016784,6167.8]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      escalate: [
        { failed: "openrouter-gemini-3.8-flash", pick: "claude-sonnet-5.5", decidedBy: "escalation_ladder", difficulty: 8, category: "chat_simple",
      distribution: [0.000933,0.004718,0.010966,0.014067,0.021603,0.067672,0.179986,0.322217,0.242802,0.135037],
      ranking: [["claude-sonnet-5.5",0.8341,0.7141,0.003917,0.011875,4332.3], ["claude-haiku-5.5",0.6178,0.5311,0.000196,0.011412,2395], ["claude-opus-5.5",0.6169,0.5658,0.007835,0.018219,6362.4], ["grok-4.6",0.5438,0.4624,0.00275,0.015609,6167.8], ["kimi-k3",0.5371,0.4557,0.005876,0.018894,9793.6]],
      ladder: ["claude-sonnet-5.5","grok-4.6","kimi-k3"] },
        { failed: "claude-sonnet-5.5", pick: "claude-opus-5.5", decidedBy: "policy:max_utility", difficulty: 9, category: "chat_simple",
      distribution: [0,0.000005,0.000041,0.000173,0.00087,0.008666,0.06719,0.2858,0.371409,0.265846],
      ranking: [["claude-opus-5.5",0.4919,0.4377,0.007835,0.020627,6362.4], ["grok-4.6",0.387,0.3062,0.00275,0.022063,6167.8], ["kimi-k3",0.3802,0.3,0.005876,0.02536,9793.6], ["glm-5.1",0.3585,0.2809,0.001984,0.022,7834.9], ["claude-haiku-5.5",0.3477,0.2673,0.000196,0.020589,2395]],
      ladder: ["claude-opus-5.5"] },
      ],
    },
  },
  {
    text: "What's the capital of France?",
    context: {"repoLanguages":[],"filesInScope":null,"requiresTools":false},
    category: [0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.38109416266726737],
    difficulty: [0.07010225187509027,0.2421662173081949,0.3660783857773686,0.2421662173081949,0.07010225187509027,0.008880334407509348,0.0004922725420170774,0.000011941553947424021,1.2676373244629106e-7,5.88854681153794e-10],
    skills: [
      [0.2769251116623408,0.37286576404651184,0.25069708730458706,0.08416909880223511,0.014111158696214925,0.001181351901404415,0.000049385846593414664,0.0000010309374857341197,1.0746542713570103e-8,5.593862885983999e-11,1.453990183761346e-13],
      [0.41879383867653064,0.3735166418282562,0.16635131518225962,0.036995519571053646,0.00410845593202745,0.00022783201166897305,0.00000630895553326684,8.723822042519947e-8,6.023691741001332e-10,2.0769464055601533e-12,3.575974808726034e-15],
      [0.21930569633384156,0.3542536614936753,0.28574944323397933,0.1150967466153666,0.02314980368883175,0.0023250815344705335,0.00011660996670797183,0.0000029203826891650632,3.652165665890336e-8,2.2806980068163434e-10,7.111999320694086e-13],
      [0.4561769252098568,0.3654083849618908,0.1461605988775989,0.029193672292206395,0.0029117477813082604,0.00014501916079607142,0.0000036066469491634056,4.479076559112827e-8,2.7776655306369227e-10,8.601575843218658e-13,1.3300951392299053e-15],
      [0.25620971467492454,0.36765797239568,0.2634504789870633,0.09426719989927004,0.01684336388868766,0.0015028085784748563,0.00006695532298650134,0.0000014896120028630417,1.654885026862304e-8,9.180558446640447e-11,2.5431793167574744e-13],
      [0.46235816442412486,0.3637862777919207,0.1429291152344242,0.02804153008682105,0.0027471939343458834,0.0001343951326851178,0.0000032831019696638657,4.0049012563890745e-8,2.439528316919175e-10,7.420386458483687e-13,1.1270775379876265e-15],
      [0.43130009011342235,0.3711371220503271,0.15947619031155758,0.03421873250211055,0.0036663894536086996,0.0001961642585061748,0.000005240922972371522,6.992013889644541e-8,4.658041974445611e-10,1.5495697256830935e-12,2.5741002562053524e-15],
      [0.4250511875064853,0.3723689786678504,0.16289672879506223,0.03558425210607824,0.0038815924242127727,0.00021143098373922062,0.000005750875148433869,7.81098596842363e-8,5.29766370544677e-10,1.7941945121459833e-12,3.0343192466699784e-15],
      [0.46235816442412486,0.3637862777919207,0.1429291152344242,0.02804153008682105,0.0027471939343458834,0.0001343951326851178,0.0000032831019696638657,4.0049012563890745e-8,2.439528316919175e-10,7.420386458483687e-13,1.1270775379876265e-15],
      [0.46235816442412486,0.3637862777919207,0.1429291152344242,0.02804153008682105,0.0027471939343458834,0.0001343951326851178,0.0000032831019696638657,4.0049012563890745e-8,2.439528316919175e-10,7.420386458483687e-13,1.1270775379876265e-15],
    ],
    flags: [0.2689,0.03,0.05,0.15,0.7,0.1,0.05],
    checklist: [0.3095,0.1,0.0774,0.0516,0.0206,0.2689,0.05,0.03,0.05,0.05,0.05,0.0516,0.15,0.3,0.49,0.0516,0.0516,0.4132,0.0516,0.0516,0.1516,0.0516,0.3,0.1],
    outP50: 2.645,
    routes: {
      balanced: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:max_utility", difficulty: 3, category: "chat_simple",
      distribution: [0.063426,0.210817,0.31812,0.218208,0.077904,0.032331,0.027877,0.027611,0.015784,0.007922],
      ranking: [["openrouter-gemini-3.8-flash",0.6907,0.6085,0.00224,0.012196,3743.8], ["claude-sonnet-5.5",0.7118,0.6026,0.00543,0.014268,6094.9], ["claude-haiku-5.5",0.5805,0.5098,0.000271,0.011172,3393.8], ["claude-opus-5.5",0.5614,0.5214,0.010859,0.021504,8859.5], ["grok-4.6",0.4634,0.3982,0.003663,0.017046,8308.1]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","grok-4.6"] },
      cheapest: { failed: null, pick: "claude-haiku-5.5", decidedBy: "policy:cheapest_above_threshold", difficulty: 3, category: "chat_simple",
      distribution: [0.063426,0.210817,0.31812,0.218208,0.077904,0.032331,0.027877,0.027611,0.015784,0.007922],
      ranking: [["claude-haiku-5.5",0.5805,0.5098,0.000271,0.011172,3393.8], ["claude-sonnet-5.5",0.7118,0.6026,0.00543,0.014268,6094.9], ["openrouter-gemini-3.8-flash",0.6907,0.6085,0.00224,0.012196,3743.8], ["claude-opus-5.5",0.5614,0.5214,0.010859,0.021504,8859.5], ["grok-4.6",0.4634,0.3982,0.003663,0.017046,8308.1]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","grok-4.6"] },
      cheapest75: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 3, category: "chat_simple",
      distribution: [0.063426,0.210817,0.31812,0.218208,0.077904,0.032331,0.027877,0.027611,0.015784,0.007922],
      ranking: [["openrouter-gemini-3.8-flash",0.6907,0.6085,0.00224,0.012196,3743.8], ["claude-sonnet-5.5",0.7118,0.6026,0.00543,0.014268,6094.9], ["claude-haiku-5.5",0.5805,0.5098,0.000271,0.011172,3393.8], ["claude-opus-5.5",0.5614,0.5214,0.010859,0.021504,8859.5], ["grok-4.6",0.4634,0.3982,0.003663,0.017046,8308.1]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","grok-4.6"] },
      quality: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:max_quality", difficulty: 3, category: "chat_simple",
      distribution: [0.063426,0.210817,0.31812,0.218208,0.077904,0.032331,0.027877,0.027611,0.015784,0.007922],
      ranking: [["openrouter-gemini-3.8-flash",0.6907,0.6085,0.00224,0.012196,3743.8], ["claude-sonnet-5.5",0.7118,0.6026,0.00543,0.014268,6094.9], ["claude-haiku-5.5",0.5805,0.5098,0.000271,0.011172,3393.8], ["claude-opus-5.5",0.5614,0.5214,0.010859,0.021504,8859.5], ["grok-4.6",0.4634,0.3982,0.003663,0.017046,8308.1]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","grok-4.6"] },
      escalate: [
        { failed: "openrouter-gemini-3.8-flash", pick: "claude-sonnet-5.5", decidedBy: "escalation_ladder", difficulty: 8, category: "chat_simple",
      distribution: [0.000445,0.004904,0.024478,0.055069,0.062758,0.07675,0.160902,0.283258,0.213034,0.118401],
      ranking: [["claude-sonnet-5.5",0.8054,0.7125,0.00543,0.014301,6094.9], ["claude-haiku-5.5",0.5975,0.5325,0.000271,0.01216,3393.8], ["claude-opus-5.5",0.5901,0.5519,0.010859,0.022253,8859.5], ["grok-4.6",0.51,0.4449,0.003663,0.017779,8308.1], ["kimi-k3",0.5032,0.4382,0.008145,0.022431,13539.3]],
      ladder: ["claude-sonnet-5.5","grok-4.6","kimi-k3"] },
        { failed: "claude-sonnet-5.5", pick: "claude-opus-5.5", decidedBy: "policy:max_utility", difficulty: 9, category: "chat_simple",
      distribution: [0,0.000006,0.000102,0.000761,0.002843,0.011058,0.06765,0.283646,0.369166,0.264768],
      ranking: [["claude-opus-5.5",0.4725,0.4291,0.010859,0.022432,8859.5], ["grok-4.6",0.3619,0.2724,0.003663,0.026117,8308.1], ["kimi-k3",0.3552,0.2666,0.008145,0.030775,13539.3], ["claude-haiku-5.5",0.3388,0.2745,0.000271,0.022659,3393.8], ["glm-5.1",0.3344,0.2491,0.002653,0.025826,10831.4]],
      ladder: ["claude-opus-5.5"] },
      ],
    },
  },
  {
    text: "Thanks! That worked.",
    context: {"repoLanguages":[],"filesInScope":null,"requiresTools":false},
    category: [0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.38109416266726737],
    difficulty: [0.07010225187509027,0.2421662173081949,0.3660783857773686,0.2421662173081949,0.07010225187509027,0.008880334407509348,0.0004922725420170774,0.000011941553947424021,1.2676373244629106e-7,5.88854681153794e-10],
    skills: [
      [0.2769251116623408,0.37286576404651184,0.25069708730458706,0.08416909880223511,0.014111158696214925,0.001181351901404415,0.000049385846593414664,0.0000010309374857341197,1.0746542713570103e-8,5.593862885983999e-11,1.453990183761346e-13],
      [0.41879383867653064,0.3735166418282562,0.16635131518225962,0.036995519571053646,0.00410845593202745,0.00022783201166897305,0.00000630895553326684,8.723822042519947e-8,6.023691741001332e-10,2.0769464055601533e-12,3.575974808726034e-15],
      [0.21930569633384156,0.3542536614936753,0.28574944323397933,0.1150967466153666,0.02314980368883175,0.0023250815344705335,0.00011660996670797183,0.0000029203826891650632,3.652165665890336e-8,2.2806980068163434e-10,7.111999320694086e-13],
      [0.4561769252098568,0.3654083849618908,0.1461605988775989,0.029193672292206395,0.0029117477813082604,0.00014501916079607142,0.0000036066469491634056,4.479076559112827e-8,2.7776655306369227e-10,8.601575843218658e-13,1.3300951392299053e-15],
      [0.25620971467492454,0.36765797239568,0.2634504789870633,0.09426719989927004,0.01684336388868766,0.0015028085784748563,0.00006695532298650134,0.0000014896120028630417,1.654885026862304e-8,9.180558446640447e-11,2.5431793167574744e-13],
      [0.46235816442412486,0.3637862777919207,0.1429291152344242,0.02804153008682105,0.0027471939343458834,0.0001343951326851178,0.0000032831019696638657,4.0049012563890745e-8,2.439528316919175e-10,7.420386458483687e-13,1.1270775379876265e-15],
      [0.43130009011342235,0.3711371220503271,0.15947619031155758,0.03421873250211055,0.0036663894536086996,0.0001961642585061748,0.000005240922972371522,6.992013889644541e-8,4.658041974445611e-10,1.5495697256830935e-12,2.5741002562053524e-15],
      [0.4250511875064853,0.3723689786678504,0.16289672879506223,0.03558425210607824,0.0038815924242127727,0.00021143098373922062,0.000005750875148433869,7.81098596842363e-8,5.29766370544677e-10,1.7941945121459833e-12,3.0343192466699784e-15],
      [0.46235816442412486,0.3637862777919207,0.1429291152344242,0.02804153008682105,0.0027471939343458834,0.0001343951326851178,0.0000032831019696638657,4.0049012563890745e-8,2.439528316919175e-10,7.420386458483687e-13,1.1270775379876265e-15],
      [0.46235816442412486,0.3637862777919207,0.1429291152344242,0.02804153008682105,0.0027471939343458834,0.0001343951326851178,0.0000032831019696638657,4.0049012563890745e-8,2.439528316919175e-10,7.420386458483687e-13,1.1270775379876265e-15],
    ],
    flags: [0.2689,0.03,0.05,0.15,0.7,0.1,0.05],
    checklist: [0.3095,0.1,0.0774,0.0516,0.0206,0.2689,0.05,0.03,0.05,0.05,0.05,0.0516,0.15,0.3,0.49,0.0516,0.0516,0.4132,0.0516,0.0516,0.1516,0.0516,0.3,0.1],
    outP50: 2.645,
    routes: {
      balanced: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:max_utility", difficulty: 3, category: "chat_simple",
      distribution: [0.060088,0.195142,0.294141,0.206228,0.081806,0.044056,0.04157,0.041411,0.023675,0.011883],
      ranking: [["openrouter-gemini-3.8-flash",0.714,0.6146,0.002238,0.012036,3743.8], ["claude-sonnet-5.5",0.7394,0.6081,0.005426,0.01414,6094.9], ["claude-haiku-5.5",0.5912,0.5062,0.000271,0.011251,3393.8], ["claude-opus-5.5",0.5687,0.5182,0.010851,0.021565,8859.5], ["grok-4.6",0.4775,0.397,0.003659,0.017069,8308.1]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","grok-4.6"] },
      cheapest: { failed: null, pick: "claude-haiku-5.5", decidedBy: "policy:cheapest_above_threshold", difficulty: 3, category: "chat_simple",
      distribution: [0.060088,0.195142,0.294141,0.206228,0.081806,0.044056,0.04157,0.041411,0.023675,0.011883],
      ranking: [["claude-haiku-5.5",0.5912,0.5062,0.000271,0.011251,3393.8], ["claude-sonnet-5.5",0.7394,0.6081,0.005426,0.01414,6094.9], ["openrouter-gemini-3.8-flash",0.714,0.6146,0.002238,0.012036,3743.8], ["claude-opus-5.5",0.5687,0.5182,0.010851,0.021565,8859.5], ["grok-4.6",0.4775,0.397,0.003659,0.017069,8308.1]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","grok-4.6"] },
      cheapest75: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 3, category: "chat_simple",
      distribution: [0.060088,0.195142,0.294141,0.206228,0.081806,0.044056,0.04157,0.041411,0.023675,0.011883],
      ranking: [["openrouter-gemini-3.8-flash",0.714,0.6146,0.002238,0.012036,3743.8], ["claude-sonnet-5.5",0.7394,0.6081,0.005426,0.01414,6094.9], ["claude-haiku-5.5",0.5912,0.5062,0.000271,0.011251,3393.8], ["claude-opus-5.5",0.5687,0.5182,0.010851,0.021565,8859.5], ["grok-4.6",0.4775,0.397,0.003659,0.017069,8308.1]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","grok-4.6"] },
      quality: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:max_quality", difficulty: 3, category: "chat_simple",
      distribution: [0.060088,0.195142,0.294141,0.206228,0.081806,0.044056,0.04157,0.041411,0.023675,0.011883],
      ranking: [["openrouter-gemini-3.8-flash",0.714,0.6146,0.002238,0.012036,3743.8], ["claude-sonnet-5.5",0.7394,0.6081,0.005426,0.01414,6094.9], ["claude-haiku-5.5",0.5912,0.5062,0.000271,0.011251,3393.8], ["claude-opus-5.5",0.5687,0.5182,0.010851,0.021565,8859.5], ["grok-4.6",0.4775,0.397,0.003659,0.017069,8308.1]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","grok-4.6"] },
      escalate: [
        { failed: "openrouter-gemini-3.8-flash", pick: "claude-sonnet-5.5", decidedBy: "escalation_ladder", difficulty: 8, category: "chat_simple",
      distribution: [0.000298,0.003215,0.016029,0.036859,0.046671,0.074066,0.169923,0.300864,0.226297,0.125778],
      ranking: [["claude-sonnet-5.5",0.8246,0.7136,0.005426,0.014263,6094.9], ["claude-haiku-5.5",0.6092,0.5277,0.000271,0.012281,3393.8], ["claude-opus-5.5",0.5968,0.548,0.010851,0.022343,8859.5], ["grok-4.6",0.5241,0.4418,0.003659,0.017851,8308.1], ["kimi-k3",0.5173,0.4352,0.008139,0.0225,13539.3]],
      ladder: ["claude-sonnet-5.5","grok-4.6","kimi-k3"] },
        { failed: "claude-sonnet-5.5", pick: "claude-opus-5.5", decidedBy: "policy:max_utility", difficulty: 9, category: "chat_simple",
      distribution: [0,0.000004,0.000063,0.000481,0.001995,0.010072,0.06743,0.284357,0.370127,0.26547],
      ranking: [["claude-opus-5.5",0.4755,0.422,0.010851,0.024526,8859.5], ["grok-4.6",0.368,0.2705,0.003659,0.026166,8308.1], ["kimi-k3",0.3613,0.2647,0.008139,0.030822,13539.3], ["claude-haiku-5.5",0.3451,0.2664,0.000271,0.022905,3393.8], ["glm-5.1",0.3403,0.2472,0.00265,0.025873,10831.4]],
      ladder: ["claude-opus-5.5"] },
      ],
    },
  },
  {
    text: "Rename the variable `cnt` to `count` in utils.py",
    context: {"repoLanguages":["python"],"filesInScope":1,"requiresTools":false},
    category: [0.05331361286933106,0.05331361286933106,0.3939372763281583,0.05331361286933106,0.05331361286933106,0.05331361286933106,0.05331361286933106,0.05331361286933106,0.05331361286933106,0.05331361286933106,0.05331361286933106,0.05331361286933106,0.019612982109200126],
    difficulty: [0.39546260025657315,0.39546260025657315,0.17305508228814354,0.033139216731046625,0.0027770203423402623,0.00010183447373690744,0.0000016341409993844627,1.1475276788749858e-8,3.526271553886501e-11,4.7418441763177467e-14],
    skills: [
      [0.2994973687067458,0.3768471921426215,0.23677953649759706,0.07428988023781559,0.011639163264679486,0.0009105849579668997,0.00003557343420986533,6.939652512776854e-7,6.760148960844727e-9,3.288375597136027e-11,7.987542414990865e-14],
      [0.4738371282555241,0.3605707215220745,0.13701194770683228,0.025997586453319305,0.0024632825588597317,0.00011654725318434993,0.0000027535721643379653,3.248609372014241e-8,1.9138378210249974e-10,5.630142440956291e-13,8.270661415100271e-16],
      [0.46110972628320873,0.36412012875088007,0.14357925715170455,0.02827127052109613,0.002779748856773645,0.00013648106541910902,0.0000033461534842956192,4.0966222651529924e-8,2.5044513181328544e-10,7.645499727951084e-13,1.1654825350742909e-15],
      [0.4801676948601854,0.3586863028807609,0.13379603923189343,0.02492173831729547,0.002318035141910375,0.00010766345427290236,0.000002497026856124311,2.8919096923597513e-8,1.6724488726919134e-10,4.829782607106626e-13,6.964804430453474e-16],
      [0.4778415444166917,0.3593878023737618,0.1349737675192813,0.02531290666237297,0.0023705071782025703,0.00011085292105257706,0.000002588568238801232,3.0184132911816075e-8,1.757536692825987e-10,5.110185986760725e-13,7.419516798608531e-16],
      [0.4801676948601854,0.3586863028807609,0.13379603923189343,0.02492173831729547,0.002318035141910375,0.00010766345427290236,0.000002497026856124311,2.8919096923597513e-8,1.6724488726919134e-10,4.829782607106626e-13,6.964804430453474e-16],
      [0.4801676948601854,0.3586863028807609,0.13379603923189343,0.02492173831729547,0.002318035141910375,0.00010766345427290236,0.000002497026856124311,2.8919096923597513e-8,1.6724488726919134e-10,4.829782607106626e-13,6.964804430453474e-16],
      [0.4801676948601854,0.3586863028807609,0.13379603923189343,0.02492173831729547,0.002318035141910375,0.00010766345427290236,0.000002497026856124311,2.8919096923597513e-8,1.6724488726919134e-10,4.829782607106626e-13,6.964804430453474e-16],
      [0.4801676948601854,0.3586863028807609,0.13379603923189343,0.02492173831729547,0.002318035141910375,0.00010766345427290236,0.000002497026856124311,2.8919096923597513e-8,1.6724488726919134e-10,4.829782607106626e-13,6.964804430453474e-16],
      [0.4801676948601854,0.3586863028807609,0.13379603923189343,0.02492173831729547,0.002318035141910375,0.00010766345427290236,0.000002497026856124311,2.8919096923597513e-8,1.6724488726919134e-10,4.829782607106626e-13,6.964804430453474e-16],
    ],
    flags: [0.5,0.03,0.05,0.15,0.15,0.1,0.05],
    checklist: [0.9605,0.1,0.08,0.0533,0.0213,0.5,0.05,0.03,0.05,0.05,0.05,0.0533,0.15,0.3,0.105,0.0533,0.0533,0.1276,0.0533,0.0533,0.1533,0.0533,0.8,0.1],
    outP50: 2.917,
    routes: {
      balanced: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:max_utility", difficulty: 1, category: "refactor",
      distribution: [0.395463,0.395463,0.173055,0.033139,0.002777,0.000102,0.000002,0,0,0],
      ranking: [["claude-opus-5.5",0.4201,0.3829,0.018569,0.031198,15267.3], ["claude-haiku-5.5",0.2512,0.197,0.000464,0.031436,5956.9], ["claude-sonnet-5.5",0.1802,0.1208,0.009284,0.043193,10618.1], ["codex-gpt-6-luna",0.1734,0.1316,0.000464,0.033959,12325.5], ["openrouter-gemini-3.8-flash",0.1682,0.1209,0.00383,0.037737,6306.9]],
      ladder: ["claude-opus-5.5","claude-haiku-5.5","codex-gpt-6-luna"] },
      cheapest: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 1, category: "refactor",
      distribution: [0.395463,0.395463,0.173055,0.033139,0.002777,0.000102,0.000002,0,0,0],
      ranking: [["claude-opus-5.5",0.4201,0.3829,0.018569,0.031198,15267.3], ["claude-haiku-5.5",0.2512,0.197,0.000464,0.031436,5956.9], ["claude-sonnet-5.5",0.1802,0.1208,0.009284,0.043193,10618.1], ["codex-gpt-6-luna",0.1734,0.1316,0.000464,0.033959,12325.5], ["openrouter-gemini-3.8-flash",0.1682,0.1209,0.00383,0.037737,6306.9]],
      ladder: ["claude-opus-5.5","claude-haiku-5.5","codex-gpt-6-luna"] },
      cheapest75: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 1, category: "refactor",
      distribution: [0.395463,0.395463,0.173055,0.033139,0.002777,0.000102,0.000002,0,0,0],
      ranking: [["claude-opus-5.5",0.4201,0.3829,0.018569,0.031198,15267.3], ["claude-haiku-5.5",0.2512,0.197,0.000464,0.031436,5956.9], ["claude-sonnet-5.5",0.1802,0.1208,0.009284,0.043193,10618.1], ["codex-gpt-6-luna",0.1734,0.1316,0.000464,0.033959,12325.5], ["openrouter-gemini-3.8-flash",0.1682,0.1209,0.00383,0.037737,6306.9]],
      ladder: ["claude-opus-5.5","claude-haiku-5.5","codex-gpt-6-luna"] },
      quality: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:max_quality", difficulty: 1, category: "refactor",
      distribution: [0.395463,0.395463,0.173055,0.033139,0.002777,0.000102,0.000002,0,0,0],
      ranking: [["claude-opus-5.5",0.4201,0.3829,0.018569,0.031198,15267.3], ["claude-haiku-5.5",0.2512,0.197,0.000464,0.031436,5956.9], ["claude-sonnet-5.5",0.1802,0.1208,0.009284,0.043193,10618.1], ["codex-gpt-6-luna",0.1734,0.1316,0.000464,0.033959,12325.5], ["openrouter-gemini-3.8-flash",0.1682,0.1209,0.00383,0.037737,6306.9]],
      ladder: ["claude-opus-5.5","claude-haiku-5.5","codex-gpt-6-luna"] },
      escalate: [
        { failed: "claude-opus-5.5", pick: "claude-fable-5", decidedBy: "escalation:strongest_left", difficulty: 3, category: "refactor",
      distribution: [0.061987,0.227425,0.365034,0.256133,0.078355,0.010367,0.000699,0,0,0],
      ranking: [["claude-fable-5",0.1013,0.0745,0.046422,0.065361,14667.3], ["claude-haiku-5.5",0.2411,0.1962,0.000464,0.024003,5956.9], ["claude-sonnet-5.5",0.2059,0.1498,0.009284,0.026682,10618.1], ["codex-gpt-6-luna",0.1639,0.1347,0.000464,0.018171,12325.5], ["grok-4.6",0.1467,0.1094,0.00598,0.024206,13800.5]],
      ladder: ["codex-gpt-6-luna","claude-haiku-5.5","claude-sonnet-5.5"] },
        { failed: "claude-fable-5", pick: "muse-wonder-1.0", decidedBy: "escalation:strongest_left", difficulty: 5, category: "refactor",
      distribution: [0.002192,0.026698,0.142119,0.329885,0.331095,0.140018,0.027993,0,0,0],
      ranking: [["muse-wonder-1.0",0.073,0.0509,0.018569,0.037991,14667.3], ["claude-haiku-5.5",0.167,0.1242,0.000464,0.026111,5956.9], ["claude-sonnet-5.5",0.158,0.1106,0.009284,0.027485,10618.1], ["codex-gpt-6-luna",0.111,0.0821,0.000464,0.019248,12325.5], ["grok-4.6",0.1088,0.0768,0.00598,0.024872,13800.5]],
      ladder: ["claude-haiku-5.5","codex-gpt-6-luna","claude-sonnet-5.5"] },
      ],
    },
  },
  {
    text: "Our checkout service intermittently deadlocks under load in production. Find the root cause of the race condition between the payment worker and the inventory lock and fix it without downtime.",
    context: {"repoLanguages":["go"],"filesInScope":9,"requiresTools":false},
    category: [0.05331361286933106,0.3939372763281583,0.05331361286933106,0.05331361286933106,0.05331361286933106,0.05331361286933106,0.05331361286933106,0.05331361286933106,0.05331361286933106,0.05331361286933106,0.05331361286933106,0.05331361286933106,0.019612982109200126],
    difficulty: [1.2564793682367161e-7,0.000011836442387795126,0.0004879394765817319,0.008802168215428391,0.06948520010272208,0.2400346296686997,0.3628561024593932,0.2400346296686997,0.06948520010272208,0.008802168215428391],
    skills: [
      [0.00007370745412889905,0.0015898698879295383,0.017124518410494425,0.09210469301770924,0.24737269575513748,0.33176332430766603,0.2221833937187783,0.07430215808024197,0.01240788813742766,0.0010346677696796826,0.00004308346080675955],
      [0.0038452277045317343,0.03273501421562685,0.139158460263899,0.29540191441753616,0.31312922711441166,0.16574503067053728,0.0438090702611256,0.005782214072557519,0.0003810929424255722,0.000012542215411744951,2.0612193686399857e-7],
      [0.0010536760471897735,0.012579633367216219,0.07499554575066339,0.2232593036051078,0.33188702289432614,0.24636419293483763,0.09132117947965201,0.016903321317566385,0.0015623530944469347,0.00007210957676104794,0.0000016619322326756093],
      [0.3513320472029899,0.38004056369946637,0.2052809981099593,0.05536995333455977,0.007457721723634923,0.0005015853005103896,0.000016845737801771967,2.825152415594699e-7,2.365921541839533e-9,9.893851876432096e-12,2.066032169567032e-14],
      [0.25533132295793165,0.3674022741726011,0.26398922116409185,0.09471901193600203,0.016970503715178463,0.0015183046322948723,0.00006783123287845527,0.0000015132375664391047,1.6857420781750866e-8,9.37738507895848e-11,2.604827590830508e-13],
      [0.35777239741558503,0.37990892979424895,0.20144606214054536,0.05333897582732124,0.007052403827521461,0.00046562499160607453,0.000015351188406207335,2.527285648789244e-7,2.0776542197886445e-9,8.52901384416198e-12,1.748360467821361e-14],
      [0.2758668123792556,0.37263688726748684,0.2513499713053591,0.08466003551522071,0.014239169587127861,0.0011959072214777762,0.00005015531058268346,0.0000010503715971577731,1.098438192614665e-8,5.7360759086647384e-11,1.4957560385751661e-13],
      [0.2230173001356414,0.35586116017019087,0.2835497289495557,0.11281958358972109,0.02241539303173418,0.0022238978436430576,0.0001101767402804643,0.0000027256595819947456,3.367130270701514e-8,2.0770876992965682e-10,6.398178591188648e-13],
      [0.4095725938603864,0.37504849426013215,0.17149464898446978,0.03915798456426709,0.00446474539354797,0.0002542024164621946,0.000007227186487935731,1.0260427538521386e-7,7.273915704125842e-10,2.5750026466640074e-12,4.551910407390389e-15],
      [0.4095725938603864,0.37504849426013215,0.17149464898446978,0.03915798456426709,0.00446474539354797,0.0002542024164621946,0.000007227186487935731,1.0260427538521386e-7,7.273915704125842e-10,2.5750026466640074e-12,4.551910407390389e-15],
    ],
    flags: [0.5,0.03,0.05,0.53,0.15,0.9,0.05],
    checklist: [0.9605,0.9,0.08,0.3939,0.2758,0.5,0.05,0.03,0.05,0.8,0.05,0.0533,0.5,0.3,0.105,0.3533,0.0533,0.1276,0.0533,0.0533,0.4533,0.0533,0.05,0.7],
    outP50: 3.221,
    routes: {
      balanced: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:max_utility", difficulty: 7, category: "bugfix",
      distribution: [0,0.000012,0.000488,0.008802,0.069485,0.240035,0.362856,0.240035,0.069485,0.008802],
      ranking: [["claude-opus-5.5",0.501,0.4679,0.03546,0.055538,29223.5], ["claude-sonnet-5.5",0.4946,0.4067,0.01773,0.050634,20469.6], ["claude-haiku-5.5",0.385,0.3173,0.000887,0.03875,11539.4], ["grok-4.6",0.2744,0.2182,0.011076,0.054436,25763], ["kimi-k3",0.2672,0.212,0.026595,0.070296,44085.3]],
      ladder: ["claude-opus-5.5","claude-sonnet-5.5","grok-4.6"] },
      cheapest: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 7, category: "bugfix",
      distribution: [0,0.000012,0.000488,0.008802,0.069485,0.240035,0.362856,0.240035,0.069485,0.008802],
      ranking: [["claude-opus-5.5",0.501,0.4679,0.03546,0.055538,29223.5], ["claude-sonnet-5.5",0.4946,0.4067,0.01773,0.050634,20469.6], ["claude-haiku-5.5",0.385,0.3173,0.000887,0.03875,11539.4], ["grok-4.6",0.2744,0.2182,0.011076,0.054436,25763], ["kimi-k3",0.2672,0.212,0.026595,0.070296,44085.3]],
      ladder: ["claude-opus-5.5","claude-sonnet-5.5","grok-4.6"] },
      cheapest75: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 7, category: "bugfix",
      distribution: [0,0.000012,0.000488,0.008802,0.069485,0.240035,0.362856,0.240035,0.069485,0.008802],
      ranking: [["claude-opus-5.5",0.501,0.4679,0.03546,0.055538,29223.5], ["claude-sonnet-5.5",0.4946,0.4067,0.01773,0.050634,20469.6], ["claude-haiku-5.5",0.385,0.3173,0.000887,0.03875,11539.4], ["grok-4.6",0.2744,0.2182,0.011076,0.054436,25763], ["kimi-k3",0.2672,0.212,0.026595,0.070296,44085.3]],
      ladder: ["claude-opus-5.5","claude-sonnet-5.5","grok-4.6"] },
      quality: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:max_quality", difficulty: 7, category: "bugfix",
      distribution: [0,0.000012,0.000488,0.008802,0.069485,0.240035,0.362856,0.240035,0.069485,0.008802],
      ranking: [["claude-opus-5.5",0.501,0.4679,0.03546,0.055538,29223.5], ["claude-sonnet-5.5",0.4946,0.4067,0.01773,0.050634,20469.6], ["claude-haiku-5.5",0.385,0.3173,0.000887,0.03875,11539.4], ["grok-4.6",0.2744,0.2182,0.011076,0.054436,25763], ["kimi-k3",0.2672,0.212,0.026595,0.070296,44085.3]],
      ladder: ["claude-opus-5.5","claude-sonnet-5.5","grok-4.6"] },
      escalate: [
        { failed: "claude-opus-5.5", pick: "claude-fable-5", decidedBy: "escalation:strongest_left", difficulty: 8, category: "bugfix",
      distribution: [0,0,0.000002,0.000114,0.003279,0.040814,0.212429,0.421464,0.270253,0.051646],
      ranking: [["claude-fable-5",0.139,0.1072,0.088651,0.122335,28623.5], ["claude-sonnet-5.5",0.3965,0.3139,0.01773,0.03206,20469.6], ["claude-haiku-5.5",0.2916,0.2364,0.000887,0.029697,11539.4], ["codex-gpt-6-luna",0.2126,0.1777,0.000887,0.031913,22792.7], ["grok-4.6",0.1983,0.1555,0.011076,0.042941,25763]],
      ladder: ["codex-gpt-6-luna","claude-sonnet-5.5","claude-haiku-5.5"] },
        { failed: "claude-fable-5", pick: "muse-wonder-1.0", decidedBy: "escalation:strongest_left", difficulty: 9, category: "bugfix",
      distribution: [0,0,0,0.000001,0.000124,0.004914,0.075034,0.365643,0.437118,0.117165],
      ranking: [["muse-wonder-1.0",0.0774,0.0577,0.03546,0.071014,28623.5], ["claude-sonnet-5.5",0.2424,0.1782,0.01773,0.034894,20469.6], ["claude-haiku-5.5",0.1803,0.1397,0.000887,0.033347,11539.4], ["codex-gpt-6-luna",0.1277,0.1048,0.000887,0.034662,22792.7], ["grok-4.6",0.1151,0.0867,0.011076,0.045535,25763]],
      ladder: ["codex-gpt-6-luna","claude-haiku-5.5","claude-sonnet-5.5"] },
      ],
    },
  },
  {
    text: "Migrate our Express auth middleware to use JWT refresh tokens and update all call sites",
    context: {"repoLanguages":["typescript"],"filesInScope":12,"requiresTools":false},
    category: [0.05331361286933106,0.05331361286933106,0.3939372763281583,0.05331361286933106,0.05331361286933106,0.05331361286933106,0.05331361286933106,0.05331361286933106,0.05331361286933106,0.05331361286933106,0.05331361286933106,0.05331361286933106,0.019612982109200126],
    difficulty: [0.00048770156901211596,0.008797876489614047,0.06945132078802403,0.2399175945483438,0.36267918253878917,0.2399175945483438,0.06945132078802403,0.008797876489614047,0.00048770156901211596,0.000011830671222770508],
    skills: [
      [0.003492106261655417,0.03053410393469102,0.1333182236605252,0.2906701717005501,0.3164594184528604,0.17204505480203974,0.046706031943216736,0.006331554651291037,0.00042860216209538804,0.00001448788416355057,2.445469114498399e-7],
      [0.3130845957185067,0.3784521589978402,0.22843722927693863,0.0688540341409035,0.01036331041595669,0.0007788866014667026,0.00002923186801057921,5.47829626138783e-7,5.126737371983797e-9,2.3957595923088568e-11,5.590517493787918e-14],
      [0.18741243739284247,0.33775479399438996,0.3039563668791776,0.13659272760545102,0.030651414416238462,0.003434630895100771,0.0001921835600878197,0.000005369811071367259,7.492183188003455e-8,5.219926392580751e-10,1.8160465654867371e-12],
      [0.40309067064737686,0.3760094855677165,0.1751465007766848,0.04073903513033784,0.004731802643180964,0.0002744410776134379,0.000007948372629247371,1.149513119203888e-7,8.301493935195112e-10,2.993678701277101e-12,5.390893223430455e-15],
      [0.3388632253307529,0.3799773362430715,0.2127637113685283,0.05949000845736713,0.008306099202748149,0.0005791043225488583,0.000020161512493039423,3.505064560230014e-7,3.0428149679658654e-9,1.3190512686523109e-11,2.8553175701727026e-14],
      [0.4095725938603864,0.37504849426013215,0.17149464898446978,0.03915798456426709,0.00446474539354797,0.0002542024164621946,0.000007227186487935731,1.0260427538521386e-7,7.273915704125842e-10,2.5750026466640074e-12,4.551910407390389e-15],
      [0.10984640792869196,0.27192710932830916,0.33614430838101483,0.20749404066259222,0.06395759193351669,0.009844307913728118,0.0007566323131024303,0.000029039637421245423,5.565498941312316e-7,5.3262755329796e-9,2.5453632154018574e-11],
      [0.11522872499237853,0.27800977302544994,0.33493920078674716,0.20150160327298933,0.06053375882249497,0.009080784889674107,0.0006802299406326181,0.000025444546168592648,4.7526987174600786e-7,4.432946290950846e-9,2.06467293258742e-11],
      [0.4354375636138898,0.3702749760057394,0.15722783829336925,0.03333812219789118,0.003529875879576783,0.0001866312414431841,0.000004927377828738026,6.496119342796074e-8,4.276601013809517e-10,1.4058859282647888e-12,2.307852471495553e-15],
      [0.4354375636138898,0.3702749760057394,0.15722783829336925,0.03333812219789118,0.003529875879576783,0.0001866312414431841,0.000004927377828738026,6.496119342796074e-8,4.276601013809517e-10,1.4058859282647888e-12,2.307852471495553e-15],
    ],
    flags: [0.5,0.03,0.05,0.45,0.15,0.9,0.05],
    checklist: [0.9605,0.9,0.08,0.0533,0.0267,0.5,0.05,0.03,0.05,0.05,0.8,0.0533,0.15,0.3,0.105,0.0533,0.0533,0.1276,0.0533,0.0533,0.2533,0.0533,0.05,0.1],
    outP50: 3.197,
    routes: {
      balanced: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:max_utility", difficulty: 5, category: "refactor",
      distribution: [0.000488,0.008798,0.069451,0.239918,0.362679,0.239918,0.069451,0.008798,0.000488,0.000012],
      ranking: [["claude-opus-5.5",0.4764,0.4373,0.033564,0.054262,27733], ["claude-sonnet-5.5",0.4393,0.3316,0.016782,0.052584,19417.4], ["claude-haiku-5.5",0.3676,0.2989,0.000839,0.038391,10943.2], ["grok-4.6",0.252,0.195,0.010486,0.053602,24485.5], ["kimi-k3",0.2452,0.1894,0.025173,0.068589,41849.6]],
      ladder: ["claude-opus-5.5","claude-haiku-5.5","claude-sonnet-5.5"] },
      cheapest: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 5, category: "refactor",
      distribution: [0.000488,0.008798,0.069451,0.239918,0.362679,0.239918,0.069451,0.008798,0.000488,0.000012],
      ranking: [["claude-opus-5.5",0.4764,0.4373,0.033564,0.054262,27733], ["claude-sonnet-5.5",0.4393,0.3316,0.016782,0.052584,19417.4], ["claude-haiku-5.5",0.3676,0.2989,0.000839,0.038391,10943.2], ["grok-4.6",0.252,0.195,0.010486,0.053602,24485.5], ["kimi-k3",0.2452,0.1894,0.025173,0.068589,41849.6]],
      ladder: ["claude-opus-5.5","claude-haiku-5.5","claude-sonnet-5.5"] },
      cheapest75: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 5, category: "refactor",
      distribution: [0.000488,0.008798,0.069451,0.239918,0.362679,0.239918,0.069451,0.008798,0.000488,0.000012],
      ranking: [["claude-opus-5.5",0.4764,0.4373,0.033564,0.054262,27733], ["claude-sonnet-5.5",0.4393,0.3316,0.016782,0.052584,19417.4], ["claude-haiku-5.5",0.3676,0.2989,0.000839,0.038391,10943.2], ["grok-4.6",0.252,0.195,0.010486,0.053602,24485.5], ["kimi-k3",0.2452,0.1894,0.025173,0.068589,41849.6]],
      ladder: ["claude-opus-5.5","claude-haiku-5.5","claude-sonnet-5.5"] },
      quality: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:max_quality", difficulty: 5, category: "refactor",
      distribution: [0.000488,0.008798,0.069451,0.239918,0.362679,0.239918,0.069451,0.008798,0.000488,0.000012],
      ranking: [["claude-opus-5.5",0.4764,0.4373,0.033564,0.054262,27733], ["claude-sonnet-5.5",0.4393,0.3316,0.016782,0.052584,19417.4], ["claude-haiku-5.5",0.3676,0.2989,0.000839,0.038391,10943.2], ["grok-4.6",0.252,0.195,0.010486,0.053602,24485.5], ["kimi-k3",0.2452,0.1894,0.025173,0.068589,41849.6]],
      ladder: ["claude-opus-5.5","claude-haiku-5.5","claude-sonnet-5.5"] },
      escalate: [
        { failed: "claude-opus-5.5", pick: "claude-fable-5", decidedBy: "escalation:strongest_left", difficulty: 6, category: "refactor",
      distribution: [0.000001,0.000071,0.002057,0.026043,0.143714,0.342393,0.340683,0.128794,0.015668,0.000575],
      ranking: [["claude-fable-5",0.1128,0.0815,0.083909,0.117693,27133], ["claude-sonnet-5.5",0.2877,0.1937,0.016782,0.033584,19417.4], ["claude-haiku-5.5",0.2358,0.1816,0.000839,0.030942,10943.2], ["codex-gpt-6-luna",0.2043,0.1611,0.000839,0.031694,21674.8], ["grok-4.6",0.1624,0.1193,0.010486,0.042881,24485.5]],
      ladder: ["codex-gpt-6-luna","claude-haiku-5.5","claude-sonnet-5.5"] },
        { failed: "claude-fable-5", pick: "muse-wonder-1.0", decidedBy: "escalation:strongest_left", difficulty: 7, category: "refactor",
      distribution: [0,0,0.000023,0.000974,0.017621,0.133838,0.392612,0.367058,0.083575,0.004298],
      ranking: [["muse-wonder-1.0",0.1201,0.0895,0.033564,0.067053,27133], ["claude-sonnet-5.5",0.314,0.2213,0.016782,0.033008,19417.4], ["claude-haiku-5.5",0.2604,0.2067,0.000839,0.030017,10943.2], ["codex-gpt-6-luna",0.2079,0.1685,0.000839,0.031423,21674.8], ["grok-4.6",0.1746,0.1322,0.010486,0.042406,24485.5]],
      ladder: ["codex-gpt-6-luna","claude-haiku-5.5","claude-sonnet-5.5"] },
      ],
    },
  },
  {
    text: "Refactor the monorepo: split the `core` package into `core-domain` and `core-infra`, migrate every module across all services, keep backward compat shims, and update the build pipeline, CI/CD and docs.",
    context: {"repoLanguages":["typescript","python","rust"],"filesInScope":240,"requiresTools":false},
    category: [0.015356341886515716,0.002078254878689864,0.11346887167382315,0.002078254878689864,0.002078254878689864,0.002078254878689864,0.002078254878689864,0.015356341886515716,0.002078254878689864,0.002078254878689864,0.8384278582802422,0.002078254878689864,0.0007645472433842508],
    difficulty: [0.000011830671222770508,0.00048770156901211596,0.008797876489614047,0.06945132078802403,0.2399175945483438,0.36267918253878917,0.2399175945483438,0.06945132078802403,0.008797876489614047,0.00048770156901211596],
    skills: [
      [0.000009797471489015273,0.0003114858911370553,0.00494503490312659,0.03920188519181429,0.15518550484583218,0.30676228504592296,0.3028024499325748,0.14925311881411107,0.036736185137562126,0.0045151408737076765,0.00027711189272227433],
      [0.0005978130423437618,0.00817650808113243,0.05584405738620143,0.19045512728563668,0.32435080704268815,0.275831528876208,0.1171330468345038,0.02483828371688384,0.0026300883445371332,0.00013906751669099786,0.00000367187317385611],
      [0.4693319395296272,0.3618639327355664,0.13932116489496835,0.026785237717489013,0.002571464439493055,0.0001232741879879888,0.000002951008007139206,3.527566706892427e-8,2.1056524601524487e-10,6.276315385914959e-13,9.341775698075398e-16],
      [0.49437897098826966,0.35417489963090126,0.12670162343679894,0.022633576705010625,0.002018974385150494,0.0000899321629032894,0.0000020003494802646043,2.2217916318944963e-8,1.2322742843327918e-10,3.4128567057052903e-13,4.719927551502608e-16],
      [0.47241866382594816,0.36098220593127534,0.13773716885388976,0.0262435824418786,0.002496903143538605,0.00011862791105667093,0.0000028143537130765386,3.334088210139473e-8,1.972341450652099e-10,5.826311871230954e-13,8.594328775545163e-16],
      [0.4852399133166769,0.3571204026693126,0.13124398802383505,0.024085229241031413,0.0022071342988550153,0.0001009981328442472,0.0000023078338557089427,2.6333121623292583e-8,1.5003989779849137e-10,4.268917719020881e-13,6.065064423670476e-16],
      [0.37111241026059266,0.3792916129886252,0.19357426155599491,0.04933198521067891,0.006277925879003902,0.00039894257347071796,0.000012659343833502018,2.0059431298400156e-7,1.5872036247585129e-9,6.271238054566179e-12,1.2373157374135956e-14],
      [0.0017777817712245955,0.01860848487479223,0.09726356609337489,0.2538609922332055,0.33086312517809474,0.21533140382923197,0.06997984652835505,0.01135651841474075,0.0009202886015306134,0.000037239984052105305,7.524913975242737e-7],
      [0.49608610403113423,0.3536071961294936,0.12586116196549665,0.0223701547780574,0.001985422095794736,0.00008799202704054776,0.0000019473338087702484,2.15200905901936e-8,1.1875568148362448e-10,3.272437095251857e-13,4.502926183625683e-16],
      [0.49608610403113423,0.3536071961294936,0.12586116196549665,0.0223701547780574,0.001985422095794736,0.00008799202704054776,0.0000019473338087702484,2.15200905901936e-8,1.1875568148362448e-10,3.272437095251857e-13,4.502926183625683e-16],
    ],
    flags: [0.8808,0.03,0.7,0.19,0.15,0.9,0.05],
    checklist: [0.98,0.9,0.0164,0.0021,0.0012,0.8808,0.05,0.03,0.05,0.05,0.05,0.0021,0.15,0.3,0.105,0.0021,0.0021,0.0183,0.0021,0.8384,0.3021,0.0021,0.05,0.1],
    outP50: 3.132,
    routes: {
      balanced: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:max_utility", difficulty: 6, category: "devops_infra",
      distribution: [0.000012,0.000488,0.008798,0.069451,0.239918,0.362679,0.239918,0.069451,0.008798,0.000488],
      ranking: [["claude-opus-5.5",0.4168,0.3492,0.029304,0.051854,24086.5], ["claude-sonnet-5.5",0.3642,0.2127,0.014652,0.053469,16843.4], ["openrouter-gemini-3.8-flash",0.2837,0.1403,0.006044,0.04843,9834.6], ["claude-haiku-5.5",0.2513,0.1568,0.000733,0.042308,9484.6], ["grok-4.6",0.1968,0.1106,0.009231,0.053082,21359.8]],
      ladder: ["claude-opus-5.5","codex-gpt-6-luna","claude-sonnet-5.5"] },
      cheapest: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 6, category: "devops_infra",
      distribution: [0.000012,0.000488,0.008798,0.069451,0.239918,0.362679,0.239918,0.069451,0.008798,0.000488],
      ranking: [["claude-opus-5.5",0.4168,0.3492,0.029304,0.051854,24086.5], ["claude-sonnet-5.5",0.3642,0.2127,0.014652,0.053469,16843.4], ["openrouter-gemini-3.8-flash",0.2837,0.1403,0.006044,0.04843,9834.6], ["claude-haiku-5.5",0.2513,0.1568,0.000733,0.042308,9484.6], ["grok-4.6",0.1968,0.1106,0.009231,0.053082,21359.8]],
      ladder: ["claude-opus-5.5","codex-gpt-6-luna","claude-sonnet-5.5"] },
      cheapest75: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 6, category: "devops_infra",
      distribution: [0.000012,0.000488,0.008798,0.069451,0.239918,0.362679,0.239918,0.069451,0.008798,0.000488],
      ranking: [["claude-opus-5.5",0.4168,0.3492,0.029304,0.051854,24086.5], ["claude-sonnet-5.5",0.3642,0.2127,0.014652,0.053469,16843.4], ["openrouter-gemini-3.8-flash",0.2837,0.1403,0.006044,0.04843,9834.6], ["claude-haiku-5.5",0.2513,0.1568,0.000733,0.042308,9484.6], ["grok-4.6",0.1968,0.1106,0.009231,0.053082,21359.8]],
      ladder: ["claude-opus-5.5","codex-gpt-6-luna","claude-sonnet-5.5"] },
      quality: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:max_quality", difficulty: 6, category: "devops_infra",
      distribution: [0.000012,0.000488,0.008798,0.069451,0.239918,0.362679,0.239918,0.069451,0.008798,0.000488],
      ranking: [["claude-opus-5.5",0.4168,0.3492,0.029304,0.051854,24086.5], ["claude-sonnet-5.5",0.3642,0.2127,0.014652,0.053469,16843.4], ["openrouter-gemini-3.8-flash",0.2837,0.1403,0.006044,0.04843,9834.6], ["claude-haiku-5.5",0.2513,0.1568,0.000733,0.042308,9484.6], ["grok-4.6",0.1968,0.1106,0.009231,0.053082,21359.8]],
      ladder: ["claude-opus-5.5","codex-gpt-6-luna","claude-sonnet-5.5"] },
      escalate: [
        { failed: "claude-opus-5.5", pick: "claude-fable-5", decidedBy: "escalation:strongest_left", difficulty: 7, category: "devops_infra",
      distribution: [0,0.000001,0.000084,0.00242,0.030518,0.166102,0.377358,0.325518,0.090478,0.00752],
      ranking: [["claude-fable-5",0.1139,0.0682,0.073259,0.105548,23486.5], ["claude-sonnet-5.5",0.3365,0.1983,0.014652,0.031273,16843.4], ["claude-haiku-5.5",0.2245,0.142,0.000733,0.030464,9484.6], ["codex-gpt-6-luna",0.1798,0.1249,0.000733,0.031057,18939.9], ["grok-4.6",0.1645,0.1008,0.009231,0.040389,21359.8]],
      ladder: ["codex-gpt-6-luna","claude-sonnet-5.5","grok-4.6"] },
        { failed: "claude-fable-5", pick: "muse-wonder-1.0", decidedBy: "escalation:strongest_left", difficulty: 8, category: "devops_infra",
      distribution: [0,0,0.000001,0.000048,0.001991,0.034272,0.225645,0.469842,0.240289,0.027912],
      ranking: [["muse-wonder-1.0",0.0918,0.055,0.029304,0.062049,23486.5], ["claude-sonnet-5.5",0.2882,0.164,0.014652,0.031984,16843.4], ["claude-haiku-5.5",0.1936,0.1232,0.000733,0.031116,9484.6], ["codex-gpt-6-luna",0.1357,0.0924,0.000733,0.032182,18939.9], ["grok-4.6",0.1352,0.0826,0.009231,0.04102,21359.8]],
      ladder: ["codex-gpt-6-luna","claude-haiku-5.5","claude-sonnet-5.5"] },
      ],
    },
  },
  {
    text: "Prove that the halting problem is undecidable, then give the asymptotic complexity of the reduction.",
    context: {"repoLanguages":[],"filesInScope":null,"requiresTools":false},
    category: [0.002407151395531489,0.002407151395531489,0.002407151395531489,0.002407151395531489,0.002407151395531489,0.002407151395531489,0.002407151395531489,0.002407151395531489,0.002407151395531489,0.002407151395531489,0.002407151395531489,0.9711141832536221,0.002407151395531489],
    difficulty: [0.00008422535230351061,0.0022968205962540806,0.02740881453804976,0.1431305601999623,0.3270795793134304,0.3270795793134304,0.1431305601999623,0.02740881453804976,0.0022968205962540806,0.00008422535230351061],
    skills: [
      [0.476009793258616,0.35993279694435115,0.13590441465343953,0.02562431811838994,0.0024125575395427135,0.00011342522582550542,0.000002662859392622053,3.1217162639169804e-8,1.8274488456674283e-10,5.341997010292264e-13,7.797738414439518e-16],
      [0.4896805526397513,0.35570899470410544,0.1290278461086246,0.02337107331026634,0.0021138807196617133,0.0000954748329952208,0.0000021532970573236157,2.4250773546692184e-8,1.363809952145188e-10,3.8299113730158133e-13,5.370691453670023e-16],
      [0.0000748547340108669,0.0016095563104752903,0.017282226335812303,0.09266160358935262,0.24808844945550368,0.3316804604000109,0.22143172340480813,0.07381870167694886,0.012288519832503526,0.0010215023184967924,0.00004240194207701845],
      [0.00001615159968395977,0.0004682153993571689,0.006777701755080189,0.048992074008065135,0.17683808597656742,0.3187369378420072,0.28687691115168157,0.12893339133391457,0.028936221872466653,0.0032428350266372613,0.0001814740345388801],
      [0.4893969644766548,0.3558002528050301,0.1291688649077416,0.023416179780564577,0.0021197315027470295,0.00009581914127203082,0.0000021628694401633335,2.437894705505125e-8,1.3721645457669494e-10,3.85659517100409e-13,5.412632267562379e-16],
      [0.494493145890458,0.3541371017967784,0.12664533323112104,0.022615883749859105,0.002016715076491903,0.00008980119928171333,0.000001996762160839355,2.2170584827633636e-8,1.229234017609685e-10,3.4032872065289193e-13,4.705104155870404e-16],
      [0.49166414441786643,0.35506641473897715,0.12804341895144095,0.0230574639749056,0.0020733490657672813,0.00009309790793805421,0.0000020874401284200504,2.3371938990104537e-8,1.3067185903294779e-10,3.6481778761119616e-13,5.086002281370463e-16],
      [0.4899640866035798,0.3556176014009304,0.12888692378058578,0.023326043324704625,0.002108045145424641,0.00009513171949658543,0.000002143766083598311,2.4123263157632277e-8,1.3555056219323512e-10,3.803410503980083e-13,5.329073249360423e-16],
      [0.495905534915333,0.35366750260942087,0.12594994019243735,0.022397904331623867,0.001988947935538554,0.00008819542433121686,0.000001952878855303957,2.159290937310489e-8,1.1922123893063548e-10,3.2870227437071337e-13,4.525414846494371e-16],
      [0.495905534915333,0.35366750260942087,0.12594994019243735,0.022397904331623867,0.001988947935538554,0.00008819542433121686,0.000001952878855303957,2.159290937310489e-8,1.1922123893063548e-10,3.2870227437071337e-13,4.525414846494371e-16],
    ],
    flags: [0.2689,0.03,0.05,0.17,0.15,0.1,0.05],
    checklist: [0.0144,0.1,0.0036,0.0024,0.0013,0.2689,0.05,0.03,0.05,0.05,0.05,0.9711,0.15,0.3,0.105,0.0024,0.0024,0.007,0.0024,0.0024,0.2524,0.0024,0.05,0.1],
    outP50: 2.945,
    routes: {
      balanced: { failed: null, pick: "claude-sonnet-5.5", decidedBy: "policy:max_utility", difficulty: 5, category: "math_reasoning",
      distribution: [0.000084,0.002297,0.027409,0.143131,0.32708,0.32708,0.143131,0.027409,0.002297,0.000084],
      ranking: [["claude-sonnet-5.5",0.6132,0.5168,0.00986,0.029053,11265.3], ["claude-opus-5.5",0.5577,0.4973,0.019721,0.034732,16184.1], ["openrouter-gemini-3.8-flash",0.5259,0.4107,0.004067,0.021665,6673.7], ["claude-haiku-5.5",0.4213,0.3308,0.000493,0.020475,6323.7], ["grok-4.6",0.3887,0.2952,0.006336,0.027381,14586.4]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      cheapest: { failed: null, pick: "claude-sonnet-5.5", decidedBy: "policy:cheapest_above_threshold", difficulty: 5, category: "math_reasoning",
      distribution: [0.000084,0.002297,0.027409,0.143131,0.32708,0.32708,0.143131,0.027409,0.002297,0.000084],
      ranking: [["claude-sonnet-5.5",0.6132,0.5168,0.00986,0.029053,11265.3], ["claude-opus-5.5",0.5577,0.4973,0.019721,0.034732,16184.1], ["openrouter-gemini-3.8-flash",0.5259,0.4107,0.004067,0.021665,6673.7], ["claude-haiku-5.5",0.4213,0.3308,0.000493,0.020475,6323.7], ["grok-4.6",0.3887,0.2952,0.006336,0.027381,14586.4]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      cheapest75: { failed: null, pick: "claude-sonnet-5.5", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 5, category: "math_reasoning",
      distribution: [0.000084,0.002297,0.027409,0.143131,0.32708,0.32708,0.143131,0.027409,0.002297,0.000084],
      ranking: [["claude-sonnet-5.5",0.6132,0.5168,0.00986,0.029053,11265.3], ["claude-opus-5.5",0.5577,0.4973,0.019721,0.034732,16184.1], ["openrouter-gemini-3.8-flash",0.5259,0.4107,0.004067,0.021665,6673.7], ["claude-haiku-5.5",0.4213,0.3308,0.000493,0.020475,6323.7], ["grok-4.6",0.3887,0.2952,0.006336,0.027381,14586.4]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      quality: { failed: null, pick: "claude-sonnet-5.5", decidedBy: "policy:max_quality", difficulty: 5, category: "math_reasoning",
      distribution: [0.000084,0.002297,0.027409,0.143131,0.32708,0.32708,0.143131,0.027409,0.002297,0.000084],
      ranking: [["claude-sonnet-5.5",0.6132,0.5168,0.00986,0.029053,11265.3], ["claude-opus-5.5",0.5577,0.4973,0.019721,0.034732,16184.1], ["openrouter-gemini-3.8-flash",0.5259,0.4107,0.004067,0.021665,6673.7], ["claude-haiku-5.5",0.4213,0.3308,0.000493,0.020475,6323.7], ["grok-4.6",0.3887,0.2952,0.006336,0.027381,14586.4]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      escalate: [
        { failed: "claude-sonnet-5.5", pick: "claude-opus-5.5", decidedBy: "escalation_ladder", difficulty: 7, category: "math_reasoning",
      distribution: [0,0.00002,0.000779,0.013429,0.100025,0.313277,0.384834,0.164279,0.02234,0.001017],
      ranking: [["claude-opus-5.5",0.4984,0.4327,0.019721,0.033374,16184.1], ["openrouter-gemini-3.8-flash",0.3628,0.2518,0.004067,0.033788,6673.7], ["grok-4.6",0.2899,0.2048,0.006336,0.037922,14586.4], ["claude-haiku-5.5",0.2885,0.21,0.000493,0.031874,6323.7], ["kimi-k3",0.2826,0.1991,0.014791,0.046604,24526.2]],
      ladder: ["claude-opus-5.5"] },
        { failed: "claude-opus-5.5", pick: "claude-fable-5", decidedBy: "escalation:strongest_left", difficulty: 8, category: "math_reasoning",
      distribution: [0,0,0.000004,0.000264,0.007186,0.080998,0.341211,0.432729,0.128812,0.008796],
      ranking: [["claude-fable-5",0.1514,0.1108,0.049302,0.067525,15584.1], ["claude-haiku-5.5",0.2516,0.1899,0.000493,0.017093,6323.7], ["codex-gpt-6-luna",0.2263,0.1826,0.000493,0.017244,13013.1], ["grok-4.6",0.2202,0.1647,0.006336,0.023454,14586.4], ["kimi-k3",0.2144,0.1601,0.014791,0.032003,24526.2]],
      ladder: ["codex-gpt-6-luna","claude-haiku-5.5","grok-4.6"] },
      ],
    },
  },
  {
    text: "Compute the integral of x^2 * e^x dx and verify the derivative.",
    context: {"repoLanguages":[],"filesInScope":null,"requiresTools":false},
    category: [0.015015432102878609,0.015015432102878609,0.015015432102878609,0.015015432102878609,0.015015432102878609,0.015015432102878609,0.015015432102878609,0.015015432102878609,0.015015432102878609,0.015015432102878609,0.015015432102878609,0.8198148147654567,0.015015432102878609],
    difficulty: [0.027474194463498712,0.14347197829895922,0.32785978228359897,0.32785978228359897,0.14347197829895922,0.027474194463498712,0.002302299343214999,0.0000844262601992852,0.0000013547908498333086,9.51362214065913e-9],
    skills: [
      [0.41816096036697153,0.37362788246549494,0.16670233475335183,0.03714075227644099,0.004132057148717585,0.000229555949283195,0.000006368210282069035,8.82171145211851e-8,6.102319059667237e-10,2.1078688375459648e-12,3.635790625213982e-15],
      [0.46883299698655767,0.36200468675090897,0.13957795338872347,0.02687361361426119,0.0025836990232247082,0.00012404074991668077,0.0000029736746813381156,3.5598290018241826e-8,2.1279990437426004e-10,6.352143927217848e-13,9.46838352145334e-16],
      [0.028080944233121095,0.1266971865319035,0.28544920950019426,0.3211421629786663,0.18041490808844773,0.05061207285028436,0.007089937999308181,0.0004959493894992435,0.000017323629720112213,3.021670012921332e-7,2.631853958818102e-9],
      [0.01853397548224525,0.09706842809261006,0.25385985006557243,0.3315252806778796,0.21619512331568874,0.0704014728812459,0.011447857288002078,0.0009295511192213898,0.000037690244890413185,7.631172139115429e-7,7.715430276273259e-9],
      [0.4670410474917489,0.3625061277736292,0.14050192114796237,0.02719291609948219,0.0026280638515263073,0.0001268301927178748,0.000003056440894853667,3.678035876616706e-8,2.2101539722723228e-10,6.631865490003237e-13,9.937004757988351e-16],
      [0.48487996289508256,0.3572331580979774,0.1314243682103856,0.024143856583881372,0.00221484835863349,0.00010145838887899418,0.0000023208043816532525,2.6509144939765915e-8,1.5120268851877176e-10,4.3065541949926017e-13,6.125011806437472e-16],
      [0.47419853804478346,0.36046524786008166,0.13682743993737992,0.02593520059064079,0.002454780309831329,0.00011602251107002374,0.0000027382840705993276,3.227166325412804e-8,1.8992004656155585e-10,5.581190891707652e-13,8.190106616504314e-16],
      [0.47062325320168436,0.361497357555998,0.13865753727662106,0.026557576882305953,0.0025400368791822316,0.00012131044808668568,0.0000028930970424183127,3.445358399146222e-8,2.048860640520631e-10,6.084109802456377e-13,9.02169783109827e-16],
      [0.4866533479928505,0.3566752408325432,0.13053675746051907,0.023856091279184616,0.0021770698575256193,0.0000992092237711165,0.0000022575550446055966,2.565259204800474e-8,1.4555622070532073e-10,4.124173209814586e-13,5.835117860317958e-16],
      [0.4866533479928505,0.3566752408325432,0.13053675746051907,0.023856091279184616,0.0021770698575256193,0.0000992092237711165,0.0000022575550446055966,2.565259204800474e-8,1.4555622070532073e-10,4.124173209814586e-13,5.835117860317958e-16],
    ],
    flags: [0.2689,0.03,0.05,0.15,0.15,0.1,0.05],
    checklist: [0.0901,0.1,0.0225,0.015,0.006,0.2689,0.05,0.03,0.05,0.05,0.05,0.8198,0.15,0.3,0.105,0.015,0.015,0.0435,0.015,0.015,0.115,0.015,0.05,0.1],
    outP50: 2.81,
    routes: {
      balanced: { failed: null, pick: "claude-sonnet-5.5", decidedBy: "policy:max_utility", difficulty: 3, category: "math_reasoning",
      distribution: [0.027474,0.143472,0.32786,0.32786,0.143472,0.027474,0.002302,0.000084,0.000001,0],
      ranking: [["claude-sonnet-5.5",0.6363,0.5728,0.007487,0.022428,8495.9], ["openrouter-gemini-3.8-flash",0.5831,0.4912,0.003088,0.017074,5104.4], ["claude-opus-5.5",0.5598,0.5248,0.014973,0.028034,12260.9], ["claude-haiku-5.5",0.5043,0.4653,0.000374,0.015071,4754.4], ["grok-4.6",0.4212,0.361,0.004904,0.022468,11223.6]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      cheapest: { failed: null, pick: "claude-sonnet-5.5", decidedBy: "policy:cheapest_above_threshold", difficulty: 3, category: "math_reasoning",
      distribution: [0.027474,0.143472,0.32786,0.32786,0.143472,0.027474,0.002302,0.000084,0.000001,0],
      ranking: [["claude-sonnet-5.5",0.6363,0.5728,0.007487,0.022428,8495.9], ["openrouter-gemini-3.8-flash",0.5831,0.4912,0.003088,0.017074,5104.4], ["claude-opus-5.5",0.5598,0.5248,0.014973,0.028034,12260.9], ["claude-haiku-5.5",0.5043,0.4653,0.000374,0.015071,4754.4], ["grok-4.6",0.4212,0.361,0.004904,0.022468,11223.6]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      cheapest75: { failed: null, pick: "claude-sonnet-5.5", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 3, category: "math_reasoning",
      distribution: [0.027474,0.143472,0.32786,0.32786,0.143472,0.027474,0.002302,0.000084,0.000001,0],
      ranking: [["claude-sonnet-5.5",0.6363,0.5728,0.007487,0.022428,8495.9], ["openrouter-gemini-3.8-flash",0.5831,0.4912,0.003088,0.017074,5104.4], ["claude-opus-5.5",0.5598,0.5248,0.014973,0.028034,12260.9], ["claude-haiku-5.5",0.5043,0.4653,0.000374,0.015071,4754.4], ["grok-4.6",0.4212,0.361,0.004904,0.022468,11223.6]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      quality: { failed: null, pick: "claude-sonnet-5.5", decidedBy: "policy:max_quality", difficulty: 3, category: "math_reasoning",
      distribution: [0.027474,0.143472,0.32786,0.32786,0.143472,0.027474,0.002302,0.000084,0.000001,0],
      ranking: [["claude-sonnet-5.5",0.6363,0.5728,0.007487,0.022428,8495.9], ["openrouter-gemini-3.8-flash",0.5831,0.4912,0.003088,0.017074,5104.4], ["claude-opus-5.5",0.5598,0.5248,0.014973,0.028034,12260.9], ["claude-haiku-5.5",0.5043,0.4653,0.000374,0.015071,4754.4], ["grok-4.6",0.4212,0.361,0.004904,0.022468,11223.6]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      escalate: [
        { failed: "claude-sonnet-5.5", pick: "claude-opus-5.5", decidedBy: "escalation_ladder", difficulty: 5, category: "math_reasoning",
      distribution: [0.000597,0.010342,0.078351,0.258869,0.370136,0.22362,0.053523,0.004474,0.000088,0],
      ranking: [["claude-opus-5.5",0.4504,0.4062,0.014973,0.028683,12260.9], ["openrouter-gemini-3.8-flash",0.3382,0.2537,0.003088,0.02919,5104.4], ["grok-4.6",0.2527,0.1915,0.004904,0.033179,11223.6], ["claude-haiku-5.5",0.251,0.1985,0.000374,0.028404,4754.4], ["kimi-k3",0.2463,0.1862,0.01123,0.03969,18641.4]],
      ladder: ["claude-opus-5.5"] },
        { failed: "claude-opus-5.5", pick: "claude-fable-5", decidedBy: "escalation:strongest_left", difficulty: 6, category: "math_reasoning",
      distribution: [0.000002,0.000101,0.002806,0.03397,0.177304,0.385786,0.317389,0.079217,0.003426,0],
      ranking: [["claude-fable-5",0.0894,0.0661,0.037433,0.056461,11660.9], ["codex-gpt-6-luna",0.16,0.1252,0.000374,0.02216,10070.7], ["claude-haiku-5.5",0.1339,0.0954,0.000374,0.018806,4754.4], ["grok-4.6",0.1332,0.0998,0.004904,0.023246,11223.6], ["kimi-k3",0.1294,0.0968,0.01123,0.029632,18641.4]],
      ladder: ["codex-gpt-6-luna","claude-haiku-5.5","grok-4.6"] },
      ],
    },
  },
  {
    text: "Write unit tests with pytest for the `parse_config` function, covering empty files and bad YAML.",
    context: {"repoLanguages":["python"],"filesInScope":2,"requiresTools":false},
    category: [0.015159317727154654,0.015159317727154654,0.015159317727154654,0.8276707036672929,0.015159317727154654,0.015159317727154654,0.015159317727154654,0.015159317727154654,0.015159317727154654,0.015159317727154654,0.015159317727154654,0.015159317727154654,0.005576801334005993],
    difficulty: [0.07010225187509027,0.2421662173081949,0.3660783857773686,0.2421662173081949,0.07010225187509027,0.008880334407509348,0.0004922725420170774,0.000011941553947424021,1.2676373244629106e-7,5.88854681153794e-10],
    skills: [
      [0.05304572514814459,0.18568163634698429,0.32455935273485603,0.28328652183811714,0.12347081238757138,0.026872576558588542,0.0029205249572377317,0.00015849630594662635,0.000004295205798009104,5.812399002456654e-8,3.927656255096951e-10],
      [0.28089364485574647,0.3736895532815344,0.24824848705702518,0.08235099929076377,0.013641362391995863,0.0011283744118551135,0.00004660744777260735,9.613112479438175e-7,9.901006278807134e-9,5.0921508154596685e-11,1.3077652389570594e-13],
      [0.4538323387701065,0.36600332773465466,0.14739448659017604,0.029640399517011272,0.002976414950508297,0.00014924834065331978,0.00000373707793648939,4.6726301691707365e-8,2.917408688897712e-10,9.095775763678787e-13,1.4160833881905626e-15],
      [0.48653445733193407,0.3567128326716028,0.13059617977337154,0.02387529919154042,0.002179584857301053,0.00009935857428890568,0.0000022617444331390536,2.5709185554792795e-8,1.4592836523073843e-10,4.136163764549029e-13,5.854129747989124e-16],
      [0.4785123888197826,0.359186573409652,0.13463364747456152,0.025199605342709788,0.0023552687859805512,0.00010992432905716276,0.0000025618504880453116,2.981400685112354e-8,1.7325809036043235e-10,5.027745772492673e-13,7.285505753214666e-16],
      [0.4883228955427676,0.3561445002048016,0.12970359298507148,0.02358763405615188,0.002142019231786252,0.00009713348255267788,0.000002199485806681975,2.4870240071779684e-8,1.4042531314778215e-10,3.9592911058373075e-13,5.574373666705722e-16],
      [0.28438270385189723,0.37436933896983055,0.24609567195061072,0.08078194192096946,0.013241317886427434,0.0010838139697775158,0.00004429807835502468,9.041107627943857e-7,9.214356295158934e-9,4.689375100529883e-11,1.1917126646152664e-13],
      [0.4775616632378753,0.35947149771730685,0.1351157810238632,0.025360294970838894,0.0023768902820500253,0.00011124245872381276,0.0000025997921809141104,3.033984075944678e-8,1.7680501141044297e-10,5.144965346879435e-13,7.476131765606389e-16],
      [0.4883228955427676,0.3561445002048016,0.12970359298507148,0.02358763405615188,0.002142019231786252,0.00009713348255267788,0.000002199485806681975,2.4870240071779684e-8,1.4042531314778215e-10,3.9592911058373075e-13,5.574373666705722e-16],
      [0.4883228955427676,0.3561445002048016,0.12970359298507148,0.02358763405615188,0.002142019231786252,0.00009713348255267788,0.000002199485806681975,2.4870240071779684e-8,1.4042531314778215e-10,3.9592911058373075e-13,5.574373666705722e-16],
    ],
    flags: [0.8808,0.03,0.05,0.15,0.15,0.1,0.05],
    checklist: [0.98,0.1,0.0227,0.0152,0.0061,0.8808,0.05,0.03,0.05,0.05,0.05,0.0152,0.15,0.3,0.105,0.0152,0.0152,0.0363,0.0152,0.0152,0.1152,0.0152,0.3,0.1],
    outP50: 3.101,
    routes: {
      balanced: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:max_utility", difficulty: 3, category: "test_writing",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["claude-opus-5.5",0.4784,0.435,0.027333,0.039018,22530.5], ["claude-haiku-5.5",0.3418,0.2768,0.000683,0.034912,8862.2], ["openrouter-gemini-3.8-flash",0.3327,0.2398,0.005637,0.041621,9212.2], ["claude-sonnet-5.5",0.3127,0.2403,0.013666,0.049626,15745], ["grok-4.6",0.2307,0.1686,0.008619,0.047973,20026.1]],
      ladder: ["claude-opus-5.5","claude-haiku-5.5","grok-4.6"] },
      cheapest: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 3, category: "test_writing",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["claude-opus-5.5",0.4784,0.435,0.027333,0.039018,22530.5], ["claude-haiku-5.5",0.3418,0.2768,0.000683,0.034912,8862.2], ["openrouter-gemini-3.8-flash",0.3327,0.2398,0.005637,0.041621,9212.2], ["claude-sonnet-5.5",0.3127,0.2403,0.013666,0.049626,15745], ["grok-4.6",0.2307,0.1686,0.008619,0.047973,20026.1]],
      ladder: ["claude-opus-5.5","claude-haiku-5.5","grok-4.6"] },
      cheapest75: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 3, category: "test_writing",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["claude-opus-5.5",0.4784,0.435,0.027333,0.039018,22530.5], ["claude-haiku-5.5",0.3418,0.2768,0.000683,0.034912,8862.2], ["openrouter-gemini-3.8-flash",0.3327,0.2398,0.005637,0.041621,9212.2], ["claude-sonnet-5.5",0.3127,0.2403,0.013666,0.049626,15745], ["grok-4.6",0.2307,0.1686,0.008619,0.047973,20026.1]],
      ladder: ["claude-opus-5.5","claude-haiku-5.5","grok-4.6"] },
      quality: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:max_quality", difficulty: 3, category: "test_writing",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["claude-opus-5.5",0.4784,0.435,0.027333,0.039018,22530.5], ["claude-haiku-5.5",0.3418,0.2768,0.000683,0.034912,8862.2], ["openrouter-gemini-3.8-flash",0.3327,0.2398,0.005637,0.041621,9212.2], ["claude-sonnet-5.5",0.3127,0.2403,0.013666,0.049626,15745], ["grok-4.6",0.2307,0.1686,0.008619,0.047973,20026.1]],
      ladder: ["claude-opus-5.5","claude-haiku-5.5","grok-4.6"] },
      escalate: [
        { failed: "claude-opus-5.5", pick: "claude-fable-5", decidedBy: "escalation:strongest_left", difficulty: 5, category: "test_writing",
      distribution: [0.001876,0.023773,0.131814,0.319496,0.337606,0.153995,0.029311,0.00213,0,0],
      ranking: [["claude-fable-5",0.091,0.0645,0.068331,0.099826,21930.5], ["claude-sonnet-5.5",0.1973,0.1517,0.013666,0.031213,15745], ["claude-haiku-5.5",0.1899,0.1387,0.000683,0.029678,8862.2], ["grok-4.6",0.1326,0.0953,0.008619,0.039077,20026.1], ["openrouter-gemini-3.8-flash",0.1305,0.0811,0.005637,0.036574,9212.2]],
      ladder: ["claude-haiku-5.5","openrouter-deepseek-v4-flash","claude-sonnet-5.5"] },
        { failed: "claude-fable-5", pick: "muse-wonder-1.0", decidedBy: "escalation:strongest_left", difficulty: 6, category: "test_writing",
      distribution: [0.000012,0.000522,0.009606,0.077008,0.266815,0.388335,0.218352,0.03935,0,0],
      ranking: [["muse-wonder-1.0",0.0522,0.035,0.027333,0.059821,21930.5], ["claude-haiku-5.5",0.1104,0.0739,0.000683,0.031863,8862.2], ["claude-sonnet-5.5",0.1089,0.0784,0.013666,0.032727,15745], ["codex-gpt-6-luna",0.0953,0.0636,0.000683,0.032208,17772.8], ["grok-4.6",0.0787,0.0533,0.008619,0.040491,20026.1]],
      ladder: ["codex-gpt-6-luna","claude-haiku-5.5","claude-sonnet-5.5"] },
      ],
    },
  },
  {
    text: "Build a responsive pricing page in React with Tailwind: three tiers, a monthly/yearly toggle and a FAQ accordion. Match the attached Figma mockup.",
    context: {"repoLanguages":["typescript"],"filesInScope":null,"requiresTools":false},
    category: [0.017543462633214175,0.0023742494844169715,0.0023742494844169715,0.0023742494844169715,0.0023742494844169715,0.0023742494844169715,0.0023742494844169715,0.0023742494844169715,0.9578406049490872,0.0023742494844169715,0.0023742494844169715,0.0023742494844169715,0.0008734375735289005],
    difficulty: [0.07010225187509027,0.2421662173081949,0.3660783857773686,0.2421662173081949,0.07010225187509027,0.008880334407509348,0.0004922725420170774,0.000011941553947424021,1.2676373244629106e-7,5.88854681153794e-10],
    skills: [
      [0.08434001389108653,0.23887763695561837,0.33785000528934994,0.2386046898817356,0.08414738633080068,0.014818658723265715,0.001303118082483913,0.00005722229289809753,0.0000012547388657912409,1.37387763843379e-8,7.51189258256209e-11],
      [0.4936099557287567,0.35442884484333825,0.12708105683451532,0.02275302721214214,0.0020342492492205913,0.00009081879855957121,0.0000020246686116423983,2.2539213510684643e-8,1.2529397133141132e-10,3.477988983171877e-13,4.820952349249211e-16],
      [0.4866531219447939,0.3566753123319251,0.13053687042924003,0.023856127787916435,0.0021770746369138344,0.00009920950753808745,0.000002257563003042845,2.5652699537613137e-8,1.4555692740455923e-10,4.1241959757568195e-13,5.835153951003108e-16],
      [0.49706140826479034,0.353280408301671,0.1253821380174682,0.022220733893239867,0.0019664718576081533,0.00008690078157074661,0.000001917636286767256,2.1130774021091683e-8,1.1627093953300615e-10,3.194725644105482e-13,4.383313809272802e-16],
      [0.4958166753803363,0.35369715748155706,0.1259936391260596,0.022411569946945972,0.001990685028658611,0.00008829567481360501,0.0000019556130183687655,2.1628829596882068e-8,1.1945098304927594e-10,3.294223395316534e-13,4.536521525778041e-16],
      [0.4973396241333557,0.3531868623408724,0.12524564368142652,0.022178252693665735,0.0019610950140806615,0.00008659175731918039,0.0000019092424466941222,2.1020944162915325e-8,1.1557129133489954e-10,3.1728849372060353e-13,4.3497599457945115e-16],
      [0.49594798406582946,0.3536533309351702,0.12592906717570743,0.022391378410880774,0.0019881185730497414,0.00008814757017769763,0.0000019515739744771755,2.1575769820895264e-8,1.1911163673103315e-10,3.2835882607106046e-13,4.520118349959691e-16],
      [0.4921059952722956,0.3549222639097906,0.12782459926222664,0.02298805600199323,0.0020644133689277535,0.00009257584589639473,0.00000207302874910204,2.3180327671967795e-8,1.2943163173001207e-10,3.608842192561845e-13,5.024605469664106e-16],
      [0.018941289683562953,0.09845732609026628,0.2555601519435014,0.33124158045552266,0.21438933065870877,0.0692896070513568,0.011182518832369821,0.0009011929546822275,0.00003626624133528311,7.28775755680958e-7,7.3129380672847685e-9],
      [0.4973396241333557,0.3531868623408724,0.12524564368142652,0.022178252693665735,0.0019610950140806615,0.00008659175731918039,0.0000019092424466941222,2.1020944162915325e-8,1.1557129133489954e-10,3.1728849372060353e-13,4.3497599457945115e-16],
    ],
    flags: [0.7311,0.7,0.05,0.15,0.15,0.1,0.05],
    checklist: [0.98,0.1,0.4965,0.0024,0.0009,0.7311,0.05,0.7,0.05,0.05,0.05,0.0024,0.15,0.3,0.105,0.0024,0.9578,0.0057,0.0024,0.0024,0.1024,0.0024,0.3,0.1],
    outP50: 3.229,
    routes: {
      balanced: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:max_utility", difficulty: 3, category: "ui_frontend",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["claude-opus-5.5",0.4254,0.3493,0.036031,0.04963,29739], ["claude-haiku-5.5",0.2437,0.1564,0.000901,0.04817,11745.6], ["openrouter-gemini-3.8-flash",0.175,0.0908,0.007431,0.058377,12095.6], ["claude-sonnet-5.5",0.1639,0.0929,0.018015,0.068842,20833.4], ["grok-4.6",0.1286,0.0731,0.011238,0.063173,26204.8]],
      ladder: ["claude-opus-5.5","claude-haiku-5.5","grok-4.6"] },
      cheapest: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 3, category: "ui_frontend",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["claude-opus-5.5",0.4254,0.3493,0.036031,0.04963,29739], ["claude-haiku-5.5",0.2437,0.1564,0.000901,0.04817,11745.6], ["openrouter-gemini-3.8-flash",0.175,0.0908,0.007431,0.058377,12095.6], ["claude-sonnet-5.5",0.1639,0.0929,0.018015,0.068842,20833.4], ["grok-4.6",0.1286,0.0731,0.011238,0.063173,26204.8]],
      ladder: ["claude-opus-5.5","claude-haiku-5.5","grok-4.6"] },
      cheapest75: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 3, category: "ui_frontend",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["claude-opus-5.5",0.4254,0.3493,0.036031,0.04963,29739], ["claude-haiku-5.5",0.2437,0.1564,0.000901,0.04817,11745.6], ["openrouter-gemini-3.8-flash",0.175,0.0908,0.007431,0.058377,12095.6], ["claude-sonnet-5.5",0.1639,0.0929,0.018015,0.068842,20833.4], ["grok-4.6",0.1286,0.0731,0.011238,0.063173,26204.8]],
      ladder: ["claude-opus-5.5","claude-haiku-5.5","grok-4.6"] },
      quality: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:max_quality", difficulty: 3, category: "ui_frontend",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["claude-opus-5.5",0.4254,0.3493,0.036031,0.04963,29739], ["claude-haiku-5.5",0.2437,0.1564,0.000901,0.04817,11745.6], ["openrouter-gemini-3.8-flash",0.175,0.0908,0.007431,0.058377,12095.6], ["claude-sonnet-5.5",0.1639,0.0929,0.018015,0.068842,20833.4], ["grok-4.6",0.1286,0.0731,0.011238,0.063173,26204.8]],
      ladder: ["claude-opus-5.5","claude-haiku-5.5","grok-4.6"] },
      escalate: [
        { failed: "claude-opus-5.5", pick: "claude-fable-5", decidedBy: "escalation:strongest_left", difficulty: 5, category: "ui_frontend",
      distribution: [0.001877,0.023787,0.131885,0.319644,0.337662,0.153859,0.029184,0.002102,0,0],
      ranking: [["claude-fable-5",0.0484,0.027,0.090077,0.110413,29139], ["claude-haiku-5.5",0.127,0.0738,0.000901,0.036112,11745.6], ["claude-sonnet-5.5",0.0958,0.0523,0.018015,0.037823,20833.4], ["codex-gpt-6-luna",0.0771,0.0512,0.000901,0.020731,23179.2], ["grok-4.6",0.0719,0.0406,0.011238,0.031291,26204.8]],
      ladder: ["codex-gpt-6-luna","claude-haiku-5.5","claude-sonnet-5.5"] },
        { failed: "claude-fable-5", pick: "muse-wonder-1.0", decidedBy: "escalation:strongest_left", difficulty: 6, category: "ui_frontend",
      distribution: [0.000013,0.000527,0.009689,0.077636,0.268584,0.389131,0.216269,0.038152,0,0],
      ranking: [["muse-wonder-1.0",0.0295,0.0177,0.036031,0.056561,29139], ["claude-haiku-5.5",0.0712,0.0414,0.000901,0.020936,11745.6], ["codex-gpt-6-luna",0.0613,0.0393,0.000901,0.020979,23179.2], ["claude-sonnet-5.5",0.0498,0.0255,0.018015,0.038382,20833.4], ["grok-4.6",0.0449,0.0271,0.011238,0.031572,26204.8]],
      ladder: ["codex-gpt-6-luna","claude-haiku-5.5","claude-sonnet-5.5"] },
      ],
    },
  },
  {
    text: "Write docs for the new CLI flags in the README and add a changelog entry.",
    context: {"repoLanguages":[],"filesInScope":null,"requiresTools":false},
    category: [0.002407151395531489,0.002407151395531489,0.002407151395531489,0.002407151395531489,0.002407151395531489,0.002407151395531489,0.002407151395531489,0.9711141832536221,0.002407151395531489,0.002407151395531489,0.002407151395531489,0.002407151395531489,0.002407151395531489],
    difficulty: [0.07010225187509027,0.2421662173081949,0.3660783857773686,0.2421662173081949,0.07010225187509027,0.008880334407509348,0.0004922725420170774,0.000011941553947424021,1.2676373244629106e-7,5.88854681153794e-10],
    skills: [
      [0.48882962611057484,0.3559823625141458,0.12945119168400396,0.023506622576994485,0.002131478840493698,0.00009651135806270657,0.0000021821391334236687,2.4637296978197027e-8,1.3890257251019284e-10,3.910516560147807e-13,5.497491663587582e-16],
      [0.49534075001250477,0.3538557348222942,0.1262278047313858,0.02248487253731821,0.002000011258515678,0.00008883437693431497,0.0000019703178446863003,2.1822179836158572e-8,1.2068869187286324e-10,3.333048547708876e-13,4.596458132350638e-16],
      [0.49138093856699183,0.3551586146039939,0.12818376123848846,0.023102037157577714,0.002079094143785308,0.00009343393550089056,0.0000020967262803943254,2.3495540770247362e-8,1.3147275432013196e-10,3.6736069450029554e-13,5.125735871044377e-16],
      [0.49703441702332013,0.35328947600442645,0.12539538367835804,0.02222485859245033,0.0019669941758599136,0.00008693081502176099,0.0000019184524461638975,2.1141458039263062e-8,1.1633903101564943e-10,3.196852205731921e-13,4.386582332446074e-16],
      [0.017142779442964454,0.09222174226632236,0.24773765227982042,0.33232064516428794,0.2226020896056301,0.07445738186259394,0.012436348829991622,0.0010372528553437511,0.00004319992498443027,8.984376766821778e-7,9.330384246221344e-9],
      [0.49731649349379353,0.35319464519086824,0.12525698913029915,0.022181782136002387,0.001961541552846102,0.00008661741119198666,0.0000019099389967639345,2.1030054715941266e-8,1.1562930596353396e-10,3.174695270241575e-13,4.3525400984711056e-16],
      [0.495905534915333,0.35366750260942087,0.12594994019243735,0.022397904331623867,0.001988947935538554,0.00008819542433121686,0.000001952878855303957,2.159290937310489e-8,1.1922123893063548e-10,3.2870227437071337e-13,4.525414846494371e-16],
      [0.4956231710054365,0.35376168399120045,0.12608882364782026,0.022441351240437602,0.001994472364618611,0.00008851434355390452,0.0000019615794017661414,2.170724668788249e-8,1.1995274777323448e-10,3.30995637444496e-13,4.560799164836348e-16],
      [0.49731649349379353,0.35319464519086824,0.12525698913029915,0.022181782136002387,0.001961541552846102,0.00008661741119198666,0.0000019099389967639345,2.1030054715941266e-8,1.1562930596353396e-10,3.174695270241575e-13,4.3525400984711056e-16],
      [0.49731649349379353,0.35319464519086824,0.12525698913029915,0.022181782136002387,0.001961541552846102,0.00008661741119198666,0.0000019099389967639345,2.1030054715941266e-8,1.1562930596353396e-10,3.174695270241575e-13,4.3525400984711056e-16],
    ],
    flags: [0.2689,0.03,0.05,0.15,0.15,0.1,0.05],
    checklist: [0.0144,0.1,0.0036,0.0024,0.001,0.2689,0.05,0.03,0.05,0.05,0.05,0.0024,0.15,0.3,0.105,0.0024,0.0024,0.9757,0.0024,0.0024,0.1024,0.0024,0.3,0.1],
    outP50: 2.939,
    routes: {
      balanced: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:max_utility", difficulty: 3, category: "docs_writing",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["claude-opus-5.5",0.5045,0.4682,0.019451,0.032221,15982.7], ["openrouter-gemini-3.8-flash",0.5023,0.3839,0.004012,0.028318,6593.1], ["claude-sonnet-5.5",0.4886,0.3694,0.009726,0.034602,11123.1], ["claude-haiku-5.5",0.4592,0.3692,0.000486,0.025374,6243.1], ["grok-4.6",0.3538,0.264,0.00625,0.035286,14413.7]],
      ladder: ["openrouter-gemini-3.8-flash","claude-opus-5.5","claude-sonnet-5.5"] },
      cheapest: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 3, category: "docs_writing",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["claude-opus-5.5",0.5045,0.4682,0.019451,0.032221,15982.7], ["openrouter-gemini-3.8-flash",0.5023,0.3839,0.004012,0.028318,6593.1], ["claude-sonnet-5.5",0.4886,0.3694,0.009726,0.034602,11123.1], ["claude-haiku-5.5",0.4592,0.3692,0.000486,0.025374,6243.1], ["grok-4.6",0.3538,0.264,0.00625,0.035286,14413.7]],
      ladder: ["openrouter-gemini-3.8-flash","claude-opus-5.5","claude-sonnet-5.5"] },
      cheapest75: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 3, category: "docs_writing",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["claude-opus-5.5",0.5045,0.4682,0.019451,0.032221,15982.7], ["openrouter-gemini-3.8-flash",0.5023,0.3839,0.004012,0.028318,6593.1], ["claude-sonnet-5.5",0.4886,0.3694,0.009726,0.034602,11123.1], ["claude-haiku-5.5",0.4592,0.3692,0.000486,0.025374,6243.1], ["grok-4.6",0.3538,0.264,0.00625,0.035286,14413.7]],
      ladder: ["openrouter-gemini-3.8-flash","claude-opus-5.5","claude-sonnet-5.5"] },
      quality: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:max_quality", difficulty: 3, category: "docs_writing",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["claude-opus-5.5",0.5045,0.4682,0.019451,0.032221,15982.7], ["openrouter-gemini-3.8-flash",0.5023,0.3839,0.004012,0.028318,6593.1], ["claude-sonnet-5.5",0.4886,0.3694,0.009726,0.034602,11123.1], ["claude-haiku-5.5",0.4592,0.3692,0.000486,0.025374,6243.1], ["grok-4.6",0.3538,0.264,0.00625,0.035286,14413.7]],
      ladder: ["openrouter-gemini-3.8-flash","claude-opus-5.5","claude-sonnet-5.5"] },
      escalate: [
        { failed: "claude-opus-5.5", pick: "claude-fable-5", decidedBy: "escalation:strongest_left", difficulty: 5, category: "docs_writing",
      distribution: [0.001876,0.023771,0.131802,0.319473,0.337595,0.154014,0.029332,0.002136,0,0],
      ranking: [["claude-fable-5",0.1475,0.1118,0.048628,0.075031,15382.7], ["claude-sonnet-5.5",0.3404,0.2487,0.009726,0.025118,11123.1], ["claude-haiku-5.5",0.2771,0.2203,0.000486,0.023664,6243.1], ["codex-gpt-6-luna",0.2411,0.1915,0.000486,0.02452,12862], ["openrouter-gemini-3.8-flash",0.2331,0.1558,0.004012,0.029106,6593.1]],
      ladder: ["codex-gpt-6-luna","claude-sonnet-5.5","grok-4.6"] },
        { failed: "claude-fable-5", pick: "muse-wonder-1.0", decidedBy: "escalation:strongest_left", difficulty: 6, category: "docs_writing",
      distribution: [0.000012,0.000524,0.009634,0.077221,0.26737,0.388431,0.217652,0.039156,0,0],
      ranking: [["muse-wonder-1.0",0.096,0.0631,0.019451,0.038645,15382.7], ["claude-sonnet-5.5",0.204,0.1323,0.009726,0.027501,11123.1], ["codex-gpt-6-luna",0.1994,0.1482,0.000486,0.025806,12862], ["claude-haiku-5.5",0.1686,0.1193,0.000486,0.018529,6243.1], ["grok-4.6",0.1386,0.0926,0.00625,0.02484,14413.7]],
      ladder: ["codex-gpt-6-luna","claude-haiku-5.5","claude-sonnet-5.5"] },
      ],
    },
  },
  {
    text: "Review this pull request for security issues: it adds OAuth login and stores tokens in localStorage.",
    context: {"repoLanguages":[],"filesInScope":null,"requiresTools":false},
    category: [0.015015432102878609,0.015015432102878609,0.015015432102878609,0.015015432102878609,0.8198148147654567,0.015015432102878609,0.015015432102878609,0.015015432102878609,0.015015432102878609,0.015015432102878609,0.015015432102878609,0.015015432102878609,0.015015432102878609],
    difficulty: [0.008802168215428391,0.06948520010272208,0.2400346296686997,0.3628561024593932,0.2400346296686997,0.06948520010272208,0.008802168215428391,0.0004879394765817319,0.000011836442387795126,1.2564793682367161e-7],
    skills: [
      [0.04397135426415763,0.16651354585732775,0.3148733512108471,0.29732323775706215,0.14019367177172562,0.033009167925853254,0.0038810331608468865,0.00022785928998165332,0.000006680250309227182,9.779695698431679e-8,7.14931705266139e-10],
      [0.4616554135512791,0.3639745902537803,0.1432949247555886,0.028170669046550967,0.002765477465883948,0.0001355656611194729,0.000003318454585165864,4.0562869507368744e-8,2.4758713369930173e-10,7.546300297738275e-13,1.1485415336555024e-15],
      [0.051712732111721414,0.18299600249481782,0.32336449416742,0.28533146827760847,0.12572267708640722,0.027662038333791765,0.003039214463320095,0.00016674204577361526,0.000004568099065998244,6.249316373557062e-8,4.269097948115416e-10],
      [0.4795478496301548,0.3588742564425147,0.13410941660448353,0.025025505034630507,0.002331916727828598,0.00010850502085604652,0.000002521118396898503,2.9251171091193043e-8,1.6947275298657612e-10,4.903013855067284e-13,7.083256460342802e-16],
      [0.45985706653518715,0.3644519475081927,0.14423288674840973,0.028503285708080483,0.002812756688896843,0.00013860408047291353,0.000003410566136577762,4.190670791359945e-8,2.5712672856618036e-10,7.8780278782374e-13,1.2052979339901033e-15],
      [0.4813271788260018,0.3583327195942682,0.1332107138910675,0.02472853884313968,0.002292262582017019,0.00010610525284993064,0.0000024525395174469534,2.830751543797657e-8,1.6315263851678847e-10,4.695621259205855e-13,6.748365998406361e-16],
      [0.0068049819867955375,0.04913734648218033,0.1771752400369231,0.3190075556908477,0.28681741601267424,0.128770587779001,0.02886917991283777,0.0032319067813753244,0.0001806715682909893,0.000005043446436019117,7.030263789325613e-8],
      [0.4634522180762646,0.36349113258825816,0.14236042834549786,0.027841418678950965,0.0027189426441303934,0.00013259139536581156,0.0000032287710132934284,3.926139802958586e-8,2.3839705392711773e-10,7.228407337904819e-13,1.094437491084991e-15],
      [0.48487996289508256,0.3572331580979774,0.1314243682103856,0.024143856583881372,0.00221484835863349,0.00010145838887899418,0.0000023208043816532525,2.6509144939765915e-8,1.5120268851877176e-10,4.3065541949926017e-13,6.125011806437472e-16],
      [0.48487996289508256,0.3572331580979774,0.1314243682103856,0.024143856583881372,0.00221484835863349,0.00010145838887899418,0.0000023208043816532525,2.6509144939765915e-8,1.5120268851877176e-10,4.3065541949926017e-13,6.125011806437472e-16],
    ],
    flags: [0.2689,0.03,0.05,0.45,0.15,0.1,0.05],
    checklist: [0.0901,0.1,0.0225,0.015,0.006,0.2689,0.05,0.03,0.05,0.05,0.8,0.015,0.15,0.3,0.105,0.015,0.015,0.0435,0.015,0.015,0.115,0.8198,0.05,0.1],
    outP50: 2.85,
    routes: {
      balanced: { failed: null, pick: "claude-sonnet-5.5", decidedBy: "policy:max_utility", difficulty: 4, category: "code_review",
      distribution: [0.008802,0.069485,0.240035,0.362856,0.240035,0.069485,0.008802,0.000488,0.000012,0],
      ranking: [["claude-sonnet-5.5",0.5797,0.5083,0.008129,0.025959,9228.8], ["claude-opus-5.5",0.5086,0.473,0.016259,0.031083,13299.1], ["claude-haiku-5.5",0.4668,0.3948,0.000406,0.01743,5169.6], ["openrouter-gemini-3.8-flash",0.4567,0.3626,0.003353,0.021284,5519.6], ["grok-4.6",0.3445,0.284,0.005298,0.025438,12113.5]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      cheapest: { failed: null, pick: "claude-sonnet-5.5", decidedBy: "policy:cheapest_above_threshold", difficulty: 4, category: "code_review",
      distribution: [0.008802,0.069485,0.240035,0.362856,0.240035,0.069485,0.008802,0.000488,0.000012,0],
      ranking: [["claude-sonnet-5.5",0.5797,0.5083,0.008129,0.025959,9228.8], ["claude-opus-5.5",0.5086,0.473,0.016259,0.031083,13299.1], ["claude-haiku-5.5",0.4668,0.3948,0.000406,0.01743,5169.6], ["openrouter-gemini-3.8-flash",0.4567,0.3626,0.003353,0.021284,5519.6], ["grok-4.6",0.3445,0.284,0.005298,0.025438,12113.5]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      cheapest75: { failed: null, pick: "claude-sonnet-5.5", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 4, category: "code_review",
      distribution: [0.008802,0.069485,0.240035,0.362856,0.240035,0.069485,0.008802,0.000488,0.000012,0],
      ranking: [["claude-sonnet-5.5",0.5797,0.5083,0.008129,0.025959,9228.8], ["claude-opus-5.5",0.5086,0.473,0.016259,0.031083,13299.1], ["claude-haiku-5.5",0.4668,0.3948,0.000406,0.01743,5169.6], ["openrouter-gemini-3.8-flash",0.4567,0.3626,0.003353,0.021284,5519.6], ["grok-4.6",0.3445,0.284,0.005298,0.025438,12113.5]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      quality: { failed: null, pick: "claude-sonnet-5.5", decidedBy: "policy:max_quality", difficulty: 4, category: "code_review",
      distribution: [0.008802,0.069485,0.240035,0.362856,0.240035,0.069485,0.008802,0.000488,0.000012,0],
      ranking: [["claude-sonnet-5.5",0.5797,0.5083,0.008129,0.025959,9228.8], ["claude-opus-5.5",0.5086,0.473,0.016259,0.031083,13299.1], ["claude-haiku-5.5",0.4668,0.3948,0.000406,0.01743,5169.6], ["openrouter-gemini-3.8-flash",0.4567,0.3626,0.003353,0.021284,5519.6], ["grok-4.6",0.3445,0.284,0.005298,0.025438,12113.5]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      escalate: [
        { failed: "claude-sonnet-5.5", pick: "claude-opus-5.5", decidedBy: "escalation_ladder", difficulty: 5, category: "code_review",
      distribution: [0.000107,0.002812,0.032209,0.160982,0.348735,0.320712,0.118217,0.015563,0.000663,0],
      ranking: [["claude-opus-5.5",0.3944,0.3567,0.016259,0.029387,13299.1], ["claude-haiku-5.5",0.2089,0.1524,0.000406,0.031139,5169.6], ["openrouter-gemini-3.8-flash",0.2073,0.1382,0.003353,0.034602,5519.6], ["codex-gpt-6-luna",0.1743,0.1358,0.000406,0.031742,10849.3], ["grok-4.6",0.1695,0.1243,0.005298,0.037051,12113.5]],
      ladder: ["claude-opus-5.5"] },
        { failed: "claude-opus-5.5", pick: "claude-fable-5", decidedBy: "escalation:strongest_left", difficulty: 7, category: "code_review",
      distribution: [0,0.000016,0.000658,0.012051,0.09532,0.316,0.401619,0.159204,0.015132,0],
      ranking: [["claude-fable-5",0.096,0.0711,0.040647,0.059604,12699.1], ["codex-gpt-6-luna",0.1899,0.1519,0.000406,0.02186,10849.3], ["claude-haiku-5.5",0.1435,0.0975,0.000406,0.018822,5169.6], ["grok-4.6",0.1396,0.1047,0.005298,0.023569,12113.5], ["kimi-k3",0.1355,0.1014,0.012194,0.030531,20198.6]],
      ladder: ["codex-gpt-6-luna","claude-haiku-5.5","grok-4.6"] },
      ],
    },
  },
  {
    text: "Load sales.csv with pandas, aggregate revenue by region and month, and plot a chart of the trend.",
    context: {"repoLanguages":["python"],"filesInScope":null,"requiresTools":false},
    category: [0.0024108197226532222,0.0024108197226532222,0.0024108197226532222,0.0024108197226532222,0.0024108197226532222,0.0024108197226532222,0.0024108197226532222,0.0024108197226532222,0.0024108197226532222,0.9725940920384798,0.0024108197226532222,0.0024108197226532222,0.0008868910123347591],
    difficulty: [0.07010225187509027,0.2421662173081949,0.3660783857773686,0.2421662173081949,0.07010225187509027,0.008880334407509348,0.0004922725420170774,0.000011941553947424021,1.2676373244629106e-7,5.88854681153794e-10],
    skills: [
      [0.15928141591401987,0.31868181148087166,0.31838753489891736,0.15884057317597636,0.03957067371178848,0.0049225717282671685,0.0003057857701854895,0.000009485256941914546,1.4692223891175747e-7,1.136403560241531e-9,4.38918860737581e-12],
      [0.4953351543738115,0.3538575967498968,0.12623055908167646,0.02248573549304499,0.002000121136304546,0.0000888407284193058,0.000001970491346531232,2.1824462824850186e-8,1.2070331669944393e-10,3.3335076373708185e-13,4.597167363566425e-16],
      [0.4919071209445078,0.3549871909668937,0.12792306768740921,0.023019275900931915,0.0020684311082411664,0.00009281049159010687,0.0000020795036887126554,2.3266385890838767e-8,1.299884510077341e-10,3.626496143807056e-13,5.05215052110104e-16],
      [0.3803079461404231,0.3786029043143685,0.18820843892087014,0.04671978694496235,0.005791208812768295,0.0003584628927740722,0.000011079643728983848,1.7100704244067922e-7,1.3179799575257556e-9,5.072361830861134e-12,9.748061388478975e-15],
      [0.4957674662337312,0.35371357355878447,0.12601784193736187,0.022419140562286954,0.001991647573771197,0.00008835123671573193,0.0000019571286938333352,2.164874601543272e-8,1.1957839394248262e-10,3.298217538334741e-13,4.542683579784423e-16],
      [0.49731391456924495,0.35319551286897605,0.1252582541072931,0.02218217567426163,0.0019615913446574657,0.0000866202718698911,0.000001910016672496687,2.103107071805233e-8,1.1563577596164231e-10,3.1748971728021535e-13,4.352850174842383e-16],
      [0.49590080205933773,0.3536690824669247,0.1259522675209276,0.022398632029033756,0.0019890404237181557,0.00008820076128130314,0.0000019530243930052474,2.159482114039971e-8,1.192334649636993e-10,3.2874058844228307e-13,4.526005749501195e-16],
      [0.495618006843908,0.35376340508488624,0.12609136433879303,0.022442146452646722,0.001994573525224744,0.00008852018603818387,0.0000019617388622742552,2.1709343129297653e-8,1.1996616619628406e-10,3.3103772379257124e-13,4.561448793759961e-16],
      [0.49731391456924495,0.35319551286897605,0.1252582541072931,0.02218217567426163,0.0019615913446574657,0.0000866202718698911,0.000001910016672496687,2.103107071805233e-8,1.1563577596164231e-10,3.1748971728021535e-13,4.352850174842383e-16],
      [0.017324545449022618,0.09286434548128314,0.24856659625923974,0.33223328348449116,0.22174310329756144,0.07390327999478398,0.012299399726994696,0.0010221408102107847,0.00004241741032198112,8.789905015981658e-7,9.09558891361644e-9],
    ],
    flags: [0.5,0.03,0.05,0.15,0.15,0.1,0.05],
    checklist: [0.3145,0.1,0.0036,0.0024,0.001,0.5,0.05,0.03,0.05,0.05,0.05,0.0024,0.15,0.3,0.105,0.0024,0.0024,0.0058,0.9726,0.0024,0.1024,0.0024,0.3,0.1],
    outP50: 2.843,
    routes: {
      balanced: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:max_utility", difficulty: 3, category: "data_analysis",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["openrouter-gemini-3.8-flash",0.5064,0.4207,0.003306,0.024175,5444.2], ["claude-sonnet-5.5",0.4749,0.3916,0.008014,0.022193,9095.6], ["claude-opus-5.5",0.4414,0.4052,0.016029,0.029891,13110.4], ["claude-haiku-5.5",0.4277,0.3559,0.000401,0.015413,5094.2], ["grok-4.6",0.3212,0.271,0.005228,0.022218,11951.8]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      cheapest: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 3, category: "data_analysis",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["openrouter-gemini-3.8-flash",0.5064,0.4207,0.003306,0.024175,5444.2], ["claude-sonnet-5.5",0.4749,0.3916,0.008014,0.022193,9095.6], ["claude-opus-5.5",0.4414,0.4052,0.016029,0.029891,13110.4], ["claude-haiku-5.5",0.4277,0.3559,0.000401,0.015413,5094.2], ["grok-4.6",0.3212,0.271,0.005228,0.022218,11951.8]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      cheapest75: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 3, category: "data_analysis",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["openrouter-gemini-3.8-flash",0.5064,0.4207,0.003306,0.024175,5444.2], ["claude-sonnet-5.5",0.4749,0.3916,0.008014,0.022193,9095.6], ["claude-opus-5.5",0.4414,0.4052,0.016029,0.029891,13110.4], ["claude-haiku-5.5",0.4277,0.3559,0.000401,0.015413,5094.2], ["grok-4.6",0.3212,0.271,0.005228,0.022218,11951.8]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      quality: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:max_quality", difficulty: 3, category: "data_analysis",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["openrouter-gemini-3.8-flash",0.5064,0.4207,0.003306,0.024175,5444.2], ["claude-sonnet-5.5",0.4749,0.3916,0.008014,0.022193,9095.6], ["claude-opus-5.5",0.4414,0.4052,0.016029,0.029891,13110.4], ["claude-haiku-5.5",0.4277,0.3559,0.000401,0.015413,5094.2], ["grok-4.6",0.3212,0.271,0.005228,0.022218,11951.8]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      escalate: [
        { failed: "openrouter-gemini-3.8-flash", pick: "claude-sonnet-5.5", decidedBy: "escalation_ladder", difficulty: 4, category: "data_analysis",
      distribution: [0.002809,0.032179,0.160844,0.348538,0.320811,0.11851,0.015647,0.000663,0,0],
      ranking: [["claude-sonnet-5.5",0.4549,0.3761,0.008014,0.030494,9095.6], ["claude-opus-5.5",0.405,0.3751,0.016029,0.033534,13110.4], ["claude-haiku-5.5",0.3559,0.2955,0.000401,0.020137,5094.2], ["grok-4.6",0.2935,0.2522,0.005228,0.026177,11951.8], ["kimi-k3",0.2863,0.2457,0.012021,0.033153,19915.7]],
      ladder: ["claude-sonnet-5.5","grok-4.6","claude-opus-5.5"] },
        { failed: "claude-sonnet-5.5", pick: "claude-opus-5.5", decidedBy: "escalation_ladder", difficulty: 6, category: "data_analysis",
      distribution: [0.000024,0.000923,0.015292,0.109504,0.32952,0.384717,0.145756,0.014264,0,0],
      ranking: [["claude-opus-5.5",0.298,0.2654,0.016029,0.03456,13110.4], ["grok-4.6",0.1867,0.1249,0.005228,0.036757,11951.8], ["kimi-k3",0.1815,0.1212,0.012021,0.043684,19915.7], ["glm-5.1",0.1676,0.1113,0.003799,0.035818,15932.5], ["claude-haiku-5.5",0.142,0.1064,0.000401,0.032598,5094.2]],
      ladder: ["claude-opus-5.5"] },
      ],
    },
  },
  {
    text: "Deploy the service to Kubernetes with Helm and add a GitHub Actions pipeline with Terraform for AWS infra.",
    context: {"repoLanguages":[],"filesInScope":null,"requiresTools":false},
    category: [0.002407151395531489,0.002407151395531489,0.002407151395531489,0.002407151395531489,0.002407151395531489,0.002407151395531489,0.002407151395531489,0.002407151395531489,0.002407151395531489,0.002407151395531489,0.9711141832536221,0.002407151395531489,0.002407151395531489],
    difficulty: [0.07010225187509027,0.2421662173081949,0.3660783857773686,0.2421662173081949,0.07010225187509027,0.008880334407509348,0.0004922725420170774,0.000011941553947424021,1.2676373244629106e-7,5.88854681153794e-10],
    skills: [
      [0.04052929959109153,0.1586460104560384,0.31009575537351575,0.30266980561013895,0.14751934786547394,0.03590339190309086,0.004363435747106963,0.0002648062923387297,0.000008024807545987737,1.2143602998989848e-7,9.176289477985585e-10],
      [0.09000078329792363,0.2468764967581504,0.3381581139530387,0.23129513016587683,0.07899866916754618,0.013473476557133317,0.0011474827797074338,0.00004879994048148701,0.0000010363322602617703,1.0989687743598853e-8,5.8194011780292555e-11],
      [0.49138093856699183,0.3551586146039939,0.12818376123848846,0.023102037157577714,0.002079094143785308,0.00009343393550089056,0.0000020967262803943254,2.3495540770247362e-8,1.3147275432013196e-10,3.6736069450029554e-13,5.125735871044377e-16],
      [0.49703441702332013,0.35328947600442645,0.12539538367835804,0.02222485859245033,0.0019669941758599136,0.00008693081502176099,0.0000019184524461638975,2.1141458039263062e-8,1.1633903101564943e-10,3.196852205731921e-13,4.386582332446074e-16],
      [0.4950582720719373,0.35394965488123786,0.1263668833912896,0.022528468321588904,0.002005564651931998,0.00008915552819258964,0.0000019790943446002576,2.193771186487392e-8,1.2142909775605345e-10,3.356300348213665e-13,4.63239386355295e-16],
      [0.49731649349379353,0.35319464519086824,0.12525698913029915,0.022181782136002387,0.001961541552846102,0.00008661741119198666,0.0000019099389967639345,2.1030054715941266e-8,1.1562930596353396e-10,3.174695270241575e-13,4.3525400984711056e-16],
      [0.495905534915333,0.35366750260942087,0.12594994019243735,0.022397904331623867,0.001988947935538554,0.00008819542433121686,0.000001952878855303957,2.159290937310489e-8,1.1922123893063548e-10,3.2870227437071337e-13,4.525414846494371e-16],
      [0.264483543670229,0.36992483059428155,0.25836573841008564,0.09010792105261749,0.015692698386592072,0.0013647053537901585,0.000059263428512329805,0.0000012851128314327193,1.391561346708563e-8,7.524368621633642e-11,2.0316288913520742e-13],
      [0.49731649349379353,0.35319464519086824,0.12525698913029915,0.022181782136002387,0.001961541552846102,0.00008661741119198666,0.0000019099389967639345,2.1030054715941266e-8,1.1562930596353396e-10,3.174695270241575e-13,4.3525400984711056e-16],
      [0.49731649349379353,0.35319464519086824,0.12525698913029915,0.022181782136002387,0.001961541552846102,0.00008661741119198666,0.0000019099389967639345,2.1030054715941266e-8,1.1562930596353396e-10,3.174695270241575e-13,4.3525400984711056e-16],
    ],
    flags: [0.5,0.03,0.05,0.15,0.15,0.1,0.05],
    checklist: [0.98,0.1,0.0036,0.0024,0.001,0.5,0.05,0.03,0.05,0.05,0.05,0.0024,0.15,0.3,0.105,0.0024,0.0024,0.007,0.0024,0.9711,0.1024,0.0024,0.3,0.1],
    outP50: 2.842,
    routes: {
      balanced: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:max_utility", difficulty: 3, category: "devops_infra",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["openrouter-gemini-3.8-flash",0.5851,0.4325,0.003301,0.019191,5433.5], ["claude-sonnet-5.5",0.5877,0.4266,0.008002,0.021363,9076.8], ["claude-opus-5.5",0.4754,0.4177,0.016004,0.029573,13083.7], ["claude-haiku-5.5",0.4406,0.3352,0.0004,0.01589,5083.5], ["grok-4.6",0.3517,0.2766,0.005222,0.022077,11928.9]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      cheapest: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 3, category: "devops_infra",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["openrouter-gemini-3.8-flash",0.5851,0.4325,0.003301,0.019191,5433.5], ["claude-sonnet-5.5",0.5877,0.4266,0.008002,0.021363,9076.8], ["claude-opus-5.5",0.4754,0.4177,0.016004,0.029573,13083.7], ["claude-haiku-5.5",0.4406,0.3352,0.0004,0.01589,5083.5], ["grok-4.6",0.3517,0.2766,0.005222,0.022077,11928.9]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      cheapest75: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 3, category: "devops_infra",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["openrouter-gemini-3.8-flash",0.5851,0.4325,0.003301,0.019191,5433.5], ["claude-sonnet-5.5",0.5877,0.4266,0.008002,0.021363,9076.8], ["claude-opus-5.5",0.4754,0.4177,0.016004,0.029573,13083.7], ["claude-haiku-5.5",0.4406,0.3352,0.0004,0.01589,5083.5], ["grok-4.6",0.3517,0.2766,0.005222,0.022077,11928.9]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      quality: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:max_quality", difficulty: 3, category: "devops_infra",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["openrouter-gemini-3.8-flash",0.5851,0.4325,0.003301,0.019191,5433.5], ["claude-sonnet-5.5",0.5877,0.4266,0.008002,0.021363,9076.8], ["claude-opus-5.5",0.4754,0.4177,0.016004,0.029573,13083.7], ["claude-haiku-5.5",0.4406,0.3352,0.0004,0.01589,5083.5], ["grok-4.6",0.3517,0.2766,0.005222,0.022077,11928.9]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      escalate: [
        { failed: "openrouter-gemini-3.8-flash", pick: "claude-sonnet-5.5", decidedBy: "escalation_ladder", difficulty: 4, category: "devops_infra",
      distribution: [0.002788,0.031944,0.159756,0.346805,0.321028,0.120489,0.01646,0.00073,0,0],
      ranking: [["claude-sonnet-5.5",0.5677,0.4012,0.008002,0.029563,9076.8], ["claude-opus-5.5",0.4383,0.373,0.016004,0.033563,13083.7], ["claude-haiku-5.5",0.3675,0.2569,0.0004,0.021209,5083.5], ["grok-4.6",0.3225,0.2409,0.005222,0.026479,11928.9], ["kimi-k3",0.3141,0.2339,0.012003,0.033455,19875.6]],
      ladder: ["claude-sonnet-5.5","grok-4.6","claude-opus-5.5"] },
        { failed: "claude-sonnet-5.5", pick: "claude-opus-5.5", decidedBy: "escalation_ladder", difficulty: 6, category: "devops_infra",
      distribution: [0.000023,0.000887,0.014717,0.105695,0.321032,0.385123,0.155611,0.016913,0,0],
      ranking: [["claude-opus-5.5",0.3287,0.2661,0.016004,0.034515,13083.7], ["grok-4.6",0.2097,0.122,0.005222,0.036833,11928.9], ["kimi-k3",0.2035,0.118,0.012003,0.043759,19875.6], ["glm-5.1",0.1905,0.1097,0.003795,0.035848,15900.5], ["openrouter-deepseek-v4-flash",0.1596,0.0905,0.000339,0.033087,5833.5]],
      ladder: ["claude-opus-5.5"] },
      ],
    },
  },
  {
    text: "Research the state of the art in vector databases and compare the options for our latency budget.",
    context: {"repoLanguages":[],"filesInScope":null,"requiresTools":false},
    category: [0.002407151395531489,0.002407151395531489,0.002407151395531489,0.002407151395531489,0.002407151395531489,0.9711141832536221,0.002407151395531489,0.002407151395531489,0.002407151395531489,0.002407151395531489,0.002407151395531489,0.002407151395531489,0.002407151395531489],
    difficulty: [0.008802168215428391,0.06948520010272208,0.2400346296686997,0.3628561024593932,0.2400346296686997,0.06948520010272208,0.008802168215428391,0.0004879394765817319,0.000011836442387795126,1.2564793682367161e-7],
    skills: [
      [0.4837140354890405,0.35759668130237293,0.13200940694493224,0.024334525935728154,0.00223999737826143,0.00010296241956863475,0.000002363287616135498,2.7087007532445912e-8,1.5502869369382532e-10,4.430673589367656e-13,6.323158017689995e-16],
      [0.4930793433681924,0.3546034150691382,0.12734316172530172,0.022835732812676635,0.0020448473225385196,0.0000914352025333426,0.000002041609063410287,2.2763463879275063e-8,1.2673913013013254e-10,3.523625183283405e-13,4.891874403366088e-16],
      [0.016040298778534457,0.08826027605338269,0.2425072457545808,0.3327290857816698,0.22796250679024826,0.07799067716044557,0.01332381420635732,0.0011366350778502102,0.00004841948336449539,0.000001029973041120274,1.0940525268570385e-8],
      [0.495905534915333,0.35366750260942087,0.12594994019243735,0.022397904331623867,0.001988947935538554,0.00008819542433121686,0.000001952878855303957,2.159290937310489e-8,1.1922123893063548e-10,3.2870227437071337e-13,4.525414846494371e-16],
      [0.08864851507904781,0.24500324490464884,0.3381261948965757,0.2330195760827327,0.08018859575467177,0.01377968908245578,0.00118242291738466,0.00005066556246029506,0.000001084075446021104,1.1582778658925725e-8,6.179774335966184e-11],
      [0.0017521568834458583,0.018408938642991937,0.0965808717540756,0.25302305887478777,0.33100586745055555,0.21623096795817534,0.07053532998934227,0.011489526265387361,0.0009345534646833794,0.000037958827686292196,7.698888686445586e-7],
      [0.4942104979213086,0.3542306282104097,0.1267847043057453,0.022659703592770267,0.002022312177400817,0.00009012572661136807,0.0000020056538015304075,2.2287931932030565e-8,1.236773537202024e-10,3.427024470639939e-13,4.741883027169986e-16],
      [0.4933622161348396,0.3545104166168293,0.1272034015098277,0.022791612831182334,0.002039191454755962,0.00009110612098089825,0.0000020325616140406645,2.2643653084032126e-8,1.259667357867991e-10,3.499224997731521e-13,4.853940749272218e-16],
      [0.4967522827957057,0.3533841773744823,0.12553387610900038,0.022268008941155645,0.001972461091256765,0.00008724531458256284,0.000001927002999105576,2.125344218733211e-8,1.1705306100340506e-10,3.2191623685084937e-13,4.420888880808574e-16],
      [0.4967522827957057,0.3533841773744823,0.12553387610900038,0.022268008941155645,0.001972461091256765,0.00008724531458256284,0.000001927002999105576,2.125344218733211e-8,1.1705306100340506e-10,3.2191623685084937e-13,4.420888880808574e-16],
    ],
    flags: [0.2689,0.03,0.05,0.15,0.15,0.1,0.05],
    checklist: [0.0144,0.1,0.0036,0.0024,0.001,0.2689,0.05,0.03,0.05,0.05,0.05,0.0024,0.15,0.3,0.105,0.0024,0.0024,0.5882,0.0024,0.0024,0.1024,0.0024,0.05,0.1],
    outP50: 3.019,
    routes: {
      balanced: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:max_utility", difficulty: 4, category: "research",
      distribution: [0.008802,0.069485,0.240035,0.362856,0.240035,0.069485,0.008802,0.000488,0.000012,0],
      ranking: [["openrouter-gemini-3.8-flash",0.5937,0.4687,0.004742,0.027581,7764.8], ["claude-sonnet-5.5",0.5596,0.4465,0.011495,0.02519,13190.8], ["claude-opus-5.5",0.5122,0.4633,0.02299,0.03627,18912], ["claude-haiku-5.5",0.4586,0.3505,0.000575,0.016645,7414.8], ["grok-4.6",0.3804,0.3059,0.007316,0.024491,16924.6]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      cheapest: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 4, category: "research",
      distribution: [0.008802,0.069485,0.240035,0.362856,0.240035,0.069485,0.008802,0.000488,0.000012,0],
      ranking: [["openrouter-gemini-3.8-flash",0.5937,0.4687,0.004742,0.027581,7764.8], ["claude-sonnet-5.5",0.5596,0.4465,0.011495,0.02519,13190.8], ["claude-opus-5.5",0.5122,0.4633,0.02299,0.03627,18912], ["claude-haiku-5.5",0.4586,0.3505,0.000575,0.016645,7414.8], ["grok-4.6",0.3804,0.3059,0.007316,0.024491,16924.6]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      cheapest75: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 4, category: "research",
      distribution: [0.008802,0.069485,0.240035,0.362856,0.240035,0.069485,0.008802,0.000488,0.000012,0],
      ranking: [["openrouter-gemini-3.8-flash",0.5937,0.4687,0.004742,0.027581,7764.8], ["claude-sonnet-5.5",0.5596,0.4465,0.011495,0.02519,13190.8], ["claude-opus-5.5",0.5122,0.4633,0.02299,0.03627,18912], ["claude-haiku-5.5",0.4586,0.3505,0.000575,0.016645,7414.8], ["grok-4.6",0.3804,0.3059,0.007316,0.024491,16924.6]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      quality: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:max_quality", difficulty: 4, category: "research",
      distribution: [0.008802,0.069485,0.240035,0.362856,0.240035,0.069485,0.008802,0.000488,0.000012,0],
      ranking: [["openrouter-gemini-3.8-flash",0.5937,0.4687,0.004742,0.027581,7764.8], ["claude-sonnet-5.5",0.5596,0.4465,0.011495,0.02519,13190.8], ["claude-opus-5.5",0.5122,0.4633,0.02299,0.03627,18912], ["claude-haiku-5.5",0.4586,0.3505,0.000575,0.016645,7414.8], ["grok-4.6",0.3804,0.3059,0.007316,0.024491,16924.6]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      escalate: [
        { failed: "openrouter-gemini-3.8-flash", pick: "claude-sonnet-5.5", decidedBy: "escalation_ladder", difficulty: 5, category: "research",
      distribution: [0.000118,0.003085,0.035242,0.174637,0.368173,0.312937,0.096019,0.009481,0.000309,0],
      ranking: [["claude-sonnet-5.5",0.4159,0.2935,0.011495,0.041869,13190.8], ["claude-opus-5.5",0.4476,0.3899,0.02299,0.042207,18912], ["claude-haiku-5.5",0.3068,0.2094,0.000575,0.034563,7414.8], ["grok-4.6",0.2925,0.1988,0.007316,0.041761,16924.6], ["kimi-k3",0.2886,0.1958,0.017243,0.051815,28618]],
      ladder: ["claude-opus-5.5","claude-sonnet-5.5","grok-4.6"] },
        { failed: "claude-sonnet-5.5", pick: "claude-opus-5.5", decidedBy: "escalation_ladder", difficulty: 6, category: "research",
      distribution: [0,0.000035,0.001309,0.021432,0.147699,0.396614,0.348968,0.079588,0.004355,0],
      ranking: [["claude-opus-5.5",0.371,0.3137,0.02299,0.041736,18912], ["grok-4.6",0.2309,0.1413,0.007316,0.044232,16924.6], ["kimi-k3",0.2277,0.1391,0.017243,0.054252,28618], ["glm-5.1",0.2079,0.1257,0.00533,0.042915,22894.4], ["openrouter-deepseek-v4-flash",0.1784,0.1063,0.000496,0.038916,8164.8]],
      ladder: ["claude-opus-5.5"] },
      ],
    },
  },
  {
    text: "Write a design doc and roadmap with milestones for moving our architecture to event sourcing.",
    context: {"repoLanguages":[],"filesInScope":null,"requiresTools":false},
    category: [0.002370691522343197,0.002370691522343197,0.002370691522343197,0.002370691522343197,0.002370691522343197,0.002370691522343197,0.9564052206023717,0.01751717265185319,0.002370691522343197,0.002370691522343197,0.002370691522343197,0.002370691522343197,0.002370691522343197],
    difficulty: [0.008802168215428391,0.06948520010272208,0.2400346296686997,0.3628561024593932,0.2400346296686997,0.06948520010272208,0.008802168215428391,0.0004879394765817319,0.000011836442387795126,1.2564793682367161e-7],
    skills: [
      [0.48036093376424027,0.35862755552362496,0.13369840966299595,0.024889457838159778,0.002313722348729964,0.00010740231842722694,0.00000248956047780985,2.8816306527135473e-8,1.6655610625080954e-10,4.807169253403688e-13,6.928271162287724e-16],
      [0.4931693245000347,0.354573848847873,0.12729869680181868,0.02282169114094525,0.0020430467249434475,0.00009133040522786263,0.000002038727024660559,2.2725287426326772e-8,1.2649294375336324e-10,3.515845839963717e-13,4.87977680765559e-16],
      [0.006184079085876941,0.04594013934907805,0.1704182852841101,0.3156797209477117,0.2920006287489738,0.13487377058047512,0.031108410496964462,0.0035829005450694847,0.00020606218226784914,0.000005917911230211473,8.486824231374822e-8],
      [0.49595257437416995,0.3536517982556153,0.12592681013208548,0.02239067280845344,0.001988028906605637,0.00008814239680664653,0.000001951432917760767,2.1573917178565016e-8,1.1909979048557064e-10,3.2832170741258784e-13,4.519545963826243e-16],
      [0.0848746055724851,0.23965099592998415,0.33789931942161244,0.23790414331067714,0.08364178724740298,0.014684231156005338,0.0012873176699782303,0.00005635427388477928,0.000001231897562695574,1.3447109562999139e-8,7.329762462875514e-11],
      [0.49267385993859103,0.3547364603794531,0.12754362200416297,0.02289909261092947,0.0020529785455745465,0.00009190881315298744,0.0000020546436717225266,2.2936253584783972e-8,1.278542173400351e-10,3.5588873735462673e-13,4.946750887558339e-16],
      [0.49428328239491787,0.35420655865431583,0.12674880831300223,0.022648413258941746,0.0020208695808755415,0.000090042055865587,0.000002003360597870884,2.2257657900521003e-8,1.2348278277079927e-10,3.4208967217179383e-13,4.732385635472823e-16],
      [0.001987760174322774,0.02021339072095648,0.10264102173172178,0.26026116648769326,0.32953715438359193,0.20835600041841332,0.06578308657761789,0.010371201962498565,0.0008164893905595167,0.00003209804710477931,6.301055196515662e-7],
      [0.4967864725925178,0.35337270913391916,0.12551708951505364,0.02226277639594906,0.0019717978928726117,0.00008720714762546842,0.0000019259649319925657,2.123984183629657e-8,1.1696631059733402e-10,3.2164508113987975e-13,4.4167177518557826e-16],
      [0.4967864725925178,0.35337270913391916,0.12551708951505364,0.02226277639594906,0.0019717978928726117,0.00008720714762546842,0.0000019259649319925657,2.123984183629657e-8,1.1696631059733402e-10,3.2164508113987975e-13,4.4167177518557826e-16],
    ],
    flags: [0.2689,0.03,0.05,0.15,0.15,0.1,0.05],
    checklist: [0.0142,0.1,0.0036,0.0024,0.0009,0.2689,0.05,0.03,0.05,0.05,0.05,0.0024,0.15,0.3,0.105,0.9564,0.0024,0.499,0.0024,0.0024,0.95,0.0024,0.05,0.1],
    outP50: 2.923,
    routes: {
      balanced: { failed: null, pick: "claude-sonnet-5.5", decidedBy: "policy:max_utility", difficulty: 4, category: "planning",
      distribution: [0.008802,0.069485,0.240035,0.362856,0.240035,0.069485,0.008802,0.000488,0.000012,0],
      ranking: [["claude-sonnet-5.5",0.7557,0.6698,0.009421,0.017308,10753.3], ["openrouter-gemini-3.8-flash",0.6889,0.5993,0.003886,0.015675,6383.5], ["claude-haiku-5.5",0.6439,0.5755,0.000471,0.012959,6033.5], ["claude-opus-5.5",0.5741,0.532,0.018843,0.032612,15458.8], ["grok-4.6",0.5196,0.4464,0.006071,0.022359,13964.7]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-haiku-5.5"] },
      cheapest: { failed: null, pick: "claude-haiku-5.5", decidedBy: "policy:cheapest_above_threshold", difficulty: 4, category: "planning",
      distribution: [0.008802,0.069485,0.240035,0.362856,0.240035,0.069485,0.008802,0.000488,0.000012,0],
      ranking: [["claude-haiku-5.5",0.6439,0.5755,0.000471,0.012959,6033.5], ["claude-sonnet-5.5",0.7557,0.6698,0.009421,0.017308,10753.3], ["openrouter-gemini-3.8-flash",0.6889,0.5993,0.003886,0.015675,6383.5], ["claude-opus-5.5",0.5741,0.532,0.018843,0.032612,15458.8], ["grok-4.6",0.5196,0.4464,0.006071,0.022359,13964.7]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-haiku-5.5"] },
      cheapest75: { failed: null, pick: "claude-sonnet-5.5", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 4, category: "planning",
      distribution: [0.008802,0.069485,0.240035,0.362856,0.240035,0.069485,0.008802,0.000488,0.000012,0],
      ranking: [["claude-sonnet-5.5",0.7557,0.6698,0.009421,0.017308,10753.3], ["openrouter-gemini-3.8-flash",0.6889,0.5993,0.003886,0.015675,6383.5], ["claude-haiku-5.5",0.6439,0.5755,0.000471,0.012959,6033.5], ["claude-opus-5.5",0.5741,0.532,0.018843,0.032612,15458.8], ["grok-4.6",0.5196,0.4464,0.006071,0.022359,13964.7]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-haiku-5.5"] },
      quality: { failed: null, pick: "claude-sonnet-5.5", decidedBy: "policy:max_quality", difficulty: 4, category: "planning",
      distribution: [0.008802,0.069485,0.240035,0.362856,0.240035,0.069485,0.008802,0.000488,0.000012,0],
      ranking: [["claude-sonnet-5.5",0.7557,0.6698,0.009421,0.017308,10753.3], ["openrouter-gemini-3.8-flash",0.6889,0.5993,0.003886,0.015675,6383.5], ["claude-haiku-5.5",0.6439,0.5755,0.000471,0.012959,6033.5], ["claude-opus-5.5",0.5741,0.532,0.018843,0.032612,15458.8], ["grok-4.6",0.5196,0.4464,0.006071,0.022359,13964.7]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-haiku-5.5"] },
      escalate: [
        { failed: "claude-sonnet-5.5", pick: "claude-opus-5.5", decidedBy: "policy:max_utility", difficulty: 5, category: "planning",
      distribution: [0.000108,0.002828,0.032386,0.161791,0.349987,0.320454,0.116774,0.015047,0.000626,0],
      ranking: [["claude-opus-5.5",0.4588,0.4081,0.018843,0.032981,15458.8], ["openrouter-gemini-3.8-flash",0.4075,0.3089,0.003886,0.03073,6383.5], ["claude-haiku-5.5",0.3527,0.2853,0.000471,0.028232,6033.5], ["codex-gpt-6-luna",0.3302,0.2792,0.000471,0.028467,12469.1], ["grok-4.6",0.3203,0.2436,0.006071,0.035453,13964.7]],
      ladder: ["claude-opus-5.5"] },
        { failed: "claude-opus-5.5", pick: "claude-fable-5", decidedBy: "escalation:strongest_left", difficulty: 7, category: "planning",
      distribution: [0,0.000016,0.000667,0.012214,0.09649,0.318626,0.400985,0.156342,0.014659,0],
      ranking: [["claude-fable-5",0.1885,0.1475,0.047106,0.064558,14858.8], ["codex-gpt-6-luna",0.3531,0.3002,0.000471,0.018714,12469.1], ["grok-4.6",0.2613,0.2085,0.006071,0.022275,13964.7], ["kimi-k3",0.2569,0.2048,0.014132,0.030411,23438.2], ["claude-haiku-5.5",0.2557,0.1996,0.000471,0.016855,6033.5]],
      ladder: ["codex-gpt-6-luna","claude-haiku-5.5","grok-4.6"] },
      ],
    },
  },
  {
    text: "修复登录页面的错误：用户输入密码后点击按钮没有反应，控制台显示 TypeError。",
    context: {"repoLanguages":["javascript"],"filesInScope":null,"requiresTools":false},
    category: [0.5172951508163174,0.04246217174290693,0.04246217174290693,0.04246217174290693,0.04246217174290693,0.04246217174290693,0.04246217174290693,0.04246217174290693,0.04246217174290693,0.04246217174290693,0.04246217174290693,0.04246217174290693,0.015620960011706412],
    difficulty: [0.07010225187509027,0.2421662173081949,0.3660783857773686,0.2421662173081949,0.07010225187509027,0.008880334407509348,0.0004922725420170774,0.000011941553947424021,1.2676373244629106e-7,5.88854681153794e-10],
    skills: [
      [0.06365968457546195,0.20568415512491334,0.3318515126559841,0.267358118255147,0.10755969447391688,0.021607889675118168,0.0021676130521051675,0.0001085819835161074,0.000002716066469268741,3.3925763251795125e-8,2.11604778047579e-10],
      [0.375475430475737,0.3789911685221363,0.19102194629205124,0.048077740753069156,0.006042427478650416,0.00037921495126080895,0.000011884093686645567,1.8597445368412458e-7,1.4532727362307012e-9,5.6708423038672445e-12,1.1049805271801299e-14],
      [0.20797948512669834,0.34896030430520564,0.29237360654049876,0.12232265892704718,0.02555537571614533,0.0026660251236562036,0.0001388841914805367,0.0000036128339541830414,4.692991834863202e-8,3.0440950237129524e-10,9.85991614553771e-13],
      [0.4638198041121842,0.3633914285262375,0.14216957987632525,0.027774438682850355,0.0027095084583521243,0.00013199039887837118,0.000003210707786769409,3.9000109923667065e-8,2.365579188054884e-10,7.164992828752311e-13,1.0836789543790758e-15],
      [0.44099927509335674,0.3690583950055711,0.1542264676011045,0.03218320890735435,0.003353562362424624,0.00017449783343335604,0.000004533987319800346,5.882706391093322e-8,3.8113659936167464e-10,1.2330785588345975e-12,1.9920830829648576e-15],
      [0.4688913638410947,0.36198824668927426,0.139547903240471,0.026863263428015673,0.0025822651623573305,0.00012395085054137152,0.0000029710146687604487,3.556040435604517e-8,2.1253731758687e-10,6.343227815994617e-13,9.453487042906994e-16],
      [0.44341530319695394,0.3685095007883388,0.1529302190818794,0.03169162745228787,0.003279460339373065,0.00016945985635809886,0.000004372581314968982,5.633983426208493e-8,3.6249318434466795e-10,1.1646374076389428e-12,1.868479060349595e-15],
      [0.32339161316723275,0.3792943797755216,0.22214199721903968,0.06496681060088541,0.009487658205631841,0.0006918837406638467,0.000025194969011610803,4.581430915275058e-7,4.16001661748802e-9,1.8862341290008764e-11,4.2707361537504593e-14],
      [0.4688913638410947,0.36198824668927426,0.139547903240471,0.026863263428015673,0.0025822651623573305,0.00012395085054137152,0.0000029710146687604487,3.556040435604517e-8,2.1253731758687e-10,6.343227815994617e-13,9.453487042906994e-16],
      [0.4688913638410947,0.36198824668927426,0.139547903240471,0.026863263428015673,0.0025822651623573305,0.00012395085054137152,0.0000029710146687604487,3.556040435604517e-8,2.1253731758687e-10,6.343227815994617e-13,9.453487042906994e-16],
    ],
    flags: [0.5,0.03,0.05,0.15,0.15,0.1,0.05],
    checklist: [0.98,0.1,0.5385,0.0425,0.017,0.5,0.05,0.03,0.05,0.05,0.05,0.0425,0.15,0.3,0.105,0.0425,0.0425,0.1017,0.0425,0.0425,0.1425,0.0425,0.3,0.1],
    outP50: 3.031,
    routes: {
      balanced: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:max_utility:equal_p_cheaper", difficulty: 3, category: "implementation",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["openrouter-gemini-3.8-flash",0.531,0.4453,0.004851,0.028991,7959.9], ["claude-opus-5.5",0.5192,0.4896,0.02352,0.036203,19399.8], ["claude-sonnet-5.5",0.4865,0.3965,0.01176,0.038022,13535.2], ["claude-haiku-5.5",0.4422,0.3928,0.000588,0.027013,7609.9], ["grok-4.6",0.3521,0.2866,0.007464,0.038512,17342.7]],
      ladder: ["openrouter-gemini-3.8-flash","claude-haiku-5.5","claude-opus-5.5"] },
      cheapest: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 3, category: "implementation",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["claude-opus-5.5",0.5192,0.4896,0.02352,0.036203,19399.8], ["openrouter-gemini-3.8-flash",0.531,0.4453,0.004851,0.028991,7959.9], ["claude-sonnet-5.5",0.4865,0.3965,0.01176,0.038022,13535.2], ["claude-haiku-5.5",0.4422,0.3928,0.000588,0.027013,7609.9], ["grok-4.6",0.3521,0.2866,0.007464,0.038512,17342.7]],
      ladder: ["openrouter-gemini-3.8-flash","claude-haiku-5.5","claude-opus-5.5"] },
      cheapest75: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 3, category: "implementation",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["claude-opus-5.5",0.5192,0.4896,0.02352,0.036203,19399.8], ["openrouter-gemini-3.8-flash",0.531,0.4453,0.004851,0.028991,7959.9], ["claude-sonnet-5.5",0.4865,0.3965,0.01176,0.038022,13535.2], ["claude-haiku-5.5",0.4422,0.3928,0.000588,0.027013,7609.9], ["grok-4.6",0.3521,0.2866,0.007464,0.038512,17342.7]],
      ladder: ["openrouter-gemini-3.8-flash","claude-haiku-5.5","claude-opus-5.5"] },
      quality: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:max_quality", difficulty: 3, category: "implementation",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["claude-opus-5.5",0.5192,0.4896,0.02352,0.036203,19399.8], ["openrouter-gemini-3.8-flash",0.531,0.4453,0.004851,0.028991,7959.9], ["claude-sonnet-5.5",0.4865,0.3965,0.01176,0.038022,13535.2], ["claude-haiku-5.5",0.4422,0.3928,0.000588,0.027013,7609.9], ["grok-4.6",0.3521,0.2866,0.007464,0.038512,17342.7]],
      ladder: ["openrouter-gemini-3.8-flash","claude-haiku-5.5","claude-opus-5.5"] },
      escalate: [
        { failed: "openrouter-gemini-3.8-flash", pick: "claude-haiku-5.5", decidedBy: "escalation_ladder", difficulty: 4, category: "implementation",
      distribution: [0.002794,0.032009,0.160063,0.347305,0.320998,0.119925,0.016201,0.000706,0,0],
      ranking: [["claude-haiku-5.5",0.3691,0.3055,0.000588,0.030812,7609.9], ["claude-opus-5.5",0.482,0.4525,0.02352,0.040909,19399.8], ["claude-sonnet-5.5",0.4661,0.3859,0.01176,0.038486,13535.2], ["grok-4.6",0.3303,0.2658,0.007464,0.039417,17342.7], ["kimi-k3",0.3225,0.2589,0.01764,0.049892,29349.7]],
      ladder: ["claude-opus-5.5","claude-sonnet-5.5","grok-4.6"] },
        { failed: "claude-haiku-5.5", pick: "claude-opus-5.5", decidedBy: "escalation_ladder", difficulty: 6, category: "implementation",
      distribution: [0.000025,0.000955,0.015819,0.113017,0.33755,0.384739,0.13623,0.011664,0,0],
      ranking: [["claude-opus-5.5",0.3879,0.3497,0.02352,0.044174,19399.8], ["claude-sonnet-5.5",0.2326,0.1686,0.01176,0.047944,13535.2], ["grok-4.6",0.2012,0.1489,0.007464,0.044503,17342.7], ["kimi-k3",0.1956,0.1445,0.01764,0.054871,29349.7], ["glm-5.1",0.1821,0.1339,0.00544,0.043131,23479.8]],
      ladder: ["claude-opus-5.5","grok-4.6","kimi-k3"] },
      ],
    },
  },
  {
    text: "Ajoute une fonctionnalité d'export CSV à la page « Rapports » — café, naïve, Zürich 🚀✨ résumé.",
    context: {"repoLanguages":[],"filesInScope":null,"requiresTools":false},
    category: [0.03879260018439076,0.03879260018439076,0.03879260018439076,0.03879260018439076,0.03879260018439076,0.03879260018439076,0.03879260018439076,0.03879260018439076,0.2866406989858508,0.2866406989858508,0.03879260018439076,0.03879260018439076,0.03879260018439076],
    difficulty: [0.07010225187509027,0.2421662173081949,0.3660783857773686,0.2421662173081949,0.07010225187509027,0.008880334407509348,0.0004922725420170774,0.000011941553947424021,1.2676373244629106e-7,5.88854681153794e-10],
    skills: [
      [0.14753887957365203,0.3092610013505672,0.3237057726311583,0.16919298029915766,0.04415916436708345,0.005755273441219807,0.00037455680175794303,0.000012172394621407449,1.9753359543887338e-7,1.6007095046575546e-9,6.4772504296640675e-12],
      [0.4389224038474085,0.3695203840936668,0.15534442148150296,0.03261065585464714,0.0034184561569469848,0.00017893986487607606,0.00000467725239054021,6.104936007497925e-8,3.979037536785008e-10,1.2950351793157799e-12,2.104707292414416e-15],
      [0.372979462760945,0.37916890408089987,0.19248066806996642,0.04879194504548826,0.00617612041552578,0.0003903821829553489,0.000012321705695841903,1.9420405082599517e-7,1.5284539098908486e-9,6.0069362068529556e-12,1.1788547619819823e-14],
      [0.43709869772773474,0.3699185098854748,0.15632888241715168,0.032989747623311326,0.0034763650328407405,0.00018292723185137305,0.000004806599775174936,6.30672901700451e-8,4.132158672893309e-10,1.3519368896158713e-12,2.208729120549071e-15],
      [0.43423287020435103,0.37052980063110996,0.15788112053796935,0.03359261922264956,0.003569144606561123,0.0001893612146797091,0.000005016773887311107,6.636890211023302e-8,4.384411917470016e-10,1.4463209446102072e-12,2.3824544768238096e-15],
      [0.4715157808875855,0.3612420621438121,0.13819966900192654,0.026401117061817848,0.002518513089928799,0.00011997002017969025,0.000002853697016278155,3.389608969432855e-8,2.0104716297124373e-10,5.954604313179511e-13,8.806725828596711e-16],
      [0.4482799349447176,0.3673671846797663,0.15033428266998766,0.030720077646797843,0.003134679893533009,0.00015972419104270323,0.000004064010356413085,5.163515969866e-8,3.2759921536149913e-10,1.0378791585104784e-12,1.6419402114945388e-15],
      [0.44360499561204264,0.368465884812603,0.15282864038626337,0.03165328767686334,0.0032737047601909914,0.000169070098148991,0.00000436014276254864,5.614889630056919e-8,3.6106745775885994e-10,1.1594234559129953e-12,1.8590986094036993e-15],
      [0.2927101963389075,0.37582699928208424,0.24095986526105123,0.07714504854866573,0.01233326353386192,0.0009845880855148463,0.00003924982732499557,7.813174691517559e-7,7.76647464198425e-9,3.8550226345912954e-11,9.555128806493685e-14],
      [0.2927101963389075,0.37582699928208424,0.24095986526105123,0.07714504854866573,0.01233326353386192,0.0009845880855148463,0.00003924982732499557,7.813174691517559e-7,7.76647464198425e-9,3.8550226345912954e-11,9.555128806493685e-14],
    ],
    flags: [0.2689,0.03,0.05,0.15,0.15,0.1,0.05],
    checklist: [0.4806,0.1,0.1821,0.0388,0.0155,0.2689,0.05,0.03,0.05,0.05,0.05,0.0388,0.15,0.3,0.105,0.0388,0.2866,0.1125,0.2866,0.0388,0.1388,0.0388,0.3,0.1],
    outP50: 2.966,
    routes: {
      balanced: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:max_utility:equal_p_cheaper", difficulty: 3, category: "ui_frontend",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["openrouter-gemini-3.8-flash",0.4847,0.4291,0.004246,0.027417,6964.7], ["claude-opus-5.5",0.4918,0.4576,0.020586,0.033736,16911.6], ["claude-sonnet-5.5",0.4832,0.4033,0.010293,0.034509,11778.8], ["claude-haiku-5.5",0.4246,0.3649,0.000515,0.026291,6614.7], ["grok-4.6",0.3413,0.2836,0.006594,0.035669,15210]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      cheapest: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 3, category: "ui_frontend",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["claude-opus-5.5",0.4918,0.4576,0.020586,0.033736,16911.6], ["openrouter-gemini-3.8-flash",0.4847,0.4291,0.004246,0.027417,6964.7], ["claude-sonnet-5.5",0.4832,0.4033,0.010293,0.034509,11778.8], ["claude-haiku-5.5",0.4246,0.3649,0.000515,0.026291,6614.7], ["grok-4.6",0.3413,0.2836,0.006594,0.035669,15210]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      cheapest75: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 3, category: "ui_frontend",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["claude-opus-5.5",0.4918,0.4576,0.020586,0.033736,16911.6], ["openrouter-gemini-3.8-flash",0.4847,0.4291,0.004246,0.027417,6964.7], ["claude-sonnet-5.5",0.4832,0.4033,0.010293,0.034509,11778.8], ["claude-haiku-5.5",0.4246,0.3649,0.000515,0.026291,6614.7], ["grok-4.6",0.3413,0.2836,0.006594,0.035669,15210]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      quality: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:max_quality", difficulty: 3, category: "ui_frontend",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["claude-opus-5.5",0.4918,0.4576,0.020586,0.033736,16911.6], ["openrouter-gemini-3.8-flash",0.4847,0.4291,0.004246,0.027417,6964.7], ["claude-sonnet-5.5",0.4832,0.4033,0.010293,0.034509,11778.8], ["claude-haiku-5.5",0.4246,0.3649,0.000515,0.026291,6614.7], ["grok-4.6",0.3413,0.2836,0.006594,0.035669,15210]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      escalate: [
        { failed: "openrouter-gemini-3.8-flash", pick: "claude-sonnet-5.5", decidedBy: "escalation_ladder", difficulty: 4, category: "ui_frontend",
      distribution: [0.002789,0.031955,0.159813,0.346912,0.32106,0.120377,0.016375,0.000719,0,0],
      ranking: [["claude-sonnet-5.5",0.4628,0.3975,0.010293,0.034745,11778.8], ["claude-opus-5.5",0.4546,0.4267,0.020586,0.037954,16911.6], ["claude-haiku-5.5",0.3525,0.2962,0.000515,0.029081,6614.7], ["grok-4.6",0.3162,0.2686,0.006594,0.036279,15210], ["kimi-k3",0.3089,0.262,0.015439,0.045393,25617.5]],
      ladder: ["claude-opus-5.5","claude-sonnet-5.5","grok-4.6"] },
        { failed: "claude-sonnet-5.5", pick: "claude-opus-5.5", decidedBy: "escalation_ladder", difficulty: 6, category: "ui_frontend",
      distribution: [0.000024,0.000896,0.014863,0.106681,0.323397,0.385458,0.152757,0.015924,0,0],
      ranking: [["claude-opus-5.5",0.343,0.3125,0.020586,0.03887,16911.6], ["grok-4.6",0.1823,0.134,0.006594,0.04174,15210], ["kimi-k3",0.1773,0.1302,0.015439,0.050743,25617.5], ["glm-5.1",0.1645,0.1202,0.004801,0.040508,20494], ["claude-haiku-5.5",0.1412,0.1094,0.000515,0.036659,6614.7]],
      ladder: ["claude-opus-5.5"] },
      ],
    },
  },
  {
    text: "make it better somehow, whatever looks nice",
    context: {"repoLanguages":[],"filesInScope":null,"requiresTools":false},
    category: [0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.5037732659212077],
    difficulty: [0.26042241504100716,0.39367595686200485,0.26042241504100716,0.0753870541318737,0.009549796658185963,0.0005293835187891202,0.000012841792521261797,1.363200768060148e-7,6.332467008769843e-10,1.2872561938229209e-12],
    skills: [
      [0.3997656021167745,0.37646474621467807,0.17703120022997698,0.04157018182915476,0.0048743941540525795,0.000285407889553304,0.00000834483807381734,1.218362331728279e-7,8.882631031755749e-10,3.2338017503091143e-12,5.878841761825174e-15],
      [0.4696855671013764,0.36176387395190757,0.13913929102797062,0.026722740008830556,0.0025628240826931826,0.0001227335274092928,0.000002935041496359852,3.5048697668272385e-8,2.089951146284622e-10,6.223103059980141e-13,9.253040479653792e-16],
      [0.3787355893939613,0.3787355893939613,0.18912229397007563,0.047158061730467465,0.005871861130698477,0.00036509191464740524,0.000011335358607111568,1.7574174033692802e-7,1.3605709418210282e-9,5.2598586051673696e-12,1.0153915800318296e-14],
      [0.47951949381616477,0.35888283686647526,0.13412376037929807,0.025030260109401185,0.0023325535029811947,0.00010854366346505101,0.0000025222256990054468,2.9266448733491254e-8,1.6957534832024078e-10,4.906389454058291e-13,7.088721730781908e-16],
      [0.35776563026766456,0.37990912572483493,0.20145008028671993,0.053341076191906665,0.007052818573791364,0.00046566142262679784,0.000015352687809141847,2.527581609304215e-7,2.0779379008805215e-9,8.530344136202813e-12,1.7486671413529027e-14],
      [0.47951949381616477,0.35888283686647526,0.13412376037929807,0.025030260109401185,0.0023325535029811947,0.00010854366346505101,0.0000025222256990054468,2.9266448733491254e-8,1.6957534832024078e-10,4.906389454058291e-13,7.088721730781908e-16],
      [0.4746094006290453,0.3603450307763566,0.13661781922543317,0.025864421522659733,0.0024451460238906117,0.00011542860332778155,0.000002721000935471194,3.202952891558079e-8,1.8826908897260122e-10,5.526040973900832e-13,8.09945487640396e-16],
      [0.47951949381616477,0.35888283686647526,0.13412376037929807,0.025030260109401185,0.0023325535029811947,0.00010854366346505101,0.0000025222256990054468,2.9266448733491254e-8,1.6957534832024078e-10,4.906389454058291e-13,7.088721730781908e-16],
      [0.47951949381616477,0.35888283686647526,0.13412376037929807,0.025030260109401185,0.0023325535029811947,0.00010854366346505101,0.0000025222256990054468,2.9266448733491254e-8,1.6957534832024078e-10,4.906389454058291e-13,7.088721730781908e-16],
      [0.47951949381616477,0.35888283686647526,0.13412376037929807,0.025030260109401185,0.0023325535029811947,0.00010854366346505101,0.0000025222256990054468,2.9266448733491254e-8,1.6957534832024078e-10,4.906389454058291e-13,7.088721730781908e-16],
    ],
    flags: [0.2689,0.03,0.05,0.15,0.7,0.1,0.05],
    checklist: [0.2481,0.1,0.062,0.0414,0.0165,0.2689,0.05,0.03,0.05,0.05,0.05,0.0414,0.15,0.3,0.49,0.0414,0.0414,0.4899,0.0414,0.0414,0.1414,0.0414,0.8,0.1],
    outP50: 2.465,
    routes: {
      balanced: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:max_utility", difficulty: 2, category: "chat_simple",
      distribution: [0.228214,0.34634,0.235249,0.078771,0.024529,0.02124,0.022901,0.023001,0.013153,0.006601],
      ranking: [["openrouter-gemini-3.8-flash",0.578,0.5078,0.001624,0.015345,2745], ["claude-sonnet-5.5",0.5557,0.4376,0.003937,0.0161,4332.3], ["claude-opus-5.5",0.5203,0.4817,0.007875,0.019082,6362.4], ["claude-haiku-5.5",0.476,0.4094,0.000197,0.012969,2395], ["grok-4.6",0.3871,0.3179,0.00277,0.017521,6167.8]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      cheapest: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:cheapest_above_threshold", difficulty: 2, category: "chat_simple",
      distribution: [0.228214,0.34634,0.235249,0.078771,0.024529,0.02124,0.022901,0.023001,0.013153,0.006601],
      ranking: [["openrouter-gemini-3.8-flash",0.578,0.5078,0.001624,0.015345,2745], ["claude-sonnet-5.5",0.5557,0.4376,0.003937,0.0161,4332.3], ["claude-opus-5.5",0.5203,0.4817,0.007875,0.019082,6362.4], ["claude-haiku-5.5",0.476,0.4094,0.000197,0.012969,2395], ["grok-4.6",0.3871,0.3179,0.00277,0.017521,6167.8]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      cheapest75: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 2, category: "chat_simple",
      distribution: [0.228214,0.34634,0.235249,0.078771,0.024529,0.02124,0.022901,0.023001,0.013153,0.006601],
      ranking: [["openrouter-gemini-3.8-flash",0.578,0.5078,0.001624,0.015345,2745], ["claude-sonnet-5.5",0.5557,0.4376,0.003937,0.0161,4332.3], ["claude-opus-5.5",0.5203,0.4817,0.007875,0.019082,6362.4], ["claude-haiku-5.5",0.476,0.4094,0.000197,0.012969,2395], ["grok-4.6",0.3871,0.3179,0.00277,0.017521,6167.8]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      quality: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:max_quality", difficulty: 2, category: "chat_simple",
      distribution: [0.228214,0.34634,0.235249,0.078771,0.024529,0.02124,0.022901,0.023001,0.013153,0.006601],
      ranking: [["openrouter-gemini-3.8-flash",0.578,0.5078,0.001624,0.015345,2745], ["claude-sonnet-5.5",0.5557,0.4376,0.003937,0.0161,4332.3], ["claude-opus-5.5",0.5203,0.4817,0.007875,0.019082,6362.4], ["claude-haiku-5.5",0.476,0.4094,0.000197,0.012969,2395], ["grok-4.6",0.3871,0.3179,0.00277,0.017521,6167.8]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      escalate: [
        { failed: "openrouter-gemini-3.8-flash", pick: "claude-sonnet-5.5", decidedBy: "escalation_ladder", difficulty: 8, category: "chat_simple",
      distribution: [0.002088,0.010509,0.023613,0.025936,0.025792,0.065886,0.173102,0.309799,0.233449,0.129825],
      ranking: [["claude-sonnet-5.5",0.802,0.7088,0.003937,0.012055,4332.3], ["claude-haiku-5.5",0.6045,0.5391,0.000197,0.011229,2395], ["claude-opus-5.5",0.5993,0.564,0.007875,0.018312,6362.4], ["grok-4.6",0.5209,0.4585,0.00277,0.015732,6167.8], ["kimi-k3",0.5142,0.4518,0.005906,0.019028,9793.6]],
      ladder: ["claude-sonnet-5.5","grok-4.6","kimi-k3"] },
        { failed: "claude-sonnet-5.5", pick: "claude-opus-5.5", decidedBy: "policy:max_utility", difficulty: 9, category: "chat_simple",
      distribution: [0.000001,0.000012,0.000091,0.000331,0.00108,0.008771,0.067173,0.285643,0.371213,0.265684],
      ranking: [["claude-opus-5.5",0.4765,0.4385,0.007875,0.020661,6362.4], ["grok-4.6",0.3668,0.2922,0.00277,0.022501,6167.8], ["kimi-k3",0.3601,0.2862,0.005906,0.025803,9793.6], ["glm-5.1",0.3389,0.2676,0.001998,0.022413,7834.9], ["claude-haiku-5.5",0.3379,0.2785,0.000197,0.020309,2395]],
      ladder: ["claude-opus-5.5"] },
      ],
    },
  },
  {
    text: "Here is a large log from production; find out why the workers time out and fix the flaky retry logic.\n\n2026-10-01T12:00:00Z worker-0 ERROR timeout waiting for lease shard=0 retry=0 trace=ab00000\n2026-10-02T12:01:00Z worker-1 ERROR timeout waiting for lease shard=37 retry=1 trace=ab00001\n2026-10-03T12:02:00Z worker-2 ERROR timeout waiting for lease shard=74 retry=2 trace=ab00002\n2026-10-04T12:03:00Z worker-3 ERROR timeout waiting for lease shard=10 retry=3 trace=ab00003\n2026-10-05T12:04:00Z worker-4 ERROR timeout waiting for lease shard=47 retry=4 trace=ab00004\n2026-10-06T12:05:00Z worker-5 ERROR timeout waiting for lease shard=84 retry=0 trace=ab00005\n2026-10-07T12:06:00Z worker-6 ERROR timeout waiting for lease shard=20 retry=1 trace=ab00006\n2026-10-08T12:07:00Z worker-0 ERROR timeout waiting for lease shard=57 retry=2 trace=ab00007\n2026-10-09T12:08:00Z worker-1 ERROR timeout waiting for lease shard=94 retry=3 trace=ab00008\n2026-10-10T12:09:00Z worker-2 ERROR timeout waiting for lease shard=30 retry=4 trace=ab00009\n2026-10-11T12:10:00Z worker-3 ERROR timeout waiting for lease shard=67 retry=0 trace=ab0000a\n2026-10-12T12:11:00Z worker-4 ERROR timeout waiting for lease shard=3 retry=1 trace=ab0000b\n2026-10-13T12:12:00Z worker-5 ERROR timeout waiting for lease shard=40 retry=2 trace=ab0000c\n2026-10-14T12:13:00Z worker-6 ERROR timeout waiting for lease shard=77 retry=3 trace=ab0000d\n2026-10-15T12:14:00Z worker-0 ERROR timeout waiting for lease shard=13 retry=4 trace=ab0000e\n2026-10-16T12:15:00Z worker-1 ERROR timeout waiting for lease shard=50 retry=0 trace=ab0000f\n2026-10-17T12:16:00Z worker-2 ERROR timeout waiting for lease shard=87 retry=1 trace=ab00010\n2026-10-18T12:17:00Z worker-3 ERROR timeout waiting for lease shard=23 retry=2 trace=ab00011\n2026-10-19T12:18:00Z worker-4 ERROR timeout waiting for lease shard=60 retry=3 trace=ab00012\n2026-10-20T12:19:00Z worker-5 ERROR timeout waiting for lease shard=97 retry=4 trace=ab00013\n2026-10-21T12:20:00Z worker-6 ERROR timeout waiting for lease shard=33 retry=0 trace=ab00014\n2026-10-22T12:21:00Z worker-0 ERROR timeout waiting for lease shard=70 retry=1 trace=ab00015\n2026-10-23T12:22:00Z worker-1 ERROR timeout waiting for lease shard=6 retry=2 trace=ab00016\n2026-10-24T12:23:00Z worker-2 ERROR timeout waiting for lease shard=43 retry=3 trace=ab00017\n2026-10-25T12:24:00Z worker-3 ERROR timeout waiting for lease shard=80 retry=4 trace=ab00018\n2026-10-26T12:25:00Z worker-4 ERROR timeout waiting for lease shard=16 retry=0 trace=ab00019\n2026-10-27T12:26:00Z worker-5 ERROR timeout waiting for lease shard=53 retry=1 trace=ab0001a\n2026-10-28T12:27:00Z worker-6 ERROR timeout waiting for lease shard=90 retry=2 trace=ab0001b\n2026-10-01T12:28:00Z worker-0 ERROR timeout waiting for lease shard=26 retry=3 trace=ab0001c\n2026-10-02T12:29:00Z worker-1 ERROR timeout waiting for lease shard=63 retry=4 trace=ab0001d\n2026-10-03T12:30:00Z worker-2 ERROR timeout waiting for lease shard=100 retry=0 trace=ab0001e\n2026-10-04T12:31:00Z worker-3 ERROR timeout waiting for lease shard=36 retry=1 trace=ab0001f\n2026-10-05T12:32:00Z worker-4 ERROR timeout waiting for lease shard=73 retry=2 trace=ab00020\n2026-10-06T12:33:00Z worker-5 ERROR timeout waiting for lease shard=9 retry=3 trace=ab00021\n2026-10-07T12:34:00Z worker-6 ERROR timeout waiting for lease shard=46 retry=4 trace=ab00022\n2026-10-08T12:35:00Z worker-0 ERROR timeout waiting for lease shard=83 retry=0 trace=ab00023\n2026-10-09T12:36:00Z worker-1 ERROR timeout waiting for lease shard=19 retry=1 trace=ab00024\n2026-10-10T12:37:00Z worker-2 ERROR timeout waiting for lease shard=56 retry=2 trace=ab00025\n2026-10-11T12:38:00Z worker-3 ERROR timeout waiting for lease shard=93 retry=3 trace=ab00026\n2026-10-12T12:39:00Z worker-4 ERROR timeout waiting for lease shard=29 retry=4 trace=ab00027\n2026-10-13T12:40:00Z worker-5 ERROR timeout waiting for lease shard=66 retry=0 trace=ab00028\n2026-10-14T12:41:00Z worker-6 ERROR timeout waiting for lease shard=2 retry=1 trace=ab00029\n2026-10-15T12:42:00Z worker-0 ERROR timeout waiting for lease shard=39 retry=2 trace=ab0002a\n2026-10-16T12:43:00Z worker-1 ERROR timeout waiting for lease shard=76 retry=3 trace=ab0002b\n2026-10-17T12:44:00Z worker-2 ERROR timeout waiting for lease shard=12 retry=4 trace=ab0002c\n2026-10-18T12:45:00Z worker-3 ERROR timeout waiting for lease shard=49 retry=0 trace=ab0002d\n2026-10-19T12:46:00Z worker-4 ERROR timeout waiting for lease shard=86 retry=1 trace=ab0002e\n2026-10-20T12:47:00Z worker-5 ERROR timeout waiting for lease shard=22 retry=2 trace=ab0002f\n2026-10-21T12:48:00Z worker-6 ERROR timeout waiting for lease shard=59 retry=3 trace=ab00030\n2026-10-22T12:49:00Z worker-0 ERROR timeout waiting for lease shard=96 retry=4 trace=ab00031\n2026-10-23T12:50:00Z worker-1 ERROR timeout waiting for lease shard=32 retry=0 trace=ab00032\n2026-10-24T12:51:00Z worker-2 ERROR timeout waiting for lease shard=69 retry=1 trace=ab00033\n2026-10-25T12:52:00Z worker-3 ERROR timeout waiting for lease shard=5 retry=2 trace=ab00034\n2026-10-26T12:53:00Z worker-4 ERROR timeout waiting for lease shard=42 retry=3 trace=ab00035\n2026-10-27T12:54:00Z worker-5 ERROR timeout waiting for lease shard=79 retry=4 trace=ab00036\n2026-10-28T12:55:00Z worker-6 ERROR timeout waiting for lease shard=15 retry=0 trace=ab00037\n2026-10-01T12:56:00Z worker-0 ERROR timeout waiting for lease shard=52 retry=1 trace=ab00038\n2026-10-02T12:57:00Z worker-1 ERROR timeout waiting for lease shard=89 retry=2 trace=ab00039\n2026-10-03T12:58:00Z worker-2 ERROR timeout waiting for lease shard=25 retry=3 trace=ab0003a\n2026-10-04T12:59:00Z worker-3 ERROR timeout waiting for lease shard=62 retry=4 trace=ab0003b\n2026-10-05T12:00:00Z worker-4 ERROR timeout waiting for lease shard=99 retry=0 trace=ab0003c\n2026-10-06T12:01:00Z worker-5 ERROR timeout waiting for lease shard=35 retry=1 trace=ab0003d\n2026-10-07T12:02:00Z worker-6 ERROR timeout waiting for lease shard=72 retry=2 trace=ab0003e\n2026-10-08T12:03:00Z worker-0 ERROR timeout waiting for lease shard=8 retry=3 trace=ab0003f\n2026-10-09T12:04:00Z worker-1 ERROR timeout waiting for lease shard=45 retry=4 trace=ab00040\n2026-10-10T12:05:00Z worker-2 ERROR timeout waiting for lease shard=82 retry=0 trace=ab00041\n2026-10-11T12:06:00Z worker-3 ERROR timeout waiting for lease shard=18 retry=1 trace=ab00042\n2026-10-12T12:07:00Z worker-4 ERROR timeout waiting for lease shard=55 retry=2 trace=ab00043\n2026-10-13T12:08:00Z worker-5 ERROR timeout waiting for lease shard=92 retry=3 trace=ab00044\n2026-10-14T12:09:00Z worker-6 ERROR timeout waiting for lease shard=28 retry=4 trace=ab00045\n2026-10-15T12:10:00Z worker-0 ERROR timeout waiting for lease shard=65 retry=0 trace=ab00046\n2026-10-16T12:11:00Z worker-1 ERROR timeout waiting for lease shard=1 retry=1 trace=ab00047\n2026-10-17T12:12:00Z worker-2 ERROR timeout waiting for lease shard=38 retry=2 trace=ab00048\n2026-10-18T12:13:00Z worker-3 ERROR timeout waiting for lease shard=75 retry=3 trace=ab00049\n2026-10-19T12:14:00Z worker-4 ERROR timeout waiting for lease shard=11 retry=4 trace=ab0004a\n2026-10-20T12:15:00Z worker-5 ERROR timeout waiting for lease shard=48 retry=0 trace=ab0004b\n2026-10-21T12:16:00Z worker-6 ERROR timeout waiting for lease shard=85 retry=1 trace=ab0004c\n2026-10-22T12:17:00Z worker-0 ERROR timeout waiting for lease shard=21 retry=2 trace=ab0004d\n2026-10-23T12:18:00Z worker-1 ERROR timeout waiting for lease shard=58 retry=3 trace=ab0004e\n2026-10-24T12:19:00Z worker-2 ERROR timeout waiting for lease shard=95 retry=4 trace=ab0004f\n2026-10-25T12:20:00Z worker-3 ERROR timeout waiting for lease shard=31 retry=0 trace=ab00050\n2026-10-26T12:21:00Z worker-4 ERROR timeout waiting for lease shard=68 retry=1 trace=ab00051\n2026-10-27T12:22:00Z worker-5 ERROR timeout waiting for lease shard=4 retry=2 trace=ab00052\n2026-10-28T12:23:00Z worker-6 ERROR timeout waiting for lease shard=41 retry=3 trace=ab00053\n2026-10-01T12:24:00Z worker-0 ERROR timeout waiting for lease shard=78 retry=4 trace=ab00054\n2026-10-02T12:25:00Z worker-1 ERROR timeout waiting for lease shard=14 retry=0 trace=ab00055\n2026-10-03T12:26:00Z worker-2 ERROR timeout waiting for lease shard=51 retry=1 trace=ab00056\n2026-10-04T12:27:00Z worker-3 ERROR timeout waiting for lease shard=88 retry=2 trace=ab00057\n2026-10-05T12:28:00Z worker-4 ERROR timeout waiting for lease shard=24 retry=3 trace=ab00058\n2026-10-06T12:29:00Z worker-5 ERROR timeout waiting for lease shard=61 retry=4 trace=ab00059\n2026-10-07T12:30:00Z worker-6 ERROR timeout waiting for lease shard=98 retry=0 trace=ab0005a\n2026-10-08T12:31:00Z worker-0 ERROR timeout waiting for lease shard=34 retry=1 trace=ab0005b\n2026-10-09T12:32:00Z worker-1 ERROR timeout waiting for lease shard=71 retry=2 trace=ab0005c\n2026-10-10T12:33:00Z worker-2 ERROR timeout waiting for lease shard=7 retry=3 trace=ab0005d\n2026-10-11T12:34:00Z worker-3 ERROR timeout waiting for lease shard=44 retry=4 trace=ab0005e\n2026-10-12T12:35:00Z worker-4 ERROR timeout waiting for lease shard=81 retry=0 trace=ab0005f\n2026-10-13T12:36:00Z worker-5 ERROR timeout waiting for lease shard=17 retry=1 trace=ab00060\n2026-10-14T12:37:00Z worker-6 ERROR timeout waiting for lease shard=54 retry=2 trace=ab00061\n2026-10-15T12:38:00Z worker-0 ERROR timeout waiting for lease shard=91 retry=3 trace=ab00062\n2026-10-16T12:39:00Z worker-1 ERROR timeout waiting for lease shard=27 retry=4 trace=ab00063\n2026-10-17T12:40:00Z worker-2 ERROR timeout waiting for lease shard=64 retry=0 trace=ab00064\n2026-10-18T12:41:00Z worker-3 ERROR timeout waiting for lease shard=0 retry=1 trace=ab00065\n2026-10-19T12:42:00Z worker-4 ERROR timeout waiting for lease shard=37 retry=2 trace=ab00066\n2026-10-20T12:43:00Z worker-5 ERROR timeout waiting for lease shard=74 retry=3 trace=ab00067\n2026-10-21T12:44:00Z worker-6 ERROR timeout waiting for lease shard=10 retry=4 trace=ab00068\n2026-10-22T12:45:00Z worker-0 ERROR timeout waiting for lease shard=47 retry=0 trace=ab00069\n2026-10-23T12:46:00Z worker-1 ERROR timeout waiting for lease shard=84 retry=1 trace=ab0006a\n2026-10-24T12:47:00Z worker-2 ERROR timeout waiting for lease shard=20 retry=2 trace=ab0006b\n2026-10-25T12:48:00Z worker-3 ERROR timeout waiting for lease shard=57 retry=3 trace=ab0006c\n2026-10-26T12:49:00Z worker-4 ERROR timeout waiting for lease shard=94 retry=4 trace=ab0006d\n2026-10-27T12:50:00Z worker-5 ERROR timeout waiting for lease shard=30 retry=0 trace=ab0006e\n2026-10-28T12:51:00Z worker-6 ERROR timeout waiting for lease shard=67 retry=1 trace=ab0006f\n2026-10-01T12:52:00Z worker-0 ERROR timeout waiting for lease shard=3 retry=2 trace=ab00070\n2026-10-02T12:53:00Z worker-1 ERROR timeout waiting for lease shard=40 retry=3 trace=ab00071\n2026-10-03T12:54:00Z worker-2 ERROR timeout waiting for lease shard=77 retry=4 trace=ab00072\n2026-10-04T12:55:00Z worker-3 ERROR timeout waiting for lease shard=13 retry=0 trace=ab00073\n2026-10-05T12:56:00Z worker-4 ERROR timeout waiting for lease shard=50 retry=1 trace=ab00074\n2026-10-06T12:57:00Z worker-5 ERROR timeout waiting for lease shard=87 retry=2 trace=ab00075\n2026-10-07T12:58:00Z worker-6 ERROR timeout waiting for lease shard=23 retry=3 trace=ab00076\n2026-10-08T12:59:00Z worker-0 ERROR timeout waiting for lease shard=60 retry=4 trace=ab00077\n2026-10-09T12:00:00Z worker-1 ERROR timeout waiting for lease shard=97 retry=0 trace=ab00078\n2026-10-10T12:01:00Z worker-2 ERROR timeout waiting for lease shard=33 retry=1 trace=ab00079\n2026-10-11T12:02:00Z worker-3 ERROR timeout waiting for lease shard=70 retry=2 trace=ab0007a\n2026-10-12T12:03:00Z worker-4 ERROR timeout waiting for lease shard=6 retry=3 trace=ab0007b\n2026-10-13T12:04:00Z worker-5 ERROR timeout waiting for lease shard=43 retry=4 trace=ab0007c\n2026-10-14T12:05:00Z worker-6 ERROR timeout waiting for lease shard=80 retry=0 trace=ab0007d\n2026-10-15T12:06:00Z worker-0 ERROR timeout waiting for lease shard=16 retry=1 trace=ab0007e\n2026-10-16T12:07:00Z worker-1 ERROR timeout waiting for lease shard=53 retry=2 trace=ab0007f\n2026-10-17T12:08:00Z worker-2 ERROR timeout waiting for lease shard=90 retry=3 trace=ab00080\n2026-10-18T12:09:00Z worker-3 ERROR timeout waiting for lease shard=26 retry=4 trace=ab00081\n2026-10-19T12:10:00Z worker-4 ERROR timeout waiting for lease shard=63 retry=0 trace=ab00082\n2026-10-20T12:11:00Z worker-5 ERROR timeout waiting for lease shard=100 retry=1 trace=ab00083\n2026-10-21T12:12:00Z worker-6 ERROR timeout waiting for lease shard=36 retry=2 trace=ab00084\n2026-10-22T12:13:00Z worker-0 ERROR timeout waiting for lease shard=73 retry=3 trace=ab00085\n2026-10-23T12:14:00Z worker-1 ERROR timeout waiting for lease shard=9 retry=4 trace=ab00086\n2026-10-24T12:15:00Z worker-2 ERROR timeout waiting for lease shard=46 retry=0 trace=ab00087\n2026-10-25T12:16:00Z worker-3 ERROR timeout waiting for lease shard=83 retry=1 trace=ab00088\n2026-10-26T12:17:00Z worker-4 ERROR timeout waiting for lease shard=19 retry=2 trace=ab00089\n2026-10-27T12:18:00Z worker-5 ERROR timeout waiting for lease shard=56 retry=3 trace=ab0008a\n2026-10-28T12:19:00Z worker-6 ERROR timeout waiting for lease shard=93 retry=4 trace=ab0008b",
    context: {"repoLanguages":["python"],"filesInScope":4,"requiresTools":false},
    category: [0.0023742494844169715,0.9578406049490872,0.0023742494844169715,0.0023742494844169715,0.0023742494844169715,0.017543462633214175,0.0023742494844169715,0.0023742494844169715,0.0023742494844169715,0.0023742494844169715,0.0023742494844169715,0.0023742494844169715,0.0008734375735289005],
    difficulty: [5.88854681153794e-10,1.2676373244629106e-7,0.000011941553947424021,0.0004922725420170774,0.008880334407509348,0.07010225187509027,0.2421662173081949,0.3660783857773686,0.2421662173081949,0.07010225187509027],
    skills: [
      [2.9609587236191e-8,0.000002414813920501062,0.00009834258005440041,0.001999890120687426,0.02030847355841347,0.1029805100397469,0.2607590588391308,0.3297086803138973,0.20817470938316907,0.06563449722807127,0.01033339351332172],
      [3.708101758693521e-10,5.5287784003140185e-8,0.000004116359841804942,0.0001530396951337456,0.002841197742044145,0.026339373431687383,0.1219315313532743,0.28185985653952944,0.32535466243231664,0.18753721082846816,0.05397895595911023],
      [2.203231377180718e-8,0.0000018759056819998219,0.00007975694299822374,0.0016932949379080508,0.017951606930650087,0.09503436132929623,0.2512260096520728,0.33163102248941645,0.2186010830866847,0.07195418834221222,0.011826778350765581],
      [0.49148546120392184,0.35512460411026914,0.1281319570869399,0.02308557873620031,0.0020769721972685165,0.00009330978944178391,0.0000020932945638157887,2.344985121696834e-8,1.3117662332328664e-10,3.664202046100357e-13,5.111036568150331e-16],
      [0.46477707972123683,0.3631305055707189,0.14167309300686634,0.027600606570717796,0.0026850754101670885,0.00013043704693894322,0.000003164113387925295,3.832743259001681e-8,2.3183234515261864e-10,7.002368119325253e-13,1.0561423502097958e-15],
      [0.46295825146157654,0.3636246889081179,0.14261706878055777,0.027931628639743283,0.0027316661579597683,0.00013340299965531585,0.0000032531956106622133,3.961515595921971e-8,2.4089022217027024e-10,7.31448214492115e-13,1.1090588860194851e-15],
      [0.4875694825282897,0.3563846645062496,0.13007927581905276,0.023708486090492524,0.002157774941003121,0.00009806523586487501,0.0000022255154780662318,2.522044648226484e-8,1.4271891392814192e-10,4.0328948924566795e-13,5.690610807416786e-16],
      [0.4844855132075004,0.3573564352037728,0.1316221645618327,0.024208231278120062,0.0022233288365191683,0.00010196495962276,0.000002335096388586074,2.6703321375055278e-8,1.5248683933130284e-10,4.3481653675090493e-13,6.191364210111821e-16],
      [0.49455495189419785,0.35411663056897635,0.1266148665351,0.022606310564192926,0.002015492969118113,0.0000897303775620939,0.000001994822750500413,2.2145002815942088e-8,1.2275912292529997e-10,3.398117749456639e-13,4.69709863735383e-16],
      [0.49455495189419785,0.35411663056897635,0.1266148665351,0.022606310564192926,0.002015492969118113,0.0000897303775620939,0.000001994822750500413,2.2145002815942088e-8,1.2275912292529997e-10,3.398117749456639e-13,4.69709863735383e-16],
    ],
    flags: [0.5,0.03,0.7,0.57,0.15,0.9,0.05],
    checklist: [0.98,0.9,0.0036,0.9578,0.7663,0.5,0.05,0.03,0.05,0.05,0.05,0.0024,0.5,0.3,0.105,0.3024,0.0024,0.0148,0.0024,0.0024,0.5024,0.0024,0.05,0.7],
    outP50: 3.244,
    routes: {
      balanced: { failed: null, pick: "claude-sonnet-5.5", decidedBy: "policy:max_utility", difficulty: 8, category: "bugfix",
      distribution: [0,0,0.000012,0.000492,0.00888,0.070102,0.242166,0.366078,0.242166,0.070102],
      ranking: [["claude-sonnet-5.5",0.6089,0.5265,0.025093,0.058328,21533.9], ["claude-opus-5.5",0.4853,0.4546,0.050186,0.074778,30731.3], ["claude-haiku-5.5",0.4847,0.4181,0.001255,0.027494,12142.5], ["grok-4.6",0.3288,0.2731,0.018077,0.050857,27055.4], ["kimi-k3",0.3194,0.2646,0.037639,0.0708,46347]],
      ladder: ["claude-haiku-5.5","claude-sonnet-5.5","grok-4.6"] },
      cheapest: { failed: null, pick: "claude-sonnet-5.5", decidedBy: "policy:cheapest_above_threshold", difficulty: 8, category: "bugfix",
      distribution: [0,0,0.000012,0.000492,0.00888,0.070102,0.242166,0.366078,0.242166,0.070102],
      ranking: [["claude-sonnet-5.5",0.6089,0.5265,0.025093,0.058328,21533.9], ["claude-opus-5.5",0.4853,0.4546,0.050186,0.074778,30731.3], ["claude-haiku-5.5",0.4847,0.4181,0.001255,0.027494,12142.5], ["grok-4.6",0.3288,0.2731,0.018077,0.050857,27055.4], ["kimi-k3",0.3194,0.2646,0.037639,0.0708,46347]],
      ladder: ["claude-haiku-5.5","claude-sonnet-5.5","grok-4.6"] },
      cheapest75: { failed: null, pick: "claude-sonnet-5.5", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 8, category: "bugfix",
      distribution: [0,0,0.000012,0.000492,0.00888,0.070102,0.242166,0.366078,0.242166,0.070102],
      ranking: [["claude-sonnet-5.5",0.6089,0.5265,0.025093,0.058328,21533.9], ["claude-opus-5.5",0.4853,0.4546,0.050186,0.074778,30731.3], ["claude-haiku-5.5",0.4847,0.4181,0.001255,0.027494,12142.5], ["grok-4.6",0.3288,0.2731,0.018077,0.050857,27055.4], ["kimi-k3",0.3194,0.2646,0.037639,0.0708,46347]],
      ladder: ["claude-haiku-5.5","claude-sonnet-5.5","grok-4.6"] },
      quality: { failed: null, pick: "claude-sonnet-5.5", decidedBy: "policy:max_quality", difficulty: 8, category: "bugfix",
      distribution: [0,0,0.000012,0.000492,0.00888,0.070102,0.242166,0.366078,0.242166,0.070102],
      ranking: [["claude-sonnet-5.5",0.6089,0.5265,0.025093,0.058328,21533.9], ["claude-opus-5.5",0.4853,0.4546,0.050186,0.074778,30731.3], ["claude-haiku-5.5",0.4847,0.4181,0.001255,0.027494,12142.5], ["grok-4.6",0.3288,0.2731,0.018077,0.050857,27055.4], ["kimi-k3",0.3194,0.2646,0.037639,0.0708,46347]],
      ladder: ["claude-haiku-5.5","claude-sonnet-5.5","grok-4.6"] },
      escalate: [
        { failed: "claude-sonnet-5.5", pick: "claude-opus-5.5", decidedBy: "policy:max_utility", difficulty: 9, category: "bugfix",
      distribution: [0,0,0,0.000006,0.000337,0.008528,0.087903,0.332675,0.408877,0.161673],
      ranking: [["claude-opus-5.5",0.3642,0.332,0.050186,0.064383,30731.3], ["claude-haiku-5.5",0.2455,0.195,0.001255,0.057751,12142.5], ["grok-4.6",0.1661,0.1293,0.018077,0.079187,27055.4], ["kimi-k3",0.1602,0.1246,0.037639,0.099083,46347], ["glm-5.1",0.1497,0.116,0.013005,0.075047,37077.6]],
      ladder: ["claude-opus-5.5"] },
        { failed: "claude-opus-5.5", pick: "claude-fable-5", decidedBy: "escalation:strongest_left", difficulty: 9, category: "bugfix",
      distribution: [0,0,0,0,0.000005,0.000452,0.016053,0.182458,0.499852,0.30118],
      ranking: [["claude-fable-5",0.0393,0.0284,0.125464,0.146115,30131.3], ["claude-haiku-5.5",0.0877,0.0643,0.001255,0.021142,12142.5], ["codex-gpt-6-luna",0.0686,0.0577,0.001255,0.021282,23923.5], ["grok-4.6",0.0589,0.0428,0.018077,0.038422,27055.4], ["kimi-k3",0.0565,0.041,0.037639,0.058022,46347]],
      ladder: ["codex-gpt-6-luna","claude-haiku-5.5","grok-4.6"] },
      ],
    },
  },
  {
    text: "The CI job fails with this traceback:\n```\nTraceback (most recent call last):\n  File \"app.py\", line 3, in <module>\n    import foo\nModuleNotFoundError: No module named 'foo'\n```\nPlease fix it.\t Thanks\u001c done",
    context: {"repoLanguages":["python"],"filesInScope":0,"requiresTools":false},
    category: [0.0023972360329507806,0.967114040490644,0.0023972360329507806,0.0023972360329507806,0.0023972360329507806,0.0023972360329507806,0.0023972360329507806,0.0023972360329507806,0.0023972360329507806,0.0023972360329507806,0.0023972360329507806,0.0023972360329507806,0.006516363146897356],
    difficulty: [0.07010225187509027,0.2421662173081949,0.3660783857773686,0.2421662173081949,0.07010225187509027,0.008880334407509348,0.0004922725420170774,0.000011941553947424021,1.2676373244629106e-7,5.88854681153794e-10],
    skills: [
      [0.08757358931140806,0.24349761295887903,0.33808264377704955,0.23440002485706196,0.08115196509374441,0.014029656496120098,0.0012111603498247384,0.00005221110219655088,0.000001123907806865804,1.208106230744218e-8,6.484644469900287e-11],
      [0.017609711230069148,0.09386671355467605,0.24984899153813317,0.3320857183684232,0.22040904180030932,0.07304915962226331,0.012089480841905796,0.0009990947767084066,0.00004122990511846186,8.496197357620316e-7,8.742657371330096e-9],
      [0.08814250395660726,0.2442963265461261,0.33810772938364425,0.23366833904021092,0.08064013639525555,0.013896622035667416,0.001195842123432898,0.00005138602914228723,0.0000011026124200793123,1.181428140858592e-8,6.321182835396922e-11],
      [0.4970425511945014,0.35328674347450634,0.12539139185449194,0.02222361549654389,0.001966836755582351,0.00008692176304622601,0.000001918206451559895,2.1138237730077708e-8,1.1631850673055538e-10,3.1962111947410383e-13,4.385597071428628e-16],
      [0.4931395580158252,0.35458363128184583,0.12731340537835684,0.022826335493996094,0.0020436422242321346,0.00009136506090155843,0.0000020396800058652907,2.2737909790913933e-8,1.2657433355411335e-10,3.5184174780858686e-13,4.883775583094782e-16],
      [0.4973234642143056,0.3531922998325922,0.1252535699817811,0.02218071844644005,0.0019614069732507276,0.00008660967933449864,0.0000019097290573767107,2.102730873880319e-8,1.1561181957063518e-10,3.1741495982069833e-13,4.351702082397891e-16],
      [0.49591832758253496,0.3536632321254158,0.125943649640599,0.022395937494916703,0.0019886979634490902,0.00008818100029947215,0.000001952485524947977,2.158774276518862e-8,1.191881985817728e-10,3.2859873489003576e-13,4.523818039159016e-16],
      [0.49563712946165434,0.35375703171542405,0.12608195641052364,0.022439201933564235,0.0019941989551724077,0.00008849855338357471,0.000001961148448894446,2.1701581075667293e-8,1.199164856576437e-10,3.308819060187015e-13,4.559043699718009e-16],
      [0.4973234642143056,0.3531922998325922,0.1252535699817811,0.02218071844644005,0.0019614069732507276,0.00008660967933449864,0.0000019097290573767107,2.102730873880319e-8,1.1561181957063518e-10,3.1741495982069833e-13,4.351702082397891e-16],
      [0.4973234642143056,0.3531922998325922,0.1252535699817811,0.02218071844644005,0.0019614069732507276,0.00008660967933449864,0.0000019097290573767107,2.102730873880319e-8,1.1561181957063518e-10,3.1741495982069833e-13,4.351702082397891e-16],
    ],
    flags: [0.8808,0.03,0.05,0.15,0.15,0.1,0.05],
    checklist: [0.98,0.1,0.0036,0.9671,0.3868,0.8808,0.05,0.03,0.05,0.05,0.05,0.0024,0.15,0.3,0.105,0.0024,0.0024,0.0102,0.0024,0.0024,0.1024,0.0024,0.3,0.1],
    outP50: 2.839,
    routes: {
      balanced: { failed: null, pick: "claude-haiku-5.5", decidedBy: "policy:max_utility:equal_p_cheaper", difficulty: 3, category: "bugfix",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["claude-haiku-5.5",0.4747,0.4059,0.0004,0.021793,5051.6], ["openrouter-gemini-3.8-flash",0.5066,0.4015,0.003302,0.024852,5401.6], ["claude-opus-5.5",0.4937,0.4524,0.016009,0.02718,13004], ["claude-sonnet-5.5",0.4759,0.3681,0.008004,0.030757,9020.5], ["grok-4.6",0.3368,0.2717,0.005243,0.031467,11860.6]],
      ladder: ["openrouter-gemini-3.8-flash","claude-haiku-5.5","claude-opus-5.5"] },
      cheapest: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 3, category: "bugfix",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["claude-opus-5.5",0.4937,0.4524,0.016009,0.02718,13004], ["openrouter-gemini-3.8-flash",0.5066,0.4015,0.003302,0.024852,5401.6], ["claude-sonnet-5.5",0.4759,0.3681,0.008004,0.030757,9020.5], ["claude-haiku-5.5",0.4747,0.4059,0.0004,0.021793,5051.6], ["grok-4.6",0.3368,0.2717,0.005243,0.031467,11860.6]],
      ladder: ["openrouter-gemini-3.8-flash","claude-haiku-5.5","claude-opus-5.5"] },
      cheapest75: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 3, category: "bugfix",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["claude-opus-5.5",0.4937,0.4524,0.016009,0.02718,13004], ["openrouter-gemini-3.8-flash",0.5066,0.4015,0.003302,0.024852,5401.6], ["claude-sonnet-5.5",0.4759,0.3681,0.008004,0.030757,9020.5], ["claude-haiku-5.5",0.4747,0.4059,0.0004,0.021793,5051.6], ["grok-4.6",0.3368,0.2717,0.005243,0.031467,11860.6]],
      ladder: ["openrouter-gemini-3.8-flash","claude-haiku-5.5","claude-opus-5.5"] },
      quality: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:max_quality", difficulty: 3, category: "bugfix",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["claude-opus-5.5",0.4937,0.4524,0.016009,0.02718,13004], ["openrouter-gemini-3.8-flash",0.5066,0.4015,0.003302,0.024852,5401.6], ["claude-sonnet-5.5",0.4759,0.3681,0.008004,0.030757,9020.5], ["claude-haiku-5.5",0.4747,0.4059,0.0004,0.021793,5051.6], ["grok-4.6",0.3368,0.2717,0.005243,0.031467,11860.6]],
      ladder: ["openrouter-gemini-3.8-flash","claude-haiku-5.5","claude-opus-5.5"] },
      escalate: [
        { failed: "claude-haiku-5.5", pick: "claude-opus-5.5", decidedBy: "escalation_ladder", difficulty: 4, category: "bugfix",
      distribution: [0.002728,0.03127,0.156627,0.341729,0.321397,0.126217,0.019061,0.000973,0,0],
      ranking: [["claude-opus-5.5",0.4264,0.3871,0.016009,0.033174,13004], ["openrouter-gemini-3.8-flash",0.3684,0.2717,0.003302,0.029527,5401.6], ["claude-sonnet-5.5",0.3531,0.2805,0.008004,0.033911,9020.5], ["grok-4.6",0.2533,0.1916,0.005243,0.034354,11860.6], ["kimi-k3",0.2461,0.1857,0.012007,0.04133,19756]],
      ladder: ["claude-opus-5.5","claude-sonnet-5.5"] },
        { failed: "claude-opus-5.5", pick: "claude-fable-5", decidedBy: "escalation:strongest_left", difficulty: 6, category: "bugfix",
      distribution: [0.000013,0.000551,0.010129,0.080979,0.278095,0.393698,0.205017,0.031518,0,0],
      ranking: [["claude-fable-5",0.0772,0.0553,0.040022,0.066478,12404], ["claude-sonnet-5.5",0.1575,0.1144,0.008004,0.030359,9020.5], ["grok-4.6",0.114,0.0826,0.005243,0.030935,11860.6], ["kimi-k3",0.1102,0.0797,0.012007,0.037779,19756], ["codex-gpt-6-luna",0.1101,0.0791,0.0004,0.026188,10628]],
      ladder: ["codex-gpt-6-luna","claude-sonnet-5.5","grok-4.6"] },
      ],
    },
  },
  {
    text: "Implement a lock-free concurrent hash map in Rust with epoch-based reclamation, benchmark it against dashmap, and document the memory ordering proof. Implement a lock-free concurrent hash map in Rust with epoch-based reclamation, benchmark it against dashmap, and document the memory ordering proof. Implement a lock-free concurrent hash map in Rust with epoch-based reclamation, benchmark it against dashmap, and document the memory ordering proof. ",
    context: {"repoLanguages":["rust"],"filesInScope":6,"requiresTools":false},
    category: [0.33077307787159543,0.0008199044867568481,0.0008199044867568481,0.0008199044867568481,0.0008199044867568481,0.0008199044867568481,0.0008199044867568481,0.33077307787159543,0.0008199044867568481,0.0008199044867568481,0.0008199044867568481,0.33077307787159543,0.0003016260044020675],
    difficulty: [1.2564793682367161e-7,0.000011836442387795126,0.0004879394765817319,0.008802168215428391,0.06948520010272208,0.2400346296686997,0.3628561024593932,0.2400346296686997,0.06948520010272208,0.008802168215428391],
    skills: [
      [0.0030660203541057304,0.02778177541561475,0.1257047152396118,0.2840205412550604,0.32044576966466876,0.18053688481565205,0.050790671647578146,0.0071352398627298535,0.0005005411744729158,0.000017533864627224004,3.067058784113177e-7],
      [0.15846574610961925,0.31805709455798287,0.3187728936362495,0.15953805456596498,0.039870695254037844,0.004975651285491445,0.0003100649472116009,0.000009648549259190413,1.4992635221589003e-7,1.1633236048888858e-9,4.507437526705288e-12],
      [0.001319221871612217,0.014895799843240886,0.08398784205889336,0.23646976920864737,0.33246156272697763,0.23340699437523696,0.08182629743127094,0.014324469398741591,0.001252191633037486,0.00005466000422761671,0.0000011914481139351804],
      [0.05177289589249448,0.18311812390104384,0.3234199551111846,0.2852389995805113,0.1256196579247691,0.027625676260223594,0.0030337154235241283,0.00016635787751925665,0.000004555316027786142,6.228740855798591e-8,4.2529338053867966e-10],
      [0.0512420235697131,0.18203755033065838,0.32292547204676064,0.2860554545536003,0.12653328217794177,0.027948977452777506,0.003082717181586689,0.0001697884143263309,0.000004669700548260736,6.413227123718021e-8,4.398157924412604e-10],
      [0.19119779885030536,0.3399797367530746,0.30187683509920776,0.13384839037294236,0.029634876881780972,0.0032764210807349377,0.0001808851463500075,0.000004986693886677176,6.864819506872223e-8,4.719023569394129e-10,1.6198760323589332e-12],
      [0.49564536190471425,0.35375428771664347,0.12607790631879276,0.022437934386679136,0.0019940377185505725,0.00008848924183097449,0.0000019608943221273117,2.169824025665441e-8,1.1989510383199069e-10,3.3081484691883123e-13,4.558008664656292e-16],
      [0.13065367923841725,0.29398389585763174,0.33031785327933566,0.18533061366413303,0.05192408951090785,0.007264357783188777,0.0005074954718355416,0.00001770409482667028,3.0840534227129643e-7,2.6827281569865434e-9,1.1653008208428847e-11],
      [0.4976637722027303,0.3530776898831501,0.12508670008055656,0.022128837744189618,0.0019548465991906312,0.00008623297544336188,0.0000018995060005014276,2.089366262979361e-8,1.1476120393977868e-10,3.147619472190342e-13,4.310979530671497e-16],
      [0.4976637722027303,0.3530776898831501,0.12508670008055656,0.022128837744189618,0.0019548465991906312,0.00008623297544336188,0.0000018995060005014276,2.089366262979361e-8,1.1476120393977868e-10,3.147619472190342e-13,4.310979530671497e-16],
    ],
    flags: [0.5,0.03,0.05,0.23,0.15,0.9,0.05],
    checklist: [0.6349,0.9,0.3312,0.0008,0.0006,0.5,0.05,0.03,0.05,0.8,0.05,0.3308,0.5,0.3,0.105,0.3008,0.0008,0.3319,0.0008,0.0008,0.4008,0.0008,0.05,0.1],
    outP50: 3.26,
    routes: {
      balanced: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:max_utility", difficulty: 7, category: "implementation",
      distribution: [0,0.000012,0.000488,0.008802,0.069485,0.240035,0.362856,0.240035,0.069485,0.008802],
      ranking: [["claude-opus-5.5",0.5126,0.4733,0.038842,0.059607,31828.3], ["claude-sonnet-5.5",0.4867,0.3868,0.019421,0.055501,22308.2], ["claude-haiku-5.5",0.376,0.3059,0.000971,0.041811,12581.3], ["openrouter-gemini-3.8-flash",0.2845,0.186,0.008011,0.055909,12931.3], ["grok-4.6",0.277,0.2168,0.012142,0.058227,27995.7]],
      ladder: ["claude-opus-5.5","claude-sonnet-5.5","grok-4.6"] },
      cheapest: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 7, category: "implementation",
      distribution: [0,0.000012,0.000488,0.008802,0.069485,0.240035,0.362856,0.240035,0.069485,0.008802],
      ranking: [["claude-opus-5.5",0.5126,0.4733,0.038842,0.059607,31828.3], ["claude-sonnet-5.5",0.4867,0.3868,0.019421,0.055501,22308.2], ["claude-haiku-5.5",0.376,0.3059,0.000971,0.041811,12581.3], ["openrouter-gemini-3.8-flash",0.2845,0.186,0.008011,0.055909,12931.3], ["grok-4.6",0.277,0.2168,0.012142,0.058227,27995.7]],
      ladder: ["claude-opus-5.5","claude-sonnet-5.5","grok-4.6"] },
      cheapest75: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 7, category: "implementation",
      distribution: [0,0.000012,0.000488,0.008802,0.069485,0.240035,0.362856,0.240035,0.069485,0.008802],
      ranking: [["claude-opus-5.5",0.5126,0.4733,0.038842,0.059607,31828.3], ["claude-sonnet-5.5",0.4867,0.3868,0.019421,0.055501,22308.2], ["claude-haiku-5.5",0.376,0.3059,0.000971,0.041811,12581.3], ["openrouter-gemini-3.8-flash",0.2845,0.186,0.008011,0.055909,12931.3], ["grok-4.6",0.277,0.2168,0.012142,0.058227,27995.7]],
      ladder: ["claude-opus-5.5","claude-sonnet-5.5","grok-4.6"] },
      quality: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:max_quality", difficulty: 7, category: "implementation",
      distribution: [0,0.000012,0.000488,0.008802,0.069485,0.240035,0.362856,0.240035,0.069485,0.008802],
      ranking: [["claude-opus-5.5",0.5126,0.4733,0.038842,0.059607,31828.3], ["claude-sonnet-5.5",0.4867,0.3868,0.019421,0.055501,22308.2], ["claude-haiku-5.5",0.376,0.3059,0.000971,0.041811,12581.3], ["openrouter-gemini-3.8-flash",0.2845,0.186,0.008011,0.055909,12931.3], ["grok-4.6",0.277,0.2168,0.012142,0.058227,27995.7]],
      ladder: ["claude-opus-5.5","claude-sonnet-5.5","grok-4.6"] },
      escalate: [
        { failed: "claude-opus-5.5", pick: "claude-fable-5", decidedBy: "escalation:strongest_left", difficulty: 8, category: "implementation",
      distribution: [0,0,0.000002,0.000114,0.003298,0.041039,0.213385,0.422092,0.268998,0.051072],
      ranking: [["claude-fable-5",0.1407,0.108,0.097105,0.132269,31228.3], ["claude-sonnet-5.5",0.3893,0.2974,0.019421,0.034155,22308.2], ["claude-haiku-5.5",0.2841,0.2313,0.000971,0.031274,12581.3], ["codex-gpt-6-luna",0.216,0.1765,0.000971,0.033434,24746.3], ["grok-4.6",0.2006,0.1565,0.012142,0.045394,27995.7]],
      ladder: ["codex-gpt-6-luna","claude-sonnet-5.5","grok-4.6"] },
        { failed: "claude-fable-5", pick: "muse-wonder-1.0", decidedBy: "escalation:strongest_left", difficulty: 9, category: "implementation",
      distribution: [0,0,0,0.000001,0.000124,0.004924,0.07535,0.367419,0.436457,0.115724],
      ranking: [["muse-wonder-1.0",0.0786,0.0597,0.038842,0.075909,31228.3], ["claude-sonnet-5.5",0.2374,0.1704,0.019421,0.036819,22308.2], ["claude-haiku-5.5",0.1754,0.1404,0.000971,0.034856,12581.3], ["codex-gpt-6-luna",0.1301,0.1045,0.000971,0.036273,24746.3], ["grok-4.6",0.1169,0.0897,0.012142,0.048026,27995.7]],
      ladder: ["codex-gpt-6-luna","claude-haiku-5.5","claude-sonnet-5.5"] },
      ],
    },
  },
  {
    text: "Search the web for the latest news on the Rust 2027 edition and summarize it.",
    context: {"repoLanguages":[],"filesInScope":null,"requiresTools":false},
    category: [0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.38109416266726737],
    difficulty: [0.07010225187509027,0.2421662173081949,0.3660783857773686,0.2421662173081949,0.07010225187509027,0.008880334407509348,0.0004922725420170774,0.000011941553947424021,1.2676373244629106e-7,5.88854681153794e-10],
    skills: [
      [0.2769251116623408,0.37286576404651184,0.25069708730458706,0.08416909880223511,0.014111158696214925,0.001181351901404415,0.000049385846593414664,0.0000010309374857341197,1.0746542713570103e-8,5.593862885983999e-11,1.453990183761346e-13],
      [0.41879383867653064,0.3735166418282562,0.16635131518225962,0.036995519571053646,0.00410845593202745,0.00022783201166897305,0.00000630895553326684,8.723822042519947e-8,6.023691741001332e-10,2.0769464055601533e-12,3.575974808726034e-15],
      [0.21930569633384156,0.3542536614936753,0.28574944323397933,0.1150967466153666,0.02314980368883175,0.0023250815344705335,0.00011660996670797183,0.0000029203826891650632,3.652165665890336e-8,2.2806980068163434e-10,7.111999320694086e-13],
      [0.4561769252098568,0.3654083849618908,0.1461605988775989,0.029193672292206395,0.0029117477813082604,0.00014501916079607142,0.0000036066469491634056,4.479076559112827e-8,2.7776655306369227e-10,8.601575843218658e-13,1.3300951392299053e-15],
      [0.25620971467492454,0.36765797239568,0.2634504789870633,0.09426719989927004,0.01684336388868766,0.0015028085784748563,0.00006695532298650134,0.0000014896120028630417,1.654885026862304e-8,9.180558446640447e-11,2.5431793167574744e-13],
      [0.46235816442412486,0.3637862777919207,0.1429291152344242,0.02804153008682105,0.0027471939343458834,0.0001343951326851178,0.0000032831019696638657,4.0049012563890745e-8,2.439528316919175e-10,7.420386458483687e-13,1.1270775379876265e-15],
      [0.43130009011342235,0.3711371220503271,0.15947619031155758,0.03421873250211055,0.0036663894536086996,0.0001961642585061748,0.000005240922972371522,6.992013889644541e-8,4.658041974445611e-10,1.5495697256830935e-12,2.5741002562053524e-15],
      [0.4250511875064853,0.3723689786678504,0.16289672879506223,0.03558425210607824,0.0038815924242127727,0.00021143098373922062,0.000005750875148433869,7.81098596842363e-8,5.29766370544677e-10,1.7941945121459833e-12,3.0343192466699784e-15],
      [0.46235816442412486,0.3637862777919207,0.1429291152344242,0.02804153008682105,0.0027471939343458834,0.0001343951326851178,0.0000032831019696638657,4.0049012563890745e-8,2.439528316919175e-10,7.420386458483687e-13,1.1270775379876265e-15],
      [0.46235816442412486,0.3637862777919207,0.1429291152344242,0.02804153008682105,0.0027471939343458834,0.0001343951326851178,0.0000032831019696638657,4.0049012563890745e-8,2.439528316919175e-10,7.420386458483687e-13,1.1270775379876265e-15],
    ],
    flags: [0.2689,0.03,0.05,0.15,0.15,0.1,0.75],
    checklist: [0.3095,0.1,0.0774,0.0516,0.0206,0.2689,0.75,0.03,0.05,0.05,0.05,0.0516,0.15,0.3,0.105,0.0516,0.0516,0.4132,0.0516,0.0516,0.1516,0.0516,0.3,0.1],
    outP50: 2.645,
    routes: {
      balanced: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:max_utility", difficulty: 3, category: "chat_simple",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["openrouter-gemini-3.8-flash",0.5721,0.461,0.00225,0.018907,3743.8], ["claude-opus-5.5",0.5074,0.465,0.010907,0.02281,8859.5], ["claude-sonnet-5.5",0.4407,0.3219,0.005454,0.026413,6094.9], ["claude-haiku-5.5",0.4262,0.3602,0.000273,0.020048,3393.8], ["grok-4.6",0.3287,0.2598,0.003687,0.026566,8308.1]],
      ladder: ["openrouter-gemini-3.8-flash","claude-opus-5.5","claude-sonnet-5.5"] },
      cheapest: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 3, category: "chat_simple",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["openrouter-gemini-3.8-flash",0.5721,0.461,0.00225,0.018907,3743.8], ["claude-opus-5.5",0.5074,0.465,0.010907,0.02281,8859.5], ["claude-sonnet-5.5",0.4407,0.3219,0.005454,0.026413,6094.9], ["claude-haiku-5.5",0.4262,0.3602,0.000273,0.020048,3393.8], ["grok-4.6",0.3287,0.2598,0.003687,0.026566,8308.1]],
      ladder: ["openrouter-gemini-3.8-flash","claude-opus-5.5","claude-sonnet-5.5"] },
      cheapest75: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 3, category: "chat_simple",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["openrouter-gemini-3.8-flash",0.5721,0.461,0.00225,0.018907,3743.8], ["claude-opus-5.5",0.5074,0.465,0.010907,0.02281,8859.5], ["claude-sonnet-5.5",0.4407,0.3219,0.005454,0.026413,6094.9], ["claude-haiku-5.5",0.4262,0.3602,0.000273,0.020048,3393.8], ["grok-4.6",0.3287,0.2598,0.003687,0.026566,8308.1]],
      ladder: ["openrouter-gemini-3.8-flash","claude-opus-5.5","claude-sonnet-5.5"] },
      quality: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:max_quality", difficulty: 3, category: "chat_simple",
      distribution: [0.070102,0.242166,0.366078,0.242166,0.070102,0.00888,0.000492,0.000012,0,0],
      ranking: [["openrouter-gemini-3.8-flash",0.5721,0.461,0.00225,0.018907,3743.8], ["claude-opus-5.5",0.5074,0.465,0.010907,0.02281,8859.5], ["claude-sonnet-5.5",0.4407,0.3219,0.005454,0.026413,6094.9], ["claude-haiku-5.5",0.4262,0.3602,0.000273,0.020048,3393.8], ["grok-4.6",0.3287,0.2598,0.003687,0.026566,8308.1]],
      ladder: ["openrouter-gemini-3.8-flash","claude-opus-5.5","claude-sonnet-5.5"] },
      escalate: [
        { failed: "openrouter-gemini-3.8-flash", pick: "claude-opus-5.5", decidedBy: "escalation_ladder", difficulty: 4, category: "chat_simple",
      distribution: [0.002795,0.032021,0.160115,0.347396,0.321007,0.119825,0.016142,0.0007,0,0],
      ranking: [["claude-opus-5.5",0.4702,0.4313,0.010907,0.025383,8859.5], ["claude-sonnet-5.5",0.4207,0.3193,0.005454,0.026493,6094.9], ["claude-haiku-5.5",0.3542,0.2981,0.000273,0.021965,3393.8], ["grok-4.6",0.3076,0.2354,0.003687,0.027319,8308.1], ["kimi-k3",0.3013,0.2301,0.008181,0.031976,13539.3]],
      ladder: ["claude-opus-5.5","grok-4.6","claude-sonnet-5.5"] },
        { failed: "claude-opus-5.5", pick: "claude-fable-5", decidedBy: "escalation:strongest_left", difficulty: 6, category: "chat_simple",
      distribution: [0.000014,0.0006,0.01101,0.08753,0.295303,0.397243,0.184318,0.023982,0,0],
      ranking: [["claude-fable-5",0.0999,0.0698,0.027269,0.050945,8259.5], ["claude-sonnet-5.5",0.1936,0.1327,0.005454,0.023037,6094.9], ["claude-haiku-5.5",0.1581,0.1173,0.000273,0.022741,3393.8], ["codex-gpt-6-luna",0.1539,0.1221,0.000273,0.022619,7519.6], ["grok-4.6",0.1442,0.1024,0.003687,0.026536,8308.1]],
      ladder: ["codex-gpt-6-luna","claude-sonnet-5.5","grok-4.6"] },
      ],
    },
  },
  {
    text: "Train a model",
    context: {"repoLanguages":[],"filesInScope":null,"requiresTools":false},
    category: [0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.5037732659212077],
    difficulty: [0.26042241504100716,0.39367595686200485,0.26042241504100716,0.0753870541318737,0.009549796658185963,0.0005293835187891202,0.000012841792521261797,1.363200768060148e-7,6.332467008769843e-10,1.2872561938229209e-12],
    skills: [
      [0.3997656021167745,0.37646474621467807,0.17703120022997698,0.04157018182915476,0.0048743941540525795,0.000285407889553304,0.00000834483807381734,1.218362331728279e-7,8.882631031755749e-10,3.2338017503091143e-12,5.878841761825174e-15],
      [0.4696855671013764,0.36176387395190757,0.13913929102797062,0.026722740008830556,0.0025628240826931826,0.0001227335274092928,0.000002935041496359852,3.5048697668272385e-8,2.089951146284622e-10,6.223103059980141e-13,9.253040479653792e-16],
      [0.3787355893939613,0.3787355893939613,0.18912229397007563,0.047158061730467465,0.005871861130698477,0.00036509191464740524,0.000011335358607111568,1.7574174033692802e-7,1.3605709418210282e-9,5.2598586051673696e-12,1.0153915800318296e-14],
      [0.47951949381616477,0.35888283686647526,0.13412376037929807,0.025030260109401185,0.0023325535029811947,0.00010854366346505101,0.0000025222256990054468,2.9266448733491254e-8,1.6957534832024078e-10,4.906389454058291e-13,7.088721730781908e-16],
      [0.35776563026766456,0.37990912572483493,0.20145008028671993,0.053341076191906665,0.007052818573791364,0.00046566142262679784,0.000015352687809141847,2.527581609304215e-7,2.0779379008805215e-9,8.530344136202813e-12,1.7486671413529027e-14],
      [0.47951949381616477,0.35888283686647526,0.13412376037929807,0.025030260109401185,0.0023325535029811947,0.00010854366346505101,0.0000025222256990054468,2.9266448733491254e-8,1.6957534832024078e-10,4.906389454058291e-13,7.088721730781908e-16],
      [0.4746094006290453,0.3603450307763566,0.13661781922543317,0.025864421522659733,0.0024451460238906117,0.00011542860332778155,0.000002721000935471194,3.202952891558079e-8,1.8826908897260122e-10,5.526040973900832e-13,8.09945487640396e-16],
      [0.47951949381616477,0.35888283686647526,0.13412376037929807,0.025030260109401185,0.0023325535029811947,0.00010854366346505101,0.0000025222256990054468,2.9266448733491254e-8,1.6957534832024078e-10,4.906389454058291e-13,7.088721730781908e-16],
      [0.47951949381616477,0.35888283686647526,0.13412376037929807,0.025030260109401185,0.0023325535029811947,0.00010854366346505101,0.0000025222256990054468,2.9266448733491254e-8,1.6957534832024078e-10,4.906389454058291e-13,7.088721730781908e-16],
      [0.47951949381616477,0.35888283686647526,0.13412376037929807,0.025030260109401185,0.0023325535029811947,0.00010854366346505101,0.0000025222256990054468,2.9266448733491254e-8,1.6957534832024078e-10,4.906389454058291e-13,7.088721730781908e-16],
    ],
    flags: [0.2689,0.03,0.05,0.15,0.7,0.1,0.05],
    checklist: [0.2481,0.1,0.062,0.0414,0.0165,0.2689,0.05,0.03,0.05,0.05,0.05,0.0414,0.15,0.3,0.49,0.0414,0.0414,0.4899,0.0414,0.0414,0.1414,0.0414,0.8,0.1],
    outP50: 2.465,
    routes: {
      balanced: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:max_utility", difficulty: 2, category: "chat_simple",
      distribution: [0.202448,0.308472,0.21511,0.081478,0.036512,0.037809,0.041211,0.041402,0.023675,0.011883],
      ranking: [["openrouter-gemini-3.8-flash",0.6319,0.5339,0.001618,0.014598,2745], ["claude-sonnet-5.5",0.6197,0.4667,0.003923,0.015452,4332.3], ["claude-opus-5.5",0.5357,0.486,0.007847,0.018959,6362.4], ["claude-haiku-5.5",0.5044,0.4226,0.000196,0.012678,2395], ["grok-4.6",0.4122,0.3383,0.002756,0.017062,6167.8]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      cheapest: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:cheapest_above_threshold", difficulty: 2, category: "chat_simple",
      distribution: [0.202448,0.308472,0.21511,0.081478,0.036512,0.037809,0.041211,0.041402,0.023675,0.011883],
      ranking: [["openrouter-gemini-3.8-flash",0.6319,0.5339,0.001618,0.014598,2745], ["claude-sonnet-5.5",0.6197,0.4667,0.003923,0.015452,4332.3], ["claude-opus-5.5",0.5357,0.486,0.007847,0.018959,6362.4], ["claude-haiku-5.5",0.5044,0.4226,0.000196,0.012678,2395], ["grok-4.6",0.4122,0.3383,0.002756,0.017062,6167.8]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      cheapest75: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 2, category: "chat_simple",
      distribution: [0.202448,0.308472,0.21511,0.081478,0.036512,0.037809,0.041211,0.041402,0.023675,0.011883],
      ranking: [["openrouter-gemini-3.8-flash",0.6319,0.5339,0.001618,0.014598,2745], ["claude-sonnet-5.5",0.6197,0.4667,0.003923,0.015452,4332.3], ["claude-opus-5.5",0.5357,0.486,0.007847,0.018959,6362.4], ["claude-haiku-5.5",0.5044,0.4226,0.000196,0.012678,2395], ["grok-4.6",0.4122,0.3383,0.002756,0.017062,6167.8]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      quality: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:max_quality", difficulty: 2, category: "chat_simple",
      distribution: [0.202448,0.308472,0.21511,0.081478,0.036512,0.037809,0.041211,0.041402,0.023675,0.011883],
      ranking: [["openrouter-gemini-3.8-flash",0.6319,0.5339,0.001618,0.014598,2745], ["claude-sonnet-5.5",0.6197,0.4667,0.003923,0.015452,4332.3], ["claude-opus-5.5",0.5357,0.486,0.007847,0.018959,6362.4], ["claude-haiku-5.5",0.5044,0.4226,0.000196,0.012678,2395], ["grok-4.6",0.4122,0.3383,0.002756,0.017062,6167.8]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      escalate: [
        { failed: "openrouter-gemini-3.8-flash", pick: "claude-sonnet-5.5", decidedBy: "escalation_ladder", difficulty: 8, category: "chat_simple",
      distribution: [0.001066,0.005385,0.012421,0.015433,0.022085,0.067467,0.179193,0.320785,0.241723,0.134442],
      ranking: [["claude-sonnet-5.5",0.8241,0.7095,0.003923,0.012014,4332.3], ["claude-haiku-5.5",0.6156,0.5328,0.000196,0.011373,2395], ["claude-opus-5.5",0.605,0.5579,0.007847,0.018424,6362.4], ["grok-4.6",0.535,0.4537,0.002756,0.015826,6167.8], ["kimi-k3",0.5283,0.447,0.005885,0.019114,9793.6]],
      ladder: ["claude-sonnet-5.5","grok-4.6","kimi-k3"] },
        { failed: "claude-sonnet-5.5", pick: "claude-opus-5.5", decidedBy: "policy:max_utility", difficulty: 9, category: "chat_simple",
      distribution: [0,0.000006,0.000046,0.000191,0.000893,0.008678,0.067187,0.285779,0.371382,0.265837],
      ranking: [["claude-opus-5.5",0.4798,0.4299,0.007847,0.020819,6362.4], ["grok-4.6",0.3744,0.2914,0.002756,0.022488,6167.8], ["kimi-k3",0.3676,0.2855,0.005885,0.025782,9793.6], ["glm-5.1",0.3463,0.2669,0.001988,0.022402,7834.9], ["claude-haiku-5.5",0.3459,0.2696,0.000196,0.020536,2395]],
      ladder: ["claude-opus-5.5"] },
      ],
    },
  },
  {
    text: "a model trainer",
    context: {"repoLanguages":[],"filesInScope":null,"requiresTools":false},
    category: [0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.04135222783989934,0.5037732659212077],
    difficulty: [0.26042241504100716,0.39367595686200485,0.26042241504100716,0.0753870541318737,0.009549796658185963,0.0005293835187891202,0.000012841792521261797,1.363200768060148e-7,6.332467008769843e-10,1.2872561938229209e-12],
    skills: [
      [0.3997656021167745,0.37646474621467807,0.17703120022997698,0.04157018182915476,0.0048743941540525795,0.000285407889553304,0.00000834483807381734,1.218362331728279e-7,8.882631031755749e-10,3.2338017503091143e-12,5.878841761825174e-15],
      [0.4696855671013764,0.36176387395190757,0.13913929102797062,0.026722740008830556,0.0025628240826931826,0.0001227335274092928,0.000002935041496359852,3.5048697668272385e-8,2.089951146284622e-10,6.223103059980141e-13,9.253040479653792e-16],
      [0.3787355893939613,0.3787355893939613,0.18912229397007563,0.047158061730467465,0.005871861130698477,0.00036509191464740524,0.000011335358607111568,1.7574174033692802e-7,1.3605709418210282e-9,5.2598586051673696e-12,1.0153915800318296e-14],
      [0.47951949381616477,0.35888283686647526,0.13412376037929807,0.025030260109401185,0.0023325535029811947,0.00010854366346505101,0.0000025222256990054468,2.9266448733491254e-8,1.6957534832024078e-10,4.906389454058291e-13,7.088721730781908e-16],
      [0.35776563026766456,0.37990912572483493,0.20145008028671993,0.053341076191906665,0.007052818573791364,0.00046566142262679784,0.000015352687809141847,2.527581609304215e-7,2.0779379008805215e-9,8.530344136202813e-12,1.7486671413529027e-14],
      [0.47951949381616477,0.35888283686647526,0.13412376037929807,0.025030260109401185,0.0023325535029811947,0.00010854366346505101,0.0000025222256990054468,2.9266448733491254e-8,1.6957534832024078e-10,4.906389454058291e-13,7.088721730781908e-16],
      [0.4746094006290453,0.3603450307763566,0.13661781922543317,0.025864421522659733,0.0024451460238906117,0.00011542860332778155,0.000002721000935471194,3.202952891558079e-8,1.8826908897260122e-10,5.526040973900832e-13,8.09945487640396e-16],
      [0.47951949381616477,0.35888283686647526,0.13412376037929807,0.025030260109401185,0.0023325535029811947,0.00010854366346505101,0.0000025222256990054468,2.9266448733491254e-8,1.6957534832024078e-10,4.906389454058291e-13,7.088721730781908e-16],
      [0.47951949381616477,0.35888283686647526,0.13412376037929807,0.025030260109401185,0.0023325535029811947,0.00010854366346505101,0.0000025222256990054468,2.9266448733491254e-8,1.6957534832024078e-10,4.906389454058291e-13,7.088721730781908e-16],
      [0.47951949381616477,0.35888283686647526,0.13412376037929807,0.025030260109401185,0.0023325535029811947,0.00010854366346505101,0.0000025222256990054468,2.9266448733491254e-8,1.6957534832024078e-10,4.906389454058291e-13,7.088721730781908e-16],
    ],
    flags: [0.2689,0.03,0.05,0.15,0.7,0.1,0.05],
    checklist: [0.2481,0.1,0.062,0.0414,0.0165,0.2689,0.05,0.03,0.05,0.05,0.05,0.0414,0.15,0.3,0.49,0.0414,0.0414,0.4899,0.0414,0.0414,0.1414,0.0414,0.8,0.1],
    outP50: 2.465,
    routes: {
      balanced: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:max_utility", difficulty: 2, category: "chat_simple",
      distribution: [0.202448,0.308472,0.21511,0.081478,0.036512,0.037809,0.041211,0.041402,0.023675,0.011883],
      ranking: [["openrouter-gemini-3.8-flash",0.6319,0.5339,0.001618,0.014598,2745], ["claude-sonnet-5.5",0.6197,0.4667,0.003923,0.015452,4332.3], ["claude-opus-5.5",0.5357,0.486,0.007847,0.018959,6362.4], ["claude-haiku-5.5",0.5044,0.4226,0.000196,0.012678,2395], ["grok-4.6",0.4122,0.3383,0.002756,0.017062,6167.8]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      cheapest: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:cheapest_above_threshold", difficulty: 2, category: "chat_simple",
      distribution: [0.202448,0.308472,0.21511,0.081478,0.036512,0.037809,0.041211,0.041402,0.023675,0.011883],
      ranking: [["openrouter-gemini-3.8-flash",0.6319,0.5339,0.001618,0.014598,2745], ["claude-sonnet-5.5",0.6197,0.4667,0.003923,0.015452,4332.3], ["claude-opus-5.5",0.5357,0.486,0.007847,0.018959,6362.4], ["claude-haiku-5.5",0.5044,0.4226,0.000196,0.012678,2395], ["grok-4.6",0.4122,0.3383,0.002756,0.017062,6167.8]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      cheapest75: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 2, category: "chat_simple",
      distribution: [0.202448,0.308472,0.21511,0.081478,0.036512,0.037809,0.041211,0.041402,0.023675,0.011883],
      ranking: [["openrouter-gemini-3.8-flash",0.6319,0.5339,0.001618,0.014598,2745], ["claude-sonnet-5.5",0.6197,0.4667,0.003923,0.015452,4332.3], ["claude-opus-5.5",0.5357,0.486,0.007847,0.018959,6362.4], ["claude-haiku-5.5",0.5044,0.4226,0.000196,0.012678,2395], ["grok-4.6",0.4122,0.3383,0.002756,0.017062,6167.8]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      quality: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:max_quality", difficulty: 2, category: "chat_simple",
      distribution: [0.202448,0.308472,0.21511,0.081478,0.036512,0.037809,0.041211,0.041402,0.023675,0.011883],
      ranking: [["openrouter-gemini-3.8-flash",0.6319,0.5339,0.001618,0.014598,2745], ["claude-sonnet-5.5",0.6197,0.4667,0.003923,0.015452,4332.3], ["claude-opus-5.5",0.5357,0.486,0.007847,0.018959,6362.4], ["claude-haiku-5.5",0.5044,0.4226,0.000196,0.012678,2395], ["grok-4.6",0.4122,0.3383,0.002756,0.017062,6167.8]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      escalate: [
        { failed: "openrouter-gemini-3.8-flash", pick: "claude-sonnet-5.5", decidedBy: "escalation_ladder", difficulty: 8, category: "chat_simple",
      distribution: [0.001066,0.005385,0.012421,0.015433,0.022085,0.067467,0.179193,0.320785,0.241723,0.134442],
      ranking: [["claude-sonnet-5.5",0.8241,0.7095,0.003923,0.012014,4332.3], ["claude-haiku-5.5",0.6156,0.5328,0.000196,0.011373,2395], ["claude-opus-5.5",0.605,0.5579,0.007847,0.018424,6362.4], ["grok-4.6",0.535,0.4537,0.002756,0.015826,6167.8], ["kimi-k3",0.5283,0.447,0.005885,0.019114,9793.6]],
      ladder: ["claude-sonnet-5.5","grok-4.6","kimi-k3"] },
        { failed: "claude-sonnet-5.5", pick: "claude-opus-5.5", decidedBy: "policy:max_utility", difficulty: 9, category: "chat_simple",
      distribution: [0,0.000006,0.000046,0.000191,0.000893,0.008678,0.067187,0.285779,0.371382,0.265837],
      ranking: [["claude-opus-5.5",0.4798,0.4299,0.007847,0.020819,6362.4], ["grok-4.6",0.3744,0.2914,0.002756,0.022488,6167.8], ["kimi-k3",0.3676,0.2855,0.005885,0.025782,9793.6], ["glm-5.1",0.3463,0.2669,0.001988,0.022402,7834.9], ["claude-haiku-5.5",0.3459,0.2696,0.000196,0.020536,2395]],
      ladder: ["claude-opus-5.5"] },
      ],
    },
  },
  {
    text: "Build an app",
    context: {"repoLanguages":[],"filesInScope":null,"requiresTools":false},
    category: [0.38109416266726737,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438,0.05157548644439438],
    difficulty: [0.07010225187509027,0.2421662173081949,0.3660783857773686,0.2421662173081949,0.07010225187509027,0.008880334407509348,0.0004922725420170774,0.000011941553947424021,1.2676373244629106e-7,5.88854681153794e-10],
    skills: [
      [0.0946140828845892,0.2530975362334633,0.3380855902987925,0.22551322411249736,0.07511453393943472,0.012493454792259297,0.0010376424540393622,0.000043034773785961156,8.912466829348012e-7,9.216858887021275e-9,4.759644979243364e-11],
      [0.3787355893939613,0.3787355893939613,0.18912229397007563,0.047158061730467465,0.005871861130698477,0.00036509191464740524,0.000011335358607111568,1.7574174033692802e-7,1.3605709418210282e-9,5.2598586051673696e-12,1.0153915800318296e-14],
      [0.21930569633384156,0.3542536614936753,0.28574944323397933,0.1150967466153666,0.02314980368883175,0.0023250815344705335,0.00011660996670797183,0.0000029203826891650632,3.652165665890336e-8,2.2806980068163434e-10,7.111999320694086e-13],
      [0.4561769252098568,0.3654083849618908,0.1461605988775989,0.029193672292206395,0.0029117477813082604,0.00014501916079607142,0.0000036066469491634056,4.479076559112827e-8,2.7776655306369227e-10,8.601575843218658e-13,1.3300951392299053e-15],
      [0.41252981673185013,0.37457814052979704,0.1698384918778487,0.038453549131262976,0.004347537580865912,0.0002454465146716363,0.000006919536491753091,9.741004597284631e-8,6.847579804353846e-10,2.4036823044221732e-12,4.213312190721835e-15],
      [0.46235816442412486,0.3637862777919207,0.1429291152344242,0.02804153008682105,0.0027471939343458834,0.0001343951326851178,0.0000032831019696638657,4.0049012563890745e-8,2.439528316919175e-10,7.420386458483687e-13,1.1270775379876265e-15],
      [0.43130009011342235,0.3711371220503271,0.15947619031155758,0.03421873250211055,0.0036663894536086996,0.0001961642585061748,0.000005240922972371522,6.992013889644541e-8,4.658041974445611e-10,1.5495697256830935e-12,2.5741002562053524e-15],
      [0.34509733901679224,0.3800620661362959,0.20901336115292699,0.057398452440796985,0.00787105463683934,0.0005389795415519071,0.000018429699077170934,3.146812142043223e-7,2.6830576245959613e-9,1.142341075066999e-11,2.4286682511167646e-14],
      [0.46235816442412486,0.3637862777919207,0.1429291152344242,0.02804153008682105,0.0027471939343458834,0.0001343951326851178,0.0000032831019696638657,4.0049012563890745e-8,2.439528316919175e-10,7.420386458483687e-13,1.1270775379876265e-15],
      [0.46235816442412486,0.3637862777919207,0.1429291152344242,0.02804153008682105,0.0027471939343458834,0.0001343951326851178,0.0000032831019696638657,4.0049012563890745e-8,2.439528316919175e-10,7.420386458483687e-13,1.1270775379876265e-15],
    ],
    flags: [0.5,0.03,0.05,0.15,0.7,0.1,0.05],
    checklist: [0.639,0.1,0.4069,0.0516,0.0206,0.5,0.05,0.03,0.05,0.05,0.05,0.0516,0.15,0.3,0.49,0.0516,0.0516,0.1496,0.0516,0.0516,0.1516,0.0516,0.3,0.1],
    outP50: 2.975,
    routes: {
      balanced: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:max_utility", difficulty: 3, category: "implementation",
      distribution: [0.060088,0.195142,0.294141,0.206228,0.081806,0.044056,0.04157,0.041411,0.023675,0.011883],
      ranking: [["openrouter-gemini-3.8-flash",0.6726,0.5674,0.004309,0.017482,7093.7], ["claude-sonnet-5.5",0.671,0.5351,0.010447,0.021748,12006.6], ["claude-haiku-5.5",0.556,0.4769,0.000522,0.013238,6743.7], ["claude-opus-5.5",0.5539,0.5042,0.020893,0.032945,17234.3], ["grok-4.6",0.4375,0.3708,0.00667,0.021967,15486.6]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      cheapest: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:cheapest_above_threshold", difficulty: 3, category: "implementation",
      distribution: [0.060088,0.195142,0.294141,0.206228,0.081806,0.044056,0.04157,0.041411,0.023675,0.011883],
      ranking: [["openrouter-gemini-3.8-flash",0.6726,0.5674,0.004309,0.017482,7093.7], ["claude-sonnet-5.5",0.671,0.5351,0.010447,0.021748,12006.6], ["claude-haiku-5.5",0.556,0.4769,0.000522,0.013238,6743.7], ["claude-opus-5.5",0.5539,0.5042,0.020893,0.032945,17234.3], ["grok-4.6",0.4375,0.3708,0.00667,0.021967,15486.6]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      cheapest75: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 3, category: "implementation",
      distribution: [0.060088,0.195142,0.294141,0.206228,0.081806,0.044056,0.04157,0.041411,0.023675,0.011883],
      ranking: [["openrouter-gemini-3.8-flash",0.6726,0.5674,0.004309,0.017482,7093.7], ["claude-sonnet-5.5",0.671,0.5351,0.010447,0.021748,12006.6], ["claude-haiku-5.5",0.556,0.4769,0.000522,0.013238,6743.7], ["claude-opus-5.5",0.5539,0.5042,0.020893,0.032945,17234.3], ["grok-4.6",0.4375,0.3708,0.00667,0.021967,15486.6]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      quality: { failed: null, pick: "openrouter-gemini-3.8-flash", decidedBy: "policy:max_quality", difficulty: 3, category: "implementation",
      distribution: [0.060088,0.195142,0.294141,0.206228,0.081806,0.044056,0.04157,0.041411,0.023675,0.011883],
      ranking: [["openrouter-gemini-3.8-flash",0.6726,0.5674,0.004309,0.017482,7093.7], ["claude-sonnet-5.5",0.671,0.5351,0.010447,0.021748,12006.6], ["claude-haiku-5.5",0.556,0.4769,0.000522,0.013238,6743.7], ["claude-opus-5.5",0.5539,0.5042,0.020893,0.032945,17234.3], ["grok-4.6",0.4375,0.3708,0.00667,0.021967,15486.6]],
      ladder: ["openrouter-gemini-3.8-flash","claude-sonnet-5.5","claude-opus-5.5"] },
      escalate: [
        { failed: "openrouter-gemini-3.8-flash", pick: "claude-sonnet-5.5", decidedBy: "escalation_ladder", difficulty: 8, category: "implementation",
      distribution: [0.000296,0.003187,0.015892,0.036547,0.046292,0.073541,0.169191,0.30101,0.227383,0.12666],
      ranking: [["claude-sonnet-5.5",0.7717,0.652,0.010447,0.024678,12006.6], ["claude-opus-5.5",0.5823,0.5319,0.020893,0.035146,17234.3], ["claude-haiku-5.5",0.5744,0.4927,0.000522,0.015967,6743.7], ["grok-4.6",0.4878,0.4124,0.00667,0.024561,15486.6], ["kimi-k3",0.48,0.4048,0.01567,0.033792,26101.5]],
      ladder: ["claude-sonnet-5.5","grok-4.6","kimi-k3"] },
        { failed: "claude-sonnet-5.5", pick: "claude-opus-5.5", decidedBy: "policy:max_utility", difficulty: 9, category: "implementation",
      distribution: [0,0.000004,0.000062,0.000471,0.001955,0.009882,0.066437,0.282451,0.371021,0.267718],
      ranking: [["claude-opus-5.5",0.4599,0.4057,0.020893,0.03309,17234.3], ["grok-4.6",0.3401,0.2342,0.00667,0.037987,15486.6], ["kimi-k3",0.3325,0.2282,0.01567,0.047232,26101.5], ["glm-5.1",0.3135,0.2132,0.004858,0.037032,20881.2], ["claude-haiku-5.5",0.3122,0.2405,0.000522,0.031582,6743.7]],
      ladder: ["claude-opus-5.5"] },
      ],
    },
  },
  {
    text: "Fix the typo recieve in README.md",
    context: {"repoLanguages":[],"filesInScope":null,"requiresTools":false},
    category: [0.03879260018439076,0.2866406989858508,0.03879260018439076,0.03879260018439076,0.03879260018439076,0.03879260018439076,0.03879260018439076,0.2866406989858508,0.03879260018439076,0.03879260018439076,0.03879260018439076,0.03879260018439076,0.03879260018439076],
    difficulty: [0.39546260025657315,0.39546260025657315,0.17305508228814354,0.033139216731046625,0.0027770203423402623,0.00010183447373690744,0.0000016341409993844627,1.1475276788749858e-8,3.526271553886501e-11,4.7418441763177467e-14],
    skills: [
      [0.41358655039005937,0.37440525630647814,0.1692482071555827,0.038204350993862976,0.004306338709211183,0.00024238746393011838,0.000006812691663562251,9.561673772412243e-8,6.701248463878587e-10,2.345222914530939e-12,4.0984453356856655e-15],
      [0.3910484954017483,0.37753492218814383,0.18200790517059132,0.043815722944843344,0.005267157709717422,0.0003161762705651945,0.0000094773917461589,1.4185838206104215e-7,1.0602976085283614e-9,3.957374684568039e-12,7.375528922911788e-15],
      [0.44178407533444136,0.3688814459906222,0.15380490149820697,0.03202286245572429,0.0033293291544473137,0.00017284623638456274,0.000004480946213493948,5.80077665303874e-8,3.7498091735309255e-10,1.2104275502734714e-12,1.951079845018742e-15],
      [0.48532253060001557,0.35709448754858814,0.13120260213031465,0.024071788593647947,0.0022053670552428174,0.00010089276271828418,0.0000023048663948876397,2.6292876847920813e-8,1.4977422063570856e-10,4.2603241039675014e-13,6.05138549592938e-16],
      [0.3910484954017483,0.37753492218814383,0.18200790517059132,0.043815722944843344,0.005267157709717422,0.0003161762705651945,0.0000094773917461589,1.4185838206104215e-7,1.0602976085283614e-9,3.957374684568039e-12,7.375528922911788e-15],
      [0.48532253060001557,0.35709448754858814,0.13120260213031465,0.024071788593647947,0.0022053670552428174,0.00010089276271828418,0.0000023048663948876397,2.6292876847920813e-8,1.4977422063570856e-10,4.2603241039675014e-13,6.05138549592938e-16],
      [0.48532253060001557,0.35709448754858814,0.13120260213031465,0.024071788593647947,0.0022053670552428174,0.00010089276271828418,0.0000023048663948876397,2.6292876847920813e-8,1.4977422063570856e-10,4.2603241039675014e-13,6.05138549592938e-16],
      [0.48532253060001557,0.35709448754858814,0.13120260213031465,0.024071788593647947,0.0022053670552428174,0.00010089276271828418,0.0000023048663948876397,2.6292876847920813e-8,1.4977422063570856e-10,4.2603241039675014e-13,6.05138549592938e-16],
      [0.48532253060001557,0.35709448754858814,0.13120260213031465,0.024071788593647947,0.0022053670552428174,0.00010089276271828418,0.0000023048663948876397,2.6292876847920813e-8,1.4977422063570856e-10,4.2603241039675014e-13,6.05138549592938e-16],
      [0.48532253060001557,0.35709448754858814,0.13120260213031465,0.024071788593647947,0.0022053670552428174,0.00010089276271828418,0.0000023048663948876397,2.6292876847920813e-8,1.4977422063570856e-10,4.2603241039675014e-13,6.05138549592938e-16],
    ],
    flags: [0.2689,0.03,0.05,0.15,0.7,0.1,0.05],
    checklist: [0.4806,0.1,0.0582,0.2866,0.1147,0.2689,0.05,0.03,0.05,0.05,0.05,0.0388,0.15,0.3,0.49,0.0388,0.0388,0.3603,0.0388,0.0388,0.1388,0.0388,0.8,0.1],
    outP50: 2.772,
    routes: {
      balanced: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:max_utility", difficulty: 2, category: "bugfix",
      distribution: [0.344349,0.347877,0.160113,0.042438,0.018704,0.020873,0.022891,0.023001,0.013153,0.006601],
      ranking: [["claude-opus-5.5",0.4914,0.4499,0.013863,0.026438,11359.4], ["claude-sonnet-5.5",0.4728,0.3524,0.006932,0.028862,7859.5], ["openrouter-gemini-3.8-flash",0.4639,0.3907,0.002859,0.023491,4743.7], ["claude-haiku-5.5",0.432,0.3566,0.000347,0.022133,4393.7], ["grok-4.6",0.333,0.255,0.004565,0.029793,10450.9]],
      ladder: ["openrouter-gemini-3.8-flash","claude-opus-5.5","claude-sonnet-5.5"] },
      cheapest: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 2, category: "bugfix",
      distribution: [0.344349,0.347877,0.160113,0.042438,0.018704,0.020873,0.022891,0.023001,0.013153,0.006601],
      ranking: [["claude-opus-5.5",0.4914,0.4499,0.013863,0.026438,11359.4], ["claude-sonnet-5.5",0.4728,0.3524,0.006932,0.028862,7859.5], ["openrouter-gemini-3.8-flash",0.4639,0.3907,0.002859,0.023491,4743.7], ["claude-haiku-5.5",0.432,0.3566,0.000347,0.022133,4393.7], ["grok-4.6",0.333,0.255,0.004565,0.029793,10450.9]],
      ladder: ["openrouter-gemini-3.8-flash","claude-opus-5.5","claude-sonnet-5.5"] },
      cheapest75: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 2, category: "bugfix",
      distribution: [0.344349,0.347877,0.160113,0.042438,0.018704,0.020873,0.022891,0.023001,0.013153,0.006601],
      ranking: [["claude-opus-5.5",0.4914,0.4499,0.013863,0.026438,11359.4], ["claude-sonnet-5.5",0.4728,0.3524,0.006932,0.028862,7859.5], ["openrouter-gemini-3.8-flash",0.4639,0.3907,0.002859,0.023491,4743.7], ["claude-haiku-5.5",0.432,0.3566,0.000347,0.022133,4393.7], ["grok-4.6",0.333,0.255,0.004565,0.029793,10450.9]],
      ladder: ["openrouter-gemini-3.8-flash","claude-opus-5.5","claude-sonnet-5.5"] },
      quality: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:max_quality", difficulty: 2, category: "bugfix",
      distribution: [0.344349,0.347877,0.160113,0.042438,0.018704,0.020873,0.022891,0.023001,0.013153,0.006601],
      ranking: [["claude-opus-5.5",0.4914,0.4499,0.013863,0.026438,11359.4], ["claude-sonnet-5.5",0.4728,0.3524,0.006932,0.028862,7859.5], ["openrouter-gemini-3.8-flash",0.4639,0.3907,0.002859,0.023491,4743.7], ["claude-haiku-5.5",0.432,0.3566,0.000347,0.022133,4393.7], ["grok-4.6",0.333,0.255,0.004565,0.029793,10450.9]],
      ladder: ["openrouter-gemini-3.8-flash","claude-opus-5.5","claude-sonnet-5.5"] },
      escalate: [
        { failed: "claude-opus-5.5", pick: "claude-fable-5", decidedBy: "escalation:strongest_left", difficulty: 9, category: "bugfix",
      distribution: [0.000605,0.002243,0.003787,0.003678,0.005919,0.023802,0.089883,0.270766,0.341898,0.257418],
      ranking: [["claude-fable-5",0.2804,0.2221,0.034658,0.055607,10759.4], ["claude-sonnet-5.5",0.681,0.5739,0.006932,0.015601,7859.5], ["claude-haiku-5.5",0.46,0.3901,0.000347,0.016771,4393.7], ["openrouter-gemini-3.8-flash",0.388,0.2664,0.002859,0.022615,4743.7], ["grok-4.6",0.3697,0.3006,0.004565,0.023401,10450.9]],
      ladder: ["claude-sonnet-5.5","grok-4.6","kimi-k3"] },
        { failed: "claude-fable-5", pick: "muse-wonder-1.0", decidedBy: "escalation:strongest_left", difficulty: 10, category: "bugfix",
      distribution: [0,0.000002,0.000009,0.000029,0.000154,0.001982,0.02221,0.166762,0.394794,0.414057],
      ranking: [["muse-wonder-1.0",0.1458,0.1081,0.013863,0.037883,10759.4], ["claude-sonnet-5.5",0.4695,0.353,0.006932,0.020096,7859.5], ["claude-haiku-5.5",0.273,0.2139,0.000347,0.021517,4393.7], ["codex-gpt-6-luna",0.2127,0.1729,0.000347,0.022622,9394.5], ["grok-4.6",0.2073,0.1567,0.004565,0.027278,10450.9]],
      ladder: ["claude-sonnet-5.5","codex-gpt-6-luna","grok-4.6"] },
      ],
    },
  },
  {
    text: "Fix the race condition in the worker pool: jobs are sometimes processed twice under high concurrency; add a regression test.",
    context: {"repoLanguages":["rust"],"filesInScope":4,"requiresTools":true},
    category: [0.015159317727154654,0.8276707036672929,0.015159317727154654,0.015159317727154654,0.015159317727154654,0.015159317727154654,0.015159317727154654,0.015159317727154654,0.015159317727154654,0.015159317727154654,0.015159317727154654,0.015159317727154654,0.005576801334005993],
    difficulty: [0.000011830671222770508,0.00048770156901211596,0.008797876489614047,0.06945132078802403,0.2399175945483438,0.36267918253878917,0.2399175945483438,0.06945132078802403,0.008797876489614047,0.00048770156901211596],
    skills: [
      [0.0001339463737093733,0.002553361666316641,0.02430526257734823,0.11553003642728421,0.2742180972927856,0.32501538976515976,0.19236158553802474,0.05685116651082551,0.008390097780288769,0.0006183028865275405,0.000022753181729623866],
      [0.000032632713825658666,0.0008274198844883235,0.010476237238029235,0.06623557417142498,0.2091143787271772,0.3296727845500452,0.2595308006318952,0.10202376032898304,0.020027205593511913,0.001963116149193782,0.0000960900114255026],
      [0.0002571817757244799,0.0042600135701881545,0.035236144658403246,0.14553665730164547,0.30016705002428756,0.30914359158667304,0.15898790589291512,0.0408295449560532,0.00523590309614841,0.00033528588481554294,0.000010721253145784208],
      [0.46492070891191606,0.3630911984607291,0.14159866585059622,0.027574599359911696,0.0026814263367618404,0.000130205443143928,0.000003157177645235117,3.8227465757228696e-8,2.3113121731418678e-10,6.978278775301602e-13,1.0520699916803277e-15],
      [0.4418293077269241,0.36887120783446375,0.15378061908680274,0.032013640368177755,0.003327937248384921,0.00017275149129905733,0.000004477907225272549,5.7960882268656227e-8,3.7462908664781196e-10,1.2091344893912647e-12,1.948741952086022e-15],
      [0.46673179405890297,0.36259201967780263,0.14066164963022718,0.027248323145738284,0.002635787934102604,0.00012731739962781958,0.0000030709423523040573,3.698811317673941e-8,2.2246377446935432e-10,6.681331726867137e-13,1.0020130510210538e-15],
      [0.44672604002062294,0.3677374403854177,0.15116144643136978,0.03102778966939487,0.003180293843005059,0.00016277596094705683,0.000004160254481584991,5.309530698379493e-8,3.3837555798293346e-10,1.0768332164798822e-12,1.7112147377311325e-15],
      [0.43391361007111645,0.37059681087715524,0.15805443728110474,0.03366032600393858,0.0035796169230508787,0.00019009093074114506,0.000005040723219238385,6.674687163909535e-8,4.413423360785367e-10,1.4572258717222638e-12,2.402618222459381e-15],
      [0.4775616632378753,0.35947149771730685,0.1351157810238632,0.025360294970838894,0.0023768902820500253,0.00011124245872381276,0.0000025997921809141104,3.033984075944678e-8,1.7680501141044297e-10,5.144965346879435e-13,7.476131765606389e-16],
      [0.4775616632378753,0.35947149771730685,0.1351157810238632,0.025360294970838894,0.0023768902820500253,0.00011124245872381276,0.0000025997921809141104,3.033984075944678e-8,1.7680501141044297e-10,5.144965346879435e-13,7.476131765606389e-16],
    ],
    flags: [0.95,0.03,0.05,0.19,0.15,0.9,0.05],
    checklist: [0.98,0.9,0.0227,0.8277,0.4966,0.95,0.05,0.03,0.05,0.8,0.05,0.0152,0.15,0.3,0.105,0.0152,0.0152,0.0363,0.0152,0.0152,0.3152,0.0152,0.05,0.1],
    outP50: 3.097,
    routes: {
      balanced: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:max_utility", difficulty: 6, category: "bugfix",
      distribution: [0.000012,0.000488,0.008798,0.069451,0.239918,0.362679,0.239918,0.069451,0.008798,0.000488],
      ranking: [["claude-opus-5.5",0.4628,0.4211,0.027129,0.04656,22337.7], ["claude-sonnet-5.5",0.3766,0.2942,0.013565,0.046828,15608.9], ["claude-haiku-5.5",0.3139,0.2461,0.000678,0.036209,8785.1], ["openrouter-gemini-3.8-flash",0.2571,0.1627,0.005595,0.045056,9135.1], ["grok-4.6",0.2184,0.1652,0.008564,0.047909,19860.8]],
      ladder: ["claude-opus-5.5","claude-haiku-5.5","claude-sonnet-5.5"] },
      cheapest: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 6, category: "bugfix",
      distribution: [0.000012,0.000488,0.008798,0.069451,0.239918,0.362679,0.239918,0.069451,0.008798,0.000488],
      ranking: [["claude-opus-5.5",0.4628,0.4211,0.027129,0.04656,22337.7], ["claude-sonnet-5.5",0.3766,0.2942,0.013565,0.046828,15608.9], ["claude-haiku-5.5",0.3139,0.2461,0.000678,0.036209,8785.1], ["openrouter-gemini-3.8-flash",0.2571,0.1627,0.005595,0.045056,9135.1], ["grok-4.6",0.2184,0.1652,0.008564,0.047909,19860.8]],
      ladder: ["claude-opus-5.5","claude-haiku-5.5","claude-sonnet-5.5"] },
      cheapest75: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:cheapest_above_threshold:relaxed", difficulty: 6, category: "bugfix",
      distribution: [0.000012,0.000488,0.008798,0.069451,0.239918,0.362679,0.239918,0.069451,0.008798,0.000488],
      ranking: [["claude-opus-5.5",0.4628,0.4211,0.027129,0.04656,22337.7], ["claude-sonnet-5.5",0.3766,0.2942,0.013565,0.046828,15608.9], ["claude-haiku-5.5",0.3139,0.2461,0.000678,0.036209,8785.1], ["openrouter-gemini-3.8-flash",0.2571,0.1627,0.005595,0.045056,9135.1], ["grok-4.6",0.2184,0.1652,0.008564,0.047909,19860.8]],
      ladder: ["claude-opus-5.5","claude-haiku-5.5","claude-sonnet-5.5"] },
      quality: { failed: null, pick: "claude-opus-5.5", decidedBy: "policy:max_quality", difficulty: 6, category: "bugfix",
      distribution: [0.000012,0.000488,0.008798,0.069451,0.239918,0.362679,0.239918,0.069451,0.008798,0.000488],
      ranking: [["claude-opus-5.5",0.4628,0.4211,0.027129,0.04656,22337.7], ["claude-sonnet-5.5",0.3766,0.2942,0.013565,0.046828,15608.9], ["claude-haiku-5.5",0.3139,0.2461,0.000678,0.036209,8785.1], ["openrouter-gemini-3.8-flash",0.2571,0.1627,0.005595,0.045056,9135.1], ["grok-4.6",0.2184,0.1652,0.008564,0.047909,19860.8]],
      ladder: ["claude-opus-5.5","claude-haiku-5.5","claude-sonnet-5.5"] },
      escalate: [
        { failed: "claude-opus-5.5", pick: "claude-fable-5", decidedBy: "escalation:strongest_left", difficulty: 7, category: "bugfix",
      distribution: [0,0.000001,0.000083,0.002399,0.030261,0.164854,0.375662,0.326778,0.092191,0.00777],
      ranking: [["claude-fable-5",0.1365,0.1009,0.067823,0.098001,21737.7], ["claude-sonnet-5.5",0.3492,0.2698,0.013565,0.028665,15608.9], ["claude-haiku-5.5",0.2835,0.2204,0.000678,0.026847,8785.1], ["codex-gpt-6-luna",0.1986,0.1587,0.000678,0.028917,17628.2], ["grok-4.6",0.1963,0.1478,0.008564,0.037167,19860.8]],
      ladder: ["codex-gpt-6-luna","claude-sonnet-5.5","claude-haiku-5.5"] },
        { failed: "claude-fable-5", pick: "muse-wonder-1.0", decidedBy: "escalation:strongest_left", difficulty: 8, category: "bugfix",
      distribution: [0,0,0,0.000047,0.001955,0.033704,0.222835,0.4688,0.243884,0.028774],
      ranking: [["muse-wonder-1.0",0.11,0.0803,0.027129,0.057999,21737.7], ["claude-sonnet-5.5",0.2989,0.2207,0.013565,0.029679,15608.9], ["claude-haiku-5.5",0.2461,0.1894,0.000678,0.027885,8785.1], ["grok-4.6",0.1618,0.1199,0.008564,0.038102,19860.8], ["kimi-k3",0.1564,0.1158,0.020347,0.050026,33756.5]],
      ladder: ["claude-haiku-5.5","claude-sonnet-5.5","grok-4.6"] },
      ],
    },
  },
    ],
  };
}
/* @@FIXTURE-END@@ */
