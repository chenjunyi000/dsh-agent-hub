/**
 * The client side of ACP (Agent Client Protocol), ported from PandaCode's
 * `providers/acp.rs` (`Protocol::acp`, the `session/request_permission` arm,
 * lines 406-583) and the shared arm it falls through to (`Protocol::kimi` in
 * `providers.rs`, lines 2490-2503).
 *
 * What the reference does, read from its source:
 *
 *  1. It declares no client capability at all: every `initialize` it sends
 *     carries `clientCapabilities: {}` (`providers.rs` `Protocol::initial`,
 *     line 1980; `acp.rs` `handshake`, 973, and `inspect_state`, 1111). So it
 *     never reads or writes a file for the agent, and never runs a command
 *     for it.
 *  2. The only request from the agent it answers with a result is
 *     `session/request_permission`. Which option it picks follows the harness
 *     and the approval mode (the rules below, in the reference's order).
 *  3. Every other request (`fs/read_text_file`, `fs/write_text_file`,
 *     `terminal/*`, `session/request_input`, anything a newer agent sends) is
 *     declined with -32601 "Client capability not supported", so the agent is
 *     never left waiting (`Protocol::kimi`, `providers.rs:2503`; test
 *     `unsupported_reverse_rpc_gets_error_instead_of_hanging`).
 *
 * A permission request the reference routes to the user is emitted as an
 * `approval` event and answered later by `Protocol::approve(id, approved)`
 * (`providers.rs:1987-2030`). Here the host's `approve(request)` answers it.
 * With no `approve` nobody can, and the request gets the reference's declined
 * answer (`approve(_, false)`).
 *
 * The DSH sandbox decides the mode, the way `src/engine.js`'s
 * `turnPermissions` maps it (`acpMode` in `acp-harnesses.js`): `read-only`,
 * and an unknown or unreadable sandbox, run as plan; `workspace-write` as auto
 * (accept edits); `danger-full-access` as full. An explicit `mode` wins.
 *
 * Nothing here touches the disk or starts a process: the reference has no
 * file-system or terminal capability to port. `cwd`, `fsImpl` and
 * `terminalImpl` are accepted for the documented signature and never used.
 *
 * createAcpClient(options) -> client
 *
 *   options.harness        the harness id (`opencode`, `grok`, ...): the
 *                          permission rules are per harness
 *   options.sandbox        the DSH session's sandbox, or
 *   options.mode           a PandaCode approval mode (`ask`, `auto`, `plan`,
 *                          `full`)
 *   options.approve        `approve(request) -> 'once' | 'always' | 'reject'`
 *                          (a Promise is fine): decides the requests the
 *                          reference leaves to the user. `request` is
 *                          `{ harness, sessionId, mode, title, toolCall,
 *                          options }`. Anything but the three answers declines.
 *   options.ask            `ask(questions) -> answers`: see `pickAnswer`.
 *   options.onStatus       `onStatus(text)`: the notes the reference emits as
 *                          `status` events
 *   options.sessionId      the ACP session id, if already known
 *   options.planFallback   true once the driver finds the harness has no mode
 *                          for the task (`acp.rs` `mode_fallback`)
 *   options.toolName       `toolName(toolCallId) -> name`: the names of the
 *                          tool calls the driver has seen (`Protocol::tools`)
 *   options.hostTools      the host tools registered for this run that cannot
 *                          touch the checkout (`providers.rs`
 *                          `self_scoped_host_tool` and `Protocol::mcp_tool_names`):
 *                          only Cline's prompt for one of these is skipped
 *   options.hostToolPrefix  how a Cline permission title names the host's
 *                          server and tool (`<prefix><tool>: <input>`); the
 *                          reference's server is `pandacode_architect__`
 *
 *   client.capabilities    the `clientCapabilities` to send in `initialize`
 *   client.handle(method, params) -> Promise<result>
 *                          what `openJsonRpcProcess(...).onRequest` wants
 *   client.sessionId       set it once `session/new`, `session/load` or
 *                          `session/resume` answered
 *   client.mode, client.planFallback
 *                          writable, for a later turn
 */
