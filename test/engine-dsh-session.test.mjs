/**
 * The engine's session events, checked by DSH's own Session implementation.
 *
 * `src/engine.js` writes a CLI's tool calls into the open step of a DSH
 * session. The unit tests use a recording stand-in for that session; this one
 * uses the real `@deepseek-ai/dsh-session` from the DSH installed on the
 * machine, read-only, so the event shapes are validated by the code that will
 * read them back: `Session.append` checks every event it accepts.
 *
 * The test skips where DSH is not installed. Set `DSH_AGENT_HUB_DSH_ROOT` to
 * the directory that holds DSH's `@deepseek-ai` packages to point at one.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createEngine, turnInput } from '../src/engine.js';
import { importedConversationSeed } from '../src/conversation-import.js';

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

const root = dshRoot();

test('native import seeds historical text and completed tool summaries in installed DSH', { skip: root ? false : 'DSH is not installed here' }, async () => {
  const { Session } = await import(pathToFileURL(path.join(root, 'dsh-session', 'lib', 'index.js')).href);
  const id = 'session-native-import-fixture';
  const selection = { provider: 'agent-hub:codex', model: 'default' };
  const { seed, lastMessageId } = importedConversationSeed({ title: 'Imported fixture', messages: [
    { role: 'user', text: 'Existing question' }, { role: 'tool', text: 'Tool summary' }, { role: 'assistant', text: 'Existing answer' },
  ] }, selection);
  const session = Session.create(id, seed, { version: 4, id, createdAt: Date.now(), isSeeded: false });
  session.append('turn/start', { turn: 2 });
  session.append('user/message', { id: 'new', role: 'user', content: [{ type: 'text', text: 'New question' }],
    source: { kind: 'user' } }, { surfaceOp: 'append' });
  assert.equal(session.snapshotEvents()[session.surface.nodes[0]].type, 'system/message');
  const messages = session.deriveMessages();
  assert.deepEqual(messages.map(message => message.role), ['user', 'assistant', 'tool', 'assistant', 'user']);
  assert.equal(messages[2].content[0].text, 'Tool summary');
  assert.deepEqual(turnInput(messages, { lastMessageId }).fresh.map(message => message.id), ['new']);
});

/** A Claude stream with an edit and a failing command, as `claude -p` prints it. */
const TURN = [
  '{"type":"system","subtype":"init","session_id":"ses_real"}',
  '{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_edit","name":"Edit","input":{}}}}',
  '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"file_path\\":\\"src/a.ts\\",\\"old_string\\":\\"const a = 1;\\",\\"new_string\\":\\"const a = 2;\\"}"}}}',
  '{"type":"stream_event","event":{"type":"content_block_stop","index":0}}',
  '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_edit","content":"The file has been updated.","is_error":false}]}}',
  '{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_bash","name":"Bash","input":{}}}}',
  '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"command\\":\\"npm test\\"}"}}}',
  '{"type":"stream_event","event":{"type":"content_block_stop","index":0}}',
  '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_bash","content":"1 failing","is_error":true}]}}',
  '{"type":"stream_event","event":{"type":"message_start","message":{}}}',
  '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"One test still fails."}}}',
  '{"type":"result","subtype":"success","is_error":false,"result":"One test still fails.","session_id":"ses_real","usage":{"input_tokens":20,"output_tokens":4}}',
].join('\n') + '\n';

async function collect(iterable) {
  const chunks = [];
  for await (const chunk of iterable) chunks.push(chunk);
  return chunks;
}

