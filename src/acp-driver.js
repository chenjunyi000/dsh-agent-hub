/**
 * One turn of an ACP agent (Agent Client Protocol: JSON-RPC over stdio), as
 * the session engine consumes it.
 *
 * Ported from PandaCode's `providers/acp.rs`: the handshake, the session it
 * opens or resumes, the mode / model / reasoning it selects before the first
 * prompt (`Protocol::acp`, `acp_mode`, `mode_fallback`, `acp_model`,
 * `acp_effort`, `acp_turn_end`, `cached_auth_method`), and the frames ACP
 * shares with Kimi (`providers.rs` `Protocol::kimi`, `kimi_tool`,
 * `kimi_prompt`, `tool_update`, `tool_paths`). Kimi itself runs as the
 * reference runs it, with its own session setup (`Protocol::kimi` results 1
 * to 6, `kimi_config_options`, `kimi_model`, `kimi_effort`). The process and
 * the framing belong to `jsonrpc-stdio.js`; this module owns the methods.
 *
 * startAcpTurn(options) -> { state, events, stdout, cancel }, the shape of
 * `engine-driver.js`. On top of its options:
 *
 *   launch        { command, args, env? }  how to start the agent; the driver
 *                 knows no harness's argv
 *   handleRequest (method, params, protocol) -> result  the answers to the
 *                 agent's own requests (permissions, input, fs, terminal).
 *                 Without one, or on `undefined` or a throw, the request is
 *                 answered -32601: it is never left open
 *   sandbox       the DSH session's sandbox, read as PandaCode's task mode
 *                 (`acpTaskMode`)
 *   images        content blocks that are already encoded (`attachments.rs`
 *                 `load`), sent ahead of the prompt text
 *   spawnImpl / platform                    a fake process, in tests
 *
 * `steer({ id, text })` is a message for the running agent (`acp.rs`
 * `acp_steer`). OpenCode and Devin fold a second `session/prompt` into their
 * running loop, so they steer live; every other harness has the text wait in
 * the driver, and it goes out as the next `session/prompt` of the same session
 * when the current one ends. Either way the agent's answer to it arrives in
 * this run. Each steer is reported as `{ type: 'steer', id, text, status, mode }`:
 * `pending` on acceptance, `delivered` once it is sent, `failed` when the run
 * ends before that, so the caller keeps the message queued. It answers
 * `{ ok: true, mode }`, or `{ ok: false, error }` and takes nothing when the
 * run is over, the text is empty or oversized, or too many steers are waiting.
 *
 * Native slash commands have no RPC of their own: the engine hands the exact
 * `/name args` text as `prompt`, and it goes out as one text block of
 * `session/prompt`. `available_commands_update` frames are merged per session,
 * so a late batch or an empty frame cannot erase commands already offered.
 *
 * The last `events.next()` carries `{ result: { ok, error, cancelled,
 * timedOut, sessionId } }`. Every stdout line is a frame here, so `stdout()`
 * is empty: there is no raw text to fall back to.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { reserveKiloStartup } from './kilo-startup.js';
import { openJsonRpcProcess, RpcError } from './jsonrpc-stdio.js';
import { childEnvValue, mergeChildEnv, removeChildEnv } from './child-env.js';
import { acpPromptCommands, isAcpPermissionCommand, isAcpReadOnlyDiagnostic, slashCommandNames } from './slash-catalog.js';
import { ACP_LAUNCH, deepseekResumeId, deepseekSavedSession } from './acp-harnesses.js';
import { VERSION } from './version.js';

/** `Protocol::initial`: ACP v1, and no client capability at all, so the agent runs its own tools. */
const PROTOCOL_VERSION = 1;
/** The reference sends `{ name: 'pandacode', version: '0.1.0' }`; this plugin names itself. */
const DEFAULT_CLIENT_INFO = Object.freeze({ name: 'dsh-agent-deck', version: VERSION });

/** Time a harness has to answer each startup step; any frame renews it (`providers.rs` STARTUP_STEP). */
const STARTUP_STEP_MS = 120 * 1000;
/** Ceiling on the whole startup, so a chatty agent that never reaches the prompt still ends (STARTUP_LIMIT). */
const STARTUP_LIMIT_MS = 300 * 1000;
/** After a finished turn closes stdin, the agent has this long to exit on its own (FINISH_GRACE). */
const FINISH_GRACE_MS = 1000;
/** After a stop the agent has this long to settle its cancelled prompt (run loop: `deadline = now + 3s`). */
const STOP_GRACE_MS = 3000;
/** `acp.rs::options` looks at this many `configOptions`; `choices` keeps at most MODEL_CATALOG_LIMIT of one. */
const OPTION_SCAN_LIMIT = 64;
const CHOICE_LIMIT = 10000;
/** `acp.rs` `MAX_STEERS`: the steers one run may have waiting. */
const MAX_STEERS = 16;
/** `crate::MESSAGE_LIMIT`: the bytes one steering message may take. */
const STEER_LIMIT = 16 * 1024 * 1024;
/** `acp.rs`: the harnesses that fold a second `session/prompt` into their running loop, and so steer live. */
const LIVE_STEER_HARNESSES = Object.freeze(['opencode', 'devin']);
/** `providers.rs`: the byte limits of a tool card. */
const TOOL_INPUT_LIMIT = 4096;
const TOOL_OUTPUT_LIMIT = 8192;
const TOOL_CACHE_LIMIT = 64;
const PREVIEW_TRUNCATED = '\n[Preview truncated]';
const NON_TEXT_OMITTED = '[Non-text content omitted]';
/** `ToolInput` serializes these keys of a tool's arguments first. */
const TOOL_INPUT_FIRST = Object.freeze(['command', 'file_path', 'path', 'pattern', 'query', 'url', 'description']);
const NON_TEXT_TYPES = Object.freeze(['image', 'inputImage', 'image_url', 'audio', 'inputAudio', 'video', 'document']);
const CREDENTIAL_NAMES = Object.freeze(['api_key', 'apikey', 'api-key', 'access_token', 'refresh_token', 'client_secret', 'password', 'authorization', 'auth_token']);
const WRITE_KINDS = Object.freeze(['edit', 'delete', 'move']);
const WINDOWS_RESERVED = Object.freeze(['CON', 'PRN', 'AUX', 'NUL', 'CONIN$', 'CONOUT$', 'COM¹', 'COM²', 'COM³', 'LPT¹', 'LPT²', 'LPT³']);
/** Harnesses whose ACP mode is their approval policy (`acp_mode` `permission_modes`). */
const PERMISSION_MODES = Object.freeze(['opencode', 'kilo', 'commandcode', 'cline', 'devin']);
/** Harnesses with no read-only session mode: plan mode is the prompt prefix and declined permission requests. */
const PLAN_PREFIX_HARNESSES = Object.freeze(['grok', 'deepseek', 'muse', 'hermes']);
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** `acp.rs::GROK_SIGN_IN`. */
export const GROK_SIGN_IN = 'Grok Build is not signed in. Run `grok login` in a terminal, then send again.';
/** `acp.rs::READ_ONLY_PLAN_PREFIX`. */
export const READ_ONLY_PLAN_PREFIX = 'Plan mode is on for this session: work read-only. Investigate with read-only tools, then reply with a concrete, step-by-step plan. Do not edit files or run commands that change state; requests to do so will be declined.';

/** Each harness's own `SIGN_IN` (`commandcode.rs`, `cline.rs`, `kilo.rs`, `devin.rs`) and Copilot's line in `Protocol::acp`. */
const SIGN_IN = Object.freeze({
  'github-copilot': 'GitHub Copilot CLI requires sign-in. Run `copilot login` in a terminal, then retry.',
  commandcode: 'Command Code is not signed in. Run `command-code login` in a terminal, or save an API key in Settings → Agents, then send again.',
  cline: 'Cline is not signed in. Run `cline auth` in a terminal, then send again.',
  kilo: 'Kilo Code requires sign-in. Run `kilo auth login` in a terminal, then send again.',
  devin: 'Devin is not signed in. Run `devin auth login` in a terminal, then send again.',
});

/** The Hermes lines of `Protocol::acp`: what its error text says about its setup, and the guidance for it. */
const HERMES_GUIDANCE = Object.freeze([
  ['No LLM provider configured', "Hermes Agent has no inference provider configured. Run `hermes model` or set model.provider in ~/.hermes/config.yaml (e.g. 'openrouter'), then retry."],
  ['ProviderNotConfiguredError', "Hermes Agent has no inference provider configured. Run `hermes model` or set model.provider in ~/.hermes/config.yaml (e.g. 'openrouter'), then retry."],
  ['No endpoints found that support tool use', 'The configured Hermes Agent model does not support tool use. Run `hermes model` to select a model that supports function calling, then retry.'],
  ['Key limit exceeded', 'Hermes Agent inference failed: API key quota or credit limit exceeded. Check your provider account credits/limits or choose a free model with `hermes model`.'],
]);

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** `providers.rs::field`: a string field, or ''. */
function field(value, key) {
  return isRecord(value) && typeof value[key] === 'string' ? value[key] : '';
}

