/**
 * Which driver runs a turn of each harness.
 *
 * `createEngine({ drivers })` and `withDrivers(runner, { drivers })` both take
 * a table `harness -> startXxxTurn(options) -> driver`. This module builds it,
 * so the engine and the worker path run a harness the same way.
 *
 * The table holds:
 *  - the two plans that run through the Claude Code binary (GLM, MiMo:
 *    `claude-family.js`);
 *  - Pi and Oh My Pi through their RPC mode (`pi-rpc-driver.js`);
 *  - Codex through its app-server (`codex-appserver-driver.js`), as the
 *    reference runs it. (`engine-events.js` can still read `codex exec --json`;
 *    dropping `codex` from this table is the way back to that form.);
 *  - every ACP harness (`acp-driver.js`, with its launch from
 *    `acp-harnesses.js` and its permission answers from `acp-client.js`);
 *  - ZCode through its app-server (`zcode-driver.js`);
 *  - Muse Code (`muse-driver.js`).
 *
 * `TEXT_HARNESSES` are served without a driver: their headless output is plain
 * text, so the engine reads the whole reply from it (no streaming, no tool
 * cards). There are none today; the list stays for a harness that gets a
 * catalog row before it gets a driver.
 */
import { mergeChildEnv } from './child-env.js';
import path from 'node:path';
import { normalizeProviders } from './providers.js';
import { startClaudeTurn } from './claude-driver.js';
import { startStdoutTurn } from './engine-driver.js';
import { CLAUDE_FAMILIES, GLM_KEY_ENV, MIMO_KEY_ENV, claudeFamilyFor } from './claude-family.js';
import { startPiRpcTurn } from './pi-rpc-driver.js';
import { startAcpTurn } from './acp-driver.js';
import { createAcpClient } from './acp-client.js';
import { ACP_LAUNCH, CLINE, acpLaunch, removeAgentTemp } from './acp-harnesses.js';
import { startZCodeTurn } from './zcode-driver.js';
import { startCodexAppServerTurn } from './codex-appserver-driver.js';
import { startMuseTurn } from './muse-driver.js';
import { telemetryArguments } from './harness-privacy.js';
import { progressMcpServer, progressSnapshotTool } from './visual-progress-tool.js';
import { designReviewToolNames } from './design-review-tools.js';

/** Harnesses whose headless stdout is plain text and that have no driver yet. None today. */
export const TEXT_HARNESSES = Object.freeze([]);

/** The harnesses that speak Pi's RPC mode. */
export const PI_RPC_HARNESSES = Object.freeze(['pi', 'omp']);

/** The harnesses that speak ACP, in the launch table's order. */
export const ACP_HARNESSES = Object.freeze(Object.keys(ACP_LAUNCH));

/** Where a family's key may come from, kept apart the way the reference keeps them. */
function keySources(secrets, name) {
  const source = typeof secrets?.source === 'function' ? secrets.source(name) : 'none';
  const value = source === 'none' ? '' : String(secrets?.get?.(name) ?? '');
  return {
    saved: source === 'saved' ? { key: value } : null,
    environment: source === 'env' ? value : null,
  };
}

/** The endpoint a provider row was given (MiMo's cluster is chosen there). */
function rowEndpoint(store, id) {
  try {
    const rows = normalizeProviders(store?.get?.()?.providers);
    return rows.find((row) => row?.id === id)?.baseUrl ?? '';
  } catch {
    return '';
  }
}

/**
 * A GLM or MiMo turn: Claude Code's stdout driver with the family's endpoint,
 * key and settings isolation in front of the Claude argv.
 */
export function configuredClaudeFamily(family, { store, secrets }) {
  const keyEnv = family === 'glm' ? GLM_KEY_ENV : MIMO_KEY_ENV;
  const sources = keySources(secrets, keyEnv);
  return claudeFamilyFor(family, {
    saved: sources.saved,
    environment: sources.environment,
    endpoint: family === 'mimo' ? rowEndpoint(store, 'mimo') : null,
  });
}

function claudeFamilyDriver(family, configuration) {
  return (options) => {
    const launch = configuredClaudeFamily(family, configuration);
    // The family's arguments lead, as in the reference; what the caller adds follows.
    const extraArgs = [...launch.args, ...(options.extraArgs ?? [])];
    // Token-level text, as for Claude Code itself, unless the caller set it.
    if (!extraArgs.includes('--include-partial-messages')) extraArgs.push('--include-partial-messages');
    // With stream input (`claude-driver.js`) the process can accept a steer or
    // an attachment. Other callers retain the one-shot form.
    const start = options.liveInput === true ? startClaudeTurn : startStdoutTurn;
    return start({
      ...options,
      // The binary is Claude Code's: its parser, its argv, its flags.
      harness: 'claude',
      entry: { ...options.entry, adapter: 'claude' },
      // `providers.rs` `configure_command`: a family with no model named runs its default.
      model: typeof options.model === 'string' && options.model.trim().length > 0 && options.model !== 'default'
        ? options.model
        : launch.defaultModel,
      extraArgs,
      env: mergeChildEnv(options.platform ?? process.platform, options.env, launch.env),
      envRemove: launch.envRemove,
    });
  };
}

