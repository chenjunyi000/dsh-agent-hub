/**
 * CLI adapter table.
 *
 * One row per verified headless form. The argument shapes come from
 * `docs/contracts.md`; anything not verified there has `adapter: null` in the
 * catalog and is detect-only. A harness whose turn runs through a
 * request/response protocol driver (`src/protocol-harnesses.js`) has no row
 * here: `adapterSupports()` and `capable()` answer for it from the CLI's own
 * capability matrix, because its driver carries the turn, and
 * `buildInvocation` refuses it.
 *
 * Rules that matter:
 *  - the prompt is never shell-concatenated: it is either a single argv element
 *    or written verbatim to stdin;
 *  - `model === 'default'` (or empty) omits `--model` so the CLI picks;
 *  - an `approval` mode becomes native permission flags for claude/codex only,
 *    and only when it was actually requested (`src/approvals.js` owns the table);
 *  - a reasoning `effort` becomes `--effort` (claude) or
 *    `-c model_reasoning_effort="…"` (codex); every other adapter ignores it
 *    and an unknown value is dropped, so argv stays byte-for-byte unchanged;
 *  - a feature is offered only when `supports()` says so: the CLI's own
 *    capability matrix (catalog.js) must not refuse it and this adapter's
 *    verified argv must be able to express it. A refused feature emits no
 *    flag and is reported in `refusals` instead of being silently dropped;
 *  - output parsing tolerates JSONL noise and never throws.
 */
import { permissionArgs } from './approvals.js';
import { capabilityAllows, capabilitiesOf } from './catalog.js';
import { isProtocolHarness } from './protocol-harnesses.js';

/** ANSI escapes: OSC (hyperlinks/titles) and CSI (colors, cursor, erases). */
const ANSI_OSC = new RegExp(String.raw`\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)`, 'g');
const ANSI_CSI = new RegExp(
  String.raw`[\u001B\u009B][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d/#&.:=?%@~_]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))`,
  'g',
);

export function stripAnsi(value) {
  if (typeof value !== 'string') return '';
  return value.replace(ANSI_OSC, '').replace(ANSI_CSI, '');
}

/** True when the caller asked for a concrete model. */
export function wantsModel(model) {
  if (typeof model !== 'string') return false;
  const text = model.trim();
  return text.length > 0 && text.toLowerCase() !== 'default';
}

function modelFlags(flag, model) {
  return wantsModel(model) ? [flag, model.trim()] : [];
}

/** Reasoning-effort levels we can actually apply. Order is the UI order. */
export const EFFORT_LEVELS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

/**
 * normalizeEffort(value) → one of `EFFORT_LEVELS` or null.
 *
 * Never throws: an absent, blank, non-string or unknown value is `null`, which
 * means "let the CLI decide" and produces no argv at all.
 */
export function normalizeEffort(value) {
  if (typeof value !== 'string') return null;
  const level = value.trim().toLowerCase();
  return EFFORT_LEVELS.includes(level) ? level : null;
}

const NATIVE_EFFORT_HARNESSES = new Set([
  'codex', 'kimi', 'opencode', 'antigravity', 'grok', 'deepseek',
  'commandcode', 'cline', 'kilo', 'devin', 'zcode', 'hermes',
]);
const PI_EFFORT_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'];
const MUSE_EFFORT_LEVELS = ['none', 'minimal', ...EFFORT_LEVELS, 'ultra'];

/** `providers.rs::validate_reasoning_effort`: a native ID can be case-sensitive. */
export function normalizeHarnessEffort(harness, value) {
  if (typeof value !== 'string') return null;
  if (NATIVE_EFFORT_HARNESSES.has(harness)) return /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : null;
  const levels = harness === 'pi' || harness === 'omp' ? PI_EFFORT_LEVELS
    : harness === 'muse' ? MUSE_EFFORT_LEVELS : null;
  if (!levels) return normalizeEffort(value);
  const level = value.trim().toLowerCase();
  return levels.includes(level) ? level : null;
}

