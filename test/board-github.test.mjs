import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { createBoardGithub } from '../src/board-github.js';
import { createRunCommand } from '../src/detect.js';

const cwd = path.resolve('fixture-project');
const executable = path.resolve('fixture-bin', process.platform === 'win32' ? 'gh.exe' : 'gh');
const gitExecutable = path.resolve('fixture-bin', process.platform === 'win32' ? 'git.exe' : 'git');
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

function pull(number, extra = {}) {
  return { number, title: `Pull request ${number}`, state: 'OPEN', isDraft: false, url: `${repo.url}/pull/${number}`,
    author: { login: 'maintainer' }, updatedAt: '2026-11-27T00:00:00Z', ...extra };
}

const commit = 'b'.repeat(40);
const feature = 'feature/board';

function createFixture(answer, options) {
  return fixture((args) => {
    const custom = answer(args);
    if (custom !== undefined) return custom;
    switch (args[0]) {
      case 'repo': return repo;
      case 'symbolic-ref': return `${feature}\n`;
      case 'rev-parse': return `${commit}\n`;
      case 'status': return '';
      case 'for-each-ref': return `${feature}\nmain\nrelease\n`;
      case 'remote': return args.length === 1 ? 'origin\n' : 'git@github.com:Tools/Workspace.git\n';
      case 'push': return '';
      default: if (args[0] === 'pr' && args[1] === 'list') return []; else return assert.fail(JSON.stringify(args));
    }
  }, { findGitProgram: () => gitExecutable, ...options });
}

const createInput = { repoUrl: repo.url, branch: feature, head: commit, base: 'main', title: 'Board change', body: 'Review text', confirm: true };

test('GitHub Actions lists recent scoped runs and normalizes source states', async () => {
  const enterprise = { ...repo, url: 'https://git.example.test/Tools/Workspace' };
  const createRun = (id, status, conclusion, extra) => ({
    id, name: 'CI', display_title: '修复看板', head_branch: feature, event: 'pull_request', status, conclusion,
    created_at: '2026-11-27T01:00:00Z', run_started_at: '2026-11-27T01:02:00Z', updated_at: '2026-11-27T01:04:00Z',
    html_url: enterprise.url + '/actions/runs/' + id, pull_requests: [{ number: 71 }, { number: 71 }, { number: 0 }], ...extra,
  });
  const { github, calls } = fixture(args => args[0] === 'repo' ? enterprise : { workflow_runs: [
    createRun(81, 'completed', 'success', { run_attempt: 2 }),
    createRun(82, 'completed', 'startup_failure'),
    createRun(80, 'completed', 'cancelled'),
    createRun(79, 'completed', 'failure'),
    createRun(78, 'in_progress'),
    createRun(77, 'waiting'),
    createRun(76, 'completed', 'success', { html_url: 'https://github.com/Tools/Workspace/actions/runs/76' }),
    createRun(81, 'completed', 'failure'),
    createRun(75, 'completed', 'success', { html_url: enterprise.url + '/actions/runs/999' }),
  ] });
  const result = await github.listActionRuns(cwd);
  assert.deepEqual(result.repo, { nameWithOwner: repo.nameWithOwner, defaultBranch: 'main', url: enterprise.url });
  assert.deepEqual(result.runs.map(run => [run.id, run.state]), [
    [81, 'passed'], [82, 'not_started'], [80, 'cancelled'], [79, 'failed'], [78, 'in_progress'], [77, 'queued'],
  ]);
  assert.deepEqual(result.runs[0], {
    id: 81, workflow: 'CI', title: '修复看板', branch: feature, event: 'pull_request', state: 'passed',
    createdAt: '2026-11-27T01:00:00Z', startedAt: '2026-11-27T01:02:00Z', updatedAt: '2026-11-27T01:04:00Z',
    url: enterprise.url + '/actions/runs/81', attempt: 2, pulls: [71],
  });
  assert.equal(result.runs[1].attempt, 1);
  assert.deepEqual(calls[1].args, ['api', '--hostname', 'git.example.test', '--method', 'GET', 'repos/Tools/Workspace/actions/runs?per_page=50']);
  assert.equal(calls[1].cwd, cwd);
  assert.equal(calls[1].maxStdoutBytes, 2 * 1024 * 1024);
});

test('GitHub Actions infers missing PRs only from uniquely compatible scoped open heads', async () => {
  const left = { id: 21, full_name: 'Left/Workspace' };
  const right = { id: 22, full_name: 'Right/Workspace' };
  const sha = letter => letter.repeat(40);
  const dated = '2026-11-26T00:00:00Z';
  const run = (id, extra = {}) => ({ id, name: 'CI', event: 'pull_request', head_branch: 'shared', created_at: dated,
    html_url: repo.url + '/actions/runs/' + id, ...extra });
  const open = (number, ref, repository, headSha, extra = {}) => ({
    number, state: 'open', html_url: repo.url + '/pull/' + number,
    head: { ref, repo: repository, sha: headSha }, ...extra,
  });
  const { github, calls } = fixture(args => {
    if (args[0] === 'repo') return repo;
    if (args.at(-1) === 'repos/Tools/Workspace/actions/runs?per_page=50') return { workflow_runs: [
      run(80, { pull_requests: [{ number: 91 }], head_repository: right }),
      run(81, { head_repository: { ...right, full_name: left.full_name } }),
      run(82, { head_repository: { full_name: 'LEFT/Workspace' }, head_sha: sha('c').toUpperCase() }),
      run(83),
      run(84, { head_sha: sha('b') }),
      run(85, { head_repository: { id: 23, full_name: right.full_name } }),
      run(86, { event: 'push', head_repository: right }),
      run(87, { event: 'pull_request_target', head_repository: right, head_sha: sha('d') }),
      run(88, { head_branch: 'legacy', head_sha: sha('a') }),
      run(89, { head_branch: 'legacy' }),
      run(90, { head_branch: 'reused', head_repository: right }),
      run(91, { head_branch: 'shared-sha', head_sha: sha('b') }),
      run(92, { head_branch: 'closed', head_repository: right }),
    ] };
    assert.equal(args.at(-1), 'repos/Tools/Workspace/pulls?state=open&per_page=50');
    return [
      open(101, 'shared', left, sha('a')),
      open(102, 'shared', right, sha('b')),
      open(103, 'shared', left, sha('c')),
      open(104, 'shared', right, sha('b'), { html_url: 'https://github.com/Another/Workspace/pull/104' }),
      open(105, 'legacy', null, sha('d')),
      open(106, 'reused', right, sha('a'), { created_at: '2026-11-27T00:00:00Z' }),
      open(107, 'shared-sha', left, sha('b')),
      open(108, 'shared-sha', right, sha('b')),
      open(109, 'closed', right, sha('b'), { state: 'closed' }),
    ];
  });
  const { runs } = await github.listActionRuns(cwd);
  assert.deepEqual(runs.map(run => [run.id, run.pulls, run.pullsInferred]), [
    [80, [91], undefined], [81, [102], true], [82, [103], true], [83, [], undefined], [84, [102], true],
    [85, [], undefined], [86, [], undefined], [87, [102], true], [88, [], undefined], [89, [105], true],
    [90, [], undefined], [91, [], undefined], [92, [], undefined],
  ]);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2].args, ['api', '--hostname', 'github.com', '--method', 'GET', 'repos/Tools/Workspace/pulls?state=open&per_page=50']);
  assert.equal(calls[2].cwd, cwd);
});

