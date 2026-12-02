import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readClaudeSubagents } from './claude-subagents.js';

// The harnesses that run the Claude Code CLI (and keep their native subagents
// under its own config home). A Claude sidechain never becomes a DSH child
// session, so this is the only way the panel can show it.
const CLAUDE_CLI_HARNESSES = new Set(['claude', 'glm', 'mimo']);
const CLAUDE_ROW_LIMIT = 10;

const provider = 'agent-hub';
const hash = value => createHash('sha256').update(value).digest('hex');
const SUMMARY_LIMIT = 512;
const HOST_ROW_LIMIT = 100;
const HOST_DIAGNOSTIC_LIMIT = 240;

/** Collapse arbitrary diagnostic text to one bounded line. */
function boundedDiagnostic(value) {
  const text = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  return text.length > HOST_DIAGNOSTIC_LIMIT ? `${text.slice(0, HOST_DIAGNOSTIC_LIMIT - 1).trimEnd()}…` : text;
}

/**
 * A bounded single-line reason a host read could not answer. It is written for
 * the panel, so it carries the error code and message but no stack, control
 * characters or credential-shaped text.
 */
function hostDiagnostic(error) {
  const code = typeof error?.code === 'string' && error.code.length > 0 ? `${error.code}: ` : '';
  const message = typeof error === 'string' ? error : error?.message ?? error?.name ?? '';
  return boundedDiagnostic(`${code}${typeof message === 'string' ? message : String(message)}`)
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\b(token|secret|password|api[_-]?key)\s*[:=]\s*\S+/gi, '$1 [redacted]') || 'unknown error';
}

function childId(root, key) {
  const id = hash(JSON.stringify([root, key]));
  return `${id.slice(0, 8)}-${id.slice(8, 12)}-4${id.slice(13, 16)}-8${id.slice(17, 20)}-${id.slice(20, 32)}`;
}

const USAGE_BUCKETS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'];

function unprojectedUsage(total, events) {
  if (!total) return undefined;
  const usage = Object.fromEntries(USAGE_BUCKETS.map(key => [
    key, Number.isSafeInteger(total[key]) && total[key] >= 0 ? total[key] : 0,
  ]));
  for (const event of events) {
    if (event.type !== 'assistant/message' || !event.data.usage) continue;
    for (const key of USAGE_BUCKETS) usage[key] -= event.data.usage[key] ?? 0;
  }
  for (const key of USAGE_BUCKETS) usage[key] = Math.max(0, usage[key]);
  return USAGE_BUCKETS.some(key => usage[key] > 0) ? usage : undefined;
}

function conversationEnd(status, text) {
  // Older worker transcripts retain the default lead cancellation as text.
  if (status === 'cancelled' || (status === undefined && text === 'Cancelled by the lead.')) {
    return { kind: 'aborted', reason: { kind: 'legacy' } };
  }
  if (status === 'failed') {
    return { kind: 'error', error: { code: 'UNKNOWN', message: 'The delegated agent failed.' } };
  }
  if (status === 'completed' || status === 'parked') return { kind: 'completed' };
  return { kind: 'interrupted' };
}