/** Keep the historical spelling tolerance of persisted or manually entered settings. */
export function normalizeConfiguredEffort(harness, value) {
  return normalizeHarnessEffort(harness, value) ?? normalizeHarnessEffort(harness, normalizeEffort(value));
}

/** Native reasoning-effort argv. Codex takes a TOML `-c key=value` override. */
const EFFORT_FLAGS = Object.freeze({
  claude: (level) => ['--effort', level],
  codex: (level) => ['-c', `model_reasoning_effort="${level}"`],
});

/**
 * What each verified headless form can express, independent of the CLI.
 *
 * Kept apart from the capability matrix on purpose: Claude Code accepts image
 * blocks and an MCP server, but this plugin's claude argv carries neither yet,
 * so `supports('claude', 'images')` is false — a missing transport is never
 * reported as a missing CLI feature. `approval` is the shared gate for a
 * permission-mode flag (`plan` and `fullAccess` narrow it further).
 */
const ADAPTER_FEATURES = Object.freeze({
  claude: Object.freeze(['effort', 'approval', 'resume']),
  codex: Object.freeze(['effort', 'approval', 'resume']),
  opencode: Object.freeze(['resume']),
  pi: Object.freeze(['resume']),
  zcode: Object.freeze(['resume']),
  grok: Object.freeze([]),
  dsh: Object.freeze([]),
});

/** The capability a requested approval mode is gated by. */
function approvalFeature(mode) {
  if (mode === 'plan') return 'plan';
  if (mode === 'full') return 'fullAccess';
  return 'approval';
}

/** Version from a bare options object, a detection object or a public agent row. */
function versionOf(value) {
  return typeof value?.version === 'string' && value.version.length > 0 ? value.version : null;
}

/** Matrix features that gate an argv. `approval` is ours alone (see above). */
const MATRIX_GATED_FEATURES = Object.freeze(['resume', 'effort', 'images', 'mcp', 'plan', 'fullAccess']);

/**
 * supports(adapterOrEntry, feature, { version }) → boolean.
 *
 * What the headless argv of this adapter can be asked for. `feature` is one of
 * `headless`, `resume`, `effort`, `approval`, `plan`, `fullAccess`, `images`,
 * `mcp`. It is true only when both layers agree:
 *
 *  1. this adapter has a verified headless form that can express the feature
 *     (`ADAPTER_FEATURES`), and
 *  2. the CLI's capability matrix (catalog.js, ported from PandaCode's
 *     providers) does not state a refusal — `false` blocks, while `null`
 *     (the CLI decides at run time) leaves a verified form allowed.
 *
 * `version` is the installed CLI version; it only matters for a gated feature
 * (catalog.js `FEATURE_VERSION_GATES`). Without it the version-less answer is
 * used, which is why an unsupported feature still emits nothing.
 */
export function supports(entry, feature, { version = null } = {}) {
  const id = adapterIdOf(entry);
  if (typeof id !== 'string' || !Object.prototype.hasOwnProperty.call(SPECS, id)) return false;
  if (feature === 'headless') return true;
  const capabilities = capabilitiesOf(id, { version: version ?? versionOf(entry) });
  const gated = feature === 'plan' ? 'planMode' : feature;
  if (MATRIX_GATED_FEATURES.includes(feature) && !capabilityAllows(capabilities, gated)) return false;
  const expressible = ADAPTER_FEATURES[id] ?? [];
  // Plan and Full access ride on the one permission-mode flag pair we verified.
  if (feature === 'plan' || feature === 'fullAccess') return expressible.includes('approval');
  return expressible.includes(feature);
}

/** The catalog id a feature question is about: a row's own id, else the adapter's harness. */
function harnessIdOf(entry, id) {
  return typeof entry?.id === 'string' && entry.id.length > 0 ? entry.id : id;
}

