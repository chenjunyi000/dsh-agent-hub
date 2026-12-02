/**
 * Muse Code through MSP, the JSON-RPC session protocol of `muse serve`.
 *
 * Muse has no ACP mode: the reference starts `muse serve`, talks to it over
 * stdio (one JSON object per line) and selects the approval mode on the wire
 * while process flags fix the sandbox. This driver runs one prompt turn of it
 * and reports it as engine events. Ported from the reference `providers/muse.rs`
 * (`configure`, `sandbox_args`, `approval_mode`, `State`, `Protocol::muse` and
 * its helpers) and the parts of `providers.rs` the Muse run shares with the
 * other harnesses (`tool_update`, `tool_paths`, `prompt_content`, the run loop's
 * startup limit and stop path, `diagnostics::failure`), plus `text_stream.rs`,
 * `host_tools.rs` (the question form) and `host_inputs.rs`:
 *
 *  - the launch: `serve`, the telemetry opt-out, the sandbox flags of the mode
 *    (`--disable-write --disable-shell` for plan, `--disable-sandbox` for full)
 *    and `MUSE_LOGIN=0`, so the launcher never waits for a login on the pipes;
 *  - the handshake: `initialize` (asking for `sessionMcp`), then
 *    `session/start` with the workspace root, the approval mode and the model,
 *    or `session/resume` followed by `session/setApprovalMode` and
 *    `session/setModel`, since a resumed session keeps its last mode;
 *  - the turn: `turn/start` with the stored images of the prompt (`images.js`:
 *    `{ type: 'image', mediaType, base64Data }`), the text and the reasoning
 *    effort (a leading `/name` that is a listed skill travels as a skill part), then the item
 *    notifications: text deltas and snapshots that never repeat each other,
 *    completed reasoning, tool calls with their output, context usage;
 *    `turn/completed` ends the turn in its terminal state;
 *  - what Muse asks of the client: an `approval/request` is acknowledged at
 *    once and decided later with a choice Muse offered (`approval/decide`),
 *    through `options.approve` when the host has one and declined otherwise,
 *    as the reference's own Stop declines it; a `userInput/request` becomes the
 *    shared question form, answered by `options.handleRequest` or cancelled,
 *    so the turn never waits for a form nobody can show; anything else is
 *    refused, as the reference refuses it;
 *  - steering (`steer({ id, text })`, `muse.rs::muse_steer`): a message for the
 *    running turn goes as `turn/steer`; one Muse refuses, or that arrives with
 *    no turn to take it, waits in the driver and goes out as the next
 *    `turn/start` of the session. Each is reported `{ type: 'steer', id, text,
 *    status, mode }`: `pending`, then `delivered` or `failed`. A leading
 *    `/name` is refused: `turn/steer` carries text only, so it would lose the
 *    skill part `turn/start` builds; it waits for its own turn instead.
 *
 * The process is `line-process.js`, not `jsonrpc-stdio.js`: MSP frames carry
 * ids of the driver's own choosing (the lifecycle ids 1-6, `turn/interrupt` as
 * id 900), and every reply is routed by the protocol here.
 *
 * The model catalog is not ported: `model-discovery.js` already has it.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn as nodeSpawn } from 'node:child_process';
import { Buffer } from 'node:buffer';
import { createEventStream } from './engine-driver.js';
import { openLineProcess } from './line-process.js';
import { telemetryArguments } from './harness-privacy.js';
import { mergeChildEnv } from './child-env.js';
import { VERSION } from './version.js';

/** Shown when Muse reports `authRequired` (`muse.rs::SIGN_IN`). */
export const SIGN_IN = 'Muse Code is not signed in. Run `muse login` in a terminal, then send again.';
/** `acp.rs::READ_ONLY_PLAN_PREFIX`: a plan task's prompt starts with it (`prompt_content`). */
export const READ_ONLY_PLAN_PREFIX = 'Plan mode is on for this session: work read-only. Investigate with read-only tools, then reply with a concrete, step-by-step plan. Do not edit files or run commands that change state; requests to do so will be declined.';
/** MSP validates the machine identifier against ^[a-z0-9_]+$ (SS1.4.1). */
export const MUSE_CLIENT_INFO = Object.freeze({ name: 'dsh_agent_deck', title: 'DSH Agent Deck', version: VERSION });

// Lifecycle request ids (`muse.rs`); commands take ids from FIRST_COMMAND.
const INITIALIZE = 1;
const SESSION = 2;
const APPROVAL_MODE = 3;
const MODEL = 4;
const SKILLS = 5;
const TURN = 6;
const FIRST_COMMAND = 100;
/** `steering.rs` `MAX_STEERS`: the steers one run may have waiting. */
const MAX_STEERS = 16;
/** `crate::MESSAGE_LIMIT`: the bytes one steering message may take. */
const STEER_LIMIT = 16 * 1024 * 1024;
/**
 * A native command is not steered: `turn/steer` carries text only, so a
 * leading `/name` would reach Muse as ordinary text instead of the skill part
 * `museTurn` builds for `turn/start`. Refused, it stays queued and the engine
 * sends it as its own turn, where the catalog is checked and the skill part is
 * used.
 */
const COMMAND_STEER_ERROR = 'Native commands run as their own turn; the message stays queued.';
/** The id of `turn/interrupt` (`muse.rs::Protocol::muse_cancel`). */
const INTERRUPT_ID = 900;
/** `muse.rs::EFFORTS`: the reasoning efforts Muse takes. */
const EFFORTS = Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

/** `providers.rs`: errors are cut here, and so is a tool's error preview. */
const SHORT_CHARS = 4000;
const TOOL_INPUT_LIMIT = 4096;
const TOOL_OUTPUT_LIMIT = 8192;
const TOOL_CACHE_LIMIT = 64;
const PREVIEW_TRUNCATED = '\n[Preview truncated]';
/** `text_stream.rs`: messages whose streamed text is still compared with a snapshot. */
const TEXT_CACHE_LIMIT = 128;
/** Time the session has to answer each startup step; any frame renews it (`providers.rs` STARTUP_STEP, STARTUP_LIMIT). */
const STARTUP_STEP_MS = 120 * 1000;
const STARTUP_LIMIT_MS = 300 * 1000;
/** After a finished turn closes stdin, Muse has this long to exit on its own (FINISH_GRACE). */
const FINISH_GRACE_MS = 1000;
/** After `turn/interrupt`, Muse has this long to report `turn/completed` (run loop: `deadline = now + 3s`). */
const ABORT_GRACE_MS = 3000;
/** `host_inputs.rs`: the bounds of the shared question form. */
const FORM_PAYLOAD_LIMIT = 32 * 1024;
const FORM_FIELD_LIMIT = 20;
/** Rust's `char::is_control`: the Cc category. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const UNSAFE_KEYS = Object.freeze(['__proto__', 'prototype', 'constructor']);
const CREDENTIAL_NAMES = Object.freeze(['api_key', 'apikey', 'api-key', 'access_token', 'refresh_token', 'client_secret', 'password', 'authorization', 'auth_token']);

/**
 * Rust's whitespace (`char::is_whitespace`): the Unicode White_Space property.
 * JS's `\s` differs at U+0085 (Rust's, not JS's) and U+FEFF (JS's, not Rust's).
 */
const RUST_SPACE = '[\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]';
const SPACE_LEAD = new RegExp(`^${RUST_SPACE}+`);
const SPACE_TAIL = new RegExp(`${RUST_SPACE}+$`);
const SPACE_ONE = new RegExp(RUST_SPACE);
const trimStart = (value) => value.replace(SPACE_LEAD, '');
const trimEnd = (value) => value.replace(SPACE_TAIL, '');
const trim = (value) => trimEnd(trimStart(value));

