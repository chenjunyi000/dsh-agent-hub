const conflict = message => Object.assign(new Error(message), { code: 'AGENT_HUB_CONFLICT' });

/** Let the host inbox wait for the native writer to finish before consuming a turn. */
export function createNativeConsole({ engine, terminal, resolveLaunch, beforeResume, prepareHarness }) {
  const sessions = new Set();
  const threads = new Set();

  async function start(sessionId, size, expectedHarness, expectedFresh) {
    const source = engine.nativeConsoleSource(sessionId);
    if (!source) throw conflict('当前配置下没有可续接的原生会话。请在主对话中完成一轮后重试。');
    if (expectedHarness && expectedHarness !== source.harness) throw conflict('会话的 CLI 已变更，请重新打开原生终端。');
    if (expectedFresh !== undefined && expectedFresh !== (source.fresh === true)) {
      throw conflict('会话的原生终端状态已变更，请重新打开。');
    }
    if (source.hasExtraArgs) throw conflict('此连接使用了额外启动参数，原生终端暂无法保证续接同一配置。');
    const { agent, scope, threadKey } = source;
    if (engine.isActive?.(sessionId) || agent.status !== 'idle' || typeof agent.runMaintenance !== 'function'
      || sessions.has(sessionId) || threads.has(threadKey)) {
      throw conflict('请等当前回合或原生终端结束。');
    }
    sessions.add(sessionId);
    threads.add(threadKey);
    const ready = Promise.withResolvers();
    const release = () => {
      sessions.delete(sessionId);
      threads.delete(threadKey);
    };
    let maintenance;
    try {
      maintenance = agent.runMaintenance(async signal => {
        const currentScope = () => {
          if (signal?.aborted) return null;
          const current = engine.nativeConsoleSource(sessionId);
          return current?.scope.nativeKey === scope.nativeKey && current.agent === agent ? current.scope : null;
        };
        const assertCurrent = () => {
          if (!currentScope()) throw conflict('会话设置已变更，请重新打开原生终端。');
        };
        const launch = await resolveLaunch(source.launch);
        assertCurrent();
        if (source.readGoal) {
          const blocked = await beforeResume?.(sessionId, signal);
          if (blocked) throw conflict(blocked);
          assertCurrent();
          const answer = await source.readGoal();
          assertCurrent();
          if (!answer.ok) throw conflict(answer.error || '无法核对 Codex 目标状态。');
          if (answer.goal?.status === 'active') throw conflict('请暂停正在运行的 Codex 目标，再打开原生终端。');
        }
        const closeHarness = await prepareHarness?.(source, launch, signal, assertCurrent);
        try {
          assertCurrent();
          const opened = await terminal.startHarness(scope, size, currentScope, launch);
          const close = () => { void terminal.close(scope, opened.terminal.id).catch(() => {}); };
          signal?.addEventListener('abort', close, { once: true });
          try {
            if (signal?.aborted) close();
            else ready.resolve(opened.terminal);
            await opened.done;
            if (signal?.aborted) ready.reject(conflict('原生终端已取消。'));
          } finally {
            signal?.removeEventListener('abort', close);
          }
        } finally {
          await closeHarness?.();
        }
      });
    } catch {
      release();
      throw conflict('会话正在执行其他操作，请稍后重试。');
    }
    void maintenance.then(release, error => {
      release();
      ready.reject(error);
    });
    return ready.promise;
  }

  return { start, isActive: sessionId => sessions.has(sessionId) };
}