test('context handoff restores text from actual DSH compaction checkpoints', { skip: root ? false : 'DSH is not installed here' }, async () => {
  const { Session } = await import(pathToFileURL(path.join(root, 'dsh-session', 'lib', 'index.js')).href);
  const sessionId = 'session-00000000-0000-4000-8000-0000000000e3';
  const session = Session.create(sessionId, undefined, { version: 4, id: sessionId, createdAt: Date.now(), isSeeded: false });
  function user(id, text, source = { kind: 'user' }, options = { surfaceOp: 'append' }) {
    const seq = session.seq;
    session.append('user/message', { id, role: 'user', content: [{ type: 'text', text }], source }, options);
    return seq;
  }
  function compact(id, startSeq, endSeq, sourceEventSeqs) {
    return user(id, 'Compacted summary', { kind: 'compact-checkpoint', compactionId: id }, {
      surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs,
    });
  }

  const old = user('old', 'Please keep the exact code.');
  const code = '\nconst x = "你好";\n';
  const answer = session.seq;
  session.append('assistant/message', {
    turn: 1, step: 1, stream: [],
    message: { id: 'answer', role: 'assistant', content: [{ type: 'text', text: code }], source: { kind: 'model', provider: 'agent-hub:codex', model: 'fixture' } },
  }, { surfaceOp: 'append' });
  const firstCheckpoint = compact('checkpoint-first', old, answer, [old, answer]);
  const removed = user('removed', 'Superseded prompt.');
  const replacement = user('replacement', 'Replacement prompt.', { kind: 'user' }, {
    surfaceOp: { op: 'replace', startSeq: removed, endSeq: removed }, sourceEventSeqs: [removed],
  });
  compact('checkpoint-second', firstCheckpoint, replacement, [firstCheckpoint, replacement]);
  user('current', 'Use this code.');
  const request = session.deriveMessages();
  assert.equal(request.some(({ id }) => id === 'answer'), false, 'DSH wire history contains only the checkpoint');
  const result = turnInput(request, null, true, session);
  assert.deepEqual(result.fresh.map(({ id }) => id), ['current']);
  assert.deepEqual(JSON.parse(result.transcript.json), [
    { role: 'user', content: 'Please keep the exact code.' },
    { role: 'assistant', content: code },
    { role: 'user', content: 'Replacement prompt.' },
  ]);
});

