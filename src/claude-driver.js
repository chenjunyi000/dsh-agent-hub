/**
 * Claude Code through stream input: one run of `claude -p --input-format
 * stream-json --replay-user-messages …`, ported from the reference's Claude
 * run (`providers.rs` `Protocol::claude` and its run loop) and its steering
 * half (`providers/steering.rs`).
 *
 * Claude keeps its input open for a whole run, so a message can reach it
 * while its turn runs (mid-turn at the next tool boundary) or as a following
 * turn of the same process; `--replay-user-messages` echoes each message it
 * takes. A run is then more than the one turn of the one-shot form
 * `engine-driver.js` runs:
 *
 *  - the handshake: an `initialize` control request, then the opening prompt
 *    as a user message (with the stored images ahead of its text), then any
 *    steer that arrived before it;
 *  - a turn ends at its `result`, and the run ends with it unless something is
 *    still owed: a live steer Claude has not echoed, a background agent that
 *    settled (Claude starts another turn for its hand-back report) or is still
 *    running, or a subagent's background command within its hold. Each wait is
 *    bounded (`CLAUDE_TURN_GRACE_MS`, `CLAUDE_INPUT_GRACE_MS`,
 *    `CHILD_SHELL_HOLD_MS`, `SHELL_NOTICE_GRACE_MS`);
 *  - child transcripts (`parent_tool_use_id`) share stdout but are not the
 *    parent's response;
 *  - a process that leaves while idle ends the run cleanly and says whose
 *    reports were lost; one that leaves mid-turn fails it.
 *
 * `createClaudeProtocol(config)` is that state on its own, in the step shape
 * of the other protocol drivers (`{ events, write, done, failure }`), for the
 * frames the stdout reader of `engine-events.js` does not read: the handshake,
 * the echoes and the task bookkeeping that decides when the run is over.
 *
 * startClaudeTurn(options) -> { state, events, stdout, cancel, steer }
 *
 * `stdout()` is the transcript the engine's plain-text and usage fallbacks
 * read: reply-bearing lines only, and a line of a turn that named no token
 * bucket (`/context` and other local commands, which make no model call)
 * keeps its reply text without the fields that read as a zero account
 * (`fallbackLine`). `state.usage` is the stdout reader's own account, and the
 * settled result is `usage: null` with a `usageNote` when there was none.
 *
 * The options are `startStdoutTurn`'s (the runner runs the program) and
 * `images` (`images.js`: the Claude blocks) and `hookEvents` (whether the CLI
 * takes `--include-hook-events`: what the detector found, `detect.js`
 * `claudeListsHookEvents`). `steer({ id, text })`
 * is a message for the running agent (the module comment of `acp-driver.js`
 * has the events); it answers `{ ok: true, mode }`, or `{ ok: false, error }`
 * and takes nothing when the run is over, the text is empty or oversized, or
 * too many steers are waiting.
 *
 * Permissions: the run names `--permission-prompt-tool stdio`, so Claude asks
 * on its stream whether a tool may run (`can_use_tool`, `providers.rs`
 * 2788-2818). A question (`AskUserQuestion`) is declined with a word of
 * advice; in Plan mode (`approval: 'plan'`) a read-only tool whose path is
 * safe runs without asking (`plan-reads.js`); anything else goes to the host's
 * approval (`options.approve`, DSH's approval card; declined without one), and
 * the answer is written back as a control response.
 */
import { claudePromptCommands, claudeRecipeCommandNames, claudeTerminalSlashNames, isClaudeLocalSlash } from './slash-catalog.js';
import { createEngineEventParser } from './engine-events.js';
import { createEventStream } from './engine-driver.js';
import { planReadOnly } from './plan-reads.js';
import { mergeChildEnv, removeChildEnv } from './child-env.js';

/** The raw output kept for the fallbacks; the reply text is far smaller than this. */
const STDOUT_KEEP_BYTES = 2 * 1024 * 1024;
/** `finish_child`: once its input is closed, the agent has this long to exit on EOF before its tree is stopped. */
const FINISH_GRACE_MS = 1000;
/** `steering.rs` `MAX_STEERS`: the steers one run may have waiting. */
const MAX_STEERS = 16;
/** How long an idle Claude process may take to start a settled agent's hand-back (recorded: 0.1 s). */
export const CLAUDE_TURN_GRACE_MS = 10_000;
/** The same over the cloud bridge, whose polling backs off up to 30 s in a network blip. */
const CLOUD_TURN_GRACE_MS = 120_000;
/** How long Claude may take to start a turn for input it was given (the prompt or a steer). */
export const CLAUDE_INPUT_GRACE_MS = 15 * 60_000;
/** How long background commands subagents started may hold a run nothing else keeps open. */
export const CHILD_SHELL_HOLD_MS = 5 * 60_000;
/** How long Claude may take to start the one turn that says the hold ran out. */
const SHELL_NOTICE_GRACE_MS = 120_000;
/** `crate::MESSAGE_LIMIT`: the bytes one steering message may take. */
const STEER_LIMIT = 16 * 1024 * 1024;
/** The request id of the handshake (`pandacode-init` in the reference). */
const INIT_REQUEST = 'agent-hub-init';

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function text(value) {
  return typeof value === 'string' ? value : '';
}

/** `string(&value, key)`: a text field, '' when it is not one. */
function field(value, key) {
  return isRecord(value) && typeof value[key] === 'string' ? value[key] : '';
}

/** `field(&value[a][b], key)`. */
function at(value, ...keys) {
  let current = value;
  for (const key of keys) current = isRecord(current) ? current[key] : undefined;
  return current;
}

/** `steering.rs` `texts`: the text blocks of a user message given as a string or a content array. */
function texts(content) {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.filter((block) => isRecord(block) && block.type === 'text').map((block) => text(block.text));
}

/**
 * A prompt Claude itself reads as a native slash command: `/name` (letters,
 * digits and the command-name punctuation), then end of text or arguments.
 * A path or other prose that merely starts with `/` is not one.
 */
function isSlashCommand(body) {
  return /^\/[\p{L}\p{N}_.:?-]+(?:\s|$)/u.test(body);
}

/** `steering.rs` `holds_run`: background task types that report back to the parent and finish on their own. */
function holdsRun(taskType) {
  return taskType === 'local_agent' || taskType === 'remote_agent' || taskType === 'local_workflow';
}

