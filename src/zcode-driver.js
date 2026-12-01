/**
 * ZCode through its `app-server` protocol.
 *
 * `zcode app-server` speaks one JSON object per line over stdio, with no
 * handshake and no transport auth: whoever holds the pipe drives the session.
 * This driver runs one prompt turn of it and reports it as engine events.
 * Ported from the reference `providers/zcode.rs` (`configure`, `mode`,
 * `workspace_of`, `event_kind`, `stop_settled`, `stop`, `parse_models`,
 * `Protocol::zcode_initial` / `zcode_create` / `zcode` / `zcode_frame` /
 * `zcode_event` / `zcode_created` / `zcode_prompt`, `permission_decision`)
 * and the run loop of `providers.rs` that feeds it (`apply_step`, the Stop
 * input, `finish_child`, the startup watchdog, `diagnostics::failure`):
 *
 *  - the launch: `<zcode> app-server`, nothing else;
 *  - the session: `session/create` (the turn's access mode, deferred
 *    persistence, no title generation) or `session/resume` with the saved id;
 *    a resume id that is gone starts a fresh session and says so, while a
 *    create's own error fails the turn;
 *  - the selection: the mode is set whenever the session's differs from the
 *    one asked for; a catalog model is sent with the reasoning level it lists
 *    (the one asked for, else its default) and a custom id rides the
 *    session's current provider; each answer must report what was asked for;
 *    the prompt goes out only once `session/subscribe` is answered;
 *  - read-only: ZCode 0.18.0's app-server accepts `plan` but keeps the
 *    session in `build`. The mode is negotiated first; when the server does
 *    not apply it, the turn ends with an explicit boundary error instead of
 *    continuing with workspace-write access;
 *  - the turn: text deltas and tool updates drive the transcript; a reasoning
 *    stream is noted, not shown; `turn.completed` ends the run with its
 *    usage, and `turn.failed` is held until it does. The prompt is
 *    `session/send`'s `content` unchanged, so ZCode's own custom-command
 *    resolver sees a leading `/name`; TUI-only builtins have no app-server
 *    channel and are not executed here;
 *  - what 0.18 adds to the recorded protocol: a prompt that fails before a
 *    model answers ends with `state.updated` of reason `prompt_failed` and no
 *    `turn.completed`, so the run ends there with the error the turn's event
 *    held; a request answered "Session runtime is not ready" is asked again
 *    once the session is ready, instead of failing the turn;
 *  - the server's own requests: a permission request goes to the host's
 *    `approve` (and is declined without one), unless the mode is `full`,
 *    which takes the one-time allow the request offers; questions are
 *    declined; anything else gets `-32601`;
 *  - steering (`steer({ id, text })`, `steering.rs` for zcode): a busy ZCode
 *    session queues a `session/send` server-side, but the queue's delivery is
 *    not observable enough to report live, so a steer is held in the driver
 *    and goes out as the next `session/send` of this session when the turn
 *    ends. Each is reported `{ type: 'steer', id, text, status, mode }`:
 *    `pending`, then `delivered` or `failed`.
 *
 * The wire surface predates an in-flight protocol migration, so every frame
 * is read defensively: unknown events are ignored, and nothing outside the
 * session's turn fails a run.
 *
 * The frames are the reference's own, down to their ids: no `jsonrpc` field,
 * fixed request ids (the stop request's is 2^40, and the first id is reused
 * when a dead resume falls back to a create) and string ids on the server's
 * reverse requests. `jsonrpc-stdio.js` picks its own ids, drops the answers
 * it did not ask for and adds the `jsonrpc` field, so the lines go through
 * `line-process.js` instead.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { Buffer } from 'node:buffer';
import { createEventStream } from './engine-driver.js';
import { openLineProcess } from './line-process.js';
import { mergeChildEnv } from './child-env.js';

/** `zcode.rs`: this driver's own request ids. Prompts continue the sequence, so `turn.completed` echoes them back as `inputId`. */
const ID_CREATE = 1;
const ID_MODEL = 2;
const ID_THOUGHT = 3;
const ID_SUBSCRIBE = 4;
const ID_MODE = 5;
const ID_STOP = 2 ** 40;
const FIRST_PROMPT_ID = 6;
/** `zcode_prompt`'s `inputId` prefix; a completed turn is matched against it. */
const INPUT_PREFIX = 'pandacode-';
/** `zcode.rs::SIGN_IN` */
const SIGN_IN = 'ZCode requires sign-in. Run `zcode` in a terminal and sign in, then send again.';
const LOST_HISTORY = 'The saved ZCode session is gone, so a new session started without its history';
const STOPPED = 'ZCode run was stopped';
/** `Protocol::zcode_event`: how a turn that did not succeed ends when it said nothing of its own. */
const PROMPT_FAILED = 'ZCode could not finish the response';
/**
 * ZCode 0.18.0 accepts `plan` on the wire but its app-server keeps the session
 * in `build`. Read-only cannot be honored, and silently running the turn in a
 * writable mode would be more access than the session allows.
 */
const READ_ONLY_UNSUPPORTED = 'ZCode cannot run a read-only session: its plan mode was not applied (0.18.0 keeps the session in build). Allow workspace-write for this session, or pick another agent.';
/** `steering.rs` `MAX_STEERS`: the steers one run may have waiting. */
const MAX_STEERS = 16;
/** `crate::MESSAGE_LIMIT`: the bytes one steering message may take. */
const STEER_LIMIT = 16 * 1024 * 1024;
/** The reason a question is declined with (`Protocol::zcode_frame`). */
const DECLINE_REASON = 'PandaCode cannot answer interactive questions yet';
const NOT_FOUND = { code: -32601, message: 'Method not found' };
/** `Protocol::zcode_event`: how a turn that did not succeed ends, when it did not fail on its own. */
const TURN_ERRORS = {
  error_max_turns: 'ZCode reached its turn limit',
  error_max_budget: 'ZCode reached its budget limit',
  error_max_tool_calls: 'ZCode reached its tool-call limit',
};

/** `providers.rs`: errors are cut here (in characters); a tool's input and output previews, in bytes. */
const SHORT_CHARS = 4000;
const TOOL_INPUT_LIMIT = 4096;
const TOOL_OUTPUT_LIMIT = 8192;
const TOOL_CACHE_LIMIT = 64;
const ID_LIMIT = 256;
const PREVIEW_TRUNCATED = '\n[Preview truncated]';
const MODEL_CATALOG_LIMIT = 10_000;
/** `Protocol::usage`: a metric past this (or a context window of 0) is not reported. */
const MAX_METRIC = 1_000_000_000;
/** `validate_reasoning_effort`: an effort id is at most this many bytes. */
const EFFORT_LIMIT = 64;
const MODEL_ID_LIMIT = 200;

/** The run loop of `providers.rs`: after `session/stop`, how long ZCode has to settle; after a finished turn, how long it has to exit on EOF (`FINISH_GRACE`). */
const STOP_GRACE_MS = 3000;
const FINISH_GRACE_MS = 1000;
/** `STARTUP_STEP` (renewed by any frame) and `STARTUP_LIMIT`: time a harness has to answer each startup step, and a ceiling on the whole startup. */
const STARTUP_STEP_MS = 120_000;
const STARTUP_LIMIT_MS = 300_000;
/**
 * ZCode 0.18 sometimes answers a request of the session chain with "Session
 * runtime is not ready" (`-32004 runtimeNotReady`): its session restarts
 * right after the create answers. The request is asked again this often, at
 * most this many times (30 s), and at once when the session reports ready.
 */
