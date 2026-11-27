import path from 'node:path';
import { createRunCommand } from './detect.js';
import { findInDirectories, searchDirectories } from './launch.js';

const ISSUE_LIMIT = 50;
const PULL_LIMIT = 10;
const LINK_LIMIT = 100;
const LINK_BATCH_SIZE = 25;
const ISSUE_BODY_LIMIT = 16 * 1024;
const TIMEOUT_MS = 30_000;
const NO_REPOSITORY = '此项目没有可读取的 GitHub 远程仓库。';
const NOT_AUTHENTICATED = '当前 GitHub CLI 登录不可用。';
const NO_CLI = '未找到 GitHub CLI（gh）。';
const UNEXPECTED = 'GitHub CLI 返回了无法读取的数据。';
const REMOTE_FAILURE = '无法读取此项目的 GitHub 数据。';
const ISSUE_FIELDS = 'number,title,state,url,labels,assignees,updatedAt';
const PULL_FIELDS = 'number,title,state,isDraft,url,author,updatedAt';
// Preserve the original's 50-issue list without overflowing the shared runner's
// output buffer. Issue bodies and full titles are read individually on import.
const ISSUE_LIST_JQ = 'if (tojson | utf8bytelength) < 60000 then . else map({number, title:(.title[:140]), state, url:(.url[:350]), updatedAt, labels:(.labels[:3] | map({name:(.name[:14])})), assignees:(.assignees[:2] | map({login:(.login[:30])}))}) end';
const ISSUE_VIEW_JQ = '(.body) |= ((. // "")[:16384] | if (tojson | utf8bytelength) > 45000 then .[:8000] else . end)';

const failure = (message) => Object.assign(new Error(message), { code: 'AGENT_HUB_INVALID' });
const textOf = (value) => typeof value === 'string' ? value.trim() : '';
const field = (value, max) => Array.from(textOf(value)).slice(0, max).join('');

function issueBody(value) {
  const source = Buffer.from(textOf(value), 'utf8');
  if (source.length <= ISSUE_BODY_LIMIT) return source.toString('utf8');
  let end = ISSUE_BODY_LIMIT;
  while ((source[end] & 0xc0) === 0x80) end -= 1;
  return source.subarray(0, end).toString('utf8').trimEnd();
}

function secureUrl(value) {
  try {
    const url = new URL(textOf(value));
    return url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.search && !url.hash ? url : null;
  } catch {
    return null;
  }
}

function readJson(output) {
  try { return JSON.parse(output); }
  catch { throw failure(UNEXPECTED); }
}

function repositoryLink(value, repo, kind, number) {
  const link = secureUrl(value);
  if (!link) return null;
  const base = new URL(repo.url);
  const expectedPath = `${base.pathname}/${kind === 'issue' ? 'issues' : 'pull'}/${number}`;
  return link.origin === base.origin && link.pathname.toLowerCase() === expectedPath.toLowerCase() ? link : null;
}

function asLinkState(value, repo, kind) {
  const number = value?.number;
  const title = field(value?.title, 200);
  const state = textOf(value?.state).toLowerCase();
  if (!Number.isSafeInteger(number) || number <= 0 || !title || !['open', 'closed', ...(kind === 'pull' ? ['merged'] : [])].includes(state)) return null;
  const link = repositoryLink(value?.url, repo, kind, number);
  if (!link) return null;
  return { number, title, state: kind === 'pull' && state === 'open' && value.isDraft === true ? 'draft' : state,
    url: link.href, updatedAt: field(value.updatedAt, 50) };
}

function asIssue(value, repo, withBody = false) {
  const state = asLinkState(value, repo, 'issue');
  if (state?.state !== 'open') return null;
  const names = (rows, key) => Array.isArray(rows) ? rows.slice(0, 20).map(item => field(item?.[key], 100)).filter(Boolean) : [];
  return { ...state, body: withBody ? issueBody(value.body) : '', labels: names(value.labels, 'name'), assignees: names(value.assignees, 'login') };
}