test('tool events written by the engine are accepted by the real DSH Session', { skip: root ? false : 'DSH is not installed here' }, async () => {
  const { Session } = await import(pathToFileURL(path.join(root, 'dsh-session', 'lib', 'index.js')).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-engine-dsh-'));
  const file = path.join(dir, 'state.json');
  fs.writeFileSync(file, '{}');
  const sessionId = 'session-00000000-0000-4000-8000-0000000000e1';
  // A live session as the store opens one: a format-4 header with the workspace.
  const session = Session.create(sessionId, undefined, { version: 4, id: sessionId, createdAt: Date.now(), isSeeded: false, cwd: os.tmpdir() });
  const events = session.snapshotEvents();
  assert.equal(session.header.version, 4, 'the session is in the format DSH 0.2.0 writes');

  let turn = 0;
  /** What the DSH agent loop does around a model call, in the same order it does it. */
  async function runStep(prompt, { stopDuringTool = false } = {}) {
    turn += 1;
    const controller = new AbortController();
    session.append('turn/start', { turn });
    session.append('user/message', {
      id: `user-${turn}`, role: 'user', content: [{ type: 'text', text: prompt }], source: { kind: 'user' },
    }, { surfaceOp: 'append' });
    session.append('step/start', { turn, step: 1 });
    const engine = createEngine({
      store: { file, get: () => ({}) },
      detector: { get: (id) => ({ installed: true, path: id, version: '2.1.325' }), async snapshot() { return {}; } },
      runner: {
        async run(options) {
          if (stopDuringTool) {
            const toolStart = TURN.slice(0, TURN.indexOf('{"type":"user"'));
            options.onEvent({ type: 'stdout', text: toolStart });
            await new Promise((resolve) => setImmediate(resolve));
            assert.equal(session.snapshotEvents().at(-1).type, 'tool/call');
            controller.abort();
            return { id: options.id, ok: false, error: null, cancelled: true };
          }
          options.onEvent({ type: 'stdout', text: TURN });
          return { id: options.id, ok: true, error: null, cancelled: false };
        },
        cancel() { return true; },
      },
      models: { list: () => ({ agents: { claude: { ok: true, models: [{ id: 'opus', name: 'Opus' }] } } }) },
      sessionFile: path.join(dir, 'engine-sessions.json'),
    });
    engine.attach({ get: (name) => (name === 'sessions' ? { get: (id) => (id === sessionId ? session : undefined) } : undefined) });
    const chunks = await collect(engine.stream({
      provider: 'agent-hub:claude',
      model: 'opus',
      sessionId,
      signal: controller.signal,
      messages: [{ id: `user-${turn}`, role: 'user', content: [{ type: 'text', text: prompt }], source: { kind: 'user' } }],
    }));
    const finish = chunks.find((chunk) => chunk.type === 'finish');
    assert.equal(finish?.reason.kind, stopDuringTool ? 'aborted' : 'stop');
    // The loop settles the assistant message from the chunks it received.
    const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('');
    const usage = chunks.find((chunk) => chunk.type === 'usage')?.usage;
    session.append('assistant/message', {
      turn, step: 1,
      message: { id: `final-${turn}`, role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model', provider: 'agent-hub:claude', model: 'opus' } },
      stream: [],
      ...(usage ? { usage } : {}),
    }, { surfaceOp: 'append' });
    session.append('step/end', { turn, step: 1 });
    session.append('turn/end', { turn, reason: { kind: stopDuringTool ? 'cancelled' : 'completed' } });
    return chunks;
  }

  await runStep('bump the constant and run the tests');

  const log = session.snapshotEvents();
  assert.deepEqual(log.map((event) => event.type), [
    'turn/start', 'user/message', 'step/start',
    'assistant/message', 'tool/call', 'tool/result',
    'assistant/message', 'tool/call', 'tool/result',
    'assistant/message', 'step/end', 'turn/end',
  ]);
  // Every tool event names the step that was open when the CLI ran the tool.
  const calls = log.filter((event) => event.type === 'tool/call');
  assert.deepEqual(calls.map((event) => [event.data.turn, event.data.step, event.data.callId, event.data.name]), [[1, 1, 'toolu_edit', 'edit'], [1, 1, 'toolu_bash', 'bash']]);
  assert.deepEqual(JSON.parse(calls[0].data.arguments), { file_path: 'src/a.ts', old_string: 'const a = 1;', new_string: 'const a = 2;' });
  assert.deepEqual(JSON.parse(calls[1].data.arguments), { command: 'npm test' });

  const results = log.filter((event) => event.type === 'tool/result');
  // Each result cites its own call, and the edit carries the diff DSH's card renders.
  assert.deepEqual(results.map((event) => event.sourceEventSeqs), [[calls[0].seq], [calls[1].seq]]);
  assert.deepEqual(results[0].data.meta, { diffs: [{ path: 'src/a.ts', oldText: 'const a = 1;', newText: 'const a = 2;' }] });
  assert.equal(results[0].data.message.isError, undefined);
  // A failed tool carries `isError`, and only then an `error`.
  assert.equal(results[1].data.message.isError, true);
  assert.equal(results[1].data.error.code, 'EXTERNAL_TOOL_FAILED');
  assert.equal(results[1].data.message.content[0].text, '1 failing');
  // Each result follows its call in the same step: DSH's own relational rule.
  for (const result of results) {
    const call = calls.find((event) => event.data.callId === result.data.message.toolCallId);
    assert.ok(call.seq < result.seq, 'the call is logged before its result');
  }
  // The declarations and the results are on the conversation surface DSH renders.
  assert.deepEqual(session.surface.nodes, log.filter((event) => event.surfaceOp === 'append').map((event) => event.seq));

  // A second turn writes into its own step.
  await runStep('run them again');
  const second = session.snapshotEvents().filter((event) => event.type === 'tool/call');
  assert.deepEqual(second.map((event) => [event.data.turn, event.data.step]), [[1, 1], [1, 1], [2, 1], [2, 1]]);
  assert.equal(session.snapshotEvents().at(-1).type, 'turn/end');

  await runStep('start the edit and stop midway', { stopDuringTool: true });
  const interrupted = session.snapshotEvents().filter((event) => event.data.turn === 3);
  const stoppedCall = interrupted.find((event) => event.type === 'tool/call');
  const stoppedResults = interrupted.filter((event) => event.type === 'tool/result');
  assert.equal(stoppedResults.length, 1);
  assert.deepEqual(stoppedResults[0].sourceEventSeqs, [stoppedCall.seq]);
  assert.equal(stoppedResults[0].data.message.isError, true);
  assert.match(stoppedResults[0].data.error.reason, /cancelled before the tool reported a result/);
});

test('the next DSH step reads the same CLI turn and delivers a user steer claimed at the boundary', { skip: root ? false : 'DSH is not installed here' }, async () => {
  const { Session } = await import(pathToFileURL(path.join(root, 'dsh-session', 'lib', 'index.js')).href);
  const sessionId = 'session-00000000-0000-4000-8000-0000000000e2';
  const session = Session.create(sessionId, undefined, { version: 4, id: sessionId, createdAt: Date.now(), isSeeded: false, cwd: os.tmpdir() });
  const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } });
  const first = user('first', 'Check it');
  const late = user('late', 'Also include the version');
  const chunks = [
    { type: 'text', text: 'Checking.' },
    { type: 'tool-start', callId: 'check', name: 'Bash', input: { command: 'node --version' } },
    { type: 'tool-end', callId: 'check', output: 'v24' },
    { type: 'text', text: 'Version v24.' },
    { type: 'usage', usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } },
  ];
  const agent = { inbox: { nextStep: [] }, inject(message) { this.inbox.nextStep.push(message); } };
  let starts = 0;
  let cancelled = 0;
  const steers = [];
  const engine = createEngine({
    store: { get: () => ({}) }, sessionFile: '',
    detector: { get: () => ({ installed: true, path: 'codex', version: '9.0.0' }) },
    runner: { async run() { assert.fail('expected the driver'); } },
    models: { list: () => ({ agents: {} }) },
    drivers: { codex() {
      starts += 1;
      return {
        events: { async next() {
          return chunks.length ? { value: chunks.shift() } : { done: true, value: { result: { ok: true } } };
        } },
        state: { decoded: 1, sessionId: 'protocol-thread' }, stdout: () => '',
        steer(message) { steers.push(message); chunks.unshift({ type: 'steer', id: message.id, status: 'delivered' }); return { ok: true }; },
        cancel() { cancelled += 1; },
      };
    } },
  });
  engine.attach({ get: (name) => name === 'sessions' ? { get: () => session } : name === 'agents' ? { get: () => agent } : undefined });
  const request = (messages) => ({ provider: 'agent-hub:codex', model: 'fixture', sessionId, messages });
  function finishStep(step, reply, usage) {
    session.append('assistant/message', {
      turn: 1, step, stream: [], ...(usage ? { usage } : {}),
      message: { id: `response-${step}`, role: 'assistant', content: [{ type: 'text', text: reply }],
        source: { kind: 'model', provider: 'agent-hub:codex', model: 'fixture' } },
    }, { surfaceOp: 'append' });
    session.append('step/end', { turn: 1, step });
  }

  session.append('turn/start', { turn: 1 });
  session.append('step/start', { turn: 1, step: 1 });
  session.append('user/message', first, { surfaceOp: 'append' });
  const opening = await collect(engine.stream(request([first])));
  assert.equal(opening.find((chunk) => chunk.type === 'text-delta').text, 'Checking.');
  assert.equal(opening.some((chunk) => chunk.type === 'usage'), false);
  assert.deepEqual(opening.at(-1).reason, { kind: 'stop' });
  assert.equal(engine.isActive(sessionId), true);
  const marker = agent.inbox.nextStep.shift();
  assert.equal(marker.source.form, 'notice');
  finishStep(1, 'Checking.');

  session.append('step/start', { turn: 1, step: 2 });
  session.append('user/message', marker, { surfaceOp: 'append' });
  session.append('user/message', late, { surfaceOp: 'append' });
  const continuing = await collect(engine.stream(request([first, marker, late])));
  assert.equal(continuing.find((chunk) => chunk.type === 'block-start').index, 0);
  assert.equal(continuing.find((chunk) => chunk.type === 'text-delta').text, 'Version v24.');
  assert.deepEqual(continuing.at(-1).reason, { kind: 'stop' });
  finishStep(2, 'Version v24.', continuing.find((chunk) => chunk.type === 'usage').usage);
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });

  assert.deepEqual(steers, [{ id: 'late', text: 'Also include the version' }]);
  assert.equal(starts, 1);
  assert.equal(cancelled, 0);
  assert.equal(agent.inbox.nextStep.length, 0);
  assert.equal(engine.isActive(sessionId), false);
  assert.deepEqual(engine.bindingOf(sessionId).steered, ['late']);
  assert.equal(session.snapshotEvents().find((event) => event.type === 'tool/result').data.step, 1);

  const stop = new AbortController();
  const last = user('last', 'Check one more thing');
  session.append('turn/start', { turn: 2 });
  session.append('step/start', { turn: 2, step: 1 });
  session.append('user/message', last, { surfaceOp: 'append' });
  chunks.push({ type: 'tool-start', callId: 'later', name: 'Bash', input: { command: 'node --version' } },
    { type: 'tool-end', callId: 'later', output: 'v24' });
  await collect(engine.stream({ ...request([first, late, last]), signal: stop.signal }));
  assert.equal(engine.isActive(sessionId), true);
  stop.abort();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(cancelled, 1);
  assert.equal(engine.isActive(sessionId), false);
});

