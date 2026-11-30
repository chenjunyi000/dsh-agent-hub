/**
 * Persistent team task board.
 *
 * A task is a unit of work for a CLI worker, tracked through PandaCode's stages
 * (`pending` → `in_progress` → `review` → `completed`). The board lives in the
 * injected store's `tasks` section, so nothing is written to the workspace and
 * no timer or process is created here. The worker layer owns turns, and the
 * optional GitHub adapter checks links after successful turns are persisted.
 *
 * Stops and failures stay `in_progress` with an `error`, so a task can be
 * restarted instead of being archived.
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { normalizeConfiguredEffort } from './adapters.js';
import { getAgent } from './catalog.js';
import { approvalModeSupported } from './approvals.js';
import { DEFAULT_PROVIDERS, resolveProviderId } from './providers.js';
import { namedTeamOf, ownModelOf, resolveTeamScope, staffNamedTeam } from './store.js';
import { DEFAULT_AGENT, DEFAULT_MODEL, MAX_PROMPT_CHARS } from './constants.js';

export const TASK_STAGES = ['pending', 'in_progress', 'review', 'completed'];
export const TASK_APPROVALS = ['ask', 'auto', 'review', 'plan', 'full'];
export const GITHUB_PULL_TASK_ACTIONS = Object.freeze(['thread', 'review', 'checks', 'feedback']);
/** Reasoning-effort levels a task may request; `null` means the CLI default. */
export const TASK_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

const RUN_STATUSES = ['running', 'done', 'failed', 'cancelled'];
const workerBusy = (worker) => ['queued', 'running', 'parked'].includes(worker?.status);

const MAX_TASKS = 200;
const MAX_RUNS = 20;
const MAX_QUEUED_REPLIES = 20;
const PRIORITY_STOP_WAIT_MS = 10_000;
const MAX_FILES = 32;
const MAX_TITLE_CHARS = 200;
const MAX_DESCRIPTION_CHARS = 20_000;
const MAX_CWD_CHARS = 1_000;
const MAX_FILE_CHARS = 500;
const MAX_ID_CHARS = 200;
const MAX_MODEL_CHARS = 200;
const MAX_WORKTREE_CHARS = 200;
const MAX_ERROR_CHARS = 2_000;
const MAX_PREVIEW_CHARS = 2_000;

/** Fields a caller may set; everything else (stage, worker, runs) is internal. */
const EDITABLE_FIELDS = ['title', 'description', 'agent', 'model', 'providerId', 'approval', 'cwd', 'files', 'worktreeId', 'effort'];

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function fail(message) {
  const error = new Error(message);
  error.code = 'AGENT_HUB_INVALID';
  return error;
}

function messageOf(error) {
  if (!error) return 'unknown error';
  if (typeof error === 'string') return error;
  return typeof error.message === 'string' && error.message.length > 0
    ? error.message
    : String(error);
}

function textOf(value, label, max, required = false) {
  if (value === undefined || value === null) {
    if (required) throw fail(`${label} is required`);
    return '';
  }
  if (typeof value !== 'string') throw fail(`${label} must be a string`);
  const trimmed = value.trim();
  if (trimmed.includes('\0')) throw fail(`${label} must not contain NUL`);
  if (trimmed.length === 0) {
    if (required) throw fail(`${label} is required`);
    return '';
  }
  if (trimmed.length > max) throw fail(`${label} must be at most ${max} characters`);
  return trimmed;
}

function nullableText(value, label, max) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw fail(`${label} must be a string or null`);
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.includes('\0')) throw fail(`${label} must not contain NUL`);
  if (trimmed.length > max) throw fail(`${label} must be at most ${max} characters`);
  return trimmed;
}

/** Lenient variant for values this module writes itself (persisted records). */
function storedText(value, max) {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, max) : null;
}

function filesOf(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw fail('files must be an array');
  if (value.length > MAX_FILES) throw fail(`at most ${MAX_FILES} files`);
  return value.map((entry, index) => {
    if (typeof entry !== 'string') throw fail(`files[${index}] must be a string`);
    const file = entry.trim();
    if (file.length === 0) throw fail(`files[${index}] must not be empty`);
    if (file.includes('\0')) throw fail(`files[${index}] must not contain NUL`);
    if (file.length > MAX_FILE_CHARS) throw fail(`files[${index}] must be at most ${MAX_FILE_CHARS} characters`);
    return file;
  });
}

function approvalOf(value) {
  if (value === undefined || value === null) return 'ask';
  const approval = typeof value === 'string' ? value.trim() : '';
  if (!TASK_APPROVALS.includes(approval)) throw fail(`approval must be one of ${TASK_APPROVALS.join(', ')}`);
  return approval;
}

/** Check the configured CLI's effort IDs, with null meaning use its default. */
function effortOf(harness, value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw fail('effort must be a string or null');
  if (value.trim().length === 0) return null;
  const effort = normalizeConfiguredEffort(harness, value);
  if (effort === null) throw fail(`effort must be one of ${TASK_EFFORTS.join(', ')} or null, or a valid native effort for ${harness}`);
  return effort;
}

function agentOf(value, defaults) {
  const requested = value === undefined || value === null || (typeof value === 'string' && value.trim().length === 0)
    ? defaults.agent
    : value;
  if (typeof requested !== 'string') throw fail('agent must be a string');
  const entry = getAgent(requested);
  if (!entry) throw fail(`unknown agent ${JSON.stringify(requested)}`);
  if (!entry.adapter) throw fail(`${entry.name} cannot run tasks yet`);
  return entry;
}

function modelOf(value, entry, defaults) {
  if (value !== undefined && value !== null) {
    if (typeof value !== 'string') throw fail('model must be a string');
    const trimmed = value.trim();
    if (trimmed.length > MAX_MODEL_CHARS) throw fail(`model must be at most ${MAX_MODEL_CHARS} characters`);
    if (trimmed.length > 0) return trimmed;
  }
  const defaultEntry = getAgent(defaults.agent);
  const isDefaultAgent = (defaultEntry?.id ?? defaults.agent) === entry.id;
  if (isDefaultAgent) return typeof defaults.model === 'string' && defaults.model.length > 0 ? defaults.model : DEFAULT_MODEL;
  const first = Array.isArray(entry.models)
    ? entry.models.find((item) => typeof item === 'string' && item.length > 0)
    : undefined;
  return first ?? DEFAULT_MODEL;
}

/**
 * Resolve the task's provider row (Settings → Providers id such as `glm`).
 *
 * Omitted -> the saved default when it belongs to this task's agent; explicit
 * null/empty -> none (the agent's own row); an unknown or mismatched id -> null,
 * never an error, because the row is an optimization, not a requirement.
 */
function providerIdOf(value, entry, defaults) {
  if (value !== undefined && value !== null && typeof value !== 'string') {
    throw fail('providerId must be a string or null');
  }
  const rows = { providers: Array.isArray(defaults.providers) && defaults.providers.length > 0 ? defaults.providers : DEFAULT_PROVIDERS };
  if (typeof value === 'string') {
    // An explicit blank means "no row" instead of inheriting the saved default.
    const wanted = value.trim();
    return wanted.length > 0 ? resolveProviderId(rows, entry.id, wanted) : null;
  }
  if (value === null) return null;
  return resolveProviderId(rows, entry.id, defaults.providerId);
}

