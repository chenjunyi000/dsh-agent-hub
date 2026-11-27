import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { createBoardRunArgv, inspectBoardRunScript } from './board-run-script.js';
import { inspectBoardTerminalActivity, terminalActivityResult } from './board-terminal-activity.js';
import { taskProjectPathKey } from './tasks.js';

const MAX_TERMINALS = 24;
const MAX_SCOPE_TERMINALS = 6;
const BUFFER_BYTES = 256 * 1024;
const OUTPUT_UNITS = 32 * 1024;
const INPUT_BYTES = 8 * 1024;
const MAX_PENDING_OPS = 24;
const SCOPE_CHECK_MS = 1000;

const invalid = message => Object.assign(new Error(message), { code: 'AGENT_HUB_INVALID' });
const conflict = message => Object.assign(new Error(message), { code: 'AGENT_HUB_CONFLICT' });
const missing = () => Object.assign(new Error('终端不存在。'), { code: 'AGENT_HUB_NOT_FOUND' });

function dimensions({ cols, rows }) {
  if (!Number.isSafeInteger(cols) || !Number.isSafeInteger(rows) || cols < 2 || cols > 500 || rows < 1 || rows > 300) {
    throw invalid('终端尺寸无效。');
  }
  return { cols, rows };
}

function ownerKey(owner) {
  const taskId = typeof owner === 'string' ? owner : owner?.taskId;
  if (taskId) return 'task:' + taskId;
  const projectKey = taskProjectPathKey(owner?.projectPath);
  return projectKey ? 'project:' + JSON.stringify([projectKey, owner.worktreeId ?? null]) : '';
}

function isLowSurrogate(value, at) {
  const unit = value.charCodeAt(at);
  return unit >= 0xdc00 && unit <= 0xdfff;
}

function snapshot(record) {
  return { id: record.id, title: record.title, cwd: record.cwd, status: record.status, exitCode: record.exitCode,
    ...(record.kind === 'run' ? { kind: 'run' } : {}) };
}

function replaySnapshot(record) {
  return { ...snapshot(record), replayUntil: record.cursor };
}

function sameCheckout(a, b) {
  return Boolean(a && b && a.worktreeId === b.worktreeId
    && taskProjectPathKey(a.cwd) === taskProjectPathKey(b.cwd));
}

function currentScope(scope, key, resolveScope) {
  try {
    const live = resolveScope();
    return ownerKey(live) === key && sameCheckout(live, scope);
  } catch { return false; }
}

const scopeLabel = scope => scope?.projectPath ? '项目' : '任务';
const scopeChanged = scope => conflict(scopeLabel(scope) + '工作树已变更，请重新打开终端。');

