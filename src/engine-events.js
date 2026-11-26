/**
 * CLI output -> engine events.
 *
 * `createEngineEventParser(adapter)` turns one harness's stdout into the small
 * vocabulary `src/engine.js` projects into a DSH conversation:
 *
 *   { type: 'reasoning', text }                  thinking, as it arrives
 *   { type: 'text', text }                       visible reply, as it arrives
 *   { type: 'tool-start', callId, name, input }  the CLI began a tool call; `input` is a JSON string
 *   { type: 'tool-end', callId, name, output, isError, error }
 *   { type: 'usage', usage }                     cumulative, in DSH's disjoint token buckets
 *   { type: 'session', id }                      the CLI's own session id, to resume the turn later
 *   { type: 'error', message }                   the CLI reported a failure
 *
 * `push(text)` feeds stdout as it arrives and returns the events decoded from
 * every line it completed; `flush()` decodes a last line that had no newline.
 * `state` reports what the parser saw (`textEvents`, `usage`, `sessionId`,
 * `error`) for the engine's end-of-turn decisions.
 *
 * Nothing here throws: an unknown event, a broken line or an odd shape is
 * skipped, so a CLI upgrade costs detail, never the reply. The engine still
 * runs `parseOutput` over the raw stdout when no text event was decoded.
 *
 * The wire shapes were read from each CLI as installed on this machine, not
 * from memory:
 *  - Claude Code 2.1.325: `--output-format stream-json` — `system/init`,
 *    `stream_event` (with `--include-partial-messages`), complete `assistant`
 *    messages, `user` tool results and the final `result`;
 *  - Codex 0.169.1: `exec --json`, both the `thread.*` / `item.*` events and
 *    the older `msg.type` ones;
 *  - OpenCode 1.19.6: `run --format json`, one `{ type, timestamp, sessionID,
 *    part }` line per finished part (`text`, `tool_use`, `step_finish`,
 *    `error`; `reasoning` only with `--thinking`);
 *  - Pi 1.5.2: `--mode json`, the agent session events themselves (`message_update`
 *    with `assistantMessageEvent`, `tool_execution_*`, `message_end`).
 * Grok is not installed here, so its `streaming-messages-json` is read with
 * the Claude-shaped reader and left to the same fallback.
 */
import { stripAnsi } from './adapters.js';

/** Harnesses whose stdout this module can read. A text-only adapter (zcode) is not in it. */
export const ENGINE_ADAPTERS = Object.freeze(['claude', 'codex', 'opencode', 'pi', 'grok']);

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function text(value) {
  return typeof value === 'string' ? value : '';
}

function count(value) {
  return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
}

/** The text of a tool result `content`: a string or an array of `{ type: 'text', text }` blocks. */
function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((item) => (isRecord(item) ? text(item.text) : '')).join('');
}

/** A tool's arguments as one JSON string. An object is serialized; anything else is kept as text. */
function argumentsOf(input) {
  if (typeof input === 'string') return input;
  if (input === undefined) return '{}';
  try {
    const serialized = JSON.stringify(input);
    return typeof serialized === 'string' ? serialized : '{}';
  } catch {
    return '{}';
  }
}

function parseLine(raw) {
  const line = stripAnsi(raw).trim();
  if (line.length < 2 || line[0] !== '{') return null;
  try {
    const value = JSON.parse(line);
    return isRecord(value) ? value : null;
  } catch {
    return null; // a truncated or garbled line never kills the parse
  }
}

/* ------------------------------------------------------------------ readers */

