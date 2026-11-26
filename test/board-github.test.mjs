import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { createBoardGithub } from '../src/board-github.js';

const cwd = path.resolve('fixture-project');
const executable = path.resolve('fixture-bin', process.platform === 'win32' ? 'gh.exe' : 'gh');
const repo = { nameWithOwner: 'Tools/Workspace', defaultBranchRef: { name: 'main' }, url: 'https://github.com/Tools/Workspace' };

function fixture(answer, options = {}) {
  const calls = [];
  const github = createBoardGithub({ findProgram: () => executable, env: {}, ...options, runCommand: async (program, args, commandOptions) => {
    calls.push({ program, args, ...commandOptions });
    const value = await answer(args);
    if (value?.code !== undefined) return value;
    return { code: 0, stdout: typeof value === 'string' ? value : JSON.stringify(value) };
  } });
  return { github, calls };
}

function issue(number, extra = {}) {
  return { number, title: `Issue ${number}`, state: 'OPEN', url: `${repo.url}/issues/${number}`,
    labels: [{ name: 'Bug' }], assignees: [{ login: 'maintainer' }], updatedAt: '2026-11-27T00:00:00Z', ...extra };
}

test('GitHub status probes only the existing CLI with a noninteractive environment', async () => {
  const { github, calls } = fixture(args => {
    if (args[0] === '--version') return 'gh version 2.77.0 (2026-11-27)';
    if (args[0] === 'auth') return '';
    assert.deepEqual(args, ['repo', 'view', '--json', 'nameWithOwner,defaultBranchRef,url']);
    return repo;
  }, { env: { GH_REPO: 'other/private', gh_host: 'other.invalid', GIT_DIR: '/other', GH_FORCE_TTY: '1', GH_TOKEN: 'synthetic-fixture-token' } });
  const status = await github.status(cwd);
  assert.deepEqual(status, {
    installed: true, version: '2.77.0', authenticated: true,
    repo: { nameWithOwner: 'Tools/Workspace', defaultBranch: 'main', url: repo.url }, error: null,
  });
  assert.deepEqual(calls.map(({ args }) => args.slice(0, 2)), [['--version'], ['auth', 'status'], ['repo', 'view']]);
  for (const call of calls) {
    assert.equal(call.program, executable);
    assert.equal(call.cwd, cwd);
    assert.equal(call.env.GH_PROMPT_DISABLED, '1');
    assert.equal(call.env.GH_NO_UPDATE_NOTIFIER, '1');
    assert.equal(call.env.GH_FORCE_TTY, undefined);
    assert.equal(call.env.GH_REPO, undefined);
    assert.equal(call.env.gh_host, undefined);
    assert.equal(call.env.GIT_DIR, undefined);
    assert.equal(call.env.GH_TOKEN, 'synthetic-fixture-token');
  }
  assert.doesNotMatch(JSON.stringify(status), /synthetic-fixture-token/);
});

test('GitHub issue listing binds the checkout repository and treats filters as literal flag values', async () => {
  const { github, calls } = fixture(args => args[0] === 'repo' ? repo : [
    issue(3), issue(3), issue(4, { state: 'CLOSED' }), issue(5, { url: `${repo.url}/pull/5` }),
    issue(6, { url: 'https://example.invalid/Tools/Workspace/issues/6' }),
    issue(7, { url: `${repo.url}/issues/7?token=synthetic-fixture` }),
  ]);
  const rows = await github.list(cwd, { repoUrl: repo.url, mine: true, label: ' --help ', query: ' issue with spaces ' });
  assert.deepEqual(rows, [{ number: 3, title: 'Issue 3', state: 'open', url: `${repo.url}/issues/3`, body: '',
    labels: ['Bug'], assignees: ['maintainer'], updatedAt: '2026-11-27T00:00:00Z' }]);
  const [repoCall, listCall] = calls;
  assert.equal(repoCall.args[0], 'repo');
  assert.deepEqual(listCall.args.slice(0, 7), ['issue', 'list', '--repo=github.com/Tools/Workspace', '--state', 'open', '--limit', '50']);
  assert.deepEqual(listCall.args.slice(-3), ['--assignee=@me', '--label=--help', '--search=issue with spaces']);
  assert.ok(listCall.args.includes('--jq'));
  await assert.rejects(github.list(cwd, { query: '超'.repeat(100) }), /请缩短/);
  await assert.rejects(github.list(cwd, { label: 'bad\0label' }), /请缩短/);
  assert.equal(calls.length, 2);
});

test('GitHub import rereads distinct open issues, limits UTF-8 bodies and rejects stale selections', async () => {
  const longBody = 'A' + '🍵'.repeat(5000);
  const { github, calls } = fixture(args => {
    if (args[0] === 'repo') return repo;
    assert.deepEqual(args.slice(0, 2), ['issue', 'view']);
    const number = Number(args[2]);
    return issue(number, number === 9 ? { state: 'closed' } : { body: longBody });
  });
  const rows = await github.read(cwd, [2, 2, 1], { repoUrl: repo.url });
  assert.deepEqual(rows.map(row => row.number), [2, 1]);
  assert.deepEqual(calls.map(({ args }) => args.slice(0, 3)), [
    ['repo', 'view', '--json'], ['issue', 'view', '2'], ['issue', 'view', '1'],
  ]);
  assert.ok(Buffer.byteLength(rows[0].body) <= 16 * 1024);
  assert.equal(rows[0].body.includes('�'), false);
  assert.ok(longBody.startsWith(rows[0].body));
  await assert.rejects(github.read(cwd, [9]), /Issue #9 已关闭/);
  await assert.rejects(github.read(cwd, ['--help']), /有效/);
  await assert.rejects(github.read(cwd, [1], { repoUrl: 'https://github.com/other/repo' }), /仓库已更改/);
  assert.deepEqual(calls.at(-1).args.slice(0, 2), ['repo', 'view']);
});

test('GitHub reader keeps raw process errors and credentials out of returned status', async () => {
  const absent = fixture(() => assert.fail('missing CLI must never spawn'), { findProgram: () => null });
  assert.match((await absent.github.status(cwd)).error, /未找到/);
  const signedOut = fixture(args => args[0] === '--version' ? 'gh version 2.77.0' : {
    code: 1, stderr: 'gh auth login first: https://user:synthetic-secret@example.invalid/repo',
  });
  const status = await signedOut.github.status(cwd);
  assert.equal(status.installed, true);
  assert.equal(status.authenticated, false);
  assert.match(status.error, /登录不可用/);
  assert.doesNotMatch(JSON.stringify(status), /synthetic-secret/);
  await assert.rejects(signedOut.github.list(cwd), error => !error.message.includes('synthetic-secret') && error.code === 'AGENT_HUB_INVALID');
});
