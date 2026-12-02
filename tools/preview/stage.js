/**
 * The preview stage: a browser React, the plugin exactly as DSH's ModuleLoader
 * receives it, and one scene chosen by the URL. See serve.mjs for the URLs.
 *
 * What is real here: the plugin's components, its stylesheet, the host's theme
 * tokens and the plugin's own HTTP routes. What is stand-in: the conversation
 * chrome around the composer and the host's session model directory, which the
 * fake below imitates (provider groups, a saved selection, an in-flight state).
 */
(async () => {
  const params = new URLSearchParams(location.search);
  window.__log = [];
  document.body.toggleAttribute('data-ds-dark-theme', params.get('theme') !== 'light');
  const note = (text) => {
    const element = document.getElementById('shell-note');
    if (element) element.textContent = text;
  };
  try {
    await main(params, note);
  } catch (error) {
    note(`preview failed: ${error?.message ?? error}`);
    console.error(error);
  }
})();

async function main(params, note) {
  const scene = params.get('scene') ?? 'composer';
  const text = async (url) => {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
    return response.text();
  };

  // React's CommonJS files, evaluated as CommonJS with a four-module resolver.
  const [reactSource, domSource, domClientSource, schedulerSource] = await Promise.all([
    text('/vendor/react.js'), text('/vendor/react-dom.js'), text('/vendor/react-dom-client.js'), text('/vendor/scheduler.js'),
  ]);
  const sources = { react: reactSource, 'react-dom': domSource, 'react-dom/client': domClientSource, scheduler: schedulerSource };
  const modules = new Map();
  const load = (id) => {
    if (modules.has(id)) return modules.get(id).exports;
    if (!Object.hasOwn(sources, id)) throw new Error(`the preview has no module "${id}"`);
    const module = { exports: {} };
    modules.set(id, module);
    new Function('module', 'exports', 'require', 'process', sources[id])(module, module.exports, load, { env: { NODE_ENV: 'production' } });
    return module.exports;
  };
  const React = load('react');
  const { createRoot } = load('react-dom/client');
  const h = React.createElement;

  // The plugin, through the same loader contract DSH offers it.
  let plugin = null;
  window.__ModuleLoader__ = { load: (config) => { plugin = config; } };
  await new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = '/client/client.js';
    script.onload = resolve;
    script.onerror = () => reject(new Error('could not load /client/client.js'));
    document.head.appendChild(script);
  });
  if (!plugin) throw new Error('the client did not register with the ModuleLoader');
  const api = plugin.factory((name) => {
    if (name === 'react') return React;
    throw new Error(`the client required "${name}", which the preview does not provide`);
  });
  // Installs the stylesheet. This context has no slots, so nothing else registers.
  api.apply({});
  const probe = window.__probe;
  if (!probe) throw new Error('serve.mjs exposed no components; check PROBE_NAMES');

  const shell = document.getElementById('shell');
  shell.hidden = false;
  if (scene === 'project-search') {
    renderProjectSearch();
    note('文件');
    return;
  }

  // ---- the host's session model directory (stand-in for ctx.modelDirectories) ----
  const directory = createSessionDirectory({
    refuse: params.get('refuse') ?? '',
    slow: Number(params.get('slow') ?? 300),
    model: params.get('model') ?? '',
  });
  // What `apply` resolves once the host's services are there: any surface opened
  // inside a session reaches the conversation's models through this.
  probe.hostServices.conversationFor = (sessionId) => (sessionId === 'sess-preview'
    ? { available: true, directory: directory.store, load: () => { void directory.load(); }, select: (selection) => directory.select(selection) }
    : { available: false, directory: { subscribe: () => () => {}, getSnapshot: () => null }, load: () => {}, select: async () => undefined });
  // The preview stands inside one session, the way the composer slots do.
  const sessionProps = { sessionId: 'sess-preview' };
  if (params.has('model') || params.has('tree') || params.has('returns') || params.has('team')) {
    installPreviewApiFixture({ directory, sessionId: sessionProps.sessionId });
  }

  // The conversation underneath the composer: only so the composer sits where it does in DSH.
  if (scene === 'settings') {
    document.querySelector('.composer-wrap').remove();
    renderSettings();
  } else {
    if (scene !== 'composer') renderThread(`scene: ${scene}`);
    renderComposer();
  }

  function renderThread(label) {
    document.getElementById('host-main').innerHTML = `
      <div class="shell-thread">
        <div class="msg msg-user"><div class="bubble">把登录页的表单校验补上测试</div></div>
        <div class="msg"><div class="msg-agent">${label}</div></div>
      </div>`;
  }

  function renderProjectSearch() {
    document.querySelector('.composer-wrap').remove();
    const host = document.getElementById('host-main');
    host.replaceChildren(document.getElementById('project-search-scene').content.cloneNode(true));
    const status = document.getElementById('project-search-open-file');
    const corner = document.getElementById('host-header-corner');
    const { flushSync } = load('react-dom');
    const root = createRoot(corner);
    flushSync(() => root.render(h(probe.ProjectContentSearchAction, {
      sessionId: 'sess-preview-project-search',
      openFile(sessionId, address, line) {
        window.__log.push({ openFile: { sessionId, address, line } });
        const prefix = `dsh-resource://file/session/${encodeURIComponent(sessionId)}/`;
        const file = decodeURIComponent(address.slice(prefix.length));
        status.textContent = line === null ? `已定位 ${file}` : `已定位 ${file} 第 ${line} 行`;
        status.hidden = false;
      },
    })));
    corner.querySelector('button').click();
  }

  function renderComposer() {
    // The header corner is the host's own slot for the team status action.
    createRoot(document.getElementById('host-header-corner')).render(h(probe.TeamAction, sessionProps));
    // `conversation.input.right`: the team control. With the model seat owned it
    // drops its CLI button, exactly as it does once apply() took the seat.
    if (!params.has('fallback')) probe.seatStore.set(true);
    createRoot(document.getElementById('host-composer-right')).render(h(probe.ComposerControls, sessionProps));
    // `conversation.input.model`: the seat, with the face apply() injects per session.
    createRoot(document.getElementById('host-composer-model')).render(h(probe.ComposerModelSeat, {
      ...sessionProps,
      locked: params.has('locked'),
      available: !params.has('subagent'),
      directory: directory.store,
      load: () => { void directory.load(); },
      select: (selection) => directory.select(selection),
    }));
    if (params.has('compact')) document.getElementById('host-composer-row').setAttribute('data-model-compact', '');
    if (params.has('narrow')) document.querySelector('.composer-card').style.maxWidth = '430px';
    if (scene === 'card') {
      setTimeout(() => document.querySelector('.ah-trigger')?.click(), 400);
    }
    if (scene === 'team') {
      setTimeout(() => {
        document.querySelector('.ah-team-btn')?.click();
        if (params.has('tree')) {
          let attempts = 0;
          const openTree = () => {
            const architect = document.querySelector('.ah-architect');
            if (architect && !architect.disabled) { architect.click(); return; }
            if (attempts++ < 30) setTimeout(openTree, 100);
          };
          setTimeout(openTree, 100);
        }
      }, 600);
    }
    if (params.has('picker')) {
      setTimeout(() => document.querySelector('#host-composer-model .ah-model-trigger')?.click(), 500);
      if (params.has('settings')) {
        let attempts = 0;
        const openSettings = () => {
          const button = document.querySelector('.ah-picker-composer-settings-toggle');
          if (button) { button.click(); return; }
          if (attempts++ < 40) setTimeout(openSettings, 100);
        };
        setTimeout(openSettings, 700);
      }
    }
  }

  async function renderSettings() {
    const tabs = ['framework', 'providers', 'teams', 'routing'];
    const wanted = tabs.indexOf(params.get('tab') ?? 'framework');
    document.getElementById('host-main').innerHTML = `
      <div class="plate">
        <nav class="plate-nav">
          <span>通用</span><span>外观</span><span class="on">智能体</span><span>模型</span><span>插件</span>
        </nav>
        <div class="plate-body" id="plate-body"></div>
      </div>`;
    createRoot(document.getElementById('plate-body')).render(h(probe.SettingsPage));
    if (wanted > 0) {
      // The page opens on its first tab; pick the wanted one once it is on screen.
      for (let attempt = 0; attempt < 40; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const tab = document.querySelectorAll('.ah-tab')[wanted];
        if (tab) { tab.click(); break; }
      }
    }
  }

  // Other surfaces render through the composer's own entry points, so they get
  // the data the same way: scene=team opens the team popover, scene=board the board.
  if (scene === 'board' || scene === 'architect') {
    document.querySelector('.composer-wrap').remove();
    const host = document.getElementById('host-main');
    if (scene === 'board') {
      host.innerHTML = '<div id="surface"></div>';
      function BoardPreview() {
        const overview = probe.useOverview();
        return h(probe.ProjectBoard, { overview, onClose: () => {} });
      }
      createRoot(document.getElementById('surface')).render(h(BoardPreview));
    } else {
      host.innerHTML = '<div id="surface" style="padding:24px"></div>';
      createRoot(document.getElementById('surface')).render(h(probe.ArchitectPanel, { overview: await fetchOverview() }));
    }
  }

  async function fetchOverview() {
    const response = await fetch('/plugin/dsh-agent-deck/overview');
    const data = await response.json();
    window.__overview = data;
    return { data, loading: false, error: response.ok ? '' : `HTTP ${response.status}`, reload: async () => {} };
  }

  note(`${scene}${directory.refuse ? ` · refuse=${directory.refuse}` : ''}`);
}