function writeConversation(session, row) {
  const events = session.snapshotEvents();
  const eventCount = events.length;
  const boundary = events.findLast(event => event.type === 'turn/start' || event.type === 'turn/end');
  let turn = boundary?.data.turn ?? 0;
  let open = boundary?.type === 'turn/start';
  const stepBoundary = events.findLast(event => event.data?.turn === turn
    && (event.type === 'step/start' || event.type === 'step/end'));
  let step = stepBoundary?.data.step ?? 0;
  let stepOpen = open && stepBoundary?.type === 'step/start';
  const seen = new Set(events.map(event => event.data?.message?.id ?? event.data?.id));
  const messages = row.messages.filter(message => message?.text && ['user', 'assistant'].includes(message.role))
    .map(message => ({ ...message, id: `agent-hub-child-${hash(JSON.stringify([message.role, message.at, message.text]))}` }));
  const lastMessage = messages.at(-1);
  const lastAssistant = messages.findLast(message => message.role === 'assistant');
  // DSH resumes by closing any open turn as interrupted, and its live status
  // comes from the host Agent. Publish managed CLI turns only on settlement.
  const active = row.status === 'running' && !row.managedWorker;
  const finalStatus = ['completed', 'parked', 'failed', 'cancelled'].includes(row.status) ? row.status : undefined;
  const reasonFor = message => conversationEnd(message === lastMessage ? finalStatus : undefined, message.text);
  const usage = unprojectedUsage(row.usage, events);

  const start = () => {
    if (open) return;
    session.append('turn/start', { turn: ++turn });
    step = 0;
    open = true;
  };
  const end = reason => {
    if (!open) return;
    if (stepOpen) {
      session.append('step/end', { turn, step });
      stepOpen = false;
    }
    session.append('turn/end', { turn, reason });
    open = false;
  };

  // An older projection could leave the preceding answer in an open turn
  // after a same-prompt restart. Close that turn before publishing new work.
  const openAnswer = open && events.findLast(event => event.type === 'assistant/message' && event.data.turn === turn);
  if (openAnswer) {
    const message = messages.find(candidate => candidate.id === openAnswer.data.message.id);
    end(message ? reasonFor(message) : conversationEnd());
  }

  for (const message of messages) {
    const { id } = message;
    if (seen.has(id)) continue;
    const content = [{ type: 'text', text: message.text }];
    if (message.role === 'user') {
      session.append('user/message', { id, role: 'user', content, source: { kind: 'user' } }, { surfaceOp: 'append' });
    } else {
      start();
      if (!stepOpen) {
        session.append('step/start', { turn, step: ++step });
        stepOpen = true;
      }
      session.append('assistant/message', { turn, step, stream: [],
        // The worker stores cumulative counters. Carry the unreported part
        // once, on the latest new result, without splitting it across history.
        ...(message === lastAssistant && usage ? { usage } : {}),
        message: { id, role: 'assistant', content, source: { kind: 'model', provider, model: row.model ?? 'default' } },
      }, { surfaceOp: 'append' });
      end(reasonFor(message));
    }
    seen.add(id);
  }
  if (active) start();
  // A worker cancel updates status before the runner records the closing
  // message. Keep that observed turn available for the actual settlement.
  else if (!row.managedWorker || row.status !== 'cancelled') end(conversationEnd(finalStatus));
  return session.snapshotEvents().length !== eventCount;
}

function limitedSummary(...values) {
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const text = value.trim();
    if (!text) continue;
    return text.length > SUMMARY_LIMIT ? `${text.slice(0, SUMMARY_LIMIT - 1).trimEnd()}…` : text;
  }
  return undefined;
}

function workerStatus(status) {
  return ({ queued: 'queued', running: 'running', parked: 'waiting', idle: 'completed',
    failed: 'failed', cancelled: 'cancelled', interrupted: 'failed' })[status] ?? 'waiting';
}

function subagentStatus(row) {
  if (row.stopped || /^cancelled(?:$|:)/i.test(row.reason ?? '')) return 'cancelled';
  return ({ idle: 'queued', blocked: 'waiting', running: 'running', done: 'completed', failed: 'failed' })[row.status] ?? 'waiting';
}

function codexStatus(status) {
  return ({ queued: 'queued', running: 'running', waiting: 'waiting', completed: 'completed', done: 'completed',
    failed: 'failed', stopped: 'cancelled', cancelled: 'cancelled' })[status] ?? 'waiting';
}

function addressOf(address) {
  if (!address || typeof address.parentSessionId !== 'string' || typeof address.childSessionId !== 'string') return undefined;
  return { parentSessionId: address.parentSessionId, childSessionId: address.childSessionId,
    mode: typeof address.mode === 'string' ? address.mode : 'one-shot' };
}

function messageText(message) {
  if (typeof message?.text === 'string') return message.text;
  if (!Array.isArray(message?.content)) return '';
  return message.content.filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text).join('\n');
}

function hostEvents(session) {
  return session?.snapshotEvents?.() ?? session?.events ?? [];
}

function hostSessionStatus(session) {
  const events = hostEvents(session);
  const started = events.findLastIndex(event => event.type === 'turn/start');
  const ended = events.findLastIndex(event => event.type === 'turn/end');
  if (started < 0) return 'waiting';
  if (started > ended) return 'running';
  const reason = events[ended]?.data?.reason?.kind;
  if (reason === 'completed') return 'completed';
  if (reason === 'error' || reason === 'max-tokens' || reason === 'blocked') return 'failed';
  if (reason === 'aborted' || reason === 'interrupted') return 'cancelled';
  return 'waiting';
}

