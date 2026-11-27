/**
 * adapters.js + runner.js permission modes and reasoning effort — fully offline.
 *
 * `src/approvals.js` owns the argv table; these tests pin the exact argv the
 * adapters build from it, including the rules that keep the change additive:
 * claude/codex only, absent mode/effort = unchanged argv, prompt transport
 * unchanged.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BY_ID } from '../src/catalog.js';
import { buildInvocation, capabilitiesFor, normalizeConfiguredEffort, normalizeHarnessEffort, supports } from '../src/adapters.js';
import { permissionArgs } from '../src/approvals.js';
import { createRunner } from '../src/runner.js';
import { createArchitect } from '../src/architect.js';
import { createStore } from '../src/store.js';
import { fixtureResultLine, makeSpawnRecorder, tick } from './helpers.mjs';

const agent = (id) => {
  const entry = BY_ID.get(id);
  if (!entry) throw new Error(`unknown catalog id ${id}`);
  return entry;
};

const CLAUDE_HEAD = ['-p', '--output-format', 'stream-json', '--verbose'];
const CODEX_HEAD = ['exec', '--json', '--skip-git-repo-check'];

/** Expected flags, written out literally so a table edit cannot hide. */
const EXPECTED = {
  claude: {
    ask: ['--permission-mode', 'manual'],
    auto: ['--permission-mode', 'acceptEdits'],
    review: ['--permission-mode', 'auto'],
    plan: ['--permission-mode', 'plan'],
    full: ['--permission-mode', 'bypassPermissions', '--allow-dangerously-skip-permissions'],
  },
  codex: {
    ask: ['--sandbox', 'workspace-write'],
    auto: ['--approve-for-me'],
    review: ['--approve-for-me'],
    plan: ['--sandbox', 'read-only'],
    full: ['--dangerously-bypass-approvals-and-sandbox'],
  },
};

const MODES = ['ask', 'auto', 'review', 'plan', 'full'];

/* --------------------------------------------------------------- argv */

test('claude argv is exact for all five modes and the prompt stays on stdin', () => {
  for (const mode of MODES) {
    const invocation = buildInvocation(agent('claude'), { prompt: 'do the thing', approval: mode });
    assert.deepEqual(invocation.args, [...CLAUDE_HEAD, ...EXPECTED.claude[mode]], mode);
    assert.equal(invocation.stdin, 'do the thing', mode);
    assert.equal(invocation.args.includes('do the thing'), false, mode);
    assert.equal(invocation.adapter, 'claude');
  }
});

test('codex argv is exact for all five modes and keeps "-" as the stdin marker', () => {
  for (const mode of MODES) {
    const invocation = buildInvocation(agent('codex'), { prompt: 'do the thing', approval: mode });
    assert.deepEqual(invocation.args, [...CODEX_HEAD, ...EXPECTED.codex[mode], '-'], mode);
    assert.equal(invocation.args.filter((value) => value === '-').length, 1, mode);
    assert.equal(invocation.stdin, 'do the thing', mode);
    assert.equal(invocation.args.includes('do the thing'), false, mode);
  }
});

test('the flags of a mode come from approvals.permissionArgs', () => {
  for (const adapter of ['claude', 'codex']) {
    for (const mode of MODES) {
      assert.deepEqual(permissionArgs(adapter, mode), EXPECTED[adapter][mode], `${adapter}/${mode}`);
    }
  }
});

test('absent or empty approval leaves argv exactly as before', () => {
  for (const id of ['claude', 'codex']) {
    const baseline = buildInvocation(agent(id), { prompt: 'hi' });
    for (const approval of [undefined, null, '', '   ']) {
      const invocation = buildInvocation(agent(id), { prompt: 'hi', approval });
      assert.deepEqual(invocation.args, baseline.args, `${id} approval=${JSON.stringify(approval)}`);
      assert.equal(invocation.stdin, baseline.stdin);
    }
    assert.equal(baseline.args.includes('--permission-mode'), false, id);
    assert.equal(baseline.args.includes('--sandbox'), false, id);
    assert.equal(baseline.args.includes('--approve-for-me'), false, id);
    assert.equal(baseline.args.includes('--dangerously-bypass-approvals-and-sandbox'), false, id);
  }
});

test('every other adapter ignores the mode', () => {
  for (const id of ['opencode', 'pi', 'zcode', 'grok', 'dsh']) {
    const baseline = buildInvocation(id, { prompt: 'hi' });
    for (const mode of MODES) {
      const invocation = buildInvocation(id, { prompt: 'hi', approval: mode });
      assert.deepEqual(invocation.args, baseline.args, `${id}/${mode}`);
      assert.equal(invocation.stdin, baseline.stdin, `${id}/${mode}`);
    }
  }
});

