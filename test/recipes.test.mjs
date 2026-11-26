import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { recipeCommand } from '../src/recipes.js';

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
});
