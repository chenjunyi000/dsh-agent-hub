import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  CLAUDE_SUBAGENT_LIMITS,
  clampClaudeSubagentLimit,
  claudeSubagentRow,
  isSafeClaudeId,
  readClaudeSubagents,
} from '../src/claude-subagents.js';

const PARENT = '0f9d1c4e-6f7a-4b8e-9c2d-3a1b5e7f9d10';
const OTHER_PARENT = '7b39fb02-f87b-4f77-a8b9-37b340342dc9';
const SLUG = 'D--work-mercury';
const PRIVATE = 'PRIVATE MESSAGE TEXT THAT MUST NEVER SURFACE';

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-claude-subagents-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, '.claude');
  const projects = path.join(home, 'projects');
  fs.mkdirSync(projects, { recursive: true });
  return { root, home, projects };
}

function subagentsDirectory(projects, { slug = SLUG, parentSessionId = PARENT } = {}) {
  return path.join(projects, slug, parentSessionId, 'subagents');
}

function record(id, parentSessionId, timestamp, content) {
  return {
    parentUuid: null,
    isSidechain: true,
    agentId: id,
    message: { role: 'user', content: [{ type: 'text', text: content }] },
    type: 'user',
    uuid: `${id}-${timestamp}`,
    timestamp,
    sessionId: parentSessionId,
    version: '2.1.325',
    cwd: 'D:\\work',
    gitBranch: 'main',
  };
}

function addAgent(projects, {
  slug = SLUG,
  parentSessionId = PARENT,
  id,
  first,
  last,
  agentType = 'general-purpose',
  description,
  background = false,
  finished = false,
  model,
  pickedEffortModel,
  toolUseId = `tool-${id}`,
}) {
  const directory = subagentsDirectory(projects, { slug, parentSessionId });
  fs.mkdirSync(directory, { recursive: true });
  const meta = {
    agentType,
    isBuiltIn: true,
    toolUseId,
    spawnDepth: 1,
    requestShape: background ? 'background' : 'foreground',
    requestNonInteractive: background,
    finished,
  };
  if (description !== undefined) meta.description = description;
  if (model !== undefined) meta.model = model;
  if (pickedEffortModel !== undefined) meta.pickedEffortModel = pickedEffortModel;
  fs.writeFileSync(path.join(directory, `agent-${id}.meta.json`), JSON.stringify(meta));
  const lines = [
    JSON.stringify(record(id, parentSessionId, first, PRIVATE)),
    JSON.stringify(record(id, parentSessionId, last, PRIVATE)),
  ];
  fs.writeFileSync(path.join(directory, `agent-${id}.jsonl`), `${lines.join('\n')}\n`);
}

function mercuryFixture(t) {
  const { root, home, projects } = setup(t);
  addAgent(projects, {
    id: 'a1',
    first: '2026-09-20T10:00:00.000Z',
    last: '2026-09-20T10:05:00.000Z',
    description: 'Explore auth flow',
    background: true,
    finished: true,
    model: 'claude-opus-5',
    toolUseId: 'tool-a1',
  });
  addAgent(projects, {
    id: 'b2',
    first: '2026-09-20T10:10:00.000Z',
    last: '2026-09-20T10:20:00.000Z',
    description: 'Review patch',
    background: false,
    finished: false,
    model: 'claude-sonnet-5',
    toolUseId: 'tool-b2',
  });
  addAgent(projects, {
    id: 'c3',
    first: '2026-09-20T09:58:00.000Z',
    last: '2026-09-20T10:02:00.000Z',
    agentType: 'Explore',
    background: true,
    finished: true,
    pickedEffortModel: 'claude-haiku-5',
    toolUseId: 'tool-c3',
  });
  return { root, home, projects };
}

