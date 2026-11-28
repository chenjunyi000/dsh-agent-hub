import { randomUUID } from 'node:crypto';
import { engineHarnessOf } from './engine.js';

const SECTION = 'btwLinks';
const MAX_LINKS = 200;
const MAX_QUESTION_BYTES = 24 * 1024;
const CONTEXT_BYTES = 24 * 1024;
const PREVIEW_BYTES = 12 * 1024;
const BOUNDARY = '\n\nMain thread context: ';
const trimBytes = (text, size) => {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= size) return text;
  let offset = bytes.length - size + 3;
  while ((bytes[offset] & 0xc0) === 0x80) offset += 1;
  return `…${bytes.subarray(offset).toString('utf8')}`;
};

function textOf(message, { stripSideContext = false } = {}) {
  if (message?.role !== 'user' && message?.role !== 'assistant') return '';
  if (message.role === 'user' && message.source?.kind !== undefined && message.source.kind !== 'user') return '';
  const text = Array.isArray(message.content)
    ? message.content.filter((block) => block?.type === 'text').map((block) => block.text).join('\n') : '';
  return (message.role === 'user' && stripSideContext ? text.split(BOUNDARY, 1)[0] : text).trim();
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
  return session.surface.nodes.flatMap(seq => {
    const message = session.deriveEventMessage(session.eventAt(seq));
    const text = textOf(message);
    return text ? [{ seq: Number(seq) + 1, role: message.role, text }] : [];
  });
}

function completedAssistantMessages(events) {
  const replies = new Map();
  let currentTurn = null;
  let pending = [];
  for (const { seq, type, data } of events) {
    if (type === 'turn/start') {
      currentTurn = data.turn;
      pending = [];
    } else if (type === 'assistant/message' && currentTurn !== null && (data.turn ?? currentTurn) === currentTurn
      && data.message?.role === 'assistant') {
      pending.push([seq + 1, data.message]);
    } else if (type === 'turn/end' && currentTurn !== null && data.turn === currentTurn) {
      if (data.reason?.kind === 'completed') {
        for (const [seq, message] of pending) replies.set(seq, message);
      }
      currentTurn = null;
    }
  }
  return replies;
}

// The host records the RPC identity when it enqueues or consumes a prompt.
function promptAccepted(side, requestId) {
  const matches = message => message?.source?.kind === 'user' && message.source.rpcId === requestId;
  return side.inbox?.nextTurn?.some(matches) || side.inbox?.nextStep?.some(matches)
    || side.session.snapshotEvents?.().some(event => event.type === 'user/message' && matches(event.data));
}