test('an unknown adapter still refuses to build instead of leaking flags', () => {
  const error = (() => {
    try {
      buildInvocation({ id: 'mystery', name: 'Mystery', adapter: 'mystery' }, { prompt: 'hi', approval: 'full' });
      return null;
    } catch (caught) {
      return caught;
    }
  })();
  assert.ok(error);
  assert.equal(error.code, 'AGENT_HUB_NO_ADAPTER');
});

test('an unknown mode falls back to the ask row; case and padding are ignored', () => {
  for (const adapter of ['claude', 'codex']) {
    const unknown = buildInvocation(agent(adapter), { prompt: 'hi', approval: 'yolo' });
    const ask = buildInvocation(agent(adapter), { prompt: 'hi', approval: 'ask' });
    assert.deepEqual(unknown.args, ask.args, adapter);

    const padded = buildInvocation(agent(adapter), { prompt: 'hi', approval: '  FULL  ' });
    const full = buildInvocation(agent(adapter), { prompt: 'hi', approval: 'full' });
    assert.deepEqual(padded.args, full.args, adapter);
  }
});

test('resume, model and approval combine without reordering each other', () => {
  const claude = buildInvocation(agent('claude'), {
    prompt: 'next',
    model: 'claude-sonnet-4-5',
    resumeSessionId: 'sess-1',
    approval: 'plan',
  });
  assert.deepEqual(claude.args, [
    ...CLAUDE_HEAD,
    '--resume', 'sess-1',
    '--model', 'claude-sonnet-4-5',
    '--permission-mode', 'plan',
  ]);
  assert.equal(claude.stdin, 'next');

  const codex = buildInvocation(agent('codex'), {
    prompt: 'next',
    model: 'gpt-5-codex',
    resumeSessionId: 'thread-1',
    approval: 'full',
  });
  assert.deepEqual(codex.args, [
    'exec', 'resume', 'thread-1', '--json', '--skip-git-repo-check',
    '-m', 'gpt-5-codex',
    '--dangerously-bypass-approvals-and-sandbox',
    '-',
  ]);
  assert.equal(codex.stdin, 'next');
});

test("model 'default' still omits the model flag when a mode is set", () => {
  const claude = buildInvocation(agent('claude'), { prompt: 'hi', model: 'default', approval: 'full' });
  assert.equal(claude.args.includes('--model'), false);
  assert.deepEqual(claude.args, [...CLAUDE_HEAD, ...EXPECTED.claude.full]);

  const codex = buildInvocation(agent('codex'), { prompt: 'hi', model: 'default', approval: 'plan' });
  assert.equal(codex.args.includes('-m'), false);
  assert.deepEqual(codex.args, [...CODEX_HEAD, ...EXPECTED.codex.plan, '-']);
});

/* --------------------------------------------------------------- effort */

const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];

test('claude effort is an exact trailing --effort pair', () => {
  for (const level of EFFORT_LEVELS) {
    const invocation = buildInvocation(agent('claude'), { prompt: 'hi', effort: level });
    assert.deepEqual(invocation.args, [...CLAUDE_HEAD, '--effort', level], level);
    assert.equal(invocation.stdin, 'hi', level);
  }
});

test('codex effort is a -c model_reasoning_effort override before the stdin marker', () => {
  for (const level of EFFORT_LEVELS) {
    const invocation = buildInvocation(agent('codex'), { prompt: 'hi', effort: level });
    assert.deepEqual(invocation.args, [...CODEX_HEAD, '-c', `model_reasoning_effort="${level}"`, '-'], level);
    assert.equal(invocation.args.filter((value) => value === '-').length, 1, 'only the stdin marker');
    assert.equal(invocation.args.at(-1), '-', level);
  }
});

test('resume, model, approval and effort keep their order', () => {
  const claude = buildInvocation(agent('claude'), {
    prompt: 'next',
    model: 'claude-sonnet-4-5',
    resumeSessionId: 'sess-1',
    approval: 'plan',
    effort: 'high',
  });
  assert.deepEqual(claude.args, [
    ...CLAUDE_HEAD,
    '--resume', 'sess-1',
    '--model', 'claude-sonnet-4-5',
    '--permission-mode', 'plan',
    '--effort', 'high',
  ]);
  assert.equal(claude.stdin, 'next');

  const codex = buildInvocation(agent('codex'), {
    prompt: 'next',
    model: 'gpt-5-codex',
    resumeSessionId: 'thread-1',
    approval: 'full',
    effort: 'high',
  });
  assert.deepEqual(codex.args, [
    'exec', 'resume', 'thread-1', '--json', '--skip-git-repo-check',
    '-m', 'gpt-5-codex',
    '--dangerously-bypass-approvals-and-sandbox',
    '-c', 'model_reasoning_effort="high"',
    '-',
  ]);
  assert.equal(codex.stdin, 'next');
});

