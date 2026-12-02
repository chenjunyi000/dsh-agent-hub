/**
 * One prompt turn of Codex through its app-server, as PandaCode runs it.
 *
 * PandaCode never runs a real turn with `codex exec --json`: it starts
 * `codex app-server --enable goals` and speaks JSON-RPC over stdio
 * (`providers.rs` `configure_command`, `Protocol::codex`). One turn is
 *
 *   initialize -> initialized -> thread/start, or thread/goal/get ->
 *   thread/resume -> [model/list...] -> turn/start -> the turn's
 *   notifications -> turn/completed
 *
 * over `src/jsonrpc-stdio.js`, behind the driver interface of
 * `engine-driver.js`. Every piece names the Rust function it was ported from,
 * in `providers.rs`, `providers/goals.rs`, `providers/text_stream.rs`,
 * `providers/host_tools.rs`, `providers/host_inputs.rs`, `providers/limits.rs`
 * and `providers/diagnostics.rs` (pandacode 0.3.100).
 *
 * What differs from the reference, and why:
 *  - PandaCode writes bare frames (`{"id":1,...}`) with fixed ids; the
 *    transport writes JSON-RPC 2.0 and numbers its own requests. The protocol
 *    keeps the reference's ids for its bookkeeping and never sees the wire's.
 *  - PandaCode's window receives `tool` rows carrying a text preview; the
 *    engine takes `tool-start`/`tool-end`. A tool is named as
 *    `engine-events.js` names the same item on stdout (`Bash`, `Edit`,
 *    `WebSearch`, `TodoWrite`, `mcp__<server>__<tool>`), and its input is the
 *    reference's preview in the JSON shape that reader uses.
 *  - Requests Codex sends (approvals, user input, client-side tools) wait for
 *    the window in PandaCode; here they go to `options.handleRequest`.
 */
import { moodboardImage } from './moodboard-tools.js';
import { spawn as nodeSpawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { openJsonRpcProcess, RpcError } from './jsonrpc-stdio.js';
import { visitTomlKeys } from './toml-config.js';
import { childEnvValue, mergeChildEnv } from './child-env.js';
import { VERSION } from './version.js';

/* ------------------------------------------------------------------ limits */

const TOOL_INPUT_LIMIT = 4096;
const TOOL_OUTPUT_LIMIT = 8192;
const TOOL_CACHE_LIMIT = 64;
const CHILD_RESPONSE_LIMIT = 256 * 1024;
const CHILD_STATUSES = new Map([
  ...['running', 'pendingInit', 'pending', 'started'].map((status) => [status, 'running']),
  ...['waiting', 'paused'].map((status) => [status, 'waiting']),
  ...['completed', 'success', 'done'].map((status) => [status, 'completed']),
  ...['failed', 'errored', 'error', 'notFound', 'timeout', 'timed_out', 'systemError'].map((status) => [status, 'failed']),
  ...['stopped', 'shutdown', 'interrupted', 'killed', 'cancelled', 'canceled', 'notLoaded'].map((status) => [status, 'stopped']),
]);
const TEXT_CACHE_LIMIT = 128;
const PREVIEW_TRUNCATED = '\n[Preview truncated]';
const STDERR_LIMIT = 16 * 1024;
const STDOUT_KEEP_BYTES = 2 * 1024 * 1024;
const STARTUP_STEP_MS = 120_000;
const STARTUP_LIMIT_MS = 300_000;
const FINISH_GRACE_MS = 1000;
const STOP_GRACE_MS = 3000;
/** How long the app-server may take to return a native thread before the turn fails with a diagnosis. */
const STARTUP_SESSION_MS = 20_000;
/** How long an open turn may go without assistant text, reasoning or tool activity. */
const FIRST_OUTPUT_MS = 60_000;
/** The maximum text one forwarded diagnostic event carries, and how much of it is kept for failure messages. */
const DIAGNOSTIC_LIMIT = 2048;
const DIAGNOSTIC_KEEP = 16 * 1024;

/** `command_operations.rs::fast_tier_with`: Fast is an advertised catalog tier. */
export function codexFastTier(model) {
  const tiers = Array.isArray(model?.serviceTiers) ? model.serviceTiers : [];
  const tier = tiers.find((row) => row?.id === 'fast' || field(row, 'name').toLowerCase() === 'fast');
  const id = field(tier, 'id');
  return id && byteLength(id) <= 128 && !/\p{Cc}/u.test(id) ? id : null;
}
const INTERRUPT_RPC_ID = 900;
const GOAL_RPC_TIMEOUT_MS = 30_000;
const GOAL_IDLE_TIMEOUT_MS = 60_000;
const GOAL_STOP_TIMEOUT_MS = 5_000;
const GOAL_RPC_FIRST_ID = 10_000;
const MAX_PENDING_GOALS = 16;
const MODEL_PAGE_LIMIT = 10;
const BACKGROUND_JOB_LIMIT = 100;
const BACKGROUND_JOB_ID = /^[a-f0-9]{64}$/;
/** `steering.rs` `CODEX_STEER_IDS`: request ids of `turn/steer`, clear of startup ids, cancel (900) and goals (`GOAL_RPC_FIRST_ID` up). */
const CODEX_STEER_IDS = 2 ** 40;
/** `steering.rs` `MAX_STEERS`: the steers one run may have waiting. */
const MAX_STEERS = 16;
/** `crate::MESSAGE_LIMIT`: the bytes one steering message may take. */
const STEER_LIMIT = 16 * 1024 * 1024;
const MAX_SAFE = Number.MAX_SAFE_INTEGER;

/** `providers.rs` `CODEX_NO_THREAD_LIMIT`: the old name on purpose, 0.144 and older refuse the new one. */
export const CODEX_NO_THREAD_LIMIT = 'agents.max_threads=1024';

const CLIENT_INFO = Object.freeze({ name: 'dsh-agent-deck', title: 'DSH Agent Deck', version: VERSION });

/* ------------------------------------------------------------------ values */

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** `providers.rs` `field`: a string field, or '' for anything else. */
function field(value, key) {
  return isRecord(value) && typeof value[key] === 'string' ? value[key] : '';
}

/** A JSON number that is a whole `u64`, or null (`serde_json::Value::as_u64`). */
function unsigned(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * The native thread of a `thread/start` (or `thread/resume`) result. Codex
 * 0.169 wraps it as `{ thread: { id, sessionId } }`; older and intermediate
 * versions also used a top-level `threadId`/`sessionId`, so every shape is read
 * rather than failing a turn over it.
 */
function threadIdOf(result) {
  if (!isRecord(result)) return '';
  const thread = isRecord(result.thread) ? result.thread : {};
  return field(thread, 'id') || field(result, 'threadId') || field(result, 'sessionId')
    || field(thread, 'sessionId') || field(result, 'id');
}

/** The turn id of a response or notification: `{ turn: { id } }`, `{ turnId }`, or `{ id }` inside a turn. */
function turnIdOf(params) {
  if (!isRecord(params)) return '';
  return field(params.turn, 'id') || field(params, 'turnId') || field(params, 'id');
}

/** `providers.rs` `short`: the first 4000 characters. */
function short(value) {
  return Array.from(value).slice(0, 4000).join('');
}

function messageOf(error) {
  return typeof error?.message === 'string' ? error.message : String(error);
}

/** What `receive` returns where the reference returns `Err(String)`. */
export class ProtocolError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ProtocolError';
  }
}

/* --------------------------------------------------------- bounded previews */

const utf8 = new TextEncoder();
const utf8Decode = new TextDecoder();
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

function byteLength(text) {
  return utf8.encode(text).length;
}

/** The length of the valid UTF-8 prefix of `bytes` (what `str::from_utf8` reports). */
function validUpTo(bytes) {
  if (bytes.length === 0) return 0;
  let start = bytes.length - 1;
  while (start > 0 && (bytes[start] & 0xc0) === 0x80) start -= 1;
  const width = bytes[start] >= 0xf0 ? 4 : bytes[start] >= 0xe0 ? 3 : bytes[start] >= 0xc0 ? 2 : 1;
  return start + width > bytes.length ? start : bytes.length;
}

/** `providers.rs` `Preview`: a string assembled under a byte limit. */
class Preview {
  constructor(limit) {
    this.limit = limit;
    this.parts = [];
    this.size = 0;
    this.truncated = false;
  }

  text(value) {
    if (this.truncated || typeof value !== 'string') return;
    const bytes = utf8.encode(value);
    const count = Math.min(bytes.length, Math.max(0, this.limit - this.size));
    if (count > 0) {
      this.parts.push(bytes.subarray(0, count));
      this.size += count;
    }
    if (count !== bytes.length) this.truncated = true;
  }

  /** Cut back to leave room for the marker, then back off to a character boundary. */
  finish() {
    let bytes = Buffer.concat(this.parts);
    if (this.truncated) bytes = bytes.subarray(0, Math.max(0, this.limit - byteLength(PREVIEW_TRUNCATED)));
    bytes = bytes.subarray(0, validUpTo(bytes));
    return `${utf8Decode.decode(bytes)}${this.truncated ? PREVIEW_TRUNCATED : ''}`;
  }
}

function preview(parts, limit) {
  const out = new Preview(limit);
  for (const part of parts) out.text(part);
  return out.finish();
}

function limited(value, limit) {
  return preview([value], limit);
}

function appendPreview(target, fragment, limit) {
  if (target.endsWith(PREVIEW_TRUNCATED)) return target;
  return preview([target, fragment], limit);
}

/** serde_json writes a map by key (no `preserve_order`), after the keys a tool input leads with. */
const TOOL_INPUT_FIRST = ['command', 'file_path', 'path', 'pattern', 'query', 'url', 'description'];

function byBytes(a, b) {
  const left = utf8.encode(a);
  const right = utf8.encode(b);
  const count = Math.min(left.length, right.length);
  for (let i = 0; i < count; i += 1) if (left[i] !== right[i]) return left[i] - right[i];
  return left.length - right.length;
}

function orderedKeys(value, lead = []) {
  const keys = Object.keys(value);
  const sorted = keys.slice().sort(byBytes);
  return [...lead.filter((key) => keys.includes(key)), ...sorted.filter((key) => !lead.includes(key))];
}

function remap(value, lead, project) {
  if (Array.isArray(value)) return value.map((item) => remap(item, lead, project));
  if (!isRecord(value)) return value;
  const copy = project(value);
  // A projection may replace the whole value by a line of text.
  if (!isRecord(copy)) return copy;
  return Object.fromEntries(orderedKeys(copy, lead).map((key) => [key, remap(copy[key], lead, project)]));
}

/** `providers.rs` `preview_json`: a string as itself, anything else as pretty JSON. */
function previewJson(value, limit) {
  if (typeof value === 'string') return limited(value, limit);
  if (value === null || value === undefined) return '';
  const sorted = Array.isArray(value) ? value : remap(value, TOOL_INPUT_FIRST, (item) => item);
  return preview([JSON.stringify(sorted, null, 2)], limit);
}

const OPAQUE_TYPES = new Set(['image', 'inputImage', 'image_url', 'audio', 'inputAudio', 'video', 'document']);
const OPAQUE_KEYS = new Set(['_meta', 'blob', 'base64']);
const OPAQUE_TEXT = '[Non-text content omitted]';

/** `providers.rs` `ToolOutput`: text and data stay, binary resources and opaque metadata do not. */
function toolOutput(value) {
  if (typeof value === 'string') {
    return value.startsWith('data:image/') || value.startsWith('data:audio/') ? OPAQUE_TEXT : value;
  }
  return remap(value, [], (item) => (
    OPAQUE_TYPES.has(field(item, 'type'))
      ? OPAQUE_TEXT
      : Object.fromEntries(Object.entries(item).filter(([key]) => !OPAQUE_KEYS.has(key)))
  ));
}

/** `providers.rs` `output_json`. */
function outputJson(value, limit) {
  if (value === null || value === undefined) return preview(['null'], limit);
  return preview([JSON.stringify(toolOutput(value), null, 2)], limit);
}

/** `providers.rs` `content_preview`: the text of a tool result's `content` blocks. */
function contentPreview(value, limit) {
  const out = new Preview(limit);
  const walk = (item, depth) => {
    if (out.truncated) return;
    if (depth > 8) {
      out.text('[Nested content omitted]');
    } else if (typeof item === 'string') {
      out.text(item);
    } else if (Array.isArray(item)) {
      item.slice(0, 128).forEach((entry, index) => {
        if (index > 0) out.text('\n');
        walk(entry, depth + 1);
      });
      if (item.length > 128) out.truncated = true;
    } else if (isRecord(item)) {
      switch (field(item, 'type')) {
        case 'text':
        case 'inputText':
          out.text(field(item, 'text'));
          break;
        case 'content':
          walk(item.content, depth + 1);
          break;
        case 'resource':
          out.text(typeof item.resource?.text === 'string' ? field(item.resource, 'text') : '[Binary resource omitted]');
          break;
        case 'resource_link':
          out.text(field(item, 'name'));
          out.text('\n');
          out.text(field(item, 'uri'));
          break;
        case 'diff':
          out.text(field(item, 'path'));
          out.text('\n--- Before\n');
          out.text(field(item, 'oldText'));
          out.text('\n+++ After\n');
          out.text(field(item, 'newText'));
          break;
        case 'terminal':
          out.text('Terminal: ');
          out.text(field(item, 'terminalId'));
          out.text(' (output not supplied)');
          break;
        default:
          out.text(OPAQUE_TEXT);
      }
    }
  };
  walk(value, 0);
  return out.finish();
}

/* -------------------------------------------------- the launch (argv) */

const THREAD_LIMIT_KEYS = new Set(['max_concurrent_threads_per_session', 'max_threads']);

// Only the [agents] table supplies a thread limit. Invalid config is still
// reported by Codex itself, so the launcher continues to treat it as unset.
function tomlLimitsThreads(text) {
  let configured = false;
  visitTomlKeys(text, (parts, kind) => {
    if (kind === 'value' && parts.length === 2 && parts[0] === 'agents' && THREAD_LIMIT_KEYS.has(parts[1])) configured = true;
  });
  return configured;
}

/** `agent_usage_providers.rs` `home`: the user's home directory, by the names the platform uses. */
function homeDirectory(env, platform) {
  const names = platform === 'win32' ? ['USERPROFILE', 'HOME'] : ['HOME', 'USERPROFILE'];
  for (const name of names) {
    const value = childEnvValue(env, name, platform);
    if (typeof value === 'string' && value.length > 0 && path.isAbsolute(value)) return value;
  }
  return null;
}

/**
 * codexAppServerArgs({ configDir, cwd, env, platform, readFileSync })
 * -> the argv of the `"codex"` branch of `configure_command`:
 * `app-server --enable goals`, and `-c agents.max_threads=1024` unless the
 * user's own config sets the limit (`codex_user_limits_threads`: the home
 * this launch uses, then the project's `.codex`). Their choice stands.
 */
export function codexAppServerArgs({
  configDir = null,
  cwd = null,
  env = process.env,
  platform = process.platform,
  readFileSync = fs.readFileSync,
} = {}) {
  const args = ['app-server', '--enable', 'goals'];
  const configuredHome = childEnvValue(env, 'CODEX_HOME', platform);
  const home = (typeof configDir === 'string' && configDir.length > 0 ? configDir : null)
    ?? (typeof configuredHome === 'string' && configuredHome.length > 0 ? configuredHome : null)
    ?? (homeDirectory(env, platform) ? path.join(homeDirectory(env, platform), '.codex') : null);
  const dirs = home === null ? [] : [home];
  if (typeof cwd === 'string' && cwd.length > 0) dirs.push(path.join(cwd, '.codex'));
  const limitedThreads = dirs.some((dir) => {
    let text;
    try {
      text = readFileSync(path.join(dir, 'config.toml'), 'utf8');
    } catch {
      return false;
    }
    if (typeof text !== 'string') return false;
    try {
      return tomlLimitsThreads(text);
    } catch {
      return false;
    }
  });
  if (!limitedThreads) args.push('-c', CODEX_NO_THREAD_LIMIT);
  return args;
}

/* --------------------------------------------------------- permissions */

const REVIEW_UNSUPPORTED = 'Approve for me needs Claude Code\'s auto mode; this harness has no agent-reviewed approvals. Choose another access mode.';

