import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { syncSkillGitExclude } from '../src/skill-git-exclude.js';

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
}

async function project(t) {
  const temp = await fs.realpath(os.tmpdir());
  const directory = await fs.mkdtemp(path.join(temp, 'agent-hub-exclude-'));
  t.after(async () => {
    const resolved = await fs.realpath(directory);
    assert.match(path.relative(temp, resolved), /^agent-hub-exclude-[^/\\]+$/);
    await fs.rm(resolved, { recursive: true, force: true });
  });
  const checkout = path.join(directory, 'checkout');
  await fs.mkdir(checkout);
  git(checkout, 'init', '-q');
  const exclude = path.resolve(checkout, git(checkout, 'rev-parse', '--git-path', 'info/exclude'));
  const target = (name, boundary = checkout) => ({ scope: 'project', boundary, root: path.join(boundary, '.claude', 'skills', name) });
  return { checkout, directory, exclude, target };
}

test('skill excludes quote a literal directory and preserve manual rules and CRLF', async t => {
  const { checkout, exclude, target } = await project(t);
  const skill = target('release[notes] 项目');
  const unmarked = Buffer.from('# user preferences\r\n/build/\r\n# keep this last line');
  await fs.writeFile(exclude, unmarked);
  assert.equal(await syncSkillGitExclude(skill, 'add'), 'owned');
  const withRule = await fs.readFile(exclude, 'utf8');
  assert.match(withRule, /\r\n# dsh-agent-deck skill exclude [0-9a-f]{64}\r\n\/\.claude\/skills\/release\\\[notes\\\] 项目\/$/);
  assert.equal(git(checkout, '-c', 'core.quotePath=false', 'check-ignore', '--', '.claude/skills/release[notes] 项目/SKILL.md'), '.claude/skills/release[notes] 项目/SKILL.md');
  assert.throws(() => git(checkout, 'check-ignore', '--', '.claude/skills/releasen 项目/SKILL.md'), { status: 1 });
  assert.equal(await syncSkillGitExclude(skill, 'add'), 'owned');
  const removing = process.platform === 'win32' ? target('Release[Notes] 项目') : skill;
  assert.equal(await syncSkillGitExclude(removing, 'remove'), 'removed');
  assert.deepEqual(await fs.readFile(exclude), unmarked);
  const userRule = Buffer.from('# manually configured\r\n/.claude/skills/owned-by-user/\r\n');
  await fs.writeFile(exclude, userRule);
  assert.equal(await syncSkillGitExclude(target('owned-by-user'), 'add'), 'existing');
  assert.equal(await syncSkillGitExclude(target('owned-by-user'), 'remove'), 'unchanged');
  assert.deepEqual(await fs.readFile(exclude), userRule);
});

test('rule excludes apply only to a newly created project instruction file and clear after deletion', async t => {
  const { checkout, exclude } = await project(t);
  const file = path.join(checkout, 'CLAUDE.md');
  const target = { kind: 'rule', scope: 'project', boundary: checkout, root: file };
  const original = Buffer.from('# user preferences\r\n/build/\r\n');
  await fs.writeFile(exclude, original);
  assert.equal(await syncSkillGitExclude(target, 'add'), 'unchanged');
  await fs.writeFile(file, 'Managed rules');
  assert.equal(await syncSkillGitExclude(target, 'add'), 'owned');
  assert.equal(git(checkout, 'check-ignore', '--', 'CLAUDE.md'), 'CLAUDE.md');
  assert.equal(await syncSkillGitExclude(target, 'remove'), 'unchanged');
  await fs.unlink(file);
  assert.equal(await syncSkillGitExclude(target, 'remove'), 'removed');
  assert.deepEqual(await fs.readFile(exclude), original);
});

test('linked Git worktrees hold independent exclude claims and simultaneous updates are serialized', async t => {
  const { checkout, directory, exclude, target } = await project(t);
  git(checkout, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'Fixture');
  const linked = path.join(directory, 'linked');
  git(checkout, 'worktree', 'add', '-qb', 'linked', linked);
  const first = target('shared-brief');
  const second = target('shared-brief', linked);
  const separate = target('separate-brief', linked);
  assert.deepEqual(await Promise.all([first, second, separate].map(item => syncSkillGitExclude(item, 'add'))), ['owned', 'owned', 'owned']);
  const claims = async () => (await fs.readFile(exclude, 'utf8')).match(/^\/\.claude\/skills\/shared-brief\/$/gm) ?? [];
  assert.equal((await claims()).length, 2);
  assert.equal(await syncSkillGitExclude(first, 'remove'), 'removed');
  assert.equal((await claims()).length, 1);
  assert.equal(git(linked, 'check-ignore', '--', '.claude/skills/shared-brief/SKILL.md'), '.claude/skills/shared-brief/SKILL.md');
  assert.equal(await syncSkillGitExclude(first, 'remove'), 'unchanged');
  assert.equal(await syncSkillGitExclude(second, 'remove'), 'removed');
  assert.equal((await claims()).length, 0);
  assert.match(await fs.readFile(exclude, 'utf8'), /\/\.claude\/skills\/separate-brief\//);
});

test('skill excludes skip user directories, non-Git workspaces and linked metadata destinations', async t => {
  const { directory, exclude, target } = await project(t);
  const original = Buffer.from('# hand-written exclude\n');
  await fs.writeFile(exclude, original);
  assert.equal(await syncSkillGitExclude({ ...target('user'), scope: 'user' }, 'add'), 'unchanged');
  assert.equal(await syncSkillGitExclude(target('non-git', directory), 'add'), 'unchanged');
  const outside = path.join(directory, 'outside');
  await fs.mkdir(outside);
  const redirected = path.join(outside, 'exclude');
  await fs.writeFile(redirected, original);
  const info = path.dirname(exclude);
  await fs.rename(info, path.join(path.dirname(info), 'info-original'));
  await fs.symlink(outside, info, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(await syncSkillGitExclude(target('unsafe'), 'add'), 'unavailable');
  assert.deepEqual(await fs.readFile(redirected), original);
});