/** The host's session model directory as ui-model-selection's store shows it. */
function createSessionDirectory({ refuse = '', slow = 300, model = '' } = {}) {
  const effort = (id, name, description = `${name} reasoning`) => ({ id, name, description });
  const levels = () => [effort('low', 'Low'), effort('high', 'High')];
  const codexModels = [
    { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', reasoning: { efforts: [effort('low', 'Low'), effort('medium', 'Medium'), effort('high', 'High')], defaultEffort: 'high' } },
  ];
  const piModels = [
    { id: 'local', name: 'Local Pi model', reasoning: { efforts: levels(), defaultEffort: 'high' } },
  ];
  const groups = [
    { id: 'deepseek-account', name: 'deepseek-account', models: [
      { id: 'deepseek-v4.1-pro', name: 'DeepSeek V4.1 Pro', description: '旗舰', reasoning: { efforts: [...levels(), effort('max', 'Max')], defaultEffort: 'high' } },
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', reasoning: { efforts: levels(), defaultEffort: 'high' } },
    ] },
    { id: 'relay-9op', name: '9op', models: [
      { id: '9op-deepseek-v4.1-flash', name: '9op-DeepSeek V4.1 Flash', reasoning: { efforts: levels(), defaultEffort: 'high' } },
      { id: '9op-kimi-k2', name: '9op-Kimi K2', reasoning: { efforts: [] } },
      { id: '9op-glm-5.3', name: '9op-GLM-5.3', reasoning: { efforts: [effort('minimal', 'Minimal'), effort('low', 'Low'), effort('medium', 'Medium'), effort('high', 'High')], defaultEffort: 'medium' } },
    ] },
    { id: 'api-key', name: 'DeepSeek API Key', models: [
      { id: 'deepseek-chat', name: 'deepseek-chat', reasoning: { efforts: levels() } },
      { id: 'deepseek-reasoner', name: 'deepseek-reasoner', reasoning: { efforts: [] } },
    ] },
    // A harness the session engine registered as a provider route (src/engine.js
    // `ENGINE_PROVIDER_PREFIX`): the backend names the group after the harness and
    // lists its discovered models, with the levels its argv can carry and no default.
    { id: 'agent-hub:claude', name: 'Claude Code', models: [
      { id: 'opus', name: 'Claude Opus 5', description: 'Most capable', reasoning: { efforts: [effort('low', 'low'), effort('medium', 'medium'), effort('high', 'high')] } },
      { id: 'sonnet', name: 'Claude Sonnet 5', reasoning: { efforts: [effort('low', 'low'), effort('high', 'high')] } },
    ] },
    { id: 'agent-hub:codex', name: 'Codex', models: codexModels },
    { id: 'agent-hub:pi', name: 'Pi', models: piModels },
  ];
  const current = model === 'codex'
    ? { provider: 'agent-hub:codex', model: 'gpt-6.2-sol', reasoningEffort: 'high' }
    : model === 'pi'
      ? { provider: 'agent-hub:pi', model: 'local', reasoningEffort: 'high' }
      : { provider: 'relay-9op', model: '9op-deepseek-v4.1-flash', reasoningEffort: 'high' };
  let snapshot = {
    current,
    routable: true,
    groups,
    failures: [],
    status: 'ready',
    pending: null,
    error: null,
  };
  const listeners = new Set();
  const publish = (patch) => {
    snapshot = { ...snapshot, ...patch };
    for (const listener of [...listeners]) listener();
  };
  return {
    refuse,
    store: {
      subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
      getSnapshot: () => snapshot,
    },
    load: async () => {
      publish({ status: 'loading' });
      await new Promise((resolve) => setTimeout(resolve, 250));
      publish({ status: 'ready' });
    },
    select: async (selection) => {
      window.__log.push({ select: selection });
      publish({ status: 'selecting', pending: selection, error: null });
      await new Promise((resolve) => setTimeout(resolve, slow));
      if (refuse) {
        publish({ status: 'error', pending: null, error: `${refuse}: refused by the preview` });
        return { ok: false, error: { code: refuse, message: 'refused by the preview' } };
      }
      publish({ status: 'ready', pending: null, error: null, current: { ...selection } });
      return { ok: true };
    },
  };
}

/**
 * All plugin API traffic in the browser preview stays in this fixture. The
 * project-content-search route is the sole pass-through: serve.mjs gives it a
 * private temporary root and never starts the general backend for it.
 */
function installPreviewApiFixture({ directory, sessionId }) {
  const originalFetch = window.fetch.bind(window);
  const prefix = '/plugin/dsh-agent-deck/';
  const returnMode = new URLSearchParams(location.search).get('returns');
  const fixtureNow = Date.UTC(2026, 10, 30, 8, 30);
  // The persisted team card this session would own (`?team=...` picks its state,
  // so the same fixture can show the controls each state offers).
  const teamStatusParam = new URLSearchParams(location.search).get('team');
  const teamScope = 'team:preview/lead:preview';
  const teamStatus = ['running', 'waiting', 'paused', 'completed', 'failed'].includes(teamStatusParam)
    ? teamStatusParam
    : 'running';
  let team = {
    scope: teamScope,
    status: teamStatus,
    round: 2,
    generation: 1,
    dispatchRevision: 5,
    reviewedRevision: 3,
    updatedAt: fixtureNow,
    summary: '两名 worker 已结算，一名在运行',
    // A failed team states why it failed inside its control row; the same text
    // would otherwise be hidden behind the summary line.
    error: teamStatus === 'failed' ? '架构师回合未取到模型目录：本地预览没有可用的 Codex 会话。' : null,
  };
  // Scoped notes for that team. The `global` blackboard keeps one note that a
  // team-scoped panel must not show; `notesFor` is the only reader of either.
  const noteFixtures = [
    { scope: teamScope, key: '目标', value: '先确认团队状态行与控制按钮，再核对 scoped 便笺。', updatedAt: fixtureNow - 600_000 },
    { scope: teamScope, key: '验收', value: '两名 worker 已结算，一名在运行；面板只显示本团队的两条便笺。', updatedAt: fixtureNow - 300_000 },
    { scope: 'global', key: '全局备忘', value: '这条便笺属于 global blackboard，不应出现在团队面板中。', updatedAt: fixtureNow - 900_000 },
  ];
  const notesFor = (scope) => {
    const wanted = typeof scope === 'string' && scope.trim().length > 0 ? scope.trim() : 'global';
    return noteFixtures
      .filter((note) => note.scope === wanted)
      .map((note) => ({ ...note }))
      .sort((left, right) => right.updatedAt - left.updatedAt);
  };
  const codexModels = [{
    id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol',
    reasoningEfforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }],
    defaultReasoningEffort: 'high',
  }];
  const piModels = [{
    id: 'local', name: 'Local Pi model',
    reasoningEfforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
    defaultReasoningEffort: 'high',
  }];
  const modelResult = (models) => ({ ok: true, models, source: 'preview fixture', fetchedAt: 0, lastOkAt: 0 });
  const agents = [
    { id: 'claude', name: 'Claude Code', adapter: 'claude', team: true, installed: true, models: ['default'], color: '#D97757', letter: 'C' },
    { id: 'codex', name: 'Codex', adapter: 'codex', team: true, installed: true, models: ['default'], color: '#10A37F', letter: 'X' },
    { id: 'pi', name: 'Pi', adapter: 'pi', team: true, installed: true, models: ['default'], color: '#6B7280', letter: 'P' },
  ];
  const richProfile = {
    id: 'preview-session-profile', name: '\u8f7b\u821f\u7814\u53d1\u7ec4', rosterOnly: false,
    architect: { mode: 'session', agent: null, providerId: null, model: 'default', effort: null },
    workers: [
      { id: 'preview-member-codex', name: '\u754c\u9762\u5b9e\u73b0', provider: 'codex', providerId: null, model: 'gpt-6.2-sol', effort: 'high', enabled: true },
      { id: 'preview-member-claude', name: '\u8d28\u91cf\u56de\u5f52', provider: 'claude', providerId: null, model: 'default', effort: 'medium', enabled: true },
      { id: 'preview-member-pi', name: '\u53d1\u5e03\u68c0\u67e5', provider: 'pi', providerId: null, model: 'local', effort: 'high', enabled: true },
    ],
    maxParallel: 3, workspace: null, leadGuidance: '\u5148\u7a33\u5b9a\u9875\u9762\u72b6\u6001\uff0c\u518d\u8986\u76d6\u7a84\u5c4f\u4e0e\u952e\u76d8\u8def\u5f84\u3002',
  };
  const richWorkers = [
    {
      id: 'worker-preview-active', name: '首页加载骨架', agent: 'codex', model: 'gpt-6.2-sol',
      leadSessionId: sessionId, sessionId: 'preview-worker-active-cli', status: 'running', error: null,
      liveOutput: '已定位加载骨架组件。\n正在运行首页加载回归测试。',
      liveTools: [
        { id: 'tool-6ad7ca92-8040-430d-9a07-add468e796ff', name: '读取组件文件', status: 'done' },
        { id: 'tool-733dc9dc-d900-49e6-8ea5-32f403c67968', name: '运行回归测试', status: 'running' },
      ],
      checkpoint: { summary: '已添加首屏占位。', next: '核对图片加载完成后的布局。' },
    },
    {
      id: 'worker-preview-failed', name: '预览图标补齐', agent: 'claude', model: 'default',
      leadSessionId: sessionId, sessionId: 'preview-worker-failed-cli', status: 'failed',
      error: '本地预览没有找到测试图标。',
      liveTools: [{ id: 'tool-5eda3545-d7c6-4bcd-b100-cfe056281844', name: '检查图标资源', status: 'failed' }],
    },
  ];
  const richSessionWorkers = [
    { id: 'preview-return-01', name: '\u767b\u5f55\u8868\u5355\u6821\u9a8c', source: 'codex', status: 'running', summary: '\u7a7a\u503c\u63d0\u793a\u5df2\u8865\uff0c\u6b63\u5728\u56de\u5f52\u952e\u76d8\u63d0\u4ea4\u3002' },
    { id: 'preview-return-02', name: '\u7a84\u5c4f\u5bfc\u822a\u56de\u5f52', source: 'host', status: 'failed', summary: '\u5c0f\u5c4f\u83dc\u5355\u4f1a\u906e\u4f4f\u9875\u811a\uff0c\u95ee\u9898\u5df2\u8bb0\u5f55\u3002' },
    { id: 'preview-return-03', name: '\u641c\u7d22\u7ed3\u679c\u6392\u5e8f', source: 'codex', status: 'completed', summary: '\u65f6\u95f4\u548c\u6807\u9898\u4e24\u79cd\u6392\u5e8f\u5747\u5df2\u9a8c\u8fc7\u3002' },
    { id: 'preview-return-04', name: '\u65e0\u969c\u788d\u6807\u7b7e\u68c0\u67e5', source: 'worker', status: 'running', summary: '\u6b63\u5728\u68c0\u67e5\u6309\u94ae\u540d\u79f0\u548c\u7126\u70b9\u987a\u5e8f\u3002' },
    { id: 'preview-return-05', name: '\u53d1\u5e03\u8bf4\u660e\u8349\u7a3f', source: 'host', status: 'completed', summary: '\u66f4\u65b0\u5185\u5bb9\u5df2\u6574\u7406\u6210\u4e09\u6761\u3002' },
    { id: 'preview-return-06', name: '\u7a7a\u6001\u6587\u6848\u590d\u6838', source: 'subagent', status: 'failed', summary: '\u8fd8\u6709\u4e00\u5904\u7a7a\u72b6\u6001\u7528\u8bcd\u9700\u8981\u786e\u8ba4\u3002' },
    { id: 'preview-return-07', name: '\u56fe\u7247\u52a0\u8f7d\u5ef6\u8fdf', source: 'codex', status: 'completed', summary: '\u9996\u5c4f\u56fe\u7247\u5df2\u542f\u7528\u5ef6\u8fdf\u52a0\u8f7d\u3002' },
    { id: 'preview-return-08', name: '\u53cd\u9988\u5165\u53e3\u68c0\u67e5', source: 'worker', status: 'waiting', summary: '\u7b49\u5f85\u8bbe\u8ba1\u7a3f\u786e\u8ba4\u540e\u518d\u7ee7\u7eed\u3002' },
  ];
  const makeRichTask = (id, title, description, stage, extra = {}) => ({
    id, title, description, stage, approval: 'review', effort: 'high', agent: 'codex', model: 'gpt-6.2-sol', providerId: null,
    teamProfileId: richProfile.id, cwd: '/workspace/demo-ui', files: [], worktreeId: null, workerId: null, sessionId,
    error: null, createdAt: fixtureNow - 3_600_000, updatedAt: fixtureNow - 600_000,
    startedAt: stage === 'pending' ? null : fixtureNow - 2_400_000,
    completedAt: stage === 'completed' ? fixtureNow - 300_000 : null,
    runs: [], queue: [], queueHold: null, queueClaim: null, queueEditing: null, queuePriority: null,
    ...extra,
  });
  const richTasks = [
    makeRichTask('preview-task-01', '\u9996\u9875\u9aa8\u67b6\u4e0e\u52a0\u8f7d\u63d0\u793a', '\u8865\u4e0a\u9996\u5c4f\u5360\u4f4d\u548c\u56fe\u7247\u5ef6\u8fdf\u52a0\u8f7d\u3002', 'in_progress', { workerId: 'worker-preview-active' }),
    makeRichTask('preview-task-02', '\u79fb\u52a8\u7aef\u83dc\u5355\u4fee\u590d', '\u5c0f\u5c4f\u4e0b\u83dc\u5355\u4e0d\u5e94\u906e\u6321\u4e3b\u8981\u5185\u5bb9\u3002', 'in_progress', { workerId: 'worker-preview-failed', error: '\u9884\u89c8\u622a\u56fe\u5df2\u5931\u8d25\u3002' }),
    makeRichTask('preview-task-03', '\u767b\u5f55\u8868\u5355\u6821\u9a8c', '\u68c0\u67e5\u90ae\u7bb1\u683c\u5f0f\u3001\u5fc5\u586b\u9879\u548c\u9519\u8bef\u63d0\u793a\u3002', 'review'),
    makeRichTask('preview-task-04', '\u641c\u7d22\u7ed3\u679c\u6392\u5e8f', '\u4f18\u5148\u663e\u793a\u6700\u65b0\u5185\u5bb9\uff0c\u5e76\u4fdd\u6301\u540c\u5206\u9879\u7a33\u5b9a\u3002', 'review'),
    makeRichTask('preview-task-05', '\u952e\u76d8\u7126\u70b9\u987a\u5e8f', '\u8ba9\u5f39\u7a97\u548c\u5bfc\u822a\u53ef\u4ee5\u7528\u952e\u76d8\u5b8c\u6210\u64cd\u4f5c\u3002', 'pending'),
    makeRichTask('preview-task-06', '\u56fe\u6807\u6587\u4ef6\u8865\u9f50', '\u786e\u8ba4\u9884\u89c8\u4f7f\u7528\u7684\u56fe\u6807\u90fd\u5728\u4ed3\u5e93\u4e2d\u3002', 'pending'),
    makeRichTask('preview-task-07', '\u53d1\u5e03\u8bf4\u660e\u66f4\u65b0', '\u6574\u7406\u672c\u8f6e\u754c\u9762\u548c\u9519\u8bef\u5904\u7406\u6539\u52a8\u3002', 'completed'),
    makeRichTask('preview-task-08', '\u7a7a\u6001\u6587\u6848\u6838\u5bf9', '\u7edf\u4e00\u5217\u8868\u4e3a\u7a7a\u65f6\u7684\u6309\u94ae\u548c\u8bf4\u660e\u3002', 'completed'),
    makeRichTask('task-approval-demo', '成员审批演示', '为成员视图准备一条待审批任务，验证内联允许与拒绝。', 'in_progress', { workerId: 'worker-preview-active' }),
  ];
  const richMessages = [
    { id: 'preview-message-08', from: 'worker-preview-active', to: 'architect', text: '\u9996\u5c4f\u5360\u4f4d\u5df2\u8865\uff0c\u6b63\u5728\u63a5\u5165\u5ef6\u8fdf\u52a0\u8f7d\u3002', at: fixtureNow - 60_000, readBy: [], replyTo: null, scope: `session:${sessionId}` },
    { id: 'preview-message-07', from: 'architect', to: 'all', text: '\u8bf7\u540c\u65f6\u56de\u5f52\u7a84\u5c4f\u5bfc\u822a\u548c\u952e\u76d8\u8def\u5f84\u3002', at: fixtureNow - 120_000, readBy: [], replyTo: null, scope: `session:${sessionId}` },
    { id: 'preview-message-06', from: 'preview-return-03', to: 'architect', text: '\u767b\u5f55\u7a7a\u503c\u548c\u683c\u5f0f\u6821\u9a8c\u5df2\u901a\u8fc7\u3002', at: fixtureNow - 180_000, readBy: [], replyTo: null, scope: `session:${sessionId}` },
    { id: 'preview-message-05', from: 'preview-return-04', to: 'all', text: '\u641c\u7d22\u7ed3\u679c\u7684\u65f6\u95f4\u6392\u5e8f\u8fd8\u6709\u4e24\u4e2a\u8fb9\u754c\u7528\u4f8b\u3002', at: fixtureNow - 240_000, readBy: [], replyTo: null, scope: `session:${sessionId}` },
    { id: 'preview-message-04', from: 'preview-return-05', to: 'architect', text: '\u53d1\u5e03\u8bf4\u660e\u5df2\u6574\u7406\u6210\u7b80\u77ed\u5217\u8868\u3002', at: fixtureNow - 300_000, readBy: ['architect'], replyTo: null, scope: `session:${sessionId}` },
    { id: 'preview-message-03', from: 'architect', to: 'worker-preview-failed', text: '\u8bf7\u6362\u4e00\u4e2a\u9884\u89c8\u56fe\u6807\u540e\u91cd\u8bd5\u3002', at: fixtureNow - 360_000, readBy: ['worker-preview-failed'], replyTo: null, scope: `session:${sessionId}` },
    { id: 'preview-message-02', from: 'preview-return-06', to: 'all', text: '\u65e0\u969c\u788d\u6807\u7b7e\u5df2\u68c0\u67e5\uff0c\u7ed3\u679c\u653e\u5728\u4efb\u52a1\u8bf4\u660e\u4e2d\u3002', at: fixtureNow - 420_000, readBy: [], replyTo: null, scope: `session:${sessionId}` },
    { id: 'preview-message-01', from: 'preview-return-07', to: 'architect', text: '\u56de\u5f52\u622a\u56fe\u5c11\u4e86\u79fb\u52a8\u5bbd\u5ea6\uff0c\u8865\u9f50\u540e\u518d\u53d1\u4e00\u7248\u3002', at: fixtureNow - 480_000, readBy: ['architect'], replyTo: null, scope: `session:${sessionId}` },
  ];
  const overview = {
    agents,
    providers: [],
    models: { agents: { claude: modelResult([]), codex: modelResult(codexModels), pi: modelResult(piModels) }, providers: {} },
    profiles: [{
      id: 'preview-session-profile', name: 'Synthetic current session', rosterOnly: false,
      architect: { mode: 'session', agent: null, providerId: null, model: 'default', effort: null },
      workers: [], maxParallel: 2, workspace: null, leadGuidance: '',
    }],
    activeProfileId: 'preview-session-profile',
    sessionTeamProfileId: null,
    teamEnabled: false,
    team,
    teamScope,
    defaults: { agent: 'codex', providerId: null, model: 'gpt-6.2-sol', effort: 'high' },
    architectRuns: [], workers: [], tasks: [], subagents: [], dispatches: [], runs: [], worktrees: [], approvals: [],
    coordination: { messages: [], unread: 0, notes: notesFor(teamScope) },
    ...(new URLSearchParams(location.search).get('returns') === '1' ? {
      workers: [{
        id: 'worker-shared', name: 'Persistent plugin worker', agent: 'codex',
        model: 'gpt-6.2-sol', status: 'running', leadSessionId: sessionId,
        sessionId: 'preview-worker-shared-cli',
      }],
      sessionWorkers: [
        {
          id: 'host-return', name: 'Completed host return', source: 'host', status: 'completed',
          summary: 'Trusted host child completed and returned its report.',
          address: { parentSessionId: 'sess-preview', childSessionId: 'preview-host-child', mode: 'one-shot' },
        },
        {
          id: 'codex:native-preview-return', name: 'Running native return', source: 'codex', status: 'running',
          summary: 'Native Codex child is still working.',
        },
        {
          id: 'worker-shared', name: 'Projection for persistent worker', source: 'worker', status: 'completed',
          summary: 'This summary exists only in the sessionWorkers projection.',
        },
      ],
    } : {}),
    ...(returnMode === 'rich' ? {
      profiles: [richProfile],
      sessionTeamProfileId: richProfile.id,
      workers: richWorkers,
      sessionWorkers: richSessionWorkers,
      tasks: richTasks,
      approvals: [
        {
          id: 'approval-demo-1', status: 'pending', kind: '任务执行审批', title: '允许成员执行待审批任务',
          summary: '成员视图内联审批演示', detail: '批准或拒绝后，这条审批会从合成队列中移除。',
          meta: { taskId: 'task-approval-demo' }, createdAt: fixtureNow - 120_000,
          decidedAt: null, expiresAt: Date.now() + 1_800_000, decidedBy: null, usedAt: null,
        },
        {
          id: 'approval-demo-2', status: 'pending', kind: '工作区写入审批', title: '允许会话工作成员写入文件',
          summary: '直接关联预览图标成员的审批', detail: 'meta.workerId 优先于 taskId 解析成员。',
          meta: { workerId: 'worker-preview-failed' }, createdAt: fixtureNow - 60_000,
          decidedAt: null, expiresAt: Date.now() + 1_800_000, decidedBy: null, usedAt: null,
        },
      ],
      architectRuns: [
        { id: 'preview-architect-running', goal: '\u6838\u5bf9\u9996\u9875\u52a0\u8f7d\u548c\u9519\u8bef\u72b6\u6001', status: 'running', output: '', error: null, sessionId, profileId: richProfile.id, model: 'default', agent: null, startedAt: fixtureNow - 120_000, endedAt: null, durationMs: null, toolCalls: [] },
        { id: 'preview-architect-failed', goal: '\u4fee\u590d\u9884\u89c8\u56fe\u6807\u52a0\u8f7d', status: 'failed', output: '', error: '\u9884\u89c8\u7f3a\u5c11\u6d4b\u8bd5\u56fe\u6807\u3002', sessionId, profileId: richProfile.id, model: 'default', agent: null, startedAt: fixtureNow - 600_000, endedAt: fixtureNow - 480_000, durationMs: 120_000, toolCalls: [] },
        { id: 'preview-architect-done', goal: '\u8865\u9f50\u767b\u5f55\u8868\u5355\u6821\u9a8c', status: 'done', output: '\u7a7a\u503c\u548c\u683c\u5f0f\u7528\u4f8b\u5747\u5df2\u901a\u8fc7\u3002', error: null, sessionId, profileId: richProfile.id, model: 'default', agent: null, startedAt: fixtureNow - 900_000, endedAt: fixtureNow - 780_000, durationMs: 120_000, toolCalls: [] },
      ],
      coordination: { messages: richMessages, unread: { unread: 2, latest: richMessages[0] }, notes: notesFor(teamScope) },
    } : {}),
  };
  let codexSettings = { plan: false, fast: false };
  const json = (value, status = 200) => new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
  const blocked = (method, route) => json({ ok: false, error: `isolated preview blocks ${method} /${route}` }, 403);
  let revision = 1;
  const revisionWaiters = new Set();
  const revisionResponse = () => json({ ok: true, revision: String(revision) });
  const changed = () => {
    revision += 1;
    for (const wake of revisionWaiters) wake();
  };

  window.fetch = async (input, init = {}) => {
    const requestUrl = input instanceof Request ? input.url : input;
    const url = new URL(requestUrl, location.href);
    if (url.origin !== location.origin || !url.pathname.startsWith(prefix)) return originalFetch(input, init);
    const route = url.pathname.slice(prefix.length);
    const method = String(init.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    if (route === 'project-content-search') return originalFetch(input, init);

    let body = {};
    if (typeof init.body === 'string') {
      try { body = JSON.parse(init.body); } catch { return blocked(method, route); }
    }
    const teamSession = url.searchParams.get('teamSessionId') ?? body.teamSessionId;
    const requestedSession = teamSession ?? url.searchParams.get('sessionId') ?? body.sessionId;
    if (requestedSession && requestedSession !== sessionId) return blocked(method, route);

    if (route === 'overview/revision' && method === 'GET') {
      if (url.searchParams.get('since') !== String(revision)) return revisionResponse();
      const signal = init.signal ?? (input instanceof Request ? input.signal : undefined);
      return new Promise((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          revisionWaiters.delete(wake);
          signal?.removeEventListener('abort', abort);
        };
        const wake = () => { cleanup(); resolve(revisionResponse()); };
        const abort = () => { cleanup(); reject(signal.reason); };
        const timer = setTimeout(wake, 25000);
        revisionWaiters.add(wake);
        if (signal?.aborted) abort();
        else signal?.addEventListener('abort', abort, { once: true });
      });
    }

    // The header badge counts `pendingApprovals`, the member rows read
    // `approvals`; the isolated fixture has to keep both in step, including
    // after an inlined 允许/拒绝 removes one.
    if (route === 'overview' && method === 'GET') {
      const approvals = Array.isArray(overview.approvals) ? overview.approvals : [];
      return json({
        ...overview,
        ...(teamSession ? { coordination: { ...overview.coordination, notes: notesFor(teamScope).slice(0, 20) } }
          : { team: null, teamScope: null, coordination: { messages: [], unread: 0, notes: notesFor(null).slice(0, 20) } }),
        pendingApprovals: approvals.filter((approval) => approval?.status === 'pending').length,
      });
    }
    if (route === 'coordination/messages' && method === 'GET') {
      const messages = url.searchParams.get('scope') === `session:${sessionId}` ? overview.coordination.messages : [];
      return json({ ok: true, messages: messages.slice(0, Number(url.searchParams.get('limit')) || 20) });
    }
    if (route === 'coordination/notes') {
      const scope = url.searchParams.get('scope') ?? body.scope ?? 'global';
      if (method === 'GET') return json({ ok: true, notes: notesFor(scope) });
      if ((method === 'POST' || method === 'DELETE') && [teamScope, 'global'].includes(scope) && body.key) {
        const index = noteFixtures.findIndex(note => note.scope === scope && note.key === body.key);
        if (index >= 0) noteFixtures.splice(index, 1);
        if (method === 'POST') noteFixtures.push({ scope, key: body.key, value: body.value, updatedAt: Date.now() });
        changed();
        return json({ ok: true, notes: notesFor(scope) });
      }
    }
    if (route === 'approvals/decide' && method === 'POST') {
      if (body.decision !== 'approved' && body.decision !== 'denied') {
        return json({ ok: false, error: "decision must be 'approved' or 'denied'" }, 400);
      }
      const approvals = Array.isArray(overview.approvals) ? overview.approvals : [];
      const index = approvals.findIndex((approval) => approval?.id === body.id);
      if (index === -1) return json({ ok: false, error: 'approval not found' }, 404);
      approvals.splice(index, 1);
      changed();
      return json({ ok: true });
    }
    if (method === 'POST' && (route === 'workers/cancel' || route === 'workers/followup')) {
      const worker = overview.workers.find((entry) => entry.id === body.id);
      if (!worker) return json({ ok: false, error: 'worker not found' }, 404);
      const active = ['queued', 'running', 'parked'].includes(worker.status);
      if (route === 'workers/cancel') {
        if (!active) return blocked(method, route);
        Object.assign(worker, {
          status: 'cancelled', liveOutput: '',
          liveTools: (worker.liveTools ?? []).map((tool) => tool.status === 'running' ? { ...tool, status: 'failed' } : tool),
        });
      } else {
        if (active || !worker.sessionId || typeof body.prompt !== 'string' || !body.prompt.trim() || body.wait !== false) {
          return blocked(method, route);
        }
        Object.assign(worker, {
          status: 'running', error: null, checkpoint: null, liveTools: [],
          liveOutput: `已收到后续指令：${body.prompt.trim()}`,
        });
      }
      changed();
      return json({ ok: true, worker });
    }
    if (route === 'team/control' && method === 'POST') {
      if (body.action !== 'pause' && body.action !== 'stop' && body.action !== 'resume') return blocked(method, route);
      team = {
        ...team,
        status: body.action === 'resume' ? 'running' : 'paused',
        generation: team.generation + 1,
        error: body.action === 'stop' ? '团队已停止' : body.action === 'pause' ? '团队已暂停' : null,
        updatedAt: Date.now(),
      };
      overview.team = team;
      changed();
      return json({ ok: true, team });
    }
    if (route === 'architect/drafts' && method === 'GET') return json({ ok: true, drafts: [] });
    if (route === 'subagents' && method === 'GET') return json({
      ok: true, subagents: [], digest: { total: 0, running: 0, ready: 0, blocked: 0, done: 0, failed: 0 },
    });
    if (route === 'models/session' && method === 'GET') return json({ ok: true, pi: modelResult(piModels) });
    if (route === 'models/session' && method === 'PUT') {
      if (body.provider !== 'agent-hub:pi' || !piModels.some((model) => model.id === body.model)) return blocked(method, route);
      return directory.select({ provider: body.provider, model: body.model }).then((result) => json(result));
    }
    if (route === 'codex-settings' && method === 'GET') return json({ ok: true, settings: codexSettings });
    if (route === 'codex-settings' && method === 'PUT') {
      if (!['plan', 'fast'].includes(body.action) || typeof body.enabled !== 'boolean') return blocked(method, route);
      codexSettings = { ...codexSettings, [body.action]: body.enabled };
      return json({ ok: true, settings: codexSettings });
    }
    if (route === 'session-goal' && method === 'GET') return json({ ok: true, supported: false, nativeSessionBound: false, actions: {} });
    if (route === 'codex-task-state' && method === 'GET') return json({ ok: true, running: false, forkAvailable: false, consoleActive: false });
    if (route === 'codex-jobs' && method === 'GET') return json({ ok: true, supported: false, active: false, jobs: [] });
    if (route === 'sessions/terminal-state' && method === 'GET') {
      const provider = directory.store.getSnapshot()?.current?.provider;
      return json({ ok: true, harness: provider?.startsWith('agent-hub:') ? provider.slice('agent-hub:'.length) : 'codex', available: false, active: false });
    }
    if (route === 'connections' && method === 'GET') return json({ ok: true, connections: [], tasks: {} });
    return blocked(method, route);
  };
}
