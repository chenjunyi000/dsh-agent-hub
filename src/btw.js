import { randomUUID } from 'node:crypto';

const SECTION = 'btwLinks';
const MAX_LINKS = 200;
const MAX_QUESTION_BYTES = 24 * 1024;
const CONTEXT_BYTES = 24 * 1024;
const BOUNDARY = '\n\nMain thread context: ';
const trimBytes = (text, size) => {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= size) return text;
  let offset = bytes.length - size + 3;
  while ((bytes[offset] & 0xc0) === 0x80) offset += 1;
  return `…${bytes.subarray(offset).toString('utf8')}`;
};

function textOf(message) {
  if (message?.role !== 'user' && message?.role !== 'assistant') return '';
  const text = Array.isArray(message.content)
    ? message.content.filter((block) => block?.type === 'text').map((block) => block.text).join('\n') : '';
  return message.role === 'user' ? text.split(BOUNDARY, 1)[0].trim() : text.trim();
}

/** PandaCode btw.ts keeps the newest user and assistant text within a UTF-8 budget. */
export function mainThreadContext({ title, status, messages, seenSeq, live = '' }) {
  const fresh = messages.filter((row) => row.seq > seenSeq && row.text);
  const entries = fresh.map((row) => `${row.role === 'user' ? 'User' : 'Agent'}: ${row.text}`);
  if (live.trim()) entries.push(`Agent (still writing): ${live.trim()}`);
  const kept = [];
  let remaining = CONTEXT_BYTES;
  let older = false;
  for (const entry of entries.reverse()) {
    const size = Buffer.byteLength(entry) + 2;
    if (size <= remaining) {
      kept.unshift(entry);
      remaining -= size;
      continue;
    }
    if (remaining > 256) kept.unshift(trimBytes(entry, remaining - 2));
    older = true;
    break;
  }
  const header = `${BOUNDARY}"${title}" (${status}). You are answering a side question. The main conversation continues independently; answer here and leave its work alone unless asked.`;
  const label = kept.length === 0 ? 'Nothing new in the main thread.'
    : seenSeq === 0 ? 'Recent main-thread messages:' : 'New in the main thread since your last message:';
  return {
    text: [header, label, ...(older ? ['Older main-thread text was left out to stay within 24 KB.'] : []), ...kept].join('\n\n'),
    seenSeq: fresh.reduce((seq, row) => Math.max(seq, row.seq), seenSeq),
  };
}

function liveMessages(session) {
  const messages = session.deriveMessages();
  return messages.flatMap((message, index) => {
    const text = textOf(message);
    return text ? [{ seq: Number(session.surface.nodes[index]) + 1, role: message.role, text }] : [];
  });
}

