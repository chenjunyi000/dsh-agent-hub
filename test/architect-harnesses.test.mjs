/**
 * The architect picker may only offer CLIs whose turn can attach the hub's
 * MCP server. A headless CLI without that attachment would plan and report but
 * never dispatch or review, which is the silent degradation this gate exists
 * to prevent.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createStore } from '../src/store.js';
import {
  MCP_CAPABLE_ARCHITECTS,
  architectHarnesses,
  createArchitect,
} from '../src/architect.js';

/** The catalog order: claude family first, then the protocol/ACP transports. */
const EXPECTED = Object.freeze([
  'claude', 'codex', 'kimi', 'minimax', 'opencode', 'glm', 'antigravity', 'grok',
  'mimo', 'pi', 'deepseek', 'commandcode', 'cline', 'kilo', 'omp',
  'github-copilot', 'muse', 'devin', 'hermes',
]);

const CLAUDE_ROW = Object.freeze({
  id: 'claude',
  name: 'Claude Code',
  command: 'claude',
  adapter: 'claude',
  aliases: ['anthropic'],
});

/** A verified headless row whose id has no turn-MCP transport. */
const PLANNER_ROW = Object.freeze({
  id: 'planner-only',
  name: 'Planner Only',
  command: 'planner-only',
  adapter: 'zcode',
  aliases: ['planner'],
});

function makeArchitect({ catalog, installed = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-architect-harnesses-'));
  const store = createStore({ file: path.join(dir, 'state.json'), now: () => 1000 });
  const calls = [];
  const runner = {
    async run(input) {
      calls.push(input);
      return { ok: true, output: 'plan', sessionId: 'native-1', durationMs: 1 };
    },
    cancel() { return true; },
    dispose() {},
  };
  const detection = {};
  for (const id of installed) {
    detection[id] = { installed: true, path: path.join(dir, `${id}.cmd`), version: '1.0.0' };
  }
  const detector = {
    reads: 0,
    get(id) { detector.reads += 1; return detection[id]; },
    async snapshot() { return detection; },
    dispose() {},
  };
  const mcp = {
    ready: Promise.resolve({ url: 'http://127.0.0.1:1/mcp' }),
    file: path.join(dir, 'mcp.json'),
    calls: [],
    tools: new Map([['agent_hub_worker_start', {
      name: 'agent_hub_worker_start',
      description: 'start a worker',
      parameters: { type: 'object', properties: {} },
      async execute() { return { ok: true }; },
    }]]),
  };
  const architect = createArchitect({
    store,
    runner,
    detector,
    mcp,
    ...(catalog ? { catalog } : {}),
  });
  return {
    architect,
    calls,
    detector,
    dir,
    dispose() {
      architect.dispose?.();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('the MCP-capable set and the architect list agree on the real transports', () => {
  assert.deepEqual(MCP_CAPABLE_ARCHITECTS, EXPECTED);
  assert.deepEqual(architectHarnesses(), EXPECTED);

  // The required minimum: the Claude family, the protocol drivers and ACP.
  for (const id of ['claude', 'codex', 'muse', 'pi', 'omp', 'opencode', 'kimi', 'cline', 'grok', 'deepseek', 'glm', 'mimo']) {
    assert.ok(MCP_CAPABLE_ARCHITECTS.includes(id), `${id} attaches the turn MCP server`);
    assert.ok(architectHarnesses().includes(id), `${id} is offered as an architect`);
  }

  // No headless CLI is offered just because it can run a turn.
  for (const id of ['zcode', 'harbor']) {
    assert.equal(MCP_CAPABLE_ARCHITECTS.includes(id), false, `${id} cannot attach the team tools`);
    assert.equal(architectHarnesses().includes(id), false, `${id} is not an architect choice`);
  }
  assert.equal(architectHarnesses().includes('planner-only'), false);
});

test('a verified headless row without a turn-MCP transport is filtered out of the list', () => {
  // Both rows pass the adapter/headless matrix; only Claude can carry the
  // hub's server, so only Claude may lead.
  assert.deepEqual(architectHarnesses([CLAUDE_ROW, PLANNER_ROW]), ['claude']);
});

test('start refuses an MCP-incapable harness before detection or spawn', async (t) => {
  const fixture = makeArchitect({ catalog: [PLANNER_ROW], installed: ['planner-only'] });
  t.after(() => fixture.dispose());

  await assert.rejects(
    fixture.architect.start({ goal: 'plan the work', agent: 'planner-only' }),
    (error) => {
      assert.equal(error.code, 'AGENT_HUB_INVALID');
      assert.match(error.message, /Planner Only cannot attach the agent-hub team tools/);
      assert.match(error.message, /choose Claude Code, Codex/);
      return true;
    },
  );
  assert.equal(fixture.calls.length, 0, 'the runner never received a turn');
  assert.equal(fixture.detector.reads, 0, 'the CLI was not even detected');
  assert.deepEqual(fixture.architect.activeScopes(), [], 'no team scope was published');
});

test('supported harnesses still start with the turn MCP server attached', async (t) => {
  const fixture = makeArchitect({
    installed: ['claude', 'codex', 'muse', 'pi', 'omp', 'opencode', 'kimi'],
  });
  t.after(() => fixture.dispose());

  const agents = ['claude', 'codex', 'muse', 'pi', 'omp', 'opencode', 'kimi', 'glm'];
  for (const agent of agents) {
    const answer = await fixture.architect.start({ goal: 'dispatch the work', agent });
    assert.equal(answer.ok, true, `${agent} starts`);
    assert.equal(answer.agent, agent);
    assert.equal(answer.mcpAttached, true, `${agent} attaches the turn server`);
    assert.ok(answer.mcpTools.includes('agent_hub_worker_start'), `${agent} sees the team tools`);
  }
  assert.deepEqual(fixture.calls.map((call) => call.entry.id), agents);
  assert.ok(fixture.calls.every((call) => call.mcpServer), 'every supported turn receives a server');

  // The real ZCode row keeps its source-documented refusal and never spawns.
  await assert.rejects(fixture.architect.start({ goal: 'x', agent: 'zcode' }), /ZCode is excluded/);
  assert.equal(fixture.calls.length, agents.length);
});
