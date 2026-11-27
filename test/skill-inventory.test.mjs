import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readDeepseekSkillMetadata } from '../src/deepseek-skills.js';
import { scanSkillInventory } from '../src/skill-inventory.js';

const skill = (name) => `---\nname: ${name}\ndescription: Only the name belongs in the inventory.\n---\nUnused body.\n`;
const junction = process.platform === 'win32' ? 'junction' : 'dir';

async function fixture(t) {
  const temp = await fs.realpath(os.tmpdir());
  const root = await fs.mkdtemp(path.join(temp, 'agent-hub-skill-inventory-'));
  const home = path.join(root, 'user');
  const project = path.join(root, 'project');
  const cwd = path.join(project, 'packages', 'app');
  t.after(async () => {
    const resolved = await fs.realpath(root);
    assert.match(path.relative(temp, resolved), /^agent-hub-skill-inventory-[^/\\]+$/);
    await fs.rm(resolved, { recursive: true, force: true });
  });
  await Promise.all([fs.mkdir(cwd, { recursive: true }), fs.mkdir(home), fs.mkdir(path.join(project, '.git'), { recursive: true })]);
  return {
    root, home, project, cwd,
    async write(file, contents = '') {
      const destination = path.join(root, file);
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.writeFile(destination, contents);
      return destination;
    },
    scan: (options) => scanSkillInventory(cwd, { baseEnv: {}, home, ...options }),
  };
}

test('skill inventory reports project, user and current connection sources without absolute paths', async t => {
  const { root, home, write, scan } = await fixture(t);
  await Promise.all([
    write('project/.agents/skills/shared/SKILL.md', skill('shared')),
    write('project/packages/app/.agents/skills/codex-current/SKILL.md'),
    write('project/packages/app/.pi/skills/review.md', skill('review')),
    write('project/.pi/skills/pi-outside-cwd/SKILL.md'),
    write('project/packages/app/.claude/skills/my-claude/SKILL.md'),
    write('project/.dsh/skills/bundle/SKILL.md', skill('dsh-project')),
    write('other-project/.agents/skills/other/SKILL.md', skill('other')),
    write('user/.codex/skills/codex-user/SKILL.md'),
    write('user/.agents/skills/user-dsh.md', skill('user-dsh')),
    write('named-claude/skills/my-claude/SKILL.md'),
    write('named-claude-env/skills/ignored-by-explicit-dir/SKILL.md'),
    write('named-dsh/skills/dsh-private.md', skill('dsh-private')),
  ]);
  const result = await scan({
    environmentFor: harness => harness === 'deepseek' ? { DSH_AGENTS_HOME: '~/.agents' } : {},
    connectionFor: harness => ({
      claude: { name: 'Claude local', configDir: path.join(root, 'named-claude'),
        env: { [process.platform === 'win32' ? 'claude_config_dir' : 'CLAUDE_CONFIG_DIR']: path.join(root, 'named-claude-env') } },
      deepseek: { name: 'DeepSeek local', env: { DSH_HOME: path.join(root, 'named-dsh') } },
    })[harness],
  });
  assert.deepEqual(result.harnesses.map(row => row.id), ['codex', 'claude', 'pi', 'deepseek', 'opencode', 'kimi', 'cline']);
  const byName = new Map(result.skills.map(row => [row.name, row.sources]));
  assert.deepEqual([...byName.keys()], [
    'codex-current', 'codex-user', 'dsh-private', 'dsh-project', 'my-claude', 'review', 'shared', 'user-dsh',
  ]);
  assert.deepEqual(byName.get('shared'), [
    { harness: 'codex', scope: 'project', location: '.agents/skills/shared/SKILL.md' },
    { harness: 'deepseek', scope: 'project', location: '.agents/skills/shared/SKILL.md' },
  ]);
  assert.deepEqual(byName.get('my-claude'), [
    { harness: 'claude', scope: 'project', location: 'packages/app/.claude/skills/my-claude/SKILL.md' },
    { harness: 'claude', scope: 'user', location: 'CLAUDE_CONFIG_DIR/skills/my-claude/SKILL.md', connection: 'Claude local' },
  ]);
  assert.deepEqual(byName.get('dsh-private'), [
    { harness: 'deepseek', scope: 'user', location: 'DSH_HOME/skills/dsh-private.md', connection: 'DeepSeek local' },
  ]);
  assert.equal(JSON.stringify(result).includes(home), false);
  assert.equal(JSON.stringify(result).includes('Unused body'), false);
  assert.equal(result.truncated, false);
});