/** sandbox, approval policy, reviewer: `Protocol::codex_permissions`. `ask` is the default branch. */
const PERMISSION_MODES = Object.freeze({
  ask: ['workspace-write', 'on-request', 'user'],
  auto: ['workspace-write', 'on-request', 'auto_review'],
  plan: ['read-only', 'never', 'user'],
  full: ['danger-full-access', 'never', 'user'],
});

const SANDBOX_MODES = Object.freeze({ 'read-only': 'plan', 'workspace-write': 'ask', 'danger-full-access': 'full' });

/**
 * The PandaCode mode for the driver's `sandbox`: a DSH sandbox mode as
 * `engine.js` `turnPermissions` maps it, a PandaCode mode as itself. Anything
 * else, an unreadable mode included, is read-only.
 */
function codexPermissionMode(sandbox) {
  // `review` stays itself, so that `codexPermissions` refuses it as the reference does.
  if (sandbox === 'review' || Object.hasOwn(PERMISSION_MODES, sandbox)) return sandbox;
  if (sandbox === 'default') return 'ask';
  return Object.hasOwn(SANDBOX_MODES, sandbox) ? SANDBOX_MODES[sandbox] : 'plan';
}

/**
 * codexPermissions(mode, { turn, cwd }) -> the policy params of a thread or a turn.
 *
 * `turn` (the default) is what `turn/start` sends, every turn: a `sandboxPolicy`
 * that revokes an earlier full-access setting. Otherwise it is what
 * `thread/start` and `thread/resume` send: the sandbox by name. A mode Codex
 * cannot hold (`review`) is refused, as `review_supported` refuses it.
 */
export function codexPermissions(mode, { turn = true, cwd = null } = {}) {
  // `default` takes the reference's catch-all branch, which is `ask`.
  const sandbox = PERMISSION_MODES[mode] ?? (mode === 'default' ? PERMISSION_MODES.ask : null);
  if (!sandbox) throw new Error(mode === 'review' ? REVIEW_UNSUPPORTED : 'Unknown permission mode');
  const params = { approvalPolicy: sandbox[1], approvalsReviewer: sandbox[2] };
  if (turn) {
    params.sandboxPolicy = sandbox[0] === 'danger-full-access' ? { type: 'dangerFullAccess' }
      : sandbox[0] === 'read-only' ? { type: 'readOnly', networkAccess: false }
        : {
          type: 'workspaceWrite',
          writableRoots: [cwd],
          networkAccess: false,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false,
        };
  } else {
    params.sandbox = sandbox[0];
  }
  return params;
}

/** codexSandboxPolicy(mode, cwd): what `turn/start` sends for one of PandaCode's permission modes. */
export function codexSandboxPolicy(mode, cwd = null) {
  return codexPermissions(mode, { turn: true, cwd });
}

/** `providers.rs` `validate_reasoning_effort` for codex: the schema permits catalog-defined effort ids. */
function validateCodexEffort(effort) {
  if (effort === null) return;
  if (effort.length === 0 || byteLength(effort) > 64 || !/^[A-Za-z0-9_-]+$/.test(effort)) {
    throw new Error('Unsupported reasoning effort for this provider');
  }
}

/** `providers.rs` `valid_model_id`. */
function validModelId(id) {
  return typeof id === 'string' && id.length > 0 && byteLength(id) <= 200 && !CONTROL.test(id);
}

/* ---------------------------------------------------------- structured input */

const INPUT_PAYLOAD_LIMIT = 32 * 1024;
const INPUT_TEXT_LIMIT = 4096;
const INPUT_LABEL_LIMIT = 256;
const INPUT_FIELD_LIMIT = 20;
const UNSUPPORTED_FIELD_IDS = new Set(['__proto__', 'prototype', 'constructor']);

/** `host_inputs.rs` `text`: a string within a byte limit. */
function inputText(value, limit, nonempty = false) {
  if (typeof value !== 'string' || value.length > limit || byteLength(value) > limit || (nonempty && value.length === 0)) {
    throw new ProtocolError('Structured input contains an invalid or oversized text field');
  }
  return value;
}

/** `host_inputs.rs` `budget`. */
function inputBudget(value) {
  if (byteLength(JSON.stringify(value)) > INPUT_PAYLOAD_LIMIT) {
    throw new ProtocolError('Structured input exceeds the size limit');
  }
}

function inputFlag(value) {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw new ProtocolError('Structured input contains an invalid boolean flag');
  return value;
}

/** `host_inputs.rs` `questions`: one to three questions, each with an id, a prompt and up to twenty options. */
function normalizeQuestions(params) {
  const questions = Array.isArray(params.questions) && params.questions.length >= 1 && params.questions.length <= 3
    ? params.questions
    : null;
  if (!questions) throw new ProtocolError('Structured input supports one to three questions');
  const ids = new Set();
  return questions.map((entry) => {
    const question = isRecord(entry) ? entry : {};
    const id = inputText(question.id, 128, true);
    if (UNSUPPORTED_FIELD_IDS.has(id) || CONTROL.test(id)) {
      throw new ProtocolError('Structured input contains an unsupported field ID');
    }
    if (ids.has(id)) throw new ProtocolError('Structured input contains duplicate question IDs');
    ids.add(id);
    let options = null;
    if (question.options !== undefined && question.options !== null) {
      if (!Array.isArray(question.options) || question.options.length > INPUT_FIELD_LIMIT) {
        throw new ProtocolError('Structured input has too many or invalid options');
      }
      const labels = new Set();
      options = question.options.map((choice) => {
        const option = isRecord(choice) ? choice : {};
        const label = inputText(option.label, INPUT_LABEL_LIMIT, true);
        if (labels.has(label)) throw new ProtocolError('Structured input contains duplicate option labels');
        labels.add(label);
        return { label, description: inputText(option.description, 1024) };
      });
    }
    return {
      id,
      header: inputText(question.header, 128),
      question: inputText(question.question, INPUT_TEXT_LIMIT, true),
      isOther: inputFlag(question.isOther),
      isSecret: inputFlag(question.isSecret),
      options,
    };
  });
}

/**
 * `host_inputs.rs` `normalize` for `mcpServer/elicitation/request`: a form or
 * a URL to confirm. The form's field constraints are not read here; the
 * answerer owns them.
 */
function normalizeElicitation(params) {
  const message = inputText(params.message, INPUT_TEXT_LIMIT);
  const mode = typeof params.mode === 'string' ? params.mode : '';
  if (mode === 'form' || mode === 'openai/form' || mode === 'openaiForm') {
    const schema = isRecord(params.requestedSchema) ? params.requestedSchema : null;
    if (!schema) throw new ProtocolError('Structured input must be an object');
    if (schema.type !== 'object') throw new ProtocolError('Only simple object forms are supported');
    if (!isRecord(schema.properties)) throw new ProtocolError('Structured input must be an object');
    if (Object.keys(schema.properties).length > INPUT_FIELD_LIMIT) {
      throw new ProtocolError('Forms support at most twenty fields');
    }
    return { kind: 'form', message, schema };
  }
  if (mode === 'url') {
    const url = inputText(params.url, INPUT_TEXT_LIMIT, true);
    let parsed = null;
    try {
      parsed = new URL(url);
    } catch {
      throw new ProtocolError('The confirmation URL is invalid');
    }
    if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.host || parsed.username || parsed.password
      || /\s|\\/u.test(url) || CONTROL.test(url)) {
      throw new ProtocolError('Confirmation URLs must use HTTP(S) without credentials');
    }
    return { kind: 'url', message, url };
  }
  throw new ProtocolError('This elicitation mode is not supported');
}

/** `host_inputs.rs` `answer`: the result the app-server expects, once the response has been checked. */
function answerInput(data, response) {
  inputBudget(response);
  if (!isRecord(response)) throw new ProtocolError('Structured input must be an object');
  if (data.kind === 'questions') {
    if (Object.keys(response).some((key) => key !== 'answers')) {
      throw new ProtocolError('Structured input uses an unsupported field or schema constraint');
    }
    const answers = isRecord(response.answers) ? Object.entries(response.answers) : null;
    if (!answers) throw new ProtocolError('Structured input must be an object');
    if (answers.length > 0 && answers.length !== data.questions.length) {
      throw new ProtocolError('Answer every question or cancel the request');
    }
    const output = answers.map(([id, value]) => {
      const question = data.questions.find((item) => item.id === id);
      if (!question) throw new ProtocolError('Response contains an unknown question ID');
      if (!Array.isArray(value) || value.length !== 1) {
        throw new ProtocolError('Each question requires exactly one answer');
      }
      const answer = inputText(value[0], INPUT_TEXT_LIMIT, true);
      const options = Array.isArray(question.options) ? question.options : [];
      if (question.isOther !== true && options.length > 0 && !options.some((option) => option.label === answer)) {
        throw new ProtocolError('Response contains an option that was not offered');
      }
      return [id, { answers: [answer] }];
    });
    const answered = { answers: Object.fromEntries(output) };
    inputBudget(answered);
    return answered;
  }
  if (Object.keys(response).some((key) => key !== 'action' && key !== 'content')) {
    throw new ProtocolError('Structured input uses an unsupported field or schema constraint');
  }
  const action = typeof response.action === 'string' && ['accept', 'decline', 'cancel'].includes(response.action)
    ? response.action
    : null;
  if (!action) throw new ProtocolError('Choose accept, decline, or cancel');
  let content = null;
  if (action === 'accept' && data.kind === 'form') {
    if (!isRecord(response.content)) throw new ProtocolError('Structured input must be an object');
    content = response.content;
  }
  const decided = { action, content, _meta: null };
  inputBudget(decided);
  return decided;
}

/* -------------------------------------------------------------- diagnostics */

const CREDENTIAL_NAMES = [
  'api_key', 'apikey', 'api-key', 'access_token', 'refresh_token', 'client_secret', 'password', 'authorization', 'auth_token',
];

/** `diagnostics.rs` `clean`: no escape sequences or control characters, and no credential line. */
function cleanDiagnostic(text) {
  let plain = '';
  let escape = false;
  for (const ch of text) {
    if (escape) {
      if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z')) escape = false;
    } else if (ch === '\u001b') {
      escape = true;
    } else if (!CONTROL.test(ch) || ch === '\n' || ch === '\t') {
      plain += ch;
    }
  }
  return plain.split('\n').map((line) => {
    const lower = line.toLowerCase();
    const named = CREDENTIAL_NAMES.some((name) => lower.includes(name));
    return lower.includes('bearer ') || (named && (lower.includes('=') || lower.includes(':')))
      ? '[Credential detail omitted]'
      : line;
  }).join('\n');
}

/** `diagnostics.rs` `tail`: the last `limit` characters, marked when cut. */
function tail(text, limit) {
  const chars = Array.from(text);
  if (chars.length <= limit) return text;
  return `…${chars.slice(chars.length - limit).join('')}`;
}

/**
 * The home directories of this launch, longest first: forwarded app-server
 * output names the config and session files it is using, and those paths carry
 * the account name. They are shown as `~`, as the end-to-end tooling does.
 */
function diagnosticHomes() {
  const homes = new Set();
  for (const name of ['USERPROFILE', 'HOME', 'CODEX_HOME']) {
    const value = process.env[name];
    if (typeof value === 'string' && path.isAbsolute(value)) homes.add(value.replace(/[\\/]+$/, ''));
  }
  const own = homeDirectory(process.env, process.platform);
  if (own) homes.add(own.replace(/[\\/]+$/, ''));
  return [...homes].filter((home) => home.length > 1).sort((a, b) => b.length - a.length);
}