/** Whether a turn of this harness runs through a protocol driver (`src/protocol-harnesses.js`). */
function byProtocol(entry, id) {
  return isProtocolHarness(id) || isProtocolHarness(harnessIdOf(entry, id));
}

/**
 * capable(adapterOrEntry, feature, { version }) → boolean: whether the harness
 * can be asked for a feature at all. True when `supports()` says its headless
 * argv can carry it, or when its turn runs through a protocol driver and the
 * CLI's own capability matrix does not refuse it: the driver then carries the
 * feature itself (the session's mode, a level, a resume id, images, its MCP
 * servers). Full access is stricter: only an explicit `true` is eligible;
 * `null` means the native permission has not been confirmed.
 * `approval` in between (`ask`, `auto`, `review`) is an argv form's own notion
 * and stays with `supports()`.
 */
export function capable(entry, feature, { version = null } = {}) {
  const id = adapterIdOf(entry);
  const capabilities = capabilitiesOf(harnessIdOf(entry, id), { version: version ?? versionOf(entry) });
  // Unknown must never look like permission to bypass approvals in a UI or
  // preflight. The protocol driver still verifies and applies the mode itself.
  if (feature === 'fullAccess' && capabilities?.fullAccess !== true) return false;
  if (supports(entry, feature, { version })) return true;
  if (typeof id !== 'string' || !byProtocol(entry, id)) return false;
  if (feature === 'headless') return true;
  const gated = feature === 'plan' ? 'planMode' : feature;
  if (!MATRIX_GATED_FEATURES.includes(feature)) return false;
  return capabilityAllows(capabilities, gated);
}

/**
 * capabilitiesFor(adapterOrEntry, { version }) → the CLI matrix row, or null.
 * `supports()` answers "may argv carry this?"; this answers "what does the
 * installed CLI do?" for a settings page or a tool result.
 */
export function capabilitiesFor(entry, { version = null } = {}) {
  const id = adapterIdOf(entry);
  if (typeof id !== 'string') return null;
  return capabilitiesOf(id, { version: version ?? versionOf(entry) });
}

/** True when this adapter can apply a reasoning effort at all. */
export function effortSupported(adapter) {
  return supports(adapter, 'effort');
}

/** Empty for a null/unknown value and for adapters with no effort flag (a protocol driver is handed the level itself). */
export function effortArgs(adapter, value) {
  const level = normalizeEffort(value);
  if (level === null || !Object.prototype.hasOwnProperty.call(EFFORT_FLAGS, adapter)) return [];
  if (!supports(adapter, 'effort')) return [];
  return EFFORT_FLAGS[adapter](level);
}

/** Only a requested mode produces flags: absent approval keeps today's argv. */
function approvalOf(approval) {
  if (typeof approval !== 'string') return null;
  const mode = approval.trim();
  return mode.length > 0 ? mode : null;
}

function permissionFlags(adapter, approval, version = null) {
  const mode = approvalOf(approval);
  if (mode === null) return [];
  // Nothing is emitted for a feature this adapter/CLI does not support; the
  // caller learns why from `refusals` on the built invocation.
  if (!supports(adapter, approvalFeature(mode), { version })) return [];
  return permissionArgs(adapter, mode);
}

function promptText(prompt) {
  return typeof prompt === 'string' ? prompt : prompt == null ? '' : String(prompt);
}

/**
 * Adapter registry. `build` returns `{ args, stdin }`; a non-null `stdin` means
 * the prompt travels over stdin and must not appear in argv.
 */
