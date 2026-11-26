import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { deepseekCommands, deepseekSkillCompletions } from '../src/deepseek-skills.js';
import { recipeCommand, recipeEditor } from '../src/recipes.js';

test('recipe catalog prefers valid project entries and previews steps without running them', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hub-recipes-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const state = path.join(root, 'state');
  const global = path.join(state, 'recipes');
  const project = path.join(root, '.pandacode', 'recipes');
  await Promise.all([fs.mkdir(global, { recursive: true }), fs.mkdir(project, { recursive: true })]);
  const write = (dir, name, steps, extra) => fs.writeFile(path.join(dir, name + '.json'), JSON.stringify({ name, steps, ...extra }));
  const prompt = [{ kind: 'prompt', text: 'global instructions' }];
  await Promise.all([
    write(global, 'check', prompt), write(global, 'alone', prompt),
    write(project, 'check', [{ kind: 'slash', command: '/review', requires: ['mcp'] }, { kind: 'approval' }]),
    write(project, 'bad', [{ kind: 'check', text: '' }]), write(project, 'alone', prompt, { name: 'other' }),
    write(project, 'large', prompt, { description: 'a'.repeat(65536) }),
  ]);
  const command = recipeCommand(state);
  const invoke = (rawInput) => command.handler({ agent: { session: { header: { cwd: root } } }, rawInput });
  assert.equal((await invoke('')).text, 'check（项目，2 步）\nalone（全局，1 步）');
  assert.equal((await invoke('check')).text, 'check\n1. [slash] /review\n2. [approval] 等待确认');
  assert.equal((await invoke('../check')).kind, 'error');
  assert.match((await command.handler({})).text, /check（全局/);
  await write(project, 'plan', [
    { kind: 'slash', command: '/review notes', requires: ['mcp'] },
    { kind: 'slash', command: '/missing', text: 'Review manually' },
    { kind: 'approval', text: 'Confirm the review' },
    { kind: 'check', text: 'Run tests', requires: ['steer'] },
    { kind: 'prompt', text: 'Run final check', requires: ['slash:unknown'] },
  ]);
  const agent = { session: { header: { cwd: root } }, options: { provider: 'agent-hub:kimi' } };
  const precheck = { agent, rawInput: 'check plan' };
  assert.match((await command.handler(precheck)).text, /kimi · 待核对命令/);
  assert.match((await command.handler(precheck)).text, /4\. \[排队\]/);
  const zcode = await command.handler({ ...precheck, agent: { ...agent, options: { provider: 'agent-hub:zcode' } } });
  assert.match(zcode.text, /zcode · 流程受阻/);
  assert.match(zcode.text, /1\. \[阻断\] ZCode 未提供/);
  const ctx = { get: () => ({ stateOf: () => ({ pending: { provider: 'agent-hub:codex' } }) }) };
  const report = await recipeCommand(state, ctx).handler(precheck);
  assert.match(report.text, /codex · 流程受阻/);
  assert.match(report.text, /1\. \[支持\] \/review notes/);
  assert.match(report.text, /2\. \[替代\].*Review manually/);
  assert.match(report.text, /3\. \[人工确认\] Confirm the review/);
  assert.match(report.text, /4\. \[支持\] Run tests/);
  assert.match(report.text, /5\. \[阻断\].*\/unknown/);
});
test('recipe execution preflights every step and resumes a partially submitted command without duplicating steps', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hub-recipe-run-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const directory = path.join(root, 'recipes');
  await fs.mkdir(directory);
  const steps = [{ kind: 'prompt', text: 'start' }, { kind: 'slash', command: '/missing', text: 'fallback' },
    { kind: 'approval', text: 'Confirm changes' }, { kind: 'check', text: 'Run tests' }];
  const write = (steps) => fs.writeFile(path.join(directory, 'test.json'), JSON.stringify({ name: 'test', steps }));
  const messages = [];
  let fail = true;
  const agent = {
    session: { snapshotEvents: () => [{ type: 'agent/inbox/spliced', data: { inserted: messages } }] },
    options: { provider: 'agent-hub:codex' },
    followup(message) {
      if (messages.length === 1 && fail) throw new Error('inbox unavailable');
      messages.push(message);
    },
  };
  const run = () => recipeCommand(root).handler({ agent, rawInput: 'run test', commandId: 'same-command' });
  await write([...steps, { kind: 'slash', command: '/missing' }]);
  assert.equal((await run()).kind, 'error');
  assert.equal(messages.length, 0);
  await write(steps);
  assert.match((await run()).text, /第 2 步提交中断/);
  fail = false;
  assert.equal((await run()).kind, 'success');
  assert.equal((await run()).kind, 'success');
  assert.deepEqual(messages.map(m => m.content[0].text), [
    'start', 'fallback', 'Stop here and ask me to confirm before doing anything else. Do not continue until I reply.\nConfirm changes',
    'Run this check and report the result, including any failures:\nRun tests',
  ]);
  assert.equal(new Set(messages.map(m => m.id)).size, 4);
});

test('recipe editor validates before replacing a file and exposes the global fallback after project deletion', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hub-recipe-edit-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const state = path.join(root, 'state');
  const session = { header: { cwd: root } };
  const editor = recipeEditor(state, { get: () => ({ get: () => ({ session }) }) });
  const recipe = { name: 'review', steps: [{ kind: 'prompt', text: 'global' }] };
  await editor.change('s', '全局', 'review', recipe, false);
  await editor.change('s', '项目', 'review', { ...recipe, steps: [{ kind: 'check', text: 'project' }] }, false);
  await assert.rejects(editor.change('s', '项目', '../review', null, true));
  await assert.rejects(editor.change('s', '项目', 'review', { ...recipe, steps: [] }, false));
  const rows = await editor.list('s');
  assert.deepEqual(rows.map(r => [r.scope, r.steps[0].text]), [['项目', 'project']]);
  const restored = await editor.change('s', '项目', 'review', null, true);
  assert.deepEqual(restored.map(r => [r.scope, r.steps[0].text]), [['全局', 'global']]);
  assert.deepEqual(await editor.change('s', '全局', 'review', null, true), []);
});