function hostSessionSummary(session) {
  const messages = session?.deriveMessages?.();
  if (Array.isArray(messages)) return limitedSummary(messageText(messages.findLast(message => message?.role === 'assistant')));
  const events = hostEvents(session);
  const message = events.findLast(event => event.type === 'assistant/message')?.data?.message;
  return limitedSummary(messageText(message));
}

function hostSettlementStatus(summary, childId) {
  if (typeof summary !== 'string') return undefined;
  const prefix = `Background subagent ${childId} `;
  if (summary === `${prefix}finished and will do no further work unless you send it more.`) return 'completed';
  if (summary === `${prefix}was stopped before it finished.`) return 'cancelled';
  if (summary === `${prefix}ran out of room before it finished.`
    || summary === `${prefix}declined the task.`
    || summary === `${prefix}failed before it finished.`
    || (summary.startsWith(`${prefix}ended abnormally (`) && summary.endsWith(') before it finished.'))) return 'failed';
  return undefined;
}

function hostSettlement(events, childId) {
  const event = events.findLast(candidate => {
    if (candidate?.type !== 'user/message') return false;
    const message = candidate.data?.message ?? candidate.data;
    return message?.source?.kind === 'subagent-settled'
      && message.source.form === 'notice'
      && message.source.senderSessionId === childId;
  });
  if (!event) return undefined;
  const message = event.data?.message ?? event.data;
  const sourceSummary = message.source.summary;
  const content = Array.isArray(message.content) ? message.content : [];
  const closingMarker = content.findIndex(block => block?.type === 'text' && block.text === 'Its closing message:');
  const closing = closingMarker < 0 ? [] : content.slice(closingMarker + 1);
  const summary = limitedSummary(messageText({ content: closing }));
  return { status: hostSettlementStatus(sourceSummary, childId), summary };
}

/**
 * Read native host children from the host's own descendant catalog. When that
 * catalog is missing or throws, rebuild the same rows from the read-only
 * `subagent/catalog` events and session headers (live or persisted) instead of
 * reporting zero. The caller always learns which source answered and, when no
 * row can be trusted, why.
 */