const NOT_READY_RETRY_MS = 500;
const NOT_READY_RETRIES = 60;
const NOT_READY = 'Session runtime is not ready';

/** `preview_json`'s `ToolInput`: the keys a tool's input shows first. */
const INPUT_FIRST = ['command', 'file_path', 'path', 'pattern', 'query', 'url', 'description'];
/** Unicode's control characters (`char::is_control`). */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function text(value) {
  return typeof value === 'string' ? value : '';
}

/** A nested field of a parsed frame, or undefined where the path is missing. */
function at(value, ...keys) {
  let current = value;
  for (const key of keys) current = isRecord(current) ? current[key] : undefined;
  return current;
}

/** `providers.rs::field`: a string field, or empty. */
function field(value, key) {
  return isRecord(value) && typeof value[key] === 'string' ? value[key] : '';
}

/** A number read as `as_u64` is: a non-negative integer, or 0. */
function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/** `providers.rs::short`: the first 4000 characters. */
function short(value) {
  return Array.from(text(value)).slice(0, SHORT_CHARS).join('');
}

/**
 * The start of a UTF-8 buffer that ends on a character boundary: `Preview::finish`
 * drops what a cut inside a character left.
 */
function characterPrefix(bytes) {
  let end = bytes.length;
  let following = 0;
  while (end > 0 && (bytes[end - 1] & 0xc0) === 0x80) {
    end -= 1;
    following += 1;
  }
  if (end === 0) return '';
  const lead = bytes[end - 1];
  const size = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  // A lead byte followed by fewer bytes than its character needs was cut.
  return (size > following + 1 ? bytes.subarray(0, end - 1) : bytes).toString('utf8');
}

/** `providers.rs::Preview`: text collected up to a byte limit; a write that does not fit marks it truncated. */
class Preview {
  constructor(limit) {
    this.limit = limit;
    this.chunks = [];
    this.bytes = 0;
    this.truncated = false;
  }

  write(value) {
    if (this.truncated) return;
    const part = Buffer.from(value, 'utf8');
    const kept = Math.min(part.length, Math.max(0, this.limit - this.bytes));
    if (kept > 0) this.chunks.push(part.subarray(0, kept));
    this.bytes += kept;
    this.truncated = kept !== part.length;
  }

  finish() {
    const whole = Buffer.concat(this.chunks);
    if (!this.truncated) return whole.toString('utf8');
    const room = Math.max(0, this.limit - PREVIEW_TRUNCATED.length);
    return characterPrefix(whole.subarray(0, room)) + PREVIEW_TRUNCATED;
  }
}

/** `providers.rs::limited`: text within a byte limit; what was cut ends in the reference's marker. */
function limited(value, limit) {
  const preview = new Preview(limit);
  preview.write(value);
  return preview.finish();
}

/**
 * `providers.rs::preview_json`: a string as it is, anything else as the
 * pretty JSON of a tool input, within a byte limit.
 */
export function previewJson(value, limit = TOOL_INPUT_LIMIT) {
  const preview = new Preview(limit);
  if (typeof value === 'string') {
    preview.write(value);
  } else if (value !== null && value !== undefined) {
    let shown = value;
    if (isRecord(value)) {
      const keys = [...INPUT_FIRST.filter((key) => key in value), ...Object.keys(value).filter((key) => !INPUT_FIRST.includes(key))];
      shown = Object.fromEntries(keys.map((key) => [key, value[key]]));
    }
    preview.write(JSON.stringify(shown, null, 2));
  }
  return preview.finish();
}

/**
 * `providers.rs::content_preview`: the text of a tool result's content
 * (text blocks joined by newlines; other blocks are named, not shown).
 */
export function contentPreview(value, limit = TOOL_OUTPUT_LIMIT) {
  const preview = new Preview(limit);
  const walk = (item, depth) => {
    if (preview.truncated) return;
    if (depth > 8) return preview.write('[Nested content omitted]');
    if (typeof item === 'string') return preview.write(item);
    if (Array.isArray(item)) {
      item.slice(0, 128).forEach((entry, index) => {
        if (preview.truncated) return;
        if (index > 0) preview.write('\n');
        walk(entry, depth + 1);
      });
      if (item.length > 128) preview.truncated = true;
      return;
    }
    if (!isRecord(item)) return;
    switch (field(item, 'type')) {
      case 'text':
      case 'inputText':
        return preview.write(field(item, 'text'));
      case 'content':
        return walk(item.content, depth + 1);
      case 'resource':
        return preview.write(typeof item.resource?.text === 'string' ? item.resource.text : '[Binary resource omitted]');
      case 'resource_link':
        preview.write(field(item, 'name'));
        preview.write('\n');
        return preview.write(field(item, 'uri'));
      case 'diff':
        preview.write(field(item, 'path'));
        preview.write('\n--- Before\n');
        preview.write(field(item, 'oldText'));
        preview.write('\n+++ After\n');
        return preview.write(field(item, 'newText'));
      case 'terminal':
        preview.write('Terminal: ');
        preview.write(field(item, 'terminalId'));
        return preview.write(' (output not supplied)');
      default:
        return preview.write('[Non-text content omitted]');
    }
  };
  walk(value, 0);
  return preview.finish();
}

/** `zcode.rs::configure`: the app-server argv. */
export function zcodeLaunchArgs() {
  return ['app-server'];
}

/**
 * `zcode.rs::mode`: PandaCode's permission mode as a ZCode session mode.
 * `auto` is Accept edits (edits run free, the rest ask); Standard (`ask`)
 * and the reviewer mode run `build`.
 */
export function zcodeMode(mode) {
  if (mode === 'plan') return 'plan';
  if (mode === 'auto') return 'edit';
  if (mode === 'full') return 'yolo';
  return 'build';
}

/**
 * The reference's permission mode for a DSH sandbox mode, as `engine.js`'s
 * `turnPermissions` maps it: `read-only` (and an unreadable mode) is `plan`,
 * `workspace-write` is `auto`, `danger-full-access` is `full`.
 *
 * ZCode 0.18.0 does not apply `plan` in its app-server (the session stays in
 * `build`). The driver still asks for it first so a later server that honors
 * it runs read-only; a server that does not ends the turn with an explicit
 * boundary error instead of continuing in a writable mode.
 */
export function zcodeSessionMode(sandbox) {
  if (sandbox === 'danger-full-access') return 'full';
  if (sandbox === 'workspace-write') return 'auto';
  return 'plan';
}

/** `zcode.rs::workspace_of`: the workspace a session is opened on. */
export function workspaceOf(cwd) {
  const path = text(cwd);
  return { workspacePath: path, workspaceKey: path };
}

/** `zcode.rs::event_kind`: `payload.type` carries the discriminator on recorded frames; `type` is the fallback. */
export function eventKind(params) {
  const nested = field(at(params, 'payload'), 'type');
  return nested === '' ? field(params, 'type') : nested;
}

