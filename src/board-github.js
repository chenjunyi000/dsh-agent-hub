import { mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRunCommand } from './detect.js';
import { findInDirectories, searchDirectories } from './launch.js';
import { parsePullMarkdown } from './pr-markdown.js';

const ISSUE_LIMIT = 50;
const PULL_LIMIT = 10;
const PROJECT_PULL_LIMIT = 50;
const LINK_LIMIT = 100;
const LINK_BATCH_SIZE = 25;
const ISSUE_BODY_LIMIT = 16 * 1024;
const PULL_BODY_LIMIT = 64 * 1024;
const PULL_COMMENT_LIMIT = 16 * 1024;
const PULL_OUTPUT_LIMIT = 2 * 1024 * 1024;
const ACTION_RUN_LIMIT = 50;
const ACTION_DETAIL_LIMIT = 100;
const ACTION_STEP_LIMIT = 200;
const ACTION_ATTEMPTS_LIMIT = 5;
const ACTION_SUMMARY_LIMIT = 8 * 1024;
const ACTION_OUTPUT_LIMIT = 2 * 1024 * 1024;
const TIMEOUT_MS = 30_000;
const PUSH_TIMEOUT_MS = 180_000;
const PULL_COMMAND_TIMEOUT_MS = 60_000;
const NO_REPOSITORY = '此项目没有可读取的 GitHub 远程仓库。';
const NOT_AUTHENTICATED = '当前 GitHub CLI 登录不可用。';
const NO_CLI = '未找到 GitHub CLI（gh）。';
const UNEXPECTED = 'GitHub CLI 返回了无法读取的数据。';
const REMOTE_FAILURE = '无法读取此项目的 GitHub 数据。';
const ISSUE_FIELDS = 'number,title,state,url,labels,assignees,updatedAt';
const PULL_FIELDS = 'number,title,state,isDraft,url,author,updatedAt';
const PROJECT_PULL_FIELDS = PULL_FIELDS + ',headRefName,baseRefName,reviewDecision,statusCheckRollup,additions,deletions,labels';
const PULL_DETAIL_FIELDS = PULL_FIELDS + ',body,baseRefName,headRefName,additions,deletions,changedFiles,createdAt,mergedAt,mergeable,reviewDecision,labels,statusCheckRollup,files,commits,comments,reviews';
const PULL_MERGE_FIELDS = PULL_FIELDS + ',mergeable,headRefOid';
const PULL_DETECT_FIELDS = PULL_FIELDS + ',headRefName,createdAt';
const PULL_DETECT_LIMIT = 3;
const PULL_TURN_SLACK_MS = 60_000;
export const PULL_MERGE_METHODS = Object.freeze(['squash', 'merge', 'rebase']);
// Preserve the original's 50-issue list without overflowing the shared runner's
// output buffer. Issue bodies and full titles are read individually on import.
const ISSUE_LIST_JQ = 'if (tojson | utf8bytelength) < 60000 then . else map({number, title:(.title[:140]), state, url:(.url[:350]), updatedAt, labels:(.labels[:3] | map({name:(.name[:14])})), assignees:(.assignees[:2] | map({login:(.login[:30])}))}) end';
const ISSUE_VIEW_JQ = '(.body) |= ((. // "")[:16384] | if (tojson | utf8bytelength) > 45000 then .[:8000] else . end)';

const failure = (message) => Object.assign(new Error(message), { code: 'AGENT_HUB_INVALID' });
const textOf = (value) => typeof value === 'string' ? value.trim() : '';
const field = (value, max) => Array.from(textOf(value)).slice(0, max).join('');