/** `Value::get(key).is_some()`: the key is there, even when its value is null. */
function present(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function presentValue(value, key) {
  return present(value, key) && value[key] !== null && value[key] !== undefined;
}

/** `Value::as_u64` as the frames use it: a non-negative integer. */
function count(value) {
  return Number.isInteger(value) && value >= 0 && !Object.is(value, -0) ? value : null;
}

/** `providers.rs::valid_model_id`. */
function validModelId(id) {
  return id !== '' && id.length <= 200 && !CONTROL.test(id);
}

/** `providers.rs::validate_reasoning_effort` for Kimi: on or off, or the model's levels, as one word that `-` and `_` may join. */
function validKimiEffort(value) {
  return value !== '' && value.length <= 64 && /^[A-Za-z0-9_-]+$/.test(value);
}

/**
 * The session mode Kimi's engine means by a PandaCode task mode (`Protocol::kimi`,
 * `wanted`). Kimi ACP's mode descriptions may be stale: the actual engine uses
 * yolo for routine auto-approval and auto for unattended execution (including
 * sensitive operations).
 */
export function kimiWantedMode(mode) {
  if (mode === 'auto') return 'yolo';
  if (mode === 'plan') return 'plan';
  if (mode === 'full') return 'auto';
  return 'default';
}

/** `providers.rs::model_text`: control characters dropped, cut to `limit` characters, or `fallback` when blank. */
function modelText(value, fallback, limit) {
  const trimmed = Array.from((typeof value === 'string' ? value : '').replace(CONTROL, '')).slice(0, limit).join('').trim();
  return trimmed === '' ? fallback : trimmed;
}

function positive(value, fallback) {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/* ------------------------------------------------ bounded text (`providers.rs` `Preview`) */

/** The first `end` bytes of `bytes`, cut on a character boundary. */
function utf8Prefix(bytes, end) {
  let cut = end;
  while (cut > 0 && cut < bytes.length && (bytes[cut] & 0xc0) === 0x80) cut -= 1;
  return bytes.subarray(0, cut).toString('utf8');
}

/** `Preview`: a byte-bounded buffer that says when it dropped something. */
function createPreview(limit) {
  const chunks = [];
  let size = 0;
  let truncated = false;
  return {
    get truncated() {
      return truncated;
    },
    truncate() {
      truncated = true;
    },
    text(value) {
      if (truncated || typeof value !== 'string') return;
      const bytes = Buffer.from(value, 'utf8');
      if (size + bytes.length > limit) truncated = true;
      chunks.push(utf8Prefix(bytes, Math.max(0, limit - size)));
      size = Math.min(limit, size + bytes.length);
    },
    /** The marker is part of the limit. */
    finish() {
      const text = chunks.join('');
      if (!truncated) return text;
      const room = Math.max(0, limit - Buffer.byteLength(PREVIEW_TRUNCATED));
      return `${utf8Prefix(Buffer.from(text, 'utf8'), room)}${PREVIEW_TRUNCATED}`;
    },
  };
}

/** `providers.rs::limited`. */
function limited(text, limit) {
  const preview = createPreview(limit);
  preview.text(text);
  return preview.finish();
}

/** `providers.rs::content_preview`: the text of a tool's `content`, in the shapes ACP agents send. */
function contentPreview(value, limit) {
  const preview = createPreview(limit);
  const walk = (item, depth) => {
    if (preview.truncated) return;
    if (depth > 8) {
      preview.text('[Nested content omitted]');
      return;
    }
    if (typeof item === 'string') {
      preview.text(item);
      return;
    }
    if (Array.isArray(item)) {
      for (let index = 0; index < Math.min(item.length, 128); index += 1) {
        if (index > 0) preview.text('\n');
        walk(item[index], depth + 1);
        if (preview.truncated) break;
      }
      if (item.length > 128) preview.truncate();
      return;
    }
    if (!isRecord(item)) return;
    switch (field(item, 'type')) {
      case 'text':
      case 'inputText':
        preview.text(field(item, 'text'));
        return;
      case 'content':
        walk(item.content, depth + 1);
        return;
      case 'resource':
        if (isRecord(item.resource) && typeof item.resource.text === 'string') preview.text(item.resource.text);
        else preview.text('[Binary resource omitted]');
        return;
      case 'resource_link':
        preview.text(field(item, 'name'));
        preview.text('\n');
        preview.text(field(item, 'uri'));
        return;
      case 'diff':
        preview.text(field(item, 'path'));
        preview.text('\n--- Before\n');
        preview.text(field(item, 'oldText'));
        preview.text('\n+++ After\n');
        preview.text(field(item, 'newText'));
        return;
      case 'terminal':
        preview.text('Terminal: ');
        preview.text(field(item, 'terminalId'));
        preview.text(' (output not supplied)');
        return;
      default:
        preview.text(NON_TEXT_OMITTED);
    }
  };
  walk(value, 0);
  return preview.finish();
}

/** `ToolInput`: an object's usual argument keys first, the rest in their own order. */
function toolInput(value) {
  if (!isRecord(value)) return value;
  const out = {};
  for (const key of TOOL_INPUT_FIRST) {
    if (present(value, key)) out[key] = value[key];
  }
  for (const [key, entry] of Object.entries(value)) {
    if (!TOOL_INPUT_FIRST.includes(key)) out[key] = entry;
  }
  return out;
}

/** `providers.rs::preview_json`: a string as it is, anything else as pretty JSON. */
function previewJson(value, limit) {
  const preview = createPreview(limit);
  if (typeof value === 'string') preview.text(value);
  else if (value !== null && value !== undefined) preview.text(JSON.stringify(toolInput(value), null, 2));
  return preview.finish();
}

/** `ToolOutput`: binary resources and opaque metadata are left out of a structured result. */
function toolOutput(value) {
  if (Array.isArray(value)) return value.map(toolOutput);
  if (isRecord(value)) {
    if (NON_TEXT_TYPES.includes(field(value, 'type'))) return NON_TEXT_OMITTED;
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      if (key !== '_meta' && key !== 'blob' && key !== 'base64') out[key] = toolOutput(entry);
    }
    return out;
  }
  if (typeof value === 'string' && (value.startsWith('data:image/') || value.startsWith('data:audio/'))) return NON_TEXT_OMITTED;
  return value;
}

/** `providers.rs::output_json`. */
function outputJson(value, limit) {
  if (typeof value === 'string') {
    return limited(value.startsWith('data:image/') || value.startsWith('data:audio/') ? NON_TEXT_OMITTED : value, limit);
  }
  const preview = createPreview(limit);
  const projected = toolOutput(value);
  preview.text(typeof projected === 'string' ? projected : JSON.stringify(projected, null, 2));
  return preview.finish();
}

/** `providers.rs::tool_write_paths`: the file a tool names in its arguments, for the argument shapes that report one. */
function toolWritePaths(name, input) {
  if (name === 'Bash' || name === 'Command') return [];
  if (name !== 'Write' && name !== 'Edit' && name !== 'MultiEdit' && name !== 'NotebookEdit') return null;
  let parsed;
  try {
    parsed = JSON.parse(input);
  } catch {
    return null;
  }
  const key = name === 'NotebookEdit' ? 'notebook_path' : 'file_path';
  const path = isRecord(parsed) && typeof parsed[key] === 'string' && Buffer.byteLength(parsed[key]) <= 4096 ? parsed[key] : null;
  return path === null ? [] : [path];
}

/* --------------------------------------------------------- startup failures */

/** `diagnostics.rs::clean`: ANSI escapes and control characters dropped, credential lines replaced. */
function cleanText(text) {
  let out = '';
  let escape = false;
  for (const ch of typeof text === 'string' ? text : '') {
    if (escape) {
      if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')) escape = false;
    } else if (ch === '\u001b') {
      escape = true;
    } else if (!CONTROL.test(ch) || ch === '\n' || ch === '\t') {
      out += ch;
    }
  }
  return out.split('\n').map((line) => {
    const lower = line.toLowerCase();
    const credential = lower.includes('bearer ')
      || (CREDENTIAL_NAMES.some((name) => lower.includes(name)) && (lower.includes('=') || lower.includes(':')));
    return credential ? '[Credential detail omitted]' : line;
  }).join('\n');
}

/** `diagnostics.rs::tail`: the last `limit` characters, marked when something was cut. */
function tail(text, limit) {
  const chars = Array.from(text);
  if (chars.length <= limit) return text;
  return `…${chars.slice(chars.length - limit).join('')}`;
}

/**
 * `diagnostics.rs::failure`: the error, then the last line of the diagnostic
 * that looks like a cause, then the end of the diagnostic.
 */
export function diagnosticFailure(error, diagnostic) {
  const cleanError = cleanText(error);
  const cleanDiagnostic = cleanText(diagnostic);
  const lines = cleanDiagnostic.split('\n').map((line) => line.trim()).filter((line) => line !== '');
  let cause = null;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const lower = lines[index].toLowerCase();
    if (!lower.includes('warning') && !lower.startsWith('at ') && !lower.startsWith('file ')
      && (lower.includes('error') || lower.includes('exception') || lower.includes('failed') || lower.includes('fatal'))) {
      cause = lines[index];
      break;
    }
  }
  let result = Array.from(cleanError.trim()).slice(0, 1200).join('');
  if (cause !== null && !cleanError.includes(cause)) result += `\n${tail(cause, 800)}`;
  const details = tail(cleanDiagnostic.trim(), 2400);
  if (details !== '' && details !== result && details !== cause) result += `\nDetails:\n${details}`;
  return result;
}

/** `providers.rs::startup_timeout_error`. */
function startupTimeoutError(waitedMs, answered) {
  const noted = answered
    ? 'the agent stopped answering while its session was opening'
    : 'the agent never answered after it was launched';
  return `Agent initialization timed out after ${Math.floor(waitedMs / 1000)} s: ${noted}. A first run or a busy computer can be this slow, so send again. If it keeps happening, check the CLI's login and configuration in a terminal.`;
}

/* ------------------------------------------------------------- launch settings (`acp.rs`) */

/** `acp.rs::grok_permission_mode`: the flag Grok Build takes at launch for a PandaCode task mode. */
export function acpGrokPermissionMode(mode) {
  if (mode === 'full') return 'bypassPermissions';
  if (mode === 'auto') return 'acceptEdits';
  return 'default';
}

/** `acp.rs::configuration`: OpenCode's inline settings for a task mode, as the `OPENCODE_CONFIG_CONTENT` it is launched with. */
export function acpConfiguration(mode, inherited = process.env.OPENCODE_CONFIG_CONTENT) {
  const permission = mode === 'full'
    ? { '*': 'allow' }
    : mode === 'auto'
      ? { '*': 'ask', read: 'allow', glob: 'allow', grep: 'allow', edit: 'allow' }
      // Investigation stays open: web lookups run; reads outside the project ask.
      : mode === 'plan'
        ? { '*': 'deny', read: 'allow', glob: 'allow', grep: 'allow', list: 'allow', lsp: 'allow', webfetch: 'allow', websearch: 'allow', external_directory: 'ask' }
        : { '*': 'ask', read: 'allow', glob: 'allow', grep: 'allow' };
  // Inline settings have the highest documented precedence and are private to
  // this process. What is already there is kept, except permissions, which
  // follow the explicitly selected policy.
  let inline = {};
  try {
    const parsed = JSON.parse(typeof inherited === 'string' ? inherited : '');
    if (isRecord(parsed)) inline = parsed;
  } catch {
    // No usable inline settings.
  }
  inline.permission = permission;
  if (!isRecord(inline.agent)) inline.agent = {};
  for (const name of ['build', 'plan']) {
    if (!isRecord(inline.agent[name])) inline.agent[name] = {};
    inline.agent[name].permission = permission;
  }
  return JSON.stringify(inline);
}

/**
 * DSH's session sandbox as PandaCode's task mode (`RunConfig.mode`), read as
 * `engine.js` reads a sandbox it cannot read: the strict answer.
 */