test('effort is case/padding folded and an unknown value adds nothing', () => {
  for (const id of ['claude', 'codex']) {
    const baseline = buildInvocation(agent(id), { prompt: 'hi' });
    const padded = buildInvocation(agent(id), { prompt: 'hi', effort: '  XHIGH ' });
    const clean = buildInvocation(agent(id), { prompt: 'hi', effort: 'xhigh' });
    assert.deepEqual(padded.args, clean.args, `${id} padded`);
    for (const effort of [undefined, null, '', '   ', 'turbo', 'highest', 3, {}, ['high']]) {
      const invocation = buildInvocation(agent(id), { prompt: 'hi', effort });
      assert.deepEqual(invocation.args, baseline.args, `${id} effort=${JSON.stringify(effort)}`);
    }
    assert.equal(baseline.args.includes('--effort'), false, id);
    assert.equal(baseline.args.includes('-c'), false, id);
  }
});

test('protocol effort IDs keep their native spelling and fixed-effort harnesses keep their own levels', () => {
  assert.equal(normalizeHarnessEffort('opencode', 'Vendor_Turbo'), 'Vendor_Turbo');
  assert.equal(normalizeHarnessEffort('codex', 'minimal'), 'minimal');
  for (const value of [null, '', 'Vendor Turbo', 'turbo\n', 'x'.repeat(65), '最高']) {
    assert.equal(normalizeHarnessEffort('opencode', value), null);
  }
  assert.equal(normalizeHarnessEffort('pi', 'off'), 'off');
  assert.equal(normalizeHarnessEffort('omp', 'minimal'), 'minimal');
  assert.equal(normalizeHarnessEffort('pi', 'max'), null);
  assert.equal(normalizeHarnessEffort('muse', 'ultra'), 'ultra');
  assert.equal(normalizeHarnessEffort('glm', '  XHIGH '), 'xhigh');
  assert.equal(normalizeHarnessEffort('mimo', 'ultra'), null);
  assert.equal(normalizeConfiguredEffort('opencode', ' HIGH '), 'high');
  assert.equal(normalizeConfiguredEffort('opencode', 'Vendor_Turbo'), 'Vendor_Turbo');
  assert.equal(normalizeConfiguredEffort('pi', ' MAX '), null);
});

test('effort without a model or approval is still alone at the end', () => {
  const claude = buildInvocation(agent('claude'), { prompt: 'hi', model: 'default', effort: 'max' });
  assert.deepEqual(claude.args, [...CLAUDE_HEAD, '--effort', 'max']);
  const codex = buildInvocation(agent('codex'), { prompt: 'hi', model: 'default', effort: 'max' });
  assert.deepEqual(codex.args, [...CODEX_HEAD, '-c', 'model_reasoning_effort="max"', '-']);
});

test('every other adapter ignores effort', () => {
  for (const id of ['opencode', 'pi', 'zcode', 'grok', 'dsh']) {
    const baseline = buildInvocation(id, { prompt: 'hi' });
    for (const effort of EFFORT_LEVELS) {
      const invocation = buildInvocation(id, { prompt: 'hi', effort });
      assert.deepEqual(invocation.args, baseline.args, `${id}/${effort}`);
      assert.equal(invocation.stdin, baseline.stdin, `${id}/${effort}`);
    }
  }
});

/* ------------------------------------------------------- feature gating */

/**
 * `supports()` is the single predicate every argv path goes through. These
 * rows pin it: what our verified headless argv can express, AND-ed with what
 * the ported capability matrix does not refuse.
 */
const SUPPORTS = {
  claude: { headless: true, effort: true, approval: true, plan: true, fullAccess: true, resume: true, images: false, mcp: false },
  codex: { headless: true, effort: true, approval: true, plan: true, fullAccess: true, resume: true, images: false, mcp: false },
  opencode: { headless: true, effort: false, approval: false, plan: false, fullAccess: false, resume: true, images: false, mcp: false },
  pi: { headless: true, effort: false, approval: false, plan: false, fullAccess: false, resume: true, images: false, mcp: false },
  zcode: { headless: true, effort: false, approval: false, plan: false, fullAccess: false, resume: true, images: false, mcp: false },
  grok: { headless: true, effort: false, approval: false, plan: false, fullAccess: false, resume: false, images: false, mcp: false },
  dsh: { headless: true, effort: false, approval: false, plan: false, fullAccess: false, resume: false, images: false, mcp: false },
};

