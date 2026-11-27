/** Apply the source's local preferences to a child created by the host. */
export function configureFork({ controller, child, childId, choice, mode, connection, connections,
  store, sourceId, codex, sourceEpoch = connections?.contextEpoch?.(sourceId) ?? null }) {
  // The host copies the inbox events as part of its seed. Leave the child's
  // composer empty even if a pending item was present before the cut.
  child.inbox.clear();
  if (choice?.provider && choice?.model) {
    const { provider, model, reasoningEffort } = choice;
    controller.agents.selectForNextRequest(child, { provider, model,
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}) });
  }
  if (mode) child.session.append('sandbox/mode', { mode });
  if (connection) connections.assign(childId, connection.id);
  if (!codex) return;

  const records = new Map(Object.entries(store?.getSection('codexSettings') ?? {}));
  const previous = records.get(sourceId);
  if (!previous || (previous.connectionEpoch ?? null) !== sourceEpoch) return;
  const settings = {};
  for (const key of ['plan', 'fast']) if (typeof previous[key] === 'boolean') settings[key] = previous[key];
  const epoch = connections?.contextEpoch?.(childId);
  records.set(childId, epoch ? { ...settings, connectionEpoch: epoch } : settings);
  if (records.size > 5000) records.delete(records.keys().next().value);
  store.setSection('codexSettings', Object.fromEntries(records));
}
