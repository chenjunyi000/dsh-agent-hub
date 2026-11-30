/** Safe, stable diagnostics for named-team route refusals. */
import { getAgent } from './catalog.js';
import { matchProviderId } from './providers.js';

export const ROUTE_DIAGNOSTIC_CODES = Object.freeze({
  NO_CANDIDATE: 'TEAM_ROUTE_NO_CANDIDATE',
  CLI_UNAVAILABLE: 'TEAM_CLI_UNAVAILABLE',
  CLI_STATUS_UNKNOWN: 'TEAM_CLI_STATUS_UNKNOWN',
  PROVIDER_UNAVAILABLE: 'TEAM_PROVIDER_UNAVAILABLE',
  UNKNOWN_CLI: 'TEAM_UNKNOWN_CLI',
  CLI_NOT_RUNNABLE: 'TEAM_CLI_NOT_RUNNABLE',
  PROVIDER_NOT_LISTED: 'TEAM_PROVIDER_NOT_LISTED',
});

function count(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function exclusionsOf(value) {
  return {
    providers: Array.isArray(value?.providers) ? value.providers.filter((item) => typeof item === 'string') : [],
    models: Array.isArray(value?.models) ? value.models.filter((item) => item && typeof item === 'object') : [],
  };
}

function excluded(exclusions, provider, model) {
  return exclusions.providers.includes(provider)
    || exclusions.models.some((row) => row.provider === provider && row.model === model);
}

function baseEvidence(team, poolCount = 0, reason = null) {
  const workers = Array.isArray(team?.workers) ? team.workers : [];
  return {
    rosterRows: workers.length,
    enabledRows: 0,
    disabledRosterRows: 0,
    unknownCliRows: 0,
    nonRunnableCliRows: 0,
    runnableCliRows: 0,
    missingProviderRows: 0,
    disabledProviderRows: 0,
    installedCliRows: 0,
    unavailableCliRows: 0,
    unknownInstallStatusRows: 0,
    excludedRows: 0,
    eligibleCandidates: count(poolCount),
    ...(typeof reason === 'string' && reason.length > 0 ? { reason } : {}),
  };
}

/**
 * Classify an empty or unroutable named-team pool without returning executable
 * paths, provider identifiers, credentials, or model text to the caller.
 */
export function namedTeamRouteDiagnostic({ state, team, detection = {}, exclusions = {}, poolCount = 0, reason = null } = {}) {
  const evidence = baseEvidence(team, poolCount, reason);
  const roster = Array.isArray(team?.workers) ? team.workers : [];
  const enabled = roster.filter((worker) => worker?.enabled !== false);
  const switchedOff = exclusionsOf(exclusions);
  const providerUnavailable = () => evidence.missingProviderRows + evidence.disabledProviderRows;

  evidence.enabledRows = enabled.length;
  evidence.disabledRosterRows = roster.length - enabled.length;
  for (const worker of enabled) {
    const agent = typeof worker?.provider === 'string' ? getAgent(worker.provider) : undefined;
    if (!agent) {
      evidence.unknownCliRows += 1;
      continue;
    }
    if (!agent.adapter) {
      evidence.nonRunnableCliRows += 1;
      continue;
    }
    evidence.runnableCliRows += 1;

    let providerOk = true;
    if (typeof worker.providerId === 'string' && worker.providerId.trim().length > 0) {
      const provider = matchProviderId(state, agent.id, worker.providerId);
      if (!provider) {
        evidence.missingProviderRows += 1;
        providerOk = false;
      } else if (provider.enabled === false) {
        evidence.disabledProviderRows += 1;
        providerOk = false;
      }
    }

    const executable = agent.aliasOf ?? agent.id;
    const install = detection?.[executable] ?? detection?.[agent.id];
    if (install?.installed === true) evidence.installedCliRows += 1;
    else if (install?.installed === false) evidence.unavailableCliRows += 1;
    else evidence.unknownInstallStatusRows += 1;

    if (providerOk && install?.installed === true && excluded(switchedOff, agent.id, worker.model)) {
      evidence.excludedRows += 1;
    }
  }

  let code = ROUTE_DIAGNOSTIC_CODES.NO_CANDIDATE;
  if (evidence.enabledRows > 0 && evidence.unknownCliRows === evidence.enabledRows) {
    code = ROUTE_DIAGNOSTIC_CODES.UNKNOWN_CLI;
  } else if (evidence.enabledRows > 0 && evidence.nonRunnableCliRows === evidence.enabledRows) {
    code = ROUTE_DIAGNOSTIC_CODES.CLI_NOT_RUNNABLE;
  } else if (evidence.runnableCliRows > 0
    && evidence.runnableCliRows + evidence.unknownCliRows + evidence.nonRunnableCliRows === evidence.enabledRows
    && providerUnavailable() === evidence.runnableCliRows) {
    code = ROUTE_DIAGNOSTIC_CODES.PROVIDER_UNAVAILABLE;
  } else if (evidence.runnableCliRows > 0
    && evidence.runnableCliRows + evidence.unknownCliRows + evidence.nonRunnableCliRows === evidence.enabledRows
    && providerUnavailable() === 0
    && evidence.unavailableCliRows === evidence.runnableCliRows) {
    code = ROUTE_DIAGNOSTIC_CODES.CLI_UNAVAILABLE;
  } else if (evidence.runnableCliRows > 0
    && evidence.runnableCliRows + evidence.unknownCliRows + evidence.nonRunnableCliRows === evidence.enabledRows
    && providerUnavailable() === 0
    && evidence.installedCliRows === 0
    && evidence.unavailableCliRows + evidence.unknownInstallStatusRows === evidence.runnableCliRows) {
    code = ROUTE_DIAGNOSTIC_CODES.CLI_STATUS_UNKNOWN;
  }

  return { code, evidence };
}

/** Classify an explicit named-team selection rejected by team staffing. */
export function namedTeamSelectionDiagnostic({ state, team, agent, model, providerId } = {}) {
  const catalog = typeof agent === 'string' ? getAgent(agent) : undefined;
  const evidence = baseEvidence(team);
  const roster = Array.isArray(team?.workers) ? team.workers : [];
  const rows = roster.filter((worker) => worker?.enabled !== false);
  evidence.enabledRows = rows.length;
  evidence.disabledRosterRows = roster.length - rows.length;
  evidence.disabledMatchingRows = 0;
  if (typeof agent === 'string' && !catalog) {
    evidence.unknownCliRows = 1;
    return { code: ROUTE_DIAGNOSTIC_CODES.UNKNOWN_CLI, evidence };
  }
  if (catalog && !catalog.adapter) {
    evidence.nonRunnableCliRows = 1;
    return { code: ROUTE_DIAGNOSTIC_CODES.CLI_NOT_RUNNABLE, evidence };
  }

  const allMatches = catalog ? roster.filter((worker) => getAgent(worker.provider)?.id === catalog.id
    && (typeof model !== 'string' || model.trim().length === 0 || worker.model === model.trim())) : [];
  const matches = allMatches.filter((worker) => worker?.enabled !== false);
  evidence.disabledMatchingRows = allMatches.filter((worker) => worker?.enabled === false).length;
  if (matches.length === 0) return { code: ROUTE_DIAGNOSTIC_CODES.NO_CANDIDATE, evidence };
  const provider = typeof providerId === 'string' && providerId.trim().length > 0
    ? matchProviderId(state, catalog.id, providerId)
    : null;
  if (typeof providerId === 'string' && providerId.trim().length > 0) {
    if (!provider) evidence.missingProviderRows = 1;
    else if (provider.enabled === false) evidence.disabledProviderRows = 1;
    const wantedProviderId = providerId.trim().toLowerCase();
    const listed = matches.some((worker) => (typeof worker.providerId === 'string'
      ? worker.providerId.trim().toLowerCase()
      : null) === wantedProviderId);
    return {
      code: evidence.missingProviderRows + evidence.disabledProviderRows > 0
        ? ROUTE_DIAGNOSTIC_CODES.PROVIDER_UNAVAILABLE
        : listed ? ROUTE_DIAGNOSTIC_CODES.NO_CANDIDATE : ROUTE_DIAGNOSTIC_CODES.PROVIDER_NOT_LISTED,
      evidence,
    };
  }
  return { code: ROUTE_DIAGNOSTIC_CODES.NO_CANDIDATE, evidence };
}

export function attachRouteDiagnostic(error, diagnostic) {
  const target = error instanceof Error ? error : new Error(String(error ?? 'Route failed'));
  target.routeDiagnostic = diagnostic;
  return target;
}

export function routeError(message, diagnostic) {
  return attachRouteDiagnostic(new Error(message), diagnostic);
}

export function routeDiagnosticFields(value) {
  const diagnostic = value?.diagnostic ?? value?.routeDiagnostic;
  return diagnostic && typeof diagnostic.code === 'string' && diagnostic.evidence && typeof diagnostic.evidence === 'object'
    ? { diagnostic }
    : {};
}