import { RpcError } from './jsonrpc-stdio.js';
import { acpMode } from './acp-harnesses.js';

/** The `clientCapabilities` of every `initialize` the reference sends: none. */
export const ACP_CLIENT_CAPABILITIES = Object.freeze({});

/** `acp.rs` `DEEPSEEK_EDIT_TOOLS`: dsh reports every tool as kind "other"; these are its file-editing tools. */
const DEEPSEEK_EDIT_TOOLS = Object.freeze(['edit', 'write', 'str_replace_editor']);

/** `devin.rs` `IMPLEMENT_PLAN`: Plan mode's exit request offers to implement with edits accepted or with approvals bypassed; only the first is ever chosen. */
const DEVIN_IMPLEMENT_PLAN = 'plan_accept_edits';

const READ_KINDS = Object.freeze(['read', 'search', 'fetch', 'think']);
const COPILOT_READ_KINDS = Object.freeze(['read', 'search', 'fetch']);

const PLAN_DECLINED = 'Plan mode declined: ';
const STRUCTURED_INPUT = 'The agent requested structured input. Answer in chat when the turn finishes.';
const NO_PROMPT = 'Declined without asking: ';
const UNSUPPORTED = 'Client capability not supported';

const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** `providers.rs` `field`: the string at a key, or an empty one. */
const field = (value, key) => (isRecord(value) && typeof value[key] === 'string' ? value[key] : '');

function isControl(char) {
  const point = char.codePointAt(0);
  return point <= 0x1f || (point >= 0x7f && point <= 0x9f);
}

/**
 * `providers.rs` `model_text`: the text without control characters, cut to
 * `limit` characters and trimmed; the fallback when nothing is left.
 */
function modelText(value, fallback, limit) {
  const text = [...(typeof value === 'string' ? value : '')]
    .filter((char) => !isControl(char))
    .slice(0, limit)
    .join('')
    .trim();
  return text === '' ? fallback : text;
}

/**
 * `Protocol::kimi`'s test for a question's choice: an option id shaped
 * `q<question>_opt_<choice>` (`q0_opt_0`). The reference parses the number as
 * a `usize`, so a 64-bit integer at most.
 */
function isQuestionId(optionId) {
  const match = /^q([0-9]+)_opt_/.exec(optionId);
  return match !== null && BigInt(match[1]) <= BigInt('18446744073709551615');
}

/** `cline.rs` `permission`: reads and searches are answered as Standard mode would; Plan also allows fetches and declines changes to files. */
function clinePermission(mode, kind) {
  if (kind === 'read' || kind === 'search') return 'allow_once';
  if (kind === 'fetch' && mode === 'plan') return 'allow_once';
  if ((kind === 'edit' || kind === 'delete' || kind === 'move') && mode === 'plan') return 'reject_once';
  return undefined;
}

/** `kilo.rs` `permission`. */
function kiloPermission(mode, kind) {
  if (READ_KINDS.includes(kind)) return 'allow_once';
  return mode === 'plan' ? 'reject_once' : undefined;
}

/** `acp.rs` `grok_read_only`: read-only tools stay automatic in plan mode; anything that changes state is declined. */
function grokReadOnly(tool) {
  return tool?._meta?.['x.ai/tool']?.read_only === true || READ_KINDS.includes(field(tool, 'kind'));
}

/** `cline.rs` `host_tool`: the host tool a Cline permission title names, from its `<server>__<tool>: input` shape. */
function hostTool(title, prefix) {
  return title.startsWith(prefix) ? title.slice(prefix.length).split(':')[0] : null;
}

function cancelled() {
  return { outcome: { outcome: 'cancelled' } };
}

function selected(option) {
  return { outcome: { outcome: 'selected', optionId: option.optionId ?? null } };
}

function unsupported() {
  return new RpcError(-32601, UNSUPPORTED);
}