/** `zcode.rs::stop_settled`: whether a stopped run's output has reached its end. */
export function stopSettled(value) {
  return at(value, 'method') === 'session/event' && eventKind(at(value, 'params')) === 'turn.completed';
}

/** `zcode.rs::stop`: the stop request. The run then settles through `turn.completed`. */
export function zcodeStop(sessionId) {
  return { id: ID_STOP, method: 'session/stop', params: { sessionId } };
}

function sameRef(a, b) {
  return field(a, 'providerId') === field(b, 'providerId') && field(a, 'modelId') === field(b, 'modelId');
}

function windowOf(value) {
  return count(value) > 0 && value <= MAX_METRIC ? value : null;
}

/**
 * `zcode.rs::context_window_of`: the context window of the catalog entry that
 * matches a session model reference. Recorded snapshots restated it per
 * build, so it is read from whichever snapshot just answered.
 */
export function contextWindowOf(settings, reference) {
  const catalog = at(settings, 'model', 'available');
  if (!Array.isArray(catalog)) return null;
  const entry = catalog.find((item) => sameRef(at(item, 'ref'), reference));
  return entry === undefined ? null : windowOf(at(entry, 'contextWindow'));
}

/** `zcode.rs::lists_level`: whether the catalog entry offers this reasoning level. */
export function listsLevel(entry, level) {
  const levels = at(entry, 'reasoning', 'levels');
  return Array.isArray(levels) && levels.some((item) => field(item, 'value') === level);
}

/**
 * `providers.rs::validate_reasoning_effort("zcode", Some(value))`: the
 * app-server schema permits the catalog's own effort ids.
 */
export function validEffort(value) {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= EFFORT_LIMIT && /^[A-Za-z0-9_-]+$/.test(value);
}

/** `providers.rs::model_text`: control characters dropped, cut to a length, blank text replaced. */
function modelText(value, fallback, limit) {
  const cleaned = Array.from(text(value)).filter((char) => !CONTROL.test(char)).slice(0, limit).join('').trim();
  return cleaned === '' ? fallback : cleaned;
}

/** `providers.rs::effort_info` */
function effortInfo(id, description) {
  const name = id === 'xhigh' ? 'Extra high' : id === 'on' ? 'On' : id === 'off' ? 'Off' : `${id.charAt(0).toUpperCase()}${id.slice(1)}`;
  return { id, name, description: modelText(description, '', 500) };
}

/** `providers.rs::ModelInfo::default_choice` */
function defaultChoice() {
  return {
    id: 'default',
    name: 'Default',
    description: 'Use the model configured in the CLI',
    reasoningEfforts: [],
    defaultReasoningEffort: null,
    contextWindow: null,
  };
}

/**
 * `zcode.rs::parse_models`: the models of a create snapshot's catalog.
 * Throws the reference's message when the snapshot carries no catalog.
 */
export function parseModels(snapshot) {
  const catalog = at(snapshot, 'settings', 'model', 'available');
  if (!Array.isArray(catalog) || catalog.length > MODEL_CATALOG_LIMIT) throw new Error('Invalid ZCode model catalog');
  const models = [defaultChoice()];
  const seen = new Set();
  for (const entry of catalog) {
    const label = field(entry, 'label');
    // `providers.rs::valid_model_id`, and no label twice.
    if (label === '' || Buffer.byteLength(label) > MODEL_ID_LIMIT || CONTROL.test(label) || seen.has(label)) continue;
    seen.add(label);
    const levels = at(entry, 'reasoning', 'levels');
    const efforts = (Array.isArray(levels) ? levels : [])
      .map((level) => [field(level, 'value'), at(level, 'description')])
      // The catalog values are validated before they are offered as efforts.
      .filter(([value]) => validEffort(value))
      .map(([value, description]) => effortInfo(value, description));
    const defaultLevel = field(at(entry, 'reasoning'), 'defaultLevel');
    models.push({
      name: modelText(at(entry, 'label'), label, 160),
      description: modelText(at(entry, 'providerLabel'), '', 200),
      id: label,
      reasoningEfforts: efforts,
      defaultReasoningEffort: efforts.some((effort) => effort.id === defaultLevel) ? defaultLevel : null,
      contextWindow: windowOf(at(entry, 'contextWindow')),
    });
  }
  return models;
}

/**
 * `zcode.rs::permission_decision`: a permission answer reuses the option's
 * own `response` object, which carries the exact decision (and any rule
 * updates) the server offered for that button.
 */
export function permissionDecision(request, approved) {
  const options = at(request, 'params', 'options');
  const kinds = approved
    ? ['allow_once', 'allow_always']
    : ['deny_once', 'deny_always', 'reject_once', 'reject_always'];
  const list = Array.isArray(options) ? options : [];
  const selected = kinds.map((kind) => list.find((option) => at(option, 'kind') === kind)).find((option) => option !== undefined);
  const decision = selected === undefined
    ? { decision: approved ? 'allow' : 'deny', reason: approved ? 'Approved' : 'Declined by the user' }
    : (Object.hasOwn(selected, 'response') ? selected.response : null);
  return { id: request.id, result: decision };
}

/** The state one turn keeps, as `engine.js` reads it at the end of the turn. */
function createTurnState() {
  return {
    decoded: 0,
    textEvents: 0,
    toolCalls: 0,
    usage: null,
    sessionId: null,
    error: null,
    readerErrors: 0,
    /** The status lines of the reference (`Protocol::event("status", …)`); the engine has no event for them. */
    status: [],
    /** Context occupancy as ZCode reports it at `turn.completed`: `{ usedTokens, contextWindow }`. */
    contextUsage: null,
    /** Requests `handleRequest` failed on. */
    handlerErrors: 0,
  };
}

const emptyStep = () => ({ events: [], status: [], write: [], usage: null, approval: null, done: false, failure: null, notReady: false });

/** A failed frame (`Result::Err`): the run loop gets the message and nothing of the step. */
function fail(step, message) {
  step.failure = text(message);
  return step;
}

function sameTool(a, b) {
  return a.status === b.status && a.name === b.name && a.input === b.input && a.output === b.output;
}

/**
 * `Protocol::usage`: the context a turn used. Never turn a malformed metric
 * into a fabricated zero or an unbounded percentage.
 */
function reportUsage(step, used, window, usage) {
  if (used > MAX_METRIC || (window !== null && (window === 0 || window > MAX_METRIC))) return;
  step.usage = { usedTokens: used, contextWindow: window };
  // The engine's token account is the turn's own, from the frame's `usage`.
  // Without it (the figure is the frame's `tokenCount`) only the occupancy is known.
  if (usage === null) return;
  step.events.push({
    type: 'usage',
    usage: {
      inputTokens: count(usage.inputTokens),
      outputTokens: count(usage.outputTokens),
      cacheReadTokens: count(usage.cacheReadTokens),
      cacheWriteTokens: 0,
      totalTokens: count(usage.totalTokens),
    },
  });
}

