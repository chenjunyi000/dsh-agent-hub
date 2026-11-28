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
  const directory = createSessionDirectory({ refuse: params.get('refuse') ?? '', slow: Number(params.get('slow') ?? 300) });
  // What `apply` resolves once the host's services are there: any surface opened
  // inside a session reaches the conversation's models through this.
  probe.hostServices.conversationFor = (sessionId) => (sessionId === 'sess-preview'
    ? { available: true, directory: directory.store, load: () => { void directory.load(); }, select: (selection) => directory.select(selection) }
    : { available: false, directory: { subscribe: () => () => {}, getSnapshot: () => null }, load: () => {}, select: async () => undefined });
  // The preview stands inside one session, the way the composer slots do.
  const sessionProps = { sessionId: 'sess-preview' };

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
      setTimeout(() => document.querySelector('.ah-team-btn')?.click(), 600);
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
    const response = await fetch('/plugin/dsh-agent-hub/overview');
    const data = await response.json();
    window.__overview = data;
    return { data, loading: false, error: response.ok ? '' : `HTTP ${response.status}`, reload: async () => {} };
  }

  note(`${scene}${directory.refuse ? ` · refuse=${directory.refuse}` : ''}`);
}

/** The host's session model directory as ui-model-selection's store shows it. */
function createSessionDirectory({ refuse = '', slow = 300 } = {}) {
  const effort = (id, name, description = `${name} reasoning`) => ({ id, name, description });
  const levels = () => [effort('low', 'Low'), effort('high', 'High')];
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
  ];
  let snapshot = {
    current: { provider: 'relay-9op', model: '9op-deepseek-v4.1-flash', reasoningEffort: 'high' },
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