/** A background task its subagent owns, not an agent itself: a list row or a `task_started`. */
function childShell(task) {
  return !holdsRun(field(task, 'task_type')) && field(task, 'parent_task_id') !== '';
}

/** `steering.rs` `BackgroundAgent`. */
class BackgroundAgent {
  static of(task) {
    return { task: field(task, 'task_id'), run: field(task, 'run_id'), name: field(task, 'description').slice(0, 120), parent: field(task, 'parent_task_id') };
  }
}

/** The commands' descriptions for a sentence, if the CLI gave any. */
function shellNames(shells) {
  const names = shells.filter((shell) => shell.name !== '').map((shell) => `"${shell.name}"`);
  return names.length > 0 ? names.join(', ') : null;
}

function lostReportNote(lost) {
  return `The report from ${lost.join(', ')} did not reach the agent: its process ended before handing it back.`;
}

/** `subagents.rs` `status`: a task status in the reference's own words. */
function statusOf(value) {
  switch (value) {
    case 'running': case 'pendingInit': case 'pending': case 'started': return 'running';
    case 'waiting': case 'paused': return 'waiting';
    case 'completed': case 'success': case 'done': return 'completed';
    case 'failed': case 'errored': case 'error': case 'notFound': case 'timeout': case 'timed_out': return 'failed';
    case 'stopped': case 'shutdown': case 'interrupted': case 'killed': case 'cancelled': case 'canceled': return 'stopped';
    default: return null;
  }
}

/** `subagents.rs` `active`. */
function active(status) {
  return status === 'running' || status === 'waiting';
}

/** Whether `frame` is a child transcript (`parent_tool_use_id` set): not the parent's response. */
export function childTranscript(frame) {
  return isRecord(frame) && field(frame, 'parent_tool_use_id') !== ''
    && ['stream_event', 'assistant', 'user', 'system'].includes(text(frame.type));
}

/**
 * Whether a line may carry the reply the final-text fallback reads: an
 * assistant message with a text block, a successful `result` that repeats its
 * text, or a plain line an older CLI printed. Control frames
 * (`control_response`, `control_request`, `control_cancel_request`), system
 * frames, replayed user messages, a tool-only assistant message and a
 * `result`'s metadata are protocol, not the assistant's words: they must never
 * become reply text when nothing was decoded.
 */
function replyLine(frame) {
  if (frame === null) return true;
  const type = text(frame.type);
  if (type === 'assistant') {
    // A tool-only message has no words to read: the parser's tool card covers
    // it, and its JSON must not stand in for a reply.
    const message = isRecord(frame.message) ? frame.message : frame;
    const content = message.content;
    if (typeof content === 'string') return content.trim() !== '';
    return Array.isArray(content) && content.some((block) => isRecord(block)
      && (block.type === undefined || block.type === 'text') && text(block.text).trim() !== '');
  }
  if (type !== 'result') return false;
  return frame.is_error !== true && !field(frame, 'subtype').startsWith('error') && text(frame.result).trim() !== '';
}

/** The tokens a Claude usage account names, all four buckets together; 0 when it names none. */
function usageTokens(usage) {
  if (!isRecord(usage)) return 0;
  const tokens = (value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0);
  return tokens(usage.input_tokens) + tokens(usage.output_tokens)
    + tokens(usage.cache_read_input_tokens) + tokens(usage.cache_creation_input_tokens);
}

/**
 * A reply line as the fallback transcript keeps it. A turn with no model call
 * (a local command such as `/context`) reports every token bucket as zero; on
 * a resumed session its `result` also repeats the session's cumulative cost.
 * `adapters.js` `parseUsage` reads that as a zero token account and would
 * charge the cumulative cost to this turn, so the kept copy loses the fields
 * it would misread. The line itself, and so its reply text, is unchanged.
 */
function fallbackLine(frame, line) {
  if (frame === null) return line;
  const message = isRecord(frame.message) ? frame.message : null;
  // A line that names tokens in either shape is a real account: it is kept as it is.
  if (usageTokens(frame.usage) > 0 || usageTokens(message?.usage) > 0) return line;
  const copy = { ...frame };
  delete copy.usage;
  delete copy.total_cost_usd;
  if (message !== null) {
    copy.message = { ...message };
    delete copy.message.usage;
  }
  return JSON.stringify(copy);
}

/**
 * createClaudeProtocol({ prompt, images, resumeSessionId, now, prompted, opened, cloud }) -> the protocol
 *
 * `config` is `{ prompt, images, resumeSessionId, now }`; `now` is the clock
 * the waits are measured on (milliseconds, monotonic; `performance.now()`).
 * `prompted` starts it with its opening prompt written, `opened` past its
 * echo, and `cloud` marks a run over the cloud bridge, as the reference's
 * tests set on its struct.
 * `receive(frame)` is `Protocol::claude` for the frames the run loop needs
 * beyond the stdout reader, and returns its `Step` `{ events, write, done,
 * failure }`. `steer(id, text)`, `claudeGrace()`, `claudeWaitOver()`,
 * `claudeEndIdle()` and `steersEnded(clean)` are the run loop's half.
 */
