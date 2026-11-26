/**
 * Persistent team task board.
 *
 * A task is a unit of work for a CLI worker, tracked through PandaCode's stages
 * (`pending` → `in_progress` → `review` → `completed`). The board lives in the
 * injected store's `tasks` section, so nothing is written to the workspace and
 * no timer, process or network call is created here: the worker layer owns the
 * actual turns and this module only records their outcome.
 *
 * Stops and failures stay `in_progress` with an `error`, so a task can be
 * restarted instead of being archived.
 */
import { randomUUID } from 'node:crypto';
import { getAgent } from './catalog.js';
import { permissionSupported } from './approvals.js';
import { DEFAULT_PROVIDERS, resolveProviderId } from './providers.js';
import { DEFAULT_AGENT, DEFAULT_MODEL, MAX_PROMPT_CHARS } from './constants.js';

export const TASK_STAGES = ['pending', 'in_progress', 'review', 'completed'];
export const TASK_APPROVALS = ['ask', 'auto', 'review', 'plan', 'full'];
/** Reasoning-effort levels a task may request; `null` means the CLI default. */
export const TASK_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

const RUN_STATUSES = ['running', 'done', 'failed', 'cancelled'];

const MAX_TASKS = 200;
const MAX_RUNS = 20;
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

/** `null`/omitted means "let the CLI decide"; anything else must be a known level. */
function effortOf(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw fail('effort must be a string or null');
  const effort = value.trim().toLowerCase();
  if (effort.length === 0) return null;
  if (!TASK_EFFORTS.includes(effort)) throw fail(`effort must be one of ${TASK_EFFORTS.join(', ')} or null`);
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
    effort: effortOf(input.effort),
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

/**
 * Normalize a task record so persisted data always has the documented shape.
 * This is the persistence-side normalizer: it clamps instead of rejecting so a
 * stale record can still be read. `create`/`update` validate strictly.
 */
export function normalizeTask(input, now = Date.now()) {
  if (!isObject(input)) throw fail('task must be an object');
  const fields = resolveFields(input, { agent: DEFAULT_AGENT, model: DEFAULT_MODEL });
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
 * The optional `worktrees` manager (additive) only affects `start()`: a task
 * with a `worktreeId` runs in that checkout and refuses a missing/removed one.
 */
export function createTasks({ store, workers, worktrees, now = () => Date.now() } = {}) {
  if (!store || typeof store !== 'object') throw new Error('createTasks requires a store');
  const inflight = new Set();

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

  function create(input) {
    if (!isObject(input)) throw fail('task must be an object');
    rejectUnknownFields(input, 'create');
    const fields = resolveFields(input, defaultsOf());
    const at = clock();
    const task = {
      id: newTaskId(),
      ...fields,
      stage: 'pending',
      workerId: null,
      sessionId: null,
      error: null,
      createdAt: at,
      updatedAt: at,
      startedAt: null,
      completedAt: null,
      runs: [],
    };
    const list = readAll();
    list.push(task);
    while (list.length > MAX_TASKS) list.shift();
    writeAll(list);
    return clone(task);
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
      if (inflight.has(task.id) || task.runs?.at?.(-1)?.status === 'running' || ['running', 'parked'].includes(worker?.status)) {
        throw fail('Stop the agent before editing its task details.');
      }
    }
    const merged = { ...task, ...patch };
    // A new agent without an explicit model re-resolves the model default.
    if (patch.agent !== undefined && patch.model === undefined) delete merged.model;
    // A new agent without an explicit provider re-resolves the provider default.
    if (patch.agent !== undefined && patch.providerId === undefined) delete merged.providerId;
    const fields = resolveFields(merged, defaultsOf());
    const next = { ...task, ...fields, updatedAt: clock() };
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

  function remove(id) {
    const task = readAll().find((item) => item.id === id);
    if (!task) return false;
    if (inflight.has(task.id)) throw fail('task has a running worker');
    const worker = readWorker(task.workerId);
    if (worker && ['running', 'parked'].includes(worker.status)) throw fail('task has a running worker');
    const list = readAll();
    const index = indexOf(list, id);
    if (index < 0) return false;
    list.splice(index, 1);
    writeAll(list);
    return true;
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
    return clone(next);
  }

  const start = (id, options) => run(id, options, null);
  const followup = (id, prompt, options) => run(id, options, textOf(prompt, 'prompt', MAX_PROMPT_CHARS, true));

  async function run(id, options = {}, reply) {
    const { wait = true, timeoutSeconds, signal, exec } = isObject(options) ? options : {};
    if (!workers || typeof workers.start !== 'function') throw fail('workers are not available');
    const list = readAll();
    const index = indexOf(list, id);
    if (index < 0) throw fail('unknown task');
    const task = list[index];
    if (inflight.has(task.id)) throw fail('task is already running');
    const linked = readWorker(task.workerId);
    if (linked && ['running', 'parked'].includes(linked.status)) throw fail('task is already running');
    const isReply = reply !== null;
    const resumable = Boolean(task.workerId && typeof linked?.sessionId === 'string' && linked.sessionId
      && (isReply || linked.status === 'idle'));
    if (isReply) {
      if (task.stage === 'completed') throw fail('Reopen the task before sending a reply.');
      if (task.runs?.at?.(-1)?.status === 'running') throw fail('task is already running');
      if (!resumable && task.stage !== 'pending') throw fail('This task has no resumable worker session.');
    } else if (typeof task.description !== 'string' || !task.description.trim()) throw fail('task description is required to start');
    const agentEntry = getAgent(task.agent);
    const adapter = agentEntry?.adapter ?? task.agent;
    if (task.approval !== 'ask' && !permissionSupported(adapter)) {
      throw fail(`${agentEntry?.name ?? task.agent} does not support approval mode "${task.approval}"; use ask or a Claude Code/Codex worker`);
    }
    const cwd = cwdFor(task);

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
      stage: 'in_progress',
      error: null,
      startedAt: at,
      completedAt: null,
      updatedAt: at,
      runs: [...runList(task), run].slice(-MAX_RUNS),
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
          wait,
          timeoutSeconds,
          signal,
          exec,
        });
      }
    } catch (error) {
      inflight.delete(task.id);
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

    return applyOutcome(task.id, {
      settled: wait !== false,
      status: typeof result?.status === 'string' ? result.status : '',
      workerId: typeof result?.id === 'string' && result.id.length > 0 ? result.id : null,
      sessionId: typeof result?.sessionId === 'string' && result.sessionId.length > 0 ? result.sessionId : null,
      output: typeof result?.lastOutput === 'string' ? result.lastOutput : '',
      error: result?.error ?? null,
      at: clock(),
    });
  }

  /** Poll a linked worker and apply its outcome once; safe to call repeatedly. */
  function sync(id) {
    const list = readAll();
    const index = indexOf(list, id);
    if (index < 0) return null;
    const task = list[index];
    const unchanged = clone(task);
    if (task.stage !== 'in_progress' || !task.workerId || inflight.has(task.id)) return unchanged;
    const worker = readWorker(task.workerId);
    if (!worker) return unchanged;
    if (!['idle', 'failed', 'cancelled'].includes(worker.status)) return unchanged;
    if (lastRunningIndex(runList(task)) < 0) return unchanged;
    return applyOutcome(task.id, {
      settled: true,
      status: worker.status,
      workerId: worker.id,
      sessionId: worker.sessionId ?? null,
      output: worker.lastOutput ?? '',
      error: worker.error ?? null,
      at: clock(),
    }) ?? unchanged;
  }

  function settle(id) {
    const list = readAll();
    const index = indexOf(list, id);
    if (index < 0) throw fail('unknown task');
    const at = clock();
    const next = { ...list[index], stage: 'completed', completedAt: at, updatedAt: at };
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

  function stop(id) {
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
    inflight.delete(task.id);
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
    const next = { ...task, stage: 'in_progress', error: 'stopped', updatedAt: at, runs };
    list[index] = next;
    writeAll(list);
    return clone(next);
  }

  return { create, update, list, get, remove, start, followup, sync, settle, reopen, stop };
}