/** Resolve the caller-visible fields of a task (caps, agent/model defaults). */
function resolveFields(input, defaults) {
  const agent = agentOf(input.agent, defaults);
  return {
    title: textOf(input.title, 'title', MAX_TITLE_CHARS, true),
    description: textOf(input.description, 'description', MAX_DESCRIPTION_CHARS),
    agent: agent.id,
    model: modelOf(input.model, agent, defaults),
    providerId: providerIdOf(input.providerId, agent, defaults),
    approval: approvalOf(input.approval),
    effort: effortOf(agent.id, input.effort),
    files: filesOf(input.files),
    cwd: textOf(input.cwd, 'cwd', MAX_CWD_CHARS),
    worktreeId: nullableText(input.worktreeId, 'worktreeId', MAX_WORKTREE_CHARS),
  };
}

function rejectUnknownFields(input, label) {
  for (const key of Object.keys(input)) {
    if (!EDITABLE_FIELDS.includes(key)) throw fail(`${label}: unknown field ${key}`);
  }
}

function newTaskId() {
  return `task-${randomUUID().slice(0, 8)}`;
}

function idOf(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length > 0 && trimmed.length <= MAX_ID_CHARS) return trimmed;
  }
  return newTaskId();
}

function normalizeRun(run) {
  if (!isObject(run)) return null;
  return {
    workerId: typeof run.workerId === 'string' && run.workerId.length > 0 ? run.workerId.slice(0, MAX_ID_CHARS) : null,
    startedAt: Number.isFinite(run.startedAt) ? run.startedAt : null,
    endedAt: Number.isFinite(run.endedAt) ? run.endedAt : null,
    status: RUN_STATUSES.includes(run.status) ? run.status : 'running',
    outputPreview: typeof run.outputPreview === 'string' ? run.outputPreview.slice(0, MAX_PREVIEW_CHARS) : '',
    error: storedText(run.error, MAX_ERROR_CHARS),
  };
}

function runsOf(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(-MAX_RUNS).map((run) => normalizeRun(run)).filter(Boolean);
}

function queuedReplies(task) {
  const queue = Array.isArray(task?.queue) ? task.queue : [];
  return queue.filter(entry => typeof entry?.id === 'string' && typeof entry?.prompt === 'string').slice(0, MAX_QUEUED_REPLIES);
}

function githubLinkOf(value, pull = false) {
  const number = value?.number;
  const title = storedText(value?.title, pull ? 256 : MAX_TITLE_CHARS);
  const states = pull ? ['open', 'draft', 'closed', 'merged'] : ['open', 'closed'];
  if (!Number.isSafeInteger(number) || number < 1 || !title || !states.includes(value.state) || typeof value.url !== 'string' || value.url.length > 1024) return null;
  try {
    const url = new URL(value.url);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash
      || !/^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:issues|pull)\/\d+$/.test(url.pathname)
      || !url.pathname.endsWith(`/${pull ? 'pull' : 'issues'}/${number}`)) return null;
    return { number, title, url: url.href, state: value.state, updatedAt: storedText(value.updatedAt, 50) ?? '' };
  } catch { return null; }
}