/** A failure of the reference's `Protocol` (the `Err` of its `Result<_, String>`), as a message. */
class MuseFailure extends Error {
  constructor(message) {
    super(message);
    this.name = 'MuseFailure';
  }
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function text(value) {
  return typeof value === 'string' ? value : '';
}

/** `providers.rs::field` and `string`: a string field, or empty. */
function field(value, key) {
  return text(isRecord(value) ? value[key] : undefined);
}

/** A field as the reference's `value["key"]` embeds it in a frame: missing is null, never dropped. */
function at(value, key) {
  return isRecord(value) && key in value ? value[key] : null;
}

/** `Value::get(..).is_some()`: present, even as null. */
const has = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

/** `Value::as_u64` and `as_i64`: an integer, or null. */
function asU64(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

const asI64 = (value) => (Number.isInteger(value) ? value : null);

/** `providers.rs::short`. */
function short(value) {
  return Array.from(text(value)).slice(0, SHORT_CHARS).join('');
}

/** Rust's `str::lines`. */
function lines(value) {
  const out = value.split('\n');
  if (out.length > 1 && out.at(-1) === '') out.pop();
  return out.map((line) => line.replace(/\r$/, ''));
}

function parseJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/** Whether two JSON values are equal, as `Value`'s `==` compares them. */
function sameJson(left, right) {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((item, index) => sameJson(item, right[index]));
  }
  if (isRecord(left) && isRecord(right)) {
    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length && keys.every((key) => has(right, key) && sameJson(left[key], right[key]));
  }
  return false;
}

/**
 * `providers.rs::limited` (`Preview`): a text within a number of bytes. A cut
 * one ends with the marker and backs up to a character boundary.
 */
function limited(value, limit) {
  const source = text(value);
  if (Buffer.byteLength(source, 'utf8') <= limit) return source;
  const bytes = Buffer.from(source, 'utf8');
  let cut = Math.min(Math.max(0, limit - Buffer.byteLength(PREVIEW_TRUNCATED, 'utf8')), bytes.length);
  // A cut that lands on a continuation byte stops inside a character.
  if (cut < bytes.length && (bytes[cut] & 0xC0) === 0x80) {
    do cut -= 1; while (cut > 0 && (bytes[cut] & 0xC0) === 0x80);
    cut -= 1;
  }
  return `${bytes.subarray(0, Math.max(0, cut)).toString('utf8')}${PREVIEW_TRUNCATED}`;
}

/** `providers.rs::append_preview`. */
function appendPreview(target, fragment, limit) {
  return target.endsWith(PREVIEW_TRUNCATED) ? target : limited(target + fragment, limit);
}

/** `muse.rs::command_id`: MSP commands carry a client-minted UUIDv7; Muse refuses any other version. */
export function museCommandId() {
  const value = randomBytes(16);
  // The millisecond timestamp fills the first six bytes; the clock stays under 48 bits until year 8921.
  value.writeUIntBE(Date.now(), 0, 6);
  value[6] = (value[6] & 0x0f) | 0x70;
  value[8] = (value[8] & 0x3f) | 0x80;
  const hex = value.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** `muse.rs::valid_effort`, as `providers.rs::validate_reasoning_effort` asks it for Muse. */
export function validEffort(effort) {
  return EFFORTS.includes(effort);
}

/**
 * `muse.rs::configure`: the argv of one Muse turn. `mode` is the reference's
 * permission mode; `telemetryOff` is the reference's "Turn off agent telemetry"
 * switch (`privacy::muse_arguments`).
 */
export function museArgs({ mode = 'ask', telemetryOff = false } = {}) {
  return telemetryArguments('muse', ['serve', ...sandboxArgs(mode)], telemetryOff);
}

/** `muse.rs::configure`: the launcher may start a device login when its update check is denied; it must never wait for one. */
export const MUSE_ENV = Object.freeze({ MUSE_LOGIN: '0' });

/** `muse.rs::sandbox_args`: process flags for each mode. Plan is read-only: no file writes and no shell. */
export function sandboxArgs(mode) {
  if (mode === 'plan') return ['--disable-write', '--disable-shell'];
  if (mode === 'full') return ['--disable-sandbox'];
  return [];
}

/**
 * `muse.rs::approval_mode`: MSP approval modes. Standard prompts for anything
 * Muse's rules do not match; Accept edits runs sandboxed work and prompts only
 * to leave the sandbox.
 */
export function approvalMode(mode) {
  if (mode === 'auto') return 'onRequest';
  if (mode === 'plan') return 'denyUnmatched';
  if (mode === 'full') return 'allowAll';
  return 'promptUnmatched';
}

/**
 * The reference's permission mode for a DSH sandbox mode, read the way
 * `engine.js` `turnPermissions` reads it: `read-only` is `plan`,
 * `workspace-write` is `auto`, `danger-full-access` is `full`; an unreadable
 * mode is `plan`, the safe side.
 */
export function museMode(sandbox) {
  if (sandbox === 'danger-full-access') return 'full';
  if (sandbox === 'workspace-write') return 'auto';
  return 'plan';
}

/** `muse.rs::tool_status`. */
export function toolStatus(status) {
  if (status === 'inProgress') return 'running';
  if (status === 'completed') return 'completed';
  return 'failed';
}

/** The first of the fields that is a string, as `as_str().or(..).or(..)` picks it. */
function pickString(value, keys) {
  for (const key of keys) {
    if (typeof value?.[key] === 'string') return value[key];
  }
  return null;
}

/**
 * `muse.rs::write_paths`: the paths a Muse file tool writes, from its parsed
 * JSON arguments. An empty list is a command whose write targets are not
 * reported; null says the tool writes nothing.
 */
export function writePaths(tool, args) {
  if (tool === 'bash' || tool === 'shell') return [];
  if (tool === 'apply_patch') {
    const prefixes = ['*** Add File: ', '*** Update File: ', '*** Delete File: ', '*** Move to: '];
    const paths = [];
    for (const line of [...lines(field(args, 'input')), ...lines(field(args, 'patch'))]) {
      const prefix = prefixes.find((candidate) => line.startsWith(candidate));
      if (prefix !== undefined) paths.push(trim(line.slice(prefix.length)));
    }
    return paths;
  }
  if (tool.includes('write') || tool.includes('edit')) {
    return ['path', 'file_path']
      .filter((key) => typeof args?.[key] === 'string')
      .map((key) => args[key])
      .filter((path) => Buffer.byteLength(path, 'utf8') <= 4096);
  }
  return null;
}

/** `providers.rs::tool_write_paths`: what a tool's name says it writes (the Claude names). */
function toolWritePaths(name, input) {
  if (name === 'Bash' || name === 'Command') return [];
  if (!['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(name)) return null;
  const parsed = parseJson(input);
  const path = (key) => (typeof parsed?.[key] === 'string' && Buffer.byteLength(parsed[key], 'utf8') <= 4096 ? [parsed[key]] : []);
  return name === 'NotebookEdit' ? path('notebook_path') : path('file_path');
}

/** `providers.rs::event_metadata`: the small scalar metadata of a request that may cross to the UI. */
function eventMetadata(value) {
  const metadata = {};
  for (const key of ['type', 'id', 'status', 'name', 'toolCallId', 'tool_use_id', 'sessionUpdate', 'method']) {
    const item = at(value, key);
    if (typeof item === 'string') metadata[key] = Array.from(item).slice(0, 128).join('');
    else if (typeof item === 'boolean' || (typeof item === 'number' && Number.isFinite(item))) metadata[key] = item;
  }
  return Object.keys(metadata).length === 0 ? null : metadata;
}

const TEXT_KINDS = new Set(['text', 'thinking', 'session', 'note']);

/** `muse.rs::mcp_servers`: the per-run tool server as an MSP `mcpServers` entry. */
export function mcpServers(server) {
  const headers = Object.fromEntries((Array.isArray(server?.headers) ? server.headers : [])
    .filter((header) => typeof header?.name === 'string')
    .map((header) => [header.name, header.value]));
  return { [field(server, 'name')]: { transport: 'streamableHttp', url: at(server, 'url'), headers } };
}

// Muse 1.4.25 withholds session MCP servers unless the client explicitly admits them.
function requiresSessionMcpAdmission(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:$|[-+])/.exec(version);
  if (!match) return false;
  const [, major, minor, patch] = match.map(Number);
  return major > 1 || (major === 1 && (minor > 4 || (minor === 4 && patch >= 25)));
}

const newStep = () => ({ events: [], write: [], done: false, failure: null });
const cancelledEvent = (kind, requestId) => ({ kind, text: '', requestId, data: null, tool: null });

/**
 * `text_stream.rs::TextStreams`: streamed text reconciled with the completed
 * snapshots by message id. The streamed text stands in for the reference's
 * digest of it, and is bounded by the same cache.
 */
function createTextStreams() {
  const messages = new Map();
  const order = [];
  let activeId = null;
  const message = (id, phase) => {
    const key = limited(id.length === 0 ? 'anonymous' : id, 256);
    if (!messages.has(key)) {
      if (messages.size >= TEXT_CACHE_LIMIT) messages.delete(order.shift());
      order.push(key);
    }
    const entry = messages.get(key) ?? { bytes: 0, text: '', phase: null };
    if (phase !== null && phase.length > 0) entry.phase = limited(phase, 64);
    messages.set(key, entry);
    return { key, entry };
  };
  return {
    /** `remember_phase`: the phase a message's segments open with. */
    remember(id, phase) {
      message(id, phase);
    },
    delta(id, phase, value) {
      if (value.length === 0) return null;
      const { key, entry } = message(id, phase);
      const newSegment = activeId !== key;
      const boundary = entry.bytes === 0 || newSegment ? { id: key, phase: entry.phase } : null;
      entry.text += value;
      entry.bytes += Buffer.byteLength(value, 'utf8');
      activeId = key;
      return { boundary, text: value };
    },
    snapshot(id, phase, value) {
      if (value.length === 0) return null;
      const { entry } = message(id, phase);
      const consumed = entry.bytes;
      const whole = Buffer.from(value, 'utf8');
      if (whole.length < consumed) return null;
      // A changed snapshot is not an append operation. Preserve the emitted
      // stream rather than duplicate or splice unrelated replacement text.
      if (consumed > 0 && !whole.subarray(0, consumed).equals(Buffer.from(entry.text, 'utf8'))) return null;
      return this.delta(id, phase, whole.subarray(consumed).toString('utf8'));
    },
  };
}

/** `host_inputs.rs::text`: a bounded text field, non-empty when the form needs it to be. */
function formText(value, limit, nonempty) {
  if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > limit || (nonempty && value.length === 0)) {
    throw new MuseFailure('Structured input contains an invalid or oversized text field');
  }
  return value;
}

/** `host_inputs.rs::questions`, then its `budget`: the shared form of one to three questions. */
function formQuestions(params) {
  const list = Array.isArray(params?.questions) ? params.questions : null;
  if (!list || list.length === 0 || list.length > 3) throw new MuseFailure('Structured input supports one to three questions');
  const ids = new Set();
  const normalized = [];
  for (const question of list) {
    const item = isRecord(question) ? question : {};
    const id = formText(at(item, 'id'), 128, true);
    // `host_inputs.rs::key`.
    if (Buffer.byteLength(id, 'utf8') > 128 || CONTROL.test(id) || UNSAFE_KEYS.includes(id)) {
      throw new MuseFailure('Structured input contains an unsupported field ID');
    }
    if (ids.has(id)) throw new MuseFailure('Structured input contains duplicate question IDs');
    ids.add(id);
    const raw = at(item, 'options');
    let options = null;
    if (raw !== null) {
      if (!Array.isArray(raw) || raw.length > FORM_FIELD_LIMIT) throw new MuseFailure('Structured input has too many or invalid options');
      const labels = new Set();
      options = [];
      for (const option of raw) {
        const entry = isRecord(option) ? option : {};
        const label = formText(at(entry, 'label'), 256, true);
        if (labels.has(label)) throw new MuseFailure('Structured input contains duplicate option labels');
        labels.add(label);
        options.push({ label, description: formText(at(entry, 'description'), 1024, false) });
      }
    }
    // `host_inputs.rs::flag`.
    const flag = (value) => {
      if (value === null) return false;
      if (typeof value !== 'boolean') throw new MuseFailure('Structured input contains an invalid boolean flag');
      return value;
    };
    normalized.push({
      id,
      header: formText(at(item, 'header'), 128, false),
      question: formText(at(item, 'question'), 4096, true),
      isOther: flag(at(item, 'isOther')),
      isSecret: flag(at(item, 'isSecret')),
      options,
    });
  }
  const data = { kind: 'questions', questions: normalized };
  if (Buffer.byteLength(JSON.stringify(data), 'utf8') > FORM_PAYLOAD_LIMIT) throw new MuseFailure('Structured input exceeds the size limit');
  return data;
}

/**
 * The same form for a caller that wants the refusal itself: `{ data }` when
 * the questions fit it, `{ error }` with its message when they do not.
 */
export function questionForm(params) {
  try {
    return { data: formQuestions(params), error: null };
  } catch (error) {
    return { data: null, error: error.message };
  }
}

/** `host_tools.rs::rpc_key`: the id of a request the form may store: a short string or an integer. */
function rpcKey(id) {
  if (typeof id === 'string' && id.length > 0 && Buffer.byteLength(id, 'utf8') <= 256) return `s:${id}`;
  if (Number.isInteger(id)) return `n:${id}`;
  return null;
}

/** The key order of a `serde_json` map (a `BTreeMap` here): by the keys' bytes. */
function sortedKeys(object) {
  return Object.keys(object).sort((left, right) => Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8')));
}

/** `diagnostics.rs::tail`: the last `limit` characters, marked when cut. */
function tail(value, limit) {
  const chars = Array.from(value);
  const start = Math.max(0, chars.length - limit);
  return start === 0 ? value : `…${chars.slice(start).join('')}`;
}

const asciiLower = (value) => value.replace(/[A-Z]/g, (char) => String.fromCharCode(char.charCodeAt(0) + 32));

/** `diagnostics.rs::clean`: escape sequences and control characters out, credential lines omitted. */
function clean(value) {
  let out = '';
  let escape = false;
  for (const char of text(value)) {
    if (escape) {
      if (/[a-zA-Z]/.test(char)) escape = false;
    } else if (char === '\u001b') {
      escape = true;
    } else if (!CONTROL.test(char) || char === '\n' || char === '\t') {
      out += char;
    }
  }
  return lines(out).map((line) => {
    const lower = asciiLower(line);
    if (lower.includes('bearer ') || CREDENTIAL_NAMES.some((name) => lower.includes(name) && (lower.includes('=') || lower.includes(':')))) {
      return '[Credential detail omitted]';
    }
    return line;
  }).join('\n');
}

/**
 * `diagnostics.rs::failure`: a failed run's error, with the cause its stderr
 * names and the end of that stderr as details.
 */
export function failureDetail(error, diagnostic) {
  const failure = clean(error);
  const cleaned = clean(diagnostic);
  const listed = lines(cleaned).map((line) => trim(line)).filter((line) => line.length > 0);
  const cause = [...listed].reverse().find((line) => {
    const lower = asciiLower(line);
    return !lower.includes('warning')
      && !lower.startsWith('at ')
      && !lower.startsWith('file ')
      && (lower.includes('error') || lower.includes('exception') || lower.includes('failed') || lower.includes('fatal'));
  });
  const result = [Array.from(trim(failure)).slice(0, 1200).join('')];
  if (cause !== undefined && !failure.includes(cause)) result.push(tail(cause, 800));
  const details = tail(trim(cleaned), 2400);
  if (details.length > 0 && details !== result.join('\n') && details !== cause) result.push('Details:', details);
  return result.join('\n');
}

/** `providers.rs::startup_timeout_error`; `waitedMs` is how long the run had been going. */
export function startupTimeoutError(waitedMs, answered) {
  const state = answered
    ? 'the agent stopped answering while its session was opening'
    : 'the agent never answered after it was launched';
  return `Agent initialization timed out after ${Math.floor(waitedMs / 1000)} s: ${state}. A first run or a busy computer can be this slow, so send again. If it keeps happening, check the CLI's login and configuration in a terminal.`;
}

/** `providers.rs` lets its tests shorten the startup step (`TEST_STARTUP_STEP`); so does this module. */
let startupStepMs = STARTUP_STEP_MS;
export function useStartupStep(ms) {
  startupStepMs = Number.isFinite(ms) && ms > 0 ? ms : STARTUP_STEP_MS;
}

/**
 * createMuseProtocol(config) -> the Muse side of the reference's `Protocol`
 *
 * Pure: no process. `receive(frame)` is `Protocol::receive` for one MSP frame
 * and returns the reference's `Step`: `events` (its `AgentEvent`s, without the
 * session id), `write` (the frames to send), `done` (the run is over) and
 * `failure` (the error it ends with, after its events). What the reference
 * returns as `Err` is thrown as a `MuseFailure`, and that step is dropped, as
 * its run loop drops it. `approvalStep`, `userInput`, `cancelRequests` and
 * `cancel` are the client's own moves and return a `Step` or a frame.
 *
 * config: { mode, model, reasoningEffort, prompt, cwd, resumeId, mcpServer,
 *           clientInfo, commandId, requestId }
 * `mcpServer` is `{ name, url, headers: [{ name, value }], required? }`, the
 * reference's per-run tool server; `commandId` and `requestId` mint ids.
 */
export function createMuseProtocol(config = {}) {
  const mode = field(config, 'mode');
  const model = field(config, 'model');
  const resumeId = text(config.resumeId).length > 0 ? text(config.resumeId) : null;
  const clientInfo = isRecord(config.clientInfo) ? config.clientInfo : MUSE_CLIENT_INFO;
  const mint = typeof config.commandId === 'function' ? config.commandId : museCommandId;
  const newRequestId = typeof config.requestId === 'function' ? config.requestId : randomUUID;
  const mcpServer = isRecord(config.mcpServer) ? config.mcpServer : null;
  const mcpUnavailable = "This Muse Code version cannot attach PandaCode's agent tools. Update Muse Code and retry.";
  let explicitMcpAdmission = false;

  /** `Protocol::new`: the resume id stands for the remote one until the session answers. */
  let remoteId = resumeId ?? '';
  let turnId = '';
  let phase = 0;
  let prompt = text(config.prompt);
  let requestedSkill = isRecord(config.museSkill) ? config.museSkill : null;
  const images = Array.isArray(config.images) ? config.images.filter(isRecord) : [];
  let skills = null;
  let nextId = 0;
  const handled = new Set();
  /**
   * Whether the `turn/start` in flight still waits for its answer. A steered
   * turn reuses that request id (`muse.rs` `TURN`), so its answer is told apart
   * by this and not by the id; a repeated one only sets the turn id again there.
   */
  let turnAnswerPending = false;
  const pending = new Map(); // request id -> the `approval/request` frame
  const inputs = new Map(); // request id -> { id, method, params }
  const tools = new Map();
  const toolOrder = [];
  const streams = createTextStreams();
  /** `muse.rs` `Muse::steers`: the `turn/steer` requests Muse has not answered, by request id, with the command id each was given. */
  const steerRequests = new Map();
  /** Accepted live steers Muse has not taken yet, by command id. */
  const liveSteers = new Map();
  /** The commands Muse echoed or started before it acknowledged their request. */
  const consumedSteers = new Set();
  /**
   * `steering.rs` `Steers`: `held` waits for the next turn of this run;
   * `turnFinished` is set when the run's turn completed with a steer still
   * unresolved (`muse.rs` `Muse::turn_finished`).
   */
  const steers = { held: [], turnFinished: false };

  /** `steering.rs` `steer_event`. */
  const steerEvent = (id, body, status, mode, boundary = false) => ({
    ...event('steer', body), data: { id, status, mode, ...(boundary ? { boundary: true } : {}) },
  });
  /** `steering.rs` `accept`: the steer is reported and kept until Muse takes it. */
  const acceptSteer = (id, body, mode, step) => {
    step.events.push(steerEvent(id, body, 'pending', mode));
    if (mode !== 'live') steers.held.push({ id, text: body });
  };
  /** `steering.rs` `steer_delivered`. */
  const steerDelivered = (taken, step) => {
    step.events.push(steerEvent(taken.id, taken.text, 'delivered', 'live', true));
  };
  /**
   * `muse.rs::muse_steer_seen`: marks a steer as taken (echoed or started as
   * its own turn), in either order relative to its acknowledgement. Returns
   * whether `command` was a steer.
   */
  const museSteerSeen = (command, step) => {
    const taken = liveSteers.get(command);
    if (taken !== undefined) {
      liveSteers.delete(command);
      steerDelivered(taken, step);
      return true;
    }
    if ([...steerRequests.values()].some((request) => request.command === command)) {
      consumedSteers.add(command);
      return true;
    }
    return false;
  };
  /**
   * `steering.rs::next_steered_turn` for Muse: held steers become the next
   * `turn/start` of this session, or the run is done.
   */
  const nextSteeredTurn = (step) => {
    if (steers.held.length === 0) {
      step.done = true;
      return;
    }
    const held = steers.held.splice(0);
    prompt = held.map((entry) => entry.text).join('\n\n');
    museTurn(step, false);
    for (const entry of held) step.events.push(steerEvent(entry.id, entry.text, 'delivered', 'next-turn', true));
  };
  /**
   * `muse.rs::muse_turn_over`: the run's turn completed. An unanswered steer
   * decides what follows; an accepted one Muse has not taken runs as its own
   * turn next; held steers become the next turn; otherwise the run is done.
   */
  const museTurnOver = (step) => {
    if (steerRequests.size > 0 || liveSteers.size > 0) return;
    steers.turnFinished = false;
    nextSteeredTurn(step);
  };
  /**
   * `muse.rs::muse_steer`: `turn/steer` into the running turn; with no turn
   * to take it (startup or between turns), the steer is held for the next
   * turn of this session. Returns its step and the mode it was accepted in.
   */
  const museSteer = (id, body) => {
    const step = newStep();
    if (remoteId === '' || turnId === '' || steers.turnFinished) {
      acceptSteer(id, body, 'next-turn', step);
      return { step, mode: 'next-turn' };
    }
    const commandId = mint();
    const params = { commandId, sessionId: remoteId, expectedTurnId: turnId, input: [{ type: 'text', text: body }] };
    if (config.reasoningEffort !== null && config.reasoningEffort !== undefined) params.reasoningEffort = config.reasoningEffort;
    const request = command('turn/steer', params);
    steerRequests.set(request.id, { id, text: body, command: commandId });
    step.write.push(request);
    return { step, mode: 'live' };
  };
  /** `steering.rs::steers_ended`: what the run did not deliver is reported, so the caller keeps it queued. */
  const steersEnded = (clean) => {
    const step = newStep();
    for (const taken of [...liveSteers.values()]) step.events.push(steerEvent(taken.id, taken.text, clean ? 'delivered' : 'failed', 'live'));
    for (const entry of steers.held.splice(0)) step.events.push(steerEvent(entry.id, entry.text, 'failed', 'next-turn'));
    liveSteers.clear();
    steerRequests.clear();
    consumedSteers.clear();
    return step;
  };

  /** `muse.rs::muse_request`: a command, with an id from FIRST_COMMAND. */
  const command = (method, params) => {
    const id = FIRST_COMMAND + nextId;
    nextId += 1;
    return { jsonrpc: '2.0', id, method, params };
  };

  /** `providers.rs::event`. */
  const event = (kind, value, data = null) => ({
    kind,
    text: TEXT_KINDS.has(kind) ? value : short(value),
    requestId: null,
    data: data === null ? null : eventMetadata(data),
    tool: null,
  });

  const cloneTool = (tool) => ({ ...tool, writePaths: tool.writePaths === null ? null : [...tool.writePaths] });

  /** `muse.rs::Protocol::muse_initial`. */
  const initial = () => ({
    jsonrpc: '2.0',
    id: INITIALIZE,
    method: 'initialize',
    params: {
      clientInfo: { ...clientInfo },
      capabilities: { requestedCapabilities: ['sessionMcp'], ...(mcpServer ? { experimentalApi: true } : {}) },
    },
  });

  /** `providers.rs::emit_text`: a new message segment opens one, then its text. */
  const emitText = (update, step) => {
    if (!update) return;
    if (update.boundary) {
      const data = { messageId: update.boundary.id };
      if (update.boundary.phase !== null) data.phase = update.boundary.phase;
      step.events.push({ ...event('message_start', ''), data });
    }
    step.events.push(event('text', update.text));
  };

  /** `providers.rs::tool_update`: the latest snapshot of a tool, emitted when it changed. */
  const toolUpdate = (id, name, status, input, output, step) => {
    if (id.length === 0) return;
    const key = limited(id, 256);
    if (!tools.has(key)) {
      if (tools.size >= TOOL_CACHE_LIMIT) tools.delete(toolOrder.shift());
      toolOrder.push(key);
    }
    const previous = tools.get(key);
    // Claude may replay its complete tool_use after the corresponding result.
    if (previous && previous.status !== 'running' && status === 'running') return;
    const tool = previous ? cloneTool(previous) : { id: key, name: 'Tool', status: 'running', input: '', output: '', writePaths: null };
    if (name !== null && name.length > 0) tool.name = limited(name, 256);
    if (status !== null) tool.status = status;
    if (input !== null) tool.input = limited(input, TOOL_INPUT_LIMIT);
    if (output !== null) tool.output = limited(output, TOOL_OUTPUT_LIMIT);
    const inferred = toolWritePaths(tool.name, tool.input);
    if (inferred !== null) tool.writePaths = inferred;
    if (previous && sameJson(previous, tool)) return;
    tools.set(key, tool);
    step.events.push({ ...event('tool', `${tool.name} · ${tool.status}`), tool: cloneTool(tool) });
  };

  /** `providers.rs::tool_paths`: the paths a tool writes, bounded, joined to its last event of this step. */
  const toolPaths = (id, paths, step) => {
    if (paths === null) return;
    const bounded = [];
    let bytes = 0;
    for (const path of paths) {
      bytes += Buffer.byteLength(path, 'utf8');
      // An invalid sentinel marks partial provenance without inventing a file name.
      if (bounded.length >= 200 || bytes > 16 * 1024) {
        bounded.push('');
        break;
      }
      if (!bounded.includes(path)) bounded.push(path);
    }
    const tool = tools.get(id);
    if (!tool) return;
    const changed = !sameJson(tool.writePaths, bounded);
    tool.writePaths = bounded;
    const last = [...step.events].reverse().find((item) => item.tool !== null && item.tool.id === id);
    if (last) last.tool = cloneTool(tool);
    else if (changed) step.events.push({ ...event('tool', `${tool.name} · ${tool.status}`), tool: cloneTool(tool) });
  };

  /** `muse.rs::muse_turn`: the prompt as `turn/start`; a listed skill travels as a skill part. */
  const museTurn = (step, withImages = true) => {
    const leading = trimStart(prompt);
    let skill = null;
    if (requestedSkill) {
      const selector = field(requestedSkill, 'selector');
      if (!(skills ?? []).includes(selector)) throw new MuseFailure(`Muse Code 当前会话不再提供 /${selector}，请重新选择技能。`);
      skill = [selector, field(requestedSkill, 'arguments')];
    } else if (leading.startsWith('/')) {
      const rest = leading.slice(1);
      const cut = SPACE_ONE.exec(rest)?.index ?? -1;
      const name = cut === -1 ? rest : rest.slice(0, cut);
      if ((skills ?? []).includes(name)) skill = [name, trim(cut === -1 ? '' : rest.slice(cut + 1))];
    }
    // `prompt_content`: the images, then the text, told to stay read-only in a plan task, unless the skill takes its place.
    let body = skill ? '' : prompt;
    prompt = '';
    if (mode === 'plan' && trim(body).length > 0) body = `${READ_ONLY_PLAN_PREFIX}\n\n${body}`;
    requestedSkill = null;
    // The images went with the opening prompt; a steered turn is text alone.
    const input = [...(withImages ? images : [])];
    if (trim(body).length > 0) input.push({ type: 'text', text: body });
    if (skill) {
      const part = { type: 'skill', selector: skill[0] };
      if (skill[1].length > 0) part.arguments = skill[1];
      input.push(part);
    }
    const params = { commandId: mint(), sessionId: remoteId, input };
    if (config.reasoningEffort !== null && config.reasoningEffort !== undefined) params.reasoningEffort = config.reasoningEffort;
    step.write.push({ jsonrpc: '2.0', id: TURN, method: 'turn/start', params });
    turnAnswerPending = true;
    phase = 1;
  };

  /** `muse.rs::muse_ready`: a leading `/name` may be a skill, so the catalog is read first. */
  const museReady = (step) => {
    if (requestedSkill || trimStart(prompt).startsWith('/')) {
      step.write.push({ jsonrpc: '2.0', id: SKILLS, method: 'skill/list', params: { sessionId: remoteId } });
    } else {
      museTurn(step);
    }
  };

  /** `providers.rs::usage`: context occupancy; a malformed metric is dropped, not made a zero. */
  const usage = (used, window, step) => {
    if (used > 1000000000 || (window !== null && (window === 0 || window > 1000000000))) return;
    step.events.push({ ...event('usage', ''), data: { usedTokens: used, contextWindow: window } });
  };

  /** `limits.rs::limited_event`: a reset time is reported, never guessed. */
  const limitedEvent = (resetsAt) => ({ ...event('limited', 'Usage limit reached'), data: { resetsAt, window: null } });

  /** `muse.rs::muse_completed`: how the turn ended. */
  const museCompleted = (params, step) => {
    const terminal = field(params, 'terminal');
    if (terminal === 'completed') {
      steers.turnFinished = true;
      // With no steer outstanding the run is over (`next_steered_turn`).
      museTurnOver(step);
      return;
    }
    if (terminal === 'cancelled') throw new MuseFailure('Muse Code cancelled the turn');
    const error = at(params, 'error');
    if (field(error, 'kind') === 'authRequired') throw new MuseFailure(SIGN_IN);
    const message = typeof error?.message === 'string' ? error.message : field(params, 'reason') || 'Muse Code could not finish the turn';
    const resetsAt = asI64(at(at(error, 'quota'), 'resetsAtMs'));
    if (resetsAt !== null) {
      step.events.push(limitedEvent(resetsAt));
      step.failure = short(message);
      return;
    }
    throw new MuseFailure(short(message));
  };

  /** `muse.rs::muse_item`: one item, started, updated or completed. */
  const museItem = (item, completed, step) => {
    const id = field(item, 'itemId');
    const kind = field(item, 'kind');
    if (kind === 'userMessage' && (item.steered === true || item.commandId !== undefined)) {
      // A steer taken into the running turn.
      if (!museSteerSeen(field(item, 'commandId'), step) && item.steered === true && item.commandId === undefined) {
        for (const [command, taken] of [...liveSteers]) {
          liveSteers.delete(command);
          steerDelivered(taken, step);
        }
      }
      return;
    }
    if (kind === 'agentMessage') {
      const messagePhase = field(item, 'messagePhase');
      const phaseOf = messagePhase === 'finalAnswer' ? 'final_answer' : messagePhase === 'commentary' ? 'commentary' : null;
      if (completed) emitText(streams.snapshot(id, phaseOf, field(item, 'text')), step);
      else streams.remember(id, phaseOf);
    } else if (kind === 'reasoning') {
      if (!completed) step.events.push(event('status', 'Reasoning'));
      else if (field(item, 'text').length > 0) step.events.push(event('thinking', field(item, 'text')));
    } else if (kind === 'toolCall' || kind === 'webSearch' || kind === 'subagent' || kind === 'userShell') {
      const name = kind === 'toolCall' ? field(item, 'tool') : kind === 'webSearch' ? 'Web search' : kind === 'subagent' ? 'Subagent' : 'Shell';
      toolUpdate(id, name, toolStatus(field(item, 'status')), pickString(item, ['args', 'commandText', 'objective']), pickString(item, ['visibleOutput', 'finalSummary']), step);
      if (kind === 'toolCall') toolPaths(id, writePaths(name, parseJson(field(item, 'args'))), step);
    } else if (kind === 'compaction') {
      step.events.push(event('status', completed ? 'Context compacted' : 'Compacting context'));
    }
  };

  /** `providers.rs::approval`: the request is shown and kept until it is decided or resolved. */
  const askApproval = (value, label, step) => {
    const requestId = newRequestId();
    pending.set(requestId, value);
    step.events.push({ ...event('approval', short(label), value), requestId });
  };

  /** `muse.rs::muse_approval`: what the prompt says. */
  const museApproval = (value, step) => {
    const params = at(value, 'params');
    const subject = at(params, 'subject');
    const label = typeof subject?.command === 'string'
      ? `Run \`${subject.command}\``
      : typeof subject?.path === 'string' ? `${field(params, 'toolName')} ${subject.path}` : `Allow ${field(params, 'toolName')}?`;
    askApproval(value, label, step);
  };

  /**
   * `muse.rs::muse_decide`: `approval/decide` with an offered choice. Approve
   * picks the narrowest grant (this call, then this session); decline picks a
   * plain rejection, then `abort`. Choices that write a lasting rule are never
   * picked. Null when Muse offered no such choice, so the prompt stays open.
   */
  const museDecide = (request, approved) => {
    const params = at(request, 'params');
    const choices = Array.isArray(at(params, 'availableChoices')) ? params.availableChoices : [];
    const wanted = approved ? ['approved', 'approvedForSession'] : ['denied', 'abort'];
    const choice = wanted
      .map((decision) => choices.find((candidate) => candidate?.decision === decision && typeof candidate?.choiceId === 'string' && candidate.choiceId.length > 0))
      .find((candidate) => candidate !== undefined);
    if (!choice) return null;
    return command('approval/decide', {
      commandId: mint(),
      sessionId: at(params, 'sessionId'),
      approvalId: at(params, 'approvalId'),
      choiceId: choice.choiceId,
      requirementId: at(params, 'currentRequirementId'),
    });
  };

  /** `host_tools.rs::approval_step` with `providers.rs::approve` for Muse. */
  const approvalStep = (id, approved) => {
    const step = newStep();
    const request = pending.get(id);
    const decision = request ? museDecide(request, approved) : null;
    if (decision === null) return step;
    pending.delete(id);
    step.write.push(decision);
    return step;
  };

  /** `host_tools.rs::input_request`: the shared form, or the refusal the request is answered with. */
  const inputRequest = (request, step) => {
    let data;
    try {
      if (rpcKey(request.id) === null || [...inputs.values()].some((old) => sameJson(old.id, request.id))) {
        throw new MuseFailure('Invalid or duplicate input request ID');
      }
      data = formQuestions(request.params);
    } catch (error) {
      step.write.push({ id: request.id, error: { code: -32602, message: error.message } });
      return null;
    }
    const requestId = newRequestId();
    inputs.set(requestId, { id: request.id, method: request.method, params: { questions: data.questions } });
    const form = { ...event('input_request', ''), requestId, data };
    step.events.push(form);
    return form;
  };

  /** `muse.rs::muse_question`: MSP questions become the shared structured-input form. */
  const museQuestion = (value, step) => {
    const params = at(value, 'params');
    const raw = Array.isArray(at(params, 'questions')) ? params.questions : [];
    // `isOther` lets the user type an answer, which Muse takes as free text.
    const questions = raw.map((question) => {
      const item = isRecord(question) ? question : {};
      const options = Array.isArray(item.options)
        ? item.options.map((option) => ({ label: at(option, 'label'), description: typeof option?.description === 'string' ? option.description : '' }))
        : null;
      return { id: at(item, 'id'), header: at(item, 'header'), question: at(item, 'question'), isOther: true, isSecret: false, options };
    });
    const form = inputRequest({ id: at(params, 'userInputId'), method: 'item/tool/requestUserInput', params: { questions } }, step);
    // The shared form validates text and options; selection mode is Muse's own.
    const selections = new Map();
    for (const question of raw) {
      if (at(at(question, 'selection'), 'mode') === 'multiple' && typeof at(question, 'id') === 'string') selections.set(question.id, question.selection);
    }
    const mark = (list) => {
      for (const question of list) {
        const selection = typeof question?.id === 'string' ? selections.get(question.id) : undefined;
        if (selection) {
          question.multiSelect = true;
          question.minSelections = at(selection, 'minSelections');
          question.maxSelections = at(selection, 'maxSelections');
        }
      }
    };
    if (form) {
      mark(form.data.questions);
      mark(inputs.get(form.requestId).params.questions);
    }
    if (isRecord(step.write.at(-1)?.error)) {
      // The form was refused; answer Muse so the turn does not wait forever.
      step.write.pop();
      step.write.push(command('userInput/cancel', { commandId: mint(), sessionId: remoteId, userInputId: at(params, 'userInputId') }));
    }
  };

  /** `muse.rs::muse_answer`: the frame for a form result `{answers:{id:{answers:[text]}}}`; an empty one cancels. */
  const museAnswer = (request, result) => {
    const optionsOf = (id) => (Array.isArray(request.params.questions) ? request.params.questions : [])
      .filter((question) => question?.id === id)
      .flatMap((question) => (Array.isArray(question?.options) ? question.options : []))
      .map((option) => option?.label)
      .filter((label) => typeof label === 'string');
    const given = isRecord(result.answers) ? result.answers : {};
    const answers = sortedKeys(given).map((id) => {
      const value = given[id];
      const label = Array.isArray(value?.answers) && typeof value.answers[0] === 'string' ? value.answers[0] : '';
      return optionsOf(id).includes(label) ? { questionId: id, selectedLabel: label } : { questionId: id, freeText: label };
    });
    const ids = { commandId: mint(), sessionId: remoteId, userInputId: request.id };
    return answers.length === 0 ? command('userInput/cancel', ids) : command('userInput/answer', { ...ids, answers });
  };

  /**
   * `muse.rs::muse_user_input`: validates `{answers:{id:[text, …]}}` against
   * the stored questions and sends `userInput/answer`: offered labels as
   * `selectedLabel(s)`, the typed answer as `freeText`. An empty response
   * cancels the question. A refused answer is thrown, as the reference reports
   * it to the UI, and the question stays open.
   */
  const userInput = (id, response) => {
    const request = inputs.get(id);
    if (!request) throw new MuseFailure('This input request is no longer active');
    const answers = isRecord(response) && Object.keys(response).length === 1 && isRecord(response.answers) ? response.answers : null;
    if (!answers) throw new MuseFailure('Invalid answer format');
    const questions = Array.isArray(request.params.questions) ? request.params.questions : [];
    const ids = sortedKeys(answers);
    // Validation finishes before the pending state is touched.
    if (ids.length > 0 && ids.length !== questions.length) throw new MuseFailure('Answer every question before continuing');
    const output = [];
    for (const questionId of ids) {
      const question = questions.find((item) => item?.id === questionId);
      if (!question) throw new MuseFailure('Response contains an unknown question');
      const multiple = question.multiSelect === true;
      const values = answers[questionId];
      if (!Array.isArray(values)) throw new MuseFailure('Invalid answer format');
      for (const value of values) {
        if (typeof value !== 'string' || trim(value).length === 0 || Buffer.byteLength(value, 'utf8') > 8192) throw new MuseFailure('Invalid answer');
      }
      const min = multiple ? Math.max(asU64(at(question, 'minSelections')) ?? 1, 1) : 1;
      const max = multiple ? asU64(at(question, 'maxSelections')) ?? Number.MAX_SAFE_INTEGER : 1;
      if (values.length < min || values.length > max) {
        throw new MuseFailure(`Choose the requested number of answers for “${field(question, 'header')}”`);
      }
      const offered = (Array.isArray(question.options) ? question.options : []).map((option) => option?.label).filter((label) => typeof label === 'string');
      const labels = values.filter((value) => offered.includes(value));
      const typed = values.filter((value) => !offered.includes(value));
      if (typed.length > 1) throw new MuseFailure('Give at most one typed answer');
      const answer = { questionId };
      if (multiple) {
        if (labels.length > 0) answer.selectedLabels = labels;
      } else if (labels.length > 0) {
        answer.selectedLabel = labels[0];
      }
      if (typed.length > 0) answer.freeText = typed[0];
      output.push(answer);
    }
    inputs.delete(id);
    const frame = output.length === 0
      ? museAnswer(request, { answers: {} })
      : command('userInput/answer', { commandId: mint(), sessionId: remoteId, userInputId: request.id, answers: output });
    return { ...newStep(), events: [cancelledEvent('input_cancelled', id)], write: [frame] };
  };

  /** `host_tools.rs::resolved_request`: Muse settled a question or an approval on its own. */
  const resolvedRequest = (rpcId, step) => {
    for (const [id, request] of [...inputs]) {
      if (!sameJson(request.id, rpcId)) continue;
      inputs.delete(id);
      step.events.push(cancelledEvent('input_cancelled', id));
    }
    for (const [id, request] of [...pending]) {
      if (!sameJson(request.id, rpcId)) continue;
      pending.delete(id);
      step.events.push(cancelledEvent('approval_cancelled', id));
    }
  };

  /** `host_tools.rs::cancel_requests`: what Stop sends for everything the client was asked. */
  const cancelRequests = () => {
    const step = newStep();
    for (const id of [...pending.keys()]) {
      step.write.push(...approvalStep(id, false).write);
      step.events.push(cancelledEvent('approval_cancelled', id));
    }
    for (const [id, request] of [...inputs]) {
      inputs.delete(id);
      step.write.push(museAnswer(request, { answers: {} }));
      step.events.push(cancelledEvent('input_cancelled', id));
    }
    return step;
  };

  /** `muse.rs::Protocol::muse_cancel`: `turn/interrupt`, naming the turn when one is running. */
  const cancel = () => {
    const params = { commandId: mint(), sessionId: remoteId };
    if (turnId.length > 0) params.turnId = turnId;
    return { jsonrpc: '2.0', id: INTERRUPT_ID, method: 'turn/interrupt', params };
  };

  /** `muse.rs::Protocol::muse_response`: the answer to a lifecycle request. */
  const response = (value, step) => {
    const id = asU64(at(value, 'id'));
    if (id === null) return;
    const error = has(value, 'error') ? short(field(value.error, 'message')) : null;
    const steering = steerRequests.get(id);
    if (steering !== undefined) {
      steerRequests.delete(id);
      // The echo may precede this acknowledgement, so a taken steer is delivered at once.
      const consumed = consumedSteers.delete(steering.command);
      if (error !== null) {
        // Refused (usually the turn ended first): it becomes the next turn instead.
        acceptSteer(steering.id, steering.text, 'next-turn', step);
      } else {
        acceptSteer(steering.id, steering.text, 'live', step);
        if (consumed) steerDelivered(steering, step);
        else liveSteers.set(steering.command, steering);
      }
      if (steers.turnFinished) museTurnOver(step);
      return;
    }
    if (id >= FIRST_COMMAND) {
      // A refused decision or answer leaves the request pending in Muse; never fail the run.
      if (error !== null) step.events.push(event('status', `Muse Code refused the response: ${error}`));
      return;
    }
    if (error !== null) {
      if (id === SESSION && resumeId !== null) throw new MuseFailure(`Muse Code could not resume this task's session: ${error}`);
      throw new MuseFailure(error);
    }
    // One action per answer: a repeated one must not start a second session, or turn.
    if (id === TURN ? !turnAnswerPending : handled.has(id)) return;
    if (id !== TURN) handled.add(id);
    const result = at(value, 'result');
    switch (id) {
      case INITIALIZE: {
        step.write.push({ jsonrpc: '2.0', method: 'initialized' });
        const params = { commandId: mint() };
        if (mcpServer) {
          const granted = Array.isArray(at(result, 'grantedCapabilities')) && result.grantedCapabilities.includes('sessionMcp');
          const needsAdmission = requiresSessionMcpAdmission(field(at(result, 'serverInfo'), 'version'));
          if (granted && (!needsAdmission || result.experimentalApi === true)) {
            explicitMcpAdmission = needsAdmission;
            params.config = {
              mcpServers: mcpServers(mcpServer),
              ...(explicitMcpAdmission ? { admitSessionMcpServers: true } : {}),
            };
          } else if (mcpServer.required === true) {
            throw new MuseFailure(mcpUnavailable);
          }
        }
        let method;
        if (resumeId !== null) {
          params.sessionId = resumeId;
          params.excludeItems = true;
          method = 'session/resume';
        } else {
          params.workspaceRoot = at(config, 'cwd') ?? '';
          params.approvalMode = approvalMode(mode);
          if (model !== 'default' && model.length > 0) params.modelId = model;
          method = 'session/start';
        }
        step.write.push({ jsonrpc: '2.0', id: SESSION, method, params });
        return;
      }
      case SESSION: {
        if (explicitMcpAdmission && mcpServer.required === true
          && (!Array.isArray(at(result, 'admittedSessionMcpServers')) || !result.admittedSessionMcpServers.includes(mcpServer.name))) {
          throw new MuseFailure('Muse Code did not admit the required agent tools for this session.');
        }
        remoteId = field(at(result, 'session'), 'sessionId');
        if (remoteId.length === 0) throw new MuseFailure('Muse Code did not return a session ID');
        step.events.push(event('session', remoteId));
        if (resumeId !== null) {
          // A resumed session keeps its last mode; always apply this task's.
          step.write.push({
            jsonrpc: '2.0',
            id: APPROVAL_MODE,
            method: 'session/setApprovalMode',
            params: { commandId: mint(), sessionId: remoteId, mode: approvalMode(mode) },
          });
        } else {
          museReady(step);
        }
        return;
      }
      case APPROVAL_MODE:
        if (model !== 'default' && model.length > 0) {
          step.write.push({
            jsonrpc: '2.0',
            id: MODEL,
            method: 'session/setModel',
            params: { commandId: mint(), sessionId: remoteId, model: { modelId: model } },
          });
        } else {
          museReady(step);
        }
        return;
      case MODEL:
        museReady(step);
        return;
      case SKILLS:
        skills = (Array.isArray(at(result, 'skills')) ? result.skills : [])
          .slice(0, 1000)
          .filter(skill => skill?.userInvocable !== false)
          .map((skill) => field(skill, 'selector'))
          .filter((selector) => selector.length > 0);
        museTurn(step);
        return;
      case TURN:
        turnAnswerPending = false;
        turnId = field(result, 'turnId');
        if (turnId.length === 0) throw new MuseFailure('Muse Code did not start a turn');
        return;
      default:
    }
  };

  /** `muse.rs::Protocol::muse`: one frame from Muse. */
  const receive = (value) => {
    const step = newStep();
    const method = field(value, 'method');
    if (method.length === 0) {
      response(value, step);
      return step;
    }
    const params = at(value, 'params');
    if (value.id !== undefined) {
      // Server requests: acknowledge presentation, then decide with a command.
      if ((method === 'approval/request' || method === 'userInput/request') && field(params, 'sessionId') === remoteId) {
        step.write.push({ jsonrpc: '2.0', id: value.id, result: {} });
        if (method === 'approval/request') museApproval(value, step);
        else museQuestion(value, step);
      } else {
        step.write.push({ jsonrpc: '2.0', id: value.id, error: { code: -32601, message: 'This client does not support this request' } });
      }
      return step;
    }
    if (isRecord(params) && params.sessionId !== undefined && field(params, 'sessionId') !== remoteId) return step;
    switch (method) {
      case 'item/started':
      case 'item/updated':
      case 'item/completed':
        museItem(at(params, 'item'), method === 'item/completed', step);
        return step;
      case 'item/delta': {
        const id = field(params, 'itemId');
        const delta = field(params, 'delta');
        const tool = tools.get(id);
        if (tool) toolUpdate(id, null, null, null, appendPreview(tool.output, delta, TOOL_OUTPUT_LIMIT), step);
        else if (field(params, 'field') === 'text') emitText(streams.delta(id, null, delta), step);
        return step;
      }
      case 'session/contextUsage': {
        const used = asU64(at(params, 'usedTokens'));
        if (used !== null) usage(used, asU64(at(params, 'windowTokens')), step);
        return step;
      }
      case 'approval/resolved': {
        // Muse's own judge, a rule, or another client decided it first.
        const approvalId = field(params, 'approvalId');
        for (const [id, request] of [...pending]) {
          if (field(at(request, 'params'), 'approvalId') !== approvalId) continue;
          pending.delete(id);
          step.events.push(cancelledEvent('approval_cancelled', id));
        }
        return step;
      }
      case 'userInput/settled':
        resolvedRequest(at(params, 'userInputId'), step);
        return step;
      case 'turn/retryScheduled':
        step.events.push(event('status', 'Provider is retrying'));
        return step;
      case 'turn/started': {
        const turn = field(params, 'turnId');
        if (museSteerSeen(turn, step)) {
          turnId = turn;
          steers.turnFinished = false;
        }
        return step;
      }
      case 'turn/completed':
        if (field(params, 'turnId') === turnId) museCompleted(params, step);
        return step;
      case 'session/closed':
        throw new MuseFailure('Muse Code closed the session');
      default:
        // `turn/foregroundCompleted` and the rest carry no event while nothing is steered.
    }
    return step;
  };

  return {
    initial,
    receive,
    approvalStep,
    userInput,
    cancelRequests,
    cancel,
    /** The session's own id (`Protocol::remote_id`): the resume id until the session answers. */
    get remoteId() { return remoteId; },
    /** The running turn's id (`Protocol::turn_id`). */
    get turnId() { return turnId; },
    /** 0 while the session is opening, 1 once `turn/start` was sent (`Protocol::phase`). */
    get phase() { return phase; },
    /** request id -> the `approval/request` frame that is still open (`Protocol::pending`). */
    get pending() { return pending; },
    /** request id -> the stored question form that is still open (`Protocol::inputs`). */
    get inputs() { return inputs; },
    museSteer,
    steersEnded,
    /** The steers of this run still waiting (`steering.rs` `waiting`). */
    steerCount: () => steers.held.length + liveSteers.size + steerRequests.size,
  };
}

/**
 * createMuseMapper(state) -> (step, onRequest) -> engine events
 *
 * The events of a `Step` in the kinds of `engine-events.js`. A running tool
 * snapshot opens a tool card and a finished one closes it; a tool first seen
 * finished still gets its card, as one completed call, and a card is closed
 * once. Context occupancy (`usedTokens` of a window) is not a token account,
 * so it is kept apart from `state.usage`, as `contextUsage`; a usage limit is
 * `state.limited`. The `status`, `message_start` and `*_cancelled` events have
 * no engine event; an `approval` or `input_request` goes to `onRequest`.
 */
export function createMuseMapper(state) {
  const started = new Set();
  const ended = new Set();
  const toolEvents = (tool) => {
    const call = { callId: tool.id, name: tool.name, ...(tool.writePaths === null ? {} : { writePaths: [...tool.writePaths] }) };
    const open = started.has(tool.id);
    if (tool.status === 'running') {
      if (open) return [];
      started.add(tool.id);
      return [{ type: 'tool-start', ...call, input: tool.input }];
    }
    if (ended.has(tool.id)) return [];
    ended.add(tool.id);
    const isError = tool.status === 'failed';
    return [
      ...(open ? [] : [{ type: 'tool-start', ...call, input: tool.input }]),
      { type: 'tool-end', ...call, output: tool.output, isError, error: isError ? tool.output : '' },
    ];
  };
  return (step, onRequest = null) => {
    const out = [];
    for (const event of step.events) {
      if (event.kind === 'text') out.push({ type: 'text', text: event.text });
      else if (event.kind === 'thinking') out.push({ type: 'reasoning', text: event.text });
      else if (event.kind === 'session') out.push({ type: 'session', id: event.text });
      else if (event.kind === 'tool') out.push(...toolEvents(event.tool));
      else if (event.kind === 'usage') state.contextUsage = { usedTokens: event.data.usedTokens, contextWindow: event.data.contextWindow };
      else if (event.kind === 'limited') state.limited = { resetsAt: event.data.resetsAt, window: event.data.window };
      else if (event.kind === 'steer') out.push({ type: 'steer', text: event.text, ...event.data });
      else if (event.kind === 'approval' || event.kind === 'input_request') onRequest?.(event);
    }
    return out;
  };
}

/** The state of one turn, for the engine's end-of-turn decisions. */
function createTurnState() {
  return {
    decoded: 0,
    textEvents: 0,
    toolCalls: 0,
    /** Always null: Muse reports how full the context is, not a token account (see `contextUsage`). */
    usage: null,
    sessionId: null,
    error: null,
    readerErrors: 0,
    /** Context occupancy as Muse reports it: `{ usedTokens, contextWindow }`. */
    contextUsage: null,
    /** A usage limit Muse reported: `{ resetsAt, window }`. */
    limited: null,
  };
}

/**
 * startMuseTurn(options) -> { state, events, stdout, cancel }
 *
 * The driver shape of `engine-driver.js`. On top of it: `sandbox` (DSH's mode,
 * which becomes the reference's, and so Muse's approval mode and the process
 * flags), `approve({ toolName, reason }) -> Promise<boolean>` for Muse's
 * permission requests (DSH's approval UI; without one the request is
 * declined), `handleRequest({ kind: 'questions', questions })` for its
 * questions, answering `{ answers: { id: [text, …] } }` (without one the
 * question is cancelled), `launch` ({ command, args, env? }; its args lead, as
 * a wrapper's script path would, and its environment wins), `mcpServer` (the host's tool server, as
 * `session/start`'s `config.mcpServers`), `telemetryOff`, `clientInfo`, and
 * `spawnImpl` / `platform` for tests.
 *
 * The last `events.next()` carries `{ result: { id, ok, error, cancelled,
 * timedOut, sessionId } }`. Every stdout line is a frame here, so `stdout()`
 * is empty: there is no raw text to fall back to.
 */
export function startMuseTurn(options = {}) {
  const id = typeof options.id === 'string' && options.id.length > 0 ? options.id : `muse-turn-${Date.now().toString(36)}`;
  const stream = createEventStream();
  const state = createTurnState();
  const map = createMuseMapper(state);
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 0;
  const resumeId = typeof options.resumeSessionId === 'string' && options.resumeSessionId.length > 0 ? options.resumeSessionId : null;
  const effort = typeof options.effort === 'string' && options.effort.length > 0 ? options.effort : null;
  const protocol = createMuseProtocol({
    mode: museMode(options.sandbox),
    model: options.model,
    reasoningEffort: effort,
    prompt: options.prompt,
    museSkill: options.museSkill,
    images: options.images,
    // The process would run in this folder when DSH names none; Muse is told the same root.
    cwd: options.cwd ?? process.cwd(),
    resumeId,
    mcpServer: options.mcpServer ?? null,
    clientInfo: options.clientInfo,
  });

  // `run_inner` refuses an effort Muse does not take before anything is started.
  if (effort !== null && !validEffort(effort)) {
    stream.close({ result: { id, ok: false, error: 'Unsupported reasoning effort for this provider', cancelled: false, timedOut: false } });
    return { state, events: stream.events, stdout: () => '', cancel: () => false, steer: () => ({ ok: false, error: 'The turn is over; the message stays queued.' }) };
  }

  /** Muse's process; it is `null` until it is started. */
  let muse = null;
  let finished = false;
  let cancelling = false;
  // Whether Muse has said anything yet: the startup timeout says which it was.
  let answered = false;
  const startedAt = Date.now();

  let deadline = null;
  let startup = null;
  let grace = null;
  let exitGrace = null;
  const clearTimers = () => {
    clearTimeout(deadline);
    clearTimeout(startup);
    clearTimeout(grace);
  };

  const emit = (event) => {
    state.decoded += 1;
    if (event.type === 'text') state.textEvents += 1;
    else if (event.type === 'tool-start') state.toolCalls += 1;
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
  const cancelledResult = () => result({ error: 'cancelled', cancelled: true });

  /** `providers.rs` finish_child: the run's stdin is closed, and the program has a moment to exit on EOF. */
  const endProcess = () => {
    clearTimeout(exitGrace);
    muse?.endInput();
    exitGrace = setTimeout(() => muse?.close(), FINISH_GRACE_MS);
    exitGrace.unref?.();
  };

  /** End the turn once: close the event stream with its result, then end the process. */
  const finish = (value) => {
    if (finished) return;
    finished = true;
    clearTimers();
    if (state.error === null && value?.error && !value.cancelled) state.error = text(value.error);
    // `steers_ended`: an accepted live steer was taken by a run that ended well; the rest never reached Muse.
    for (const steer of map(protocol.steersEnded(value?.ok === true))) emit(steer);
    stream.close({ result: value });
    endProcess();
  };

  /**
   * `steering.rs` `steer` for Muse: a message for the running agent (the module
   * comment). It answers `{ ok: true, mode }`, or `{ ok: false, error }` and takes
   * nothing when the run is over, the text is empty or oversized, too many
   * steers are waiting, or the text opens with `/`.
   */
  function steer(input = {}) {
    const id = typeof input?.id === 'string' ? input.id : '';
    const body = typeof input?.text === 'string' ? input.text.trim() : '';
    if (finished || cancelling || muse === null) return { ok: false, error: 'The turn is over; the message stays queued.' };
    if (body === '' || Buffer.byteLength(body, 'utf8') > STEER_LIMIT) return { ok: false, error: 'Write a steering message under 16 MiB.' };
    // `turn/steer` has no skill part: a command sent through it would be
    // plain text. It stays queued for a `turn/start`, which can carry one.
    if (body.startsWith('/')) return { ok: false, error: COMMAND_STEER_ERROR };
    if (protocol.steerCount() >= MAX_STEERS) return { ok: false, error: 'Too many steering messages are waiting; the message stays queued.' };
    const accepted = protocol.museSteer(id, body);
    apply(accepted.step);
    return { ok: true, mode: accepted.mode };
  }

  /** A failure of the run: its error, with what its stderr says (`run_process_with_tools`'s `map_err`). */
  const fail = (message) => {
    const detail = short(failureDetail(text(message), muse?.stderrText() ?? ''));
    finish(result({ error: detail || 'Muse Code could not finish the turn' }));
  };

  /** An `approval` or `input_request` event of the reference: who answers it, and with what. */
  const onRequest = (event) => {
    if (event.kind === 'approval') {
      const ask = options.approve;
      const label = event.text;
      const toolName = field(at(protocol.pending.get(event.requestId), 'params'), 'toolName');
      // Without a host to ask, the request is declined, as the reference's Stop declines it.
      const decided = typeof ask === 'function'
        ? Promise.resolve()
          .then(() => ask({ toolName, reason: label, title: label, message: label }))
          .then((allowed) => allowed === true, () => false)
        : Promise.resolve(false);
      void decided.then((approved) => apply(protocol.approvalStep(event.requestId, approved)));
      return;
    }
    // Without a host to ask, the answer is the empty response, which cancels the question.
    const answer = typeof options.handleRequest === 'function'
      ? Promise.resolve()
        .then(() => options.handleRequest({ kind: 'questions', questions: event.data.questions }))
        .then((response) => response ?? { answers: {} }, () => ({ answers: {} }))
      : Promise.resolve({ answers: {} });
    void answer.then((response) => {
      try {
        apply(protocol.userInput(event.requestId, response));
      } catch {
        // A response the form refuses is reported to the UI there; here the question is cancelled instead of left open.
        try {
          apply(protocol.userInput(event.requestId, { answers: {} }));
        } catch {
          // It is no longer open.
        }
      }
    });
  };

  /** `host_tools.rs::apply_step`: the events go out, the frames are written, then the step's failure and its end. */
  const apply = (step) => {
    if (finished) return;
    let events = [];
    try {
      events = map(step, onRequest);
    } catch {
      state.readerErrors += 1;
    }
    for (const event of events) emit(event);
    for (const frame of step.write) muse.send(frame);
    // The startup limit only watches a session that is still opening.
    if (protocol.phase === 1) clearTimeout(startup);
    if (step.failure) fail(step.failure);
    else if (step.done) finish(result({ ok: true }));
  };

  /** `providers.rs::startup_deadline`: each startup step gets its time, within the ceiling on the whole startup. */
  const armStartup = () => {
    clearTimeout(startup);
    const now = Date.now();
    const wait = Math.max(0, Math.min(now + startupStepMs, startedAt + STARTUP_LIMIT_MS) - now);
    startup = setTimeout(() => {
      if (finished) return;
      if (cancelling) {
        finish(cancelledResult());
        return;
      }
      fail(startupTimeoutError(Date.now() - startedAt, answered));
    }, wait);
    startup.unref?.();
  };

  /** `providers.rs` run loop, `RunInput::Stop`: what the client was asked is closed, then the turn is interrupted. */
  const interrupt = () => {
    clearTimers();
    apply(protocol.cancelRequests());
    muse.send(protocol.cancel());
  };

  muse = openLineProcess({
    command: options.launch?.command ?? options.entry?.command ?? 'muse',
    args: [
      ...(Array.isArray(options.launch?.args) ? options.launch.args : []),
      ...museArgs({ mode: museMode(options.sandbox), telemetryOff: options.telemetryOff === true }),
      ...(Array.isArray(options.extraArgs) ? options.extraArgs : []),
    ],
    cwd: options.cwd ?? undefined,
    // A named launch's environment wins over the global one, as the reference's connection does (`Connection::apply`).
    env: mergeChildEnv(options.platform ?? process.platform,
      options.mcpServer ? { MUSE_EXPERIMENTAL_SESSION_MCP_ADMISSION: '1' } : null,
      options.env ?? process.env, MUSE_ENV, options.launch?.env),
    envRemove: options.envRemove,
    spawnImpl: (command, args, spawnOptions) => {
      const child = (options.spawnImpl ?? nodeSpawn)(command, args, spawnOptions);
      // A write that reaches Muse after it left fails on its stdin; `line-process.js` has no
      // listener for that stream, so it is kept from becoming an uncaught error here.
      child?.stdin?.on?.('error', () => {});
      return child;
    },
    platform: options.platform,
    onFrame: (value) => {
      if (finished) return;
      // Once stopped, only the end of the interrupted turn is read (`pi.rs::stop_settled`).
      if (cancelling) {
        if (value.method === 'turn/completed') finish(cancelledResult());
        return;
      }
      // Nothing may escape: `line-process.js` treats an exception here as a line that was not a frame.
      try {
        answered = true;
        if (protocol.phase === 0) armStartup();
        apply(protocol.receive(value));
      } catch (error) {
        if (error instanceof MuseFailure) fail(error.message);
        else state.readerErrors += 1;
      }
    },
  });

  muse.closed.then(({ error }) => {
    if (finished) return;
    // A stopped run is over whichever way the process ends.
    if (cancelling) {
      finish(cancelledResult());
      return;
    }
    // A program that cannot be started is named; one that leaves early fails with its stderr.
    if (error) finish(result({ error: `Could not start muse: ${error.message}` }));
    else fail('Agent exited before completing its response');
  });

  /** `Protocol::cancel`: Muse is asked to interrupt the turn and has ABORT_GRACE_MS to report it. */
  const cancel = () => {
    if (finished || cancelling) return false;
    cancelling = true;
    interrupt();
    grace = setTimeout(() => finish(cancelledResult()), ABORT_GRACE_MS);
    grace.unref?.();
    return true;
  };

  // The handshake is opened before a Stop that already arrived is acted on, so Muse gets the frames in that order.
  muse.send(protocol.initial());
  armStartup();

  if (options.signal?.aborted) cancel();
  else options.signal?.addEventListener?.('abort', cancel, { once: true });

  if (timeoutMs > 0) {
    deadline = setTimeout(() => {
      if (finished) return;
      cancelling = true;
      interrupt();
      finish(result({ error: `timed out after ${timeoutMs}ms`, timedOut: true }));
    }, timeoutMs);
    deadline.unref?.();
  }

  return {
    state,
    events: stream.events,
    // No raw text to fall back on: a turn that printed nothing is reported, not guessed.
    stdout: () => '',
    cancel,
    steer,
  };
}

export default startMuseTurn;