/** Claude Code: partial `stream_event` chunks, then the complete `assistant` message. */
function claudeReader(api) {
  const blocks = new Map(); // stream block index -> the tool call it is building
  const settledTools = new Set();
  // PandaCode's tool_update keeps a finished call closed when Claude replays the tool_use.
  const startTool = (callId, name, input) => {
    if (!settledTools.has(callId)) api.start(callId, name, input);
  };
  // Text and thinking already arrived as deltas for the message being
  // assembled; the complete `assistant` event must not repeat them.
  let streamed = false;
  return (value) => {
    if (value.type === 'system') {
      api.session(value.session_id);
      return;
    }
    if (value.type === 'stream_event') {
      const event = isRecord(value.event) ? value.event : null;
      if (!event) return;
      if (event.type === 'message_start') {
        blocks.clear();
        streamed = false;
        return;
      }
      if (event.type === 'content_block_start') {
        const block = event.content_block;
        if (isRecord(block) && block.type === 'tool_use') {
          blocks.set(event.index, { callId: api.callId(block.id), name: text(block.name), input: '' });
        }
        return;
      }
      if (event.type === 'content_block_delta') {
        const delta = isRecord(event.delta) ? event.delta : null;
        if (!delta) return;
        if (delta.type === 'text_delta') {
          streamed = true;
          api.text(delta.text);
        } else if (delta.type === 'thinking_delta') {
          streamed = true;
          api.reasoning(delta.thinking);
        } else if (delta.type === 'input_json_delta') {
          const block = blocks.get(event.index);
          if (block) block.input += text(delta.partial_json);
        }
        return;
      }
      if (event.type === 'content_block_stop') {
        const block = blocks.get(event.index);
        if (block) {
          blocks.delete(event.index);
          startTool(block.callId, block.name, block.input);
        }
      }
      return;
    }
    if (value.type === 'assistant') {
      const message = isRecord(value.message) ? value.message : value;
      // A message with no usage account is still read: only the account is skipped.
      if (isRecord(message.usage)) api.addUsage(claudeUsage(message.usage));
      for (const item of Array.isArray(message.content) ? message.content : []) {
        if (!isRecord(item)) continue;
        if (item.type === 'tool_use') {
          startTool(api.callId(item.id), text(item.name), argumentsOf(item.input));
        } else if (item.type === 'text') {
          if (!streamed) api.text(item.text);
        } else if (item.type === 'thinking') {
          if (!streamed) api.reasoning(item.thinking);
        }
      }
      return;
    }
    if (value.type === 'user') {
      const message = isRecord(value.message) ? value.message : value;
      for (const item of Array.isArray(message.content) ? message.content : []) {
        if (!isRecord(item) || item.type !== 'tool_result') continue;
        const callId = api.callId(item.tool_use_id);
        const output = contentText(item.content);
        const isError = item.is_error === true;
        if (api.end(callId, output, { isError, error: isError ? output : '' })) settledTools.add(callId);
      }
      return;
    }
    if (value.type === 'result') {
      api.session(value.session_id);
      if (isRecord(value.usage)) api.usage(claudeUsage(value.usage));
      const subtype = text(value.subtype);
      const failed = value.is_error === true || (subtype.length > 0 && subtype !== 'success');
      // `result` repeats the final message: it is the reply only when nothing
      // was decoded before it (a CLI that printed no `assistant` text).
      const result = text(value.result);
      if (result && api.state.textEvents === 0) api.text(result);
      if (failed) {
        const first = Array.isArray(value.errors) ? text(value.errors[0]) : '';
        api.error(text(value.error) || first || result || `Claude Code ended with ${subtype || 'an error'}`);
      }
    }
  };
}

/** Claude's usage buckets are already disjoint: `input_tokens` excludes the cached reads and writes. */
function claudeUsage(usage) {
  return {
    inputTokens: count(usage.input_tokens),
    outputTokens: count(usage.output_tokens),
    cacheReadTokens: count(usage.cache_read_input_tokens),
    cacheWriteTokens: count(usage.cache_creation_input_tokens),
  };
}

