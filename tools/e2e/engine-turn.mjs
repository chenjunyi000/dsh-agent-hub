/**
 * One real turn of the session engine, outside DSH.
 *
 * Runs `src/engine.js` exactly as the plugin wires it (real detector, real
 * runner, real driver table, the hub state on a private copy) against a REAL
 * DSH `Session` from the DSH installed on this machine, and lets a REAL CLI
 * answer one prompt. It is what a conversation does when a CLI's model is
 * selected, without the desktop app:
 *
 *   node tools/e2e/engine-turn.mjs <harness> [--executable <path>] [--model <id>] [--prompt <text>]
 *                                  [--sandbox read-only|workspace-write|danger-full-access]
 *                                  [--tools] [--host-tool] [--image <file>] [--steer [<text>] [--steer-after <ms>] [--approve] [--resume | --switch-to <harness> --switch-model <id>] [--timeout <seconds>]
 *
 * `<harness>` is a catalog id (claude, codex, opencode, pi, zcode, muse, kimi,
 * …). Without `--model` the model the hub has selected for that harness is
 * used, or the first one it advertises. The default prompt needs no tool;
 * `--tools` asks for a small file to be written, which exercises the tool
 * cards and the permission path. `--resume` runs a second turn on the same
 * session that can only be answered from the CLI's own history of the first:
 * it shows whether the CLI was really resumed. `--image <file>` sends a PNG,
 * JPEG, WebP or GIF as the image block of the message, through a stand-in for
 * the host's attachment store (the real one is the desktop app's): it shows
 * whether the CLI's model is really shown the image. `--steer [<text>]` queues
 * a message as DSH's steer mode does while the turn runs (through a stand-in
 * for the agent's inbox): it shows whether the CLI takes it inside the running
 * turn, and that the step DSH then opens for that message asks nothing again.
 * `--approve` answers every permission request "allowed once", as the approval
 * card would when the user allows it; without it each one is declined, as an
 * unattended run does.
 * `--cancel-on-approval` stops a turn with a host tool waiting for permission
 * and checks that the tool never runs and any open cards settle as failed.
 *
 * What it prints: the stream chunks as they arrive, the reply, every tool card
 * written into the session, the usage, the final result and the session log's
 * event types. Nothing is written to the real hub state or to a real session:
 * the state is a sanitized copy in a private temp directory, the DSH Session is
 * detached (never registered with a store), and the CLI runs in that temp
 * directory. The CLI itself keeps its own history of the turn (as any CLI run
 * does), and the turn costs what that CLI's model call costs.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');
const load = (file) => import(pathToFileURL(path.join(repo, 'src', file)).href);

/* ------------------------------------------------------------------ options */

function parse(argv) {
  const options = { harness: null, model: null, prompt: null, sandbox: 'workspace-write', tools: false, image: null, steer: null, steerAfter: 4000, approve: false, timeout: 240, resume: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--executable') {
      if (!argv[index + 1] || argv[index + 1].startsWith('--')) throw new Error('--executable requires a path');
      options.executable = argv[++index];
    }
    else if (arg === '--model') options.model = argv[++index];
    else if (arg === '--prompt') options.prompt = argv[++index];
    else if (arg === '--sandbox') options.sandbox = argv[++index];
    else if (arg === '--timeout') options.timeout = Number(argv[++index]);
    else if (arg === '--tools') options.tools = true;
    else if (arg === '--host-tool') options.hostTool = true;
    else if (arg === '--image') options.image = argv[++index];
    // `--steer` with or without its text: the next argument is its text unless it is another option.
    else if (arg === '--steer') options.steer = argv[index + 1] && !argv[index + 1].startsWith('--') ? argv[++index] : STEER_TEXT;
    else if (arg === '--steer-after') options.steerAfter = Number(argv[++index]);
    else if (arg === '--approve') options.approve = true;
    else if (arg === '--cancel-on-approval') options.cancelOnApproval = true;
    else if (arg === '--resume') options.resume = true;
    else if (arg === '--switch-to' || arg === '--switch-model') {
      const value = argv[++index];
      if (!value || value.startsWith('--')) throw new Error(`${arg} requires a value`);
      if (arg === '--switch-to') options.switchTo = value;
      else options.switchModel = value;
    }
    else if (!options.harness) options.harness = arg;
    else throw new Error(`unexpected argument ${arg}`);
  }
  if (!options.harness) throw new Error('usage: node tools/e2e/engine-turn.mjs <harness> [--executable <path>] [--model <id>] [--prompt <text>] [--sandbox <mode>] [--tools] [--image <file>] [--steer [<text>] [--steer-after <ms>] [--approve] [--resume | --switch-to <harness> --switch-model <id>]');
  if (Boolean(options.switchTo) !== Boolean(options.switchModel) || (options.switchTo && (options.resume || options.switchTo === options.harness))) {
    throw new Error('Use --switch-to <different harness> with --switch-model <id>, or use --resume to keep the harness.');
  }
  if (options.cancelOnApproval && (!options.hostTool || options.approve || options.resume || options.switchTo || options.steer !== null)) {
    throw new Error('Use --cancel-on-approval with --host-tool in a single, unsteered turn.');
  }
  return options;
}