const DIAGNOSTIC_SECRETS = [
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[redacted-jwt]'],
  [/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{12,}/g, '[redacted-key]'],
  [/\bAIza[0-9A-Za-z_-]{20,}/g, '[redacted-key]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{8,}/g, '[redacted-token]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer ***'],
  [/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|secret)\s*[:=]\s*(["']?)[^\s"',;]{4,}\2/gi, '$1=***'],
  [/\bhttps?:\/\/[^/\s:@]+:[^/\s@]+@/gi, 'https://***@'],
];

/** App-server output as it may be shown: no escapes, no credentials, no home path, bounded. */
function redactDiagnostic(value) {
  let text = cleanDiagnostic(String(value ?? '')).replace(/\r\n/g, '\n');
  for (const home of diagnosticHomes()) text = text.split(home).join('~');
  for (const [pattern, replacement] of DIAGNOSTIC_SECRETS) text = text.replace(pattern, replacement);
  return text;
}

function clipText(value, limit = DIAGNOSTIC_LIMIT) {
  const chars = Array.from(value);
  return chars.length <= limit ? value : `${chars.slice(0, Math.max(0, limit - 1)).join('')}…`;
}

/** `diagnostics.rs` `failure`: the error, the cause stderr names, and the end of stderr. */
function diagnosticsFailure(error, diagnostic) {
  const cleanError = cleanDiagnostic(error);
  const cleanStderr = cleanDiagnostic(diagnostic);
  const lines = cleanStderr.split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
  const isCause = (line) => {
    const lower = line.toLowerCase();
    return !lower.includes('warning') && !lower.startsWith('at ') && !lower.startsWith('file ')
      && ['error', 'exception', 'failed', 'fatal'].some((word) => lower.includes(word));
  };
  const cause = lines.reverse().find(isCause) ?? null;
  let result = Array.from(cleanError.trim()).slice(0, 1200).join('');
  if (cause !== null && !cleanError.includes(cause)) result += `\n${tail(cause, 800)}`;
  const details = tail(cleanStderr.trim(), 2400);
  if (details.length > 0 && details !== result && details !== cause) result += `\nDetails:\n${details}`;
  return result;
}

/* ------------------------------------------------------------- text streams */

/**
 * `providers/text_stream.rs` `TextStreams`: a completed snapshot adds only
 * what the deltas did not stream. The reference keeps a digest of each
 * message; the streamed text itself is kept here, which compares exactly.
 */
function createTextStreams(limit = null) {
  const messages = new Map(); // message id -> the text streamed so far, and its phase
  let activeId = null;
  const entry = (id, phase) => {
    const key = limited(id || 'anonymous', 256);
    let message = messages.get(key);
    if (!message) {
      if (messages.size >= TEXT_CACHE_LIMIT) messages.delete(messages.keys().next().value);
      message = { text: '', phase: null };
      messages.set(key, message);
    }
    if (phase) message.phase = limited(phase, 64);
    return message;
  };
  const delta = (id, phase, text) => {
    if (text.length === 0) return null;
    const key = limited(id || 'anonymous', 256);
    const message = entry(id, phase);
    // A new message, or a return to an earlier one, would open with `message_start`.
    const boundary = message.text.length === 0 || activeId !== key;
    message.text = limit === null ? message.text + text : limited(message.text + text, limit);
    activeId = key;
    return { boundary, text };
  };
  return {
    rememberPhase: (id, phase) => entry(id, phase),
    delta,
    snapshot(id, phase, text) {
      if (text.length === 0) return null;
      const message = entry(id, phase);
      // A changed snapshot is not an append: keep what was emitted rather than splice other text in.
      if (!text.startsWith(message.text)) return null;
      return delta(id, phase, text.slice(message.text.length));
    },
  };
}

/* ------------------------------------------------------------------ protocol */

const APPROVAL_METHODS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
]);
const GOAL_STATUSES = new Set(['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete']);
const TOOL_NAMES = { webSearch: 'WebSearch', todoList: 'TodoWrite' };

/** The engine's buckets for an app-server token-usage snapshot, as `engine-events.js` `codexUsage` reads the exec one. */
function usageBuckets(usage) {
  const source = isRecord(usage.total) && (unsigned(usage.total.inputTokens) !== null || unsigned(usage.total.outputTokens) !== null)
    ? usage.total
    : isRecord(usage.last) ? usage.last : {};
  const input = unsigned(source.inputTokens) ?? 0;
  const cached = unsigned(source.cachedInputTokens) ?? 0;
  const output = unsigned(source.outputTokens) ?? 0;
  return {
    inputTokens: Math.max(0, input - cached),
    outputTokens: output,
    cacheReadTokens: cached,
    totalTokens: input + output,
  };
}

/** `goal_state.rs` `GoalState`: what `thread/goal/get` reports; anything else is an invalid snapshot. */
export function readGoalState(value, threadId) {
  const goal = isRecord(value) ? value : null;
  const budget = goal === null || goal.tokenBudget === undefined || goal.tokenBudget === null
    ? null
    : unsigned(goal.tokenBudget);
  const valid = goal !== null
    && typeof goal.threadId === 'string' && typeof goal.objective === 'string' && typeof goal.status === 'string'
    && unsigned(goal.tokensUsed) !== null && unsigned(goal.timeUsedSeconds) !== null
    && Number.isSafeInteger(goal.createdAt) && Number.isSafeInteger(goal.updatedAt)
    && (goal.tokenBudget === undefined || goal.tokenBudget === null || budget !== null)
    && goal.threadId.length > 0 && byteLength(goal.threadId) <= 200
    && goal.objective.trim().length > 0 && byteLength(goal.objective) <= 32 * 1024
    && GOAL_STATUSES.has(goal.status)
    && (budget === null || (budget > 0 && budget <= MAX_SAFE));
  if (!valid || goal.threadId !== threadId) throw new ProtocolError('Codex returned an invalid goal snapshot');
  const { objective, status, tokensUsed, timeUsedSeconds, createdAt, updatedAt } = goal;
  return { threadId, objective, status, tokensUsed, timeUsedSeconds, createdAt, updatedAt, tokenBudget: budget };
}

export function codexSlashCommand(body) {
  const [command, args = ''] = body.trim().match(/^(\S+)([\s\S]*)$/)?.slice(1) ?? [];
  return ['/compact', '/review', '/goal'].includes(command) ? { command, args: args.trim() } : null;
}

/** `providers.rs::codex_prompt` and `providers/goals.rs`: attachment and argument checks for native commands. */
export function codexCommandError({ command, args }, hasImages) {
  if (hasImages) return command === '/goal' ? 'Goal controls cannot include attachments or skills. Add these in a separate message.'
    : 'Codex /compact and /review do not accept screenshot attachments. Remove the screenshots or send a regular message.';
  return command === '/compact' && args ? 'Codex /compact does not accept arguments.' : null;
}

/** `goals.rs` `goal_params`: native goal mutations never submit a model prompt. */
function goalOperation(args, threadId) {
  const params = { threadId };
  if (args === '') return { method: 'thread/goal/get', params };
  if (args === 'clear') return { method: 'thread/goal/clear', params };
  if (args === 'pause' || args === 'resume') {
    params.status = args === 'pause' ? 'paused' : 'active';
  } else {
    const input = args.startsWith('set ') ? args.slice(4) : args;
    const budgetArg = input.match(/^--tokens=(\d+)\s+([\s\S]+)$/);
    return setGoalOperation(threadId, budgetArg?.[2] ?? input, budgetArg ? Number(budgetArg[1]) : null);
  }
  return { method: 'thread/goal/set', params };
}

function setGoalOperation(threadId, objective, tokenBudget = null) {
  const name = typeof objective === 'string' ? objective.trim() : '';
  if (!name || byteLength(name) > 32 * 1024) throw new ProtocolError('Enter a goal between 1 and 32,768 bytes.');
  if (tokenBudget !== null && (!Number.isSafeInteger(tokenBudget) || tokenBudget <= 0)) {
    throw new ProtocolError('A goal token budget must be a positive whole number.');
  }
  return { method: 'thread/goal/set', params: { threadId, status: 'active', objective: name, tokenBudget } };
}

/** Codex protocol state, its incoming frames, and the operations that write frames. */
export function createCodexProtocol(config = {}, out = {}) {
  const effort = typeof config.effort === 'string' && config.effort.length > 0 ? config.effort : null;
  const model = field(config, 'model');
  let prompt = typeof config.prompt === 'string' ? config.prompt : '';
  let skill = config.skill ?? null;
  const nativeCommand = skill === null && codexSlashCommand(prompt);
  // The stored images of the prompt, ahead of its text (`prompt_content`).
  const images = Array.isArray(config.images) ? config.images.filter(isRecord) : [];
  const settings = isRecord(config.codexSettings) ? config.codexSettings : {};
  const cwd = typeof config.cwd === 'string' && config.cwd.length > 0 ? config.cwd : process.cwd();
  const mode = PERMISSION_MODES[config.mode] ? config.mode : 'ask';
  const clock = typeof config.now === 'function' ? config.now : () => performance.now();
  const pending = new Map(); // approval request id -> the frame that asked
  const inputs = new Map(); // input request id -> { id, method, data }
  const backgroundJobKey = randomBytes(32);
  const goals = {
    state: null,
    turnRunning: false,
    stopping: false,
    resolvedEffort: null,
    pending: new Map(), // rpc id -> { purpose, deadline }
    nextId: GOAL_RPC_FIRST_ID,
    modelPages: 0,
    modelCursors: new Set(),
    idleDeadline: null,
    stopDeadline: null,
  };
  let sequence = 0;
  let target = null;
  let openingInput = 'unsent';
  let observedTurnActivity = false;
  let sessionEmitted = false;
  const hostTools = new Set();
  const permissions = (turn) => codexPermissions(mode, { turn, cwd });
  const emit = (event) => {
    target.events.push(event);
    out.event?.(event);
  };
  const step = () => ({ events: [], write: [], done: false, failure: null });

  /* ---------------------------------------------------------------- steering */

  /**
   * `steering.rs` `Steers`: `live` was taken into the running turn and waits
   * for Codex to echo it, `held` waits for the next turn of this thread;
   * `turnOver` is set when the turn ended while a `turn/steer` was unanswered.
   */
  const steers = { held: [], live: [], turnOver: false };
  /** Unanswered `turn/steer` requests, by request id. */
  const steerRequests = new Map();
  let steerRequest = 0;

  /** A step built outside `receive`: its events go out the same way. */
  const standalone = (run) => {
    const into = step();
    target = into;
    try {
      run(into);
    } finally {
      target = null;
    }
    return into;
  };

  /** `steering.rs` `steer_event`. */
  const steerEvent = (id, body, status, mode) => ({ type: 'steer', id, text: body, status, mode });

  /** `steering.rs` `accept`: the steer is reported and kept until Codex takes it. */
  function acceptSteer(id, body, mode, into) {
    emit(steerEvent(id, body, 'pending', mode));
    (mode === 'live' ? steers.live : steers.held).push({ id, text: body });
  }

  /** `steering.rs` `steers_consumed`: the harness echoed a user message; the live steers it carries are delivered. */
  function steersConsumed(content, into) {
    for (const part of Array.isArray(content) ? content : []) {
      const shown = isRecord(part) && part.type === 'text' && typeof part.text === 'string' ? part.text.trim() : '';
      const index = steers.live.findIndex((entry) => entry.text === shown);
      if (shown === '' || index === -1) continue;
      const [taken] = steers.live.splice(index, 1);
      emit({ ...steerEvent(taken.id, taken.text, 'delivered', 'live'), boundary: true });
    }
  }

  /**
   * `steering.rs` `next_steered_turn` for codex: held steers become the next
   * `turn/start` of this thread, with the images only in the opening prompt.
   *
   * A native `/compact`, `/review` or `/goal` is never joined with other
   * messages: it goes out as its own app-server operation, in order, and the
   * messages after it wait for the next turn boundary. Joining it with text
   * would send it as a model prompt (and `/review` would swallow the text as
   * review instructions).
   */
  function nextSteeredTurn(into) {
    if (steers.held.length === 0) return;
    // A command is one spelling from `codexSlashCommand`; the rest ride as text.
    const isCommand = (entry) => skill === null && codexSlashCommand(entry.text) !== null;
    let count = 1;
    if (!isCommand(steers.held[0])) {
      while (count < steers.held.length && !isCommand(steers.held[count])) count += 1;
    }
    const held = steers.held.slice(0, count);
    into.done = false;
    codexPrompt(into, held.map((entry) => entry.text).join('\n\n'), false);
    // Only what was actually sent leaves the queue: a refused operation is reported by the caller.
    steers.held.splice(0, count);
    for (const entry of held) emit({ ...steerEvent(entry.id, entry.text, 'delivered', 'next-turn'), boundary: true });
  }

  /** `steering.rs::steer_answered`: called after each steer answer; a turn that ended while it was open continues now. */
  function steerAnswered(into) {
    if (steers.turnOver && steerRequests.size === 0) {
      steers.turnOver = false;
      nextSteeredTurn(into);
    }
  }

  /**
   * `steering.rs::codex_steer_response`: Codex answered a `turn/steer`: steered
   * live, or held for the next turn when its turn was over.
   */
  function codexSteerResponse(frame, into) {
    if (typeof frame.id !== 'number') return false;
    const waiting = steerRequests.get(frame.id);
    if (waiting === undefined) return false;
    steerRequests.delete(frame.id);
    acceptSteer(waiting.id, waiting.text, Object.hasOwn(frame, 'result') ? 'live' : 'next-turn', into);
    steerAnswered(into);
    return true;
  }

  /**
   * `steering.rs::steer_turn_end`: a Codex turn ended cleanly. Held steers
   * become the next turn of this session instead of the run finishing, and
   * the run waits for a `turn/steer` Codex has not answered.
   */
  function steerTurnEnd(into) {
    if (!into.done || into.failure !== null) return;
    if (steerRequests.size > 0) {
      into.done = false;
      steers.turnOver = true;
      return;
    }
    nextSteeredTurn(into);
  }

  /**
   * `steering.rs` `steer` for codex: `turn/steer` on the active turn; with no
   * turn to take it (startup, or between turns), held for the next turn of
   * this thread. Returns its step and the mode it was accepted in.
   */
  function codexSteer(id, body) {
    let mode = 'live';
    const into = standalone((stepInto) => {
      // `turn/steer` hands text to the running model turn. A native command has
      // its own app-server operation, so it waits for the next turn boundary
      // instead of reaching the model as ordinary text.
      if ((skill === null && codexSlashCommand(body) !== null)
        || p.remoteId.length === 0 || p.turnId.length === 0) {
        mode = 'next-turn';
        acceptSteer(id, body, mode, stepInto);
        return;
      }
      steerRequest += 1;
      const request = CODEX_STEER_IDS + steerRequest;
      steerRequests.set(request, { id, text: body });
      stepInto.write.push({
        id: request,
        method: 'turn/steer',
        params: { threadId: p.remoteId, expectedTurnId: p.turnId, input: [{ type: 'text', text: body, text_elements: [] }] },
      });
    });
    return { step: into, mode };
  }

  /** `steering.rs::steers_ended`: what the run did not deliver is reported, so the caller keeps it queued. */
  function steersEnded(clean) {
    return standalone((into) => {
      for (const entry of steers.live.splice(0)) emit(steerEvent(entry.id, entry.text, clean ? 'delivered' : 'failed', 'live'));
      for (const entry of steers.held.splice(0)) emit(steerEvent(entry.id, entry.text, 'failed', 'next-turn'));
      // Unanswered requests drop their replies: the caller keeps those messages queued.
      steerRequests.clear();
    });
  }

  /* ------------------------------------------------------------ text and tools */

  function emitText(update) {
    if (update) emit({ type: 'text', text: update.text, ...(update.boundary ? { boundary: true } : {}) });
  }

  /**
   * The thread this turn runs on, reported once. A `thread/started`
   * notification can carry it before the `thread/start` answer (some versions
   * do), and older answers name it at the top level; both are accepted.
   */
  function noteSession(value) {
    const id = typeof value === 'string' ? value : '';
    if (id.length === 0) return false;
    // A child thread must never replace the session this turn runs on.
    if (p.remoteId.length > 0 && p.remoteId !== id) return false;
    p.remoteId = id;
    if (!sessionEmitted) {
      sessionEmitted = true;
      emit({ type: 'session', id });
    }
    return true;
  }

  function thinking(text) {
    if (text.length > 0) emit({ type: 'reasoning', text });
  }

  /** `Protocol::usage`: never a malformed metric, nor an unbounded window. */
  function reportUsage(usage) {
    const used = unsigned(isRecord(usage.last) ? usage.last.totalTokens : undefined);
    const window = unsigned(usage.modelContextWindow);
    if (used === null || used > 1e9 || (window !== null && (window === 0 || window > 1e9))) return;
    out.contextUsage?.(window === null ? null : { usedTokens: used, contextWindow: window });
    const buckets = usageBuckets(usage);
    if (buckets.inputTokens + buckets.outputTokens + buckets.cacheReadTokens === 0) return;
    emit({ type: 'usage', usage: buckets });
  }

  /** `Protocol::tool_update`: one record per item; an unchanged one is not reported twice. */
  function toolUpdate(id, change) {
    if (!id) return;
    const key = limited(id, 256);
    if (!p.tools.has(key)) {
      if (p.tools.size >= TOOL_CACHE_LIMIT) p.tools.delete(p.toolOrder.shift());
      p.toolOrder.push(key);
    }
    const previous = p.tools.get(key);
    const status = change.status ?? previous?.status ?? 'running';
    // A complete item replayed after its result must not reopen the call.
    if (previous && previous.status !== 'running' && status === 'running') return;
    const tool = {
      name: 'Tool', status: 'running', input: '', output: '', engineInput: '{}', engineOutput: null, error: '', open: false,
      closed: false, ...previous,
    };
    if (change.name) tool.name = limited(change.name, 256);
    tool.status = status;
    if (change.input !== null && change.input !== undefined) tool.input = limited(change.input, TOOL_INPUT_LIMIT);
    if (change.output !== null && change.output !== undefined) tool.output = limited(change.output, TOOL_OUTPUT_LIMIT);
    if (change.engineInput !== undefined) tool.engineInput = change.engineInput;
    if (change.engineOutput !== undefined) tool.engineOutput = change.engineOutput;
    if (change.error !== undefined) tool.error = change.error;
    if (previous && previous.name === tool.name && previous.status === tool.status
      && previous.input === tool.input && previous.output === tool.output) return;
    p.tools.set(key, tool);
    if (!tool.open) {
      tool.open = true;
      emit({ type: 'tool-start', callId: key, name: tool.name, input: tool.engineInput });
    }
    if (tool.status !== 'running' && !tool.closed) {
      tool.closed = true;
      emit({
        type: 'tool-end',
        callId: key,
        name: tool.name,
        output: tool.engineOutput ?? tool.output,
        isError: tool.status === 'failed',
        error: tool.status === 'failed' ? tool.error : '',
      });
    }
  }

  /** `Protocol::codex_tool`: the items Codex reports, as the engine's tool calls. */
  function codexTool(item, completed, recordTool = toolUpdate, previousTools = p.tools) {
    const record = isRecord(item) ? item : {};
    const id = field(record, 'id');
    const failed = ['failed', 'declined'].includes(field(record, 'status'))
      || (Number.isInteger(record.exitCode) && record.exitCode !== 0)
      || record.success === false
      || isRecord(record.error);
    const status = failed ? 'failed' : completed || record.status === 'completed' ? 'completed' : 'running';
    const kind = field(record, 'type');
    const error = failed ? (typeof record.error === 'string' ? record.error : field(record.error, 'message')) : '';
    const update = (name, input, output, engineInput, engineOutput) => recordTool(id, {
      name, status, input, output, error, engineInput, engineOutput,
    });
    const itemJson = (limit) => preview([JSON.stringify(record)], limit);
    switch (kind) {
      case 'contextCompaction':
        update(kind, null, completed ? 'Conversation context compacted.' : null, itemJson(TOOL_INPUT_LIMIT));
        break;
      case 'commandExecution': {
        const directory = field(record, 'cwd');
        const command = typeof record.command === 'string' ? record.command : null;
        const input = command === null
          ? null
          : preview([command, ...(directory ? ['\nWorking directory: ', directory] : [])], TOOL_INPUT_LIMIT);
        let output = null;
        if (typeof record.aggregatedOutput === 'string' || typeof record.exitCode === 'number') {
          const code = Number.isInteger(record.exitCode) ? record.exitCode : null;
          const streamed = typeof record.aggregatedOutput === 'string'
            ? record.aggregatedOutput
            : previousTools.get(limited(id, 256))?.output ?? '';
          output = preview([code === null ? '' : `Exit code: ${code}\n`, streamed], TOOL_OUTPUT_LIMIT);
        }
        const args = JSON.stringify({ ...(command === null ? {} : { command }), ...(directory ? { cwd: directory } : {}) });
        update('Bash', input, output, preview([args], TOOL_INPUT_LIMIT));
        break;
      }
      case 'fileChange': {
        if (!Array.isArray(record.changes)) {
          update('Edit', null, null, itemJson(TOOL_INPUT_LIMIT));
          break;
        }
        const input = new Preview(TOOL_INPUT_LIMIT);
        const output = new Preview(TOOL_OUTPUT_LIMIT);
        record.changes.slice(0, 128).forEach((entry, index) => {
          const change = isRecord(entry) ? entry : {};
          if (index > 0) {
            input.text('\n');
            output.text('\n\n');
          }
          input.text(field(change.kind, 'type'));
          input.text(' ');
          input.text(field(change, 'path'));
          if (field(change.kind, 'move_path')) {
            input.text(' → ');
            input.text(field(change.kind, 'move_path'));
          }
          output.text(field(change, 'path'));
          output.text('\n');
          output.text(field(change, 'diff'));
        });
        if (record.changes.length > 128) {
          input.truncated = true;
          output.truncated = true;
        }
        update('Edit', input.finish(), output.finish(), itemJson(TOOL_INPUT_LIMIT));
        break;
      }
      case 'mcpToolCall':
      case 'dynamicToolCall': {
        const namespace = kind === 'mcpToolCall' ? field(record, 'server') : field(record, 'namespace');
        const toolName = field(record, 'tool');
        const name = namespace ? `mcp__${limited(namespace, 128)}__${limited(toolName, 128)}` : limited(toolName, 256);
        const input = record.arguments === undefined || record.arguments === null
          ? null
          : previewJson(record.arguments, TOOL_INPUT_LIMIT);
        let output = null;
        if (isRecord(record.error)) {
          output = limited(field(record.error, 'message'), TOOL_OUTPUT_LIMIT);
        } else if (isRecord(record.result)) {
          output = contentPreview(record.result.content, TOOL_OUTPUT_LIMIT);
          if (record.result.structuredContent !== undefined && record.result.structuredContent !== null) {
            if (output.length > 0) output = appendPreview(output, '\n', TOOL_OUTPUT_LIMIT);
            output = appendPreview(output, outputJson(record.result.structuredContent, TOOL_OUTPUT_LIMIT), TOOL_OUTPUT_LIMIT);
          }
        } else if (Array.isArray(record.contentItems)) {
          output = contentPreview(record.contentItems, TOOL_OUTPUT_LIMIT);
        }
        update(name, input, output, input ?? '{}');
        break;
      }
      default:
        // PandaCode keeps a label for other activities; the engine shows the item, as the stdout reader does.
        update(TOOL_NAMES[kind] ?? (kind || 'Tool'), null, null, itemJson(TOOL_INPUT_LIMIT), previewJson(record, TOOL_OUTPUT_LIMIT));
    }
  }

  /* -------------------------------------------------------------------- goals */

  const goalActive = () => goals.state !== null && goals.state.status === 'active';
  // `goals.rs` `snapshot`: no goal is a valid answer, anything malformed is not.
  const snapshot = (value) => (value === null || value === undefined ? null : readGoalState(value, p.remoteId));

  /** `goals.rs` `goal_request`: a request Codex must acknowledge within RPC_TIMEOUT. */
  function goalRequest(method, params, purpose, into) {
    if (goals.pending.size >= MAX_PENDING_GOALS) {
      throw new ProtocolError('Too many pending Codex operations. Try again shortly.');
    }
    const id = goals.nextId;
    goals.nextId += 1;
    goals.pending.set(id, { purpose, deadline: clock() + GOAL_RPC_TIMEOUT_MS });
    into.write.push({ id, method, params });
  }

  /** `goals.rs` `goal_snapshot`. The `goal` and `status` rows are for PandaCode's goal panel. */
  function goalSnapshot(state) {
    goals.state = state;
    out.goal?.(state);
    if (goalActive() && !goals.turnRunning) {
      if (goals.idleDeadline === null) goals.idleDeadline = clock() + GOAL_IDLE_TIMEOUT_MS;
    } else {
      goals.idleDeadline = null;
    }
  }

  function interruptGoalTurn(into) {
    if (goals.turnRunning && p.turnId) {
      into.write.push(cancel());
      goals.stopDeadline = clock() + GOAL_STOP_TIMEOUT_MS;
    }
  }

  /** `goals.rs` `goal_response`: the answer to a request of ours, by what it was for. */
  function goalResponse(frame, into) {
    if (typeof frame.id !== 'number') return false;
    const waiting = goals.pending.get(frame.id);
    // The answer to something already settled is consumed and otherwise ignored.
    if (!waiting) return frame.id >= GOAL_RPC_FIRST_ID && frame.id < goals.nextId;
    goals.pending.delete(frame.id);
    const failure = isRecord(frame.error)
      ? short(field(frame.error, 'message')) || 'Codex request failed'
      : 'result' in frame ? null : 'Codex returned an invalid operation response';
    const result = 'result' in frame ? frame.result : null;
    const answered = () => {
      if (failure !== null) throw new ProtocolError(failure);
      return snapshot(isRecord(result) ? result.goal : null);
    };
    // A purpose is named by a string, or is a `Boundary`/`Stop` that carries what to report.
    const purpose = waiting.purpose;
    if (['Preflight', 'PauseBeforeResume', 'Settings'].includes(purpose)
      && reportWorkspaceCredits(frame.error, into)) return true;
    switch (typeof purpose === 'string' ? purpose : purpose.kind) {
      case 'Preflight': {
        // A saved goal would start running as soon as the thread loads: pause it first.
        const state = answered();
        if (state !== null && state.status === 'active') {
          goalRequest('thread/goal/set', { threadId: p.remoteId, status: 'paused' }, 'PauseBeforeResume', into);
        } else {
          goalSnapshot(state);
          codexLoadThread(into);
        }
        break;
      }
      case 'PauseBeforeResume': {
        const state = answered();
        if (state === null || state.status !== 'paused') {
          throw new ProtocolError('Codex did not confirm the paused goal; its thread was not loaded.');
        }
        goalSnapshot(state);
        codexLoadThread(into);
        break;
      }
      case 'Settings':
        if (failure !== null) throw new ProtocolError(failure);
        goals.collaborationMode = purpose.collaborationMode;
        codexPrompt(into);
        break;
      case 'LiveSettings':
        if (failure === null && purpose.collaborationMode) goals.collaborationMode = purpose.collaborationMode;
        purpose.reply(failure === null ? { ok: true } : { ok: false, error: failure });
        break;
      case 'LiveTierCatalog': {
        if (failure !== null || !Array.isArray(result?.data) || result.data.length > 100) {
          purpose.reply({ ok: false, error: failure ?? 'Codex returned an invalid model catalog.' });
          break;
        }
        const selected = result.data.find((entry) => entry?.model === p.activeModel || entry?.id === p.activeModel);
        const tier = codexFastTier(selected);
        const cursor = field(result, 'nextCursor');
        if (tier) {
          sendLiveSettings({ serviceTier: tier }, purpose.reply, into);
        } else if (!selected && cursor && byteLength(cursor) <= 2048 && purpose.cursors.size < 9 && !purpose.cursors.has(cursor)) {
          purpose.cursors.add(cursor);
          goalRequest('model/list', { limit: 100, includeHidden: true, cursor }, purpose, into);
        } else {
          purpose.reply({ ok: false, error: 'Fast mode is not available for this model in the installed Codex catalog.' });
        }
        break;
      }
      case 'BackgroundJobsList':
      case 'BackgroundJobsStop':
        backgroundJobsResponse(frame.error, result, purpose, into);
        break;
      case 'Control': {
        let state;
        try {
          state = purpose.method === 'thread/goal/clear' && failure === null ? null : answered();
          if (purpose.method === 'thread/goal/set' && state === null) {
            throw new ProtocolError('Codex did not return the updated goal.');
          }
        } catch (error) {
          if (!purpose.reply) throw error;
          purpose.reply({ ok: false, error: messageOf(error) });
          break;
        }
        goalSnapshot(state);
        purpose.reply?.({ ok: true, goal: state });
        if (goals.stopping && goalActive()) {
          goalRequest('thread/goal/set', { threadId: p.remoteId, status: 'paused' }, { kind: 'Stop' }, into);
        } else {
          if (purpose.reply && (purpose.status === 'paused' || purpose.method === 'thread/goal/clear')) interruptGoalTurn(into);
          into.done = purpose.method === 'thread/goal/get' ? !purpose.reply : !goalActive() && !goals.turnRunning;
        }
        break;
      }
      case 'Boundary':
        // `goal_turn_completed` and `goal_failure`: Codex's own accounting is read before the run ends.
        goalSnapshot(answered());
        into.failure = purpose.failure;
        into.done = !goalActive() && !goals.turnRunning;
        break;
      case 'Stop':
        goalSnapshot(answered());
        interruptGoalTurn(into);
        if (!goals.turnRunning) into.done = true;
        break;
      default:
        break; // the live goal controls of PandaCode's window
    }
    return true;
  }

  /** `goals.rs` `goal_notification`: Codex owns the goal, so its word ends the run. */
  function goalNotification(method, params, into) {
    if (method !== 'thread/goal/updated' && method !== 'thread/goal/cleared') return false;
    goalSnapshot(method === 'thread/goal/updated' ? snapshot(params.goal) : null);
    // A terminal notification can precede the final text: keep reading until the turn itself has finished.
    if (!goals.turnRunning && !goalActive() && p.phase === 1 && goals.pending.size === 0) into.done = true;
    return true;
  }

  /** `goals.rs` `goal_turn_started`: a turn Codex scheduled itself starts on a clean slate. */
  function goalTurnStarted(turnId) {
    const newTurn = p.turnId !== turnId;
    p.turnId = turnId;
    goals.turnRunning = true;
    goals.idleDeadline = null;
    if (newTurn) {
      p.textStreams = createTextStreams();
      p.tools.clear();
      p.toolOrder.length = 0;
    }
  }

  /** `goals.rs` `goal_turn_completed`: the turn's own status ends the run, unless a goal asks to be read first. */
  function goalTurnCompleted(params, into) {
    // 0.169 sends `{ turn: { id, status, error } }`; older answers put the
    // status beside the turn id. Both are read, so a version change is not a
    // failed turn.
    const turn = isRecord(params.turn) ? params.turn
      : { id: field(params, 'turnId'), status: field(params, 'status'), error: params.error };
    const failed = field(turn, 'status') === 'failed';
    const credits = failed && workspaceCreditsMessage(turn.error);
    if (credits) reportWorkspaceCredits(turn.error, into);
    const limited = !credits && codexLimited(turn);
    if (limited) reportAccountLimit();
    // The reference reads `turn.error.message`; Codex 0.169 also sends the error as a bare string.
    const failure = failed
      ? (credits || (typeof turn.error === 'string' ? turn.error : field(turn.error, 'message')))
      : null;
    goals.turnRunning = false;
    p.turnId = '';
    goals.stopDeadline = null;
    if (goals.state !== null) {
      into.failure = null;
      goalRequest('thread/goal/get', { threadId: p.remoteId }, { kind: 'Boundary', failure }, into);
    } else if ((credits || limited) && failure !== null) {
      // Return the step so the runner sees the account-limit event before the failure.
      into.failure = failure || 'Codex usage limit exceeded';
    } else if (failure !== null) {
      throw new ProtocolError(failure);
    } else {
      into.done = true;
    }
  }

  /** `goals.rs` `goal_failure`: Codex settles the goal on an error, and that accounting is read first. */
  function goalFailure(error, into) {
    goals.turnRunning = false;
    goalRequest('thread/goal/get', { threadId: p.remoteId }, { kind: 'Boundary', failure: error }, into);
  }

  /** `goals.rs` `goal_tick`: what waits on the goal and has run out of time. */
  function goalTick(into) {
    const at = clock();
    for (const [id, waiting] of goals.pending) {
      if (waiting.deadline > at) continue;
      goals.pending.delete(id);
      const error = 'Codex did not acknowledge the operation within 30 seconds.';
      if (typeof waiting.purpose?.reply === 'function') waiting.purpose.reply({ ok: false, error });
      else into.failure = error;
    }
    if (goals.stopDeadline !== null && goals.stopDeadline <= at) {
      into.failure = 'Codex did not finish pausing the goal. Its saved status will be refreshed when the task is reopened.';
    } else if (goals.idleDeadline !== null && goals.idleDeadline <= at) {
      // An active goal that stopped continuing is paused, not left to stall the run.
      goals.idleDeadline = null;
      goals.stopping = true;
      goals.stopDeadline = at + GOAL_STOP_TIMEOUT_MS;
      goalRequest('thread/goal/set', { threadId: p.remoteId, status: 'paused' }, { kind: 'Stop' }, into);
    }
  }

  function goalDeadline() {
    let next = goals.idleDeadline;
    if (goals.stopDeadline !== null && (next === null || goals.stopDeadline < next)) next = goals.stopDeadline;
    for (const waiting of goals.pending.values()) {
      if (next === null || waiting.deadline < next) next = waiting.deadline;
    }
    return next;
  }

  /** `goals.rs` `stop_goal`: a run that stops while a goal is active pauses the goal first. */
  function stopGoal() {
    const starting = [...goals.pending.values()].some(({ purpose }) => purpose?.kind === 'Control' && purpose.status === 'active');
    if (!p.remoteId || (!goalActive() && !starting)) return null;
    goals.stopping = true;
    goals.idleDeadline = null;
    goals.stopDeadline = clock() + GOAL_STOP_TIMEOUT_MS;
    const into = step();
    try {
      if (goalActive()) goalRequest('thread/goal/set', { threadId: p.remoteId, status: 'paused' }, { kind: 'Stop' }, into);
    } catch (error) {
      into.failure = messageOf(error);
    }
    return into;
  }

  /* ------------------------------------------------------- requests from Codex */

  /** `Protocol::approval`: the request waits for a decision; nothing is written yet. */
  function approval(frame, label) {
    sequence += 1;
    const requestId = `approval-${sequence}`;
    pending.set(requestId, frame);
    out.approval?.({
      id: requestId,
      rpcId: frame.id,
      method: field(frame, 'method'),
      params: isRecord(frame.params) ? frame.params : {},
      label: short(label),
    });
  }

  /** `Protocol::approve`: the decision in the shape the method expects; the rpc id is preserved. */
  function approve(requestId, approved) {
    const frame = pending.get(requestId);
    if (!frame) return null;
    pending.delete(requestId);
    const granted = isRecord(frame.params) && frame.params.permissions !== undefined ? frame.params.permissions : null;
    const result = field(frame, 'method') === 'item/permissions/requestApproval'
      ? { permissions: approved ? granted : {}, scope: 'turn' }
      : { decision: approved ? 'accept' : 'decline' };
    return { id: frame.id, result };
  }

  /** `host_tools.rs` `approval_step`, for a client that registers no host tools. */
  function approvalStep(requestId, approved) {
    const into = step();
    const response = approve(requestId, approved);
    if (response) into.write.push(response);
    return into;
  }

  const HOST_RESULT_LIMIT = 128 * 1024;

  /** `host_tools.rs` `reply`: a client-side tool answers with text content and a success flag, never a JSON-RPC error. */
  function hostReply(rpcId, value, error) {
    hostTools.delete(rpcId);
    if (error === null && value?._pandacodeImage) {
      const photo = moodboardImage(value);
      return { id: rpcId, result: { success: true, contentItems: [
        { type: 'inputText', text: photo.text }, { type: 'inputImage', imageUrl: 'data:' + photo.mimeType + ';base64,' + photo.data },
      ] } };
    }
    const text = error === null ? JSON.stringify(value) : null;
    const oversized = text !== null && byteLength(text) > HOST_RESULT_LIMIT;
    return {
      id: rpcId,
      result: {
        contentItems: [{
          type: 'inputText',
          text: error !== null ? limited(error, TOOL_OUTPUT_LIMIT)
            : oversized ? 'Host tool JSON exceeds its size limit' : text,
        }],
        success: error === null && !oversized,
      },
    };
  }

  /** `host_tools.rs` `host_tool_request`: only accept a call from this turn. */
  function hostToolRequest(frame, into) {
    const params = isRecord(frame.params) ? frame.params : {};
    if (!p.remoteId || !p.turnId || field(params, 'threadId') !== p.remoteId || field(params, 'turnId') !== p.turnId) {
      into.write.push(hostReply(frame.id, null, 'Host tool request does not belong to the active turn'));
      return;
    }
    if (typeof out.tool !== 'function') {
      into.write.push(hostReply(frame.id, null, 'Host tools are unavailable in this client'));
      return;
    }
    hostTools.add(frame.id);
    out.tool({ rpcId: frame.id, method: 'item/tool/call', params });
  }

  /** `host_tools.rs` `input_request`: a valid question is forwarded and waits; an invalid one is refused. */
  function inputRequest(frame, into) {
    const method = field(frame, 'method');
    const params = isRecord(frame.params) ? frame.params : {};
    let data;
    try {
      if (method === 'item/tool/requestUserInput') data = { kind: 'questions', questions: normalizeQuestions(params) };
      else if (method === 'mcpServer/elicitation/request') {
        data = normalizeElicitation(params);
        if (config.mcpServer?.url && params.serverName === config.mcpServer.name
          && p.remoteId && params.threadId === p.remoteId
          && (!params.turnId || params.turnId === p.turnId)) {
          data.serverName = params.serverName;
        }
      }
      else throw new ProtocolError('This structured input request is not supported.');
      inputBudget(data);
    } catch (error) {
      into.write.push({ id: frame.id, error: { code: -32602, message: messageOf(error) } });
      return;
    }
    sequence += 1;
    const requestId = `input-${sequence}`;
    inputs.set(requestId, { id: frame.id, method, data });
    out.input?.({ id: requestId, rpcId: frame.id, method, data });
  }

  /** `host_tools.rs` `user_input`: the answer is checked before the request is dropped. */
  function userInput(requestId, response) {
    const request = inputs.get(requestId);
    if (!request) throw new ProtocolError('This input request is no longer active');
    const result = answerInput(request.data, response);
    inputs.delete(requestId);
    const into = step();
    into.write.push({ id: request.id, result });
    return into;
  }

  /** `host_tools.rs` `cancel_requests`: nothing is left waiting for this client. */
  function cancelRequests() {
    const into = step();
    for (const requestId of [...pending.keys()]) into.write.push(...approvalStep(requestId, false).write);
    for (const [requestId, request] of [...inputs.entries()]) {
      inputs.delete(requestId);
      const response = request.method === 'item/tool/requestUserInput'
        ? { answers: {} }
        : { action: 'cancel', content: null };
      try {
        into.write.push({ id: request.id, result: answerInput(request.data, response) });
      } catch {
        // An answer that does not validate is not sent.
      }
    }
    return into;
  }

  /** `Protocol::cancel` for codex: the turn is interrupted where it runs. */
  function cancel() {
    return {
      id: INTERRUPT_RPC_ID,
      method: 'turn/interrupt',
      params: { threadId: p.remoteId, turnId: p.turnId },
    };
  }

  /* ------------------------------------------- starting the thread and the turn */

  /** `Protocol::prompt_content`: the images first, then the prompt as its own text element, then the selected skill. */
  function promptContent(body = prompt, withImages = true) {
    const content = [...(withImages ? images : [])];
    if (body.trim().length > 0) content.push({ type: 'text', text: body, text_elements: [] });
    if (withImages && skill !== null) {
      if (!field(skill, 'name').trim() || !field(skill, 'path').trim()) throw new ProtocolError('Codex needs the selected skill name and path.');
      content.push({ type: 'skill', name: skill.name, path: skill.path });
      skill = null;
    }
    return content;
  }

  /** `goals.rs` `codex_load_thread`: `thread/start`, or `thread/resume` once a thread is known. */
  function codexLoadThread(into) {
    const params = permissions(false);
    params.cwd = cwd;
    if (effort !== null) params.config = { model_reasoning_effort: effort };
    const server = config.mcpServer;
    if (server?.url) {
      params.config ??= {};
      params.config[`mcp_servers.${server.name}`] = {
        url: server.url,
        http_headers: Object.fromEntries(server.headers.map(({ name, value }) => [name, value])),
        enabled: true,
        required: server.required,
        startup_timeout_sec: server.required ? 15 : 3,
        tool_timeout_sec: 360,
      };
    }
    if (model && model !== 'default') params.model = model;
    const known = p.remoteId.length > 0;
    if (!known && config.ephemeral === true) params.ephemeral = true;
    if (typeof settings.fast === 'boolean') params.serviceTier = null;
    if (known) {
      params.threadId = p.remoteId;
      params.excludeTurns = true;
    } else if (Array.isArray(server?.dynamicTools)) {
      params.dynamicTools = server.dynamicTools;
    }
    into.write.push({ id: 2, method: known ? 'thread/resume' : 'thread/start', params });
  }

  /** `goals.rs` `codex_bootstrap`: a saved thread is asked for its goal before it is loaded. */
  function codexBootstrap(into) {
    const slash = skill === null ? codexSlashCommand(prompt) : null;
    if (slash?.command === '/goal' && ['', 'pause', 'clear'].includes(slash.args)) {
      if (!p.remoteId) throw new ProtocolError('Start a Codex conversation before managing its goal.');
      requestNativeGoal(slash.args, into);
    } else if (!p.remoteId) codexLoadThread(into);
    else goalRequest('thread/goal/get', { threadId: p.remoteId }, 'Preflight', into);
  }

  function requestNativeGoal(args, into, hasAttachments = images.length > 0) {
    const error = codexCommandError({ command: '/goal', args }, hasAttachments);
    if (error) throw new ProtocolError(error);
    const { method, params } = goalOperation(args, p.remoteId);
    goalRequest(method, params, { kind: 'Control', method, status: params.status }, into);
    p.phase = 1;
    prompt = '';
  }

  function controlGoal(action, reply, options = {}) {
    if (!['get', 'set', 'budget', 'pause', 'resume', 'clear'].includes(action) || !p.remoteId || p.phase === 0) {
      throw new ProtocolError('Wait for the Codex session to finish connecting.');
    }
    if (goals.stopping) throw new ProtocolError('The agent is stopping. Wait before changing its goal.');
    const into = step();
    const { method, params } = action === 'set' ? setGoalOperation(p.remoteId, options.objective, options.tokenBudget)
      : action === 'budget' ? (() => {
        const current = goals.state;
        if (!current || (options.tokenBudget !== null
          && (!Number.isSafeInteger(options.tokenBudget) || options.tokenBudget <= 0))) {
          throw new ProtocolError('A current Codex goal and a positive whole-number token budget are required.');
        }
        return { method: 'thread/goal/set', params: {
          threadId: p.remoteId, status: current.status, objective: current.objective, tokenBudget: options.tokenBudget,
        } };
      })()
      : goalOperation(action === 'get' ? '' : action, p.remoteId);
    goalRequest(method, params, { kind: 'Control', method, status: params.status, reply }, into);
    return into;
  }

  function sendLiveSettings(params, reply, into) {
    goalRequest('thread/settings/update', { threadId: p.remoteId, ...params },
      { kind: 'LiveSettings', collaborationMode: params.collaborationMode, reply }, into);
  }

  function controlSettings(action, enabled, reply) {
    if (p.phase !== 1 || !p.remoteId || typeof enabled !== 'boolean' || !['plan', 'fast'].includes(action)) {
      throw new ProtocolError('This Codex thread is not ready to change its settings.');
    }
    if ([...goals.pending.values()].some(({ purpose }) => ['LiveSettings', 'LiveTierCatalog'].includes(purpose?.kind))) {
      throw new ProtocolError('Wait for Codex to confirm the previous setting.');
    }
    const into = step();
    if (action === 'plan') sendLiveSettings({ collaborationMode: collaboration(enabled) }, reply, into);
    else if (!enabled) sendLiveSettings({ serviceTier: null }, reply, into);
    else goalRequest('model/list', { limit: 100, includeHidden: true }, { kind: 'LiveTierCatalog', reply, cursors: new Set() }, into);
    return into;
  }

  function backgroundJobs(jobId, reply, isCurrent = () => true) {
    if (p.phase !== 1 || !p.threadLoaded || goals.stopping || !isCurrent()) {
      throw new ProtocolError('Codex 后台命令当前不可用，请刷新。');
    }
    if (jobId !== undefined && (typeof jobId !== 'string' || !BACKGROUND_JOB_ID.test(jobId))) {
      throw new ProtocolError('后台命令标识无效，请刷新列表。');
    }
    if (jobId !== undefined && [...goals.pending.values()].some(({ purpose }) => purpose?.jobId === jobId)) {
      throw new ProtocolError('正在停止这条后台命令。');
    }
    const into = step();
    const threadId = p.remoteId;
    goalRequest('thread/backgroundTerminals/list', { threadId, limit: BACKGROUND_JOB_LIMIT },
      { kind: 'BackgroundJobsList', threadId, jobId, reply, isCurrent }, into);
    return into;
  }

  function backgroundJobsResponse(error, result, purpose, into) {
    const { kind, threadId, jobId, reply, isCurrent } = purpose;
    if (threadId !== p.remoteId || goals.stopping || !isCurrent()) {
      reply({ ok: false, error: 'Codex 线程已变更，请刷新后台命令。' });
      return;
    }
    if (error) {
      const supported = error.code !== -32601;
      reply({ ok: false, supported, error: supported ? 'Codex 无法处理后台命令请求。' : '此 Codex 版本不支持管理后台命令。' });
      return;
    }
    if (kind === 'BackgroundJobsStop') {
      if (result?.terminated === true) reply({ ok: true, jobs: purpose.jobs });
      else reply({ ok: false, error: '该后台命令已结束，或 Codex 未确认停止。请刷新列表。' });
      return;
    }
    if (!Array.isArray(result?.data) || result.data.length > BACKGROUND_JOB_LIMIT) {
      reply({ ok: false, error: 'Codex 返回的后台命令列表无效。' });
      return;
    }
    const rows = new Map();
    for (const entry of result.data) {
      const processId = field(entry, 'processId');
      const itemId = field(entry, 'itemId');
      if (!processId || processId.length > 256 || CONTROL.test(processId)
        || !itemId || itemId.length > 256 || CONTROL.test(itemId)) continue;
      const id = createHmac('sha256', backgroundJobKey).update(JSON.stringify([threadId, processId, itemId])).digest('hex');
      const command = field(entry, 'command').slice(0, 4000);
      const title = Array.from(cleanDiagnostic(command).replace(/\s+/gu, ' ').trim()).slice(0, 500).join('');
      rows.set(id, { processId, job: { id, title: title || '后台命令', canStop: true } });
    }
    if (jobId === undefined) {
      reply({ ok: true, jobs: [...rows.values()].map(({ job }) => job) });
      return;
    }
    const selected = rows.get(jobId);
    if (!selected) {
      reply({ ok: false, error: '该后台命令已结束，请刷新列表。' });
      return;
    }
    rows.delete(jobId);
    goalRequest('thread/backgroundTerminals/terminate', { threadId, processId: selected.processId },
      { ...purpose, kind: 'BackgroundJobsStop', jobs: [...rows.values()].map(({ job }) => job) }, into);
  }

  /**
   * `Protocol::codex_prompt`: `turn/start`, with the policy applied again so
   * an earlier full-access setting is revoked. Native commands use the
   * corresponding app-server operations and still wait for turn completion.
   */
  function codexPrompt(into, body = prompt, withImages = true) {
    // Command recognition does not depend on images: a held steer never carries
    // the opening prompt's attachments, so it must still reach its native RPC.
    const slash = skill === null ? codexSlashCommand(body) : null;
    const hasAttachments = withImages && images.length > 0;
    if (slash?.command === '/goal') {
      requestNativeGoal(slash.args, into, hasAttachments);
      return;
    }
    if (slash) {
      const error = codexCommandError(slash, hasAttachments);
      if (error) throw new ProtocolError(error);
      if (slash.command === '/compact') {
        into.write.push({ id: 3, method: 'thread/compact/start', params: { threadId: p.remoteId } });
      } else {
        const target = slash.args ? { type: 'custom', instructions: slash.args } : { type: 'uncommittedChanges' };
        into.write.push({ id: 3, method: 'review/start', params: { threadId: p.remoteId, target, delivery: 'inline' } });
      }
      prompt = '';
    } else {
      const params = permissions(true);
      params.threadId = p.remoteId;
      params.input = promptContent(body, withImages);
      if (goals.collaborationMode) params.collaborationMode = goals.collaborationMode;
      if (effort !== null) params.effort = effort;
      // Multiple native turns can belong to one host turn (for example held steers).
      openingInput = openingInput === 'unsent' ? 'pending' : 'unknown';
      into.write.push({ id: 3, method: 'turn/start', params });
    }
    p.phase = 1;
    goals.turnRunning = true;
  }

  function collaboration(plan) {
    const resolvedModel = p.activeModel;
    if (!validModelId(resolvedModel) || resolvedModel === 'default') {
      throw new ProtocolError('Codex did not resolve a model for this collaboration mode.');
    }
    return {
      mode: plan ? 'plan' : 'default',
      settings: { model: resolvedModel, reasoning_effort: effort ?? goals.resolvedEffort, developer_instructions: null },
    };
  }

  function applyTaskSettings(into, selectedModel) {
    const params = { threadId: p.remoteId };
    if (typeof settings.plan === 'boolean') params.collaborationMode = collaboration(settings.plan);
    if (typeof settings.fast === 'boolean') {
      params.serviceTier = settings.fast ? codexFastTier(selectedModel) : null;
      if (settings.fast && !params.serviceTier) emit({ type: 'status', text: 'Fast mode is unavailable for the selected model; using its standard speed' });
    }
    if (Object.keys(params).length === 1) codexPrompt(into);
    else goalRequest('thread/settings/update', params, { kind: 'Settings', collaborationMode: params.collaborationMode }, into);
  }

  /** `providers.rs` `parse_codex_models`: enough of a page to check the selected model's efforts. */
  function parseCodexModels(result) {
    if (!Array.isArray(result?.data)) throw new ProtocolError('Codex returned an invalid model catalog');
    if (result.data.length > 100) throw new ProtocolError('Codex model catalog exceeded the requested page size');
    const models = [{ id: 'default', efforts: [] }];
    for (const entry of result.data) {
      const record = isRecord(entry) ? entry : {};
      if (record.hidden === true) continue;
      const id = typeof record.model === 'string' ? record.model : typeof record.id === 'string' ? record.id : '';
      if (!validModelId(id) || models.some((model) => model.id === id)) continue;
      const efforts = [];
      const options = Array.isArray(record.supportedReasoningEfforts) ? record.supportedReasoningEfforts : [];
      for (const option of options.slice(0, 32)) {
        const candidate = isRecord(option) && typeof option.reasoningEffort === 'string' ? option.reasoningEffort : '';
        if (candidate.length === 0 || efforts.includes(candidate)) continue;
        try {
          validateCodexEffort(candidate);
        } catch {
          continue;
        }
        efforts.push(candidate);
      }
      models.push({ id, efforts });
    }
    return models;
  }

  /** The `model/list` answer: the effort is checked against the selected model, then the prompt goes out. */
  function catalogToPrompt(result, into) {
    const models = parseCodexModels(result);
    const entries = Array.isArray(result?.data) ? result.data : [];
    // `remember_model_tiers` counts the page and finds the selected model's; `next_model_page` asks for the next.
    goals.modelPages += 1;
    const nativeModel = entries.find((entry) => entry?.model === p.activeModel || entry?.id === p.activeModel);
    const found = nativeModel !== undefined;
    const cursor = typeof result?.nextCursor === 'string' && result.nextCursor.length > 0 ? result.nextCursor : null;
    if (!found && cursor !== null) {
      if (byteLength(cursor) > 2048 || goals.modelPages >= MODEL_PAGE_LIMIT || goals.modelCursors.has(cursor)) {
        throw new ProtocolError('Codex returned an invalid or oversized model catalog.');
      }
      goals.modelCursors.add(cursor);
      into.write.push({ id: 6, method: 'model/list', params: { limit: 100, includeHidden: settings.fast === true, cursor } });
      return;
    }
    const selected = models.find((model) => model.id === p.activeModel && model.id !== 'default');
    if (selected && effort !== null && !selected.efforts.includes(effort)) {
      throw new ProtocolError('The selected Codex model does not support this reasoning effort. Choose another effort or use harness settings.');
    }
    // `codex_goal_ready`: no saved settings and no goal operation lead straight to the prompt.
    applyTaskSettings(into, nativeModel);
  }

  /** `limits.rs` `codex_limited`: the structured, window-based usage limit. */
  function codexLimited(params) {
    const info = isRecord(params.error) ? params.error.codexErrorInfo : undefined;
    return info === 'usageLimitExceeded' || (isRecord(info) && Object.hasOwn(info, 'usageLimitExceeded'));
  }

  function reportAccountLimit() {
    const resets = [p.limits?.primary, p.limits?.secondary]
      .filter((window) => window?.usedPercent >= 100 && Number.isSafeInteger(window.resetsAt) && window.resetsAt > 0)
      .map(({ resetsAt }) => resetsAt * 1000);
    emit({ type: 'account-limit', resetsAt: resets.length ? Math.max(...resets) : null, window: null });
  }

  function workspaceCreditsMessage(error) {
    const message = typeof error === 'string' ? error : field(error, 'message');
    return message.trim() === 'Your workspace is out of credits. Ask your workspace owner to refill in order to continue.'
      ? message : '';
  }

  function reportWorkspaceCredits(error, into, rejectedStart = false) {
    const message = workspaceCreditsMessage(error);
    if (!message) return false;
    const workPending = pending.size > 0 || inputs.size > 0 || hostTools.size > 0
      || steers.live.length > 0 || steerRequests.size > 0
      || [...p.tools.values()].some((tool) => tool.status === 'running')
      || [...p.children.values()].some((child) => ['running', 'waiting'].includes(child.status));
    let inputAcceptance = 'unknown';
    if (!nativeCommand && goals.state === null && !workPending) {
      if (openingInput === 'accepted') inputAcceptance = 'accepted';
      else if (!observedTurnActivity && (openingInput === 'unsent' || (openingInput === 'pending' && rejectedStart))) {
        inputAcceptance = 'not-accepted';
      }
    }
    emit({ type: 'account-limit', limitKind: 'workspace-credits', resetsAt: null, window: null, inputAcceptance });
    into.failure = message;
    return true;
  }

  /** `Protocol::codex`: one frame in, one step out. It throws where the reference returns `Err`. */
  function codex(frame, into) {
    const method = field(frame, 'method');
    const params = isRecord(frame.params) ? frame.params : {};
    const hasId = frame.id !== undefined && frame.id !== null;
    if (codexSteerResponse(frame, into)) return;
    if (method.length > 0) {
      if (p.remoteId) observeChild(frame, params, method);
      // Child threads share this connection: their text, errors and completion stay out of this turn,
      // but their approval requests still reach the user. Envelopes without routing ids stay compatible.
      const thread = field(params, 'threadId');
      const eventTurn = [field(params, 'turnId'), field(params.turn, 'id')].find((id) => id.length > 0) ?? '';
      const goalThreadEvent = method === 'thread/goal/updated' || method === 'thread/goal/cleared';
      const goalNextTurn = method === 'turn/started' && goalActive() && !goals.turnRunning;
      const foreignTurn = !goalThreadEvent && !goalNextTurn && p.turnId.length > 0
        && eventTurn.length > 0 && eventTurn !== p.turnId;
      const approvalRequest = hasId && APPROVAL_METHODS.has(method);
      if (((thread.length > 0 && thread !== p.remoteId) || foreignTurn) && !approvalRequest) {
        if (hasId) {
          into.write.push({ id: frame.id, error: { code: -32602, message: 'This client is not handling the requested thread or turn' } });
        }
        return;
      }
    }
    if (goalResponse(frame, into)) return;
    if (goalNotification(method, params, into)) return;
    if (method.startsWith('item/') || method === 'turn/started' || method === 'turn/completed') {
      observedTurnActivity = true;
    }
    if (isRecord(frame.error)) {
      if ([1, 2, 3, 6].includes(frame.id) && reportWorkspaceCredits(frame.error, into, frame.id === 3)) return;
      throw new ProtocolError(typeof frame.error.message === 'string' ? frame.error.message : 'Codex request failed');
    }
    if (typeof frame.id === 'number' && Object.hasOwn(frame, 'result')) {
      const result = frame.result;
      switch (frame.id) {
        case 1:
          into.write.push({ method: 'initialized', params: {} });
          codexBootstrap(into);
          break;
        case 2:
          p.remoteId = threadIdOf(result) || p.remoteId;
          if (!p.remoteId) throw new ProtocolError('Codex did not return a thread ID');
          p.threadLoaded = true;
          noteSession(p.remoteId);
          if (typeof result?.model === 'string') p.activeModel = result.model;
          goals.resolvedEffort = typeof result?.reasoningEffort === 'string' ? result.reasoningEffort : null;
          // Only an effort that was asked for needs the catalog, to be checked against the model.
          if (effort !== null || settings.fast === true) into.write.push({ id: 6, method: 'model/list', params: { limit: 100, includeHidden: settings.fast === true } });
          else applyTaskSettings(into);
          break;
        case 3:
          // Compaction acknowledges with {}, and notifications can precede the answer: never erase a started turn.
          // Older versions answered `{ turnId }` instead of `{ turn: { id } }`.
          {
            const started = turnIdOf(result);
            if (typeof result?.turn?.id === 'string') {
              if (openingInput === 'pending' && result.turn.id) openingInput = 'accepted';
            }
            if (started) {
              p.turnId = started;
              goals.turnRunning = true;
            }
          }
          break;
        case 6:
          catalogToPrompt(result, into);
          break;
        default:
          break;
      }
    }
    switch (method) {
      case 'item/tool/call':
        hostToolRequest(frame, into);
        break;
      case 'item/tool/requestUserInput':
      case 'mcpServer/elicitation/request':
        inputRequest(frame, into);
        break;
      case 'thread/tokenUsage/updated':
        if (field(params, 'threadId') === p.remoteId) reportUsage(params.tokenUsage);
        break;
      case 'thread/started': {
        // Some versions announce the thread before answering `thread/start`.
        // A child thread carries a parent and is never this turn's session.
        const thread = isRecord(params.thread) ? params.thread : {};
        const child = Boolean(field(thread, 'parentThreadId') || field(params, 'parentThreadId'))
          || thread.source?.subAgent !== undefined;
        if (!child) noteSession(field(thread, 'id') || field(params, 'threadId') || field(thread, 'sessionId'));
        break;
      }
      case 'turn/started':
        {
          const turnId = turnIdOf(params);
          const threadId = field(params, 'threadId');
          const sameThread = threadId === '' || threadId === p.remoteId;
          const newTurn = p.turnId !== turnId;
          if (openingInput === 'pending' && p.threadLoaded && sameThread && turnId) {
            openingInput = 'accepted';
          }
          if (turnId) goalTurnStarted(turnId);
          if (newTurn && sameThread && turnId) {
            try { out.turnStarted?.({ threadId: p.remoteId, turnId }); } catch { /* observers cannot break the protocol */ }
          }
        }
        break;
      case 'item/agentMessage/delta':
        emitText(p.textStreams.delta(field(params, 'itemId'), null, field(params, 'delta')));
        break;
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        thinking(field(params, 'delta'));
        break;
      case 'item/reasoning/summaryPartAdded':
        if ((unsigned(params.summaryIndex) ?? 0) > 0) thinking('\n\n');
        break;
      case 'item/commandExecution/outputDelta': {
        // The output streamed so far is what a completed item falls back to.
        const id = field(params, 'itemId');
        toolUpdate(id, {
          name: 'Bash',
          input: null,
          output: appendPreview(p.tools.get(id)?.output ?? '', field(params, 'delta'), TOOL_OUTPUT_LIMIT),
        });
        break;
      }
      case 'item/started':
      case 'item/completed': {
        const item = isRecord(params.item) ? params.item : {};
        const kind = field(item, 'type');
        const phase = typeof item.phase === 'string' ? item.phase : null;
        if (kind === 'agentMessage') {
          if (method === 'item/completed') {
            emitText(p.textStreams.snapshot(field(item, 'id'), phase, field(item, 'text')));
          } else {
            p.textStreams.rememberPhase(field(item, 'id'), phase);
          }
        } else if (kind === 'userMessage') {
          // Codex echoes a steer as a user message when the turn takes it.
          if (method === 'item/started') steersConsumed(item.content, into);
        } else if (kind !== 'reasoning') {
          // `reasoning` arrives as its own deltas.
          codexTool(item, method === 'item/completed');
        }
        break;
      }
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
      case 'item/permissions/requestApproval':
        approval(frame, typeof params.command === 'string' ? params.command
          : typeof params.reason === 'string' ? params.reason : 'Allow this agent action?');
        break;
      case 'turn/completed':
        goalTurnCompleted(params, into);
        break;
      case 'account/rateLimits/updated':
        p.limits = params.rateLimits ?? null;
        for (const window of ['primary', 'secondary']) {
          const usage = p.limits?.[window];
          if (!Number.isFinite(usage?.usedPercent)) continue;
          const resetsAt = Number.isSafeInteger(usage.resetsAt) && usage.resetsAt > 0 ? usage.resetsAt * 1000 : null;
          emit({ type: 'account-usage', window, resetsAt, percent: usage.usedPercent });
        }
        break;
      case 'error':
        if (params.willRetry !== true) {
          // "Provider is retrying" is a status row in PandaCode; the engine has none.
          const credits = reportWorkspaceCredits(params.error, into);
          const message = typeof params.error === 'string' ? params.error : field(params.error, 'message');
          const limited = !credits && codexLimited(params);
          if (limited) reportAccountLimit();
          if (goals.state !== null) {
            into.failure = null;
            goalFailure(message, into);
          } else if (credits) return;
          else if (limited) into.failure = message;
          else throw new ProtocolError(message);
          return;
        }
        break;
      case 'skills/changed':
        // Only refreshes discovery's menu; dispatch re-reads the skill when the command is sent.
        break;
      case 'serverRequest/resolved':
        // A notification about a request Codex or the client already answered. It carries
        // `params.requestId`, not an rpc id of its own, so there is nothing to reply to.
        break;
      default:
        if (hasId && method.length > 0) {
          into.write.push({ id: frame.id, error: { code: -32601, message: 'This client does not support this interactive request' } });
        }
    }
  }

  function receive(frame) {
    const into = step();
    target = into;
    try {
      codex(frame, into);
      // `steering.rs::steer_turn_end`, as the run loop calls it after each step.
      steerTurnEnd(into);
    } finally {
      target = null;
    }
    return into;
  }

  function observeChild(frame, params, method) {
    const owner = field(params, 'threadId');
    const children = p.children;
    const upsert = (id, parent, updates) => {
      if (!id || id === p.remoteId || byteLength(id) > 200 || (!children.has(id) && children.size >= 32)) return;
      const row = children.get(id) ?? { id, parent, status: 'running', name: '', prompt: '', response: '', tools: [] };
      children.set(id, { ...row, ...updates });
    };
    if (method === 'thread/started') {
      const thread = params.thread;
      const source = thread?.source?.subAgent?.thread_spawn;
      const parent = field(source, 'parent_thread_id');
      if (parent && (parent === p.remoteId || children.has(parent))) {
        upsert(field(thread, 'id'), parent, { name: limited(field(thread, 'agentNickname') || field(source, 'agent_nickname'), 256) });
      }
    }
    const eventTurn = field(params, 'turnId') || field(params.turn, 'id');
    if (owner === p.remoteId && p.turnId && eventTurn && eventTurn !== p.turnId) return;
    const item = params.item;
    const linkedItem = (owner === p.remoteId || children.has(owner)) && ['item/started', 'item/completed'].includes(method);
    if (linkedItem && field(item, 'type') === 'collabAgentToolCall' && Array.isArray(item.receiverThreadIds)) {
      for (const id of item.receiverThreadIds.slice(0, 32)) {
        if (typeof id !== 'string') continue;
        const state = item.agentsStates && Object.hasOwn(item.agentsStates, id) ? item.agentsStates[id] : null;
        const updates = {};
        const status = CHILD_STATUSES.get(field(state, 'status'));
        if (status) updates.status = status;
        else if (['sendInput', 'resumeAgent', 'followupTask'].includes(field(item, 'tool'))) updates.status = 'running';
        else if (item.status === 'failed' && item.tool === 'spawnAgent') updates.status = 'failed';
        const message = field(state, 'message');
        const previous = children.get(id)?.response ?? '';
        if (message && !previous.endsWith(message)) {
          updates.response = message.startsWith(previous) ? limited(message, CHILD_RESPONSE_LIMIT)
            : appendPreview(previous, `\n\n${message}`, CHILD_RESPONSE_LIMIT);
        }
        if (!children.get(id)?.prompt && field(item, 'prompt')) updates.prompt = limited(item.prompt, 1000);
        upsert(id, owner, updates);
      }
    } else if (linkedItem && field(item, 'type') === 'subAgentActivity') {
      const status = CHILD_STATUSES.get(field(item, 'kind'));
      if (status) upsert(field(item, 'agentThreadId'), owner, { status });
    }
    if (!children.has(owner)) return;
    const row = children.get(owner);
    if (Object.hasOwn(frame, 'id')) {
      if (method.endsWith('/requestApproval')) upsert(owner, row.parent, { status: 'waiting' });
      return;
    }
    let trace = childTraces.get(owner);
    if (!trace) {
      trace = { turn: eventTurn, text: createTextStreams(CHILD_RESPONSE_LIMIT), tools: new Map() };
      childTraces.set(owner, trace);
    }
    if (!trace.turn && eventTurn) trace.turn = eventTurn;
    const updates = {};
    const append = (update) => {
      if (update) updates.response = appendPreview(row.response, update.text, CHILD_RESPONSE_LIMIT);
    };
    if (method === 'turn/started') {
      trace.turn = eventTurn;
      trace.text = createTextStreams(CHILD_RESPONSE_LIMIT);
      trace.tools.clear();
      updates.status = 'running';
    } else if (trace.turn && eventTurn && trace.turn !== eventTurn) {
      return;
    } else if (method === 'item/agentMessage/delta') {
      append(trace.text.delta(field(params, 'itemId'), null, field(params, 'delta')));
    } else if (method === 'item/started' || method === 'item/completed') {
      const kind = field(item, 'type');
      if (kind === 'agentMessage' && method === 'item/completed') {
        append(trace.text.snapshot(field(item, 'id'), field(item, 'phase') || null, field(item, 'text')));
      } else if (kind && !['agentMessage', 'userMessage', 'reasoning'].includes(kind)) {
        codexTool(item, method === 'item/completed', recordChildTool, trace.tools);
      }
    } else if (method === 'item/commandExecution/outputDelta' || method === 'item/fileChange/outputDelta') {
      const key = limited(field(params, 'itemId'), 256);
      recordChildTool(key, {
        name: method === 'item/commandExecution/outputDelta' ? 'Bash' : 'Edit',
        output: appendPreview(trace.tools.get(key)?.output ?? '', field(params, 'delta'), TOOL_OUTPUT_LIMIT),
      });
    } else if (method === 'turn/completed') {
      updates.status = CHILD_STATUSES.get(field(params.turn, 'status')) ?? 'completed';
      const status = updates.status === 'completed' ? 'completed' : 'failed';
      if (row.tools.some((tool) => tool.status === 'running')) {
        updates.tools = row.tools.map((tool) => tool.status === 'running' ? { ...tool, status } : tool);
      }
    } else if (method === 'thread/status/changed') {
      const status = field(params.status, 'type');
      if (status === 'active') updates.status = params.status.activeFlags?.length ? 'waiting' : 'running';
      else if (status === 'idle') updates.status = 'completed';
      else if (CHILD_STATUSES.has(status)) updates.status = CHILD_STATUSES.get(status);
    } else if (method === 'thread/closed' && ['running', 'waiting'].includes(row.status)) {
      updates.status = 'stopped';
      updates.tools = row.tools.map((tool) => tool.status === 'running' ? { ...tool, status: 'failed' } : tool);
    }
    if (Object.keys(updates).length) upsert(owner, row.parent, updates);

    function recordChildTool(id, change) {
      if (!id) return;
      const key = limited(id, 256);
      const previous = trace.tools.get(key);
      if (previous && previous.status !== 'running' && change.status === 'running') return;
      const tool = {
        id: JSON.stringify([trace.turn, key]),
        name: change.name || previous?.name || 'Tool',
        status: change.status ?? previous?.status ?? 'running',
        input: change.input ?? previous?.input ?? change.engineInput ?? '',
        output: change.output ?? change.engineOutput ?? previous?.output ?? '',
        error: limited(change.error || previous?.error || '', TOOL_OUTPUT_LIMIT),
      };
      if (!previous && trace.tools.size >= TOOL_CACHE_LIMIT) trace.tools.delete(trace.tools.keys().next().value);
      trace.tools.set(key, tool);
      const tools = row.tools.slice();
      const index = tools.findIndex(({ id }) => id === tool.id);
      if (index < 0) tools.push(tool);
      else tools[index] = tool;
      updates.tools = tools.slice(-TOOL_CACHE_LIMIT);
      updates.toolsHidden = row.toolsHidden === true || tools.length > TOOL_CACHE_LIMIT;
    }
  }

  const childTraces = new Map();
  // `Protocol::new`: a resumed thread is known from the start, so its frames are never read as foreign.
  const p = {
    remoteId: field(config, 'resumeSessionId'),
    threadLoaded: false,
    turnId: '',
    phase: 0,
    activeModel: model,
    textStreams: createTextStreams(),
    tools: new Map(),
    toolOrder: [],
    children: new Map(),
    limits: null,
    goals,
    receive,
    controlGoal,
    controlSettings,
    backgroundJobs,
    /** `Protocol::initial` for codex: the handshake, with the experimental API the turn needs. */
    initial: () => ({
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: { ...CLIENT_INFO },
        capabilities: { experimentalApi: true, requestAttestation: false },
      },
    }),
    cancel,
    cancelRequests,
    approvalStep,
    userInput,
    hostReply,
    stopGoal,
    goalTick,
    goalDeadline,
    steer: codexSteer,
    steersEnded,
    /** The steers of this run still waiting (`steering.rs` `waiting`). */
    steerCount: () => steers.held.length + steers.live.length + steerRequests.size,
  };
  return p;
}

