import { ENGINE_PROVIDER_PREFIX } from './engine.js';
import { configureFork } from './session-fork.js';

const PAGE_SIZE = 24;
const CONTEXT_BOUNDARY = /\n\n(?=(?:File|Document|Folder|GitHub|Browser element|Main thread) context[ :(]|Attached (?:browser screenshot|image|mockup)[ :]|Bot brief:\n|Your ongoing role is:|Response style \(PandaCode token saver)/;
const invalid = (message) => Object.assign(new Error(message), { code: 'AGENT_HUB_INVALID' });
const validId = (value) => typeof value === 'string' && /^[A-Za-z0-9_:-]{1,160}$/.test(value);
const validSeq = (value) => Number.isSafeInteger(value) && value >= 0;

/** PandaCode's edit action restores only the typed text, before any attached context. */
export function savedPrompt(event) {
  const row = event?.data;
  if (event?.type !== 'user/message' || row?.role !== 'user' || row.source?.kind !== 'user') return null;
  const text = (row.content ?? [])
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .split(CONTEXT_BOUNDARY, 1)[0];
  return text.trim() ? text : '';
}

function beforePrompt(events, event) {
  let cut = event.seq - 1;
  for (let index = cut; index >= 0; index -= 1) {
    const previous = events[index];
    if (previous.type === 'turn/end' || savedPrompt(previous) !== null || previous.type === 'assistant/message') break;
    if (previous.type !== 'turn/start') continue;
    cut = previous.seq - 1;
    // A prompt queued between turns can be omitted from the child's journal
    // too. A prompt queued during the previous turn must leave that turn intact.
    const id = event.data.id;
    if (id) {
      for (let offset = cut; offset >= 0; offset -= 1) {
        const queued = events[offset];
        if (queued.type === 'turn/end') break;
        if (queued.type === 'agent/inbox/spliced' && queued.data?.inserted?.some(message => message.id === id)) {
          cut = queued.seq - 1;
        }
      }
    }
    break;
  }
  return cut;
}

export function createPromptRewind({ ctx, connections, store }) {
  const get = (name) => ctx.get?.(name);

  async function list(sessionId, before = Number.MAX_SAFE_INTEGER) {
    if (!validId(sessionId) || !validSeq(before)) throw invalid('Unknown conversation or prompt.');
    const controller = get('sessionController');
    if (!controller) return { available: false };
    const { events, meta } = await controller.inspect(sessionId);
    const rows = [];
    for (let i = events.length - 1; i >= 0 && rows.length <= PAGE_SIZE; i -= 1) {
      const event = events[i];
      if (event.seq >= before) continue;
      const text = savedPrompt(event);
      if (text !== null) {
        const compact = text.trim().replace(/\s+/g, ' ') || '仅附件的提示';
        rows.push({ seq: event.seq, excerpt: compact.length > 180 ? `${compact.slice(0, 177)}…` : compact });
      }
    }
    const older = rows.length > PAGE_SIZE;
    if (older) rows.pop();
    return { available: Boolean(meta?.cwd), running: get('agents')?.get?.(sessionId)?.status === 'running',
      prompts: rows, before: older ? rows.at(-1).seq : null };
  }

  async function fork(sessionId, seq) {
    if (!validId(sessionId) || !validSeq(seq)) throw invalid('Unknown conversation or prompt.');
    const controller = get('sessionController');
    if (!controller) throw invalid('The host session controller is unavailable.');
    const { agent } = await controller.resolveAgent(sessionId);
    if (!agent) throw invalid('Unknown conversation.');
    if (agent.status !== 'idle') throw invalid('Stop the conversation before editing a sent prompt.');
    if (typeof agent.runMaintenance !== 'function') throw invalid('This host cannot hold the conversation idle while it branches.');

    return agent.runMaintenance(async (signal) => {
      const { events, meta } = await controller.inspect(sessionId, signal);
      const event = events[seq];
      const draft = event?.seq === seq ? savedPrompt(event) : null;
      if (draft === null || !meta?.cwd) throw invalid('This prompt cannot be edited.');
      const atSeq = beforePrompt(events, event);
      const projected = get('sessionProjections')?.stateOf?.(agent.session, 'modelSelection')?.pending;
      const choice = projected ?? agent.session.requestHeader?.()?.config ?? agent.options;
      const copyModel = controller.agents?.selectForNextRequest;
      if (choice?.provider && choice?.model && typeof copyModel !== 'function') {
        throw invalid('This host cannot copy the session model locally.');
      }
      const mode = get('sandboxPolicy')?.resolve?.({ session: agent.session })?.mode;
      const connection = choice?.provider?.startsWith(ENGINE_PROVIDER_PREFIX)
        ? connections?.find?.(sessionId, choice.provider.slice(ENGINE_PROVIDER_PREFIX.length)) : null;
      const title = get('sessionTitle')?.get?.(agent.session)?.title ?? 'Conversation';
      signal?.throwIfAborted();
      let branch;
      if (atSeq < 0) {
        const workspace = get('workspaceRegistry')?.list?.().find((item) => item.path === meta.cwd && item.sessionIds.includes(sessionId));
        branch = await controller.create({
          ...(workspace ? { workspaceId: workspace.id } : { cwd: meta.cwd }),
          ...(meta.agentPreset ? { agentPreset: meta.agentPreset } : {}),
        });
      } else {
        // The host seed takes an inclusive cut. Steers can retain a partial turn.
        branch = await controller.fork({ sessionId, atSeq });
      }
      const childId = branch.sessionId;
      const { agent: child } = await controller.resolveAgent(childId);
      if (!child) throw invalid('The new conversation could not be opened.');
      configureFork({ controller, child, childId, choice, mode, connection, connections, store, sourceId: sessionId,
        codex: choice?.provider === `${ENGINE_PROVIDER_PREFIX}codex` });
      await controller.rename({ sessionId: childId, title: `${Array.from(title).slice(0, 100).join('')} (fork)` });
      return { sessionId: childId, draft };
    });
  }
  return { list, fork };
}