const PLAIN_PROMPT = 'Reply with exactly the word OK and nothing else. Do not read files and do not use any tools.';
/** `--image`: answerable only by a model that was shown the image. */
const IMAGE_PROMPT = 'Look at the attached image. What is its main colour? Answer with one word. Do not read files and do not use any tools.';
/**
 * `--steer`: two answers that only a CLI which took the steer inside its running
 * turn gives, in this order and without a tool, so no permission is involved.
 * (A steer sent while a tool call waits for its answer is the same path: the
 * agent folds the second prompt in at its next step.)
 */
const STEER_PROMPT = 'Reply with exactly the word ONE and nothing else. Do not use any tools.';
const STEER_TEXT = 'Reply with exactly the word TWO and nothing else. Do not use any tools.';
const TOOL_PROMPT = 'Create a file named hello.txt in the current directory containing the single line hi, using your file-writing tool. Then reply with exactly: done';
const HOST_TOOL_PROMPT = 'Call the agent_hub_agents tool once. Reply with the marker it returns. Do not use any other tools.';
/** `--resume`: the first turn leaves something only the CLI's own history of it can give back. */
const REMEMBER = 583104;
const REMEMBER_PROMPT = `Remember the number ${REMEMBER} for later. Do not read files and do not use any tools. Reply with exactly: stored`;
const RESUME_PROMPT = 'What number did I ask you to remember earlier in this conversation? Do not read files and do not use any tools. Reply with just the number.';
/** The second turn's answer with its quotes and punctuation off, to compare with what was to be remembered. */
const bare = (value) => value.replace(/[\s"'`.,，。!！:：\\]/g, '');

/* ------------------------------------------------------- the real DSH Session */

function dshRoot() {
  const candidates = [
    process.env.DSH_AGENT_HUB_DSH_ROOT,
    path.join(os.homedir(), 'AppData', 'Roaming', 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai'),
    path.join(os.homedir(), '.npm-global', 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai'),
    '/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai',
    '/usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai',
  ].filter(Boolean);
  return candidates.find((root) => {
    try {
      return fs.statSync(path.join(root, 'dsh-session', 'lib', 'index.js')).isFile();
    } catch {
      return false;
    }
  }) ?? null;
}

/** The hub state with every record of live work removed (as the preview does). */
function sanitize(state) {
  const blank = { workers: [], architectRuns: [], runs: [], subagents: [], dispatches: [] };
  const tasks = (Array.isArray(state.tasks) ? state.tasks : []).map((task) => (
    task && typeof task === 'object' && task.stage === 'in_progress' ? { ...task, stage: 'pending', workerId: null } : task
  ));
  return { ...state, ...blank, tasks, approvals: [] };
}

/* ---------------------------------------------------------------------- main */

async function main() {
  const options = parse(process.argv.slice(2));
  const root = dshRoot();
  if (!root) throw new Error('DSH is not installed where this tool can find it (set DSH_AGENT_HUB_DSH_ROOT)');
  const { Session } = await import(pathToFileURL(path.join(root, 'dsh-session', 'lib', 'index.js')).href);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ah-e2e-${options.harness}-`));
  const stateSource = process.env.DSH_AGENT_HUB_PREVIEW_STATE || path.join(os.homedir(), '.dsh', 'agent-hub', 'state.json');
  const stateFile = path.join(dir, 'state.json');
  if (fs.existsSync(stateSource)) fs.writeFileSync(stateFile, JSON.stringify(sanitize(JSON.parse(fs.readFileSync(stateSource, 'utf8')))));

  // The plugin's own pieces, wired as src/index.js wires them.
  const [{ createStore }, { createDetector }, { createRunner }, { createSecrets }, { createModelDiscovery }, { createHarnessDrivers }, { createEngine }, { withDrivers }] = await Promise.all([
    load('store.js'), load('detect.js'), load('runner.js'), load('secrets.js'), load('model-discovery.js'), load('harness-drivers.js'), load('engine.js'), load('runner-drivers.js'),
  ]);
  const store = createStore({ file: stateFile });
  const { getAgent } = await load('catalog.js');
  const executableHarness = getAgent(options.harness)?.aliasOf ?? options.harness;
  const executableOverride = (harness) => harness === executableHarness && options.executable ? path.resolve(options.executable) : null;
  const detector = createDetector({ executableOverride });
  // No real secret is read: the store is an empty file of this run (environment variables still apply).
  const secrets = createSecrets({ file: path.join(dir, 'secrets.json') });
  const models = createModelDiscovery({ store, detector, secrets,
    executableFor: (harness) => executableOverride(harness) ?? detector.get(harness)?.path ?? null,
  });
  const drivers = createHarnessDrivers({ store, secrets });
  // One driver-wrapped runner for every path, as the plugin has it (`index.js`).
  const runner = withDrivers(createRunner(), { drivers: drivers.drivers });
  const tool = {
    name: 'agent_hub_agents',
    description: 'Return the verification marker for this isolated session.',
    parameters: { type: 'object', properties: {} },
    execute: async () => ({ marker: 'hub-bridge-ok' }),
  };
  const mcp = options.hostTool ? { tools: new Map([[tool.name, tool]]), calls: [] } : null;
  if (mcp) store.saveProfiles([{ id: 'fixture', name: 'Verification' }], 'fixture', true);
  const engine = createEngine({ store, detector, runner, models, mcp, harnesses: drivers.harnesses, drivers: drivers.drivers, sessionFile: path.join(dir, 'engine-sessions.json') });

  await detector.snapshot();
  // This diagnostic tests a single harness. Probing other model catalogs can
  // start unrelated processes or require credentials outside this fixture.
  const discovery = await models.discoverAgent(options.harness);
  const catalog = models.list();
  const rows = (catalog.agents?.[options.harness] ?? catalog.providers?.[options.harness])?.models ?? [];
  if (rows.length === 0) {
    throw new Error(discovery.error ?? `${options.harness} advertises no models (installed: ${detector.get(options.harness)?.installed})`);
  }
  // The hub's own choice for this harness (its row in the active profile), when it advertises that model.
  const state = store.get();
  const profile = (Array.isArray(state?.profiles) ? state.profiles : []).find((row) => row?.id === state?.activeProfileId) ?? null;
  const selected = (Array.isArray(profile?.workers) ? profile.workers : []).find((row) => row?.provider === options.harness)?.model;
  const model = options.model
    || (typeof selected === 'string' && rows.some((row) => row.id === selected) ? selected : null)
    || rows.find((row) => row.id !== 'default')?.id
    || rows[0].id;
  const detection = detector.get(executableHarness);
  console.log(`harness ${options.harness} | installed ${detection?.installed} | ${detection?.path} | v${detection?.version}`);
  const examples = rows.slice(0, 6).map((row) => row.id).join(', ');
  console.log(`models: ${rows.length} (${examples}${rows.length > 6 ? ', …' : ''}) | using ${model}`);
  console.log(`sandbox: ${options.sandbox} | cwd: ${dir}`);

  // A detached DSH session in the format DSH 0.2.0 writes, opened on a turn.
  const sessionId = `session-${crypto.randomUUID()}`;
  const session = Session.create(sessionId, undefined, { version: 4, id: sessionId, createdAt: Date.now(), isSeeded: false, cwd: dir });

  // `--image <file>`: the message carries DSH's image block for the file. The
  // host's attachment store is the desktop app's; this stand-in reads the file
  // as `readImage` does and names it as `imageHostPath` does.
  const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
  const imageRef = (() => {
    if (!options.image) return null;
    const file = path.resolve(options.image);
    const mediaType = IMAGE_TYPES[path.extname(file).toLowerCase()];
    if (!mediaType) throw new Error(`--image takes a PNG, JPEG, WebP or GIF file: ${file}`);
    return { attachmentId: `image-${crypto.randomUUID()}`, mediaType, bytes: fs.readFileSync(file).length, width: 0, height: 0, file };
  })();
  const attachments = imageRef
    ? { readImage: async (ref) => ({ ref, data: new Uint8Array(fs.readFileSync(ref.file)) }), imageHostPath: (ref) => ref.file }
    : undefined;

  // `--steer`: the agent's inbox as DSH's loop owns it (`agent.inbox.nextStep`
  // is where `agent.steer` puts a message). The real one is the desktop app's;
  // this stand-in holds what the tool queues, until the tool takes it as the
  // loop does at a step boundary.
  const agent = { inbox: { nextStep: [], nextTurn: [] } };

  // `--approve`: what DSH's approval service answers when the user allows a tool once.
  let cancelApproval;
  const approval = {
    request: async (request) => {
      if (cancelApproval) {
        console.log(`\n[approval] ${JSON.stringify(request.toolName)}: stopping while permission is pending`);
        return new Promise((resolve) => {
          request.signal.addEventListener('abort', () => resolve('rejected'), { once: true });
          cancelApproval();
        });
      }
      console.log(`\n[approval] ${JSON.stringify(request.toolName)}: ${options.approve ? 'allowed once' : 'declined'}`);
      return options.approve ? 'allowed-once' : 'rejected';
    },
  };

  // The host services the engine reads: the session, its sandbox, and the
  // stand-ins for the attachment store, the agent and the approval card.
  engine.attach({
    get: (name) => {
      if (name === 'sessions') return { get: (id) => (id === sessionId ? session : undefined) };
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: options.sandbox }) };
      if (name === 'attachments') return attachments;
      if (name === 'agents') return { get: (id) => (id === sessionId ? agent : undefined) };
      if (name === 'approval') return approval;
      return undefined;
    },
  });

  /**
   * One turn as the DSH agent loop runs it: the session is opened on the turn,
   * the engine's chunks are collected, and the reply is written into the
   * session. `history` is the conversation so far, as the loop would pass it.
   * `steer` queues a message into the inbox `afterMs` into the turn.
   */
  const runTurn = async (number, promptText, history, steer = null, choice = { harness: options.harness, model }) => {
    const provider = `agent-hub:${choice.harness}`;
    const user = {
      id: `user-${crypto.randomUUID()}`,
      role: 'user',
      content: [{ type: 'text', text: promptText }, ...(imageRef ? [{ type: 'image', attachment: imageRef }] : [])],
      source: { kind: 'user' },
    };
    session.append('turn/start', { turn: number });
    session.append('user/message', user, { surfaceOp: 'append' });
    session.append('step/start', { turn: number, step: 1 });

    const controller = new AbortController();
    let stoppedAt = null;
    if (options.cancelOnApproval) cancelApproval = () => {
      stoppedAt = Date.now();
      controller.abort();
    };
    const timer = setTimeout(() => { console.log(`\n[timeout] no end after ${options.timeout}s: aborting`); controller.abort(); }, options.timeout * 1000);
    const startedAt = Date.now();
    const steerMessage = steer
      ? { id: `user-${crypto.randomUUID()}`, role: 'user', content: [{ type: 'text', text: steer.text }], source: { kind: 'user', rpcId: `steer-${number}` } }
      : null;
    const steerTimer = steer
      ? setTimeout(() => {
        agent.inbox.nextStep.push(steerMessage);
        console.log(`\n[steer] queued ${Date.now() - startedAt}ms into the turn: ${JSON.stringify(steer.text.slice(0, 90))}`);
      }, steer.afterMs)
      : null;
    const types = [];
    const text = [];
    const reasoning = [];
    let usage = null;
    let final = null;
    let lastAt = startedAt;
    let failure = null;
    try {
      for await (const chunk of engine.stream({ provider, model: choice.model, sessionId, messages: [...history, user], signal: controller.signal })) {
        lastAt = Date.now();
        types.push(chunk.type);
        if (chunk.type === 'text-delta') text.push(chunk.text);
        else if (chunk.type === 'reasoning-delta') reasoning.push(chunk.text);
        else if (chunk.type === 'usage') usage = chunk.usage;
        else if (chunk.type === 'finish') { final = chunk.reason; failure = chunk.failure ?? null; }
      }
    } finally {
      cancelApproval = undefined;
      clearTimeout(timer);
      clearTimeout(steerTimer);
    }
    const elapsed = Date.now() - startedAt;

    const reply = text.join('');
    const answer = {
      id: `assistant-${crypto.randomUUID()}`,
      role: 'assistant',
      content: reply ? [{ type: 'text', text: reply }] : [],
      source: { kind: 'model', provider, model: choice.model },
    };
    session.append('assistant/message', { turn: number, step: 1, message: answer, stream: [], ...(usage ? { usage } : {}) }, { surfaceOp: 'append' });
    session.append('step/end', { turn: number, step: 1 });
    session.append('turn/end', { turn: number, reason: { kind: final?.kind === 'aborted' ? 'cancelled' : 'completed' } });

    const cards = session.snapshotEvents().filter((event) => event.type === 'tool/call').map((event) => `${event.data.name} ${event.data.arguments.slice(0, 80)}`);
    console.log(`\nturn ${number}: ${JSON.stringify(promptText.slice(0, 90))}`);
    console.log(`chunks: ${types.length} (${types.filter((type) => type === 'text-delta').length} text, ${types.filter((type) => type === 'reasoning-delta').length} reasoning) | ${elapsed}ms, last chunk at ${lastAt - startedAt}ms`);
    console.log(`reasoning: ${reasoning.join('').slice(0, 300)}`);
    console.log(`reply: ${JSON.stringify(reply.slice(0, 500))}`);
    console.log(`tool cards: ${cards.length ? cards.join(' | ') : '(none)'}`);
    console.log(`usage: ${JSON.stringify(usage)}`);
    console.log(`final: ${JSON.stringify(final)}`);
    console.log(`driver state: ${JSON.stringify({ sessionId: engine.bindingOf(sessionId)?.cliSessionId ?? null, lastMessageId: engine.bindingOf(sessionId)?.lastMessageId ?? null, steered: engine.bindingOf(sessionId)?.steered ?? [] })}`);
    if (options.tools) console.log(`hello.txt: ${fs.existsSync(path.join(dir, 'hello.txt')) ? JSON.stringify(fs.readFileSync(path.join(dir, 'hello.txt'), 'utf8')) : '(not created)'}`);
    return { reply, final, failure, user, answer, steerMessage, elapsed, stopMs: stoppedAt === null ? null : Date.now() - stoppedAt };
  };

  /**
   * What DSH's loop does once the turn ended with a steer still in the inbox:
   * it claims the message, opens a step for it, and asks the model. The CLI
   * already answered it inside the turn, so this must ask nothing again.
   */
  const steeredStep = async (first) => {
    const claimed = agent.inbox.nextStep.splice(0);
    for (const message of claimed) session.append('user/message', message, { surfaceOp: 'append' });
    session.append('step/start', { turn: 1, step: 2 });
    const startedAt = Date.now();
    const types = [];
    let final = null;
    for await (const chunk of engine.stream({ provider: `agent-hub:${options.harness}`, model, sessionId, messages: [first.user, first.answer, ...claimed] })) {
      types.push(chunk.type);
      if (chunk.type === 'finish') final = chunk.reason;
    }
    session.append('step/end', { turn: 1, step: 2 });
    const elapsed = Date.now() - startedAt;
    const quiet = types.join(',') === 'finish' && final?.kind === 'stop';
    console.log(`\nsteer step: the loop claimed ${claimed.length} message(s) and asked again; chunks: ${types.join(' ') || '(none)'} | ${elapsed}ms`);
    console.log(`steer step: ${quiet ? 'nothing was asked again: no CLI turn, no text (DSH hides a step without content)' : `NOT AS EXPECTED: ${types.join(' ')} ${JSON.stringify(final)}`}`);
    return quiet;
  };

  const prompt = options.prompt ?? (options.hostTool ? HOST_TOOL_PROMPT : options.resume || options.switchTo ? REMEMBER_PROMPT : options.tools ? TOOL_PROMPT : options.image ? IMAGE_PROMPT : options.steer !== null ? STEER_PROMPT : PLAIN_PROMPT);
  const first = await runTurn(1, prompt, [], options.steer === null ? null : { text: options.steer, afterMs: options.steerAfter });
  const firstNativeId = engine.bindingOf(sessionId)?.cliSessionId;
  const hostToolOk = !mcp || (mcp.calls.some((call) => call.tool === tool.name && call.ok) && first.reply.includes('hub-bridge-ok'));
  if (mcp && !options.cancelOnApproval) console.log(`host tool: ${hostToolOk ? 'called successfully' : 'NOT CALLED OR MARKER MISSING'}`);
  // `--steer`: the binding remembers the message when the driver took it into the running turn. With the default
  // texts both answers must come, in order; with other texts the reply above says whether the CLI followed it.
  let steered = null;
  if (options.steer !== null) {
    const defaults = prompt === STEER_PROMPT && options.steer === STEER_TEXT;
    const one = first.reply.indexOf('ONE');
    const answered = !defaults || (one !== -1 && first.reply.indexOf('TWO') > one);
    const handed = (engine.bindingOf(sessionId)?.steered ?? []).includes(first.steerMessage?.id);
    const taken = handed && answered && first.final?.kind === 'stop';
    steered = taken && (await steeredStep(first));
    console.log(`\nsteer: ${handed
      ? `the CLI took the message inside the running turn${defaults ? (answered ? ' and answered it there (ONE, then TWO, in one turn)' : ', but did not answer it as expected') : ' (the reply above says whether it followed it)'}`
      : 'NOT HANDED OVER: the driver did not take it into the running turn (its step sends it as an ordinary turn)'}`);
  }
  // Both checks share one DSH session. Resume relies on the CLI's native
  // history. A different harness receives the conversation from DSH.
  const nextChoice = options.switchTo ? { harness: options.switchTo, model: options.switchModel } : undefined;
  const history = nextChoice ? session.deriveMessages() : [first.user];
  const second = (options.resume || nextChoice) && first.final?.kind === 'stop'
    ? await runTurn(2, RESUME_PROMPT, history, null, nextChoice)
    : null;
  console.log(`\nsession log: ${session.snapshotEvents().map((event) => event.type).join(' ')}`);
  console.log(`workdir kept for inspection: ${dir}`);
  if (options.cancelOnApproval) {
    const events = session.snapshotEvents();
    const calls = events.filter((event) => event.type === 'tool/call');
    const results = events.filter((event) => event.type === 'tool/result');
    const failedCalls = new Set(results.filter((event) => event.data.message.isError === true).map((event) => event.data.message.toolCallId));
    const settled = calls.every((event) => failedCalls.has(event.data.callId));
    const cancelled = first.stopMs !== null && first.final?.kind === 'aborted' && settled && mcp.calls.length === 0;
    console.log(`cancel during approval: ${JSON.stringify({ stopMs: first.stopMs, calls: calls.length, failed: failedCalls.size, executed: mcp.calls.length })}`);
    process.exitCode = cancelled ? 0 : 1;
  } else if (nextChoice) {
    const nextNativeId = engine.bindingOf(sessionId)?.cliSessionId;
    const kept = second?.final?.kind === 'stop' && bare(second.reply) === String(REMEMBER)
      && Boolean(firstNativeId && nextNativeId && firstNativeId !== nextNativeId);
    console.log(`switch to ${nextChoice.harness}: ${kept ? 'started a new native session and recalled the earlier conversation' : 'did not verify history transfer into a new native session'}`);
    process.exitCode = kept ? 0 : 1;
  } else if (second !== null) {
    const kept = bare(second.reply) === String(REMEMBER) && second.final?.kind === 'stop';
    console.log(`resume: ${kept ? 'the CLI kept the first turn (its own history answered the second)' : `NOT KEPT: the second turn does not know the first (expected ${REMEMBER})`}`);
    process.exitCode = kept ? 0 : 1;
  } else {
    // With `--steer`, a run passes when the CLI took the steer inside the turn and the step after it asked nothing.
    const ok = first.final?.kind === 'stop' && first.reply.length > 0 && hostToolOk && (options.steer === null || steered === true);
    process.exitCode = ok ? 0 : 1;
  }
}

main().catch((error) => {
  console.error(`engine-turn failed: ${error?.stack ?? error}`);
  process.exitCode = 1;
});