async function hostRows(rootId, sessions, addresses, subagentService, sessionQuery) {
  const root = sessions?.get?.(rootId);
  if (!root || typeof root.snapshotEvents !== 'function') {
    return { rows: [], source: 'unavailable', diagnostic: 'The live root session is unavailable.' };
  }
  if (!subagentService) {
    return { rows: [], source: 'unavailable', diagnostic: 'The host subagent service is unavailable.' };
  }

  const historyCache = new Map();
  const readHistory = async id => {
    if (historyCache.has(id)) return historyCache.get(id);
    const live = sessions?.get?.(id);
    if (live) {
      const history = { header: live.header, events: hostEvents(live), live: true, session: live };
      historyCache.set(id, history);
      return history;
    }
    if (typeof sessionQuery?.readSession !== 'function') {
      historyCache.set(id, null);
      return null;
    }
    try {
      const stored = await sessionQuery.readSession(id);
      const history = stored?.session && typeof stored.session === 'object'
        ? { header: stored.session, events: Array.isArray(stored.events) ? stored.events : [], live: false }
        : null;
      historyCache.set(id, history);
      return history;
    } catch {
      historyCache.set(id, null);
      return null;
    }
  };

  // Header-only identity for cold children: the live session first, then one
  // corpus listing, then one exact read for an id the listing did not include.
  // Only `parentSession` and `origin` are consumed here, never a message.
  let corpusHeaders;
  const headers = new Map();
  const corpusHeader = async id => {
    if (corpusHeaders === undefined) {
      corpusHeaders = null;
      if (typeof sessionQuery?.listSessions === 'function') {
        try {
          const records = await sessionQuery.listSessions();
          if (Array.isArray(records)) {
            corpusHeaders = new Map(records
              .filter(record => typeof record?.header?.id === 'string' && record.header.id)
              .map(record => [record.header.id, record.header]));
          }
        } catch {
          // Exact reads below can still identify a child.
        }
      }
    }
    return corpusHeaders?.get(id) ?? null;
  };
  const headerOf = async id => {
    if (headers.has(id)) return headers.get(id);
    const live = sessions?.get?.(id);
    let header = live?.header ?? null;
    if (!header) header = await corpusHeader(id);
    if (!header) {
      const history = await readHistory(id);
      if (history?.header?.id === id) header = history.header;
    }
    headers.set(id, header);
    return header;
  };
  const eventsOf = async id => (await readHistory(id))?.events ?? [];

  let entries;
  let source = 'catalog';
  let diagnostic = '';
  const catalogAvailable = typeof subagentService.listDescendants === 'function';
  if (catalogAvailable) {
    try {
      entries = await subagentService.listDescendants(rootId);
    } catch (error) {
      diagnostic = boundedDiagnostic(`Host subagent catalog failed (${hostDiagnostic(error)}); `
        + 'read-only session headers were used instead.');
      entries = undefined;
    }
  }
  if (!Array.isArray(entries)) {
    source = 'sessions';
    if (!diagnostic) {
      diagnostic = catalogAvailable
        ? 'The host subagent catalog did not return a descendant list; read-only session headers were used instead.'
        : 'The host subagent catalog has no listDescendants(); read-only session headers were used instead.';
    }
    entries = [];
    const seen = new Set([rootId]);
    const queue = [{ id: rootId, events: hostEvents(root) }];
    while (queue.length && entries.length < HOST_ROW_LIMIT) {
      const parent = queue.shift();
      for (const event of parent.events) {
        if (event?.type !== 'subagent/catalog' || typeof event.data?.childId !== 'string') continue;
        const id = event.data.childId;
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const header = await headerOf(id);
        if (!header || header.id !== id || header.parentSession !== parent.id || header.origin !== 'subagent') continue;
        const child = { id, events: await eventsOf(id) };
        entries.push({ kind: 'child', id, parentId: parent.id, depth: entries.length + 1, mode: 'one-shot',
          label: event.data.label, activity: hostSessionStatus(child) === 'running' ? 'running' : 'inactive' });
        queue.push(child);
        if (entries.length >= HOST_ROW_LIMIT) break;
      }
    }
  }
  const byId = new Map(entries.filter(row => row?.kind === 'child' && typeof row.id === 'string').map(row => [row.id, row]));
  const belongsToRoot = entry => {
    let parentId = entry.parentId;
    const seen = new Set([entry.id]);
    while (parentId !== rootId) {
      if (typeof parentId !== 'string' || !parentId || seen.has(parentId)) return false;
      seen.add(parentId);
      const parent = byId.get(parentId);
      if (!parent) return false;
      parentId = parent.parentId;
    }
    return true;
  };
  const addressed = new Set(Object.values(addresses ?? {}).map(address => address?.childSessionId).filter(Boolean));
  const parentEvents = async parentId => {
    const history = await readHistory(parentId);
    if (!history || history.header?.id !== parentId) return [];
    if (parentId === rootId) return history.events;
    const parentRow = byId.get(parentId);
    if (!parentRow || history.header.parentSession !== parentRow.parentId || history.header.origin !== 'subagent') return [];
    return history.events;
  };
  const found = [];
  for (const entry of entries) {
    if (entry?.kind !== 'child' || typeof entry.id !== 'string' || !entry.id || !belongsToRoot(entry)) continue;
    if (addressed.has(entry.id)) continue;
    const settlement = await hostSettlement(await parentEvents(entry.parentId), entry.id);
    const live = sessions?.get?.(entry.id);
    let verifiedHistory;
    if (live) {
      const history = await readHistory(entry.id);
      if (history?.header?.id !== entry.id || history.header.parentSession !== entry.parentId || history.header.origin !== 'subagent') continue;
      verifiedHistory = history;
    } else if (settlement?.status === undefined && entry.activity !== 'running') {
      // A trusted parent settlement already carries the terminal outcome and
      // closing blocks. Read full child history only when that record cannot
      // prove a status, or when no settlement was durably delivered.
      const history = await readHistory(entry.id);
      if (history?.header?.id === entry.id && history.header.parentSession === entry.parentId && history.header.origin === 'subagent') {
        verifiedHistory = history;
      }
    }
    const child = verifiedHistory?.live ? verifiedHistory.session : null;
    const liveStatus = verifiedHistory ? hostSessionStatus(verifiedHistory) : null;
    const active = entry.activity === 'running' || liveStatus === 'running';
    const row = {
      id: entry.id,
      name: typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim().slice(0, 80) : 'Host sub-agent',
      status: active ? 'running' : settlement?.status ?? liveStatus ?? 'waiting',
      source: 'host',
      address: { parentSessionId: entry.parentId, childSessionId: entry.id,
        mode: ['one-shot', 'continuable', 'unknown'].includes(entry.mode) ? entry.mode : 'unknown' },
    };
    const summary = active
      ? child ? hostSessionSummary(child) : undefined
      : settlement?.summary ?? (verifiedHistory ? hostSessionSummary(verifiedHistory.live ? verifiedHistory.session : verifiedHistory) : undefined);
    if (summary) row.summary = summary;
    found.push(row);
    if (found.length >= HOST_ROW_LIMIT) break;
  }
  return { rows: found, source, diagnostic };
}