test('supports() is true only where our argv can express the feature', () => {
  for (const [adapter, features] of Object.entries(SUPPORTS)) {
    for (const [feature, expected] of Object.entries(features)) {
      assert.equal(supports(adapter, feature), expected, `${adapter}/${feature}`);
      // A catalog entry and its adapter id answer identically.
      assert.equal(supports(BY_ID.get(adapter === 'dsh' ? 'deepseek' : adapter), feature), expected, `${adapter}/${feature} via catalog`);
    }
  }
  // No verified headless form means no feature at all.
  for (const feature of ['headless', 'effort', 'approval', 'plan', 'fullAccess', 'resume', 'images', 'mcp']) {
    assert.equal(supports('mystery', feature), false, feature);
    assert.equal(supports(undefined, feature), false, feature);
    assert.equal(supports(BY_ID.get('kimi'), feature), false, `kimi/${feature}`);
  }
});

test('the matrix layer can only close a feature, never open one', () => {
  // ZCode's row states two refusals the CLI itself makes (providers/attachments.rs:66,
  // providers.rs:3533), and our adapter could not emit either anyway.
  assert.equal(capabilitiesFor('zcode').images, false);
  assert.equal(capabilitiesFor('zcode').mcp, false);
  assert.equal(supports('zcode', 'images'), false);
  // Claude's CLI accepts images and MCP, but this headless form carries neither,
  // so the missing transport is never reported as a missing CLI feature.
  assert.equal(capabilitiesFor('claude').images, true);
  assert.equal(supports('claude', 'images'), false);
  // A run-time answer (null) leaves a verified form allowed.
  assert.equal(capabilitiesFor('opencode').resume, null);
  assert.equal(supports('opencode', 'resume'), true);
  // The installed version is accepted on an entry or in options.
  assert.equal(supports({ adapter: 'opencode', version: '2.2.5' }, 'resume'), true);
  assert.equal(supports('opencode', 'resume', { version: '1.19.6' }), true);
  assert.equal(capabilitiesFor('opencode', { version: '1.19.6' }).catalogEfforts, false);
});

test('an unsupported effort emits no flag and reports the refusal', () => {
  const baseline = buildInvocation('pi', { prompt: 'hi' });
  const invocation = buildInvocation('pi', { prompt: 'hi', effort: 'high' });
  assert.deepEqual(invocation.args, baseline.args, 'no flag is fabricated');
  assert.deepEqual(invocation.refusals.map((entry) => entry.feature), ['effort']);
  assert.match(invocation.refusals[0].reason, /reasoning-effort/);
  // The happy path reports nothing.
  assert.deepEqual(baseline.refusals, []);
  assert.deepEqual(
    buildInvocation(agent('claude'), { prompt: 'hi', effort: 'high' }).refusals,
    [],
    'claude applies the effort, so there is nothing to report',
  );
});

test('an unsupported permission mode emits no flag and reports the refusal', () => {
  for (const id of ['opencode', 'pi', 'zcode', 'grok', 'dsh']) {
    const baseline = buildInvocation(id, { prompt: 'hi' });
    for (const approval of ['plan', 'full']) {
      const invocation = buildInvocation(id, { prompt: 'hi', approval });
      assert.deepEqual(invocation.args, baseline.args, `${id}/${approval}`);
      assert.deepEqual(invocation.refusals.map((entry) => entry.feature), [approval], `${id}/${approval}`);
      assert.match(invocation.refusals[0].reason, /permission-mode/, `${id}/${approval}`);
    }
    // plan and full are supported on the two adapters that emit the flags.
  }
  for (const id of ['claude', 'codex']) {
    for (const approval of ['plan', 'full']) {
      const invocation = buildInvocation(agent(id), { prompt: 'hi', approval });
      assert.deepEqual(invocation.refusals, [], `${id}/${approval}`);
    }
  }
});

test('a resume id on an adapter without the argument is refused, not dropped', () => {
  const baseline = buildInvocation('dsh', { prompt: 'hi' });
  const invocation = buildInvocation('dsh', { prompt: 'hi', resumeSessionId: 'sess-1' });
  assert.deepEqual(invocation.args, baseline.args);
  assert.equal(invocation.args.includes('sess-1'), false);
  assert.deepEqual(invocation.refusals.map((entry) => entry.feature), ['resume']);
  // A supported adapter carries the id and reports nothing.
  const claude = buildInvocation(agent('claude'), { prompt: 'hi', resumeSessionId: 'sess-1' });
  assert.ok(claude.args.includes('sess-1'));
  assert.deepEqual(claude.refusals, []);
});