test('desktop recipe runs use the reviewed plan and keep one queue identity across retries', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hub-recipe-panel-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const queued = [];
  const agent = { session: { header: { cwd: root }, snapshotEvents: () => [{ type: 'agent/inbox/spliced', data: { inserted: queued } }] },
    options: { provider: 'agent-hub:codex' }, followup: (message) => queued.push(message) };
  const editor = recipeEditor(root, { get: (service) => service === 'agents' ? { get: () => agent } : undefined });
  const save = (text) => editor.change('s', '项目', 'example', { name: 'example', steps: [{ kind: 'prompt', text }] }, false);
  const check = { sessionId: 's', name: 'example', action: 'check' };
  await save('before');
  const first = await editor.act(check);
  assert.equal(first.runnable, true);
  const run = { ...check, action: 'run', revision: first.revision, requestId: '130805db-c812-4fe1-928c-b02a27d24456' };
  await save('after');
  assert.equal((await editor.act(run)).kind, 'error');
  assert.equal(queued.length, 0);
  run.revision = (await editor.act(check)).revision;
  await Promise.all([editor.act(run), editor.act(run)]);
  assert.deepEqual(queued.map(m => m.content[0].text), ['after']);
});

test('desktop recipe requires a fresh review when a Codex skill keeps its command but changes native path', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hub-recipe-codex-skill-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const messages = [];
  const agent = {
    id: 'session-1',
    session: {
      header: { cwd: root },
      snapshotEvents: () => [{ type: 'agent/inbox/spliced', data: { inserted: messages } }],
    },
    options: { provider: 'agent-hub:codex' },
    followup: (message) => messages.push(message),
  };
  let skillPath = '/a/SKILL.md';
  const engine = { async recipeSlashCommands(sessionId, provider) {
    assert.equal(sessionId, agent.id);
    assert.equal(provider, 'codex');
    return [{ command: '/demo', name: 'demo', path: skillPath }];
  } };
  const ctx = { get: (service) => service === 'agents' ? { get: () => agent } : undefined };
  const editor = recipeEditor(root, ctx, engine);
  const recipe = { name: 'demo-recipe', steps: [{ kind: 'slash', command: '/demo arg' }] };
  await editor.change(agent.id, '项目', recipe.name, recipe, false);
  const check = { action: 'check', sessionId: agent.id, name: recipe.name };
  const reviewed = await editor.act(check);
  assert.equal(reviewed.runnable, true);
  const run = { ...check, action: 'run', requestId: '3f2f7161-a884-4429-a3d4-1a1a19573276', revision: reviewed.revision };
  skillPath = '/b/SKILL.md';
  assert.equal((await editor.act(run)).kind, 'error');
  assert.equal(messages.length, 0);
  const refreshed = await editor.act(check);
  assert.equal(refreshed.runnable, true);
  assert.notEqual(refreshed.revision, reviewed.revision);
  run.revision = refreshed.revision;
  assert.equal((await editor.act(run)).kind, 'success');
  assert.equal((await editor.act(run)).kind, 'success');
  assert.deepEqual(messages.map(m => m.content[0].text), ['/demo arg']);
});

test('DeepSeek discovers only invocable skill metadata in the nearest repository and configured user roots', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hub-dsh-skills-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'repo', 'subdir');
  await fs.mkdir(cwd, { recursive: true });
  await fs.writeFile(path.join(root, 'repo', '.git'), 'gitdir: worktree');
  const env = { DSH_HOME: path.join(root, 'custom'), DSH_AGENTS_HOME: path.join(root, 'agents') };
  const write = async (dir, file, fields) => {
    const target = path.join(dir, 'skills', file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, ['---', fields, '---', 'body'].join('\r\n'));
  };
  const project = path.join(root, 'repo', '.dsh');
  await Promise.all([
    write(project, 'renamed/SKILL.md', 'name: brief\ndescription: >-\n  Project brief'),
    write(path.join(root, 'repo', '.agents'), 'other.MD', 'name: Other.v2\ndescription: Other'),
    write(env.DSH_HOME, 'duplicate.md', 'name: brief\ndescription: Global brief'),
    write(env.DSH_AGENTS_HOME, 'yes.md', 'name: visible\ndescription: User brief\nuser-invocable: YES'),
    write(project, 'no.md', 'name: hidden\ndescription: Hidden\nuser-invocable: OFF'),
    write(env.DSH_HOME, 'public.md', 'name: hidden\ndescription: Lower priority'),
    write(project, 'invalid.md', 'name: repeated\nname: invalid\ndescription: Duplicate'),
    write(project, 'oversize.md', 'name: large\ndescription: ' + 'x'.repeat(8200)),
    write(path.join(cwd, '.agents'), 'nested.md', 'name: wrong-root\ndescription: ignored'),
  ]);
  assert.deepEqual(await deepseekCommands(cwd, env), ['/Other.v2', '/brief', '/visible']);
  assert.deepEqual(await deepseekSkillCompletions(cwd, { ...env, DSH_AGENTS_HOME: path.relative(cwd, env.DSH_AGENTS_HOME) }), [
    { name: 'brief', description: 'Project brief', skill: true },
    { name: 'visible', description: 'User brief', skill: true },
  ]);
});