/**
 * codexNotificationEvents(method, params, protocol) -> the engine events of one notification
 *
 * The mapping is stateful (a snapshot must know what its deltas streamed), so
 * pass the same `protocol` for the frames of one turn; a fresh one is used
 * otherwise. A notification that fails the turn ends the list with its
 * `error` event. No process is involved.
 */
export function codexNotificationEvents(method, params, protocol = createCodexProtocol()) {
  try {
    const into = protocol.receive({ method, params });
    if (into.failure !== null) into.events.push({ type: 'error', message: into.failure });
    return into.events;
  } catch (error) {
    return [{ type: 'error', message: messageOf(error) }];
  }
}

/* -------------------------------------------------------------------- the turn */

/** A queue an async iterator drains; `close(value)` ends the iterator with that value. */
function createQueue() {
  const items = [];
  let closed = false;
  let value = null;
  let waiter = null;
  const wake = () => {
    const resolve = waiter;
    waiter = null;
    resolve?.();
  };
  return {
    push(item) {
      items.push(item);
      wake();
    },
    close(final) {
      closed = true;
      value = final;
      wake();
    },
    next() {
      if (items.length > 0) return Promise.resolve({ done: false, value: items.shift() });
      if (closed) return Promise.resolve({ done: true, value });
      return new Promise((resolve) => {
        waiter = () => resolve(items.length > 0
          ? { done: false, value: items.shift() }
          : { done: true, value });
      });
    },
  };
}

