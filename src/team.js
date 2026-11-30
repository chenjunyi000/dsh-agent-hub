/**
 * The team's state readers, as the reference's `architect/profiles.rs` and
 * `architect.rs` read a library: whether the team is on, which setup is
 * applied, and how a named agent team staffs one assignment.
 *
 * Pure functions over the state value. `src/store.js` re-exports them for
 * its importers; `src/router.js` imports them from here, because the store
 * imports the router.
 */
import { getAgent, normalizeAgentId } from './catalog.js';

function fail(message) {
  const error = new Error(message);
  error.code = 'AGENT_HUB_INVALID';
  return error;
}

/**
 * Whether the team is on. `TeamLibrary.enabled` (profiles.rs:83) is what
 * "Use a single agent" turns off; a state saved before it existed is on.
 */
export function teamEnabledOf(state) {
  return state?.teamEnabled !== false;
}

/** The active setup: the plugin's `last_setup` (profiles.rs:84). */
export function activeProfileOf(state) {
  const profiles = Array.isArray(state?.profiles) ? state.profiles : [];
  return profiles.find((profile) => profile?.id === state?.activeProfileId) ?? profiles[0] ?? null;
}

/** The active setup while the team is on; null while it is off. */
export function teamOf(state) {
  return teamEnabledOf(state) ? activeProfileOf(state) : null;
}

/**
 * The active setup when it is a named agent team (`TeamConfig.roster_only`,
 * architect.rs:137-139) and the team is on; else null.
 */
export function namedTeamOf(state) {
  const profile = teamOf(state);
  return profile?.rosterOnly === true ? profile : null;
}

/**
 * Resolve the trusted scope carried by one host/MCP turn against the latest
 * saved state. `undefined` is the legacy path (the old active-team behavior),
 * `null` is an explicit standalone turn, and a string is an exact profile ID.
 * A bound profile is roster-limited even when older state predates
 * `rosterOnly`; the trusted binding itself is the signal that this is a team
 * turn. Never fall through to a different active profile when the binding is
 * stale.
 */
export function resolveTeamScope(state, teamProfileId) {
  if (teamProfileId === undefined) {
    return {
      state,
      profile: activeProfileOf(state),
      team: namedTeamOf(state),
      bound: false,
      teamProfileId: undefined,
    };
  }
  if (teamProfileId === null) {
    return {
      state: { ...state, teamEnabled: false, activeProfileId: null, profiles: [] },
      profile: null,
      team: null,
      bound: true,
      teamProfileId: null,
    };
  }
  if (typeof teamProfileId !== 'string') throw fail('The team context is invalid.');
  const profiles = Array.isArray(state?.profiles) ? state.profiles : [];
  const profile = profiles.find((item) => item?.id === teamProfileId);
  if (!profile) throw fail(`The selected team setup ${JSON.stringify(teamProfileId)} is unavailable.`);
  if (!Array.isArray(profile.workers) || profile.workers.length === 0) {
    throw fail(`The selected team setup ${JSON.stringify(teamProfileId)} has no roster models.`);
  }
  const team = { ...profile, rosterOnly: true };
  return {
    state: {
      ...state,
      activeProfileId: teamProfileId,
      teamEnabled: true,
      profiles: profiles.map((item) => item?.id === teamProfileId ? team : item),
    },
    profile: team,
    team,
    bound: true,
    teamProfileId,
  };
}

/** Refuse an empty or fully disabled bound roster before any fallback can run. */
export function assertTeamRosterEnabled(scope) {
  if (!scope?.team) return;
  const workers = Array.isArray(scope.team.workers) ? scope.team.workers : [];
  if (workers.length === 0) throw fail('This team has no roster models.');
  if (!workers.some((worker) => worker?.enabled !== false)) {
    throw fail('This team has no enabled roster models.');
  }
}

/**
 * The lead's own `{ agent, model }`: the setup's architect when it names both
 * (`TeamSetup.architect`, profiles.rs:62-65), else the task default the hub
 * staffs an unstaffed assignment with (`tools.js` `resolveAgent`).
 */