const SPECS = {
  claude: {
    command: 'claude',
    parse: 'jsonl',
    build({ prompt, model, effort, resumeSessionId, approval, version }) {
      return {
        args: [
          '-p', '--output-format', 'stream-json', '--verbose',
          ...(resumeSessionId ? ['--resume', resumeSessionId] : []),
          ...modelFlags('--model', model),
          ...permissionFlags('claude', approval, version),
          ...effortArgs('claude', effort),
        ],
        stdin: promptText(prompt),
      };
    },
  },
  codex: {
    command: 'codex',
    parse: 'jsonl',
    build({ prompt, model, effort, resumeSessionId, approval, version }) {
      // Permission and effort overrides sit before the trailing '-' so it stays
      // the only positional (stdin marker) argument.
      const permissions = [
        ...permissionFlags('codex', approval, version),
        ...effortArgs('codex', effort),
      ];
      return {
        args: resumeSessionId
          ? ['exec', 'resume', resumeSessionId, '--json', '--skip-git-repo-check', ...modelFlags('-m', model), ...permissions, '-']
          : ['exec', '--json', '--skip-git-repo-check', ...modelFlags('-m', model), ...permissions, '-'],
        stdin: promptText(prompt),
      };
    },
  },
  opencode: {
    command: 'opencode',
    parse: 'jsonl',
    build({ prompt, model, resumeSessionId }) {
      return {
        args: [
          'run', '--format', 'json',
          ...(resumeSessionId ? ['--session', resumeSessionId] : []),
          ...modelFlags('--model', model),
          promptText(prompt),
        ],
        stdin: null,
      };
    },
  },
  pi: {
    command: 'pi',
    parse: 'jsonl',
    build({ prompt, model, resumeSessionId }) {
      return {
        args: [
          '-p', '--mode', 'json',
          ...(resumeSessionId ? ['--session-id', resumeSessionId] : []),
          ...modelFlags('--model', model),
          promptText(prompt),
        ],
        stdin: null,
      };
    },
  },
  zcode: {
    command: 'zcode',
    parse: 'text',
    build({ prompt, resumeSessionId }) {
      return {
        args: [
          ...(resumeSessionId ? ['--resume', resumeSessionId] : []),
          '-p', promptText(prompt),
          '--surface', 'terminal',
        ],
        stdin: null,
      };
    },
  },
  grok: {
    command: 'grok',
    parse: 'jsonl',
    build({ prompt, model }) {
      return {
        args: ['-p', '-', '--output-format', 'streaming-messages-json', ...modelFlags('--model', model)],
        stdin: promptText(prompt),
      };
    },
  },
  dsh: {
    command: 'dsh',
    parse: 'text',
    build({ prompt }) {
      return { args: ['--profile', 'headless', promptText(prompt)], stdin: null };
    },
  },
};

export const ADAPTER_IDS = Object.freeze(Object.keys(SPECS));

function adapterIdOf(entry) {
  if (typeof entry === 'string') return entry;
  return typeof entry?.adapter === 'string' ? entry.adapter : null;
}

/** True when this catalog row can run: a verified headless form, or a protocol driver that carries its turn. */
export function adapterSupports(entry) {
  const id = adapterIdOf(entry);
  return typeof id === 'string' && (Object.prototype.hasOwnProperty.call(SPECS, id) || byProtocol(entry, id));
}

function adapterError(message) {
  const error = new Error(message);
  error.code = 'AGENT_HUB_NO_ADAPTER';
  return error;
}

/**
 * buildInvocation(entry, { prompt, model, cwd, effort, resumeSessionId, approval, images, version })
 * → { command, args, stdin, parse, adapter, cwd, refusals, capabilities }.
 *
 * `effort` is a reasoning level (`EFFORT_LEVELS`). Only claude and codex have a
 * verified flag; other adapters ignore it, and an absent/unknown value leaves
 * argv byte-for-byte unchanged.
 * `approval` is a permission mode (`ask`/`auto`/`review`/`plan`/`full`). It is
 * translated to native flags for the adapters that document them; every other
 * adapter ignores it, and an absent mode leaves argv untouched.
 * `images` are screenshot paths a caller wants attached. No verified headless
 * form carries image input yet, so a request is refused (no flag, no prompt
 * change) and reported in `refusals` instead of disappearing.
 *
 * `refusals` is always an array — one `{ feature, requested, reason }` per
 * requested-but-unsupported feature, so a silently ignored option cannot
 * happen. `capabilities` is the CLI matrix row this invocation was gated by.
 * `version` is the installed CLI version (see `supports()`); without it the
 * version-gated features answer as the source states them.
 */