/** `providers.rs` `startup_timeout_error`: how far the run got when the session failed to open. */
function startupTimeoutError(waitedMs, wasAnswered) {
  const state = wasAnswered
    ? 'the agent stopped answering while its session was opening'
    : 'the agent never answered after it was launched';
  return `Agent initialization timed out after ${Math.floor(waitedMs / 1000)} s: ${state}. `
    + 'A first run or a busy computer can be this slow, so send again. If it keeps happening, check the CLI\'s login and configuration in a terminal.';
}

const CANCELLED = Object.freeze({ ok: false, error: 'cancelled', cancelled: true, timedOut: false });
const SUCCEEDED = Object.freeze({ ok: true, error: null, cancelled: false, timedOut: false });
/** How the transport says the process itself is gone, as opposed to an error answer from Codex. */
const TRANSPORT_CODES = new Set(['CLOSED', 'IDLE', 'ABORTED', 'SPAWN']);

/**
 * startCodexAppServerTurn({ harness, prompt, images, model, effort, cwd, resumeSessionId,
 *                          sandbox, signal, timeoutMs, id, launch, handleRequest,
 *                          configDir, readFileSync, spawnImpl, platform })
 * -> { state, events, stdout, cancel }
 *
 * One prompt turn, in the shape `engine-driver.js` documents. `sandbox` is
 * the DSH session's mode, or a PandaCode one. `launch` is `{ command, args?,
 * env? }`. `timeoutMs` is the transport's idle watch: no frame for that long
 * ends the turn with `timedOut`. `startupTimeoutMs` (default 20 s) bounds the
 * wait for a native thread, and `firstOutputTimeoutMs` (default 60 s) bounds
 * an open turn with no assistant text, reasoning or tool activity; `0`
 * disables either, and both fail with the last frame and the recent
 * app-server output instead of waiting for an outer budget. `onEvent({ type,
 * text })` receives the bounded, redacted app-server `stdout`/`stderr` lines
 * (the same text `driver.diagnostics()` keeps) as they arrive, so a caller can
 * put them in a worker's live output; it is called directly and cannot break
 * the turn.
 * `images` are the stored images of the prompt
 * as `{ type: 'localImage', path }` (`images.js`), sent ahead of its text.
 * `steer({ id, text })` is a message for the running turn (`steering.rs`
 * `steer` for codex): `turn/steer` on the active turn; one Codex refuses, or
 * that arrives with no turn open, waits in the driver and goes out as the next
 * `turn/start` of the same thread when the turn ends. A native `/compact`,
 * `/review` or `/goal` is held the same way even with a turn open, because
 * `turn/steer` would send it to the model as text; it is dispatched through its
 * own app-server operation at the next turn boundary, alone. Each is reported `{ type:
 * 'steer', id, text, status, mode }`: `pending`, then `delivered` or `failed`.
 * A native `userMessage` echo or a new prompt for held steers marks a `boundary`. It answers `{ ok:
 * true, mode }`, or `{ ok: false, error }` and takes nothing when the run is
 * over, the text is empty or oversized, or too many steers are waiting.
 * `handleRequest({ type, ... })` answers what
 * Codex asks of its client: an `approval` (return a boolean), a `tool`, an
 * `item/tool/call` (return its JSON result) and an `input`, a question or an
 * elicitation (return the answer that method takes). Without it a question or
 * an approval is refused with -32601, and a client-side tool gets the answer
 * PandaCode gives without host tools.
 *
 * The last `events.next()` is `{ done: true, value: { result } }`. The result
 * has `src/runner.js`'s `RunResult` fields `{ ok, error, cancelled, timedOut,
 * sessionId }`; `sessionId` is the Codex thread, to resume with next time.
 */
