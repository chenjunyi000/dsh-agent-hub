/**
 * Claude Code's own background subagents are not DSH child sessions: they only
 * exist on disk under that CLI's config home. The team panel still has to show
 * them for the session that spawned them, and only for that one.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createTeamSessions } from '../src/team-sessions.js';

const ROOT = 'session-claude-root';
const CLI_SESSION = '78417384-97aa-4f00-b7ea-d50e93a1a26f';

function claudeHome() {
  const home = mkdtempSync(path.join(tmpdir(), 'agent-hub-claude-home-'));
  const dir = path.join(home, 'projects', '-D-project-', CLI_SESSION, 'subagents');
  mkdirSync(dir, { recursive: true });
  const agent = (id, meta, times) => {
    writeFileSync(path.join(dir, `agent-${id}.meta.json`), JSON.stringify(meta));
    writeFileSync(path.join(dir, `agent-${id}.jsonl`), times
      .map((stamp, index) => JSON.stringify({ type: index === 0 ? 'user' : 'assistant', isSidechain: true, agentId: id, timestamp: stamp }))
      .join('\n'));
  };
  agent('a79ee789ad5189f46', {
    agentType: 'claude', isBuiltIn: true, toolUseId: 'call_1', spawnDepth: 1,
    requestShape: 'background', requestNonInteractive: true, model: 'haiku',
    pickedEffortModel: 'claude-opus-5', finished: true,
  }, ['2026-12-02T08:35:32.448Z', '2026-12-02T08:35:35.548Z']);
  agent('b18ff890be6290a57', {
    agentType: 'Explore', isBuiltIn: true, toolUseId: 'call_2', spawnDepth: 1,
    requestShape: 'inline', model: 'sonnet', finished: false,
  }, ['2026-12-02T08:36:00.000Z']);
  return home;
}

function fixture(engine, { subagents = true } = {}) {
  const events = [];
  const root = {
    id: ROOT,
    header: { id: ROOT, cwd: process.cwd(), delegationDepth: 0 },
    snapshotEvents: () => events,
    append: (type, data) => events.push({ type, data }),
  };
  const sessions = new Map([[ROOT, root]]);
  const agents = {
    async create() { throw new Error('no worker rows expected'); },
    async resume() { throw new Error('no worker rows expected'); },
  };
  const services = { sessions, agents, ...(subagents ? { subagents: true } : {}) };
  const ctx = { get: key => services[key] };
  return { sync: createTeamSessions({ ctx, engine, onError: () => {} }), root };
}

test('a Claude turn shows its own background subagents as read-only rows', async () => {
  const home = claudeHome();
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = home;
  try {
    const engine = {
      bindingOf: id => (id === ROOT ? { adapter: 'claude', cliSessionId: CLI_SESSION } : null),
    };
    const { sync } = fixture(engine);
    const result = await sync(ROOT, [], []);
    const rows = result.sessionWorkers;
    assert.deepEqual(rows.map(row => row.id), ['claude:b18ff890be6290a57', 'claude:a79ee789ad5189f46']);
    const background = rows.find(row => row.id === 'claude:a79ee789ad5189f46');
    assert.equal(background.source, 'claude');
    assert.equal(background.status, 'completed');
    assert.match(background.summary, /haiku/);
    assert.equal(rows.find(row => row.id === 'claude:b18ff890be6290a57').status, 'running');
    // The rows carry no transcript and no DSH address: nothing to publish.
    assert.equal(background.address, undefined);
    assert.equal(background.messages, undefined);
    assert.equal(Object.hasOwn(result.addresses, 'claude:a79ee789ad5189f46'), false);
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
    rmSync(home, { recursive: true, force: true });
  }
});

test('only the Claude-family binding reads that directory', async () => {
  const home = claudeHome();
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = home;
  try {
    for (const adapter of ['codex', 'pi', 'opencode']) {
      const engine = { bindingOf: () => ({ adapter, cliSessionId: CLI_SESSION }) };
      const { sync } = fixture(engine);
      const result = await sync(ROOT, [], []);
      assert.deepEqual(result.sessionWorkers, [], `${adapter} must not read the Claude home`);
    }
    // No binding at all (a session that never ran a CLI) reads nothing either.
    const { sync } = fixture({});
    assert.deepEqual((await sync(ROOT, [], [])).sessionWorkers, []);
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
    rmSync(home, { recursive: true, force: true });
  }
});

test('a missing Claude home or host service never breaks the projection', async () => {
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = path.join(tmpdir(), 'agent-hub-claude-missing-9f3a');
  try {
    const engine = { bindingOf: () => ({ adapter: 'claude', cliSessionId: CLI_SESSION }) };
    const { sync } = fixture(engine, { subagents: false });
    const result = await sync(ROOT, [], []);
    assert.deepEqual(result.sessionWorkers, []);
    assert.equal(result.hostSource, 'unavailable');
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
  }
});