export function ownModelOf(state, profile) {
  const lead = profile?.architect;
  if (typeof lead?.agent === 'string' && lead.agent.trim().length > 0
    && typeof lead.model === 'string' && lead.model.trim().length > 0) {
    return { agent: lead.agent.trim(), model: lead.model.trim() };
  }
  return { agent: state?.defaults?.agent, model: state?.defaults?.model };
}

/** `architect.rs:1643-1645` `roster_names`. */
export function rosterNames(profile) {
  return (Array.isArray(profile?.workers) ? profile.workers : [])
    .map((worker) => `${worker.name} (${worker.id})`)
    .join(', ');
}

/**
 * Staff one assignment of a named agent team: `architect.rs:1628-1642`
 * `staff_from_roster`, and the unrouted half of `routing.rs:282-303` when
 * `anyUsable` is set (a `profileId: "auto"` assignment that nothing routed).
 *
 * `choice` is `{ agent, model, effort, own, anyUsable, outside }`: the
 * assignment's own agent and model (undefined = not named), its effort, the
 * lead's own model, and the refusal for a router pick. The roster entry comes
 * back with the effort that applies: the assignment's, else the entry's, and
 * never the lead's (`architect/tests.rs:2045-2055`). Null only when `anyUsable`
 * is set and no entry is usable.
 */
export function staffNamedTeam(profile, choice = {}) {
  const workers = Array.isArray(profile?.workers) ? profile.workers : [];
  const named = (value) => (typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined);
  const rawAgent = named(choice.agent);
  const agent = rawAgent === undefined ? undefined : normalizeAgentId(rawAgent);
  if (rawAgent !== undefined && agent === undefined) throw fail(`unknown agent ${JSON.stringify(rawAgent)}`);
  const harness = agent === undefined ? undefined : getAgent(agent);
  if (harness && !harness.adapter) throw fail(`${harness.name} has no verified headless adapter yet`);
  const model = named(choice.model);
  const providerId = named(choice.providerId)?.toLowerCase() ?? (choice.exactProvider ? null : undefined);
  const effort = named(choice.effort) === undefined ? undefined : choice.effort;
  const ownAgent = named(choice.own?.agent);
  const own = { agent: ownAgent === undefined ? undefined : normalizeAgentId(ownAgent) ?? ownAgent, model: named(choice.own?.model) };
  let provider = agent;
  let wanted = model;
  if (choice.anyUsable) {
    provider = own.agent;
    wanted = own.model;
  } else if (provider === undefined && wanted === undefined && effort === undefined && providerId === undefined) {
    provider = own.agent;
    wanted = own.model;
  } else if (provider === undefined || wanted === undefined) {
    throw fail('Set provider and model together, or omit both to use your own model.');
  }
  const isOwn = (worker) => normalizeAgentId(worker?.provider) === provider
    && named(worker?.model) === wanted;
  if (choice.anyUsable) {
    const usable = workers.filter((worker) => worker?.enabled !== false);
    const entry = usable.find(isOwn) ?? usable[0];
    return entry ? { ...entry, effort: effort ?? entry.effort ?? null } : null;
  }
  const matches = workers.filter(isOwn);
  const usable = matches.filter((worker) => worker?.enabled !== false);
  if (usable.length === 0 && matches.length > 0) {
    throw fail(`Model ${JSON.stringify(wanted)} via ${provider} is disabled in this team's roster.`);
  }
  const providerMatches = providerId === undefined
    ? usable
    : usable.filter((worker) => (named(worker?.providerId)?.toLowerCase() ?? null) === providerId);
  if (providerId !== undefined && usable.length > 0 && providerMatches.length === 0) {
    throw fail(`Provider ${JSON.stringify(providerId)} is not listed for ${provider} ${JSON.stringify(wanted)} in this team's roster.`);
  }
  const entry = providerMatches[0];
  if (!entry) {
    throw fail(choice.outside
      ?? `This team can only orchestrate its own models: ${rosterNames(profile)}. Pick one by naming its agent and model.`);
  }
  return { ...entry, effort: effort ?? entry.effort ?? null };
}
