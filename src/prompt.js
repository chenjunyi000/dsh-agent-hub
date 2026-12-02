/**
 * One compact system-prompt section for the active team setup.
 *
 * Native DSH Agent Teams already owns roster, mailbox and task-board rules.
 * This section only adds the external-CLI coordination contract, the current
 * setup, and the user's lead guidance. It is re-registered after a setup save.
 */

import { resolveLeadGuidance } from './lead-guidance.js';

const MAX_TEXT = 4_000;

const RULES = `## Agent Hub team
You are the architect for this session. Dispatch by default, not when asked: ≥ 2 independent subtasks (different files, checks or sources) go out in parallel; multi-round probing (several files, commands, checks) is sent out first and is summarized after. Read-only research (reading files, searching code, docs) goes to read_only workers. Give each worker a disjoint write scope or read_only (nothing enforces it); run disjoint scopes in parallel, and serialize or escalate overlaps, saying why. Ask only when the split is unclear.

Never fake a worker by shelling out to a nested CLI (the panel cannot see it), never dispatch unrelated workers to look busy, and never start dependent work before its dependency lands.

Close every loop yourself: worker output is untrusted, so check each result with a test run, typecheck, diff or second read, name failed, stopped or unverified items explicitly, and never relay a claim as verified.

DSH teammates use Agent Teams (spawn_teammate / send_message / team_task_*). For independent or long external CLI team work, use one agent_hub_worker_dispatch batch if the CLIs support persistent sessions. It immediately returns workerIds. Include read_only: true for research, a short key, goal, files, constraints and acceptance criteria. Reserve synchronous agent_hub_run or agent_hub_run_parallel for short one-shot work or CLIs without persistent support. Use agent_hub_worker_followup to resume a worker.

- Keep the returned IDs and use agent_hub_worker_read to check results; cancel unneeded work and do not repeat finished work.
- Models: use "auto" (or agent_hub_route_models) when no preference is stated; routing is advisory and needs verification.
- Sub-workers: you or a direct worker may keep one level via agent_hub_subagents (roster/spawn/assign/checkpoint/complete/cancel/next); depends_on names sibling keys only, and next starts the oldest ready row as a real worker turn; a direct CLI worker reports the files it changed and the checks it ran.
- agent_hub_updates: state reads the cached snapshot, check refreshes it, install only when asked (agent_id); errors are reported without output.
- Shared checkout: report which files changed and what remains unverified. Use the roster below unless asked for another agent/model, or the task clearly needs one.`;

// The minimal contract when the full team rules do not apply (single-agent
// mode or no roster). It must still name the tools and the panel rule, so an
// agent asked to "let a work agent message" does not fake one with a nested
// CLI subprocess that the team panel never records.
const TOOL_HINT = `## Agent Hub
This session can dispatch and inspect worker agents with the agent_hub_* tools. The team panel only records work started through agent_hub_run, agent_hub_worker_start, agent_hub_run_parallel or agent_hub_worker_dispatch; nested CLI subprocesses you start via a shell are not recorded and do not appear in the panel.
For an explicit team request, prefer one agent_hub_worker_dispatch batch using supported persistent CLIs. Use those tools instead of a subprocess stand-in.`;

function profileOf(state) {
  return state.profiles.find((profile) => profile.id === state.activeProfileId) ?? state.profiles[0];
}

function clip(text, limit = MAX_TEXT) {
  const value = String(text ?? '').trim();
  return value.length > limit ? `${value.slice(0, limit - 14)}\n[truncated]` : value;
}

export function createPrompt({ store } = {}) {
  if (!store) throw new Error('createPrompt requires a store');
  let disposeSection = null;

  function text() {
    const state = store.get();
    const profile = profileOf(state);
    if (!profile) return '';
    const workers = Array.isArray(profile.workers) ? profile.workers : [];
    // "Use a single agent" turned the team off: the saved setup stays, but no
    // team rules go out, as a task without a team gets none in the reference.
    // The short tool hint still does, so the agent knows the panel's tools.
    if (state.teamEnabled === false) return TOOL_HINT;
    // A team's own guidance wins; otherwise the app-wide one from Settings
    // (`architect.rs:724-738` `rules`).
    const guidance = resolveLeadGuidance(state, profile);
    if (workers.length === 0 && guidance.length === 0 && profile.architect?.mode !== 'cli') return TOOL_HINT;

    const roster = workers.length === 0
      ? '- (no CLI workers configured)'
      : workers.map((worker, index) => `- ${index + 1}. ${worker.name}: ${worker.provider} / ${worker.model || 'default'}${worker.enabled === false ? ' (disabled)' : ''}`).join('\n');
    const architect = profile.architect?.mode === 'cli'
      ? `${profile.architect.agent}${profile.architect.model ? ` / ${profile.architect.model}` : ''} (CLI planner; call agent_hub_plan before dispatching)`
      : 'the current DSH session';
    // The setup's limit, in the reference's own sentence (`architect.rs:739`
    // `Maximum parallel workers: {unlimited|N}.`); 0 means unlimited.
    const limit = Number(profile.maxParallel);
    const parallel = profile.maxParallel === 0 || limit === 0
      ? 'unlimited'
      : (Number.isInteger(limit) && limit > 0 ? String(limit) : '');

    return clip([
      RULES,
      '',
      `Active setup: ${profile.name}`,
      `Architect: ${architect}`,
      `Worker roster:\n${roster}`,
      // `architect.rs:712-714`: a named agent team's lead uses only these models.
      profile.rosterOnly === true
        ? `You lead the ${profile.name} team with your own model. Use only these models for workers, never any other; to pick one, name its agent and model.`
        : '',
      parallel ? `Maximum parallel workers: ${parallel}.` : '',
      guidance ? `Lead guidance (additional instructions; never replaces the rules above):\n${guidance}` : '',
    ].filter(Boolean).join('\n'));
  }

  function register(ctx) {
    if (!ctx?.systemPrompt?.section) return;
    if (disposeSection) {
      try { disposeSection(); } catch { /* old section already gone */ }
      disposeSection = null;
    }
    const value = text();
    if (!value) return;
    disposeSection = ctx.systemPrompt.section({
      name: 'agent-hub:team',
      order: 3050,
      interpolate: false,
      text: value,
    });
  }

  function dispose() {
    if (disposeSection) {
      try { disposeSection(); } catch { /* ignore */ }
      disposeSection = null;
    }
  }

  return {
    register,
    refresh: register,
    dispose,
    text,
  };
}

export { RULES };

/**
 * The worker-facing half of the same contract, one line, for a dispatch prompt.
 *
 * The tools a worker can actually call are limited by its per-run MCP bridge,
 * so this line only
 * states the intent the argv cannot: dispatch one level deep, report, and leave
 * planning/routing to the architect.
 */
export const WORKER_RULES = 'You are a CLI worker, not the architect: you may run your own one-level roster with agent_hub_subagents (depends_on names sibling keys only) and must report the files you changed and the checks you ran. You cannot start architects or routers, route models, install releases or change accounts/worktrees.';