export function startCodexAppServerTurn(options = {}) {
  const state = {
    decoded: 0, textEvents: 0, toolCalls: 0, usage: null, sessionId: null, error: null, readerErrors: 0,
  };
  const queue = createQueue();
  const events = { next: () => queue.next(), [Symbol.asyncIterator]() { return this; } };
  const launch = isRecord(options.launch) ? options.launch : {};
  const signal = options.signal ?? null;
  const handleRequest = typeof options.handleRequest === 'function' ? options.handleRequest : null;
  const spawnImpl = typeof options.spawnImpl === 'function' ? options.spawnImpl : nodeSpawn;
  const platform = options.platform ?? process.platform;
  const readFileSync = typeof options.readFileSync === 'function' ? options.readFileSync : fs.readFileSync;
  const idleMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 0;
  /**
   * The two gates that keep a real-but-stalled app-server from consuming the
   * whole worker budget in silence. `0` turns either off; they are options so
   * a slow machine or a deliberately quiet model can be given more time.
   */
  const startupMs = Number.isFinite(options.startupTimeoutMs) && options.startupTimeoutMs >= 0
    ? options.startupTimeoutMs : STARTUP_SESSION_MS;
  const firstOutputMs = Number.isFinite(options.firstOutputTimeoutMs) && options.firstOutputTimeoutMs >= 0
    ? options.firstOutputTimeoutMs : FIRST_OUTPUT_MS;
  /** Raw app-server stdout/stderr, bounded and redacted, for the caller's live output. */
  const onOutput = typeof options.onEvent === 'function' ? options.onEvent : null;
  const effort = typeof options.effort === 'string' && options.effort.length > 0 ? options.effort : null;
  const model = typeof options.model === 'string' ? options.model : '';
  const prompt = typeof options.prompt === 'string' ? options.prompt : '';
  const images = Array.isArray(options.images) ? options.images.filter(isRecord) : [];
  const resume = typeof options.resumeSessionId === 'string' && options.resumeSessionId.length > 0
    ? options.resumeSessionId
    : null;
  // The thread's working directory: a turn without one runs where this process does.
  const cwd = typeof options.cwd === 'string' && options.cwd.length > 0 ? options.cwd : process.cwd();
  const now = () => performance.now();
  const inbound = new Map(); // rpc id of a request of Codex's -> how the transport is answered
  let requestSequence = 0;
  let protocol = null;
  let client = null;
  let child = null;
  let childExited = Promise.resolve();
  let stdout = '';
  let stderr = Buffer.alloc(0);
  let startedAt = 0;
  let answered = false;
  let harness = false; // the process was started, so stderr is worth reading (`reached_harness`)
  let watchdog = null;
  let goalTimer = null;
  let sessionTimer = null;
  let outputTimer = null;
  let initializeAnswered = false;
  let lastRequest = '';
  let lastFrame = '';
  const diagnostics = [];
  let diagnosticChars = 0;
  let stopRequested = false;
  let stopped = false;
  let finished = false;
  let outcome = null;
  let resolveEnded = null;
  const ended = new Promise((resolve) => { resolveEnded = resolve; });
  const driver = {
    state, events, stdout: () => stdout, cancel: stop, steer: steerInput, waitsForExitOnCancel: true,
    /** The bounded, redacted app-server output kept for a failure message. */
    diagnostics: () => diagnostics.map(({ kind, text }) => `${kind}: ${text}`).join('\n'),
    controlGoal: (action, options) => requestLive((reply) => protocol.controlGoal(action, reply, options)),
    controlSettings: (action, enabled) => requestLive((reply) => protocol.controlSettings(action, enabled, reply)),
    backgroundJobs: (jobId, isCurrent) => requestLive((reply) => protocol.backgroundJobs(jobId, reply, isCurrent)),
  };

  const sink = (event) => {
    state.decoded += 1;
    if (event.type === 'text') state.textEvents += 1;
    else if (event.type === 'tool-start') state.toolCalls += 1;
    else if (event.type === 'usage') state.usage = event.usage;
    else if (event.type === 'session') {
      state.sessionId = event.id;
      clearSessionTimer();
    } else if (event.type === 'error') state.error = event.message;
    if (event.type === 'text' || event.type === 'reasoning' || event.type === 'tool-start'
      || event.type === 'tool-end' || event.type === 'usage' || event.type === 'session') {
      noteAgentActivity();
    }
    queue.push(event);
  };

  /**
   * One line of app-server output, bounded and redacted. It is kept for a
   * failure message and handed to `options.onEvent` as an engine-style
   * `stdout`/`stderr` event, which is what a worker's live output reads. The
   * callback cannot break the turn.
   */
  function noteOutput(kind, value, problem = false) {
    const text = clipText(redactDiagnostic(value).trimEnd(), DIAGNOSTIC_LIMIT);
    if (text.trim().length === 0) return;
    diagnostics.push({ kind, text, problem });
    diagnosticChars += text.length;
    while (diagnosticChars > DIAGNOSTIC_KEEP && diagnostics.length > 1) {
      diagnosticChars -= diagnostics.shift().text.length;
    }
    try {
      onOutput?.({ type: kind, text: `${text}\n` });
    } catch {
      // A live-output observer must never fail the turn.
    }
  }

  let stderrLine = '';
  function noteStderr(chunk) {
    stderrLine += String(chunk);
    let end = stderrLine.indexOf('\n');
    while (end !== -1) {
      const line = stderrLine.slice(0, end).replace(/\r$/, '');
      stderrLine = stderrLine.slice(end + 1);
      noteOutput('stderr', line, true);
      end = stderrLine.indexOf('\n');
    }
    // A line that never ends must not grow without bound.
    if (stderrLine.length > 8192) {
      noteOutput('stderr', stderrLine.slice(-8192), true);
      stderrLine = '';
    }
  }

  let stdoutLine = '';
  function noteStdout(chunk) {
    stdoutLine += String(chunk);
    let end = stdoutLine.indexOf('\n');
    while (end !== -1) {
      const line = stdoutLine.slice(0, end).replace(/\r$/, '');
      stdoutLine = stdoutLine.slice(end + 1);
      noteFrame(line);
      end = stdoutLine.indexOf('\n');
    }
    if (stdoutLine.length > 16 * 1024) {
      // The frame reader skips a line this long; so does the diagnostic tap.
      stdoutLine = stdoutLine.slice(-16 * 1024);
    }
  }

  /** A compact, redacted description of one app-server line, for live output and failure messages. */
  function noteFrame(line) {
    let frame = null;
    try {
      frame = JSON.parse(line);
    } catch {
      frame = null;
    }
    const clean = clipText(redactDiagnostic(line).trim(), 600);
    if (!isRecord(frame)) {
      lastFrame = clean;
      noteOutput('stdout', clean, /\b(error|fatal|fail(?:ed|ure)?|timed out)\b/i.test(clean));
      return;
    }
    const method = field(frame, 'method');
    const frameProblem = method === 'error' || method === 'warning'
      || (method === 'mcpServer/startupStatus/updated' && field(frame.params, 'status') === 'failed')
      || (method === '' && isRecord(frame.error));
    let summary = '';
    let forward = false;
    let problem = frameProblem;
    if (method === 'error') {
      const error = frame.params?.error;
      const message = typeof error === 'string' ? error : field(error, 'message');
      const detail = field(error, 'additionalDetails');
      const retrying = frame.params?.willRetry === true ? ' [will retry]' : '';
      summary = `error: ${message}${detail ? ` (${detail})` : ''}${retrying}`;
      forward = true;
    } else if (method === 'warning') {
      summary = `warning: ${field(frame.params, 'message')}`;
      forward = true;
    } else if (method === 'thread/started') {
      const thread = isRecord(frame.params?.thread) ? frame.params.thread : {};
      summary = `thread/started ${field(thread, 'id') || field(frame.params, 'threadId')}`;
      forward = true;
    } else if (method === 'turn/started' || method === 'turn/completed') {
      summary = `${method} ${turnIdOf(frame.params)} ${field(frame.params.turn, 'status')}`.trim();
      forward = true;
    } else if (method === 'item/started' || method === 'item/completed') {
      const item = isRecord(frame.params?.item) ? frame.params.item : {};
      summary = `${method} ${field(item, 'type')} ${field(item, 'id')}`.trim();
      forward = true;
    } else if (method === 'mcpServer/startupStatus/updated') {
      const status = field(frame.params, 'status');
      if (status === 'failed') {
        summary = `mcp ${field(frame.params, 'name')} failed: ${field(frame.params, 'error')}`;
        forward = true;
      } else {
        return;
      }
    } else if (method === '') {
      if (isRecord(frame.error)) {
        summary = `response #${String(frame.id)} error: ${field(frame.error, 'message')}`;
        forward = true;
      } else {
        summary = `response #${String(frame.id)}`;
        if (frame.id === 2) {
          const threadId = threadIdOf(frame.result);
          if (threadId) summary += ` thread ${threadId}`;
        }
      }
    } else {
      return;
    }
    lastFrame = summary;
    if (forward) noteOutput('stdout', summary, problem);
  }

  function recentProblems(limit = 8, { stderr = true } = {}) {
    return diagnostics.filter((entry) => entry.problem && (stderr || entry.kind !== 'stderr'))
      .slice(-limit).map(({ kind, text }) => `${kind}: ${text}`).join('\n');
  }

  function lastFrameText() {
    return lastFrame ? `Last app-server frame: ${clipText(lastFrame, 600)}` : 'The app-server sent no frame.';
  }

  function sessionTimeoutMessage() {
    const seconds = Math.max(1, Math.round(startupMs / 1000));
    const stage = lastRequest ? `the last request was ${lastRequest}` : 'the handshake was starting';
    let message = `Codex app-server did not return a native session within ${seconds}s (${stage}; `
      + `initialize answered: ${initializeAnswered ? 'yes' : 'no'}). ${lastFrameText()}`;
    const problems = clipText(recentProblems(4, { stderr: false }), 2000);
    if (problems) message += `\nRecent app-server output:\n${problems}`;
    return `${message}\nCheck \`codex login status\` and the app-server configuration; `
      + 'run `codex app-server` in a terminal to see the same error.';
  }

  function firstOutputTimeoutMessage() {
    const seconds = Math.max(1, Math.round(firstOutputMs / 1000));
    const problems = clipText(recentProblems(4, { stderr: false }), 2000);
    let message = `Codex started a turn but produced no assistant text, reasoning or tool activity within ${seconds}s. `
      + lastFrameText();
    if (problems) message += `\nRecent app-server output:\n${problems}`;
    return `${message}\nThe app-server connection is healthy, so this is its model/workspace backend or a turn that never streamed. `
      + 'Check `codex login status` and retry.';
  }

  function idleTimeoutMessage() {
    const base = `timed out after ${idleMs}ms${state.sessionId ? '' : ' before a native session was returned'}`;
    const problems = clipText(recentProblems(6), 2400);
    if (problems.length === 0) return base;
    return `${base} with no app-server frame. ${lastFrameText()}\nRecent app-server output:\n${problems}`;
  }

  function clearSessionTimer() {
    if (sessionTimer !== null) clearTimeout(sessionTimer);
    sessionTimer = null;
  }

  function clearOutputTimer() {
    if (outputTimer !== null) clearTimeout(outputTimer);
    outputTimer = null;
  }

  function armSessionGate() {
    clearSessionTimer();
    if (startupMs === 0 || finished) return;
    sessionTimer = setTimeout(() => {
      sessionTimer = null;
      if (finished || state.sessionId) return;
      fail(sessionTimeoutMessage());
    }, startupMs);
    sessionTimer.unref?.();
  }

  /** An open `turn/start` with no agent activity yet; the notification and the answer both arm it. */
  let outputGate = false;
  function armOutputGate() {
    if (outputGate || finished || firstOutputMs === 0) return;
    outputGate = true;
    clearOutputTimer();
    outputTimer = setTimeout(() => {
      outputTimer = null;
      if (finished || !outputGate) return;
      outputGate = false;
      fail(firstOutputTimeoutMessage());
    }, firstOutputMs);
    outputTimer.unref?.();
  }

  function closeOutputGate() {
    outputGate = false;
    clearOutputTimer();
  }

  function noteAgentActivity() {
    if (!outputGate) return;
    outputGate = false;
    clearOutputTimer();
  }

  function clearTimers() {
    if (watchdog !== null) clearTimeout(watchdog);
    if (goalTimer !== null) clearTimeout(goalTimer);
    watchdog = null;
    goalTimer = null;
    clearSessionTimer();
    closeOutputGate();
    // Flush a diagnostic line that never got its newline before the process ends.
    if (stderrLine.trim().length > 0) {
      noteOutput('stderr', stderrLine, true);
      stderrLine = '';
    }
    if (stdoutLine.trim().length > 0) {
      noteFrame(stdoutLine);
      stdoutLine = '';
    }
  }

  function endWith(value) {
    if (finished) return;
    finished = true;
    outcome = value;
    clearTimers();
    // `steers_ended`: an accepted live steer was taken by a run that ended well; the rest never reached Codex.
    // (The protocol's events are sunk as they are made.)
    protocol?.steersEnded(value?.ok === true);
    resolveEnded();
  }

  /**
   * `steering.rs` `steer` for codex: a message for the running agent (the module
   * comment). It answers `{ ok: true, mode }`, or `{ ok: false, error }` and takes
   * nothing when the run is over, the text is empty or oversized, or too many
   * steers are waiting.
   */
  function steerInput(input = {}) {
    const id = typeof input?.id === 'string' ? input.id : '';
    const body = typeof input?.text === 'string' ? input.text.trim() : '';
    if (finished || stopped || child === null) return { ok: false, error: 'The turn is over; the message stays queued.' };
    if (body === '' || Buffer.byteLength(body, 'utf8') > STEER_LIMIT) return { ok: false, error: 'Write a steering message under 16 MiB.' };
    if (protocol.steerCount() >= MAX_STEERS) return { ok: false, error: 'Too many steering messages are waiting; the message stays queued.' };
    const accepted = protocol.steer(id, body);
    apply(accepted.step);
    return { ok: true, mode: accepted.mode };
  }

  // Once stopped, nothing the process says any more fails the run.
  const fail = (message) => {
    if (stopped) return;
    endWith({ ok: false, error: message, cancelled: false, timedOut: false });
  };

  // Once stdin is closed for the process, an answer that arrives late is dropped, not written.
  const canWrite = () => Boolean(child?.stdin?.writable);

  function send(message) {
    if (message.method !== undefined) {
      lastRequest = message.method;
      if (message.method === 'turn/start' || message.method === 'thread/compact/start'
        || message.method === 'review/start') armOutputGate();
      if (message.id === undefined) {
        client.notify(message.method, message.params);
        return;
      }
      const rpcId = message.id;
      client.request(message.method, message.params).then(
        (result) => receive({ id: rpcId, result }),
        (error) => {
          // The process closing or going idle is for the `closed` handler to report.
          if (error instanceof RpcError && TRANSPORT_CODES.has(error.code)) return;
          const data = isRecord(error?.data) ? { data: error.data } : {};
          receive({ id: rpcId, error: { code: error?.code, message: messageOf(error), ...data } });
        },
      );
      return;
    }
    // The answer to a request of Codex's.
    const waiting = inbound.get(message.id);
    inbound.delete(message.id);
    if (!waiting || !canWrite()) return;
    if (isRecord(message.error)) {
      waiting.reject(new RpcError(message.error.code, message.error.message, message.error.data));
    } else {
      waiting.resolve(message.result);
    }
  }

  /** `apply_step`: the frames first, then a failure, then the end of the run. */
  function apply(into) {
    for (const message of into.write) send(message);
    if (into.failure !== null) {
      fail(into.failure);
      return;
    }
    armGoals();
    if (into.done) endWith(stopRequested ? CANCELLED : SUCCEEDED);
  }

  function requestLive(request) {
    if (finished || stopRequested) return Promise.resolve({ ok: false, error: 'This Codex turn has ended.' });
    return new Promise((resolve) => {
      const reply = (result) => resolve(result);
      try {
        apply(request(reply));
        void ended.then(() => reply({ ok: false, error: 'This Codex turn has ended.' }));
      } catch (error) {
        reply({ ok: false, error: messageOf(error) });
      }
    });
  }

  function receive(frame) {
    // Frames read after Stop are skipped, as the run loop does.
    if (stopped || finished) return;
    answered = true;
    if (frame.id === 1 && frame.method === undefined && Object.hasOwn(frame, 'result')) initializeAnswered = true;
    // A child thread's turn must not arm or close this turn's first-output gate.
    const eventThread = field(frame.params, 'threadId');
    const ownThread = eventThread === '' || eventThread === state.sessionId;
    if (frame.method === 'turn/started' && ownThread) armOutputGate();
    else if (frame.method === 'turn/completed' && ownThread) closeOutputGate();
    if (protocol.phase === 0) arm(Math.min(now() + STARTUP_STEP_MS, startedAt + STARTUP_LIMIT_MS));
    let into;
    try {
      into = protocol.receive(frame);
    } catch (error) {
      fail(messageOf(error));
      return;
    }
    apply(into);
  }

  /** The run loop's one deadline: startup while the session opens, STOP_GRACE once stopped. */
  function arm(deadline) {
    if (watchdog !== null) clearTimeout(watchdog);
    watchdog = setTimeout(() => {
      watchdog = null;
      if (finished) return;
      if (stopped) {
        endWith(CANCELLED);
      } else if (protocol.phase === 0) {
        fail(startupTimeoutError(now() - startedAt, answered));
      }
    }, Math.max(0, deadline - now()));
    watchdog.unref?.();
  }

  function armGoals() {
    if (goalTimer !== null) clearTimeout(goalTimer);
    goalTimer = null;
    const next = protocol.goalDeadline();
    if (next === null) return;
    goalTimer = setTimeout(() => {
      goalTimer = null;
      if (finished) return;
      try {
        apply(protocol.goalTick());
      } catch (error) {
        fail(messageOf(error));
      }
    }, Math.max(0, next - now()));
    goalTimer.unref?.();
  }

  function rejectInbound(rpcId, error) {
    const waiting = inbound.get(rpcId);
    inbound.delete(rpcId);
    if (!waiting || !canWrite()) return;
    waiting.reject(error instanceof RpcError ? error : new RpcError(-32603, messageOf(error)));
  }

  /** What the protocol answers a request it does not know: -32601, with the same message. */
  const unsupported = (rpcId) => rejectInbound(
    rpcId,
    new RpcError(-32601, 'This client does not support this interactive request'),
  );

  function forward(call, rpcId, onAnswer) {
    if (handleRequest === null) {
      unsupported(rpcId);
      return;
    }
    Promise.resolve()
      .then(() => handleRequest(call))
      .then((answer) => {
        try {
          onAnswer(answer);
        } catch (error) {
          rejectInbound(rpcId, new RpcError(-32602, messageOf(error)));
        }
      }, (error) => rejectInbound(rpcId, new RpcError(-32603, messageOf(error))));
  }

  function answerApproval(request) {
    forward(
      { type: 'approval', method: request.method, params: request.params, label: request.label },
      request.rpcId,
      (answer) => {
        // A call the handler does not take gets what an unknown request gets.
        if (answer === undefined) unsupported(request.rpcId);
        else apply(protocol.approvalStep(request.id, Boolean(answer && typeof answer === 'object' ? answer.approved : answer)));
      },
    );
  }

  function answerInput(request) {
    forward({ type: 'input', method: request.method, data: request.data }, request.rpcId, (response) => {
      if (response === undefined) {
        unsupported(request.rpcId);
        return;
      }
      // The reference keeps an invalidly answered question open for its window; a handler has no
      // second try, so Codex is told the answer was refused.
      apply(protocol.userInput(request.id, response));
    });
  }

  function answerTool(call) {
    if (handleRequest === null) {
      send(protocol.hostReply(call.rpcId, null, 'Host tools are unavailable in this client'));
      return;
    }
    Promise.resolve()
      .then(() => handleRequest({ type: 'tool', method: call.method, params: call.params }))
      .then(
        (value) => [value, value === undefined ? 'Host tools are unavailable in this client' : null],
        (error) => [null, messageOf(error)],
      )
      .then(([value, error]) => {
        let reply;
        try {
          reply = protocol.hostReply(call.rpcId, value, error);
        } catch {
          reply = protocol.hostReply(call.rpcId, null, 'Host tool result is not JSON');
        }
        send(reply);
      });
  }

  /** `RunInput::Stop`: pending requests are declined, the turn is interrupted, and 3 s are given. */
  function stop() {
    if (stopRequested || finished) return false;
    stopRequested = true;
    try {
      const pausing = protocol.stopGoal();
      if (pausing !== null) {
        // A goal is active: it is paused before anything else, so that Codex schedules no further turn.
        apply(protocol.cancelRequests());
        apply(pausing);
        armGoals();
      } else {
        stopped = true;
        apply(protocol.cancelRequests());
        send(protocol.cancel());
        arm(now() + STOP_GRACE_MS);
      }
    } catch (error) {
      fail(messageOf(error));
    }
    return true;
  }

  async function teardown() {
    if (client !== null) {
      // `finish_child`: stdin goes first; a harness that exits on EOF gets FINISH_GRACE to, then it is killed.
      try {
        child?.stdin?.end();
      } catch {
        // Already gone.
      }
      let grace = null;
      await Promise.race([client.closed, new Promise((resolve) => { grace = setTimeout(resolve, FINISH_GRACE_MS); })]);
      if (grace !== null) clearTimeout(grace);
      client.close();
      // Closing JSON-RPC can start an asynchronous process-tree kill. Codex
      // still owns the thread writer until the actual app-server process exits.
      await childExited;
    }
    signal?.removeEventListener?.('abort', stop);
    // `diagnostics::failure` once the harness was reached: the cause stderr names, then the end of stderr.
    const failed = harness && outcome.error !== null && !outcome.cancelled && !outcome.timedOut;
    const error = failed ? diagnosticsFailure(outcome.error, utf8Decode.decode(stderr).trim()) : outcome.error;
    if (failed) {
      state.error = error;
      queue.push({ type: 'error', message: error });
    }
    queue.close({ result: { ...outcome, error, sessionId: state.sessionId ?? resume } });
  }

  /* -------------------------------------------------- what `run_inner` refuses first */

  let mode = null;
  let refused = null;
  try {
    validateCodexEffort(effort);
    mode = codexPermissionMode(options.sandbox);
    codexPermissions(mode);
  } catch (error) {
    refused = messageOf(error);
  }
  if (refused !== null || signal?.aborted === true) {
    outcome = refused === null ? CANCELLED : { ok: false, error: refused, cancelled: false, timedOut: false };
    finished = true;
    void teardown();
    return driver;
  }

  /* ------------------------------------------------------------------- the process */

  const extra = Object.fromEntries(Object.entries(launch.env ?? {}).filter(([, value]) => typeof value === 'string' && value.length > 0));
  const env = mergeChildEnv(platform, process.env, extra);
  const args = [
    ...(Array.isArray(launch.args) ? launch.args.map(String) : []),
    ...codexAppServerArgs({ configDir: options.configDir, cwd, env, platform, readFileSync }),
  ];
  // The transport owns the process; its handle is kept to close stdin first at the end.
  const capturing = (command, commandArgs, spawnOptions) => {
    const spawned = spawnImpl(command, commandArgs, spawnOptions);
    if (child === null) {
      child = spawned;
      childExited = new Promise((resolve) => {
        const exited = () => {
          child.removeListener?.('exit', exited);
          child.removeListener?.('close', exited);
          child.removeListener?.('error', spawnFailed);
          resolve();
        };
        const spawnFailed = () => { if (!child.pid) exited(); };
        if (child.exitCode != null || child.signalCode != null || typeof child.once !== 'function') exited();
        else {
          child.once('exit', exited);
          child.once('close', exited);
          child.on('error', spawnFailed);
        }
      });
    }
    return spawned;
  };
  startedAt = now();
  harness = true;
  try {
    client = openJsonRpcProcess({
      command: typeof launch.command === 'string' && launch.command.length > 0 ? launch.command : 'codex',
      args,
      cwd: options.cwd ?? undefined,
      env,
      timeoutMs: idleMs,
      spawnImpl: capturing,
      platform,
      onStderr: (chunk) => {
        stderr = Buffer.concat([stderr, Buffer.from(chunk)]).subarray(-STDERR_LIMIT);
        noteStderr(chunk);
      },
    });
  } catch (error) {
    endWith({ ok: false, error: `Could not start codex: ${messageOf(error)}`, cancelled: false, timedOut: false });
    void teardown();
    return driver;
  }
  // The raw output so far, for the engine's final-text fallback; the same tap
  // is compacted and redacted for the caller's live output and diagnostics.
  child?.stdout?.on?.('data', (chunk) => {
    const text = String(chunk);
    stdout += text;
    if (stdout.length > STDOUT_KEEP_BYTES) stdout = stdout.slice(-STDOUT_KEEP_BYTES);
    noteStdout(text);
  });
  client.onNotification((method, params) => receive({ method, params }));
  client.onRequest((method, params) => {
    // The turn is waiting for the client (an approval, a question, a host
    // tool), not stalled: the first-output gate must not fire while the user
    // is deciding.
    noteAgentActivity();
    // The transport answers with the frame's own id; the protocol needs one of its own to reply to.
    requestSequence += 1;
    const rpcId = `request-${requestSequence}`;
    return new Promise((resolve, reject) => {
      inbound.set(rpcId, { resolve, reject });
      receive({ id: rpcId, method, params });
    });
  });
  client.closed.then((closed) => {
    if (finished) return;
    if (stopped) {
      endWith(CANCELLED);
      return;
    }
    const cause = closed.error;
    if (cause?.code === 'IDLE') {
      endWith({ ok: false, error: idleTimeoutMessage(), cancelled: false, timedOut: true });
    } else if (cause?.code === 'SPAWN') {
      fail(`Could not start codex: ${cause.message}`);
    } else if (cause !== null) {
      fail(cause.message); // the frame reader failed
    } else {
      fail('Agent exited before completing its response');
    }
  });

  protocol = createCodexProtocol(
    { mode, cwd, model, effort, prompt, images, skill: options.skill, resumeSessionId: resume, now,
      mcpServer: options.mcpServer, codexSettings: options.codexSettings, ephemeral: options.ephemeral },
    {
      contextUsage: (usage) => { state.contextUsage = usage; },
      event: sink, approval: answerApproval, input: answerInput, tool: answerTool,
      goal: (goal) => {
        state.goal = goal;
        options.onGoal?.(goal);
      },
      turnStarted: (turn) => options.onTurnStarted?.(turn),
    },
  );
  state.children = protocol.children;
  signal?.addEventListener?.('abort', stop, { once: true });
  arm(startedAt + STARTUP_STEP_MS);
  send(protocol.initial());
  armSessionGate();
  void ended.then(teardown);
  return driver;
}

export default startCodexAppServerTurn;