async function checkSteerWhileToolsAreOpen(t, { earlyReply = false, implicitToolResult = false } = {}) {
  const { Session } = await import(pathToFileURL(path.join(root, 'dsh-session', 'lib', 'index.js')).href);
  const sessionId = 'session-00000000-0000-4000-8000-0000000000e5';
  const session = Session.create(sessionId, undefined, { version: 4, id: sessionId, createdAt: Date.now(), isSeeded: false });
  const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } });
  const first = user('first', 'Run both checks');
  const late = user('late', 'Summarize both results');
  const nextStep = [];
  const steers = [];
  let starts = 0;
  let replyRead = false;
  const abort = new AbortController();
  t.after(() => abort.abort());
  t.mock.timers.enable({ apis: ['setTimeout'] });

  const engine = createEngine({
    store: { get: () => ({}) }, sessionFile: '',
    detector: { get: () => ({ installed: true, path: 'codex' }) },
    runner: {}, models: { list: () => ({ agents: {} }) },
    drivers: { codex() {
      starts += 1;
      return {
        events: (async function* () {
          yield { type: 'text', text: 'Running checks' };
          yield { type: 'tool-start', callId: 'first-check', name: 'Bash', input: { command: 'node --version' } };
          yield { type: 'tool-start', callId: 'second-check', name: 'Bash', input: { command: 'npm --version' } };
          nextStep.push(late);
          t.mock.timers.tick(200); // The steer watcher polls the inbox every 200 ms.
          yield { type: 'steer', id: late.id, status: 'delivered', mode: 'live', boundary: true };
          yield { type: 'tool-end', callId: 'first-check', output: 'v24' };
          if (earlyReply) {
            replyRead = true;
            yield { type: 'reasoning', text: 'Compare the checks.' };
            yield { type: 'text', text: 'Both checks passed.' };
          }
          if (!implicitToolResult) yield { type: 'tool-end', callId: 'second-check', output: '11' };
          if (!earlyReply) {
            replyRead = true;
            yield { type: 'text', text: 'Both checks passed.' };
          }
          return { result: { ok: true } };
        })(),
        state: { decoded: 1, sessionId: 'protocol-thread' }, stdout: () => '',
        steer(message) { steers.push(message); return { ok: true }; },
        cancel() {},
      };
    } },
  });
  const agent = { inbox: { nextStep }, inject(message) { nextStep.push(message); } };
  engine.attach({ get: (name) => name === 'sessions' ? { get: () => session } : name === 'agents' ? { get: () => agent } : undefined });
  const request = (messages) => ({ provider: 'agent-hub:codex', model: 'fixture', sessionId, messages, signal: abort.signal });
  const replies = (chunks) => chunks.filter(({ type }) => type === 'text-delta').map(({ text }) => text);

  session.append('turn/start', { turn: 1 });
  session.append('step/start', { turn: 1, step: 1 });
  session.append('user/message', first, { surfaceOp: 'append' });
  const opening = await collect(engine.stream(request([first])));
  const tools = session.snapshotEvents().filter(({ type }) => type === 'tool/call' || type === 'tool/result');
  assert.deepEqual(tools.map(({ type, data }) => [type, data.turn, data.step, data.callId ?? data.message.toolCallId]), [
    ['tool/call', 1, 1, 'first-check'],
    ['tool/call', 1, 1, 'second-check'],
    ['tool/result', 1, 1, 'first-check'],
    ['tool/result', 1, 1, 'second-check'],
  ], 'both tools must finish in the opening step before the engine yields the boundary');
  assert.deepEqual(replies(opening), ['Running checks']);
  assert.equal(opening.some(({ type }) => type === 'reasoning-delta'), false);
  assert.deepEqual(opening.at(-1).reason, { kind: 'stop' });
  assert.equal(replyRead, earlyReply);
  assert.equal(engine.isActive(sessionId), true);
  assert.deepEqual(nextStep, [late]);
  assert.equal(nextStep.shift(), late);

  session.append('step/end', { turn: 1, step: 1 });
  session.append('step/start', { turn: 1, step: 2 });
  session.append('user/message', late, { surfaceOp: 'append' });
  const continuing = await collect(engine.stream(request([first, late])));
  assert.deepEqual(replies(continuing), ['Both checks passed.']);
  assert.deepEqual(continuing.filter(({ type }) => type === 'reasoning-delta').map(({ text }) => text),
    earlyReply ? ['Compare the checks.'] : []);
  assert.deepEqual(continuing.at(-1).reason, { kind: 'stop' });
  session.append('step/end', { turn: 1, step: 2 });
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });

  const log = session.snapshotEvents();
  assert.deepEqual(log.filter(({ type }) => type === 'turn/start').map(({ data }) => data.turn), [1]);
  assert.deepEqual(log.filter(({ type }) => type === 'step/start').map(({ data }) => [data.turn, data.step]), [[1, 1], [1, 2]]);
  assert.deepEqual(log.filter(({ type }) => type === 'user/message').map(({ data }) => data.id), [first.id, late.id]);
  assert.deepEqual(steers, [{ id: late.id, text: late.content[0].text }]);
  assert.deepEqual(engine.bindingOf(sessionId).steered, [late.id]);
  assert.equal(replyRead, true);
  assert.equal(starts, 1);
  assert.equal(engine.isActive(sessionId), false);
}

