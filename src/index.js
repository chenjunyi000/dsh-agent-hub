/**
 * dsh-agent-deck host plugin.
 *
 * Composition root: one JSON store, one detector, one runner, five tools, one
 * prompt section, and the /plugin/dsh-agent-deck routes. The browser half lives
 * in client/client.js and only consumes these routes.
 */
import fs from 'node:fs';
import { createHmac, randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLUGIN_ID, ROUTE_PREFIX, WORKER_MAX_ATTEMPTS } from './constants.js';
import { getAgent } from './catalog.js';
import { supportsResume } from './adapters.js';
import { createStore, defaultStateFile, namedTeamOf, resolveTeamScope, staffNamedTeam } from './store.js';
import { createTeamState, teamScopeOwner, workerScopeOf } from './team-state.js';
import { createDetector } from './detect.js';
import { createRunner } from './runner.js';
import { createSecrets } from './secrets.js';
import { createAccounts } from './accounts.js';
import { createWorkers } from './workers.js';
import { createPooledRunner } from './pooled-runner.js';
import { createTasks } from './tasks.js';
import { validateChildScope, workerCheckoutKey } from './file-scopes.js';
import { createBoardGithub } from './board-github.js';
import { createBoardChanges } from './board-changes.js';
import { createBoardTerminal } from './board-terminal.js';
import { createNativeConsole } from './native-console.js';
import { resolveNativeConsoleLaunch } from './native-console-launch.js';
import { createBoardRunPreview } from './board-run-preview.js';
import { serveBoardTerminalAssets } from './board-terminal-assets.js';
import { createWorktrees } from './worktrees.js';
import { approvalModeSupported, createApprovals, permissionSupported } from './approvals.js';
import { createModelDiscovery } from './model-discovery.js';
import { createCodexQuota } from './codex-quota.js';
import { createAccountQuotaPanel } from './account-quota-panel.js';
import { createUsage } from './usage.js';
import { providerEnv } from './providers.js';
import { createUsageActivity } from './usage-activity.js';
import { createUsagePrices } from './usage-prices.js';
import { createUpdates } from './updates.js';
import { coordinationOwner, createCoordination } from './coordination.js';
import { createMcp, WORKER_ALLOWED_TOOLS, workerMcpConfig } from './mcp.js';
import { openTurnMcp, supportsTurnMcp } from './turn-mcp.js';
import { createConnections } from './connections.js';
import { createConnectionPool } from './connection-pool.js';
import { createArchitectDrafts } from './architect-drafts.js';
import { createArchitect } from './architect.js';
import { createTeamPump } from './team-pump.js';
import { createSubagents, subagentApproval } from './subagents.js';
import { createSubagentScheduler } from './subagent-scheduler.js';
import { createTeamSessions } from './team-sessions.js';
import { createMoodboards } from './moodboards.js';
import { createVisualProgress } from './visual-progress.js';
import { searchProjectContent } from './project-content-search.js';
import { compareSkillInventory, scanSkillInventory, skillDeploymentContext, skillRuleTargets } from './skill-inventory.js';
import { createSkillDeployment } from './skill-deployment.js';
import { createSkillLibrary } from './skill-library.js';
import { createSkillRules } from './skill-rules.js';
import { skillSafetyFindings } from './skill-safety.js';
import { createDesignReview } from './design-review.js';
import { listLocalServices } from './local-services.js';
import { readResourceUsage } from './resource-usage.js';
import { createMoodboardAttachments } from './moodboard-attachments.js';
import { moodboardToolNames } from './moodboard-tools.js';
import { createChangeReview } from './change-review.js';
import { createTurnChanges } from './turn-changes.js';
import { createEngine } from './engine.js';
import { configuredClaudeFamily, createHarnessDrivers, PI_RPC_HARNESSES } from './harness-drivers.js';
import { sandboxOfApproval, withDrivers } from './runner-drivers.js';
import { registerTools, routedChoice } from './tools.js';
import { createPrompt } from './prompt.js';
import { routeDetectionCached, repoLanguages, routeTask, routingByDefault, routingPool } from './router.js';
import { resolveCard } from './keyword-router.js';
import { recordFailure, recordSuccess, sameModelAlternatives } from './model-health.js';
import { createBoardGithubScope, createRouteHandler, serveHttp } from './routes.js';
import { createHarnessSettings } from './harness-settings.js';
import { mergeChildEnv } from './child-env.js';
import { TELEMETRY_OPT_OUT_ENV, telemetryArguments } from './harness-privacy.js';
import { createRtk } from './rtk.js';
import { createTokenSaver, tokenSaverNotice } from './token-saver.js';
import { createTaskLimits } from './task-limits.js';
import { createTurnChecks } from './turn-checks.js';
import { recipeCommand, recipeEditor } from './recipes.js';
import { createBtw } from './btw.js';
import { createPromptRewind } from './rewind.js';
import { createCodexMetadata } from './codex-metadata.js';
import { createThreadFind } from './thread-find.js';
import { createSessionExport } from './session-export.js';
import { createConversationImport } from './conversation-import.js';
import { createWorkerReviews } from './worker-reviews.js';

export const name = PLUGIN_ID;
export const inject = ['tools', 'systemPrompt'];

/**
 * The stdio bridge a CLI (architect or worker) spawns to reach this process's
 * MCP server. architect.js resolves the same file the same way; the plugin may
 * not import architect.js for it (workers -> architect -> workers cycle).
 */
const MCP_BRIDGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'agent-hub-mcp.mjs');

function warn(ctx, message) {
  try { ctx.logger?.warn?.(`[agent-hub] ${message}`); } catch { /* logging is best effort */ }
}

