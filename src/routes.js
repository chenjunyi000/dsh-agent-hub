/** 
 * Host HTTP surface for the browser half.
 *
 * The server is a plain route owner: it never assumes a framework. `serveHttp`
 * adapts Node's IncomingMessage/ServerResponse to the small request object
 * `createRouteHandler` consumes, so the same logic is unit-testable without a
 * socket.
 */
import { architectDraftDestination } from './architect.js';
import { resumeArchitectRun } from './team-pump.js';
import { APPROVAL_MODES } from './approvals.js';
import { PULL_MERGE_METHODS } from './board-github.js';
import { CATALOG, getAgent, publicAgent } from './catalog.js';
import { MAX_PROMPT_CHARS, PLUGIN_ID, ROUTE_PREFIX } from './constants.js';
import { openCodePickerModels, savedOpenCodeModelIds } from './harness-settings.js';
import { providerRows } from './providers.js';
import { modelHealthClear } from './model-health.js';
import { FRESH_NATIVE_CONSOLE_HARNESSES, NATIVE_CONSOLE_HARNESSES } from './native-console-launch.js';
import { validateSkillDeploymentSegment } from './skill-deployment.js';
import { validateSkillRuleMarkdown, validateSkillRuleName } from './skill-rules.js';
import { searchTaskFiles } from './task-file-search.js';
import { canRefreshGithubIssue, GITHUB_PULL_TASK_ACTIONS, taskProjectPathKey } from './tasks.js';
import { resolveTeamScope } from './team.js';
import { PAUSE_REASON, STOP_REASON, selectTeamWorkers } from './team-state.js';
import { assertRouteTeamRosterEnabled, ROUTING_MODES, availablePool, modelRoutingTierModels, routeDetectionSnapshot, routeTask, routingPool, routingStatus, tierModelsOf, unhealthyModels } from './router.js';
import { routeDiagnosticFields } from './route-diagnostics.js';
import { projectSessionWorkers } from './team-sessions.js';
import { VERSION } from './version.js';

export { ROUTE_PREFIX };

const JSON_LIMIT = 64 * 1024;
// The 16 KiB Markdown limit can expand sixfold in JSON, plus room for the rule fields.
const SKILL_RULE_JSON_LIMIT = 6 * 16 * 1024 + 4 * 1024;
const GITHUB_LINK_REFRESH_MS = 5 * 60 * 1000;
// Where the native host half of a session projection came from: the host's own
// descendant catalog, the read-only session headers used when it fails, or no
// trustworthy source at all. The panel needs this to explain an empty list.
const SESSION_HOST_SOURCES = new Set(['catalog', 'sessions', 'unavailable']);
// Keeps a host discovery reason to one panel line (src/team-sessions.js caps it too).
const SESSION_HOST_DIAGNOSTIC_LIMIT = 240;
const TERMINAL_ROUTES = new Set(['tasks', 'projects'].flatMap(owner =>
  ['', '/output', '/activity', '/run-script', '/run-preview', '/input', '/resize'].map(action => `/${owner}/terminals${action}`)));
const SESSION_TERMINAL_ROUTES = new Set(['', '/output', '/input', '/resize'].map(action => '/sessions/terminals' + action));
const SESSION_TERMINAL_STATE = '/sessions/terminal-state';
const LOCAL_SURFACES = new Map([
  ['/conversation-import', '会话导入'],
  ['/progress', '进度快照'],
  ['/project-content-search', '项目内搜索'],
  ['/skill-inventory', 'CLI 技能总览'],
  ['/skill-inventory/compare', 'CLI 技能比对'],
  ['/skill-inventory/deployment', 'CLI 技能部署'],
  ['/skills/rules', 'CLI 规则部署'],
  ['/skill-inventory/commands', 'CLI 命令总览'],
  ['/codex-jobs', 'Codex 后台命令'],
  ['/codex/preferences', 'Codex 全局偏好'],
  ['/design-review', '设计批注'],
  ['/design-review/comment', '设计批注'],
  ['/local-services', '本地服务'],
  ['/resource-usage', '资源用量'],
]);

function routePath(value) {
  return `/${String(value ?? '/').replace(/^\/+|\/+$/g, '')}`;
}

function result(status, body) {
  return { status, body };
}

function fail(status, code, message, extra = {}) {
  return result(status, { ok: false, error: { code, message }, ...extra });
}

function messageOf(error) {
  if (!error) return 'unknown error';
  if (typeof error === 'string') return error;
  return typeof error.message === 'string' && error.message.length > 0
    ? error.message
    : String(error);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const NOTE_SCOPE_MAX = 512;
const MESSAGE_LIMIT_MAX = 200;
const GLOBAL_NOTE_SCOPE = 'global';
const TEAM_REPORT_LIMIT = 1_000;

/**
 * The note scope a request named. An omitted or blank value is the legacy
 * `global` blackboard; anything that cannot be a scope is `null` so the route
 * can answer 400 instead of silently reading another team's notes.
 */
function noteScopeOf(value) {
  if (value === undefined || value === null) return GLOBAL_NOTE_SCOPE;
  if (typeof value !== 'string') return null;
  const scope = value.trim();
  if (scope.length === 0) return GLOBAL_NOTE_SCOPE;
  return scope.length <= NOTE_SCOPE_MAX ? scope : null;
}

/**
 * The message scope a request named. Unlike notes, an omitted or blank value
 * keeps the legacy unscoped read (the client's "load more" without a team);
 * an unusable value is `null` so the route can answer 400 instead of silently
 * reading another team's mailbox.
 */
function messageScopeOf(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') return null;
  const scope = value.trim();
  if (scope.length === 0) return undefined;
  return scope.length <= NOTE_SCOPE_MAX ? scope : null;
}

/** A persisted counter as a non-negative integer, never NaN. */
function wholeNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.trunc(number) : 0;
}

/** A bounded optional text field (the store already trims and caps these). */
function limitedText(value, max) {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, max) : null;
}

/**
 * The session-facing team card. The objective, config and worker transcripts
 * stay in the store/team tools: the browser needs one status line, so the
 * overview never ships the objective or anything unbounded.
 */
function publicTeamSnapshot(team) {
  if (!isPlainObject(team)) return null;
  return {
    scope: typeof team.scope === 'string' && team.scope.length > 0 ? team.scope : null,
    status: typeof team.status === 'string' && team.status.length > 0 ? team.status : null,
    round: wholeNumber(team.round),
    generation: wholeNumber(team.generation),
    dispatchRevision: wholeNumber(team.dispatchRevision),
    reviewedRevision: wholeNumber(team.reviewedRevision),
    updatedAt: wholeNumber(team.updatedAt),
    summary: limitedText(team.summary, TEAM_REPORT_LIMIT),
    error: limitedText(team.error, TEAM_REPORT_LIMIT),
  };
}

/** True only for a browser request that claims a different http(s) host. */
export function isCrossSite({ origin, host } = {}) {
  if (typeof origin !== 'string' || origin.length === 0) return false;
  if (origin === 'null' || origin.startsWith('file:')) return false;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return parsed.host !== host;
  } catch {
    return false;
  }
}

function agentsWith(snapshot) {
  return CATALOG.map((entry) => publicAgent(entry, snapshot?.[entry.id]));
}

/** Fields a task write may carry; everything else on a task is internal. */
const TASK_FIELDS = ['title', 'description', 'agent', 'model', 'providerId', 'approval', 'cwd', 'files', 'worktreeId', 'effort'];

function validTaskWorktreeId(value) {
  return value == null || (typeof value === 'string' && value.length <= 200 && value === value.trim() && !value.includes('\0'));
}

function validGithubRepoUrl(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024;
}

/** Copy only the named fields that the caller actually sent. */
function pickFields(source, keys) {
  const picked = {};
  for (const key of keys) {
    if (source[key] !== undefined) picked[key] = source[key];
  }
  return picked;
}

/** Best-effort read for the overview: a broken manager must not hide the rest. */
function attempt(read, fallback) {
  try {
    const value = read();
    return value === undefined || value === null ? fallback : value;
  } catch {
    return fallback;
  }
}

export function createBoardGithubScope(workspaceRoots, worktrees) {
  const registeredProject = value => {
    const key = taskProjectPathKey(value);
    return key ? attempt(workspaceRoots, []).find(root => taskProjectPathKey(root) === key) : null;
  };
  const githubTaskLocation = task => {
    if (!task) return null;
    if (!task.worktreeId) {
      const project = registeredProject(task.cwd);
      return project ? { project, checkout: project } : null;
    }
    const tree = worktrees?.get?.(task.worktreeId);
    const project = tree?.status === 'active' ? registeredProject(tree.repo) : null;
    return project && taskProjectPathKey(tree.path) ? { project, checkout: tree.path } : null;
  };
  const githubTaskCheckout = task => githubTaskLocation(task)?.checkout ?? null;
  const projectLocation = (project, worktreeId) => {
    const root = registeredProject(project);
    if (!root) return null;
    if (!worktreeId) return { project: root, checkout: root };
    const tree = worktrees?.get?.(worktreeId);
    return tree?.status === 'active' && taskProjectPathKey(tree.repo) === taskProjectPathKey(root) && taskProjectPathKey(tree.path)
      ? { project: root, checkout: tree.path } : null;
  };
  const projectCheckoutKey = (project, worktreeId) => taskProjectPathKey(projectLocation(project, worktreeId)?.checkout);
  return { registeredProject, githubTaskCheckout, githubTaskLocation, projectCheckoutKey, projectLocation };
}

/** The empty usage snapshot: what /overview shows when usage is unavailable. */
function emptyUsage() {
  return { updatedAt: 0, ttlMs: 0, refreshTtlMs: 0, timeoutMs: 0, providers: {} };
}

/** The zero sub-worker digest: what /overview shows when the roster is unavailable. */
function emptySubagentDigest() {
  return { total: 0, running: 0, ready: 0, blocked: 0, done: 0, failed: 0 };
}

/** The empty release snapshot: what /overview shows when updates are unavailable. */
function emptyUpdates() {
  return { checkedAt: 0, agents: {} };
}

/** Route bound for `POST /updates/check`: a pass that outlives it keeps running. */
const UPDATES_CHECK_TIMEOUT_MS = 20_000;

/**
 * Resolve with the promise's settled value, or `null` once `timeoutMs` passes.
 * The promise itself must already absorb rejections; this only bounds the wait.
 */
function bounded(promise, timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref?.();
    promise.then(finish, () => finish(null));
  });
}

/** Sub-workers hang off the architect by default, or off one direct worker. */
function subagentParent(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : 'architect';
}

/**
 * createRouteHandler({ store, detector, runner, tasks, worktrees, approvals,
 *   models, coordination, subagents, accounts, usage, updates, now }) →
 *   async ({ method, pathname, query, body, headers }) => { status, body }
 *
 * The P5 managers (and the sub-worker roster) are optional: a missing one only
 * fails its own routes.
 * `pathname` is relative to ROUTE_PREFIX (serveHttp strips it).
 */