const skipSteerSessionTest = root ? false : 'DSH is not installed here';
test('a delivered steer waits for the last open tool before the next DSH step', { skip: skipSteerSessionTest }, checkSteerWhileToolsAreOpen);
test('a steer reply received before the last tool result appears in the next DSH step', { skip: skipSteerSessionTest },
  (t) => checkSteerWhileToolsAreOpen(t, { earlyReply: true }));
test('a successful native stream end settles the last tool before logging the steer reply', { skip: skipSteerSessionTest },
  (t) => checkSteerWhileToolsAreOpen(t, { earlyReply: true, implicitToolResult: true }));

test('an echoed Codex steer opens a host step before its reply without starting another native turn', { skip: root ? false : 'DSH is not installed here' }, async () => {
  const { Session } = await import(pathToFileURL(path.join(root, 'dsh-session', 'lib', 'index.js')).href);
  const sessionId = 'session-00000000-0000-4000-8000-0000000000e4';
  const session = Session.create(sessionId, undefined, { version: 4, id: sessionId, createdAt: Date.now(), isSeeded: false });
  const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } });
  const first = user('first', 'Start checking');
  const late = user('late', 'Check the version too');
  const nextStep = [late];
  const events = [{ type: 'text', text: 'Opening reply' }];
  const steers = [];
  let starts = 0;
  const engine = createEngine({
    store: { get: () => ({}) }, sessionFile: '',
    detector: { get: () => ({ installed: true, path: 'codex' }) },
    runner: {}, models: { list: () => ({ agents: {} }) },
    drivers: { codex() {
      starts += 1;
      return {
        events: { async next() { return events.length ? { value: events.shift() } : { done: true, value: { result: { ok: true } } }; } },
        state: { decoded: 1, sessionId: 'protocol-thread' }, stdout: () => '',
        steer(message) {
          steers.push(message);
          events.push({ type: 'steer', id: message.id, status: 'delivered', mode: 'live', boundary: true }, { type: 'text', text: 'Steer reply' });
          return { ok: true };
        },
        cancel() {},
      };
    } },
  });
  const agent = { inbox: { nextStep }, inject() { assert.fail('the pending steer already makes the loop take a step'); } };
  engine.attach({ get: (name) => name === 'sessions' ? { get: () => session } : name === 'agents' ? { get: () => agent } : undefined });
  const request = (messages) => ({ provider: 'agent-hub:codex', model: 'fixture', sessionId, messages });
  const replies = (chunks) => chunks.filter(({ type }) => type === 'text-delta').map(({ text }) => text);
  session.append('turn/start', { turn: 1 });
  session.append('step/start', { turn: 1, step: 1 });
  const opening = await collect(engine.stream(request([first])));
  assert.deepEqual(replies(opening), ['Opening reply']);
  assert.equal(engine.isActive(sessionId), true);
  assert.equal(nextStep.shift(), late);
  session.append('step/end', { turn: 1, step: 1 });
  session.append('step/start', { turn: 1, step: 2 });
  session.append('user/message', late, { surfaceOp: 'append' });
  const continuing = await collect(engine.stream(request([first, late])));
  assert.deepEqual(replies(continuing), ['Steer reply']);
  assert.deepEqual(steers, [{ id: 'late', text: late.content[0].text }]);
  assert.deepEqual(engine.bindingOf(sessionId).steered, ['late']);
  assert.equal(starts, 1);
  assert.equal(engine.isActive(sessionId), false);
});