export function acpTaskMode(sandbox) {
  if (sandbox === 'workspace-write') return 'auto';
  if (sandbox === 'danger-full-access') return 'full';
  return 'plan';
}

/** `acp.rs::mode_reach`: how much a harness's own mode ID approves without asking: 1 asks, 2 edits, 3 anything. */
function modeReach(id) {
  const lower = id.toLowerCase();
  if (['bypass', 'yolo', 'full', 'danger', 'dont', 'trust', 'unsafe'].some((word) => lower.includes(word))) return 3;
  return ['accept', 'auto', 'edit'].some((word) => lower.includes(word)) ? 2 : 1;
}

/** `acp.rs::options`: the select option with this id, else the one with this category. */
function acpOption(config, category) {
  const selects = isRecord(config) && Array.isArray(config.configOptions)
    ? config.configOptions.slice(0, OPTION_SCAN_LIMIT).filter((option) => field(option, 'type') === 'select')
    : [];
  return selects.find((option) => option.id === category) ?? selects.find((option) => option.category === category) ?? null;
}

/** `acp.rs::choices`: an option's values, with grouped options flattened one level. */
function acpChoices(option) {
  if (!isRecord(option) || !Array.isArray(option.options)) return [];
  return option.options
    .slice(0, CHOICE_LIMIT)
    .flatMap((entry) => (isRecord(entry) && Array.isArray(entry.options) ? entry.options : [entry]))
    .slice(0, CHOICE_LIMIT);
}

/**
 * `acp.rs::choice_request`: the parameters of a `session/set_config_option`.
 * A value the harness does not offer fails with an error that names what was
 * rejected and what is available (issue #209).
 */
function choiceRequest(option, value) {
  const offered = acpChoices(option);
  if (!offered.some((entry) => isRecord(entry) && entry.value === value)) {
    const setting = ['id', 'category'].map((key) => field(option, key)).find((name) => name !== '') ?? 'setting';
    const names = offered.flatMap((entry) => (isRecord(entry) && typeof entry.value === 'string' ? [entry.value] : []));
    const take = Math.min(names.length, 12);
    const shown = names.slice(0, take).join(', ');
    const offers = names.length > take ? `${shown}, …` : shown;
    throw new Error(`The harness does not advertise the selected ${setting} "${value}". It offers: ${names.length === 0 ? 'nothing' : offers}. Refresh its models or choose the harness default.`);
  }
  return { configId: option.id, value };
}

/** `launch.rs::external_path`: a Windows path as Node and ACP servers read it. */
function externalPath(path, windows) {
  if (!windows || typeof path !== 'string') return path;
  return ordinaryWindowsPath(path) ?? path;
}

/** `launch.rs::ordinary_windows_path`: the extended prefix comes off an ordinary drive or UNC path only. */
function ordinaryWindowsPath(path) {
  if (!path.startsWith('\\\\?\\')) return null;
  const extended = path.slice(4);
  let ordinary;
  if (extended.startsWith('UNC')) {
    const unc = extended.slice(3);
    if (unc.split('\\').filter((part) => part !== '').length < 2) return null;
    ordinary = `\\\\${unc}`;
  } else if (/^[a-zA-Z]:\\/.test(extended)) {
    ordinary = extended;
  } else {
    return null;
  }
  if (ordinary.length >= 260) return null;
  for (const part of ordinary.split('\\').filter((name) => name !== '')) {
    const name = (part.split('.')[0] ?? '').toUpperCase();
    const numbered = name.length === 4 && (name.startsWith('COM') || name.startsWith('LPT')) && name[3] >= '1' && name[3] <= '9';
    if (/[ .]$/.test(part) || /[/,*?]/.test(part) || numbered || WINDOWS_RESERVED.includes(name)) return null;
  }
  return ordinary;
}

/** `acp.rs::cached_auth_method`: the auth method the agent advertises for credentials it already holds. */
export function cachedAuthMethod(result) {
  const methods = isRecord(result) && Array.isArray(result.authMethods) ? result.authMethods : null;
  if (!methods) return null;
  const advertised = (id) => methods.some((method) => isRecord(method) && method.id === id);
  const preferred = isRecord(result._meta) && typeof result._meta.defaultAuthMethodId === 'string' ? result._meta.defaultAuthMethodId : null;
  if (preferred !== null && advertised(preferred)) return preferred;
  return advertised('cached_token') ? 'cached_token' : null;
}

/** `devin.rs::rejects_images`. */
function devinRejectsImages(config, model) {
  const option = acpOption(config, 'model');
  if (!option) return false;
  const target = model === '' || model === 'default' ? field(option, 'currentValue') : model;
  return acpChoices(option).some((choice) => isRecord(choice) && choice.value === target
    && isRecord(choice._meta) && choice._meta['cognition.ai/supportsImages'] === false);
}

/* --------------------------------------------------------- session updates (`Protocol::kimi`) */

/** What the engine reads of a turn, as `engine-events.js` reports it, and what the reference shows as status. */
function createTurnState() {
  return {
    /** Engine events decoded so far, of every kind. */
    decoded: 0,
    /** Visible text events decoded so far. */
    textEvents: 0,
    /** Tool calls decoded so far. */
    toolCalls: 0,
    /** Always null: ACP reports how full the context is, not a token account (see `contextUsage`). */
    usage: null,
    /** The agent's own session id, to resume the conversation later. */
    sessionId: null,
    /** The failure the agent reported, once seen. */
    error: null,
    /** How many updates the mapping failed on. */
    readerErrors: 0,
    /** The status lines of the reference (`acp_startup_status`); the engine has no event for them. */
    status: [],
    /** The agent's `stopReason` for the prompt, once it answered. */
    stopReason: null,
    /** Context occupancy as ACP reports it: `{ usedTokens, contextWindow }`. */
    contextUsage: null,
    /** Requests `handleRequest` failed on. */
    handlerErrors: 0,
  };
}

/**
 * The state one turn keeps between its frames (`Protocol::new`): what the
 * session setup selected and what the tool cards remember.
 */
export function createAcpProtocol({ harness = '', mode = null, state = createTurnState(), prompted = false, sessionId = '' } = {}) {
  return {
    harness,
    state,
    /** PandaCode's task mode: `plan`, `auto`, `full` or `ask`. */
    mode: mode ?? acpTaskMode(null),
    /** The agent's own session id (`Protocol::remote_id`): the resume id until `session/new` answers. */
    sessionId,
    /** False until `session/prompt` goes out (`Protocol::phase`): earlier updates are replayed history. */
    prompted,
    /** A plan task whose harness advertises no plan mode (`mode_fallback`). */
    planFallback: false,
    /** Kimi: whether the agent can resume a session (`kimi_resume`). */
    resume: false,
    /** Kimi: the thinking settings the current model accepts (`kimi_thinking_values`). */
    thinking: [],
    /** Which mode a fallback ran in, shown once the prompt is sent. */
    modeNote: null,
    /** The `session/new` result (`Protocol::acp_config`), with the options later answers replace. */
    config: null,
    activeModel: '',
    grokContextUsed: 0,
    grokReasoning: false,
    /** tool id -> the latest snapshot (`Protocol::tools`), bounded by TOOL_CACHE_LIMIT. */
    tools: new Map(),
    toolOrder: [],
    fileWriteTools: new Set(),
    /** The tools whose card the engine was already shown. */
    started: new Set(),
  };
}

/** `Protocol::usage`: ACP says how full the context is. That is not a token account, so it is kept apart from `state.usage`. */
function contextUsage(protocol, used, window) {
  // Never turn a malformed metric into a fabricated zero or an unbounded percentage.
  if (used > 1000000000 || (window !== null && (window === 0 || window > 1000000000))) return;
  protocol.state.contextUsage = { usedTokens: used, contextWindow: window };
}

function samePaths(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((path, index) => path === b[index]);
}

function sameTool(a, b) {
  return a.status === b.status && a.name === b.name && a.input === b.input && a.output === b.output && samePaths(a.writePaths, b.writePaths);
}

/**
 * One `tool` event of the reference, as the engine's tool events: a running
 * snapshot opens the card, a finished one closes it. A tool first seen
 * finished still gets its card, as one completed call.
 */
function publishTool(protocol, step, tool) {
  const call = { callId: tool.id, name: tool.name, ...(tool.writePaths === null ? {} : { writePaths: [...tool.writePaths] }) };
  const open = protocol.started.has(tool.id);
  if (!open) {
    protocol.started.add(tool.id);
    protocol.state.toolCalls += 1;
  }
  if (tool.status === 'running') {
    const event = { type: 'tool-start', ...call, input: tool.input };
    step.events.push(event);
    step.tools.push(event);
    return;
  }
  const isError = tool.status === 'failed';
  const events = [
    ...(open ? [] : [{ type: 'tool-start', ...call, input: tool.input }]),
    { type: 'tool-end', ...call, output: tool.output, isError, error: isError ? tool.output : '' },
  ];
  step.events.push(...events);
  step.tools.push(...events);
}

/** `providers.rs::tool_update`: merge one snapshot into the card; a snapshot that changes nothing is not shown again. */
function toolUpdate(protocol, step, id, name, status, input, output) {
  if (id === '') return;
  const key = limited(id, 256);
  if (!protocol.tools.has(key)) {
    if (protocol.tools.size >= TOOL_CACHE_LIMIT) {
      const oldest = protocol.toolOrder.shift();
      if (oldest !== undefined) {
        protocol.tools.delete(oldest);
        protocol.fileWriteTools.delete(oldest);
      }
    }
    protocol.toolOrder.push(key);
  }
  const previous = protocol.tools.get(key) ?? null;
  // A late replay of a call that already ended must not reopen it.
  if (previous !== null && previous.status !== 'running' && status === 'running') return;
  const tool = previous === null
    ? { id: key, name: 'Tool', status: 'running', input: '', output: '', writePaths: null }
    : { ...previous };
  if (name !== null) tool.name = limited(name, 256);
  if (status !== null) tool.status = status;
  if (input !== null) tool.input = limited(input, TOOL_INPUT_LIMIT);
  if (output !== null) tool.output = limited(output, TOOL_OUTPUT_LIMIT);
  const reported = toolWritePaths(tool.name, tool.input);
  if (reported !== null) tool.writePaths = reported;
  if (previous !== null && sameTool(previous, tool)) return;
  protocol.tools.set(key, tool);
  if (step !== null) publishTool(protocol, step, tool);
}