/* --------------------------------------------------------------------- ACP */

/** The saved keys the launch table takes (`acpLaunch`'s `keys`): only what the store holds, as the reference reads them. */
function savedKeys(secrets) {
  const saved = (name) => (
    typeof secrets?.source === 'function' && secrets.source(name) === 'saved'
      ? String(secrets.get(name) ?? '')
      : undefined
  );
  return { deepseek: saved('DEEPSEEK_API_KEY'), commandcode: saved('COMMAND_CODE_API_KEY') };
}

/** A failure with every value the launch marked as secret replaced. */
function redactedOutcome(outcome, redact) {
  const error = outcome?.result?.error;
  if (typeof error !== 'string' || !Array.isArray(redact)) return outcome;
  let text = error;
  for (const value of redact) {
    if (typeof value === 'string' && value.length > 0) text = text.split(value).join('[redacted]');
  }
  return text === error ? outcome : { ...outcome, result: { ...outcome.result, error: text } };
}

/**
 * The driver of one ACP turn, finishing what the launch asked for afterwards:
 * its private folders are removed once the process is gone, and a failure
 * reports no value the launch marked as secret.
 */
function withLaunchCleanup(driver, launch) {
  let cleaned = false;
  const clean = () => {
    if (cleaned) return;
    cleaned = true;
    for (const dir of Array.isArray(launch.tempDirs) ? launch.tempDirs : []) {
      if (typeof dir !== 'string' || dir.length === 0) continue;
      void removeAgentTemp(dir).catch(() => {
        // A folder that will not go is left for the next sweep.
      });
    }
  };
  const events = {
    async next() {
      const next = await driver.events.next();
      if (!next.done) return next;
      clean();
      return { done: true, value: redactedOutcome(next.value, launch.redact) };
    },
    [Symbol.asyncIterator]() { return this; },
  };
  return { ...driver, events };
}

/**
 * An ACP harness: the turn driver with its launch, its permission answers,
 * and the two things the host adds on top of the reference.
 *
 *  - Permissions go to `acp-client.js`, which decides as the reference does
 *    for the task's mode; what it would ask the user goes to
 *    `options.approve` (DSH's approval card) when the host has one, and is
 *    declined otherwise.
 *  - The launch takes some variables out of the child's environment (Devin's
 *    `ACP_BACKEND`, Kilo's `KILO_PERMISSION`). The ACP transport applies
 *    removals after layering the inherited environment.
 */
function acpDriver(harness, { secrets, store }) {
  return (options) => {
    const launch = acpLaunch(harness, {
      path: options.entry?.command,
      platform: options.platform,
      sandbox: options.sandbox,
      model: options.model,
      effort: options.effort,
      resumeSessionId: options.resumeSessionId,
      keys: savedKeys(secrets),
      savedEnv: options.env,
      connection: options.connection,
      mcpServer: options.mcpServer,
      ...(options.mcpServer && harness === 'cline' ? {
        dataDir: typeof store?.file === 'string' ? path.dirname(store.file) : undefined,
      } : {}),
    });
    const approve = typeof options.approve === 'function' ? options.approve : null;
    // The turn's state, as the driver reports it with each request.
    let current = null;
    const client = createAcpClient({
      harness,
      sandbox: options.sandbox,
      ...(harness === 'cline' && launch.env[CLINE.MCP_SETTINGS_ENV] && launch.tempDirs.length > 0
        ? { hostTools: options.mcpServer.tools, hostToolPrefix: `${options.mcpServer.name}__` } : {}),
      // A request whose title is missing falls back to the tool's name.
      toolName: (callId) => current?.tools?.get?.(callId)?.name,
      // The host answers yes or no; the client's answer is the option it picks.
      approve: approve
        ? async (request) => (await approve({
          toolName: request.toolCall?.title ?? request.title,
          title: request.title,
        }) === true ? 'once' : 'reject')
        : undefined,
    });
    const driver = startAcpTurn({
      ...options,
      launch,
      ...(harness === 'cline' ? { mcpServer: null } : {}),
      handleRequest: (method, params, protocol) => {
        // What the permission rules read of this turn's state.
        current = protocol;
        client.sessionId = protocol.sessionId;
        client.mode = protocol.mode ?? client.mode;
        client.planFallback = protocol.planFallback === true;
        return client.handle(method, params);
      },
    });
    return withLaunchCleanup(driver, launch);
  };
}

