import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { listClaudeConversations, readClaudeConversation } from '../src/conversation-import-claude.js';

const ID = '0f9d1c4e-6f7a-4b8e-9c2d-3a1b5e7f9d10';
const SECOND = '7b39fb02-f87b-4f77-a8b9-37b340342dc9';
const THIRD = '02e4f6bb-33ea-4ce7-ac6d-a40bdfafd535';
const stamp = '2026-09-20T10:00:01.250Z';

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-claude-import-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, '.claude');
  const projects = path.join(profile, 'projects');
  const cwd = path.join(root, 'Project Mercury');
  fs.mkdirSync(cwd);
  fs.mkdirSync(projects, { recursive: true });
  return { root, profile, projects, cwd, env: { CLAUDE_CONFIG_DIR: profile } };
}

function writeLog(projects, relative, records) {
  const file = path.join(projects, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\n'));
  return file;
}

function message(sessionId, cwd, content, options = {}) {
  const { role = 'user', timestamp = stamp, model, ...fields } = options;
  return { type: role, sessionId, cwd, timestamp, message: { role, content, ...(model ? { model } : {}) }, ...fields };
}

test('Claude import keeps readable main-thread text and tool names from the selected profile', async (t) => {
  const { root, projects, cwd, env } = setup(t);
  writeLog(projects, `mercury/${ID}.jsonl`, [
    null,
    { type: 'permission-mode', sessionId: ID, permissionMode: 'default' },
    '{bad json',
    message(ID, cwd, 'hidden meta', { isMeta: true }),
    message(ID, cwd, '  Fix the login redirect loop\nwhen sessions expire '),
    message(ID, cwd, [
      { type: 'thinking', thinking: 'private reasoning' },
      { type: 'text', text: 'I will inspect the middleware.' },
      { type: 'text', text: '  Visible indented detail' },
      { type: 'text', text: 'hidden text block', hidden: true },
      { type: 'text', text: '<system-reminder>environment secret</system-reminder>' },
      { type: 'tool_use', name: 'Read\n', input: { file_path: '/secret/path' } },
    ], { role: 'assistant', timestamp: '2026-09-20T12:00:05.500+02:00', model: 'claude-opus-5-5' }),
    message(ID, cwd, [{ type: 'tool_result', content: 'private file contents' }]),
    message(ID, cwd, '<command-name>/clear</command-name>'),
    message(ID, cwd, '<environment_context>do not include</environment_context>'),
    message(ID, cwd, 'sidechain chatter', { role: 'assistant', isSidechain: true }),
    message(ID, cwd, 'summary content', { isCompactSummary: true }),
    { type: 'system', sessionId: ID, message: { content: 'private system prompt' } },
    message(ID, cwd, 'Fixed.', { role: 'assistant', timestamp: '2026-09-20T10:01:00Z', model: 'claude-sonnet-5' }),
    { type: 'custom-title', sessionId: ID, customTitle: ' Fix login redirect\u0007 loop ' },
  ]);
  writeLog(projects, `mercury/${ID}/subagents/agent-1.jsonl`, [message(SECOND, cwd, 'not a primary conversation')]);
  writeLog(path.join(root, 'other', 'projects'), `${THIRD}.jsonl`, [message(THIRD, cwd, 'outside the selected profile')]);
  const last = Date.parse('2026-09-20T10:01:00Z');
  const summary = { id: ID, title: 'Fix login redirect loop', cwd, updatedAt: last, model: 'claude-sonnet-5' };
  assert.deepEqual(await listClaudeConversations({ env, search: 'LOGIN' }), { items: [{ ...summary, messages: 3 }], cursor: null });
  assert.equal((await listClaudeConversations({ env, search: 'mercury' })).items.length, 1);
  assert.equal((await listClaudeConversations({ env, search: 'private' })).items.length, 0);
  assert.deepEqual(await readClaudeConversation({ env, id: ID.toUpperCase() }), {
    ...summary, createdAt: Date.parse(stamp), reasoningEffort: null,
    messages: [
      { role: 'user', text: 'Fix the login redirect loop\nwhen sessions expire', time: Date.parse(stamp) },
      { role: 'assistant', text: 'I will inspect the middleware.\n  Visible indented detail', time: Date.parse('2026-09-20T10:00:05.500Z') },
      { role: 'tool', text: 'Tool: Read', time: Date.parse('2026-09-20T10:00:05.500Z') },
      { role: 'assistant', text: 'Fixed.', time: last },
    ],
  });
  assert.equal(await readClaudeConversation({ env, id: THIRD }), null);
  assert.deepEqual((await listClaudeConversations({ env: { HOME: root } })).items.map(item => item.id), [ID]);
});

test('Claude import uses the newest duplicate and ignores nested, linked and non-file paths', async (t) => {
  const { root, projects, cwd, env } = setup(t);
  const older = writeLog(projects, `one/${ID}.jsonl`, [message(ID, cwd, 'Old prompt')]);
  const newer = writeLog(projects, `two/${ID}.jsonl`, [message(ID, cwd, 'New prompt\nsecond line')]);
  fs.utimesSync(older, 200, 200);
  fs.utimesSync(newer, 300, 300);
  const outside = path.join(root, 'outside');
  writeLog(outside, `${SECOND}.jsonl`, [message(SECOND, cwd, 'Outside profile')]);
  fs.symlinkSync(outside, path.join(projects, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  fs.mkdirSync(path.join(projects, 'two', `${THIRD}.jsonl`));
  writeLog(projects, 'two/nested/stray.jsonl', [message(THIRD, cwd, 'Nested log')]);

  const listed = await listClaudeConversations({ env });
  assert.deepEqual(listed.items.map(({ id, title }) => ({ id, title })), [{ id: ID, title: 'New prompt' }]);
  assert.equal((await readClaudeConversation({ env, id: ID })).messages[0].text, 'New prompt\nsecond line');
  assert.equal(await readClaudeConversation({ env, id: SECOND }), null);
  assert.equal(await readClaudeConversation({ env, id: '../' + ID }), null);
  assert.deepEqual((await listClaudeConversations()).items, []);
});

test('Claude import skips oversized lines and bounds history and message bytes', async (t) => {
  const { cwd, env, projects } = setup(t);
  const rows = Array.from({ length: 1002 }, (_, index) => message(ID, cwd, `Prompt ${index}`));
  const original = 'a' + '😀'.repeat(17_000);
  rows.push(message(ID, cwd, 'invalid timestamp', { timestamp: 'later' }));
  rows.push(message(ID, cwd, 'x'.repeat(8 * 1024 * 1024)));
  rows.push(message(ID, cwd, original));
  writeLog(projects, `mercury/${ID}.jsonl`, rows);

  const listed = await listClaudeConversations({ env });
  const read = await readClaudeConversation({ env, id: ID });
  assert.equal(listed.items[0].messages, 1004);
  assert.equal(read.messages.length, 1000);
  assert.equal(read.messages[0].text, 'Prompt 4');
  assert.equal(read.messages.at(-2).time, Date.parse(stamp));
  const [prefix, marker] = read.messages.at(-1).text.split('\n');
  assert.equal(prefix, 'a' + '😀'.repeat(16_383));
  assert.equal(marker, '[Truncated during import]');
});

test('Claude picker limits the scan to 400 recent files and an older known session is still readable', async (t) => {
  const { cwd, env, projects } = setup(t);
  const older = writeLog(projects, `mercury/${ID}.jsonl`, [message(ID, cwd, 'An older chat')]);
  fs.utimesSync(older, 100, 100);
  for (let index = 0; index < 400; index += 1) {
    const id = `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
    writeLog(projects, `mercury/${id}.jsonl`, [message(id, cwd, `Recent chat ${index}`)]);
  }
  const listed = await listClaudeConversations({ env });
  assert.equal(listed.items.length, 400);
  assert.ok(listed.items.every(item => item.id !== ID));
  assert.equal((await readClaudeConversation({ env, id: ID })).title, 'An older chat');
});