/** Codex: the `item.*` events of 0.16x and the older `msg.type` ones. */
function codexReader(api) {
  const items = new Map(); // item id -> item type
  const readItem = (phase, item, event = null) => {
    if (!isRecord(item)) return;
    const id = text(item.id);
    if (id.length === 0) return;
    // A delta-only update is the event itself, whose `type` names the event, not the item.
    const own = item === event ? '' : text(item.type);
    const type = own || items.get(id) || 'tool';
    items.set(id, type);
    if (type === 'agent_message' || type === 'reasoning') {
      api.snapshot(type === 'reasoning' ? 'reasoning' : 'text', id, text(item.text) || text(item.delta));
      return;
    }
    if (!api.started(id)) {
      api.start(id, codexToolName(type, item), codexToolInput(type, item));
    }
    if (phase === 'completed') {
      api.end(id, codexToolOutput(type, item), {
        isError: codexToolFailed(type, item),
        error: text(item.error),
      });
    }
  };
  return (value) => {
    api.session(value.thread_id ?? value.session_id);
    switch (value.type) {
      case 'thread.started':
        api.session(value.thread_id);
        return;
      case 'item.started':
      case 'item.updated':
      case 'item.completed':
        // Most builds resend the item; a delta-only update carries the text itself.
        readItem(value.type.slice('item.'.length), isRecord(value.item) ? value.item : value, value);
        return;
      case 'turn.completed':
        if (isRecord(value.usage)) api.usage(codexUsage(value.usage));
        return;
      case 'turn.failed':
      case 'error':
        api.error(text(value.error?.message) || text(value.message) || 'Codex reported an error');
        return;
      default:
        break;
    }
    const message = isRecord(value.msg) ? value.msg : value;
    switch (message.type) {
      case 'agent_message':
        api.text(message.message);
        return;
      case 'agent_message_delta':
        api.text(message.delta);
        return;
      case 'agent_reasoning':
        api.reasoning(message.text);
        return;
      case 'agent_reasoning_delta':
        api.reasoning(message.delta);
        return;
      case 'exec_command_begin':
        api.start(message.call_id, 'Bash', argumentsOf({ command: codexCommand(message.command) }));
        return;
      case 'exec_command_end':
        api.end(message.call_id, text(message.formatted_output) || text(message.stderr), {
          isError: Number.isInteger(message.exit_code) && message.exit_code !== 0,
          error: text(message.stderr),
        });
        return;
      case 'patch_apply_begin':
        api.start(message.call_id, 'Edit', argumentsOf({ changes: message.changes }));
        return;
      case 'patch_apply_end':
        api.end(message.call_id, text(message.stdout) || text(message.stderr), {
          isError: message.success === false,
          error: text(message.stderr),
        });
        return;
      case 'mcp_tool_call_begin':
        api.start(message.call_id, `mcp__${text(message.server)}__${text(message.tool)}`, argumentsOf(message.arguments));
        return;
      case 'mcp_tool_call_end':
        api.end(message.call_id, text(message.result), { isError: Boolean(message.error), error: text(message.error) });
        return;
      case 'token_count': {
        const info = isRecord(message.info) ? message.info : null;
        const usage = info && (isRecord(info.total_token_usage) ? info.total_token_usage : info.last_token_usage);
        if (isRecord(usage)) api.usage(codexUsage(usage));
        return;
      }
      case 'error':
        api.error(text(message.message) || 'Codex reported an error');
        return;
      case 'turn_aborted':
        api.error('Codex aborted the turn');
        return;
      default:
        // `task_complete` and the boundaries carry nothing the engine shows.
    }
  };
}

function codexCommand(command) {
  return Array.isArray(command) ? command.join(' ') : command;
}

function codexToolName(type, item) {
  if (type === 'command_execution') return 'Bash';
  if (type === 'file_change') return 'Edit';
  if (type === 'mcp_tool_call') return `mcp__${text(item.server)}__${text(item.tool)}`;
  if (type === 'web_search') return 'WebSearch';
  if (type === 'todo_list') return 'TodoWrite';
  return type;
}

function codexToolInput(type, item) {
  if (type === 'command_execution') return argumentsOf({ command: codexCommand(item.command) });
  if (type === 'mcp_tool_call') return argumentsOf(item.arguments);
  if (type === 'agent_message' || type === 'reasoning') return '{}';
  return argumentsOf(item);
}