export function createClaudeProtocol(config = {}) {
  const clock = typeof config.now === 'function' ? config.now : () => performance.now();
  let remoteId = typeof config.resumeSessionId === 'string' ? config.resumeSessionId : '';
  let prompt = typeof config.prompt === 'string' ? config.prompt : '';
  // The stored images of the prompt, ahead of its text (`prompt_content`).
  const images = Array.isArray(config.images) ? config.images.filter(isRecord) : [];
  // 0 until the opening prompt is written (`Protocol::phase`).
  let phase = 0;
  let initialized = false;
  let mcpPromptReady = false;
  let promptReplayed = false;
  /** `steering.rs` `Steers`. */
  const steers = {
    /** Sent into a running turn, waiting for Claude to echo it: `{ id, text, mode }`. */
    live: [],
    /** Waiting for the next turn of this run: `{ id, text }`. */
    held: [],
    /** Background agents still running, per its `background_tasks_changed`. */
    agents: [],
    /** Background agents that ended and whose result Claude has not taken, oldest first. */
    settled: [],
    /** Foreground agents still open: `[task, tool use]`. */
    foreground: [],
    /** Every agent's description by task. */
    names: new Map(),
    /** Background commands a subagent owns. */
    childShells: [],
    /** The last child command ended. */
    childShellEnded: false,
    /** When child commands first held this run. */
    shellHoldSince: null,
    /** The hold ran out and the main agent was given this text, once. */
    shellNotice: null,
    /** UserPromptSubmit hooks running for a turn that has not started. */
    promptHooks: 0,
    /** A non-notification `result` already answered the opening prompt. */
    promptAnswered: false,
    /** Claude's last turn ended with `result` and no later turn has started. */
    idle: false,
    /** The running turn followed `result` with no steer waiting, so it should be a hand-back. */
    handBackTurn: false,
    /** The last `result` was a leftover notification's, before Claude took this run's prompt. */
    promptOwed: false,
    /** The last `result` was an empty notification's: Claude merged it with another notification. */
    batchOwed: false,
    /** Idle and owed a turn that may never come: the wait began at this time. */
    waitingSince: null,
    cloud: config.cloud === true,
  };
  // The reference's tests set these on its struct: `prompted` is a run whose
  // opening prompt is written, `opened` one past its echo.
  if (config.prompted === true || config.opened === true) phase = 1;
  if (config.opened === true) promptReplayed = true;

  const step = () => ({ events: [], write: [], done: false, failure: null });
  const note = (kind, value) => ({ type: kind, text: value });
  const steerEvent = (id, body, status, mode) => ({ type: 'steer', id, text: body, status, mode });

  /** `Protocol::initial` for the Claude family: the handshake. */
  const initial = () => ({ type: 'control_request', request_id: INIT_REQUEST, request: { subtype: 'initialize', hooks: null } });

  /** `steering.rs` `claude_input`: a message for Claude on its stream input. */
  const claudeInput = (body) => ({
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text: body }] },
    parent_tool_use_id: null,
    ...(remoteId !== '' ? { session_id: remoteId } : {}),
  });

  /** `steering.rs` `accept`: the steer is reported and kept until Claude takes it. */
  const accept = (id, body, mode, into) => {
    into.events.push(steerEvent(id, body, 'pending', mode));
    (mode === 'live' ? steers.live : steers.held).push(mode === 'live' ? { id, text: body, mode } : { id, text: body });
  };

  /** Writes steers that arrived before Claude's opening prompt right after it. */
  const claudeSendHeld = (into) => {
    for (const entry of steers.held.splice(0)) {
      into.write.push(claudeInput(entry.text));
      steers.live.push({ id: entry.id, text: entry.text, mode: 'next-turn' });
    }
  };

  /**
   * A frame of the parent's own turn. Claude runs one turn per hand-back, so a
   * new turn does not settle what is owed; its `result` says which one it took.
   */
  const claudeTurnActivity = (value) => {
    const type = text(value.type);
    const turn = type === 'assistant' || type === 'stream_event' || type === 'user' || (type === 'system' && field(value, 'subtype') === 'init');
    if (turn && steers.idle) {
      steers.idle = false;
      steers.waitingSince = null;
      steers.childShellEnded = false;
      steers.promptHooks = 0;
      steers.handBackTurn = steers.live.length === 0 && !steers.promptOwed && steers.shellNotice === null;
    }
  };

  /**
   * Hooks run before a turn's first frame, so a UserPromptSubmit hook means the
   * owed turn has begun, however long the hook takes. If the hooks end and no
   * turn follows (one blocked it), the ordinary wait applies again from there.
   */
  const claudeHook = (value) => {
    if (field(value, 'hook_event') !== 'UserPromptSubmit' || !steers.idle) return;
    if (field(value, 'subtype') === 'hook_started') steers.promptHooks += 1;
    else steers.promptHooks = Math.max(0, steers.promptHooks - 1);
    if (steers.waitingSince !== null) steers.waitingSince = clock();
  };

  /** An inner agent reports to its parent subagent while that is open; only one that outlives its parent owes the main agent a turn. */
  const reportsToParent = (agent) => agent.parent !== ''
    && (steers.agents.some((openAgent) => openAgent.task === agent.parent) || steers.foreground.some(([openTask]) => openTask === agent.parent));

  const rememberName = (agent) => {
    if (agent.name !== '') steers.names.set(agent.task, agent.name);
  };

  /** `background_tasks_changed` lists every background task; only agents hand back, and a dev server or monitor of the parent's must never hold the run. */
  const claudeBackgroundTasks = (value) => {
    const list = Array.isArray(value.tasks) ? value.tasks : [];
    const running = list.filter((task) => holdsRun(field(task, 'task_type'))).map(BackgroundAgent.of);
    const shells = list.filter((task) => childShell(task)).map(BackgroundAgent.of);
    const shellEnded = steers.childShells.length > 0 && shells.length === 0;
    steers.childShells = shells;
    if (shellEnded) claudeChildShellEnded();
    for (const agent of running) rememberName(agent);
    const previous = steers.agents;
    steers.agents = running;
    // The list is the authority: a task it lists again has not settled after all.
    steers.settled = steers.settled.filter((agent) => !steers.agents.some((still) => still.task === agent.task));
    for (const agent of previous) {
      const gone = !steers.agents.some((still) => still.task === agent.task) && !steers.settled.some((done) => done.task === agent.task);
      if (gone && !reportsToParent(agent)) steers.settled.push(agent);
    }
    claudeRecheckIdle();
  };

  /** A CLI that never sends `background_tasks_changed` still announces each agent here, and this is the only sign of a foreground agent, which may be a parent. */
  const claudeTaskStarted = (value) => {
    const task = field(value, 'task_id');
    if (task === '') return;
    const holds = holdsRun(field(value, 'task_type'));
    if (holds) rememberName(BackgroundAgent.of(value));
    if (value.is_backgrounded !== true) {
      if (holds && steers.foreground.every(([openTask]) => openTask !== task)) steers.foreground.push([task, field(value, 'tool_use_id')]);
      return;
    }
    if (childShell(value)) {
      if (steers.childShells.every((shell) => shell.task !== task)) steers.childShells.push(BackgroundAgent.of(value));
      return;
    }
    if (holds && !steers.agents.concat(steers.settled).some((agent) => agent.task === task)) {
      steers.agents.push(BackgroundAgent.of(value));
      if (steers.idle) claudeOwed();
    }
  };

  /** The woken child may be relisted a moment later, so the short wait starts over from here. */
  const claudeChildShellEnded = () => {
    steers.childShellEnded = steers.idle;
    steers.shellHoldSince = null;
    steers.shellNotice = null;
    if (steers.waitingSince !== null) steers.waitingSince = clock();
    if (steers.idle) claudeOwed();
  };

  /** A task's end is enough on its own: the list may never follow, and the run would stay open until Stop. */
  const claudeTaskEnded = (value) => {
    const ended = field(value, 'subtype') === 'task_notification'
      ? !(statusOf(field(value, 'status')) !== null && active(statusOf(field(value, 'status'))))
      : (() => {
        const status = statusOf(field(at(value, 'patch'), 'status'));
        return status !== null && !active(status);
      })();
    const task = field(value, 'task_id');
    if (ended) steers.foreground = steers.foreground.filter(([openTask]) => openTask !== task);
    const shellIndex = steers.childShells.findIndex((shell) => shell.task === task);
    if (shellIndex !== -1 && ended) {
      steers.childShells.splice(shellIndex, 1);
      if (steers.childShells.length === 0) claudeChildShellEnded();
      return;
    }
    const agentIndex = steers.agents.findIndex((agent) => agent.task === task);
    if (agentIndex !== -1 && ended) {
      const [agent] = steers.agents.splice(agentIndex, 1);
      if (!reportsToParent(agent)) steers.settled.push(agent);
      claudeRecheckIdle();
    }
  };

  /** The last agent left while idle. Owing nothing (it reported to a parent that never closed) still ends the run through the wait: no other frame may ever come. */
  const claudeRecheckIdle = () => {
    if (steers.idle && !claudeOwed() && steers.waitingSince === null) steers.waitingSince = clock();
  };

  /**
   * Recorded in two shapes: an agent that settles before a tool boundary is
   * handed over inside the turn as this replayed user message; otherwise
   * Claude starts another turn.
   */
  const claudeNotificationTaken = (value) => {
    const content = at(value, 'message', 'content');
    // Some CLIs end a foreground agent with only its tool result (fg.log).
    for (const block of Array.isArray(content) ? content : []) {
      if (isRecord(block) && block.type === 'tool_result') steers.foreground = steers.foreground.filter(([, tool]) => tool !== field(block, 'tool_use_id'));
    }
    let taken = false;
    for (const body of texts(content)) {
      if (!body.trimStart().startsWith('<task-notification>')) continue;
      taken = true;
      let rest = body;
      for (;;) {
        const open = rest.indexOf('<task-id>');
        if (open === -1) break;
        const afterTag = rest.slice(open + '<task-id>'.length);
        const close = afterTag.indexOf('</task-id>');
        if (close === -1) break;
        const id = afterTag.slice(0, close);
        steers.settled = steers.settled.filter((agent) => agent.task !== id);
        rest = afterTag.slice(close + '</task-id>'.length);
      }
    }
    return taken;
  };

  /** The thread's status line while only child commands keep the run open, or null if the hold is over and the run is about to end. */
  const claudeShellHoldStatus = () => {
    if (steers.childShells.length === 0 || steers.shellNotice !== null || steers.agents.length > 0 || steers.settled.length > 0 || steers.promptOwed || steers.batchOwed || steers.live.length > 0) return null;
    if (steers.shellHoldSince === null) return null;
    const left = steers.shellHoldSince + CHILD_SHELL_HOLD_MS - clock();
    if (left < 0) return null;
    const minutes = Math.max(1, Math.ceil(left / 60_000));
    const names = shellNames(steers.childShells);
    return `Waiting on a subagent's background command${names === null ? '' : ` (${names})`} for up to ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}. Stop ends it now.`;
  };

  /**
   * True while Claude may still start a turn: agents running keep the run open
   * for as long as they run; a settled agent or input Claude has not taken only
   * until `claudeGrace`.
   */
  const claudeOwed = () => {
    const shellsHold = steers.childShells.length > 0 && steers.shellNotice === null;
    if (shellsHold && steers.agents.length === 0 && steers.shellHoldSince === null) steers.shellHoldSince = clock();
    if (steers.agents.length > 0) {
      steers.childShellEnded = false;
      steers.waitingSince = null;
      return true;
    }
    if (steers.settled.length === 0 && steers.live.length === 0 && !steers.promptOwed && !steers.batchOwed && !shellsHold && !steers.childShellEnded) return false;
    if (steers.waitingSince === null) steers.waitingSince = clock();
    return true;
  };

  /**
   * A Claude turn ended cleanly: true when the run is finished. A hand-back
   * turn's `result` names its task's run (a background command wakes a turn
   * too, and takes nothing owed). A resumed process first drains what its last
   * process left queued: an empty `result` with `origin.kind`
   * task-notification, no turns, before the prompt's echo. Only that shape
   * waits for the prompt.
   */
  const claudeTurnEnded = (value, into) => {
    const origin = isRecord(value.origin) ? value.origin : {};
    const notification = field(origin, 'kind') === 'task-notification';
    if (!notification) {
      // Until the prompt is answered, an unechoed `result` is its own slash command's.
      const promptPending = !promptReplayed && !steers.promptAnswered;
      steers.promptAnswered = true;
      if (!promptPending && value.num_turns === 0) {
        // Sent as a steer, a local slash command answers with no turns and no echo: that `result` delivers it.
        // Only a command-shaped steer may take it; ordinary text that merely starts with `/` stays owed.
        const index = steers.live.findIndex((entry) => isSlashCommand(entry.text));
        if (index !== -1) {
          const [taken] = steers.live.splice(index, 1);
          into.events.push(steerEvent(taken.id, taken.text, 'delivered', taken.mode));
        }
      }
    }
    steers.promptOwed = notification && !promptReplayed && !steers.promptAnswered;
    steers.batchOwed = notification && value.num_turns === 0 && text(value.result).trim() === '';
    const run = field(origin, 'runId');
    if (notification && run !== '') {
      steers.settled = steers.settled.filter((agent) => agent.run !== run);
    } else if (steers.handBackTurn && steers.settled.length > 0) {
      steers.settled.shift();
    }
    steers.handBackTurn = false;
    steers.idle = true;
    const finished = !claudeOwed();
    if (finished) claudeShellNote(into);
    const status = claudeShellHoldStatus();
    if (status !== null) into.events.push(note('status', status));
    return finished;
  };

  /** Ending now stops the commands subagents still have running: the transcript says so. */
  const claudeShellNote = (into) => {
    const shells = steers.childShells.splice(0);
    if (shells.length === 0) return;
    const names = shellNames(shells);
    into.events.push(note('note', `A background command a subagent started${names === null ? '' : ` (${names})`} was still running when this run ended, so it was stopped and any report after it is lost.`));
  };

  /** The harness echoed a user message: the live steers it carries are delivered. */
  const steersConsumed = (content, into) => {
    let found = false;
    for (const body of texts(content)) {
      const index = steers.live.findIndex((entry) => entry.text === body.trim());
      if (index === -1) continue;
      const [taken] = steers.live.splice(index, 1);
      into.events.push({ ...steerEvent(taken.id, taken.text, 'delivered', taken.mode), boundary: true });
      found = true;
    }
    return found;
  };

  /** Claude echoes the opening prompt first; each later echo is a consumed steer. */
  const claudeReplay = (content, into) => {
    if (steersConsumed(content, into)) return;
    if (texts(content).some((body) => steers.shellNotice !== null && steers.shellNotice === body.trim())) return;
    // A `result` before any echo means the prompt never echoes (a local slash command), so this echo is a steer's even if its text differs.
    const promptsEcho = !promptReplayed && !steers.promptAnswered;
    promptReplayed = true;
    if (!promptsEcho && steers.live.length > 0) {
      // Claude merged or reworded it; the oldest steer is the one it took.
      const [taken] = steers.live.splice(0, 1);
      into.events.push({ ...steerEvent(taken.id, taken.text, 'delivered', taken.mode), boundary: true });
    }
  };

  /** When the wait for an owed turn ends. Derived, so what is owed can change during the wait. */
  const claudeGrace = () => {
    const since = steers.waitingSince;
    if (since === null) return null;
    const turn = since + (steers.cloud ? CLOUD_TURN_GRACE_MS : CLAUDE_TURN_GRACE_MS);
    if (steers.promptOwed || steers.live.length > 0 || steers.promptHooks > 0) return since + CLAUDE_INPUT_GRACE_MS;
    if (steers.childShells.length === 0) return turn;
    const hold = steers.shellNotice !== null ? since + SHELL_NOTICE_GRACE_MS : (steers.shellHoldSince ?? since) + CHILD_SHELL_HOLD_MS;
    // An agent that just settled still gets its hand-back, however long the commands have held.
    return steers.settled.length === 0 && !steers.batchOwed ? hold : Math.max(hold, turn);
  };

  /**
   * The owed turn never came, or the process closed: the run ends, a steer
   * Claude never echoed is reported failed so the composer queues it again, and
   * the transcript says whose report was lost. An `error` event would mark the
   * turn failed and hold the queue.
   */
  const claudeEndIdle = () => {
    const into = { ...step(), done: true };
    steers.waitingSince = null;
    // Ending clean here would report an unanswered message as a finished turn.
    if (steers.promptOwed) into.failure = 'Claude Code finished a leftover background notification but never took this message. Send it again.';
    const lost = [...steers.settled.splice(0), ...steers.agents.splice(0)]
      .map((agent) => (agent.name === '' ? 'Subagent' : `"${agent.name}"`));
    if (lost.length > 0) into.events.push(note('note', lostReportNote(lost)));
    claudeShellNote(into);
    for (const taken of steers.live.splice(0)) into.events.push(steerEvent(taken.id, taken.text, 'failed', taken.mode));
    return into;
  };

  /**
   * The wait ran out. A subagent's command that outlasted its hold costs that
   * subagent's report, and only Claude's own session can act on that, so the
   * main agent gets one plain turn saying so; its `result` ends the run.
   * Anything else ends the run now.
   */
  const claudeWaitOver = () => {
    if (steers.childShells.length === 0 || steers.shellNotice !== null || steers.settled.length > 0 || steers.live.length > 0 || steers.promptOwed || steers.promptHooks > 0) {
      return claudeEndIdle();
    }
    const commands = steers.childShells.map((shell) => {
      const subagent = steers.names.has(shell.parent) ? `subagent "${steers.names.get(shell.parent)}"` : 'a subagent';
      return shell.name === '' ? `${subagent}'s background command` : `${subagent}'s command "${shell.name}"`;
    });
    const body = `Still running: ${commands.join(', ')}. The report that would follow it will not arrive, because this run is ending. Rerun the command in the foreground if you need its result, or say so in your report.`;
    const into = step();
    into.write.push(claudeInput(body));
    steers.shellNotice = body;
    steers.waitingSince = clock();
    return into;
  };

  /** `steering.rs` `steer` for the Claude family: on stream input while the turn runs; before the opening prompt it follows the prompt instead. */
  const steer = (id, body) => {
    const into = step();
    if (phase === 0) {
      accept(id, body, 'next-turn', into);
      return into;
    }
    into.write.push(claudeInput(body));
    accept(id, body, 'live', into);
    if (steers.waitingSince !== null) steers.waitingSince = clock();
    return into;
  };

  /** `steering.rs::steers_ended`: the run ended. */
  const steersEnded = (clean) => {
    const into = step();
    // After a clean finish, an accepted live steer was taken.
    for (const taken of steers.live.splice(0)) into.events.push(steerEvent(taken.id, taken.text, clean ? 'delivered' : 'failed', taken.mode));
    for (const entry of steers.held.splice(0)) into.events.push(steerEvent(entry.id, entry.text, 'failed', 'next-turn'));
    return into;
  };

  const sendOpeningPrompt = into => {
    const content = images.length === 0 ? prompt : [...images, { type: 'text', text: prompt }];
    into.write.push({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: remoteId });
    prompt = '';
    phase = 1;
    claudeSendHeld(into);
  };

  const mcpPromptOffered = data => claudePromptCommands(data, { includeMcp: true })
    ?.some(row => row.mcpPrompt && row.name === config.slashName);

  /** `Protocol::claude`'s handshake: the initialize answer, then the prompt goes out. */
  const controlResponse = (value, into) => {
    const response = at(value, 'response');
    if (phase !== 0 || initialized || field(response, 'request_id') !== INIT_REQUEST) return;
    if (field(response, 'subtype') === 'error') {
      into.failure = field(response, 'error') || 'Claude Code could not start';
      return;
    }
    initialized = true;
    if (config.mcpPrompt) {
      if (mcpPromptReady || mcpPromptOffered(response.response)) sendOpeningPrompt(into);
      return;
    }
    const commands = config.slashName ? claudePromptCommands(response?.response) : null;
    if (commands && !commands.some(row => row.name === config.slashName)) {
      into.failure = `Claude Code 当前会话不再提供 /${config.slashName}，请重新选择命令。`;
      return;
    }
    sendOpeningPrompt(into);
  };

  const systemFrame = (value) => {
    const subtype = field(value, 'subtype');
    if (subtype === 'init') remoteId = field(value, 'session_id');
    else if (subtype === 'background_tasks_changed') claudeBackgroundTasks(value);
    else if (subtype === 'task_started') claudeTaskStarted(value);
    else if (subtype === 'hook_started' || subtype === 'hook_response') claudeHook(value);
    else if (subtype === 'task_notification' || subtype === 'task_updated') claudeTaskEnded(value);
  };

  /** A turn's `result`: an error fails the run; a clean one may end it, or leave what is owed to a later turn. */
  const resultFrame = (value, into) => {
    if (value.is_error === true || field(value, 'subtype').startsWith('error')) {
      const message = text(value.result);
      into.failure = message !== '' ? message : JSON.stringify(value.errors ?? null);
      return;
    }
    into.done = claudeTurnEnded(value, into);
  };

  /** One frame of the parent's own stream (`Protocol::claude`, the parts the stdout reader does not read). */
  const receive = (frame) => {
    const into = step();
    if (!isRecord(frame)) return into;
    // Child transcripts share stdout but are not the parent's response.
    if (childTranscript(frame)) return into;
    claudeTurnActivity(frame);
    switch (text(frame.type)) {
      case 'control_response':
        controlResponse(frame, into);
        break;
      case 'control_request':
        // A permission question is the host's to answer (the turn starter asks it, which can wait);
        // any other control request is not supported, and is said so rather than left waiting.
        if (field(frame.request, 'subtype') !== 'can_use_tool') {
          into.write.push({
            type: 'control_response',
            response: { subtype: 'error', request_id: frame.request_id, error: 'Control request unsupported' },
          });
        }
        break;
      case 'system':
        systemFrame(frame);
        if (config.mcpPrompt && phase === 0 && ['init', 'commands_changed'].includes(frame.subtype)) {
          mcpPromptReady = mcpPromptOffered(frame) ?? mcpPromptReady;
          if (initialized && mcpPromptReady) sendOpeningPrompt(into);
        }
        break;
      case 'user':
        // A hand-back inside the turn, and the echo of a steer.
        if (!claudeNotificationTaken(frame) && frame.isReplay === true) claudeReplay(at(frame, 'message', 'content'), into);
        break;
      case 'rate_limit_event': {
        const event = claudeAccountEvent(frame);
        if (event) into.events.push(event);
        break;
      }
      case 'result':
        resultFrame(frame, into);
        break;
      default:
        // Text, tools and usage are the stdout reader's.
    }
    return into;
  };

  return {
    initial,
    receive,
    steer,
    claudeGrace,
    claudeWaitOver,
    claudeEndIdle,
    steersEnded,
    get waitingForMcpPrompt() { return config.mcpPrompt === true && initialized && phase === 0; },
    get claudeIdle() { return steers.idle; },
    get phase() { return phase; },
    /** The session's own id (`Protocol::remote_id`): the resume id until Claude reports one. */
    get remoteId() { return remoteId; },
    /** The steers of this run still waiting (`steering.rs` `waiting`). */
    steerCount: () => steers.live.length + steers.held.length,
    /** The background agents still running, and the ones whose report Claude has not taken. */
    get agentsCount() { return steers.agents.length; },
    get settledCount() { return steers.settled.length; },
  };
}