function pullReference(reference) {
  const invalid = () => failure('请输入有效的 Pull Request 编号或 GitHub 链接。');
  const input = typeof reference === 'number' ? String(reference) : textOf(reference);
  if (!input || Buffer.byteLength(input, 'utf8') > 512 || /[\u0000-\u001f\u007f\\]/.test(input)) throw invalid();
  if (/^#?\d+$/.test(input)) {
    const number = Number(input.replace(/^#/, ''));
    if (Number.isSafeInteger(number) && number > 0) return { number, repositoryUrl: null };
    throw invalid();
  }
  let url;
  try { url = new URL(input); }
  catch { throw invalid(); }
  const match = /^(\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)(?:\/.*)?$/i.exec(url.pathname);
  const number = Number(match?.[2]);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !Number.isSafeInteger(number) || number <= 0) throw invalid();
  return { number, repositoryUrl: new URL(match[1], url.origin) };
}

function asPullRequest(value, repo) {
  const state = asLinkState(value, repo, 'pull');
  return state ? { ...state, author: field(value.author?.login, 100) } : null;
}

function graphqlRepository(output) {
  try {
    const repository = JSON.parse(output)?.data?.repository;
    return repository && typeof repository === 'object' && !Array.isArray(repository) ? repository : null;
  } catch { return null; }
}

function checkedFilter(value, limit, message) {
  const text = textOf(value);
  if (Buffer.byteLength(text, 'utf8') > limit || text.includes('\0')) throw failure(message);
  return text;
}

/** Read-only GitHub adapter for an already-authorized board checkout. */
export function createBoardGithub({ runCommand = createRunCommand(), env = process.env, findProgram } = {}) {
  const directories = searchDirectories({ env });
  if (process.platform === 'win32' && path.isAbsolute(env.ProgramFiles ?? '')) {
    directories.push(path.join(env.ProgramFiles, 'GitHub CLI'));
  }
  const dirs = [...new Set(directories.filter((directory) => path.isAbsolute(directory)))];
  const program = () => {
    if (findProgram) return findProgram();
    // A checkout must never supply a relative executable, or a shell shim on Windows.
    for (const directory of dirs) {
      const found = findInDirectories('gh', [directory]);
      if (found && (process.platform !== 'win32' || /\.exe$/i.test(found))) return found;
    }
    return null;
  };
  const hostEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
    !/^(?:PATH|GH_HOST|GH_REPO|GH_FORCE_TTY|GH_DEBUG|GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR|GIT_INDEX_FILE|GIT_CONFIG|GIT_CONFIG_COUNT|GIT_CONFIG_PARAMETERS|GH_PROMPT_DISABLED|GH_NO_UPDATE_NOTIFIER|GH_NO_EXTENSION_UPDATE_NOTIFIER|GH_PAGER|NO_COLOR|CLICOLOR)$/i.test(key)));
  Object.assign(hostEnv, { PATH: dirs.join(path.delimiter), GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1',
    GH_NO_EXTENSION_UPDATE_NOTIFIER: '1', GH_PAGER: 'cat', NO_COLOR: '1', CLICOLOR: '0' });

  async function gh(cwd, args, timeoutMs = TIMEOUT_MS, acceptPartial) {
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || cwd.includes('\0')) throw failure(NO_REPOSITORY);
    const executable = program();
    if (!executable || !path.isAbsolute(executable)) throw failure(NO_CLI);
    let outcome;
    try { outcome = await runCommand(executable, args, { cwd, env: hostEnv, timeoutMs }); }
    catch { throw failure(REMOTE_FAILURE); }
    if (outcome?.code === 0 && !outcome.timedOut) return outcome.stdout ?? '';
    if (outcome?.timedOut) throw failure('读取 GitHub 数据超时。');
    // A deleted or transferred issue can make gh exit nonzero while data for
    // the other aliases is still available. Only the GraphQL reader opts in.
    if (acceptPartial?.(outcome?.stdout)) return outcome.stdout;
    // stderr may contain a private remote URL or account details. Recognize
    // known errors locally and never pass the original process output on.
    const stderr = String(outcome?.stderr ?? '');
    if (args[0] === 'auth' || /gh auth login|authentication required|not logged|bad credentials/i.test(stderr)) throw failure(NOT_AUTHENTICATED);
    if (/no git remote|not a git repository|none of the git remotes|unable to determine base repository|could not determine/i.test(stderr)) {
      throw failure(NO_REPOSITORY);
    }
    if (args[0] === '--version' && outcome?.code == null) throw failure(NO_CLI);
    throw failure(REMOTE_FAILURE);
  }

  async function repository(cwd) {
    const value = readJson(await gh(cwd, ['repo', 'view', '--json', 'nameWithOwner,defaultBranchRef,url']));
    const nameWithOwner = textOf(value?.nameWithOwner);
    const link = secureUrl(value?.url);
    if (!link || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(nameWithOwner)
      || link.pathname.replace(/\/$/, '').toLowerCase() !== `/${nameWithOwner.toLowerCase()}`) throw failure(NO_REPOSITORY);
    link.pathname = `/${nameWithOwner}`;
    return { nameWithOwner, defaultBranch: field(value?.defaultBranchRef?.name, 255) || 'main', url: link.href };
  }

  const repoArgument = (repo) => `--repo=${new URL(repo.url).hostname}/${repo.nameWithOwner}`;

  return {
    async status(cwd) {
      const state = { installed: false, version: '', authenticated: false, repo: null, error: null };
      try {
        const banner = await gh(cwd, ['--version'], 10_000);
        state.installed = true;
        state.version = /^gh version ([0-9][A-Za-z0-9+.-]*)/m.exec(banner)?.[1] ?? '';
        await gh(cwd, ['auth', 'status'], 20_000);
        state.authenticated = true;
        state.repo = await repository(cwd);
      } catch (error) {
        state.error = error.message;
      }
      return state;
    },

    async list(cwd, { mine = false, label, query, repoUrl } = {}) {
      const labelText = checkedFilter(label, 100, '请缩短标签筛选条件。');
      const searchText = checkedFilter(query, 200, '请缩短 GitHub 搜索内容。');
      const repo = await repository(cwd);
      if (repoUrl !== undefined && repoUrl !== repo.url) throw failure('项目的 GitHub 仓库已更改，请重新打开导入面板。');
      const args = ['issue', 'list', repoArgument(repo), '--state', 'open', '--limit', String(ISSUE_LIMIT), '--json', ISSUE_FIELDS, '--jq', ISSUE_LIST_JQ];
      if (mine === true) args.push('--assignee=@me');
      if (labelText) args.push(`--label=${labelText}`);
      if (searchText) args.push(`--search=${searchText}`);
      const values = readJson(await gh(cwd, args));
      if (!Array.isArray(values)) throw failure(UNEXPECTED);
      const issues = new Map();
      for (const value of values.slice(0, ISSUE_LIMIT)) {
        const issue = asIssue(value, repo);
        if (issue && !issues.has(issue.number)) issues.set(issue.number, issue);
      }
      return [...issues.values()];
    },

    async read(cwd, numbers, { repoUrl } = {}) {
      if (!Array.isArray(numbers) || !numbers.length || numbers.length > ISSUE_LIMIT || numbers.some(number => !Number.isSafeInteger(number) || number <= 0)) {
        throw failure('请选择 1 至 50 条有效的 GitHub Issue。');
      }
      const repo = await repository(cwd);
      if (repoUrl !== undefined && repoUrl !== repo.url) throw failure('项目的 GitHub 仓库已更改，请重新打开导入面板。');
      const selected = [...new Set(numbers)];
      const result = [];
      const readIssue = async number => {
        const args = ['issue', 'view', String(number), repoArgument(repo), '--json', `${ISSUE_FIELDS},body`, '--jq', ISSUE_VIEW_JQ];
        const issue = asIssue(readJson(await gh(cwd, args)), repo, true);
        if (!issue || issue.number !== number) throw failure(`Issue #${number} 已关闭或不再属于此项目。`);
        return issue;
      };
      for (let index = 0; index < selected.length; index += 5) {
        result.push(...await Promise.all(selected.slice(index, index + 5).map(readIssue)));
      }
      return result;
    },

    async listPullRequests(cwd, { repoUrl } = {}) {
      const repo = await repository(cwd);
      if (repoUrl !== undefined && repoUrl !== repo.url) throw failure('项目的 GitHub 仓库已更改，请重新打开关联面板。');
      const args = ['pr', 'list', repoArgument(repo), '--state', 'open', '--limit', String(PULL_LIMIT), '--json', PULL_FIELDS];
      const values = readJson(await gh(cwd, args));
      if (!Array.isArray(values)) throw failure(UNEXPECTED);
      const pulls = new Map();
      for (const value of values.slice(0, PULL_LIMIT)) {
        const pull = asPullRequest(value, repo);
        if (pull && ['open', 'draft'].includes(pull.state) && !pulls.has(pull.number)) pulls.set(pull.number, pull);
      }
      return [...pulls.values()];
    },

    async readPullRequest(cwd, reference, { repoUrl } = {}) {
      const { number, repositoryUrl } = pullReference(reference);
      const repo = await repository(cwd);
      if (repoUrl !== undefined && repoUrl !== repo.url) throw failure('项目的 GitHub 仓库已更改，请重新打开关联面板。');
      const base = new URL(repo.url);
      if (repositoryUrl && (repositoryUrl.origin !== base.origin || repositoryUrl.pathname.toLowerCase() !== base.pathname.toLowerCase())) {
        throw failure('这个 Pull Request 不属于当前项目的 GitHub 仓库。');
      }
      const args = ['pr', 'view', String(number), repoArgument(repo), '--json', PULL_FIELDS];
      const pull = asPullRequest(readJson(await gh(cwd, args)), repo);
      if (!pull || pull.number !== number) throw failure(`无法确认 Pull Request #${number} 属于当前项目。`);
      return pull;
    },

    async readLinkStates(cwd, links) {
      const candidates = Array.isArray(links) ? links.filter(link => ['issue', 'pull'].includes(link?.kind)
        && Number.isSafeInteger(link.number) && link.number > 0 && secureUrl(link.url)) : [];
      if (!candidates.length) return [];
      const repo = await repository(cwd);
      const kinds = new Map();
      for (const { kind, number, url } of candidates) {
        if (!repositoryLink(url, repo, kind, number)) continue;
        if (!kinds.has(number) && kinds.size >= LINK_LIMIT) continue;
        if (!kinds.has(number)) kinds.set(number, new Set());
        kinds.get(number).add(kind);
      }
      if (!kinds.size) return [];

      const [owner, name] = repo.nameWithOwner.split('/');
      const hostname = new URL(repo.url).hostname;
      const numbers = [...kinds.keys()];
      const batches = [];
      for (let index = 0; index < numbers.length; index += LINK_BATCH_SIZE) batches.push(numbers.slice(index, index + LINK_BATCH_SIZE));
      const reads = await Promise.allSettled(batches.map(async batch => {
        const fields = batch.map(number => `n${number}: issueOrPullRequest(number: ${number}) { __typename ... on Issue { number title state url updatedAt } ... on PullRequest { number title state url isDraft updatedAt } }`).join(' ');
        const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`;
        const args = ['api', 'graphql', `--hostname=${hostname}`, `--raw-field=owner=${owner}`, `--raw-field=name=${name}`, `--raw-field=query=${query}`];
        const result = graphqlRepository(await gh(cwd, args, TIMEOUT_MS, graphqlRepository));
        if (!result) throw failure(UNEXPECTED);
        return batch.flatMap(number => {
          const value = result[`n${number}`];
          const kind = value?.__typename === 'Issue' ? 'issue' : value?.__typename === 'PullRequest' ? 'pull' : null;
          if (!kind || !kinds.get(number).has(kind) || value.number !== number) return [];
          const state = asLinkState(value, repo, kind);
          return state ? [{ kind, ...state }] : [];
        });
      }));
      const successful = reads.filter(read => read.status === 'fulfilled');
      if (!successful.length) throw reads[0].reason;
      return successful.flatMap(read => read.value);
    },
  };
}