function codexToolOutput(type, item) {
  if (type === 'command_execution') return text(item.aggregated_output);
  if (type === 'file_change') {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    return changes
      .map((change) => `${text(change?.path)}${change?.kind ? ` (${text(change.kind)})` : ''}`)
      .filter((line) => line.length > 0)
      .join('\n');
  }
  if (type === 'mcp_tool_call') return text(item.result) || text(item.error);
  return argumentsOf(item);
}

function codexToolFailed(type, item) {
  if (type === 'command_execution') {
    return item.status === 'failed' || item.status === 'declined'
      || (Number.isInteger(item.exit_code) && item.exit_code !== 0);
  }
  if (type === 'mcp_tool_call') return Boolean(item.error) || item.status === 'failed';
  return false;
}

/** Codex reports one input total; the cached reads are a subset of it. */
function codexUsage(usage) {
  const input = count(usage.input_tokens);
  const cached = count(usage.cached_input_tokens);
  const output = count(usage.output_tokens);
  return {
    inputTokens: Math.max(0, input - cached),
    outputTokens: output,
    cacheReadTokens: cached,
    totalTokens: input + output,
  };
}

/** OpenCode: one line per finished part. A part is complete when it arrives. */
function opencodeReader(api) {
  const readTool = (part) => {
    if (!isRecord(part) || part.type !== 'tool') return;
    const state = isRecord(part.state) ? part.state : {};
    const callId = api.callId(part.callID ?? part.id);
    api.start(callId, text(part.tool), argumentsOf(state.input));
    if (state.status === 'completed' || state.status === 'error') {
      // A tool that did not run has no output; an object result is kept as JSON.
      const output = typeof state.output === 'string' || state.output === undefined ? text(state.output) : argumentsOf(state.output);
      api.end(callId, output, { isError: state.status === 'error', error: text(state.error) });
    }
  };
  return (value) => {
    api.session(value.sessionID);
    switch (value.type) {
      case 'text':
      case 'reasoning': {
        // `run --format json` nests the part; a raw bus event carries its fields inline.
        const body = isRecord(value.part) ? value.part : value;
        api.snapshot(value.type, text(body.id) || text(body.partID) || value.type, body.text);
        return;
      }
      case 'tool_use':
        readTool(value.part);
        return;
      case 'message.part.updated':
        readTool(isRecord(value.properties) ? value.properties.part : value.part);
        return;
      case 'step_finish': {
        const part = isRecord(value.part) ? value.part : value;
        if (isRecord(part.tokens)) api.usage(opencodeUsage(part.tokens));
        return;
      }
      case 'error': {
        const error = isRecord(value.error) ? value.error : null;
        const detail = isRecord(error?.data) ? text(error.data.message) : '';
        api.error(detail || text(error?.message) || text(value.message) || 'OpenCode reported an error');
        return;
      }
      default:
    }
  };
}

/** OpenCode's `input` is the whole prompt; `cache.read` and `cache.write` are parts of it. */
function opencodeUsage(tokens) {
  const input = count(tokens.input);
  const read = count(tokens.cache?.read);
  const write = count(tokens.cache?.write);
  return {
    inputTokens: Math.max(0, input - read - write),
    outputTokens: count(tokens.output),
    cacheReadTokens: read,
    cacheWriteTokens: write,
    totalTokens: input + count(tokens.output),
  };
}