/** `Protocol::approve` for the ACP harnesses (`providers.rs:2016-2030`), for the host's three answers. */
function decided(options, answer) {
  // Approving picks the allow the harness offers, the chosen scope first; the
  // reference only knows "approved", which is the `once` order.
  const kinds = answer === 'always'
    ? ['allow_always', 'allow_once']
    : answer === 'once'
      ? ['allow_once', 'allow_always']
      : ['reject_once', 'reject_always'];
  const list = Array.isArray(options) ? options : [];
  for (const kind of kinds) {
    const pick = list.find((entry) => isRecord(entry) && entry.kind === kind);
    if (pick !== undefined) return selected(pick);
  }
  return cancelled();
}

/** `devin.rs` `decision`: the option PandaCode answers with. Approving never chooses a standing grant or a switch to bypass mode; the user approves this one action. */
function devinDecision(options, approved) {
  const list = Array.isArray(options) ? options : [];
  const pick = approved
    ? list.find((entry) => isRecord(entry) && (entry.optionId === DEVIN_IMPLEMENT_PLAN || entry.optionId === 'allow_once'))
    : list.find((entry) => isRecord(entry) && entry.kind === 'reject_once');
  return pick === undefined ? cancelled() : selected(pick);
}

/** `devin.rs` `approval_label`: Devin sends only the tool call ID and, for shell commands, the command itself. */
function devinApprovalLabel(request, tool) {
  const call = isRecord(request.toolCall) ? request.toolCall : {};
  const options = Array.isArray(request.options) ? request.options : [];
  // `devin.rs` `is_plan_exit`.
  if (options.some((entry) => isRecord(entry) && entry.optionId === DEVIN_IMPLEMENT_PLAN)) {
    return 'Implement this plan? Devin switches to Code mode and applies edits.';
  }
  const command = call?._meta?.['cognition.ai/editableCommand'];
  if (typeof command === 'string' && command.trim() !== '') return `Run \`${modelText(command, 'a command', 300)}\`?`;
  const title = field(call, 'title') !== '' ? call.title : (tool ?? undefined);
  return modelText(title, 'Allow this Devin action?', 300);
}