/** A read-only, session-owned projection for the Team panel. */
export function projectSessionWorkers({ rootId, workers = [], ownershipWorkers = workers, roster = [], engine, addresses = {}, hosts = [] } = {}) {
  if (typeof rootId !== 'string' || !rootId) return [];
  const visibleWorkers = workers.filter(worker => worker?.leadSessionId === rootId && !worker.architectScope);
  const workerIds = new Set(visibleWorkers.map(worker => worker.id).filter(Boolean));
  const byTask = new Map();
  for (const worker of Array.isArray(ownershipWorkers) ? ownershipWorkers : []) {
    if (typeof worker.taskId !== 'string' || !worker.taskId) continue;
    const entries = byTask.get(worker.taskId) ?? [];
    entries.push(worker);
    byTask.set(worker.taskId, entries);
  }
  const rosterIdCounts = new Map();
  for (const child of roster) {
    if (typeof child?.id === 'string' && child.id) rosterIdCounts.set(child.id, (rosterIdCounts.get(child.id) ?? 0) + 1);
  }
  // Roster children are trusted only when their direct parent is the selected
  // session or a worker already proven to belong to it. Roster rows cannot
  // parent other roster rows, so this is the complete current ancestry chain.
  const currentChildren = roster.filter(child => typeof child?.id === 'string' && child.id
    && rosterIdCounts.get(child.id) === 1
    && (child.parentId === `session:${rootId}` || workerIds.has(child.parentId)));
  const currentChildrenById = new Map(currentChildren.map(child => [child.id, child]));
  const linkedChildByWorker = new Map();
  for (const worker of visibleWorkers) {
    if (typeof worker?.id !== 'string' || !worker.id || typeof worker.taskId !== 'string' || !worker.taskId) continue;
    const owners = byTask.get(worker.taskId) ?? [];
    const child = currentChildrenById.get(worker.taskId);
    if (owners.length === 1 && owners[0]?.id === worker.id && child) linkedChildByWorker.set(worker.id, child);
  }
  const linkedChildIds = new Set([...linkedChildByWorker.values()].map(child => child.id));
  const projected = [];
  const seen = new Set();
  const add = row => {
    if (!row || typeof row.id !== 'string' || !row.id || seen.has(row.id)) return;
    seen.add(row.id);
    projected.push(row);
  };
  const addressFor = (id, fallbackId) => addressOf(addresses?.[id] ?? (fallbackId ? addresses?.[fallbackId] : null));

  for (const worker of visibleWorkers) {
    if (typeof worker?.id !== 'string' || !worker.id) continue;
    const linkedChild = linkedChildByWorker.get(worker.id);
    const row = { id: worker.id, name: worker.name || linkedChild?.name || 'Worker',
      status: workerStatus(worker.status), source: 'worker' };
    const assistant = worker.transcript?.findLast?.(entry => entry?.role === 'assistant')?.text;
    const summary = limitedSummary(worker.lastOutput, worker.error, linkedChild?.checkpoint?.summary, linkedChild?.reason, assistant);
    if (summary) row.summary = summary;
    const address = addressFor(worker.id, linkedChild?.id);
    if (address) row.address = address;
    add(row);
  }

  for (const child of currentChildren) {
    if (linkedChildIds.has(child.id)) continue; // A uniquely linked worker already represents this child.
    const row = { id: child.id, name: child.name || 'Sub-worker', status: subagentStatus(child), source: 'subagent' };
    const summary = limitedSummary(child.checkpoint?.summary, child.reason);
    if (summary) row.summary = summary;
    const address = addressFor(child.id);
    if (address) row.address = address;
    add(row);
  }

  let codexRows = [];
  try { codexRows = engine?.codexTaskState?.(rootId)?.childThreads ?? []; } catch { /* host service unavailable */ }
  if (Array.isArray(codexRows)) {
    const ids = new Set(codexRows.map(child => child?.id).filter(id => typeof id === 'string'));
    const belongsToRoot = child => {
      let parent = child.parent;
      const chain = new Set();
      while (parent != null && parent !== '') {
        if (chain.has(parent)) return false;
        // codexTaskState(rootId) is already parent-scoped; an unknown parent id
        // is the native root thread, which is not itself a childThreads row.
        if (!ids.has(parent)) return true;
        chain.add(parent);
        const ancestor = codexRows.find(item => item.id === parent);
        if (!ancestor) return false;
        parent = ancestor.parent;
      }
      return true;
    };
    for (const child of codexRows) {
      if (typeof child?.id !== 'string' || !child.id || !belongsToRoot(child)) continue;
      let detail;
      try { detail = engine.codexTaskState(rootId, child.id); } catch { detail = null; }
      const row = { id: `codex:${child.id}`, name: child.name || `Codex #${child.number ?? '?'}`,
        status: codexStatus(child.status), source: 'codex' };
      const summary = limitedSummary(detail?.response);
      if (summary) row.summary = summary;
      const address = addressFor(`codex:${child.id}`);
      if (address) row.address = address;
      add(row);
    }
  }

  for (const host of hosts) add(host);
  return projected;
}