export function buildInvocation(entry, {
  prompt = '',
  model = null,
  cwd = null,
  effort = null,
  resumeSessionId = null,
  approval = null,
  images = null,
  version = null,
} = {}) {
  const id = adapterIdOf(entry);
  const named = entry?.name ?? entry?.id ?? String(entry);
  const protocol = typeof id === 'string' && byProtocol(entry, id);
  if (!id || (!Object.prototype.hasOwnProperty.call(SPECS, id) && !protocol)) {
    throw adapterError(`${named} has no verified headless adapter (detect-only)`);
  }
  if (!Object.prototype.hasOwnProperty.call(SPECS, id)) {
    // Its turn is started by the protocol driver (`src/harness-drivers.js`), never by an argv.
    throw adapterError(`${named} runs through its protocol driver, not a headless command`);
  }
  const spec = SPECS[id];
  const command = typeof entry?.command === 'string' && entry.command.length > 0 ? entry.command : spec.command;
  const installed = version ?? versionOf(entry);
  const level = normalizeEffort(effort);
  const mode = approvalOf(approval);
  const sessionId = typeof resumeSessionId === 'string' && resumeSessionId.length > 0 ? resumeSessionId : null;
  const attachments = (Array.isArray(images) ? images : []).filter((value) => typeof value === 'string' && value.length > 0);

  const refusals = [];
  const refuse = (feature, requested, reason) => {
    refusals.push(Object.freeze({ feature, requested, reason }));
  };
  if (level !== null && !supports(id, 'effort', { version: installed })) {
    refuse('effort', level, `${id} has no verified reasoning-effort flag in this headless form; the selected effort was not applied`);
  }
  if (mode !== null && !supports(id, approvalFeature(mode), { version: installed })) {
    refuse(mode, approvalFeature(mode), `${id} has no verified permission-mode flag in this headless form; it runs with its own defaults`);
  }
  if (sessionId !== null && !supports(id, 'resume', { version: installed })) {
    refuse('resume', sessionId, `${id} has no verified resume argument in this headless form; a fresh session starts`);
  }
  if (attachments.length > 0 && !supports(id, 'images', { version: installed })) {
    refuse('images', `${attachments.length} screenshot${attachments.length === 1 ? '' : 's'}`, `${id} has no verified image input in this headless form; no attachment was sent`);
  }

  const built = spec.build({
    prompt,
    model,
    effort,
    resumeSessionId: sessionId !== null && supports(id, 'resume', { version: installed }) ? sessionId : null,
    approval: mode,
    version: installed,
  });
  return {
    command,
    args: built.args.map((value) => String(value)),
    stdin: built.stdin ?? null,
    parse: spec.parse,
    adapter: id,
    cwd: typeof cwd === 'string' && cwd.length > 0 ? cwd : null,
    refusals,
    capabilities: capabilitiesFor(id, { version: installed }),
  };
}

/* ---------------------------------------------------------------- parsing */

function jsonLines(stdout) {
  const events = [];
  for (const line of stripAnsi(stdout).split(/\r?\n/)) {
    const text = line.trim();
    if (text.length === 0) continue;
    if (text[0] !== '{' && text[0] !== '[') continue;
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') events.push(parsed);
    } catch {
      // Tolerate truncated/garbled lines: a broken line never kills the parse.
    }
  }
  return events;
}

function partText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const part of content) {
    if (typeof part === 'string') parts.push(part);
    else if (part && typeof part.text === 'string' && (part.type === undefined || part.type === 'text' || part.type === 'output_text')) {
      parts.push(part.text);
    }
  }
  return parts.join('');
}