export function taskProjectPathKey(value) {
  if (typeof value !== 'string' || value.includes('\0') || !path.isAbsolute(value)) return '';
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function checkoutKey(value) {
  return typeof value === 'string' && value ? taskProjectPathKey(path.resolve(value)) : '';
}

export function canRefreshGithubIssue(task) {
  return Boolean(task?.githubIssue && !task.githubIssueDraft && task.stage === 'pending'
    && !task.workerId && !task.startedAt && !task.runs?.length);
}

function queuedPriority(value) {
  const id = storedText(value?.id, MAX_ID_CHARS);
  const workerId = storedText(value?.workerId, MAX_ID_CHARS);
  return id && workerId ? {
    id, workerId, sessionId: storedText(value.sessionId, MAX_ID_CHARS),
    approved: value.approved === true, hold: storedText(value.hold, MAX_ERROR_CHARS),
  } : null;
}

/**
 * Normalize a task record so persisted data always has the documented shape.
 * This is the persistence-side normalizer: it clamps instead of rejecting so a
 * stale record can still be read. `create`/`update` validate strictly.
 */
export function normalizeTask(input, now = Date.now()) {
  if (!isObject(input)) throw fail('task must be an object');
  const fields = resolveFields(input, { agent: DEFAULT_AGENT, model: DEFAULT_MODEL });
  const githubIssue = githubLinkOf(input.githubIssue);
  const githubPullRequest = githubLinkOf(input.githubPullRequest, true);
  const at = Number.isFinite(now) ? now : Date.now();
  const createdAt = Number.isFinite(input.createdAt) ? input.createdAt : at;
  return {
    id: idOf(input.id),
    title: fields.title,
    description: fields.description,
    stage: TASK_STAGES.includes(input.stage) ? input.stage : 'pending',
    approval: fields.approval,
    effort: fields.effort,
    agent: fields.agent,
    model: fields.model,
    providerId: fields.providerId,
    ...(input.teamProfileId === null || typeof input.teamProfileId === 'string'
      ? { teamProfileId: input.teamProfileId === null ? null : input.teamProfileId.slice(0, 64) } : {}),
    cwd: fields.cwd,
    files: fields.files,
    worktreeId: fields.worktreeId,
    workerId: storedText(input.workerId, MAX_ID_CHARS),
    sessionId: storedText(input.sessionId, MAX_ID_CHARS),
    error: storedText(input.error, MAX_ERROR_CHARS),
    createdAt,
    updatedAt: Number.isFinite(input.updatedAt) ? input.updatedAt : createdAt,
    startedAt: Number.isFinite(input.startedAt) ? input.startedAt : null,
    completedAt: Number.isFinite(input.completedAt) ? input.completedAt : null,
    runs: runsOf(input.runs),
    queue: queuedReplies(input),
    queueHold: storedText(input.queueHold, MAX_ERROR_CHARS),
    queueClaim: storedText(input.queueClaim, MAX_ID_CHARS),
    queueEditing: storedText(input.queueEditing, MAX_ID_CHARS),
    queuePriority: queuedPriority(input.queuePriority),
    ...(githubIssue ? { githubIssue, ...(input.githubIssueDraft === true ? { githubIssueDraft: true } : {}) } : {}),
    ...(githubPullRequest ? { githubPullRequest, ...(GITHUB_PULL_TASK_ACTIONS.includes(input.githubPullAction)
      ? { githubPullAction: input.githubPullAction } : {}) } : {}),
  };
}

function runList(task) {
  return Array.isArray(task?.runs) ? task.runs.map((run) => ({ ...run })) : [];
}

function lastRunningIndex(runs) {
  for (let index = runs.length - 1; index >= 0; index -= 1) {
    if (runs[index]?.status === 'running') return index;
  }
  return -1;
}

function outputPreviewOf(value) {
  return typeof value === 'string' ? value.trimEnd().slice(0, MAX_PREVIEW_CHARS) : '';
}

/** The task description is the prompt; the title is only a heading when it adds context. */
function promptOf(task) {
  const description = typeof task.description === 'string' ? task.description.trim() : '';
  const title = typeof task.title === 'string' ? task.title.trim() : '';
  if (description.length === 0) return title;
  if (title.length === 0) return description;
  if (description.toLowerCase().includes(title.toLowerCase())) return description;
  const prefixed = `# ${title}\n\n${description}`;
  return prefixed.length > MAX_PROMPT_CHARS ? description : prefixed;
}

/**
 * createTasks({ store, workers, now }) → the task board API.
 *
 * `store` supplies `get()` (defaults), `getSection('tasks')` and
 * `setSection('tasks', value)`; both section methods are optional-tolerant on
 * read so a fresh state file works without migration.
 *
 * The optional `worktrees` manager affects `start()`: a task
 * with a `worktreeId` runs in that checkout and refuses a missing/removed one.
 */
export function createTasks({ store, workers, worktrees, github, now = () => Date.now() } = {}) {
  if (!store || typeof store !== 'object') throw new Error('createTasks requires a store');
  const inflight = new Set();
  const priorityStops = new Map();
  const pullLookups = new Map();

  // Retained replies from an earlier host process require an explicit resume.
  // A reply claimed before a crash might already be in the worker transcript.
  const stored = readAll();
  const recovery = stored.map(task => queuedReplies(task).length
    ? { ...task, queueHold: task.queueClaim ? 'uncertain' : 'restart', queueEditing: null, queuePriority: null }
    : task.queueEditing || task.queuePriority ? { ...task, queueEditing: null, queuePriority: null } : task);
  if (recovery.some((task, index) => task !== stored[index])) writeAll(recovery);

  function clock() {
    const value = typeof now === 'function' ? now() : Date.now();
    return Number.isFinite(value) ? value : Date.now();
  }

  function defaultsOf() {
    let state;
    try {
      state = typeof store.get === 'function' ? store.get() : undefined;
    } catch {
      state = undefined;
    }
    const defaults = isObject(state?.defaults) ? state.defaults : {};
    return {
      agent: typeof defaults.agent === 'string' && defaults.agent.length > 0 ? defaults.agent : DEFAULT_AGENT,
      model: typeof defaults.model === 'string' && defaults.model.length > 0 ? defaults.model : DEFAULT_MODEL,
      providerId: typeof defaults.providerId === 'string' && defaults.providerId.length > 0 ? defaults.providerId : null,
      providers: Array.isArray(state?.providers) ? state.providers : undefined,
    };
  }

  function readAll() {
    const value = typeof store.getSection === 'function' ? store.getSection('tasks') : undefined;
    if (!Array.isArray(value)) return [];
    return value.filter((task) => isObject(task) && typeof task.id === 'string' && task.id.length > 0);
  }

  function writeAll(list) {
    if (typeof store.setSection !== 'function') throw fail('store is missing setSection');
    store.setSection('tasks', list);
    return list;
  }

  function readWorker(id) {
    if (!id || !workers || typeof workers.read !== 'function') return null;
    try {
      return workers.read(id) ?? null;
    } catch {
      return null;
    }
  }

  function indexOf(list, id) {
    return list.findIndex((task) => task.id === id);
  }

  /**
   * Resolve the working directory for a start: the linked worktree wins over
   * `task.cwd`, and a worktree that is gone is a hard refusal (never silently
   * fall back to the shared checkout).
   */
  function cwdFor(task) {
    if (!task.worktreeId) return typeof task.cwd === 'string' ? task.cwd : '';
    let record = null;
    try {
      record = worktrees && typeof worktrees.get === 'function' ? worktrees.get(task.worktreeId) : null;
    } catch {
      record = null;
    }
    if (!record || typeof record.path !== 'string' || record.path.trim().length === 0) {
      throw fail('task worktree is missing');
    }
    if (record.status === 'removed' || record.status === 'missing') {
      throw fail('task worktree is removed');
    }
    return record.path;
  }

  function workerMatchesCheckout(worker, cwd) {
    return !cwd || checkoutKey(worker?.cwd) === checkoutKey(cwd);
  }

  function workerMatchesTaskCheckout(task, worker, requireExplicit = false) {
    try {
      const cwd = cwdFor(task);
      return (!requireExplicit || Boolean(cwd)) && workerMatchesCheckout(worker, cwd);
    } catch {
      return false;
    }
  }

  function create(input, { teamProfileId } = {}) {
    if (!isObject(input)) throw fail('task must be an object');
    if (teamProfileId !== undefined && teamProfileId !== null && typeof teamProfileId !== 'string') {
      throw fail('The team context is invalid.');
    }
    rejectUnknownFields(input, 'create');
    let selectedTeamProfileId = teamProfileId;
    const scope = resolveTeamScope(store.get(), teamProfileId);
    if (selectedTeamProfileId === undefined && scope.team) selectedTeamProfileId = scope.team.id;
    let fields = resolveFields(input, defaultsOf());
    if (scope.team) {
      const hasAgent = input.agent !== undefined && input.agent !== null && String(input.agent).trim().length > 0;
      const hasModel = input.model !== undefined && input.model !== null && String(input.model).trim().length > 0;
      const own = ownModelOf(scope.state, scope.team);
      const pick = staffNamedTeam(scope.team, {
        agent: hasAgent ? fields.agent : undefined,
        model: hasModel ? fields.model : undefined,
        providerId: input.providerId,
        effort: input.effort,
        own,
        anyUsable: !hasAgent && !hasModel && input.providerId == null,
      });
      if (!pick) throw fail('This team has no enabled roster models.');
      if (pick.providerId && resolveProviderId(scope.state, pick.provider, pick.providerId) !== pick.providerId) {
        throw fail(`Provider ${JSON.stringify(pick.providerId)} is unavailable or disabled for this team task.`);
      }
      // The roster choice itself is the task's provider binding. Applying the
      // task/global default here could silently swap a provider the team did
      // not select when the roster entry intentionally names its default row.
      const providerId = pick.providerId ?? null;
      fields = {
        ...fields,
        agent: pick.provider,
        model: pick.model,
        providerId,
        effort: effortOf(pick.provider, input.effort ?? pick.effort),
      };
    }
    const task = newPendingTask(fields, clock(), selectedTeamProfileId);
    const list = readAll();
    list.push(task);
    while (list.length > MAX_TASKS) list.shift();
    writeAll(list);
    return clone(task);
  }

  function newPendingTask(fields, at, teamProfileId) {
    return {
      id: newTaskId(),
      ...fields,
      ...(teamProfileId === null || typeof teamProfileId === 'string'
        ? { teamProfileId: teamProfileId === null ? null : teamProfileId.slice(0, 64) } : {}),
      stage: 'pending',
      workerId: null,
      sessionId: null,
      error: null,
      createdAt: at,
      updatedAt: at,
      startedAt: null,
      completedAt: null,
      runs: [],
      queue: [],
      queueHold: null,
      queueClaim: null,
      queueEditing: null,
      queuePriority: null,
    };
  }

  function importGithubIssues(cwd, issues, { refresh = false } = {}) {
    const project = taskProjectPathKey(cwd);
    if (!project || !Array.isArray(issues) || issues.length === 0 || issues.length > 50) throw fail('请选择要导入的 GitHub 问题。');
    const list = readAll();
    const linked = new Map(list.filter(task => typeof task.githubIssue?.url === 'string' && taskProjectPathKey(task.cwd) === project)
      .map(task => [task.githubIssue.url.toLowerCase(), task]));
    const defaults = defaultsOf();
    const at = clock();
    const created = [], updated = [], skipped = [];
    for (const issue of issues) {
      const source = githubLinkOf(issue);
      if (!source || source.state !== 'open') throw fail('GitHub 问题信息不可用。');
      const key = source.url.toLowerCase();
      const previous = linked.get(key);
      const suffix = `GitHub issue: ${source.url}`;
      const body = typeof issue.body === 'string' ? issue.body.replace(/\0/g, '').trim() : '';
      const description = body ? `${body.slice(0, MAX_DESCRIPTION_CHARS - suffix.length - 2).trimEnd()}\n\n${suffix}` : suffix;
      if (refresh) {
        if (!canRefreshGithubIssue(previous)) {
          throw fail('只有尚未启动的已导入任务可以同步。');
        }
        const next = { ...previous, title: source.title, description, githubIssue: source, updatedAt: at };
        list[list.indexOf(previous)] = next;
        linked.set(key, next);
        updated.push(next);
      } else if (previous) skipped.push(previous.id);
      else {
        const fields = resolveFields({ cwd, title: source.title, description, approval: 'ask' }, defaults);
        const task = { ...newPendingTask(fields, at), githubIssue: source };
        list.push(task);
        linked.set(key, task);
        created.push(task);
      }
    }
    if (list.length > MAX_TASKS) throw fail('看板已达到任务数量上限，请腾出空间后再导入。');
    if (created.length || updated.length) writeAll(list);
    return clone({ created, updated, skipped });
  }

  function createGithubIssueTask(cwd, issue, input) {
    const project = taskProjectPathKey(cwd);
    const source = githubLinkOf(issue);
    if (!project || !source || source.state !== 'open') throw fail('GitHub 问题信息不可用。');
    const fields = resolveFields({ ...input, cwd }, defaultsOf());
    const list = readAll();
    const issueUrl = source.url.toLowerCase();
    const existing = list.find(task => taskProjectPathKey(task.cwd) === project && task.githubIssue?.url?.toLowerCase() === issueUrl);
    if (existing) return { task: clone(existing), existing: true };
    if (list.length >= MAX_TASKS) throw fail('看板已达到任务数量上限，请腾出空间后再添加。');
    const task = { ...newPendingTask(fields, clock()), githubIssue: source, githubIssueDraft: true };
    list.push(task);
    writeAll(list);
    return { task: clone(task), existing: false };
  }

  function createGithubPullTask(cwd, pull, action, input) {
    const project = taskProjectPathKey(cwd);
    const source = githubLinkOf(pull, true);
    if (!project || !source || !GITHUB_PULL_TASK_ACTIONS.includes(action)) throw fail('Pull Request 任务信息不可用。');
    const fields = resolveFields({ ...input, cwd }, defaultsOf());
    const list = readAll();
    const pullUrl = source.url.toLowerCase();
    const existing = list.find(task => taskProjectPathKey(task.cwd) === project && task.githubPullAction === action
      && task.githubPullRequest?.url?.toLowerCase() === pullUrl);
    if (existing) return { task: clone(existing), existing: true };
    if (list.length >= MAX_TASKS) throw fail('看板已达到任务数量上限，请腾出空间后再添加。');
    const task = { ...newPendingTask(fields, clock()), githubPullRequest: source, githubPullAction: action };
    list.push(task);
    writeAll(list);
    return { task: clone(task), existing: false };
  }

  function linkGithubPull(id, value) {
    const source = githubLinkOf(value, true);
    if (!source) throw fail('Pull Request 信息不可用。');
    const list = readAll();
    const index = indexOf(list, id);
    if (index < 0) return null;
    const task = { ...list[index], githubPullRequest: source, updatedAt: clock() };
    if (list[index].githubPullRequest?.url?.toLowerCase() !== source.url.toLowerCase()) delete task.githubPullAction;
    list[index] = task;
    writeAll(list);
    pullLookups.delete(id);
    return clone(task);
  }

  function unlinkGithubPull(id, expectedUrl) {
    const list = readAll();
    const index = indexOf(list, id);
    if (index < 0) return null;
    const current = list[index];
    if (!current.githubPullRequest || current.githubPullRequest.url !== expectedUrl) return null;
    const task = { ...current, updatedAt: clock() };
    delete task.githubPullRequest;
    delete task.githubPullAction;
    list[index] = task;
    writeAll(list);
    pullLookups.delete(id);
    return clone(task);
  }

  function updateGithubLinkStates(updates) {
    const list = readAll();
    const indices = new Map(list.map((task, index) => [task.id, index]));
    let changed = 0;
    for (const { id, kind, previous, value } of updates) {
      const index = indices.get(id);
      if (index === undefined) continue;
      const pull = kind === 'pull';
      const field = pull ? 'githubPullRequest' : 'githubIssue';
      const task = list[index];
      const current = task[field];
      const next = githubLinkOf(value, pull);
      if (!next || !current || next.url.toLowerCase() !== current.url.toLowerCase()
        || current.url !== previous.url || current.title !== previous.title
        || current.state !== previous.state || current.updatedAt !== previous.updatedAt) continue;
      if (current.title === next.title && current.state === next.state) continue;
      // Import uses the saved revision to detect a changed issue body. Reading
      // link status does not sync the task's imported title or description.
      list[index] = { ...task, [field]: { ...current, title: next.title, state: next.state } };
      changed += 1;
    }
    if (changed) writeAll(list);
    return changed;
  }

  function update(id, patch) {
    if (!isObject(patch)) throw fail('task patch must be an object');
    rejectUnknownFields(patch, 'update');
    const list = readAll();
    const index = indexOf(list, id);
    if (index < 0) return null;
    const task = list[index];
    if (Object.hasOwn(patch, 'title') || Object.hasOwn(patch, 'description')) {
      const worker = readWorker(task.workerId);
      if (inflight.has(task.id) || task.runs?.at?.(-1)?.status === 'running' || workerBusy(worker)) {
        throw fail('Stop the agent before editing its task details.');
      }
    }
    const merged = { ...task, ...patch };
    const defaults = defaultsOf();
    // A new agent without an explicit model re-resolves the model default.
    if (patch.agent !== undefined && patch.model === undefined) delete merged.model;
    // A new agent without an explicit provider re-resolves the provider default.
    if (patch.agent !== undefined && patch.providerId === undefined) delete merged.providerId;
    if (patch.agent !== undefined && patch.effort === undefined) {
      merged.effort = normalizeConfiguredEffort(agentOf(merged.agent, defaults).id, task.effort);
    }
    const fields = resolveFields(merged, defaults);
    const next = { ...task, ...fields, updatedAt: clock() };
    const checkoutChanged = next.worktreeId !== task.worktreeId || checkoutKey(next.cwd) !== checkoutKey(task.cwd);
    if (checkoutChanged && (Number.isFinite(task.startedAt) || task.workerId || runList(task).length || queuedReplies(task).length)) {
      const worker = readWorker(task.workerId);
      // Older versions allowed an edit to separate the task from its worker.
      // Allow an idle task to restore its original checkout without a replay.
      const canRestore = worker?.cwd && !workerBusy(worker) && !workers.hasRunningTurn?.(worker)
        && !inflight.has(id) && !priorityStops.has(id) && !task.queuePriority && !task.queueClaim
        && task.runs?.at?.(-1)?.status !== 'running'
        && !workerMatchesTaskCheckout(task, worker) && workerMatchesTaskCheckout(next, worker, true);
      if (!canRestore) throw fail('A started task stays in its original checkout. Create a new task to use another checkout.');
    }
    list[index] = next;
    writeAll(list);
    return clone(next);
  }

  function list({ stage, limit = 100 } = {}) {
    if (stage !== undefined && stage !== null && stage !== '') {
      if (!TASK_STAGES.includes(stage)) throw fail(`stage must be one of ${TASK_STAGES.join(', ')}`);
    }
    const count = Number(limit);
    if (!Number.isInteger(count) || count < 1 || count > MAX_TASKS) {
      throw fail(`limit must be an integer between 1 and ${MAX_TASKS}`);
    }
    const all = readAll().reverse();
    const filtered = stage ? all.filter((task) => task.stage === stage) : all;
    return clone(filtered.slice(0, count));
  }

  function get(id) {
    const task = readAll().find((item) => item.id === id);
    return task ? clone(task) : null;
  }

  function updateQueue(id, change) {
    const list = readAll();
    const index = indexOf(list, id);
    if (index < 0) throw fail('unknown task');
    const task = list[index];
    const next = change(task);
    if (next !== task) {
      list[index] = next;
      writeAll(list);
    }
    return clone(next);
  }

  function hasResumableWorker(worker) {
    return typeof worker?.sessionId === 'string' && worker.sessionId.length > 0;
  }

  function approvalTarget(task, linked, isReply = false) {
    const resumable = Boolean(task.workerId && hasResumableWorker(linked) && (isReply || linked.status === 'idle'));
    return {
      resumable,
      agent: resumable ? linked.agent : task.agent,
      mode: resumable ? approvalOf(linked.approval) : task.approval,
    };
  }

  function assertApprovalSupported(agent, mode) {
    const entry = getAgent(agent);
    const supported = typeof workers?.supportsApprovalMode === 'function'
      ? workers.supportsApprovalMode(agent, mode) === true
      : approvalModeSupported(entry?.adapter, mode);
    if (!supported) {
      throw fail(`${entry?.name ?? agent} does not support approval mode "${mode}"; use ask or a supported native mode`);
    }
  }

  /** Side-effect-free preflight for the task tool, before it creates approval records. */
  function preflightStart(id, { isReply = false } = {}) {
    const task = get(id);
    if (!task) throw fail('unknown task');
    const linked = readWorker(task.workerId);
    const target = approvalTarget(task, linked, isReply);
    assertApprovalSupported(target.agent, target.mode);
    return target;
  }

  function queuedReplyRequiresApproval(id) {
    const task = get(id);
    return requiresFullApproval(task, readWorker(task?.workerId));
  }

  function requiresFullApproval(task, worker) {
    return task?.approval === 'full' || worker?.approval === 'full';
  }

  function queueReply(id, prompt) {
    const value = textOf(prompt, 'prompt', MAX_PROMPT_CHARS, true);
    return updateQueue(id, (task) => {
      if (task.stage === 'completed') throw fail('Reopen the task before queuing a reply.');
      const worker = readWorker(task.workerId);
      if (!inflight.has(id) && task.runs?.at?.(-1)?.status !== 'running' && !hasResumableWorker(worker)) {
        throw fail('This task has no worker available for queued replies.');
      }
      const queue = queuedReplies(task);
      if (queue.length >= MAX_QUEUED_REPLIES) throw fail(`At most ${MAX_QUEUED_REPLIES} replies can be queued.`);
      return { ...task, queue: [...queue, { id: randomUUID(), prompt: value }],
        queueHold: task.queueHold ?? (worker && !workerMatchesTaskCheckout(task, worker) ? 'unavailable'
          : requiresFullApproval(task, worker) ? 'approval' : null) };
    });
  }

  function removeQueuedReply(id, entryId) {
    return updateQueue(id, (task) => {
      const queue = queuedReplies(task);
      if (!queue.some(entry => entry.id === entryId)) throw fail('Unknown queued reply.');
      const claimed = entryId === task.queueClaim;
      if (claimed && (inflight.has(id) || task.queueHold !== 'uncertain')) throw fail('This queued reply is being sent.');
      const remaining = queue.filter(entry => entry.id !== entryId);
      return { ...task, queue: remaining, queueClaim: claimed ? null : task.queueClaim ?? null,
        queueEditing: task.queueEditing === entryId ? null : task.queueEditing ?? null,
        queuePriority: task.queuePriority?.id === entryId ? null : task.queuePriority ?? null,
        queueHold: claimed ? (remaining.length ? 'restart' : null) : task.queueHold ?? null };
    });
  }

  function beginQueuedEdit(id, entryId) {
    return updateQueue(id, (task) => {
      if (!queuedReplies(task).some(entry => entry.id === entryId)) throw fail('Unknown queued reply.');
      if (task.queueClaim === entryId) throw fail('This queued reply cannot be edited while its delivery is unresolved.');
      if (task.queuePriority?.id === entryId) throw fail('This queued reply is being prepared for priority sending.');
      if (task.queueEditing && task.queueEditing !== entryId) throw fail('Finish editing the current queued reply first.');
      return task.queueEditing === entryId ? task : { ...task, queueEditing: entryId };
    });
  }

  function cancelQueuedEdit(id, entryId) {
    return updateQueue(id, task => task.queueEditing === entryId ? { ...task, queueEditing: null } : task);
  }

  function updateQueuedReply(id, entryId, prompt) {
    const value = textOf(prompt, 'prompt', MAX_PROMPT_CHARS, true);
    return updateQueue(id, (task) => {
      const queue = queuedReplies(task);
      if (!queue.some(entry => entry.id === entryId)) throw fail('Unknown queued reply.');
      if (task.queueClaim === entryId) throw fail('This queued reply cannot be edited while its delivery is unresolved.');
      if (task.queueEditing !== entryId) throw fail('Open this queued reply for editing first.');
      return { ...task, queue: queue.map(entry => entry.id === entryId ? { ...entry, prompt: value } : entry), queueEditing: null };
    });
  }

  function reorderQueue(id, ids) {
    return updateQueue(id, (task) => {
      const queue = queuedReplies(task);
      const entries = new Map(queue.map(entry => [entry.id, entry]));
      if (!Array.isArray(ids) || ids.length !== queue.length || new Set(ids).size !== ids.length || ids.some(id => !entries.has(id))) {
        throw fail('The order must contain each current queued reply exactly once.');
      }
      if (task.queueClaim || task.queueEditing || task.queuePriority) throw fail('Finish sending or editing the queued reply first.');
      if (ids.every((id, index) => id === queue[index].id)) return task;
      return { ...task, queue: ids.map(id => entries.get(id)) };
    });
  }

  function steerReply(id, { prompt, entryId } = {}, onDefiniteRefusal) {
    const task = get(id);
    if (!task) throw fail('unknown task');
    if (task.stage === 'completed') throw fail('Reopen the task before sending a reply.');
    const queue = queuedReplies(task);
    const queued = entryId !== undefined && entryId !== null;
    const entry = queued ? queue.find(item => item.id === entryId)
      : { id: randomUUID(), prompt: textOf(prompt, 'prompt', MAX_PROMPT_CHARS, true) };
    if (!entry) throw fail('Unknown queued reply.');
    if (queued && task.queueEditing === entry.id) throw fail('Finish editing this queued reply first.');
    const worker = readWorker(task.workerId);
    if (task.queueClaim || task.queuePriority || task.stage !== 'in_progress' || task.runs?.at?.(-1)?.status !== 'running'
      || worker?.status !== 'running' || !workerMatchesTaskCheckout(task, worker) || typeof workers?.steerReply !== 'function') {
      return queued ? { task, delivery: 'retained' } : { task: queueReply(id, entry.prompt), delivery: 'queued' };
    }
    if (!queued && queue.length >= MAX_QUEUED_REPLIES) throw fail(`At most ${MAX_QUEUED_REPLIES} replies can be queued.`);
    // Record the text and claim before sending anything to the worker. A crash
    // during native delivery must not make timer recovery replay the reply.
    updateQueue(id, current => ({ ...current, queue: queued ? queue : [...queue, entry], queueClaim: entry.id,
      queueHold: current.queueHold ?? (requiresFullApproval(current, worker) ? 'approval' : null) }));
    let delivery = 'steering';
    function receipt(outcome) {
      if (delivery !== 'steering') return;
      delivery = outcome === 'confirmed' ? 'steered' : outcome === 'rejected' && !queued ? 'queued' : 'retained';
      if (!get(id)) return;
      updateQueue(id, current => {
        if (current.queueClaim !== entry.id) return current;
        if (outcome === 'uncertain') return { ...current, queueHold: 'uncertain' };
        const pending = queuedReplies(current);
        const remaining = outcome === 'confirmed' ? pending.filter(item => item.id !== entry.id) : pending;
        return { ...current, queue: remaining, queueClaim: null, queueHold: remaining.length ? current.queueHold : null };
      });
      if (outcome === 'rejected') onDefiniteRefusal?.();
    }
    try {
      const accepted = workers.steerReply(task.workerId, {
        id: `board-reply-${entry.id}`, text: entry.prompt,
        onDelivered: () => receipt('confirmed'),
        onRejected: event => receipt(event?.mode === 'next-turn' ? 'rejected' : 'uncertain'),
        onUncertain: () => receipt('uncertain'),
      });
      if (!accepted) receipt('rejected');
    } catch {
      receipt('uncertain');
    }
    return { task: get(id), delivery };
  }

  async function sendQueuedNow(id, entryId, { approved = false } = {}) {
    const task = get(id);
    if (!task) throw fail('unknown task');
    if (task.stage === 'completed') throw fail('Reopen the task before sending a reply.');
    if (!queuedReplies(task).some(entry => entry.id === entryId)) throw fail('Unknown queued reply.');
    preflightStart(id, { isReply: true });
    if (task.queueEditing === entryId) throw fail('Finish editing this queued reply first.');
    if (task.queueClaim || task.queuePriority || task.queueHold === 'uncertain' || inflight.has(id) || priorityStops.has(id)) {
      return { task, delivery: 'retained' };
    }
    const worker = readWorker(task.workerId);
    if (worker && !workerMatchesTaskCheckout(task, worker)) {
      return { task: holdQueue(id, 'unavailable'), delivery: 'retained' };
    }
    const options = { id: entryId, workerId: worker?.id, sessionId: worker?.sessionId ?? null, approved, hold: task.queueHold ?? null };
    if (worker?.status === 'running') {
      let returned = false;
      const steered = steerReply(id, { entryId }, () => {
        const run = get(id)?.runs?.at?.(-1);
        const current = readWorker(worker.id);
        const replaced = worker.runId && current?.runId && worker.runId !== current.runId;
        if (returned && !replaced && !(run?.status === 'cancelled' && run.error === 'stopped')) {
          void prioritizeReply(id, options).catch(() => {});
        }
      });
      returned = true;
      if (steered.delivery !== 'retained' || steered.task.queueClaim) return steered;
    }
    return prioritizeReply(id, options);
  }

  async function prioritizeReply(id, priority) {
    const task = sync(id);
    if (!task || task.stage === 'completed' || task.queueClaim || task.queuePriority || task.queueHold === 'uncertain'
      || task.queueEditing === priority.id || !queuedReplies(task).some(entry => entry.id === priority.id)
      || task.workerId !== priority.workerId || inflight.has(id) || priorityStops.has(id)) {
      return { task, delivery: 'retained' };
    }
    const worker = readWorker(task.workerId);
    if (!worker || (priority.sessionId && priority.sessionId !== worker.sessionId) || !workerMatchesTaskCheckout(task, worker)) {
      return { task: holdQueue(id, 'unavailable'), delivery: 'retained' };
    }
    const target = approvalTarget(task, worker, true);
    assertApprovalSupported(target.agent, target.mode);
    const working = workerBusy(worker);
    if (working && (task.stage !== 'in_progress' || task.runs?.at?.(-1)?.status !== 'running')) {
      return { task, delivery: 'retained' };
    }
    const full = requiresFullApproval(task, worker);
    if (full && priority.approved !== true) return { task, delivery: 'approval' };
    if (working ? !workers?.cancel : !hasResumableWorker(worker)) return { task, delivery: 'retained' };
    updateQueue(id, current => ({ ...current, queuePriority: { ...priority, approved: full } }));
    if (!working) {
      const started = await dispatchPriorityReply(id);
      return { task: started, delivery: 'sent' };
    }
    const deadline = clock() + PRIORITY_STOP_WAIT_MS;
    priorityStops.set(id, deadline);
    try {
      stop(id, true);
      // cancel() marks the worker stopped before its old runner has torn down.
      // Wait for teardown before starting work on the same native session.
      void Promise.resolve(workers.whenSettled?.(worker.id)).then(
        () => { if (clock() >= deadline) expirePriorityStop(id, priority.id); },
        () => expirePriorityStop(id, priority.id),
      ).finally(() => priorityStops.delete(id)).catch(() => {});
    } catch (error) {
      priorityStops.delete(id);
      updateQueue(id, current => ({ ...current, queuePriority: null, queueHold: 'stopped' }));
      throw error;
    }
    return { task: get(id), delivery: 'stopping' };
  }

  function expirePriorityStop(id, entryId) {
    if (get(id)) updateQueue(id, current => current.queuePriority?.id === entryId
      ? { ...current, queuePriority: null, queueHold: 'unavailable' } : current);
  }

  function remove(id) {
    const task = readAll().find((item) => item.id === id);
    if (!task) return false;
    if (inflight.has(task.id)) throw fail('task has a running worker');
    const worker = readWorker(task.workerId);
    if (workerBusy(worker)) throw fail('task has a running worker');
    const list = readAll();
    const index = indexOf(list, id);
    if (index < 0) return false;
    list.splice(index, 1);
    writeAll(list);
    return true;
  }

  function detectTurnPull(task, run, info) {
    const previous = task.githubPullRequest;
    const workerCwd = taskProjectPathKey(info.cwd);
    if (!github?.detect || !workerCwd || info.status !== 'idle' || !info.output?.includes('/pull/')
      || ['open', 'draft'].includes(previous?.state)) return;
    const token = {};
    pullLookups.set(task.id, token);
    const checkoutOfCurrent = () => {
      if (pullLookups.get(task.id) !== token) return null;
      const current = get(task.id);
      if (!current || current.workerId !== run.workerId || current.worktreeId !== task.worktreeId
        || current.githubPullRequest?.url !== previous?.url || current.githubPullRequest?.state !== previous?.state) return null;
      const checkout = github.checkout(current);
      return taskProjectPathKey(checkout) === workerCwd ? checkout : null;
    };
    void Promise.resolve().then(async () => {
      const checkout = checkoutOfCurrent();
      if (!checkout) return;
      const pull = await github.detect(checkout, { messages: [info.output], startedAt: run.startedAt });
      if (pull && pull.url !== previous?.url && checkoutOfCurrent()) linkGithubPull(task.id, pull);
    }).catch(() => {
      // The agent turn has already settled. GitHub availability can't change its result.
    }).finally(() => {
      if (pullLookups.get(task.id) === token) pullLookups.delete(task.id);
    });
  }

  /**
   * Apply a worker outcome. `settled: false` only records the worker identity
   * (a `wait: false` start); a settled turn moves the task to review, or leaves
   * it in_progress with an error when the worker failed or was cancelled.
   */
  function applyOutcome(id, info) {
    const list = readAll();
    const index = indexOf(list, id);
    if (index < 0) return null;
    const task = list[index];
    const runs = runList(task);
    const runIndex = lastRunningIndex(runs);
    const at = info.at;
    const next = { ...task, updatedAt: at };
    if (typeof info.workerId === 'string' && info.workerId.length > 0) next.workerId = info.workerId;
    if (typeof info.sessionId === 'string' && info.sessionId.length > 0) next.sessionId = info.sessionId;

    if (!info.settled) {
      if (runIndex >= 0) {
        runs[runIndex] = { ...runs[runIndex], workerId: next.workerId ?? runs[runIndex].workerId ?? null };
      }
      next.runs = runs;
      list[index] = next;
      writeAll(list);
      return clone(next);
    }

    if (runIndex < 0) {
      // Nothing is running any more (stop/settle already recorded the turn).
      next.runs = runs;
      list[index] = next;
      writeAll(list);
      return clone(next);
    }

    let status = 'done';
    if (info.status === 'cancelled') status = 'cancelled';
    else if (info.status === 'failed' || info.status === 'interrupted') status = 'failed';
    const error = status === 'failed'
      ? (messageOf(info.error) || 'worker failed').slice(0, MAX_ERROR_CHARS)
      : status === 'cancelled' ? 'cancelled' : null;

    if (status === 'done') {
      next.stage = 'review';
      next.error = null;
    } else {
      next.stage = 'in_progress';
      next.error = error;
      next.queueHold = task.queueHold === 'uncertain' ? task.queueHold : (status === 'cancelled' ? 'stopped' : 'failed');
    }

    runs[runIndex] = {
      workerId: next.workerId ?? null,
      startedAt: Number.isFinite(runs[runIndex].startedAt) ? runs[runIndex].startedAt : at,
      endedAt: Number.isFinite(runs[runIndex].endedAt) ? runs[runIndex].endedAt : at,
      status,
      outputPreview: status === 'done' ? outputPreviewOf(info.output) : '',
      error,
    };
    next.runs = runs;
    list[index] = next;
    writeAll(list);
    if (status === 'done') detectTurnPull(next, runs[runIndex], info);
    return clone(next);
  }

  const start = (id, options) => run(id, options, null);
  const followup = (id, prompt, options) => run(id, options, textOf(prompt, 'prompt', MAX_PROMPT_CHARS, true));

  function sendQueuedReply(id, entryId, options = {}) {
    return run(id, { wait: false, ...options }, null,
      { id: textOf(entryId, 'entryId', MAX_ID_CHARS, true), approved: options?.approved === true });
  }

  async function run(id, options = {}, reply, queued) {
    const { wait = true, timeoutSeconds, signal, exec } = isObject(options) ? options : {};
    if (!workers || typeof workers.start !== 'function') throw fail('workers are not available');
    const list = readAll();
    const index = indexOf(list, id);
    if (index < 0) throw fail('unknown task');
    const task = list[index];
    const teamProfileId = Object.hasOwn(task, 'teamProfileId') ? task.teamProfileId : exec?.teamProfileId;
    const workerExec = teamProfileId === undefined ? exec : { ...exec, teamProfileId };
    if (inflight.has(task.id) || priorityStops.has(task.id)) throw fail('task is already running or shutting down');
    const priority = queued?.priority ? queuedPriority(task.queuePriority) : null;
    if (queued?.priority && (priority?.id !== queued.id || priority.workerId !== task.workerId)) {
      throw fail('The priority reply is no longer available.');
    }
    if (task.queuePriority && !priority) throw fail('A priority reply is pending.');
    const linked = readWorker(task.workerId);
    if (priority?.sessionId && priority.sessionId !== linked?.sessionId) {
      throw fail('The worker session changed before the priority reply could be sent.');
    }
    if (workerBusy(linked)) throw fail('task is already running');
    const queue = queuedReplies(task);
    const isReply = reply !== null || Boolean(queued);
    const { resumable, agent: targetAgent, mode: targetMode } = approvalTarget(task, linked, isReply);
    if (isReply) {
      if (task.stage === 'completed') throw fail('Reopen the task before sending a reply.');
      if (task.runs?.at?.(-1)?.status === 'running') throw fail('task is already running');
      if (!resumable && task.stage !== 'pending') throw fail('This task has no resumable worker session.');
      if (!queued && queue.length) throw fail('Send or remove the queued replies first.');
      if (queued) {
        if (!resumable) throw fail('This task has no resumable worker session.');
        if (task.queueClaim || task.queueHold === 'uncertain') throw fail('Resolve the uncertain delivery before sending more replies.');
        const entry = priority ? queue.find(entry => entry.id === priority.id) : queue[0];
        if (entry?.id !== queued.id) throw fail('Only the first queued reply can be sent.');
        if (task.queueEditing === queued.id) throw fail('Finish editing this queued reply first.');
        if (requiresFullApproval(task, linked) && !queued.approved) throw fail('Full access requires approval.');
        reply = entry.prompt;
      }
    } else if (typeof task.description !== 'string' || !task.description.trim()) throw fail('task description is required to start');
    assertApprovalSupported(targetAgent, targetMode);
    const cwd = cwdFor(task);
    if (resumable && !workerMatchesCheckout(linked, cwd)) {
      throw fail('The worker belongs to the task’s original checkout. Restore that checkout before continuing.');
    }

    const at = clock();
    const prompt = reply ?? promptOf(task);
    const run = {
      workerId: task.workerId ?? null,
      startedAt: at,
      endedAt: null,
      status: 'running',
      outputPreview: '',
      error: null,
    };
    const started = {
      ...task,
      ...(teamProfileId === undefined ? {} : { teamProfileId }),
      stage: 'in_progress',
      error: null,
      startedAt: at,
      completedAt: null,
      updatedAt: at,
      runs: [...runList(task), run].slice(-MAX_RUNS),
      ...(!queued && !queue.length ? { queueHold: null } : {}),
      ...(queued ? { queueClaim: queued.id } : {}),
      ...(priority ? { queuePriority: null, queueHold: priority.hold } : {}),
    };
    list[index] = started;
    // Persist the running state before any worker turn is awaited.
    writeAll(list);
    inflight.add(task.id);

    let result;
    try {
      if (resumable) {
        result = await workers.followup({
          id: task.workerId,
          prompt,
          wait,
          timeoutSeconds,
          signal,
        });
      } else {
        result = await workers.start({
          agent: started.agent,
          model: started.model,
          prompt,
          name: started.title,
          cwd,
          approval: started.approval,
          // The first turn carries the task's effort and provider row; a followup
          // reuses the values the worker stored when it was created.
          effort: started.effort ?? null,
          providerId: started.providerId ?? null,
          ...(typeof started.teamProfileId === 'string' ? { exactProvider: true } : {}),
          wait,
          timeoutSeconds,
          signal,
          exec: workerExec,
        });
      }
    } catch (error) {
      inflight.delete(task.id);
      if (queued) finishQueueClaim(task.id, queued.id, false);
      applyOutcome(task.id, {
        settled: true,
        status: 'failed',
        error: messageOf(error),
        at: clock(),
        workerId: null,
        sessionId: null,
        output: '',
      });
      throw error;
    }
    inflight.delete(task.id);
    if (queued) finishQueueClaim(task.id, queued.id, true);

    return applyOutcome(task.id, {
      settled: wait !== false,
      status: typeof result?.status === 'string' ? result.status : '',
      workerId: typeof result?.id === 'string' && result.id.length > 0 ? result.id : null,
      sessionId: typeof result?.sessionId === 'string' && result.sessionId.length > 0 ? result.sessionId : null,
      output: typeof result?.lastOutput === 'string' ? result.lastOutput : '',
      cwd: result?.cwd,
      error: result?.error ?? null,
      at: clock(),
    });
  }

  function finishQueueClaim(id, entryId, accepted) {
    updateQueue(id, (task) => {
      if (task.queueClaim !== entryId) return task;
      if (accepted && task.queueHold === 'stopped' && task.runs?.at?.(-1)?.status === 'cancelled') {
        // Stop may have happened while the existing worker resumed through its
        // async admission wrapper. Stop the newly admitted turn too.
        try { workers.cancel?.(task.workerId); } catch { /* the board stays held */ }
      }
      const queue = queuedReplies(task);
      const remaining = accepted ? queue.filter(entry => entry.id !== entryId) : queue;
      return { ...task, queue: remaining, queueClaim: null,
        queueHold: !remaining.length && task.queueHold === 'approval' ? null : task.queueHold ?? null };
    });
  }

  async function resumeQueue(id) {
    if (priorityStops.has(id)) throw fail('The original worker is still shutting down.');
    preflightStart(id, { isReply: true });
    sync(id);
    const task = updateQueue(id, (current) => {
      if (!queuedReplies(current).length) return current;
      if (current.stage === 'completed') throw fail('Reopen the task before resuming replies.');
      if (current.queuePriority) throw fail('A priority reply is pending.');
      if (current.queueClaim || current.queueHold === 'uncertain') throw fail('Resolve the uncertain delivery before sending more replies.');
      const worker = readWorker(current.workerId);
      const queueHold = worker && !workerMatchesTaskCheckout(current, worker) ? 'unavailable'
        : requiresFullApproval(current, worker) ? 'approval' : null;
      return current.queueHold === queueHold ? current : { ...current, queueHold };
    });
    if (!queuedReplies(task).length || task.queueHold || inflight.has(id) || queuedReplies(task)[0]?.id === task.queueEditing) return task;
    const worker = readWorker(task.workerId);
    if (workerBusy(worker)) return task;
    if (!hasResumableWorker(worker)) return holdQueue(id, 'unavailable');
    if (task.runs?.at?.(-1)?.status === 'running') return task;
    return dispatchQueuedReply(task);
  }

  function holdQueue(id, reason) {
    return updateQueue(id, task => task.queueHold || task.stage === 'completed' || !queuedReplies(task).length
      ? task : { ...task, queueHold: reason });
  }

  async function dispatchQueuedReply(task) {
    try {
      return await sendQueuedReply(task.id, queuedReplies(task)[0].id, { wait: false });
    } catch {
      return holdQueue(task.id, 'failed');
    }
  }

  async function dispatchPriorityReply(id) {
    const task = get(id);
    const priority = queuedPriority(task?.queuePriority);
    if (!priority) return task;
    try {
      return await run(id, { wait: false }, null, { id: priority.id, approved: priority.approved, priority: true });
    } catch (error) {
      updateQueue(id, current => current.queuePriority?.id === priority.id
        ? { ...current, queuePriority: null, queueHold: 'failed' } : current);
      throw error;
    }
  }

  async function drainQueuedReplies() {
    for (const candidate of readAll()) {
      const deadline = priorityStops.get(candidate.id);
      if (deadline !== undefined) {
        if (clock() >= deadline && candidate.queuePriority) expirePriorityStop(candidate.id, candidate.queuePriority.id);
        continue;
      }
      const running = candidate.stage === 'in_progress' && candidate.runs?.at?.(-1)?.status === 'running';
      if (candidate.stage === 'completed' || (!running && !queuedReplies(candidate).length) || inflight.has(candidate.id)) continue;
      const task = sync(candidate.id);
      if (!task || !queuedReplies(task).length || task.queueClaim) continue;
      const worker = readWorker(task.workerId);
      if (task.queuePriority) {
        if (workerBusy(worker) || task.runs?.at?.(-1)?.status === 'running') continue;
        if (!workerMatchesTaskCheckout(task, worker)) {
          expirePriorityStop(task.id, task.queuePriority.id);
          continue;
        }
        try { await dispatchPriorityReply(task.id); } catch { /* Keep the queue held for the user. */ }
        continue;
      }
      if (task.queueHold || queuedReplies(task)[0]?.id === task.queueEditing) continue;
      if (worker && !workerMatchesTaskCheckout(task, worker)) holdQueue(task.id, 'unavailable');
      else if (requiresFullApproval(task, worker)) holdQueue(task.id, 'approval');
      else if (workerBusy(worker)) continue;
      else if (!hasResumableWorker(worker)) holdQueue(task.id, 'unavailable');
      else if (task.runs?.at?.(-1)?.status === 'running') continue;
      else if (worker.status !== 'idle') holdQueue(task.id, 'failed');
      else await dispatchQueuedReply(task);
    }
  }

  /** Poll a linked worker and apply its outcome once; safe to call repeatedly. */
  function sync(id) {
    const list = readAll();
    const index = indexOf(list, id);
    if (index < 0) return null;
    const task = list[index];
    const unchanged = clone(task);
    if (task.stage !== 'in_progress' || !task.workerId || inflight.has(task.id) || task.runs?.at?.(-1)?.status !== 'running') return unchanged;
    const worker = readWorker(task.workerId);
    if (!worker) return unchanged;
    if (!['idle', 'failed', 'cancelled', 'interrupted'].includes(worker.status)) return unchanged;
    return applyOutcome(task.id, {
      settled: true,
      status: worker.status,
      workerId: worker.id,
      sessionId: worker.sessionId ?? null,
      output: worker.lastOutput ?? '',
      cwd: worker.cwd,
      error: worker.error ?? null,
      at: clock(),
    }) ?? unchanged;
  }

  function settle(id) {
    const list = readAll();
    const index = indexOf(list, id);
    if (index < 0) throw fail('unknown task');
    const at = clock();
    const task = list[index];
    const next = { ...task, stage: 'completed', completedAt: at, updatedAt: at, queuePriority: null,
      ...(queuedReplies(task).length && !task.queueHold ? { queueHold: 'settled' } : {}) };
    list[index] = next;
    writeAll(list);
    return clone(next);
  }

  function reopen(id) {
    const list = readAll();
    const index = indexOf(list, id);
    if (index < 0) throw fail('unknown task');
    const at = clock();
    const next = { ...list[index], stage: 'review', completedAt: null, updatedAt: at };
    list[index] = next;
    writeAll(list);
    return clone(next);
  }

  function stop(id, keepPriority = false) {
    const list = readAll();
    const index = indexOf(list, id);
    if (index < 0) throw fail('unknown task');
    const task = list[index];
    const at = clock();
    if (task.workerId && workers && typeof workers.cancel === 'function') {
      try {
        workers.cancel(task.workerId);
      } catch {
        // The worker may already be gone; the board state still has to settle.
      }
    }
    if (!task.queueClaim) inflight.delete(task.id);
    const runs = runList(task);
    const runIndex = lastRunningIndex(runs);
    if (runIndex >= 0) {
      runs[runIndex] = {
        ...runs[runIndex],
        status: 'cancelled',
        endedAt: Number.isFinite(runs[runIndex].endedAt) ? runs[runIndex].endedAt : at,
        outputPreview: '',
        error: 'stopped',
      };
    }
    const next = { ...task, stage: 'in_progress', error: 'stopped', updatedAt: at, runs,
      queuePriority: keepPriority ? task.queuePriority ?? null : null,
      queueHold: task.queueHold === 'uncertain' ? task.queueHold : 'stopped' };
    list[index] = next;
    writeAll(list);
    return clone(next);
  }

  return { create, importGithubIssues, createGithubIssueTask, createGithubPullTask, linkGithubPull, unlinkGithubPull, updateGithubLinkStates, update, list, get, remove, start, preflightStart, followup, queueReply, removeQueuedReply, beginQueuedEdit, cancelQueuedEdit,
    updateQueuedReply, reorderQueue, steerReply, sendQueuedReply, sendQueuedNow, queuedReplyRequiresApproval,
    resumeQueue, drainQueuedReplies, sync, settle, reopen, stop };
}