const sideTitle = (prompt) => {
  const chars = Array.from(prompt.replace(/[*_`]+/g, '').replace(/\s+/g, ' ').trim());
  return `BTW: ${chars.length > 48 ? `${chars.slice(0, 47).join('')}…` : chars.join('') || 'Side thread'}`;
};
const fail = (message) => Object.assign(new Error(message), { code: 'AGENT_HUB_INVALID' });
const cleanId = (id) => typeof id === 'string' && /^[A-Za-z0-9_:-]{1,160}$/.test(id);

export function createBtw({ store, ctx }) {
  const active = new Set();
  const opening = new Map();
  const streams = new WeakMap();
  const get = (name) => ctx.get?.(name);
  const links = () => {
    const rows = store.getSection(SECTION);
    return Array.isArray(rows) ? rows.filter((row) => cleanId(row?.mainId) && cleanId(row?.sideId)
      && Number.isSafeInteger(row.seenSeq) && row.seenSeq >= 0).slice(-MAX_LINKS) : [];
  };
  const linkOf = (mainId) => links().find((row) => row.mainId === mainId);
  const setLink = (mainId, link) => {
    const next = links().filter((row) => row.mainId !== mainId);
    if (link) next.push({ mainId, ...link });
    store.setSection(SECTION, next.slice(-MAX_LINKS));
  };
  const requestOpen = (mainId) => {
    opening.delete(mainId);
    opening.set(mainId, randomUUID());
    if (opening.size > MAX_LINKS) opening.delete(opening.keys().next().value);
  };

  async function agentFor(controller, id) {
    const answer = await controller.resolveAgent(id);
    if (!answer?.agent) throw fail('The conversation is unavailable.');
    return answer.agent;
  }

  async function createSide(controller, main, question, signal) {
    const { cwd, agentPreset } = main.session.header;
    if (!cwd) throw fail('Open a project conversation before asking on the side.');
    const workspace = get('workspaceRegistry')?.list?.().find((item) => item.path === cwd && item.sessionIds.includes(main.id));
    const created = await controller.create({
      ...(workspace ? { workspaceId: workspace.id } : { cwd }),
      ...(agentPreset ? { agentPreset } : {}),
    });
    const side = await agentFor(controller, created.sessionId);
    // DSH's public selectModel also saves a global default. Copy the selection
    // through its session-local selector so this side conversation leaves that default alone.
    const pinned = get('sessionProjections')?.stateOf?.(main.session, 'modelSelection')?.pending;
    const choice = pinned ?? main.session.requestHeader?.()?.config ?? main.options;
    if (choice?.provider && choice?.model) {
      const selection = { provider: choice.provider, model: choice.model };
      if (choice.reasoningEffort !== undefined) selection.reasoningEffort = choice.reasoningEffort;
      const local = controller.agents;
      if (typeof local?.selectForNextRequest !== 'function') throw fail('This DSH host cannot copy the session model locally.');
      local.selectForNextRequest(side, selection);
    }
    const mode = get('sandboxPolicy')?.resolve?.({ session: main.session })?.mode;
    if (mode) side.session.append('sandbox/mode', { mode });
    await controller.rename({ sessionId: side.id, title: sideTitle(question) });
    setLink(main.id, { sideId: side.id, seenSeq: 0 });
    signal?.throwIfAborted();
    return side;
  }

  async function send(mainId, rawInput, { main, signal } = {}) {
    const question = typeof rawInput === 'string' ? rawInput.trim() : '';
    if (!cleanId(mainId) || !question || Buffer.byteLength(question) > MAX_QUESTION_BYTES) throw fail('Enter a side question under 24 KB.');
    if (active.has(mainId)) throw fail('The side conversation is already accepting a question.');
    const controller = get('sessionController');
    if (!controller) throw fail('The host session controller is unavailable.');
    active.add(mainId);
    try {
      signal?.throwIfAborted();
      main ??= await agentFor(controller, mainId);
      if (main.session.header.origin === 'subagent') throw fail('Open the parent conversation to ask a side question.');
      const link = linkOf(mainId);
      const side = link ? await agentFor(controller, link.sideId) : await createSide(controller, main, question, signal);
      if (side.status === 'running' || side.inbox?.nextTurn?.length) throw fail('The side conversation is still answering.');
      const context = mainThreadContext({
        title: get('sessionTitle')?.get?.(main.session)?.title ?? 'Conversation',
        status: main.status, messages: liveMessages(main.session),
        live: streams.get(main)?.text, seenSeq: link?.seenSeq ?? 0,
      });
      signal?.throwIfAborted();
      await controller.prompt({
        sessionId: side.id, requestId: randomUUID(), mode: 'queue',
        content: [{ type: 'text', text: question + context.text }],
      }, signal ?? new AbortController().signal);
      setLink(mainId, { sideId: side.id, seenSeq: context.seenSeq });
      return { sideId: side.id };
    } finally {
      active.delete(mainId);
    }
  }

  async function read(mainId, includeMessages = false) {
    if (!cleanId(mainId)) throw fail('A conversation is required.');
    const controller = get('sessionController');
    if (!controller) return { available: false };
    const link = linkOf(mainId);
    const base = { available: true, sideId: link?.sideId ?? null, opening: opening.get(mainId) ?? null };
    if (!link || !includeMessages) return base;
    const side = get('agents')?.get?.(link.sideId);
    const raw = side ? liveMessages(side.session) : (await controller.inspect(link.sideId)).events.flatMap((event) => {
      const message = event.type === 'user/message' ? event.data : event.type === 'assistant/message' ? event.data.message : null;
      const text = textOf(message);
      return text ? [{ seq: event.seq + 1, role: message.role, text }] : [];
    });
    return {
      ...base, running: active.has(mainId) || side?.status === 'running',
      messages: raw.slice(-40).map((row) => ({ ...row, text: trimBytes(row.text, 12 * 1024) })),
      live: streams.get(side)?.text ?? '',
    };
  }

  return {
    read,
    send,
    async stop(mainId) {
      const link = cleanId(mainId) ? linkOf(mainId) : null;
      const controller = get('sessionController');
      if (!link || !controller) throw fail('The side conversation is unavailable.');
      await controller.cancel({ sessionId: link.sideId });
    },
    async reset(mainId) {
      if (!cleanId(mainId)) throw fail('A conversation is required.');
      if (active.has(mainId)) throw fail('Wait for the question to be admitted before opening a new side conversation.');
      const controller = get('sessionController');
      if (!controller) throw fail('The host session controller is unavailable.');
      await agentFor(controller, mainId);
      if (active.has(mainId)) throw fail('Wait for the question to be admitted before opening a new side conversation.');
      setLink(mainId, null);
    },
    command: {
      name: 'btw', description: '在独立会话旁路提问', input: { hint: '要问的问题' }, recordInput: false,
      async handler({ agent, rawInput, signal }) {
        requestOpen(agent.id);
        if (rawInput.trim()) await send(agent.id, rawInput, { main: agent, signal });
        return { kind: 'success', text: rawInput.trim() ? '已发送到旁路会话。' : '已打开旁路提问。' };
      },
    },
    stream({ agent, frame } = {}) {
      if (!agent || !frame) return;
      if (frame.type === 'start') streams.set(agent, { id: frame.attemptId, text: '' });
      const current = streams.get(agent);
      if (!current || current.id !== frame.attemptId) return;
      if (frame.type === 'chunk' && frame.chunk?.type === 'text-delta') {
        current.text = trimBytes(current.text + (frame.chunk.text ?? ''), CONTEXT_BYTES);
      }
      if (frame.type === 'end') streams.delete(agent);
    },
  };
}