const sideTitle = (prompt) => {
  const chars = Array.from(prompt.replace(/[*_`]+/g, '').replace(/\s+/g, ' ').trim());
  return `BTW: ${chars.length > 48 ? `${chars.slice(0, 47).join('')}…` : chars.join('') || 'Side thread'}`;
};
const fail = (message) => Object.assign(new Error(message), { code: 'AGENT_HUB_INVALID' });
const cleanId = (id) => typeof id === 'string' && /^[A-Za-z0-9_:-]{1,160}$/.test(id);

function initialOptions(input) {
  if (input === undefined) return {};
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some(key => !['provider', 'model', 'reasoningEffort', 'connectionId', 'permissionPreset'].includes(key))) {
    throw fail('旁路会话设置无效。');
  }
  const { provider, model, reasoningEffort, connectionId, permissionPreset } = input;
  const identifier = (value, max) => typeof value === 'string' && value.length <= max && value.trim() === value && value.length > 0;
  if ((provider !== undefined || model !== undefined) && (!identifier(provider, 128) || !identifier(model, 256))) {
    throw fail('请选择有效的旁路模型。');
  }
  if (reasoningEffort != null && !identifier(reasoningEffort, 64)) throw fail('请选择有效的思考级别。');
  if (connectionId != null && (typeof connectionId !== 'string' || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(connectionId))) {
    throw fail('请选择有效的命名连接。');
  }
  if (permissionPreset != null && !identifier(permissionPreset, 128)) throw fail('请选择有效的权限预设。');
  return Object.fromEntries(Object.entries(input).filter(([key, value]) => value !== undefined
    && !(key === 'permissionPreset' && value === null)));
}

export function createBtw({ store, ctx, connections, engine, onWarn }) {
  const active = new Set();
  // The open panel and the native slash command share volatile first-send choices.
  const drafts = new Map();
  const opening = new Map();
  const streams = new WeakMap();
  const get = (name) => ctx.get?.(name);
  const links = () => {
    const rows = store.getSection(SECTION);
    return Array.isArray(rows) ? rows.filter((row) => cleanId(row?.mainId) && cleanId(row?.sideId)
      && Number.isSafeInteger(row.seenSeq) && row.seenSeq >= 0).slice(-MAX_LINKS) : [];
  };
  const linkOf = (mainId) => {
    const link = links().find((row) => row.mainId === mainId);
    const archived = get('workspaceRegistry')?.archivedSessionIds;
    return link && !archived?.includes(link.sideId) ? link : undefined;
  };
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

  function canAccess(mainId) {
    return get('remoteAccess')?.allows?.({ kind: 'session', id: mainId }) !== false;
  }

  async function saveOptions(mainId, options, signal) {
    if (!cleanId(mainId) || !canAccess(mainId)) throw fail('找不到此会话。');
    if (options === undefined) throw fail('请选择旁路会话设置。');
    const draft = initialOptions(options);
    const checkDraft = () => {
      if (active.has(mainId) || linkOf(mainId)) {
        throw Object.assign(new Error('旁路会话已开始创建，请打开完整会话修改设置。'), { code: 'AGENT_HUB_CONFLICT' });
      }
      signal?.throwIfAborted();
    };
    checkDraft();
    const controller = get('sessionController');
    if (!controller) throw fail('The host session controller is unavailable.');
    const live = get('sessions')?.get?.(mainId) ?? get('agents')?.get?.(mainId)?.session;
    const header = live?.header ?? (await controller.inspect(mainId, signal)).meta;
    if (!header?.cwd || header.origin === 'subagent' || !canAccess(mainId)) throw fail('请在项目的主会话中设置旁路。');
    checkDraft();
    drafts.delete(mainId);
    if (Object.keys(draft).length) drafts.set(mainId, draft);
    if (drafts.size > MAX_LINKS) drafts.delete(drafts.keys().next().value);
    return { options: draft };
  }

  async function sideSettings(main, options, signal) {
    // The pending selection takes precedence over the last completed request.
    const inherited = get('sessionProjections')?.stateOf?.(main.session, 'modelSelection')?.pending
      ?? main.session.requestHeader?.()?.config
      ?? (main.options?.provider ? main.options : get('agentDefaultModel')?.currentSelection?.());
    const provider = options.provider ?? inherited?.provider;
    const model = options.model ?? inherited?.model;
    const changedModel = provider !== inherited?.provider || model !== inherited?.model;
    const reasoningEffort = Object.hasOwn(options, 'reasoningEffort') ? options.reasoningEffort
      : changedModel ? undefined : inherited?.reasoningEffort;
    const selection = provider && model ? { provider, model, ...(reasoningEffort == null ? {} : { reasoningEffort }) } : null;
    const connectionId = options.connectionId ?? null;
    const harness = engineHarnessOf(provider);
    const connection = () => connectionId === null ? null
      : connections?.list?.().connections.find(row => row.id === connectionId && row.provider === harness);
    const selectedConnection = connection();
    if (connectionId !== null && !selectedConnection) throw fail('所选命名连接已失效或与旁路模型不匹配。');
    const assertConnection = () => {
      if (selectedConnection && connection()?.revision !== selectedConnection.revision) {
        throw Object.assign(new Error('所选命名连接已变更，请重新选择。'), { code: 'AGENT_HUB_CONFLICT' });
      }
      signal?.throwIfAborted();
    };
    const explicitModel = options.provider !== undefined || options.reasoningEffort !== undefined || options.connectionId !== undefined;
    if (explicitModel) {
      if (!selection) throw fail('请选择有效的旁路模型。');
      try {
        if (harness === 'pi') {
          const catalog = await engine?.scopedModels?.(main.id, connectionId);
          const row = catalog?.models?.find(item => item.id === model);
          if (!catalog?.ok || !row) throw fail('所选 Pi 配置中没有此模型。');
          if (reasoningEffort != null && !row.reasoningEfforts?.some(effort => effort.id === reasoningEffort)) {
            throw fail('当前 Pi 模型不支持所选思考级别。');
          }
        } else {
          const llm = get('llm');
          const models = await llm?.listModels?.(provider);
          if (!models?.some(row => row.id === model)) throw fail('所选旁路模型已不可用。');
          const normalized = await llm.resolveCallConfig(selection, signal);
          if (normalized.reasoningEffort !== undefined) selection.reasoningEffort = normalized.reasoningEffort;
        }
      } catch (error) {
        signal?.throwIfAborted();
        if (error?.code?.startsWith('AGENT_HUB_')) throw error;
        throw fail(`无法应用旁路模型设置。${error?.message ?? error}`);
      }
    }
    const presets = get('permissionPresets');
    const preset = options.permissionPreset ?? presets?.current?.(main.session);
    if (options.permissionPreset != null) {
      if (!presets?.names?.includes(preset) || typeof presets.set !== 'function') {
        throw fail('所选权限预设已不可用。');
      }
    }
    assertConnection();
    return { selection, connectionId, preset, assertConnection };
  }

  async function discardSide(sideId, connectionId = null) {
    const cleanup = await Promise.allSettled([
      Promise.resolve().then(() => get('workspaceRegistry')?.archiveSession?.(sideId)),
      Promise.resolve().then(() => {
        if (connectionId !== null && connections.list().tasks[sideId] === connectionId) connections.assign(sideId, null);
      }),
    ]);
    if (cleanup.some(item => item.status === 'rejected')) onWarn?.('新建旁路会话的清理未完成。');
  }

  async function createSide(controller, main, question, options, signal) {
    const { cwd, agentPreset } = main.session.header;
    if (!cwd) throw fail('Open a project conversation before asking on the side.');
    const registry = get('workspaceRegistry');
    const workspace = registry?.list?.().find((item) => item.path === cwd && item.sessionIds.includes(main.id));
    const settings = await sideSettings(main, options, signal);
    // DSH's public selectModel also saves a global default. Copy the selection
    // through its session-local selector after validating any explicit choice.
    const local = controller.agents;
    if (settings.selection && typeof local?.selectForNextRequest !== 'function') {
      throw fail('This DSH host cannot copy the session model locally.');
    }
    let sideId;
    try {
      ({ sessionId: sideId } = await controller.create({
        ...(workspace ? { workspaceId: workspace.id } : { cwd }),
        ...(agentPreset ? { agentPreset } : {}),
      }));
      const side = await agentFor(controller, sideId);
      settings.assertConnection();
      if (settings.selection) local.selectForNextRequest(side, settings.selection);
      const presets = get('permissionPresets');
      if (settings.preset && settings.preset !== 'custom' && typeof presets?.set === 'function') {
        try {
          presets.set(side.session, settings.preset);
        } catch (error) {
          throw fail(`无法应用旁路权限设置。${error?.message ?? error}`);
        }
      } else {
        // A custom preset's effective knobs remain valid even though it is not
        // a switch target. Older hosts may only provide the sandbox projection.
        const mode = get('sandboxPolicy')?.resolve?.({ session: main.session })?.mode;
        if (mode) side.session.append('sandbox/mode', { mode });
        const approval = get('approval')?.overrideOf?.(main.session);
        if (approval === 'ask' || approval === 'never') side.session.append('approval/policy', { policy: approval });
      }
      await controller.rename({ sessionId: side.id, title: sideTitle(question) });
      settings.assertConnection();
      if (settings.connectionId !== null) connections.assign(side.id, settings.connectionId);
      setLink(main.id, { sideId: side.id, seenSeq: 0 });
      return side;
    } catch (error) {
      if (sideId && sideId !== main.id) await discardSide(sideId, settings.connectionId);
      throw error;
    }
  }

  async function send(mainId, rawInput, { main, signal, options } = {}) {
    const question = typeof rawInput === 'string' ? rawInput.trim() : '';
    if (!cleanId(mainId) || !question || Buffer.byteLength(question) > MAX_QUESTION_BYTES) throw fail('Enter a side question under 24 KB.');
    const supplied = initialOptions(options);
    if (active.has(mainId)) throw fail('The side conversation is already accepting a question.');
    const controller = get('sessionController');
    if (!controller) throw fail('The host session controller is unavailable.');
    active.add(mainId);
    try {
      signal?.throwIfAborted();
      main ??= await agentFor(controller, mainId);
      if (main.session.header.origin === 'subagent') throw fail('Open the parent conversation to ask a side question.');
      const link = linkOf(mainId);
      if (link && Object.keys(supplied).length) {
        throw Object.assign(new Error('此旁路会话已创建，请打开完整会话修改设置。'), { code: 'AGENT_HUB_CONFLICT' });
      }
      const settings = link ? {} : options === undefined ? drafts.get(mainId) ?? {} : supplied;
      const side = link ? await agentFor(controller, link.sideId) : await createSide(controller, main, question, settings, signal);
      if (side.status === 'running' || side.inbox?.nextTurn?.length) throw fail('The side conversation is still answering.');
      const context = mainThreadContext({
        title: get('sessionTitle')?.get?.(main.session)?.title ?? 'Conversation',
        status: main.status, messages: liveMessages(main.session),
        live: streams.get(main)?.text, seenSeq: link?.seenSeq ?? 0,
      });
      const requestId = randomUUID();
      try {
        signal?.throwIfAborted();
        await controller.prompt({
          sessionId: side.id, requestId, mode: 'queue',
          content: [{ type: 'text', text: question + context.text }],
        }, signal ?? new AbortController().signal);
      } catch (error) {
        if (!promptAccepted(side, requestId)) {
          if (!link && side.status === 'idle' && !side.inbox?.nextTurn?.length && !side.inbox?.nextStep?.length) {
            setLink(mainId, null);
            await discardSide(side.id, settings.connectionId);
          }
          throw error;
        }
      }
      drafts.delete(mainId);
      setLink(mainId, { sideId: side.id, seenSeq: context.seenSeq });
      return { sideId: side.id };
    } finally {
      active.delete(mainId);
    }
  }

  async function read(mainId, includeMessages = false) {
    if (!cleanId(mainId) || !canAccess(mainId)) throw fail('A conversation is required.');
    const controller = get('sessionController');
    if (!controller) return { available: false };
    const link = linkOf(mainId);
    const base = { available: true, sideId: link?.sideId ?? null, opening: opening.get(mainId) ?? null };
    if (!link && includeMessages) {
      const permissions = get('permissionPresets')?.catalog?.().options ?? [];
      return { ...base, running: active.has(mainId), options: drafts.get(mainId) ?? {},
        permissions: permissions.map(({ value, name }) => ({ id: value, label: name })) };
    }
    if (!link || !includeMessages) return base;
    const side = get('agents')?.get?.(link.sideId);
    const events = side ? side.session.snapshotEvents() : (await controller.inspect(link.sideId)).events;
    const visible = side ? side.session.surface.nodes.map(seq => events[seq]) : events;
    const raw = visible.flatMap((event) => {
      const message = side ? side.session.deriveEventMessage(event)
        : event.type === 'user/message' ? event.data : event.type === 'assistant/message' ? event.data.message : null;
      const text = textOf(message, { stripSideContext: true });
      return text ? [{ seq: event.seq + 1, role: message.role, text }] : [];
    });
    const completed = completedAssistantMessages(events);
    return {
      ...base, running: active.has(mainId) || side?.status === 'running',
      messages: raw.slice(-40).map((row) => {
        const text = trimBytes(row.text, PREVIEW_BYTES);
        return { ...row, text, insertable: row.role === 'assistant' && completed.has(row.seq),
          ...(text !== row.text ? { clipped: true } : {}) };
      }),
      live: streams.get(side)?.text ?? '',
    };
  }

  return {
    read,
    send,
    saveOptions,
    async reply(mainId, sideId, seq, signal) {
      if (!cleanId(mainId) || !cleanId(sideId) || !/^[1-9]\d{0,15}$/.test(seq ?? '')
        || !Number.isSafeInteger(Number(seq))) throw fail('请选择一条已完成的旁路回复。');
      const controller = get('sessionController');
      const canRead = () => linkOf(mainId)?.sideId === sideId
        && get('remoteAccess')?.allows?.({ kind: 'session', id: mainId }) !== false
        && get('remoteAccess')?.allows?.({ kind: 'session', id: sideId }) !== false;
      if (!controller || !canRead()) throw fail('此旁路回复已不可用，请刷新旁路会话。');
      const side = get('agents')?.get?.(sideId);
      const events = side ? side.session.snapshotEvents() : (await controller.inspect(sideId, signal)).events;
      signal?.throwIfAborted();
      if (!canRead()) throw fail('此旁路回复已不可用，请刷新旁路会话。');
      const position = Number(seq);
      const reply = completedAssistantMessages(events).get(position);
      const text = textOf(reply && side ? side.session.deriveEventMessage(events[position - 1]) : reply);
      if (!text || (side && !side.session.surface.nodes.includes(position - 1))) {
        throw fail('请选择一条已完成的旁路回复。');
      }
      return { text };
    },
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
      drafts.delete(mainId);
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