test('GitHub Actions keeps runs when the optional PR fallback is unavailable', async () => {
  const { github, calls } = fixture(args => {
    if (args[0] === 'repo') return repo;
    if (args.at(-1) === 'repos/Tools/Workspace/pulls?state=open&per_page=50') return { code: 1, stderr: 'Access denied' };
    return { workflow_runs: [{ id: 71, head_branch: 'feature', event: 'pull_request', html_url: repo.url + '/actions/runs/71' }] };
  });
  const { runs } = await github.listActionRuns(cwd);
  assert.deepEqual(runs.map(run => [run.id, run.pulls]), [[71, []]]);
  assert.equal(calls.length, 3);
});

test('GitHub Actions lazily reads scoped jobs, steps and artifact metadata', async () => {
  const detailPath = 'repos/Tools/Workspace/actions/runs/81';
  const timing = { started_at: '2026-11-27T01:02:00Z', completed_at: '2026-11-27T01:04:00Z' };
  const legacy = repo.url + '/runs/81/jobs/271';
  const modern = repo.url + '/actions/runs/81/job/272';
  const { github, calls } = fixture(args => {
    if (args[0] === 'repo') return repo;
    if (args.at(-1) === detailPath + '/jobs?per_page=100') return { total_count: 4, jobs: [
      { id: 271, run_id: 81, name: 'Windows', status: 'completed', conclusion: 'failure', html_url: legacy, ...timing, steps: [
        { name: 'Checkout', status: 'completed', conclusion: 'success', ...timing },
        { name: 'Tests', status: 'completed', conclusion: 'failure' },
      ] },
      { id: 272, run_id: 81, name: 'Linux', status: 'in_progress', html_url: modern },
      { id: 273, run_id: 99, name: 'Foreign run', html_url: repo.url + '/actions/runs/99/job/273' },
      { id: 274, run_id: 81, name: 'Unsafe link', html_url: 'javascript:alert(1)' },
    ] };
    assert.equal(args.at(-1), detailPath + '/artifacts?per_page=100');
    return { total_count: 5, artifacts: [
      { name: 'Coverage.zip', size_in_bytes: 2048, expired: false, archive_download_url: 'https://example.test/must-not-leak' },
      { name: 'Outdated', size_in_bytes: 99, expired: true },
    ] };
  });
  const result = await github.readActionRun(cwd, 81, { repoUrl: repo.url });
  assert.deepEqual(result.jobs[0], {
    id: 271, name: 'Windows', state: 'failed', url: legacy, startedAt: timing.started_at, completedAt: timing.completed_at,
    steps: [{ name: 'Checkout', state: 'passed', startedAt: timing.started_at, completedAt: timing.completed_at },
      { name: 'Tests', state: 'failed', startedAt: '', completedAt: '' }],
  });
  assert.deepEqual(result.jobs.map(job => [job.id, job.url]), [[271, legacy], [272, modern], [274, '']]);
  assert.deepEqual(result.artifacts, [{ name: 'Coverage.zip', size: 2048, expired: false }, { name: 'Outdated', size: 99, expired: true }]);
  assert.equal(result.truncated, true);
  assert.deepEqual(calls.slice(1).map(call => call.args), [
    ['api', '--hostname', 'github.com', '--method', 'GET', detailPath + '/jobs?per_page=100'],
    ['api', '--hostname', 'github.com', '--method', 'GET', detailPath + '/artifacts?per_page=100'],
  ]);
});

test('GitHub Actions refuses invalid or stale run identifiers and keeps jobs when artifact metadata fails', async () => {
  const { github, calls } = fixture(args => {
    if (args[0] === 'repo') return repo;
    if (args.at(-1).includes('/jobs?')) return { jobs: [] };
    return { code: 1, stderr: 'Bad credentials with private details' };
  });
  await assert.rejects(github.readActionRun(cwd, '81/../../pulls', { repoUrl: repo.url }), /请选择有效/);
  assert.deepEqual(calls, []);
  await assert.rejects(github.readActionRun(cwd, 81, { repoUrl: 'https://github.com/other/repo' }), /仓库已更改/);
  assert.deepEqual(calls.map(call => call.args[0]), ['repo']);
  assert.deepEqual(await github.readActionRun(cwd, 81, { repoUrl: repo.url }), {
    jobs: [], artifacts: [], attempts: [], artifactError: '当前 GitHub CLI 登录不可用。', truncated: false,
  });
});

