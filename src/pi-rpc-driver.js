/**
 * Pi and Oh My Pi through their RPC mode.
 *
 * Pi's `--mode rpc` keeps one process for a whole session and speaks typed
 * JSON lines both ways; omp (Oh My Pi) speaks the same protocol with a few
 * differences of its own. This driver runs one prompt turn of either and
 * reports it as engine events. Ported from the reference
 * `providers/pi.rs` (`configure`, `Bridge::configure`, `Protocol::pi` and its
 * helpers) and `providers/pi-extension.mjs`:
 *
 *  - the launch: `--mode rpc`, the model (`provider/model` splits into
 *    `--provider` and `--model`), `--thinking <effort>`, a resume id
 *    (`--session-id` for Pi, `--resume` for omp), omp's
 *    `--approval-mode yolo` (the bridge extension is then its only gate), and
 *    `--extension <agent-hub-pi-bridge.mjs>`;
 *  - the handshake: `get_state` is asked at once, but its answer is held
 *    until the bridge reports ready (`bridge_must_be_ready_before_any_prompt`);
 *    the session id must be a UUID, a resumed session must exist in this
 *    folder, and the model and thinking level Pi reports must be the ones
 *    asked for, or the turn fails instead of running on something else;
 *  - the turn: text and thinking deltas, tool executions, retries and
 *    compaction; `agent_settled`, not `agent_end`, ends a Pi run (retries and
 *    steering can follow an `agent_end`). omp reports the outcome of the
 *    prompt in `prompt_result`, which ends the run once the session settles;
 *  - the extension's dialogs: a `confirm` goes to `options.approve` when the
 *    host has one (DSH's approval UI) and is declined otherwise; the other
 *    dialogs are cancelled, as the reference does;
 *  - steering (`steer({ id, text })`, `pi.rs::pi_steer`): while the prompt's
 *    run is open a message goes to Pi as a `steer` command, which Pi takes as
 *    a user message before its next model call; one Pi refuses, one sent
 *    before the prompt or after the run settled, waits in the driver and goes
 *    out as the next prompt of the same process when the run settles. Each is
 *    reported `{ type: 'steer', id, text, status, mode }`: `pending`, then
 *    `delivered` or `failed` (`acp-driver.js` has the same events). A leading
 *    `/` is refused for omp, whose `steer` bypasses the builtin/custom-command
 *    dispatch of its prompt; it waits for its own turn, where the prompt path
 *    runs it as a command.
 *
 * The usage is summed from every assistant message: Pi reports each
 * response's own usage and keeps no running total.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ARCHITECT_SILENCE_MS } from './constants.js';
import { createEventStream } from './engine-driver.js';
import { openLineProcess } from './line-process.js';
import { mergeChildEnv } from './child-env.js';

const BRIDGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'agent-hub-pi-bridge.mjs');

/** Ids of the two commands this driver names itself, as the reference names its own. */
const INIT_ID = 'agent-hub-init';
const PROMPT_ID = 'agent-hub-prompt';
/** The status key the bridge extension reports ready under. */
const BRIDGE_STATUS_KEY = 'agent-hub-bridge';
/** How the bridge is told its mode; the extension deletes it from the environment at once. */
const BRIDGE_ENV = 'DSH_AGENT_HUB_PI_BRIDGE';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** `providers.rs`: errors are cut here, and so are a tool's input and output previews. */
const SHORT_CHARS = 4000;
const TOOL_INPUT_CHARS = 4096;
const TOOL_OUTPUT_CHARS = 8192;
/** After `abort`, how long Pi has to settle before its process is ended. */
const ABORT_GRACE_MS = 1500;
/** `steering.rs` `MAX_STEERS`: the steers one run may have waiting. */
const MAX_STEERS = 16;
/** `crate::MESSAGE_LIMIT`: the bytes one steering message may take. */
const STEER_LIMIT = 16 * 1024 * 1024;
/**
 * omp's `steer` bypasses the builtin and custom-command dispatch its `prompt`
 * does, so a leading `/` sent as a steer would become ordinary text. Pi's
 * `steer` expands prompt/skill templates itself and refuses extension commands
 * (which then wait for the next turn), so it needs no such refusal.
 */