/**
 * createZCodeProtocol({ mode, model, effort, resumeId, cwd, prompt, state })
 * -> { state, phase, remoteId, initial(), receive(frame), approve(id, ok),
 *      cancelRequests(), cancel() }
 *
 * The state machine of one turn, without the process (`Protocol::new` with
 * `zcode::State`). `mode` is the reference's permission mode (`plan`, `auto`,
 * `full`, `ask`); `model` is a catalog label, a custom id, or empty /
 * `default` for the session's own; `effort` a reasoning level or null.
 *
 * `receive(frame)` is `Protocol::zcode`: it returns a step
 * `{ events, status, write, usage, approval, done, failure, notReady }` —
 *   events   engine events (`text`, `tool-start`, `tool-end`, `session`, `usage`)
 *   status   the reference's status lines, which the engine has no event for
 *   write    the frames to send, in order
 *   usage    the reference's usage event (`{ usedTokens, contextWindow }`)
 *   approval a permission request waiting for the host: `{ id, toolName, reason, text }`
 *   done     the turn is over (`Step::done`)
 *   failure  the run's error (`Err`); a failed step carries nothing else
 *   notReady a request of this step met a session not ready yet and is held
 *            (`held`): the run asks it again (`startZCodeTurn`)
 */
export function createZCodeProtocol({
  mode = 'ask',
  model = '',
  effort = null,
  resumeId = null,
  cwd = '',
  prompt = '',
  state = createTurnState(),
} = {}) {
  const protocol = {
    state,
    /** PandaCode's task mode: `plan`, `auto`, `full`, `ask` or `review`. */
    mode: text(mode),
    model: text(model),
    effort: typeof effort === 'string' && effort.length > 0 ? effort : null,
    prompt: text(prompt),
    /** The saved session to resume (`config.resume_id`); dropped once it proves dead. */
    resumeId: typeof resumeId === 'string' && resumeId.length > 0 ? resumeId : null,
    cwd: text(cwd),
    /** The session's own id (`Protocol::remote_id`): the resume id until create or resume answers. */
    remoteId: '',
    /** 0 until `session/send` goes out (`Protocol::phase`). */
    phase: 0,
    /** The assistant message whose text streamed last (`Protocol::claude_message_id`). */
    messageId: '',
    /** `zcode::State` */
    contextWindow: null,
    requestedModel: null,
    requestedThought: null,
    requestedMode: null,
    nextInput: 0,
    reasoning: false,
    error: null,
    /** Whether the session chain was opened: a repeated answer must not open it again. */
    opened: false,
    /** Permission requests waiting for the host (`Protocol::pending`): request id -> the frame. */
    pending: new Map(),
    /** The requests this run wrote, by id: one ZCode could not take yet is asked again as it was. */
    sent: new Map(),
    /** The request that met a session not ready yet (ZCode 0.18's `-32004 runtimeNotReady`), or null. */
    held: null,
    /** tool id -> the latest snapshot (`Protocol::tools`), bounded by TOOL_CACHE_LIMIT. */
    tools: new Map(),
    toolOrder: [],
    /** The tools whose card the engine was already shown. */
    started: new Set(),
  };
  protocol.remoteId = protocol.resumeId ?? '';

  /** `Protocol::zcode_create`: a fresh session, in the mode asked for. */
  const createRequest = () => ({
    id: ID_CREATE,
    method: 'session/create',
    params: {
      workspace: workspaceOf(protocol.cwd),
      mode: zcodeMode(protocol.mode),
      persistence: 'deferred',
      titleGenerationEnabled: false,
    },
  });

  /** `Protocol::zcode_initial`: resume attaches by saved id, otherwise a session is opened. */
  const initial = () => (protocol.resumeId !== null
    ? { id: ID_CREATE, method: 'session/resume', params: { sessionId: protocol.resumeId, workspace: workspaceOf(protocol.cwd) } }
    : createRequest());

  /**
   * One `tool` event of the reference, as the engine's tool events: a running
   * snapshot opens the card, a finished one closes it. A tool first seen
   * finished still gets its card, as one completed call.
   */
  const publishTool = (step, tool) => {
    const call = { callId: tool.id, name: tool.name };
    const open = protocol.started.has(tool.id);
    if (!open) {
      protocol.started.add(tool.id);
      protocol.state.toolCalls += 1;
    }
    if (tool.status === 'running') {
      step.events.push({ type: 'tool-start', ...call, input: tool.input });
      return;
    }
    const isError = tool.status === 'failed';
    step.events.push(
      ...(open ? [] : [{ type: 'tool-start', ...call, input: tool.input }]),
      { type: 'tool-end', ...call, output: tool.output, isError, error: isError ? tool.output : '' },
    );
  };

  /** `Protocol::tool_update`: a snapshot is merged into the tool's last one; an unchanged snapshot is not reported again. */
  const toolUpdate = (step, id, name, status, input, output) => {
    if (id === '') return;
    const key = limited(id, ID_LIMIT);
    if (!protocol.tools.has(key)) {
      if (protocol.tools.size >= TOOL_CACHE_LIMIT) {
        const oldest = protocol.toolOrder.shift();
        if (oldest !== undefined) protocol.tools.delete(oldest);
      }
      protocol.toolOrder.push(key);
    }
    const previous = protocol.tools.get(key);
    // A harness may replay a complete call after its result.
    if (previous !== undefined && previous.status !== 'running' && status === 'running') return;
    const tool = previous !== undefined
      ? { ...previous }
      : { id: key, name: 'Tool', status: 'running', input: '', output: '' };
    if (name !== '') tool.name = limited(name, ID_LIMIT);
    tool.status = status;
    if (input !== null) tool.input = limited(input, TOOL_INPUT_LIMIT);
    if (output !== null) tool.output = limited(output, TOOL_OUTPUT_LIMIT);
    if (previous !== undefined && sameTool(previous, tool)) return;
    protocol.tools.set(key, tool);
    publishTool(step, tool);
  };

  /** `Protocol::zcode_event`: one `session/event` notification. */
  const receiveEvent = (value, step) => {
    const params = isRecord(value.params) ? value.params : {};
    const payload = at(params, 'payload');
    switch (eventKind(params)) {
      case 'turn.started':
        protocol.reasoning = false;
        break;
      case 'model.streaming': {
        const kind = field(payload, 'kind');
        if (kind === 'text_delta') {
          const id = field(payload, 'assistantMessageId');
          if (protocol.messageId !== id) {
            protocol.messageId = id;
            protocol.reasoning = false;
          }
          // `text_delta`: an empty delta opens nothing.
          if (field(payload, 'delta') !== '') step.events.push({ type: 'text', text: field(payload, 'delta') });
        } else if (kind === 'reasoning_delta' && !protocol.reasoning) {
          // Reasoning is noted once per message and per turn, not shown.
          protocol.reasoning = true;
          step.status.push('Reasoning');
        }
        break;
      }
      case 'tool.updated': {
        const id = field(payload, 'toolCallId');
        const name = field(payload, 'toolName');
        switch (field(payload, 'kind')) {
          case 'scheduled':
          case 'started':
            toolUpdate(step, id, name, 'running', isRecord(payload?.input) ? previewJson(payload.input, TOOL_INPUT_LIMIT) : null, null);
            break;
          case 'result': {
            const result = at(payload, 'result');
            toolUpdate(step, id, name, at(result, 'success') === true ? 'completed' : 'failed', null, contentPreview(at(result, 'content'), TOOL_OUTPUT_LIMIT));
            break;
          }
          case 'error':
            toolUpdate(step, id, name, 'failed', null, contentPreview(at(payload, 'error'), TOOL_OUTPUT_LIMIT));
            break;
          default:
        }
        break;
      }
      case 'turn.failed':
        // Held until the turn's completed frame decides the run.
        holdFailure(payload, false);
        break;
      case 'turn.completed': {
        // A late completed frame from an earlier input never ends this run.
        const input = field(payload, 'inputId');
        if (input !== '' && input !== `${INPUT_PREFIX}${protocol.nextInput}`) break;
        const usage = isRecord(at(payload, 'usage')) ? payload.usage : null;
        let used = count(at(usage, 'inputTokens')) + count(at(usage, 'cacheReadTokens'));
        if (used === 0) used = count(at(payload, 'tokenCount'));
        reportUsage(step, used, protocol.contextWindow, used > 0 ? usage : null);
        switch (field(payload, 'resultType')) {
          case 'success':
            step.done = true;
            break;
          case 'cancelled':
            return fail(step, STOPPED);
          default: {
            const held = protocol.error;
            protocol.error = null;
            return fail(step, held || TURN_ERRORS[field(payload, 'resultType')] || PROMPT_FAILED);
          }
        }
        break;
      }
      default:
        // ZCode 0.18 reports a turn that failed before a model answered (no
        // model selected, a sign-in that ran out) as an event of no kind
        // carrying the error. It is held the same way, for the state frame
        // that says the prompt failed (`promptFailed`).
        if (eventKind(params) === '') holdFailure(payload, true);
    }
    return step;
  };

  /**
   * `Protocol::zcode_event`'s `turn.failed`: the failure of this run, held
   * until the run is decided. With `ownInputOnly`, an error that names
   * another input (a late frame from an earlier turn) is not this run's.
   */
  const holdFailure = (payload, ownInputOnly) => {
    const input = field(payload, 'inputId');
    if (ownInputOnly && input !== '' && input !== `${INPUT_PREFIX}${protocol.nextInput}`) return;
    const error = at(payload, 'error');
    const message = isRecord(error)
      ? field(error, 'message') || field(error, 'detail') || field(error, 'code')
      : short(field(payload, 'error'));
    if (message !== '') protocol.error = short(message);
  };

  /**
   * ZCode 0.18 ends a prompt that failed before a model answered with a
   * `state.updated` of reason `prompt_failed` and no `turn.completed`: the
   * run ends there, with the failure the turn's error event held.
   */
  const promptFailed = (value, step) => {
    const params = at(value, 'params');
    if (field(params, 'reason') !== 'prompt_failed' || protocol.phase === 0) return step;
    const session = field(params, 'sessionId');
    if (session !== '' && session !== protocol.remoteId) return step;
    const held = protocol.error;
    protocol.error = null;
    return fail(step, held || PROMPT_FAILED);
  };

  /** Whether an error answer says the session's runtime is not ready yet (ZCode 0.18: `-32004`, `runtimeNotReady`). */
  const notReady = (value) => isRecord(value.error) && value.error.code === -32004 && at(value.error, 'data', 'code') === 'runtimeNotReady';

  /** `Protocol::zcode_frame`: the server's notifications and its reverse requests. */
  const receiveFrame = (value, step) => {
    const method = text(value.method);
    const request = value.id !== undefined;
    if (request && method === 'interaction/requestPermission') {
      if (protocol.mode === 'full') {
        // yolo should not ask; a policy request that still arrives takes the
        // offered one-time allow, never a standing grant.
        step.write.push(permissionDecision(value, true));
        return;
      }
      const params = isRecord(value.params) ? value.params : {};
      protocol.pending.set(value.id, value);
      // What the reference shows with the request (`Protocol::approval`).
      step.approval = {
        id: value.id,
        toolName: field(params, 'toolName'),
        reason: field(params, 'reason'),
        text: `${field(params, 'toolName')}\n${field(params, 'reason')}\n${previewJson(params.input, TOOL_INPUT_LIMIT)}`,
      };
      return;
    }
    if (request && method === 'interaction/requestUserInput') {
      step.write.push({ id: value.id, result: { action: 'decline', reason: DECLINE_REASON } });
      return;
    }
    if (!request && method === 'session/event') {
      receiveEvent(value, step);
      return;
    }
    if (!request && method === 'state.updated') {
      promptFailed(value, step);
      return;
    }
    if (!request && method === 'session/lifecycle/changed') {
      // A session that is ready again takes the request it could not take yet.
      const session = field(at(value, 'params'), 'sessionId');
      if (protocol.held !== null && (session === '' || session === protocol.remoteId) && field(at(value, 'params'), 'state') === 'ready') {
        step.write.push(protocol.held);
      }
      return;
    }
    // Unknown reverse requests get -32601, which recorded servers answer and carry on from.
    if (request) step.write.push({ id: value.id, error: { ...NOT_FOUND } });
  };

  /** `Protocol::zcode`: an error answer. Only a dead resume id is recovered from; anything else fails the turn. */
  const receiveError = (value, step) => {
    const error = isRecord(value.error) ? value.error : {};
    const message = short(field(error, 'message'));
    // Deferred persistence promotes a session on its first send, so a start
    // that failed before it left nothing on disk and this per-run server
    // cannot resume it. Start fresh instead of failing the thread for good;
    // a create's own error is never swallowed.
    if (value.id === ID_CREATE && protocol.resumeId !== null
      && (error.code === -32004 || message.toLowerCase().startsWith('session not found'))) {
      protocol.resumeId = null;
      protocol.remoteId = '';
      step.status.push(LOST_HISTORY);
      step.write.push(createRequest());
      return;
    }
    const lower = message.toLowerCase();
    const auth = field(error, 'data').toLowerCase().includes('auth') || lower.includes('account') || lower.includes('sign');
    fail(step, auth ? SIGN_IN : message);
  };

  /**
   * A request ZCode could not take yet (its session restarts right after the
   * create answers on 0.18): it is held and asked again as it was, once the
   * session is ready or after a moment, instead of failing the turn. An
   * answer that is not this one ends the wait, however it comes out.
   */
  const notYet = (value, step) => {
    if (!notReady(value)) return false;
    const request = protocol.sent.get(value.id);
    if (request === undefined) return false;
    if (protocol.held === null) {
      protocol.held = request;
      step.notReady = true;
    }
    return true;
  };

  /** `Protocol::zcode_created`: the session chain. Create (or resume) answers, then the mode/model/effort/subscribe writes queue up in order. */
  const created = (value, step) => {
    const result = at(value, 'result');
    protocol.remoteId = field(at(result, 'session'), 'sessionId');
    if (protocol.remoteId === '') return fail(step, 'ZCode did not return a session ID');
    step.events.push({ type: 'session', id: protocol.remoteId });
    const settings = at(result, 'settings');
    const current = at(result, 'session', 'model');
    protocol.contextWindow = contextWindowOf(settings, current);
    const wantedMode = zcodeMode(protocol.mode);
    if (field(at(settings, 'mode'), 'current') !== wantedMode) {
      protocol.requestedMode = wantedMode;
      step.write.push({ id: ID_MODE, method: 'session/setMode', params: { sessionId: protocol.remoteId, mode: wantedMode } });
    }
    const catalog = at(settings, 'model', 'available');
    const wantedModel = protocol.model;
    let thought = protocol.effort;
    if (wantedModel !== '' && wantedModel !== 'default') {
      const entry = Array.isArray(catalog) ? catalog.find((item) => field(item, 'label') === wantedModel) : undefined;
      // A custom model id rides the session's current provider.
      let reference = entry !== undefined
        ? (isRecord(entry.ref) ? { ...entry.ref } : entry.ref ?? null)
        : { providerId: at(current, 'providerId') ?? null, modelId: wantedModel };
      // The selection itself must carry the reasoning level: the server
      // validates `options.reasoningLevel` inside setModel and rejects the
      // frame without it, so the later setThoughtLevel cannot repair it.
      // An effort this model does not list falls to its default, and is
      // not sent to setThoughtLevel either, which would fail the run.
      if (entry !== undefined) {
        thought = thought !== null && listsLevel(entry, thought) ? thought : null;
        const fallback = field(at(entry, 'reasoning'), 'defaultLevel');
        const level = thought ?? (fallback !== '' && listsLevel(entry, fallback) ? fallback : null);
        if (level !== null) reference = { ...(isRecord(reference) ? reference : {}), options: { reasoningLevel: level } };
      }
      protocol.requestedModel = { provider: field(reference, 'providerId'), model: field(reference, 'modelId') };
      step.write.push({ id: ID_MODEL, method: 'session/setModel', params: { sessionId: protocol.remoteId, model: reference } });
    }
    if (thought !== null) {
      step.write.push({ id: ID_THOUGHT, method: 'session/setThoughtLevel', params: { sessionId: protocol.remoteId, thoughtLevel: thought } });
      protocol.requestedThought = thought;
    }
    step.write.push({ id: ID_SUBSCRIBE, method: 'session/subscribe', params: { sessionId: protocol.remoteId, deliveryKind: 'desktop-continuous' } });
    protocol.opened = true;
    return step;
  };

  /** `Protocol::zcode_prompt`: the prompt as `session/send`. */
  const promptStep = (content, step) => {
    protocol.nextInput += 1;
    step.write.push({
      id: FIRST_PROMPT_ID - 1 + protocol.nextInput,
      method: 'session/send',
      params: { sessionId: protocol.remoteId, content, inputId: `${INPUT_PREFIX}${protocol.nextInput}` },
    });
    protocol.phase = 1;
  };

  /** `steering.rs` `Steers` for ZCode: what waits for the next prompt of this session. */
  const steers = { held: [] };
  /**
   * `steering.rs` `steer` for zcode: a steer is always accepted for the next
   * turn, and reported `pending` until it is sent.
   */
  const steer = (id, body) => {
    const step = emptyStep();
    step.events.push({ type: 'steer', id, text: body, status: 'pending', mode: 'next-turn' });
    steers.held.push({ id, text: body });
    return step;
  };
  /**
   * `steering.rs::steer_turn_end` then `next_steered_turn`: a turn that ended
   * cleanly does not end the run while steers wait; they go out as the next
   * prompt of this session (`zcode.rs::zcode_prompt`).
   */
  const nextSteeredTurn = (step) => {
    if (!step.done || step.failure !== null || steers.held.length === 0) return step;
    const held = steers.held.splice(0);
    step.done = false;
    promptStep(held.map((entry) => entry.text).join('\n\n'), step);
    for (const entry of held) step.events.push({ type: 'steer', id: entry.id, text: entry.text, status: 'delivered', mode: 'next-turn', boundary: true });
    return step;
  };
  /** `steering.rs::steers_ended`: a run that ended before them reports what it held. */
  const steersEnded = () => {
    const step = emptyStep();
    for (const entry of steers.held.splice(0)) step.events.push({ type: 'steer', id: entry.id, text: entry.text, status: 'failed', mode: 'next-turn' });
    return step;
  };

  /** `Protocol::zcode`: one frame of the server — a request or a notification, an error answer, or the answer to one of this driver's requests. */
  const read = (value) => {
    const step = emptyStep();
    if (!isRecord(value)) return step;
    if (value.method !== undefined) {
      receiveFrame(value, step);
      return step;
    }
    if (Object.hasOwn(value, 'error')) {
      if (notYet(value, step)) return step;
      receiveError(value, step);
      return step;
    }
    // The request that was held is answered: nothing waits for the session any more.
    if (protocol.held !== null && protocol.held.id === value.id) protocol.held = null;
    switch (value.id) {
      case ID_CREATE:
        // One chain per turn: a repeated answer must not open the session again.
        if (!protocol.opened) created(value, step);
        break;
      case ID_MODEL: {
        const session = at(value, 'result', 'session');
        const asked = protocol.requestedModel;
        const applied = asked !== null
          && field(at(session, 'model'), 'providerId') === asked.provider
          && field(at(session, 'model'), 'modelId') === asked.model;
        if (!applied) return fail(step, 'ZCode did not apply the selected model');
        protocol.contextWindow = contextWindowOf(at(value, 'result', 'settings'), at(session, 'model'));
        break;
      }
      case ID_MODE: {
        const currentMode = at(value, 'result', 'settings', 'mode', 'current');
        if (protocol.requestedMode === null || currentMode !== protocol.requestedMode) {
          return fail(step, protocol.requestedMode === 'plan' && currentMode === 'build' ? READ_ONLY_UNSUPPORTED : 'ZCode did not apply the selected access mode');
        }
        break;
      }
      case ID_THOUGHT:
        if (protocol.requestedThought === null || at(value, 'result', 'settings', 'thoughtLevel', 'current') !== protocol.requestedThought) {
          return fail(step, 'ZCode did not apply the selected thinking level');
        }
        break;
      case ID_SUBSCRIBE:
        // One prompt per turn: a repeated answer must not send it again.
        if (protocol.phase === 0) promptStep(protocol.prompt, step);
        break;
      default:
        // The prompt's own answer carries nothing.
    }
    return step;
  };

  Object.assign(protocol, {
    initial,
    receive: (frame) => {
      const step = read(frame);
      for (const request of step.write) protocol.sent.set(request.id, request);
      // A failed frame (`Result::Err`) carries nothing of its step.
      return nextSteeredTurn(step.failure === null ? step : { ...emptyStep(), failure: step.failure });
    },
    /** `Protocol::approve`: the answer to a request the host decided, or null when nothing waits for it any more. */
    approve(id, approved) {
      const request = protocol.pending.get(id);
      if (request === undefined) return null;
      protocol.pending.delete(id);
      return permissionDecision(request, approved);
    },
    /** `Protocol::cancel_requests`: what waits for the host is declined. */
    cancelRequests() {
      const step = emptyStep();
      for (const id of [...protocol.pending.keys()]) {
        const declined = protocol.approve(id, false);
        if (declined !== null) step.write.push(declined);
      }
      return step;
    },
    /** `Protocol::cancel` */
    cancel() {
      return zcodeStop(protocol.remoteId);
    },
    steer,
    steersEnded,
    /** The steers of this run still waiting (`steering.rs` `waiting`). */
    steerCount: () => steers.held.length,
  });
  return protocol;
}