/** Pi: the agent session events, printed one JSON object per line. */
function piReader(api) {
  return (value) => {
    switch (value.type) {
      case 'session':
        api.session(value.id);
        return;
      case 'message_update': {
        const event = isRecord(value.assistantMessageEvent) ? value.assistantMessageEvent : null;
        if (!event) return;
        if (event.type === 'text_delta') {
          api.text(event.delta);
        } else if (event.type === 'thinking_delta') {
          api.reasoning(event.delta);
        } else if (event.type === 'toolcall_end') {
          const call = isRecord(event.toolCall) ? event.toolCall : null;
          if (call) api.start(api.callId(call.id), text(call.name), argumentsOf(call.arguments));
        } else if (event.type === 'error') {
          api.error(text(event.error?.errorMessage) || 'Pi reported a request error');
        }
        return;
      }
      case 'tool_execution_start':
        // A tool whose call event was not seen (an extension tool) starts here.
        api.start(api.callId(value.toolCallId), text(value.toolName), argumentsOf(value.args));
        return;
      case 'tool_execution_end': {
        const isError = value.isError === true;
        const output = piResultText(value.result);
        api.end(api.callId(value.toolCallId), output, { isError, error: isError ? output : '' });
        return;
      }
      case 'message_end': {
        const message = isRecord(value.message) ? value.message : null;
        if (!message) return;
        // Each assistant message carries its own response's usage (pi-agent-core
        // keeps no running total), so a multi-step turn is the sum of them.
        if (isRecord(message.usage)) api.addUsage(piUsage(message.usage));
        if (message.stopReason === 'error' || message.stopReason === 'aborted') {
          api.error(text(message.errorMessage) || `Pi request ${message.stopReason}`);
        }
        return;
      }
      case 'text':
        // An older Pi printed the reply as text parts.
        api.snapshot('text', text(value.id) || 'text', value.text);
        return;
      default:
    }
  };
}

function piResultText(result) {
  if (typeof result === 'string') return result;
  if (isRecord(result) && !Array.isArray(result.content) && !Array.isArray(result)) return argumentsOf(result);
  if (result && typeof result === 'object') return contentText(result.content ?? result);
  return result === undefined ? '' : String(result);
}

/** Pi normalizes its providers into disjoint buckets already. */
function piUsage(usage) {
  return {
    inputTokens: count(usage.input),
    outputTokens: count(usage.output),
    cacheReadTokens: count(usage.cacheRead),
    cacheWriteTokens: count(usage.cacheWrite),
    totalTokens: count(usage.totalTokens),
  };
}

const READERS = Object.freeze({
  claude: claudeReader,
  grok: claudeReader,
  codex: codexReader,
  opencode: opencodeReader,
  pi: piReader,
});

/* ------------------------------------------------------------------ parser */

/**
 * createEngineEventParser(adapter) -> { push, flush, state }.
 *
 * `push(text)` returns the events decoded from the lines that text completed;
 * `flush()` returns those of a trailing line without a newline. A harness
 * without a reader decodes nothing, which leaves the engine its raw-text
 * fallback. Never throws.
 */
