/**
 * Model-facing tools.
 *
 * These are intentionally thin: resolve an agent, hand a self-contained prompt
 * to the runner, record the run for the status card, and return one JSON
 * string. The native Agent Teams tools remain the right surface for DSH-native
 * teammates; these tools are for external CLI harnesses.
 */
import path from 'node:path';
import { registerMoodboardTools } from './moodboard-tools.js';
import { registerDesignReviewTools } from './design-review-tools.js';
import { registerVisualProgressTool } from './visual-progress-tool.js';
import { activeStep } from './engine.js';
import { reportFiles, trackingTool } from './turn-file-tools.js';
import { createHash, randomUUID } from 'node:crypto';
import { normalizeConfiguredEffort, normalizeEffort } from './adapters.js';
import { filesOf, scopesOverlap } from './file-scopes.js';
import { scopeRegistryFor } from './scope-registry.js';
import { CATALOG, getAgent, normalizeAgentId, publicAgent } from './catalog.js';
import { approvalModeSupported } from './approvals.js';
import { providerEnv, providerRows, resolveProviderId } from './providers.js';
import { assertRouteTeamRosterEnabled, repoLanguages, routeDetectionCached, routeDetectionSnapshot, routeTask, routingByDefault, routingPool } from './router.js';
import { attachRouteDiagnostic, namedTeamSelectionDiagnostic, routeDiagnosticFields, routeError } from './route-diagnostics.js';
import { sameModelAlternatives } from './model-health.js';
import { resolveCard } from './keyword-router.js';
import { PI_RPC_HARNESSES } from './harness-drivers.js';
import { activeProfileOf, assertTeamRosterEnabled, namedTeamOf, ownModelOf, resolveTeamScope, staffNamedTeam, teamEnabledOf, teamOf } from './store.js';
import { TASK_APPROVALS, TASK_EFFORTS, TASK_STAGES } from './tasks.js';
import { coordinationOwner } from './coordination.js';
import { TEAM_STATUS } from './orchestrator/model.js';
import { alreadyCompletedError, createTeamState, selectTeamWorkers, teamScopeOwner, workerScopeOf } from './team-state.js';
import {
  DEFAULT_TIMEOUT_MS,
  MAX_PARALLEL,
  MAX_PROMPT_CHARS,
  MAX_TIMEOUT_MS,
} from './constants.js';

const textOutput = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
};

function messageOf(error) {
  if (!error) return 'unknown error';
  if (typeof error === 'string') return error;
  return typeof error.message === 'string' && error.message.length > 0
    ? error.message
    : String(error);
}

function clamp(value, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return min;
  return Math.min(Math.max(Math.trunc(number), min), max);
}

function promptOf(value) {
  if (typeof value !== 'string') throw new Error('prompt must be a string');
  const prompt = value.trim();
  if (prompt.length === 0) throw new Error('prompt must not be empty');
  if (prompt.length > MAX_PROMPT_CHARS) throw new Error(`prompt must be at most ${MAX_PROMPT_CHARS} characters`);
  return prompt;
}

function timeoutOf(seconds) {
  if (seconds === undefined || seconds === null) return DEFAULT_TIMEOUT_MS;
  const value = Number(seconds);
  if (!Number.isFinite(value) || value < 1) throw new Error('timeout_seconds must be at least 1');
  return Math.min(Math.trunc(value * 1000), MAX_TIMEOUT_MS);
}

function cwdOf(value, exec) {
  if (value !== undefined && value !== null && typeof value !== 'string') throw new Error('cwd must be a string');
  const inherited = exec?.agent?.session?.header?.cwd;
  const chosen = typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : (typeof inherited === 'string' && inherited.length > 0 ? inherited : process.cwd());
  return path.isAbsolute(chosen) ? chosen : path.resolve(process.cwd(), chosen);
}

function resolveAgent(state, requested, explicit) {
  const explicitAgent = requested !== undefined && requested !== null;
  const rawId = explicitAgent ? requested : state.defaults.agent;
  const id = explicitAgent ? normalizeAgentId(rawId) : normalizeAgentId(state.defaults.agent);
  const entry = id ? getAgent(id) : undefined;
  if (!entry) throw new Error(`unknown agent ${JSON.stringify(rawId)}`);
  if (!entry.adapter) throw new Error(`${entry.name} is detected only and has no verified headless adapter.`);
  const sameAsDefault = entry.id === state.defaults.agent;
  const fallbackModel = sameAsDefault
    ? (state.defaults.model || 'default')
    : (entry.models?.[0] ?? 'default');
  return {
    entry,
    model: explicit
      ? (typeof explicit === 'string' && explicit.trim().length > 0 ? explicit.trim() : 'default')
      : fallbackModel,
  };
}

function publicProfile(state) {
  return state.profiles.find((profile) => profile.id === state.activeProfileId) ?? state.profiles[0];
}

function preview(text) {
  return typeof text === 'string' ? text.replace(/\s+/g, ' ').trim().slice(0, 240) : '';
}

/** Task fields a tool may write; everything else on a task is internal. */
const TASK_TOOL_FIELDS = ['title', 'description', 'agent', 'model', 'providerId', 'approval', 'cwd', 'files', 'worktreeId', 'effort'];

/** Reasoning-effort parameter shared by the run/worker/task tools. */
const EFFORT_PROPERTY = {
  type: 'string',
  description: 'Reasoning effort ID advertised by the selected CLI. Omit to use the configured or CLI default.',
};

const RUN_APPROVAL_PROPERTY = {
  type: 'string',
  enum: [...TASK_APPROVALS],
  description: 'CLI permission mode. Writable assignments default to full; readOnly and read-only parent sessions use plan.',
};

const RUN_READ_ONLY_PROPERTY = {
  type: 'boolean',
  description: 'Run in read-only plan mode. In a batch, read-only assignments may overlap other file scopes.',
};

function requestedRunApproval(task, parentReadOnly) {
  if (task.readOnly !== undefined && typeof task.readOnly !== 'boolean') {
    throw new Error('readOnly must be a boolean');
  }
  if (task.approval !== undefined && !TASK_APPROVALS.includes(task.approval)) {
    throw new Error(`approval must be one of ${TASK_APPROVALS.join(', ')}`);
  }
  return parentReadOnly || task.readOnly ? 'plan' : task.approval;
}

/** Copy only the named fields that the caller actually sent. */
function pickFields(source, keys) {
  const picked = {};
  for (const key of keys) {
    if (source[key] !== undefined) picked[key] = source[key];
  }
  return picked;
}

/** Task fields for create/update, mapping the snake_case `provider_id` alias. */
function taskFields(args) {
  const picked = pickFields(args, TASK_TOOL_FIELDS);
  const providerId = providerIdOf(args);
  if (providerId !== undefined) picked.providerId = providerId;
  return picked;
}

/** Resolve `args.action` against an allowlist; `list` is the default action. */
function actionOf(args, allowed) {
  const raw = typeof args?.action === 'string' ? args.action.trim().toLowerCase() : '';
  const action = raw.length > 0 ? raw : (allowed.includes('list') ? 'list' : allowed[0]);
  if (!allowed.includes(action)) throw new Error(`action must be one of ${allowed.join(', ')}`);
  return action;
}

function requiredId(args) {
  const id = typeof args?.id === 'string' ? args.id.trim() : '';
  if (id.length === 0) throw new Error('id is required');
  return id;
}

function isLimitSignal(result) {
  const text = [result?.error, result?.stderr, result?.output].filter((value) => typeof value === 'string').join('\n');
  return /usage limit|rate limit|quota|too many requests|429|limit reached|credit|额度|限额|额度不足/i.test(text);
}

function accountProvider(entry) {
  if (!entry) return null;
  return entry.id === 'codex' || entry.id === 'claude' ? entry.id : null;
}

function accountFor(accounts, entry) {
  if (!accounts || !entry) return null;
  const provider = accountProvider(entry);
  return provider ? accounts.pick(provider) : null;
}

/** Normalize a caller-supplied effort; `null`/omitted means "not set". */
function effortOf(harness, value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new Error('effort must be a string or null');
  if (value.trim().length === 0) return null;
  const effort = normalizeConfiguredEffort(harness, value);
  if (effort === null) throw new Error(`effort must be one of ${TASK_EFFORTS.join(', ')} or a valid native effort for the selected CLI`);
  return effort;
}

/** Tool args use `provider_id`; in-process callers may pass `providerId`. */
function providerIdOf(source) {
  if (source?.provider_id !== undefined && source.provider_id !== null) {
    if (typeof source.provider_id !== 'string') throw new Error('provider_id must be a string');
    return source.provider_id.trim().toLowerCase() || undefined;
  }
  if (source?.providerId !== undefined && source.providerId !== null) {
    if (typeof source.providerId !== 'string') throw new Error('providerId must be a string');
    return source.providerId.trim().toLowerCase() || undefined;
  }
  return undefined;
}

/** The lead's own effort: the setup's architect names it, else the task default (`routing::staff`, the lead's `reasoning_effort`). */
function leadEffortOf(state, profile = activeProfileOf(state)) {
  const lead = profile?.architect;
  return typeof lead?.agent === 'string' && lead.agent.trim().length > 0
    ? normalizeConfiguredEffort(lead.agent, lead.effort) : null;
}

/** `routing.rs:242-248`: the rung a fresh assignment opens on. Cheap opens on the first rung that clears the minimum lower bound, Balanced on the first; Best and an escalation take the policy's pick. */
function openerOf(route) {
  if (route.failed.length > 0 || route.mode === 'quality') return null;
  if (route.mode === 'cheapest') return route.ladder.find((rung) => rung.pSuccessLower >= route.minP) ?? null;
  return route.ladder[0] ?? null;
}