/** `providers/diagnostics.rs::clean`: escape sequences and control characters dropped, credential-looking lines omitted. */
function cleanDiagnostic(value) {
  let out = '';
  let escape = false;
  for (const char of text(value)) {
    if (escape) {
      if (/[a-z]/i.test(char)) escape = false;
    } else if (char === '\u001b') {
      escape = true;
    } else if (!CONTROL.test(char) || char === '\n' || char === '\t') {
      out += char;
    }
  }
  const secrets = ['api_key', 'apikey', 'api-key', 'access_token', 'refresh_token', 'client_secret', 'password', 'authorization', 'auth_token'];
  return out.split('\n').map((line) => {
    const lower = line.toLowerCase();
    const named = secrets.some((name) => lower.includes(name) && (lower.includes('=') || lower.includes(':')));
    return lower.includes('bearer ') || named ? '[Credential detail omitted]' : line;
  }).join('\n');
}

/** `providers/diagnostics.rs::tail`: the end of a text, marked when it was cut. */
function tail(value, limit) {
  const chars = Array.from(value);
  return chars.length <= limit ? value : `…${chars.slice(chars.length - limit).join('')}`;
}

/**
 * `providers/diagnostics.rs::failure`: a run's error, then the last line of
 * stderr that names a cause, then the end of stderr, so noisy runtime
 * warnings never hide the final exception.
 */
