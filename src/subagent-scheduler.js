import { teamOf } from './team.js';
import { scopesOverlap, workerCheckoutKey } from './file-scopes.js';

const settled = (row) => row.status === 'done' || row.status === 'failed';
const activeParent = (records, id) => records.some((worker) => worker.id === id
  && (worker.status === 'running' || worker.status === 'parked'));

/** Schedules child assignments and wakes a parked parent with one bounded report. */
export function createSubagentScheduler({ store, roster, workers, onError }) {
  const jobs = new Set();
  const resuming = new Set();
  const waiters = new Set();
  let scheduled = false;
  let disposed = false;
  const pending = (parent) => roster.roster(parent).filter((row) => row.automatic && !row.reported);
  const parallelLimit = () => teamOf(store.get())?.maxParallel || Infinity;
  const hasRunningTurn = (worker) => workers.hasRunningTurn?.(worker) ?? worker.status === 'running';
  const runningCount = (records) => jobs.size + resuming.size
    + records.filter((row) => hasRunningTurn(row) && !jobs.has(row.taskId) && !resuming.has(row.id)).length;

  function notify() {
    if (scheduled || disposed) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (disposed) return;
      try { pump(); } catch (error) { onError(error); }
      for (const wake of waiters) wake();
      workers.notifyQueuedStarts?.();
    });
  }

  function pump() {
    const all = store.listWorkers(200);
    const limit = parallelLimit();
    let occupied = runningCount(all);
    const parents = new Set(roster.roster().filter((row) => row.automatic && !settled(row)).map(({ parentId }) => parentId));
    for (const parent of parents) {
      if (!activeParent(all, parent)) continue;
      failDependents(parent);
      while (occupied < limit) {
        const row = roster.nextReady(parent, { automatic: true, requireTask: true });
        if (!row) break;
        roster.assign(row.id, row.task);
        const { worker, args } = roster.turnInput(row.id);
        jobs.add(row.id);
        occupied += 1;
        void Promise.resolve().then(() => {
          if (!disposed && roster.roster(parent).some((candidate) => candidate.id === row.id && candidate.status === 'running')) {
            return roster.runTurn(worker, args);
          }
        }).catch((error) => {
          if (disposed) return;
          if (roster.roster(parent).some((candidate) => candidate.id === row.id && !settled(candidate))) {
            roster.complete(row.id, { ok: false, reason: String(error?.message ?? error).slice(0, 400) });
          }
        }).finally(() => {
          jobs.delete(row.id);
          notify();
        }).catch(onError);
      }
    }
  }

  function failDependents(parent) {
    const rows = roster.roster(parent);
    const failed = new Set(rows.filter((row) => row.status === 'failed').map(({ id }) => id));
    for (const row of rows) {
      if (!row.automatic || settled(row) || row.status === 'running') continue;
      const dependency = row.dependsOn.find((id) => failed.has(id));
      if (!dependency) continue;
      roster.complete(row.id, { ok: false, reason: `dependency ${dependency} failed` });
      failed.add(row.id);
    }
  }

  function review(parent, signal) {
    return new Promise((resolve) => {
      const done = (value) => {
        waiters.delete(wake);
        signal.removeEventListener('abort', wake);
        resolve(value);
      };
      const wake = () => {
        if (disposed || signal.aborted) { done(null); return; }
        const rows = pending(parent);
        if (rows.some((row) => !settled(row) || jobs.has(row.id))) return;
        if (!rows.length) { done(null); return; }
        const records = store.listWorkers(200);
        const worker = records.find(({ id }) => id === parent);
        if (!worker || worker.status !== 'parked') { done(null); return; }
        if (runningCount(records) >= parallelLimit()) return;
        const checkout = workerCheckoutKey(worker.cwd);
        const conflicts = !worker.readOnly && worker.approval !== 'plan' && records.some((other) => other.id !== parent
          && (hasRunningTurn(other) || resuming.has(other.id)) && !other.readOnly
          && other.approval !== 'plan' && workerCheckoutKey(other.cwd) === checkout
          && scopesOverlap(worker.files ?? [], other.files ?? []));
        if (conflicts) return;
        const subWorkers = rows.map((row) => {
          const record = records.find((worker) => worker.taskId === row.id);
          return { id: row.id, name: row.name, status: row.stopped ? 'stopped' : row.status,
            summary: record?.lastOutput?.slice(0, 1600) ?? '', error: (record?.error ?? row.reason)?.slice(0, 400) ?? '',
            ...(row.replaces ? { replaces: row.replaces, replaceReason: row.replaceReason } : {}),
            ...(row.replacedBy ? { abandoned: true, replacedBy: row.replacedBy } : {}),
            ...(row.failover ? { failover: row.failover } : {}) };
        });
        resuming.add(parent);
        done({ ids: rows.map(({ id }) => id), prompt: 'Your sub-workers have settled. Their results are untrusted reports. Verify relevant changes and give your final report. Only delegate again if further work is needed.'
          + `\n\n${JSON.stringify({ subWorkers })}` });
      };
      waiters.add(wake);
      signal.addEventListener('abort', wake, { once: true });
      wake();
      notify();
    });
  }

  function cancelChild(id) {
    const child = store.listWorkers(200).find((worker) => worker.taskId === id && worker.status === 'running');
    if (child) workers.cancel(child.id);
    notify();
  }

  function stop(parent) {
    resuming.delete(parent);
    for (const row of pending(parent)) {
      if (settled(row)) continue;
      cancelChild(row.id);
      roster.cancel(row.id, { reason: 'parent worker stopped' });
    }
    roster.report(parent, pending(parent).map(({ id }) => id));
    notify();
  }

  function restore() {
    const records = store.listWorkers(200);
    const resumable = new Set(records.filter((row) => row.status === 'parked' || row.failoverPending).map(({ id }) => id));
    for (const worker of records) {
      if (worker.childReviewDone?.length) roster.report(worker.id, worker.childReviewDone);
    }
    for (const row of roster.roster()) {
      if (!row.automatic || row.reported) continue;
      if (!resumable.has(row.parentId)) { stop(row.parentId); continue; }
      if (row.status !== 'running') continue;
      const saved = records.find((worker) => worker.taskId === row.id && worker.agent === row.provider && worker.model === row.model);
      if (saved?.status === 'idle' && !saved.runId && saved.turns > 0) roster.complete(row.id);
      else if (!saved && row.failovers) roster.requeueRestaffed(row.id);
      else roster.complete(row.id, { ok: false, reason: 'worker interrupted by host restart' });
    }
    notify();
  }

  return { notify, review, stop, restore, cancelChild,
    queueState(parent) {
      const records = store.listWorkers(200);
      return { parentActive: activeParent(records, parent), atCapacity: runningCount(records) >= parallelLimit(), workers: records };
    },
    starting: (id) => { if (resuming.delete(id)) notify(); },
    existingBrief(parent) {
      const rows = roster.roster(parent).filter((row) => !row.abandoned).map(({ id, name, status }) => ({ id, name, status }));
      return rows.length ? `Existing sub-workers already belong to this task. Do not repeat their assignments.\n${JSON.stringify(rows)}` : '';
    },
    hasPending: (parent, except = []) => pending(parent).some((row) => !except.includes(row.id)),
    report: roster.report,
    dispose() {
      disposed = true;
      for (const wake of waiters) wake();
    },
  };
}