function excerpt(value, maxBytes) {
  const text = typeof value === 'string' ? value : '';
  const source = Buffer.from(text, 'utf8');
  if (source.length <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  while ((source[end] & 0xc0) === 0x80) end -= 1;
  return { text: source.subarray(0, end).toString('utf8'), truncated: true };
}

function issueBody(value) {
  return excerpt(textOf(value), ISSUE_BODY_LIMIT).text.trimEnd();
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
  const title = field(value?.title, kind === 'pull' ? 256 : 200);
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

function actionId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function actionState(value) {
  const status = textOf(value?.status).toLowerCase();
  const conclusion = textOf(value?.conclusion).toLowerCase();
  if (status === 'in_progress') return 'in_progress';
  if (status !== 'completed') return 'queued';
  if (['success', 'neutral', 'skipped'].includes(conclusion)) return 'passed';
  if (conclusion === 'cancelled') return 'cancelled';
  return conclusion === 'startup_failure' ? 'not_started' : 'failed';
}

function actionLink(value, repo, paths) {
  const link = secureUrl(value);
  const base = new URL(repo.url);
  return link?.origin === base.origin && paths.some(suffix => link.pathname.toLowerCase() === (base.pathname + suffix).toLowerCase())
    ? link.href : '';
}

function asActionRun(value, repo) {
  const id = value?.id;
  if (!actionId(id)) return null;
  const url = actionLink(value.html_url, repo, ['/actions/runs/' + id]);
  if (!url) return null;
  const pulls = Array.isArray(value.pull_requests) ? value.pull_requests.map(pull => pull?.number).filter(actionId) : [];
  return {
    id, url, workflow: field(value.name, 256), title: field(value.display_title, 512), branch: field(value.head_branch, 256),
    event: field(value.event, 64), state: actionState(value), createdAt: field(value.created_at, 50),
    startedAt: field(value.run_started_at, 50), updatedAt: field(value.updated_at, 50),
    attempt: actionId(value.run_attempt) ? value.run_attempt : 1, pulls: [...new Set(pulls)].slice(0, ACTION_RUN_LIMIT),
  };
}

function actionHead(ref, repository, sha) {
  const name = textOf(repository?.full_name);
  return {
    ref: textOf(ref),
    id: actionId(repository?.id) ? repository.id : null,
    name: /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(name) ? name.toLowerCase() : '',
    sha: /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(textOf(sha)) ? sha.trim().toLowerCase() : '',
  };
}

function inferredActionPull(row, candidates) {
  const run = actionHead(row.head_branch, row.head_repository, row.head_sha);
  const createdAt = Date.parse(textOf(row.created_at));
  const matches = candidates.filter(candidate => {
    if (candidate.head.ref !== run.ref || (Number.isFinite(createdAt) && candidate.createdAt > createdAt)) return false;
    if (run.id && candidate.head.id) return run.id === candidate.head.id;
    if (run.name) return run.name === candidate.head.name;
    return !run.id;
  });
  const exact = run.sha ? matches.filter(candidate => candidate.head.sha === run.sha) : [];
  if (exact.length === 1) return exact[0].number;
  if (matches.length !== 1) return null;
  const match = matches[0];
  // A known source repository permits older commits on its branch. If the
  // source was omitted, a different known SHA is evidence against the match.
  return run.id || run.name || !run.sha || !match.head.sha ? match.number : null;
}

function asActionJob(value, repo, runId) {
  const id = value?.id;
  if (!actionId(id) || (value.run_id != null && value.run_id !== runId)) return null;
  const timing = row => ({ name: field(row?.name, 256), state: actionState(row),
    startedAt: field(row?.started_at, 50), completedAt: field(row?.completed_at, 50) });
  const steps = Array.isArray(value.steps) ? value.steps.slice(0, ACTION_STEP_LIMIT).map(timing) : [];
  const url = actionLink(value.html_url, repo, ['/actions/runs/' + runId + '/job/' + id, '/runs/' + runId + '/jobs/' + id]);
  return { id, url, ...timing(value), steps };
}

function actionRows(value, key) {
  const rows = value?.[key];
  if (!Array.isArray(rows)) throw failure(UNEXPECTED);
  return rows;
}

function actionCheckId(value, repo) {
  const link = secureUrl(value.check_run_url);
  const base = new URL(repo.url);
  const standard = base.hostname === 'github.com';
  const origin = standard ? 'https://api.github.com' : base.origin;
  const prefix = (standard ? '' : '/api/v3') + '/repos/' + repo.nameWithOwner.toLowerCase() + '/check-runs/';
  if (link?.origin !== origin || !link.pathname.toLowerCase().startsWith(prefix)) return value.id;
  const tail = link.pathname.slice(prefix.length);
  const id = Number(tail);
  return /^\d+$/.test(tail) && actionId(id) ? id : value.id;
}

function actionJobs(response, repo, runId) {
  const rows = actionRows(response, 'jobs');
  const entries = rows.slice(0, ACTION_DETAIL_LIMIT).flatMap(row => {
    const job = asActionJob(row, repo, runId);
    const sha = textOf(row?.head_sha);
    return job ? [{ job, checkId: actionCheckId(row, repo), attempt: actionId(row.run_attempt) ? row.run_attempt : 0,
      sha: /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sha) ? sha : '' }] : [];
  });
  return { entries, truncated: rows.length > ACTION_DETAIL_LIMIT || response.total_count > rows.length
    || rows.slice(0, ACTION_DETAIL_LIMIT).some(row => row?.steps?.length > ACTION_STEP_LIMIT) };
}

function asActionAttempt(value, repo, runId, attempt) {
  if (!value || (value.id != null && value.id !== runId)
    || (value.run_attempt != null && value.run_attempt !== attempt) || !textOf(value.status)) throw failure(UNEXPECTED);
  const runPath = '/actions/runs/' + runId;
  const attemptPath = runPath + '/attempts/' + attempt;
  const explicit = actionLink(value.html_url, repo, [attemptPath]);
  const url = explicit || (actionLink(value.html_url, repo, [runPath]) ? repo.url + attemptPath : '');
  return { attempt, url, state: actionState(value),
    startedAt: field(value.run_started_at, 50), updatedAt: field(value.updated_at, 50) };
}

function actionSummaries(response, entries) {
  const ids = new Set(entries.map(entry => entry.checkId));
  const summaries = new Map();
  for (const check of actionRows(response, 'check_runs').slice(0, ACTION_DETAIL_LIMIT)) {
    if (!ids.has(check?.id) || summaries.has(check.id)) continue;
    const value = [textOf(check.output?.summary), textOf(check.output?.text)].filter(Boolean).join('\n\n');
    if (!value) continue;
    const { text, truncated } = excerpt(value, ACTION_SUMMARY_LIMIT);
    summaries.set(check.id, truncated ? text + '\n\n…' : text);
  }
  return summaries;
}

function* turnPullMentions(messages) {
  // Also accept the host/path form used by terminal output and reference labels.
  // The left boundary avoids treating a host, path, or query fragment as a PR URL.
  const mention = /(?<![\w./@%?=\\:+-])(?:https:\/\/)?([a-z0-9.-]+)\/([a-z0-9_.-]+\/[a-z0-9_.-]+)\/pull\/(\d+)(?=$|[/?#\s)\]}>.,;:!"'\x60])/gi;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (typeof messages[index] !== 'string') continue;
    for (const [, hostname, nameWithOwner, digits] of Array.from(messages[index].matchAll(mention)).reverse()) {
      const number = Number(digits);
      if (Number.isSafeInteger(number) && number > 0) yield { hostname, nameWithOwner, number };
    }
  }
}

function pullBelongsToTurn(value, branch, startedAt) {
  if (branch && textOf(value.headRefName) === branch) return true;
  const created = textOf(value.createdAt);
  return /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/i.test(created)
    && Date.parse(created) >= startedAt - PULL_TURN_SLACK_MS;
}

function checkUrl(value) {
  try {
    const url = new URL(textOf(value));
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : '';
  } catch { return ''; }
}

function asPullCheck(value) {
  const status = textOf(value?.state).toLowerCase();
  if (value?.__typename === 'StatusContext') {
    const state = status === 'success' ? 'success' : ['failure', 'error'].includes(status) ? 'failure' : 'pending';
    return { name: field(value.context, 256), state, url: checkUrl(value.targetUrl) };
  }
  const conclusion = textOf(value?.conclusion).toLowerCase();
  let state = 'pending';
  if (textOf(value?.status).toLowerCase() === 'completed') {
    if (['success', 'skipped'].includes(conclusion)) state = conclusion;
    else if (['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure'].includes(conclusion)) state = 'failure';
    else state = 'neutral';
  }
  const workflow = field(value?.workflowName, 256);
  const job = field(value?.name, 256);
  return { name: workflow && workflow !== job ? `${workflow} / ${job}` : job, state, url: checkUrl(value?.detailsUrl) };
}

function asProjectPull(value, pull) {
  const count = (number) => Number.isSafeInteger(number) && number >= 0 ? number : 0;
  const states = Array.isArray(value.statusCheckRollup) ? value.statusCheckRollup.map(check => asPullCheck(check).state) : [];
  const checks = states.includes('failure') ? 'failing' : states.includes('pending') ? 'pending' : states.length ? 'passing' : 'none';
  return {
    ...pull,
    head: field(value.headRefName, 256), base: field(value.baseRefName, 256),
    review: textOf(value.reviewDecision).toLowerCase(), checks,
    additions: count(value.additions), deletions: count(value.deletions),
    labels: Array.isArray(value.labels) ? value.labels.slice(0, 20).map(label => field(label?.name, 100)).filter(Boolean) : [],
  };
}

function asPullComment(value, kind, dateKey) {
  const { text, truncated } = excerpt(textOf(value?.body), PULL_COMMENT_LIMIT);
  return {
    kind, author: field(value?.author?.login, 100), body: truncated ? `${text}\n\n[…]` : text,
    state: kind === 'review' ? textOf(value?.state).toLowerCase() : '', createdAt: field(value?.[dateKey], 50),
  };
}

function asPullDetails(value, pull) {
  const rows = (key) => Array.isArray(value[key]) ? value[key] : [];
  const count = (number) => Number.isSafeInteger(number) && number >= 0 ? number : 0;
  const body = excerpt(textOf(value.body), PULL_BODY_LIMIT);
  const activity = [
    ...rows('comments').map(comment => asPullComment(comment, 'comment', 'createdAt')),
    ...rows('reviews').map(review => asPullComment(review, 'review', 'submittedAt'))
      .filter(review => review.body || review.state !== 'commented'),
  ].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const files = rows('files').map(file => ({
    path: typeof file?.path === 'string' ? file.path : '', additions: count(file?.additions), deletions: count(file?.deletions),
  })).filter(file => file.path);
  const commits = rows('commits');
  return {
    ...pull, body: body.text, bodyMarkdown: parsePullMarkdown(body.text, pull.url), bodyTruncated: body.truncated,
    truncated: activity.length > 60 || commits.length > 100 || files.length < count(value.changedFiles),
    base: field(value.baseRefName, 256), head: field(value.headRefName, 256),
    additions: count(value.additions), deletions: count(value.deletions), changedFiles: count(value.changedFiles),
    createdAt: field(value.createdAt, 50), mergedAt: field(value.mergedAt, 50),
    mergeable: textOf(value.mergeable).toLowerCase(), reviewDecision: textOf(value.reviewDecision).toLowerCase(),
    labels: rows('labels').map(label => field(label?.name, 100)).filter(Boolean),
    checks: rows('statusCheckRollup').map(asPullCheck),
    files,
    commits: commits.slice(-100).map(commit => ({
      oid: field(commit?.oid, 7), headline: field(commit?.messageHeadline, 512),
      author: field(commit?.authors?.[0]?.login, 100) || field(commit?.authors?.[0]?.name, 100),
      date: field(commit?.committedDate, 50),
    })),
    timeline: activity.slice(-60).map(entry => ({ ...entry, markdown: parsePullMarkdown(entry.body, pull.url) })),
  };
}

function validBranch(value) {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 200
    && !value.startsWith('-') && !value.endsWith('.') && !value.includes('..') && !value.includes('@{')
    && !/[\u0000-\u0020\u007f~^:?*\[\\]/.test(value)
    && value.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'));
}

function pushDestination(value) {
  const scp = /^git@([A-Za-z0-9.-]+):([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/.exec(value);
  if (scp) return `https://${scp[1].toLowerCase()}/${scp[2].replace(/\.git$/i, '')}`;
  try {
    const url = new URL(value);
    const native = url.protocol === 'ssh:' && url.username === 'git';
    if ((!native && (url.protocol !== 'https:' || url.username)) || url.password || url.port || url.search || url.hash
      || !/^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/?$/.test(url.pathname)) return null;
    return `https://${url.hostname}/${url.pathname.slice(1).replace(/\/$/, '').replace(/\.git$/i, '')}`;
  } catch { return null; }
}

function forkRepository(value, origin) {
  const nameWithOwner = textOf(value?.full_name);
  const link = secureUrl(value?.html_url);
  if (!link || link.origin !== origin || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(nameWithOwner)
    || link.pathname.toLowerCase() !== '/' + nameWithOwner.toLowerCase()) return null;
  link.pathname = '/' + nameWithOwner;
  return { nameWithOwner, url: link.href, defaultBranch: field(value.default_branch, 255) };
}

function forkPullRequest(value, repo, source, branch, base) {
  const origin = new URL(repo.url).origin;
  const headRepo = forkRepository(value?.head?.repo, origin);
  const baseRepo = forkRepository(value?.base?.repo, origin);
  if (headRepo?.url.toLowerCase() !== source.url.toLowerCase() || baseRepo?.url.toLowerCase() !== repo.url.toLowerCase()
    || value.head.ref !== branch || value.base.ref !== base) return null;
  return asPullRequest({
    ...value, state: value.merged === true || value.merged_at ? 'merged' : value.state, isDraft: value.draft,
    url: value.html_url, updatedAt: value.updated_at, author: value.user,
  }, repo);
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

/** GitHub adapter for an already-authorized board checkout. */
export function createBoardGithub({ runCommand = createRunCommand(), env = process.env, findProgram, findGitProgram } = {}) {
  const directories = searchDirectories({ env });
  if (process.platform === 'win32' && path.isAbsolute(env.ProgramFiles ?? '')) {
    directories.push(path.join(env.ProgramFiles, 'GitHub CLI'));
  }
  const dirs = [...new Set(directories.filter((directory) => path.isAbsolute(directory)))];
  const resolveProgram = (name, override) => {
    if (override) return override();
    // A checkout must never supply a relative executable, or a shell shim on Windows.
    for (const directory of dirs) {
      const found = findInDirectories(name, [directory]);
      if (found && (process.platform !== 'win32' || /\.exe$/i.test(found))) return found;
    }
    return null;
  };
  const hostEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
    !/^(?:PATH|GH_HOST|GH_REPO|GH_FORCE_TTY|GH_DEBUG|GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR|GIT_INDEX_FILE|GIT_CONFIG|GIT_CONFIG_COUNT|GIT_CONFIG_PARAMETERS|GIT_TERMINAL_PROMPT|GH_PROMPT_DISABLED|GH_NO_UPDATE_NOTIFIER|GH_NO_EXTENSION_UPDATE_NOTIFIER|GH_PAGER|NO_COLOR|CLICOLOR)$/i.test(key)));
  Object.assign(hostEnv, { PATH: dirs.join(path.delimiter), GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1',
    GH_NO_EXTENSION_UPDATE_NOTIFIER: '1', GH_PAGER: 'cat', NO_COLOR: '1', CLICOLOR: '0', GIT_TERMINAL_PROMPT: '0' });

  async function runGh(cwd, args, { timeoutMs = TIMEOUT_MS, acceptPartial, maxStdoutBytes, merging = false } = {}) {
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || cwd.includes('\0')) throw failure(NO_REPOSITORY);
    const executable = resolveProgram('gh', findProgram);
    if (!executable || !path.isAbsolute(executable)) throw failure(NO_CLI);
    let outcome;
    try {
      const options = { cwd, env: hostEnv, timeoutMs };
      if (maxStdoutBytes !== undefined) options.maxStdoutBytes = maxStdoutBytes;
      outcome = await runCommand(executable, args, options);
    }
    catch { throw failure(merging ? '无法执行 Pull Request 合并。' : REMOTE_FAILURE); }
    if (outcome?.code === 0 && !outcome.timedOut) return outcome;
    if (outcome?.timedOut) throw failure(merging ? 'Pull Request 合并请求超时，请刷新确认 GitHub 状态。' : '读取 GitHub 数据超时。');
    // A deleted or transferred issue can make gh exit nonzero while data for
    // the other aliases is still available. Only the GraphQL reader opts in.
    if (acceptPartial?.(outcome?.stdout)) return outcome;
    // stderr may contain a private remote URL or account details. Recognize
    // known errors locally and never pass the original process output on.
    const stderr = String(outcome?.stderr ?? '');
    if (args[0] === 'auth' || /gh auth login|authentication required|not logged|bad credentials/i.test(stderr)) throw failure(NOT_AUTHENTICATED);
    if (/no git remote|not a git repository|none of the git remotes|unable to determine base repository|could not determine/i.test(stderr)) {
      throw failure(NO_REPOSITORY);
    }
    if (args[0] === '--version' && outcome?.code == null) throw failure(NO_CLI);
    if (merging && /head (?:commit|sha|oid|branch).*(?:match|changed|modified)|head sha is out of date/i.test(stderr)) {
      throw Object.assign(new Error('Pull Request 的源分支已变更，请刷新后再试。'), { code: 'AGENT_HUB_CONFLICT' });
    }
    throw failure(merging ? 'GitHub 未能完成合并，请查看仓库的合并规则和当前 PR 状态。' : REMOTE_FAILURE);
  }

  async function gh(cwd, args, timeoutMs, acceptPartial) {
    return (await runGh(cwd, args, { timeoutMs, acceptPartial })).stdout ?? '';
  }

  async function repository(cwd) {
    const value = readJson(await gh(cwd, ['repo', 'view', '--json', 'nameWithOwner,defaultBranchRef,url,isFork']));
    const nameWithOwner = textOf(value?.nameWithOwner);
    const link = secureUrl(value?.url);
    if (!link || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(nameWithOwner)
      || link.pathname.replace(/\/$/, '').toLowerCase() !== `/${nameWithOwner.toLowerCase()}`) throw failure(NO_REPOSITORY);
    link.pathname = `/${nameWithOwner}`;
    return { nameWithOwner, defaultBranch: field(value?.defaultBranchRef?.name, 255) || 'main', url: link.href,
      ...(value.isFork === true ? { isFork: true } : {}) };
  }

  const repoArgument = (repo) => `--repo=${new URL(repo.url).hostname}/${repo.nameWithOwner}`;

  async function actionResponse(cwd, repo, endpoint) {
    const hostname = new URL(repo.url).hostname;
    const result = await runGh(cwd, ['api', '--hostname', hostname, '--method', 'GET',
      'repos/' + repo.nameWithOwner + '/' + endpoint], { maxStdoutBytes: ACTION_OUTPUT_LIMIT });
    if (result.stdoutTruncated) throw failure('GitHub Actions 响应超出读取上限。');
    return readJson(result.stdout ?? '');
  }

  async function forkRelation(cwd, repo, { inspectOrigin = false } = {}) {
    const scoped = new URL(repo.url);
    async function verify(candidate) {
      const metadata = readJson(await gh(cwd, ['api', '--hostname', scoped.hostname, '--method', 'GET', 'repos/' + candidate.nameWithOwner]));
      const source = forkRepository(metadata, scoped.origin);
      const target = forkRepository(metadata?.parent, scoped.origin);
      if (metadata?.fork !== true || !source || !target || source.url.toLowerCase() !== candidate.url.toLowerCase()
        || source.url.toLowerCase() === target.url.toLowerCase() || !validBranch(target.defaultBranch)
        || ![source.url, target.url].some(url => url.toLowerCase() === scoped.href.toLowerCase())) return null;
      return { source, target };
    }
    if (repo.isFork) {
      const preferred = await verify(repo).catch(() => null);
      if (preferred || !inspectOrigin) return preferred;
    }
    if (!inspectOrigin) return null;
    const urls = (await git(cwd, ['remote', 'get-url', '--push', '--all', 'origin']).catch(() => '')).split(/\r?\n/).filter(Boolean);
    const pushUrl = urls.length === 1 ? secureUrl(pushDestination(urls[0])) : null;
    if (pushUrl?.origin !== scoped.origin || pushUrl.href.toLowerCase() === repo.url.toLowerCase()) return null;
    return verify({ url: pushUrl.href, nameWithOwner: pushUrl.pathname.slice(1) });
  }

  async function resolvePullReference(cwd, reference, repoUrl) {
    const { number, repositoryUrl } = pullReference(reference);
    let repo = await repository(cwd);
    if (repoUrl !== undefined && repoUrl !== repo.url) {
      throw Object.assign(new Error('项目的 GitHub 仓库已更改，请重新加载 Pull Request。'), { code: 'AGENT_HUB_CONFLICT' });
    }
    if (repositoryUrl && repositoryUrl.href.toLowerCase() !== repo.url.toLowerCase()) {
      const scoped = new URL(repo.url);
      const fork = repo.isFork && repositoryUrl.origin === scoped.origin
        ? await forkRelation(cwd, repo).catch(() => null) : null;
      if (fork?.target.url.toLowerCase() !== repositoryUrl.href.toLowerCase()) {
        throw failure('这个 Pull Request 不属于当前项目的 GitHub 仓库。');
      }
      repo = fork.target;
    }
    return { number, repo };
  }

  async function readScopedPull(cwd, repo, number, fields) {
    const details = fields === PULL_DETAIL_FIELDS;
    const args = ['pr', 'view', String(number), repoArgument(repo), '--json', fields];
    const output = details ? await runGh(cwd, args, { maxStdoutBytes: PULL_OUTPUT_LIMIT }) : await runGh(cwd, args);
    if (output.stdoutTruncated) throw failure('Pull Request 详情超出读取上限。');
    const value = readJson(output.stdout ?? '');
    const pull = asPullRequest(value, repo);
    if (!pull || pull.number !== number) throw failure(`无法确认 Pull Request #${number} 属于当前项目。`);
    return { value, pull };
  }

  async function viewPull(cwd, reference, repoUrl, details = false) {
    const { number, repo } = await resolvePullReference(cwd, reference, repoUrl);
    const { value, pull } = await readScopedPull(cwd, repo, number, details ? PULL_DETAIL_FIELDS : PULL_FIELDS);
    return details ? asPullDetails(value, pull) : pull;
  }

  async function openPulls(cwd, repo, projectList = false) {
    const limit = projectList ? PROJECT_PULL_LIMIT : PULL_LIMIT;
    const fields = projectList ? PROJECT_PULL_FIELDS : PULL_FIELDS;
    const args = ['pr', 'list', repoArgument(repo), '--state', 'open', '--limit', String(limit), '--json', fields];
    const output = await runGh(cwd, args, projectList ? { maxStdoutBytes: PULL_OUTPUT_LIMIT } : {});
    if (output.stdoutTruncated) throw failure('Pull Request 列表超出读取上限。');
    const values = readJson(output.stdout ?? '');
    if (!Array.isArray(values)) throw failure(UNEXPECTED);
    const pulls = new Map();
    for (const value of values.slice(0, limit)) {
      const pull = asPullRequest(value, repo);
      if (pull && ['open', 'draft'].includes(pull.state) && !pulls.has(pull.number)) {
        pulls.set(pull.number, projectList ? asProjectPull(value, pull) : pull);
      }
    }
    return [...pulls.values()];
  }

  async function git(cwd, args, { timeoutMs = TIMEOUT_MS, missingRef = false, error = '无法读取任务检出的 Git 状态。' } = {}) {
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || cwd.includes('\0')) throw failure(NO_REPOSITORY);
    const executable = resolveProgram('git', findGitProgram);
    if (!executable || !path.isAbsolute(executable)) throw failure('未找到 Git。');
    let outcome;
    try { outcome = await runCommand(executable, args, { cwd, env: hostEnv, timeoutMs }); }
    catch { throw failure(error); }
    if (outcome?.code === 0 && !outcome.timedOut) return outcome.stdout ?? '';
    if (missingRef && outcome?.code === 1 && !outcome.timedOut) return '';
    throw failure(error);
  }

  async function checkout(cwd) {
    const branch = textOf(await git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { missingRef: true }));
    const head = textOf(await git(cwd, ['rev-parse', '--verify', 'HEAD']));
    const status = await git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    if (branch && !validBranch(branch) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(head)) throw failure('无法确认任务当前的 Git 分支与提交。');
    return { branch, head, clean: !status };
  }

  async function preparePullRequest(cwd, { includeFork = false } = {}) {
    const repo = await repository(cwd);
    const current = await checkout(cwd);
    const branches = (await git(cwd, ['for-each-ref', '--format=%(refname:short)', '--sort=-committerdate', 'refs/heads/']))
      .split(/\r?\n/).filter(validBranch).slice(0, 200);
    const prepared = { repo, ...current, branches: [...new Set([repo.defaultBranch, ...branches].filter(validBranch))] };
    if (includeFork) {
      try {
        const fork = await forkRelation(cwd, repo, { inspectOrigin: true });
        if (fork) {
          await matchingRemote(cwd, fork.source);
          const value = await actionResponse(cwd, fork.target, 'branches?per_page=100');
          if (!Array.isArray(value)) throw failure(UNEXPECTED);
          prepared.fork = { ...fork, branches: [...new Set([fork.target.defaultBranch,
            ...value.slice(0, 100).map(branch => branch?.name).filter(validBranch)])] };
        }
      } catch { /* The existing same-repository flow is still available. */ }
    }
    return prepared;
  }

  async function matchingRemote(cwd, repo, { pinUrl = false } = {}) {
    const names = (await git(cwd, ['remote'])).split(/\r?\n/)
      .filter(name => /^[A-Za-z0-9][A-Za-z0-9_./-]*$/.test(name));
    const expected = repo.url.toLowerCase();
    for (const name of names.includes('origin') ? ['origin', ...names.filter(value => value !== 'origin')] : names) {
      const urls = (await git(cwd, ['remote', 'get-url', '--push', '--all', name])).split(/\r?\n/).filter(Boolean);
      if (urls.length === 1 && pushDestination(urls[0])?.toLowerCase() === expected) return pinUrl ? urls[0] : name;
    }
    throw failure('未找到与此 GitHub 仓库一致的 Git 推送远程。');
  }

  async function existingPullRequest(cwd, repo, base, branch) {
    const values = readJson(await gh(cwd, ['pr', 'list', repoArgument(repo), '--state', 'open', '--limit', '30',
      `--base=${base}`, `--head=${branch}`, '--json', `${PULL_FIELDS},headRefName,baseRefName,isCrossRepository`]));
    if (!Array.isArray(values)) throw failure(UNEXPECTED);
    for (const value of values) {
      if (value?.headRefName !== branch || value.baseRefName !== base || value.isCrossRepository !== false) continue;
      const pull = asPullRequest(value, repo);
      if (!pull || !['open', 'draft'].includes(pull.state)) throw failure(UNEXPECTED);
      return pull;
    }
    return null;
  }

  async function existingForkPullRequest(cwd, repo, source, base, branch) {
    const [owner] = source.nameWithOwner.split('/');
    const params = new URLSearchParams({ state: 'open', head: owner + ':' + branch, base, per_page: '30' });
    const values = await actionResponse(cwd, repo, 'pulls?' + params);
    if (!Array.isArray(values)) throw failure(UNEXPECTED);
    for (const value of values.slice(0, 30)) {
      const pull = forkPullRequest(value, repo, source, branch, base);
      if (pull && ['open', 'draft'].includes(pull.state)) return pull;
    }
    return null;
  }

  const creating = new Set();

  return {
    preparePullRequest,
    async createPullRequest(cwd, input = {}) {
      const { repoUrl, branch, head, base, confirm, assertCheckout, forkSourceUrl, forkTargetUrl } = input;
      const forkRequested = forkSourceUrl !== undefined || forkTargetUrl !== undefined;
      const title = textOf(input.title);
      const body = typeof input.body === 'string' ? input.body : '';
      if (confirm !== true) throw failure('请确认推送当前提交并创建 Pull Request。');
      if (!title || Array.from(title).length > 256 || /[\r\n\0]/.test(title)) throw failure('请输入不超过 256 个字符的 Pull Request 标题。');
      if (Buffer.byteLength(body, 'utf8') > 64 * 1024 || body.includes('\0')) throw failure('请缩短 Pull Request 描述。');
      if (!validBranch(base) || !validBranch(branch) || (!forkRequested && branch === base)) throw failure('请选择不同的源分支和目标分支。');
      if (forkRequested && (!secureUrl(forkSourceUrl) || !secureUrl(forkTargetUrl))) throw failure('请选择有效的 fork 和上游仓库。');
      const prepared = await preparePullRequest(cwd, { includeFork: forkRequested });
      const { repo: local, fork } = prepared;
      if (repoUrl !== local.url || branch !== prepared.branch || head !== prepared.head
        || (forkRequested && (!fork || forkSourceUrl !== fork.source.url || forkTargetUrl !== fork.target.url))) {
        throw failure('仓库、分支或提交已更改，请重新打开创建面板。');
      }
      if (!prepared.clean) throw failure('请先提交或暂存工作区更改。');
      if (!(forkRequested ? fork.branches : prepared.branches).includes(base)) throw failure('请选择当前仓库提供的目标分支。');
      const repo = forkRequested ? fork.target : local;
      const source = forkRequested ? fork.source : local;
      const key = `${repo.url.toLowerCase()}\0${source.url.toLowerCase()}\0${branch}`;
      if (creating.has(key)) throw failure('此分支的 Pull Request 正在处理。');
      creating.add(key);
      let temporary, payloadPath;
      try {
        await assertCheckout?.();
        const existing = forkRequested ? await existingForkPullRequest(cwd, repo, source, base, branch)
          : await existingPullRequest(cwd, repo, base, branch);
        if (existing) return existing;
        // Use the precise verified fork push destination even if a remote
        // alias is edited while the confirmed checkout is being checked.
        const remote = await matchingRemote(cwd, source, { pinUrl: forkRequested });
        const live = await checkout(cwd);
        if (!live.clean || live.branch !== branch || live.head !== head) throw failure('分支或工作区已更改，请重新打开创建面板。');
        await assertCheckout?.();
        await git(cwd, ['push', '--porcelain', '--', remote, `${head}:refs/heads/${branch}`], {
          timeoutMs: PUSH_TIMEOUT_MS, error: '无法推送已确认的提交，请检查 Git 权限和远程分支。',
        });
        temporary = await mkdtemp(path.join(tmpdir(), 'dsh-github-pr-'));
        payloadPath = path.join(temporary, forkRequested ? 'pull.json' : 'body.md');
        const [owner, name] = source.nameWithOwner.split('/');
        await writeFile(payloadPath, forkRequested ? JSON.stringify({ title, body, head: owner + ':' + branch, head_repo: name, base }) : body,
          { encoding: 'utf8', mode: 0o600 });
        await assertCheckout?.();
        if (forkRequested) {
          const output = await runGh(cwd, ['api', '--hostname', new URL(repo.url).hostname, '--method', 'POST',
            'repos/' + repo.nameWithOwner + '/pulls', '--input', payloadPath],
          { timeoutMs: PULL_COMMAND_TIMEOUT_MS, maxStdoutBytes: PULL_OUTPUT_LIMIT });
          const pull = output.stdoutTruncated ? null : forkPullRequest(readJson(output.stdout ?? ''), repo, source, branch, base);
          if (!pull || !['open', 'draft'].includes(pull.state)) throw failure('无法确认 GitHub 返回的 Pull Request 链接。');
          return pull;
        }
        const output = await gh(cwd, ['pr', 'create', repoArgument(repo), `--title=${title}`, `--body-file=${payloadPath}`,
          `--base=${base}`, `--head=${branch}`], PULL_COMMAND_TIMEOUT_MS);
        const resultUrl = String(output).split(/\r?\n/).map(line => line.trim()).reverse().find(line => line.startsWith('https://'));
        const reference = pullReference(resultUrl);
        const url = repositoryLink(resultUrl, repo, 'pull', reference.number);
        if (!url) throw failure('无法确认 GitHub 返回的 Pull Request 链接。');
        try {
          const pull = asPullRequest(readJson(await gh(cwd, ['pr', 'view', String(reference.number), repoArgument(repo), '--json', PULL_FIELDS])), repo);
          if (pull?.number === reference.number) return pull;
        } catch { /* A confirmed creation URL is sufficient to link the new PR. */ }
        return { number: reference.number, title, url: url.href, state: 'open', updatedAt: '', author: '' };
      } finally {
        creating.delete(key);
        if (temporary) {
          if (payloadPath) await rm(payloadPath, { force: true }).catch(() => {});
          await rmdir(temporary).catch(() => {});
        }
      }
    },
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

    async listActionRuns(cwd) {
      const repo = await repository(cwd);
      const value = await actionResponse(cwd, repo, 'actions/runs?per_page=' + ACTION_RUN_LIMIT);
      const runs = new Map();
      const unresolved = [];
      for (const row of actionRows(value, 'workflow_runs').slice(0, ACTION_RUN_LIMIT)) {
        const run = asActionRun(row, repo);
        if (!run || runs.has(run.id)) continue;
        runs.set(run.id, run);
        if (!run.pulls.length && run.branch && /^pull_request(?:_|$)/.test(run.event)) unresolved.push({ run, row });
      }
      if (unresolved.length) {
        const pulls = await actionResponse(cwd, repo, 'pulls?state=open&per_page=' + PROJECT_PULL_LIMIT).catch(() => null);
        const candidates = new Map();
        for (const pull of Array.isArray(pulls) ? pulls.slice(0, PROJECT_PULL_LIMIT) : []) {
          if (!actionId(pull?.number) || pull.state !== 'open' || !repositoryLink(pull.html_url, repo, 'pull', pull.number)) continue;
          const head = actionHead(pull.head?.ref, pull.head?.repo, pull.head?.sha);
          if (head.ref) candidates.set(pull.number, { number: pull.number, head, createdAt: Date.parse(textOf(pull.created_at)) });
        }
        const candidateList = [...candidates.values()];
        for (const { run, row } of unresolved) {
          const number = inferredActionPull(row, candidateList);
          if (number !== null) runs.set(run.id, { ...run, pulls: [number], pullsInferred: true });
        }
      }
      return { repo, runs: [...runs.values()] };
    },

    async readActionRun(cwd, runId, { repoUrl, attempt } = {}) {
      if (!actionId(runId)) throw failure('请选择有效的 GitHub Actions 运行。');
      const repo = await repository(cwd);
      if (repoUrl !== undefined && repoUrl !== repo.url) {
        throw Object.assign(new Error('项目的 GitHub 仓库已更改，请刷新运行列表。'), { code: 'AGENT_HUB_CONFLICT' });
      }
      const query = '?per_page=' + ACTION_DETAIL_LIMIT;
      const runPath = 'actions/runs/' + runId;
      const artifactsRequest = async () => {
        const response = await actionResponse(cwd, repo, runPath + '/artifacts' + query);
        const rows = actionRows(response, 'artifacts');
        return {
          artifacts: rows.slice(0, ACTION_DETAIL_LIMIT).map(row => ({ name: field(row?.name, 256),
            size: actionId(row?.size_in_bytes) ? row.size_in_bytes : 0, expired: row?.expired === true })).filter(row => row.name),
          truncated: rows.length > ACTION_DETAIL_LIMIT || response.total_count > rows.length,
        };
      };
      const latestRequest = actionResponse(cwd, repo, runPath + '/jobs' + query).then(value => actionJobs(value, repo, runId));
      const artifactResult = artifactsRequest().catch(error => ({
        artifacts: [], truncated: false, artifactError: error.message,
      }));
      const latest = await latestRequest;
      const lastAttempt = Math.max(actionId(attempt) ? attempt : 1, ...latest.entries.map(entry => entry.attempt));
      const sha = latest.entries.find(entry => entry.sha)?.sha;
      const historyRequest = async () => {
        const count = Math.min(ACTION_ATTEMPTS_LIMIT, lastAttempt - 1);
        if (!count) return { attempts: [], truncated: false };
        const numbers = Array.from({ length: count }, (_, index) => lastAttempt - index - 1);
        const allJobs = actionResponse(cwd, repo, runPath + '/jobs?filter=all&per_page=' + ACTION_DETAIL_LIMIT)
          .then(value => actionJobs(value, repo, runId)).catch(() => null);
        const metadata = Promise.all(numbers.map(attempt => actionResponse(cwd, repo, runPath + '/attempts/' + attempt)
          .then(value => asActionAttempt(value, repo, runId, attempt)).catch(() => null)));
        const [past, attempts] = await Promise.all([allJobs, metadata]);
        const needsAttemptJobs = !past || past.entries.some(entry => !entry.attempt);
        let jobsMissing = false;
        let jobsTruncated = false;
        const available = await Promise.all(attempts.filter(Boolean).map(async record => {
          const entries = past?.entries.filter(entry => entry.attempt === record.attempt) ?? [];
          if (!needsAttemptJobs) return { ...record, entries };
          try {
            const value = await actionResponse(cwd, repo, runPath + '/attempts/' + record.attempt + '/jobs' + query);
            const jobs = actionJobs(value, repo, runId);
            jobsTruncated ||= jobs.truncated;
            return { ...record, entries: jobs.entries.filter(entry => !entry.attempt || entry.attempt === record.attempt) };
          } catch {
            jobsMissing = true;
            return { ...record, entries };
          }
        }));
        return {
          attempts: available,
          truncated: lastAttempt - 1 > count || past?.truncated === true || jobsTruncated,
          ...(jobsMissing || available.length !== count ? { historyError: '无法读取部分历史尝试。' } : {}),
        };
      };
      const readChecks = head => actionResponse(cwd, repo, 'commits/' + head + '/check-runs?filter=all&per_page=' + ACTION_DETAIL_LIMIT).catch(() => null);
      const [artifacts, history, latestChecks] = await Promise.all([artifactResult, historyRequest(), sha ? readChecks(sha) : null]);
      const priorEntries = history.attempts.flatMap(record => record.entries);
      const earlierSha = !sha && priorEntries.find(entry => entry.sha)?.sha;
      let summaries;
      let summaryError;
      if (sha || earlierSha) {
        const checks = earlierSha ? await readChecks(earlierSha) : latestChecks;
        try { summaries = actionSummaries(checks, [...latest.entries, ...priorEntries]); }
        catch { summaryError = '无法读取作业摘要。'; }
      }
      function withSummary({ job, checkId }) {
        const summary = summaries?.get(checkId);
        if (!summary) return job;
        const summaryMarkdown = parsePullMarkdown(summary, job.url || repo.url + '/' + runPath);
        return { ...job, summary, summaryMarkdown };
      }
      return { ...artifacts, ...history,
        jobs: latest.entries.map(withSummary),
        attempts: history.attempts.map(({ entries, ...attempt }) => ({ ...attempt, jobs: entries.map(withSummary) })),
        truncated: latest.truncated || artifacts.truncated || history.truncated,
        ...(summaryError ? { summaryError } : {}),
      };
    },

    async listPullRequests(cwd, { repoUrl } = {}) {
      const repo = await repository(cwd);
      if (repoUrl !== undefined && repoUrl !== repo.url) throw failure('项目的 GitHub 仓库已更改，请重新打开关联面板。');
      return openPulls(cwd, repo);
    },

    async listProjectPullRequests(cwd) {
      const repo = await repository(cwd);
      return { repo, pulls: await openPulls(cwd, repo, true) };
    },

    async readPullRequest(cwd, reference, { repoUrl } = {}) {
      return viewPull(cwd, reference, repoUrl);
    },

    async detectPullRequest(cwd, { messages, startedAt } = {}) {
      if (!Array.isArray(messages) || !Number.isSafeInteger(startedAt) || startedAt <= 0) return null;
      const mentions = turnPullMentions(messages);
      const first = mentions.next();
      if (first.done) return null;
      const repo = await repository(cwd).catch(() => null);
      if (!repo) return null;
      const hostname = new URL(repo.url).hostname;
      const name = repo.nameWithOwner.toLowerCase();
      const candidates = new Set();
      function collect(mention) {
        if (mention.hostname.toLowerCase() === hostname && mention.nameWithOwner.toLowerCase() === name) candidates.add(mention.number);
      }
      collect(first.value);
      for (const mention of mentions) {
        collect(mention);
        if (candidates.size === PULL_DETECT_LIMIT) break;
      }
      if (!candidates.size) return null;
      const branch = textOf(await git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { missingRef: true }).catch(() => ''));
      for (const number of candidates) {
        const found = await readScopedPull(cwd, repo, number, PULL_DETECT_FIELDS).catch(() => null);
        if (found && pullBelongsToTurn(found.value, branch, startedAt)) return found.pull;
      }
      return null;
    },

    async readPullDetails(cwd, reference, { repoUrl } = {}) {
      return viewPull(cwd, reference, repoUrl, true);
    },

    async readPullDiff(cwd, reference, { repoUrl } = {}) {
      const { number, repo } = await resolvePullReference(cwd, reference, repoUrl);
      const args = ['pr', 'diff', String(number), repoArgument(repo), '--color=never'];
      const output = await runGh(cwd, args, { timeoutMs: PULL_COMMAND_TIMEOUT_MS, maxStdoutBytes: PULL_OUTPUT_LIMIT });
      const { text: patch, truncated } = excerpt(output.stdout, PULL_OUTPUT_LIMIT);
      return { patch, truncated: truncated || output.stdoutTruncated === true };
    },

    async mergePullRequest(cwd, reference, { method, confirm, assertCheckout } = {}) {
      if (confirm !== true || !PULL_MERGE_METHODS.includes(method)) throw failure('请选择合并方式并确认。');
      const { number, repo } = await resolvePullReference(cwd, reference);
      const { value, pull } = await readScopedPull(cwd, repo, number, PULL_MERGE_FIELDS);
      assertCheckout?.();
      if (pull.state === 'merged') return { pull };
      if (pull.state !== 'open') throw failure('仅开放的 Pull Request 可以合并。');
      if (textOf(value.mergeable).toLowerCase() === 'conflicting') throw failure('请解决合并冲突后重试。');
      const head = textOf(value.headRefOid);
      if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(head)) throw failure('无法确认 Pull Request 当前的源提交。');
      await runGh(cwd, ['pr', 'merge', String(number), repoArgument(repo), `--${method}`, '--match-head-commit', head],
        { timeoutMs: PULL_COMMAND_TIMEOUT_MS, merging: true });
      try {
        const latest = await readScopedPull(cwd, repo, number, PULL_FIELDS);
        return { pull: latest.pull };
      } catch {
        return { pull: null, refreshError: 'GitHub 已接受合并请求，暂时无法读取最新状态。' };
      }
    },

    async readLinkStates(cwd, links) {
      const candidates = Array.isArray(links) ? links.filter(link => ['issue', 'pull'].includes(link?.kind)
        && Number.isSafeInteger(link.number) && link.number > 0 && secureUrl(link.url)) : [];
      if (!candidates.length) return [];
      const repo = await repository(cwd);
      async function readScope(repo, candidates) {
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
      }
      const origin = new URL(repo.url).origin;
      const outside = repo.isFork ? candidates.filter(({ kind, url, number }) => kind === 'pull'
        && secureUrl(url)?.origin === origin && !repositoryLink(url, repo, kind, number)) : [];
      const fork = outside.length ? await forkRelation(cwd, repo).catch(() => null) : null;
      const upstream = fork ? outside.filter(({ url, number }) => repositoryLink(url, fork.target, 'pull', number)) : [];
      if (!upstream.length) return readScope(repo, candidates);

      const local = candidates.filter(({ kind, url, number }) => repositoryLink(url, repo, kind, number));
      if (!local.length) return readScope(fork.target, upstream);
      const remaining = LINK_LIMIT - new Set(local.map(({ number }) => number)).size;
      if (remaining <= 0) return readScope(repo, local);
      const reads = await Promise.allSettled([readScope(repo, local), readScope(fork.target, upstream.slice(0, remaining))]);
      const successful = reads.filter(read => read.status === 'fulfilled');
      if (!successful.length) throw reads[0].reason;
      return successful.flatMap(read => read.value);
    },
  };
}