/** The arguments of the stream input form (`providers.rs` `configure_command` for the Claude family). */
export const STREAM_INPUT_ARGS = Object.freeze(['--input-format', 'stream-json', '--replay-user-messages']);
/** Claude asks whether a tool may run on its stream (`can_use_tool`) only when the prompt tool is named. */
export const PERMISSION_PROMPT_ARGS = Object.freeze(['--permission-prompt-tool', 'stdio']);

/** Claude reports the subscription window on both of its JSONL invocations. */
export function claudeAccountEvent(frame) {
  if (frame?.type !== 'rate_limit_event') return null;
  const info = frame.rate_limit_info;
  const window = field(info, 'rateLimitType') || 'unknown';
  const resetsAt = Number.isSafeInteger(info?.resetsAt) && info.resetsAt > 0 ? info.resetsAt * 1000 : null;
  const status = field(info, 'status');
  if (status === 'rejected') return { type: 'account-limit', window, resetsAt };
  if (status === 'allowed_warning' || status === 'allowed') {
    return { type: 'account-usage', window, resetsAt, percent: status === 'allowed_warning' ? 90 : 0 };
  }
  return null;
}

/**
 * startClaudeTurn(options) -> { state, events, stdout, cancel, steer }
 *
 * Nothing here throws: a run that fails ends `events` with a failed `result`.
 */