export function createRouteHandler({
  store, detector, runner, secrets, accounts, workers, architect, teamState,
  tasks, worktrees, approvals, models, coordination, sendTeamMessage, subagents, subagentScheduler, usage, usageActivity, updates, engine, harnessSettings, connections, connectionPool, taskLimits, btw, rewind, threadFind, sessionExport, conversationImport, recipes, turnChanges, changeReview, accountQuota, tokenSaver, tokenSaverUsage, rtk, architectDrafts, moodboards, boardSession, boardAttachments,
  isConnectionActive = engine?.isActive,
  workspaceRoots = () => [],
  boardGithub,
  boardChanges,
  boardTerminal,
  nativeConsole,
  boardRunPreview,
  visualProgress,
  progressSession,
  teamSessionAllowed,
  syncTeamSessions,
  searchProjectContent,
  contentSearchRoot,
  skillInventory,
  skillComparison,
  deploySkill,
  manageSkillRule,
  codexGlobalPreferences,
  commandInventory,
  codexJobsSession,
  designReview,
  designReviewRoot,
  localServices,
  resourceUsage,
  githubPullWrites = new Set(),
  now = Date.now,
  updatesCheckTimeoutMs = UPDATES_CHECK_TIMEOUT_MS,
} = {}) {
  if (!store || !detector || !runner) throw new Error('createRouteHandler requires store, detector and runner');

  const missing = (label, plural = true) => fail(500, 'INTERNAL', `${label} ${plural ? 'are' : 'is'} unavailable`);
  const methodNotAllowed = (method) => fail(405, 'METHOD_NOT_ALLOWED', `${method} is not supported`);
  const idIn = (body) => (typeof body.id === 'string' && body.id.trim().length > 0 ? body.id.trim() : '');
  const { registeredProject, githubTaskCheckout, githubTaskLocation, projectCheckoutKey, projectLocation } = createBoardGithubScope(workspaceRoots, worktrees);
  const taskTerminalScope = taskId => {
    const task = tasks?.get(taskId);
    const cwd = githubTaskCheckout(task);
    return cwd ? { taskId, cwd, worktreeId: task.worktreeId ?? null } : null;
  };
  const projectTerminalScope = ({ projectPath, worktreeId }) => {
    const location = projectLocation(projectPath, worktreeId);
    return location ? { projectPath: location.project, cwd: location.checkout, worktreeId } : null;
  };

  async function terminalRoute(method, pathname, query, body) {
    const session = SESSION_TERMINAL_ROUTES.has(pathname);
    const project = pathname.startsWith('/projects/');
    if (!boardTerminal || (session ? !nativeConsole : !project && !tasks)) {
      return missing(session ? 'Native terminal' : project ? 'Project terminal' : 'Task terminal', false);
    }
    const list = pathname.endsWith('/terminals');
    const output = pathname.endsWith('/output');
    const activity = pathname.endsWith('/activity');
    const runScript = pathname.endsWith('/run-script');
    const runPreview = pathname.endsWith('/run-preview');
    if (list ? !['GET', 'POST', 'DELETE'].includes(method) : method !== (output || activity || runScript || runPreview ? 'GET' : 'POST')) {
      return methodNotAllowed(method);
    }
    const field = key => method === 'GET' ? query.get(key) : body[key];
    let owner;
    let resolveScope;
    if (session) {
      const sessionId = field('sessionId');
      if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 200 || sessionId.includes('\0')) {
        return fail(400, 'INVALID_BODY', '请选择有效的会话。');
      }
      engine.checkNativeConsoleAccess(sessionId);
      owner = { sessionId };
    } else if (project) {
      const projectPath = field('projectPath');
      if (typeof projectPath !== 'string' || projectPath.length > 32767 || !taskProjectPathKey(projectPath)) {
        return fail(400, 'INVALID_BODY', '请选择有效的项目目录。');
      }
      const worktreeId = field('worktreeId') ?? null;
      if (worktreeId !== null && (typeof worktreeId !== 'string' || !worktreeId.trim() || worktreeId.length > 200 || worktreeId.includes('\0'))) {
        return fail(400, 'INVALID_BODY', '请选择有效的工作树。');
      }
      owner = { projectPath, worktreeId };
      resolveScope = () => projectTerminalScope(owner);
    } else {
      const taskId = field('taskId');
      if (typeof taskId !== 'string' || !taskId || taskId.length > 200) return fail(400, 'INVALID_BODY', '请选择有效的任务。');
      owner = taskId;
      resolveScope = () => taskTerminalScope(owner);
    }
    const terminalId = field('terminalId');
    if (((!list && !runScript) || method === 'DELETE') && (typeof terminalId !== 'string' || !terminalId || terminalId.length > 128)) {
      return fail(400, 'INVALID_BODY', '请选择有效的终端。');
    }
    if (method === 'DELETE' && !project) return result(200, { ok: true, closed: await boardTerminal.close(owner, terminalId) });
    const scope = resolveScope?.();
    if (!session && !scope) {
      boardTerminal.reconcile(owner);
      return fail(404, 'NOT_FOUND', project ? '项目目录或工作树不可用。' : '任务的项目目录或工作树不可用。');
    }
    if (method === 'DELETE') return result(200, { ok: true, closed: await boardTerminal.close(owner, terminalId) });
    if (list) {
      if (method === 'GET') return result(200, { ok: true, terminals: boardTerminal.list(owner) });
      if (body.kind !== undefined && body.kind !== 'run') return fail(400, 'INVALID_BODY', '终端类型无效。');
      if (session && body.harness !== undefined && !NATIVE_CONSOLE_HARNESSES.includes(body.harness)) {
        return fail(400, 'INVALID_BODY', '请选择有效的 CLI。');
      }
      if (session && body.fresh !== undefined
        && (typeof body.fresh !== 'boolean' || !FRESH_NATIVE_CONSOLE_HARNESSES.includes(body.harness))) {
        return fail(400, 'INVALID_BODY', '终端会话状态无效。');
      }
      const size = { cols: body.cols, rows: body.rows };
      const target = body.fresh !== undefined ? [body.harness, body.fresh] : body.harness === undefined ? [] : [body.harness];
      const terminal = session ? await nativeConsole.start(owner.sessionId, size, ...target)
        : body.kind === 'run'
        ? await boardTerminal.startRun(scope, size, resolveScope)
        : await boardTerminal.start(scope, size, resolveScope);
      return result(200, { ok: true, terminal });
    }
    if (runScript) return result(200, { ok: true, script: await boardTerminal.inspectRunScript(scope, resolveScope) });
    if (runPreview) {
      if (typeof boardRunPreview?.prepare !== 'function') return missing('Run preview', false);
      return result(200, { ok: true, url: await boardTerminal.runPreview(owner, terminalId, boardRunPreview) });
    }
    if (output) {
      const after = query.get('after') ?? '0';
      if (!/^\d{1,16}$/.test(after)) return fail(400, 'INVALID_BODY', '终端输出位置无效。');
      return result(200, { ok: true, ...boardTerminal.read(owner, terminalId, Number(after)) });
    }
    if (activity) return result(200, { ok: true, activity: await boardTerminal.activity(owner, terminalId) });
    if (pathname.endsWith('/input')) await boardTerminal.input(owner, terminalId, body.data);
    else await boardTerminal.resize(owner, terminalId, { cols: body.cols, rows: body.rows });
    return result(200, { ok: true });
  }
  const githubLinkRefresh = new Map();
  const githubMergingPulls = new Set();
  const linkKey = (kind, url) => `${kind}:${url.toLowerCase()}`;
  const tasksInProject = key => tasks.list({ limit: 200 }).filter(task => {
    const worktree = task.worktreeId ? worktrees?.get?.(task.worktreeId) : null;
    return taskProjectPathKey(worktree?.repo ?? task.cwd) === key;
  });

  async function refreshGithubLinks(cwd, force) {
    const key = taskProjectPathKey(cwd);
    const previous = githubLinkRefresh.get(key);
    if (previous?.pending) return previous.pending;
    const currentTime = now();
    if (!force && previous && currentTime - previous.at < GITHUB_LINK_REFRESH_MS) return { updated: 0, skipped: 'recent' };
    for (const [project, entry] of githubLinkRefresh) {
      if (!entry.pending && currentTime - entry.at >= GITHUB_LINK_REFRESH_MS) githubLinkRefresh.delete(project);
    }
    const targets = tasksInProject(key).flatMap(task => [
      { id: task.id, kind: 'issue', previous: task.githubIssue }, { id: task.id, kind: 'pull', previous: task.githubPullRequest },
    ].filter(target => typeof target.previous?.url === 'string'));
    if (!targets.length) return { updated: 0 };
    const links = new Map(targets.map(({ kind, previous: source }) => [linkKey(kind, source.url), { kind, number: source.number, url: source.url }]));
    const pending = (async () => {
      const found = await boardGithub.readLinkStates(cwd, [...links.values()]);
      if (!registeredProject(cwd) || !found.length) return { updated: 0 };
      const results = new Map(found.map(value => [linkKey(value.kind, value.url), value]));
      const currentIds = new Set(tasksInProject(key).map(task => task.id));
      const updates = targets.filter(target => currentIds.has(target.id)).map(target => ({
        ...target, value: results.get(linkKey(target.kind, target.previous.url)),
      })).filter(target => target.value);
      return { updated: tasks.updateGithubLinkStates(updates) };
    })();
    githubLinkRefresh.set(key, { at: currentTime, pending });
    try { return await pending; }
    finally { githubLinkRefresh.set(key, { at: now() }); }
  }
  const codexPreferenceWrites = new Map();
  const resumingArchitectRuns = new Set();
  const startingArchitectDrafts = new Set();

  /** `task_controls.rs::preference_gate`: serialize acknowledgement and persistence for each task. */
  async function saveCodexPreference(sessionId, action, enabled, connectionEpoch) {
    const model = engine?.codexPreferenceModel?.(sessionId);
    const preferenceConflict = () => {
      if ((connections?.contextEpoch?.(sessionId) ?? null) !== connectionEpoch) {
        return fail(409, 'BUSY', "The task's Codex connection changed. Open its settings again.");
      }
      if (engine?.codexPreferenceModel?.(sessionId) !== model) {
        return fail(409, 'BUSY', "The task's model changed. Open its settings again.");
      }
      return null;
    };
    const apply = async () => {
      const conflict = preferenceConflict();
      if (conflict) return conflict;
      if ((action === 'plan' || enabled) && !engine?.isActive?.(sessionId)) {
        const answer = await engine?.codexCheckPreference?.(sessionId, action);
        const catalogConflict = preferenceConflict();
        if (catalogConflict) return catalogConflict;
        if (!answer?.ok) return fail(400, 'INVALID_BODY', answer?.error ?? 'Codex model capabilities are unavailable.');
      }
      if (engine?.isActive?.(sessionId)) {
        const answer = await engine.codexChangeSettings?.(sessionId, action, enabled);
        const activeConflict = preferenceConflict();
        if (activeConflict) return activeConflict;
        if (!answer?.ok) return fail(409, 'BUSY', answer?.error ?? 'The active turn did not accept this setting.');
      }
      const records = new Map(Object.entries(store.getSection('codexSettings') ?? {}));
      const { connectionEpoch: storedEpoch = null, ...existing } = records.get(sessionId) ?? {};
      const settings = { ...(storedEpoch === connectionEpoch ? existing : {}), [action]: enabled };
      records.delete(sessionId);
      records.set(sessionId, connectionEpoch ? { ...settings, connectionEpoch } : settings);
      if (records.size > 5000) records.delete(records.keys().next().value);
      store.setSection('codexSettings', Object.fromEntries(records));
      return result(200, { ok: true, settings });
    };
    const previous = codexPreferenceWrites.get(sessionId);
    const pending = previous ? previous.then(apply, apply) : apply();
    codexPreferenceWrites.set(sessionId, pending);
    try {
      return await pending;
    } finally {
      if (codexPreferenceWrites.get(sessionId) === pending) codexPreferenceWrites.delete(sessionId);
    }
  }

  /**
   * The per-harness settings (`src/harness-settings.js`): the program a harness
   * is taken from, and the environment its processes carry. Each change answers
   * with the whole configuration; what the settings refuse is said in their words.
   */
  function harnessSettingsRoute(pathname, body, method) {
    if (!harnessSettings) throw missing('harness settings', false);
    const text = (field) => (typeof body[field] === 'string' ? body[field] : '');
    const refused = (message) => Object.assign(new Error(message), { code: 'AGENT_HUB_INVALID' });
    const harness = () => {
      if (text('provider').length === 0) throw refused('provider is required');
      return text('provider');
    };
    /** One change: the whole configuration answers, or what the settings refused, in their words. */
    const edit = (change) => Promise.resolve().then(change).then(
      (configuration) => result(200, { ok: true, configuration }),
      (error) => {
        // A name that is not a variable's, a path that is not a program's, one variable too many.
        if (error?.code === 'AGENT_HUB_INVALID') return fail(400, 'INVALID_BODY', messageOf(error));
        throw error;
      },
    );
    const writes = ['PUT', 'DELETE'];
    if (method === 'PUT' && pathname === '/harness-settings/executable') {
      return edit(async () => {
        const id = harness();
        const configuration = await harnessSettings.setExecutable(id, text('path'));
        models?.invalidateAgents?.(id === 'claude' ? ['claude', 'glm', 'mimo'] : [id]);
        return configuration;
      });
    }
    // provider_settings.rs::refresh_provider / refresh_all: invalidate launch-dependent
    // catalogs after saving, including any old probes still running.
    const refreshEnvironment = (ids, configuration) => {
      models?.invalidateAgents?.(ids);
      engine?.refresh?.();
      for (const id of ids) usage?.invalidate?.(id);
      return configuration;
    };
    if (writes.includes(method) && pathname === '/harness-settings/environment') {
      return edit(() => {
        const id = harness();
        const configuration = method === 'DELETE'
          ? harnessSettings.removeEnvironmentVariable(id, text('name'))
          : harnessSettings.setEnvironmentVariable(id, text('name'), text('value'));
        return refreshEnvironment([id], configuration);
      });
    }
    if (writes.includes(method) && pathname === '/harness-settings/global-environment') {
      return edit(() => {
        const configuration = method === 'DELETE'
          ? harnessSettings.removeGlobalEnvironmentVariable(text('name'))
          : harnessSettings.setGlobalEnvironmentVariable(text('name'), text('value'));
        return refreshEnvironment(CATALOG.map(({ id }) => id), configuration);
      });
    }
    if (method === 'PUT' && pathname === '/harness-settings/use-global') {
      return edit(() => {
        const id = harness();
        return refreshEnvironment([id], harnessSettings.setUseGlobalEnvironment(id, body.useGlobal === true));
      });
    }
    if (method === 'PUT' && pathname === '/harness-settings/telemetry') {
      return edit(() => harnessSettings.setTelemetryOff(body.off));
    }
    return methodNotAllowed(method);
  }

  function openCodePickerEntry(entry, selected) {
    if (selected.length === 0) return entry;
    return {
      ...entry,
      ok: true,
      error: null,
      models: openCodePickerModels(Array.isArray(entry?.models) ? entry.models : [], selected),
      notice: entry?.ok === true ? '仅显示已选的 OpenCode 模型。' : '正在使用已保存的 OpenCode 模型范围。',
    };
  }

  function pickerCatalog(catalog) {
    const selected = savedOpenCodeModelIds(store);
    if (selected.length === 0) return catalog;
    return { ...catalog, agents: { ...catalog?.agents, opencode: openCodePickerEntry(catalog?.agents?.opencode, selected) } };
  }

  /** Live, unused approval for one dedupe key (approvals.list is newest first). */
  function approvedFor(dedupeKey) {
    const records = approvals?.list?.() ?? [];
    if (!Array.isArray(records)) return null;
    return records.find((record) => record
      && record.status === 'approved'
      && record.usedAt === null
      && record.dedupeKey === dedupeKey) ?? null;
  }

  /**
   * Run one already-assigned sub-worker row: hand the exact
   * `runTurn(worker, { task, dependsOn, parentId })` input to the roster's
   * injected runner and read the row back. The runner settles the row.
   */
  async function runSubagentTurn(roster, assigned) {
    if (typeof roster.runTurn !== 'function') throw new Error('sub-worker turns are unavailable');
    const input = roster.turnInput(assigned.id);
    const turn = await roster.runTurn(input.worker, input.args);
    const row = (attempt(() => roster.roster(assigned.parentId), []) ?? [])
      .find((item) => item.id === assigned.id) ?? assigned;
    return { subagent: row, worker: turn ?? null };
  }

  /**
   * The live hub rows a team control has to stop. The session projection sees
   * lead-bound rows; the global list sees architect-owned ones. Both are
   * narrowed to the snapshot's scope, and rows the snapshot itself retained are
   * kept so a stopped team can still name every worker it once owned.
   */
  function teamControlWorkers(team) {
    const rows = [];
    try {
      if (typeof team.sessionId === 'string' && team.sessionId.length > 0
        && typeof workers?.listForSession === 'function') {
        const scoped = workers.listForSession(team.sessionId, 200);
        if (Array.isArray(scoped)) rows.push(...scoped);
      }
    } catch {
      // The global list below is still authoritative for architect scopes.
    }
    try {
      const all = workers?.list?.(200);
      if (Array.isArray(all)) rows.push(...all);
    } catch {
      // A broken worker manager leaves the snapshot rows for the caller.
    }
    const byId = new Map();
    for (const worker of selectTeamWorkers(rows, team.scope)) {
      if (typeof worker?.id === 'string' && worker.id.length > 0 && !byId.has(worker.id)) byId.set(worker.id, worker);
    }
    for (const worker of Array.isArray(team.workers) ? team.workers : []) {
      if (typeof worker?.id === 'string' && worker.id.length > 0 && !byId.has(worker.id)) byId.set(worker.id, worker);
    }
    return [...byId.values()];
  }

  /** The saved architect run a resume should continue, if the store has one. */
  function previousArchitectRun(team) {
    let runs = [];
    try {
      runs = typeof store.listArchitectRuns === 'function' ? store.listArchitectRuns(20) : [];
    } catch {
      return null;
    }
    if (!Array.isArray(runs) || runs.length === 0) return null;
    const sessionId = typeof team.sessionId === 'string' && team.sessionId.length > 0 ? team.sessionId : null;
    const objective = typeof team.objective === 'string' && team.objective.trim().length > 0 ? team.objective : null;
    if (sessionId !== null) {
      const bySession = runs.find((row) => row?.sessionId === sessionId
        && (objective === null || row?.goal === objective));
      if (bySession) return bySession;
    }
    if (objective !== null) return runs.find((row) => row?.goal === objective) ?? null;
    return null;
  }

  async function overview(query = new URLSearchParams()) {
    const teamSessionId = query.get('teamSessionId');
    if (teamSessionId !== null && (!teamSessionId || teamSessionId.length > 200 || teamSessionId.includes('\0'))) {
      return fail(400, 'INVALID_BODY', '请选择有效的会话。');
    }
    if (teamSessionId && teamSessionAllowed?.(teamSessionId) === false) {
      return fail(404, 'NOT_FOUND', '找不到此会话。');
    }
    const snapshot = await detector.snapshot();
    // Reconcile wait:false task turns before reporting. The worker settles on
    // its own; without this, a finished turn would stay "in_progress" until a
    // caller remembered to hit /tasks/sync. sync() is idempotent and only
    // touches in_progress tasks whose worker is idle/failed/cancelled.
    if (tasks?.sync && tasks?.list) {
      try {
        for (const task of tasks.list({ stage: 'in_progress', limit: 200 })) {
          try { tasks.sync(task.id); } catch { /* one bad task must not block overview */ }
        }
      } catch { /* overview still renders without reconciliation */ }
    }
    const state = store.get();
    const active = state.profiles.find((profile) => profile.id === state.activeProfileId) ?? state.profiles[0];
    const scope = teamSessionId === null ? undefined : `session:${teamSessionId}`;
    // The persisted team card of this host session. A session may own several
    // scopes (a lead scope and an architect scope); teamForSession picks the
    // newest write. Without a snapshot the card is null and the scope stays
    // null, so a caller never guesses a blackboard another team owns.
    const teamSnapshot = teamSessionId === null
      ? null
      : attempt(() => teamState?.teamForSession?.(teamSessionId) ?? null, null);
    const teamView = publicTeamSnapshot(teamSnapshot);
    const teamScope = teamView?.scope ?? null;
    const coordinationNotes = teamScope !== null
      ? attempt(() => coordination?.listNotes(teamScope), [])
      : (scope ? [] : attempt(() => coordination?.listNotes(), []));
    const scopedWorkers = scope ? attempt(() => workers?.listForSession?.(teamSessionId, 60), null) : null;
    // A session list is for display. Legacy tasks without workerId need their
    // taskId owner checked against every retained worker to detect conflicts.
    const ownershipWorkers = scope ? attempt(() => workers?.list?.(60), []) : null;
    const allWorkers = Array.isArray(scopedWorkers)
      ? scopedWorkers
      : (workers?.list?.(scope ? 60 : 30) ?? []);
    const teamWorkers = scope ? allWorkers.filter(worker => worker.leadSessionId === teamSessionId && !worker.architectScope) : allWorkers;
    const workerIds = new Set(teamWorkers.map(worker => worker.id));
    const teamTasks = attempt(() => tasks?.list({ limit: 100 }), []) ?? [];
    const visibleTasks = scope ? teamTasks.filter(task => {
      if (task.workerId) return workerIds.has(task.workerId);
      // A pending board task may not have its workerId copied back yet. Include
      // it only when exactly one persisted worker points to it, and that worker
      // belongs to this session. Conflicting or missing links remain private.
      const owners = (Array.isArray(ownershipWorkers) ? ownershipWorkers : []).filter(worker => worker.taskId === task.id);
      return owners.length === 1 && workerIds.has(owners[0].id);
    }) : teamTasks;
    // Prune expired approvals before reading the scoped list, keeping the
    // session badge consistent with the normal global pending count.
    const globalPendingApprovals = attempt(() => approvals?.pendingCount(), 0);
    const allApprovals = attempt(() => approvals?.list?.(), []);
    const visibleTaskIds = new Set(visibleTasks.map(task => task.id));
    const visibleApprovals = scope
      ? allApprovals.filter(approval => visibleTaskIds.has(approval?.meta?.taskId))
      : allApprovals;
    const pendingApprovals = scope
      ? visibleApprovals.filter(approval => approval?.status === 'pending').length
      : globalPendingApprovals;
    const childRoster = scope ? (subagents?.roster?.() ?? []).filter(row => row.parentId === scope || workerIds.has(row.parentId)) : [];
    const nativeTeam = scope ? await syncTeamSessions?.(teamSessionId, teamWorkers, childRoster, ownershipWorkers) : null;
    // A sync result may carry verified host rows without a projection (an older
    // host or a partial result); the fallback below must not silently drop them.
    const nativeHosts = Array.isArray(nativeTeam?.hosts) ? nativeTeam.hosts : [];
    const sessionWorkers = scope
      ? (Array.isArray(nativeTeam?.sessionWorkers) ? nativeTeam.sessionWorkers
        : attempt(() => projectSessionWorkers({ rootId: teamSessionId, workers: teamWorkers, roster: childRoster,
          ownershipWorkers, engine, addresses: nativeTeam?.addresses ?? {}, hosts: nativeHosts }), []))
      : undefined;
    // "No native children" and "native discovery could not answer" must not look
    // the same in the panel. An absent or partial sync result is unavailable
    // rather than a silent zero.
    const sessionHostSource = SESSION_HOST_SOURCES.has(nativeTeam?.hostSource) ? nativeTeam.hostSource : 'unavailable';
    const sessionHostDiagnostic = typeof nativeTeam?.hostDiagnostic === 'string' && nativeTeam.hostDiagnostic.length > 0
      ? nativeTeam.hostDiagnostic.slice(0, SESSION_HOST_DIAGNOSTIC_LIMIT)
      : sessionHostSource === 'unavailable' ? 'Host subagent discovery is unavailable.' : '';
    return result(200, {
      ok: true,
      plugin: { id: PLUGIN_ID, version: VERSION },
      host: {
        platform: process.platform,
        node: process.version,
        cwd: process.cwd(),
        now: now(),
      },
      agents: agentsWith(snapshot),
      defaults: state.defaults,
      profiles: state.profiles,
      activeProfileId: state.activeProfileId,
      // `TeamLibrary.enabled` (profiles.rs:83): false after "Use a single agent".
      teamEnabled: state.teamEnabled !== false,
      activeProfile: active,
      providers: providerRows(state, secrets, snapshot),
      routing: state.routing,
      accounts: accounts?.state?.() ?? { accounts: [], active: {}, pools: {}, runs: [] },
      accountPool: attempt(() => accounts?.snapshot?.(), null),
      usage: attempt(() => usage?.cached?.(), emptyUsage()),
      workers: teamWorkers,
      ...(nativeTeam ? { nativeTeam } : {}),
      architectRuns: store.listArchitectRuns(10),
      runs: store.listRuns(20),
      stats: store.stats(),
      tasks: visibleTasks,
      worktrees: attempt(() => worktrees?.list(), []),
      approvals: visibleApprovals,
      pendingApprovals,
      models: attempt(() => pickerCatalog(models?.list()), { updatedAt: 0, providers: {}, agents: {} }),
      // The session engine's provider routes; absent where no `llm` service is.
      engine: attempt(() => engine?.status?.() ?? null, null),
      // The cached release snapshot: a broken manager shows zeros, never a 500.
      updates: attempt(() => updates?.state?.(), emptyUpdates()),
      coordination: {
        // A scoped session sees its team's blackboard, never the global one and
        // never another team's. No team snapshot keeps the former empty list.
        notes: Array.isArray(coordinationNotes) ? coordinationNotes.slice(0, 20) : [],
        messages: attempt(() => coordination?.listMessages({ limit: 20, scope, strictScope: Boolean(scope) }), []),
        unread: attempt(() => coordination?.digest('architect', scope), { unread: 0, latest: null }),
      },
      // Sub-workers of the active parent: the architect unless ?parent_id= names
      // one direct worker. A broken roster shows zeros instead of hiding the page.
      subagents: attempt(
        () => subagents.digest(subagentParent(scope ?? query.get('parent_id'))),
        emptySubagentDigest(),
      ),
      ...(teamSessionId === null ? {} : {
        team: teamView,
        teamScope,
        sessionWorkers,
        sessionHostSource,
        sessionHostDiagnostic,
        sessionTeamProfileId: attempt(() => engine?.sessionTeamProfileId?.(teamSessionId), null),
      }),
    });
  }

  return async function handle(request = {}) {
    const method = String(request.method ?? 'GET').toUpperCase();
    const pathname = routePath(request.pathname);
    const body = request.body ?? {};
    const query = request.query ?? new URLSearchParams();

    try {
      if (pathname === SESSION_TERMINAL_STATE) {
        if (method !== 'GET') return methodNotAllowed(method);
        if (!engine?.nativeConsoleState) return missing('Native terminal', false);
        const sessionId = query.get('sessionId');
        if (!sessionId || sessionId.length > 200 || sessionId.includes('\0')) return fail(400, 'INVALID_BODY', '请选择有效的会话。');
        engine.checkNativeConsoleAccess(sessionId);
        return result(200, { ok: true, ...engine.nativeConsoleState(sessionId) });
      }
      if (TERMINAL_ROUTES.has(pathname) || SESSION_TERMINAL_ROUTES.has(pathname)) return await terminalRoute(method, pathname, query, body);
      if (pathname === '/harness-settings/opencode-models') {
        if (method === 'GET') {
          if (!models?.discoverAgent) return missing('model discovery', false);
          const force = query.get('refresh') === '1';
          const entry = await models.discoverAgent('opencode', { force });
          if (force) engine?.refresh?.();
          return result(200, { ok: true, models: entry.models, selectedModelIds: savedOpenCodeModelIds(store), error: entry.error ?? null });
        }
        if (method !== 'PUT') return methodNotAllowed(method);
        if (!harnessSettings?.setOpenCodeModelIds) return missing('harness settings', false);
        const selectedModelIds = harnessSettings.setOpenCodeModelIds(body.modelIds);
        engine?.refresh?.();
        return result(200, { ok: true, selectedModelIds });
      }
      if (pathname === '/token-saver/tools') {
        if (!rtk) return missing('RTK', false);
        if (method === 'GET') return result(200, { ok: true, rtk: await rtk.get({ refresh: query.get('refresh') === '1' }) });
        if (method === 'POST') return result(200, { ok: true, rtk: await rtk.install() });
        return methodNotAllowed(method);
      }

      if (pathname === '/token-saver' || pathname === '/token-saver/defaults') {
        if (!tokenSaver) return missing('Token Saver', false);
        if (pathname.endsWith('/defaults')) {
          if (method !== 'PUT') return methodNotAllowed(method);
          const sessionId = query.get('sessionId');
          if (sessionId !== null) tokenSaver.get(sessionId);
          const defaults = tokenSaver.setDefaults(body.clear === true ? null : body);
          return result(200, { ok: true, defaults, ...(sessionId === null ? {} : { settings: tokenSaver.get(sessionId) }) });
        }
        if (method !== 'GET' && method !== 'PUT') return methodNotAllowed(method);
        const sessionId = method === 'GET' ? query.get('sessionId') : body.sessionId;
        const settings = method === 'GET' ? tokenSaver.get(sessionId) : tokenSaver.update(sessionId, { packs: body.packs, level: body.level });
        let pressure;
        try { pressure = await tokenSaverUsage?.(sessionId); } catch { /* Older hosts may not expose the meter. */ }
        const { usedTokens, contextWindow } = pressure ?? {};
        const usage = Number.isFinite(usedTokens) && usedTokens >= 0 && Number.isFinite(contextWindow) && contextWindow > 0
          ? { usedTokens, contextWindow } : null;
        return result(200, { ok: true, settings, defaults: tokenSaver.defaults(), rtk: await rtk?.get(), usage });
      }

      if (pathname === '/architect/drafts') {
        if (!architectDrafts) return missing('architect drafts');
        if (method === 'GET') return result(200, { ok: true, drafts: architectDrafts.list() });
        if (method === 'POST') {
          const state = store.get();
          const profileId = state.activeProfileId;
          const destination = architectDraftDestination(state, profileId, connections);
          if (!destination) return fail(409, 'CONFLICT', 'Choose an architect team setup before adding reference images.');
          return result(201, { ok: true, draft: architectDrafts.stage({ goal: body.goal, images: body.images, profileId, destination }) });
        }
        if (method === 'DELETE') {
          if (typeof body.id !== 'string' || !body.id) return fail(400, 'INVALID_BODY', 'An architect draft ID is required.');
          if (startingArchitectDrafts.has(body.id)) return fail(409, 'CONFLICT', 'This architect draft is already starting.');
          return result(200, { ok: true, removed: architectDrafts.remove(body.id) });
        }
        return methodNotAllowed(method);
      }

      if (pathname === '/design-review' || pathname === '/design-review/comment') {
        const list = pathname === '/design-review';
        if (!(list ? method === 'GET' : ['POST', 'PUT', 'DELETE'].includes(method))) return methodNotAllowed(method);
        if (!designReview || !designReviewRoot) return missing('design review', false);
        const sessionId = list ? query.get('sessionId') : body.sessionId;
        if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_:-]{1,160}$/.test(sessionId)) {
          return fail(400, 'INVALID_BODY', '请选择一个会话。');
        }
        const cwd = await designReviewRoot(sessionId, request.signal);
        if (!cwd) return fail(404, 'NOT_FOUND', '找不到此会话的项目目录。');
        try {
          if (list) return result(200, { ok: true, ...await designReview.list(cwd) });
          if (method === 'POST') return result(201, { ok: true, comment: await designReview.comment(cwd, body) });
          if (method === 'PUT') return result(200, { ok: true, comment: await designReview.resolve(cwd, body.id, body.note) });
          return result(200, { ok: true, removed: await designReview.remove(cwd, body.id) });
        } catch (error) {
          if (error?.code === 'AGENT_HUB_DESIGN_NOT_FOUND') return fail(404, 'NOT_FOUND', messageOf(error));
          if (error?.code === 'AGENT_HUB_INVALID_DESIGN') return fail(400, 'INVALID_BODY', messageOf(error));
          return fail(500, 'INTERNAL', '无法读取或保存项目设计批注。');
        }
      }
      if (pathname === '/resource-usage') {
        if (method !== 'GET') return methodNotAllowed(method);
        if (!resourceUsage) return missing('resource usage', false);
        try {
          return result(200, { ok: true, snapshot: await resourceUsage() });
        } catch {
          return fail(503, 'RESOURCE_USAGE_UNAVAILABLE', '暂时无法读取资源用量，请刷新重试。');
        }
      }
      if (pathname === '/local-services') {
        if (method !== 'GET') return methodNotAllowed(method);
        if (!localServices) return missing('local services', false);
        const sessionId = query.get('sessionId');
        if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_:-]{1,160}$/.test(sessionId)) {
          return fail(400, 'INVALID_BODY', '请选择一个会话。');
        }
        try {
          const inventory = await localServices(sessionId, request.signal);
          if (!inventory) return fail(404, 'NOT_FOUND', '找不到此会话。');
          return result(200, { ok: true, ...inventory });
        } catch (error) {
          if (error?.code === 'LOCAL_SERVICES_UNSUPPORTED') return fail(501, error.code, messageOf(error));
          return fail(503, 'LOCAL_SERVICES_UNAVAILABLE', '无法读取本机监听端口，请刷新重试。');
        }
      }
      if (pathname === '/codex/preferences') {
        if (method !== 'GET' && method !== 'PUT') return methodNotAllowed(method);
        if (!codexGlobalPreferences) return missing('Codex global preferences', false);
        const writing = method === 'PUT';
        const { connectionId, id, value, revision } = writing ? body : { connectionId: query.get('connectionId') };
        const validId = connectionId == null || (typeof connectionId === 'string' && /^[a-f0-9-]{36}$/i.test(connectionId));
        const validField = id === 'personality' ? ['none', 'friendly', 'pragmatic'].includes(value)
          : typeof id === 'string' && /^feature:[a-zA-Z0-9_]{1,128}$/.test(id) && typeof value === 'boolean';
        if (!validId || (writing && (!validField || typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)))) {
          return fail(400, 'INVALID_BODY', '请选择有效的 Codex 偏好。');
        }
        const view = await codexGlobalPreferences({ connectionId: connectionId ?? null, id, value, revision, signal: request.signal });
        if (!view) return fail(404, 'NOT_FOUND', '找不到此 Codex 连接。');
        return view.ok ? result(200, view) : fail(502, 'CODEX_PREFERENCES', view.error);
      }
      if (pathname === '/skills/rules') {
        if (method !== 'POST') return methodNotAllowed(method);
        if (!manageSkillRule) return missing('CLI rule deployment', false);
        const { sessionId, name, markdown, target, token, acknowledge, action } = body;
        const opaqueId = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
        const applying = action !== undefined || token !== undefined || target !== undefined || acknowledge !== undefined;
        if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_:-]{1,160}$/.test(sessionId)
          || (name !== undefined && !validateSkillRuleName(name))
          || (markdown !== undefined && (!name || !validateSkillRuleMarkdown(markdown)))
          || (applying && (!name || !opaqueId(target) || !opaqueId(token)
            || !['deploy', 'update', 'restore', 'deactivate'].includes(action)
            || (action !== 'deactivate' && markdown === undefined)
            || (acknowledge !== undefined && typeof acknowledge !== 'boolean')))) {
          return fail(400, 'INVALID_BODY', '请选择有效的规则名称、Markdown 和部署位置。');
        }
        const view = await manageSkillRule(sessionId, { name, markdown, target, token, acknowledge, action }, request.signal);
        return view ? result(200, { ok: true, ...view }) : fail(404, 'NOT_FOUND', '找不到此会话的项目目录。');
      }
      if (pathname === '/skill-inventory/deployment') {
        if (method !== 'GET' && method !== 'POST') return methodNotAllowed(method);
        if (!deploySkill) return missing('CLI skill deployment', false);
        const applying = method === 'POST';
        const { sessionId, name, source, target, token, acknowledge, action } = applying
          ? body : { sessionId: query.get('sessionId'), name: query.get('name'), source: query.get('source') };
        const opaqueId = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
        const safeFolderName = validateSkillDeploymentSegment(name) && Buffer.byteLength(name) <= 160;
        const libraryAction = action === 'save-library' || action === 'remove-library';
        if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_:-]{1,160}$/.test(sessionId) || !safeFolderName
          || (source != null && !opaqueId(source))
          || (applying && ((action !== undefined && action !== 'deactivate' && !libraryAction)
            || (action === 'remove-library' ? source !== undefined : action !== 'deactivate' && !opaqueId(source))
            || (libraryAction ? target !== undefined : !opaqueId(target)) || !opaqueId(token)
            || (acknowledge !== undefined && typeof acknowledge !== 'boolean')))) {
          return fail(400, 'INVALID_BODY', '请选择有效的技能、来源和部署位置。');
        }
        const view = await deploySkill(sessionId, name, { source, target, token, acknowledge, ...(action ? { action } : {}) }, request.signal);
        return view ? result(200, { ok: true, ...view }) : fail(404, 'NOT_FOUND', '找不到此会话的项目目录。');
      }
      if (pathname === '/skill-inventory' || pathname === '/skill-inventory/commands' || pathname === '/skill-inventory/compare') {
        if (method !== 'GET') return methodNotAllowed(method);
        const sessionId = query.get('sessionId');
        if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_:-]{1,160}$/.test(sessionId)) {
          return fail(400, 'INVALID_BODY', '请选择一个会话。');
        }
        let inventory;
        if (pathname === '/skill-inventory/compare') {
          if (!skillComparison) return missing('CLI skill comparison', false);
          const name = query.get('name');
          if (!name?.trim() || Buffer.byteLength(name) > 160 || /\p{Cc}/u.test(name)) {
            return fail(400, 'INVALID_BODY', '请选择要比对的技能。');
          }
          inventory = await skillComparison(sessionId, name, request.signal);
          if (!inventory) return fail(404, 'NOT_FOUND', '找不到此技能或会话配置已变化。');
        } else if (pathname === '/skill-inventory/commands') {
          if (!commandInventory) return missing('CLI command inventory', false);
          const harness = query.get('harness');
          if (harness !== null && getAgent(harness)?.id !== harness) {
            return fail(400, 'INVALID_BODY', '请选择可用的 CLI。');
          }
          inventory = await commandInventory(sessionId, harness, request.signal);
        } else {
          if (!skillInventory) return missing('CLI skill inventory', false);
          inventory = await skillInventory(sessionId, request.signal);
        }
        if (!inventory) return fail(404, 'NOT_FOUND', '找不到此会话的项目目录。');
        return result(200, { ok: true, ...inventory });
      }
      if (pathname === '/project-content-search') {
        if (method !== 'POST') return methodNotAllowed(method);
        if (!searchProjectContent || !contentSearchRoot) return missing('project content search', false);
        const { sessionId, query: text, matchCase = false, wholeWord = false, regex = false, includeNames = false } = body;
        if (!isPlainObject(body) || !/^[A-Za-z0-9_:-]{1,160}$/.test(typeof sessionId === 'string' ? sessionId : '')
          || typeof text !== 'string' || !text || Buffer.byteLength(text) > 512 || text.includes('\0')
          || [matchCase, wholeWord, regex, includeNames].some(value => typeof value !== 'boolean')) {
          return fail(400, 'INVALID_BODY', '请选择项目会话，并输入 1 至 512 字节的搜索内容。');
        }
        const signal = request.signal;
        const root = await contentSearchRoot(sessionId, signal);
        if (!root) return fail(404, 'NOT_FOUND', '找不到此会话的项目目录。');
        const options = { matchCase, wholeWord, regex, signal };
        if (!includeNames) return result(200, { ok: true, ...await searchProjectContent(root, text, options) });

        signal?.throwIfAborted();
        const [names, content] = await Promise.allSettled([
          text.trim() ? searchTaskFiles(root, text, { limit: 40 }) : [],
          Promise.resolve().then(() => searchProjectContent(root, text, options)),
        ]);
        signal?.throwIfAborted();

        const response = { ok: true, files: [], truncated: false, nameMatches: [] };
        if (names.status === 'fulfilled') {
          response.nameMatches = names.value.filter(file => !file.isDir).slice(0, 20).map(file => file.path);
        } else {
          response.nameSearchError = '无法搜索项目文件名。';
        }
        if (content.status === 'fulfilled') {
          ({ files: response.files, truncated: response.truncated } = content.value);
        } else {
          if (content.reason?.name === 'AbortError') throw content.reason;
          if (content.reason?.code === 'AGENT_HUB_NOT_FOUND') return fail(404, 'NOT_FOUND', '找不到此会话的项目目录。');
          const invalidRegex = '正则表达式无效或超出支持范围。';
          response.contentSearchError = content.reason?.message === invalidRegex ? invalidRegex : '无法搜索项目正文。';
        }
        return result(200, response);
      }
      if (pathname === '/progress') {
        if (method !== 'GET' && method !== 'DELETE') return methodNotAllowed(method);
        if (!visualProgress || !progressSession) return missing('progress snapshots');
        const sessionId = method === 'GET' ? query.get('sessionId') : body.sessionId;
        if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_:-]{1,160}$/.test(sessionId)) {
          return fail(400, 'INVALID_BODY', '请选择一个会话。');
        }
        if (!(await progressSession(sessionId))) return fail(404, 'NOT_FOUND', '找不到该会话。');
        if (method === 'DELETE') {
          await visualProgress.clear(sessionId);
          return result(200, { ok: true, cleared: true });
        }
        const action = query.get('action') ?? 'list';
        if (action === 'list') return result(200, { ok: true, snapshots: await visualProgress.list(sessionId) });
        if (action === 'media' || action === 'thumb') {
          return result(200, { ok: true, ...await visualProgress.media(sessionId, query.get('id'), action === 'thumb') });
        }
        return fail(400, 'INVALID_BODY', '未知的进度快照操作。');
      }
      if (pathname === '/moodboards') {
        if (method !== 'GET' && method !== 'POST') return methodNotAllowed(method);
        if (!moodboards || !boardSession) return missing('moodboards');
        const reading = method === 'GET';
        const args = reading ? Object.fromEntries(query) : body;
        const { sessionId, action, boardId, imageId } = args;
        if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 300) return fail(400, 'INVALID_BODY', 'Choose a project session.');
        const session = await boardSession(sessionId);
        const cwd = session.cwd;
        let payload;
        if (reading) {
          switch (action ?? 'list') {
            case 'list': payload = { boards: await moodboards.list(cwd) }; break;
            case 'detail': payload = { board: await moodboards.detail(cwd, boardId) }; break;
            case 'image': payload = await moodboards.image(cwd, boardId, imageId, !['0','false'].includes(args.thumbnail)); break;
            case 'attachments': payload = await boardAttachments.list(session); break;
            default: return fail(400, 'INVALID_BODY', 'Unknown moodboard query.');
          }
        } else {
          switch (action) {
            case 'create': payload = { board: await moodboards.create(cwd, args.name) }; break;
            case 'rename': payload = { board: await moodboards.rename(cwd, boardId, args.name) }; break;
            case 'delete': await moodboards.remove(cwd, boardId); break;
            case 'add': payload = { board: await moodboards.addImages(cwd, boardId, args.images ?? [{ name: args.name, dataUrl: args.dataUrl }]) }; break;
            case 'caption': await moodboards.caption(cwd, boardId, imageId, args.caption); break;
            case 'remove': await moodboards.removeImage(cwd, boardId, imageId); break;
            case 'attach':
              if (session.busy) return fail(409, 'BUSY', '请在会话空闲时附加图板。');
              payload = await boardAttachments.attach(session, boardId); break;
            case 'detach': payload = await boardAttachments.detach(session, boardId); break;
            default: return fail(400, 'INVALID_BODY', 'Unknown moodboard action.');
          }
        }
        return result(200, { ok: true, ...payload });
      }
      if (pathname === '/accounts/codex/quota' || pathname === '/accounts/codex/reset-card') {
        const reading = pathname.endsWith('/quota');
        if (method !== (reading ? 'GET' : 'POST')) return methodNotAllowed(method);
        if (!accountQuota) return missing('Codex account service', false);
        const id = reading ? query.get('id') : body.id;
        if (typeof id !== 'string' || !id || id.length > 256) return fail(400, 'INVALID_BODY', 'Choose a Codex account.');
        const account = accountQuota.find(id);
        if (!account) return fail(404, 'NOT_FOUND', 'Codex account not found.');
        if (reading) return result(200, { ok: true, quota: await accountQuota.read(account) });
        if (typeof body.confirmation !== 'string' || !body.confirmation) return fail(400, 'INVALID_BODY', 'Confirm this reset first.');
        return result(200, { ok: true, ...await accountQuota.use(account, body.confirmation) });
      }
      if (pathname === '/turn-changes/review') {
        if (method !== 'POST') return methodNotAllowed(method);
        if (!changeReview) return missing('change review', false);
        const review = await changeReview.prepare({ sessionId: body.sessionId, id: body.id, ids: body.ids });
        return result(200, { ok: true, review });
      }
      if (pathname === '/turn-changes' || pathname === '/turn-changes/patch') {
        if (method !== 'GET') return methodNotAllowed(method);
        if (!turnChanges) return missing('turn changes');
        const sessionId = query.get('sessionId');
        if (!sessionId?.trim() || sessionId.length > 300) return fail(400, 'INVALID_BODY', 'A session ID is required.');
        if (pathname === '/turn-changes') {
          const turns = await turnChanges.list({ sessionId });
          return result(200, { ok: true, turns: turns.map(turn => ({
            ...turn,
            files: turn.files.map(file => ({ ...file, id: JSON.stringify([turn.id, file.path]) })),
          })) });
        }
        let key;
        try { key = JSON.parse(query.get('id')); } catch { /* Invalid key, below. */ }
        if (!Array.isArray(key) || key.length !== 2 || !key.every(part => typeof part === 'string' && part)) {
          return fail(400, 'INVALID_BODY', 'Choose a file from a saved turn.');
        }
        const detail = await turnChanges.detail({ sessionId, id: key[0], path: key[1] });
        return detail ? result(200, { ok: true, ...detail }) : fail(404, 'NOT_FOUND', 'No patch for this session and file.');
      }
      if (pathname === '/recipes') {
        if (!recipes) throw missing('recipe editor', false);
        if (method === 'POST') return result(200, { ok: true, ...await recipes.act(body) });
        if (method === 'GET') return result(200, { ok: true, recipes: await recipes.list(query.get('sessionId')) });
        if (method === 'PUT' || method === 'DELETE') {
          const rows = await recipes.change(body.sessionId, body.scope, body.name, body.recipe, method === 'DELETE');
          return result(200, { ok: true, recipes: rows });
        }
        return methodNotAllowed(method);
      }
      if (pathname === '/session-export') {
        if (method !== 'GET') return methodNotAllowed(method);
        if (!sessionExport) return missing('conversation export', false);
        return result(200, { ok: true, ...await sessionExport.exportSession(query.get('sessionId'), undefined, query.get('filename')) });
      }
      if (pathname === '/conversation-import') {
        if (!conversationImport) return missing('native conversation import', false);
        if (method === 'GET') return result(200, { ok: true, ...await conversationImport.list(query.get('provider'), {
          search: query.get('search') ?? '', cursor: query.get('cursor'),
        }) });
        if (method === 'POST') return result(200, { ok: true, ...await conversationImport.importSessions(body.provider, body.ids) });
        return methodNotAllowed(method);
      }
      if (pathname === '/thread-find') {
        if (method !== 'POST') return methodNotAllowed(method);
        if (!threadFind) return missing('conversation search', false);
        const { sessionId, query, cursor } = body;
        return result(200, { ok: true, ...await threadFind.search({ sessionId, query, cursor }) });
      }
      if (pathname === '/rewind') {
        if (!rewind) throw missing('edit sent prompt', false);
        if (method === 'GET') {
          const before = query.get('before');
          return result(200, { ok: true, ...await rewind.list(query.get('sessionId'), before === null ? undefined : Number(before)) });
        }
        if (method === 'POST') return result(200, { ok: true, ...await rewind.fork(body.sessionId, body.seq) });
        return methodNotAllowed(method);
      }
      if (pathname === '/btw') {
        if (!btw) throw missing('side conversation', false);
        if (method === 'GET') {
          const sessionId = query.get('sessionId');
          if (query.has('replySeq')) {
            const reply = await btw.reply(sessionId, query.get('sideId'), query.get('replySeq'), request.signal);
            return result(200, { ok: true, ...reply });
          }
          return result(200, { ok: true, ...await btw.read(sessionId, query.get('messages') === '1') });
        }
        if (method === 'POST') {
          return result(200, { ok: true, ...await btw.send(body.sessionId, body.question, { options: body.options, signal: request.signal }) });
        }
        if (method === 'PATCH') {
          return result(200, { ok: true, ...await btw.saveOptions(body.sessionId, body.options, request.signal) });
        }
        if (method === 'PUT') {
          await btw.stop(body.sessionId);
          return result(200, { ok: true });
        }
        if (method === 'DELETE') {
          await btw.reset(body.sessionId);
          return result(200, { ok: true });
        }
        return methodNotAllowed(method);
      }
      if (pathname === '/task-limit') {
        if (method !== 'GET' && method !== 'POST') return methodNotAllowed(method);
        const sessionId = query.get('sessionId');
        if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 128) {
          return fail(400, 'INVALID_BODY', 'A session ID is required.');
        }
        if (!taskLimits) return missing('task limits');
        if (method === 'GET') return result(200, { ok: true, limit: await taskLimits.get(sessionId) });
        if (!isPlainObject(body) || !idIn(body) || !['continue', 'switch', 'dismiss', 'schedule'].includes(body.action)) {
          return fail(400, 'INVALID_BODY', 'Choose an action for the current limit.');
        }
        const fields = ['id', 'action'];
        if (body.action === 'switch') fields.push('connectionId');
        if (body.action === 'schedule') fields.push('enabled');
        if (Object.keys(body).some((key) => !fields.includes(key))) {
          return fail(400, 'INVALID_BODY', 'Unexpected field for this limit action.');
        }
        if (body.action === 'switch' && (typeof body.connectionId !== 'string' || !body.connectionId.trim())) {
          return fail(400, 'INVALID_BODY', 'Choose a named connection.');
        }
        if (body.action === 'schedule' && typeof body.enabled !== 'boolean') {
          return fail(400, 'INVALID_BODY', 'enabled must be a boolean.');
        }
        return result(200, { ok: true, limit: await taskLimits.act(sessionId, body) });
      }
      if (pathname === '/private-questions') {
        if (!engine?.privateQuestions) throw missing('private question form', false);
        const sessionId = method === 'GET' ? query.get('sessionId') : body.sessionId;
        if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 128) return fail(400, 'INVALID_BODY', 'Unknown session.');
        if (method === 'GET') return result(200, { ok: true, request: engine.privateQuestions.next(sessionId) });
        if (method !== 'POST') return methodNotAllowed(method);
        const answer = engine.privateQuestions.reply(sessionId, body.id, body.answers, body.cancelled);
        return answer.ok ? result(200, { ok: true }) : answer.expired
          ? fail(409, 'EXPIRED', 'This question is no longer waiting for an answer.')
          : fail(400, 'INVALID_BODY', 'Answer every question within the allowed limits or cancel the request.');
      }
      if (['/connections/login', '/connections/login/code', '/connections/login/cancel'].includes(pathname)) {
        if (!connections || !connectionPool || !accounts?.namedLogin) throw missing('named connection sign-in', false);
        const id = method === 'GET' ? query.get('id') : body.id;
        if (pathname === '/connections/login' && method === 'POST') {
          const row = id ? connections.list().connections.find((item) => item.id === id) : connections.addAccount(body.provider);
          if (!row) return fail(404, 'NOT_FOUND', 'Unknown connection.');
          if (!connectionPool.privateLoginFolder(row)) {
            return fail(400, 'INVALID_BODY', 'Give this Claude Code or Codex connection its own config folder before signing in.');
          }
          const launch = connections.launch(row);
          usage?.invalidateConnection?.(row.id);
          const run = await accounts.startLogin(row.provider, {
            id: row.id, folder: row.configDir,
            executable: launch.executable ?? harnessSettings?.executableOverride?.(row.provider),
            env: launch.env,
            verify: () => {
              const signedIn = connectionPool.savedLogin(row);
              if (signedIn) usage?.invalidateConnection?.(row.id);
              return signedIn;
            },
          });
          return result(200, { ok: true, run, ...connections.list() });
        }
        const run = accounts.namedLogin(id);
        if (pathname === '/connections/login' && method === 'GET') return result(200, { ok: true, run });
        if (method === 'POST' && run && ['waiting', 'needs-code'].includes(run.state)) {
          if (pathname === '/connections/login/code') return result(200, { ok: true, run: accounts.submitCode(id, body.code) });
          if (pathname === '/connections/login/cancel') {
            accounts.cancel(id);
            return result(200, { ok: true, run: accounts.namedLogin(id) });
          }
        }
        return fail(409, 'BUSY', 'This connection is not signing in.');
      }
      if (['/connections/pool', '/connections/pool/member', '/connections/pool/hold'].includes(pathname)) {
        if (!connections || !connectionPool) throw missing('connection pool', false);
        const provider = method === 'GET' ? query.get('provider') : body.provider;
        if (!['claude', 'codex'].includes(provider)) return fail(400, 'INVALID_BODY', 'Choose Claude Code or Codex.');
        if (pathname === '/connections/pool' && method === 'PUT' && typeof body.enabled === 'boolean') {
          connections.setPool(provider, body.enabled);
        } else if (pathname === '/connections/pool/member' && method === 'PUT'
          && typeof body.id === 'string' && typeof body.included === 'boolean') {
          connections.setPoolMember(provider, body.id, body.included);
        } else if (pathname === '/connections/pool/hold' && method === 'DELETE' && typeof body.id === 'string') {
          connectionPool.clear(provider, body.id);
        } else if (pathname !== '/connections/pool' || method !== 'GET') {
          return methodNotAllowed(method);
        }
        return result(200, { ok: true, enabled: connectionPool.enabled(provider), members: connectionPool.status(provider) });
      }
      if (pathname === '/session-goal') {
        if (method !== 'GET' && method !== 'POST') return methodNotAllowed(method);
        const sessionId = method === 'GET' ? query.get('sessionId') : body.sessionId;
        if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 128) {
          return fail(400, 'INVALID_BODY', 'Choose a session.');
        }
        if (!engine?.sessionGoalAction) throw missing('session goal control', false);
        if (method === 'GET') {
          const answer = await engine.sessionGoalAction(sessionId, 'read');
          return answer.ok ? result(200, answer) : result(answer.supported === false ? 501 : 409, {
            ...answer, error: { code: answer.supported === false ? 'UNSUPPORTED' : 'GOAL_CONFLICT',
              message: answer.error ?? 'Could not read the session goal.' },
          });
        }
        const allowed = ['sessionId', 'action', 'objective', 'tokenBudget', 'confirmMigration', 'migrationToken'];
        if (Object.keys(body).some(key => !allowed.includes(key))
          || !['create', 'pause', 'resume', 'clear', 'events', 'budget'].includes(body.action)
          || (body.objective !== undefined && (typeof body.objective !== 'string' || Buffer.byteLength(body.objective) > 32 * 1024))
          || (body.tokenBudget !== undefined && body.tokenBudget !== null
            && (!Number.isSafeInteger(body.tokenBudget) || body.tokenBudget <= 0))
          || (body.confirmMigration !== undefined && typeof body.confirmMigration !== 'boolean')
          || (body.confirmMigration === true && (body.action !== 'create' || typeof body.migrationToken !== 'string'
            || !/^[a-f0-9]{64}$/.test(body.migrationToken)))
          || (body.migrationToken !== undefined && body.confirmMigration !== true)) {
          return fail(400, 'INVALID_BODY', 'Choose a supported goal action and valid objective, budget, or migration confirmation.');
        }
        const answer = await engine.sessionGoalAction(sessionId, body.action, body);
        if (answer.ok) return result(200, answer);
        return result(answer.supported === false ? 501 : 409, {
          ...answer, error: { code: answer.supported === false ? 'UNSUPPORTED' : 'GOAL_CONFLICT',
            message: answer.error ?? 'The native goal changed before the operation completed.' },
        });
      }
      if (pathname === '/session-team') {
        if (method !== 'PUT') return methodNotAllowed(method);
        const { sessionId, profileId } = body;
        if (Object.keys(body).some(key => !['sessionId', 'profileId'].includes(key))
          || typeof sessionId !== 'string' || !sessionId || sessionId.length > 200
          || sessionId !== sessionId.trim() || sessionId.includes('\0')
          || (profileId !== null && (typeof profileId !== 'string' || !profileId
            || profileId.length > 200 || profileId !== profileId.trim() || profileId.includes('\0')))) {
          return fail(400, 'INVALID_BODY', 'Choose a valid session and team profile, or null for a standalone session.');
        }
        if (teamSessionAllowed?.(sessionId) === false) return fail(404, 'NOT_FOUND', 'This session is unavailable.');
        if (!engine?.setSessionTeamProfileId) throw missing('session team selection', false);
        return result(200, { ok: true, sessionTeamProfileId: engine.setSessionTeamProfileId(sessionId, profileId) });
      }
      if (pathname === '/codex-jobs') {
        if (method !== 'GET' && method !== 'DELETE') return methodNotAllowed(method);
        if (!codexJobsSession || !engine?.codexJobs) return missing('Codex background jobs', false);
        const sessionId = method === 'GET' ? query.get('sessionId') : body.sessionId;
        if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_:-]{1,160}$/.test(sessionId)) {
          return fail(400, 'INVALID_BODY', '请选择一个会话。');
        }
        const stopId = method === 'DELETE' ? body.id : undefined;
        if (method === 'DELETE' && (typeof stopId !== 'string' || !stopId || stopId.length > 200
          || /[\u0000-\u001f\u007f]/.test(stopId) || Object.keys(body).some(key => key !== 'sessionId' && key !== 'id'))) {
          return fail(400, 'INVALID_BODY', '请选择要停止的后台命令。');
        }
        if (!await codexJobsSession(sessionId, request.signal)) return fail(404, 'NOT_FOUND', '找不到此会话。');
        const answer = await engine.codexJobs(sessionId, stopId);
        return result(answer.ok ? 200 : answer.supported ? 409 : 501, answer);
      }
      if (['/codex-task-state', '/codex-goal', '/codex-command', '/codex-fork'].includes(pathname)) {
        const sessionId = method === 'GET' ? query.get('sessionId') : body.sessionId;
        if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 128) {
          return fail(400, 'INVALID_BODY', 'Unknown task.');
        }
        if (pathname === '/codex-task-state' && method === 'GET') {
          if (!engine?.codexTaskState) throw missing('Codex task state', false);
          const childId = query.get('childId');
          if (childId !== null) {
            const child = engine.codexTaskState(sessionId, childId);
            return child ? result(200, { ok: true, child }) : fail(404, 'NOT_FOUND', 'Unknown Codex child thread.');
          }
          return result(200, { ok: true, ...engine.codexTaskState(sessionId) });
        }
        if (pathname === '/codex-goal' && method === 'PUT') {
          if (!engine?.codexGoalAction) throw missing('Codex goal control', false);
          const answer = await engine.codexGoalAction(sessionId, body.action, body.objective, body.tokenBudget);
          return answer.ok ? result(200, answer) : fail(400, 'INVALID_BODY', answer.error);
        }
        if (pathname === '/codex-command' && method === 'PUT') {
          if (!engine?.codexCommand) throw missing('Codex command control', false);
          const answer = engine.codexCommand(sessionId, body.action, body.instructions);
          return answer.ok ? result(200, answer) : fail(400, 'INVALID_BODY', answer.error);
        }
        if (pathname === '/codex-fork' && method === 'POST') {
          if (!engine?.forkCodex) throw missing('Codex native fork', false);
          return result(200, { ok: true, ...await engine.forkCodex(sessionId) });
        }
        return methodNotAllowed(method);
      }
      if (pathname === '/slash-completions' || pathname === '/codex-completions') {
        if (method !== 'GET') return methodNotAllowed(method);
        const sessionId = query.get('sessionId');
        if (!sessionId || sessionId.length > 128) return fail(400, 'INVALID_BODY', 'Unknown task.');
        if (!engine?.slashCompletions) throw missing('Slash command completion', false);
        if (pathname === '/codex-completions') return result(200, { ok: true, commands: await engine.codexCompletions(sessionId) });
        const completions = query.get('terminal') === '1'
          ? await engine.slashCompletions(sessionId, null, { terminalOnly: true }) : await engine.slashCompletions(sessionId);
        return result(200, { ok: true, ...completions });
      }
      if (pathname === '/models/session' || pathname === '/models/session/selection') {
        const selectionOnly = pathname === '/models/session/selection';
        if (selectionOnly && method !== 'PUT') return methodNotAllowed(method);
        const sessionId = method === 'GET' ? query.get('sessionId') : body.sessionId;
        if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 128) return fail(400, 'INVALID_BODY', 'Unknown task.');
        if (method === 'PUT') {
          if (typeof body.model !== 'string' || !body.model || body.model.length > 256
            || (body.reasoningEffort !== undefined && typeof body.reasoningEffort !== 'string')) {
            return fail(400, 'INVALID_BODY', 'Choose a model.');
          }
          if (selectionOnly || Object.hasOwn(body, 'connectionId')) {
            if (typeof body.provider !== 'string' || !body.provider.startsWith('agent-hub:')
              || (body.connectionId !== null && (typeof body.connectionId !== 'string' || body.connectionId.length !== 36))) {
              return fail(400, 'INVALID_BODY', 'Choose a CLI model and connection.');
            }
            if (!engine?.selectConnectionModel) throw missing('connection model selection', false);
            return result(200, { ok: true, ...await engine.selectConnectionModel(sessionId, body, isConnectionActive) });
          }
          if (!engine?.selectScopedPi) throw missing('session model selection', false);
          const value = await engine.selectScopedPi(sessionId, body);
          return result(200, { ok: true, ...value });
        }
        if (method !== 'GET') return methodNotAllowed(method);
        if (!engine?.scopedModels) throw missing('session model catalog', false);
        const connectionId = query.has('connectionId') ? query.get('connectionId') : undefined;
        return result(200, { ok: true, pi: await engine.scopedModels(sessionId, connectionId === 'default' ? null : connectionId),
          ...(engine.selectConnectionModel ? { connectionSelection: true } : {}) });
      }
      if (pathname === '/codex-settings') {
        const sessionId = method === 'GET' ? query.get('sessionId') : body.sessionId;
        if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 128) {
          return fail(400, 'INVALID_BODY', 'Unknown task.');
        }
        const rows = store.getSection('codexSettings') ?? {};
        const connectionEpoch = connections?.contextEpoch?.(sessionId) ?? null;
        const { connectionEpoch: storedEpoch = null, ...saved } = Object.hasOwn(rows, sessionId) ? rows[sessionId] : {};
        const existing = storedEpoch === connectionEpoch ? saved : {};
        if (method === 'GET') return result(200, { ok: true, settings: existing });
        if (method !== 'PUT') return methodNotAllowed(method);
        if (!['plan', 'fast'].includes(body.action) || typeof body.enabled !== 'boolean') {
          return fail(400, 'INVALID_BODY', 'Choose a Codex task setting.');
        }
        return await saveCodexPreference(sessionId, body.action, body.enabled, connectionEpoch);
      }
      if (pathname === '/connections' || pathname === '/connections/assignment') {
        if (!connections) throw missing('named connections');
        if (pathname === '/connections' && ['PUT', 'DELETE'].includes(method)
          && ['waiting', 'needs-code'].includes(accounts?.namedLogin?.(body.id)?.state)) {
          return fail(409, 'BUSY', 'Finish or cancel sign-in before changing this connection.');
        }
        let snapshot;
        if (pathname === '/connections/assignment' && method === 'PUT') {
          if (engine?.isSelectingConnection?.(body.sessionId)) return fail(409, 'CONFLICT', 'Wait for the model selection to finish.');
          snapshot = connections.assign(body.sessionId, body.connectionId ?? null, isConnectionActive);
        } else if (pathname === '/connections' && ['GET', 'HEAD'].includes(method)) {
          const logins = accounts?.namedLogins?.() ?? [];
          snapshot = { ...connections.list(), ...(logins.length ? { logins } : {}) };
        } else if (pathname === '/connections' && method === 'PUT') {
          snapshot = connections.save(body);
          if (body.id) usage?.invalidateConnection?.(body.id);
        } else if (pathname === '/connections' && method === 'DELETE') {
          const id = idIn(body);
          snapshot = connections.remove(id, id => engine?.isSelectingConnection?.(id) || isConnectionActive?.(id));
          usage?.invalidateConnection?.(id);
        } else {
          return methodNotAllowed(method);
        }
        return result(200, { ok: true, ...snapshot });
      }
      if (pathname === '/usage/connection' || pathname === '/usage/connection/refresh') {
        const refresh = pathname.endsWith('/refresh');
        if (refresh ? method !== 'POST' : method !== 'GET' && method !== 'HEAD') return methodNotAllowed(method);
        if (!usage?.connection) return missing('connection usage', false);
        if (refresh && !isPlainObject(body)) return fail(400, 'INVALID_BODY', 'JSON body must be an object');
        const connectionId = refresh ? body.connectionId : query.get('connectionId');
        const expectedRevision = refresh ? body.revision : query.get('revision');
        const revision = !refresh && typeof expectedRevision === 'string' && /^\d+$/.test(expectedRevision)
          ? Number(expectedRevision) : expectedRevision;
        if (typeof connectionId !== 'string' || !/^[a-f0-9-]{36}$/i.test(connectionId)
          || (revision != null && (!Number.isSafeInteger(revision) || revision < 1))) {
          return fail(400, 'INVALID_BODY', 'Choose a valid named connection and revision.');
        }
        const snapshot = await usage.connection(connectionId, { revision: revision ?? null, refresh });
        if (!snapshot) return fail(404, 'NOT_FOUND', 'This Claude Code connection no longer exists.');
        if (snapshot.changed) return fail(409, 'CONFLICT', 'The connection changed. Reload the connection and try again.');
        return result(200, { ok: true, ...snapshot });
      }
      if (method === 'GET' || method === 'HEAD') {
        if (pathname === '/' || pathname === '/overview') return await overview(query);
        if (pathname === '/profiles') {
          const state = store.get();
          return result(200, {
            ok: true,
            profiles: state.profiles,
            activeProfileId: state.activeProfileId,
            teamEnabled: state.teamEnabled !== false,
          });
        }
        if (pathname === '/providers') {
          const snapshot = await detector.snapshot();
          return result(200, { ok: true, providers: providerRows(store.get(), secrets, snapshot) });
        }
        if (pathname === '/harness-settings') {
          if (!harnessSettings) throw missing('harness settings', false);
          return result(200, { ok: true, configuration: harnessSettings.configuration() });
        }
        if (pathname === '/routing') {
          const state = store.get();
          return result(200, { ok: true, routing: state.routing, status: routingStatus(state) });
        }
        if (pathname === '/routing/exclusions') {
          // `model_routing_exclusions` (`model_routing.rs:320-323`).
          return result(200, { ok: true, ...store.getRoutingExclusions() });
        }
        if (pathname === '/routing/health') {
          // `model_health_list` (`model_health.rs:214-217`): the paused models, an outage worked out as asked.
          return result(200, { ok: true, unhealthy: unhealthyModels(store.get()) });
        }
        if (pathname === '/routing/tiers') {
          // `model_routing_tier_models` (`model_routing.rs:281-291`): the rankable models of the
          // installed pool; ranks saved under a model's own key move to its card's. Switched-off
          // models stay out of the list, as the reference's page hides them.
          const state = store.get();
          const detection = await routeDetectionSnapshot(detector, harnessSettings?.executableOverride);
          const pool = routingPool({ state, detection, secrets });
          const answer = modelRoutingTierModels(pool, { tiers: store.getRoutingTiers() });
          if (!answer.ok) return fail(400, 'INVALID_BODY', answer.error);
          if (answer.json !== null) store.saveRoutingTiers(answer.tiers);
          // Switched-off and paused models stay out of the list (`model-tiers.ts` `setExclusions` / `setHealth`).
          const shown = new Set(tierModelsOf(availablePool({ state, detection, secrets })).map((model) => model.key));
          return result(200, { ok: true, tiers: answer.tiers, models: answer.models.filter((model) => shown.has(model.key)) });
        }
        if (pathname === '/accounts') {
          return result(200, {
            ok: true,
            ...(accounts?.state?.() ?? { accounts: [], active: {}, pools: {}, runs: [] }),
            pool: attempt(() => accounts?.snapshot?.(), null),
          });
        }
        if (pathname === '/usage/session') {
          if (!usageActivity) return missing('conversation usage', false);
          return result(200, { ok: true, ...await usageActivity.readSession(query.get('sessionId')) });
        }
        if (pathname === '/usage/activity') {
          if (!usageActivity) return missing('usage activity', false);
          return result(200, { ok: true, activity: await usageActivity.read({ refresh: query.get('refresh') === '1' }) });
        }
        if (pathname === '/usage') {
          if (!usage) return missing('usage', false);
          return result(200, { ok: true, usage: usage.cached() });
        }
        if (pathname === '/updates') {
          if (!updates) return missing('updates');
          return result(200, { ok: true, updates: updates.state() });
        }
        if (pathname === '/workers') {
          return result(200, { ok: true, workers: workers?.list?.(30) ?? [] });
        }
        if (pathname === '/architect/runs') {
          return result(200, { ok: true, architectRuns: store.listArchitectRuns(20) });
        }
        if (pathname === '/workers/read') {
          const worker = workers?.read?.(query.get('id') ?? '') ?? null;
          return worker ? result(200, { ok: true, worker }) : fail(404, 'NOT_FOUND', 'unknown worker');
        }
        if (pathname === '/tasks') {
          if (!tasks) return missing('tasks');
          const options = {};
          const stage = query.get('stage');
          if (stage !== null && stage.trim().length > 0) options.stage = stage.trim();
          const limit = query.get('limit');
          if (limit !== null && limit.trim().length > 0) options.limit = limit.trim();
          return result(200, { ok: true, tasks: tasks.list(options) });
        }
        if (pathname === '/tasks/changes' || pathname === '/tasks/changes/diff') {
          if (!boardChanges || !tasks) return missing('Task working tree changes', false);
          const id = query.get('taskId');
          const task = tasks.get(id);
          const checkout = githubTaskCheckout(task);
          if (!checkout) return fail(404, 'NOT_FOUND', '任务的项目目录或工作树不可用。');
          const key = taskProjectPathKey(checkout);
          let payload;
          if (pathname.endsWith('/diff')) {
            const expected = taskProjectPathKey(query.get('expectedCheckout'));
            const file = query.get('path');
            const side = query.get('side');
            if (!expected || !file || !['staged', 'unstaged'].includes(side)) return fail(400, 'INVALID_BODY', '请选择要查看的文件。');
            if (expected !== key) return fail(409, 'CONFLICT', '工作树已变更，请刷新更改列表。');
            payload = { diff: await boardChanges.diff(checkout, file, side) };
          } else {
            payload = { checkout, changes: await boardChanges.status(checkout) };
          }
          const latest = tasks.get(id);
          if (!latest || latest.worktreeId !== task.worktreeId || taskProjectPathKey(githubTaskCheckout(latest)) !== key) {
            return fail(409, 'CONFLICT', '工作树已变更，请刷新更改列表。');
          }
          return result(200, { ok: true, ...payload });
        }
        if (['/tasks/github/project-pulls', '/tasks/github/project-pulls/details', '/tasks/github/project-pulls/diff'].includes(pathname)) {
          if (!boardGithub) return missing('GitHub project pull requests', false);
          const project = registeredProject(query.get('projectPath'));
          if (!project) return fail(404, 'NOT_FOUND', '请选择已登记的项目。');
          let value;
          if (pathname === '/tasks/github/project-pulls') {
            value = await boardGithub.listProjectPullRequests(project);
          } else {
            const rawNumber = query.get('number') ?? '';
            const number = Number(rawNumber);
            const repoUrl = query.get('expectedRepoUrl');
            if (!/^[1-9]\d*$/.test(rawNumber) || !Number.isSafeInteger(number) || !validGithubRepoUrl(repoUrl)) {
              return fail(400, 'INVALID_BODY', '请选择有效的仓库和 Pull Request。');
            }
            value = pathname.endsWith('/details')
              ? { detail: await boardGithub.readPullDetails(project, number, { repoUrl }) }
              : { diff: await boardGithub.readPullDiff(project, number, { repoUrl }) };
          }
          if (!registeredProject(project)) return fail(409, 'CONFLICT', '项目已变更，请重新打开 Pull Request 列表。');
          return result(200, { ok: true, ...value });
        }
        if (pathname === '/tasks/github/pull/details' || pathname === '/tasks/github/pull/diff') {
          if (!boardGithub || !tasks) return missing('GitHub pull request details', false);
          const id = query.get('taskId');
          const previous = tasks.get(id);
          const cwd = githubTaskCheckout(previous);
          const reference = previous?.githubPullRequest?.url;
          if (!cwd || !reference) return fail(404, 'NOT_FOUND', '任务没有可读取的 Pull Request。');
          if (query.has('expectedUrl') && query.get('expectedUrl') !== reference) return fail(409, 'CONFLICT', '任务关联已变更，请重新打开详情。');
          const details = pathname.endsWith('/details');
          const value = details ? await boardGithub.readPullDetails(cwd, reference) : await boardGithub.readPullDiff(cwd, reference);
          const current = tasks.get(id);
          if (!current || current.githubPullRequest?.url !== reference || current.worktreeId !== previous.worktreeId
            || taskProjectPathKey(githubTaskCheckout(current)) !== taskProjectPathKey(cwd)) {
            return fail(409, 'CONFLICT', '任务目录或关联已变更，请重新打开详情。');
          }
          return result(200, details ? { ok: true, detail: value } : { ok: true, diff: value });
        }
        if (pathname === '/tasks/github/pull/prepare') {
          if (!boardGithub || !tasks) return missing('GitHub pull request creation', false);
          const task = tasks.get(query.get('taskId'));
          const cwd = githubTaskCheckout(task);
          if (!cwd) return fail(404, 'NOT_FOUND', '任务的项目目录或工作树不可用。');
          if (task.githubPullRequest) return fail(409, 'CONFLICT', '此任务已关联 Pull Request。');
          return result(200, { ok: true, preparation: await boardGithub.preparePullRequest(cwd, { includeFork: true }) });
        }
        if (pathname === '/tasks/github/pulls') {
          if (!boardGithub || !tasks) return missing('GitHub pull request linking', false);
          const cwd = githubTaskCheckout(tasks.get(query.get('taskId')));
          if (!cwd) return fail(404, 'NOT_FOUND', '任务的项目目录或工作树不可用。');
          const status = await boardGithub.status(cwd);
          let pulls = [], listError = '';
          if (status.repo) {
            try { pulls = await boardGithub.listPullRequests(cwd, { repoUrl: status.repo.url }); }
            catch (error) { listError = messageOf(error); }
          }
          return result(200, { ok: true, status, pulls, listError });
        }
        if (pathname === '/tasks/github/actions' || pathname === '/tasks/github/actions/run') {
          if (!boardGithub) return missing('GitHub Actions', false);
          const cwd = registeredProject(query.get('projectPath'));
          if (!cwd) return fail(404, 'NOT_FOUND', '请选择已登记的项目。');
          let payload;
          if (pathname.endsWith('/run')) {
            const value = query.get('runId') ?? '';
            const runId = Number(value);
            const repoUrl = query.get('expectedRepoUrl');
            const attempt = query.get('attempt');
            if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(runId) || !repoUrl || repoUrl.length > 1024
              || (attempt !== null && (!/^[1-9]\d*$/.test(attempt) || !Number.isSafeInteger(Number(attempt))))) {
              return fail(400, 'INVALID_BODY', '请选择当前仓库中的工作流运行。');
            }
            payload = { detail: await boardGithub.readActionRun(cwd, runId, { repoUrl, ...(attempt ? { attempt: Number(attempt) } : {}) }) };
          } else {
            payload = await boardGithub.listActionRuns(cwd);
          }
          if (!registeredProject(cwd)) return fail(409, 'CONFLICT', '项目已变更，请重新打开 GitHub Actions。');
          return result(200, { ...payload, ok: true });
        }
        if (pathname === '/tasks/github/status' || pathname === '/tasks/github/issues') {
          if (!boardGithub || !tasks) return missing('GitHub issue import', false);
          const cwd = registeredProject(query.get('projectPath'));
          if (!cwd) return fail(404, 'NOT_FOUND', '请选择已登记的项目。');
          if (pathname.endsWith('/status')) return result(200, { ok: true, status: await boardGithub.status(cwd) });
          const issues = await boardGithub.list(cwd, { mine: query.get('mine') === '1', label: query.get('label'), query: query.get('query'), repoUrl: query.get('repoUrl') ?? undefined });
          const linked = tasks.list({ limit: 200 }).filter(task => task.githubIssue && taskProjectPathKey(task.cwd) === taskProjectPathKey(cwd))
            .map(task => ({ id: task.id, url: task.githubIssue.url, title: task.title, updatedAt: task.githubIssue.updatedAt,
              canRefresh: canRefreshGithubIssue(task) }));
          return result(200, { ok: true, issues, linked });
        }
        if (pathname === '/tasks/files') {
          if (!tasks) return missing('tasks');
          const taskId = query.get('taskId');
          const projectPath = query.get('projectPath');
          const worktreeId = query.get('worktreeId');
          const key = taskProjectPathKey(projectPath);
          const task = taskId ? tasks.get(taskId) : null;
          if (taskId && (!task || projectPath || worktreeId)) return fail(404, 'NOT_FOUND', '任务目录不可用。');
          const treeId = task?.worktreeId || worktreeId;
          const tree = treeId ? worktrees?.get?.(treeId) : null;
          if (treeId && (tree?.status !== 'active' || (!task && (!key || taskProjectPathKey(tree.repo) !== key)))) {
            return fail(404, 'NOT_FOUND', '工作树不可用。');
          }
          let root = tree?.path ?? task?.cwd;
          if (!task && !tree && key) {
            const knownRoots = [
              ...attempt(workspaceRoots, []),
              ...(tasks.list?.({ limit: 200 }) ?? []).map(row => row.cwd),
              ...(worktrees?.list?.() ?? []).map(row => row.repo),
            ];
            root = knownRoots.find(value => taskProjectPathKey(value) === key);
          }
          if (!taskProjectPathKey(root)) return fail(404, 'NOT_FOUND', '项目目录不可用。');
          try {
            return result(200, { ok: true, files: await searchTaskFiles(root, query.get('q') ?? '', { limit: 40 }) });
          } catch {
            return fail(400, 'INVALID_BODY', '无法搜索项目文件。');
          }
        }
        if (pathname === '/tasks/read') {
          if (!tasks) return missing('tasks');
          const task = tasks.get(String(query.get('id') ?? '').trim());
          return task ? result(200, { ok: true, task }) : fail(404, 'NOT_FOUND', 'unknown task');
        }
        if (pathname === '/worktrees') {
          if (!worktrees) return missing('worktrees');
          const options = {};
          const repo = query.get('repo');
          if (repo !== null && repo.trim().length > 0) options.repo = repo.trim();
          return result(200, { ok: true, worktrees: worktrees.list(options) });
        }
        if (pathname === '/worktrees/status') {
          if (!worktrees) return missing('worktrees');
          const id = String(query.get('id') ?? '').trim();
          if (!id || !worktrees.get(id)) return fail(404, 'NOT_FOUND', 'unknown worktree');
          return result(200, { ok: true, status: await worktrees.status(id) });
        }
        if (pathname === '/approvals') {
          if (!approvals) return missing('approvals');
          const status = query.get('status');
          const options = status !== null && status.trim().length > 0 ? { status: status.trim() } : {};
          return result(200, {
            ok: true,
            approvals: approvals.list(options),
            pending: approvals.pendingCount(),
          });
        }
        if (pathname === '/models') {
          if (!models) return missing('model discovery', false);
          return result(200, { ok: true, catalog: pickerCatalog(models.list()) });
        }
        if (pathname === '/engine') {
          return result(200, { ok: true, engine: engine?.status?.() ?? null });
        }
        if (pathname === '/coordination/notes') {
          if (!coordination) return missing('coordination', false);
          const requested = query.get('scope');
          const scope = noteScopeOf(requested);
          if (scope === null) return fail(400, 'INVALID_BODY', `scope must be a string of at most ${NOTE_SCOPE_MAX} characters`);
          // No scope keeps the legacy response shape; a scoped caller gets the
          // normalized scope back so it can tell which blackboard it read.
          return result(200, {
            ok: true,
            ...(requested === null ? {} : { scope }),
            notes: requested === null ? coordination.listNotes() : coordination.listNotes(scope),
          });
        }
        if (pathname === '/coordination/messages') {
          if (!coordination) return missing('coordination', false);
          const options = {};
          const to = query.get('to');
          if (to !== null && to.trim().length > 0) options.to = to.trim();
          const limit = query.get('limit');
          const requested = limit !== null && limit.trim().length > 0 ? limit.trim() : null;
          const scope = messageScopeOf(query.get('scope'));
          if (scope === null) return fail(400, 'INVALID_BODY', `scope must be a string of at most ${NOTE_SCOPE_MAX} characters`);
          // No scope keeps the former unscoped read, including the raw limit
          // string the coordination layer already parses. A scoped read clamps
          // its page and is strict: a legacy message that carries no scope
          // belongs to the global mailbox, never to the team that asked.
          if (scope === undefined) {
            if (requested !== null) options.limit = requested;
            return result(200, { ok: true, messages: coordination.listMessages(options) });
          }
          if (requested !== null) {
            const value = Number(requested);
            options.limit = Number.isFinite(value) && value > 0
              ? Math.min(Math.floor(value), MESSAGE_LIMIT_MAX)
              : requested;
          }
          return result(200, {
            ok: true,
            messages: coordination.listMessages({ ...options, scope, strictScope: true }),
          });
        }
        if (pathname === '/subagents') {
          if (!subagents) return missing('sub-agents');
          const parentId = subagentParent(query.get('parent_id'));
          const queue = subagentScheduler?.queueState?.(parentId);
          if (queue && subagents.queueSnapshot) return result(200, { ok: true, parentId, ...subagents.queueSnapshot(parentId, queue) });
          return result(200, {
            ok: true,
            parentId,
            subagents: subagents.roster(parentId),
            digest: subagents.digest(parentId),
          });
        }
        if (pathname === '/runs') {
          return result(200, { ok: true, runs: store.listRuns(query.get('limit') ?? 20) });
        }
        if (pathname === '/health') {
          return result(200, {
            ok: true,
            version: VERSION,
            stateFile: store.file,
            agents: CATALOG.length,
            runnable: CATALOG.filter((entry) => entry.adapter).length,
          });
        }
        return fail(404, 'NOT_FOUND', `unknown route ${pathname}`);
      }

      if (method !== 'POST' && method !== 'PUT' && method !== 'DELETE') {
        return fail(405, 'METHOD_NOT_ALLOWED', `${method} is not supported`);
      }
      if (!isPlainObject(body)) return fail(400, 'INVALID_BODY', 'JSON body must be an object');

      if (pathname === '/refresh') {
        const snapshot = await detector.snapshot({ force: true });
        return result(200, { ok: true, agents: agentsWith(snapshot) });
      }

      if (pathname === '/defaults') {
        const defaults = store.setDefaults(body);
        return result(200, { ok: true, defaults });
      }

      if (pathname === '/check-updates') {
        const ids = Array.isArray(body.ids) ? body.ids : undefined;
        // Fill the install cache first so rows without an npm feed still show
        // their real installed state after the update pass.
        await detector.snapshot();
        const snapshot = await detector.checkUpdates({ force: true, ids });
        return result(200, { ok: true, agents: agentsWith(snapshot) });
      }

      /**
       * Saving setups is the reference's `architect_configure` + `remember`
       * (profiles.rs:248-275): the setup that is applied turns the team on,
       * and `teamEnabled: false` turns it off and keeps every setup.
       */
      if (pathname === '/profiles') {
        if (!Array.isArray(body.profiles)) return fail(400, 'INVALID_BODY', 'profiles must be an array');
        if (body.teamEnabled !== undefined && typeof body.teamEnabled !== 'boolean') {
          return fail(400, 'INVALID_BODY', 'teamEnabled must be a boolean');
        }
        const state = store.saveProfiles(body.profiles, body.activeProfileId, body.teamEnabled);
        return result(200, {
          ok: true,
          profiles: state.profiles,
          activeProfileId: state.activeProfileId,
          teamEnabled: state.teamEnabled,
        });
      }

      /**
       * Picking a named agent team in the model picker applies it (main.ts
       * `onTeamSelect` -> `architect_configure` with the profile's setup and
       * id -> `remember`, profiles.rs:248-275): it becomes the active setup
       * and the team turns on.
       */
      if (pathname === '/profiles/activate') {
        if (typeof body.id !== 'string' || body.id.trim().length === 0) {
          return fail(400, 'INVALID_BODY', 'id is required');
        }
        store.activateProfile(body.id.trim());
        const state = store.get();
        return result(200, {
          ok: true,
          profiles: state.profiles,
          activeProfileId: state.activeProfileId,
          activeProfile: state.profiles.find((profile) => profile.id === state.activeProfileId) ?? null,
          teamEnabled: state.teamEnabled,
        });
      }

      /**
       * The app-wide lead guidance (`architect_set_lead_guidance`,
       * profiles.rs:337-376): every team that sets none follows it. Blank or
       * absent clears it; a NUL byte is refused and nothing is written.
       */
      if (pathname === '/lead-guidance') {
        if (body.guidance !== undefined && body.guidance !== null && typeof body.guidance !== 'string') {
          return fail(400, 'INVALID_BODY', 'guidance must be a string or null');
        }
        const defaults = store.setDefaults({ leadGuidance: body.guidance ?? null });
        return result(200, { ok: true, leadGuidance: defaults.leadGuidance ?? '', defaults });
      }

      if (pathname === '/runs/cancel') {
        if (typeof body.id !== 'string' || body.id.length === 0) {
          return fail(400, 'INVALID_BODY', 'id is required');
        }
        const cancelled = runner.cancel(body.id);
        return result(200, { ok: true, cancelled });
      }

      if (pathname === '/providers') {
        if (!Array.isArray(body.providers)) return fail(400, 'INVALID_BODY', 'providers must be an array');
        store.saveProviders(body.providers);
        for (const id of usage?.providers?.() ?? []) usage.invalidate?.(id);
        const snapshot = await detector.snapshot();
        return result(200, { ok: true, providers: providerRows(store.get(), secrets, snapshot) });
      }

      if (pathname === '/providers/key') {
        const state = store.get();
        const provider = state.providers.find((item) => item.id === body.id);
        if (!provider) return fail(404, 'NOT_FOUND', 'unknown provider');
        if (method === 'DELETE') {
          secrets.remove(provider.keyEnv);
        } else {
          if (typeof body.key !== 'string' || body.key.trim().length === 0) {
            return fail(400, 'INVALID_BODY', 'key is required');
          }
          if (body.key.length > 16_384) return fail(400, 'INVALID_BODY', 'key is too long');
          secrets.set(provider.keyEnv, body.key.trim());
        }
        for (const row of state.providers) {
          if (row.keyEnv === provider.keyEnv) usage?.invalidate?.(row.id);
        }
        const snapshot = await detector.snapshot();
        return result(200, { ok: true, providers: providerRows(store.get(), secrets, snapshot) });
      }

      if (pathname.startsWith('/harness-settings')) {
        const answer = await harnessSettingsRoute(pathname, body, method);
        // Where a program is taken from has changed: what was found follows.
        if (pathname === '/harness-settings/executable' && answer.status === 200) {
          await detector.snapshot();
          engine?.refresh?.();
        }
        return answer;
      }

      // `model_routing_configure` (`model_routing.rs:798-817`): each field left out keeps the stored one.
      if (pathname === '/routing') {
        const patch = isPlainObject(body.routing) ? body.routing : body;
        const minimum = patch.minP ?? patch.minSuccess;
        if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') {
          return fail(400, 'INVALID_BODY', 'enabled must be a boolean');
        }
        if (patch.mode !== undefined && !ROUTING_MODES.includes(patch.mode) && !['cheap', 'best'].includes(patch.mode)) {
          return fail(400, 'INVALID_BODY', `mode must be one of ${ROUTING_MODES.join(', ')}`);
        }
        if (minimum !== undefined && minimum !== null && typeof minimum !== 'number') {
          return fail(400, 'INVALID_BODY', 'Minimum chance of success must be a number.');
        }
        if (minimum !== undefined && minimum !== null && !Number.isFinite(minimum)) {
          return fail(400, 'INVALID_BODY', 'Minimum chance of success must be a number.');
        }
        const routing = store.saveRouting(patch);
        return result(200, { ok: true, routing, status: routingStatus(store.get()) });
      }

      // `model_routing_set_exclusions` (`model_routing.rs:325-333`): a list that breaks a rule is refused.
      if (pathname === '/routing/exclusions' && method === 'PUT') {
        try {
          return result(200, { ok: true, ...store.saveRoutingExclusions(body) });
        } catch (error) {
          return fail(400, 'INVALID_BODY', messageOf(error));
        }
      }

      // `model_health_clear` (`model_health.rs:219-225`): one model, one harness, or everything; answers the list after.
      if (pathname === '/routing/health/clear' && method === 'POST') {
        for (const [name, value] of [['provider', body.provider], ['model', body.model]]) {
          if (value !== undefined && value !== null && typeof value !== 'string') {
            return fail(400, 'INVALID_BODY', `${name} must be a string or null`);
          }
        }
        const cleared = modelHealthClear(store.getModelHealth(), body.provider ?? null, body.model ?? null);
        store.saveModelHealth(cleared.registry);
        return result(200, { ok: true, unhealthy: cleared.list });
      }

      // `model_routing_set_tiers` (`model_routing.rs:213-221`).
      if (pathname === '/routing/tiers' && method === 'PUT') {
        if (!isPlainObject(body.tiers)) return fail(400, 'INVALID_BODY', 'tiers must be an object of tier keys to S, A, B, C or D');
        try {
          return result(200, { ok: true, tiers: store.saveRoutingTiers(body.tiers) });
        } catch (error) {
          return fail(400, 'INVALID_BODY', messageOf(error));
        }
      }

      if (pathname === '/accounts') {
        if (!accounts) return fail(500, 'INTERNAL', 'accounts are unavailable');
        if (method === 'DELETE') {
          accounts.remove(body.id);
          return result(200, { ok: true, ...accounts.state() });
        }
        return fail(404, 'NOT_FOUND', 'use /accounts/import, /accounts/login or /accounts/active');
      }

      if (pathname === '/accounts/import') {
        if (!accounts) return fail(500, 'INTERNAL', 'accounts are unavailable');
        if (typeof body.provider !== 'string') return fail(400, 'INVALID_BODY', 'provider is required');
        const state = typeof body.home === 'string' && body.home.trim().length > 0
          ? accounts.importFolder(body.provider, body.home)
          : accounts.importNative(body.provider);
        return result(200, { ok: true, ...state });
      }

      if (pathname === '/accounts/login') {
        if (!accounts) return fail(500, 'INTERNAL', 'accounts are unavailable');
        if (typeof body.provider !== 'string') return fail(400, 'INVALID_BODY', 'provider is required');
        const run = await accounts.startLogin(body.provider);
        return result(200, { ok: true, run, ...accounts.state() });
      }

      if (pathname === '/accounts/login/code') {
        if (!accounts) return fail(500, 'INTERNAL', 'accounts are unavailable');
        if (typeof body.id !== 'string' || typeof body.code !== 'string') {
          return fail(400, 'INVALID_BODY', 'id and code are required');
        }
        const run = accounts.submitCode(body.id, body.code);
        return result(200, { ok: true, run, ...accounts.state() });
      }

      if (pathname === '/accounts/login/cancel') {
        if (!accounts) return fail(500, 'INTERNAL', 'accounts are unavailable');
        if (typeof body.id !== 'string') return fail(400, 'INVALID_BODY', 'id is required');
        return result(200, { ok: true, ...accounts.cancel(body.id) });
      }

      if (pathname === '/accounts/active') {
        if (!accounts) return fail(500, 'INTERNAL', 'accounts are unavailable');
        if (typeof body.provider !== 'string') return fail(400, 'INVALID_BODY', 'provider is required');
        return result(200, { ok: true, ...accounts.select(body.provider, body.id ?? null) });
      }

      if (pathname === '/accounts/pool') {
        if (!accounts) return fail(500, 'INTERNAL', 'accounts are unavailable');
        if (typeof body.provider !== 'string') return fail(400, 'INVALID_BODY', 'provider is required');
        return result(200, { ok: true, ...accounts.pool(body.provider, body.enabled) });
      }

      if (pathname === '/accounts/enabled') {
        if (!accounts) return fail(500, 'INTERNAL', 'accounts are unavailable');
        if (typeof accounts.setEnabled !== 'function') return fail(500, 'INTERNAL', 'account inclusion is unavailable');
        if (typeof body.id !== 'string' || body.id.length === 0) return fail(400, 'INVALID_BODY', 'id is required');
        return result(200, { ok: true, ...accounts.setEnabled(body.provider ?? null, body.id, body.enabled !== false) });
      }

      if (pathname === '/accounts/rotate') {
        if (!accounts) return fail(500, 'INTERNAL', 'accounts are unavailable');
        if (typeof accounts.rotate !== 'function') return fail(500, 'INTERNAL', 'account rotation is unavailable');
        if (typeof body.provider !== 'string') return fail(400, 'INVALID_BODY', 'provider is required');
        const resetsAt = body.resets_at !== undefined ? body.resets_at : body.resetsAt;
        const rotated = accounts.rotate(body.provider, {
          current: typeof body.current === 'string' ? body.current : undefined,
          hold: body.hold === true,
          resetsAt: Number.isFinite(resetsAt) ? resetsAt : null,
          window: typeof body.window === 'string' ? body.window : null,
          reason: typeof body.reason === 'string' ? body.reason.slice(0, 200) : '',
        });
        return result(200, { ok: true, rotated, ...accounts.state() });
      }

      const useMatch = /^\/accounts\/([^/]+)\/use$/.exec(pathname);
      if (useMatch) {
        if (!accounts) return fail(500, 'INTERNAL', 'accounts are unavailable');
        if (typeof accounts.use !== 'function') return fail(500, 'INTERNAL', 'account selection is unavailable');
        let id = useMatch[1];
        try { id = decodeURIComponent(id); } catch { /* keep the raw segment */ }
        return result(200, { ok: true, ...accounts.use(id) });
      }

      if (pathname === '/usage/refresh') {
        if (!usage) return missing('usage', false);
        const requested = Array.isArray(body.providers)
          ? body.providers.filter((id) => typeof id === 'string').slice(0, 16)
          : undefined;
        const snapshot = await usage.snapshot({ refresh: true, force: body.force === true, providers: requested });
        return result(200, { ok: true, usage: snapshot });
      }

      if (pathname === '/updates/check') {
        if (!updates) return missing('updates');
        if (method !== 'POST') return methodNotAllowed(method);
        const force = body.force === true;
        // The manager coalesces passes and never throws; this guard only keeps a
        // slow vendor feed from holding the request open (it keeps running).
        const guarded = Promise.resolve()
          .then(() => updates.check({ force }))
          .then((value) => ({ value }), (error) => ({ error }));
        const settled = await bounded(guarded, updatesCheckTimeoutMs);
        if (!settled) {
          return result(200, {
            ok: true,
            updates: attempt(() => updates.state(), emptyUpdates()),
            pending: true,
          });
        }
        if (settled.error) return fail(500, 'INTERNAL', messageOf(settled.error));
        return result(200, {
          ok: true,
          updates: settled.value ?? attempt(() => updates.state(), emptyUpdates()),
        });
      }

      if (pathname === '/updates/install') {
        if (!updates) return missing('updates');
        if (method !== 'POST') return methodNotAllowed(method);
        const agentId = typeof body.agent_id === 'string' ? body.agent_id.trim() : '';
        if (agentId.length === 0) return fail(400, 'INVALID_BODY', 'agent_id is required');
        // `install()` answers with its own { ok, from, to, commands, error };
        // a throw is the manager breaking, and the outer catch makes it a 500.
        const outcome = await updates.install(agentId);
        return result(200, { ok: true, result: outcome });
      }

      if (pathname === '/tasks') {
        if (!tasks) return missing('tasks');
        if (method === 'DELETE') {
          const id = idIn(body);
          if (!id) return fail(400, 'INVALID_BODY', 'id is required');
          const removed = tasks.remove(id);
          if (removed) boardTerminal?.reconcile(id);
          return result(200, { ok: true, removed });
        }
        if (method === 'PUT') {
          const id = idIn(body);
          if (!id) return fail(400, 'INVALID_BODY', 'id is required');
          const task = tasks.update(id, pickFields(body, TASK_FIELDS));
          if (task) boardTerminal?.reconcile(id);
          return task ? result(200, { ok: true, task }) : fail(404, 'NOT_FOUND', 'unknown task');
        }
        if (method !== 'POST') return methodNotAllowed(method);
        const task = tasks.create(pickFields(body, TASK_FIELDS));
        return result(200, { ok: true, task });
      }

      if (pathname === '/tasks/github/refresh-links') {
        if (!boardGithub || !tasks) return missing('GitHub link refresh', false);
        if (method !== 'POST') return methodNotAllowed(method);
        const cwd = registeredProject(body.projectPath);
        if (!cwd) return fail(404, 'NOT_FOUND', '请选择已登记的项目。');
        return result(200, { ok: true, ...await refreshGithubLinks(cwd, body.force === true) });
      }

      if (pathname === '/tasks/changes/stage' || pathname === '/tasks/changes/commit') {
        if (!boardChanges || !tasks) return missing('Task working tree changes', false);
        if (method !== 'POST') return methodNotAllowed(method);
        const id = idIn(body);
        const expected = taskProjectPathKey(body.expectedCheckout);
        const { expectedHead, expectedBranch } = body;
        if (!id || !expected || typeof expectedHead !== 'string' || typeof expectedBranch !== 'string'
          || (expectedHead && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(expectedHead)) || expectedBranch.length > 4096
          || expectedBranch.includes('\0')) return fail(400, 'INVALID_BODY', '请先读取当前工作区。');
        const task = tasks.get(id);
        const checkout = githubTaskCheckout(task);
        if (!checkout) return fail(404, 'NOT_FOUND', '任务的项目目录或工作树不可用。');
        const currentScope = () => {
          const latest = tasks.get(id);
          return latest && latest.worktreeId === task.worktreeId && taskProjectPathKey(githubTaskCheckout(latest)) === expected;
        };
        const assertCheckout = () => {
          if (!currentScope()) {
            throw Object.assign(new Error('工作树已变更，请刷新更改列表。'), { code: 'AGENT_HUB_CONFLICT' });
          }
        };
        assertCheckout();
        const binding = { expectedHead, expectedBranch, assertCheckout };
        let payload;
        if (pathname.endsWith('/stage')) {
          const { paths, all, staged } = body;
          if (typeof staged !== 'boolean' || (all === true ? paths !== undefined : all !== undefined || !Array.isArray(paths))) {
            return fail(400, 'INVALID_BODY', '请选择要暂存或取消暂存的文件。');
          }
          payload = await boardChanges.stage(checkout, { ...binding, ...(all === true ? { all: true } : { paths }), staged });
        } else {
          payload = await boardChanges.commit(checkout, { ...binding, message: body.message });
        }
        return result(200, { ok: true, ...payload, ...(!currentScope() ? { scopeChanged: true, changes: null } : {}) });
      }

      if (pathname === '/tasks/github/pull/create') {
        if (!boardGithub || !tasks) return missing('GitHub pull request creation', false);
        if (method !== 'POST') return methodNotAllowed(method);
        const id = idIn(body);
        if (!id || body.confirm !== true) return fail(400, 'INVALID_BODY', '请确认推送并创建 Pull Request。');
        const previous = tasks.get(id);
        const cwd = githubTaskCheckout(previous);
        if (!cwd) return fail(404, 'NOT_FOUND', '任务的项目目录或工作树不可用。');
        if (previous.githubPullRequest || githubPullWrites.has(id)) return fail(409, 'CONFLICT', '此任务已关联或正在创建 Pull Request。');
        const canLink = () => {
          const current = tasks.get(id);
          return current && !current.githubPullRequest && current.worktreeId === previous.worktreeId
            && taskProjectPathKey(githubTaskCheckout(current)) === taskProjectPathKey(cwd);
        };
        githubPullWrites.add(id);
        try {
          const pull = await boardGithub.createPullRequest(cwd, {
            title: body.title, body: body.body, base: body.base, repoUrl: body.repoUrl,
            branch: body.branch, head: body.head, confirm: true,
            ...(Object.hasOwn(body, 'forkSourceUrl') || Object.hasOwn(body, 'forkTargetUrl')
              ? { forkSourceUrl: body.forkSourceUrl, forkTargetUrl: body.forkTargetUrl } : {}),
            assertCheckout() {
              if (!canLink()) throw Object.assign(new Error('任务关联或目录已变更，请重开创建面板。'), { code: 'AGENT_HUB_INVALID' });
            },
          });
          // The remote PR may already exist if the task moved while GitHub was answering.
          // Return the link even when local association cannot be saved.
          const task = canLink() ? attempt(() => tasks.linkGithubPull(id, pull), null) : null;
          return result(200, { ok: true, pull, task });
        } finally { githubPullWrites.delete(id); }
      }

      if (pathname === '/tasks/github/pull/merge') {
        if (!boardGithub || !tasks) return missing('GitHub pull request merge', false);
        if (method !== 'POST') return methodNotAllowed(method);
        const id = idIn(body);
        if (!id || body.confirm !== true || !PULL_MERGE_METHODS.includes(body.method)
          || typeof body.expectedUrl !== 'string' || !body.expectedUrl || body.expectedUrl.length > 1024) {
          return fail(400, 'INVALID_BODY', '请选择合并方式并确认当前 Pull Request。');
        }
        const previous = tasks.get(id);
        const cwd = githubTaskCheckout(previous);
        if (!cwd) return fail(404, 'NOT_FOUND', '任务的项目目录或工作树不可用。');
        const reference = previous.githubPullRequest?.url;
        if (reference !== body.expectedUrl) return fail(409, 'CONFLICT', '任务关联已变更，请重新打开详情。');
        const key = reference.toLowerCase();
        if (githubPullWrites.has(id) || githubMergingPulls.has(key)) return fail(409, 'CONFLICT', '此 Pull Request 有正在执行的操作。');
        const currentBinding = () => {
          const current = tasks.get(id);
          return current?.githubPullRequest?.url === reference && current.worktreeId === previous.worktreeId
            && taskProjectPathKey(githubTaskCheckout(current)) === taskProjectPathKey(cwd) ? current : null;
        };
        githubPullWrites.add(id);
        githubMergingPulls.add(key);
        try {
          const { pull, refreshError } = await boardGithub.mergePullRequest(cwd, reference, {
            method: body.method, confirm: true,
            assertCheckout() {
              if (!currentBinding()) throw Object.assign(new Error('任务关联或目录已变更，请重新打开详情。'), { code: 'AGENT_HUB_CONFLICT' });
            },
          });
          let task = currentBinding();
          if (task && pull) task = attempt(() => tasks.linkGithubPull(id, pull), null);
          return result(200, { ok: true, task, pull, ...(refreshError ? { refreshError } : {}) });
        } finally {
          githubPullWrites.delete(id);
          githubMergingPulls.delete(key);
        }
      }

      if (pathname === '/tasks/github/pull') {
        if (!tasks || (method === 'PUT' && !boardGithub)) return missing('GitHub pull request linking', false);
        if (!['PUT', 'DELETE'].includes(method)) return methodNotAllowed(method);
        const id = idIn(body);
        if (!id) return fail(400, 'INVALID_BODY', 'id is required');
        const previous = tasks.get(id);
        if (!previous) return fail(404, 'NOT_FOUND', 'unknown task');
        if (githubPullWrites.has(id)) return fail(409, 'CONFLICT', '此任务有正在执行的 Pull Request 操作。');
        if (method === 'DELETE') {
          if (typeof body.expectedUrl !== 'string' || !body.expectedUrl || body.expectedUrl.length > 1024) {
            return fail(400, 'INVALID_BODY', '请指定当前关联的 Pull Request。');
          }
          const task = tasks.unlinkGithubPull(id, body.expectedUrl);
          return task ? result(200, { ok: true, task }) : fail(409, 'CONFLICT', '任务关联已变更，请重新打开详情。');
        }
        const cwd = githubTaskCheckout(previous);
        if (!cwd) return fail(404, 'NOT_FOUND', '任务的项目目录或工作树不可用。');
        if (typeof body.repoUrl !== 'string' || !body.repoUrl || body.repoUrl.length > 1024) return fail(400, 'INVALID_BODY', '请先读取任务的 GitHub 仓库。');
        githubPullWrites.add(id);
        try {
          const pull = await boardGithub.readPullRequest(cwd, body.reference, { repoUrl: body.repoUrl });
          const current = tasks.get(id);
          if (!current || current.githubPullRequest?.url !== previous.githubPullRequest?.url
            || current.worktreeId !== previous.worktreeId || taskProjectPathKey(githubTaskCheckout(current)) !== taskProjectPathKey(cwd)) {
            return fail(409, 'CONFLICT', '任务关联或目录已变更，请重新打开关联面板。');
          }
          const task = tasks.linkGithubPull(id, pull);
          return task ? result(200, { ok: true, task }) : fail(404, 'NOT_FOUND', 'unknown task');
        } finally { githubPullWrites.delete(id); }
      }

      if (pathname === '/tasks/github/pull/task') {
        if (!boardGithub || !tasks) return missing('GitHub pull request task creation', false);
        if (method !== 'POST') return methodNotAllowed(method);
        const { expectedUrl, action, worktreeId, projectPath, expectedRepoUrl, number } = body;
        const taskScope = Object.hasOwn(body, 'sourceTaskId') || Object.hasOwn(body, 'expectedUrl');
        const projectScope = Object.hasOwn(body, 'projectPath') || Object.hasOwn(body, 'expectedRepoUrl') || Object.hasOwn(body, 'number');
        if (taskScope === projectScope || !GITHUB_PULL_TASK_ACTIONS.includes(action) || !validTaskWorktreeId(worktreeId)) {
          return fail(400, 'INVALID_BODY', '请选择有效的 Pull Request、任务操作和工作树。');
        }
        if (projectScope) {
          if (typeof projectPath !== 'string' || !Number.isSafeInteger(number) || number < 1 || !validGithubRepoUrl(expectedRepoUrl)) {
            return fail(400, 'INVALID_BODY', '请选择有效的项目、仓库和 Pull Request。');
          }
          const project = registeredProject(projectPath);
          if (!project) return fail(404, 'NOT_FOUND', '请选择已登记的项目。');
          const target = projectCheckoutKey(project, worktreeId);
          if (!target) return fail(404, 'NOT_FOUND', '所选工作树不可用。');
          const pull = await boardGithub.readPullRequest(project, number, { repoUrl: expectedRepoUrl });
          if (projectCheckoutKey(project, worktreeId) !== target) {
            return fail(409, 'CONFLICT', '项目或工作树已变更，请重新打开 Pull Request 列表。');
          }
          if (pull?.number !== number || pull.url?.toLowerCase() !== (expectedRepoUrl + '/pull/' + number).toLowerCase()) {
            return fail(409, 'CONFLICT', '无法确认当前 Pull Request，请重新打开详情。');
          }
          return result(200, { ok: true, ...tasks.createGithubPullTask(project, pull, action, pickFields(body, TASK_FIELDS)) });
        }
        const id = idIn({ id: body.sourceTaskId });
        if (!id || !validGithubRepoUrl(expectedUrl)) return fail(400, 'INVALID_BODY', '请选择有效的 Pull Request 关联。');
        const source = tasks.get(id);
        const location = githubTaskLocation(source);
        if (!location) return fail(404, 'NOT_FOUND', '任务的项目目录或工作树不可用。');
        if (source.githubPullRequest?.url !== expectedUrl || githubPullWrites.has(id)) {
          return fail(409, 'CONFLICT', 'Pull Request 关联已变更或正在更新，请重新打开详情。');
        }
        const { project, checkout } = location;
        const target = projectCheckoutKey(project, worktreeId);
        if (!target) return fail(404, 'NOT_FOUND', '所选工作树不可用。');
        const pull = await boardGithub.readPullRequest(checkout, expectedUrl);
        const current = tasks.get(id);
        const currentLocation = githubTaskLocation(current);
        if (current?.githubPullRequest?.url !== expectedUrl || current.worktreeId !== source.worktreeId || githubPullWrites.has(id)
          || taskProjectPathKey(currentLocation?.project) !== taskProjectPathKey(project)
          || taskProjectPathKey(currentLocation?.checkout) !== taskProjectPathKey(checkout)
          || projectCheckoutKey(project, worktreeId) !== target) {
          return fail(409, 'CONFLICT', '项目、工作树或 Pull Request 关联已变更，请重新打开详情。');
        }
        if (pull?.number !== source.githubPullRequest.number || pull.url?.toLowerCase() !== expectedUrl.toLowerCase()) {
          return fail(409, 'CONFLICT', '无法确认当前 Pull Request，请重新打开详情。');
        }
        return result(200, { ok: true, ...tasks.createGithubPullTask(project, pull, action, pickFields(body, TASK_FIELDS)) });
      }

      if (pathname === '/tasks/github/issue/task') {
        if (!boardGithub || !tasks) return missing('GitHub issue task creation', false);
        if (method !== 'POST') return methodNotAllowed(method);
        const cwd = registeredProject(body.projectPath);
        if (!cwd) return fail(404, 'NOT_FOUND', '请选择已登记的项目。');
        const { number, repoUrl } = body;
        const worktreeId = body.worktreeId;
        if (!Number.isSafeInteger(number) || number <= 0 || typeof repoUrl !== 'string' || !repoUrl || repoUrl.length > 1024
          || !validTaskWorktreeId(worktreeId)) {
          return fail(400, 'INVALID_BODY', '请选择有效的仓库、问题和工作树。');
        }
        const checkout = projectCheckoutKey(cwd, worktreeId);
        if (!checkout) return fail(404, 'NOT_FOUND', '工作树不可用。');
        const [issue] = await boardGithub.read(cwd, [number], { repoUrl });
        if (projectCheckoutKey(cwd, worktreeId) !== checkout) return fail(409, 'CONFLICT', '项目或工作树已变更，请重新打开任务草稿。');
        if (issue?.number !== number) return fail(400, 'INVALID_BODY', 'GitHub 问题信息不可用。');
        return result(200, { ok: true, ...tasks.createGithubIssueTask(cwd, issue, pickFields(body, TASK_FIELDS)) });
      }

      if (pathname === '/tasks/github/import') {
        if (!boardGithub || !tasks) return missing('GitHub issue import', false);
        if (method !== 'POST') return methodNotAllowed(method);
        const cwd = registeredProject(body.projectPath);
        if (!cwd) return fail(404, 'NOT_FOUND', '请选择已登记的项目。');
        if (typeof body.repoUrl !== 'string' || !body.repoUrl || body.repoUrl.length > 1024
          || (body.refresh === true && (!Array.isArray(body.numbers) || body.numbers.length !== 1))) {
          return fail(400, 'INVALID_BODY', '请选择要导入的 GitHub 问题。');
        }
        const issues = await boardGithub.read(cwd, body.numbers, { repoUrl: body.repoUrl });
        return result(200, { ok: true, ...tasks.importGithubIssues(cwd, issues, { refresh: body.refresh === true }) });
      }

      if (pathname === '/tasks/steer') {
        if (!tasks) return missing('tasks');
        if (method !== 'POST') return methodNotAllowed(method);
        const id = idIn(body);
        if (!id) return fail(400, 'INVALID_BODY', 'id is required');
        if (!tasks.get(id)) return fail(404, 'NOT_FOUND', 'unknown task');
        if (Object.hasOwn(body, 'entryId') === Object.hasOwn(body, 'prompt')) {
          return fail(400, 'INVALID_BODY', '请选择一条排队回复，或输入插话内容。');
        }
        return result(200, { ok: true, ...await tasks.steerReply(id, { entryId: body.entryId, prompt: body.prompt }) });
      }

      if (pathname === '/tasks/queue/now') {
        if (!tasks) return missing('tasks');
        if (method !== 'POST') return methodNotAllowed(method);
        const id = idIn(body);
        if (!id) return fail(400, 'INVALID_BODY', 'id is required');
        const task = tasks.get(id);
        if (!task) return fail(404, 'NOT_FOUND', 'unknown task');
        const delivery = await tasks.sendQueuedNow(id, body.entryId);
        if (delivery.delivery !== 'approval') return result(200, { ok: true, ...delivery });
        if (!approvals) return missing('approvals');
        const dedupeKey = `task:${task.id}:full`;
        const approved = approvedFor(dedupeKey);
        if (!approved) {
          const pendingApproval = approvals.request({ kind: 'task.full',
            summary: `Full-access task: ${task.title ?? task.id}`.slice(0, 200),
            dedupeKey, meta: { taskId: task.id } });
          return result(200, { ok: true, ...delivery, pendingApproval });
        }
        approvals.consume(approved.id);
        return result(200, { ok: true, ...await tasks.sendQueuedNow(id, body.entryId, { approved: true }) });
      }

      if (pathname === '/tasks/queue' || pathname === '/tasks/queue/resume' || pathname === '/tasks/queue/edit' || pathname === '/tasks/queue/order') {
        if (!tasks) return missing('tasks');
        const resume = pathname.endsWith('/resume');
        const edit = pathname.endsWith('/edit');
        const order = pathname.endsWith('/order');
        const allowed = order ? ['PUT'] : resume ? ['POST'] : edit ? ['POST', 'DELETE'] : ['POST', 'PUT', 'DELETE'];
        if (!allowed.includes(method)) return methodNotAllowed(method);
        const id = idIn(body);
        if (!id) return fail(400, 'INVALID_BODY', 'id is required');
        if (!tasks.get(id)) return fail(404, 'NOT_FOUND', 'unknown task');
        let task;
        if (order) task = await tasks.reorderQueue(id, body.ids);
        else if (resume) task = await tasks.resumeQueue(id);
        else if (edit) task = method === 'POST' ? await tasks.beginQueuedEdit(id, body.entryId) : await tasks.cancelQueuedEdit(id, body.entryId);
        else if (method === 'PUT') task = await tasks.updateQueuedReply(id, body.entryId, body.prompt);
        else if (method === 'DELETE') task = await tasks.removeQueuedReply(id, body.entryId);
        else task = await tasks.queueReply(id, body.prompt);
        return result(200, { ok: true, task });
      }

      if (pathname === '/tasks/start' || pathname === '/tasks/followup' || pathname === '/tasks/queue/send') {
        if (!tasks) return missing('tasks');
        const reply = pathname === '/tasks/followup';
        const queued = pathname === '/tasks/queue/send';
        if ((reply || queued) && method !== 'POST') return methodNotAllowed(method);
        const id = idIn(body);
        if (!id) return fail(400, 'INVALID_BODY', 'id is required');
        const task = tasks.get(id);
        if (!task) return fail(404, 'NOT_FOUND', 'unknown task');
        if (reply && (typeof body.prompt !== 'string' || !body.prompt.trim() || body.prompt.trim().length > MAX_PROMPT_CHARS)) {
          return fail(400, 'INVALID_BODY', '任务回复为空或超出长度限制。');
        }
        if ((reply || queued) && task.stage === 'completed') return fail(409, 'CONFLICT', '请先重新打开任务。');
        if (queued && (!task.queue?.length || body.entryId !== task.queue[0].id)) {
          return fail(409, 'CONFLICT', '队列已更新，请重新选择。');
        }
        if (queued && (task.queueClaim || task.queueEditing === body.entryId || task.runs?.at?.(-1)?.status === 'running')) {
          return fail(409, 'CONFLICT', '此任务已有回复正在处理。');
        }
        if (reply && task.queue?.length) return fail(409, 'CONFLICT', '请先处理已排队的回复。');
        // Validate the effective (possibly linked worker) mode before making
        // an approval request or claiming a queued reply.
        tasks.preflightStart?.(id, { isReply: reply || queued });
        // A full-access task is a real gate: nothing starts until a user has
        // approved (and the approval is redeemed exactly once).
        const linked = task.workerId ? store.getWorker?.(task.workerId) : null;
        const full = task.approval === 'full' || linked?.approval === 'full'
          || (queued && tasks.queuedReplyRequiresApproval?.(id) === true);
        if (full) {
          if (!approvals) return missing('approvals');
          const dedupeKey = `task:${task.id}:full`;
          const approved = approvedFor(dedupeKey);
          if (!approved) {
            const pendingApproval = approvals.request({
              kind: 'task.full',
              summary: `Full-access task: ${task.title ?? task.id}`.slice(0, 200),
              dedupeKey,
              meta: { taskId: task.id },
            });
            return result(200, { ok: true, task, pendingApproval });
          }
          tasks.preflightStart?.(id, { isReply: reply || queued });
          approvals.consume(approved.id);
        }
        const options = {};
        if (typeof body.wait === 'boolean') options.wait = body.wait;
        if (body.timeout_seconds !== undefined) options.timeoutSeconds = body.timeout_seconds;
        const started = queued ? await tasks.sendQueuedReply(task.id, body.entryId, { ...options, wait: false, approved: Boolean(full) })
          : reply ? await tasks.followup(task.id, body.prompt, { wait: false, ...options }) : await tasks.start(task.id, options);
        return result(200, { ok: true, task: started });
      }

      if (
        pathname === '/tasks/sync'
        || pathname === '/tasks/settle'
        || pathname === '/tasks/reopen'
        || pathname === '/tasks/stop'
      ) {
        if (!tasks) return missing('tasks');
        const id = idIn(body);
        if (!id) return fail(400, 'INVALID_BODY', 'id is required');
        if (!tasks.get(id)) return fail(404, 'NOT_FOUND', 'unknown task');
        const action = pathname.slice('/tasks/'.length);
        const task = action === 'sync' ? tasks.sync(id) : tasks[action](id);
        return task ? result(200, { ok: true, task }) : fail(404, 'NOT_FOUND', 'unknown task');
      }

      if (pathname === '/worktrees') {
        if (!worktrees) return missing('worktrees');
        if (method !== 'POST') return methodNotAllowed(method);
        const worktree = await worktrees.create({
          repo: body.repo,
          name: body.name,
          startPoint: body.start_point,
          taskId: body.task_id,
        });
        return result(200, { ok: true, worktree });
      }

      if (pathname === '/worktrees/remove') {
        if (!worktrees) return missing('worktrees');
        const id = idIn(body);
        if (!id) return fail(400, 'INVALID_BODY', 'id is required');
        const worktree = worktrees.get(id);
        if (!worktree) return fail(404, 'NOT_FOUND', 'unknown worktree');
        const force = body.force === true;
        // Forcing a dirty checkout is destructive, so it is gated the same way.
        if (force) {
          if (!approvals) return missing('approvals');
          const dedupeKey = `worktree:${worktree.id}:force`;
          const approved = approvedFor(dedupeKey);
          if (!approved) {
            const pendingApproval = approvals.request({
              kind: 'worktree.force-remove',
              summary: `Force remove worktree: ${worktree.branch ?? worktree.id}`.slice(0, 200),
              dedupeKey,
              meta: { worktreeId: worktree.id },
            });
            return result(200, { ok: true, result: null, pendingApproval });
          }
          approvals.consume(approved.id);
        }
        const removed = await worktrees.remove({
          id: worktree.id,
          force,
          deleteBranch: body.delete_branch === true,
        });
        return result(200, { ok: true, result: removed });
      }

      if (pathname === '/worktrees/prune') {
        if (!worktrees) return missing('worktrees');
        return result(200, { ok: true, result: await worktrees.prune(body.repo) });
      }

      if (pathname === '/approvals') {
        if (!approvals) return missing('approvals');
        if (method !== 'POST') return methodNotAllowed(method);
        const approval = approvals.request({
          kind: body.kind,
          summary: body.summary,
          detail: body.detail,
          meta: body.meta,
          dedupeKey: body.dedupe_key,
          ttlMs: body.ttl_ms,
        });
        return result(200, { ok: true, approval });
      }

      if (pathname === '/approvals/decide') {
        if (!approvals) return missing('approvals');
        const id = idIn(body);
        if (!id) return fail(400, 'INVALID_BODY', 'id is required');
        const by = typeof body.by === 'string' && body.by.trim().length > 0 ? body.by.trim() : 'user';
        return result(200, { ok: true, approval: approvals.decide(id, body.decision, by) });
      }

      if (pathname === '/providers/check-connection') {
        if (method !== 'POST') return methodNotAllowed(method);
        if (body.provider !== 'antigravity') return fail(400, 'INVALID_BODY', '请选择 Antigravity。');
        if (!models?.checkAntigravity) return missing('Antigravity connection check', false);
        return result(200, { ok: true, connection: await models.checkAntigravity() });
      }

      if (pathname === '/models/discover') {
        if (!models) return missing('model discovery', false);
        const force = body.force === true;
        let discovered;
        if (typeof body.provider_id === 'string' && body.provider_id.trim().length > 0) {
          discovered = await models.discoverProvider(body.provider_id.trim(), { force });
        } else if (typeof body.agent_id === 'string' && body.agent_id.trim().length > 0) {
          discovered = await models.discoverAgent(body.agent_id.trim(), { force });
          if (getAgent(body.agent_id)?.id === 'opencode') {
            discovered = openCodePickerEntry(discovered, savedOpenCodeModelIds(store));
          }
          engine?.refresh?.();
        } else {
          discovered = pickerCatalog(await models.discoverAll({ force }));
          engine?.refresh?.();
        }
        return result(200, { ok: true, result: discovered, catalog: pickerCatalog(models.list()) });
      }

      if (pathname === '/coordination/notes') {
        if (!coordination) return missing('coordination', false);
        const requested = body.scope;
        const scope = noteScopeOf(requested);
        if (scope === null) return fail(400, 'INVALID_BODY', `scope must be a string of at most ${NOTE_SCOPE_MAX} characters`);
        const scoped = requested !== undefined && requested !== null;
        if (method === 'DELETE') {
          if (typeof body.key !== 'string' || body.key.trim().length === 0) {
            return fail(400, 'INVALID_BODY', 'key is required');
          }
          if (scoped) coordination.deleteNote(scope, body.key.trim());
          else coordination.deleteNote(body.key.trim());
          return result(200, { ok: true, ...(scoped ? { scope } : {}),
            notes: scoped ? coordination.listNotes(scope) : coordination.listNotes() });
        }
        if (method !== 'POST') return methodNotAllowed(method);
        if (scoped) coordination.setNote(scope, body.key, body.value);
        else coordination.setNote(body.key, body.value);
        return result(200, { ok: true, ...(scoped ? { scope } : {}),
          notes: scoped ? coordination.listNotes(scope) : coordination.listNotes() });
      }

      if (pathname === '/coordination/messages') {
        if (!coordination) return missing('coordination', false);
        if (method !== 'POST') return methodNotAllowed(method);
        const input = {
          from: body.from,
          to: body.to,
          text: body.text,
          replyTo: body.reply_to,
          key: body.key,
          urgent: body.urgent,
        };
        const sessionId = typeof body.session_id === 'string' && body.session_id.length ? body.session_id : null;
        const saved = sendTeamMessage ? sendTeamMessage(input, { userAction: true, agent: { session: { id: sessionId } } })
          : input.key === undefined && input.urgent !== true ? { message: coordination.send(input) }
            : coordination.sendTracked(input, { scope: sessionId ? `session:${sessionId}` : undefined });
        return result(200, { ok: true, ...saved });
      }

      if (pathname === '/coordination/messages/read') {
        if (!coordination) return missing('coordination', false);
        const answer = coordination.readMailbox({
          agent: body.agent,
          cursor: body.cursor,
          limit: body.limit,
        });
        return result(200, { ok: true, ...answer });
      }

      if (pathname === '/coordination/checkpoint') {
        if (!coordination) return missing('coordination', false);
        const id = idIn(body);
        if (!id) return fail(400, 'INVALID_BODY', 'id is required');
        const checkpoint = coordination.checkpoint(id, {
          summary: body.summary,
          next: body.next,
          blocker: body.blocker,
        });
        return result(200, { ok: true, checkpoint });
      }

      if (pathname === '/subagents') {
        if (!subagents) return missing('sub-agents');
        if (method !== 'POST') return methodNotAllowed(method);
        // An explicit mode is validated here; absent/null keeps the roster's own
        // default (full on a harness that honours it, capped by the parent).
        const approval = body.approval ?? undefined;
        if (approval !== undefined && !APPROVAL_MODES.includes(approval)) {
          return fail(400, 'INVALID_BODY', `approval must be one of ${APPROVAL_MODES.join(', ')}`);
        }
        const parentId = subagentParent(body.parent_id ?? body.parentId);
        const subagent = subagents.spawn(parentId, {
          id: body.id,
          name: body.name,
          agent: body.agent,
          model: body.model,
          effort: body.effort,
          providerId: body.provider_id ?? body.providerId,
          dependsOn: body.depends_on ?? body.dependsOn,
          approval,
        });
        return result(200, { ok: true, subagent, digest: subagents.digest(parentId) });
      }

      if (pathname === '/subagents/next') {
        if (!subagents) return missing('sub-agents');
        if (method !== 'POST') return methodNotAllowed(method);
        const parentId = subagentParent(body.parent_id ?? body.parentId);
        const ready = subagents.nextReady(parentId, { automatic: false });
        if (!ready) return result(200, { ok: true, subagent: null, worker: null, digest: subagents.digest(parentId) });
        if (typeof subagents.runTurn !== 'function') return fail(500, 'INTERNAL', 'sub-worker turns are unavailable');
        // `assign` owns the validation (a blank task is its error, not ours).
        const assigned = subagents.assign(ready.id, body.task === undefined ? ready.task : body.task);
        if (body.wait === false) {
          // The runner settles the row on its own (done/failed); the browser polls.
          void runSubagentTurn(subagents, assigned).catch(() => {});
          return result(200, { ok: true, subagent: assigned, worker: null, pending: true });
        }
        try {
          const started = await runSubagentTurn(subagents, assigned);
          return result(200, { ok: true, ...started });
        } catch (error) {
          // The runner already settled the row as failed; report why.
          const row = (attempt(() => subagents.roster(assigned.parentId), []) ?? [])
            .find((item) => item.id === assigned.id) ?? assigned;
          return result(200, { ok: true, subagent: row, worker: null, error: messageOf(error) });
        }
      }

      const subagentAction = /^\/subagents\/([^/]+)\/(assign|checkpoint|complete|cancel)$/.exec(pathname);
      if (subagentAction) {
        if (!subagents) return missing('sub-agents');
        if (method !== 'POST') return methodNotAllowed(method);
        let id = subagentAction[1];
        try { id = decodeURIComponent(id); } catch { /* keep the raw segment */ }
        const action = subagentAction[2];
        if (['assign', 'complete'].includes(action) && subagents.roster().some((row) => row.id === id && row.automatic)) {
          return fail(409, 'BUSY', 'The scheduler manages this assignment.');
        }
        if (action === 'assign') return result(200, { ok: true, subagent: subagents.assign(id, body.task) });
        if (action === 'checkpoint') {
          const subagent = subagents.checkpoint(id, {
            summary: body.summary,
            nextSteps: body.next_steps ?? body.nextSteps ?? body.next,
            blocker: body.blocker,
          });
          return result(200, { ok: true, subagent });
        }
        if (action === 'complete') {
          return result(200, { ok: true, subagent: subagents.complete(id, { ok: body.ok }) });
        }
        const subagent = subagents.cancel(id, { reason: body.reason });
        if (subagent.automatic) subagentScheduler?.cancelChild(id);
        return result(200, { ok: true, subagent });
      }

      if (pathname === '/workers/followup') {
        if (!workers) return fail(500, 'INTERNAL', 'workers are unavailable');
        if (typeof body.id !== 'string' || typeof body.prompt !== 'string') {
          return fail(400, 'INVALID_BODY', 'id and prompt are required');
        }
        const worker = await workers.followup({
          id: body.id,
          prompt: body.prompt,
          wait: body.wait === true,
          timeoutSeconds: body.timeout_seconds,
        });
        return result(200, { ok: true, worker });
      }

      if (pathname === '/workers/cancel') {
        if (!workers) return fail(500, 'INTERNAL', 'workers are unavailable');
        if (typeof body.id !== 'string') return fail(400, 'INVALID_BODY', 'id is required');
        return result(200, { ok: true, worker: workers.cancel(body.id) });
      }

      if (pathname === '/team/control') {
        if (method !== 'POST') return methodNotAllowed(method);
        if (!teamState || typeof teamState.getTeam !== 'function') {
          return fail(500, 'INTERNAL', 'team snapshots are unavailable');
        }
        const action = body.action;
        if (action !== 'pause' && action !== 'stop' && action !== 'resume') {
          return fail(400, 'INVALID_BODY', 'action must be pause, stop or resume');
        }
        const teamSessionId = typeof body.teamSessionId === 'string' ? body.teamSessionId.trim() : '';
        const requestedScope = typeof body.scope === 'string' ? body.scope.trim() : '';
        if (teamSessionId.length === 0 && requestedScope.length === 0) {
          return fail(400, 'INVALID_BODY', 'teamSessionId or scope is required');
        }
        if (teamSessionId.length > 200 || teamSessionId.includes('\0')
          || requestedScope.length > 400 || requestedScope.includes('\0')) {
          return fail(400, 'INVALID_BODY', 'the team identifier is not valid');
        }
        if (teamSessionId && teamSessionAllowed?.(teamSessionId) === false) {
          return fail(404, 'NOT_FOUND', '找不到此会话。');
        }
        let team = teamSessionId && typeof teamState.teamForSession === 'function'
          ? attempt(() => teamState.teamForSession(teamSessionId), null)
          : null;
        if (!team && requestedScope) team = attempt(() => teamState.getTeam(requestedScope), null);
        if (!team) return fail(404, 'NOT_FOUND', 'No team snapshot matches this session.');
        if (team.status === 'completed') {
          return fail(409, 'CONFLICT', 'This team is already completed.');
        }
        const scope = team.scope;
        if (action === 'pause' || action === 'stop') {
          const reason = action === 'pause' ? PAUSE_REASON : STOP_REASON;
          const fallback = {
            status: 'paused',
            generation: wholeNumber(team.generation) + 1,
            pendingTurn: null,
            error: reason,
          };
          const updated = typeof teamState[action === 'pause' ? 'pauseTeam' : 'stopTeam'] === 'function'
            ? teamState[action === 'pause' ? 'pauseTeam' : 'stopTeam'](scope, reason)
            : (typeof teamState.updateTeam === 'function' ? teamState.updateTeam(scope, fallback) : null);
          if (!updated) return fail(409, 'CONFLICT', 'This team can no longer be controlled.');
          // The snapshot is the source of truth for which rows belong to this
          // team; the worker manager is only the cancellation seam. A row that
          // already settled is left alone.
          for (const worker of teamControlWorkers(team)) {
            if (!['running', 'queued', 'parked'].includes(worker.status)) continue;
            try {
              workers?.cancel?.(worker.id);
            } catch {
              // One unresponsive worker must not stop the rest of the team.
            }
          }
          try {
            architect?.abortScope?.(scope, reason);
          } catch {
            // The snapshot is already paused; a failing architect is advisory.
          }
          return result(200, { ok: true, team: publicTeamSnapshot(updated) });
        }
        const updated = typeof teamState.resumeTeam === 'function'
          ? teamState.resumeTeam(scope)
          : (typeof teamState.updateTeam === 'function'
            ? teamState.updateTeam(scope, { status: 'running', generation: wholeNumber(team.generation) + 1, error: null })
            : null);
        if (!updated) return fail(409, 'CONFLICT', 'This team can no longer be controlled.');
        // The snapshot requeued its stopped workers. Relaunch those rows through
        // the existing turn/queue path; without this they would sit `queued`
        // until an unrelated manager event drained them.
        const requeued = teamControlWorkers(updated)
          .filter((worker) => worker.status === 'queued')
          .map((worker) => worker.id)
          .filter((id) => typeof id === 'string' && id.length > 0);
        if (requeued.length > 0 && typeof workers?.resumeQueued === 'function') {
          try {
            workers.resumeQueued(requeued);
          } catch {
            // The snapshot is already running; the pump/manager retries later.
          }
        }
        // Resume continues the saved architect turn when one can be found. The
        // route returns its acknowledgement immediately; the architect's own
        // snapshot writes report the turn as it runs. The next pump tick remains
        // the fallback when there is no saved run to launch.
        if (architect && typeof architect.start === 'function' && architect.isRunning?.(scope) !== true) {
          const run = previousArchitectRun(team);
          const goal = typeof team.objective === 'string' && team.objective.trim().length > 0
            ? team.objective
            : (typeof run?.goal === 'string' ? run.goal : '');
          if (goal.trim().length > 0) {
            void resumeArchitectRun({ store, architect, teamState, scope, run, goal }).catch(() => {});
          }
        }
        return result(200, { ok: true, team: publicTeamSnapshot(updated) });
      }

      if (pathname === '/architect/resume') {
        if (method !== 'POST') return methodNotAllowed(method);
        if (!architect) return fail(500, 'INTERNAL', 'external architect is unavailable');
        if (typeof body.id !== 'string' || !body.id) return fail(400, 'INVALID_BODY', 'architect run id is required');
        const latest = store.listArchitectRuns(1)[0];
        if (!latest || latest.id !== body.id || latest.status === 'running'
          || !(latest.paused || latest.silent || latest.status === 'failed') || resumingArchitectRuns.has(latest.id)) {
          return fail(409, 'CONFLICT', 'This architect run is no longer available to resume. Refresh the panel.');
        }
        resumingArchitectRuns.add(latest.id);
        try {
          // The same launch path the resident pump uses: previousRun + force +
          // the saved goal, so native-session/review recovery cannot diverge.
          const answer = await resumeArchitectRun({
            store,
            architect,
            teamState,
            scope: latest.teamScope ?? null,
            run: latest,
          });
          return result(200, { ok: true, architect: answer });
        } finally {
          resumingArchitectRuns.delete(latest.id);
        }
      }

      if (pathname === '/architect/start') {
        if (method !== 'POST') return methodNotAllowed(method);
        if (!architect) return fail(500, 'INTERNAL', 'external architect is unavailable');
        let input = body;
        let onDispatch;
        let claimed = false;
        const draftId = body.draftId;
        if (draftId !== undefined) {
          if (typeof draftId !== 'string' || !draftId) return fail(400, 'INVALID_BODY', 'An architect draft ID is required.');
          if (startingArchitectDrafts.has(draftId)) return fail(409, 'CONFLICT', 'This architect draft is already starting.');
          const draft = architectDrafts?.read(draftId);
          if (draft?.status !== 'pending') return fail(409, 'CONFLICT', 'This architect draft is no longer available to send.');
          input = draft.input;
          const checkDestination = () => {
            const current = architectDraftDestination(store.get(), input.profileId, connections);
            if (!input.destination || input.destination !== current) {
              throw Object.assign(new Error('架构师的团队、模型或连接已变更。请核对设置后重新附图。'), { code: 'AGENT_HUB_CONFLICT' });
            }
          };
          checkDestination();
          onDispatch = () => { checkDestination(); architectDrafts.claim(draft.id); claimed = true; };
        }
        if (typeof input.goal !== 'string' || input.goal.trim().length === 0) {
          return fail(400, 'INVALID_BODY', 'goal is required');
        }
        if (input.images !== undefined && (!Array.isArray(input.images) || input.images.length > 4)) {
          return fail(400, 'INVALID_BODY', 'Attach up to four images.');
        }
        if (draftId) startingArchitectDrafts.add(draftId);
        try {
          const answer = await architect.start({
            goal: input.goal, ...(input.images === undefined ? {} : { images: input.images }),
            agent: input.agent, profileId: input.profile_id ?? input.profileId,
            model: input.model, effort: input.effort, providerId: input.providerId ?? input.provider_id,
            force: input.force === true, cwd: input.cwd, timeout_seconds: input.timeout_seconds, onDispatch,
          });
          store.recordArchitectRun({ ...answer, goal: input.goal });
          if (claimed) architectDrafts.finish(draftId);
          return result(200, { ok: true, architect: answer });
        } catch (error) {
          if (claimed) architectDrafts.markUncertain(draftId);
          throw error;
        } finally {
          if (draftId) startingArchitectDrafts.delete(draftId);
        }
      }

      // `model_routing_route` (`model_routing.rs:855-869`): the Settings preview, on the same
      // context a team dispatch gets. Its own refusals come back as they are; routing off is
      // the reference's own error and says `off`.
      if (pathname === '/route' && method === 'POST') {
        if (body.failed !== undefined && !Array.isArray(body.failed)) {
          return fail(400, 'INVALID_BODY', 'failed must be an array of { provider, model }');
        }
        const scope = resolveTeamScope(store.get());
        assertRouteTeamRosterEnabled(scope);
        const detection = await routeDetectionSnapshot(detector, harnessSettings?.executableOverride);
        const route = routeTask({
          state: scope.state,
          text: typeof body.text === 'string' ? body.text : '',
          files: Array.isArray(body.files) ? body.files.length : Number(body.files) || 0,
          failed: body.failed,
          detection,
          secrets,
          mode: body.mode,
        });
        if (!route.ok && !route.off) return fail(400, 'INVALID_BODY', route.error, routeDiagnosticFields(route));
        return result(route.ok ? 200 : 400, route);
      }

      return fail(404, 'NOT_FOUND', `unknown route ${pathname}`);
    } catch (error) {
      if (error?.code === 'AGENT_HUB_NOT_FOUND') return fail(404, 'NOT_FOUND', messageOf(error));
      if (error?.code === 'AGENT_HUB_CONFLICT') return fail(409, 'CONFLICT', messageOf(error));
      const code = typeof error?.code === 'string' && error.code.startsWith('AGENT_HUB')
        ? 'INVALID_BODY'
        : 'INTERNAL';
      return fail(code === 'INVALID_BODY' ? 400 : 500, code, messageOf(error), routeDiagnosticFields(error));
    }
  };
}