test('image input is refused with a documented reason, never a silent drop', () => {
  for (const id of ['claude', 'codex', 'opencode', 'pi', 'zcode', 'grok', 'dsh']) {
    const baseline = buildInvocation(id, { prompt: 'hi' });
    const invocation = buildInvocation(id, { prompt: 'hi', images: ['/tmp/shot.png', '/tmp/two.png'] });
    assert.deepEqual(invocation.args, baseline.args, `${id} keeps argv intact`);
    assert.equal(JSON.stringify(invocation.args).includes('shot.png'), false, id);
    assert.deepEqual(invocation.refusals.map((entry) => entry.feature), ['images'], id);
    assert.match(invocation.refusals[0].requested, /^2 screenshots$/, id);
    assert.match(invocation.refusals[0].reason, /image input/, id);
    assert.deepEqual(buildInvocation(id, { prompt: 'hi', images: [] }).refusals, [], `${id} empty list`);
  }
});

/* --------------------------------------------------------------- runner */

function makeRunner() {
  const recorder = makeSpawnRecorder();
  const runner = createRunner({ spawnImpl: recorder.spawnImpl, platform: 'linux', killGraceMs: 20 });
  return { runner, spawned: recorder.spawned };
}

async function runOnce({ approval, effort, entry = 'claude' }) {
  const { runner, spawned } = makeRunner();
  const promise = runner.run({ entry, prompt: 'hi', approval, effort });
  await tick(0);
  assert.equal(spawned.length, 1);
  spawned[0].child.emitStdout(`${fixtureResultLine('done')}\n`);
  spawned[0].child.finish(0);
  const result = await promise;
  return { result, call: spawned[0] };
}

test('runner.run forwards approval to the adapter', async () => {
  const withMode = await runOnce({ approval: 'review' });
  assert.equal(withMode.result.ok, true);
  assert.deepEqual(withMode.call.args, [...CLAUDE_HEAD, ...EXPECTED.claude.review]);
  assert.equal(withMode.call.child.prompt(), 'hi');

  const without = await runOnce({ approval: undefined });
  assert.deepEqual(without.call.args, [...CLAUDE_HEAD]);
  assert.equal(without.call.child.prompt(), 'hi');
});

test('runner.run forwards effort and leaves argv alone without one', async () => {
  const claude = await runOnce({ effort: 'high', approval: 'ask' });
  assert.equal(claude.result.ok, true);
  assert.deepEqual(claude.call.args, [...CLAUDE_HEAD, ...EXPECTED.claude.ask, '--effort', 'high']);

  const codex = await runOnce({ effort: 'low', entry: 'codex' });
  assert.deepEqual(codex.call.args, [...CODEX_HEAD, '-c', 'model_reasoning_effort="low"', '-']);

  const absent = await runOnce({ effort: undefined });
  assert.deepEqual(absent.call.args, [...CLAUDE_HEAD]);
  const junk = await runOnce({ effort: 'extreme' });
  assert.deepEqual(junk.call.args, [...CLAUDE_HEAD]);
});

/* ------------------------------------------------------------- architect */

test('architect.start forwards effort (unknown -> null)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-architect-effort-'));
  const store = createStore({ file: path.join(dir, 'state.json'), now: () => 1000 });
  const calls = [];
  const runner = {
    async run(input) {
      calls.push(input);
      return { ok: true, output: '', sessionId: null, durationMs: 1 };
    },
  };
  const architect = createArchitect({
    store,
    runner,
    detector: { get() { return { installed: true, path: 'C:\\bin\\claude.cmd' }; } },
    mcp: {
      ready: Promise.resolve({ url: 'http://127.0.0.1:1/mcp' }),
      file: path.join(dir, 'mcp.json'),
      tools: new Map(),
    },
    now: () => 2000,
  });

  const withEffort = await architect.start({ goal: 'plan it', effort: '  XHIGH ' });
  assert.equal(calls[0].effort, 'xhigh');
  assert.equal(withEffort.effort, 'xhigh');

  const unknown = await architect.start({ goal: 'plan it', effort: 'turbo' });
  assert.equal(calls[1].effort, null);
  assert.equal(unknown.effort, null);

  const absent = await architect.start({ goal: 'plan it' });
  assert.equal(calls[2].effort, null);
  assert.equal(absent.effort, null);
});