/**
 * A Claude Code turn's own background subagents, as read-only panel rows.
 * Only the current session's CLI binding is read, and only metadata: the panel
 * shows the name, model and whether it finished, never the child's transcript.
 * Any lookup failure answers an empty list, like every other advisory read.
 */
async function claudeSidechainRows(engine, rootId) {
  let binding = null;
  try { binding = engine?.bindingOf?.(rootId) ?? null; } catch { return []; }
  const adapter = typeof binding?.adapter === 'string' ? binding.adapter : '';
  const parent = typeof binding?.cliSessionId === 'string' ? binding.cliSessionId : '';
  if (!parent || !CLAUDE_CLI_HARNESSES.has(adapter)) return [];
  const claudeHome = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  const found = await readClaudeSubagents({ claudeHome, parentSessionId: parent, limit: CLAUDE_ROW_LIMIT });
  return found.map(child => ({
    id: child.id,
    name: child.name || 'Claude subagent',
    status: child.finished ? 'completed' : 'running',
    source: 'claude',
    ...(child.model ? { summary: child.background ? `${child.model} · background` : child.model } : {}),
  }));
}

/** Publish external transcripts as read-only children of the DSH conversation. */
export function createTeamSessions({ ctx, engine, onError }) {
  const pending = new Map();
  const ownedHandles = new Map();
  const lifetime = new AbortController();
  const { signal } = lifetime;
  async function release(handle) {
    try { await handle.dispose?.(); }
    catch (error) { onError?.(error); }
  }

  async function getChild(sessions, agents, id, parent, row, label, isCurrent) {
    const live = sessions.get(id);
    if (live) return live;
    const parentAgent = agents.get?.(parent.id);
    const known = parent.snapshotEvents().some(event => event.type === 'subagent/catalog' && event.data.childId === id);
    const handle = known
      ? await agents.resume({ resumeSessionId: id, parentAgent, signal })
      : await agents.create({ sessionId: id, parentAgent, signal, meta: {
        ...(row.cwd || parent.header.cwd ? { cwd: row.cwd || parent.header.cwd } : {}),
        parentSession: parent.id, origin: 'subagent', isSeeded: false,
        delegationDepth: (parent.header.delegationDepth ?? 0) + 1,
      }, setup(_ctx, child) {
        signal.throwIfAborted();
        child.session.append('subagent/descriptor', { version: 3, mode: 'one-shot', provider, label });
      } });
    if (!isCurrent() || sessions.get(parent.id) !== parent) {
      await release(handle);
      return null;
    }
    if (typeof handle.dispose === 'function') ownedHandles.set(id, handle);
    return handle.agent.session;
  }

  async function sync(rootId, read) {
    const sessions = ctx.get?.('sessions');
    const root = sessions?.get?.(rootId);
    const agents = ctx.get?.('agents');
    if (signal.aborted || root?.id !== rootId || typeof agents?.create !== 'function') return {};
    const isCurrent = () => !signal.aborted && sessions.get(rootId) === root;
    const [workers, roster, ownershipWorkers = workers] = read();
    const subagentService = ctx.get?.('subagents');
    const sessionQuery = ctx.get?.('sessionQuery');
    const currentWorkers = workers.filter(worker => worker?.leadSessionId === rootId && !worker.architectScope);
    const workerIds = new Set(currentWorkers.map(worker => worker.id).filter(Boolean));
    const rosterIdCounts = new Map();
    for (const child of roster) {
      if (typeof child?.id === 'string' && child.id) rosterIdCounts.set(child.id, (rosterIdCounts.get(child.id) ?? 0) + 1);
    }
    const currentRoster = roster.filter(child => typeof child?.id === 'string' && child.id
      && rosterIdCounts.get(child.id) === 1
      && (child.parentId === `session:${rootId}` || workerIds.has(child.parentId)));
    const rows = new Map();
    const addresses = {};
    const changedParents = new Set();
    const changedSessions = new Set();
    const workerByTask = new Map();
    for (const worker of Array.isArray(ownershipWorkers) ? ownershipWorkers : []) {
      if (typeof worker?.taskId !== 'string' || !worker.taskId) continue;
      const entries = workerByTask.get(worker.taskId) ?? [];
      entries.push(worker);
      workerByTask.set(worker.taskId, entries);
    }
    const rosterIds = new Set(currentRoster.map(row => row.id));
    for (const worker of currentWorkers) {
      if (!rosterIds.has(worker.taskId)) rows.set(worker.id, { ...worker, managedWorker: true,
        status: worker.status === 'parked' ? 'parked' : workerStatus(worker.status), messages: worker.transcript ?? [] });
    }
    for (const child of currentRoster) {
      const owners = workerByTask.get(child.id) ?? [];
      const owner = owners.length === 1 ? owners[0] : null;
      const worker = owner && workerIds.has(owner.id) ? currentWorkers.find(row => row.id === owner.id) : null;
      rows.set(child.id, { ...child, workerId: worker?.id, managedWorker: Boolean(worker),
        usage: worker?.usage, model: worker?.model ?? child.model,
        status: child.stopped ? 'cancelled' : worker?.status === 'parked' ? 'parked'
          : worker ? workerStatus(worker.status) : subagentStatus(child),
        parent: child.parentId === `session:${rootId}` ? null : child.parentId,
        messages: worker?.transcript ?? [{ role: 'user', text: child.task, at: child.createdAt }],
      });
    }
    const codexRows = engine.codexTaskState?.(rootId)?.childThreads ?? [];
    const codexIds = new Set(codexRows.map(child => child.id));
    for (const child of codexRows) {
      const detail = engine.codexTaskState(rootId, child.id);
      rows.set(`codex:${child.id}`, { ...child, status: codexStatus(child.status),
        name: child.name || `Codex #${child.number}`, model: 'codex',
        parent: codexIds.has(child.parent) ? `codex:${child.parent}` : null,
        messages: [{ role: 'user', text: detail?.prompt },
          ...(child.status === 'running' || child.status === 'waiting' ? [] : [{ role: 'assistant', text: detail?.response }])],
      });
    }

    async function publish(key, visiting = new Set()) {
      if (!isCurrent() || visiting.has(key)) return null;
      if (addresses[key]) return addresses[key];
      const row = rows.get(key);
      if (!row) return null;
      visiting.add(key);
      const upstream = row.parent ? await publish(row.parent, visiting) : null;
      if (!isCurrent()) return null;
      const parent = upstream ? sessions.get(upstream.childSessionId) : root;
      if (!parent) return null;
      const id = childId(rootId, key);
      const label = row.name || key;
      try {
        const child = await getChild(sessions, agents, id, parent, row, label, isCurrent);
        if (!isCurrent() || !child || sessions.get(parent.id) !== parent || sessions.get(id) !== child
          || child.header.parentSession !== parent.id || child.header.origin !== 'subagent') return null;
        if (!parent.snapshotEvents().some(event => event.type === 'subagent/catalog' && event.data.childId === id)) {
          parent.append('subagent/catalog', { version: 0, childId: id, childCreatedAt: child.header.createdAt, mode: 'one-shot', label });
          changedParents.add(parent.id);
          changedSessions.add(parent);
          changedSessions.add(child);
        }
        if (!isCurrent() || sessions.get(id) !== child) return null;
        if (writeConversation(child, row)) changedSessions.add(child);
        const address = { parentSessionId: parent.id, childSessionId: id, mode: 'one-shot' };
        if (row.workerId) addresses[row.workerId] = address;
        return addresses[key] = address;
      } catch (error) {
        if (isCurrent()) onError?.(error);
        return null;
      }
    }

    for (const key of rows.keys()) await publish(key);
    if (!isCurrent()) return {};
    if (typeof sessions.flush === 'function') {
      for (const session of [...changedSessions].reverse()) {
        if (!isCurrent()) return {};
        if (sessions.get(session.id) !== session) continue;
        try { await sessions.flush(session); }
        catch (error) { if (isCurrent()) onError?.(error); }
      }
    }
    if (!isCurrent()) return {};
    // A broken host catalog or a missing query service must degrade to "empty
    // with a reason", never take the whole projection (or /overview) down.
    const hosts = await hostRows(rootId, sessions, addresses, subagentService, sessionQuery)
      .catch(error => ({ rows: [], source: 'unavailable',
        diagnostic: boundedDiagnostic(`Host subagent discovery failed: ${hostDiagnostic(error)}`) }));
    // A Claude Code turn can spawn its own background subagents. They live in
    // that CLI's own session directory, never in the DSH session tree, so they
    // are read from disk (metadata only) and merged as read-only rows.
    const claudeRows = await claudeSidechainRows(engine, rootId).catch(() => []);
    if (!isCurrent()) return {};
    return {
      addresses,
      changedParents: [...changedParents],
      hosts: [...hosts.rows, ...claudeRows],
      hostSource: hosts.source,
      hostDiagnostic: hosts.diagnostic,
      sessionWorkers: projectSessionWorkers({ rootId, workers: currentWorkers, ownershipWorkers, roster: currentRoster, engine, addresses,
        hosts: [...hosts.rows, ...claudeRows] }),
    };
  }

  function request(rootId, workers, roster, ownershipWorkers = workers) {
    if (signal.aborted) return Promise.resolve({});
    // Read event-driven inputs at the start of their pass, once earlier writes
    // for this root have finished. The positional overview call still works.
    const read = typeof workers === 'function' ? workers : () => [workers, roster, ownershipWorkers];
    const active = pending.get(rootId);
    if (active) {
      active.read = read;
      return active.promise;
    }
    const entry = { read };
    entry.promise = Promise.resolve().then(async () => {
      const changedParents = new Set();
      let result = {};
      try {
        while (entry.read && !signal.aborted) {
          const next = entry.read;
          entry.read = null;
          try {
            result = await sync(rootId, next);
            for (const id of result.changedParents ?? []) changedParents.add(id);
          } catch (error) {
            if (!entry.read || signal.aborted) throw error;
            onError?.(error);
          }
        }
        if (signal.aborted) return {};
        return changedParents.size ? { ...result, changedParents: [...changedParents] } : result;
      } finally {
        pending.delete(rootId);
      }
    });
    pending.set(rootId, entry);
    return entry.promise;
  }

  request.dispose = async () => {
    lifetime.abort();
    for (const entry of pending.values()) entry.read = null;
    pending.clear();
    const handles = [...ownedHandles.values()].reverse();
    ownedHandles.clear();
    for (const handle of handles) await release(handle);
  };
  return request;
}