export function createEngineEventParser(adapter) {
  const create = Object.prototype.hasOwnProperty.call(READERS, adapter) ? READERS[adapter] : null;
  const events = [];
  const state = {
    /** Engine events decoded so far, of every kind. */
    decoded: 0,
    /** Visible text events decoded so far. */
    textEvents: 0,
    /** Tool calls decoded so far. */
    toolCalls: 0,
    /** The latest cumulative usage, in DSH's buckets. */
    usage: null,
    /** The CLI's own session id, once seen. */
    sessionId: null,
    /** The failure the CLI reported, once seen. */
    error: null,
    /**
     * How many events a reader failed on. A reader must never cost a reply,
     * so the exception is contained; the count keeps it from being silent.
     */
    readerErrors: 0,
  };
  const emitted = new Map(); // snapshot key -> text already reported
  const started = new Map(); // callId -> name
  let anonymous = 0;

  const emit = (event) => {
    events.push(event);
    state.decoded += 1;
    if (event.type === 'text') state.textEvents += 1;
  };

  const api = {
    state,
    text(value) {
      if (typeof value === 'string' && value.length > 0) emit({ type: 'text', text: value });
    },
    reasoning(value) {
      if (typeof value === 'string' && value.length > 0) emit({ type: 'reasoning', text: value });
    },
    /**
     * Report a part by its id: only text that was not reported before is an
     * event. A part may arrive as growing snapshots (the whole text so far,
     * OpenCode's finished parts) or as bare deltas (Codex's `item.updated`),
     * and the CLI does not say which, so both are read without loss: an
     * extension of what was reported is a snapshot, a shorter piece is a
     * delta, and anything else keeps its common prefix.
     */
    snapshot(channel, key, value) {
      if (typeof value !== 'string' || value.length === 0) return;
      const seen = emitted.get(key) ?? '';
      if (value === seen) return;
      let delta;
      let total;
      if (seen.length === 0 || value.startsWith(seen)) {
        delta = value.slice(seen.length);
        total = value;
      } else if (value.length < seen.length) {
        delta = value;
        total = seen + value;
      } else {
        let shared = 0;
        const limit = seen.length;
        while (shared < limit && seen[shared] === value[shared]) shared += 1;
        delta = value.slice(shared);
        total = `${seen.slice(0, shared)}${value.slice(shared)}`;
      }
      emitted.set(key, total);
      this[channel](delta);
    },
    callId(value) {
      const id = text(value).trim();
      if (id.length > 0) return id;
      anonymous += 1;
      return `external-tool-${anonymous}`;
    },
    started(callId) {
      return started.has(callId);
    },
    start(callId, name, input) {
      if (started.has(callId)) return false;
      started.set(callId, name);
      state.toolCalls += 1;
      emit({ type: 'tool-start', callId, name, input });
      return true;
    },
    end(callId, output, { isError = false, error = '' } = {}) {
      const name = started.get(callId);
      if (name === undefined) return false;
      started.delete(callId);
      emit({ type: 'tool-end', callId, name, output, isError, error });
      return true;
    },
    /** Add one message's usage to the running total (a provider that reports per message). */
    addUsage(usage) {
      const total = state.usage;
      const next = total
        ? {
          inputTokens: total.inputTokens + usage.inputTokens,
          outputTokens: total.outputTokens + usage.outputTokens,
          cacheReadTokens: (total.cacheReadTokens ?? 0) + usage.cacheReadTokens,
          cacheWriteTokens: (total.cacheWriteTokens ?? 0) + usage.cacheWriteTokens,
        }
        : usage;
      const sum = next.inputTokens + next.outputTokens + next.cacheReadTokens + next.cacheWriteTokens;
      if (sum === 0) return;
      this.usage(next);
    },
    /** Replace the running total with a cumulative figure the CLI reported. */
    usage(usage) {
      if (!usage || usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens === 0) return;
      state.usage = usage;
      emit({ type: 'usage', usage });
    },
    session(value) {
      const id = text(value).trim();
      if (id.length === 0 || state.sessionId !== null) return;
      state.sessionId = id;
      emit({ type: 'session', id });
    },
    error(message) {
      const detail = text(message).trim();
      if (detail.length === 0) return;
      state.error = detail;
      emit({ type: 'error', message: detail });
    },
  };

  const read = create ? create(api) : null;
  let pending = '';

  const decode = (line, out) => {
    if (!read) return;
    const value = parseLine(line);
    if (value) {
      try {
        read(value);
      } catch {
        state.readerErrors += 1;
      }
    }
    out.push(...events.splice(0));
  };

  return {
    state,
    push(chunk) {
      const out = [];
      pending += typeof chunk === 'string' ? chunk : String(chunk ?? '');
      let end = pending.indexOf('\n');
      while (end !== -1) {
        decode(pending.slice(0, end), out);
        pending = pending.slice(end + 1);
        end = pending.indexOf('\n');
      }
      // A line that never ends would grow without bound; keep a bounded tail.
      if (pending.length > MAX_PENDING_CHARS) pending = pending.slice(-MAX_PENDING_CHARS);
      return out;
    },
    flush() {
      const out = [];
      decode(pending, out);
      pending = '';
      return out;
    },
  };
}

/** A single output line is cut to this size before it is decoded. */
const MAX_PENDING_CHARS = 4 * 1024 * 1024;

export default createEngineEventParser;