export function apply(ctx, _config = {}, overrides = {}) {
  let disposed = false;
  const stateFile = typeof process.env.DSH_AGENT_HUB_STATE === 'string' && process.env.DSH_AGENT_HUB_STATE.trim().length > 0
    ? process.env.DSH_AGENT_HUB_STATE.trim()
    : defaultStateFile();

  const store = overrides.store ?? createStore({ file: stateFile });
  // Team snapshots (`src/team-state.js`): one per dispatch scope, persisted in
  // the store's `teams` section so a restart can mark live teams interrupted.
  const teamState = overrides.teamState ?? createTeamState({ store });
  // Recover before the architect (or any dispatch path) exists: an active team
  // from the previous process becomes `interrupted` instead of resurfacing as
  // still running. A later architect start opens a fresh `running` round on the
  // same scope; recovery never auto-resumes work.
  try {
    const recovered = typeof teamState.recoverTeams === 'function' ? teamState.recoverTeams() : { count: 0 };
    if (recovered.count > 0) {
      warn(ctx, `interrupted ${recovered.count} team snapshot(s); resume explicitly to continue`);
    }
  } catch (error) {
    warn(ctx, `team snapshot recovery failed: ${error?.message ?? error}`);
  }

  /** The dispatch scope of a tool exec: team, then architect scope or lead session. */
  function teamScopeForExec(exec) {
    const worker = exec?.worker;
    const agent = exec?.reviewAgent ?? exec?.agent;
    const teamProfileId = exec?.teamProfileId !== undefined ? exec.teamProfileId : worker?.teamProfileId;
    const leadSessionId = typeof agent?.session?.id === 'string' && agent.session.id.length > 0
      ? agent.session.id
      : (typeof agent?.id === 'string' && agent.id.length > 0 ? agent.id : worker?.leadSessionId);
    return workerScopeOf({
      teamProfileId,
      architectScope: typeof exec?.architectScope === 'string' ? exec.architectScope : worker?.architectScope,
      leadSessionId,
    });
  }

  /**
   * A team message/note is coordination progress for the snapshot that owns the
   * caller. Best effort: the blackboard write already happened and must never be
   * turned into a failed tool call by a snapshot hiccup.
   */
  function markTeamCoordination(exec) {
    if (typeof teamState.markCoordination !== 'function') return;
    const scope = teamScopeForExec(exec);
    if (scope === null) return;
    try {
      teamState.markCoordination(scope);
    } catch {
      // Advisory, like every other snapshot write.
    }
  }

  /**
   * The session-lead scopes of one host session. An external architect's
   * snapshot carries an `architect:` part even when it names the same session,
   * so it is never a flip target: only `lead:<session>` scopes are, and the
   * snapshot's own `sessionId` must match too.
   */
  function teamScopesForSession(sessionId) {
    if (typeof teamState.listTeams !== 'function') return [];
    try {
      return teamState.listTeams()
        .filter((team) => team?.sessionId === sessionId && typeof team.scope === 'string')
        .map((team) => team.scope)
        .filter((scope) => scope.length > 0
          && teamScopeOwner(scope).leadSessionId === sessionId
          && teamScopeOwner(scope).architectScope === null);
    } catch {
      return [];
    }
  }

  /**
   * Project a host-session turn boundary onto that session's team snapshots:
   * `turn/start` restarts a `waiting` team, `turn/end` turns a `running` team
   * with unsettled members into `waiting`, which is the status the pump and
   * `nextAction` read. Status-only and advisory: a missing method, a missing
   * snapshot or a failing store must never change the turn's outcome.
   */
  function projectTeamTurn(sessionId, phase) {
    const method = phase === 'end' ? 'markTurnEnd' : 'markTurnStart';
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    if (typeof teamState[method] !== 'function') return;
    for (const scope of teamScopesForSession(sessionId)) {
      try {
        teamState[method](scope);
      } catch {
        // Advisory, like every other snapshot write.
      }
    }
  }

  // The per-harness settings: where a program is taken from when the user chose
  // one, and the environment every process of that harness starts with. The
  // detector is told when a program moves; an injected detector is left alone.
  let detector = overrides.detector ?? null;
  const harnessSettings = overrides.harnessSettings ?? createHarnessSettings({
    store,
    detector: { invalidate: (ids) => detector?.invalidate?.(ids) },
  });
  const executableOverride = (id) => harnessSettings.executableOverride(id);
  const telemetryOff = () => harnessSettings.telemetryOff?.() === true;
  const harnessEnvironment = (harness) => mergeChildEnv(process.platform,
    harnessSettings.environment(harness), telemetryOff() ? TELEMETRY_OPT_OUT_ENV : null);
  const argumentsFor = (harness, args) => telemetryArguments(harness, args, telemetryOff());
  detector ??= createDetector({
    executableOverride,
    environmentFor: harnessEnvironment,
    argumentsFor,
  });
  const secrets = overrides.secrets ?? createSecrets({ file: path.join(path.dirname(stateFile), 'secrets.json') });
  const connections = createConnections({ store, secrets });
  const connectionPool = createConnectionPool({ connections, environmentFor: harnessEnvironment });
  const pooled = createPooledRunner({ connections, pool: connectionPool });
  // One runner for every path. A harness with a driver (the plans that run
  // through Claude Code, and any protocol driver) runs through it; every other
  // harness runs through its argv. Workers, the architect and the session
  // engine all start from here, so they all reach the same harnesses.
  const harnessDrivers = overrides.harnessDrivers ?? createHarnessDrivers({
    store, secrets, extra: overrides.drivers ?? null, environmentFor: harnessEnvironment, telemetryOff,
  });
  const runner = withDrivers(overrides.runner ?? createRunner({
    environmentFor: (entry) => harnessEnvironment(entry.id), argumentsFor,
  }), {
    drivers: harnessDrivers.drivers, pooled,
    trustedPiRpc: ['pi', 'omp'].filter((id) => !overrides.harnessDrivers && typeof overrides.drivers?.[id] !== 'function'),
    trustedWorkerQuestions: !overrides.harnessDrivers && typeof overrides.drivers?.codex !== 'function' ? ['codex'] : [],
  });
  const accounts = overrides.accounts ?? createAccounts({ store, environmentFor: harnessEnvironment, argumentsFor });
  const prices = createUsagePrices({ file: path.join(path.dirname(stateFile), 'usage-prices.json') });
  // ---- worker-side MCP -----------------------------------------------------
  // Beside state.json, like architects/workers.js do (an injected store may sit
  // in another directory than DSH_AGENT_HUB_STATE names).
  const stateDir = path.dirname(typeof store.file === 'string' && store.file.length > 0 ? store.file : stateFile);
  const architectDrafts = createArchitectDrafts({ directory: stateDir });
  const moodboards = overrides.moodboards ?? createMoodboards({ directory: stateDir });
  const visualProgress = createVisualProgress({ directory: stateDir });
  const boardAttachments = createMoodboardAttachments({ moodboards, directory: stateDir });
  async function boardSession(id) {
    const agent = ctx.get('agents')?.get(id) ?? (await ctx.get('sessionController')?.resolveAgent(id))?.agent;
    const cwd = agent?.session?.header?.cwd;
    if (!cwd || !path.isAbsolute(cwd)) throw Object.assign(new Error('请选择有项目目录的会话。'), { code: 'AGENT_HUB_INVALID' });
    return { id, cwd, busy: agent.status === 'running' };
  }
  async function readLocalSession(id, signal) {
    if (ctx.get('remoteAccess')?.allows?.({ kind: 'session', id }) === false) return null;
    const live = ctx.get('sessions')?.get?.(id) ?? ctx.get('agents')?.get?.(id)?.session;
    if (live) return live.header ?? live;
    const query = ctx.get('sessionQuery');
    try {
      const snapshot = query?.readTitleSnapshot ? await query.readTitleSnapshot(id, signal) : await query?.readSession?.(id, signal);
      return snapshot?.session ?? null;
    } catch (error) {
      if (error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') return null;
      throw error;
    }
  }
  const skillDeployment = createSkillDeployment({ directory: path.join(stateDir, 'skill-deployment') });
  const skillLibrary = createSkillLibrary({ directory: path.join(stateDir, 'skill-library') });
  const skillRules = createSkillRules({ directory: path.join(stateDir, 'skill-rules') });
  async function skillFileScope(id, signal) {
    const session = await readLocalSession(id, signal);
    if (!session?.cwd || !path.isAbsolute(session.cwd)) return null;
    const epoch = connections.contextEpoch(id);
    const configurations = new Map();
    const configFor = harness => ({
      env: harnessEnvironment(harness),
      connection: connections.find(id, harness),
    });
    function configuration(harness) {
      if (!configurations.has(harness)) configurations.set(harness, configFor(harness));
      return configurations.get(harness);
    }
    return {
      cwd: session.cwd,
      options: {
        environmentFor: harness => configuration(harness).env,
        connectionFor: harness => configuration(harness).connection,
        signal,
      },
      async current() {
        const latest = await readLocalSession(id, signal);
        if (latest?.cwd !== session.cwd || connections.contextEpoch(id) !== epoch) return false;
        return [...configurations].every(([harness, previous]) =>
          JSON.stringify(configFor(harness)) === JSON.stringify(previous));
      },
    };
  }
  async function deploySkill(id, name, selection, signal) {
    const scope = await skillFileScope(id, signal);
    if (!scope) return null;
    const { target, token, acknowledge, action } = selection;
    let { source } = selection;
    let plan = await skillDeploymentContext(scope.cwd, name, source, scope.options);
    if (!plan) return null;
    let saved = await skillLibrary.get(name);
    const stale = () => Object.assign(new Error('技能来源或部署位置已变化，请重新预览。'), { code: 'AGENT_HUB_CONFLICT' });
    async function assertCurrent() {
      if (!await scope.current()) throw stale();
      if (saved?.id && source === saved.id && (await skillLibrary.get(name))?.snapshot.digest !== saved.snapshot.digest) throw stale();
    }
    let deactivated = null;
    let gitExclude;
    if (action === 'remove-library') {
      await assertCurrent();
      signal?.throwIfAborted();
      if (skillDeployment.hasManagedSkill(name)) {
        throw Object.assign(new Error('请先停用所有工作区和连接中的同名托管部署。'), { code: 'AGENT_HUB_CONFLICT' });
      }
      skillLibrary.remove({ name, token });
      saved = null;
    } else if (action === 'save-library') {
      if (!plan.snapshot || !plan.sources.some(row => row.id === source)) throw stale();
      await assertCurrent();
      signal?.throwIfAborted();
      saved = await skillLibrary.save({ name, source, snapshot: plan.snapshot, token });
      source = saved.id;
    } else if (target) {
      const destination = plan.targets.find(row => row.id === target);
      const snapshot = saved && source === saved.id ? saved.snapshot : plan.snapshot;
      if (!destination || (!snapshot && action !== 'deactivate')) throw stale();
      if (action !== 'deactivate' && !acknowledge && skillSafetyFindings(snapshot.files).length) {
        throw Object.assign(new Error('请确认已核对技能中的发现项。'), { code: 'AGENT_HUB_INVALID' });
      }
      await assertCurrent();
      const result = await skillDeployment.apply({ target: destination, snapshot, token, action, signal, assertCurrent });
      gitExclude = result.gitExclude;
      if (action === 'deactivate') {
        deactivated = { removed: result.removed, kept: result.kept, keptCount: result.keptCount };
        plan = await skillDeploymentContext(scope.cwd, name, source, scope.options);
        if (!plan) throw stale();
      }
    }
    const { sources, targets, truncated } = plan;
    const snapshot = saved && source === saved.id ? saved.snapshot : plan.snapshot;
    const libraryImport = plan.snapshot && source !== saved?.id
      ? await skillLibrary.preview({ name, source, snapshot: plan.snapshot }) : null;
    const library = saved ? { name: saved.name, id: saved.id, fileCount: saved.fileCount, savedAt: saved.savedAt } : null;
    const removal = library ? skillLibrary.previewRemoval({ name }) : null;
    const libraryRemoval = removal ? { ...removal, blocked: skillDeployment.hasManagedSkill(name) } : null;
    if (library) sources.push({ id: library.id, harness: 'library', scope: 'user', location: '本机技能库' });
    const findings = snapshot ? skillSafetyFindings(snapshot.files) : [];
    const state = await skillDeployment.inspect({ targets, snapshot, signal });
    await assertCurrent();
    return {
      name, sources, source: sources.some(row => row.id === source) ? source : null,
      fileCount: snapshot?.files.length ?? null, findings, truncated, targets: state.targets, library, libraryImport, libraryRemoval,
      ...(deactivated ? { deactivated } : {}),
      ...(gitExclude ? { gitExclude } : {}),
    };
  }
  async function manageSkillRule(id, { name, markdown, target, token, action, acknowledge }, signal) {
    const scope = await skillFileScope(id, signal);
    if (!scope) return null;
    const targets = await skillRuleTargets(scope.cwd, scope.options);
    if (!targets) return null;
    const findings = markdown ? skillSafetyFindings([{ relative: 'RULE.md', bytes: Buffer.from(markdown) }]) : [];
    async function assertCurrent() {
      signal?.throwIfAborted();
      if (!await scope.current()) {
        throw Object.assign(new Error('会话工作区或连接已变更，请重新预览规则。'), { code: 'AGENT_HUB_CONFLICT' });
      }
    }
    let gitExclude;
    if (action) {
      const destination = targets.find(row => row.id === target);
      if (!destination) {
        throw Object.assign(new Error('规则部署位置已变化，请重新预览。'), { code: 'AGENT_HUB_CONFLICT' });
      }
      if (action !== 'deactivate' && !acknowledge && findings.length) {
        throw Object.assign(new Error('请确认已核对规则中的发现项。'), { code: 'AGENT_HUB_INVALID' });
      }
      ({ gitExclude } = await skillRules.apply({ name, markdown, target: destination, token, action, signal, assertCurrent }));
    }
    const view = await skillRules.inspect({ name, markdown, targets, signal, assertCurrent });
    return { ...view, ...(name ? { name } : {}), findings, ...(gitExclude ? { gitExclude } : {}) };
  }
  const turnChanges = overrides.turnChanges ?? createTurnChanges({ directory: stateDir });
  const changeReview = createChangeReview({ turnChanges });
  const designReview = createDesignReview();
  const workerBridgeFile = path.join(stateDir, 'mcp-worker.json');
  const workerConfigFile = path.join(stateDir, 'mcp-worker-claude.json');
  const workerMcpHolder = { current: null };
  let subagentScheduler;
  function syncWorkerSession(worker) {
    const rootId = worker?.leadSessionId;
    if (disposed || worker?.architectScope || typeof rootId !== 'string' || !rootId) return;
    void syncTeamSessions(rootId, () => {
      const retained = store.listWorkers(60);
      const owned = retained.filter(row => row.leadSessionId === rootId && !row.architectScope);
      const parents = new Set([`session:${rootId}`, ...owned.map(row => row.id)]);
      const children = (subagents.roster?.() ?? []).filter(row => parents.has(row.parentId));
      // Other workers contribute only task ownership, to disambiguate legacy roster links.
      const ownership = retained.map(({ id, taskId }) => ({ id, taskId }));
      return [owned, children, ownership];
    }).catch(reportTeamSessionError);
  }
  const workers = overrides.workers ?? createWorkers({
    store, detector, runner, secrets, accounts, pooled, connections, turnChanges,
    engine: { sessionTeamProfileId: (sessionId) => engine.sessionTeamProfileId?.(sessionId) },
    executableOverride,
    failoverWorker,
    mailboxBrief: (worker) => coordination.unreadBrief?.(worker.id, coordinationOwner({ worker }).scope),
    approveWorker: (sessionId, signal) => engine.workerApproval?.(sessionId, signal),
    askWorkerQuestions: (sessionId, turn) => engine.workerQuestions?.(sessionId, turn),
    // Every settlement/cancel/orphan advances the snapshot's dispatch
    // watermark, which is what nextAction compares before it wakes the lead.
    onWorkerResult: (worker) => {
      syncWorkerSession(worker);
      if (typeof teamState.markWorkerResult !== 'function') return;
      const scope = workerScopeOf(worker);
      if (scope === null) return;
      try {
        teamState.markWorkerResult(scope);
      } catch {
        // A snapshot write must never change a worker outcome.
      }
    },
    children: {
      hasPending: (id, except) => subagentScheduler?.hasPending(id, except),
      report: (id, rows) => subagentScheduler?.report(id, rows),
      review: (id, signal) => subagentScheduler.review(id, signal),
      stop: (id) => subagentScheduler?.stop(id),
      notify: () => subagentScheduler?.notify(),
      starting: (id) => subagentScheduler?.starting(id),
      existingBrief: (id) => subagentScheduler?.existingBrief(id),
    },
    openHostTools: (entry, worker, record, runId, tracking) => {
      if (record?.configPath !== workerConfigFile) return undefined;
      if (entry.adapter !== 'claude' && entry.aliasOf !== 'claude' && !supportsTurnMcp(entry.id)) return null;
      const shared = workerMcpHolder.current;
      const catalog = [...moodboardToolNames, 'agent_hub_team_notes', 'agent_hub_team_messages', 'agent_hub_checkpoint_worker'];
      const subWorker = worker.taskId && store.getSection?.('subagents')?.some((row) => row.id === worker.taskId);
      // The teammate directory is for the architect/lead and direct workers;
      // a one-level sub-worker keeps the catalog it already had.
      if (!subWorker) catalog.unshift('agent_hub_subagents', 'agent_hub_team_directory');
      const tools = new Map();
      for (const name of catalog) {
        const definition = shared?.tools?.get(name);
        if (!definition) continue;
        tools.set(name, { ...definition, execute(args, exec) {
          const current = store.getWorker(worker.id);
          if (current?.status !== 'running' || current.runId !== runId) {
            return { ok: false, error: 'This worker run is no longer active.' };
          }
          return definition.execute(args, { ...exec, worker: current });
        } });
      }
      return openTurnMcp({ tracking, mcp: { tools, calls: shared?.calls }, cwd: worker.cwd,
        sandbox: sandboxOfApproval(worker.approval), readTools: catalog, dynamic: entry.id === 'codex' });
    },
  });
  let workerMcpPromise = null;

  /**
   * The `mcp` record injected into worker starts, built once.
   *
   * `null` means "no MCP" and never throws: a bridge that failed to become
   * ready degrades to a plain worker instead of breaking dispatch. The config
   * is written to a 0600 file first, because workers.js sanitizes a `{ config }`
   * record before storing it and drops `env` — the one field that tells the
   * bridge where its discovery file is.
   */
  function workerMcpRecord() {
    // Real workers recognize this persisted path as a request for the host's
    // per-run bridge. Only legacy worker-manager overrides consume the file.
    if (!overrides.workers) return { configPath: workerConfigFile };
    if (!workerMcpPromise) {
      workerMcpPromise = (async () => {
        try {
          const bridge = workerMcpHolder.current;
          if (!bridge) return null;
          await bridge.ready;
          const config = workerMcpConfig({ file: bridge.file, bridgePath: MCP_BRIDGE });
          try {
            fs.mkdirSync(stateDir, { recursive: true });
            fs.writeFileSync(workerConfigFile, JSON.stringify(config, null, 2), { mode: 0o600 });
            try { fs.chmodSync(workerConfigFile, 0o600); } catch { /* Windows */ }
            return { configPath: workerConfigFile, allowedTools: config.allowedTools };
          } catch (failure) {
            warn(ctx, `could not write the worker MCP config: ${failure?.message ?? failure}`);
            return { config, allowedTools: config.allowedTools };
          }
        } catch (failure) {
          warn(ctx, `worker MCP unavailable: ${failure?.message ?? failure}`);
          return null;
        }
      })();
    }
    return workerMcpPromise;
  }

  /**
   * The seam: registerTools/tasks/routes get this manager, so a worker start,
   * queued dispatch or follow-up carries the hub MCP config unless the caller
   * passed its own. Methods that inject MCP call through the live manager
   * property (so a caller that swaps a method still wins).
   */
  function withWorkerMcp(manager) {
    if (!manager || typeof manager !== 'object') return manager;
    const inject = async (options) => {
      const input = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
      // An explicit caller-supplied record (path or config) is never replaced.
      if (input.mcp !== undefined && input.mcp !== null) return input;
      let record = null;
      try { record = await workerMcpRecord(); } catch { record = null; }
      return record ? { ...input, mcp: record } : input;
    };
    const wrapped = { ...manager };
    if (typeof manager.start === 'function') {
      wrapped.start = async (options) => manager.start(await inject(options));
    }
    if (typeof manager.createQueued === 'function') {
      // A durable worker gets the same per-run bridge a direct start gets; the
      // queue row is not written until the (cached) config is ready.
      wrapped.createQueued = async (options) => manager.createQueued(await inject(options));
    }
    if (typeof manager.createQueuedBatch === 'function') {
      wrapped.createQueuedBatch = async (specs) => {
        const injected = Array.isArray(specs) ? await Promise.all(specs.map(inject)) : specs;
        return manager.createQueuedBatch(injected);
      };
    }
    if (typeof manager.followup === 'function') {
      wrapped.followup = async (options) => manager.followup(await inject(options));
    }
    return wrapped;
  }
  const toolWorkers = withWorkerMcp(workers);

  const worktrees = overrides.worktrees ?? createWorktrees({ store });
  const boardTerminal = overrides.boardTerminal ?? createBoardTerminal({ subprocess: () => ctx.get('subprocess') });
  const boardRunPreview = createBoardRunPreview();
  const boardGithub = overrides.boardGithub ?? createBoardGithub();
  const workspaceRoots = () => ctx.get('workspaceRegistry')?.list?.()?.map(workspace => workspace.path) ?? [];
  const githubPullWrites = new Set();
  const { githubTaskCheckout } = createBoardGithubScope(workspaceRoots, worktrees);
  const tasks = overrides.tasks ?? createTasks({ store, workers: toolWorkers, worktrees, github: {
    checkout: task => disposed || githubPullWrites.has(task.id) ? null : githubTaskCheckout(task),
    detect: (cwd, turn) => boardGithub.detectPullRequest?.(cwd, turn),
  } });
  const approvals = overrides.approvals ?? createApprovals({ store });
  const models = overrides.models ?? createModelDiscovery({
    store, detector, secrets, environmentFor: harnessEnvironment, argumentsFor,
    executableFor: (harness) => harnessSettings.executableOverride(harness) ?? detector.get(harness)?.path ?? null,
  });
  const codexPreferenceKey = randomBytes(32);
  function codexPreferenceTarget(connectionId) {
    const row = connectionId ? connections.list().connections.find(item => item.id === connectionId && item.provider === 'codex') : null;
    if (connectionId && !row) return null;
    const launch = connections.launch(row);
    const connection = {
      executable: launch?.executable ?? executableOverride('codex') ?? detector.get('codex')?.path,
      args: launch?.args ?? [],
      env: mergeChildEnv(process.platform, harnessEnvironment('codex'), launch?.env),
    };
    const cwd = os.homedir();
    const revision = createHmac('sha256', codexPreferenceKey)
      .update(JSON.stringify([cwd, connectionId, row?.revision, connection])).digest('hex');
    return { cwd, connection, revision };
  }
  async function codexGlobalPreferences({ connectionId, id, value, revision, signal }) {
    const target = codexPreferenceTarget(connectionId);
    if (!target) return null;
    function assertCurrent() {
      signal?.throwIfAborted();
      if (codexPreferenceTarget(connectionId)?.revision !== target.revision) {
        throw Object.assign(new Error('Codex 程序或连接已变化，请刷新偏好后重试。'), { code: 'AGENT_HUB_CONFLICT' });
      }
    }
    if (id) {
      if (revision !== target.revision) {
        throw Object.assign(new Error('Codex 程序或连接已变化，请刷新偏好后重试。'), { code: 'AGENT_HUB_CONFLICT' });
      }
      return models.writeCodexGlobalPreference(id, value, { ...target, signal, assertCurrent });
    }
    const result = await models.readCodexGlobalPreferences({ ...target, signal });
    assertCurrent();
    return { ...result, revision: target.revision };
  }
  const accountQuota = createAccountQuotaPanel({ accounts, connections, connectionPool, quota: overrides.codexQuota ?? createCodexQuota({
    command: account => account.launch?.executable || executableOverride('codex') || detector.get('codex')?.path,
    env: account => mergeChildEnv(process.platform, harnessEnvironment('codex'), account.launch?.env),
    args: account => account.launch?.args ?? [],
  }) });
  const usage = overrides.usage ?? createUsage({
    store, secrets, connections,
    environmentFor: id => mergeChildEnv(process.platform,
      id === 'claude' ? providerEnv(store.get(), secrets, id).env : null,
      harnessEnvironment(id)),
  });
  // Release checks read the injected detector (never a private probe) and keep
  // their snapshot in the store's `updates` section.
  const updates = overrides.updates ?? createUpdates({ store, detect: detector });
  const coordination = overrides.coordination ?? createCoordination({ store });
  const urgentMessagePrefix = 'agent-hub-urgent-full-';

  function sendTeamMessage(input, exec) {
    if (input.urgent !== undefined && typeof input.urgent !== 'boolean') throw new Error('urgent must be a boolean.');
    const { worker, sessionId, architectScope, scope } = coordinationOwner(exec);
    const teammates = store.listWorkers(60).filter((row) => architectScope ? row.architectScope === architectScope
      : sessionId ? row.leadSessionId === sessionId : worker?.cwd && !row.leadSessionId && !row.architectScope && row.cwd === worker.cwd);
    const to = typeof input.to === 'string' ? input.to.trim() : input.to;
    const from = worker?.id ?? ((sessionId || architectScope) && !exec?.userAction ? 'architect' : input.from);
    const permitted = (recipient) => teammates.some((row) => row.id === recipient);
    if (scope && !['all', 'user', 'architect'].includes(to) && !permitted(to)) throw new Error('Recipient does not belong to this team.');
    if (input.key === undefined && input.urgent !== true) {
      const sent = { message: coordination.send({ ...input, from, to }, { scope }) };
      markTeamCoordination(exec);
      return sent;
    }
    const recipients = scope ? teammates.filter((row) => ['running', 'parked'].includes(row.status)).map(({ id }) => id) : null;
    if (recipients && worker && (sessionId || architectScope)) recipients.push('architect');
    const sent = coordination.sendTracked({ ...input, from, to }, { scope, recipients,
      deliver(message, text, onDelivered) {
        if (message.to === 'architect' && architectScope) return architect.notifyMailbox?.(architectScope) === true;
        if (message.to === 'architect' && sessionId) {
          return engine.wakeTeamLead?.(sessionId, { id: `${onDelivered ? urgentMessagePrefix : 'agent-hub-urgent-preview-'}${message.id}`,
            role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }) === true;
        }
        return permitted(message.to) && workers.steer?.(message.to, { id: message.id, text, onDelivered }) === true;
      },
    });
    markTeamCoordination(exec);
    return sent;
  }
  const prompt = createPrompt({ store });

  // The sub-worker roster is constructed with its injected `runTurn`, so it
  // needs a handle to itself: `runTurn` settles the row via `complete`.
  const roster = { current: null };
  const rosterTurns = new Set();

  function supportsSubagentApproval(agent, mode) {
    if (typeof workers.supportsSubagentApproval === 'function') {
      return workers.supportsSubagentApproval(agent, mode) === true;
    }
    const entry = getAgent(agent);
    if (mode === 'ask') return Boolean(entry?.adapter);
    if (entry && PI_RPC_HARNESSES.includes(entry.id)) {
      return runner.supportsSubagentApproval?.(entry, mode) === true;
    }
    return approvalModeSupported(entry?.adapter, mode);
  }

  /** The CLI worker record that already ran a sub-worker turn, if any. */
  function subagentWorker(worker, parent, approval) {
    let rows = [];
    try { rows = store.listWorkers(60); } catch { rows = []; }
    const checkout = workerCheckoutKey(parent?.cwd);
    return rows.find((row) => row?.taskId === worker.id && row.sessionId && row.agent === worker.provider
      && row.model === worker.model && row.approval === approval
      && (!parent || workerCheckoutKey(row.cwd) === checkout)) ?? null;
  }

  function staffingContext(teamProfileId, detection) {
    return {
      state: resolveTeamScope(store.get(), teamProfileId).state,
      detection: detection ?? routeDetectionCached(detector, executableOverride),
      secrets,
    };
  }

  function chooseSubagentModel(assignment) {
    const context = staffingContext(assignment.teamProfileId, assignment.detection);
    const named = namedTeamOf(context.state);
    const requested = assignment.model === 'auto';
    if (named && requested && (assignment.agent || assignment.providerId)) {
      throw new Error('For automatic team routing, omit agent and provider_id.');
    }
    if (!requested && (assignment.agent || assignment.model || assignment.providerId || (!named && !routingByDefault(context)))) return null;
    const route = routeTask({ ...context, text: assignment.task, files: assignment.files.length,
      languages: assignment.languages, failed: assignment.failed });
    if (!route.ok && (named || !route.off)) throw new Error(route.error);
    return route.pick ? routedChoice(route) : requested ? { model: undefined } : null;
  }

  // MiniMax plan runs over the ACP driver (see workers.js), and `full` runs
  // on every catalog row whose launch enforces Full access
  // (`fullAccessSupported`); every other mode stays with the
  // permission-flag adapters.
  function sameModelWorkerTarget(agent, model, approval, supportsApproval = (harness) =>
    supportsSubagentApproval(harness.id, approval), teamProfileId) {
    let pool;
    try { pool = routingPool({ ...staffingContext(), teamProfileId, includeRosterSelection: true }); } catch { return null; }
    const failed = pool.find((entry) => entry.provider === agent && entry.model === model) ?? { provider: agent, model, name: model };
    return sameModelAlternatives(store.getModelHealth(), failed, pool, { resolveCard }).find((entry) => {
      const harness = getAgent(entry.provider);
      if (!harness || !supportsResume(harness)) return false;
      const executable = harness.aliasOf ?? harness.id;
      return Boolean(executableOverride(executable) || detector.get(executable)?.installed) && supportsApproval(harness);
    });
  }

  function failoverWorker(worker, { status, error }) {
    if (worker.taskId && store.getSection?.('subagents')?.some((row) => row.id === worker.taskId)) return null;
    const failed = status === 'failed';
    const health = failed ? recordFailure(store.getModelHealth(), worker.agent, worker.model, error || 'the run failed')
      : recordSuccess(store.getModelHealth(), worker.agent, worker.model);
    if (health.ok && health.json) store.saveModelHealth(health.registry);
    if (!failed || (worker.failovers ?? 0) + 1 >= WORKER_MAX_ATTEMPTS) return null;
    const next = sameModelWorkerTarget(worker.agent, worker.model, worker.approval, undefined, worker.teamProfileId);
    if (!next) return null;
    let scopedState;
    try { scopedState = resolveTeamScope(store.get(), worker.teamProfileId).state; } catch { return null; }
    const named = namedTeamOf(scopedState);
    const pick = named ? staffNamedTeam(named, {
      agent: next.provider,
      model: next.model,
      ...(Object.hasOwn(next, 'rosterProviderId')
        ? { providerId: next.rosterProviderId, exactProvider: true }
        : {}),
      effort: worker.effort,
    }) : null;
    return { agent: next.provider, model: next.model, providerId: pick?.providerId ?? null, effort: pick?.effort ?? worker.effort };
  }

  function subagentFailover(worker, result, approval) {
    const next = sameModelWorkerTarget(result.agent, result.model, approval,
      (harness) => supportsSubagentApproval(harness.id, approval), worker.teamProfileId);
    return next ? roster.current.restaff(worker.id, next, result.error ?? 'the run failed') : null;
  }

  /** A sub-worker turn is a self-contained CLI prompt (it cannot see this chat). */
  function subagentPrompt(worker, args = {}) {
    const deps = Array.isArray(args.dependsOn) && args.dependsOn.length > 0
      ? `Your dependencies have settled: ${args.dependsOn.join(', ')}.\n`
      : '';
    return [
      `You are sub-worker ${worker.id} (${worker.name}) of ${args.parentId}.`,
      'You cannot see the parent conversation, so treat this prompt as the whole brief.',
      deps,
      'Report back with the files you changed and the checks you ran. Do not start sub-workers of your own.',
      '',
      'Task:',
      String(args.task ?? ''),
    ].filter((line) => line !== '').join('\n');
  }

  /**
   * runTurn(worker, { task, dependsOn, parentId }) — the roster's one side
   * effect. It runs a real worker turn through the worker manager (same
   * provider/model/effort/providerId/task plumbing as agent_hub_worker_start,
   * plus a follow-up when the CLI session already exists) and then settles the
   * roster row with `complete(id, { ok })`.
   *
   * It uses the unwrapped manager so only our per-run coordination catalog is
   * attached. Sub-workers have no dispatch tools of their own.
   */
  async function runSubagentTurn(worker, args = {}) {
    const settle = (ok, error) => {
      if (disposed) return;
      try {
        if (!ok && error) {
          roster.current?.checkpoint?.(worker.id, {
            summary: `sub-worker turn failed: ${error}`.slice(0, 4_000),
            nextSteps: 'Retry with another turn, or cancel this sub-worker.',
            blocker: error.slice(0, 1_000),
          });
        }
        roster.current?.complete?.(worker.id, { ok, reason: error?.slice(0, 500) });
      } catch (failure) {
        warn(ctx, `could not settle sub-worker ${worker.id}: ${failure?.message ?? failure}`);
      }
    };
    const prompt = subagentPrompt(worker, args);
    let settled;
    try {
      let firstAttempt = true;
      for (;;) {
        const parent = store.getWorker?.(args.parentId);
        const parentSession = args.parentId?.startsWith('session:')
          ? ctx.get?.('sessions')?.get?.(args.parentId.slice('session:'.length)) : null;
        const approval = subagentApproval(worker, parent);
        const readOnly = approval === 'plan';
        validateChildScope(parent, worker.files ?? [], readOnly);
        if (!supportsSubagentApproval(worker.provider, approval)) {
          const name = getAgent(worker.provider)?.name ?? worker.provider;
          throw new Error(`${name} does not support approval mode "${approval}" for sub-workers`);
        }
        const previous = firstAttempt ? subagentWorker(worker, parent, approval) : null;
        settled = previous
          ? await workers.followup({ id: previous.id, prompt, requireSubagentApproval: true, wait: true })
          : await workers.start({
            agent: worker.provider,
            prompt,
            model: worker.model,
            effort: worker.effort,
            providerId: worker.providerId,
            ...(typeof worker.teamProfileId === 'string' && worker.providerId !== undefined ? { exactProvider: true } : {}),
            name: worker.name,
            taskId: worker.id,
            leadSessionId: parent?.leadSessionId ?? parentSession?.id,
            architectScope: parent?.architectScope,
            exec: { teamProfileId: worker.teamProfileId },
            files: worker.files,
            readOnly,
            approval,
            requireSubagentApproval: true,
            ...(parent?.cwd || parentSession?.header?.cwd ? { cwd: parent?.cwd ?? parentSession.header.cwd } : {}),
            ...(!overrides.workers ? { mcp: { configPath: workerConfigFile } } : {}),
            wait: true,
          });
        if (disposed || !settled || settled.status === 'cancelled' || overrides.workers || overrides.subagents) break;
        const failed = settled.status === 'failed';
        const health = failed ? recordFailure(store.getModelHealth(), settled.agent, settled.model, settled.error || 'the run failed')
          : recordSuccess(store.getModelHealth(), settled.agent, settled.model);
        if (health.ok && health.json) store.saveModelHealth(health.registry);
        if (!failed) break;
        const next = subagentFailover(worker, settled, approval);
        if (!next) break;
        worker = next;
        firstAttempt = false;
      }
    } catch (error) {
      settle(false, String(error?.message ?? error));
      throw error;
    }
    if (!settled) return null;
    if (settled.status === 'cancelled') {
      if (!disposed && roster.current.roster(args.parentId).some((row) => row.id === worker.id && ['running', 'idle', 'blocked'].includes(row.status))) {
        roster.current.cancel(worker.id, { reason: 'worker stopped' });
      }
    } else {
      const ok = settled.status !== 'failed';
      settle(ok, ok ? null : String(settled.error ?? 'worker turn failed'));
    }
    return settled ?? null;
  }

  /** Start one turn, tracked so dispose can drop the in-flight references. */
  function dispatchSubagentTurn(worker, args) {
    const promise = runSubagentTurn(worker, args);
    rosterTurns.add(promise);
    // `finally` both settles the bookkeeping and keeps the rejection handled by
    // the chain; route/tool callers still see it and report the failure.
    return promise.finally(() => rosterTurns.delete(promise));
  }

  const subagents = overrides.subagents ?? createSubagents({
    store,
    hasRunningTurn: workers.hasRunningTurn,
    routeAssignment: chooseSubagentModel,
    supportsApproval: supportsSubagentApproval,
    // The omitted-mode default keeps its pre-widening scope: the argv
    // permission-flag adapters, plus Pi/OMP only while the live manager's
    // trusted RPC capability actually answers (`full` there was never a
    // catalog promotion). Every newly exposed harness stays `ask`.
    fullByDefault: (provider) => {
      const entry = getAgent(provider);
      if (!entry) return false;
      if (permissionSupported(entry.adapter)) return true;
      return PI_RPC_HARNESSES.includes(entry.id) && supportsSubagentApproval(entry.id, 'full') === true;
    },
    runTurn: (worker, args = {}) => dispatchSubagentTurn(worker, {
      task: args.task,
      dependsOn: args.dependsOn,
      parentId: args.parentId,
    }),
  });
  roster.current = subagents;
  if (!overrides.workers && !overrides.subagents) {
    subagentScheduler = createSubagentScheduler({ store, roster: subagents, workers,
      onError: (error) => warn(ctx, `sub-worker scheduler: ${error?.message ?? error}`) });
  }

  const mcpHolder = { current: null };
  const mcpProxy = {
    get ready() { return mcpHolder.current.ready; },
    get file() { return mcpHolder.current.file; },
    get tools() { return mcpHolder.current.tools; },
    get calls() { return mcpHolder.current.calls; },
    get info() { return mcpHolder.current.info; },
  };
  const architect = overrides.architect ?? createArchitect({ store, runner, detector, executableOverride, mcp: mcpProxy, connections, workers: toolWorkers, coordination, teamState });
  // The resident pump: settled workers wake the waiting architect through the
  // same resume path as the HTTP resume route. It is created after the store,
  // team snapshots and architect exist, and started at the end of activation so
  // it cannot tick against a half-wired host. Tests inject `teamPump`
  // (a fake instance) or `teamPumpTimer` (a fake setInterval/clearInterval).
  const teamPumpOptions = overrides.teamPumpOptions && typeof overrides.teamPumpOptions === 'object'
    ? overrides.teamPumpOptions : {};
  const teamPump = overrides.teamPump === false
    ? null
    : overrides.teamPump ?? createTeamPump({
      ...teamPumpOptions,
      architect,
      teamState,
      store,
      // The manager's orphan sweep is the pump's first action on every tick.
      // A fake/injected manager without it simply has nothing to reconcile.
      ...(typeof teamPumpOptions.reconcileOrphans === 'function'
        ? {}
        : typeof workers.reconcileOrphans === 'function'
          ? { reconcileOrphans: (options) => workers.reconcileOrphans(options) }
          : { reconcileOrphans: null }),
      // The durable queue drains on the same tick, before the wake decision.
      // An injected manager without it simply has no queued rows to launch.
      ...(typeof teamPumpOptions.pumpQueued === 'function'
        ? {}
        : typeof workers.pumpQueued === 'function'
          ? { pumpQueued: (options) => workers.pumpQueued(options) }
          : { pumpQueued: null }),
      ...(overrides.teamPumpTimer ? { timer: overrides.teamPumpTimer } : {}),
    });
  // The session engine: every harness whose output can be read becomes a DSH
  // provider route, so the conversation itself can run on that CLI.
  const tokenSaver = createTokenSaver({ store });
  const rtk = overrides.rtk ?? createRtk();
  void rtk.get().catch(() => {});
  const tokenSaverContext = (agent, message) => {
    const id = agent?.session?.id ?? agent?.id;
    if (!id || !message?.id || message.source?.kind !== 'user') return '';
    const blocks = typeof message.content === 'string' ? [message.content] : Array.isArray(message.content) ? message.content : [];
    const body = blocks.map(block => typeof block === 'string' ? block : block?.type === 'text' ? block.text : '').join('');
    if (/^\s*\//.test(body)) return '';
    const route = agent.options ?? agent.session?.requestHeader?.()?.config;
    const routeKey = JSON.stringify([route?.provider ?? null, route?.model ?? null, connections.contextEpoch(id)]);
    return tokenSaver.context(id, { routeKey, messageId: message.id, rtkAvailable: rtk.cached().available });
  };
  const taskLimits = createTaskLimits({ ctx, store, connections, connectionPool,
    isActive: (id) => engine.isActive?.(id) || nativeConsole.isActive(id),
    isSelectingModel: (id) => engine.isSelectingConnection?.(id),
    onError: (error) => warn(ctx, `task limit recovery: ${error?.message ?? error}`) });
  const codexMetadata = createCodexMetadata({ ctx, store, models,
    target: id => engine.codexMetadataTarget?.(id),
    busy: (id, resuming) => engine.isActive?.(id) || engine.isSelectingConnection?.(id) || (!resuming && nativeConsole.isActive(id))
      || (!resuming && ctx.get?.('agents')?.get?.(id)?.status === 'running'),
    onError: error => warn(ctx, `Codex 会话元数据同步: ${error?.message ?? error}`),
  });
  const engine = overrides.engine ?? createEngine({
    taskLimits, turnChanges, tokenSaverContext, beforeCodexResume: codexMetadata.beforeResume,
    nativeConsoleActive: id => nativeConsole.isActive(id),
    onWarn: message => warn(ctx, message),
    store,
    detector,
    runner,
    models,
    mcp: mcpProxy,
    connections,
    connectionPool,
    harnesses: harnessDrivers.harnesses,
    drivers: harnessDrivers.drivers,
    environmentFor: harnessEnvironment,
    executableOverride,
    claudeFamilyLaunch: harness => configuredClaudeFamily(harness, { store, secrets }),
  });
  const reportTeamSessionError = error => warn(ctx, `team child session: ${error?.message ?? error}`);
  const syncTeamSessions = createTeamSessions({ ctx, engine, onError: reportTeamSessionError });
  const nativeConsole = createNativeConsole({ engine, terminal: boardTerminal,
    beforeResume: codexMetadata.beforeResume,
    prepareHarness: (source, launch, signal, assertCurrent) => engine.prepareNativeHarness?.(source, launch, signal, assertCurrent),
    resolveLaunch: options => resolveNativeConsoleLaunch({ ...options, telemetryOff: telemetryOff() }) });
  const usageActivity = createUsageActivity({
    ctx, store, connections, prices, engine, environmentFor: harnessEnvironment,
    tokenSaverSince: sessionId => tokenSaver.measurementSince(sessionId, { rtkAvailable: rtk.cached().available }),
  });
  const conversationImport = createConversationImport({ ctx, engine, detector, environmentFor: harnessEnvironment, argumentsFor });
  const workerReviews = createWorkerReviews({ store, workers: toolWorkers,
    onError: (error) => warn(ctx, `worker review could not start: ${error?.message ?? error}`) });
  const toolRegistry = registerTools(ctx, {
    store, teamState, turnChanges, moodboards, visualProgress, designReview,
    detector,
    runner,
    executableOverride,
    secrets,
    accounts,
    pooled,
    workers: toolWorkers,
    workerReviews,
    architect,
    tasks,
    worktrees,
    approvals,
    models,
    coordination,
    sendTeamMessage,
    subagents,
    subagentScheduler,
    updates,
    mcp: mcpProxy,
    // What a routed run reads of its checkout (`model_routing.rs::repo_languages`).
    repoLanguages,
    // Model health (`model_health.rs`): a run's own outcome pauses or clears its
    // model, kept in the hub state so a restart keeps the pauses.
    health: {
      recordFailure(provider, model, reason) {
        const next = recordFailure(store.getModelHealth(), provider, model, reason);
        if (next.ok) store.saveModelHealth(next.registry);
      },
      recordSuccess(provider, model) {
        const next = recordSuccess(store.getModelHealth(), provider, model);
        // Most runs succeed: the reference skips the write when nothing changes.
        if (next.ok && next.json !== null) store.saveModelHealth(next.registry);
      },
    },
  });
  const mcp = overrides.mcp ?? createMcp({
    tools: toolRegistry,
    file: path.join(path.dirname(stateFile), 'mcp.json'),
  });
  mcpHolder.current = mcp;
  // The worker-facing server shares the registry but serves only the dispatch
  // subset; its discovery file is what the worker config's env points at.
  const workerBridge = overrides.workerMcp ?? createMcp({
    tools: toolRegistry,
    ...(overrides.workers ? { file: workerBridgeFile } : {}),
    allowedTools: WORKER_ALLOWED_TOOLS,
  });
  workerMcpHolder.current = workerBridge;
  prompt.register(ctx);
  const btw = createBtw({ store, ctx, connections, engine, onWarn: message => warn(ctx, message) });
  const rewind = createPromptRewind({ ctx, connections, store });
  const threadFind = createThreadFind({ ctx });
  const sessionExport = createSessionExport({ ctx });
  ctx.on('agent/assistant-stream', btw.stream);
  ctx.inject(['commands'], (commandCtx) => {
    if (typeof commandCtx.commands?.register === 'function') {
      commandCtx.effect(() => commandCtx.commands.register(btw.command), 'agent-hub: /btw');
      commandCtx.effect(() => commandCtx.commands.register(sessionExport.command), 'agent-hub: /export-md');
      commandCtx.effect(() => commandCtx.commands.register(recipeCommand(stateDir, ctx, engine)), 'agent-hub: /recipes');
      commandCtx.effect(() => commandCtx.commands.register({
        name: 'console', description: '打开当前会话的原生终端',
        input: { hint: '可选：要在终端中插入的斜杠命令' }, recordInput: false,
        async handler({ agent, rawInput, signal }) {
          const command = rawInput.trim();
          if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(rawInput) || (command && !/^\/(?:[\p{L}\p{N}_:.-]+|\?)(?:\s|$)/u.test(command))) {
            return { kind: 'error', text: '请输入一条没有控制字符的斜杠命令。' };
          }
          if (command.length > 4096 || Buffer.byteLength(command) > 8180) {
            return { kind: 'error', text: '命令最多可包含 4,096 个字符，且不得超过 8,180 字节。' };
          }
          if (!agent?.id || !await readLocalSession(agent.id, signal)) return { kind: 'error', text: '找不到此会话。' };
          if (!engine.nativeConsoleState(agent.id).available) {
            return { kind: 'error', text: '当前会话无法打开原生终端。请检查所选 CLI、权限和续接状态。' };
          }
          // DSH records result text with command/done and forwards it to the dispatching client.
          return { kind: 'success', text: command };
        },
      }), 'agent-hub: /console');
      commandCtx.effect(() => commandCtx.commands.register({
        name: 'jobs', description: '查看当前 Codex 会话的后台任务', recordInput: false,
        async handler({ agent, rawInput, signal }) {
          if (rawInput?.trim()) return { kind: 'error', text: '请直接发送 /jobs，然后在列表里选择要停止的任务。' };
          if (!agent?.id || !await readLocalSession(agent.id, signal)) return { kind: 'error', text: '找不到此会话。' };
          const selection = ctx.get('sessionProjections')?.stateOf?.(agent.session, 'modelSelection');
          const choice = selection?.pending ?? agent.session?.requestHeader?.()?.config
            ?? (agent.options?.provider ? agent.options : null) ?? ctx.get('agentDefaultModel')?.currentSelection?.();
          if (choice?.provider !== 'agent-hub:codex') return { kind: 'error', text: '请先将此会话切换到 Codex。' };
          return { kind: 'success', text: '已打开 Codex 后台任务。' };
        },
      }), 'agent-hub: /jobs');
    }
  });

  // Warm the cache without delaying plugin activation. A missing CLI is normal.
  // A harness the user never opened the settings for still has to show its
  // models in DSH's catalog, or it could not be picked as the conversation's
  // agent. `overrides.warm === false` keeps the preview from listing models,
  // which would start the installed programs.
  detector.snapshot()
    .then(() => (overrides.warm === false ? undefined : engine.warm()))
    .catch((error) => warn(ctx, `initial probe failed: ${error?.message ?? error}`));
  skillRules.recoverGitExcludes()
    .catch((error) => warn(ctx, `rule Git exclude recovery failed: ${error?.message ?? error}`));

  ctx.inject(['webServer'], (webCtx) => {
    const handler = createRouteHandler({
      store, teamState, accountQuota, moodboards, boardSession, boardAttachments, visualProgress, progressSession: readLocalSession,
      teamSessionAllowed: id => ctx.get?.('remoteAccess')?.allows?.({ kind: 'session', id }),
      syncTeamSessions,
      codexJobsSession: readLocalSession,
      codexGlobalPreferences,
      resourceUsage: () => readResourceUsage({
        stateFile: store.file || stateFile, stateDir, agents: ctx.get('agents'), workers, boardTerminal,
      }),
      async localServices(id, signal) {
        if (!await readLocalSession(id, signal)) return null;
        return (overrides.listLocalServices ?? listLocalServices)({ signal });
      },
      searchProjectContent,
      async contentSearchRoot(id, signal) {
        const session = await readLocalSession(id, signal);
        return session?.cwd && path.isAbsolute(session.cwd) ? session.cwd : null;
      },
      async skillInventory(id, signal) {
        const session = await readLocalSession(id, signal);
        if (!session?.cwd || !path.isAbsolute(session.cwd)) return null;
        const inventory = await scanSkillInventory(session.cwd, {
          environmentFor: harnessEnvironment,
          connectionFor: harness => connections.find(id, harness),
          signal,
        });
        return { ...inventory, library: await skillLibrary.list() };
      },
      async skillComparison(id, name, signal) {
        const scope = await skillFileScope(id, signal);
        if (!scope) return null;
        const result = await compareSkillInventory(scope.cwd, name, scope.options);
        return await scope.current() ? result : null;
      },
      deploySkill,
      manageSkillRule,
      async commandInventory(id, onlyHarness, signal) {
        const session = await readLocalSession(id, signal);
        if (!session?.cwd || !path.isAbsolute(session.cwd)) return null;
        const inventory = await engine.commandInventory(id, { cwd: session.cwd, onlyHarness, signal });
        const latest = await readLocalSession(id, signal);
        return latest?.cwd === session.cwd ? inventory : null;
      },
      designReview,
      async designReviewRoot(id, signal) {
        const session = await readLocalSession(id, signal);
        return session?.cwd && path.isAbsolute(session.cwd) ? session.cwd : null;
      },
      detector,
      runner,
      secrets,
      accounts,
      workers: toolWorkers,
      architect,
      architectDrafts,
      tasks,
      worktrees,
      workspaceRoots, boardGithub, githubPullWrites,
      boardChanges: overrides.boardChanges ?? createBoardChanges(),
      boardTerminal, boardRunPreview, nativeConsole,
      approvals,
      models,
      coordination,
      sendTeamMessage,
      subagents,
      subagentScheduler,
      usage, usageActivity,
      updates,
      engine,
      harnessSettings,
      connections,
      connectionPool,
      btw,
      rewind, threadFind, sessionExport, conversationImport,
      turnChanges, changeReview,
      recipes: recipeEditor(stateDir, ctx, engine),
      taskLimits, tokenSaver, rtk,
      async tokenSaverUsage(sessionId) {
        const agent = ctx.get('agents')?.get?.(sessionId) ?? (await ctx.get('sessionController')?.resolveAgent(sessionId))?.agent;
        const session = agent?.session;
        if (!session) return null;
        const projections = ctx.get('sessionProjections');
        const pending = projections?.stateOf?.(session, 'modelSelection')?.pending;
        const selected = pending ?? session.requestHeader?.()?.config ?? agent.options;
        if (typeof selected?.provider !== 'string') return null;
        if (selected.provider.startsWith('agent-hub:')) return engine.contextPressure?.(sessionId, agent) ?? null;
        const context = session.requestContext?.();
        if (!context?.contextWindow || selected.provider !== context.provider || selected.model !== context.model) return null;
        const latest = session.snapshotEvents?.()?.findLast(event => event.type === 'model/selection'
          || event.type === 'request/context' || event.type === 'assistant/message' && event.data?.usage);
        if (latest?.type !== 'assistant/message') return null;
        const pressure = projections?.snapshot?.(session, ['contextPressure'])?.values?.contextPressure;
        return { usedTokens: pressure?.projectedTokens ?? pressure?.pressureTokens, contextWindow: context.contextWindow };
      },
      isConnectionActive: (id) => engine.isActive?.(id) || nativeConsole.isActive(id) || pooled.isActive(id)
        || ['running', 'parked'].includes(store.getWorker?.(id)?.status),
    });
    const wrapped = async (request) => {
      const answer = await handler(request);
      if (answer?.status === 200 && request.method === 'PUT' && request.pathname === '/profiles') {
        workerReviews.teamChanged();
        prompt.refresh(ctx);
      }
      return answer;
    };
    try {
      webCtx.effect(
        () => webCtx.webServer.register({
          kind: 'prefix',
          path: ROUTE_PREFIX,
          handler: (req, res) => serveBoardTerminalAssets(req, res) || serveHttp(req, res, wrapped),
        }),
        'agent-hub: HTTP routes',
      );
    } catch (error) {
      warn(ctx, `routes unavailable: ${error?.message ?? error}`);
    }
  });

  const turnChecks = createTurnChecks({
    ctx, store, worktrees, ...overrides.turnChecks,
    onError: (error) => warn(ctx, `project check failed to run: ${error?.message ?? error}`),
  });
  ctx.inject(['workspaceRegistry'], workspaceCtx => {
    const registry = workspaceCtx.workspaceRegistry;
    if (!registry) return;
    codexMetadata.start(registry);
    workspaceCtx.on('domain/changed', codexMetadata.workspaceChanged);
  });
  ctx.on('session/event', (session, event) => {
    const provisionalModelSelection = engine.observeModelSelection?.(session, event);
    codexMetadata.titleChanged(session, event);
    boardAttachments.event(session, event);
    if (!provisionalModelSelection) taskLimits.event(session, event);
    turnChecks.event(session, event);
    workerReviews.event(session, event);
    if (event?.type === 'turn/start' && session?.id) projectTeamTurn(session.id, 'start');
    if (event?.type === 'turn/end' && session?.id) {
      // The turn ended without writing a team lifecycle status (a session lead
      // is not the external architect): project it, so a team with unsettled
      // workers lands in `waiting` and the pump/nextAction can see it.
      projectTeamTurn(session.id, 'end');
    }
    if (event?.type === 'turn/end' && session?.id && Number.isSafeInteger(event.data?.turn)) {
      const workers = store.settledWorkersForLead(session.id);
      void turnChanges.finish({ sessionId: session.id, turn: event.data.turn, workers })
        .catch(error => warn(ctx, `turn changes: ${error?.message ?? error}`));
    }
    const id = event?.data?.id;
    if (event?.type === 'user/message' && typeof id === 'string' && id.startsWith(urgentMessagePrefix)) {
      coordination.markRead?.(id.slice(urgentMessagePrefix.length), 'architect', `session:${session.id}`);
    }
  });
  ctx.on('goal/changed', engine.observeGoalChange);
  ctx.on('agent/pre-step', boardAttachments.preStep);
  ctx.on('agent/pre-step', async (payload, next) => {
    const result = await next();
    if (result.kind !== 'enter' || payload.signal?.aborted || !payload.messages?.length) return result;
    const claimed = new Map(payload.messages.filter(message => message?.source?.kind === 'user').map(message => [message.id, message]));
    if (claimed.size === 0) return result;
    const sessionId = payload.agent?.session?.id ?? payload.agent?.id;
    if (sessionId && tokenSaver.get(sessionId).packs.includes('rtk')) {
      await rtk.get().catch(() => {});
      if (payload.signal?.aborted) return result;
    }
    const messages = result.messages.flatMap(message => {
      const original = claimed.get(message.id);
      const guidance = original ? tokenSaverContext(payload.agent, original) : '';
      return guidance ? [message, tokenSaverNotice(message.id, guidance)] : [message];
    });
    return { ...result, messages };
  });
  ctx.on('agent/request', engine.trackModelRequest);
  ctx.on('agent/created', workerReviews.created);
  ctx.on('agent/status', (event) => { turnChecks.status(event); workerReviews.status(event); codexMetadata.wake(); });
  ctx.on('agent/inbox/inserted', turnChecks.inserted);
  ctx.on('agent/disposed', (event) => { turnChecks.remove(event); workerReviews.remove(event); });

  // The session engine rides on the host's `llm` service: its provider routes
  // are registered there, and its `llm/stream` listener takes a request over
  // only when that request names one of them. Without `llm` nothing registers.
  ctx.inject(['llm'], (llmCtx) => {
    engine.attach(llmCtx);
    if (!engine.register(llmCtx.llm)) {
      warn(ctx, 'session engine unavailable: its provider routes could not be registered');
      return;
    }
    try {
      llmCtx.effect(
        () => llmCtx.on('llm/stream', engine.stream),
        'agent-hub: session engine',
      );
    } catch (error) {
      warn(ctx, `session engine stream hook unavailable: ${error?.message ?? error}`);
    }
  });

  let drainingTaskReplies = false;
  const taskReplyTimer = typeof tasks.drainQueuedReplies === 'function' ? setInterval(async () => {
    if (disposed || drainingTaskReplies) return;
    drainingTaskReplies = true;
    try { await tasks.drainQueuedReplies(); }
    catch (error) { warn(ctx, `task reply queue: ${error?.message ?? error}`); }
    finally { drainingTaskReplies = false; }
  }, 1000).unref() : null;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    const teamSessionsClosed = syncTeamSessions.dispose();
    if (taskReplyTimer) clearInterval(taskReplyTimer);
    try { teamPump?.stop?.(); } catch { /* ignore */ }
    try { teamPump?.dispose?.(); } catch { /* ignore */ }
    void turnChanges.close?.().catch(error => warn(ctx, String(error)));
    architectDrafts.close();
    void moodboards.close();
    void visualProgress.close().catch(error => warn(ctx, `progress snapshots: ${error?.message ?? error}`));
    boardAttachments.close?.();
    codexMetadata.dispose();
    taskLimits.dispose();
    turnChecks.dispose();
    void Promise.resolve(boardTerminal.dispose?.()).catch(() => {});
    boardRunPreview.dispose();
    workerReviews.dispose();
    subagentScheduler?.dispose();
    try { prompt.dispose(); } catch { /* ignore */ }
    try { engine.dispose(); } catch { /* ignore */ }
    try { mcp.close(); } catch { /* ignore */ }
    try { workerBridge.close(); } catch { /* ignore */ }
    try { architect.dispose?.(); } catch { /* ignore */ }
    try { runner.dispose(); } catch { /* ignore */ }
    try { detector.dispose(); } catch { /* ignore */ }
    try { workers.dispose(); } catch { /* ignore */ }
    try { rosterTurns.clear(); } catch { /* ignore */ }
    try { accounts.dispose(); } catch { /* ignore */ }
    try { usage.dispose(); } catch { /* ignore */ }
    try { updates.dispose?.(); } catch { /* ignore */ }
    try { secrets.dispose(); } catch { /* ignore */ }
    try { store.dispose(); } catch { /* ignore */ }
    return teamSessionsClosed;
  };
  ctx.on('dispose', dispose);
  // Team snapshot recovery already ran before the architect was created. The
  // remaining recovery is queued worker starts: an interrupted team is never
  // auto-resumed, so this cannot start the same turn twice.
  if (subagentScheduler) {
    subagentScheduler.restore();
  }
  if (teamPump) {
    try { teamPump.start(); } catch (error) { warn(ctx, `team pump could not start: ${error?.message ?? error}`); }
  }
  workers.resumePending?.();
}