/** `providers.rs::tool_paths`: the files a tool writes, kept with the card and with the event that just showed it. */
function toolPaths(protocol, step, id, paths) {
  if (paths === null) return;
  const bounded = [];
  let bytes = 0;
  for (const path of paths) {
    bytes += Buffer.byteLength(path);
    if (bounded.length >= 200 || bytes > 16 * 1024) {
      // An invalid sentinel marks partial provenance without inventing a file name.
      bounded.push('');
      break;
    }
    if (!bounded.includes(path)) bounded.push(path);
  }
  const tool = protocol.tools.get(id);
  if (tool === undefined) return;
  const changed = !samePaths(tool.writePaths, bounded);
  tool.writePaths = bounded;
  if (step === null) return;
  let shown = false;
  for (const event of step.tools) {
    if (event.callId === id) {
      event.writePaths = [...bounded];
      shown = true;
    }
  }
  if (!shown && changed) publishTool(protocol, step, tool);
}

/** `providers.rs::kimi_tool`: one `tool_call` or `tool_call_update`. */
function kimiTool(protocol, step, update) {
  const rawId = field(update, 'toolCallId');
  const key = limited(rawId, 256);
  const writeKind = WRITE_KINDS.includes(field(update, 'kind'));
  if (writeKind) protocol.fileWriteTools.add(key);
  const writes = writeKind || protocol.fileWriteTools.has(rawId);
  const value = field(update, 'status');
  const status = value === 'completed' ? 'completed'
    : value === 'failed' ? 'failed'
      : value === 'pending' || value === 'in_progress' ? 'running' : null;
  const known = protocol.tools.get(rawId);
  const finished = status === 'completed' || status === 'failed'
    || (status === null && known !== undefined && known.status !== 'running');
  const hasContent = present(update, 'content');
  // Kimi sends cumulative argument previews before execution and REPLACES
  // content with the result on completion; missing fields are unchanged.
  const input = presentValue(update, 'rawInput') ? previewJson(update.rawInput, TOOL_INPUT_LIMIT)
    : (!finished && hasContent ? contentPreview(update.content, TOOL_INPUT_LIMIT) : null);
  const output = finished && hasContent ? contentPreview(update.content, TOOL_OUTPUT_LIMIT)
    : (presentValue(update, 'rawOutput') ? outputJson(update.rawOutput, TOOL_OUTPUT_LIMIT) : null);
  // ACP argument deltas are cumulative. Retain the latest bounded input
  // locally, then publish it with the complete call or terminal result.
  const buffered = known !== undefined && status === 'running' && hasContent
    && update.title == null && update.rawInput == null && update.rawOutput == null;
  // A buffered update changes the card's memory only: nothing is shown for it.
  const target = buffered ? null : step;
  const title = field(update, 'title');
  toolUpdate(protocol, target, rawId, title === '' ? null : title, status, input, output);
  for (const id of [...protocol.fileWriteTools]) {
    if (!protocol.tools.has(id)) protocol.fileWriteTools.delete(id);
  }
  let paths = null;
  if (writes) {
    paths = (Array.isArray(update.locations) ? update.locations.slice(0, 201) : [])
      .flatMap((location) => (isRecord(location) && typeof location.path === 'string' ? [location.path] : []))
      .filter((path) => Buffer.byteLength(path) <= 4096);
    for (const name of ['file_path', 'path', 'notebook_path', 'old_path', 'new_path']) {
      const path = isRecord(update.rawInput) && typeof update.rawInput[name] === 'string' ? update.rawInput[name] : null;
      if (path !== null && Buffer.byteLength(path) <= 4096) paths.push(path);
    }
    paths.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    paths = [...new Set(paths)];
    if (paths.length === 0 && Array.isArray(known?.writePaths) && known.writePaths.length > 0) paths = null;
  } else if (field(update, 'kind') === 'execute') {
    paths = [];
  }
  toolPaths(protocol, target, rawId, paths);
}

/** The `sessionUpdate` switch of `Protocol::kimi`. */
function readUpdate(protocol, step, update) {
  switch (field(update, 'sessionUpdate')) {
    case 'usage_update': {
      const used = count(update.used);
      if (used !== null) contextUsage(protocol, used, count(update.size));
      return;
    }
    case 'agent_message_chunk': {
      const content = update.content;
      const type = content?.type;
      const text = field(content, 'text');
      if ((type === 'text' || type == null) && text !== '') step.events.push({ type: 'text', text });
      return;
    }
    case 'agent_thought_chunk':
      // A thought ends the open message, and only text is one.
      if (update.content?.type === 'text' && field(update.content, 'text') !== '') {
        step.events.push({ type: 'reasoning', text: update.content.text });
      }
      return;
    case 'tool_call':
    case 'tool_call_update':
      kimiTool(protocol, step, update);
      return;
    case 'plan':
      protocol.state.status.push('Plan updated');
      return;
    default:
      // `available_commands_update`, `current_mode_update` and `user_message_chunk` are the reference's `_ => {}`.
  }
}

/**
 * acpUpdateEvents(update, protocol) -> the engine events of one
 * `session/update`, in arrival order.
 *
 * `update` is the notification's `params.update`; the caller has already
 * checked that the notification is for this session. `protocol` carries what
 * earlier updates left (the tool cards); without it a fresh one, already
 * prompting, is used. Nothing here throws.
 */
export function acpUpdateEvents(update, protocol = createAcpProtocol({ prompted: true })) {
  // `session/load` can replay history before its response; the UI already owns that history.
  if (!protocol.prompted) return [];
  const step = { events: [], tools: [] };
  try {
    readUpdate(protocol, step, isRecord(update) ? update : {});
  } catch {
    // A reader must never cost the reply; the count keeps it from being silent.
    protocol.state.readerErrors += 1;
  }
  return step.events;
}

/* ------------------------------------------------------------------- the driver */

/** Why a run left its wait before its request answered (`break Ok` / `break Err` of the run loop). */
class Cut extends Error {
  constructor(kind, message = '') {
    super(message);
    this.name = 'AcpTurnCut';
    this.kind = kind;
  }
}

/** A queue an async iterator drains; `close(value)` ends the iterator with that value (as `engine-driver.js`). */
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

/**
 * The hidden commands of a harness, in both spellings a catalogue may use
 * (`devin.rs` `HIDDEN_COMMANDS`): a frame may name one with or without the
 * leading slash, and an alias may hide under either.
 */