const money = (usd) => (usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`);

function requireRunCapability(entry, approval, runner) {
  if (approval === undefined || approval === 'ask') return;
  if (PI_RPC_HARNESSES.includes(entry.id)) {
    if (runner?.supportsSubagentApproval?.(entry, approval) === true) return;
    throw new Error(`${entry.name} does not support approval mode "${approval}" on an untrusted RPC runner`);
  }
  if (approval === 'full' && approvalModeSupported(entry.adapter, approval)) return;
  if (approval === 'full') {
    throw new Error(`${entry.name} does not support approval mode "${approval}"; use ask or a Claude Code/Codex worker`);
  }
}

/** Resolve a real executable before recording or starting a run; never fall back to the catalog command. */
async function launchTarget(entry, detector, executableOverride, routeDetection = null) {
  const executableAgent = entry.aliasOf ?? entry.id;
  let command = executableOverride?.(executableAgent);
  let detection = routeDetection?.[executableAgent] ?? routeDetection?.[entry.id] ?? null;
  if (!detection) {
    try { detection = detector?.get?.(executableAgent) ?? null; } catch { detection = null; }
  }
  if (typeof command !== 'string' || command.trim().length === 0) {
    command = null;
    if (!detection || detection.installed !== true) {
      let snapshot;
      try { snapshot = await detector?.snapshot?.(); } catch (error) {
        throw new Error(`Could not verify ${entry.name} installation: ${messageOf(error)}`);
      }
      try { detection = detector?.get?.(executableAgent) ?? snapshot?.[executableAgent] ?? detection; } catch {
        detection = snapshot?.[executableAgent] ?? detection;
      }
    }
    if (detection?.installed === false) throw new Error(`${entry.name} is not installed.`);
    if (detection?.installed !== true) throw new Error(`${entry.name} installation is unavailable; refresh the agent list and retry.`);
    if (typeof detection.path !== 'string' || detection.path.trim().length === 0) {
      throw new Error(`${entry.name} installation path is unavailable; refresh the agent list and retry.`);
    }
    command = detection.path;
  }
  return { entry: { ...entry, command }, executableAgent, detection };
}

/** `architect.rs::PAGE_BYTES`: a tool page fits in this many bytes. */
const PAGE_BYTES = 24 * 1024;

/**
 * `routing.rs::route_summary` (`:361-407`): per task the pick and why, up to 3
 * alternatives, the first 4 rungs of the ladder, the difficulty and the unrated
 * count. Past a page every task drops its alternatives and ladder (`trimmed`),
 * and tasks that still do not fit are left out, last first (`omittedTasks`).
 */
function routeSummary(profile, routes) {
  const model = (routed) => {
    const entry = {
      provider: routed.agent,
      model: routed.model,
      name: routed.name,
      pSuccess: Math.round(routed.pSuccess * 100) / 100,
      estCostUsd: Math.round(routed.estCostUsd * 10000) / 10000,
    };
    const roster = (Array.isArray(profile?.workers) ? profile.workers : [])
      .find((worker) => worker.provider === routed.agent && worker.model === routed.model);
    if (roster) entry.profileId = roster.id;
    if (routed.tier) entry.tier = routed.tier;
    if (routed.tierP !== null && routed.tierP !== undefined) entry.tierP = Math.round(routed.tierP * 100) / 100;
    return entry;
  };
  let tasks = routes.map((route) => {
    const picked = route.pick ? route.pick.cardId : null;
    return {
      pick: route.pick ? model(route.pick) : null,
      decidedBy: route.decidedBy,
      alternatives: route.ranking.filter((routed) => routed.cardId !== picked).slice(0, 3).map(model),
      ladder: route.ladder.slice(0, 4).map(model),
      difficulty: route.difficulty,
      category: route.category,
      unrated: route.unrated.length,
    };
  });
  const profiler = routes[0].profiler;
  // A string's bytes in serialized JSON, where quotes and newlines take two.
  const size = (task) => Buffer.byteLength(JSON.stringify(task), 'utf8') + 1;
  // Room for the fields around the tasks.
  const budget = PAGE_BYTES - 256;
  if (tasks.reduce((sum, task) => sum + size(task), 0) <= budget) return { tasks, profiler };
  tasks = tasks.map((task) => ({ pick: task.pick, decidedBy: task.decidedBy, difficulty: task.difficulty, category: task.category, unrated: task.unrated }));
  let bytes = 0;
  // At least one, so a call always makes progress.
  let kept = 0;
  while (kept < tasks.length) {
    bytes += size(tasks[kept]);
    if (bytes > budget) break;
    kept += 1;
  }
  kept = Math.max(1, kept);
  const out = { tasks: tasks.slice(0, kept), profiler, trimmed: true };
  if (tasks.length - kept > 0) out.omittedTasks = tasks.length - kept;
  return out;
}

/** `routing.rs:256-269`: the model a routed assignment runs on, and the one line that says which and why. */
export function routedChoice(route) {
  const policy = route.pick;
  const opener = openerOf(route);
  const pick = opener ?? policy;
  const label = pick.name.includes('·') ? pick.name : `${pick.name} · ${pick.agent}`;
  // The keyword heuristic stands in while the profiler cannot run; say so.
  const rough = route.profiler === 'heuristic' ? ', heuristic' : '';
  // The rung the opener sits on (Cheap may skip rungs below the minimum).
  const rung = opener ? route.ladder.findIndex((model) => model.cardId === opener.cardId) + 1 : 1;
  const step = opener
    ? (opener.cardId !== policy.cardId
      ? `ladder ${rung}/${route.ladder.length}, opener; policy pick ${policy.name}; `
      : `ladder ${rung}/${route.ladder.length}, opener; `)
    : '';
  const tier = pick.tier ? `tier ${pick.tier}, ` : '';
  let note = `routed: ${label} (${step}${tier}P ${pick.pSuccess.toFixed(2)}, ~${money(pick.estCostUsd)}, difficulty ${route.difficulty} ${route.category}${rough})`;
  if (route.decidedBy.startsWith('escalation')) {
    note += `, ${route.decidedBy} past ${route.failed.map((model) => `${model.name} · ${model.provider}`).join(', ')}`;
  }
  return {
    agent: pick.agent,
    model: pick.model,
    providerId: pick.providerId,
    ...(Object.hasOwn(pick, 'rosterProviderId') ? { rosterProviderId: pick.rosterProviderId } : {}),
    note,
  };
}

/**
 * `staff` is false for the lead's own run (`agent_hub_plan`): the roster rules
 * are for workers, never for the architect. `failed` names the models that
 * already failed this assignment, oldest first (`routing.rs::failed_chain`); an
 * `auto` run steps past them.
 */
async function executeTask(task, deps, { staff = true, failed = [], approval } = {}) {
  const { store, detector, runner, executableOverride, secrets, accounts, pooled, now, exec } = deps;
  // A DSH turn's trusted profile binding wins over whichever profile is
  // globally active when the tool happens to execute. `null` is an explicit
  // standalone turn; only an omitted binding keeps the legacy active-profile
  // behavior.
  const scope = resolveTeamScope(store.get(), exec?.teamProfileId);
  const state = scope.state;
  const prompt = promptOf(task.prompt);
  let requestedAgent = task.agent;
  let requestedModel = task.model;
  let providerId = providerIdOf(task);
  let detection = routeDetectionCached(detector, executableOverride);
  let routeInstallation = null;
  const named = staff ? namedTeamOf(state) : null;
  if (staff) assertRouteTeamRosterEnabled(scope, detection);
  // `routing.rs::routes`: an unchosen worker assignment uses the router when
  // enabled and a rated, healthy model is available. Explicit choices still win.
  const autoAsked = task.model === 'auto' || task.route === true
    || (staff && task.agent == null && task.model == null && providerId == null
      && (named || routingByDefault({ state, detection, secrets })));
  const cwd = cwdOf(task.cwd, exec);
  let route = null;
  if (autoAsked) {
    if (named && (requestedAgent != null || providerId != null)) {
      throw new Error('For automatic team routing, omit agent and provider_id. To select a team member, name its agent and model.');
    }
    detection = await routeDetectionSnapshot(detector, executableOverride);
    routeInstallation = detection;
    // The checkout's languages, as a team dispatch reads them (`team_context`).
    const languages = typeof deps.repoLanguages === 'function'
      ? await deps.repoLanguages(cwd)
      : await repoLanguages(cwd).catch(() => []);
    route = routeTask({
      state,
      text: prompt,
      files: Array.isArray(task.files) ? task.files.length : task.files,
      failed,
      languages,
      detection,
      secrets,
      mode: task.route_mode,
    });
    // `routing.rs::staff`: routing that is off is a reason to fall back, never an error.
    if (route.off && !named) route = null;
    else if (!route.ok) throw route.diagnostic ? routeError(route.error, route.diagnostic) : new Error(route.error);
  }
  const routed = route !== null && route.pick !== null;
  const hasRequestedRosterProvider = Object.hasOwn(task, 'rosterProviderId');
  const own = ownModelOf(state, named ?? activeProfileOf(state));
  // What routing decided: the model and effort of a routed run, or the fallback of an unrouted one.
  let choice = null;
  let note = null;
  if (routed) {
    choice = routedChoice(route);
    providerId = providerId ?? choice.providerId;
    note = choice.note;
  } else if (autoAsked) {
    // `routing.rs:279-304`: "no rated model fits" or "routing is off" staffs the lead's own model, in a named team its own entry or the first usable one.
    const reason = route === null ? 'routing is off' : 'no rated model fits';
    choice = { ...own, effort: leadEffortOf(state) };
    note = `not routed (${reason}), using ${own.model} · ${own.agent}`;
  }

  /**
   * A named agent team orchestrates only its listed models (`architect.rs:1590-1591`
   * `staff` -> `staff_from_roster`, 1628-1642). A routed pick is one of its entries:
   * the entry's effort and provider row apply unless the assignment names an effort.
   */
  let pick = null;
  if (named) {
    const assignment = routed
      ? {
        agent: choice.agent,
        model: choice.model,
        ...(Object.hasOwn(choice, 'rosterProviderId')
          ? { providerId: choice.rosterProviderId, exactProvider: true }
          : {}),
        effort: task.effort,
        own,
        outside: 'Panda Router picked a model outside this team.',
      }
      : {
        agent: requestedAgent,
        model: requestedModel,
        ...(hasRequestedRosterProvider
          ? { providerId: task.rosterProviderId, exactProvider: true }
          : { providerId }),
        effort: task.effort,
        own,
        anyUsable: autoAsked,
      };
    try {
      pick = staffNamedTeam(named, assignment);
    } catch (error) {
      throw attachRouteDiagnostic(error, namedTeamSelectionDiagnostic({
        state,
        team: named,
        agent: assignment.agent,
        model: assignment.model,
        providerId: assignment.providerId,
      }));
    }
  }
  if (pick && autoAsked && !routed) {
    note = `not routed (${route === null ? 'routing is off' : 'no rated model fits'}), using ${pick.name} · ${pick.provider}`;
  }
  const { entry, model } = resolveAgent(state, pick?.provider ?? choice?.agent ?? requestedAgent, pick?.model ?? choice?.model ?? requestedModel);
  requireRunCapability(entry, approval, runner);
  const defaultEffort = state.defaults.agent === entry.id ? state.defaults.effort : normalizeEffort(state.defaults.effort);
  const effort = effortOf(entry.id, task.effort)
    ?? normalizeConfiguredEffort(entry.id, pick ? pick.effort : choice ? choice.effort : defaultEffort);
  const timeoutMs = timeoutOf(task.timeout_seconds);
  const { entry: target } = await launchTarget(entry, detector, executableOverride, routeInstallation);
  // Explicit provider row, else the saved default; only while it belongs to the
  // resolved agent (a mismatched or unknown id becomes null, never an error).
  const chosenProviderId = resolveProviderId(state, entry.id, pick ? pick.providerId : (providerId ?? state.defaults.providerId));
  const teamProfileId = named?.id;
  const id = `run-${randomUUID().slice(0, 12)}`;
  const managed = pooled?.manages(entry.id, id);
  let account = managed ? null : accountFor(accounts, entry);
  const accountOwner = accountProvider(entry);

  const startedAt = now();
  store.recordRun({
    id,
    agent: entry.id,
    model,
    promptPreview: preview(prompt),
    status: 'running',
    startedAt,
    workerId: typeof task.workerId === 'string' ? task.workerId : null,
    accountId: account?.id ?? null,
  });

  let result;
  let appliedProviderId = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const latestState = pick ? resolveTeamScope(store.get(), teamProfileId).state : state;
      if (pick) staffNamedTeam(namedTeamOf(latestState), {
        agent: entry.id,
        model,
        providerId: chosenProviderId,
        exactProvider: true,
      });
      const provider = providerEnv(latestState, secrets, entry.id, chosenProviderId, { roster: Boolean(pick) });
      const runEnv = account ? { ...provider.env, ...accounts.envFor(account) } : provider.env;
      if (account) accounts.touch(account);
      appliedProviderId = provider.provider?.id ?? null;
      result = await runner.run({
        id,
        entry: target,
        prompt,
        model,
        cwd,
        effort,
        ...(approval === undefined ? {} : { approval }),
        ...(approval !== 'ask' && PI_RPC_HARNESSES.includes(entry.id) ? { requireSubagentApproval: true } : {}),
        timeoutMs,
        env: runEnv,
        signal: exec?.signal,
        ...(managed ? { connectionTaskId: id, ephemeralConnection: true } : {}),
      });
    } catch (error) {
      result = {
        ok: false,
        output: '',
        adapter: entry.adapter,
        exitCode: null,
        stderr: '',
        durationMs: now() - startedAt,
        truncated: false,
        timedOut: false,
        cancelled: false,
        error: messageOf(error),
      };
    }
    if (result.ok || !account || !isLimitSignal(result)) break;
    accounts?.markLimited?.(account, [result.error, result.stderr, result.output].filter(Boolean).join('\n').slice(0, 300), 60);
    if (!store.get().accountPools?.[accountOwner]) break;
    const next = accounts?.pick?.(accountOwner);
    if (!next || next.id === account.id) break;
    account = next;
    store.updateRun(id, { accountId: account.id });
  }

  if (account) accounts?.recordUsage?.(account, result.usage);
  const status = result.cancelled ? 'cancelled' : result.ok ? 'done' : 'failed';
  store.updateRun(id, {
    status,
    endedAt: now(),
    durationMs: result.durationMs,
    exitCode: result.exitCode,
    outputPreview: typeof result.output === 'string' ? result.output.slice(0, 2_000) : '',
    accountId: account?.id ?? null,
    error: result.error ?? null,
    usage: result.usage ?? null,
  });
  // `lib.rs:2407-2419`: only the harness's own outcome counts for model health
  // (Settings → 模型路由); a stop says nothing. A watchdog stop is a failure
  // of the model's (`architect.rs:2989`).
  if (deps.health && status !== 'cancelled') {
    if (status === 'done') deps.health.recordSuccess(entry.id, model);
    else deps.health.recordFailure(entry.id, model, result.timedOut ? 'The run went silent and the watchdog stopped it.' : (result.error ?? 'the run failed'));
  }

  return {
    id,
    ok: Boolean(result.ok),
    agent: entry.id,
    model,
    effort,
    // The choice that was applied (null = the agent's own provider row);
    // `provider` reports the row whose environment actually reached the CLI.
    providerId: chosenProviderId,
    provider: appliedProviderId,
    account: account ? { id: account.id, label: account.label, email: account.email, home: account.home } : null,
    // What the router decided for an `auto` run, with the line that says which model ran and why.
    routing: autoAsked
      ? {
        mode: route?.mode ?? null,
        minP: route?.minP ?? null,
        difficulty: route?.difficulty ?? null,
        category: route?.category ?? null,
        decidedBy: route?.decidedBy ?? null,
        pick: route?.pick ?? null,
        ladder: route?.ladder ?? [],
        // The models this run stepped past, oldest first.
        failed: route?.failed ?? [],
        note,
      }
      : null,
    output: result.output ?? '',
    exitCode: result.exitCode ?? null,
    durationMs: result.durationMs ?? 0,
    truncated: Boolean(result.truncated),
    timedOut: Boolean(result.timedOut),
    cancelled: Boolean(result.cancelled),
    usage: result.usage ?? null,
    error: result.error ?? null,
  };
}

function concurrentLimit(args, state) {
  if (args.max_concurrency !== undefined && args.max_concurrency !== null) {
    return clamp(args.max_concurrency, 1, MAX_PARALLEL);
  }
  // The setup's limit is a team setting: with the team off there is no "at once".
  const profileLimit = Number(teamOf(state)?.maxParallel ?? 0);
  return profileLimit > 0 ? Math.min(profileLimit, MAX_PARALLEL) : MAX_PARALLEL;
}

/* -------------------------------------------------- parallel dispatch */

/**
 * Assignment keys are idempotent, exactly like PandaCode's `dispatch_workers`
 * (`architect.rs::request_duplicate` / `record_request`, 2068-2094): a repeated
 * key returns the earlier worker instead of running the work twice. The ledger
 * lives in the store's `dispatches` section when the store has one and stays in
 * this process otherwise (`src/store.js` does not own that section yet).
 */
const DISPATCH_SECTION = 'dispatches';
const DISPATCH_KEY_MAX = 80;
const DISPATCH_KEY_PATTERN = /^[A-Za-z0-9_-]+$/;
/** The first try plus at most two retries per assignment (`routing::MAX_ATTEMPTS`). */
const DISPATCH_MAX_ATTEMPTS = 3;
const workerDispatchQueues = new WeakMap();
const DISPATCH_MAX_RECORDS = 200;
const DISPATCH_NAME_MAX = 80;
const DISPATCH_RESULT_CHARS = 4_000;

/** Fields `executeTask` reads; dispatch-only fields never reach the runner. */
const RUN_FIELDS = [
  'agent', 'prompt', 'model', 'effort', 'provider_id', 'providerId',
  'route_mode', 'route', 'files', 'cwd', 'timeout_seconds', 'workerId',
];

/** A stable assignment key: ≤80 alphanumerics, `-` or `_` (null = not sent). */
function dispatchKeyOf(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new Error('key must be a string');
  const key = value.trim();
  if (key.length === 0) throw new Error('key must not be empty');
  if (key.length > DISPATCH_KEY_MAX) throw new Error(`key must be at most ${DISPATCH_KEY_MAX} characters`);
  if (!DISPATCH_KEY_PATTERN.test(key)) {
    throw new Error(`key ${JSON.stringify(key)} must be letters, digits, - or _ only`);
  }
  return key;
}

/** `auto-1`, `auto-2` … for assignments that name no key (never deduped). */
function autoKeyOf(index, taken) {
  let n = index + 1;
  while (taken.has(`auto-${n}`)) n += 1;
  return `auto-${n}`;
}

function dispatchNameOf(value, prompt) {
  const raw = typeof value === 'string' ? value.trim() : '';
  const label = raw.length > 0 ? raw : preview(prompt);
  return label.slice(0, DISPATCH_NAME_MAX);
}

/**
 * The ledger is keyed by `(scope, key)`: a key is only idempotent inside the
 * team/lead/architect context that first used it. The parts are the trusted
 * team binding plus the lead's session (or the external architect's scope);
 * with neither available the scope is `global`, which keeps legacy calls
 * stable.
 */
function dispatchScopeOf(exec, teamProfileId) {
  const parts = [];
  if (typeof teamProfileId === 'string' && teamProfileId.length > 0) parts.push(`team:${teamProfileId}`);
  const architectScope = typeof exec?.architectScope === 'string' ? exec.architectScope.trim() : '';
  if (architectScope.length > 0) {
    parts.push(`architect:${architectScope}`);
  } else {
    const agent = exec?.reviewAgent ?? exec?.agent;
    const lead = typeof agent?.session?.id === 'string' && agent.session.id.length > 0
      ? agent.session.id
      : (typeof agent?.id === 'string' && agent.id.length > 0 ? agent.id : '');
    if (lead.length > 0) parts.push(`lead:${lead}`);
  }
  return parts.length > 0 ? parts.join('/') : 'global';
}

/** The scope of a ledger record, including records written before scopes existed. */
function dispatchRecordScope(record) {
  if (typeof record?.scope === 'string' && record.scope.length > 0) return record.scope;
  if (typeof record?.teamProfileId === 'string' && record.teamProfileId.length > 0) {
    return `team:${record.teamProfileId}`;
  }
  return 'global';
}

/**
 * The blackboard scope of one tool call: the trusted dispatch scope, except
 * that a worker bridge call is aligned with the team that dispatched the
 * worker. That bridge exec only carries the worker row (its agent session has
 * no id), so plain dispatchScopeOf would put every worker in `global`.
 */
function notesScopeOf(exec) {
  const worker = exec?.worker;
  const teamProfileId = exec?.teamProfileId !== undefined
    ? exec.teamProfileId
    : worker && Object.hasOwn(worker, 'teamProfileId') ? worker.teamProfileId : undefined;
  const direct = dispatchScopeOf(exec, teamProfileId);
  if (!worker || direct !== 'global') return direct;
  const parts = [];
  if (typeof teamProfileId === 'string' && teamProfileId.length > 0) parts.push(`team:${teamProfileId}`);
  const architectScope = typeof worker.architectScope === 'string' ? worker.architectScope.trim() : '';
  const leadSessionId = typeof worker.leadSessionId === 'string' ? worker.leadSessionId.trim() : '';
  if (architectScope.length > 0) parts.push(`architect:${architectScope}`);
  else if (leadSessionId.length > 0) parts.push(`lead:${leadSessionId}`);
  else if (typeof worker.id === 'string' && worker.id.trim().length > 0) parts.push(`worker:${worker.id.trim()}`);
  return parts.length > 0 ? parts.join('/') : direct;
}

const TEAM_TEXT = 4_000;
const TEAM_ERROR_CHARS = 2_000;
const TEAM_FILES = 50;
const TEAM_FILE_CHARS = 300;
const TEAM_DEPENDS = 20;
const TEAM_DEPEND_CHARS = 80;
const TEAM_QUEUE_CHARS = 200;
const TEAM_MEMBERS = 60;

function boundedText(value, max) {
  return typeof value === 'string' ? value.slice(0, max) : null;
}

function boundedList(value, max, chars) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => typeof item === 'string' && item.length > 0)
    .slice(0, max)
    .map((item) => item.slice(0, chars));
}

/** A queued worker's blocker from the live manager or the stored row. */
function queueReasonOf(value) {
  if (typeof value === 'string') return value.slice(0, TEAM_QUEUE_CHARS) || null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const reason = {};
  if (typeof value.kind === 'string' && value.kind.length > 0) reason.kind = value.kind.slice(0, 40);
  if (typeof value.name === 'string' && value.name.length > 0) reason.name = value.name.slice(0, TEAM_QUEUE_CHARS);
  if (typeof value.detail === 'string' && value.detail.length > 0) reason.detail = value.detail.slice(0, TEAM_QUEUE_CHARS);
  return Object.keys(reason).length > 0 ? reason : null;
}

/** One team member: the store row plus the live queue blocker when there is one. */
function teamMemberOf(worker, live) {
  const checkpoint = live?.checkpoint ?? worker?.checkpoint ?? null;
  const summary = worker?.lastOutput || checkpoint?.summary || '';
  return {
    id: boundedText(worker?.id, 80),
    name: boundedText(worker?.name, 80),
    status: boundedText(worker?.status, 40),
    summary: boundedText(summary, TEAM_TEXT),
    error: boundedText(worker?.error, TEAM_ERROR_CHARS),
    checkpoint: checkpoint && typeof checkpoint === 'object' ? {
      summary: boundedText(checkpoint.summary, TEAM_TEXT),
      next: boundedText(checkpoint.next, 2_000),
      blocker: boundedText(checkpoint.blocker, 1_000),
      ...(Number.isFinite(checkpoint.at) ? { at: checkpoint.at } : {}),
    } : null,
    files: boundedList(worker?.files, TEAM_FILES, TEAM_FILE_CHARS),
    readOnly: worker?.readOnly === true,
    dependsOn: boundedList(worker?.dependsOn, TEAM_DEPENDS, TEAM_DEPEND_CHARS),
    queueReason: queueReasonOf(live?.queueReason ?? worker?.queueReason),
  };
}

/** The public half of a team snapshot, with every free-text field bounded. */
function teamSnapshotOf(team) {
  if (!team) return null;
  return {
    scope: team.scope,
    sessionId: boundedText(team.sessionId, 300),
    status: boundedText(team.status, 40),
    objective: boundedText(team.objective, TEAM_TEXT),
    summary: boundedText(team.summary, TEAM_TEXT),
    error: boundedText(team.error, TEAM_ERROR_CHARS),
    round: team.round,
    generation: team.generation,
    dispatchRevision: team.dispatchRevision,
    reviewedRevision: team.reviewedRevision,
    coordinationRevision: team.coordinationRevision,
    reviewedCoordinationRevision: team.reviewedCoordinationRevision,
    stalledWakes: team.stalledWakes,
    continuedRevision: team.continuedRevision,
    lastTurnKind: boundedText(team.lastTurnKind, 40),
    lastWakeAt: team.lastWakeAt,
    timedOut: team.timedOut === true,
    createdAt: team.createdAt,
    updatedAt: team.updatedAt,
    workers: Array.isArray(team.workers)
      ? team.workers.slice(0, 200).map((worker) => ({
        id: boundedText(worker?.id, 80),
        name: boundedText(worker?.name, 80),
        status: boundedText(worker?.status, 40),
        abandoned: worker?.abandoned === true,
      }))
      : [],
  };
}

/**
 * The teammate directory is a deliberately small projection: a worker's row
 * ownership, the roster fields a teammate needs to claim work, and no
 * transcript. It follows the same `(team, lead/architect)` scope rules as
 * `dispatchScopeOf` and `selectTeamWorkers`.
 */
const DIRECTORY_MEMBERS = 50;
const DIRECTORY_NAME = 80;
const DIRECTORY_STATUS = 40;
const DIRECTORY_PROVIDER = 64;
const DIRECTORY_MODEL = 200;
const DIRECTORY_TEAM = 64;
const DIRECTORY_SESSION = 300;
const DIRECTORY_QUEUE = 300;

function isDirectoryRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** A non-empty string clipped to `max`, or null (the member shape never guesses). */
function directoryText(value, max) {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, max) : null;
}

/** The ownership fields a dispatch scope is built from, taken from one worker row. */
function directoryOwnerOf(row) {
  return {
    teamProfileId: directoryText(row?.teamProfileId, DIRECTORY_TEAM),
    architectScope: directoryText(row?.architectScope, DIRECTORY_SESSION),
    leadSessionId: directoryText(row?.leadSessionId, DIRECTORY_SESSION),
  };
}

/** The same scope spelling `dispatchScopeOf` produces, with a worker-only fallback. */
function directoryScopeOf(owner, fallbackWorkerId = null) {
  const parts = [];
  if (typeof owner?.teamProfileId === 'string' && owner.teamProfileId.length > 0) {
    parts.push(`team:${owner.teamProfileId}`);
  }
  if (typeof owner?.architectScope === 'string' && owner.architectScope.length > 0) {
    parts.push(`architect:${owner.architectScope}`);
  } else if (typeof owner?.leadSessionId === 'string' && owner.leadSessionId.length > 0) {
    parts.push(`lead:${owner.leadSessionId}`);
  }
  if (parts.length === 0 && typeof fallbackWorkerId === 'string' && fallbackWorkerId.length > 0) {
    parts.push(`worker:${fallbackWorkerId}`);
  }
  return parts.length > 0 ? parts.join('/') : 'global';
}

/**
 * Who is asking. A worker bridge exec carries the worker row (the host calls
 * the tool with `{ ...exec, worker }`), while a lead/architect exec carries the
 * host session or the external architect scope; the worker row wins only for
 * fields the host binding leaves out, so a model cannot widen its own team.
 */
function directoryCallerOf(exec) {
  const worker = isDirectoryRecord(exec?.worker) ? exec.worker : null;
  const agent = exec?.reviewAgent ?? exec?.agent;
  const teamProfileId = exec?.teamProfileId !== undefined
    ? exec.teamProfileId
    : worker && Object.hasOwn(worker, 'teamProfileId') ? worker.teamProfileId : undefined;
  const architectScope = directoryText(exec?.architectScope, DIRECTORY_SESSION)
    ?? directoryText(worker?.architectScope, DIRECTORY_SESSION);
  const leadSessionId = directoryText(agent?.session?.id, DIRECTORY_SESSION)
    ?? directoryText(worker?.leadSessionId, DIRECTORY_SESSION);
  return {
    worker,
    self: directoryText(worker?.id, DIRECTORY_NAME),
    owner: {
      teamProfileId: typeof teamProfileId === 'string' && teamProfileId.length > 0 ? teamProfileId : null,
      architectScope,
      leadSessionId,
    },
  };
}

/**
 * Whether an explicit `parent_id`/`session_id` stays inside the caller's own
 * team. A bound lead cannot jump to another lead's session and a worker cannot
 * leave its architect scope; a host architect may browse lead sessions in its
 * own team, and an unscoped host caller may name any worker it already knows.
 */
function directoryRequestAllowed(caller, requested) {
  if (caller.owner.teamProfileId && requested.teamProfileId
    && caller.owner.teamProfileId !== requested.teamProfileId) return false;
  if (caller.owner.architectScope) {
    return !requested.architectScope || requested.architectScope === caller.owner.architectScope;
  }
  if (caller.owner.leadSessionId) {
    return requested.leadSessionId === null || requested.leadSessionId === caller.owner.leadSessionId;
  }
  if (caller.self) return requested.leadSessionId === null && requested.architectScope === null;
  return true;
}

/** A worker bound to a team/lead/architect only ever sees rows inside that binding. */
function directoryRowVisibleToCaller(row, caller) {
  const { teamProfileId, architectScope, leadSessionId } = caller.owner;
  if (teamProfileId && typeof row?.teamProfileId === 'string' && row.teamProfileId !== teamProfileId) return false;
  if (architectScope) return row?.architectScope === architectScope;
  if (leadSessionId) return row?.leadSessionId === leadSessionId;
  if (caller.self) return row?.id === caller.self;
  return true;
}

/* ------------------------------------------------ worker tools: scope paging */

/**
 * The caller identity for the single-worker tools (`worker_read`,
 * `worker_cancel`, `worker_followup`, `worker_list`). A lead/architect exec
 * carries the host binding and `dispatchScopeOf` spells it the same way as the
 * worker rows. A worker bridge call carries only its row, so the row's own
 * ownership fields supply the scope; a field the host binding does have wins,
 * never the model-supplied one. A host call with no identity at all is
 * `legacy` and keeps the historical unfiltered listing (the server itself is
 * already the trust boundary in that case).
 */
function workerCallerScopeOf(exec) {
  const worker = isDirectoryRecord(exec?.worker) ? exec.worker : null;
  const teamProfileId = exec?.teamProfileId !== undefined
    ? exec.teamProfileId
    : worker && Object.hasOwn(worker, 'teamProfileId') ? worker.teamProfileId : undefined;
  const scope = dispatchScopeOf(exec, teamProfileId);
  const self = directoryText(worker?.id, DIRECTORY_NAME);
  if (scope !== 'global') return { scope, self, legacy: false };
  if (worker) {
    return { scope: directoryScopeOf(directoryOwnerOf(worker), self), self, legacy: false };
  }
  return { scope, self, legacy: true };
}

function workerVisibleToCaller(row, caller) {
  if (!row || typeof row !== 'object') return false;
  if (caller.self && row.id === caller.self) return true;
  return selectTeamWorkers([row], caller.scope).length > 0;
}

const WORKER_LIST_DEFAULT_LIMIT = 20;
const WORKER_LIST_MAX_LIMIT = 50;
const WORKER_READ_DEFAULT_LIMIT = 24 * 1024;
const WORKER_READ_MAX_LIMIT = 64 * 1024;
const WORKER_LIST_TEXT = 2_000;
const WORKER_LIST_NAME = 80;
const WORKER_LIST_MODEL = 200;
const WORKER_LIST_FILES = 50;
const WORKER_LIST_FILE = 300;
const WORKER_LIST_DEPENDS = 20;
const WORKER_LIST_DEPEND = 80;
const WORKER_LIST_CHECKPOINT_SUMMARY = 1_000;
const WORKER_LIST_CHECKPOINT_BLOCKER = 500;
const WORKER_LIST_TRANSCRIPT_ENTRIES = 2;
const WORKER_LIST_TRANSCRIPT_CHARS = 500;
const WORKER_READ_TRANSCRIPT_ENTRIES = 10;
const WORKER_READ_TRANSCRIPT_CHARS = 1_000;
const WORKER_LIST_INCLUDE = new Set(['transcript', 'liveOutput', 'checkpoint', 'mcp']);

/** A JSON page offset: absent uses the default, an explicit value must be a non-negative integer. */
function pageOffsetOf(value, fallback = 0) {
  if (value === undefined || value === null) return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) throw new Error('offset must be a non-negative integer');
  return number;
}

/** A JSON page limit: absent uses the default, above the cap is clamped, invalid is refused. */
function pageLimitOf(value, fallback, max) {
  if (value === undefined || value === null) return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) throw new Error('limit must be a positive integer');
  return Math.min(number, max);
}

/** `include` names optional heavy worker fields; unknown names are ignored. */
function workerListIncludeOf(value) {
  if (value === undefined || value === null || value === false) return new Set();
  if (value === true || value === 'all') return new Set(WORKER_LIST_INCLUDE);
  const names = typeof value === 'string' ? value.split(',') : value;
  if (!Array.isArray(names)) throw new Error('include must be an array of field names');
  const include = new Set();
  for (const item of names) {
    if (typeof item !== 'string') continue;
    const name = item.trim();
    if (WORKER_LIST_INCLUDE.has(name)) include.add(name);
  }
  return include;
}

function workerCheckpointOf(value, full = false) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const checkpoint = {
    summary: boundedText(value.summary, full ? 4_000 : WORKER_LIST_CHECKPOINT_SUMMARY),
    blocker: boundedText(value.blocker, full ? 1_000 : WORKER_LIST_CHECKPOINT_BLOCKER),
    ...(Number.isFinite(value.at) ? { at: value.at } : {}),
  };
  if (full) {
    if (value.next !== undefined) checkpoint.next = boundedText(value.next, 2_000);
    if (typeof value.key === 'string' && value.key.length > 0) checkpoint.key = value.key.slice(0, 80);
  }
  return checkpoint;
}

function workerTranscriptTail(value, entries, chars) {
  if (!Array.isArray(value)) return [];
  return value.slice(-entries).map((entry) => ({
    role: ['user', 'assistant', 'system'].includes(entry?.role) ? entry.role : 'system',
    text: boundedText(entry?.text, chars) ?? '',
    ...(Number.isFinite(entry?.at) ? { at: entry.at } : {}),
    ...(entry?.internal === 'subagent-review' ? { internal: entry.internal } : {}),
  }));
}

/** One compact list row: the old scalar fields plus the retry/queue metadata. */
function workerListEntry(worker, include) {
  const entry = {
    id: boundedText(worker?.id, WORKER_LIST_NAME),
    name: boundedText(worker?.name, WORKER_LIST_NAME),
    agent: boundedText(worker?.agent, 40),
    model: boundedText(worker?.model, WORKER_LIST_MODEL),
    effort: worker?.effort ?? null,
    providerId: boundedText(worker?.providerId, 80),
    accountId: boundedText(worker?.accountId, 80),
    status: boundedText(worker?.status, 40),
    cwd: boundedText(worker?.cwd, 1_000),
    sessionId: boundedText(worker?.sessionId, 300),
    leadSessionId: boundedText(worker?.leadSessionId, 300),
    architectScope: boundedText(worker?.architectScope, 100),
    teamProfileId: boundedText(worker?.teamProfileId, 64),
    turns: Number.isFinite(worker?.turns) ? Math.max(0, Math.trunc(worker.turns)) : 0,
    attempt: Number.isFinite(worker?.attempt) ? Math.max(1, Math.trunc(worker.attempt)) : 1,
    abandoned: worker?.abandoned === true,
    parentWorker: boundedText(worker?.parentWorker, 80),
    resultRevision: Number.isFinite(worker?.resultRevision) ? Math.max(0, Math.trunc(worker.resultRevision)) : 0,
    timedOut: worker?.timedOut === true,
    nudged: worker?.nudged === true,
    ...(Number.isFinite(worker?.failovers) && worker.failovers > 0 ? { failovers: worker.failovers } : {}),
    ...(worker?.failoverPending === true ? { failoverPending: true } : {}),
    failover: boundedText(worker?.failover, 1_024),
    runId: boundedText(worker?.runId, 80),
    approval: boundedText(worker?.approval, 20),
    files: boundedList(worker?.files, WORKER_LIST_FILES, WORKER_LIST_FILE),
    readOnly: worker?.readOnly === true,
    dependsOn: boundedList(worker?.dependsOn, WORKER_LIST_DEPENDS, WORKER_LIST_DEPEND),
    queueReason: queueReasonOf(worker?.queueReason),
    taskId: boundedText(worker?.taskId, 200),
    usage: worker?.usage && typeof worker.usage === 'object' ? { ...worker.usage } : null,
    lastOutput: boundedText(worker?.lastOutput, WORKER_LIST_TEXT) ?? '',
    error: boundedText(worker?.error, WORKER_LIST_TEXT),
    checkpoint: workerCheckpointOf(worker?.checkpoint),
    createdAt: Number.isFinite(worker?.createdAt) ? worker.createdAt : null,
    updatedAt: Number.isFinite(worker?.updatedAt) ? worker.updatedAt : null,
    // The old list carried the transcript and live output. Keep both keys, but
    // only as a short tail unless `include` asks for the larger bounded view.
    transcript: workerTranscriptTail(worker?.transcript, WORKER_LIST_TRANSCRIPT_ENTRIES, WORKER_LIST_TRANSCRIPT_CHARS),
    liveOutput: boundedText(worker?.liveOutput, WORKER_LIST_TRANSCRIPT_CHARS) ?? '',
  };
  if (include.has('transcript')) {
    entry.transcript = workerTranscriptTail(worker?.transcript, WORKER_READ_TRANSCRIPT_ENTRIES, WORKER_READ_TRANSCRIPT_CHARS);
  }
  if (include.has('liveOutput')) {
    entry.liveOutput = boundedText(worker?.liveOutput, WORKER_LIST_TEXT) ?? '';
  }
  if (include.has('checkpoint')) {
    entry.checkpoint = workerCheckpointOf(worker?.checkpoint, true);
  }
  if (include.has('mcp') && worker?.mcp) {
    entry.mcp = typeof worker.mcp === 'object' ? { ...worker.mcp } : worker.mcp;
  }
  return entry;
}

/**
 * The merged `transcript` + `liveOutput` stream, with the character range of
 * every piece. Pieces are joined by a blank line, so an offset is a plain
 * string index into `full`.
 */
function workerReadPieces(worker) {
  const entries = Array.isArray(worker?.transcript) ? worker.transcript : [];
  const pieces = [];
  for (const entry of entries) {
    const role = typeof entry?.role === 'string' && entry.role.length > 0 ? entry.role : 'system';
    const prefix = `[${role}${entry?.internal === 'subagent-review' ? ' (subagent review)' : ''}]\n`;
    const body = typeof entry?.text === 'string' ? entry.text : '';
    pieces.push({ kind: 'transcript', entry, prefix, body, text: prefix + body });
  }
  if (typeof worker?.liveOutput === 'string' && worker.liveOutput.length > 0) {
    pieces.push({ kind: 'live', text: `[live output]\n${worker.liveOutput}` });
  }
  let cursor = 0;
  for (const piece of pieces) {
    piece.start = cursor;
    piece.end = cursor + piece.text.length;
    cursor = piece.end + 2;
  }
  return { pieces, full: pieces.map((piece) => piece.text).join('\n\n') };
}

/** A bounded page of the read stream plus the matching `worker` snapshot. */
function workerReadPage(worker, { offset, limit, checkpoint = false } = {}) {
  const { pieces, full } = workerReadPieces(worker);
  const start = Math.min(offset, full.length);
  const end = Math.min(start + limit, full.length);
  const text = full.slice(start, end);
  const truncated = end < full.length;
  const snapshot = { ...worker };
  // `transcript` and `liveOutput` remain on the worker for older callers, but
  // only the part that intersects this page is sent: a worker with hundreds of
  // KB of history still answers with at most one page plus its metadata.
  snapshot.transcript = [];
  snapshot.liveOutput = '';
  for (const piece of pieces) {
    if (piece.end <= start || piece.start >= end) continue;
    if (piece.kind === 'live') {
      const from = Math.max(0, start - piece.start);
      const to = Math.min(piece.text.length, end - piece.start);
      snapshot.liveOutput = piece.text.slice(from, to);
      continue;
    }
    const bodyFrom = Math.max(0, start - piece.start - piece.prefix.length);
    const bodyTo = Math.max(0, Math.min(piece.body.length, end - piece.start - piece.prefix.length));
    if (bodyTo <= bodyFrom) continue;
    snapshot.transcript.push({
      ...piece.entry,
      text: piece.body.slice(bodyFrom, bodyTo),
    });
  }
  snapshot.checkpoint = workerCheckpointOf(worker?.checkpoint, checkpoint);
  return {
    worker: snapshot,
    text,
    nextOffset: truncated ? end : null,
    truncated,
    checkpoint: checkpoint ? workerCheckpointOf(worker?.checkpoint, true) : null,
  };
}

/** Cancelled and replaced rows are abandoned; the live row can reveal a lost flag. */
function directoryAbandoned(row, live, subagent) {
  return row?.abandoned === true || live?.abandoned === true
    || row?.status === 'cancelled' || row?.status === 'abandoned'
    || live?.status === 'cancelled' || live?.status === 'abandoned'
    || (typeof row?.replacedBy === 'string' && row.replacedBy.length > 0)
    || subagent?.abandoned === true
    || (typeof subagent?.replacedBy === 'string' && subagent.replacedBy.length > 0);
}

function directoryLiveRows(workers) {
  if (typeof workers?.list !== 'function') return [];
  try {
    const rows = workers.list(TEAM_MEMBERS);
    return Array.isArray(rows) ? rows.filter(isDirectoryRecord) : [];
  } catch {
    return [];
  }
}

function directoryStateOf(store) {
  try {
    const state = typeof store?.get === 'function' ? store.get() : null;
    return isDirectoryRecord(state) ? state : {};
  } catch {
    return {};
  }
}

/** The queue blocker with the directory's own 300-character free-text cap. */
function directoryQueueReasonOf(value) {
  if (typeof value === 'string') return value.slice(0, DIRECTORY_QUEUE) || null;
  if (!isDirectoryRecord(value)) return null;
  const reason = {};
  if (typeof value.kind === 'string' && value.kind.length > 0) reason.kind = value.kind.slice(0, 40);
  if (typeof value.name === 'string' && value.name.length > 0) reason.name = value.name.slice(0, DIRECTORY_QUEUE);
  if (typeof value.detail === 'string' && value.detail.length > 0) reason.detail = value.detail.slice(0, DIRECTORY_QUEUE);
  return Object.keys(reason).length > 0 ? reason : null;
}

/**
 * One directory entry. Every free-text field is bounded; a worker that ran a
 * one-level sub-worker assignment also reports that assignment's parent and
 * dependencies, which the durable worker row does not keep.
 */
function directoryMemberOf(row, live, subagent) {
  // A stored null is a value (an explicitly unbound team), not "ask the live row".
  const field = (key) => (row && Object.hasOwn(row, key) ? row[key] : live?.[key]);
  const provider = [row?.agent, live?.agent, row?.provider, live?.provider, row?.providerId, live?.providerId]
    .find((value) => typeof value === 'string' && value.length > 0);
  return {
    id: directoryText(row?.id, DIRECTORY_NAME),
    name: directoryText(field('name'), DIRECTORY_NAME),
    status: directoryText(field('status'), DIRECTORY_STATUS),
    provider: directoryText(provider, DIRECTORY_PROVIDER),
    model: directoryText(field('model'), DIRECTORY_MODEL),
    readOnly: field('readOnly') === true || field('approval') === 'plan',
    files: boundedList(row?.files ?? live?.files, TEAM_FILES, TEAM_FILE_CHARS),
    dependsOn: boundedList(row?.dependsOn ?? live?.dependsOn ?? subagent?.dependsOn, TEAM_DEPENDS, TEAM_DEPEND_CHARS),
    parentWorker: directoryText(
      row?.parentWorker ?? row?.parentWorkerId ?? row?.parent_id
        ?? live?.parentWorker ?? live?.parentWorkerId ?? live?.parent_id
        ?? subagent?.parentId,
      DIRECTORY_NAME,
    ),
    teamProfileId: directoryText(field('teamProfileId'), DIRECTORY_TEAM),
    leadSessionId: directoryText(field('leadSessionId'), DIRECTORY_SESSION),
    updatedAt: Number.isFinite(row?.updatedAt)
      ? Math.trunc(row.updatedAt)
      : Number.isFinite(live?.updatedAt) ? Math.trunc(live.updatedAt) : null,
    queueReason: directoryQueueReasonOf(live?.queueReason ?? row?.queueReason),
  };
}

const dispatchLedgerKey = (scope, key) => JSON.stringify([scope, key]);

/**
 * Hash the normalized request of one assignment. `name` and `key` are labels,
 * not request content, so two calls that only relabel an assignment are still
 * the same request. Everything that changes what runs is part of the hash.
 */
function dispatchContentHash(task, approval, dependsOn) {
  const text = (value) => (typeof value === 'string' ? value.trim() : null);
  return createHash('sha256').update(JSON.stringify({
    agent: text(task.agent),
    prompt: promptOf(task.prompt),
    model: text(task.model),
    effort: text(task.effort),
    providerId: providerIdOf(task) ?? null,
    route: task.route === true,
    route_mode: text(task.route_mode),
    files: task.files === undefined || task.files === null ? null : filesOf(task.files),
    cwd: text(task.cwd),
    timeout_seconds: task.timeout_seconds === undefined || task.timeout_seconds === null
      ? null : task.timeout_seconds,
    approval: approval ?? null,
    readOnly: task.readOnly === true,
    dependsOn,
    replaces: text(task.replaces),
    replaceReason: text(task.replaceReason),
    workerId: text(task.workerId),
  })).digest('hex');
}

/**
 * The request hash of one durable persistent-worker assignment. It reuses the
 * one-shot dispatch hash for the work content and folds in the team setup,
 * which changes the roster and the parallel limit the worker runs under.
 */
function workerDispatchHash(task, dependsOn) {
  return createHash('sha256').update(JSON.stringify({
    dispatch: dispatchContentHash(task, task.approval ?? null, dependsOn),
    profileId: typeof task.profileId === 'string' && task.profileId.length > 0 ? task.profileId : null,
  })).digest('hex');
}

/**
 * Validate and normalize one `agent_hub_worker_dispatch` assignment. Nothing is
 * created here: every refusal is a short thrown error, so a batch with a bad
 * item never leaves half of its workers behind.
 */
function normalizeQueuedAssignment(task, index, { store }) {
  if (!task || typeof task !== 'object' || Array.isArray(task)) {
    throw new Error(`assignment ${index + 1} must be an object`);
  }
  const key = dispatchKeyOf(task.key);
  if (key === null) throw new Error(`assignment ${index + 1} needs a key`);
  const prompt = promptOf(task.prompt);
  const name = dispatchNameOf(task.name, prompt);
  if (task.read_only !== undefined && task.read_only !== null && typeof task.read_only !== 'boolean') {
    throw new Error('read_only must be a boolean');
  }
  const readOnly = task.read_only === true;
  if (task.files !== undefined && task.files !== null && !Array.isArray(task.files)) {
    throw new Error('files must be an array of relative paths');
  }
  const files = task.files === undefined || task.files === null ? undefined : filesOf(task.files);
  if (task.dependsOn !== undefined && task.dependsOn !== null && !Array.isArray(task.dependsOn)) {
    throw new Error('dependsOn must be an array of earlier keys or worker ids');
  }
  const dependsOn = (task.dependsOn ?? []).map((dep) => {
    if (typeof dep !== 'string' || dep.trim().length === 0) {
      throw new Error('dependsOn must be an array of earlier keys or worker ids');
    }
    return dep.trim();
  });
  if (dependsOn.length > 20) throw new Error('dependsOn supports at most 20 entries');
  if (task.replaces !== undefined && task.replaces !== null && typeof task.replaces !== 'string') {
    throw new Error('replaces must be a string');
  }
  const replaces = typeof task.replaces === 'string' ? task.replaces.trim() : '';
  if (task.replaceReason !== undefined && task.replaceReason !== null && typeof task.replaceReason !== 'string') {
    throw new Error('replaceReason must be a string');
  }
  const replaceReason = typeof task.replaceReason === 'string' ? task.replaceReason.trim().slice(0, 2_000) : '';
  if (replaceReason.length > 0 && replaces.length === 0) throw new Error('replaceReason needs replaces');
  if (task.agent !== undefined && task.agent !== null && typeof task.agent !== 'string') {
    throw new Error('agent must be a string');
  }
  if (task.model !== undefined && task.model !== null && typeof task.model !== 'string') {
    throw new Error('model must be a string');
  }
  if (task.cwd !== undefined && task.cwd !== null && typeof task.cwd !== 'string') {
    throw new Error('cwd must be a string');
  }
  const rawProfile = task.profileId ?? task.profile_id;
  if (rawProfile !== undefined && rawProfile !== null && typeof rawProfile !== 'string') {
    throw new Error('profileId must be a string');
  }
  const profileId = typeof rawProfile === 'string' && rawProfile.trim().length > 0 ? rawProfile.trim() : undefined;
  const harness = getAgent(task.agent ?? store.get().defaults.agent)?.id;
  const effort = effortOf(harness, task.effort);
  const providerId = providerIdOf(task);
  const timeoutSeconds = task.timeout_seconds === undefined || task.timeout_seconds === null
    ? undefined
    : timeoutOf(task.timeout_seconds) / 1_000;
  const assignment = {
    key,
    name,
    prompt,
    agent: typeof task.agent === 'string' && task.agent.trim().length > 0 ? task.agent.trim() : undefined,
    model: typeof task.model === 'string' && task.model.trim().length > 0 ? task.model.trim() : undefined,
    effort,
    providerId,
    profileId,
    files,
    readOnly,
    dependsOn,
    replaces: replaces.length > 0 ? replaces : undefined,
    replaceReason: replaceReason.length > 0 ? replaceReason : undefined,
    cwd: task.cwd,
    timeout_seconds: timeoutSeconds,
  };
  assignment.requestHash = workerDispatchHash({ ...assignment, readOnly }, dependsOn);
  return assignment;
}

/** `replaces` needs a target that exists, failed, was not replaced and has retries left. */
function checkReplacement(task, records) {
  const reason = task.replaceReason;
  const requested = typeof task.replaces === 'string' ? task.replaces.trim() : '';
  if (reason !== undefined && reason !== null && requested.length === 0) {
    throw new Error('replaceReason needs replaces');
  }
  if (task.replaces !== undefined && task.replaces !== null && typeof task.replaces !== 'string') {
    throw new Error('replaces must be a string');
  }
  if (requested.length === 0) return null;
  if (reason !== undefined && reason !== null && typeof reason !== 'string') {
    throw new Error('replaceReason must be a string');
  }
  const target = records.get(requested);
  if (!target) {
    throw new Error(`replaces must name a previously returned key; ${JSON.stringify(requested)} is unknown`);
  }
  if (target.replacedBy) {
    throw new Error(`key ${JSON.stringify(requested)} was already replaced by ${JSON.stringify(target.replacedBy)}; replace that one instead`);
  }
  // `routing.rs::replaceable` (`:83-85`): a worker can be replaced when it failed, or when it
  // completed and the lead found the result wrong (tests, typecheck, review).
  if (target.ok !== false && target.ok !== true) {
    throw new Error(`replaces takes a key whose turn failed, or that completed with a result that failed your check; ${JSON.stringify(requested)} has not settled, use a new key for new work`);
  }
  const attempts = Number(target.attempts) || 1;
  if (attempts >= DISPATCH_MAX_ATTEMPTS) {
    throw new Error(`this assignment already failed ${attempts} times (the first try and 2 retries); report the failure instead`);
  }
  return {
    target: requested,
    root: target.root ?? requested,
    attempts: attempts + 1,
    failed: failedChain(records, requested),
    approval: target.readOnly ? 'plan' : target.approval,
    // A retry stays in the original assignment's scope, even when the call
    // arrives from another team-bound lead.
    scope: dispatchRecordScope(target),
    ...(Object.hasOwn(target, 'teamProfileId') ? { teamProfileId: target.teamProfileId } : {}),
  };
}

/**
 * `routing.rs::failed_chain` (`:99-126`): the models whose completed results failed the
 * lead's check, oldest first, along the replacements of one assignment. A failed run is
 * the harness's, not the model's (health pauses that entry), so only completed results
 * count: the router steps past them when the replacement is routed.
 */
function failedChain(records, id) {
  const chain = [];
  let next = records.get(id);
  // Bounded by the ledger, so a malformed record cannot loop.
  for (let links = 0; next && links < records.size; links += 1) {
    const { agent, model } = next.result ?? {};
    if (next.ok === true && typeof agent === 'string' && typeof model === 'string') chain.push({ provider: agent, model });
    next = typeof next.replaces === 'string' ? records.get(next.replaces) : undefined;
  }
  return chain.reverse();
}

/**
 * Validate one batch and group it into units (one per distinct key) plus one
 * slot per input item, so duplicates can answer with the earlier result.
 * Nothing runs here; every refusal is a thrown short error.
 */
function planDispatch(tasks, ledger, parentReadOnly, teamProfileId, ledgerScope) {
  const records = new Map();
  const allRecords = new Map();
  for (const record of ledger) {
    if (!record || typeof record.key !== 'string') continue;
    if (!allRecords.has(record.key)) allRecords.set(record.key, record);
    if (dispatchRecordScope(record) !== ledgerScope || records.has(record.key)) continue;
    records.set(record.key, record);
  }
  const explicit = new Set();
  for (const task of tasks) {
    const key = dispatchKeyOf(task?.key);
    if (key) explicit.add(key);
  }
  const units = [];
  const byKey = new Map();
  const slots = [];
  const duplicates = [];
  tasks.forEach((task, index) => {
    if (!task || typeof task !== 'object' || Array.isArray(task)) throw new Error('each task must be an object');
    const key = dispatchKeyOf(task.key) ?? autoKeyOf(index, explicit);
    const prompt = promptOf(task.prompt);
    if (task.dependsOn !== undefined && task.dependsOn !== null && !Array.isArray(task.dependsOn)) {
      throw new Error('dependsOn must be an array of keys');
    }
    const dependsOn = (task.dependsOn ?? []).map((dep) => {
      if (typeof dep !== 'string' || dep.trim().length === 0) throw new Error('dependsOn must be an array of keys');
      return dep.trim();
    });
    const requestedApproval = requestedRunApproval(task, parentReadOnly);
    const requestHash = dispatchContentHash(task, requestedApproval, dependsOn);
    // Same `files` contract as `agent_hub_run`; `null` keeps the legacy
    // "no scope declared" meaning and `[]` reserves the whole checkout.
    const fileScope = task.files === undefined || task.files === null ? null : filesOf(task.files);
    const earlier = byKey.get(key) ?? null;
    if (earlier) {
      if (earlier.requestHash !== requestHash) {
        throw new Error('idempotency key was already used with different arguments.');
      }
      slots.push({ index, unit: earlier });
      duplicates.push({ index, key, unit: earlier });
      return;
    }
    const name = dispatchNameOf(task.name, prompt);
    // A generated key is a per-call label, never an idempotency key.
    const autoKey = dispatchKeyOf(task.key) === null;
    const known = autoKey ? undefined : records.get(key);
    if (known) {
      const knownTeam = known.teamProfileId ?? null;
      const currentTeam = teamProfileId ?? null;
      if (knownTeam !== currentTeam) {
        throw new Error(`key ${JSON.stringify(key)} belongs to a different team setup.`);
      }
      // A key from an earlier call returns that worker only when the request is
      // byte-for-byte the same after normalization. Reusing a key for different
      // arguments is an error instead of silently running the old work.
      if (typeof known.requestHash === 'string' && known.requestHash !== requestHash) {
        throw new Error('idempotency key was already used with different arguments.');
      }
      const readOnly = known.readOnly === true;
      const unit = {
        key,
        order: units.length,
        name,
        readOnly,
        dependsOn,
        scope: fileScope,
        ledgerScope: dispatchRecordScope(known),
        requestHash: typeof known.requestHash === 'string' ? known.requestHash : requestHash,
        // A reused record from before request hashes existed gets the hash of
        // the request that just proved itself, so later calls can be checked.
        backfillHash: typeof known.requestHash !== 'string',
        runTask: null,
        kind: 'reuse',
        status: known.ok ? 'done' : 'failed',
        // The earlier worker answers as it settled; a failed one keeps its error.
        result: {
          ...(known.result ?? { id: known.id ?? null, ok: false, error: known.error ?? 'worker failed' }),
          key,
          name,
          readOnly,
          dependsOn,
          reused: true,
        },
        recordId: known.id ?? null,
        autoKey,
        attempts: Number(known.attempts) || 1,
        root: known.root ?? key,
        replaces: null,
        ...(Object.hasOwn(known, 'teamProfileId') ? { teamProfileId: known.teamProfileId } : {}),
      };
      units.push(unit);
      byKey.set(key, unit);
      slots.push({ index, unit });
      duplicates.push({ index, key, unit });
      return;
    }
    const replacement = checkReplacement(task, allRecords);
    // A replacement of a reader stays a reader. Other modes carry forward by default.
    const previousApproval = replacement?.approval;
    const approval = previousApproval === 'plan' ? 'plan' : requestedApproval ?? previousApproval ?? 'full';
    const unit = {
      key,
      order: units.length,
      name,
      readOnly: approval === 'plan',
      approval,
      dependsOn,
      scope: fileScope,
      // A retry stays in the original assignment's ledger scope.
      ledgerScope: replacement?.scope ?? ledgerScope,
      requestHash,
      runTask: pickFields(task, RUN_FIELDS),
      kind: 'run',
      status: 'waiting',
      result: null,
      recordId: null,
      autoKey,
      attempts: replacement ? replacement.attempts : 1,
      root: replacement ? replacement.root : key,
      replaces: replacement ? replacement.target : null,
      replacesScope: replacement ? replacement.scope : null,
      teamProfileId: replacement && Object.hasOwn(replacement, 'teamProfileId')
        ? replacement.teamProfileId : teamProfileId,
      // The models this replacement steps past when it is routed.
      failed: replacement ? replacement.failed : [],
    };
    units.push(unit);
    byKey.set(key, unit);
    slots.push({ index, unit });
  });
  for (const unit of units) {
    for (const dep of unit.dependsOn) {
      if (dep === unit.key) throw new Error(`dependsOn cannot name the assignment itself: ${JSON.stringify(dep)}`);
      const other = byKey.get(dep);
      if (other && other.order >= unit.order) {
        throw new Error(`dependsOn ${JSON.stringify(dep)} must name an earlier key in this batch; forward references are refused`);
      }
      if (!other && !records.has(dep)) throw new Error(`unknown dependsOn key ${JSON.stringify(dep)}`);
    }
  }
  return { units, slots, duplicates, records };
}

/** Writable assignments must not share a write scope; readOnly ones may overlap. */
function scopeConflict(units) {
  const writable = units.filter((unit) => unit.kind === 'run' && !unit.readOnly && unit.scope !== null);
  for (let i = 0; i < writable.length; i += 1) {
    for (let j = i + 1; j < writable.length; j += 1) {
      if (scopesOverlap(writable[i].scope, writable[j].scope)) {
        return { a: writable[i].key, b: writable[j].key };
      }
    }
  }
  return null;
}

/**
 * Run units as bounded waves. An item starts once every dependency settled
 * `done`. A dependency that failed, was cancelled or is missing fails the
 * dependent immediately (`dependency <key> failed/cancelled`): it is never
 * started and never occupies a concurrency slot. A dependency that is still
 * running, or that could not start because another team holds its file scope,
 * leaves the dependent waiting; the final pass reports those as `pending` with
 * the reason. `startGate` may hold a unit back before it takes a slot (the
 * cross-team lease check). Results keep the batch's declared order.
 */
async function runDispatchWaves(units, records, limit, runOne, startGate = null) {
  const byKey = new Map(units.map((unit) => [unit.key, unit]));
  const settled = (dep) => {
    const unit = byKey.get(dep);
    if (unit) return unit.status;
    const record = records.get(dep);
    if (!record) return 'missing';
    if (record.ok) return 'done';
    return record.status === 'cancelled' || record.cancelled === true ? 'cancelled' : 'failed';
  };
  const active = new Map();
  for (;;) {
    // Fail dependents of terminal outcomes. A dependency that itself failed
    // because of its own dependency propagates in the same pass: dependencies
    // must name an earlier key, and a unit's status is updated immediately.
    let changed = true;
    while (changed) {
      changed = false;
      for (const unit of units) {
        if (unit.status !== 'waiting') continue;
        const blocked = unit.dependsOn.find((dep) => ['failed', 'cancelled', 'missing'].includes(settled(dep)));
        if (blocked === undefined) continue;
        unit.status = 'failed';
        unit.error = new Error(`dependency ${JSON.stringify(blocked)} failed/cancelled`);
        unit.blockedByDependency = true;
        // It never reached the runner: keep it out of the dispatch ledger and
        // out of the "work was dispatched" watermark.
        unit.neverStarted = true;
        changed = true;
      }
    }
    for (const unit of units) {
      if (active.size >= limit) break;
      if (unit.status !== 'waiting') continue;
      if (unit.dependsOn.some((dep) => settled(dep) !== 'done')) continue;
      if (startGate) {
        const reason = startGate(unit);
        if (reason) {
          unit.status = 'queued';
          unit.reason = reason;
          continue;
        }
      }
      unit.status = 'running';
      const promise = (async () => {
        try {
          unit.result = await runOne(unit);
          unit.status = unit.result.ok ? 'done' : 'failed';
        } catch (error) {
          unit.error = error;
          unit.status = 'failed';
        }
      })();
      // Never an unhandled rejection: the wave loop reads `unit.status`.
      promise.catch(() => {});
      active.set(unit.key, promise);
    }
    if (active.size === 0) break;
    await Promise.race(active.values());
    for (const [key, promise] of [...active]) {
      void promise;
      const unit = byKey.get(key);
      if (!unit || unit.status !== 'running') active.delete(key);
    }
  }
  // A queued dependency kept its dependents waiting; no wave can start them.
  for (const unit of units) {
    if (unit.status !== 'waiting') continue;
    const dep = unit.dependsOn.find((dependency) => settled(dependency) !== 'done');
    unit.status = 'pending';
    unit.reason = dep === undefined
      ? 'not started'
      : ['queued', 'pending'].includes(settled(dep))
        ? `dependency ${JSON.stringify(dep)} did not start`
        : `dependency ${JSON.stringify(dep)} did not complete`;
  }
  return units;
}

/**
 * Register the five model-facing tools. The caller owns the ctx fiber and its
 * disposal; this function only registers.
 */
export function registerTools(ctx, {
  store, teamState = null, detector, runner, secrets, accounts, pooled, workers, architect, mcp,
  tasks, worktrees, approvals, models, coordination, sendTeamMessage, subagents, subagentScheduler, updates,
  executableOverride, workerReviews, turnChanges, moodboards, visualProgress, designReview,
  health = null, repoLanguages = null,
  now = Date.now,
  scopeRegistry: providedScopeRegistry = null,
} = {}) {
  if (!ctx?.tools?.register) throw new Error('registerTools requires ctx.tools');
  if (!store || !detector || !runner) throw new Error('registerTools requires store, detector and runner');
  // Share the checkout's advisory leases with `createWorkers` when both are
  // built on this store; an explicit registry keeps a test isolated.
  const fileLeases = providedScopeRegistry ?? scopeRegistryFor(store);

  const registry = new Map();
  const register = (definition) => {
    registry.set(definition.name, definition);
    ctx.tools.register(definition);
  };
  if (moodboards) registerMoodboardTools(ctx, registry, moodboards);
  if (designReview) registerDesignReviewTools(ctx, registry, designReview);
  if (visualProgress) registerVisualProgressTool(ctx, registry, visualProgress);
  if (turnChanges) {
    const definition = trackingTool(async (args, exec) => {
      const agent = exec?.agent;
      const session = agent?.session;
      const context = { sessionId: session?.id ?? agent?.id, turn: activeStep(session)?.turn, cwd: session?.header?.cwd };
      return JSON.stringify(await reportFiles(turnChanges, context, args));
    });
    ctx.tools.register({ ...definition, output: textOutput });
  }
  /** What a run reads of its host: `health` records model health (`lib.rs:2417`), `repoLanguages` a checkout's languages. */
  const runDeps = (exec) => ({ store, detector, runner, workers, executableOverride, secrets, accounts, pooled, now, exec, health, repoLanguages });
  const parentIsReadOnly = (exec) => {
    // The turn MCP bridge puts the live agent on reviewAgent and uses a
    // cwd-only object for agent. Native tool calls already carry the live agent.
    const session = (exec?.reviewAgent ?? exec?.agent)?.session;
    return Boolean(session?.id && ctx.get?.('sandboxPolicy')?.resolve?.({ session })?.mode === 'read-only');
  };

  /** A one-shot dispatch's advisory lease owner: unique per run/batch item. */
  const scopeOwnerOf = (prefix) => `${prefix}-${randomUUID().slice(0, 12)}`;

  /**
   * The checkout scope a one-shot run must reserve: only a declared `files`
   * array takes a lease (`[]` deliberately means the whole checkout), and a
   * read-only run never takes one.
   */
  const runScopeOf = (task, exec, readOnly) => {
    if (readOnly || !Array.isArray(task?.files)) return null;
    return { root: cwdOf(task.cwd, exec), files: [...task.files] };
  };

  const scopeNameOf = (blocker) => blocker?.label || blocker?.ownerId || 'another team';
  const scopeReasonOf = (blocker) => `cross-team file scope is reserved by ${scopeNameOf(blocker)}`;

  /**
   * Check then take one lease. The two calls are synchronous, so no other
   * dispatch can slip between them; a `null` reservation is reported as a
   * blocker instead of starting unleased work.
   */
  function acquireRunScope(target, ownerId, label) {
    if (!target) return { ok: true };
    const blocker = fileLeases.blockedBy({ ...target, readOnly: false, excludeOwner: ownerId });
    if (blocker) return { ok: false, blocker };
    const lease = fileLeases.reserve({ ...target, ownerId, readOnly: false, label });
    return lease ? { ok: true } : { ok: false, blocker: null };
  }

  /** Release a one-shot lease and let workers queued behind it start. */
  function releaseRunScope(ownerId) {
    if (!ownerId) return false;
    let released = false;
    try { released = fileLeases.release(ownerId); } catch { /* advisory */ }
    if (released) workers?.notifyQueuedStarts?.();
    return released;
  }

  const beginReview = (exec) => typeof workers?.whenSettled === 'function'
    ? exec?.beginWorkerReview?.() ?? workerReviews?.begin(exec?.reviewAgent ?? exec?.agent) : null;

  function awaitReview(settled, worker, options) {
    if (settled && worker?.id) {
      settled.started?.(worker);
      void Promise.resolve(workers.whenSettled(worker.id, options)).then(settled, () => settled(null));
    } else settled?.(null);
  }

  async function runWorkerTool(run, args, exec) {
    const settled = args.wait === false ? beginReview(exec) : null;
    try {
      const worker = await run();
      awaitReview(settled, worker);
      // A created or resumed worker is dispatch progress for the team that owns
      // it; finish_team remains the only tool that can complete the team.
      if (worker?.id) markDispatched(dispatchScopeOf(exec, exec?.teamProfileId), 1);
      return JSON.stringify({ ok: worker?.status !== 'failed', worker });
    } catch (error) {
      settled?.(null);
      return JSON.stringify({ ok: false, error: messageOf(error) });
    }
  }

  /** A missing P5 manager only fails the tools that need it. */
  const need = (value, label) => {
    if (!value) throw new Error(`${label} are unavailable`);
    return value;
  };

  // Team snapshots (`src/team-state.js`) live in the store's `teams` section.
  // A caller that injects none still gets the finish tool over the same store.
  const teamSnapshots = teamState ?? createTeamState({ store, now });

  /**
   * Raise the scope's dispatch watermark after work was really created. A
   * snapshot write is advisory: a store without the `teams` section must never
   * turn a successful dispatch into a failed tool call.
   */
  const markDispatched = (scope, count = 1) => {
    const amount = Number(count);
    if (!Number.isFinite(amount) || amount <= 0) return;
    try {
      teamSnapshots.markDispatch?.(scope, { count: Math.trunc(amount) });
    } catch {
      // The watermark is advisory, like the snapshot itself.
    }
  };

  /**
   * A dispatch into a team whose current objective was already finished would
   * attach new work to a settled snapshot, so the dispatch tools refuse it and
   * point at a new objective. `interrupted` deliberately stays dispatchable:
   * it marks work lost by a restart, and continuing that work is the normal
   * use of the scope. Only `completed` is a one-way settlement.
   */
  const assertTeamOpenForDispatch = (scope) => {
    let team = null;
    try {
      team = teamSnapshots.getTeam?.(scope) ?? null;
    } catch {
      return;
    }
    if (team?.status === TEAM_STATUS.completed) {
      throw new Error(`${alreadyCompletedError(scope)}; start a new objective before dispatching more work.`);
    }
  };

  /** The worker manager as a data error instead of a TypeError when it is absent. */
  const workerManager = () => {
    if (!workers) throw new Error('workers are unavailable');
    return workers;
  };

  /**
   * One worker row for a scope decision. The store owns the row; an injected
   * manager may hold a row the store has not written, so its read-only lookup
   * is the fallback. A missing row is left for the manager to report as
   * unknown instead of inventing an existence oracle here.
   */
  const workerRowForScope = (id) => {
    if (typeof store.getWorker === 'function') {
      const row = store.getWorker(id);
      if (row) return row;
    }
    if (workers && typeof workers.read === 'function') {
      try { return workers.read(id); } catch { return null; }
    }
    return null;
  };

  /** Refuse a foreign worker with the same answer as an unknown id. */
  const assertWorkerScope = (id, exec, row = null) => {
    const caller = workerCallerScopeOf(exec);
    if (caller.legacy) return caller;
    const target = row ?? workerRowForScope(id);
    if (target && !workerVisibleToCaller(target, caller)) throw new Error('unknown worker');
    return caller;
  };

  /**
   * Checkpoint targets follow the same visibility rule as the other worker
   * tools. A foreign worker and a missing one answer identically, so the
   * refusal never reveals that another scope's worker exists. An unscoped
   * legacy host call keeps its historical behavior.
   */
  const assertCheckpointTarget = (id, exec) => {
    const caller = workerCallerScopeOf(exec);
    if (caller.legacy) return;
    const target = workerRowForScope(id);
    if (!target || !workerVisibleToCaller(target, caller)) throw new Error(`unknown worker: ${id}`);
  };

  /** Every row the caller may list; a legacy unscoped call keeps all rows. */
  const scopedWorkerRows = (exec) => {
    const manager = workerManager();
    if (typeof manager.list !== 'function') throw new Error('workers are unavailable');
    const rows = manager.list(60);
    const list = Array.isArray(rows) ? rows : [];
    const caller = workerCallerScopeOf(exec);
    return caller.legacy ? list : list.filter((row) => workerVisibleToCaller(row, caller));
  };

  /** Live, unused approval for one dedupe key (list is newest first). */
  const approvedFor = (queue, dedupeKey) => {
    const records = queue.list();
    if (!Array.isArray(records)) return null;
    return records.find((record) => record
      && record.status === 'approved'
      && record.usedAt === null
      && record.dedupeKey === dedupeKey) ?? null;
  };

  /**
   * Dispatch ledger for `agent_hub_run_parallel` idempotency: `(scope, key) →
   * outcome`. The store's optional `dispatches` section owns it when the store
   * accepts the section; otherwise it stays in this process for the life of the
   * registration (the same degrade-to-memory rule `src/subagents.js` uses).
   * Records written before scopes existed are read as `team:<teamProfileId>` or
   * `global`, so an existing store keeps its keys usable.
   */
  let dispatchMemory = [];
  const readDispatches = () => {
    if (store && typeof store.getSection === 'function') {
      try {
        const raw = store.getSection(DISPATCH_SECTION);
        if (Array.isArray(raw)) {
          dispatchMemory = raw
            .filter((record) => record && typeof record.key === 'string')
            .map((record) => ({ ...record, scope: dispatchRecordScope(record) }));
        }
      } catch {
        // No `dispatches` slot: keep the in-process ledger.
      }
    }
    return dispatchMemory;
  };
  /** Keep the earlier records, add this batch's outcomes, drop the oldest. */
  const recordDispatches = (units) => {
    const merged = new Map();
    for (const record of readDispatches()) {
      if (!record || typeof record.key !== 'string') continue;
      const scope = dispatchRecordScope(record);
      merged.set(dispatchLedgerKey(scope, record.key), { ...record, scope });
    }
    for (const unit of units) {
      if (unit.kind === 'reuse' && unit.backfillHash) {
        const scope = unit.ledgerScope ?? 'global';
        const target = dispatchLedgerKey(scope, unit.key);
        const existing = merged.get(target);
        if (existing && typeof existing.requestHash !== 'string') {
          merged.set(target, { ...existing, scope, requestHash: unit.requestHash });
        }
        continue;
      }
      // Only work that actually ran is a reusable (or replaceable) outcome,
      // except a durable persistent-worker batch: its rows are the outcome even
      // while they are still queued, so the same key answers with the same id.
      // A dependency-blocked or cross-team-queued one-shot unit never reached a
      // runner.
      if (unit.kind !== 'run' || unit.autoKey
        || (unit.neverStarted && !unit.persistentQueued)
        || (['pending', 'queued'].includes(unit.status) && !unit.persistentQueued)) continue;
      const scope = unit.ledgerScope ?? 'global';
      merged.set(dispatchLedgerKey(scope, unit.key), {
        scope,
        key: unit.key,
        id: unit.result?.id ?? null,
        name: unit.name,
        readOnly: unit.readOnly,
        approval: unit.approval,
        dependsOn: [...unit.dependsOn],
        status: unit.persistentQueued ? 'queued' : (unit.result ? (unit.result.ok ? 'done' : 'failed') : 'failed'),
        ok: unit.persistentQueued ? true : (unit.result ? Boolean(unit.result.ok) : false),
        error: unit.persistentQueued ? null : (unit.result ? unit.result.error ?? null : messageOf(unit.error)),
        attempts: unit.attempts,
        root: unit.root,
        replaces: unit.replaces,
        replacedBy: null,
        requestHash: unit.requestHash ?? null,
        ...(unit.teamProfileId === undefined ? {} : { teamProfileId: unit.teamProfileId }),
        at: now(),
        result: unit.result
          ? {
            ...unit.result,
            output: typeof unit.result.output === 'string'
              ? unit.result.output.slice(0, DISPATCH_RESULT_CHARS)
              : '',
          }
          : null,
      });
      if (unit.replaces) {
        if (unit.persistentQueued) {
          const target = [...merged].find(([, record]) => record.scope === scope && record.id === unit.replaces);
          if (target) merged.set(target[0], { ...target[1], replacedBy: unit.key });
          continue;
        }
        // Mark the exact record the retry replaced; fall back to the first key
        // match for a legacy record without a stored scope.
        let targetKey = unit.replacesScope
          ? dispatchLedgerKey(unit.replacesScope, unit.replaces)
          : null;
        if (!targetKey || !merged.has(targetKey)) {
          targetKey = [...merged.keys()].find((candidate) => merged.get(candidate).key === unit.replaces) ?? null;
        }
        if (targetKey) merged.set(targetKey, { ...merged.get(targetKey), replacedBy: unit.key });
      }
    }
    const kept = [...merged.values()].slice(-DISPATCH_MAX_RECORDS);
    dispatchMemory = kept;
    if (store && typeof store.setSection === 'function') {
      try {
        store.setSection(DISPATCH_SECTION, JSON.parse(JSON.stringify(kept)));
      } catch {
        // A store without the section keeps the ledger in memory, as documented.
      }
    }
    return kept;
  };

  register({
    name: 'agent_hub_agents',
    description: 'List external CLI agents known to Agent Hub: install state, version, adapters, the default agent/model, and the active architect/worker setup.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        refresh: { type: 'boolean', description: 'Probe PATH and --version again instead of using the 6h cache.' },
      },
    },
    output: textOutput,
    async execute(args = {}) {
      const snapshot = await detector.snapshot({ force: Boolean(args.refresh) });
      const state = store.get();
      return JSON.stringify({
        ok: true,
        defaults: state.defaults,
        activeProfileId: state.activeProfileId,
        teamEnabled: teamEnabledOf(state),
        activeProfile: publicProfile(state),
        profiles: state.profiles.map((profile) => ({ id: profile.id, name: profile.name })),
        agents: CATALOG.map((entry) => publicAgent(entry, snapshot[entry.id])),
        providers: providerRows(state, secrets, snapshot),
        routing: state.routing,
        accounts: accounts?.state?.() ?? { accounts: [], active: {}, pools: {}, runs: [] },
        workers: workers?.list?.(30) ?? [],
      });
    },
  });

  register({
    name: 'agent_hub_run',
    description: 'Send one self-contained task to an external CLI agent (Claude Code, Codex, OpenCode, Pi, ZCode, Grok or DeepSeek) and return its final answer. The worker cannot see this conversation, so include paths, requirements and acceptance checks in the prompt.\n使用时机：单次、一次性、无需后续追问的委派，拿到结果即可收尾；需要多轮追问、保留会话或续跑时改用 agent_hub_worker_start。\n反例：不要用它做需要多轮追问或续跑的长期工作，也不要并行铺开互不依赖的多件任务——那用 agent_hub_run_parallel。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['prompt'],
      properties: {
        agent: { type: 'string', description: 'Catalog id. Omit agent, model and provider_id to use Panda Router when available.' },
        prompt: { type: 'string', description: 'Complete task for the worker, including files and checks.' },
        model: { type: 'string', description: 'Model id, "auto" to route the task, or "default" to use the chosen CLI model.' },
        effort: EFFORT_PROPERTY,
        approval: RUN_APPROVAL_PROPERTY,
        readOnly: RUN_READ_ONLY_PROPERTY,
        provider_id: { type: 'string', description: 'Provider row from Settings → Providers (e.g. glm or mimo for Claude Code); it must belong to the chosen agent, otherwise it is ignored.' },
        route_mode: { type: 'string', enum: ['balanced', 'cheapest', 'quality'], description: 'Routing mode for this assignment when routed. Omit to use Settings.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Optional write scope, used to estimate difficulty.' },
        cwd: { type: 'string', description: 'Working directory; defaults to the current session cwd.' },
        timeout_seconds: { type: 'number', description: 'Hard timeout, 1..1800 seconds; default 600.' },
      },
    },
    output: textOutput,
    async execute(args = {}, exec) {
      const ownerId = scopeOwnerOf('run');
      let reserved = false;
      try {
        const task = { ...args };
        if (args.files !== undefined && args.files !== null) task.files = filesOf(args.files);
        const approval = requestedRunApproval(task, parentIsReadOnly(exec)) ?? 'full';
        // One-shot writes are short-lived but still cross-team: another lead's
        // worker may already own the same checkout scope.
        const target = runScopeOf(task, exec, approval === 'plan');
        if (target) {
          const acquired = acquireRunScope(target, ownerId, preview(task.prompt));
          if (!acquired.ok) {
            return JSON.stringify({
              ok: false,
              error: acquired.blocker
                ? scopeReasonOf(acquired.blocker)
                : 'cross-team file scope is already reserved',
              ...(acquired.blocker ? {
                blockedBy: {
                  ownerId: acquired.blocker.ownerId,
                  root: acquired.blocker.root,
                  files: acquired.blocker.files,
                },
              } : {}),
            });
          }
          reserved = true;
        }
        return JSON.stringify(await executeTask(task, runDeps(exec), { approval }));
      } catch (error) {
        return JSON.stringify({ ok: false, error: messageOf(error), ...routeDiagnosticFields(error) });
      } finally {
        if (reserved) releaseRunScope(ownerId);
      }
    },
  });

  register({
    name: 'agent_hub_run_parallel',
    description: 'Dispatch independent external CLI assignments as one parallel batch (bounded waves, then it returns every result). Items with dependsOn start only after their dependency settled; writable items need disjoint file scopes while readOnly ones may overlap. A repeated key returns the earlier worker instead of running again, and replaces re-runs one that failed (at most 2 retries). One failed worker does not reject the batch.\n使用时机：同步等待 ≥ 2 个互不依赖的一次性结果；重叠写作用域用 dependsOn 串行。\n反例：单文件小改用 agent_hub_run；支持持久会话的长批次用 agent_hub_worker_dispatch。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['tasks'],
      properties: {
        tasks: {
          type: 'array',
          minItems: 1,
          maxItems: 24,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['prompt'],
            properties: {
              key: { type: 'string', description: 'Stable id for this assignment (≤80 of a-z A-Z 0-9 - _). A repeated key returns the earlier worker; omit it for a one-off item.' },
              name: { type: 'string', description: 'Short label for this assignment, at most 80 characters; defaults to the prompt preview.' },
              agent: { type: 'string' },
              prompt: { type: 'string' },
              model: { type: 'string' },
              effort: EFFORT_PROPERTY,
              provider_id: { type: 'string', description: 'Provider row from Settings → Providers (e.g. glm or mimo for Claude Code); it must belong to the chosen agent, otherwise it is ignored.' },
              route_mode: { type: 'string', enum: ['balanced', 'cheapest', 'quality'] },
              files: { type: 'array', items: { type: 'string' }, description: 'Write scope. Two writable items may not overlap; [] reserves the whole checkout; readOnly items may overlap.' },
              approval: RUN_APPROVAL_PROPERTY,
              readOnly: RUN_READ_ONLY_PROPERTY,
              dependsOn: { type: 'array', items: { type: 'string' }, description: 'Keys of earlier items in this batch (a key from an earlier call also works); this item starts once they finished.' },
              replaces: { type: 'string', description: 'Key of an earlier assignment whose turn failed, to re-run as a replacement; at most 2 retries per assignment, then it is reported failed.' },
              replaceReason: { type: 'string', description: 'The check the replaced worker failed.' },
              cwd: { type: 'string' },
              timeout_seconds: { type: 'number' },
            },
          },
        },
        max_concurrency: { type: 'number', description: '1..8; defaults to the active profile (unlimited means 8).' },
      },
    },
    output: textOutput,
    async execute(args = {}, exec) {
      const startedAt = now();
      try {
        if (!Array.isArray(args.tasks) || args.tasks.length === 0) throw new Error('tasks must be a non-empty array');
        if (args.tasks.length > 24) throw new Error('at most 24 tasks per batch');
        const state = resolveTeamScope(store.get(), exec?.teamProfileId).state;
        const teamProfileId = exec?.teamProfileId !== undefined ? exec.teamProfileId : namedTeamOf(state)?.id;
        const limit = concurrentLimit(args, state);
        const ledgerScope = dispatchScopeOf(exec, teamProfileId);
        assertTeamOpenForDispatch(ledgerScope);
        const ledger = readDispatches();
        const plan = planDispatch(args.tasks, ledger, parentIsReadOnly(exec), teamProfileId, ledgerScope);
        const { units, slots, records } = plan;
        for (const unit of units) {
          if (unit.kind === 'run') unit.scopeOwnerId = scopeOwnerOf('batch');
        }
        const conflict = scopeConflict(units);
        if (conflict) {
          throw new Error(`write scopes of keys ${JSON.stringify(conflict.a)} and ${JSON.stringify(conflict.b)} overlap; use disjoint files or mark one readOnly`);
        }
        // The old blocking call keeps its exact error path: a rejection escaped
        // the batch before, and it still does for a batch that uses no new field.
        const legacy = !args.tasks.some((task) => task && (
          (typeof task.key === 'string' && task.key.trim().length > 0)
          || Array.isArray(task.dependsOn) || task.replaces !== undefined
        ));
        /**
         * Where a failed run of `unit` is restaffed (`fail_over`): the failed model and the
         * first healthy model of the pool on another harness that is the same one's
         * (`same_model_alternatives`), while the assignment has attempts left. Null when there
         * is none: a stop says nothing about the model, and without model health nothing is
         * known about the other harnesses.
         */
        const failOverTarget = (unit, result) => {
          if (!health || result.ok !== false || result.cancelled === true || unit.attempts >= DISPATCH_MAX_ATTEMPTS) return null;
          if (typeof result.agent !== 'string' || typeof result.model !== 'string') return null;
          const context = { state: resolveTeamScope(store.get(), unit.teamProfileId).state, detection: routeDetectionCached(detector, executableOverride), secrets };
          const pool = routingPool({ ...context, teamProfileId: unit.teamProfileId, includeRosterSelection: true });
          const failed = pool.find((entry) => entry.provider === result.agent && entry.model === result.model)
            ?? { provider: result.agent, model: result.model, name: result.model };
          const next = sameModelAlternatives(store.getModelHealth(), failed, pool, { resolveCard })[0];
          return next ? { failed, next } : null;
        };
        await runDispatchWaves(units, records, limit, async (unit) => {
          const unitExec = unit.teamProfileId === exec?.teamProfileId
            ? exec
            : { ...exec, teamProfileId: unit.teamProfileId };
          try {
            let result = await executeTask(unit.runTask, runDeps(unitExec), { failed: unit.failed, approval: unit.approval });
            // `architect.rs::fail_over` (`:2665-2705`): a run that failed on its harness is restaffed
            // on another healthy harness of the pool that offers the same model, while attempts remain.
            const restaff = failOverTarget(unit, result);
            if (restaff) {
              unit.attempts += 1;
              const again = await executeTask(
                {
                  ...unit.runTask,
                  agent: restaff.next.provider,
                  model: restaff.next.model,
                  ...(Object.hasOwn(restaff.next, 'rosterProviderId')
                    ? { rosterProviderId: restaff.next.rosterProviderId } : {}),
                },
                runDeps(unitExec),
                { approval: unit.approval },
              );
              // The reference's note (`:2690`): what failed where and why, and where it was retried.
              const first = String(result.error ?? 'the run failed').slice(0, 200);
              result = {
                ...again,
                failover: `Failover: ${restaff.failed.name} via ${restaff.failed.provider} failed (${first}); retried on ${restaff.next.provider}.`.slice(0, 1024),
              };
            }
            return { ...result, key: unit.key, name: unit.name, readOnly: unit.readOnly, dependsOn: [...unit.dependsOn] };
          } finally {
            // Every path, including a thrown runner or a restaff failure,
            // returns the advisory cross-team lease.
            if (unit.scopeReserved) {
              unit.scopeReserved = false;
              releaseRunScope(unit.scopeOwnerId);
            }
          }
        }, (unit) => {
          // The batch's disjoint-scope rule is checked above; this is the
          // cross-team gate. A held scope does not fail the item: it stays
          // queued/pending with its reason and never takes a runner slot.
          const target = runScopeOf(unit.runTask, exec, unit.readOnly);
          if (!target) return null;
          const acquired = acquireRunScope(target, unit.scopeOwnerId, unit.key);
          if (acquired.ok) {
            unit.scopeReserved = true;
            return null;
          }
          return acquired.blocker
            ? scopeReasonOf(acquired.blocker)
            : 'cross-team file scope is already reserved';
        });
        const thrown = units.find((unit) => unit.error);
        if (legacy && thrown) throw thrown.error;
        const results = [];
        for (const slot of slots) {
          if (slot.unit.result) results.push(slot.unit.result);
        }
        const failed = units
          .filter((unit) => unit.kind === 'run' && unit.status === 'failed')
          .map((unit) => ({
            key: unit.key,
            id: unit.result?.id ?? null,
            error: unit.result ? unit.result.error ?? 'worker failed' : messageOf(unit.error),
            ...routeDiagnosticFields(unit.error),
          }));
        const pending = units
          .filter((unit) => unit.status === 'pending' || unit.status === 'queued')
          .map((unit) => ({ key: unit.key, reason: unit.reason }));
        // A repeated key is reported either as a duplicate of this batch or as the
        // worker an earlier call already returned (`architect.rs` 1883-1895).
        const duplicates = plan.duplicates
          .slice()
          .sort((a, b) => a.index - b.index)
          .map((entry) => ({
            key: entry.key,
            id: entry.unit.result?.id ?? entry.unit.recordId ?? null,
            status: entry.unit.kind === 'reuse' ? entry.unit.status : 'duplicate',
          }));
        recordDispatches(units);
        // Every assignment that actually ran is a new unit of work, including
        // one whose turn failed: the lead still has to settle or replace it.
        markDispatched(ledgerScope, units.filter((unit) => unit.kind === 'run'
          && !unit.neverStarted && !['pending', 'queued'].includes(unit.status)).length);
        return JSON.stringify({
          ok: units.every((unit) => (unit.kind === 'reuse' ? unit.status === 'done' : unit.result?.ok === true))
            && pending.length === 0,
          maxConcurrency: limit,
          elapsedMs: now() - startedAt,
          results,
          duplicates,
          failed,
          pending,
        });
      } catch (error) {
        return JSON.stringify({ ok: false, error: messageOf(error), ...routeDiagnosticFields(error) });
      }
    },
  });

  register({
    name: 'agent_hub_route_models',
    description: 'Preview Panda Router for tasks: pick, alternatives (P = success, cost), ladder, difficulty. failed: models that already failed a task, oldest first; the router steps past them, never down to them. Use model "auto" in agent_hub_run or agent_hub_run_parallel to apply a pick.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['tasks'],
      properties: {
        tasks: {
          type: 'array',
          minItems: 1,
          maxItems: 10,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['text'],
            properties: {
              text: { type: 'string' },
              files: { type: 'integer' },
              failed: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['provider', 'model'],
                  properties: { provider: { type: 'string' }, model: { type: 'string' } },
                },
              },
            },
          },
        },
        mode: { type: 'string', enum: ['balanced', 'cheapest', 'quality'] },
      },
    },
    output: textOutput,
    async execute(args = {}, exec) {
      try {
        // `routing.rs::route_request` (`:332-355`): the pool, the jobs and the mode of the call.
        if (!Array.isArray(args.tasks) || args.tasks.length === 0) throw new Error('Route at least one task.');
        if (args.tasks.length > 10) throw new Error('at most 10 tasks per preview');
        const scope = resolveTeamScope(store.get(), exec?.teamProfileId);
        assertRouteTeamRosterEnabled(scope);
        const { state } = scope;
        const detection = await routeDetectionSnapshot(detector, executableOverride);
        // Same context as a team dispatch, so the preview shows the pick a worker would get.
        const languages = typeof repoLanguages === 'function'
          ? await repoLanguages(cwdOf(undefined, exec)).catch(() => [])
          : [];
        const routes = args.tasks.map((task) => {
          if (!task || typeof task !== 'object') throw new Error('each task must be an object');
          const text = String(task.text ?? '');
          if (text.trim().length === 0 || text.includes('\0')) throw new Error('Task text must be nonempty text.');
          return routeTask({ state, text, files: task.files, failed: task.failed, languages, detection, secrets, mode: args.mode });
        });
        // `routing.rs::route_models` (`:409-415`): routing off is an error that says what to do.
        const off = routes.find((route) => route.off);
        if (off) return JSON.stringify({ ok: false, off: true, error: `${off.error} Choose models yourself.` });
        const refused = routes.find((route) => !route.ok);
        if (refused) return JSON.stringify({ ok: false, error: refused.error, ...routeDiagnosticFields(refused) });
        return JSON.stringify({ ok: true, mode: routes[0].mode, ...routeSummary(teamOf(state), routes), routes });
      } catch (error) {
        return JSON.stringify({ ok: false, error: messageOf(error), ...routeDiagnosticFields(error) });
      }
    },
  });

  register({
    name: 'agent_hub_worker_start',
    description: 'Start a persistent CLI worker for Claude Code, Codex, OpenCode, Pi or ZCode. The worker keeps its native session id; agent_hub_worker_followup continues the same conversation. With wait:false, a team conversation can receive a review turn after the workers settle. Use agent_hub_worker_read to inspect a specific worker.\n使用时机：需要多轮追问、保留上下文或可续跑的长期工作用它；先 wait:false 立即拿 worker id，再用 agent_hub_worker_read 看进展和结果。\n反例：不要用它做一次性、无需保留会话的委派（用 agent_hub_run），也不要用 shell 起嵌套 CLI 冒充 worker——面板看不到。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['prompt'],
      properties: {
        agent: { type: 'string', description: 'CLI agent id; defaults to the configured default agent.' },
        prompt: { type: 'string', description: 'First self-contained assignment.' },
        model: { type: 'string' },
        effort: EFFORT_PROPERTY,
        provider_id: { type: 'string', description: 'Provider row from Settings → Providers (e.g. glm or mimo for Claude Code); it must belong to the chosen agent, otherwise it is ignored.' },
        name: { type: 'string', description: 'Worker display name.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Advisory relative file or directory scope. Empty means the whole checkout.' },
        read_only: { type: 'boolean', description: 'Use the CLI read-only mode for this worker.' },
        cwd: { type: 'string' },
        timeout_seconds: { type: 'number' },
        wait: { type: 'boolean', description: 'Wait for this turn (default true) or return as soon as it starts.' },
      },
    },
    output: textOutput,
    async execute(args = {}, exec) {
      return runWorkerTool(() => {
        assertTeamOpenForDispatch(dispatchScopeOf(exec, exec?.teamProfileId));
        const harness = getAgent(args.agent ?? store.get().defaults.agent)?.id;
        const effort = effortOf(harness, args.effort);
        return workers.start({
          ...args,
          providerId: providerIdOf(args),
          effort,
          timeoutSeconds: args.timeout_seconds,
          readOnly: args.read_only,
          leadSessionId: undefined,
          architectScope: undefined,
          exec,
        });
      }, args, exec);
    },
  });

  register({
    name: 'agent_hub_worker_dispatch',
    description: 'Create a batch of durable persistent CLI workers without blocking: each assignment is validated and stored queued, this returns their worker ids immediately, and the resident scheduler launches them when dependencies, team slots and file scopes allow. A repeated key with the same content returns the earlier worker ids; different content is refused. replaces abandons one existing worker and records why. Lead/architect only; a worker call is refused.\n使用时机：支持持久会话的团队批量任务或长任务默认用它，只读设 read_only。立即返回 workerIds；调度泵根据 dependsOn、槽位和作用域启动。\n反例：短时同步结果用 agent_hub_run 或 agent_hub_run_parallel。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['assignments'],
      properties: {
        assignments: {
          type: 'array',
          minItems: 1,
          maxItems: 24,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['key', 'prompt'],
            properties: {
              key: { type: 'string', description: 'Stable id for this assignment (≤80 of a-z A-Z 0-9 - _). A repeated key with the same content returns the earlier worker.' },
              name: { type: 'string', description: 'Short label for this worker, at most 80 characters; defaults to the prompt preview.' },
              prompt: { type: 'string', description: 'Complete self-contained assignment for the worker.' },
              agent: { type: 'string', description: 'CLI agent id; defaults to the configured default agent.' },
              model: { type: 'string' },
              effort: EFFORT_PROPERTY,
              provider_id: { type: 'string', description: 'Provider row from Settings → Providers (e.g. glm or mimo for Claude Code); it must belong to the chosen agent, otherwise it is ignored.' },
              profileId: { type: 'string', description: 'Team setup for this worker; must match the current team when the caller is bound to one.' },
              files: { type: 'array', items: { type: 'string' }, description: 'Advisory write scope. Queued workers with overlapping scopes start one at a time.' },
              read_only: { type: 'boolean', description: 'Run the worker in read-only plan mode.' },
              dependsOn: { type: 'array', items: { type: 'string' }, description: 'Earlier keys in this batch or worker ids in the same scope. A failed/cancelled dependency fails this worker.' },
              replaces: { type: 'string', description: 'Id of a failed worker or one whose result failed review, in the same scope. At most two replacements in the chain.' },
              replaceReason: { type: 'string', description: 'Why the replaced worker is abandoned.' },
              cwd: { type: 'string', description: 'Working directory; defaults to the current session cwd.' },
              timeout_seconds: { type: 'number', description: 'Per-turn timeout, 1..1800 seconds; default 600.' },
            },
          },
        },
      },
    },
    output: textOutput,
    async execute(args = {}, exec) {
      const created = [];
      // Queue admission spans asynchronous worker preparation. Serialize it
      // per store so repeated keys see the first batch's committed ledger.
      const previous = workerDispatchQueues.get(store);
      const turn = Promise.withResolvers();
      workerDispatchQueues.set(store, turn.promise);
      try {
        await previous;
        // The worker bridge does not list this tool; the check still covers a
        // worker that reaches the host registry directly.
        if (exec?.worker) {
          throw new Error('Only the architect/lead can dispatch persistent workers; a worker cannot dispatch more workers.');
        }
        const hasBatchQueue = typeof workers?.createQueuedBatch === 'function';
        if (typeof workers?.pumpQueued !== 'function' || (!hasBatchQueue && typeof workers.createQueued !== 'function')) {
          throw new Error('persistent worker dispatch is unavailable');
        }
        if (!Array.isArray(args.assignments) || args.assignments.length === 0) {
          throw new Error('assignments must be a non-empty array');
        }
        if (args.assignments.length > 24) throw new Error('at most 24 assignments per batch');
        const lead = exec?.reviewAgent ?? exec?.agent;
        const leadSessionId = lead?.session?.id || lead?.id;
        const defaultTeam = exec?.teamProfileId === undefined ? namedTeamOf(store.get())?.id : exec.teamProfileId;
        const resolvesTeam = typeof workers.queuedTeamProfileId === 'function';
        const teamFor = (profileId) => resolvesTeam ? workers.queuedTeamProfileId({ profileId, leadSessionId, exec })
          : profileId ?? defaultTeam;
        const trustedTeam = exec?.teamProfileId !== undefined || (resolvesTeam && leadSessionId) ? teamFor() : undefined;
        const assignments = args.assignments.map((task, index) => normalizeQueuedAssignment(task, index, { store }));
        if (trustedTeam !== undefined) {
          const foreign = assignments.find((assignment) => assignment.profileId && assignment.profileId !== trustedTeam);
          if (foreign) {
            throw new Error(`profileId ${JSON.stringify(foreign.profileId)} does not match the current team setup.`);
          }
        }
        const records = new Map();
        for (const record of readDispatches()) {
          if (!record || typeof record.key !== 'string') continue;
          records.set(dispatchLedgerKey(dispatchRecordScope(record), record.key), record);
        }
        const batchScopes = new Set();
        const replacementIds = new Set();
        const legacyScope = dispatchScopeOf(exec, exec?.teamProfileId);
        // Validate the whole batch before creating one row, so a bad later
        // assignment never leaves a half-created dispatch behind.
        const plans = [];
        const byKey = new Map();
        for (let index = 0; index < assignments.length; index += 1) {
          const assignment = assignments[index];
          const earlier = byKey.get(assignment.key);
          if (earlier) {
            if (earlier.requestHash !== assignment.requestHash) {
              throw new Error('idempotency key was already used with different arguments.');
            }
            plans.push({ index, key: assignment.key, unit: earlier, duplicate: true });
            continue;
          }
          const teamProfileId = trustedTeam === undefined ? teamFor(assignment.profileId) : trustedTeam;
          const ledgerScope = dispatchScopeOf(exec, teamProfileId);
          if (!batchScopes.has(ledgerScope)) {
            assertTeamOpenForDispatch(ledgerScope);
            batchScopes.add(ledgerScope);
          }
          const legacy = records.get(dispatchLedgerKey(legacyScope, assignment.key));
          const known = records.get(dispatchLedgerKey(ledgerScope, assignment.key))
            ?? (legacy?.result?.queued === true && workerScopeOf(store.getWorker(legacy.id)) === ledgerScope ? legacy : null);
          if (known) {
            if (typeof known.requestHash === 'string' && known.requestHash !== assignment.requestHash) {
              throw new Error('idempotency key was already used with different arguments.');
            }
            const id = typeof known.id === 'string' && known.id.length > 0
              ? known.id
              : (typeof known.workerId === 'string' && known.workerId.length > 0 ? known.workerId : null);
            if (!id) throw new Error(`dispatch key ${JSON.stringify(assignment.key)} has no worker id to reuse`);
            const unit = {
              kind: 'reuse',
              key: assignment.key,
              id,
              requestHash: typeof known.requestHash === 'string' ? known.requestHash : assignment.requestHash,
              backfillHash: typeof known.requestHash !== 'string',
              ledgerScope,
            };
            byKey.set(assignment.key, unit);
            plans.push({ index, key: assignment.key, unit });
            continue;
          }
          const dependsOn = [];
          const dependsOnKeys = [];
          for (const dep of assignment.dependsOn) {
            const earlierUnit = byKey.get(dep);
            const dependency = earlierUnit?.kind === 'new' ? null : store.getWorker(earlierUnit?.id ?? dep);
            if (earlierUnit?.kind !== 'new' && !dependency) {
              throw new Error(`unknown dependsOn ${JSON.stringify(dep)}; name an earlier key in this batch or an existing worker id`);
            }
            const dependencyScope = dependency ? (workerScopeOf(dependency) ?? 'global') : earlierUnit.ledgerScope;
            if (dependencyScope !== ledgerScope) {
              throw new Error(`dependsOn ${JSON.stringify(dep)} must belong to the same dispatch scope`);
            }
            if (dependency) dependsOn.push(dependency.id);
            else dependsOnKeys.push(earlierUnit.key);
          }
          let replaced = null;
          let attempts = 1;
          if (assignment.replaces) {
            replaced = store.getWorker(assignment.replaces);
            if (!replaced) {
              throw new Error(`replaces must name an existing worker; ${JSON.stringify(assignment.replaces)} is unknown`);
            }
            if ((workerScopeOf(replaced) ?? 'global') !== ledgerScope) {
              throw new Error(`replaces ${JSON.stringify(replaced.id)} must belong to the same dispatch scope`);
            }
            if (replaced.abandoned || replacementIds.has(replaced.id) || !['idle', 'failed'].includes(replaced.status)
              || workers.hasRunningTurn?.(replaced)) {
              throw new Error(`replaces ${JSON.stringify(replaced.id)} must be a settled, non-abandoned worker`);
            }
            attempts = (Number(replaced.attempt) || 1) + 1;
            if (attempts > DISPATCH_MAX_ATTEMPTS) {
              throw new Error('This assignment has no replacements left (the first try and 2 retries).');
            }
            replacementIds.add(replaced.id);
          }
          const previousRecord = replaced && [...records.values()].find((record) => record.id === replaced.id
            && dispatchRecordScope(record) === ledgerScope);
          const root = previousRecord?.root ?? replaced?.id ?? assignment.key;
          const unit = { kind: 'new', ...assignment, dependsOn, dependsOnKeys, replaced, attempts, root, ledgerScope, teamProfileId,
            readOnly: assignment.readOnly || replaced?.approval === 'plan' || replaced?.readOnly === true };
          byKey.set(assignment.key, unit);
          plans.push({ index, key: assignment.key, unit });
        }
        const units = [...byKey.values()];
        const newUnits = units.filter((unit) => unit.kind === 'new');
        if (!hasBatchQueue && newUnits.length > 1) throw new Error('atomic persistent worker dispatch is unavailable');
        if (newUnits.length > 0) {
          const specs = newUnits.map((unit) => ({
            key: unit.key,
            name: unit.name,
            prompt: unit.prompt,
            agent: unit.agent,
            model: unit.model,
            effort: unit.effort,
            providerId: unit.providerId,
            profileId: unit.teamProfileId,
            cwd: unit.cwd,
            timeoutSeconds: unit.timeout_seconds,
            files: unit.files,
            readOnly: unit.readOnly,
            dependsOn: unit.dependsOn,
            dependsOnKeys: unit.dependsOnKeys,
            attempt: unit.replaced ? unit.attempts : undefined,
            leadSessionId,
            exec,
          }));
          // Legacy injected managers can admit a single worker. Multiple
          // workers must be prepared and made visible to the pump together.
          const rows = hasBatchQueue ? await workers.createQueuedBatch(specs) : [await workers.createQueued(specs[0])];
          if (Array.isArray(rows)) created.push(...rows.filter((row) => typeof row?.id === 'string' && row.id.length > 0));
          if (!Array.isArray(rows) || rows.length !== specs.length || created.length !== specs.length
            || new Set(created.map(({ id }) => id)).size !== specs.length) {
            throw new Error('The worker queue returned invalid batch rows.');
          }
          for (let index = 0; index < newUnits.length; index += 1) {
            const unit = newUnits[index];
            const worker = created[index];
            if ((workerScopeOf(worker) ?? 'global') !== unit.ledgerScope) {
              throw new Error('The worker was created in a different dispatch scope.');
            }
            unit.id = worker.id;
            unit.worker = worker;
          }
          for (const unit of newUnits) {
            unit.dependsOn = [...new Set([...unit.dependsOn, ...unit.dependsOnKeys.map((key) => byKey.get(key).id)])];
          }
        }
        const workerIds = plans.map(({ unit }) => unit.id);
        const duplicates = plans.flatMap(({ index, key, unit, duplicate }) => (duplicate || unit.kind === 'reuse'
          ? [{ index, key, id: unit.id }] : []));
        // Abandon replacements only after every new row exists: a bad later
        // assignment must not stop the old worker for nothing.
        for (const unit of units) {
          if (unit.kind !== 'new' || !unit.replaced) continue;
          const target = unit.replaced;
          const before = Number(target.resultRevision) || 0;
          try { workers.cancel?.(target.id); } catch { /* the row is overwritten below */ }
          const current = store.getWorker(target.id) ?? target;
          store.updateWorker(target.id, {
            status: 'cancelled',
            abandoned: true,
            error: unit.replaceReason || `replaced by ${unit.key}`,
            queuedStart: null,
            resultRevision: Math.max(before + 1, Number(current.resultRevision) || 0),
            updatedAt: now(),
          });
        }
        // Record the queued rows as this dispatch's outcome. A duplicate of an
        // earlier call keeps the earlier ledger record; only new rows are
        // written, and each one is immediately reusable by (scope, key).
        for (const unit of units) {
          if (unit.kind !== 'new') continue;
          unit.kind = 'run';
          unit.status = 'queued';
          unit.persistentQueued = true;
          unit.result = { id: unit.worker.id, ok: true, queued: true };
          unit.neverStarted = false;
          unit.attempts = Number(unit.worker.attempt) || unit.attempts;
          unit.replaces = unit.replaced?.id ?? null;
          unit.approval = unit.readOnly ? 'plan' : 'ask';
          unit.order = 0;
          unit.autoKey = false;
        }
        recordDispatches(units);
        for (const scope of batchScopes) {
          markDispatched(scope, units.filter((unit) => unit.kind === 'run' && unit.ledgerScope === scope).length);
        }
        for (const worker of created) {
          try { awaitReview(beginReview(exec), worker, { includeQueued: true }); }
          catch { /* A review registration failure does not undo dispatch. */ }
        }
        // Best effort: a persisted queued row is the source of truth, so a
        // failing drain only means the next resident tick launches it.
        let pump = null;
        for (const scope of batchScopes) {
          try {
            const drained = workers.pumpQueued({ scope });
            if (drained && typeof drained === 'object') {
              pump ??= { started: [], queued: 0 };
              if (Array.isArray(drained.started)) pump.started.push(...drained.started);
              if (Array.isArray(drained.queued)) pump.queued += drained.queued.length;
            }
          } catch {
            // The dispatch already succeeded; the queue survives the failure.
          }
        }
        return JSON.stringify({
          ok: true,
          workerIds,
          queued: true,
          duplicates,
          ...(pump ? { pump } : {}),
        });
      } catch (error) {
        // Atomic admission frees the caller from rolling back preparation. If
        // publishing the ledger fails after admission, cancel the returned rows.
        for (const worker of created) {
          try { workers.cancel?.(worker.id); } catch { /* overwritten below */ }
          try {
            store.updateWorker(worker.id, {
              status: 'cancelled',
              abandoned: true,
              error: 'The dispatch batch was refused; this worker never started.',
              queuedStart: null,
              queueReason: null,
            });
          } catch {
            // The store is already gone; the row cannot be used anyway.
          }
        }
        return JSON.stringify({ ok: false, error: messageOf(error) });
      } finally {
        turn.resolve();
        if (workerDispatchQueues.get(store) === turn.promise) workerDispatchQueues.delete(store);
      }
    },
  });

  register({
    name: 'agent_hub_worker_followup',
    description: 'Send another turn to an existing persistent CLI worker, resuming its native conversation (claude --resume / codex exec resume / opencode --session / pi --session-id / zcode --resume). Each resume is a new attempt; files and read_only inherit the worker unless given. A repeated key with the same content returns the earlier turn.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'prompt'],
      properties: {
        id: { type: 'string' },
        prompt: { type: 'string' },
        key: { type: 'string', description: 'Optional idempotency key. Repeating the same prompt, timeout, files and read_only with this key returns the earlier turn instead of queueing another.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Advisory write scope for this turn; omitted inherits the worker scope.' },
        read_only: { type: 'boolean', description: 'Run this turn read-only; omitted inherits the worker mode.' },
        timeout_seconds: { type: 'number' },
        wait: { type: 'boolean' },
      },
    },
    output: textOutput,
    async execute(args = {}, exec) {
      return runWorkerTool(() => {
        const manager = workerManager();
        const id = requiredId(args);
        assertWorkerScope(id, exec);
        const { read_only, ...rest } = args;
        return manager.followup({
          ...rest,
          id,
          readOnly: read_only,
          timeoutSeconds: args.timeout_seconds,
        });
      }, args, exec);
    },
  });

  register({
    name: 'agent_hub_worker_read',
    description: 'Read one persistent CLI worker: status, native session id, turns, and a character-paged window of its transcript plus current live output. Pass checkpoint:true to include the full saved checkpoint.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string' },
        offset: { type: 'integer', minimum: 0, default: 0, description: 'Character offset into the merged transcript/live output (default 0).' },
        limit: { type: 'integer', minimum: 1, maximum: WORKER_READ_MAX_LIMIT, default: WORKER_READ_DEFAULT_LIMIT, description: 'Maximum characters to return (default 24576, cap 65536).' },
        checkpoint: { type: 'boolean', default: false, description: 'Include the worker checkpoint in full (summary, next, blocker, key, at).' },
      },
    },
    output: textOutput,
    async execute(args = {}, exec) {
      try {
        const manager = workerManager();
        const id = requiredId(args);
        const worker = manager.read(id);
        if (!worker) throw new Error('unknown worker');
        assertWorkerScope(id, exec, worker);
        const offset = pageOffsetOf(args.offset, 0);
        const limit = pageLimitOf(args.limit, WORKER_READ_DEFAULT_LIMIT, WORKER_READ_MAX_LIMIT);
        if (args.checkpoint !== undefined && typeof args.checkpoint !== 'boolean') {
          throw new Error('checkpoint must be a boolean');
        }
        const wantCheckpoint = args.checkpoint === true;
        const page = workerReadPage(worker, { offset, limit, checkpoint: wantCheckpoint });
        return JSON.stringify({
          ok: true,
          worker: page.worker,
          text: page.text,
          nextOffset: page.nextOffset,
          truncated: page.truncated,
          ...(wantCheckpoint ? { checkpoint: page.checkpoint } : {}),
        });
      } catch (error) {
        return JSON.stringify({ ok: false, error: messageOf(error) });
      }
    },
  });

  register({
    name: 'agent_hub_worker_list',
    description: 'List persistent CLI workers with status, agent/model, turns and retry/queue metadata. Paged (offset/limit); heavy fields are opt-in through include.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        offset: { type: 'integer', minimum: 0, default: 0, description: 'Worker index to start from (default 0).' },
        limit: { type: 'integer', minimum: 1, maximum: WORKER_LIST_MAX_LIMIT, default: WORKER_LIST_DEFAULT_LIMIT, description: 'Workers per page (default 20, cap 50).' },
        include: {
          type: 'array',
          items: { type: 'string', enum: [...WORKER_LIST_INCLUDE] },
          description: 'Optional heavy fields to add to each row: transcript, liveOutput, checkpoint (full), mcp.',
        },
      },
    },
    output: textOutput,
    async execute(args = {}, exec) {
      try {
        const offset = pageOffsetOf(args.offset, 0);
        const limit = pageLimitOf(args.limit, WORKER_LIST_DEFAULT_LIMIT, WORKER_LIST_MAX_LIMIT);
        const include = workerListIncludeOf(args.include);
        const rows = scopedWorkerRows(exec);
        const total = rows.length;
        const start = Math.min(offset, total);
        const page = rows.slice(start, start + limit).map((worker) => workerListEntry(worker, include));
        const hasMore = start + page.length < total;
        return JSON.stringify({
          ok: true,
          workers: page,
          total,
          nextOffset: hasMore ? start + page.length : null,
          hasMore,
        });
      } catch (error) {
        return JSON.stringify({ ok: false, error: messageOf(error) });
      }
    },
  });

  register({
    name: 'agent_hub_worker_cancel',
    description: 'Cancel a persistent CLI worker run and abandon the row with a reason. The native session id is kept so a later follow-up can resume; the worker\'s sub-agents are stopped through the scheduler.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string' },
        reason: { type: 'string', default: 'Cancelled by the lead.', description: 'Why the worker is abandoned (defaults to "Cancelled by the lead.").' },
      },
    },
    output: textOutput,
    async execute(args = {}, exec) {
      try {
        const manager = workerManager();
        const id = requiredId(args);
        assertWorkerScope(id, exec);
        if (args.reason !== undefined && typeof args.reason !== 'string') {
          throw new Error('reason must be a string');
        }
        const reason = typeof args.reason === 'string' && args.reason.trim().length > 0
          ? args.reason.trim().slice(0, 2_000)
          : 'Cancelled by the lead.';
        const worker = manager.cancel(id, { reason });
        if (!worker) throw new Error('unknown worker');
        assertWorkerScope(id, exec, worker);
        return JSON.stringify({ ok: true, worker });
      } catch (error) {
        return JSON.stringify({ ok: false, error: messageOf(error) });
      }
    },
  });

  register({
    name: 'agent_hub_architect_start',
    description: 'Run the external architect with the agent-hub MCP server attached: the CLI chosen as Architect in the team setup (Claude Code when the session leads), with its model and effort. The architect can dispatch workers and resume its native session to review their settled results. Its worker sessions remain available for later follow-up.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['goal'],
      properties: {
        goal: { type: 'string', description: 'The outcome and constraints for the external architect.' },
        agent: { type: 'string', description: 'Catalog id of the CLI that leads (claude, codex, …). Omit to use the team setup\'s architect; a session-led setup uses Claude Code.' },
        model: { type: 'string', description: 'Model id for that CLI; omit to use the one saved in the team setup.' },
        effort: EFFORT_PROPERTY,
        provider_id: { type: 'string', description: 'Provider id from Settings → Providers (GLM/MiMo …); optional.' },
        profile_id: { type: 'string', description: 'Team setup whose architect, parallel limit and guidance to use; defaults to the active one.' },
        force: { type: 'boolean', description: 'Resume a paused architect: continue its plan even when nothing on the board changed.' },
        cwd: { type: 'string' },
        timeout_seconds: { type: 'number' },
      },
    },
    output: textOutput,
    async execute(args = {}, exec) {
      if (!architect?.start) return JSON.stringify({ ok: false, error: 'external architect is unavailable' });
      try {
        const state = store.get();
        const profile = args.profile_id
          ? state.profiles?.find(item => item.id === args.profile_id) ?? state.profiles?.[0]
          : activeProfileOf(state);
        const lead = profile?.architect;
        const named = profile?.rosterOnly === true && (args.profile_id || teamEnabledOf(state));
        const configuredLead = lead?.mode === 'cli' || named ? lead?.agent : null;
        const harness = getAgent(args.agent ?? configuredLead ?? 'claude')?.id;
        const result = await architect.start({
          ...args,
          profileId: args.profile_id,
          force: args.force === true,
          providerId: providerIdOf(args),
          effort: effortOf(harness, args.effort),
          signal: exec?.signal,
        });
        try { store.recordArchitectRun({ ...result, goal: args.goal }); } catch { /* record is best effort */ }
        return JSON.stringify(result);
      } catch (error) {
        return JSON.stringify({ ok: false, error: messageOf(error) });
      }
    },
  });

  register({
    name: 'agent_hub_plan',
    description: 'Ask the configured architect CLI (or the default CLI when the architect is the current session) for a numbered plan and a JSON task list before dispatching workers.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['goal'],
      properties: {
        goal: { type: 'string', description: 'The user objective to plan for.' },
        context: { type: 'string', description: 'Optional constraints, files or acceptance checks.' },
      },
    },
    output: textOutput,
    async execute(args = {}, exec) {
      try {
        const state = store.get();
        const profile = publicProfile(state);
        const architect = profile?.architect?.mode === 'cli' && profile.architect.agent
          ? {
            agent: profile.architect.agent,
            providerId: profile.architect.providerId ?? null,
            model: profile.architect.model,
            effort: profile.architect.effort ?? null,
          }
          : {
            agent: state.defaults.agent,
            providerId: state.defaults.providerId ?? null,
            model: state.defaults.model,
            effort: state.defaults.effort ?? null,
          };
        const goal = typeof args.goal === 'string' ? args.goal.trim() : '';
        if (goal.length === 0) throw new Error('goal must not be empty');
        if (goal.length > 8_000) throw new Error('goal must be at most 8000 characters');
        const context = typeof args.context === 'string' ? args.context.trim().slice(0, 8_000) : '';
        const prompt = [
          'You are the architect for a coding objective. Produce a concise plan, then one JSON task list.',
          '',
          `Objective:\n${goal}`,
          context ? `\nContext and constraints:\n${context}` : '',
          '',
          'Return:',
          '1. A numbered plan with the checks that prove completion.',
          '2. A fenced JSON block shaped like {"tasks":[{"name":"...","prompt":"...","agent":"claude","model":"default","dependsOn":[]}]}.',
          'Each task must be self-contained: name exact files, scope, expected result and verification.',
          'Prefer independent tasks that can run in parallel; use dependsOn for real ordering only.',
        ].join('\n');
        const result = await executeTask({
          agent: architect.agent,
          providerId: architect.providerId,
          model: architect.model,
          effort: architect.effort,
          prompt,
          cwd: cwdOf(undefined, exec),
          timeout_seconds: 900,
        }, runDeps(exec), { staff: false });
        return JSON.stringify({ ...result, architect: architect.agent });
      } catch (error) {
        return JSON.stringify({ ok: false, error: messageOf(error) });
      }
    },
  });

  register({
    name: 'agent_hub_profile',
    description: 'Read the active architect/worker team setup, lead guidance, and the saved team profiles.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: textOutput,
    async execute() {
      const state = store.get();
      const profile = publicProfile(state);
      return JSON.stringify({
        ok: true,
        defaults: state.defaults,
        activeProfileId: state.activeProfileId,
        teamEnabled: teamEnabledOf(state),
        profile,
        profiles: state.profiles.map((item) => ({ id: item.id, name: item.name })),
        routing: state.routing,
        providers: state.providers.map((provider) => ({ id: provider.id, name: provider.name, agent: provider.agent, enabled: provider.enabled })),
        workers: workers?.list?.(10) ?? [],
        hint: 'External CLI workers run through agent_hub_run / agent_hub_run_parallel; persistent workers use agent_hub_worker_*; DSH-native teammates use the Agent Teams tools.',
      });
    },
  });

  register({
    name: 'agent_hub_tasks',
    description: 'The shared team task board (PandaCode stages pending → in_progress → review → completed). create/update one task, then start it: start sends the description to a CLI worker in the task worktree (or session cwd). A task with approval "full" needs a queued approval first, so start returns pendingApproval instead of running; nothing is auto-approved.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'get', 'create', 'update', 'start', 'sync', 'settle', 'reopen', 'stop'],
          description: 'Defaults to list.',
        },
        id: { type: 'string', description: 'Task id for get/update/start/sync/settle/reopen/stop.' },
        stage: { type: 'string', enum: [...TASK_STAGES], description: 'Filter for list.' },
        limit: { type: 'number', description: 'list size, 1..200; default 100.' },
        title: { type: 'string', description: 'Heading for create/update.' },
        description: { type: 'string', description: 'The worker prompt; required to start.' },
        agent: { type: 'string' },
        model: { type: 'string' },
        provider_id: { type: 'string', description: 'Provider id from Settings → Providers (GLM/MiMo …); optional.' },
        approval: { type: 'string', enum: [...TASK_APPROVALS], description: 'Native CLI permission mode; default ask.' },
        effort: EFFORT_PROPERTY,
        cwd: { type: 'string' },
        files: { type: 'array', items: { type: 'string' }, description: 'Write scope, at most 32 paths.' },
        worktreeId: { type: 'string', description: 'Run the worker inside this worktree when set.' },
        wait: { type: 'boolean', description: 'Wait for the turn (default true).' },
        timeout_seconds: { type: 'number' },
      },
    },
    output: textOutput,
    async execute(args = {}, exec) {
      try {
        const action = actionOf(args, ['list', 'get', 'create', 'update', 'start', 'sync', 'settle', 'reopen', 'stop']);
        const board = need(tasks, 'tasks');
        if (action === 'list') {
          const options = {};
          if (typeof args.stage === 'string' && args.stage.trim().length > 0) options.stage = args.stage.trim();
          if (args.limit !== undefined && args.limit !== null) options.limit = args.limit;
          return JSON.stringify({ ok: true, tasks: board.list(options) });
        }
        if (action === 'create') {
          return JSON.stringify({ ok: true, task: board.create(taskFields(args), { teamProfileId: exec?.teamProfileId }) });
        }
        if (action === 'update') {
          const task = board.update(requiredId(args), taskFields(args));
          if (!task) throw new Error('unknown task');
          return JSON.stringify({ ok: true, task });
        }
        if (action === 'start') {
          const id = requiredId(args);
          const task = board.get(id);
          if (!task) throw new Error('unknown task');
          // Reject unsupported effective modes before asking for (or consuming)
          // a Full-access approval. A resumable task uses its linked worker's
          // stored CLI and mode, which can differ from the task row.
          board.preflightStart?.(id);
          const linked = task.workerId ? store.getWorker?.(task.workerId) : null;
          if (task.approval === 'full' || linked?.approval === 'full') {
            const queue = need(approvals, 'approvals');
            const dedupeKey = `task:${task.id}:full`;
            const approved = approvedFor(queue, dedupeKey);
            if (!approved) {
              const pendingApproval = queue.request({
                kind: 'task.full',
                summary: `Full-access task: ${task.title ?? task.id}`.slice(0, 200),
                dedupeKey,
                meta: { taskId: task.id },
              });
              return JSON.stringify({ ok: true, task, pendingApproval });
            }
            board.preflightStart?.(id);
            queue.consume(approved.id);
          }
          const options = { exec };
          if (typeof args.wait === 'boolean') options.wait = args.wait;
          if (args.timeout_seconds !== undefined) options.timeoutSeconds = args.timeout_seconds;
          return JSON.stringify({ ok: true, task: await board.start(id, options) });
        }
        const id = requiredId(args);
        if (!board.get(id)) throw new Error('unknown task');
        const task = action === 'sync' ? board.sync(id) : board[action](id);
        if (!task) throw new Error('unknown task');
        return JSON.stringify({ ok: true, task });
      } catch (error) {
        return JSON.stringify({ ok: false, error: messageOf(error) });
      }
    },
  });

  register({
    name: 'agent_hub_worktrees',
    description: 'Git worktree isolation beside the repository: list, create a checkout for a task, read its status (dirty/ahead/merged), remove it, or prune stale records. Removing a dirty worktree needs force, and force needs a queued approval first, so it returns pendingApproval instead of removing.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'create', 'status', 'remove', 'prune'],
          description: 'Defaults to list.',
        },
        id: { type: 'string', description: 'Worktree id for status/remove.' },
        repo: { type: 'string', description: 'Repository path for list/create/prune.' },
        name: { type: 'string', description: 'Branch name or slug for create.' },
        start_point: { type: 'string', description: 'Commit/branch to start from; default HEAD.' },
        task_id: { type: 'string', description: 'Optional task to attach the worktree to.' },
        force: { type: 'boolean', description: 'Remove even with uncommitted changes (needs approval).' },
        delete_branch: { type: 'boolean', description: 'Delete the branch when it is merged.' },
      },
    },
    output: textOutput,
    async execute(args = {}) {
      try {
        const action = actionOf(args, ['list', 'create', 'status', 'remove', 'prune']);
        const git = need(worktrees, 'worktrees');
        if (action === 'list') {
          const options = {};
          if (typeof args.repo === 'string' && args.repo.trim().length > 0) options.repo = args.repo.trim();
          return JSON.stringify({ ok: true, worktrees: git.list(options) });
        }
        if (action === 'create') {
          const worktree = await git.create({
            repo: args.repo,
            name: args.name,
            startPoint: args.start_point,
            taskId: args.task_id,
          });
          return JSON.stringify({ ok: true, worktree });
        }
        if (action === 'prune') {
          return JSON.stringify({ ok: true, result: await git.prune(args.repo) });
        }
        const id = requiredId(args);
        if (!git.get(id)) throw new Error('unknown worktree');
        if (action === 'status') return JSON.stringify({ ok: true, status: await git.status(id) });
        const force = args.force === true;
        if (force) {
          const queue = need(approvals, 'approvals');
          const record = git.get(id);
          const dedupeKey = `worktree:${id}:force`;
          const approved = approvedFor(queue, dedupeKey);
          if (!approved) {
            const pendingApproval = queue.request({
              kind: 'worktree.force-remove',
              summary: `Force remove worktree: ${record.branch ?? id}`.slice(0, 200),
              dedupeKey,
              meta: { worktreeId: id },
            });
            return JSON.stringify({ ok: true, result: null, pendingApproval });
          }
          queue.consume(approved.id);
        }
        const result = await git.remove({ id, force, deleteBranch: args.delete_branch === true });
        return JSON.stringify({ ok: true, result });
      } catch (error) {
        return JSON.stringify({ ok: false, error: messageOf(error) });
      }
    },
  });

  register({
    name: 'agent_hub_approvals',
    description: 'The persisted approval queue for actions the hub performs itself (full-access task starts, forced worktree removal). list pending/decided requests, request one, or decide one. Requests you created for your own plan may be approved with by:"architect"; anything user-facing is decided in the UI.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'request', 'decide'], description: 'Defaults to list.' },
        id: { type: 'string', description: 'Approval id for decide.' },
        status: { type: 'string', enum: ['pending', 'approved', 'denied', 'expired'], description: 'Filter for list.' },
        kind: { type: 'string', description: 'Short slug such as task.full or worktree.force-remove.' },
        summary: { type: 'string' },
        detail: { type: 'string' },
        meta: { type: 'object' },
        dedupe_key: { type: 'string', description: 'Reuse one pending request per key.' },
        ttl_ms: { type: 'number', description: 'Expiry, 1 min .. 24 h.' },
        decision: { type: 'string', enum: ['approved', 'denied'] },
        by: { type: 'string', description: 'Who decided; defaults to architect for tools.' },
      },
    },
    output: textOutput,
    async execute(args = {}) {
      try {
        const action = actionOf(args, ['list', 'request', 'decide']);
        const queue = need(approvals, 'approvals');
        if (action === 'list') {
          const options = {};
          if (typeof args.status === 'string' && args.status.trim().length > 0) options.status = args.status.trim();
          return JSON.stringify({ ok: true, approvals: queue.list(options), pending: queue.pendingCount() });
        }
        if (action === 'request') {
          const approval = queue.request({
            kind: args.kind,
            summary: args.summary,
            detail: args.detail,
            meta: args.meta,
            dedupeKey: args.dedupe_key,
            ttlMs: args.ttl_ms,
          });
          return JSON.stringify({ ok: true, approval });
        }
        const by = typeof args.by === 'string' && args.by.trim().length > 0 ? args.by.trim() : 'architect';
        return JSON.stringify({ ok: true, approval: queue.decide(requiredId(args), args.decision, by) });
      } catch (error) {
        return JSON.stringify({ ok: false, error: messageOf(error) });
      }
    },
  });

  register({
    name: 'agent_hub_models',
    description: 'Real model ids discovered from the configured providers (/models endpoint) and the installed CLIs. list returns the cached catalog; discover refreshes one provider, one agent, or everything.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['list', 'discover'], description: 'Defaults to list.' },
        provider_id: { type: 'string', description: 'Discover one provider from Settings → Providers.' },
        agent_id: { type: 'string', description: 'Discover one CLI agent (opencode, codex).' },
        force: { type: 'boolean', description: 'Ignore the cache.' },
      },
    },
    output: textOutput,
    async execute(args = {}) {
      try {
        const action = actionOf(args, ['list', 'discover']);
        const discovery = need(models, 'model discovery');
        if (action === 'list') return JSON.stringify({ ok: true, catalog: discovery.list() });
        const force = args.force === true;
        let discovered;
        if (typeof args.provider_id === 'string' && args.provider_id.trim().length > 0) {
          discovered = await discovery.discoverProvider(args.provider_id.trim(), { force });
        } else if (typeof args.agent_id === 'string' && args.agent_id.trim().length > 0) {
          discovered = await discovery.discoverAgent(args.agent_id.trim(), { force });
        } else {
          discovered = await discovery.discoverAll({ force });
        }
        return JSON.stringify({ ok: true, result: discovered, catalog: discovery.list() });
      } catch (error) {
        return JSON.stringify({ ok: false, error: messageOf(error) });
      }
    },
  });

  register({
    name: 'agent_hub_team_notes',
    description: 'The shared team blackboard: list, get, set or delete a durable note (key ≤ 80 chars, value ≤ 8000) that every teammate can read instead of re-deriving facts.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'get', 'set', 'delete'], description: 'Defaults to list.' },
        key: { type: 'string' },
        value: { type: 'string', description: 'Note body for set; empty deletes.' },
        cursor: { type: 'string', description: 'list: the nextCursor of the previous page (a note key).' },
        offset: { type: 'number', description: 'list: skip this many notes (or use nextOffset from the previous page).' },
      },
    },
    output: textOutput,
    async execute(args = {}, exec) {
      try {
        const action = actionOf(args, ['list', 'get', 'set', 'delete']);
        const team = need(coordination, 'coordination');
        const scope = notesScopeOf(exec);
        // The author is the caller, never an argument: a worker signs with its
        // id and every lead/architect call signs as `architect`.
        const actor = typeof exec?.worker?.id === 'string' && exec.worker.id.trim().length > 0
          ? exec.worker.id.trim()
          : 'architect';
        // The pre-scope API was `listNotes()`/`getNote(key)`; the current one is
        // `listNotes(scope, options)`/`getNote(scope, key)`. The arity tells the
        // two apart, so an old injected fake keeps working.
        const modern = typeof team.getNote === 'function' && team.getNote.length >= 2;
        const notesOf = (options = {}) => {
          const raw = modern
            ? team.listNotes(scope, options)
            : (scope === 'global' ? team.listNotes() : team.listNotes(scope));
          if (Array.isArray(raw)) {
            return {
              notes: Array.isArray(raw.notes) ? raw.notes : raw,
              nextCursor: typeof raw.nextCursor === 'string' ? raw.nextCursor : null,
              nextOffset: Number.isSafeInteger(raw.nextOffset) ? raw.nextOffset : null,
              hasMore: raw.hasMore === true,
            };
          }
          return {
            notes: Array.isArray(raw?.notes) ? raw.notes : [],
            nextCursor: typeof raw?.nextCursor === 'string' ? raw.nextCursor : null,
            nextOffset: Number.isSafeInteger(raw?.nextOffset) ? raw.nextOffset : null,
            hasMore: raw?.hasMore === true,
          };
        };
        if (action === 'list') {
          const page = notesOf({ cursor: args.cursor, offset: args.offset });
          return JSON.stringify({ ok: true, scope, ...page });
        }
        const key = typeof args.key === 'string' ? args.key.trim() : '';
        if (key.length === 0) throw new Error('key is required');
        if (action === 'get') {
          const note = modern
            ? team.getNote(scope, key)
            : (scope === 'global' ? team.getNote(key) : team.getNote(scope, key));
          return JSON.stringify({ ok: true, scope, note });
        }
        if (action === 'set') {
          const note = modern
            ? team.setNote(scope, key, args.value, actor)
            : (scope === 'global' ? team.setNote(key, args.value) : team.setNote(scope, key, args.value));
          const page = notesOf();
          return JSON.stringify({ ok: true, scope, note, ...page });
        }
        const deleted = modern
          ? team.deleteNote(scope, key)
          : (scope === 'global' ? team.deleteNote(key) : team.deleteNote(scope, key));
        const page = notesOf();
        return JSON.stringify({ ok: true, scope, deleted, ...page });
      } catch (error) {
        return JSON.stringify({ ok: false, error: messageOf(error) });
      }
    },
  });

  register({
    name: 'agent_hub_team_messages',
    description: 'Send, read or list team messages. Supply a stable key for retry-safe delivery. Use urgent only for blockers that need immediate attention; the complete message also stays in the mailbox.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['send', 'read', 'list'], description: 'Defaults to list.' },
        from: { type: 'string' },
        to: { type: 'string', description: 'Recipient: architect, user, all, a worker id or a teammate id.' },
        recipient: { type: 'string', description: 'Alias of to; wins when both are present.' },
        text: { type: 'string' },
        key: { type: 'string', description: 'Stable send request key. Required for urgent delivery.' },
        urgent: { type: 'boolean', description: 'Notify an idle lead or steer a running worker, if supported.' },
        reply_to: { type: 'string', description: 'Id of the message being answered.' },
        agent: { type: 'string', description: 'Mailbox owner for read; defaults to architect.' },
        cursor: { type: 'number', description: 'Last seen message seq, or a legacy millisecond timestamp.' },
        afterId: { type: 'number', description: 'read: start after this message seq (nextCursor).' },
        afterSeq: { type: 'number', description: 'read: seq-only alias of afterId.' },
        offset: { type: 'number', description: 'read: resume a cut message at this character offset.' },
        offsetId: { type: 'string', description: 'read: the id returned beside nextOffset, naming the cut message.' },
        limit: { type: 'number', description: 'Batch size, 1..200.' },
      },
    },
    output: textOutput,
    async execute(args = {}, exec) {
      try {
        const action = actionOf(args, ['send', 'read', 'list']);
        const team = need(coordination, 'coordination');
        const { worker, sessionId, architectScope, scope } = coordinationOwner(exec);
        const boundMailbox = worker?.id ?? ((sessionId || architectScope) ? 'architect' : null);
        if (action === 'send') {
          // `recipient` is the PandaCode spelling; `to` stays as the legacy
          // alias. When both are present recipient wins.
          const target = args.recipient !== undefined && args.recipient !== null ? args.recipient : args.to;
          const input = {
            from: boundMailbox ?? args.from,
            to: target,
            text: args.text,
            replyTo: args.reply_to,
            key: args.key,
            urgent: args.urgent,
          };
          const saved = sendTeamMessage ? sendTeamMessage(input, exec)
            : args.key === undefined && args.urgent !== true ? { message: team.send(input, { scope }) } : team.sendTracked(input, { scope });
          // A keyless `all` send fans out inside coordination; surface the ids
          // like sendTracked does so a caller can see every copy.
          const messageIds = Array.isArray(saved?.messageIds)
            ? saved.messageIds
            : (Array.isArray(saved?.message?.messageIds) ? saved.message.messageIds : undefined);
          return JSON.stringify({ ok: true, ...saved, ...(messageIds ? { messageIds } : {}) });
        }
        if (action === 'read') {
          const owner = boundMailbox ?? (typeof args.agent === 'string' && args.agent.trim().length > 0
            ? args.agent.trim()
            : (typeof args.to === 'string' && args.to.trim().length > 0 ? args.to.trim() : 'architect'));
          const answer = team.readMailbox({
            agent: owner,
            cursor: args.cursor,
            afterId: args.afterId,
            afterSeq: args.afterSeq,
            offset: args.offset,
            offsetId: args.offsetId,
            limit: args.limit,
            scope,
          });
          return JSON.stringify({ ok: true, ...answer });
        }
        const options = scope ? { scope } : {};
        if (boundMailbox) options.to = boundMailbox;
        else if (typeof args.to === 'string' && args.to.trim().length > 0) options.to = args.to.trim();
        if (args.limit !== undefined && args.limit !== null) options.limit = args.limit;
        return JSON.stringify({ ok: true, messages: team.listMessages(options) });
      } catch (error) {
        return JSON.stringify({ ok: false, error: messageOf(error) });
      }
    },
  });

  register({
    name: 'agent_hub_checkpoint_worker',
    description: 'Save one worker checkpoint (summary, next step, blocker) on the worker record so the team can resume after a turn ends. This is not a finish signal.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['summary'],
      properties: {
        id: { type: 'string', description: 'Worker id. Omit when checkpointing your own worker from its tool bridge.' },
        summary: { type: 'string', description: 'What is done and verified so far.' },
        next: { type: 'string', description: 'What the next turn should do.' },
        blocker: { type: 'string', description: 'What blocks progress; empty clears it.' },
        key: { type: 'string', description: 'Optional stable checkpoint key (letters, digits, - or _) for retry-safe saves. Repeating it with the same content is a no-op; different content is refused.' },
      },
    },
    output: textOutput,
    async execute(args = {}, exec) {
      try {
        const team = need(coordination, 'coordination');
        const boundWorkerId = typeof exec?.worker?.id === 'string' && exec.worker.id.trim().length > 0
          ? exec.worker.id.trim()
          : null;
        const requestedId = args.id === undefined ? null : requiredId(args);
        // A worker bridge is bound to the worker it runs for: naming another
        // worker is refused instead of writing someone else's checkpoint.
        if (exec?.worker && !boundWorkerId) throw new Error('Your worker id is unavailable; cannot checkpoint.');
        if (boundWorkerId && requestedId && requestedId !== boundWorkerId) {
          throw new Error('You can only checkpoint your own worker.');
        }
        const workerId = boundWorkerId ?? (requestedId ?? requiredId(args));
        // The architect/lead may only checkpoint a worker of its own dispatch
        // scope; a worker bridge is already pinned to its own row above.
        assertCheckpointTarget(workerId, exec);
        const key = dispatchKeyOf(args.key);
        const input = { summary: args.summary, next: args.next, blocker: args.blocker };
        if (key !== null) input.key = key;
        const checkpoint = team.checkpoint(workerId, input);
        // A new or changed blocker is coordination progress. The team snapshot
        // owns the revision counter; an older injected manager without
        // `markCoordination` (or a minimal fake) simply skips it.
        if (checkpoint?.changed === true) {
          try {
            teamSnapshots.markCoordination?.(notesScopeOf(exec), { delta: 1 });
          } catch {
            // The watermark is advisory: a checkpoint that was saved stays saved.
          }
        }
        return JSON.stringify({ ok: true, checkpoint, changed: checkpoint?.changed === true });
      } catch (error) {
        return JSON.stringify({ ok: false, error: messageOf(error) });
      }
    },
  });

  register({
    name: 'agent_hub_finish_team',
    description: 'Finish the current team once every worker is completed, idle or explicitly cancelled. Records the summary on the team snapshot and advances its dispatch revision. Lead/architect only; worker calls are refused. A refusal names the workers that are unsettled or still stopping.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['summary'],
      properties: {
        summary: { type: 'string', description: 'What the team delivered, which checks ran, and what remains.' },
        sessionId: { type: 'string', description: 'Optional lead session id; when given it must match the current session.' },
      },
    },
    output: textOutput,
    async execute(args = {}, exec) {
      try {
        // The worker bridge already hides this tool; the check also covers a
        // worker that reaches the host tool registry directly.
        if (exec?.worker) {
          throw new Error('Only the architect/lead can finish a team; a worker cannot finish its own team or the team that started it.');
        }
        const summary = typeof args.summary === 'string' ? args.summary.trim() : '';
        if (summary.length === 0) throw new Error('summary must be a non-empty string');
        const teamProfileId = exec?.teamProfileId !== undefined
          ? exec.teamProfileId
          : exec?.worker && Object.hasOwn(exec.worker, 'teamProfileId') ? exec.worker.teamProfileId : undefined;
        const requestScope = dispatchScopeOf(exec, teamProfileId);
        const leadSessionId = coordinationOwner(exec).sessionId ?? null;
        const requested = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
        if (requested.length > 0 && leadSessionId !== null && requested !== leadSessionId) {
          throw new Error('sessionId does not match the current lead session.');
        }
        // A caller without a host session can still name the lead it is
        // finishing; otherwise the dispatch scope is the team's identity.
        const scopeOwner = teamScopeOwner(requestScope);
        const scope = requested.length > 0
          && scopeOwner.leadSessionId === null
          && scopeOwner.architectScope === null
          ? (requestScope === 'global' ? `lead:${requested}` : `${requestScope}/lead:${requested}`)
          : requestScope;
        const sessionId = requested.length > 0 ? requested : leadSessionId;
        // Finish is a one-way decision. Check before `ensureTeam`, which would
        // otherwise refresh the timestamp of a completed snapshot even when the
        // finish itself is refused.
        const currentTeam = typeof teamSnapshots.getTeam === 'function' ? teamSnapshots.getTeam(scope) : null;
        if (currentTeam?.status === TEAM_STATUS.completed) {
          return JSON.stringify({
            ok: false,
            completed: false,
            scope,
            error: alreadyCompletedError(scope),
            errors: [alreadyCompletedError(scope)],
            unsettled: [],
          });
        }
        const state = typeof store.get === 'function' ? store.get() : {};
        const members = selectTeamWorkers(Array.isArray(state?.workers) ? state.workers : [], scope);
        const hasRunningTurn = typeof workers?.hasRunningTurn === 'function'
          ? (member) => workers.hasRunningTurn(member) === true
          : null;
        const runningSessionIds = new Set();
        if (hasRunningTurn) {
          for (const member of members) {
            if (typeof member.sessionId === 'string' && hasRunningTurn(member)) runningSessionIds.add(member.sessionId);
          }
        }
        // Register the scope even when the finish is refused, so a restart
        // leaves an interrupted snapshot to resume from instead of losing it.
        teamSnapshots.ensureTeam(scope, sessionId === null ? {} : { sessionId });
        const result = teamSnapshots.finishTeam(scope, summary, members, {
          ...(sessionId === null ? {} : { sessionId }),
          runningSessionIds,
          ...(hasRunningTurn ? { hasRunningTurn } : {}),
          now: now(),
        });
        if (!result.ok) {
          return JSON.stringify({
            ok: false,
            completed: false,
            scope,
            error: result.errors.join(' '),
            errors: result.errors,
            unsettled: result.unsettled ?? [],
          });
        }
        return JSON.stringify({ ok: true, completed: true, summary, scope });
      } catch (error) {
        return JSON.stringify({ ok: false, completed: false, error: messageOf(error) });
      }
    },
  });

  register({
    name: 'agent_hub_team_state',
    description: 'Read the current team: the persisted snapshot (status, objective, summary, error, revisions, timestamps) and its members with status, summary, error, checkpoint, files, readOnly, dependsOn and queueReason. Read-only; lead/architect only, and a worker call is refused.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: textOutput,
    async execute(args = {}, exec) {
      try {
        // The worker bridge already hides this tool; this covers a worker that
        // reaches the host registry directly.
        if (exec?.worker) {
          throw new Error('Only the architect/lead can read a team snapshot; a worker cannot read the team that started it.');
        }
        const teamProfileId = exec?.teamProfileId !== undefined ? exec.teamProfileId : undefined;
        const scope = dispatchScopeOf(exec, teamProfileId);
        const team = teamSnapshots.getTeam(scope);
        const state = typeof store.get === 'function' ? store.get() : {};
        const rows = Array.isArray(state?.workers) ? state.workers : [];
        // The live manager knows a queued worker's current blocker; the store
        // row is the durable membership record.
        const live = new Map();
        if (typeof workers?.list === 'function') {
          try {
            for (const row of workers.list(TEAM_MEMBERS) ?? []) {
              if (row?.id) live.set(row.id, row);
            }
          } catch {
            // Without the live manager the stored rows still answer.
          }
        }
        const members = selectTeamWorkers(rows, scope)
          .slice(0, TEAM_MEMBERS)
          .map((worker) => teamMemberOf(worker, live.get(worker.id)));
        return JSON.stringify({
          ok: true,
          scope,
          completed: team?.status === 'completed',
          status: team?.status ?? null,
          dispatchRevision: team?.dispatchRevision ?? 0,
          team: teamSnapshotOf(team),
          members,
        });
      } catch (error) {
        return JSON.stringify({ ok: false, error: messageOf(error) });
      }
    },
  });

  register({
    name: 'agent_hub_team_directory',
    description: 'Read-only teammate directory for the current team scope: at most 50 workers with id, name, status, provider, model, readOnly, files, dependsOn, parentWorker, team/lead ownership and queue state. An architect/lead or a direct worker may call it; a sub-worker keeps its existing tool set. parent_id reads that worker row\'s team scope and session_id reads one lead session; unknown arguments are ignored.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        parent_id: { type: 'string', description: 'Read the directory through this worker row\'s team, architect or lead scope.' },
        session_id: { type: 'string', description: 'Read the directory of this lead session.' },
      },
    },
    output: textOutput,
    async execute(args = {}, exec) {
      const input = isDirectoryRecord(args) ? args : {};
      const caller = directoryCallerOf(exec);
      try {
        const state = directoryStateOf(store);
        const liveRows = directoryLiveRows(workers);
        const storedRows = Array.isArray(state.workers) ? state.workers.filter(isDirectoryRecord) : [];
        const rows = storedRows.length > 0 ? storedRows : liveRows;
        const live = new Map(liveRows
          .filter((row) => typeof row.id === 'string' && row.id.length > 0)
          .map((row) => [row.id, row]));
        const subagents = new Map();
        try {
          const roster = typeof store.getSection === 'function' ? store.getSection('subagents') : null;
          if (Array.isArray(roster)) {
            for (const row of roster) {
              if (isDirectoryRecord(row) && typeof row.id === 'string' && row.id.length > 0) subagents.set(row.id, row);
            }
          }
        } catch {
          // A store without a subagent section still lists worker rows.
        }
        const requestedSession = directoryText(input.session_id, DIRECTORY_SESSION);
        const requestedParent = directoryText(input.parent_id, DIRECTORY_NAME);
        const callerScope = directoryScopeOf(caller.owner, caller.self);
        let scope = callerScope;
        let requested = null;
        if (requestedSession) {
          requested = {
            teamProfileId: caller.owner.teamProfileId,
            architectScope: null,
            leadSessionId: requestedSession,
          };
          scope = directoryScopeOf(requested);
        } else if (requestedParent) {
          const parent = rows.find((row) => row.id === requestedParent) ?? live.get(requestedParent) ?? null;
          if (parent) {
            const owner = directoryOwnerOf(parent);
            requested = {
              // The trusted host team binding always wins over a row's claim.
              teamProfileId: caller.owner.teamProfileId ?? owner.teamProfileId,
              architectScope: owner.architectScope,
              leadSessionId: owner.leadSessionId,
            };
            scope = directoryScopeOf(requested, parent.id);
          }
        }
        if (requested && !directoryRequestAllowed(caller, requested)) {
          return JSON.stringify({ ok: true, scope: callerScope, self: caller.self, members: [] });
        }
        const owner = teamScopeOwner(scope);
        const workerOnly = owner.teamProfileId === null && owner.architectScope === null
          && owner.leadSessionId === null && scope.startsWith('worker:')
          ? scope.slice('worker:'.length)
          : null;
        const members = (workerOnly
          ? rows.filter((row) => row.id === workerOnly)
          : selectTeamWorkers(rows, scope))
          .filter((row) => !directoryAbandoned(row, live.get(row.id), subagents.get(row.taskId)))
          .filter((row) => !caller.worker || directoryRowVisibleToCaller(row, caller))
          .slice(0, DIRECTORY_MEMBERS)
          .map((row) => directoryMemberOf(row, live.get(row.id), subagents.get(row.taskId)));
        return JSON.stringify({ ok: true, scope, self: caller.self, members });
      } catch (error) {
        return JSON.stringify({ ok: false, scope: null, self: caller.self, members: [], error: messageOf(error) });
      }
    },
  });

  register({
    name: 'agent_hub_subagents',
    description: 'Manage a one-level sub-worker roster. Dispatch queues assignments. A direct worker should end its turn after dispatch so it can resume with the reports. Next runs a manually queued assignment. Dependencies name previously returned sibling workers.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['roster', 'spawn', 'dispatch', 'assign', 'checkpoint', 'complete', 'cancel', 'next', 'digest'],
          description: 'Defaults to roster.',
        },
        parent_id: { type: 'string', description: 'Parent sub-worker owner: the architect or one direct worker id. Defaults to architect.' },
        id: { type: 'string', description: 'Sub-worker id for assign/checkpoint/complete/cancel.' },
        name: { type: 'string', description: 'spawn: label, at most 80 characters.' },
        agent: { type: 'string', description: 'spawn: catalog/harness id; defaults to the saved default agent.' },
        model: { type: 'string', description: 'spawn: model id for this sub-worker.' },
        effort: EFFORT_PROPERTY,
        provider_id: { type: 'string', description: 'spawn: Settings → Providers row (glm, mimo …) belonging to the same harness.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Relative paths owned by this assignment. Empty means the whole checkout.' },
        read_only: { type: 'boolean' },
        approval: RUN_APPROVAL_PROPERTY,
        assignments: { type: 'array', minItems: 1, items: { type: 'object', additionalProperties: false,
          required: ['key', 'name', 'prompt', 'files'], properties: {
            key: { type: 'string', description: 'Stable assignment key. Repeating the same request returns its existing worker.' },
            name: { type: 'string' }, prompt: { type: 'string' }, files: { type: 'array', items: { type: 'string' } },
            read_only: { type: 'boolean' }, agent: { type: 'string' }, model: { type: 'string' }, effort: EFFORT_PROPERTY,
            provider_id: { type: 'string' }, depends_on: { type: 'array', items: { type: 'string' } },
            approval: RUN_APPROVAL_PROPERTY,
            replaces: { type: 'string', description: 'ID of an earlier failed worker or a completed worker whose result failed your check.' },
            replace_reason: { type: 'string', description: 'Which check the replaced assignment failed.' },
          } } },
        depends_on: {
          type: 'array',
          items: { type: 'string' },
          description: 'spawn: sibling sub-worker ids that must be done before it runs.',
        },
        task: { type: 'string', description: 'assign: the self-contained assignment; next: the task for the chosen sub-worker.' },
        summary: { type: 'string', description: 'checkpoint: what is done and verified so far.' },
        next_steps: { type: 'string', description: 'checkpoint: what the next turn should do.' },
        blocker: { type: 'string', description: 'checkpoint: what blocks it; empty clears the blocker.' },
        ok: { type: 'boolean', description: 'complete: true for done (default) or false for failed.' },
        reason: { type: 'string', description: 'cancel: why it is cancelled.' },
      },
    },
    output: textOutput,
    async execute(args = {}, exec) {
      try {
        const action = actionOf(args, ['roster', 'spawn', 'dispatch', 'assign', 'checkpoint', 'complete', 'cancel', 'next', 'digest']);
        const roster = need(subagents, 'sub-agents');
        const requestedParent = typeof args.parent_id === 'string' && args.parent_id.trim().length > 0
          ? args.parent_id.trim()
          : null;
        const owner = exec?.worker?.id;
        const { sessionId, architectScope, scope } = coordinationOwner(exec);
        const teamProfileId = exec?.teamProfileId !== undefined
          ? exec.teamProfileId
          : exec?.worker && Object.hasOwn(exec.worker, 'teamProfileId') ? exec.worker.teamProfileId : undefined;
        const actor = owner ?? (sessionId && !architectScope ? scope : null);
        if (actor && requestedParent && actor !== requestedParent) throw new Error('This roster belongs to a different worker.');
        const parent = actor ?? requestedParent ?? 'architect';
        if (action === 'roster') {
          return JSON.stringify({ ok: true, subagents: actor || requestedParent ? roster.roster(parent) : roster.roster() });
        }
        if (action === 'digest') return JSON.stringify({ ok: true, parentId: parent, digest: roster.digest(parent) });
        if (parentIsReadOnly(exec)) throw new Error('A read-only session can only view the sub-worker roster and digest.');
        if (action === 'dispatch') {
          if (!Array.isArray(args.assignments)) throw new Error('assignments must be an array.');
          const automatic = Boolean(owner && subagentScheduler);
          const teamScope = resolveTeamScope(store.get(), teamProfileId);
          const context = { state: teamScope.state, detection: routeDetectionCached(detector, executableOverride), secrets };
          const named = namedTeamOf(teamScope.state);
          if (named && args.assignments.some((item) => item?.model === 'auto' && (item?.agent || item?.provider_id))) {
            throw new Error('For automatic team routing, omit agent and provider_id.');
          }
          const auto = args.assignments.some((item) => item?.model === 'auto' || (!item?.agent && !item?.model && !item?.provider_id
            && (named || routingByDefault(context))));
          let routeDetection = context.detection;
          if (auto) {
            assertTeamRosterEnabled(teamScope);
            routeDetection = await routeDetectionSnapshot(detector, executableOverride);
          }
          const languages = auto ? await Promise.resolve(repoLanguages?.(cwdOf(undefined, exec)) ?? []).catch(() => []) : [];
          if (owner && exec.worker.runId && store.getWorker?.(owner)?.runId !== exec.worker.runId) throw new Error('This worker run is no longer active.');
          const result = roster.dispatch(parent, args.assignments.map((assignment) => ({
            key: assignment?.key, name: assignment?.name, task: assignment?.prompt, files: assignment?.files,
            readOnly: assignment?.read_only, agent: assignment?.agent, model: assignment?.model,
            effort: assignment?.effort, providerId: assignment?.provider_id, dependsOn: assignment?.depends_on,
            approval: assignment?.approval,
            replaces: assignment?.replaces, replaceReason: assignment?.replace_reason,
          })), { automatic, languages, teamProfileId, detection: routeDetection });
          if (automatic) subagentScheduler.notify();
          return JSON.stringify({ ok: true, ...result, digest: roster.digest(parent) });
        }
        if (action === 'spawn') {
          const subagent = roster.spawn(parent, {
            name: args.name,
            agent: args.agent,
            model: args.model,
            effort: args.effort,
            providerId: args.provider_id,
            dependsOn: args.depends_on,
            files: args.files,
            readOnly: args.read_only,
            approval: args.approval,
          }, { teamProfileId });
          return JSON.stringify({ ok: true, subagent, digest: roster.digest(parent) });
        }
        if (action === 'next') {
          const mode = { automatic: false };
          const ready = args.task === undefined
            ? roster.nextReady(parent, { ...mode, requireTask: true }) ?? roster.nextReady(parent, mode)
            : roster.nextReady(parent, mode);
          if (!ready) return JSON.stringify({ ok: true, subagent: null, digest: roster.digest(parent) });
          // A missing runner must not mark the row running, and `assign` owns the
          // task validation (a blank task is its error, not ours).
          if (typeof roster.runTurn !== 'function') throw new Error('sub-worker turns are unavailable');
          const assigned = roster.assign(ready.id, ready.key || args.task === undefined ? ready.task : args.task);
          const input = roster.turnInput(assigned.id);
          const worker = await roster.runTurn(input.worker, input.args);
          const subagent = roster.roster(assigned.parentId).find((item) => item.id === assigned.id) ?? assigned;
          return JSON.stringify({ ok: true, subagent, worker: worker ?? null });
        }
        const id = requiredId(args);
        const owned = roster.roster(actor ? parent : undefined).find((child) => child.id === id);
        if (actor && !owned) throw new Error('Unknown sub-worker in your roster.');
        if (owned?.automatic && ['assign', 'complete'].includes(action)) throw new Error('The scheduler manages this assignment.');
        if (action === 'assign') return JSON.stringify({ ok: true, subagent: roster.assign(id, args.task) });
        if (action === 'checkpoint') {
          const subagent = roster.checkpoint(id, {
            summary: args.summary,
            nextSteps: args.next_steps,
            blocker: args.blocker,
          });
          return JSON.stringify({ ok: true, subagent });
        }
        if (action === 'complete') {
          return JSON.stringify({ ok: true, subagent: roster.complete(id, { ok: args.ok }) });
        }
        const subagent = roster.cancel(id, { reason: args.reason });
        if (subagent.automatic) subagentScheduler?.cancelChild(id);
        return JSON.stringify({ ok: true, subagent });
      } catch (error) {
        return JSON.stringify({ ok: false, error: messageOf(error) });
      }
    },
  });

  register({
    name: 'agent_hub_updates',
    description: 'Agent release checks and explicitly requested updates. state reads the cached snapshot (current/latest/updateAvailable/kind/error per installed agent); check asks each vendor\'s public release feed (throttled to a 6h cache, force ignores it); install runs the agent\'s own fixed updater argv, then verifies the new --version. Only install when the user asks for it.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['state', 'check', 'install'], description: 'Defaults to state.' },
        agent_id: { type: 'string', description: 'install: catalog agent id, e.g. claude or codex.' },
        force: { type: 'boolean', description: 'check: ignore the 6h cache.' },
      },
    },
    output: textOutput,
    async execute(args = {}) {
      try {
        const action = actionOf(args, ['state', 'check', 'install']);
        // The module owns every version decision; these branches only forward.
        const releases = need(updates, 'agent updates');
        if (action === 'state') return JSON.stringify({ ok: true, updates: releases.state() });
        if (action === 'check') {
          return JSON.stringify({ ok: true, updates: await releases.check({ force: args.force === true }) });
        }
        const agentId = typeof args.agent_id === 'string' ? args.agent_id.trim() : '';
        if (agentId.length === 0) throw new Error('agent_id is required');
        return JSON.stringify({ ok: true, result: await releases.install(agentId) });
      } catch (error) {
        return JSON.stringify({ ok: false, error: messageOf(error) });
      }
    },
  });

  return registry;
}