const OMP_COMMAND_STEER_ERROR = 'Native commands run as their own turn; the message stays queued.';

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function text(value) {
  return typeof value === 'string' ? value : '';
}

function short(value) {
  return text(value).slice(0, SHORT_CHARS);
}

function clip(value, limit) {
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

/** `providers.rs::content_preview`: text blocks joined by newlines, within a bound. */
export function contentPreview(value, limit = TOOL_OUTPUT_CHARS) {
  const parts = [];
  const walk = (item, depth) => {
    if (typeof item === 'string') {
      parts.push(item);
    } else if (Array.isArray(item)) {
      item.slice(0, 128).forEach((entry, index) => {
        if (index > 0) parts.push('\n');
        walk(entry, depth + 1);
      });
    } else if (isRecord(item)) {
      if (item.type === 'text' && typeof item.text === 'string') {
        parts.push(item.text);
      } else if (Array.isArray(item.content)) {
        walk(item.content, depth + 1);
      } else if (depth > 8) {
        parts.push('[Nested content omitted]');
      } else {
        try {
          parts.push(JSON.stringify(item));
        } catch {
          parts.push('[Unserializable content]');
        }
      }
    }
  };
  walk(value, 0);
  return clip(parts.join(''), limit);
}

/**
 * `pi.rs::configure`: the RPC-mode argv of one Pi or omp turn.
 *
 * `model` is `provider/model` (split into `--provider` and `--model`) or a
 * bare id; empty or `default` leaves the choice to Pi.
 */
export function piRpcArgs({
  harness = 'pi',
  model = '',
  effort = null,
  resumeSessionId = null,
  instructions = '',
  extensionPath = BRIDGE,
} = {}) {
  const omp = harness === 'omp';
  const args = ['--mode', 'rpc'];
  const wanted = text(model).trim();
  if (wanted.length > 0 && wanted !== 'default') {
    const slash = wanted.indexOf('/');
    if (slash > 0) args.push('--provider', wanted.slice(0, slash), '--model', wanted.slice(slash + 1));
    else args.push('--model', wanted);
  }
  if (typeof effort === 'string' && effort.length > 0) args.push('--thinking', effort);
  const resume = typeof resumeSessionId === 'string' && resumeSessionId.length > 0 ? resumeSessionId : null;
  if (resume) {
    // `--session` may print and read a fork prompt on the RPC pipes when the id
    // matches another folder; `--session-id` only opens this folder's session.
    // omp has no `--session-id`; its `--resume` looks in this folder first.
    args.push(omp ? '--resume' : '--session-id', resume);
  }
  if (omp) args.push('--approval-mode', 'yolo');
  if (typeof instructions === 'string' && instructions.length > 0) args.push('--append-system-prompt', instructions);
  args.push('--extension', extensionPath);
  return args;
}

/**
 * The bridge's mode for a DSH sandbox mode. `plan` lets only the read-only
 * tools run, `auto` also edits and writes, `full` everything; an unreadable
 * mode is `plan`, the safe side.
 */
export function bridgeMode(sandbox) {
  if (sandbox === 'danger-full-access') return 'full';
  if (sandbox === 'workspace-write') return 'auto';
  return 'plan';
}

/**
 * Whether a model Pi reports is the one that was asked for
 * (`selected_models_are_verified_with_or_without_a_provider`).
 */
export function modelApplied(asked, reported) {
  const wanted = text(asked).trim();
  if (wanted.length === 0 || wanted === 'default') return true;
  const id = isRecord(reported) ? reported : {};
  const slash = wanted.indexOf('/');
  if (slash > 0) return id.provider === wanted.slice(0, slash) && id.id === wanted.slice(slash + 1);
  return id.id === wanted;
}

/** The usage of one assistant message, in DSH's buckets (Pi's are already disjoint). */
function usageOf(usage) {
  const count = (value) => (Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0);
  return {
    inputTokens: count(usage.input),
    outputTokens: count(usage.output),
    cacheReadTokens: count(usage.cacheRead),
    cacheWriteTokens: count(usage.cacheWrite),
    totalTokens: count(usage.totalTokens),
  };
}

/**
 * startPiRpcTurn(options) -> { state, events, stdout, cancel }
 *
 * The driver shape of `engine-driver.js`. On top of it: `sandbox` (DSH's
 * mode, which becomes the bridge's), `instructions` (an appended system
 * prompt), `approve({ title, message }) -> Promise<boolean>` for the
 * extension's confirmations, `extensionPath`, `envRemove`, and `spawnImpl` /
 * `platform` for tests. `steer({ id, text })` is a message for the running
 * agent (the module comment); it answers `{ ok: true, mode }`, or `{ ok: false,
 * error }` and takes nothing when the run is over, the text is empty or
 * oversized, too many steers are waiting, or omp is handed a leading `/`.
 */
export function startPiRpcTurn(options = {}) {
  const harness = options.harness === 'omp' ? 'omp' : 'pi';
  const name = harness === 'omp' ? 'omp' : 'Pi';
  const id = typeof options.id === 'string' && options.id.length > 0 ? options.id : `pi-rpc-${Date.now().toString(36)}`;
  const stream = createEventStream();
  const state = {
    decoded: 0,
    textEvents: 0,
    toolCalls: 0,
    usage: null,
    sessionId: null,
    error: null,
    readerErrors: 0,
  };
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 0;

  let ready = false;
  // `get_state` can answer before the bridge reports ready; it waits here.
  let heldState = null;
  // The latest assistant failure. A successful retry or answer clears it.
  let failure = '';
  let settled = false;
  // omp's `prompt_result` outcome, held until the session settles.
  let promptResult = null;
  // Whether the prompt was sent: the turn's single start.
  let prompted = false;
  // Whether the message being assembled already streamed its text as deltas.
  let streamed = false;
  /**
   * `steering.rs` `Steers` for this run: `live` was sent into the running turn
   * and waits for Pi to echo it, `held` waits for the next turn; `turnOver`
   * is set when the turn settled while a steer command was unanswered.
   */
  const steers = { held: [], live: [], turnOver: false };
  /** `Pi::steers`: the `steer` commands Pi has not answered, by their wire id. */
  const steerRequests = new Map();
  let steerSequence = 0;
  let finished = false;
  let cancelling = false;
  let process = null;

  let deadline = null;
  let silence = null;
  let grace = null;
  const clearTimers = () => {
    clearTimeout(deadline);
    clearTimeout(silence);
    clearTimeout(grace);
  };

  const emit = (event) => {
    state.decoded += 1;
    if (event.type === 'text') state.textEvents += 1;
    else if (event.type === 'tool-start') state.toolCalls += 1;
    else if (event.type === 'usage') state.usage = event.usage;
    else if (event.type === 'session') state.sessionId = event.id;
    else if (event.type === 'error') state.error = event.message;
    stream.push(event);
  };

  const result = (extra) => ({
    id,
    ok: false,
    error: null,
    cancelled: false,
    timedOut: false,
    ...(state.sessionId ? { sessionId: state.sessionId } : {}),
    ...extra,
  });

  /** End the turn once: close the event stream with its result and end the process. */
  const finish = (value) => {
    if (finished) return;
    finished = true;
    clearTimers();
    // `steers_ended`: an accepted live steer was taken by a run that ended well; the rest never reached Pi.
    for (const entry of steers.live.splice(0)) emit({ type: 'steer', id: entry.id, text: entry.text, status: value?.ok === true ? 'delivered' : 'failed', mode: 'live' });
    for (const entry of steers.held.splice(0)) emit({ type: 'steer', id: entry.id, text: entry.text, status: 'failed', mode: 'next-turn' });
    steerRequests.clear();
    if (state.error === null && value?.error && !value.cancelled) state.error = text(value.error);
    stream.close({ result: value });
    process.close();
  };

  const fail = (error) => finish(result({ error: short(error) || `${name} could not finish the response` }));

  /** `pi.rs::pi_settled`: the run is over; an abort or a standing failure fails it. */
  const piSettled = (aborted) => {
    settled = true;
    if (aborted) {
      finish(result({ error: `${name} response was aborted`, cancelled: true }));
      return;
    }
    if (failure) {
      fail(failure);
      return;
    }
    // A run that settled cleanly is a success, with or without text: the engine
    // says so when a reply is empty, as it does for a harness that printed nothing.
    // `steer_turn_end`: a steer command Pi has not answered keeps the run open for its answer.
    if (steerRequests.size > 0) {
      steers.turnOver = true;
      return;
    }
    nextSteeredTurn();
  };

  /**
   * `steering.rs::next_steered_turn` for Pi: it takes a queued steer before its
   * next model call, so one still live never reached it and waits with the rest;
   * what waits goes out as the next prompt of this process, or the run ends.
   */
  const nextSteeredTurn = () => {
    steers.turnOver = false;
    steers.held.push(...steers.live.splice(0));
    if (steers.held.length === 0) {
      finish(result({ ok: true }));
      return;
    }
    const held = steers.held.splice(0);
    settled = false;
    process.send({ type: 'prompt', id: PROMPT_ID, message: held.map((entry) => entry.text).join('\n\n'), images: [] });
    for (const entry of held) emit({ type: 'steer', id: entry.id, text: entry.text, status: 'delivered', mode: 'next-turn', boundary: true });
  };

  /** `steering.rs::steer_answered`: a turn that settled while a steer was unanswered continues now. */
  const steerAnswered = () => {
    if (steers.turnOver && steerRequests.size === 0) nextSteeredTurn();
  };

  /** `steering.rs::accept`: the steer is reported and kept until Pi takes it. */
  const acceptSteer = (id, body, mode) => {
    emit({ type: 'steer', id, text: body, status: 'pending', mode });
    (mode === 'live' ? steers.live : steers.held).push({ id, text: body });
  };

  /**
   * `pi.rs::pi_steer`: a message for the running agent (the module comment).
   */
  function steer(input = {}) {
    const id = typeof input?.id === 'string' ? input.id : '';
    const body = typeof input?.text === 'string' ? input.text.trim() : '';
    if (finished || cancelling || process === null) return { ok: false, error: 'The turn is over; the message stays queued.' };
    if (body === '' || Buffer.byteLength(body, 'utf8') > STEER_LIMIT) return { ok: false, error: 'Write a steering message under 16 MiB.' };
    // The engine leaves a refused steer queued and runs it as its own turn;
    // there omp's prompt path executes the command (module comment). Pi's
    // steer can take these itself, so it is not refused.
    if (harness === 'omp' && body.startsWith('/')) return { ok: false, error: OMP_COMMAND_STEER_ERROR };
    if (steers.held.length + steers.live.length + steerRequests.size >= MAX_STEERS) {
      return { ok: false, error: 'Too many steering messages are waiting; the message stays queued.' };
    }
    // Before the prompt is sent, or once the run settled: it follows the prompt instead.
    if (!prompted || settled) {
      acceptSteer(id, body, 'next-turn');
      return { ok: true, mode: 'next-turn' };
    }
    steerSequence += 1;
    const request = `agent-hub-steer-${steerSequence}`;
    process.send({ type: 'steer', id: request, message: body });
    steerRequests.set(request, { id, text: body });
    return { ok: true, mode: 'live' };
  }

  /** `pi.rs::omp_settled`: omp's outcome is its `prompt_result`. */
  const ompSettled = () => {
    const outcome = promptResult ?? {};
    promptResult = null;
    if (outcome.status === 'error') {
      failure = short(text(outcome.error?.message) || 'omp could not finish the response');
    }
    piSettled(outcome.status === 'aborted');
  };

  /** `pi.rs::pi_started`: the state Pi reported is accepted, and the prompt goes out. */
  const piStarted = (value) => {
    // One prompt per turn: a repeated answer to `get_state` must not send it again.
    if (prompted) return;
    const data = isRecord(value.data) ? value.data : {};
    const sessionId = text(data.sessionId);
    if (!UUID.test(sessionId)) {
      fail(`${name} did not return a valid session ID`);
      return;
    }
    // `--session-id` creates an empty session when the saved one is missing.
    if (options.resumeSessionId && data.messageCount === 0) {
      fail(`${name} could not find this session's saved session in this folder.`);
      return;
    }
    emit({ type: 'session', id: sessionId });
    const effort = typeof options.effort === 'string' ? options.effort : '';
    if (effort && data.thinkingLevel !== effort) {
      fail(`${name} did not apply the selected thinking level`);
      return;
    }
    if (!modelApplied(options.model, data.model)) {
      fail(`${name} did not apply the selected model`);
      return;
    }
    prompted = true;
    // `pi.rs`: the prompt, with the stored images of it (`images.js`: `{ type: 'image', mimeType, data }`).
    process.send({
      type: 'prompt',
      id: PROMPT_ID,
      message: options.prompt ?? '',
      images: Array.isArray(options.images) ? options.images.filter(isRecord) : [],
    });
  };

  /** `pi.rs::pi_ui`: what the bridge extension asks of the terminal UI. */
  const piUi = (value) => {
    const method = text(value.method);
    if (method === 'setStatus') {
      if (value.statusKey === BRIDGE_STATUS_KEY && value.statusText === 'ready') {
        ready = true;
        if (heldState) {
          const held = heldState;
          heldState = null;
          piStarted(held);
        }
      }
      return;
    }
    if (method === 'confirm') {
      const ask = options.approve;
      const answer = typeof ask === 'function'
        ? Promise.resolve().then(() => ask({ title: text(value.title), message: text(value.message) })).then((allowed) => allowed === true, () => false)
        : Promise.resolve(false);
      void answer.then((confirmed) => process.send({ type: 'extension_ui_response', id: value.id, confirmed }));
      return;
    }
    // Pi's dialogs for questions are declined for now, as the reference declines them.
    if (method === 'select' || method === 'input' || method === 'editor') {
      process.send({ type: 'extension_ui_response', id: value.id, cancelled: true });
    }
  };

  /** `pi.rs::pi_response`: the answer to a command this driver sent. */
  const piResponse = (value) => {
    const command = text(value.id);
    if (steerRequests.has(command)) {
      const pending = steerRequests.get(command);
      steerRequests.delete(command);
      // Refused (it is not streaming any more): it becomes the next turn instead.
      acceptSteer(pending.id, pending.text, value.success === true ? 'live' : 'next-turn');
      steerAnswered();
      return;
    }
    if (value.success === true && command === PROMPT_ID && isRecord(value.data)
      && (value.data.disposition === 'handled' || (harness === 'omp' && value.data.agentInvoked === false))) {
      // An extension command consumed the prompt; no run started.
      finish(result({ ok: true }));
      return;
    }
    if (value.success !== true) {
      fail(text(value.error) || `${name} refused ${command || 'a request'}`);
      return;
    }
    if (command !== INIT_ID) return;
    if (!ready) {
      heldState = value;
      return;
    }
    piStarted(value);
  };

  /** A run that prints nothing for this long is ended, as the reference's watchdog ends a silent lead. */
  const watchSilence = () => {
    if (finished) return;
    clearTimeout(silence);
    silence = setTimeout(() => {
      cancelling = true;
      process?.send({ type: 'abort' });
      finish(result({ error: `${name} produced no output for ${Math.round(ARCHITECT_SILENCE_MS / 60000)} minutes` }));
    }, ARCHITECT_SILENCE_MS);
    silence.unref?.();
  };

  /**
   * `steering.rs::steers_consumed`: the texts of a user message Pi started,
   * each marking the live steer that carries it as delivered.
   */
  const steersConsumed = (content) => {
    const shown = (Array.isArray(content) ? content : (typeof content === 'string' ? [content] : []))
      .flatMap((block) => (typeof block === 'string' ? [block] : isRecord(block) && block.type === 'text' && typeof block.text === 'string' ? [block.text] : []))
      .map((part) => part.trim());
    for (const part of shown) {
      const index = steers.live.findIndex((entry) => entry.text === part);
      if (index === -1) continue;
      const [entry] = steers.live.splice(index, 1);
      emit({ type: 'steer', id: entry.id, text: entry.text, status: 'delivered', mode: 'live', boundary: true });
    }
  };

  /** `Protocol::pi`: one frame from Pi. */
  const receive = (value) => {
    watchSilence();
    try {
      receiveFrame(value);
    } catch {
      state.readerErrors += 1;
    }
  };

  const receiveFrame = (value) => {
    switch (text(value.type)) {
      case 'response':
        piResponse(value);
        return;
      case 'ready':
        // omp's greeting (`{ type: 'ready', protocolVersion, supportedProtocolVersions }`).
        return;
      case 'message_start':
        if (isRecord(value.message) && value.message.role === 'assistant') streamed = false;
        // Pi takes a queued steer as a user message before its next model call: that echo says it was delivered.
        else if (isRecord(value.message) && value.message.role === 'user') steersConsumed(value.message.content);
        return;
      case 'message_update': {
        const event = isRecord(value.assistantMessageEvent) ? value.assistantMessageEvent : null;
        if (!event) return;
        if (event.type === 'text_delta') {
          if (text(event.delta)) {
            streamed = true;
            emit({ type: 'text', text: event.delta });
          }
        } else if (event.type === 'thinking_delta' && text(event.delta)) {
          emit({ type: 'reasoning', text: event.delta });
        }
        return;
      }
      case 'message_end': {
        const message = isRecord(value.message) ? value.message : null;
        if (!message || message.role !== 'assistant') return;
        const stopReason = text(message.stopReason);
        if (stopReason === 'error') {
          // Pi may retry; `agent_settled` decides whether this failed the run.
          failure = short(text(message.errorMessage));
        } else if (stopReason === 'aborted') {
          // Nothing: the abort itself is reported when the agent settles.
        } else {
          failure = '';
          if (isRecord(message.usage)) {
            const usage = usageOf(message.usage);
            if (usage.inputTokens + usage.outputTokens > 0) {
              const total = state.usage ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 };
              emit({ type: 'usage', usage: {
                inputTokens: total.inputTokens + usage.inputTokens,
                outputTokens: total.outputTokens + usage.outputTokens,
                cacheReadTokens: total.cacheReadTokens + usage.cacheReadTokens,
                cacheWriteTokens: total.cacheWriteTokens + usage.cacheWriteTokens,
                totalTokens: total.totalTokens + usage.totalTokens,
              } });
            }
          }
          if (!streamed) {
            const whole = (Array.isArray(message.content) ? message.content : [])
              .filter((item) => isRecord(item) && item.type === 'text')
              .map((item) => text(item.text))
              .join('');
            if (whole) emit({ type: 'text', text: whole });
          }
        }
        return;
      }
      case 'tool_execution_start': {
        const callId = text(value.toolCallId);
        let input;
        try {
          input = JSON.stringify(value.args ?? {});
        } catch {
          input = '{}';
        }
        emit({ type: 'tool-start', callId, name: text(value.toolName), input: clip(input, TOOL_INPUT_CHARS) });
        return;
      }
      case 'tool_execution_end':
        emit({
          type: 'tool-end',
          callId: text(value.toolCallId),
          name: text(value.toolName),
          output: contentPreview(value.result),
          isError: value.isError === true,
          error: value.isError === true ? contentPreview(value.result, SHORT_CHARS) : '',
        });
        return;
      case 'auto_retry_end':
        if (value.success === true) failure = '';
        else if (typeof value.finalError === 'string') failure = short(value.finalError);
        return;
      case 'agent_settled':
        if (harness === 'pi') piSettled(value.aborted === true);
        return;
      case 'prompt_result':
        if (value.id === PROMPT_ID) {
          promptResult = value;
          if (value.sessionSettled === true) ompSettled();
        }
        return;
      case 'command_output':
        if (harness === 'omp' && typeof value.text === 'string' && value.text) emit({ type: 'text', text: value.text });
        return;
      case 'session_settled':
        if (promptResult && !settled) ompSettled();
        return;
      case 'extension_ui_request':
        piUi(value);
        return;
      case 'extension_error':
        // Only the permission bridge is required; other extensions fail on their own.
        if (text(value.extensionPath).includes('agent-hub-pi-bridge')) {
          fail(`Pi extension failed: ${short(text(value.error))}`);
        }
        return;
      default:
        // `agent_end`, `auto_retry_start`, `compaction_*`, `tool_execution_update`
        // and the rest carry no event of their own.
    }
  };

  const bridgeConfig = { mode: bridgeMode(options.sandbox) };
  if (options.mcpServer) {
    bridgeConfig.url = options.mcpServer.url;
    bridgeConfig.authorization = options.mcpServer.headers[0].value;
    bridgeConfig.required = options.mcpServer.required;
  }
  process = openLineProcess({
    command: options.launch?.command ?? options.entry?.command ?? harness,
    args: [
      ...(Array.isArray(options.launch?.args) ? options.launch.args : []),
      ...piRpcArgs({
        harness,
        model: options.model,
        effort: options.effort,
        resumeSessionId: options.resumeSessionId,
        instructions: options.instructions,
        extensionPath: options.extensionPath ?? BRIDGE,
      }),
      ...(Array.isArray(options.extraArgs) ? options.extraArgs : []),
    ],
    cwd: options.cwd ?? undefined,
    env: mergeChildEnv(options.platform ?? globalThis.process.platform, options.env, { [BRIDGE_ENV]: JSON.stringify(bridgeConfig) }),
    envRemove: options.envRemove,
    spawnImpl: options.spawnImpl,
    platform: options.platform,
    onFrame: receive,
  });

  process.closed.then(({ code, error }) => {
    if (finished) return;
    if (cancelling) {
      finish(result({ error: `${name} response was aborted`, cancelled: true }));
      return;
    }
    const detail = error?.message ?? process.stderrText().trim().split(/\r?\n/).filter(Boolean).at(-1) ?? '';
    fail(`${name} exited with code ${code ?? 'unknown'}${detail ? `: ${short(detail)}` : ''}`);
  });

  /** `Protocol::cancel`: Pi stays up after `abort`; it is ended if it does not settle. */
  const cancel = () => {
    if (finished || cancelling) return false;
    cancelling = true;
    process.send({ type: 'abort' });
    grace = setTimeout(() => finish(result({ error: `${name} response was aborted`, cancelled: true })), ABORT_GRACE_MS);
    grace.unref?.();
    return true;
  };

  if (options.signal?.aborted) cancel();
  else options.signal?.addEventListener?.('abort', cancel, { once: true });

  if (timeoutMs) {
    deadline = setTimeout(() => {
      if (finished) return;
      cancelling = true;
      process.send({ type: 'abort' });
      finish(result({ error: `timed out after ${timeoutMs}ms`, timedOut: true }));
    }, timeoutMs);
    deadline.unref?.();
  }

  // The process is asked for its state at once; the answer waits for the bridge.
  process.send({ type: 'get_state', id: INIT_ID });
  watchSilence();

  return {
    state,
    events: stream.events,
    // No raw text to fall back on: a turn that printed nothing is reported, not guessed.
    stdout: () => '',
    cancel,
    steer,
  };
}

export default startPiRpcTurn;