function failureMessage(error, diagnostic) {
  const clean = cleanDiagnostic(diagnostic);
  const lines = clean.split('\n').map((line) => line.trim()).filter((line) => line !== '');
  const cause = lines.findLast((line) => {
    const lower = line.toLowerCase();
    return !lower.includes('warning') && !lower.startsWith('at ') && !lower.startsWith('file ')
      && ['error', 'exception', 'failed', 'fatal'].some((word) => lower.includes(word));
  });
  let result = Array.from(text(error).trim()).slice(0, 1200).join('');
  if (cause !== undefined && !result.includes(cause)) result += `\n${tail(cause, 800)}`;
  const details = tail(clean.trim(), 2400);
  if (details !== '' && details !== result && details !== cause) result += `\nDetails:\n${details}`;
  return result;
}

/** `providers.rs::startup_timeout_error` */
function startupTimeout(waitedMs, answered) {
  const state = answered ? 'the agent stopped answering while its session was opening' : 'the agent never answered after it was launched';
  return `Agent initialization timed out after ${Math.floor(waitedMs / 1000)} s: ${state}. `
    + 'A first run or a busy computer can be this slow, so send again. If it keeps happening, check the CLI\'s login and configuration in a terminal.';
}

function positive(value, fallback) {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * startZCodeTurn(options) -> { state, events, stdout, cancel }
 *
 * The driver shape of `engine-driver.js`. On top of it: `sandbox` (DSH's
 * mode, which becomes the session's), `approve({ toolName, reason })` for a
 * permission request (DSH's approval UI), `handleRequest(method, params,
 * protocol) -> result` for the server's other requests (a method it leaves
 * unanswered, or fails on, takes the driver's own answer), `launch` (the
 * command to run instead of the entry's, with `args` in place of
 * `configure`'s and `env` added to the environment), `env` / `envRemove`,
 * `extraArgs` (not passed on: the reference gives ZCode no hub tools), the
 * run loop's durations (`startupStepMs`, `startupLimitMs`, `stopGraceMs`,
 * `finishGraceMs`) and `spawnImpl` / `platform` for tests.
 */
export function startZCodeTurn(options = {}) {
  const id = typeof options.id === 'string' && options.id.length > 0 ? options.id : `zcode-${Date.now().toString(36)}`;
  const stream = createEventStream();
  const state = createTurnState();
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 0;
  const startupStepMs = positive(options.startupStepMs, STARTUP_STEP_MS);
  const startupLimitMs = positive(options.startupLimitMs, STARTUP_LIMIT_MS);
  const stopGraceMs = positive(options.stopGraceMs, STOP_GRACE_MS);
  const finishGraceMs = positive(options.finishGraceMs, FINISH_GRACE_MS);
  const notReadyRetryMs = positive(options.notReadyRetryMs, NOT_READY_RETRY_MS);
  const notReadyRetries = Number.isSafeInteger(options.notReadyRetries) && options.notReadyRetries >= 0 ? options.notReadyRetries : NOT_READY_RETRIES;
  const handleRequest = typeof options.handleRequest === 'function' ? options.handleRequest : null;
  const startedAt = Date.now();
  // The session's workspace is where the process runs when no folder is named.
  const cwd = typeof options.cwd === 'string' && options.cwd.length > 0 ? options.cwd : process.cwd();

  const protocol = createZCodeProtocol({
    mode: zcodeSessionMode(options.sandbox),
    model: options.model,
    effort: options.effort,
    resumeId: options.resumeSessionId,
    cwd,
    prompt: options.prompt ?? '',
    state,
  });

  // Whether any frame was read: a startup that stalls after one says so.
  let answered = false;
  let cancelling = false;
  // How a stopped run is reported: the user cancelled it, or its time ran out.
  let stopKind = 'cancelled';
  let finished = false;
  let program = null;
  let child = null;
  let deadline = null;
  let startup = null;
  let grace = null;
  let finishTimer = null;
  let readyTimer = null;
  let readyAsks = 0;

  const emit = (event) => {
    state.decoded += 1;
    if (event.type === 'text') state.textEvents += 1;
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

  /** `finish_child`: stdin is closed first and ZCode has its grace to exit on EOF; its tree is ended after that. */
  const endProcess = () => {
    if (program === null) return;
    try {
      child?.stdin?.end?.();
    } catch {
      // ZCode may already be gone.
    }
    finishTimer = setTimeout(() => program.close(), finishGraceMs);
    finishTimer.unref?.();
  };

  /** End the turn once: close the event stream with its result and end the process. */
  const finish = (value) => {
    if (finished) return;
    finished = true;
    clearTimeout(deadline);
    clearTimeout(startup);
    clearTimeout(grace);
    clearTimeout(readyTimer);
    if (state.error === null && value?.error && !value.cancelled) state.error = text(value.error);
    // `steers_ended`: what the run did not send is reported, so the caller keeps it queued.
    for (const event of protocol.steersEnded().events) emit(event);
    stream.close({ result: value });
    endProcess();
  };

  const fail = (error) => finish(result({ error: short(error) || 'ZCode could not finish the response' }));

  /**
   * `steering.rs` `steer` for zcode: a message for the running agent (the module
   * comment). It answers `{ ok: true, mode: 'next-turn' }`, or `{ ok: false, error }`
   * and takes nothing when the run is over, the text is empty or oversized, or
   * too many steers are waiting.
   */
  function steerInput(input = {}) {
    const id = typeof input?.id === 'string' ? input.id : '';
    const body = typeof input?.text === 'string' ? input.text.trim() : '';
    if (finished || cancelling || program === null) return { ok: false, error: 'The turn is over; the message stays queued.' };
    if (body === '' || Buffer.byteLength(body, 'utf8') > STEER_LIMIT) return { ok: false, error: 'Write a steering message under 16 MiB.' };
    if (protocol.steerCount() >= MAX_STEERS) return { ok: false, error: 'Too many steering messages are waiting; the message stays queued.' };
    apply(protocol.steer(id, body));
    return { ok: true, mode: 'next-turn' };
  }

  /** A stopped run ends whichever way it settled: through `turn.completed`, by EOF, or when its grace ran out. */
  const settleStopped = () => finish(stopKind === 'timeout'
    ? result({ error: `timed out after ${timeoutMs}ms`, timedOut: true })
    : result({ error: STOPPED, cancelled: true }));

  /** `apply_step`: a failed frame carries nothing else; otherwise its events go out, then its writes, and `done` ends the turn. */
  const apply = (step) => {
    if (step.failure !== null) {
      fail(step.failure);
      return;
    }
    for (const line of step.status) state.status.push(line);
    if (step.usage !== null) state.contextUsage = step.usage;
    for (const event of step.events) emit(event);
    if (step.approval !== null) askApproval(step.approval);
    for (const frame of step.write) program.send(frame);
    if (step.notReady) askWhenReady();
    // The prompt is out: the startup watchdog is off.
    if (protocol.phase !== 0) clearTimeout(startup);
    if (step.done) finish(result({ ok: true }));
  };

  /** A request the session could not take yet is asked again after a moment (or at once, when it reports ready), within a bound. */
  const askWhenReady = () => {
    if (readyTimer !== null || finished) return;
    readyTimer = setTimeout(() => {
      readyTimer = null;
      const held = protocol.held;
      if (held === null || finished || cancelling || program === null) return;
      readyAsks += 1;
      if (readyAsks > notReadyRetries) {
        fail(`${NOT_READY}: the session did not become ready again`);
        return;
      }
      program.send(held);
      askWhenReady();
    }, notReadyRetryMs);
    readyTimer.unref?.();
  };

  /** `Protocol::approval`: the host decides. Without a host the request is declined. */
  const askApproval = ({ id: requestId, toolName, reason }) => {
    const ask = options.approve;
    const answer = typeof ask === 'function'
      ? Promise.resolve().then(() => ask({ toolName, reason })).then((allowed) => allowed === true, () => false)
      : Promise.resolve(false);
    // A decision that comes after the run stopped finds nothing to answer.
    void answer.then((allowed) => {
      const frame = protocol.approve(requestId, allowed);
      if (frame !== null) program.send(frame);
    });
  };

  /** One frame through the protocol, its step applied. */
  const dispatch = (value) => {
    try {
      apply(protocol.receive(value));
    } catch {
      state.readerErrors += 1;
    }
  };

  /** `handleRequest` answers the server's request first; a method it leaves, or fails on, takes the driver's own answer. */
  const viaHost = async (value) => {
    let answer = null;
    try {
      const outcome = await handleRequest(text(value.method), value.params, protocol);
      if (outcome !== undefined) answer = { id: value.id, result: outcome };
    } catch {
      state.handlerErrors += 1;
    }
    if (finished || cancelling) return;
    if (answer !== null) {
      program.send(answer);
      return;
    }
    dispatch(value);
  };

  /** `startup_deadline`: while the session opens, every frame gives ZCode another step, within a ceiling on the whole startup. */
  const touchStartup = () => {
    clearTimeout(startup);
    if (finished || cancelling || protocol.phase !== 0) return;
    const now = Date.now();
    const until = Math.min(now + startupStepMs, startedAt + startupLimitMs);
    startup = setTimeout(() => fail(startupTimeout(until - startedAt, answered)), Math.max(0, until - now));
    startup.unref?.();
  };

  const onFrame = (value) => {
    if (finished) return;
    // A stopped run only waits for its `turn.completed`; every other frame is dropped on the way.
    if (cancelling) {
      if (stopSettled(value)) settleStopped();
      return;
    }
    answered = true;
    touchStartup();
    if (handleRequest !== null && value.method !== undefined && value.id !== undefined) {
      void viaHost(value);
      return;
    }
    dispatch(value);
  };

  /** The run loop's Stop input: what waits for the host is declined, then `session/stop` goes out and the run waits to settle. */
  const stop = (kind) => {
    if (finished || cancelling || program === null) return false;
    cancelling = true;
    stopKind = kind;
    clearTimeout(startup);
    state.status.push('Stopping agent');
    for (const frame of protocol.cancelRequests().write) program.send(frame);
    program.send(protocol.cancel());
    grace = setTimeout(settleStopped, stopGraceMs);
    grace.unref?.();
    return true;
  };

  /** The process went away on its own (or failed to start). */
  const onClosed = ({ code, error }) => {
    if (finished) return;
    // A stopped run ends here too.
    if (cancelling) {
      settleStopped();
      return;
    }
    if (error) {
      fail(`Could not start ZCode: ${error.message}`);
      return;
    }
    const exit = code === null || code === undefined ? '' : ` (exit code ${code})`;
    fail(failureMessage(`Agent exited before completing its response${exit}`, program.stderrText()));
  };

  if (protocol.effort !== null && !validEffort(protocol.effort)) {
    // `providers.rs` refuses an effort the provider cannot take before anything starts.
    finish(result({ error: 'Unsupported reasoning effort for this provider' }));
  } else {
    const launch = isRecord(options.launch) ? options.launch : {};
    const spawn = typeof options.spawnImpl === 'function' ? options.spawnImpl : nodeSpawn;
    program = openLineProcess({
      command: text(launch.command) || text(options.entry?.command) || 'zcode',
      args: [
        ...(Array.isArray(launch.args) ? launch.args.map((arg) => String(arg)) : zcodeLaunchArgs()),
        ...(options.connection?.args ?? []),
      ],
      cwd,
      // The caller's variables are added to the inherited environment, not put in place of it.
      env: mergeChildEnv(options.platform ?? process.platform, launch.env, options.env),
      envRemove: options.envRemove,
      // The handle is kept for `endProcess`: `openLineProcess` ends stdin and the tree at once.
      spawnImpl: (command, args, spawnOptions) => {
        const spawned = spawn(command, args, spawnOptions);
        // The server itself, not the killer a Windows tree ending starts through here.
        if (child === null) child = spawned;
        return spawned;
      },
      platform: options.platform,
      onFrame,
    });
    program.closed.then(onClosed);
    // The session chain starts at once; the prompt waits for `session/subscribe`.
    program.send(protocol.initial());
    touchStartup();

    if (options.signal?.aborted) stop('cancelled');
    else options.signal?.addEventListener?.('abort', () => stop('cancelled'), { once: true });

    if (timeoutMs > 0) {
      deadline = setTimeout(() => stop('timeout'), timeoutMs);
      deadline.unref?.();
    }
  }

  return {
    state,
    events: stream.events,
    // No raw text to fall back on: a turn that printed nothing is reported, not guessed.
    stdout: () => '',
    cancel: () => stop('cancelled'),
    steer: steerInput,
  };
}

export default startZCodeTurn;
