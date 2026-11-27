import { randomUUID } from 'node:crypto';

const SECTION = 'taskLimits';
const RETRY_MS = 30_000;
const MAX_TIMER = 2_147_000_000;
const fail = (message, conflict = false) => Object.assign(new Error(message),
  { code: conflict ? 'AGENT_HUB_CONFLICT' : 'AGENT_HUB_INVALID' });

/** PandaCode usage-limit.ts / continueAfterLimit, using DSH's durable session inbox. */
export function createTaskLimits({ ctx, store, connections, isActive, isSelectingModel, now = Date.now, onError = () => {} }) {
  const locks = new Set();
  const retryAfter = new Map();
  let timer;
  let disposed = false;
  const rows = () => store.getSection(SECTION) ?? [];
  const find = (sessionId) => rows().find((row) => row.sessionId === sessionId);
  const liveAgent = (id) => ctx.get?.('agents')?.get?.(id);
  const selected = (agent) => ctx.get?.('sessionProjections')?.stateOf?.(agent.session, 'modelSelection')?.pending
    ?? agent.session.requestHeader?.()?.config ?? agent.options;
  const archived = (id) => ctx.get?.('workspaceRegistry')?.archivedSessionIds?.includes(id) === true;
  const assignment = (row) => connections.find(row.sessionId, row.harness);
  const assigned = (row) => assignment(row)?.id ?? null;
  const epoch = (id) => connections.contextEpoch(id);
  const busy = (id) => isSelectingModel?.(id) === true || isActive?.(id) === true || liveAgent(id)?.status === 'running';
  const matchesModel = (model, row) => model?.provider === 'agent-hub:' + row.harness && model.model === row.model;
  const matchesAgent = (agent, row) => {
    if (!agent) return true;
    const model = selected(agent);
    return agent.session?.id === row.sessionId && agent.session.header?.origin !== 'subagent' && matchesModel(model, row);
  };
  const sameConnection = (row) => {
    const connection = assignment(row);
    if ((connection?.id ?? null) === row.connectionId) {
      return epoch(row.sessionId) === row.epoch && (connection?.revision ?? null) === (row.revision ?? null);
    }
    // The process may have stopped after the connection assignment but before
    // its new epoch was committed to the pending recovery.
    return Boolean(row.pending?.target && row.pending.target === connection?.id && row.pending.revision === connection.revision);
  };
  const newUserWork = (row, event) => event.seq >= row.seq
    && event.type === 'user/message' && event.data?.source?.kind === 'user';
  const receiptId = (row) => 'agent-hub-limit-' + row.id;

  function persist(id, value) {
    if (disposed) return;
    const current = rows().filter((row) => row.sessionId !== id);
    if (value) current.push(value);
    else retryAfter.delete(id);
    store.setSection(SECTION, current);
    schedule();
  }

  function schedule() {
    clearTimeout(timer);
    if (disposed) return;
    let next = Infinity;
    for (const row of rows()) {
      if (locks.has(row.sessionId) || !(row.pending || (row.resumeAtReset && row.limitedUntil))) continue;
      next = Math.min(next, Math.max(row.pending ? 0 : row.limitedUntil, retryAfter.get(row.sessionId) ?? 0));
    }
    if (Number.isFinite(next)) {
      timer = setTimeout(tick, Math.min(MAX_TIMER, Math.max(0, next - now())));
      timer.unref?.();
    }
  }

  function tick() {
    const at = now();
    for (const row of rows()) {
      const id = row.sessionId;
      if (!(row.pending || (row.resumeAtReset && row.limitedUntil && row.limitedUntil <= at))) continue;
      if (locks.has(id) || (retryAfter.get(id) ?? 0) > at) continue;
      retryAfter.set(id, at + RETRY_MS);
      // A cold desktop can publish the registry before its stored archive list is ready.
      try {
        if (!ctx.get?.('workspaceRegistry') || !get(id) || busy(id)) continue;
      } catch (error) {
        onError(error);
        continue;
      }
      void deliver(row, row.pending?.target ?? null).catch(onError);
    }
    schedule();
  }

  function record(sessionId, harness, model, connectionId, connectionEpoch, resetsAt, seq, revision = null) {
    if (!sessionId || liveAgent(sessionId)?.session?.header?.origin === 'subagent') return;
    const row = { sessionId, id: randomUUID(), harness, model, connectionId, revision, epoch: connectionEpoch,
      limitedAt: now(), limitedUntil: Number.isSafeInteger(resetsAt) && resetsAt > 0 ? resetsAt : null,
      resumeAtReset: false, seq: Number.isSafeInteger(seq) ? seq : 0 };
    retryAfter.delete(sessionId);
    persist(sessionId, row);
  }

  function get(sessionId) {
    if (disposed) return null;
    const row = find(sessionId);
    if (!row || archived(sessionId)) return null;
    const agent = liveAgent(sessionId);
    // A selection being applied may still roll back. Its durable intermediate
    // model events are not proof of new work when reopening the conversation.
    if ((!isSelectingModel?.(sessionId) && (!matchesAgent(agent, row) || !sameConnection(row)))
      || agent?.session?.snapshotEvents(row.seq).some((event) => newUserWork(row, event))) {
      persist(sessionId, null);
      return null;
    }
    const alternatives = connections.list().connections.filter((candidate) =>
      candidate.provider === row.harness && candidate.id !== assigned(row)).map(({ id, name }) => ({ id, name }));
    // DSH does not run PandaCode's rate-limited team scheduler. A configured team
    // or outstanding worker batch alone cannot take responsibility for a retry.
    return { id: row.id, harness: row.harness, limitedAt: row.limitedAt, limitedUntil: row.limitedUntil,
      resumeAtReset: row.resumeAtReset, held: false, busy: locks.has(sessionId) || busy(sessionId), alternatives };
  }

  function assertCurrent(row, agent) {
    if (disposed || find(row.sessionId)?.id !== row.id || archived(row.sessionId)
      || !matchesAgent(agent, row) || !sameConnection(row)) throw fail('This limit no longer belongs to the selected conversation and connection.', true);
  }

  async function deliver(row, target) {
    const id = row.sessionId;
    if (locks.has(id)) throw fail('This recovery is already in progress.', true);
    locks.add(id);
    try {
      let agent = liveAgent(id);
      if (!agent) agent = (await ctx.get?.('sessionController')?.resolveAgent?.(id))?.agent;
      if (!agent) throw fail('The conversation is unavailable.', true);
      // Archiving during cold resolution suspends this recovery without cancelling the opt-in.
      if (archived(id)) return null;
      if (!get(id) || agent.session.snapshotEvents(row.seq).some((event) => newUserWork(row, event))) {
        if (find(id)?.id === row.id) persist(id, null);
        throw fail('The conversation has moved past this usage limit.', true);
      }
      assertCurrent(row, agent);
      const messageId = receiptId(row);
      if (agent.status !== 'idle' || busy(id)) throw fail('Wait for the current turn to finish.', true);
      let text = row.pending?.text ?? 'Continue where you left off.';
      let targetRevision = row.pending?.revision ?? null;
      if (target && !row.pending) {
        const next = connections.list().connections.find((candidate) => candidate.id === target && candidate.provider === row.harness);
        if (!next || next.id === row.connectionId) throw fail('Choose another named connection for this harness.');
        targetRevision = next.revision;
        const previous = connections.find(id, row.harness)?.name ?? 'the default ' + row.harness + ' setup';
        text = 'Continue where you left off. (Moved to the connection “' + next.name + '” because ' + previous + ' reached its usage limit.)';
      }
      if (!row.pending) {
        row = { ...row, resumeAtReset: false, pending: { target, revision: targetRevision, text } };
        persist(id, row);
      }
      await agent.runMaintenance(() => {
        assertCurrent(row, agent);
        if (target && assigned(row) !== target) {
          const choice = connections.list().connections.find((item) => item.id === target && item.provider === row.harness);
          if (!choice || choice.revision !== row.pending.revision) {
            persist(id, { ...row, pending: null });
            throw fail('The chosen connection has changed.', true);
          }
          connections.assign(id, target, isActive);
        }
        // Record the new epoch before submitting. On restart a completed switch
        // is recognized by its target without reassigning a second time.
        row = { ...row, connectionId: assigned(row), revision: assignment(row)?.revision ?? null, epoch: epoch(id) };
        persist(id, row);
        const inbox = agent.inbox;
        const pending = inbox.nextTurn.find((item) => item.id === messageId);
        if (pending) inbox.remove(messageId);
        const message = { id: messageId, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } };
        // followup latches a wake during maintenance. Move only our entry;
        // removing and reinserting the whole queue would publish user cancellations.
        agent.followup(message);
        const index = inbox.nextTurn.findIndex((item) => item.id === messageId);
        if (index > 0) {
          inbox.remove(messageId);
          inbox.prepend('next-turn', message);
        }
      });
      // Keep the intent until DSH durably logs the matching user message.
      // A cancelled/failed model turn after that point is never auto-replayed.
      return null;
    } finally {
      locks.delete(id);
      if (find(id)?.id === row.id) retryAfter.set(id, now() + RETRY_MS);
      else retryAfter.delete(id);
      schedule();
    }
  }

  async function act(sessionId, { id, action, connectionId, enabled }) {
    const row = find(sessionId);
    const snapshot = get(sessionId);
    if (!row || !snapshot || row.id !== id) throw fail('This usage limit is no longer current.', true);
    if (snapshot.busy) throw fail('Wait for the current turn to finish.', true);
    if (action === 'dismiss') { persist(sessionId, null); return null; }
    if (row.pending && (action !== 'continue' || row.pending.target !== null)) throw fail('This recovery is already in progress.', true);
    if (action === 'schedule') {
      if (typeof enabled !== 'boolean' || (enabled && !(row.limitedUntil > now()))) throw fail('A future reset time is required.');
      persist(sessionId, { ...row, resumeAtReset: enabled });
      return get(sessionId);
    }
    if (action === 'switch') {
      if ((row.limitedUntil && row.limitedUntil <= now()) || !snapshot.alternatives.some((item) => item.id === connectionId)) {
        throw fail('Choose an available alternative connection before the limit resets.');
      }
      return deliver(row, connectionId);
    }
    if (action === 'continue') return deliver(row, null);
    throw fail('Unknown usage limit action.');
  }

  function selectionCommitted(sessionId, model, previousEpoch) {
    const row = find(sessionId);
    if (!row || !model) return;
    if (!matchesModel(model, row)) {
      persist(sessionId, null);
    } else if (previousEpoch === row.epoch && !row.pending && !sameConnection(row)) {
      // A confirmed connection-only switch leaves the task's existing reset
      // time and opt-in intact, while recovery must use the new connection.
      const connection = assignment(row);
      persist(sessionId, { ...row, connectionId: connection?.id ?? null,
        revision: connection?.revision ?? null, epoch: epoch(sessionId) });
    }
  }

  function event(session, event) {
    if (!['user/message', 'model/selection'].includes(event?.type)) return;
    const row = find(session.id);
    if (!row || !(event.seq >= row.seq)) return;
    if (newUserWork(row, event)) persist(session.id, null);
    else if (event.type === 'model/selection') selectionCommitted(session.id, event.data);
  }

  schedule();
  return { get, act, record, event, selectionCommitted, isRecovering: id => locks.has(id),
    dispose() { disposed = true; clearTimeout(timer); } };
}