function assistantText(events) {
  const parts = [];
  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    const message = event.message ?? (event.role === 'assistant' ? event : null);
    if (message && (event.type === 'assistant' || event.type === 'message' || message.role === 'assistant')) {
      const text = partText(message.content ?? message.text ?? '');
      if (text) parts.push(text);
      continue;
    }
    if (event.type === 'content_block_delta' && typeof event.delta?.text === 'string') {
      parts.push(event.delta.text);
      continue;
    }
    if (typeof event.text === 'string' && (event.type === 'text' || event.type === 'assistant')) {
      parts.push(event.text);
    }
  }
  return parts;
}

function isSuccessResult(event) {
  if (!event || typeof event !== 'object') return false;
  if (typeof event.result !== 'string') return false;
  if (event.subtype === 'success') return true;
  if (event.is_error === false) return true;
  return event.subtype === undefined && event.is_error === undefined && event.type === 'result';
}

/**
 * claude / grok: last successful `result` string, else assistant text, else raw.
 */
function parseResultStream(stdout) {
  const events = jsonLines(stdout);
  let result = '';
  for (const event of events) {
    if (isSuccessResult(event)) result = event.result;
  }
  if (result.trim().length > 0) return result.trim();
  const assistant = assistantText(events).join('\n').trim();
  if (assistant.length > 0) return assistant;
  return rawFallback(stdout);
}

/** codex: `item.completed` agent_message items. */
function parseCodexStream(stdout) {
  const events = jsonLines(stdout);
  const messages = [];
  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    const item = event.item ?? (event.type === 'item.completed' ? event : null);
    if (item && item.type === 'agent_message') {
      const text = typeof item.text === 'string' ? item.text : partText(item.content);
      if (text) messages.push(text);
      continue;
    }
    const message = event.msg;
    if (message && message.type === 'agent_message') {
      const text = typeof message.text === 'string' ? message.text : partText(message.content);
      if (text) messages.push(text);
      continue;
    }
    if (event.type === 'agent_message') {
      const text = typeof event.text === 'string' ? event.text : partText(event.content);
      if (text) messages.push(text);
    }
  }
  const joined = messages.join('\n').trim();
  return joined.length > 0 ? joined : rawFallback(stdout);
}

/** opencode: text parts, including `message.part.updated` deltas. */
function parseOpencodeStream(stdout) {
  const events = jsonLines(stdout);
  const parts = [];
  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    const part = event.part ?? event.properties?.part ?? event.message?.part;
    if (part && (part.type === 'text' || part.type === undefined) && typeof part.text === 'string') {
      parts.push(part.text);
      continue;
    }
    if (typeof event.text === 'string' && (event.type === 'text' || event.type === 'message.part.updated')) {
      parts.push(event.text);
      continue;
    }
    if (event.message && event.type === 'assistant') {
      const text = partText(event.message.content);
      if (text) parts.push(text);
    }
  }
  const joined = parts.join('').trim();
  return joined.length > 0 ? joined : rawFallback(stdout);
}

/** pi: JSONL when it parses, otherwise plain text. */
function parsePiStream(stdout) {
  const events = jsonLines(stdout);
  const parts = [];
  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    if (typeof event.text === 'string' && (event.type === 'text' || event.type === 'agent_message' || event.type === 'assistant')) {
      parts.push(event.text);
      continue;
    }
    const message = event.message ?? event.item;
    if (message) {
      const text = partText(message.content) || (typeof message.text === 'string' ? message.text : '');
      if (text) parts.push(text);
    }
  }
  const joined = parts.join('\n').trim();
  return joined.length > 0 ? joined : rawFallback(stdout);
}

function rawFallback(stdout) {
  return stripAnsi(stdout).trim();
}

const PARSERS = {
  claude: parseResultStream,
  grok: parseResultStream,
  codex: parseCodexStream,
  opencode: parseOpencodeStream,
  pi: parsePiStream,
  zcode: rawFallback,
  dsh: rawFallback,
};