test('reads sidechain metadata and only the transcript timestamps, newest first', async (t) => {
  const { home, projects } = mercuryFixture(t);

  // A metadata file outside subagents/ must never be considered.
  fs.writeFileSync(path.join(projects, SLUG, PARENT, 'agent-evil.meta.json'), JSON.stringify({ agentType: 'evil' }));
  fs.writeFileSync(path.join(projects, SLUG, PARENT, 'agent-evil.jsonl'),
    JSON.stringify(record('evil', PARENT, '2026-09-20T23:59:00.000Z', PRIVATE)));

  const rows = await readClaudeSubagents({ claudeHome: home, projectSlug: SLUG, parentSessionId: PARENT });
  assert.deepEqual(rows, [
    {
      id: 'claude:b2',
      name: 'Review patch',
      kind: 'claude-sidechain',
      background: false,
      model: 'claude-sonnet-5',
      finished: false,
      startedAt: Date.parse('2026-09-20T10:10:00.000Z'),
      updatedAt: Date.parse('2026-09-20T10:20:00.000Z'),
      source: { toolUseId: 'tool-b2', requestShape: 'foreground', parentSessionId: PARENT },
    },
    {
      id: 'claude:a1',
      name: 'Explore auth flow',
      kind: 'claude-sidechain',
      background: true,
      model: 'claude-opus-5',
      finished: true,
      startedAt: Date.parse('2026-09-20T10:00:00.000Z'),
      updatedAt: Date.parse('2026-09-20T10:05:00.000Z'),
      source: { toolUseId: 'tool-a1', requestShape: 'background', parentSessionId: PARENT },
    },
    {
      id: 'claude:c3',
      name: 'Explore',
      kind: 'claude-sidechain',
      background: true,
      model: 'claude-haiku-5',
      finished: true,
      startedAt: Date.parse('2026-09-20T09:58:00.000Z'),
      updatedAt: Date.parse('2026-09-20T10:02:00.000Z'),
      source: { toolUseId: 'tool-c3', requestShape: 'background', parentSessionId: PARENT },
    },
  ]);
  assert.equal(JSON.stringify(rows).includes(PRIVATE), false);
  assert.deepEqual(Object.keys(rows[0]).sort(),
    ['background', 'finished', 'id', 'kind', 'model', 'name', 'source', 'startedAt', 'updatedAt']);
});

test('finds the project from the parent session, sorts and applies the limit', async (t) => {
  const { home, projects } = mercuryFixture(t);
  addAgent(projects, { slug: 'D--other', parentSessionId: OTHER_PARENT, id: 'z9', first: '2026-09-20T11:00:00.000Z', last: '2026-09-20T11:30:00.000Z' });

  const found = await readClaudeSubagents({ claudeHome: home, parentSessionId: PARENT });
  assert.deepEqual(found.map(row => row.id), ['claude:b2', 'claude:a1', 'claude:c3']);

  const limited = await readClaudeSubagents({ claudeHome: home, parentSessionId: PARENT, limit: 2 });
  assert.deepEqual(limited.map(row => row.id), ['claude:b2', 'claude:a1']);

  assert.deepEqual(await readClaudeSubagents({ claudeHome: home, parentSessionId: PARENT, limit: 0 }), []);
  assert.equal((await readClaudeSubagents({ claudeHome: home, parentSessionId: OTHER_PARENT })).length, 1);
});

test('accepts and discovers a long real-world project slug', async (t) => {
  const { home, projects } = setup(t);
  const longSlug = `D--${'project-'.repeat(12)}`;
  addAgent(projects, {
    slug: longSlug,
    id: 'long1',
    first: '2026-09-20T10:00:00.000Z',
    last: '2026-09-20T10:03:00.000Z',
  });

  assert.deepEqual(
    (await readClaudeSubagents({ claudeHome: home, projectSlug: longSlug, parentSessionId: PARENT })).map(row => row.id),
    ['claude:long1'],
  );
  assert.deepEqual(
    (await readClaudeSubagents({ claudeHome: home, parentSessionId: PARENT })).map(row => row.id),
    ['claude:long1'],
  );
});

test('rejects unsafe path segments and invalid input without throwing', async (t) => {
  const { root, home } = mercuryFixture(t);

  for (const parentSessionId of ['..', '.', '...', '../other', 'a/b', 'a\\b', '', 'x'.repeat(81), null, 42]) {
    assert.deepEqual(await readClaudeSubagents({ claudeHome: home, projectSlug: SLUG, parentSessionId }), [],
      `parentSessionId ${String(parentSessionId)} must be rejected`);
  }
  for (const projectSlug of ['..', '.', '../mercury', 'a/b', 'a\\b', 'x'.repeat(81), '\0bad']) {
    assert.deepEqual(await readClaudeSubagents({ claudeHome: home, projectSlug, parentSessionId: PARENT }), [],
      `projectSlug ${projectSlug} must be rejected`);
  }
  assert.deepEqual(await readClaudeSubagents({ claudeHome: 'relative/.claude', parentSessionId: PARENT }), []);
  assert.deepEqual(await readClaudeSubagents({ claudeHome: path.join(root, 'missing'), parentSessionId: PARENT }), []);
  assert.deepEqual(await readClaudeSubagents({ claudeHome: home, parentSessionId: PARENT.slice(0, 8) }), []);
  assert.deepEqual(await readClaudeSubagents({}), []);
  assert.deepEqual(await readClaudeSubagents(null), []);
});