/** Read at most JSON_LIMIT bytes and parse one JSON object. */
export function readJsonBody(req, limit = JSON_LIMIT) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    const chunks = [];
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      size += buffer.length;
      if (size > limit) {
        const error = new Error('request body is too large');
        error.status = 413;
        error.code = 'BODY_TOO_LARGE';
        done(reject, error);
        try { req.resume?.(); } catch { /* ignore */ }
        return;
      }
      chunks.push(buffer);
    });
    req.on('end', () => {
      if (settled) return;
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (text.length === 0) {
        done(resolve, {});
        return;
      }
      try {
        const value = JSON.parse(text);
        if (!isPlainObject(value)) {
          const error = new Error('JSON body must be an object');
          error.status = 400;
          error.code = 'INVALID_BODY';
          done(reject, error);
          return;
        }
        done(resolve, value);
      } catch {
        const error = new Error('invalid JSON body');
        error.status = 400;
        error.code = 'INVALID_BODY';
        done(reject, error);
      }
    });
    req.on('error', (error) => done(reject, error));
  });
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body ?? { ok: false });
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

/**
 * Node adapter for createRouteHandler. Only paths under ROUTE_PREFIX are
 * claimed; a cross-site write gets 403 before any handler runs.
 */
export async function serveHttp(req, res, handler) {
  let url;
  try {
    url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
  } catch {
    sendJson(res, 400, { ok: false, error: { code: 'BAD_URL', message: 'invalid request URL' } });
    return;
  }
  if (!url.pathname.startsWith(ROUTE_PREFIX)) {
    sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'not an agent-hub route' } });
    return;
  }

  const method = String(req.method ?? 'GET').toUpperCase();
  const subpath = url.pathname.slice(ROUTE_PREFIX.length) || '/';
  const localSurface = routePath(subpath);
  const nativeTerminalRequest = localSurface === SESSION_TERMINAL_STATE || SESSION_TERMINAL_ROUTES.has(localSurface);
  const label = nativeTerminalRequest ? 'CLI 原生终端' : LOCAL_SURFACES.get(localSurface);
  if (label) {
    const { origin, host } = req.headers;
    const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress);
    const localHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host ?? '');
    const forwarded = req.headers.forwarded !== undefined || req.headers['x-forwarded-for'] !== undefined
      || req.headers['x-forwarded-host'] !== undefined;
    const remoteServiceRequest = (nativeTerminalRequest || ['/local-services', '/resource-usage', '/skill-inventory/commands', '/skill-inventory/compare', '/skill-inventory/deployment', '/skills/rules', '/codex-jobs', '/codex/preferences'].includes(localSurface))
      && (forwarded || (origin !== undefined && origin !== `http://${host}` && origin !== `https://${host}`));
    if (!loopback || !localHost || origin === 'null' || origin?.startsWith('file:') || isCrossSite({ origin, host })
      || ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site']) || remoteServiceRequest) {
      sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: `${label}只在本机开放。` } });
      return;
    }
    if (['POST', 'PUT', 'DELETE'].includes(method) && !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
      sendJson(res, 415, { ok: false, error: { code: 'INVALID_BODY', message: `${label}需要 JSON 请求。` } });
      return;
    }
  }
  if (TERMINAL_ROUTES.has(routePath(subpath))) {
    const { origin, host } = req.headers;
    if (origin === 'null' || origin?.startsWith('file:') || isCrossSite({ origin, host })
      || ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])) {
      sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'cross-origin terminal request rejected' } });
      return;
    }
    if (method !== 'GET' && method !== 'HEAD' && !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
      sendJson(res, 415, { ok: false, error: { code: 'INVALID_BODY', message: 'terminal writes require JSON' } });
      return;
    }
  }
  if (method !== 'GET' && method !== 'HEAD' && isCrossSite({ origin: req.headers.origin, host: req.headers.host })) {
    sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'cross-origin request rejected' } });
    return;
  }

  let body = {};
  if (method !== 'GET' && method !== 'HEAD') {
    try {
      const uploading = method === 'POST' && url.pathname === ROUTE_PREFIX + '/moodboards' && url.searchParams.get('action') === 'add';
      const architectUpload = method === 'POST' && ['/architect/start', '/architect/drafts'].some(route => url.pathname === ROUTE_PREFIX + route);
      const pullCreate = method === 'POST' && url.pathname === ROUTE_PREFIX + '/tasks/github/pull/create';
      // The PR adapter caps the decoded Markdown at 64 KiB. JSON escapes may
      // expand individual bytes sixfold before they reach that validation.
      const uploadLimit = uploading ? 128 * 1024 * 1024 : architectUpload ? 16 * 1024 * 1024 : pullCreate ? 6 * JSON_LIMIT : 0;
      const bodyLimit = method === 'POST' && localSurface === '/skills/rules' ? SKILL_RULE_JSON_LIMIT : uploadLimit + JSON_LIMIT;
      body = await readJsonBody(req, bodyLimit);
    } catch (error) {
      sendJson(res, error?.status === 413 ? 413 : 400, {
        ok: false,
        error: { code: error?.code ?? 'INVALID_BODY', message: messageOf(error) },
      });
      return;
    }
  }

  let answer;
  const scanLifetime = ['/project-content-search', '/skill-inventory', '/skill-inventory/commands', '/skill-inventory/compare', '/skill-inventory/deployment', '/local-services', '/codex/preferences'].includes(localSurface)
    || (localSurface === '/btw' && (method === 'POST' || method === 'PATCH' || url.searchParams.has('replySeq')))
    ? new AbortController()
    : null;
  const abortScan = () => scanLifetime?.abort();
  if (scanLifetime) {
    res.once?.('close', abortScan);
    if (res.destroyed) abortScan();
  }
  try {
    answer = await handler({
      method,
      pathname: subpath,
      query: url.searchParams,
      body,
      headers: req.headers,
      signal: scanLifetime?.signal,
    });
  } catch (error) {
    answer = fail(500, 'INTERNAL', messageOf(error));
  } finally {
    if (scanLifetime) res.removeListener?.('close', abortScan);
  }
  if (scanLifetime?.signal.aborted) return;
  sendJson(res, answer?.status ?? 500, answer?.body ?? { ok: false });
}