/* ------------------------------------------------------------------- Codex */

/**
 * A Codex turn through its app-server. What Codex asks of its client goes to
 * `handleRequest`: an approval is the host's to give (DSH's approval card
 * through `options.approve`; declined without one, as the sandbox policy
 * already allows what the session permits). A question (`request_user_input`)
 * goes to the host's question card through `options.askQuestions`, which
 * answers in the question form or cancels; without one the question is
 * cancelled too, never left waiting.
 *
 * A worker's per-start argv (`extraArgs`, `-c key=value` and the like) leads
 * the app-server's own arguments, where the real CLI takes it.
 */
function codexDriver(telemetryOff) {
  return (options) => {
    const approve = typeof options.approve === 'function' ? options.approve : null;
    const askQuestions = typeof options.askQuestions === 'function' ? options.askQuestions : null;
    const args = telemetryArguments('codex', Array.isArray(options.extraArgs) ? options.extraArgs : [], telemetryOff());
    return startCodexAppServerTurn({
      ...options,
      launch: {
        command: options.entry?.command,
        env: options.env ?? {},
        args,
      },
      handleRequest: (call) => {
        if (call?.type === 'tool') return options.mcpServer?.call?.(call.params);
        if (call?.type === 'input' && call.data?.kind === 'questions') {
          // Nobody to ask: the empty answer, which is the cancel (`cancel_requests`).
          return askQuestions ? Promise.resolve().then(() => askQuestions(call.data.questions)) : { answers: {} };
        }
        if (call?.type === 'input' && call.data?.kind === 'form' && call.data.serverName === progressMcpServer
          && !Object.keys(call.data.schema.properties).length) {
          const reason = call.data.message;
          const designTool = designReviewToolNames.find(name => reason.includes(`"${name}"`));
          return Promise.resolve(approve?.({ toolName: designTool ?? progressSnapshotTool, reason }))
            .then(allowed => allowed === true ? { action: 'accept', content: {} } : { action: 'decline' });
        }
        if (call?.type !== 'approval') return undefined;
        return approve
          ? Promise.resolve(approve({ toolName: call.label, reason: call.label })).then((allowed) => allowed === true)
          : false;
      },
    });
  };
}

/* ------------------------------------------------------------------- table */

/**
 * createHarnessDrivers({ store, secrets, extra }) -> { drivers, harnesses }
 *
 * `extra` is another table to merge in (drivers the composition root adds).
 * `harnesses` lists every harness in the table, ready for
 * `createEngine({ harnesses })`.
 */
export function createHarnessDrivers({
  store = null, secrets = null, extra = null, environmentFor = null, telemetryOff = () => false,
} = {}) {
  const drivers = {};
  for (const family of CLAUDE_FAMILIES) drivers[family] = claudeFamilyDriver(family, { store, secrets });
  // One process, typed JSON lines: the driver holds the session's sandbox itself.
  for (const harness of PI_RPC_HARNESSES) drivers[harness] = (options) => startPiRpcTurn(options);
  drivers.codex = codexDriver(telemetryOff);
  // Muse Code's JSON-RPC with lifecycle ids of its own: its driver holds the session's sandbox.
  // A Muse question goes to the host's card the same way; one it has nobody to ask, the driver cancels.
  drivers.muse = (options) => startMuseTurn({
    ...options,
    telemetryOff: options.telemetryOff === true || telemetryOff(),
    ...(typeof options.askQuestions === 'function'
      ? { handleRequest: (call) => (call?.kind === 'questions' ? Promise.resolve().then(() => options.askQuestions(call.questions)) : undefined) }
      : {}),
  });
  for (const harness of ACP_HARNESSES) drivers[harness] = acpDriver(harness, { secrets, store });
  // ZCode's app-server: typed JSON lines with ids of its own, so it has its own transport use.
  drivers.zcode = (options) => startZCodeTurn(options);
  for (const [harness, start] of Object.entries(extra && typeof extra === 'object' ? extra : {})) {
    if (typeof start === 'function') drivers[harness] = start;
  }
  if (environmentFor) {
    for (const [harness, start] of Object.entries(drivers)) {
      drivers[harness] = (options) => start({
        ...options, env: mergeChildEnv(options.platform ?? process.platform, environmentFor(harness), options.env),
      });
    }
  }
  return { drivers, harnesses: [...Object.keys(drivers), ...TEXT_HARNESSES] };
}

export default createHarnessDrivers;