test('skips corrupt metadata, bad names and orphan logs; tolerates a corrupt transcript', async (t) => {
  const { home, projects } = mercuryFixture(t);
  const directory = subagentsDirectory(projects);
  fs.writeFileSync(path.join(directory, 'agent-broken.meta.json'), '{not json');
  fs.writeFileSync(path.join(directory, 'agent-array.meta.json'), '[]');
  fs.writeFileSync(path.join(directory, `agent-${'x'.repeat(81)}.meta.json`), JSON.stringify({ agentType: 'too long' }));
  fs.writeFileSync(path.join(directory, 'not-an-agent.meta.json'), JSON.stringify({ agentType: 'wrong name' }));
  fs.writeFileSync(path.join(directory, 'agent-orphan.jsonl'), JSON.stringify(record('orphan', PARENT, '2026-09-20T12:00:00.000Z', PRIVATE)));

  addAgent(projects, { id: 'd4', first: '2026-09-20T10:30:00.000Z', last: '2026-09-20T10:40:00.000Z' });
  fs.writeFileSync(path.join(directory, 'agent-d4.jsonl'), '{broken transcript');

  const rows = await readClaudeSubagents({ claudeHome: home, projectSlug: SLUG, parentSessionId: PARENT });
  assert.deepEqual(rows.map(row => row.id), ['claude:b2', 'claude:a1', 'claude:c3', 'claude:d4']);
  const damaged = rows.find(row => row.id === 'claude:d4');
  assert.equal(damaged.startedAt, null);
  assert.equal(damaged.updatedAt, null);
  assert.equal(JSON.stringify(rows).includes(PRIVATE), false);
});

test('caps the requested limit at 50 rows', async (t) => {
  const { home, projects } = setup(t);
  const base = Date.parse('2026-09-20T10:00:00.000Z');
  for (let index = 0; index < 55; index += 1) {
    const id = `a${String(index).padStart(2, '0')}`;
    addAgent(projects, {
      id,
      first: new Date(base + index * 60_000).toISOString(),
      last: new Date(base + (index + 1) * 60_000).toISOString(),
    });
  }
  const rows = await readClaudeSubagents({ claudeHome: home, projectSlug: SLUG, parentSessionId: PARENT, limit: 500 });
  assert.equal(rows.length, CLAUDE_SUBAGENT_LIMITS.max);
  assert.equal(rows[0].id, 'claude:a54');
  assert.equal(rows.at(-1).id, 'claude:a05');
});

test('exposes small pure helpers with the documented limits and safety rules', () => {
  assert.deepEqual(CLAUDE_SUBAGENT_LIMITS, { default: 20, max: 50 });
  assert.equal(clampClaudeSubagentLimit(undefined), 20);
  assert.equal(clampClaudeSubagentLimit('3'), 20);
  assert.equal(clampClaudeSubagentLimit(2.9), 2);
  assert.equal(clampClaudeSubagentLimit(0), 0);
  assert.equal(clampClaudeSubagentLimit(-4), 0);
  assert.equal(clampClaudeSubagentLimit(500), 50);
  assert.equal(isSafeClaudeId('agent-a1'), true);
  assert.equal(isSafeClaudeId('..'), false);
  assert.equal(isSafeClaudeId('.'), false);
  assert.equal(isSafeClaudeId('a/b'), false);
  assert.equal(isSafeClaudeId('x'.repeat(81)), false);
  assert.equal(isSafeClaudeId(''), false);
  assert.equal(claudeSubagentRow({
    agentId: '..',
    parentSessionId: PARENT,
    meta: { agentType: 'general-purpose' },
  }), null);
  assert.equal(claudeSubagentRow({
    agentId: 'a1',
    parentSessionId: PARENT,
    meta: { agentType: 'general-purpose', requestShape: 'background', finished: true },
    startedAt: 1,
    updatedAt: 2,
  }).background, true);
});