/**
 * parseOutput(adapter, stdout) → final assistant text.
 *
 * Always trimmed, always ANSI-free, never throws (unknown adapters and odd
 * input fall back to raw stdout).
 */
export function parseOutput(adapter, stdout) {
  const id = typeof adapter === 'string' ? adapter : null;
  const parser = id && Object.prototype.hasOwnProperty.call(PARSERS, id) ? PARSERS[id] : rawFallback;
  const text = typeof stdout === 'string' ? stdout : stdout == null ? '' : String(stdout);
  try {
    const parsed = parser(text);
    return typeof parsed === 'string' ? parsed.trim() : rawFallback(text);
  } catch {
    return rawFallback(text);
  }
}

/** Adapters with a verified resume flag. */
export const RESUMABLE_ADAPTERS = Object.freeze(new Set(['claude', 'codex', 'opencode', 'pi', 'zcode']));

/** True when a later turn can resume this harness: a verified resume flag, or a protocol driver that resumes its session (`capable`). */
export function supportsResume(entry) {
  return capable(entry, 'resume', { version: versionOf(entry) });
}

/**
 * Extract the native session id from a CLI's JSONL output. Claude uses
 * session_id, Codex thread_id; OpenCode/Pi use camelCase variants. Returns the
 * last one seen so a resumed run keeps the same identity.
 */
export function parseSessionId(adapter, stdout) {
  const id = typeof adapter === 'string' ? adapter : null;
  if (!id || !RESUMABLE_ADAPTERS.has(id)) return null;
  const text = typeof stdout === 'string' ? stripAnsi(stdout) : '';
  const keys = ['session_id', 'sessionId', 'thread_id', 'threadId', 'conversation_id'];
  for (const event of jsonLines(text).reverse()) {
    for (const key of keys) {
      if (typeof event?.[key] === 'string' && event[key].length > 0) return event[key];
    }
    const nested = event?.message ?? event?.item ?? event?.part;
    for (const key of keys) {
      if (typeof nested?.[key] === 'string' && nested[key].length > 0) return nested[key];
    }
  }
  const match = text.match(/"(?:session_id|sessionId|thread_id|threadId|conversation_id)"\s*:\s*"([^"]+)"/);
  return match ? match[1] : null;
}

function tokenNumber(value) {
  return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
}

/** Normalize vendor usage objects without trusting a single schema. */
export function parseUsage(adapter, stdout) {
  const id = typeof adapter === 'string' ? adapter : null;
  if (!id) return null;
  const text = typeof stdout === 'string' ? stripAnsi(stdout) : '';
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let costUsd = 0;
  let found = false;
  for (const event of jsonLines(text)) {
    const usage = event?.usage ?? event?.message?.usage ?? event?.turn?.usage ?? event?.tokens;
    if (usage && typeof usage === 'object') {
      const before = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
      inputTokens = Math.max(inputTokens, tokenNumber(usage.input_tokens ?? usage.inputTokens));
      outputTokens = Math.max(outputTokens, tokenNumber(usage.output_tokens ?? usage.outputTokens));
      cacheReadTokens = Math.max(cacheReadTokens, tokenNumber(usage.cache_read_input_tokens ?? usage.cacheReadInputTokens ?? usage.cached_input_tokens));
      cacheWriteTokens = Math.max(cacheWriteTokens, tokenNumber(usage.cache_creation_input_tokens ?? usage.cacheCreationInputTokens));
      const after = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
      if (after > before) found = true;
    }
    const cost = event?.total_cost_usd ?? event?.cost_usd ?? event?.costUSD ?? event?.message?.cost;
    if (Number.isFinite(cost) && cost >= 0) {
      costUsd = Math.max(costUsd, cost);
      found = true;
    }
  }
  if (!found) return null;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens: inputTokens + outputTokens,
    costUsd,
  };
}

export default buildInvocation;