export function createAcpClient(options = {}) {
  const approve = typeof options.approve === 'function' ? options.approve : undefined;
  const ask = typeof options.ask === 'function' ? options.ask : undefined;
  const toolName = typeof options.toolName === 'function' ? options.toolName : () => undefined;
  const hostTools = new Set(options.hostTools ?? []);
  const hostPrefix = typeof options.hostToolPrefix === 'string' ? options.hostToolPrefix : 'pandacode_architect__';
  /** The reference pushes these as `status` events; a note must not break the answer. */
  const note = (text) => {
    try {
      options.onStatus?.(text);
    } catch {
      // Ignored.
    }
  };

  const client = {
    harness: typeof options.harness === 'string' ? options.harness.trim().toLowerCase() : '',
    /** The `clientCapabilities` to send in `initialize`. */
    capabilities: ACP_CLIENT_CAPABILITIES,
    /** The ACP session id, once `session/new`, `session/load` or `session/resume` answered. */
    sessionId: typeof options.sessionId === 'string' ? options.sessionId : '',
    /** The approval mode: the explicit `mode`, else the one for the DSH sandbox. */
    mode: acpMode(options.sandbox, options.mode),
    /** Set by the turn driver when the harness has no mode for the task (`acp.rs` `mode_fallback`): the plan rules are enforced here instead. */
    planFallback: options.planFallback === true,
    handle,
  };
  return client;

  /** `Protocol::acp` (`acp.rs:406-583`): the per-harness rules. `undefined` means the request goes on to the shared arm. */
  async function acp(request, toolCall, list) {
    const { harness } = client;
    const mode = client.mode;
    const kind = field(toolCall, 'kind');
    const callId = field(toolCall, 'toolCallId');
    const option = (wanted) => list?.find((entry) => isRecord(entry) && entry.kind === wanted);
    const declined = (fallback) => note(`${PLAN_DECLINED}${modelText(toolCall.title, fallback, 200)}`);
    // A title that is missing falls back to the tool's name; a blank one is the fallback text.
    const titleOrName = () => modelText(
      typeof toolCall.title === 'string' ? toolCall.title : toolName(callId),
      'a state-changing action',
      200,
    );

    // As for Claude: a registered self-scoped tool cannot touch the checkout.
    if (harness === 'cline') {
      const tool = hostTool(field(toolCall, 'title'), hostPrefix);
      if (tool !== null && hostTools.has(tool)) {
        const allow = option('allow_once');
        if (allow !== undefined) return selected(allow);
      }
    }
    if (harness === 'kilo') {
      const wanted = kiloPermission(mode, kind);
      if (wanted !== undefined) {
        const pick = option(wanted);
        if (wanted === 'reject_once') declined('a state-changing action');
        return pick === undefined ? cancelled() : selected(pick);
      }
    }
    if (harness === 'deepseek' && mode === 'plan') {
      // dsh runs read-only here and asks only to escalate past it.
      const pick = option('reject_once');
      if (pick !== undefined) {
        // The note names the tool (by its name as the driver saw it), not the title.
        note(`${PLAN_DECLINED}${modelText(toolName(callId) ?? 'a state-changing action', 'a state-changing action', 200)}`);
        return selected(pick);
      }
    }
    if (harness === 'grok' && mode === 'plan') {
      const wanted = grokReadOnly(toolCall) ? 'allow_once' : 'reject_once';
      const pick = option(wanted);
      if (pick !== undefined) {
        if (wanted === 'reject_once') declined('a state-changing action');
        return selected(pick);
      }
    }
    // Read, search and fetch requests keep the ordinary approval path, as in Standard mode.
    if (harness === 'github-copilot' && mode === 'plan' && !COPILOT_READ_KINDS.includes(kind)) {
      const readOnly = kind === 'think';
      const pick = option(readOnly ? 'allow_once' : 'reject_once');
      if (pick === undefined) {
        // A Plan task must not turn an unrecognized ACP permission request
        // into a user-overridable write approval.
        return cancelled();
      }
      if (!readOnly) declined('a state-changing action');
      return selected(pick);
    }
    if (harness === 'hermes' && mode === 'plan') {
      const wanted = READ_KINDS.includes(kind) ? 'allow_once' : 'reject_once';
      const pick = option(wanted);
      if (pick !== undefined) {
        if (wanted === 'reject_once') note(`${PLAN_DECLINED}${titleOrName()}`);
        return selected(pick);
      }
    }
    // Devin's permission requests carry only the tool call ID and options, and
    // several allow options grant standing access, so the generic path (which
    // treats more than one allow as a question) does not apply.
    if (harness === 'devin') return devin(request);
    if (harness === 'cline') {
      const wanted = clinePermission(mode, kind);
      const pick = wanted === undefined ? undefined : option(wanted);
      if (pick !== undefined) {
        if (pick.kind === 'reject_once') declined('a file change');
        return selected(pick);
      }
    }
    if (client.planFallback) {
      // The harness runs in its own mode, so the plan rules are enforced here:
      // reads pass, anything else is declined.
      const readOnly = READ_KINDS.includes(kind);
      const pick = option(readOnly ? 'allow_once' : 'reject_once');
      if (pick !== undefined) {
        if (!readOnly) note(`${PLAN_DECLINED}${titleOrName()}`);
        return selected(pick);
      }
      if (!readOnly) {
        // A plan task must not turn an unrecognized ACP permission request
        // into a user-overridable write approval.
        return cancelled();
      }
      // Read, search and fetch requests keep the ordinary approval path, as in
      // Standard mode.
    }
    const allows = list === null ? [] : list.filter((entry) => isRecord(entry) && entry.kind === 'allow_once');
    const name = toolName(callId);
    const edit = toolCall.kind === 'edit'
      || (harness === 'deepseek' && DEEPSEEK_EDIT_TOOLS.includes(name ?? ''));
    // Keep user prompts intact unless Full access, or Auto edits for an explicit edit call.
    const auto = mode === 'full' || (mode === 'auto' && edit);
    const question = list !== null && list.some((entry) => isQuestionId(field(entry, 'optionId')));
    if (auto && allows.length === 1 && !question) return selected(allows[0]);
    return undefined;
  }

  /** `Protocol::kimi`'s `session/request_permission` arm (`providers.rs:2490-2502`), shared by every ACP harness and Kimi. */
  async function shared(request, toolCall, list) {
    const allows = list === null ? [] : list.filter((entry) => isRecord(entry) && entry.kind === 'allow_once');
    // More than one allow, or an id shaped like a question's choice: the agent
    // asks the user to pick, not for permission.
    const question = allows.length > 1
      || (list !== null && list.some((entry) => isQuestionId(field(entry, 'optionId'))));
    if (question) {
      const picked = ask === undefined ? undefined : await pickAnswer(toolCall, allows);
      if (picked !== undefined) return selected(picked);
      note(STRUCTURED_INPUT);
      return cancelled();
    }
    const title = field(toolCall, 'title');
    return askUser(request, title === '' ? 'Allow this agent action?' : title, false);
  }

  /**
   * Extension for the host's question UI. The reference never answers a
   * question: it cancels it, so the first choice is never selected silently
   * (`kimi_questions_never_silently_select_first_answer`). With an `ask`, the
   * question is `[{ title, options }]` (the request's `allow_once` options)
   * and an answer is the chosen option's index or its `optionId`; anything
   * else is no answer, and the request is cancelled as the reference does.
   */
  async function pickAnswer(toolCall, allows) {
    const answers = await ask([{ title: field(toolCall, 'title'), options: allows }]);
    const answer = Array.isArray(answers) ? answers[0] : answers;
    const picked = typeof answer === 'number'
      ? allows[answer]
      : typeof answer === 'string' ? allows.find((entry) => entry.optionId === answer) : undefined;
    return isRecord(picked) ? picked : undefined;
  }

  /** The reference's `approval`: the request waits for the user. */
  async function askUser(request, label, isDevin) {
    let answer = 'reject';
    if (approve === undefined) {
      // Nobody can answer: declined, and said so, since no prompt will show it.
      note(`${NO_PROMPT}${label}`);
    } else {
      answer = await approve({
        harness: client.harness,
        sessionId: client.sessionId,
        mode: client.mode,
        title: label,
        toolCall: request.toolCall,
        options: request.options,
      });
    }
    return isDevin ? devinDecision(request.options, answer === 'once' || answer === 'always') : decided(request.options, answer);
  }

  /** `acp.rs` `devin_permission` (821-832). */
  async function devin(request) {
    const list = Array.isArray(request.options) ? request.options : [];
    const planExit = list.some((entry) => isRecord(entry) && entry.optionId === DEVIN_IMPLEMENT_PLAN);
    const oneAllow = list.some((entry) => isRecord(entry) && entry.optionId === 'allow_once');
    if (client.mode === 'full' && oneAllow && !planExit) return devinDecision(list, true);
    return askUser(request, devinApprovalLabel(request, toolName(field(request.toolCall, 'toolCallId'))), true);
  }

  async function handle(method, params) {
    if (method !== 'session/request_permission') throw unsupported();
    const request = isRecord(params) ? params : {};
    const toolCall = isRecord(request.toolCall) ? request.toolCall : {};
    const list = Array.isArray(request.options) ? request.options : null;
    // Kimi shares the streaming and approval schema only; none of the
    // per-harness rules of `Protocol::acp` apply to it (`receive_inner`).
    if (client.harness === 'kimi') return shared(request, toolCall, list);
    // A request for another session is not this run's to answer.
    if (typeof request.sessionId === 'string' && request.sessionId !== client.sessionId) return cancelled();
    const outcome = await acp(request, toolCall, list);
    return outcome === undefined ? shared(request, toolCall, list) : outcome;
  }
}

export default createAcpClient;