test('GitHub Actions loads historical attempt jobs and renders only matched check summaries', async () => {
  const runPath = 'repos/Tools/Workspace/actions/runs/81';
  const checkPath = 'repos/Tools/Workspace/commits/' + commit + '/check-runs?filter=all&per_page=100';
  const job = (id, attempt) => ({ id, run_id: 81, run_attempt: attempt, head_sha: commit,
    name: 'Work ' + id, status: 'completed', conclusion: 'success',
    html_url: repo.url + '/actions/runs/81/job/' + id,
    ...(id === 30 ? { check_run_url: 'https://api.github.com/repos/tools/workspace/check-runs/130' } : {}),
    ...(id === 10 ? { check_run_url: 'https://api.github.com/repos/other/workspace/check-runs/99' } : {}) });
  const { github, calls } = fixture(args => {
    if (args[0] === 'repo') return repo;
    switch (args.at(-1)) {
      case runPath + '/jobs?per_page=100': return { jobs: [job(30, 3)] };
      case runPath + '/artifacts?per_page=100': return { artifacts: [] };
      case runPath + '/jobs?filter=all&per_page=100': return { jobs: [job(10, 1), job(20, 2), job(30, 3)] };
      case runPath + '/attempts/2': return { code: 1, stderr: 'Network failure includes private data' };
      case runPath + '/attempts/1': return { id: 81, run_attempt: 1, status: 'completed', conclusion: 'failure',
        run_started_at: '2026-11-27T02:02:00Z', updated_at: '2026-11-27T02:04:00Z',
        html_url: repo.url + '/actions/runs/81' };
      case checkPath: return { check_runs: [
        { id: 130, output: { summary: '## 最新结果', text: '![Report](https://images.example.test/result.png)' } },
        { id: 10, output: { summary: '早期结果' } },
        { id: 99, output: { summary: 'Unrelated check' } },
      ] };
      default: assert.fail(JSON.stringify(args));
    }
  });
  const result = await github.readActionRun(cwd, 81, { repoUrl: repo.url });
  assert.deepEqual(result.attempts, [{ attempt: 1, state: 'failed', url: repo.url + '/actions/runs/81/attempts/1',
    startedAt: '2026-11-27T02:02:00Z', updatedAt: '2026-11-27T02:04:00Z', jobs: [{
      id: 10, url: repo.url + '/actions/runs/81/job/10', name: 'Work 10', state: 'passed', startedAt: '', completedAt: '', steps: [],
      summary: '早期结果', summaryMarkdown: [{ type: 'paragraph', children: [{ type: 'text', value: '早期结果' }] }],
    }] }]);
  assert.equal(result.historyError, '无法读取部分历史尝试。');
  assert.equal(result.summaryError, undefined);
  assert.equal(result.jobs[0].summary, '## 最新结果\n\n![Report](https://images.example.test/result.png)');
  assert.deepEqual(result.jobs[0].summaryMarkdown, [
    { type: 'heading', depth: 2, children: [{ type: 'text', value: '最新结果' }] },
    { type: 'paragraph', children: [{ type: 'link', url: 'https://images.example.test/result.png', children: [{ type: 'text', value: 'Report' }] }] },
  ]);
  assert.equal(calls.filter(call => call.args[0] === 'api').length, 6);
  for (const { args, maxStdoutBytes } of calls.slice(1)) {
    assert.deepEqual(args.slice(0, 5), ['api', '--hostname', 'github.com', '--method', 'GET']);
    assert.match(args[5], /^repos\/Tools\/Workspace\//);
    assert.equal(maxStdoutBytes, 2 * 1024 * 1024);
  }
});

test('GitHub Actions caps older attempts and preserves latest jobs on optional lookup failures', async () => {
  const runPath = 'repos/Tools/Workspace/actions/runs/81';
  const { github, calls } = fixture(args => {
    if (args[0] === 'repo') return repo;
    const endpoint = args.at(-1);
    if (endpoint === runPath + '/jobs?per_page=100') return { jobs: [{ id: 27, run_attempt: 9, head_sha: commit }] };
    if (endpoint === runPath + '/artifacts?per_page=100') return { artifacts: [{ name: 'result' }] };
    if (/\/attempts\/\d+$/.test(endpoint)) return { status: 'completed', conclusion: 'success', html_url: 'https://example.test/foreign' };
    return { code: 1, stderr: 'missing private details' };
  });
  const result = await github.readActionRun(cwd, 81);
  assert.deepEqual(result.attempts.map(attempt => [attempt.attempt, attempt.url, attempt.jobs]), [8, 7, 6, 5, 4].map(n => [n, '', []]));
  assert.deepEqual(result.jobs.map(job => [job.id, job.summary]), [[27, undefined]]);
  assert.deepEqual(result.artifacts, [{ name: 'result', size: 0, expired: false }]);
  assert.equal(result.truncated, true);
  assert.equal(result.historyError, '无法读取部分历史尝试。');
  assert.equal(result.summaryError, '无法读取作业摘要。');
  assert.equal(calls.filter(call => /\/attempts\/\d+$/.test(call.args.at(-1))).length, 5);
});

test('GitHub Actions reads earlier jobs by attempt when a rerun has no jobs yet', async () => {
  const runPath = 'repos/Tools/Workspace/actions/runs/81';
  const historyJob = { id: 22, run_id: 81, head_sha: commit, name: 'Earlier job', status: 'completed', conclusion: 'success' };
  const { github, calls } = fixture(args => {
    if (args[0] === 'repo') return repo;
    switch (args.at(-1)) {
      case runPath + '/jobs?per_page=100': return { jobs: [] };
      case runPath + '/artifacts?per_page=100': return { artifacts: [] };
      case runPath + '/jobs?filter=all&per_page=100': return { jobs: [historyJob] };
      case runPath + '/attempts/1': return { id: 81, status: 'completed', conclusion: 'success' };
      case runPath + '/attempts/1/jobs?per_page=100': return { jobs: [historyJob] };
      case 'repos/Tools/Workspace/commits/' + commit + '/check-runs?filter=all&per_page=100':
        return { check_runs: [{ id: 22, output: { summary: '**Earlier result**' } }] };
      default: assert.fail(JSON.stringify(args));
    }
  });
  const result = await github.readActionRun(cwd, 81, { repoUrl: repo.url, attempt: 2 });
  assert.deepEqual(result.jobs, []);
  assert.deepEqual(result.attempts.map(record => [record.attempt, record.jobs[0]?.name, record.jobs[0]?.summaryMarkdown[0]?.children[0]?.type]),
    [[1, 'Earlier job', 'strong']]);
  assert.equal(result.historyError, undefined);
  assert.equal(calls.filter(call => call.args.at(-1).endsWith('/attempts/1/jobs?per_page=100')).length, 1);
});

test('GitHub PR merge guards the scoped current head and supports exactly the original three methods', async () => {
  const url = repo.url + '/pull/81';
  for (const method of ['squash', 'merge', 'rebase']) {
    let checked = false;
    const { github, calls } = fixture(args => {
      if (args[0] === 'repo') return repo;
      if (args[1] === 'merge') { assert.equal(checked, true); return ''; }
      if (args[1] === 'view') return args.at(-1).includes('headRefOid')
        ? pull(81, { headRefOid: commit, mergeable: 'MERGEABLE' }) : pull(81, { state: 'MERGED' });
      assert.fail(JSON.stringify(args));
    });
    const result = await github.mergePullRequest(cwd, url, { method, confirm: true, assertCheckout: () => { checked = true; } });
    assert.equal(result.pull.state, 'merged');
    assert.equal(result.pull.url, url);
    assert.deepEqual(calls.map(call => call.args.slice(0, 2)), [['repo', 'view'], ['pr', 'view'], ['pr', 'merge'], ['pr', 'view']]);
    assert.deepEqual(calls[2].args, ['pr', 'merge', '81', '--repo=github.com/Tools/Workspace', '--' + method, '--match-head-commit', commit]);
    assert.equal(calls[2].cwd, cwd);
    assert.equal(calls[2].timeoutMs, 60_000);
  }
});

test('GitHub PR merge refuses invalid, foreign, closed, draft, conflicting or stale requests before writing', async () => {
  const url = repo.url + '/pull/81';
  const input = { method: 'squash', confirm: true };
  let snapshot = pull(81, { headRefOid: commit, mergeable: 'MERGEABLE' });
  const { github, calls } = fixture(args => {
    if (args[0] === 'repo') return repo;
    if (args[1] === 'view') return snapshot;
    assert.fail(JSON.stringify(args));
  });
  await assert.rejects(github.mergePullRequest(cwd, url, { method: '--admin', confirm: true }), /选择合并方式/);
  await assert.rejects(github.mergePullRequest(cwd, url, { ...input, confirm: false }), /请选择/);
  assert.equal(calls.length, 0);
  await assert.rejects(github.mergePullRequest(cwd, 'https://github.com/elsewhere/workspace/pull/81', input), /不属于当前项目/);
  assert.equal(calls.length, 1);
  await assert.rejects(github.mergePullRequest(cwd, url, { ...input, assertCheckout() { throw new Error('stale binding'); } }), /stale binding/);
  for (const [metadata, message] of [
    [{ isDraft: true }, /仅开放/], [{ state: 'CLOSED' }, /仅开放/], [{ mergeable: 'CONFLICTING' }, /合并冲突/], [{ headRefOid: '--admin' }, /源提交/],
  ]) {
    snapshot = pull(81, { headRefOid: commit, ...metadata });
    await assert.rejects(github.mergePullRequest(cwd, url, input), message);
  }
  snapshot = pull(81, { state: 'MERGED' });
  assert.equal((await github.mergePullRequest(cwd, url, input)).pull.state, 'merged');
  assert.equal(calls.some(call => call.args[1] === 'merge'), false);
});

test('GitHub PR merge reports a queued merge or unavailable readback without claiming completion', async () => {
  const url = repo.url + '/pull/81';
  const input = { method: 'squash', confirm: true };
  let readback = pull(81);
  let mergeOutput = '';
  const { github } = fixture(args => {
    if (args[0] === 'repo') return repo;
    if (args[1] === 'merge') return mergeOutput;
    return args.at(-1).includes('headRefOid') ? pull(81, { headRefOid: commit }) : readback;
  });
  assert.equal((await github.mergePullRequest(cwd, url, input)).pull.state, 'open');
  readback = { code: 1, stderr: 'private response' };
  const result = await github.mergePullRequest(cwd, url, input);
  assert.equal(result.pull, null);
  assert.match(result.refreshError, /暂时无法读取/);
  mergeOutput = { code: 1, stderr: 'the head commit has changed private response' };
  await assert.rejects(github.mergePullRequest(cwd, url, input), { code: 'AGENT_HUB_CONFLICT', message: /源分支已变更/ });
});

test('GitHub PR preparation and creation push only the confirmed commit and leave no body file', async () => {
  let bodyPath;
  let bindingChecks = 0;
  const { github, calls } = createFixture(args => {
    if (args[0] === 'remote') return args.length === 1 ? 'origin\nverified\n' : args.at(-1) === 'origin'
      ? 'https://github.com/elsewhere/repo\nhttps://github.com/Tools/Workspace.git\n' : 'git@github.com:Tools/Workspace.git\n';
    if (args[0] === 'pr' && args[1] === 'create') return (async () => {
      assert.equal(bindingChecks, 3);
      bodyPath = args.find(arg => arg.startsWith('--body-file=')).slice('--body-file='.length);
      assert.equal(await readFile(bodyPath, 'utf8'), 'Review text');
      return `${repo.url}/pull/81\n`;
    })();
    if (args[0] === 'pr' && args[1] === 'view') return pull(81, { title: 'Board change' });
  });
  assert.deepEqual(await github.preparePullRequest(cwd), {
    repo: { nameWithOwner: 'Tools/Workspace', defaultBranch: 'main', url: repo.url },
    branch: feature, branches: ['main', feature, 'release'], clean: true, head: commit,
  });
  assert.equal((await github.createPullRequest(cwd, { ...createInput, assertCheckout: () => { bindingChecks++; } })).number, 81);
  assert.deepEqual(calls.find(call => call.args[0] === 'push')?.args,
    ['push', '--porcelain', '--', 'verified', `${commit}:refs/heads/${feature}`]);
  assert.equal(calls.find(call => call.args[0] === 'push').program, gitExecutable);
  const prArgs = calls.find(call => call.args[0] === 'pr' && call.args[1] === 'create').args;
  assert.deepEqual(prArgs, ['pr', 'create', '--repo=github.com/Tools/Workspace', '--title=Board change',
    `--body-file=${bodyPath}`, '--base=main', '--head=feature/board']);
  await assert.rejects(readFile(bodyPath), { code: 'ENOENT' });
});

test('GitHub PR creation refuses missing confirmation, stale checkout, dirty worktrees and wrong push remotes', async () => {
  const ordinary = createFixture(() => undefined);
  await assert.rejects(ordinary.github.createPullRequest(cwd, { ...createInput, confirm: false }), /确认推送/);
  await assert.rejects(ordinary.github.createPullRequest(cwd, { ...createInput, base: '--help' }), /目标分支/);
  assert.equal(ordinary.calls.length, 0);
  await assert.rejects(ordinary.github.createPullRequest(cwd, { ...createInput, head: 'a'.repeat(40) }), /已更改/);
  const changed = createFixture(args => args[0] === 'status' ? '?? untracked.txt\0' : undefined);
  await assert.rejects(changed.github.createPullRequest(cwd, createInput), /提交或暂存/);
  const foreign = createFixture(args => args[0] === 'remote' && args.length > 1 ? 'file:///tmp/bare.git\n' : undefined);
  await assert.rejects(foreign.github.createPullRequest(cwd, createInput), /推送远程/);
  let checks = 0;
  await assert.rejects(ordinary.github.createPullRequest(cwd, { ...createInput, assertCheckout: () => {
    if (++checks === 2) throw new Error('task checkout changed');
  } }), /task checkout changed/);
  for (const entry of [...ordinary.calls, ...changed.calls, ...foreign.calls]) {
    assert.notEqual(entry.args[0], 'push');
    assert.notDeepEqual(entry.args.slice(0, 2), ['pr', 'create']);
  }
});

test('GitHub PR creation retries link an existing same-repository branch pair without mutation', async () => {
  const { github, calls } = createFixture(args => args[0] === 'pr' && args[1] === 'list' ? [
    pull(49, { baseRefName: 'main', headRefName: feature, isCrossRepository: true }),
    pull(50, { baseRefName: 'main', headRefName: feature, isCrossRepository: false }),
  ] : undefined);
  assert.equal((await github.createPullRequest(cwd, createInput)).number, 50);
  const lookup = calls.find(call => call.args[0] === 'pr');
  assert.ok(lookup.args.includes('--base=main'));
  assert.ok(lookup.args.includes('--head=feature/board'));
  assert.equal(calls.some(call => call.args[0] === 'push' || call.args[0] === 'pr' && call.args[1] === 'create'), false);
});

const forkOwner = 'Contributors';
const forkName = 'Workspace';
const forkFullName = forkOwner + '/' + forkName;
const forkUrl = 'https://github.com/' + forkFullName;
const forkMetadata = { fork: true, full_name: forkFullName, html_url: forkUrl, default_branch: 'main',
  parent: { full_name: repo.nameWithOwner, html_url: repo.url, default_branch: 'main' } };
const forkInput = { ...createInput, repoUrl: forkUrl, forkSourceUrl: forkUrl, forkTargetUrl: repo.url };

function forkResponse(number = 91, overrides = {}) {
  return { number, title: createInput.title, state: 'open', html_url: repo.url + '/pull/' + number,
    user: { login: 'contributor' }, updated_at: '2026-11-27T00:00:00Z',
    head: { ref: feature, repo: { full_name: forkFullName, html_url: forkUrl } },
    base: { ref: 'main', repo: { full_name: repo.nameWithOwner, html_url: repo.url } }, ...overrides };
}

function createForkFixture(answer, options) {
  return createFixture(args => {
    const custom = answer(args);
    if (custom !== undefined) return custom;
    if (args[0] === 'repo') return { ...repo, nameWithOwner: forkFullName, url: forkUrl, isFork: true };
    if (args[0] === 'remote') return args.length === 1 ? 'origin\nupstream\n' : args.at(-1) === 'origin'
      ? 'git@github.com:' + forkFullName + '.git\n' : repo.url + '.git\n';
    if (args[0] !== 'api') return undefined;
    if (args[5] === 'repos/' + forkFullName) return forkMetadata;
    if (args[5] === 'repos/' + repo.nameWithOwner + '/branches?per_page=100') return [{ name: 'release' }, { name: '--other' }];
    if (args[4] === 'GET' && args[5].startsWith('repos/' + repo.nameWithOwner + '/pulls?')) return [];
    return assert.fail(JSON.stringify(args));
  }, options);
}

test('fork PR creation previews a verified upstream and submits the confirmed commit only to the fork', async () => {
  let requestPath;
  let safetyChecks = 0;
  const { github, calls } = createForkFixture(args => {
    if (args[0] === 'api' && args[4] === 'POST') return (async () => {
      assert.equal(safetyChecks, 3);
      assert.deepEqual(args.slice(0, 7), ['api', '--hostname', 'github.com', '--method', 'POST', 'repos/' + repo.nameWithOwner + '/pulls', '--input']);
      requestPath = args[7];
      assert.deepEqual(JSON.parse(await readFile(requestPath, 'utf8')), {
        title: createInput.title, body: createInput.body, head: forkOwner + ':' + feature, head_repo: forkName, base: 'main',
      });
      return forkResponse();
    })();
    if (args[0] === 'pr' && args[1] === 'view') {
      assert.equal(args[3], '--repo=github.com/' + repo.nameWithOwner);
      return pull(91);
    }
  });
  const preview = await github.preparePullRequest(cwd, { includeFork: true });
  assert.equal(preview.repo.url, forkUrl);
  assert.deepEqual(preview.fork, {
    source: { nameWithOwner: forkFullName, url: forkUrl, defaultBranch: 'main' },
    target: { nameWithOwner: repo.nameWithOwner, url: repo.url, defaultBranch: 'main' },
    branches: ['main', 'release'],
  });
  const created = await github.createPullRequest(cwd, { ...forkInput, assertCheckout: () => { safetyChecks++; } });
  assert.equal(created.url, repo.url + '/pull/91');
  assert.equal((await github.readPullDetails(cwd, created.url)).number, 91);
  assert.deepEqual(calls.find(call => call.args[0] === 'push').args,
    ['push', '--porcelain', '--', 'git@github.com:' + forkFullName + '.git', commit + ':refs/heads/' + feature]);
  assert.ok(calls.some(call => call.args[5] === 'repos/' + repo.nameWithOwner + '/pulls?state=open&head=Contributors%3Afeature%2Fboard&base=main&per_page=30'));
  await assert.rejects(readFile(requestPath, 'utf8'), { code: 'ENOENT' });
});

test('fork PR creation checks the current relationship, exact source and branch and safely reuses open PRs', async () => {
  const { github, calls } = createForkFixture(args => {
    if (args[0] === 'api' && args[4] === 'GET' && args[5].startsWith('repos/' + repo.nameWithOwner + '/pulls?')) return [
      forkResponse(89, { head: { ref: feature, repo: { full_name: 'Someone/Workspace', html_url: 'https://github.com/Someone/Workspace' } } }),
      forkResponse(90, { state: 'closed' }), forkResponse(91),
    ];
  });
  const wrong = 'https://github.com/unrelated/base';
  await assert.rejects(github.createPullRequest(cwd, { ...forkInput, forkTargetUrl: wrong }), /更改/);
  await assert.rejects(github.createPullRequest(cwd, { ...forkInput, forkSourceUrl: undefined }), /有效的 fork/);
  await assert.rejects(github.createPullRequest(cwd, { ...forkInput, base: feature }), /目标分支/);
  assert.equal((await github.createPullRequest(cwd, forkInput)).number, 91);
  await assert.rejects(github.readPullDiff(cwd, wrong + '/pull/91'), /不属于当前项目/);
  assert.equal(calls.some(({ args }) => args[0] === 'push' || args.includes('POST')), false);
});

test('fork PR preparation uses the verified origin when GitHub CLI defaults to upstream', async () => {
  const { github } = createForkFixture(args => args[0] === 'repo' ? repo : undefined);
  const prepared = await github.preparePullRequest(cwd, { includeFork: true });
  assert.equal(prepared.repo.url, repo.url);
  assert.equal(prepared.fork?.source.url, forkUrl);
  assert.equal(prepared.fork?.target.url, repo.url);
  const unrelatedOrigin = createForkFixture(args => {
    if (args[0] === 'repo') return repo;
    if (args[0] === 'api' && args[5] === 'repos/' + forkFullName) return {
      ...forkMetadata, parent: { full_name: 'Others/Repo', html_url: 'https://github.com/Others/Repo', default_branch: 'main' },
    };
  });
  assert.equal((await unrelatedOrigin.github.preparePullRequest(cwd, { includeFork: true })).fork, undefined);
  assert.equal(unrelatedOrigin.calls.some(({ args }) => args[5]?.includes('branches?')), false);
});

test('fork PR preparation prefers the configured fork even if Git origin points upstream', async () => {
  const { github, calls } = createForkFixture(args => {
    if (args[0] !== 'remote') return undefined;
    return args.length === 1 ? 'origin\nfork\n' : args.at(-1) === 'origin' ? repo.url + '.git\n' : forkUrl + '.git\n';
  });
  const prepared = await github.preparePullRequest(cwd, { includeFork: true });
  assert.equal(prepared.fork?.source.url, forkUrl);
  assert.equal(prepared.fork?.target.url, repo.url);
  assert.deepEqual(calls.filter(({ args }) => args[0] === 'api').map(({ args }) => args[5]),
    ['repos/' + forkFullName, 'repos/' + repo.nameWithOwner + '/branches?per_page=100']);
});

test('fork link refresh scopes saved upstream PRs and keeps Issues in their original repository', async () => {
  const { github, calls } = createForkFixture(args => {
    if (args[1] !== 'graphql') return undefined;
    const source = args.includes('--raw-field=owner=' + forkOwner);
    return { data: { repository: source ? {
      n41: { ...issue(41, { url: forkUrl + '/issues/41' }), __typename: 'Issue' },
    } : {
      n91: { ...pull(91, { state: 'MERGED' }), __typename: 'PullRequest' },
      n92: { ...issue(92), __typename: 'Issue' },
    } } };
  });
  const links = [
    { kind: 'issue', number: 41, url: forkUrl + '/issues/41' },
    { kind: 'pull', number: 91, url: repo.url + '/pull/91' },
    { kind: 'issue', number: 92, url: repo.url + '/issues/92' },
    { kind: 'pull', number: 93, url: 'https://github.com/Others/Repo/pull/93' },
  ];
  const states = await github.readLinkStates(cwd, links);
  assert.deepEqual(states.map(({ kind, number, state }) => [kind, number, state]),
    [['issue', 41, 'open'], ['pull', 91, 'merged']]);
  const reads = calls.filter(({ args }) => args[1] === 'graphql').map(({ args }) => args[5]);
  assert.equal(reads.length, 2);
  assert.ok(reads.every(query => !query.includes('number: 92') && !query.includes('number: 93')));
});

test('GitHub status probes only the existing CLI with a noninteractive environment', async () => {
  const { github, calls } = fixture(args => {
    if (args[0] === '--version') return 'gh version 2.77.0 (2026-11-27)';
    if (args[0] === 'auth') return '';
    assert.deepEqual(args, ['repo', 'view', '--json', 'nameWithOwner,defaultBranchRef,url,isFork']);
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

test('GitHub pull listing offers open and draft links from the same repository only', async () => {
  const { github, calls } = fixture(args => args[0] === 'repo' ? repo : [
    pull(11), pull(11), pull(12, { isDraft: true }), pull(13, { state: 'CLOSED' }),
    pull(14, { url: `${repo.url}/issues/14` }), pull(15, { url: 'https://example.invalid/Tools/Workspace/pull/15' }),
  ]);
  assert.deepEqual(await github.listPullRequests(cwd, { repoUrl: repo.url }), [
    { number: 11, title: 'Pull request 11', state: 'open', url: `${repo.url}/pull/11`, author: 'maintainer', updatedAt: '2026-11-27T00:00:00Z' },
    { number: 12, title: 'Pull request 12', state: 'draft', url: `${repo.url}/pull/12`, author: 'maintainer', updatedAt: '2026-11-27T00:00:00Z' },
  ]);
  assert.deepEqual(calls[1].args, ['pr', 'list', '--repo=github.com/Tools/Workspace', '--state', 'open', '--limit', '10', '--json', 'number,title,state,isDraft,url,author,updatedAt']);
  await assert.rejects(github.listPullRequests(cwd, { repoUrl: 'https://github.com/other/repo' }), /仓库已更改/);
  assert.deepEqual(calls.at(-1).args.slice(0, 2), ['repo', 'view']);
});

test('GitHub project pulls lists rich open and draft metadata and bounds reads to the selected repo', async () => {
  const { github, calls } = fixture(args => {
    if (args[0] === 'repo') return repo;
    assert.deepEqual(args.slice(0, 8), ['pr', 'list', '--repo=github.com/Tools/Workspace', '--state', 'open', '--limit', '50', '--json']);
    assert.match(args[8], /headRefName,baseRefName,reviewDecision,statusCheckRollup,additions,deletions,labels$/);
    return [
      pull(11, { headRefName: 'feature', baseRefName: 'main', reviewDecision: 'CHANGES_REQUESTED',
        statusCheckRollup: [{ __typename: 'StatusContext', state: 'PENDING' }, { status: 'COMPLETED', conclusion: 'FAILURE' }],
        additions: 11, deletions: 7, labels: [{ name: 'bug' }] }),
      pull(12, { isDraft: true, statusCheckRollup: [{ status: 'IN_PROGRESS' }] }),
      pull(13, { statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }] }),
      pull(14, { state: 'CLOSED' }), pull(15, { url: 'https://github.com/other/repo/pull/15' }),
      ...Array.from({ length: 46 }, (_, index) => pull(index + 20)),
    ];
  });
  const result = await github.listProjectPullRequests(cwd);
  assert.deepEqual(result.repo, { nameWithOwner: repo.nameWithOwner, url: repo.url, defaultBranch: 'main' });
  assert.deepEqual(result.pulls[0], {
    number: 11, title: 'Pull request 11', state: 'open', url: repo.url + '/pull/11', author: 'maintainer',
    updatedAt: '2026-11-27T00:00:00Z', head: 'feature', base: 'main', review: 'changes_requested',
    checks: 'failing', additions: 11, deletions: 7, labels: ['bug'],
  });
  assert.deepEqual(result.pulls.slice(1, 4).map(item => [item.number, item.state, item.checks]), [
    [12, 'draft', 'pending'], [13, 'open', 'passing'], [20, 'open', 'none'],
  ]);
  assert.equal(result.pulls.at(-1).number, 64);
  assert.equal(result.pulls.length, 48);
  assert.equal(calls[1].maxStdoutBytes, 2 * 1024 * 1024);

  for (const method of ['readPullRequest', 'readPullDetails', 'readPullDiff']) {
    await assert.rejects(github[method](cwd, 11, { repoUrl: 'https://github.com/other/repo' }), { code: 'AGENT_HUB_CONFLICT' });
  }
  assert.equal(calls.filter(call => call.args[0] === 'pr').length, 1);
});

test('GitHub pull lookup validates pasted references, resolved ownership and returned numbers', async () => {
  const { github, calls } = fixture(args => {
    if (args[0] === 'repo') return repo;
    assert.deepEqual(args.slice(0, 2), ['pr', 'view']);
    assert.equal(args[3], '--repo=github.com/Tools/Workspace');
    const number = Number(args[2]);
    if (number === 11) return pull(number, { state: 'MERGED' });
    if (number === 12) return pull(number, { state: 'CLOSED' });
    if (number === 14) return pull(number, { url: 'https://github.com/other/repo/pull/14' });
    return pull(17);
  });
  const merged = await github.readPullRequest(cwd, '  #11  ', { repoUrl: repo.url });
  assert.equal(merged.state, 'merged');
  const closed = await github.readPullRequest(cwd, 'https://github.com/tools/workspace/pull/12/files?diff=split#diff-note');
  assert.equal(closed.state, 'closed');
  assert.equal(closed.url, `${repo.url}/pull/12`);
  assert.deepEqual(calls.map(({ args }) => args.slice(0, 3)), [
    ['repo', 'view', '--json'], ['pr', 'view', '11'], ['repo', 'view', '--json'], ['pr', 'view', '12'],
  ]);
  for (const invalid of ['--help', '0', `https://user:password@github.com/Tools/Workspace/pull/12`, `${repo.url}/issues/12`]) {
    await assert.rejects(github.readPullRequest(cwd, invalid), /请输入有效/);
  }
  assert.equal(calls.length, 4, 'invalid arguments never start the CLI');
  for (const foreign of ['https://github.com/other/repo/pull/12', 'https://example.invalid/Tools/Workspace/pull/12']) {
    await assert.rejects(github.readPullRequest(cwd, foreign), /不属于当前项目/);
    assert.deepEqual(calls.at(-1).args.slice(0, 2), ['repo', 'view']);
  }
  await assert.rejects(github.readPullRequest(cwd, 14), /无法确认.*#14/);
  await assert.rejects(github.readPullRequest(cwd, 15), /无法确认.*#15/);
});

test('automatic PR detection checks recent agent-turn links newest first in the task checkout', async () => {
  const { github, calls } = createFixture(args => {
    if (args[1] !== 'view' || args[0] !== 'pr') return undefined;
    switch (args[2]) {
      case '14': return { code: 1, stderr: 'failed' };
      case '13': return pull(13, { headRefName: 'feature/other', createdAt: '2026-11-27T09:58:59Z' });
      case '12': return pull(12, { headRefName: feature, createdAt: '2025-01-01T00:00:00Z', isDraft: true });
      default: return assert.fail(JSON.stringify(args));
    }
  });
  const startedAt = Date.parse('2026-11-27T10:00:00Z');
  const answer = await github.detectPullRequest(cwd, { startedAt, messages: [
    'The task opened HTTPS://GITHUB.COM/tools/Workspace/pull/12/files',
    'Links: github.com/Tools/Workspace/pull/13, https://github.com/Tools/Workspace/pull/14 and its duplicate (github.com/tools/workspace/pull/14).',
    'Ignored https://github.com/Tools/elsewhere/pull/20 and https://notgithub.com/Tools/Workspace/pull/21',
  ] });
  assert.deepEqual(answer, { number: 12, state: 'draft', title: 'Pull request 12', url: repo.url + '/pull/12',
    author: 'maintainer', updatedAt: '2026-11-27T00:00:00Z' });
  assert.deepEqual(calls.map(call => call.args.slice(0, 3)), [
    ['repo', 'view', '--json'], ['symbolic-ref', '--quiet', '--short'], ['pr', 'view', '14'], ['pr', 'view', '13'], ['pr', 'view', '12'],
  ]);
  assert.equal(calls[1].program, gitExecutable);
  for (const call of calls.slice(2)) {
    assert.equal(call.program, executable);
    assert.equal(call.args[3], '--repo=github.com/Tools/Workspace');
    assert.match(call.args.at(-1), /headRefName,createdAt$/);
    assert.equal(call.cwd, cwd);
  }
});

test('automatic PR detection accepts turn-window PRs without a branch and limits scoped reads', async () => {
  const { github, calls } = createFixture(args => {
    if (args[0] === 'symbolic-ref') return { code: 1 };
    if (args[0] !== 'pr') return undefined;
    const number = Number(args[2]);
    if (number === 18) return pull(number, { url: 'https://github.com/Other/Workspace/pull/18', createdAt: '2026-11-27T10:00:01Z' });
    if (number === 17) return pull(number, { createdAt: '2026-11-27' });
    if (number === 16) return pull(number, { createdAt: '2026-11-27T09:59:00Z' });
    if (number === 15) return pull(number, { headRefName: feature, createdAt: '2025-01-01T00:00:00Z' });
    return assert.fail(JSON.stringify(args));
  });
  const startedAt = Date.parse('2026-11-27T10:00:00Z');
  const urls = numbers => numbers.map(number => repo.url + '/pull/' + number).join(' ');
  assert.equal(await github.detectPullRequest(cwd, { startedAt, messages: [
    'No pull request: #23 or /pull/23.',
    'False scopes: https://other.invalid/path/github.com/Tools/Workspace/pull/21 and https://other.invalid/?target=https://github.com/Tools/Workspace/pull/22.',
  ] }), null);
  assert.deepEqual(calls, []);
  assert.equal(await github.detectPullRequest(cwd, { startedAt, messages: [urls([99, 17, 18, 18, 17, 15])] }), null);
  assert.deepEqual(calls.filter(({ args }) => args[0] === 'pr').map(({ args }) => args[2]), ['15', '17', '18']);
  calls.length = 0;
  assert.equal((await github.detectPullRequest(cwd, { startedAt, messages: [urls([16, 17, 18])] })).number, 16);
  assert.deepEqual(calls.filter(({ args }) => args[0] === 'pr').map(({ args }) => args[2]), ['18', '17', '16']);
});

test('linked pull details normalize overview, files, commits, checks and reviews', async () => {
  const { github, calls } = fixture(args => args[0] === 'repo' ? repo : pull(12, {
    isDraft: true, body: '## Change\nA description', baseRefName: 'main', headRefName: 'feature',
    additions: 13, deletions: 2, changedFiles: 1, createdAt: '2026-11-25T00:00:00Z',
    mergedAt: null, mergeable: 'MERGEABLE', reviewDecision: 'CHANGES_REQUESTED',
    labels: [{ name: 'Bug' }],
    statusCheckRollup: [
      { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS', workflowName: 'CI', name: 'Build',
        detailsUrl: `${repo.url}/actions/runs/2?check_suite_focus=true` },
      { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'TIMED_OUT', name: 'Windows', detailsUrl: 'javascript:alert(1)' },
      { __typename: 'StatusContext', state: 'PENDING', context: 'Coverage' },
    ],
    files: [{ path: 'src/ 带空格.js', additions: 13, deletions: 2 }],
    commits: [{ oid: commit, messageHeadline: 'Fix issue', committedDate: '2026-11-26T00:00:00Z',
      authors: [{ login: '', name: 'Ada' }] }],
    comments: [{ author: { login: 'contributor' }, body: 'Updated the patch', createdAt: '2026-11-27T00:00:00Z' }],
    reviews: [
      { author: { login: 'reviewer' }, body: '', state: 'COMMENTED', submittedAt: '2026-11-26T00:00:00Z' },
      { author: { login: 'reviewer' }, body: 'Please add a check', state: 'CHANGES_REQUESTED', submittedAt: '2026-11-25T00:00:00Z' },
    ],
  }));
  assert.deepEqual(await github.readPullDetails(cwd, `${repo.url}/pull/12`), {
    number: 12, title: 'Pull request 12', state: 'draft', url: `${repo.url}/pull/12`, author: 'maintainer',
    updatedAt: '2026-11-27T00:00:00Z', body: '## Change\nA description', bodyTruncated: false, truncated: false,
    bodyMarkdown: [{ type: 'heading', depth: 2, children: [{ type: 'text', value: 'Change' }] },
      { type: 'paragraph', children: [{ type: 'text', value: 'A description' }] }],
    base: 'main', head: 'feature', additions: 13, deletions: 2, changedFiles: 1,
    createdAt: '2026-11-25T00:00:00Z', mergedAt: '', mergeable: 'mergeable', reviewDecision: 'changes_requested',
    labels: ['Bug'],
    checks: [
      { name: 'CI / Build', state: 'success', url: `${repo.url}/actions/runs/2?check_suite_focus=true` },
      { name: 'Windows', state: 'failure', url: '' },
      { name: 'Coverage', state: 'pending', url: '' },
    ],
    files: [{ path: 'src/ 带空格.js', additions: 13, deletions: 2 }],
    commits: [{ oid: 'bbbbbbb', headline: 'Fix issue', author: 'Ada', date: '2026-11-26T00:00:00Z' }],
    timeline: [
      { kind: 'review', author: 'reviewer', body: 'Please add a check', state: 'changes_requested', createdAt: '2026-11-25T00:00:00Z',
        markdown: [{ type: 'paragraph', children: [{ type: 'text', value: 'Please add a check' }] }] },
      { kind: 'comment', author: 'contributor', body: 'Updated the patch', state: '', createdAt: '2026-11-27T00:00:00Z',
        markdown: [{ type: 'paragraph', children: [{ type: 'text', value: 'Updated the patch' }] }] },
    ],
  });
  assert.deepEqual(calls.map(({ args }) => args.slice(0, 5)), [
    ['repo', 'view', '--json', 'nameWithOwner,defaultBranchRef,url,isFork'],
    ['pr', 'view', '12', '--repo=github.com/Tools/Workspace', '--json'],
  ]);
  assert.match(calls[1].args[5], /statusCheckRollup,files,commits,comments,reviews$/);
  assert.equal(calls[1].args.length, 6);
  assert.equal(calls[1].maxStdoutBytes, 2 * 1024 * 1024);
});

test('linked pull reads enforce repository ownership and return a bounded unchanged diff', async () => {
  const patch = '\ndiff --git a/old.js b/old.js\n+你好\n';
  const oversized = `x${'汉'.repeat(2 * 1024 * 1024)}`;
  const { github, calls } = fixture(args => {
    if (args[0] === 'repo') return repo;
    if (args[1] === 'view') return pull(20, { url: 'https://github.com/other/repo/pull/20' });
    assert.deepEqual(args, ['pr', 'diff', args[2], '--repo=github.com/Tools/Workspace', '--color=never']);
    return args[2] === '13' ? oversized : patch;
  });
  const foreign = 'https://github.com/someone/else/pull/12';
  await assert.rejects(github.readPullDetails(cwd, foreign), /不属于当前项目/);
  await assert.rejects(github.readPullDiff(cwd, foreign), /不属于当前项目/);
  assert.ok(calls.every(({ args }) => args[0] === 'repo'));
  await assert.rejects(github.readPullDetails(cwd, `${repo.url}/pull/20`), /无法确认.*#20/);
  assert.deepEqual(await github.readPullDiff(cwd, `${repo.url}/pull/12`), { patch, truncated: false });
  const excerpt = await github.readPullDiff(cwd, `${repo.url}/pull/13`);
  assert.equal(excerpt.truncated, true);
  assert.match(excerpt.patch, /^x汉+$/);
  assert.equal(Buffer.byteLength(excerpt.patch), 2 * 1024 * 1024 - 1);
  assert.equal(calls.at(-1).timeoutMs, 60_000);
});

test('bounded command capture joins split UTF-8 and reports only actual overflow', async () => {
  const source = Buffer.from('a雪中b');
  const runCommand = createRunCommand({ spawnFn: () => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter() });
    queueMicrotask(() => {
      child.stdout.emit('data', source.subarray(0, 2));
      child.stdout.emit('data', source.subarray(2, 6));
      child.stdout.emit('data', source.subarray(6));
      child.emit('close', 0);
    });
    return child;
  } });
  const complete = await runCommand(process.execPath, [], { maxStdoutBytes: source.length });
  assert.equal(complete.stdout, 'a雪中b');
  assert.equal(complete.stdoutTruncated, false);
  const cut = await runCommand(process.execPath, [], { maxStdoutBytes: 6 });
  assert.equal(cut.stdout, 'a雪');
  assert.equal(cut.stdoutTruncated, true);
  assert.equal('stdoutTruncated' in await runCommand(process.execPath), false);
});

test('linked GitHub states read valid peers from partial responses and reject mismatched links', async () => {
  const { github, calls } = fixture(args => {
    if (args[0] === 'repo') return repo;
    assert.deepEqual(args.slice(0, 5), ['api', 'graphql', '--hostname=github.com', '--raw-field=owner=Tools', '--raw-field=name=Workspace']);
    assert.match(args[5], /^--raw-field=query=query\(/);
    return { code: 1, stdout: JSON.stringify({ data: { repository: {
      n2: { ...issue(2, { title: 'Resolved issue', state: 'CLOSED' }), __typename: 'Issue' },
      n3: { ...pull(3, { state: 'MERGED' }), __typename: 'PullRequest' },
      n4: { ...pull(4, { isDraft: true }), __typename: 'PullRequest' },
      n5: null,
      n6: { ...issue(6), __typename: 'Issue' },
      n7: { ...issue(7, { url: 'https://github.com/other/repo/issues/7' }), __typename: 'Issue' },
      n8: { ...issue(80), __typename: 'Issue' },
    } }, errors: [{ message: 'synthetic-failure' }] }) };
  });
  const links = [
    { kind: 'issue', ...issue(2) }, { kind: 'issue', ...issue(2) }, { kind: 'pull', ...pull(3) }, { kind: 'pull', ...pull(4) },
    { kind: 'issue', ...issue(5) }, { kind: 'pull', ...pull(6) }, { kind: 'issue', ...issue(7) }, { kind: 'issue', ...issue(8) },
    { kind: 'issue', ...issue(9, { url: 'https://github.com/other/repo/issues/9' }) },
    { kind: 'pull', ...pull(10, { url: `${repo.url}/issues/10` }) },
  ];
  assert.deepEqual(await github.readLinkStates(cwd, links), [
    { kind: 'issue', number: 2, title: 'Resolved issue', state: 'closed', url: `${repo.url}/issues/2`, updatedAt: '2026-11-27T00:00:00Z' },
    { kind: 'pull', number: 3, title: 'Pull request 3', state: 'merged', url: `${repo.url}/pull/3`, updatedAt: '2026-11-27T00:00:00Z' },
    { kind: 'pull', number: 4, title: 'Pull request 4', state: 'draft', url: `${repo.url}/pull/4`, updatedAt: '2026-11-27T00:00:00Z' },
  ]);
  assert.deepEqual([...calls[1].args[5].matchAll(/n(\d+): issueOrPullRequest/g)].map(match => Number(match[1])), [2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(await github.readLinkStates(cwd, [{ kind: 'pull', number: 'not-a-number', url: repo.url }]), []);
  assert.equal(calls.length, 2, 'invalid candidates do not start a process');
});

test('linked GitHub state queries cap batches and isolate failed batches', async () => {
  const { github, calls } = fixture(args => {
    if (args[0] === 'repo') return repo;
    const numbers = [...args[5].matchAll(/n(\d+): issueOrPullRequest/g)].map(match => Number(match[1]));
    if (numbers[0] === 26) return { code: 1, stderr: 'synthetic-failure' };
    return { data: { repository: Object.fromEntries(numbers.map(number => [`n${number}`, { ...issue(number), __typename: 'Issue' }])) } };
  });
  const links = Array.from({ length: 101 }, (_, index) => ({ kind: 'issue', ...issue(index + 1) }));
  const states = await github.readLinkStates(cwd, links);
  assert.equal(calls.length, 5, 'one repository check and four bounded batches');
  assert.equal(states.length, 75);
  assert.deepEqual(states.map(state => state.number), links.filter(({ number }) => number <= 100 && (number < 26 || number > 50)).map(link => link.number));
  await assert.rejects(github.readLinkStates(cwd, [links[25]]), error => error.code === 'AGENT_HUB_INVALID' && !error.message.includes('synthetic-failure'));
});