export function startClaudeTurn(options = {}) {
  const { runner } = options;
  const parser = createEngineEventParser('claude');
  const stream = createEventStream();
  const id = typeof options.id === 'string' && options.id.length > 0 ? options.id : `claude-turn-${Date.now().toString(36)}`;
  const protocol = createClaudeProtocol({ prompt: options.prompt ?? '', images: options.images ?? [],
    resumeSessionId: options.resumeSessionId ?? '', slashName: options.slashName, mcpPrompt: options.mcpPrompt });
  /** The reply-bearing lines (assistant text, a successful result), for the engine's fallbacks. */
  let stdout = '';
  /** The program's input, once the runner handed it over. */
  let input = null;
  let closed = false;
  /** The protocol ended the run: its input is closed, and the program exits on EOF. */
  let ended = false;
  let graceTimer = null;
  let exitTimer = null;
  let mcpPromptTimer = null;
  let terminalSlashNames;
  /** The last `result` was a local command's (`local_command` names it): no model call, so no token account. */
  let localCommandTurn = false;
  // A stdout line that is not complete yet.
  let pending = '';
  const finishGraceMs = Number.isFinite(options.finishGraceMs) && options.finishGraceMs > 0 ? options.finishGraceMs : FINISH_GRACE_MS;
  /** The permission questions Claude is waiting for an answer to. */
  const approvals = new Set();
  const approve = typeof options.approve === 'function' ? options.approve : null;
  /** Plan mode (a read-only session): its safe reads run without asking. */
  const plan = options.approval === 'plan';
  const cwd = typeof options.cwd === 'string' && options.cwd.length > 0 ? options.cwd : process.cwd();
  /** Where the home folder is read for those reads: the environment the run has. */
  const env = mergeChildEnv(process.platform, process.env, options.env);
  for (const name of Array.isArray(options.envRemove) ? options.envRemove : []) {
    removeChildEnv(env, name, process.platform);
  }

  /** Why a clean turn has no token account: a local command made no model call, and anything else is the CLI's silence. */
  const noUsageNote = () => (localCommandTurn
    ? 'This turn ran a local command without a model call, so Claude reported no token usage; the reply carries the command\'s own account.'
    : 'Claude reported no token usage for this turn.');

  /**
   * A settled result with the turn's own account. The stdout reader's
   * `state.usage` is the account; when it saw none, the zero-filled object the
   * runner's raw-stdout fallback may have parsed (a local command's `result`
   * always names `total_cost_usd`, even when it names no token) is replaced
   * with `usage: null` and a readable note, never reported as zeros.
   */
  const withUsage = (value) => {
    if (!isRecord(value) || parser.state.usage !== null) return value;
    const settled = { ...value, usage: null };
    if (value.ok === true) settled.usageNote = noUsageNote();
    return settled;
  };

  const result = (extra) => ({ id, ok: false, error: null, cancelled: false, timedOut: false, ...(parser.state.sessionId ? { sessionId: parser.state.sessionId } : {}), ...extra });

  /**
   * End the turn once: what the run did not deliver is reported, then the stream
   * closes with its result, or with the error of a run that could not start
   * (said as `startStdoutTurn` says it).
   */
  const settle = (value, error = null) => {
    if (closed) return;
    closed = true;
    clearTimeout(graceTimer);
    clearTimeout(exitTimer);
    clearTimeout(mcpPromptTimer);
    for (const event of protocol.steersEnded(value?.ok === true).events) stream.push(event);
    stream.close(error === null ? { result: withUsage(value) } : { error });
  };

  /** The run's own answer to a frame: its events go out, its writes go to Claude, and its end ends the run. */
  const apply = (into) => {
    if (closed) return;
    for (const event of into.events) stream.push(event);
    for (const frame of into.write) input?.write(`${JSON.stringify(frame)}\n`);
    if (into.failure !== null) {
      fail(into.failure);
      return;
    }
    if (into.done) {
      endInput();
      return;
    }
    armGrace();
  };

  /** A failure of the run: the process is stopped, and the stream says why. */
  const fail = (message) => {
    if (closed) return;
    ended = true;
    try { runner.cancel(id); } catch { /* the runner may already be gone */ }
    settle(result({ error: text(message) || 'Claude Code could not finish the turn' }));
  };

  /** `finish_child`: Claude's input is closed, and it has a moment to exit on EOF before its tree is stopped. */
  const endInput = () => {
    ended = true;
    clearTimeout(graceTimer);
    input?.end();
    exitTimer = setTimeout(() => {
      // Still there after its grace: the turn is over all the same, and the program is stopped.
      try { runner.cancel(id); } catch { /* the runner may already be gone */ }
      settle(result({ ok: true }));
    }, finishGraceMs);
    exitTimer.unref?.();
  };

  /** The wait for an owed turn, as the run loop keeps it. */
  const armGrace = () => {
    clearTimeout(graceTimer);
    graceTimer = null;
    const at = protocol.claudeGrace();
    if (at === null) return;
    graceTimer = setTimeout(() => {
      graceTimer = null;
      if (closed) return;
      apply(protocol.claudeWaitOver());
    }, Math.max(0, at - performance.now()));
    graceTimer.unref?.();
  };

  /** Keep one line for the final-text fallback; control and system frames never enter it. */
  const keepReplyLine = (frame, line) => {
    stdout += `${fallbackLine(frame, line)}\n`;
    if (stdout.length > STDOUT_KEEP_BYTES) stdout = stdout.slice(-STDOUT_KEEP_BYTES);
  };

  /** One stdout chunk: complete lines go to the reader and to the protocol, in order. */
  const onStdout = (chunk) => {
    pending += chunk;
    let end = pending.indexOf('\n');
    while (end !== -1) {
      const line = pending.slice(0, end);
      pending = pending.slice(end + 1);
      feed(line);
      end = pending.indexOf('\n');
    }
  };

  const feed = (line) => {
    if (closed) return;
    let frame = null;
    try {
      const parsed = JSON.parse(line);
      if (isRecord(parsed)) frame = parsed;
    } catch {
      // Not a frame (a banner, a warning): the reader skips it too.
    }
    // Child transcripts share stdout but are not the parent's response.
    if (frame !== null && childTranscript(frame)) return;
    // Only a line that may carry the reply is kept for the engine's fallback.
    if (line.trim().length > 0 && replyLine(frame)) keepReplyLine(frame, line);
    for (const event of parser.push(`${line}\n`)) stream.push(event);
    if (frame === null || line.trim().length === 0) return;
    // A local command's `result` names it and reports no model call: the turn has no token account.
    if (frame.type === 'result') localCommandTurn = field(frame, 'local_command') !== '';
    // PandaCode slash_commands/claude.rs accepts full replacements, including an empty list.
    const catalog = frame.type === 'system' && ['init', 'commands_changed'].includes(frame.subtype) ? frame
      : frame.type === 'control_response' && frame.response?.subtype === 'success' ? frame.response.response : null;
    const entries = catalog?.commands ?? catalog?.slash_commands;
    if (Array.isArray(entries)) {
      terminalSlashNames = claudeTerminalSlashNames(catalog) ?? terminalSlashNames;
      // The CLI's own catalog keeps terminal/desktop commands out already. The
      // conversation cannot dispatch the local ones either (the engine sends them
      // to their desktop/terminal entry points), so a recipe must not list them.
      const recipes = claudeRecipeCommandNames({ ...catalog, terminal_slash_commands: terminalSlashNames },
        { harness: options.harness });
      parser.state.slashCommands = recipes === null ? null
        : recipes.filter((name) => !isClaudeLocalSlash(name.replace(/^\//, '')));
    }
    // A permission question taken back is no longer waited for.
    if (frame.type === 'control_cancel_request') approvals.delete(frame.request_id);
    if (frame.type === 'control_request' && field(frame.request, 'subtype') === 'can_use_tool') {
      void askPermission(frame);
      return;
    }
    apply(protocol.receive(frame));
    if (closed || !protocol.waitingForMcpPrompt) {
      clearTimeout(mcpPromptTimer);
      mcpPromptTimer = null;
    } else if (mcpPromptTimer === null) {
      mcpPromptTimer = setTimeout(() => fail(`Claude Code 当前会话未公布 /${options.slashName}，请检查命名连接的 MCP 配置。`), 12_000);
      mcpPromptTimer.unref?.();
    }
  };

  /**
   * `can_use_tool` (`providers.rs` 2788-2818): a question is declined with a
   * word of advice (a boolean must not submit structured answers); a read-only
   * tool in Plan mode runs when its path is safe (`plan-reads.js`); anything
   * else is the host's to allow (DSH's approval card through `options.approve`;
   * declined without one). The answer is a control response, with the tool's
   * own input when it is allowed.
   */
  const askPermission = async (frame) => {
    const requestId = frame.request_id;
    const request = isRecord(frame.request) ? frame.request : {};
    const name = text(request.tool_name);
    const toolInput = isRecord(request.input) ? request.input : {};
    const respond = (response) => {
      input?.write(`${JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } })}\n`);
    };
    if (name === 'AskUserQuestion') {
      respond({ behavior: 'deny', message: 'Ask the user in your response; this UI supports free-text replies.' });
      return;
    }
    if (plan && planReadOnly(name, toolInput, cwd, { env })) {
      respond({ behavior: 'allow', updatedInput: toolInput });
      return;
    }
    // The command when there is one, else the tool's name: what the card shows.
    const label = text(toolInput.command) || name;
    approvals.add(requestId);
    let allowed = false;
    if (approve !== null) {
      try {
        allowed = (await approve({ toolName: label, title: label, reason: label })) === true;
      } catch {
        // A card that failed to show or answer declined.
      }
    }
    // The turn ended, or Claude took the question back while it was open.
    if (closed || !approvals.delete(requestId)) return;
    respond(allowed
      ? { behavior: 'allow', updatedInput: toolInput }
      : { behavior: 'deny', message: 'Declined by the user' });
  };

  function steerInput(inputValue = {}) {
    const steerId = typeof inputValue?.id === 'string' ? inputValue.id : '';
    const body = typeof inputValue?.text === 'string' ? inputValue.text.trim() : '';
    if (closed || ended || input === null) return { ok: false, error: 'The turn is over; the message stays queued.' };
    if (body === '' || Buffer.byteLength(body, 'utf8') > STEER_LIMIT) return { ok: false, error: 'Write a steering message under 16 MiB.' };
    if (protocol.steerCount() >= MAX_STEERS) return { ok: false, error: 'Too many steering messages are waiting; the message stays queued.' };
    const into = protocol.steer(steerId, body);
    apply(into);
    return { ok: true, mode: into.events[0]?.mode ?? 'live' };
  }

  // `--include-hook-events` only for a CLI that lists it (`providers.rs` `claude_lists_hook_events`): an
  // unknown flag ends the CLI at launch. The detector read the CLI's `--help`.
  const hookEvents = options.hookEvents === true;
  const permissionArgs = options.permissionPrompt === false ? [] : PERMISSION_PROMPT_ARGS;
  const run = runner.run({
    id,
    // On the driver-wrapped runner (`runner-drivers.js`) this run goes to the CLI, not back to a driver.
    fromDriver: true,
    entry: options.entry,
    // The prompt travels as the first user message, not as the one-shot stdin text.
    prompt: options.prompt ?? '',
    model: options.model ?? null,
    effort: options.effort ?? null,
    cwd: options.cwd ?? null,
    resumeSessionId: options.resumeSessionId ?? null,
    approval: options.approval ?? null,
    // The stream input's flags lead, as in the reference's argv; what the turn adds follows,
    // the hub's tools last (`--allowedTools` takes every word up to the next flag). Claude asks
    // its permission questions on the stream (`can_use_tool`) only with the prompt tool named.
    extraArgs: [...STREAM_INPUT_ARGS, ...permissionArgs, ...(hookEvents ? ['--include-hook-events'] : []), ...(options.extraArgs ?? [])],
    env: options.env ?? null,
    envRemove: options.envRemove ?? null,
    signal: options.signal ?? null,
    timeoutMs: options.timeoutMs,
    input: {
      onOpen: (stdin) => {
        input = stdin;
        stdin.write(`${JSON.stringify(protocol.initial())}\n`);
      },
    },
    onEvent: (event) => {
      if (event?.type === 'stdout' && typeof event.text === 'string') onStdout(event.text);
    },
  });
  Promise.resolve(run).then(
    (runResult) => {
      if (closed) return;
      // The last line may arrive without its newline; it is decoded before the stream ends.
      if (pending.trim().length > 0) feed(pending);
      if (closed) return;
      for (const event of parser.flush()) stream.push(event);
      if (ended || closed) {
        settle(runResult);
        return;
      }
      if (runResult.cancelled || runResult.timedOut) {
        settle(runResult);
        return;
      }
      // The process left before the run was over. Exited after a finished turn, while the run was
      // only waiting for another, the run ends cleanly (and says whose reports were lost).
      if (protocol.claudeIdle) {
        apply(protocol.claudeEndIdle());
        if (!closed) settle(runResult);
        return;
      }
      // The runner's own words when it has them (an exit code with what the program
      // printed last): a limit reached is read from them. Else the reference's.
      fail(text(runResult?.error) || 'Agent exited before completing its response');
    },
    (error) => {
      if (closed) return;
      for (const event of parser.flush()) stream.push(event);
      settle(null, error);
    },
  );

  return {
    state: parser.state,
    events: stream.events,
    stdout: () => stdout,
    cancel() {
      try {
        return runner.cancel(id) !== false;
      } catch {
        return false;
      }
    },
    steer: steerInput,
  };
}

export default startClaudeTurn;