function acpHiddenCommands(harness) {
  const hidden = ACP_LAUNCH[harness]?.hiddenCommands ?? [];
  return [...new Set(hidden.map((name) => String(name).replace(/^\//, '')).filter((name) => name !== '')
    .flatMap((name) => [name, `/${name}`]))];
}

/** One session's command catalogue: menu names, and the subset a prompt can dispatch. */
function acpCatalog() {
  return { names: new Set(), commands: new Map() };
}

/**
 * Merge one `available_commands_update` into a session's catalogue and report
 * whether it changed. A later frame is a batch, not necessarily a complete
 * snapshot: a frame with no valid entries changes nothing, and a command
 * already there keeps its place and only takes newer details.
 */
function mergeAcpCatalog(catalog, entries, hidden, harness) {
  let changed = false;
  for (const spelling of slashCommandNames(entries, hidden)) {
    const name = spelling.replace(/^\//, '');
    // `slashCommandNames` skips a hidden primary but not a hidden alias.
    if (hidden.includes(name) || hidden.includes(spelling)) continue;
    if (!catalog.names.has(spelling)) {
      catalog.names.add(spelling);
      changed = true;
    }
  }
  for (const command of acpPromptCommands(entries, hidden, harness)) {
    const previous = catalog.commands.get(command.name);
    if (previous !== undefined && previous.description === command.description
      && previous.skill === command.skill && previous.maintenance === command.maintenance) continue;
    catalog.commands.set(command.name, command);
    changed = true;
  }
  return changed;
}

function publishAcpCatalog(state, catalog) {
  state.slashCommands = [...catalog.names];
  state.slashCatalog = [...catalog.commands.values()];
}

/**
 * startAcpTurn(options) -> { state, events, stdout, cancel } (the module comment).
 * Nothing here throws: a run that fails ends `events` with a failed `result`.
 */
export function startAcpTurn(options = {}) {
  const harness = typeof options.harness === 'string' ? options.harness : '';
  const grok = harness === 'grok';
  const kimi = harness === 'kimi';
  const platform = options.platform ?? process.platform;
  const state = createTurnState();
  const earlyCatalogs = new Map();
  let sessionCatalog = null;
  function bindSession(saved) {
    const early = earlyCatalogs.get(protocol.sessionId);
    if (early !== undefined) {
      sessionCatalog = early;
      publishAcpCatalog(state, early);
    }
    earlyCatalogs.clear();
    state.sessionId = saved;
    emit({ type: 'session', id: saved });
  }
  const resume = typeof options.resumeSessionId === 'string' ? options.resumeSessionId : '';
  const protocol = createAcpProtocol({
    harness,
    mode: acpTaskMode(options.sandbox ?? null),
    state,
    sessionId: resume,
  });
  const queue = createQueue();
  const id = typeof options.id === 'string' && options.id.length > 0 ? options.id : `acp-turn-${Date.now().toString(36)}`;
  const launch = isRecord(options.launch) ? options.launch : {};
  function hostServers(capabilities, agentInfo) {
    const server = options.mcpServer;
    if (!server) return [];
    // Hermes v0.23.4's session handler registers HTTP servers even though its
    // initialize response omits mcpCapabilities. Honor an explicit response.
    const omittedByHermes = harness === 'hermes' && agentInfo?.name === 'hermes-agent'
      && capabilities.mcpCapabilities === undefined;
    if (capabilities.mcpCapabilities?.http !== true && !omittedByHermes) {
      if (server.required) throw new Error(kimi
        ? 'This Kimi version does not support the HTTP MCP transport required by architect teams. Update Kimi Code.'
        : 'This harness does not advertise HTTP MCP support required for PandaCode tools. Update its ACP server.');
      return [];
    }
    const { name, type, url, headers } = server;
    return [{ name, type, url, headers }];
  }
  const images = Array.isArray(options.images) ? options.images.filter(isRecord) : [];
  const hadImages = images.length > 0;
  const model = typeof options.model === 'string' ? options.model : '';
  const effort = typeof options.effort === 'string' ? options.effort : null;
  const signal = options.signal ?? null;
  const handleRequest = typeof options.handleRequest === 'function' ? options.handleRequest : null;
  const cwd = typeof options.cwd === 'string' && options.cwd.length > 0 ? options.cwd : null;
  const clientInfo = isRecord(options.clientInfo) ? options.clientInfo : DEFAULT_CLIENT_INFO;
  const timeoutMs = positive(options.timeoutMs, 0);
  const startupStepMs = positive(options.startupStepMs, STARTUP_STEP_MS);
  const startupLimitMs = positive(options.startupLimitMs, STARTUP_LIMIT_MS);
  const stopGraceMs = positive(options.stopGraceMs, STOP_GRACE_MS);
  const finishGraceMs = positive(options.finishGraceMs, FINISH_GRACE_MS);
  const startedAt = Date.now();

  let client = null;
  let childProcess = null;
  let kiloStartup = null;
  let settled = false;
  /** The turn is over; only the process is left to finish. */
  let done = false;
  /** A stop was asked (`stopped` of the run loop). */
  let stopped = false;
  let timedOut = false;
  /** Whether any frame arrived since the launch (`answered` of the run loop). */
  let answered = false;
  let cut = null;
  let wake = null;
  let startupTimer = null;
  let stopTimer = null;
  let turnTimer = null;
  const interrupted = new Promise((resolve) => { wake = resolve; });
  /** The agent's raw error answers, by code and message: the transport keeps object data only. */
  const rawErrors = new Map();
  /**
   * `acp.rs` `Steers`. `held` waits for the next turn of this run; `live` was
   * sent into the running one and waits for the agent to answer it.
   */
  const steers = { held: [], live: [], next: 0, turnOver: false, waiting: null, answer: null };
  /** The `_meta` of the frames the transport hands on, in arrival order. */
  const metas = [];

  const status = (label) => {
    state.status.push(label);
  };

  const emit = (event) => {
    state.decoded += 1;
    if (event.type === 'text') state.textEvents += 1;
    queue.push(event);
  };

  const cutWith = (error) => {
    if (cut !== null || done) return;
    cut = error;
    wake(error);
  };

  /** Renew the startup deadline: any frame does, until the prompt is sent (`startup_deadline`). */
  function renew() {
    if (done || stopped || protocol.prompted) return;
    clearTimeout(startupTimer);
    const deadline = Math.min(Date.now() + startupStepMs, startedAt + startupLimitMs);
    startupTimer = setTimeout(() => cutWith(new Cut('fail', startupTimeoutError(Date.now() - startedAt, answered))), Math.max(0, deadline - Date.now()));
    startupTimer.unref?.();
  }

  /** `acp.rs::rpc_error`: a failed request, with the cause its error data names. */
  function rpcError(error, stage) {
    const message = modelText(field(error, 'message'), 'ACP request failed', 1000);
    const data = isRecord(error) ? error.data : null;
    const detail = typeof data === 'string' ? data : field(data, 'message') || field(data, 'details');
    return diagnosticFailure(`ACP ${stage}: ${message}`, detail);
  }

  /**
   * The `error` branch of `Protocol::acp`: which sign-in or setup line a
   * failed request gets. Kimi's own branch (`Protocol::kimi`) comes first.
   */
  function frameError(error, stage) {
    if (kimi) {
      // Kimi reports model-level image capability failures in ACP error data:
      // that reason is kept instead of only "Internal error".
      const data = isRecord(error) ? error.data : null;
      if (hadImages && isRecord(data) && typeof data.error === 'string') {
        return `Kimi could not process the screenshot: ${Array.from(data.error).slice(0, 4000).join('')}`;
      }
      return field(error, 'message') || 'Kimi request failed; run kimi login if authentication is required';
    }
    const code = isRecord(error) ? error.code : undefined;
    if (harness === 'github-copilot' && code === -32000) return SIGN_IN['github-copilot'];
    if (grok && (stage === 'authenticate' || code === -32000)) return GROK_SIGN_IN;
    if (code === -32000 && SIGN_IN[harness] !== undefined) return SIGN_IN[harness];
    if (harness === 'hermes') {
      const data = isRecord(error) ? error.data : null;
      const detail = typeof data === 'string' ? data : field(data, 'details') || field(error, 'message');
      const guidance = HERMES_GUIDANCE.find(([needle]) => detail.includes(needle));
      if (guidance !== undefined) return guidance[1];
      if (detail.includes('storage_unavailable') || code === -32000) {
        return 'Hermes Agent is not configured with a default model. Run `hermes model` or `hermes acp --setup` in a terminal (or set model.default in ~/.hermes/config.yaml), then retry.';
      }
    }
    if (code === -32000) return `${harness} requires authentication. Sign in using its own CLI or official extension, then retry.`;
    return `${harness}: ${rpcError(error, stage)}`;
  }

  /** One stdout line, before the transport reads it (the read arm of `run_process_with_tools`). */
  function watch(line) {
    if (line.trim() === '') return;
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      // Not a frame (a banner, a warning): the transport skips it too.
      return;
    }
    if (!isRecord(frame)) return;
    answered = true;
    renew();
    if (!isRecord(frame.error)) {
      if (frame.method !== undefined) metas.push(isRecord(frame._meta) ? frame._meta : null);
      return;
    }
    if (frame.id === undefined) {
      // An error that answers no request fails the run, as every error frame does in `Protocol::acp`.
      cutWith(new Cut('fail', frameError(frame.error, 'request')));
      return;
    }
    if (rawErrors.size >= 32) rawErrors.delete(rawErrors.keys().next().value);
    rawErrors.set(`${frame.error.code}\n${frame.error.message ?? 'request failed'}`, frame.error);
  }

  /** A second reader of the agent's stdout. It only watches: the transport still owns the stream. */
  function watchStdout(agent) {
    let tap = '';
    try {
      agent.stdout?.on?.('data', (chunk) => {
        tap += String(chunk);
        let end = tap.indexOf('\n');
        while (end !== -1) {
          const line = tap.slice(0, end);
          tap = tap.slice(end + 1);
          watch(line);
          end = tap.indexOf('\n');
        }
        // A line that never ends must not grow without bound.
        if (tap.length > 16 * 1024 * 1024) tap = '';
      });
    } catch {
      // Nothing to watch: the frames are read by the transport alone.
    }
  }

  /** A rejected request: the agent's error answer, or the process going away under it. */
  function requestFailure(error, stage) {
    if (error instanceof RpcError && typeof error.code === 'number') {
      const raw = rawErrors.get(`${error.code}\n${error.message}`) ?? { code: error.code, message: error.message, data: error.data };
      return new Error(frameError(raw, stage));
    }
    if (error instanceof RpcError && error.code === 'SPAWN') return new Cut('spawn', `Could not start ${harness}: ${error.message}`);
    return new Cut('exit', 'Agent exited before completing its response');
  }

  /** Await a request, or the run being cut short. `stage` names it in a failure (`Protocol::acp`). */
  async function exchange(promise, stage) {
    const answer = promise.then((value) => ({ value }), (error) => ({ error }));
    const outcome = await Promise.race([answer, interrupted]);
    if (outcome instanceof Cut || stopped || timedOut) throw outcome instanceof Cut ? outcome : cut ?? new Cut('stop');
    if ('error' in outcome) throw requestFailure(outcome.error, stage);
    return outcome.value;
  }

  const send = (method, params, stage) => exchange(client.request(method, params), stage);

  function acpUpdateConfig(result) {
    if (protocol.config !== null && isRecord(result) && Array.isArray(result.configOptions)) {
      protocol.config.configOptions = result.configOptions;
    }
  }

  /**
   * `providers.rs::kimi_config_options`: the thinking settings a Kimi model
   * accepts, read from a session result, a settings answer or a pushed update.
   */
  function kimiConfigOptions(result) {
    if (!isRecord(result) || !Array.isArray(result.configOptions)) return;
    protocol.thinking = [];
    const thinking = result.configOptions.slice(0, 32).find((option) => isRecord(option) && option.id === 'thinking');
    if (!isRecord(thinking) || !Array.isArray(thinking.options)) return;
    protocol.thinking = thinking.options
      .slice(0, 8)
      .flatMap((option) => (isRecord(option) && typeof option.value === 'string' ? [option.value] : []))
      .filter((value) => validKimiEffort(value));
  }

  /** A settings request; its answer may carry the options the next one needs (`acp_update_config`). */
  async function configure(method, params, stage) {
    acpUpdateConfig(await send(method, params, stage));
  }

  /** `acp.rs::grok_context_window`. */
  function grokContextWindow() {
    const models = isRecord(protocol.config) ? protocol.config.models : null;
    const current = protocol.activeModel === '' || protocol.activeModel === 'default' ? field(models, 'currentModelId') : protocol.activeModel;
    if (!Array.isArray(models?.availableModels)) return null;
    for (const entry of models.availableModels) {
      if (isRecord(entry) && entry.modelId === current) return count(entry._meta?.totalContextTokens);
    }
    return null;
  }

  /** `acp.rs::grok_observe`: Grok Build annotates every frame with the context it holds, and reports model switches on its own channel. */
  function grokObserve(method, params, meta) {
    if (!isRecord(params) || params.sessionId !== protocol.sessionId || protocol.sessionId === '') return;
    if (method === 'session/update') {
      const total = count(isRecord(meta) ? meta.totalTokens : null);
      if (total !== null && total !== protocol.grokContextUsed) {
        protocol.grokContextUsed = total;
        contextUsage(protocol, total, grokContextWindow());
      }
      const kind = field(params.update, 'sessionUpdate');
      if (kind === 'agent_thought_chunk' && !protocol.grokReasoning) {
        protocol.grokReasoning = true;
        status('Reasoning');
      } else if (kind === 'agent_message_chunk' || kind === 'tool_call') {
        protocol.grokReasoning = false;
      }
    } else if (method === '_x.ai/session_notification' && field(params.update, 'sessionUpdate') === 'model_changed') {
      const changed = field(params.update, 'model_id');
      if (validModelId(changed)) protocol.activeModel = changed;
    }
  }

  /** The notifications of the live session (`Protocol::acp`, then `Protocol::kimi`). */
  function onNotification(method, params, meta) {
    if (grok) grokObserve(method, params, meta);
    const update = isRecord(params) ? params.update : undefined;
    if (method === 'session/update' && update?.sessionUpdate === 'available_commands_update') {
      const owner = field(params, 'sessionId');
      if (!owner || Buffer.byteLength(owner) > 256 || !Array.isArray(update.availableCommands)) return;
      if (state.sessionId && owner !== protocol.sessionId) return;
      // Frames arrive in batches, and an empty one is not a complete snapshot:
      // merging them keeps a later frame from erasing commands already offered.
      if (update.availableCommands.length === 0) return;
      const hidden = acpHiddenCommands(harness);
      if (state.sessionId) {
        sessionCatalog ??= acpCatalog();
        if (mergeAcpCatalog(sessionCatalog, update.availableCommands, hidden, harness)) {
          publishAcpCatalog(state, sessionCatalog);
        }
      } else if (earlyCatalogs.has(owner) || earlyCatalogs.size < 16) {
        const catalog = earlyCatalogs.get(owner) ?? acpCatalog();
        if (mergeAcpCatalog(catalog, update.availableCommands, hidden, harness)) earlyCatalogs.set(owner, catalog);
      }
      return;
    }
    // A settings change pushed between two requests is read by the next one.
    if (method === 'session/update' && field(params, 'sessionId') === protocol.sessionId && field(update, 'sessionUpdate') === 'config_option_update') {
      acpUpdateConfig(update);
    }
    // Devin: usage from a subagent describes another context window, not the task's.
    if (harness === 'devin' && field(update, 'sessionUpdate') === 'usage_update'
      && isRecord(update?._meta) && present(update._meta, 'cognition.ai/subagent_context')) return;
    if (method !== 'session/update') return;
    if (typeof params?.sessionId === 'string' && params.sessionId !== protocol.sessionId) return;
    // Kimi pushes the options of the model it was just switched to. They are read before the prompt gate, as `Protocol::kimi` does.
    if (kimi && field(update, 'sessionUpdate') === 'config_option_update') kimiConfigOptions(update);
    for (const event of acpUpdateEvents(update, protocol)) emit(event);
  }

  /** A stop (`RunInput::Stop`): the running prompt is cancelled, and the agent has STOP_GRACE to settle. */
  function stop(timed) {
    if (stopped || done || settled) return false;
    if (client === null) {
      if (!kiloStartup) return false;
      stopped = true;
      timedOut = timed;
      cutWith(new Cut('stop'));
      return true;
    }
    stopped = true;
    timedOut = timed;
    clearTimeout(startupTimer);
    clearTimeout(turnTimer);
    if (!timed) status('Stopping agent');
    // `Protocol::cancel`
    client.notify('session/cancel', { sessionId: protocol.sessionId });
    stopTimer = setTimeout(() => cutWith(new Cut('stop')), stopGraceMs);
    stopTimer.unref?.();
    return true;
  }

  function onAbort() {
    stop(false);
  }

  // Some launch removals describe an old case alias of a variable the policy
  // has already replaced. Only forward removals of values actually absent.
  const envRemove = Array.isArray(launch.envRemove)
    ? launch.envRemove.filter(name => typeof name === 'string' && childEnvValue(launch.env, name, platform) === undefined)
    : [];

  /** Start the agent (`run_process_with_tools`): the process, its watchers, and the answers to its own requests. */
  function open() {
    const spawn = typeof options.spawnImpl === 'function' ? options.spawnImpl : nodeSpawn;
    const env = mergeChildEnv(platform, options.env, launch.env);
    client = openJsonRpcProcess({
      command: launch.command,
      args: Array.isArray(launch.args) ? launch.args : [],
      cwd,
      env,
      envRemove,
      platform,
      spawnImpl: (command, args, spawnOptions) => {
        childProcess = spawn(command, args, spawnOptions);
        watchStdout(childProcess);
        return childProcess;
      },
    });
    client.onNotification((method, params) => {
      const meta = metas.shift();
      // Once stopped, the frames are not read any more.
      if (stopped || done) return;
      try {
        onNotification(method, params, meta);
      } catch {
        state.readerErrors += 1;
      }
    });
    client.onRequest(async (method, params) => {
      metas.shift();
      if (handleRequest === null) throw new RpcError(-32601, `method not found: ${method}`);
      let result;
      try {
        result = await handleRequest(method, params, protocol);
      } catch {
        state.handlerErrors += 1;
        throw new RpcError(-32601, `method not found: ${method}`);
      }
      // A method left unanswered is refused as well: the transport would answer `{}` for it.
      if (result === undefined) throw new RpcError(-32601, `method not found: ${method}`);
      return result;
    });
    // EOF: a stopped run ends here, any other ends with the run loop's wording.
    void client.closed.then(() => {
      if (!done) cutWith(stopped ? new Cut('stop') : new Cut('exit', 'Agent exited before completing its response'));
    });
    signal?.addEventListener?.('abort', onAbort, { once: true });
    if (timeoutMs > 0 && turnTimer === null) {
      turnTimer = setTimeout(() => stop(true), timeoutMs);
      turnTimer.unref?.();
    }
    renew();
  }

  /* -------------------------------------------------------- session setup (`acp.rs`) */

  /** The `candidates` of `acp_mode`: the session mode ids a task mode wants, best first. */
  function modeCandidates() {
    const mode = protocol.mode;
    if (harness === 'commandcode') {
      // `commandcode.rs::mode_id`
      return [mode === 'plan' ? 'plan' : mode === 'auto' ? 'auto-accept' : mode === 'full' ? 'bypass' : 'default'];
    }
    if (harness === 'kilo') return [mode === 'plan' ? 'plan' : 'code'];
    if (harness === 'devin') return [mode === 'plan' ? 'plan' : mode === 'full' ? 'bypass' : 'accept-edits'];
    if (harness === 'hermes') return mode === 'auto' ? ['accept_edits', 'default'] : mode === 'full' ? ['dont_ask', 'default'] : ['default'];
    // Cline has Plan and Act; approvals ride on permission requests.
    if (harness === 'cline') return [mode === 'plan' ? 'plan' : 'act'];
    if (harness === 'opencode') return [mode === 'plan' ? 'plan' : 'build'];
    return mode === 'plan' ? ['plan', 'planning'] : ['default', 'ask', 'code'];
  }

  /** `acp.rs::unchanged`: Devin keeps each setting on its saved session. */
  const unchanged = (option, value) => harness === 'devin' && option.currentValue === value;

  /**
   * `acp.rs::mode_fallback`: a generic harness without the selected mode runs
   * in its own mode. It never runs in a mode that approves more than the task
   * allows, and a plan task keeps its read-only rules on this side.
   */
  function modeFallback() {
    // MiniMax keeps approval in its `permissionMode` setting (set above) and
    // advertises Plan beside Default: a Plan task on a build without the
    // advertised Plan mode must fail rather than silently run Default with
    // only the client-side read-only prefix.
    if (harness === 'minimax' && protocol.mode === 'plan') {
      throw new Error('MiniMax Code does not advertise the Plan mode. Update mcode, then retry.');
    }
    const option = acpOption(protocol.config, 'mode');
    let id;
    let name = '';
    if (option) {
      id = field(option, 'currentValue');
      const entry = acpChoices(option).find((choice) => isRecord(choice) && choice.value === id);
      name = entry === undefined ? '' : field(entry, 'name');
    } else {
      const modes = isRecord(protocol.config?.modes) ? protocol.config.modes : null;
      id = field(modes, 'currentModeId');
      const listed = Array.isArray(modes?.availableModes) ? modes.availableModes : [];
      const entry = listed.find((mode) => isRecord(mode) && mode.id === id);
      name = entry === undefined ? '' : field(entry, 'name');
    }
    const current = modelText(name === '' ? id : name, 'default', 80);
    const reach = modeReach(id);
    const chosen = protocol.mode === 'plan' ? 0 : protocol.mode === 'auto' ? 2 : protocol.mode === 'full' ? 3 : 1;
    const label = chosen === 0 ? 'Plan' : chosen === 2 ? 'Accept edits' : chosen === 3 ? 'Full access' : 'Standard';
    if (reach > Math.max(chosen, 1)) {
      throw new Error(`This harness does not advertise a ${label} mode, and its own mode (${current}) approves more than ${label} allows.`);
    }
    protocol.planFallback = chosen === 0;
    protocol.modeNote = chosen === 0
      ? `This harness has no Plan mode; it runs in its ${current} mode, and PandaCode asks for a plan and declines changes.`
      : chosen === 1 ? null : `This harness has no ${label} mode; it runs in its ${current} mode.`;
  }

  /** `acp_mode`, GitHub Copilot CLI: its modes are config options or session modes whose id ends in `#plan` or `#agent`. */
  async function copilotMode() {
    const suffix = protocol.mode === 'plan' ? '#plan' : '#agent';
    const refused = 'GitHub Copilot CLI does not advertise the selected task mode. Update Copilot CLI, then refresh.';
    const option = acpOption(protocol.config, 'mode');
    if (option) {
      const found = acpChoices(option).find((entry) => isRecord(entry) && field(entry, 'value').endsWith(suffix));
      if (found === undefined) throw new Error(refused);
      status('Applying task mode');
      await configure('session/set_config_option', { sessionId: protocol.sessionId, ...choiceRequest(option, field(found, 'value')) }, 'mode selection');
      return;
    }
    const modes = Array.isArray(protocol.config?.modes?.availableModes) ? protocol.config.modes.availableModes : [];
    const found = modes.find((mode) => field(mode, 'id').endsWith(suffix));
    if (found === undefined) throw new Error(refused);
    status('Applying task mode');
    await configure('session/set_mode', { sessionId: protocol.sessionId, modeId: found.id }, 'mode selection');
  }

  /** `acp_copilot_permissions`: its Allow All setting follows Full access. */
  async function copilotPermissions() {
    const option = acpOption(protocol.config, 'allow_all');
    if (!option) {
      throw new Error('GitHub Copilot CLI does not advertise the Allow All setting required for PandaCode permissions. Update Copilot CLI, then retry.');
    }
    status('Applying model settings');
    await configure('session/set_config_option', { sessionId: protocol.sessionId, ...choiceRequest(option, protocol.mode === 'full' ? 'on' : 'off') }, 'request');
  }

  /**
   * MiniMax Code keeps approval in a `permissionMode` config option, not in its
   * Default/Plan session modes. Set it from the task mode before the session
   * mode: its own config often starts at `bypassPermissions`, which must not
   * silently outrank Standard or Plan.
   */
  async function minimaxPermissions() {
    const option = acpOption(protocol.config, 'permissionMode');
    if (!option) {
      throw new Error('MiniMax Code does not advertise its permission mode. Update mcode, then retry.');
    }
    const value = protocol.mode === 'full' ? 'bypassPermissions'
      : protocol.mode === 'auto' ? 'auto' : 'default';
    status('Applying task mode');
    await configure('session/set_config_option', { sessionId: protocol.sessionId, ...choiceRequest(option, value) }, 'mode selection');
  }

  /** `acp.rs::acp_mode`: the session mode a task mode asks for, before anything else. */
  async function acpMode() {
    if (grok || harness === 'deepseek') {
      // No session modes over ACP; plan mode lives in the permission policy.
      return acpModel();
    }
    if (harness === 'github-copilot') {
      await copilotMode();
      await copilotPermissions();
      return acpModel();
    }
    if (harness === 'minimax') await minimaxPermissions();
    const candidates = modeCandidates();
    // On these harnesses the ACP mode is the approval policy, so a missing
    // one must fail the run rather than silently widen access.
    const permissionModes = PERMISSION_MODES.includes(harness);
    const refused = 'This harness does not advertise the selected task mode.';
    const option = acpOption(protocol.config, 'mode');
    if (option) {
      const found = candidates.find((value) => acpChoices(option).some((entry) => isRecord(entry) && entry.value === value));
      if (found !== undefined) {
        if (unchanged(option, found)) return acpModel();
        status('Applying task mode');
        await configure('session/set_config_option', { sessionId: protocol.sessionId, ...choiceRequest(option, found) }, 'mode selection');
        return acpModel();
      }
      if (permissionModes) throw new Error(refused);
      modeFallback();
    } else if (Array.isArray(protocol.config?.modes?.availableModes)) {
      const modes = protocol.config.modes.availableModes;
      const selected = candidates.map((value) => modes.find((mode) => isRecord(mode) && mode.id === value)).find((mode) => mode !== undefined);
      if (selected !== undefined) {
        status('Applying task mode');
        await configure('session/set_mode', { sessionId: protocol.sessionId, modeId: selected.id }, 'mode selection');
        return acpModel();
      }
      if (permissionModes) throw new Error(refused);
      modeFallback();
    } else if (protocol.mode === 'plan' || harness === 'kilo' || harness === 'devin') {
      // With no mode information at all (a bare resumed session, for instance) the run still fails rather than guess.
      throw new Error(harness === 'kilo' || harness === 'devin' ? refused : 'This harness does not advertise a read-only planning mode.');
    }
    return acpModel();
  }

  /** `acp.rs::acp_model`. */
  async function acpModel() {
    if (harness === 'devin' && images.length > 0 && devinRejectsImages(protocol.config, model)) {
      throw new Error('This Devin model does not accept images. Choose another model, or remove the images and describe them.');
    }
    if (model === '' || model === 'default') return acpEffort();
    const option = acpOption(protocol.config, 'model');
    if (option) {
      if (unchanged(option, model)) return acpEffort();
      status('Applying model settings');
      await configure('session/set_config_option', { sessionId: protocol.sessionId, ...choiceRequest(option, model) }, 'model selection');
      return acpEffort();
    }
    // Legacy ACP servers expose availableModels + session/set_model.
    const available = Array.isArray(protocol.config?.models?.availableModels) ? protocol.config.models.availableModels : [];
    if (!available.some((entry) => isRecord(entry) && entry.modelId === model)) {
      if (grok) {
        // A resumed Grok session may not re-advertise options; the launch flags already selected the model.
        return acpEffort();
      }
      throw new Error('This harness does not advertise the selected model. Refresh the model list.');
    }
    status('Applying model settings');
    await configure('session/set_model', { sessionId: protocol.sessionId, modelId: model }, 'model selection');
    return acpEffort();
  }

  /** `acp.rs::acp_effort`. */
  async function acpEffort() {
    if (effort === null) return prompt();
    const option = acpOption(protocol.config, 'thought_level') ?? acpOption(protocol.config, 'effort');
    if (option) {
      if (unchanged(option, effort)) return prompt();
      status('Applying reasoning settings');
      await configure('session/set_config_option', { sessionId: protocol.sessionId, ...choiceRequest(option, effort) }, 'reasoning selection');
      return prompt();
    }
    // Grok and Cline take the effort as a launch flag.
    if (grok || harness === 'cline') return prompt();
    throw new Error('This model does not advertise an adjustable reasoning effort. Choose harness settings.');
  }

  const usePlanPrefix = () => protocol.mode === 'plan' && (PLAN_PREFIX_HARNESSES.includes(harness) || protocol.planFallback);

  /** `providers.rs::prompt_content`: the screenshots first, then the text, with the plan prefix where plan mode is enforced here. */
  function promptContent(body = typeof options.prompt === 'string' ? options.prompt : '', nativeDiagnostic = false) {
    // Only the opening request owns these attachments (providers.rs::prompt_content).
    const content = images.splice(0);
    let text = body;
    if (usePlanPrefix() && !nativeDiagnostic && text.trim() !== '') {
      text = `${READ_ONLY_PLAN_PREFIX}\n\n${text}`;
    }
    if (text.trim() !== '') content.push({ type: 'text', text });
    return content;
  }

  /**
   * `providers.rs::kimi_prompt`, then the prompt's answer (`Protocol::acp`
   * and `Protocol::kimi` result 3, then `acp_turn_end`). Returns whether the
   * agent cancelled it.
   */
  async function prompt() {
    const advertised = state.slashCatalog?.some(row => row.name === options.slashName);
    if (options.slashName && advertised === false) {
      throw new Error(`当前会话不再提供 /${options.slashName}，请重新选择命令。`);
    }
    let nativeDiagnostic = advertised === true && images.length === 0 && isAcpReadOnlyDiagnostic(harness, options.slashName)
      && typeof options.prompt === 'string' && options.prompt.trim() === `/${options.slashName}`;
    if (options.slashName && usePlanPrefix() && !nativeDiagnostic) throw new Error('当前框架的只读模式依赖提示前缀。请在支持原生只读模式的会话中执行斜杠命令。');
    // `acp_startup_status` is `Protocol::acp`'s: Kimi's path shows no stage line. There, a fallback mode's note replaces "Waiting for response".
    if (!kimi) status(protocol.modeNote ?? 'Waiting for response');
    protocol.modeNote = null;
    protocol.prompted = true;
    clearTimeout(startupTimer);
    let body = typeof options.prompt === 'string' ? options.prompt : '';
    for (;;) {
      if (isAcpPermissionCommand(harness, body)) throw new Error('请在桌面权限控件中修改会话权限。');
      const result = await send('session/prompt', { sessionId: protocol.sessionId, prompt: promptContent(body, nativeDiagnostic) }, 'session/prompt');
      nativeDiagnostic = false;
      if (grok) {
        const total = count(isRecord(result) ? result._meta?.totalTokens : null);
        if (total !== null) contextUsage(protocol, total, grokContextWindow());
      }
      const ended = await turnEnd(result);
      // `cancelled` is the one the reference tells apart; null sends the held steers as the next turn of this session.
      if (ended !== null) return ended;
      const held = steers.held.splice(0);
      body = held.map((entry) => entry.text).join('\n\n');
      for (const entry of held) emit({ type: 'steer', id: entry.id, text: entry.text, status: 'delivered', mode: 'next-turn', boundary: true });
    }
  }

  /**
   * `acp.rs::acp_steer`: a message for the running agent (the module comment).
   */
  function steer(input = {}) {
    const id = typeof input?.id === 'string' ? input.id : '';
    const body = typeof input?.text === 'string' ? input.text.trim() : '';
    if (done || stopped || settled || client === null) {
      return { ok: false, error: 'The turn is over; the message stays queued.' };
    }
    if (body === '' || Buffer.byteLength(body, 'utf8') > STEER_LIMIT) return { ok: false, error: 'Write a steering message under 16 MiB.' };
    if (isAcpPermissionCommand(harness, body)) {
      return { ok: false, error: '请在桌面权限控件中修改会话权限。' };
    }
    if (steers.held.length + steers.live.length >= MAX_STEERS) {
      return { ok: false, error: 'Too many steering messages are waiting; the message stays queued.' };
    }
    const live = LIVE_STEER_HARNESSES.includes(harness) && protocol.prompted && !steers.turnOver && protocol.sessionId !== '';
    const mode = live ? 'live' : 'next-turn';
    emit({ type: 'steer', id, text: body, status: 'pending', mode });
    if (!live) {
      steers.held.push({ id, text: body });
      return { ok: true, mode };
    }
    const entry = { request: steers.next, id, text: body };
    steers.next += 1;
    steers.live.push(entry);
    // Not waited on here: like the opening prompt, it answers at turn end.
    client.request('session/prompt', { sessionId: protocol.sessionId, prompt: [{ type: 'text', text: body }] })
      .then((result) => liveAnswered(entry, result, null), (error) => liveAnswered(entry, null, error));
    // PandaCode draws the steer at submission. ACP live chunks do not name
    // their prompt, so use the dispatch point as the visible boundary.
    emit({ type: 'steer', id, text: body, status: 'delivered', mode, boundary: true });
    return { ok: true, mode };
  }

  /** `acp.rs::acp_live_answered`: one the agent refused mid-turn is carried into the next turn instead of failing the run. */
  function liveAnswered(entry, result, error) {
    const index = steers.live.indexOf(entry);
    if (index === -1) return;
    steers.live.splice(index, 1);
    if (error !== null && !done && !stopped && !settled) steers.held.push({ id: entry.id, text: entry.text });
    if (steers.live.length === 0 && steers.waiting !== null) {
      steers.answer = error === null ? result : null;
      steers.waiting();
      steers.waiting = null;
    }
  }

  /**
   * `acp.rs::acp_turn_end`: the running `session/prompt` answered. Whether the
   * agent cancelled the turn, or null when held steers go out as its next turn
   * (the caller sends them). The opening prompt may answer while live steers
   * are still outstanding: their own answers end the turn then (`turn_over`).
   */
  async function turnEnd(result) {
    state.stopReason = field(result, 'stopReason');
    if (state.stopReason === 'cancelled') {
      steersFailed();
      return true;
    }
    if (steers.live.length > 0) {
      steers.turnOver = true;
      const answered = new Promise((resolve) => { steers.waiting = resolve; });
      const outcome = await Promise.race([answered.then(() => ({ value: steers.answer })), interrupted]);
      if (outcome instanceof Cut || stopped || timedOut) throw outcome instanceof Cut ? outcome : cut ?? new Cut('stop');
      return turnEnd(outcome.value);
    }
    steers.turnOver = false;
    return steers.held.length === 0 ? false : null;
  }

  /** `acp.rs::acp_steers_failed`: steers that will never reach the agent (stop, error, process exit). */
  function steersFailed() {
    for (const entry of steers.held.splice(0)) emit({ type: 'steer', id: entry.id, text: entry.text, status: 'failed', mode: 'next-turn' });
    steers.live.splice(0);
    steers.waiting = null;
  }

  /**
   * `Protocol::kimi` (`receive_inner` sends Kimi here, not to `Protocol::acp`):
   * Kimi keeps its own rules for the session it resumes, the mode it is put
   * in, the model it is switched to and the thinking setting it takes. Each
   * request waits for the answer to the one before it.
   */
  async function kimiSession(initialized) {
    // Result 1.
    if (!isRecord(initialized) || initialized.protocolVersion !== 1) {
      throw new Error('Unsupported Kimi ACP protocol version');
    }
    const capabilities = isRecord(initialized.agentCapabilities) ? initialized.agentCapabilities : {};
    if (images.length > 0 && capabilities.promptCapabilities?.image !== true) {
      throw new Error('This Kimi version does not support screenshot input. Update Kimi Code or remove the screenshots.');
    }
    // `kimi_resume`: with the capability a saved session is resumed, without
    // it the session is loaded. Either way it is never replaced by a new one.
    protocol.resume = isRecord(capabilities.sessionCapabilities) && present(capabilities.sessionCapabilities, 'resume');
    // The cwd goes as it is: `Protocol::acp` simplifies a Windows path (`launch::external_path`), Kimi's path does not.
    const params = { cwd: cwd ?? process.cwd(), mcpServers: hostServers(capabilities) };
    let method = 'session/new';
    if (protocol.sessionId !== '') {
      params.sessionId = protocol.sessionId;
      method = protocol.resume ? 'session/resume' : 'session/load';
    }
    // Result 2: the thinking options come with the session; the mode is required.
    const session = await send(method, params, 'session creation or resume');
    kimiConfigOptions(session);
    const returned = field(session, 'sessionId');
    if (returned !== '') protocol.sessionId = returned;
    if (protocol.sessionId === '') throw new Error('Kimi did not return a session ID');
    protocol.config = isRecord(session) ? session : {};
    bindSession(protocol.sessionId);
    const wanted = kimiWantedMode(protocol.mode);
    const modes = Array.isArray(session?.modes?.availableModes) ? session.modes.availableModes : [];
    const selected = modes.find((entry) => field(entry, 'id') === wanted);
    if (selected === undefined) throw new Error(`This Kimi version does not advertise the required ${wanted} permission mode`);
    const modeRequest = client.request('session/set_mode', { sessionId: protocol.sessionId, modeId: selected.id });
    await exchange(modeRequest.catch((error) => {
      // On resume Kimi 2.7.3 can report default despite restoring Plan. Its
      // reply to this exact request confirms Plan on the original session.
      if (method === 'session/resume' && protocol.sessionId === params.sessionId && selected.id === 'plan'
          && error instanceof RpcError && error.code === -32603 && error.message === 'Internal error'
          && error.data?.details === 'Already in plan mode') return;
      throw error;
    }), 'mode selection');
    // Result 4, `kimi_model`: the model is switched without asking whether it is advertised.
    if (model !== '' && model !== 'default') {
      protocol.thinking = [];
      // Result 5: the answer, or a `config_option_update` pushed before it, says what the model thinks with.
      kimiConfigOptions(await send('session/set_model', { sessionId: protocol.sessionId, modelId: model }, 'model selection'));
    }
    // `kimi_effort`, then result 6.
    if (effort !== null) {
      if (!protocol.thinking.includes(effort)) {
        throw new Error('This Kimi model does not advertise the selected thinking setting. Choose another setting or use harness settings.');
      }
      await send('session/set_config_option', { sessionId: protocol.sessionId, configId: 'thinking', value: effort }, 'reasoning selection');
    }
    return prompt();
  }

  /** The turn: `initialize`, the session, its settings, the prompt (`Protocol::acp`, result by result; Kimi branches to `kimiSession`). */
  async function drive() {
    if (typeof launch.command !== 'string' || launch.command === '') {
      throw new Cut('spawn', `Could not start ${harness}: no command to launch`);
    }
    status('Starting agent');
    if (harness === 'kilo') {
      const env = mergeChildEnv(platform, process.env, options.env, launch.env);
      for (const name of envRemove) removeChildEnv(env, name, platform);
      kiloStartup = reserveKiloStartup(env, platform);
      signal?.addEventListener?.('abort', onAbort, { once: true });
      if (timeoutMs > 0) {
        turnTimer = setTimeout(() => stop(true), timeoutMs);
        turnTimer.unref?.();
      }
      const interruption = await Promise.race([kiloStartup.wait, interrupted]);
      if (interruption instanceof Cut) throw interruption;
      if (stopped || signal?.aborted) throw new Cut('stop');
    }
    try {
      open();
    } catch (error) {
      throw new Cut('spawn', `Could not start ${harness}: ${error?.message ?? error}`);
    }
    if (harness === 'antigravity') status('Waiting for Antigravity startup');
    const initialized = await send('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {}, clientInfo }, 'initialize');
    if (kimi) return kimiSession(initialized);
    if (!isRecord(initialized) || initialized.protocolVersion !== 1) {
      throw new Error('This harness does not support ACP protocol v1.');
    }
    // `deepseek.rs` `saved_session`: a dsh session replays the sandbox it was
    // created in, whatever this process asks for, so the saved session is
    // resumed only while the access mode still matches its own.
    if (harness === 'deepseek' && protocol.sessionId !== '') {
      const saved = deepseekSavedSession(protocol.sessionId, protocol.mode);
      if (saved === undefined) {
        protocol.sessionId = '';
        status('Approval mode changed: starting a fresh DeepSeek session');
      } else {
        protocol.sessionId = saved;
      }
    }
    const capabilities = isRecord(initialized.agentCapabilities) ? initialized.agentCapabilities : {};
    if (images.length > 0 && capabilities.promptCapabilities?.image !== true) {
      if (harness === 'minimax') {
        throw new Error('当前 MiniMax Code 版本不支持通过 ACP 发送图片。请更新 MiniMax Code 后重试，或移除附件继续。');
      }
      throw new Error(grok
        ? 'Grok Build does not accept images yet. Remove them and describe what they show.'
        : 'This harness does not advertise image input. Remove the images or update the harness.');
    }
    const params = {
      cwd: externalPath(cwd ?? process.cwd(), platform === 'win32'),
      mcpServers: hostServers(capabilities, initialized.agentInfo),
    };
    const sessionCapabilities = capabilities.sessionCapabilities;
    let method = 'session/new';
    if (protocol.sessionId !== '') {
      params.sessionId = protocol.sessionId;
      if (isRecord(sessionCapabilities) && present(sessionCapabilities, 'resume')) method = 'session/resume';
      else if (capabilities.loadSession === true) method = 'session/load';
      else throw new Error('This ACP server cannot resume saved tasks. Update the server or start a new task.');
    }
    if (grok) {
      // Grok Build wants an explicit authenticate before any session call, even with cached credentials. No cached method means no sign-in.
      const methodId = cachedAuthMethod(initialized);
      if (methodId === null) throw new Error(GROK_SIGN_IN);
      status('Checking harness sign-in');
      await send('authenticate', { methodId }, 'authenticate');
    }
    status(method === 'session/new' ? 'Opening session' : 'Restoring session');
    const session = await send(method, params, 'session creation or resume');
    const returned = field(session, 'sessionId');
    if (returned !== '' && Buffer.byteLength(returned) <= 256) protocol.sessionId = returned;
    if (protocol.sessionId === '') throw new Error('ACP did not return a session ID');
    kiloStartup?.finish(true);
    protocol.config = isRecord(session) ? session : {};
    // `deepseek.rs` `resume_id`: the session is saved with the sandbox it ran under.
    const saved = harness === 'deepseek' ? deepseekResumeId(protocol.sessionId, protocol.mode) : protocol.sessionId;
    bindSession(saved);
    return acpMode();
  }

  /** `finish_child`: close stdin, give the agent `graceMs` to exit on EOF, then stop its process tree. */
  async function finishChild(graceMs) {
    if (client === null) return;
    try {
      childProcess?.stdin?.end();
    } catch {
      // The process may already be gone.
    }
    let timer = null;
    const grace = new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), graceMs);
      timer.unref?.();
    });
    const exited = await Promise.race([client.closed.then(() => true), grace]);
    clearTimeout(timer);
    if (!exited) client.close();
    await client.closed;
  }

  /** How a run that left its wait ended (`run_with_tools` reads the same flags). */
  function outcomeOf(error) {
    if (error instanceof Cut) {
      if (timedOut) return { ok: false, error: `timed out after ${timeoutMs}ms`, timedOut: true };
      if (stopped) return { ok: false, error: 'cancelled', cancelled: true };
    }
    const message = error instanceof Cut ? error.message : error?.message ?? String(error);
    return { ok: false, error: diagnosticFailure(message, client?.stderrText() ?? '') };
  }

  function settle(outcome) {
    kiloStartup?.finish();
    if (settled) return;
    settled = true;
    clearTimeout(startupTimer);
    clearTimeout(stopTimer);
    clearTimeout(turnTimer);
    signal?.removeEventListener?.('abort', onAbort);
    // `run_with_tools` reports a failed run as an `error` event, after it ended.
    if (outcome.error && !outcome.cancelled) {
      state.error = outcome.error;
      emit({ type: 'error', message: outcome.error });
    }
    queue.close({
      result: {
        id,
        ok: outcome.ok,
        error: outcome.error,
        cancelled: Boolean(outcome.cancelled),
        timedOut: Boolean(outcome.timedOut),
        sessionId: state.sessionId,
        adapter: harness || null,
        durationMs: Date.now() - startedAt,
      },
    });
  }

  function cancel() {
    if (settled) return false;
    // The turn is over and only the exit is left: hurry it.
    if (done) {
      client?.close();
      return true;
    }
    return stop(false) || stopped;
  }

  const run = (async () => {
    let outcome;
    try {
      // A turn cancelled before it started opens no process.
      outcome = signal?.aborted
        ? { ok: false, error: 'cancelled', cancelled: true }
        : await drive()
          ? { ok: false, error: 'cancelled', cancelled: true }
          : { ok: true, error: null };
    } catch (error) {
      outcome = outcomeOf(error);
    }
    done = true;
    // What never reached the agent is reported, so the caller keeps it queued.
    if (!outcome.ok) steersFailed();
    try {
      await finishChild(finishGraceMs);
    } catch {
      // The process is already gone.
    }
    settle(outcome);
  })();
  void run;

  // Both an async iterable and its own iterator: `for await` and `next()` both work.
  const events = {
    next: () => queue.next(),
    [Symbol.asyncIterator]() { return this; },
  };
  return {
    state,
    events,
    stdout: () => '',
    cancel,
    steer,
  };
}

export default startAcpTurn;