test('skill inventory includes the OpenCode, Kimi and Cline roots from PandaCode', async t => {
  const { root, write, scan } = await fixture(t);
  await Promise.all([
    write('project/.opencode/skills/opencode-project/SKILL.md'),
    write('user/.config/opencode/skills/opencode-global/SKILL.md'),
    write('opencode-config/skills/opencode-configured/SKILL.md'),
    write('opencode-named/skills/opencode-named/SKILL.md'),
    write('project/.kimi/skills/kimi-project/SKILL.md'),
    write('user/.kimi-code/skills/kimi-code-user/SKILL.md'),
    write('user/.kimi/skills/kimi-user/SKILL.md'),
    write('project/.cline/skills/cline-project/SKILL.md'),
    write('project/.clinerules/skills/cline-rules/SKILL.md'),
    write('project/.claude/skills/cline-shared/SKILL.md'),
    write('user/.cline/skills/cline-user/SKILL.md'),
    write('other-project/.cline/skills/outside-project/SKILL.md'),
  ]);
  const result = await scan({
    environmentFor: harness => harness === 'opencode' ? { OPENCODE_CONFIG_DIR: path.join(root, 'opencode-config') } : {},
    connectionFor: harness => harness === 'opencode'
      ? { name: 'OpenCode local', configDir: path.join(root, 'opencode-named') } : null,
  });
  const byName = new Map(result.skills.map(row => [row.name, row.sources]));
  assert.deepEqual([...byName.keys()], [
    'cline-project', 'cline-rules', 'cline-shared', 'cline-user', 'kimi-code-user', 'kimi-project', 'kimi-user',
    'opencode-configured', 'opencode-global', 'opencode-named', 'opencode-project',
  ]);
  assert.deepEqual(byName.get('cline-shared'), [
    { harness: 'claude', scope: 'project', location: '.claude/skills/cline-shared/SKILL.md' },
    { harness: 'cline', scope: 'project', location: '.claude/skills/cline-shared/SKILL.md' },
  ]);
  assert.deepEqual(byName.get('cline-rules'), [
    { harness: 'cline', scope: 'project', location: '.clinerules/skills/cline-rules/SKILL.md' },
  ]);
  assert.deepEqual(byName.get('kimi-code-user'), [
    { harness: 'kimi', scope: 'user', location: '~/.kimi-code/skills/kimi-code-user/SKILL.md' },
  ]);
  assert.deepEqual(byName.get('opencode-named'), [
    { harness: 'opencode', scope: 'user', location: 'OPENCODE_CONFIG_DIR/skills/opencode-named/SKILL.md', connection: 'OpenCode local' },
  ]);
  assert.equal(JSON.stringify(result).includes(root), false);
});

test('skill inventory only reports in-scope directories and rejects substituted metadata files', async t => {
  const { root, project, write, scan } = await fixture(t);
  const outside = await write('outside/skills/leaked/SKILL.md', skill('leaked'));
  const inside = await write('project/.dsh/skills/allowed.md', skill('allowed'));
  await fs.mkdir(path.join(project, '.agents', 'skills'), { recursive: true });
  await fs.symlink(path.join(root, 'outside'), path.join(project, '.claude'), junction);
  await fs.symlink(path.dirname(outside), path.join(project, '.agents', 'skills', 'linked'), junction);
  if (process.platform !== 'win32') {
    await fs.symlink(outside, path.join(project, '.dsh', 'skills', 'linked.md'));
  }
  assert.deepEqual((await scan()).skills.map(row => row.name), ['allowed']);
  const expected = await fs.lstat(inside, { bigint: true });
  assert.equal((await readDeepseekSkillMetadata(inside, expected)).name, 'allowed');
  await fs.rename(inside, `${inside}.previous`);
  await fs.copyFile(outside, inside);
  assert.equal(await readDeepseekSkillMetadata(inside, expected), null);
});

test('skill inventory bounds each harness independently and honors abort', async t => {
  const { write, scan } = await fixture(t);
  await Promise.all(Array.from({ length: 301 }, (_, index) => write(`project/.agents/skills/skill-${index}/SKILL.md`)));
  await write('project/.claude/skills/available/SKILL.md');
  const result = await scan();
  assert.equal(result.skills.filter(row => row.sources.some(source => source.harness === 'codex')).length, 300);
  assert.equal(result.skills.some(row => row.name === 'available'), true);
  assert.equal(result.truncated, true);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(scan({ signal: controller.signal }), { name: 'AbortError' });
});