/** Board PTYs live in the host, with one bounded replay buffer per lease. */
export function createBoardTerminal({ subprocess } = {}) {
  const records = new Map();
  const runStarts = new Map();
  let scopeTimer = null;
  let disposed = false;
  let disposing;

  function append(record, text) {
    if (!text || record.closing) return;
    record.cursor += text.length;
    record.output += text;
    if (Buffer.byteLength(record.output) <= BUFFER_BYTES) return;
    const bytes = Buffer.from(record.output);
    let first = bytes.length - BUFFER_BYTES;
    while ((bytes[first] & 0xc0) === 0x80) first += 1;
    record.output = bytes.toString('utf8', first);
  }

  function current(record) {
    return currentScope(record.scope, record.ownerKey, record.resolveScope);
  }

  function closeRecord(record) {
    if (record.closing) return record.closing;
    record.controller.abort();
    record.closing = (async () => {
      await record.startup.catch(() => {});
      try { await record.handle?.terminate(); } finally {
        record.detach?.();
        records.delete(record.id);
        if (!records.size && scopeTimer) {
          clearInterval(scopeTimer);
          scopeTimer = null;
        }
      }
    })();
    return record.closing;
  }

  function reconcile(owner) {
    const key = ownerKey(owner);
    for (const record of records.values()) {
      if ((owner === undefined || key === record.ownerKey) && !current(record)) {
        void closeRecord(record).catch(() => {});
      }
    }
  }

  async function attachHandle(record, service, size) {
    const signal = record.controller.signal;
    const root = await realpath(record.scope.cwd).catch(() => null);
    if (!root || !(await stat(root).catch(() => null))?.isDirectory()) throw invalid(scopeLabel(record.scope) + '工作区不可用。');
    let argv;
    if (record.kind === 'run') {
      argv = await createBoardRunArgv(root, service, signal);
    } else {
      const environment = await service.terminalEnvironment(signal);
      const defaultShell = environment.defaultShell || (environment.platform === 'windows' ? 'cmd.exe' : '/bin/sh');
      const shell = await service.resolveExecutable(defaultShell, undefined, signal);
      record.shellNames = [shell, await realpath(shell).catch(() => shell)];
      argv = [shell];
    }
    signal.throwIfAborted();
    if (!current(record)) throw scopeChanged(record.scope);
    const handle = await service.spawnTerminal({ argv, cwd: root, ...size, terminalType: 'xterm-256color', graceMs: 1500, signal });
    record.handle = handle;
    const decoder = new StringDecoder('utf8');
    const onData = chunk => append(record, typeof chunk === 'string' ? chunk : decoder.write(chunk));
    const onEnd = () => {
      if (ended) return;
      append(record, decoder.end());
      ended = true;
      settle();
    };
    let ended = handle.output.readableEnded;
    let outcome;
    function settle() {
      if (!ended || !outcome || record.status !== 'running') return;
      record.exitCode = Number.isInteger(outcome.exitCode) ? outcome.exitCode : null;
      record.status = outcome.failed ? 'failed' : 'exited';
    }
    const onError = () => {
      ended = true;
      outcome = { failed: true };
      settle();
    };
    handle.output.on('data', onData);
    handle.output.once('end', onEnd);
    handle.output.once('close', onEnd);
    handle.output.once('error', onError);
    record.detach = () => {
      handle.output.off('data', onData);
      handle.output.off('end', onEnd);
      handle.output.off('close', onEnd);
      handle.output.off('error', onError);
    };
    Promise.resolve(handle.done).then(result => {
      outcome = result ?? {};
      settle();
    }, onError);
  }

  function recordFor(owner, id) {
    const record = records.get(id);
    if (!record || record.ownerKey !== ownerKey(owner) || record.closing) throw missing();
    if (!current(record)) {
      void closeRecord(record).catch(() => {});
      throw scopeChanged(record.scope);
    }
    return record;
  }

  function operate(record, callback) {
    if (record.pending >= MAX_PENDING_OPS) throw conflict('终端输入处理过快，请稍后重试。');
    record.pending += 1;
    const next = record.queue.then(async () => {
      if (record.closing || !current(record) || record.status !== 'running' || !record.handle) {
        throw conflict('终端已关闭或' + scopeLabel(record.scope) + '工作树已变更。');
      }
      try { await callback(record.handle); }
      catch { throw conflict('终端无法完成此操作。'); }
    }).finally(() => { record.pending -= 1; });
    record.queue = next.catch(() => {});
    return next;
  }

  function validateScope(scope, resolveScope) {
    const key = ownerKey(scope);
    if (disposed || !key || !taskProjectPathKey(scope?.cwd) || typeof resolveScope !== 'function') throw invalid(scopeLabel(scope) + '工作区不可用。');
    return key;
  }

  async function startRecord(scope, size, resolveScope, kind) {
    const key = validateScope(scope, resolveScope);
    const service = subprocess?.();
    if (typeof service?.spawnTerminal !== 'function' || typeof service.terminalEnvironment !== 'function'
      || typeof service.resolveExecutable !== 'function') throw invalid('当前宿主没有可用的终端服务。');
    const actualSize = dimensions(size);
    reconcile(scope);
    const own = [...records.values()].filter(record => record.ownerKey === key);
    if (own.length >= MAX_SCOPE_TERMINALS || records.size >= MAX_TERMINALS) {
      throw conflict('终端数量已达上限，请先关闭不用的终端。');
    }
    const titles = new Set(own.map(record => record.title));
    let number = 1;
    while (titles.has('终端 ' + number)) number += 1;
    const record = {
      id: randomUUID(), scope, resolveScope, ownerKey: key, kind, title: kind === 'run' ? '运行' : '终端 ' + number,
      cwd: scope.cwd, status: 'running', exitCode: null,
      output: '', cursor: 0, controller: new AbortController(), queue: Promise.resolve(), pending: 0,
    };
    records.set(record.id, record);
    record.startup = attachHandle(record, service, actualSize);
    if (!scopeTimer) {
      scopeTimer = setInterval(reconcile, SCOPE_CHECK_MS);
      scopeTimer.unref?.();
    }
    try {
      await record.startup;
      if (record.closing || !current(record)) throw scopeChanged(scope);
      return snapshot(record);
    } catch (error) {
      await closeRecord(record).catch(() => {});
      if (error?.code?.startsWith('AGENT_HUB_')) throw error;
      if (kind === 'run') throw invalid('无法在工作区启动运行脚本。');
      throw invalid('无法启动' + scopeLabel(scope) + '终端。');
    }
  }

  return {
    start: (scope, size, resolveScope) => startRecord(scope, size, resolveScope),
    async inspectRunScript(scope, resolveScope) {
      const key = validateScope(scope, resolveScope);
      const script = await inspectBoardRunScript(scope.cwd);
      if (!currentScope(scope, key, resolveScope)) throw scopeChanged(scope);
      return script;
    },
    async runPreview(owner, id, service) {
      const record = recordFor(owner, id);
      if (record.kind !== 'run') throw missing();
      const isCurrent = () => records.get(id) === record && !record.closing && current(record);
      const script = await inspectBoardRunScript(record.cwd);
      if (!isCurrent()) throw scopeChanged(record.scope);
      if (!script) return null;
      const url = await service.prepare(record.cwd, script, isCurrent, record.id);
      if (!isCurrent()) throw scopeChanged(record.scope);
      return url;
    },
    async startRun(scope, size, resolveScope) {
      const key = validateScope(scope, resolveScope);
      dimensions(size);
      const pending = runStarts.get(key);
      if (pending && sameCheckout(pending.scope, scope)) {
        const terminal = await pending.promise;
        if (!currentScope(scope, key, resolveScope)) throw scopeChanged(scope);
        return replaySnapshot(recordFor(scope, terminal.id));
      }
      const entry = { scope };
      entry.promise = (async () => {
        if (pending) await pending.promise.catch(() => {});
        if (disposed || !currentScope(scope, key, resolveScope)) throw scopeChanged(scope);
        const previous = [...records.values()].find(record => record.ownerKey === key && record.kind === 'run');
        if (previous) {
          if (!previous.closing && current(previous) && previous.status === 'running' && previous.handle?.running !== false) {
            return replaySnapshot(previous);
          }
          await closeRecord(previous);
        }
        if (!currentScope(scope, key, resolveScope)) throw scopeChanged(scope);
        return startRecord(scope, size, resolveScope, 'run');
      })();
      runStarts.set(key, entry);
      try { return await entry.promise; }
      finally { if (runStarts.get(key) === entry) runStarts.delete(key); }
    },
    list(owner) {
      const key = ownerKey(owner);
      reconcile(owner);
      return [...records.values()].filter(record => record.ownerKey === key && record.handle && !record.closing)
        .map(replaySnapshot);
    },
    openCount() {
      return [...records.values()].filter(record => record.handle && !record.closing && current(record)).length;
    },
    read(owner, id, after) {
      if (!Number.isSafeInteger(after) || after < 0) throw invalid('终端输出位置无效。');
      const record = recordFor(owner, id);
      const start = record.cursor - record.output.length;
      const reset = after < start || after > record.cursor || isLowSurrogate(record.output, after - start);
      const first = reset ? 0 : after - start;
      let end = Math.min(record.output.length, first + OUTPUT_UNITS);
      if (isLowSurrogate(record.output, end)) end -= 1;
      return { output: record.output.slice(first, end), cursor: start + end, reset, more: end < record.output.length, terminal: snapshot(record) };
    },
    input(owner, id, data) {
      if (typeof data !== 'string' || !data || Buffer.byteLength(data) > INPUT_BYTES) throw invalid('终端输入过长或为空。');
      return operate(recordFor(owner, id), handle => handle.write(data));
    },
    resize(owner, id, size) {
      const { cols, rows } = dimensions(size);
      return operate(recordFor(owner, id), handle => handle.resize(cols, rows));
    },
    async activity(owner, id) {
      const record = recordFor(owner, id);
      if (record.status !== 'running' || record.handle?.running === false) return terminalActivityResult('idle');
      if (record.kind === 'run') return terminalActivityResult('busy', ['pandacode-run.sh']);
      record.activityPending ??= inspectBoardTerminalActivity(record.handle, record.shellNames)
        .finally(() => { record.activityPending = undefined; });
      const activity = await record.activityPending;
      recordFor(owner, id);
      return record.status !== 'running' || record.handle?.running === false ? terminalActivityResult('idle') : activity;
    },
    async close(owner, id) {
      const record = records.get(id);
      if (!record || record.ownerKey !== ownerKey(owner)) return false;
      await closeRecord(record);
      return true;
    },
    reconcile,
    dispose() {
      if (disposing) return disposing;
      disposed = true;
      disposing = Promise.allSettled([...records.values()].map(closeRecord)).then(() => {});
      return disposing;
    },
  };
}
