import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const source = fs.readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');

/** The generated brand-mark block is inert data between two markers (p13). */
const LOGO_OPEN = '/* >>> provider logos (generated) */';
const LOGO_CLOSE = '/* <<< provider logos */';

function logoBlock() {
  const start = source.indexOf(LOGO_OPEN);
  const end = source.indexOf(LOGO_CLOSE);
  assert.ok(start > 0 && end > start, 'generated provider-logo block markers');
  return source.slice(start + LOGO_OPEN.length, end);
}

/** `client.js` without the embedded marks: the code the bundle actually runs. */
function codeOnly() {
  const start = source.indexOf(LOGO_OPEN);
  const end = source.indexOf(LOGO_CLOSE);
  assert.ok(start > 0 && end > start, 'generated provider-logo block markers');
  return source.slice(0, start) + source.slice(end + LOGO_CLOSE.length);
}

function providerLogos() {
  return vm.runInNewContext(`${logoBlock()}\nPROVIDER_LOGOS`, {}, { filename: 'provider-logos.generated' });
}

function cssSource() {
  const open = 'const CSS = `';
  const start = source.indexOf(open);
  assert.notEqual(start, -1, 'stylesheet template');
  const end = source.indexOf('`;', start + open.length);
  assert.notEqual(end, -1, 'stylesheet template end');
  return source.slice(start + open.length, end);
}

/**
 * The stylesheet without its mask images. A mask that fades an edge is how the
 * reference says "more below" (`model-picker.ts` `syncRailFade`); the styling
 * invariants below are about colour gradients, which have no place there.
 */
const withoutMasks = (css) => css.replace(/(?:-webkit-)?mask-image:linear-gradient\([^;}]*\);?/g, '');

function fakeReact() {
  return {
    createElement: (...args) => args,
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useMemo: (factory) => factory(),
    useCallback: (factory) => factory,
    useRef: (value) => ({ current: value }),
    useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
  };
}

test('client bundle loads as one ModuleLoader closure and registers its slots', () => {
  const modules = [];
  const injected = [];
  const styles = [];

  const document = {
    head: { appendChild: (tag) => styles.push(tag) },
    body: { appendChild: () => {} },
    querySelector: () => null,
    createElement: () => ({ dataset: {}, style: {}, textContent: '', appendChild: () => {} }),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const window = {
    __ModuleLoader__: { load: (config) => modules.push(config) },
    addEventListener: () => {},
    removeEventListener: () => {},
    innerWidth: 1280,
    innerHeight: 800,
  };
  const context = {
    window,
    document,
    navigator: { clipboard: { writeText: async () => {} } },
    fetch: async () => ({ ok: false, status: 500, text: async () => '' }),
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    console,
  };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: 'client/client.js' });

  assert.equal(modules.length, 1, 'exactly one ModuleLoader registration');
  const config = modules[0];
  assert.equal(config.id, 'dsh-command-deck');
  assert.equal(typeof config.factory, 'function');

  const api = config.factory((name) => {
    assert.equal(name, 'react');
    return fakeReact();
  });
  assert.equal(api.name, 'dsh-command-deck');
  assert.equal(api.inject.join(','), 'slots');
  assert.equal(typeof api.apply, 'function');

  const ctx = {
    slots: {
      inject(name, register) {
        injected.push(name);
        return register();
      },
      register(options, component) {
        assert.ok(options.name, 'slot name');
        assert.ok(options.id, 'slot id');
        assert.equal(typeof component, 'function');
        return () => {};
      },
    },
    effect(callback) {
      const dispose = callback();
      assert.equal(typeof dispose, 'function');
    },
  };
  api.apply(ctx);

  assert.equal(injected.sort().join(','), [
    'conversation.input.dock',
    'conversation.input.right',
    ...Array(11).fill('conversation.session.header.utilities'),
    'settings.section',
    'sidebar.right.tab.files.actions',
  ].join(','));
  assert.equal(styles.length, 1, 'stylesheet injected once');
  assert.equal(styles[0].dataset.pluginCss, 'dsh-agent-deck');
  assert.match(String(styles[0].textContent), /\.ah-settings/);
  assert.match(String(styles[0].textContent), /\.ah-modal/);
});

test('/jobs opens the matching Codex controls and only stops the selected job', async () => {
  const runtime = hookRuntime();
  const { api, calls, probe } = probeClient(runtime.hooks, { respond: (_url, init) => JSON.stringify({
    ok: true, active: true, jobs: init.method === 'DELETE'
      ? [{ id: 'watcher', title: 'Watcher', canStop: false }]
      : [{ id: 'check', title: 'Check project', canStop: true }, { id: 'watcher', title: 'Watcher', canStop: false }],
  }) });
  const viewed = [];
  const wrong = { sessionId: 'other', visible: () => true, open: () => viewed.push('other') };
  const hidden = { sessionId: 'job session', visible: () => false, open: () => viewed.push('hidden') };
  const mounted = { sessionId: 'job session', visible: () => true, open: () => viewed.push('job session') };
  for (const view of [wrong, hidden, mounted]) probe.codexJobsActions.add(view);
  const callbacks = [];
  api.apply({ on(name, callback) { if (name === 'command/executed') callbacks.push(callback); } });
  for (const callback of callbacks) {
    callback('job session', 'jobs', { kind: 'error' });
    callback('job session', 'stop', { kind: 'success' });
    callback('job session', 'jobs', { kind: 'success' });
  }
  assert.deepEqual(viewed, ['job session']);
  assert.equal(calls.length, 0);
  runtime.mount(probe.CodexJobsPanel, { sessionId: 'job session', initialOpen: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(calls[0].url, /\/codex-jobs\?sessionId=job%20session$/);
  const stop = () => walkTree(runtime.rerender(), runtime.run).nodes.filter(node => node[1]?.['aria-label']?.startsWith('停止 '));
  assert.deepEqual(stop().map(node => node[1]['aria-label']), ['停止 Check project']);
  stop()[0][1].onClick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls[1].init.method, 'DELETE');
  assert.deepEqual(JSON.parse(calls[1].init.body), { sessionId: 'job session', id: 'check' });
  assert.equal(stop().length, 0);
  assert.match(textOfNode(runtime.rerender(), runtime.run), /Watcher/);
});

test('the worker queue reads the expanded parent and shows scheduler reasons', async () => {
  const runtime = hookRuntime();
  const { probe, calls } = probeClient(runtime.hooks, { respond: () => JSON.stringify({
    subagents: [
      { id: 'dep', name: '索引', status: 'idle', queueReason: { kind: 'dependency', name: '准备' } },
      { id: 'cap', name: '文档', status: 'idle', queueReason: { kind: 'capacity' } },
      { id: 'file', name: '样式', status: 'idle', queueReason: { kind: 'files', name: '界面' } },
      { id: 'done', name: '构建', status: 'done' },
    ],
  }) });
  runtime.mount(probe.WorkerChildQueue, { parentId: 'parent / scope', active: true });
  await flushAsync();
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/subagents\?parent_id=parent%20%2F%20scope$/);
  const text = textOfNode(runtime.tree, runtime.run);
  for (const label of ['等待依赖 准备', '等待可用的并发名额', '等待 界面 释放共享文件', '已完成']) {
    assert.ok(text.includes(label), label);
  }
  runtime.unmount();
  assert.equal(calls[0].init.signal.aborted, true);
});

test('CLI handoff uses completed model replies at the native session turn tail', () => {
  const runtime = hookRuntime();
  const { api, calls } = probeClient(runtime.hooks);
  const entry = (type, data) => ({ event: { type, data } });
  const reply = (turn, provider, model) => entry('assistant/message', {
    turn, message: { source: { kind: 'model', provider: `agent-hub:${provider}`, model } },
  });
  const end = (turn, kind = 'completed') => entry('turn/end', { turn, reason: { kind } });
  let snapshot = { revision: 0, change: { kind: 'replace' }, entries: [
    reply(1, 'codex', 'gpt-6.2-sol'), end(1),
    entry('model/selection', { provider: 'agent-hub:pi' }),
    entry('model/selection', { provider: 'agent-hub:codex' }),
    reply(2, 'codex', 'gpt-6.2-astra'), end(2),
    reply(3, 'pi', 'local/failed'), end(3, 'failed'),
    reply(4, 'pi', 'local/next'), end(4),
    reply(5, 'pi', 'local/another'), end(5),
    reply(6, 'claude', 'local/claude'),
  ] };
  const eventSource = { subscribe: () => () => {}, getSnapshot: () => snapshot };
  let slot;
  api.apply({
    inject(dependencies, setup) {
      if (dependencies.join(',') !== 'sessions') return;
      setup({ effect: install => install(), sessions: {
        binding: id => id === 'session one' ? { eventSource } : undefined,
      } });
    },
    slots: {
      inject(_name, install) { return install(); },
      register(options, component) {
        if (options.id === 'agent-hub-cli-handoff') slot = { options, component };
        return () => {};
      },
    },
    effect: install => install(),
  });
  assert.equal(slot.options.name, 'conversation.chat.turnTail');
  const injected = slot.options.inject('session one');
  const render = turn => runtime.run(slot.component, { ...injected, turn: { turn, status: 'closed' }, seq: 18 });
  for (const turn of [1, 2, 3, 5, 6]) assert.equal(render(turn), null);
  const details = render(4);
  assert.equal(details[0], 'details');
  const rendered = walkTree(details, runtime.run);
  const summary = rendered.nodes.find(([tag]) => tag === 'summary');
  const disclosure = { open: false };
  summary[1].onKeyDown({ key: 'Enter', currentTarget: { parentElement: disclosure },
    preventDefault() {}, stopPropagation() {} });
  assert.equal(disclosure.open, true);
  assert.ok(rendered.nodes.some(node => node[0] === 'svg'));
  assert.ok(rendered.texts.includes('gpt-6.2-astra'));
  assert.ok(rendered.texts.includes('local/next'));
  assert.equal(runtime.run(slot.component, { ...injected, turn: 4 })[0], 'details');
  const completed = end(6);
  snapshot = { revision: 1, change: { kind: 'append', entries: [completed] }, entries: [...snapshot.entries, completed] };
  assert.ok(textOfNode(render(6), runtime.run).includes('local/another'));
  assert.equal(runtime.run(slot.component, { ...slot.options.inject('unrelated'), turn: 4 }), null);
  assert.equal(calls.length, 0);
  assert.match(cssSource(), /prefers-reduced-transparency:reduce\)\{\.ah-cli-handoff\{[^}]*backdrop-filter:none/);
});

test('a completed side answer appends to the native main draft without sending', async () => {
  const runtime = hookRuntime();
  const mainContext = {};
  const edits = [];
  const reads = [];
  const input = {
    projection: { detectText: 'Draft\uFFFC text  ' },
    actions: {
      captureInsertion: () => ({ start: 1, end: 3, draftRev: 7 }),
      insertText(text, span) { edits.push({ text, span: plain(span) }); return true; },
      submit() { assert.fail('draft insertion must never submit'); },
    },
  };
  const { api, calls } = probeClient(runtime.hooks, {
    respond(url, init) {
      if (!url.includes('/btw?')) return undefined;
      if (url.includes('replySeq=')) {
        const response = Promise.withResolvers();
        reads.push({ url, signal: init.signal, ...response });
        return { ok: true, status: 200, text: () => response.promise };
      }
      return JSON.stringify({
        available: true, sideId: 'side / 1', running: true, live: 'Still streaming',
        messages: [
          { seq: 1, role: 'user', text: 'Side question' },
          { seq: 2, role: 'assistant', text: 'Incomplete answer', insertable: false },
          { seq: 3, role: 'assistant', text: 'Completed\nanswer', insertable: true },
          { seq: 4, role: 'assistant', text: 'Preview', insertable: true, clipped: true },
        ],
      });
    },
  });
  let slot;
  api.apply({
    inject(dependencies, setup) {
      if (dependencies.join(',') !== 'sessions,conversation') return;
      setup({
        sessions: { binding: id => id === 'main' ? { ctx: mainContext } : undefined },
        conversation: { input: { for(ctx) { assert.equal(ctx, mainContext); return input; } } },
      });
    },
    slots: {
      inject(_name, install) { return install(); },
      register(options, component) {
        if (options.id === 'agent-hub-btw') slot = { options, component };
        return () => {};
      },
    },
    effect: install => install(),
  });
  runtime.mount(slot.component, slot.options.inject('main'));
  await flushAsync();
  const find = label => walkTree(runtime.tree, runtime.run).nodes
    .filter(([tag, props]) => tag === 'button' && props['aria-label'] === label);
  find('旁路提问')[0][1].onClick();
  const insert = find('插入主会话草稿');
  assert.equal(insert.length, 2);
  assert.ok(walkTree(insert[0], runtime.run).nodes.some(([tag]) => tag === 'svg'));
  insert[0][1].onClick();
  assert.deepEqual(edits, [{ text: '\n\nCompleted\nanswer', span: { start: 11, end: 13, draftRev: 7 } }]);
  assert.match(textOfNode(runtime.tree, runtime.run), /已插入主会话草稿/);
  input.projection.detectText = '   ';
  insert[0][1].onClick();
  assert.deepEqual(edits[1], { text: 'Completed\nanswer', span: { start: 0, end: 3, draftRev: 7 } });
  assert.equal(reads.length, 0);
  const save = input.actions.insertText;
  input.actions.insertText = () => false;
  insert[0][1].onClick();
  assert.match(textOfNode(runtime.tree, runtime.run), /主会话草稿当前无法插入/);
  assert.doesNotMatch(textOfNode(runtime.tree, runtime.run), /已插入主会话草稿/);
  input.actions.insertText = save;

  insert[1][1].onClick();
  assert.match(reads[0].url, /[?]sessionId=main&replySeq=4&sideId=side%20%2F%201$/);
  assert.equal(find('插入主会话草稿')[1][1].disabled, true);
  input.projection.detectText = 'Latest draft';
  reads[0].resolve(JSON.stringify({ ok: true, text: 'Full reply, including its ending' }));
  await flushAsync();
  assert.deepEqual(edits[2], { text: '\n\nFull reply, including its ending', span: { start: 12, end: 12, draftRev: 7 } });

  insert[1][1].onClick();
  find('关闭旁路会话')[0][1].onClick();
  assert.equal(reads[1].signal.aborted, true);
  reads[1].resolve(JSON.stringify({ ok: true, text: 'Late reply after close' }));
  await flushAsync();
  assert.equal(edits.length, 3);
  find('旁路提问')[0][1].onClick();
  find('插入主会话草稿')[1][1].onClick();
  runtime.unmount();
  assert.equal(reads[2].signal.aborted, true);
  reads[2].resolve(JSON.stringify({ ok: true, text: 'Late reply after leaving the main session' }));
  await flushAsync();
  assert.equal(edits.length, 3);
  assert.ok(calls.every(({ init }) => init?.method === undefined || init.method === 'GET'));
});

test('a live /btw admission opens its own panel before the first status read and does not replay history', async () => {
  const runtime = hookRuntime();
  const firstRead = Promise.withResolvers();
  const run = name => ({ type: 'event', event: { type: 'command/run', data: { name } } });
  const historicalRun = run('btw');
  const latestRun = run('btw');
  const listeners = new Set();
  let snapshot = { change: { kind: 'replace', entries: [historicalRun] } };
  const eventSource = {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const publish = (kind, entries) => {
    snapshot = { change: { kind, entries } };
    for (const listener of listeners) listener();
  };
  const { api } = probeClient(runtime.hooks, {
    respond(url) {
      if (url.includes('/btw?')) return url.includes('sessionId=main') ? firstRead.promise
        : JSON.stringify({ available: true, opening: 'other-history' });
      return undefined;
    },
  });
  let slot;
  api.apply({
    inject(dependencies, install) {
      if (dependencies.join(',') === 'sessions') install({
        sessions: { binding: id => id === 'main' ? { eventSource } : undefined },
        effect: install => install(),
      });
    },
    slots: {
      inject: (_name, install) => install(),
      register(options, component) {
        if (options.id === 'agent-hub-btw') slot = { options, component };
        return () => {};
      },
    },
    effect: install => install(),
  });
  const button = label => walkTree(runtime.tree, runtime.run).nodes.find(([tag, props]) =>
    tag === 'button' && props['aria-label'] === label)?.[1];
  assert.equal(slot.options.inject('main').eventSource, eventSource);
  assert.equal(slot.options.inject('other').eventSource, undefined);
  runtime.mount(slot.component, slot.options.inject('main'));
  publish('prepend', [historicalRun]);
  publish('append', [run('review')]);
  publish('append', [latestRun]);
  firstRead.resolve(JSON.stringify({ available: true, sideId: 'side', opening: 'new-notice' }));
  await flushAsync();
  assert.equal(button('旁路提问')['aria-expanded'], true);
  button('关闭旁路会话').onClick();
  for (const listener of listeners) listener();
  publish('replace', [historicalRun, latestRun]);
  assert.equal(button('旁路提问')['aria-expanded'], false);
  runtime.unmount();
  assert.equal(listeners.size, 0);

  runtime.mount(slot.component, slot.options.inject('main'));
  await flushAsync();
  assert.equal(button('旁路提问')['aria-expanded'], false, 'the last status notice and previous commands are already stale on remount');
  runtime.unmount();
  runtime.mount(slot.component, slot.options.inject('other'));
  publish('append', [run('btw')]);
  await flushAsync();
  assert.equal(button('旁路提问')['aria-expanded'], false);
  runtime.unmount();
});

test('side options use the shared first-send draft, survive reopening and retry without changing the main session', async () => {
  const runtime = hookRuntime();
  const provider = 'agent-hub:codex';
  const snapshot = {
    status: 'ready', current: { provider, model: 'main-model' },
    groups: [{ id: provider, name: 'Codex', models: [
      { id: 'main-model', name: 'Main model' },
      { id: 'side-model', name: 'Side model', reasoning: { efforts: [{ id: 'high', name: 'High' }] } },
    ] }],
  };
  let sideId = null;
  let options = {};
  let rejectPermission = true;
  let modelReads = 0;
  const saves = [];
  const sent = [];
  const { api, calls, probe } = probeClient(runtime.hooks, {
    respond(url, init) {
      if (url.endsWith('/overview')) return JSON.stringify({
        agents: [{ id: 'codex', name: 'Codex', installed: true, adapter: 'app-server' }],
      });
      if (url.endsWith('/connections')) return JSON.stringify({
        connections: [{ id: 'side-connection', provider: 'codex', name: 'Side relay' }],
      });
      if (url.includes('/btw?')) return JSON.stringify({
        available: true, sideId, options, permissions: [
          { id: 'read-only', label: 'read-only' },
          { id: 'project-review', label: 'Project review' },
        ],
      });
      if (url.endsWith('/btw') && init.method === 'PATCH') {
        const draft = JSON.parse(init.body);
        assert.equal(draft.sessionId, 'main');
        saves.push(draft.options);
        if (draft.options.permissionPreset && rejectPermission) {
          rejectPermission = false;
          return { ok: false, status: 409, text: async () => JSON.stringify({ error: '旁路设置暂未保存' }) };
        }
        options = draft.options;
        return JSON.stringify({ ok: true, options });
      }
      if (url.endsWith('/btw') && init.method === 'POST') {
        sent.push({ ...JSON.parse(init.body), appliedOptions: options });
        if (sent.length === 1) return {
          ok: false, status: 409, text: async () => JSON.stringify({ error: '旁路模型暂不可用' }),
        };
        sideId = 'side';
        options = {};
        return JSON.stringify({ ok: true, sideId });
      }
      return undefined;
    },
  });
  probe.hostServices.conversationFor = () => ({
    directory: { getSnapshot: () => snapshot },
    load() { modelReads++; },
    select: () => assert.fail('Side model picking must not edit the main model.'),
  });
  let slot;
  api.apply({
    slots: {
      inject: (_name, install) => install(),
      register(options, component) {
        if (options.id === 'agent-hub-btw') slot = { options, component };
        return () => {};
      },
    },
    effect: install => install(),
  });
  runtime.mount(slot.component, slot.options.inject('main'));
  await flushAsync();
  const find = (tag, attr, value) => walkTree(runtime.tree, runtime.run).nodes
    .find(([name, props]) => name === tag && props[attr] === value)?.[1];
  find('button', 'aria-label', '旁路提问').onClick();
  assert.match(textOfNode(runtime.tree, runtime.run), /仅可查看.*Project review/);
  const picker = () => find('button', 'aria-label', '选择旁路模型');
  picker().onClick();
  find('div', 'aria-label', '选择旁路模型');
  assert.equal(modelReads, 1);
  walkTree(runtime.tree, runtime.run).nodes
    .find(node => node[0] === 'button' && node[1].className === 'ah-link-btn' && node[2] === '刷新')[1].onClick();
  assert.equal(modelReads, 2);
  runtime.flushEffects();
  await flushAsync();
  find('button', 'data-stop', 'connection:side-connection').onClick();
  find('button', 'data-option-key', 'side-connection:side-model').onClick();
  await flushAsync();
  assert.match(textOfNode(runtime.tree, runtime.run), /Side model.*Side relay/);
  picker().onClick();
  find('button', 'data-stop', 'conversation').onClick();
  find('button', 'data-effort', 'high').onClick();
  await flushAsync();
  assert.equal(find('button', 'data-effort', 'high')['aria-checked'], true);
  find('button', 'aria-label', '关闭').onClick();
  const permission = () => find('select', 'aria-label', '旁路权限');
  const pickPermission = () => permission().onChange({ target: { value: 'read-only' } });
  pickPermission();
  assert.equal(permission().disabled, true);
  await flushAsync();
  assert.equal(permission().value, '');
  assert.match(textOfNode(runtime.tree, runtime.run), /旁路设置暂未保存/);
  pickPermission();
  await flushAsync();
  assert.equal(permission().value, 'read-only');
  const expectedOptions = {
    provider, model: 'side-model', connectionId: 'side-connection', reasoningEffort: 'high', permissionPreset: 'read-only',
  };
  assert.deepEqual(saves, [
    { provider, model: 'side-model', connectionId: 'side-connection', reasoningEffort: null },
    { provider, model: 'side-model', connectionId: 'side-connection', reasoningEffort: 'high' },
    expectedOptions, expectedOptions,
  ]);
  assert.equal(sent.length, 0);
  assert.ok(calls.filter(({ init }) => init?.method === 'POST').every(({ url }) => url.endsWith('/models/discover')));
  runtime.unmount();
  runtime.mount(slot.component, slot.options.inject('main'));
  await flushAsync();
  find('button', 'aria-label', '旁路提问').onClick();
  assert.equal(permission().value, 'read-only');
  assert.equal(picker()['aria-expanded'], false);
  runtime.flushEffects();
  await flushAsync();
  assert.match(textOfNode(runtime.tree, runtime.run), /Side model.*Side relay.*高/);
  find('textarea', 'aria-label', '旁路问题').onChange({ target: { value: 'side question' } });
  const submit = () => find('form', 'className', 'ah-btw-form').onSubmit({ preventDefault() {} });
  submit();
  await flushAsync();
  assert.match(textOfNode(runtime.tree, runtime.run), /旁路模型暂不可用/);
  assert.equal(find('textarea', 'aria-label', '旁路问题').value, 'side question');
  submit();
  await flushAsync();
  const expected = {
    sessionId: 'main', question: 'side question',
    appliedOptions: expectedOptions,
  };
  assert.deepEqual(sent, [expected, expected]);
  assert.equal(picker(), undefined);
  assert.deepEqual(snapshot.current, { provider, model: 'main-model' });
  runtime.unmount();
});

test('Codex slash suggestions use the exact session and only insert into the draft', async () => {
  const { api, calls } = probeClient(fakeReact(), {
    respond: () => JSON.stringify({ commands: [
      { name: 'project-note', description: 'Write a note', skill: true },
      { name: 'review', description: 'Review edits' },
    ] }),
  });
  let source;
  api.apply({ inject(deps, setup) {
    if (deps[0] !== 'inputTriggers') return;
    setup({ effect: start => start(), inputTriggers: { registerSource(value) { source = value; } } });
  } });
  assert.equal(source.trigger, '/');
  const { signal } = new AbortController();
  assert.deepEqual(plain(await source.candidates({ sessionId: 'exact / session' }, { query: '', position: 'inline', signal })), []);
  assert.equal(calls.length, 0);
  const rows = await source.candidates({ sessionId: 'exact / session' }, { query: 'PROJ', position: 'leading', signal });
  assert.ok(calls[0].url.endsWith('/slash-completions?sessionId=exact%20%2F%20session'));
  assert.equal(calls[0].init.signal, signal);
  assert.deepEqual(plain(rows), [{ name: 'project-note', description: 'Write a note', section: 'Codex 技能' }]);
  assert.deepEqual(plain(source.onPick({ candidate: rows[0] })), { text: '/project-note ' });
  assert.equal(await source.matchEnter({ sessionId: 'exact / session' }, '/project-note notes', signal, { attachments: 0 }), undefined);
  assert.equal(calls.length, 1);
});

test('terminal slash suggestions stay editable and direct submission revalidates the receiving CLI', async () => {
  let harness = 'kimi';
  const commands = [
    { name: '?', description: 'Open interactive help', terminalOnly: true },
    { name: 'status', description: 'Show current status' },
    { name: 'update-config', description: 'Validate the editor configuration' },
    { name: 'editor', description: 'Set the external editor', terminalOnly: true },
  ];
  const { api, calls } = probeClient(fakeReact(), { respond: () => JSON.stringify({ harness, commands }) });
  const rpc = [];
  let source;
  api.apply({ inject(deps, setup) {
    if (deps[0] === 'inputTriggers') {
      setup({ effect: start => start(), inputTriggers: { registerSource(value) { source = value; } } });
    } else if (deps.includes('remote.commands')) {
      setup({ effect: start => start(), remote: { commands: { async execute(...args) {
        rpc.push(args);
        return { ok: true, value: { result: { kind: 'success', text: args[1].slice('/console '.length) } } };
      } } } });
    }
  } });
  const session = { sessionId: 'terminal / session' };
  const { signal } = new AbortController();
  const rows = await source.candidates(session, { query: '', position: 'leading', signal });
  assert.deepEqual(plain(rows), [
    { name: '?', description: 'Open interactive help', value: 'console', section: 'Kimi Code 终端' },
    { name: 'status', description: 'Show current status', section: 'Kimi Code 命令' },
    { name: 'update-config', description: 'Validate the editor configuration', section: 'Kimi Code 命令' },
    { name: 'editor', description: 'Set the external editor', value: 'console', section: 'Kimi Code 终端' },
  ]);
  const ranked = await source.candidates(session, { query: 'editor', position: 'leading', signal });
  assert.deepEqual(plain(ranked.map(row => row.name)), ['editor', 'update-config']);
  assert.deepEqual(plain(source.onPick({ candidate: rows[0] })), { text: '/console /? ' });
  assert.deepEqual(plain(source.onPick({ candidate: rows[1] })), { text: '/status ' });
  assert.deepEqual(rpc, [], 'picking only edits the draft');

  assert.equal(await source.matchEnter(session, '/status', signal, { attachments: 0 }), undefined);
  await assert.rejects(source.matchEnter(session, '/? exact  args', signal, { attachments: 1 }), /移除附件/);
  assert.deepEqual(rpc, [], 'a terminal command with attachments cannot submit');
  const { claim } = await source.matchEnter(session, '/? exact  args', signal, { attachments: 0 });
  assert.equal(claim.name, '?');
  assert.equal(claim.token, '/? ');
  assert.ok(calls.at(-1).url.endsWith('/slash-completions?sessionId=terminal%20%2F%20session&terminal=1'));
  assert.equal(calls.at(-1).init.signal, signal);
  assert.deepEqual(rpc, [], 'claiming only prepares the submit transaction');
  assert.deepEqual(plain(await claim.submit('exact  args')), { kind: 'success' });
  assert.deepEqual(plain(rpc), [['terminal / session', '/console /? exact  args', []]]);

  harness = 'claude';
  await assert.doesNotReject(async () => {
    const outcome = await claim.submit('stale');
    assert.equal(outcome.kind, 'error');
    assert.match(outcome.text, /已更改/);
  });
  assert.equal(rpc.length, 1, 'a stale claim cannot open another CLI');
});

test('client bundle contains no static imports or CDN references', () => {
  assert.doesNotMatch(source, /^\s*import\s/m);
  // The embedded brand marks are data, not references: the only URLs inside the
  // generated block are `data:` URIs and the SVG namespace of inlined markup.
  const code = codeOnly();
  assert.doesNotMatch(code, /https?:\/\/(?!localhost)/);
  assert.doesNotMatch(code, /jsdelivr|unpkg|cdn\./i);
  assert.match(source, /window\.__ModuleLoader__\.load/);
});

test('p5 sections live in the four-tab settings surface', () => {
  const tabs = source.match(/label: '(智能体框架|提供方|智能体团队|模型路由)' \}/g) ?? [];
  assert.equal(tabs.length, 4, 'exactly four settings tabs');

  // The board, approvals, worktrees, architect and team messages live outside
  // the settings tabs now; their components still ship in the bundle.
  for (const label of ['任务看板', '审批', '工作树', '外部架构师', '团队消息', '发现模型']) {
    assert.ok(source.includes(label), `missing section label ${label}`);
  }
  for (const stage of ['待处理', '进行中', '待审查', '已结算']) {
    assert.ok(source.includes(stage), `missing task stage ${stage}`);
  }
  for (const endpoint of [
    "'/tasks'",
    "'/tasks/start'",
    "'/tasks/stop'",
    "'/tasks/settle'",
    "'/tasks/reopen'",
    "'/approvals/decide'",
    "'/worktrees'",
    "`/worktrees/status?id=",
    "'/worktrees/remove'",
    "'/models/discover'",
    "'/coordination/notes'",
  ]) {
    assert.ok(source.includes(endpoint), `missing endpoint ${endpoint}`);
  }
  for (const className of ['ah-board', 'ah-task', 'ah-approval', 'ah-worktree', 'ah-note-row', 'ah-msg-line', 'ah-provider-discovered']) {
    assert.match(source, new RegExp(`\\.${className}[{,.: ]`), `missing css .${className}`);
    assert.match(source, new RegExp("className: [`'\"][^`'\"\\n]*\\b" + className + "\\b"), `missing class usage ${className}`);
  }
  // Still exactly one polling interval and no extra timer.
  assert.equal(source.match(/setInterval\(/g)?.length, 1, 'single polling timer');
});

test('p6 parity: PandaCode token and geometry layer', () => {
  const css = cssSource();
  // Tokens (spec §1): DSH label primary with the light ink fallback, muted/faint mixes, the card steps.
  assert.match(css, /--ah-text:var\(--dsw-alias-label-primary,#1f2328\)/);
  assert.match(css, /--ah-muted:color-mix\(in srgb,var\(--ah-text\) 62%,transparent\)/);
  // Faint text keeps the reference's own ratio to the text colour in each
  // palette (styles.css: --faint is 55% of --text in dark, and a deep grey on
  // white in light), so hints stay readable on both.
  assert.match(css, /\.ah-root\{[^}]*--ah-faint:color-mix\(in srgb,var\(--ah-text\) 66%,transparent\)/);
  assert.match(css, /body\[data-ds-dark-theme\] \.ah-root\{--ah-text:var\(--dsw-alias-label-primary,#f9fafb\);[^}]*--ah-faint:color-mix\(in srgb,var\(--ah-text\) 55%,transparent\)/);
  assert.match(css, /--ah-card:color-mix\(in srgb,var\(--ah-text\) 2%,transparent\)/);
  assert.match(css, /--ah-card-inner:color-mix\(in srgb,var\(--ah-text\) 3\.5%,transparent\)/);
  assert.match(css, /--ah-line:color-mix\(in srgb,var\(--ah-text\) 7%,transparent\)/);
  assert.match(css, /--ah-line-2:color-mix\(in srgb,var\(--ah-text\) 16%,transparent\)/);
  for (const token of ['--ah-success:#3fba50', '--ah-danger:#fa524a', '--ah-warn:#f5a524', '--ah-info:#15a0ec', '--ah-team:#b897fb', '--ah-worktree:#f27fb2', '--ah-plan:#85aeff']) {
    assert.ok(css.includes(token), `missing token ${token}`);
  }
  // 720px content column with the 36/64 vertical rhythm.
  assert.match(css, /\.ah-settings\{width:min\(720px,calc\(100% - 48px\)\);margin:0 auto;padding:36px 0 64px\}/);
  // Outer card 16 + inner card 10 with 6px padding, hairline and a soft shadow.
  assert.match(css, /\.ah-card\{[^}]*border-radius:16px[^}]*box-shadow:var\(--ah-shadow-card\)/);
  assert.match(css, /\.ah-card::before\{content:"";position:absolute;inset:6px[^}]*border-radius:10px/);
  // Rows 40/48, titles 15, subtitles 13, section headings 13 on a 28px row.
  assert.match(css, /\.ah-row\{[^}]*min-height:40px;padding:4px 12px/);
  assert.match(css, /\.ah-row:has\(\.ah-row-label small\)\{min-height:48px\}/);
  assert.match(css, /\.ah-row-label strong\{font-size:15px/);
  assert.match(css, /\.ah-row-label small\{font-size:13px/);
  assert.match(css, /\.ah-heading\{[^}]*min-height:28px;margin:24px 0 6px;padding:0 10px[^}]*font-size:13px/);
  // Controls: the shared 36px button, 32px fields, a 37x24 toggle and a
  // 32px recessed segmented track with a raised hairline thumb.
  assert.match(css, /\.ah-btn\{appearance:none;[^}]*min-height:var\(--ah-ds-btn-h\)[^}]*border-radius:var\(--ah-ds-radius-inner\)[^}]*background:var\(--ah-ds-raised\)/);
  assert.match(css, /\.ah-select,\.ah-input,\.ah-textarea\{[^}]*min-height:32px/);
  assert.match(css, /\.ah-select,\.ah-input,\.ah-textarea\{[^}]*border-radius:var\(--ah-ds-radius-control\)/);
  assert.match(css, /\.ah-switch\{[^}]*width:37px;height:24px/);
  assert.match(css, /\.ah-switch\.is-on \.ah-knob\{left:16px/);
  assert.match(css, /\.ah-seg\{[^}]*height:32px[^}]*border-top-color:var\(--ah-ds-seg-edge-top\)[^}]*background:var\(--ah-ds-card\)/);
  assert.match(css, /\.ah-seg>button\.is-active\{[^}]*box-shadow:var\(--ah-ds-thumb-shadow\)/);
  // Popovers: .ah-pop takes the picker's flat .72 glass; the legacy shell rule
  // is now modal/picker only.
  assert.match(css, /--ah-glass:rgb\(34 34 34 \/ \.82\)/);
  assert.match(css, /\.ah-modal,\.ah-picker\{[^}]*backdrop-filter:blur\(26px\) saturate\(1\.35\)/);
  // Two palettes (design-system.css has one per theme). The light rule is the
  // default and the dark values sit under the host's own switch, so a
  // light-theme host never paints dark glass under dark text.
  assert.match(css, /\.ah-root\{[^}]*--ah-glass:rgb\(255 254 250 \/ \.82\)/);
  assert.match(css, /body\[data-ds-dark-theme\] \.ah-root\{[^}]*--ah-glass:rgb\(34 34 34 \/ \.82\)/);
  assert.match(css, /\.ah-root\{[^}]*--ah-shadow-card:0 1px 2px rgb\(0 0 0 \/ \.04\),0 2px 8px rgb\(0 0 0 \/ \.04\)/);
  assert.match(css, /--ah-info:#2f6fc7/);
  assert.match(css, /--ah-warn:#a8700a/);
  // The value column is as wide as its control, capped by the track: a
  // percentage max-width on the control resolved against that same track.
  assert.match(css, /\.ah-row\{[^}]*grid-template-columns:minmax\(0,1fr\) fit-content\(64%\)/);
  assert.match(css, /\.ah-row:has\(\.ah-seg\)\{grid-template-columns:minmax\(0,1fr\) auto\}/);
  // A modal taller than the viewport keeps its footer in reach.
  assert.match(css, /\.ah-modal-footer\{position:sticky;bottom:0;/);
  // One class, one element: the composer badge is not the team editor's counter.
  assert.equal(css.split('.ah-team-count{').length - 1, 1, 'one .ah-team-count rule');
  assert.match(css, /\.ah-team-model-count\{/);
  assert.ok(source.includes("className: 'ah-team-model-count'"), 'the editor counts with its own class');
  // No literal greys outside the token block: the old #fff/#111/#0d0e10 fills are gone.
  assert.doesNotMatch(css, /#0d0e10|background:#111|background:#fff|color:#111/);
});

test('PandaCode shared tokens: one layer for every panel, light and dark', () => {
  const css = cssSource();
  const exactRule = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return css.match(new RegExp(`(?:^|\\n)${escaped}\\{([^}]+)\\}`))?.[1] ?? '';
  };
  const light = exactRule('.ah-root');
  const dark = exactRule('body[data-ds-dark-theme] .ah-root');
  assert.ok(light && dark, 'both palettes define the shared layer');

  // The canonical PandaCode tokens, the old aliases and the geometry/type/motion scales.
  for (const token of [
    '--ah-ds-card-inner:', '--ah-ds-card-inset:', '--ah-ds-border-strong:', '--ah-ds-chip-border:',
    '--ah-ds-glyph-faint:', '--ah-ds-title-ink:', '--ah-ds-row-ink:', '--ah-ds-row-tracking:',
    '--ah-ds-row-press:', '--ah-ds-fill:', '--ah-ds-fill-hover:', '--ah-ds-track:', '--ah-ds-seg-edge-top:',
    '--ah-ds-seg-edge-bottom:', '--ah-ds-seg-shadow:', '--ah-ds-thumb:', '--ah-ds-thumb-shadow:',
    '--ah-ds-primary-bg:', '--ah-ds-primary-fg:', '--ah-ds-primary-hover:', '--ah-ds-primary-shadow:',
    '--ah-ds-shadow-card:', '--ah-ds-shadow-raised:', '--ah-ds-radius-card:', '--ah-ds-radius-inner:',
    '--ah-ds-radius-control:', '--ah-ds-radius-chip:',
    '--ah-ds-card-pad:', '--ah-ds-row-h:', '--ah-ds-row-h-sub:', '--ah-ds-row-pad-y:',
    '--ah-ds-row-pad-x:', '--ah-ds-row-gap:', '--ah-ds-btn-h:', '--ah-ds-section-gap:',
    '--ah-ds-text-title:', '--ah-ds-text-row-lg:', '--ah-ds-text-body:', '--ah-ds-text-head:', '--ah-ds-text-sub:',
    '--ah-ds-text-ui:', '--ah-ds-text-meta:', '--ah-ds-text-chip:', '--ah-ds-ease-in:',
    '--ah-ds-ease-out:', '--ah-ds-ease-in-curve:', '--ah-ds-ease-out-curve:', '--ah-ds-spring:',
    '--ah-ds-press:', '--ah-ds-inner:', '--ah-ds-radius:', '--ah-ds-shadow:', '--ah-ds-muted:', '--ah-ds-faint:',
  ]) assert.ok(light.includes(token), `shared light token ${token}`);
  assert.ok(light.includes('--ah-ds-card:color-mix(in srgb,var(--ah-text) 3%,transparent)'), 'light card step');
  assert.ok(light.includes('--ah-ds-border:color-mix(in srgb,var(--ah-text) 9%,transparent)'));
  assert.ok(light.includes('--ah-ds-row-hover:color-mix(in srgb,var(--ah-text) 5%,transparent)'));
  assert.ok(light.includes('--ah-ds-primary-bg:var(--ah-text)'));
  assert.ok(light.includes('--ah-ds-primary-fg:var(--ah-bg)'));
  for (const token of [
    '--ah-ds-radius-card:16px', '--ah-ds-radius-inner:10px', '--ah-ds-radius-control:8px',
    '--ah-ds-radius-chip:6px', '--ah-ds-btn-h:36px', '--ah-ds-row-h:38px',
    '--ah-ds-row-h-sub:48px', '--ah-ds-text-title:19px', '--ah-ds-text-head:15.5px', '--ah-ds-text-ui:14px',
    '--ah-ds-text-chip:12.5px', '--ah-ds-ease-in:120ms', '--ah-ds-ease-out:180ms', '--ah-ds-press:.98',
  ]) assert.ok(light.includes(token), `shared scale value ${token}`);
  // The old --ah-* names stay available at the same layer.
  for (const token of [
    '--ah-bg:', '--ah-card:', '--ah-card-inner:', '--ah-line:', '--ah-line-2:', '--ah-raised:',
    '--ah-hover:', '--ah-press:', '--ah-accent:', '--ah-success:', '--ah-danger:', '--ah-warn:', '--ah-info:',
    '--ah-radius-card:', '--ah-radius-inner:', '--ah-radius-control:',
    '--ah-shadow-card:', '--ah-shadow-raised:', '--ah-shadow-track:', '--ah-shadow-thumb:',
  ]) assert.ok(light.includes(token), `legacy token ${token}`);

  // Dark carries the reference's dark steps and keeps geometry shared.
  assert.ok(dark.includes('--ah-ds-card:color-mix(in srgb,var(--ah-text) 2%,transparent)'));
  assert.ok(dark.includes('--ah-ds-card-inner:color-mix(in srgb,var(--ah-text) 2.5%,transparent)'));
  assert.ok(dark.includes('--ah-ds-border:color-mix(in srgb,var(--ah-text) 7%,transparent)'));
  assert.ok(dark.includes('--ah-ds-title-ink:color-mix(in srgb,var(--ah-text) 25%,white)'));
  assert.ok(dark.includes('--ah-ds-primary-bg:color-mix(in srgb,var(--ah-text) 60%,white)'));
  assert.ok(dark.includes('--ah-ds-seg-edge-top:rgb(0 0 0 / .62)'));
  assert.ok(dark.includes('--ah-ds-thumb-shadow:inset 0 1px 0'));
  assert.equal(dark.includes('--ah-ds-radius-card:'), false, 'geometry is shared, not per theme');
  assert.doesNotMatch(exactRule('.ah-team-orchestrator'), /--ah-ds-(card|inner|radius|shadow)/, 'the ladder is not panel-local');

  // Buttons: 36px base, shared radius, raised fill, press scale and colour steps.
  assert.match(exactRule('.ah-btn'), /min-height:var\(--ah-ds-btn-h\)/);
  assert.match(exactRule('.ah-btn'), /border-radius:var\(--ah-ds-radius-inner\)/);
  assert.match(exactRule('.ah-btn'), /background:var\(--ah-ds-raised\)/);
  assert.match(exactRule('.ah-btn'), /scale var\(--ah-ds-spring-duration\)/);
  assert.match(exactRule('.ah-btn:not(:disabled):hover'), /background:color-mix\(in srgb,var\(--ah-text\) 4%,var\(--ah-ds-raised\)\)/);
  assert.match(exactRule('.ah-btn:not(:disabled):active'), /background:var\(--ah-ds-row-press\)/);
  assert.match(exactRule('.ah-btn:not(:disabled,[aria-haspopup]):active'), /scale:var\(--ah-ds-press\)/);
  assert.match(exactRule('.ah-btn-primary'), /background:var\(--ah-ds-primary-bg\)/);
  assert.match(exactRule('.ah-btn-primary'), /color:var\(--ah-ds-primary-fg\)/);
  assert.match(exactRule('.ah-btn-primary:not(:disabled):active'), /background:var\(--ah-ds-primary-hover\)/);

  // Fields: 32px, shared radius, visible 2px ring at 1px offset.
  assert.match(exactRule('.ah-select,.ah-input,.ah-textarea'), /min-height:32px/);
  assert.match(exactRule('.ah-select,.ah-input,.ah-textarea'), /border-radius:var\(--ah-ds-radius-control\)/);
  assert.match(exactRule('.ah-input:focus-visible,.ah-select:focus-visible,.ah-textarea:focus-visible'), /outline:2px solid var\(--ah-accent\)/);
  assert.match(exactRule('.ah-input:focus-visible,.ah-select:focus-visible,.ah-textarea:focus-visible'), /outline-offset:1px/);

  // Segmented control: recessed track, edge tones and a hairline raised thumb.
  assert.match(exactRule('.ah-seg'), /border-top-color:var\(--ah-ds-seg-edge-top\)/);
  assert.match(exactRule('.ah-seg'), /border-bottom-color:var\(--ah-ds-seg-edge-bottom\)/);
  assert.match(exactRule('.ah-seg'), /background:var\(--ah-ds-card\)/);
  assert.match(exactRule('.ah-seg'), /box-shadow:var\(--ah-ds-seg-shadow\)/);
  assert.match(exactRule('.ah-seg>button.is-active'), /background:var\(--ah-ds-thumb\)/);
  assert.match(exactRule('.ah-seg>button.is-active'), /box-shadow:var\(--ah-ds-thumb-shadow\)/);

  // Chip: one fill + one hairline for every panel.
  assert.match(exactRule('.ah-chip'), /height:24px/);
  assert.match(exactRule('.ah-chip'), /border-radius:var\(--ah-ds-radius-chip\)/);
  assert.match(exactRule('.ah-chip'), /background:var\(--ah-ds-fill\)/);
  assert.match(exactRule('.ah-chip'), /box-shadow:inset 0 0 0 1px var\(--ah-ds-chip-border\)/);

  // Status dots: enabled/done states use the ink that clears the chip and card
  // surfaces; the other tones keep their raw state colour as a solid dot.
  for (const [selector, color] of [
    ['.ah-dot.is-on', '--ah-ok-ink'], ['.ah-dot.is-busy', '--ah-accent'], ['.ah-dot.is-warn', '--ah-warn'],
    ['.ah-dot.is-danger', '--ah-danger'], ['.ah-dot.is-info', '--ah-info'], ['.ah-dot.is-done', '--ah-ok-ink'],
    ['.ah-status-dot.is-running', '--ah-info'], ['.ah-status-dot.is-done,.ah-status-dot.is-ok', '--ah-ok-ink'],
    ['.ah-status-dot.is-warn', '--ah-warn'], ['.ah-status-dot.is-danger', '--ah-danger'],
  ]) {
    const value = color.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(exactRule(selector), new RegExp(`background:var\\(${value}\\)`), `${selector} keeps a state colour`);
  }

  // Keyboard focus is never suppressed, and reduced motion removes the press scale.
  assert.match(css, /\.ah-root :focus-visible\{outline:2px solid var\(--ah-accent\);outline-offset:2px\}/);
  assert.match(exactRule('.ah-worker-name:focus-visible'), /outline:2px solid var\(--ah-accent\)/);
  assert.match(exactRule('.ah-board-project-query input:focus-visible'), /outline:2px solid var\(--ah-accent\)/);
  assert.match(exactRule('.ah-picker-search-input:focus-visible'), /box-shadow:inset 0 0 0 1px var\(--ah-ds-border-strong\)/);
  assert.match(exactRule('.ah-picker.is-anchored .ah-picker-search-input:focus-visible'), /box-shadow:inset 0 0 0 1px var\(--ah-ds-border-strong\)/);
  assert.match(css, /@media \(prefers-reduced-motion:reduce\)\{\.ah-root\{--ah-ds-press:1\}/);
});

test('status inks, fallback polarity and the remaining contrast fixes', () => {
  const css = cssSource();
  const exactRule = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return css.match(new RegExp(`(?:^|\\n)${escaped}\\{([^}]+)\\}`))?.[1] ?? '';
  };
  const light = exactRule('.ah-root');
  const dark = exactRule('body[data-ds-dark-theme] .ah-root');

  // Three status inks, each the theme's own state hue pulled toward its text.
  assert.match(light, /--ah-ok-ink:color-mix\(in srgb,var\(--ah-success\) 55%,var\(--ah-text\)\)/);
  assert.match(light, /--ah-danger-ink:color-mix\(in srgb,var\(--ah-danger\) 85%,var\(--ah-text\)\)/);
  assert.match(light, /--ah-warn-ink:color-mix\(in srgb,var\(--ah-warn\) 78%,var\(--ah-text\)\)/);
  // One recipe serves both themes: its vars re-resolve under the dark switch.
  assert.equal(dark.includes('--ah-ok-ink:'), false, 'the dark palette reuses the ink recipe');

  // Every status *text* position uses an ink; raw state hues stay on borders,
  // fills and the solid dot fills (whose color matches their background).
  const nonDotCss = css.split('\n')
    .filter((line) => !/(^|[ ,])\.ah-(dot|status-dot|team-status-dot|team-row-mark)[.{, ]/.test(line))
    .join('\n');
  assert.doesNotMatch(nonDotCss, /color:var\(--ah-(success|danger|warn)\)/, 'no raw state hue is used as text');
  for (const selector of [
    '.ah-chip.is-ok', '.ah-chip.is-warn',
    '.ah-team-orchestrator .ah-team-row-status.is-done',
    '.ah-team-orchestrator .ah-team-row-status.is-warn',
    '.ah-team-orchestrator .ah-team-row-status.is-danger',
    '.ah-team-member-approval-chip', '.ah-team-member-queue-kind', '.ah-team-member-blocker',
    '.ah-error', '.ah-board-detail-error', '.ah-key-warn', '.ah-subagent-state.is-blocked',
  ]) {
    assert.match(exactRule(selector), /color:var\(--ah-(ok|danger|warn)-ink\)/, `${selector} uses a status ink`);
  }

  // The off dot no longer fades the faint ink below the 3:1 graphical step.
  const off = exactRule('.ah-dot.is-off');
  assert.match(off, /background:var\(--ah-muted\)/);
  assert.ok(Number(off.match(/opacity:([\d.]+)/)?.[1] ?? 0) >= .72, 'the off dot keeps at least .72 opacity');

  // The fallback palette has one polarity: light ink on a light page, and an
  // explicit dark ink and dark page under the host's dark switch.
  assert.match(light, /--ah-text:var\(--dsw-alias-label-primary,#1f2328\)/);
  assert.match(light, /--ah-page:var\(--dsw-alias-bg-layer-1,#ffffff\)/);
  assert.match(dark, /--ah-text:var\(--dsw-alias-label-primary,#f9fafb\)/);
  assert.match(dark, /--ah-page:var\(--dsw-alias-bg-layer-1,#151515\)/);

  // Muted moved to 62%, and every text field pins its placeholder ink rather
  // than inheriting the UA's own opacity.
  assert.match(light, /--ah-muted:color-mix\(in srgb,var\(--ah-text\) 62%,transparent\)/);
  const placeholder = exactRule('.ah-input::placeholder,.ah-select::placeholder,.ah-textarea::placeholder');
  assert.match(placeholder, /color:var\(--ah-muted\)/);
  assert.match(placeholder, /opacity:1/);

  // The light raised surface is ink over the page instead of an
  // almost-invisible alpha of the page over itself; dark keeps its own step.
  assert.ok(light.includes('--ah-ds-raised:color-mix(in srgb,var(--ah-text) 5%,var(--ah-bg))'));
  assert.ok(dark.includes('--ah-ds-raised:color-mix(in srgb,var(--ah-text) 4.2%,transparent)'));

  // The effort track never renders a thumb node; no inert thumb styles survive.
  assert.equal(css.includes('.ah-seg-thumb'), false, 'no .ah-seg-thumb rule');
  assert.doesNotMatch(css, /:has\(> \.ah-seg-thumb\)/);
});

test('p6 parity: Agents, Providers and Routing panels mirror the Chinese PandaCode labels', () => {
  const css = cssSource();
  const labels = [
    '默认智能体', '默认模型', '智能体更新', '每轮结束后检查项目',
    '已安装智能体', '检查更新', '刷新智能体', '版本', '位置', '模型', '适配器', '高级', '发现全部模型',
    '已安装', '未安装', '需配置',
    '登录与密钥', '已保存密钥', '来自环境变量', '未配置密钥', '发现模型',
    // The routing page is model-routing.ts: the switch, the mode, the minimum
    // chance of success, the profiler line, the preview, and since the port of
    // model_health.rs and model-tiers.ts the paused models, the models teams
    // may use and their ranks. A cost is the router's estimate in dollars now.
    '模型路由', '本地选择 Worker 模型', '模式', '最低成功率', '分析器', '关键词启发式',
    '试一试', '路由', '难度', '不可用的模型', '全部允许', '立即允许', '用于团队的模型', '模型分级', '未分级', '重置',
  ];
  for (const label of labels) {
    assert.ok(source.includes(label), `missing label ${label}`);
  }
  // The old FrameworkTab header buttons, defaults card and 20-agent summary are gone.
  for (const gone of ['默认设置', '管理本机的 CLI 智能体']) {
    assert.ok(!source.includes(gone), `old FrameworkTab string removed: ${gone}`);
  }
  // The Agents panel itself is fully Chinese; the board/popover pass comes next.
  const frameworkStart = source.indexOf('function FrameworkTab(');
  const frameworkEnd = source.indexOf('function SettingsPage(');
  assert.ok(frameworkStart > 0 && frameworkEnd > frameworkStart, 'FrameworkTab slice');
  const framework = source.slice(frameworkStart, frameworkEnd);
  for (const gone of ["'Default agent'", "'Default model'", "'Agent updates'", "'Project checks after turns'", "'Installed agents'", "'Check updates'", "'Advanced'", "'Refresh agents'", "'Discovering…'"]) {
    assert.ok(!framework.includes(gone), `English label removed from the Agents panel: ${gone}`);
  }
  // One diagnostic row per real harness: GLM/MiMo aliases are filtered out of the list.
  assert.match(source, /const harnesses = useMemo\(\(\) => agents\.filter\(\(item\) => !item\.aliasOf\), \[agents\]\)/);
  // Collapsible connection cards, the model pick control, the segmented mode track and routing rows.
  for (const className of ['ah-agent', 'ah-heading', 'ah-provider-head', 'ah-provider-body', 'ah-pick', 'ah-seg', 'ah-avatar', 'ah-route-row', 'ah-fold-body']) {
    assert.match(css, new RegExp(`\\.${className}[{,.: >]`), `missing css .${className}`);
    assert.match(source, new RegExp("className: [(`'\"][^`'\"\\n]*\\b" + className + "\\b"), `missing class usage ${className}`);
  }
  // Existing endpoints and behaviour are untouched; update checks and installs
  // moved to the real `/updates` pair (p12).
  for (const endpoint of ["'/defaults'", "'/updates/check'", "'/updates/install'", "'/refresh'", "'/providers'", "'/providers/key'", "'/models/discover'", "'/routing'", "'/route'"]) {
    assert.ok(source.includes(endpoint), `missing endpoint ${endpoint}`);
  }
  assert.ok(source.includes("method: 'PUT'"), 'routing/provider saves still PUT');
  assert.ok(source.includes("method: 'DELETE'"), 'key removal still DELETE');
});

test('p6 parity: Agent teams panel mirrors PandaCode and owns no board UI', () => {
  const css = cssSource();
  const tabs = source.match(/label: '(智能体框架|提供方|智能体团队|模型路由)' \}/g) ?? [];
  assert.equal(tabs.length, 4, 'exactly four settings tabs');

  // PandaCode Settings → Agents → Agent teams labels, in Chinese.
  for (const label of ['经典团队设置', '智能体团队', '主导指导', '新建团队', '团队名称', '筛选模型…', '主控', '保存团队', '取消', '使用中', '编辑', '删除']) {
    assert.ok(source.includes(label), `missing label ${label}`);
  }
  assert.ok(source.includes('还没有团队。新建一个团队，选择它可编排的模型和主控模型。'), 'empty state');

  // Team list and inline editor classes (spec §2.3).
  for (const className of ['ah-team-list', 'ah-team-row', 'ah-team-editor', 'ah-team-models', 'ah-team-model', 'ah-team-lead', 'ah-team-model-count', 'ah-team-filter']) {
    assert.match(css, new RegExp(`\\.${className}[{,.: >]`), `missing css .${className}`);
    assert.match(source, new RegExp("className: [(`'\"][^`'\"\\n]*\\b" + className + "\\b"), `missing class usage ${className}`);
  }

  // TeamsTab is the team panel only: no board, approvals, worktrees, modal,
  // worker sessions, architect panel or team messages. The components stay
  // defined for the stage-3 popover/board move.
  const start = source.indexOf('function TeamsTab({ overview }) {');
  const end = source.indexOf('const ROUTING_MODE_OPTIONS', start);
  assert.ok(start > 0 && end > start, 'TeamsTab slice');
  const teamsTab = source.slice(start, end);
  for (const gone of [
    'TaskBoard', 'ApprovalsSection', 'WorktreeSection', 'TeamModal', 'ArchitectPanel', 'TeamMessagesSection',
    'ah-board', 'ah-approvals', 'ah-worktrees', 'ah-wsession', '派发记录',
  ]) {
    assert.ok(!teamsTab.includes(gone), `TeamsTab must not render ${gone}`);
  }
  for (const name of ['function TaskBoard', 'function ApprovalsSection', 'function WorktreeSection', 'function TeamModal', 'function ArchitectPanel', 'function TeamMessagesSection']) {
    assert.ok(source.includes(`${name}(`), `component definition kept: ${name}`);
  }

  // Classic setup toggles defaults; team saves put the whole profile list.
  assert.match(teamsTab, /classicTeamSetup: value/);
  assert.ok(teamsTab.includes("api('/defaults'"), 'classic toggle posts defaults');
  assert.ok(teamsTab.includes("api('/profiles'"), 'team saves put profiles');
  // Saving a team applies nothing (agent-teams.ts `save()` calls
  // `architect_save_profile`; profiles.rs:214 "Named profile edits never
  // silently replace the applied default or current task"): the setup in use
  // stays where it was. It used to activate the saved team, which the
  // original never does; a team is applied by picking it (main.ts
  // `onTeamSelect`). The switch is sent as it is, so a save cannot turn the
  // team back on either.
  assert.ok(teamsTab.includes('activeProfileId: activeId, teamEnabled: teamOn'), 'saving a team keeps the setup in use and the switch as it is');
  assert.ok(teamsTab.includes("mode: 'session'"), 'Lead maps to the session architect');
  assert.ok(teamsTab.includes('`team-${Date.now().toString(36)}`'), 'new team id');
  assert.ok(teamsTab.includes('workspace: \'shared\''), 'profile keeps the shared workspace');

  // Segmented control no longer stretches or overlaps the Mode row.
  assert.match(css, /\.ah-seg\{[^}]*flex:0 0 auto;width:max-content;max-width:100%/);
  assert.match(css, /\.ah-seg>button\{[^}]*flex:0 0 auto/);
  assert.match(css, /\.ah-row:has\(\.ah-seg\) \.ah-row-value\{max-width:100%\}/);

  // Still exactly one polling interval and no extra timer.
  assert.equal(source.match(/setInterval\(/g)?.length, 1, 'single polling timer');
});


test('p6 parity: Architect & workers popover keeps the profile, lead and worker editor', () => {
  const css = cssSource();
  const start = source.indexOf('function TeamModal(');
  const end = source.indexOf('function workerStatusText(');
  assert.ok(start > 0 && end > start, 'TeamModal slice');
  const modal = source.slice(start, end);

  // The popover is fully Chinese: title, kicker, sections, footer.
  assert.ok(source.includes('架构师与工作智能体'), 'Chinese modal title');
  for (const label of [
    '架构师与工作智能体',
    '团队配置',
    '保存为…',
    '计划与审查',
    '主导指导',
    '重置为默认',
    '工作智能体',
    '同时运行',
    '无限',
    '使用单智能体',
    '保存设置',
    '使用外部 CLI',
    '使用当前会话',
    '删除团队配置',
    '外部 CLI 规划',
    '在当前会话中运行',
    'DSH 会话 agent 规划与审查',
    // The dialog says what a CLI lead does, by what is true for that harness
    // here: a session engine route answers the conversation too, any other CLI
    // cannot yet.
    '从下一条消息起回答当前对话，并为派发出去的工作做规划和审查',
    '但还不能回答当前对话',
  ]) {
    assert.ok(source.includes(label), `missing label ${label}`);
  }
  assert.ok(source.includes('共享 checkout · 重叠的写入范围会排队。'), 'shared checkout note');
  assert.ok(modal.includes("h('h3', null, '工作智能体')"), 'workers section heading');
  assert.ok(modal.includes("'添加'"), 'workers add button');
  for (const gone of ["'Architect & workers'", "'Team profile'", "'Lead guidance'", "'Use a single agent'", "'Save setup'", "'At once'", "'Unlimited'"]) {
    assert.ok(!modal.includes(gone), `English popover label removed: ${gone}`);
  }

  // Session mode keeps the optional lead metadata instead of nulling it, and
  // switching to the CLI mode keeps a saved provider.
  assert.ok(modal.includes('{ ...architect, mode'), 'session mode preserves agent/model metadata');
  assert.ok(modal.includes('...architect, mode, agent: architect.agent ?? fallback'), 'cli mode keeps the row already chosen');
  assert.ok(modal.includes("leadHarness = sessionLeads ? 'DSH 会话 agent 规划与审查'"), 'harness label follows the mode');
  // In session mode nothing runs the lead's CLI, so the row names the session, not a stored pick.
  assert.ok(modal.includes("const sessionLeads = architect.mode !== 'cli'"), 'the mode decides who leads');
  assert.ok(modal.includes("const leadAgent = sessionLeads ? null :"), 'no CLI is shown as the lead in session mode');
  // A CLI picked for the architect is the external-planner mode: the pick is never stored unused.
  assert.ok(modal.includes("mode: runnable ? 'cli' : 'session'"), 'picking a runnable CLI switches to external planning');
  assert.equal(modal.includes("architect.mode === 'cli' && !runnable ? 'session' : architect.mode"), false,
    'a pick no longer stays in session mode unused');

  // Profile, save-as, delete, guidance and worker edits still go through the API.
  assert.ok(modal.includes("api('/profiles'"), 'profile save put');
  assert.ok(modal.includes('activeProfileId: activeId'), 'save activates the profile');
  assert.ok(modal.includes('removeProfile'), 'profile delete');
  assert.ok(modal.includes('leadGuidance'), 'lead guidance field');
  assert.ok(modal.includes('addWorker') && modal.includes('removeWorker'), 'worker add/remove');
  assert.ok(modal.includes('maxParallel'), 'maxParallel field');
  assert.ok(modal.includes('Number(draft.maxParallel) === 0'), '0 means unlimited');
  assert.ok(modal.includes("'使用单智能体'"), 'single-agent footer action');
  // "使用单智能体" turns the team off and keeps every setup: the reference's
  // button sends no setup at all (architect.ts `save(true)` →
  // `architect_configure { config: null }`; profiles.rs:271-273 "Saved
  // profiles are kept."). This line used to assert `workers: []`, i.e. the
  // emptied roster the original never writes.
  assert.ok(modal.includes('teamEnabled: false'), 'use a single agent turns the team off explicitly');
  assert.ok(!modal.includes('workers: []'), 'use a single agent never empties the worker list');
  assert.ok(modal.includes("'保存设置'"), 'primary save');
  assert.ok(modal.includes("type: 'submit'"), 'form submit still saves');

  for (const className of ['ah-profile-label', 'ah-architect-chevron', 'ah-mode-line', 'ah-link']) {
    assert.ok(css.includes(`.${className}{`), `missing css .${className}`);
    assert.ok(["className: '", 'className: `'].some((prefix) => source.includes(prefix + className)), `missing class usage ${className}`);
  }
});

test('p6 parity: the team overlay keeps the shared counts and opens the board, messages and settings', () => {
  const css = cssSource();
  const start = source.indexOf('function TeamAction(');
  const end = source.indexOf('function ComposerControls(');
  assert.ok(start > 0 && end > start, 'TeamAction slice');
  const card = source.slice(start, end);

  for (const label of [
    '架构师正在工作', '等待审查', '工作智能体', '团队消息', '暂无工作智能体',
    '架构师与工作智能体', '任务看板', '完成', '运行中', '失败', '工作摘要', '检查点', '会话地址',
  ]) {
    assert.ok(source.includes(label), `missing label ${label}`);
  }
  assert.ok(!source.includes("'CLI 团队'"), 'old CLI 团队 trigger label removed');
  assert.ok(card.includes('agentRows.map(renderRow)'), 'one merged list renders every working agent once');
  assert.ok(card.includes('activeStatusRows') && card.includes('settledStatusRows'),
    'both status feeds still contribute rows');
  assert.ok(card.includes('memberRows'), 'the member directory is the same list');
  assert.ok(card.includes('overview.reload()'), 'team control and approvals reload the overview');
  // One shared rule drives both team badges (p14): the header count and the
  // composer badge read the same overview, so the two numbers cannot disagree.
  const countRule = source.slice(source.indexOf('function teamCounts('), source.indexOf('function teamCountNode('));
  assert.ok(countRule.includes("task.stage === 'review'"), 'review stage drives the header status');
  assert.ok(card.includes("counts.reviewTasks > 0"), 'the header states a pending review');
  assert.ok(card.includes("teamCountNode(counts, 'ah-trigger-count')"), 'the header badge is the shared count node');
  assert.ok(card.includes('data-team-item-count'), 'the overlay states its own item count');
  assert.ok(card.includes('setTeamOpen(true)'), 'opens the 架构师与工作智能体 popover');
  assert.ok(card.includes('setBoardOpen(true)'), 'opens the project board from team settings');
  assert.ok(source.includes('TeamMessagesSection'), 'the message view reuses the existing section');
  assert.ok(card.includes('onMessages: openMessages'), 'team settings can also open the message view');
  assert.equal(card.includes("'data-team-panel'"), false, 'the header link row is gone');
  assert.ok(card.includes("title: '团队'"), 'trigger tooltip');
  assert.ok(card.includes('icons.team'), 'people icon trigger');

  for (const className of ['ah-team-row', 'ah-team-row-mark', 'ah-team-row-status', 'ah-team-empty', 'ah-team-btn']) {
    assert.ok(css.includes(`.${className}{`), `missing css .${className}`);
    assert.match(source, new RegExp("className: [(`'\"][^`'\"\\n]*\\b" + className + "\\b"), `missing class usage ${className}`);
  }
  assert.ok(card.includes('className: `ah-root ah-trigger'), 'header trigger carries the ah-root token scope');
  assert.equal(css.includes('.ah-team-tabs'), false, 'the segmented tabs are gone');
  assert.equal(css.includes('.ah-team-config-section'), false, 'the team config card is gone');
});

test('p6 parity: Project board is a full-page overlay with stages, cards, detail and dialog', () => {
  const css = cssSource();
  const start = source.indexOf('function ProjectBoard(');
  const end = source.indexOf('function ApprovalsSection(');
  assert.ok(start > 0 && end > start, 'ProjectBoard slice');
  const board = source.slice(start, end);
  const parts = source.slice(source.indexOf('function BoardCard('), end);
  const cssStart = css.indexOf('.ah-board-overlay{');
  const cssEnd = css.indexOf('@media (max-width:640px){', cssStart);
  assert.ok(cssStart > 0 && cssEnd > cssStart, 'board css slice');
  const boardCss = css.slice(cssStart, cssEnd);

  // Chinese board labels: the page, the header, the four stages, the empties.
  for (const label of [
    '任务看板', '全部项目', '待处理', '进行中', '待审查', '已结算', '添加任务',
    '想法等待开始', '工作在这里发生', '等你反馈', '已结算完成',
    '运行记录', '工作智能体对话', '确认删除', '重新打开', '结算', '重试', '停止', '删除',
    '智能体', '审批', '工作树', '描述', '取消', '任务详情', '共享 checkout',
  ]) {
    assert.ok(source.includes(label), `missing label ${label}`);
  }
  // No faked GitHub import and no comments column on the board.
  assert.ok(!source.includes('Import from GitHub'), 'no fake GitHub import');
  assert.ok(!source.includes('Comments'), 'no comments section');

  // Fixed full-screen overlay above the Team popover/modal, on a dark page.
  assert.match(css, /\.ah-overlay\{[^}]*z-index:1200/);
  assert.match(boardCss, /\.ah-board-overlay\{position:fixed;inset:0;z-index:1300[^}]*background:var\(--ah-page\)/);
  assert.match(boardCss, /\.ah-board-overlay\{[^}]*padding:28px 24px 12px/);
  assert.match(boardCss, /\.ah-board-grid\{display:grid;grid-template-columns:repeat\(4,minmax\(190px,1fr\)\);gap:12px/);
  assert.match(boardCss, /\.ah-board-col\{[^}]*border-radius:16px/);
  assert.match(boardCss, /\.ah-board-col::before\{content:"";position:absolute;inset:6px[^}]*border-radius:10px/);
  assert.match(boardCss, /\.ah-board-card\{[^}]*border:1px solid var\(--ah-line\)[^}]*box-shadow:var\(--ah-shadow-card\)/);
  assert.match(boardCss, /\.ah-board-detail\{[^}]*flex:0 0 400px;width:400px/);
  assert.match(boardCss, /\.ah-board-card-desc\{[^}]*white-space:pre-wrap[^}]*overflow-wrap:anywhere/);
  // A mask that fades the picker rail's bottom edge is the reference's own (`model-menu-rail.has-more`): not a colour gradient.
  assert.doesNotMatch(withoutMasks(boardCss), /gradient/, 'no colour gradients on the board');

  // Required class names exist in the stylesheet and are used by the component.
  for (const className of [
    'ah-board-overlay', 'ah-board-top', 'ah-board-eyebrow', 'ah-board-grid', 'ah-board-col',
    'ah-board-col-head', 'ah-board-cards', 'ah-board-card', 'ah-board-card-meta', 'ah-board-card-start',
    'ah-board-empty', 'ah-board-detail', 'ah-board-dialog',
  ]) {
    assert.match(css, new RegExp(`\\.${className}[{,.: >]`), `missing css .${className}`);
    assert.match(source, new RegExp("className: [(`'\"][^`'\"\\n]*\\b" + className + "\\b"), `missing class usage ${className}`);
  }
  for (const className of ['ah-board-detail-toolbar', 'ah-board-detail-title', 'ah-board-detail-meta', 'ah-board-detail-actions', 'ah-board-detail-notice', 'ah-board-detail-section', 'ah-board-detail-empty']) {
    assert.match(boardCss, new RegExp(`\\.${className}[{,.: >]`), `missing css .${className}`);
    assert.match(parts, new RegExp("className: [(`'\"][^`'\"\\n]*\\b" + className + "\\b"), `missing class usage ${className}`);
  }

  // Every task action posts to the existing p5 endpoints and reloads the overview.
  for (const endpoint of ["'/tasks/start'", "'/tasks/stop'", "'/tasks/settle'", "'/tasks/reopen'", "'/tasks'"]) {
    assert.ok(board.includes(endpoint), `missing endpoint ${endpoint}`);
  }
  assert.ok(board.includes('wait: false'), 'start does not block');
  assert.ok(board.includes('method: \'DELETE\''), 'delete removes the task');
  assert.ok(board.includes('pendingApproval'), 'full tasks surface their approval inline');
  assert.ok(board.includes('data?.host?.cwd'), 'workspace name comes from overview.host.cwd');
  assert.ok(parts.includes('workersById.get(selected.workerId)'), 'detail shows the persistent worker');
  assert.ok(parts.includes('slice(-10)'), 'last ten transcript turns');
  assert.ok(parts.includes('liveOutput'), 'live worker output');
  assert.ok(!board.includes('POLL_MS'), 'overview refresh is owned by the shared hook');

  // The status card footer opens the board and renders it outside the popover,
  // so re-rendering the popover cannot unmount the page.
  const teamStart = source.indexOf('function TeamAction(');
  const teamEnd = source.indexOf('function ComposerControls(');
  const card = source.slice(teamStart, teamEnd);
  assert.ok(card.includes('const [boardOpen, setBoardOpen] = useState(false)'), 'board state');
  assert.ok(card.includes('任务看板'), 'footer trigger');
  assert.ok(card.includes('setBoardOpen(true)'), 'trigger opens the board');
  assert.ok(card.includes('boardOpen ? h(ProjectBoard'), 'board rendered from the status card');
  assert.ok(card.includes('onBoard: () =>'), 'team popover can jump to the board');

  const modal = source.slice(source.indexOf('function TeamModal('), source.indexOf('function workerStatusText('));
  assert.ok(modal.includes('onBoard ? h('), 'team popover footer board button');
});

test('p6 parity: Project board renders its stages, cards and detail markup', () => {
  // The components are private to the factory; expose them for a render smoke
  // test (the source itself is unchanged on disk).
  const marker = "return { name: 'dsh-command-deck', inject, apply };";
  assert.ok(source.includes(marker), 'factory return');
  const probe = source.replace(marker, 'window.__probe = { ProjectBoard, BoardCard, BoardDetail, BoardDialog }; ' + marker);

  const modules = [];
  const calls = [];
  const failureReason = 'The worker connection changed while the task was waiting for a native session. ' +
    'The previous run could not be resumed, so review the partial workspace changes before retrying. '.repeat(3);
  const overview = {
    data: {
      host: { cwd: 'C:\\work\\orbit' },
      pendingApprovals: 2,
      tasks: [
        { id: 'task-1', title: 'Refine the navigation', description: 'Tighten the board header', stage: 'pending', agent: 'codex', model: 'gpt-5', approval: 'ask', cwd: '', worktreeId: null, workerId: null, error: null, updatedAt: 3, runs: [] },
        { id: 'task-2', title: 'Offline sync', description: 'Pull the reading list', stage: 'in_progress', agent: 'codex', model: 'gpt-5', approval: 'full', cwd: 'C:\\work\\orbit', worktreeId: 'wt-1', workerId: 'worker-1', error: failureReason, updatedAt: 2, runs: [{ status: 'done', startedAt: 1, outputPreview: 'ok' }] },
        { id: 'task-3', title: 'Old run should not look live', description: '', stage: 'completed', agent: 'codex', model: 'gpt-5', approval: 'ask', cwd: 'C:\\work\\orbit', worktreeId: null, workerId: null, error: null, updatedAt: 1, runs: [{ status: 'running', startedAt: 0 }] },
        { id: 'task-4', title: 'Current worker stays live', description: '', stage: 'in_progress', agent: 'codex', model: 'gpt-5', approval: 'ask', cwd: 'C:\\work\\orbit', worktreeId: null, workerId: 'worker-2', error: null, updatedAt: 0, runs: [{ status: 'done', startedAt: 0 }] },
      ],
      agents: [
        { id: 'codex', name: 'Codex', team: true, installed: true, color: '#333333', letter: 'C', models: ['gpt-5'] },
        { id: 'claude', name: 'Claude Code', team: true, installed: true, color: '#444444', letter: 'A', models: ['sonnet-5'] },
      ],
      workers: [
        { id: 'worker-1', name: 'Worker 1', agent: 'claude', model: 'sonnet-5', status: 'idle', turns: 1, liveOutput: 'streaming…', transcript: [{ role: 'user', text: 'go', at: 1 }, { role: 'assistant', text: 'done', at: 2 }] },
        { id: 'worker-2', name: 'Worker 2', agent: 'codex', model: 'gpt-5', status: 'running', turns: 1, transcript: [] },
      ],
      worktrees: [{ id: 'wt-1', branch: 'task/offline-sync', status: 'active' }],
    },
    reload: async () => { calls.push('reload'); },
  };

  const document = {
    head: { appendChild: () => {} },
    body: { appendChild: () => {} },
    querySelector: () => null,
    createElement: () => ({ dataset: {}, style: {}, textContent: '', appendChild: () => {} }),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const context = {
    window: { __ModuleLoader__: { load: (config) => modules.push(config) }, addEventListener: () => {}, removeEventListener: () => {} },
    document,
    navigator: { clipboard: { writeText: async () => {} } },
    fetch: async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 200, text: async () => '{"ok":true}' };
    },
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    console,
  };
  vm.createContext(context);
  vm.runInContext(probe, context, { filename: 'client/client.js' });
  const factory = modules[0].factory;
  const react = fakeReact();
  factory(() => react);
  const { ProjectBoard, BoardDetail, BoardDialog } = context.window.__probe;
  assert.equal(typeof ProjectBoard, 'function');

  // Walk the element tree (fake React returns [type, props, ...children]).
  const nodes = [];
  const texts = [];
  const walk = (node) => {
    if (node === null || node === undefined || node === false || node === true) return;
    if (Array.isArray(node)) {
      if (typeof node[0] === 'function') {
        // fake React does not expand components; call them here.
        walk(node[0](node[1]));
        return;
      }
      if (typeof node[0] === 'string') {
        nodes.push(node);
        for (const child of node.slice(2)) walk(child);
        return;
      }
      for (const child of node) walk(child);
      return;
    }
    if (typeof node === 'string' || typeof node === 'number') texts.push(String(node));
  };
  const classesOf = () => nodes.map((node) => String(node[1]?.className ?? ''));
  const hasClass = (value) => nodes.some((node) => String(node[1]?.className ?? '').split(' ').includes(value));

  walk(ProjectBoard({ overview, onClose: () => {} }));
  for (const className of ['ah-board-overlay', 'ah-board-top', 'ah-board-eyebrow', 'ah-board-grid', 'ah-board-col', 'ah-board-col-head', 'ah-board-cards', 'ah-board-card', 'ah-board-card-meta', 'ah-board-card-start', 'ah-board-empty']) {
    assert.ok(hasClass(className), `rendered ${className}`);
  }
  const classes = classesOf();
  const countClass = (value) => classes.filter((item) => item.split(' ').includes(value)).length;
  assert.equal(countClass('ah-board-col'), 4, 'four stage columns');
  assert.equal(countClass('ah-board-card'), 4, 'four task cards');
  assert.equal(countClass('ah-board-empty'), 1, 'the empty review column gets a placeholder');
  assert.equal(countClass('ah-board-running'), 1, 'a completed task does not inherit its old running turn, while a linked running worker stays live');
  const text = texts.join(' | ');
  for (const label of ['任务看板', '全部项目', '待处理', '进行中', '待审查', '已结算', '添加任务']) {
    assert.ok(text.includes(label), `rendered label ${label}`);
  }
  // The empty review column carries its placeholder.
  for (const empty of ['等你反馈']) {
    assert.ok(text.includes(empty), `rendered empty ${empty}`);
  }
  assert.ok(text.includes('Refine the navigation'), 'task title');
  assert.ok(text.includes('orbit'), 'workspace basename from host.cwd');
  assert.ok(text.includes(failureReason), 'the board card keeps the complete failure reason');
  assert.ok(text.includes('Old run should not look live'), 'completed task fixture');
  assert.ok(text.includes('Current worker stays live'), 'live worker fixture');
  assert.ok(text.includes('Claude Code · sonnet-5'), 'the card shows the runtime CLI/model after failover');

  // The card's start button posts wait:false and reloads through the shared hook.
  const startButton = nodes.find((node) => String(node[1]?.className ?? '').split(' ').includes('ah-board-card-start'));
  assert.ok(startButton, 'render a start button');
  assert.ok(startButton.includes('启动'), 'start button label');
  return Promise.resolve(startButton[1].onClick()).then(() => {
    const post = calls.find((entry) => entry && entry.url === '/plugin/dsh-agent-deck/tasks/start');
    assert.ok(post, 'start posts to the tasks endpoint');
    assert.equal(post.init.method, 'POST');
    assert.equal(post.init.body, '{"id":"task-1","wait":false}');
    assert.ok(calls.includes('reload'), 'the board reloads the shared overview');

    // Detail panel: stage toolbar, primary action, runs, worker transcript.
    nodes.length = 0;
    texts.length = 0;
    walk(BoardDetail({
      task: overview.data.tasks[1],
      agent: overview.data.agents[0],
      agents: overview.data.agents,
      worker: overview.data.workers[0],
      worktree: overview.data.worktrees[0],
      workspace: 'orbit',
      busy: false,
      confirmDelete: false,
      notice: { taskId: 'task-2', title: '需要审批', detail: 'full 权限任务 · 批准后再次点击启动。' },
      onClose: () => {},
      onStart: () => {},
      onStop: () => {},
      onSettle: () => {},
      onReopen: () => {},
      onDelete: () => {},
    }));
    for (const className of ['ah-board-detail', 'ah-board-detail-toolbar', 'ah-board-detail-title', 'ah-board-detail-meta', 'ah-board-detail-actions', 'ah-board-detail-error', 'ah-board-detail-notice']) {
      assert.ok(hasClass(className), `detail renders ${className}`);
    }
    const detailText = texts.join(' | ');
    for (const label of ['进行中', 'Offline sync', 'task/offline-sync', 'Claude Code', 'sonnet-5', '重试任务', failureReason, '删除', '运行记录', '工作智能体对话', '需要审批', 'streaming…', 'done']) {
      assert.ok(detailText.includes(label), `detail shows ${label}`);
    }
    assert.ok(!detailText.includes('停止'), 'a finished run offers no stop');
    const detailError = nodes.find((node) => String(node[1]?.className ?? '').split(' ').includes('ah-board-detail-error'));
    assert.ok(detailError, 'task error is rendered in the detail panel');
    assert.equal(detailError[2], failureReason, 'the detail preserves the full, selectable error text');
    assert.equal(detailError[1]['aria-label'], '失败原因');
    const actionsIndex = nodes.findIndex((node) => String(node[1]?.className ?? '').split(' ').includes('ah-board-detail-actions'));
    const noticeIndex = nodes.findIndex((node) => String(node[1]?.className ?? '').split(' ').includes('ah-board-detail-notice'));
    assert.ok(actionsIndex < nodes.indexOf(detailError) && nodes.indexOf(detailError) < noticeIndex,
      'failure reason sits between the retry controls and the remaining task details');
    const detailErrorRule = cssSource().match(/\.ah-board-detail-error\{[^}]+\}/)?.[0] ?? '';
    for (const style of ['white-space:pre-wrap', 'overflow-wrap:anywhere', 'user-select:text']) {
      assert.ok(detailErrorRule.includes(style), `detail error CSS includes ${style}`);
    }

    // A linked worker's failure is shown when the task itself has no reason.
    nodes.length = 0;
    texts.length = 0;
    const workerFailure = 'Native session closed before the task finished.';
    walk(BoardDetail({
      task: { ...overview.data.tasks[1], error: null },
      agent: overview.data.agents[0],
      agents: overview.data.agents,
      worker: { ...overview.data.workers[0], status: 'interrupted', error: workerFailure },
      worktree: overview.data.worktrees[0],
      workspace: 'orbit',
      busy: false,
      confirmDelete: false,
      notice: null,
    }));
    assert.equal(nodes.find((node) => String(node[1]?.className ?? '').split(' ').includes('ah-board-detail-error'))?.[2], workerFailure,
      'the current interrupted worker error fills an empty task error');

    // A matching running worker swaps the primary action for the working state and adds Stop.
    nodes.length = 0;
    texts.length = 0;
    walk(BoardDetail({
      task: { ...overview.data.tasks[1], worktreeId: null, runs: [{ status: 'running', startedAt: 1 }] },
      agent: overview.data.agents[0],
      agents: overview.data.agents,
      worker: { ...overview.data.workers[0], status: 'running' },
      worktree: null,
      workspace: 'orbit',
      busy: false,
      confirmDelete: true,
      notice: null,
      onClose: () => {},
      onStart: () => {},
      onStop: () => {},
      onSettle: () => {},
      onReopen: () => {},
      onDelete: () => {},
    }));
    const liveText = texts.join(' | ');
    for (const label of ['智能体工作中', '停止', '确认删除', '共享 checkout', '运行记录']) {
      assert.ok(liveText.includes(label), `live detail shows ${label}`);
    }

    // Add-task dialog: the six fields, the worktree select and the submit wiring.
    const changes = [];
    let submitted = 0;
    let closed = 0;
    const draft = { title: 'Ship it', description: 'Do the thing', agent: 'codex', approval: 'full', worktreeId: 'wt-1' };
    const dialog = BoardDialog({
      draft,
      busy: false,
      error: '',
      selectable: overview.data.agents,
      activeWorktrees: overview.data.worktrees,
      workspace: 'orbit',
      onChange: (patch) => changes.push(patch),
      onCreate: () => { submitted += 1; },
      onClose: () => { closed += 1; },
    });
    nodes.length = 0;
    texts.length = 0;
    walk(dialog);
    for (const className of ['ah-board-dialog', 'ah-board-dialog-head', 'ah-board-dialog-foot', 'ah-board-field']) {
      assert.ok(hasClass(className), `dialog renders ${className}`);
    }
    const dialogText = texts.join(' | ');
    for (const label of ['添加任务', '标题', '描述', '智能体', '审批', '工作树', '共享 checkout · orbit', 'task/offline-sync', '完全访问', '取消']) {
      assert.ok(dialogText.includes(label), `dialog shows ${label}`);
    }
    const form = nodes.find((node) => String(node[1]?.className ?? '') === 'ah-board-dialog');
    form[1].onSubmit({ preventDefault: () => {} });
    assert.equal(submitted, 1, 'submit creates the task');
    const titleInput = nodes.find((node) => node[0] === 'input' && node[1]?.className === 'ah-input');
    titleInput[1].onChange({ target: { value: 'Next' } });
    assert.equal(JSON.stringify(changes), '[{"title":"Next"}]', 'inputs patch the draft');
    const closeButton = nodes.find((node) => node[1]?.className === 'ah-icon-btn');
    closeButton[1].onClick();
    assert.equal(closed, 1, 'close dismisses the dialog');

    // ProjectBoard wires the dialog and defaults the page to a clean draft.
    const boardSource = source.slice(source.indexOf('function ProjectBoard('), source.indexOf('function ApprovalsSection('));
    assert.ok(boardSource.includes('h(BoardDialog, {'), 'board renders the dialog');
    for (const key of ['draft,', 'onChange:', 'onCreate:', 'onClose:', 'selectable,', 'activeWorktrees:']) {
      assert.ok(boardSource.includes(key), `dialog prop ${key}`);
    }
  });
});

test('project board filters by directory and creates tasks in the chosen project', async () => {
  const runtime = hookRuntime();
  const { probe, calls, storage } = probeClient(runtime.hooks);
  const north = 'D:\\north\\client';
  const south = 'D:\\south\\client';
  const empty = 'D:\\empty';
  const items = [
    { path: north, title: 'client', sessionIds: ['current'] },
    { path: south, title: 'client' },
    { path: empty, title: 'Empty workspace' },
  ];
  probe.hostServices.boardWorkspaces = { subscribe() {}, getSnapshot: () => ({ items }) };
  const tasks = [
    { id: 'north', title: 'North task', cwd: 'd:/NORTH/client/', stage: 'pending' },
    { id: 'south', title: 'South task', worktreeId: 'south-tree', cwd: 'D:\\checkouts\\south-tree', stage: 'pending' },
  ];
  const worktrees = [
    { id: 'north-tree', repo: north, branch: 'north-feature', status: 'active' },
    { id: 'south-tree', repo: south, branch: 'south-feature', status: 'active' },
  ];
  runtime.mount(probe.ProjectBoard, { overview: { data: { tasks, worktrees, host: { cwd: 'D:\\app', platform: 'win32' } } }, sessionId: 'current' });
  const view = () => walkTree(runtime.tree, runtime.run);
  const find = (prop, value) => view().nodes.find(node => node[1]?.[prop] === value);
  const openFilter = () => find('aria-label', '筛选项目')[1].onClick();
  const cards = () => view().nodes.filter(node => classesOfNode(node).includes('ah-board-card-open'))
    .map(node => textOfNode(node, runtime.run));
  const add = () => view().nodes.find(node => node[0] === 'button' && node.includes('添加任务'))[1].onClick();
  const pendingCount = () => walkTree(find('data-stage', 'pending'), runtime.run).nodes
    .find(node => classesOfNode(node).includes('ah-board-count'))[2];
  assert.equal(pendingCount(), '2');
  add();
  assert.match(textOfNode(find('aria-label', '任务所属项目'), runtime.run), /north/);
  find('aria-label', '关闭添加任务')[1].onClick();
  openFilter();
  find('aria-label', '搜索项目')[1].onChange({ target: { value: 'south' } });
  assert.ok(!view().nodes.find(node => node[0] === 'button' && node[1]?.title === north));
  find('title', south)[1].onClick();
  assert.equal(storage.get('ah:board-project'), 'd:/south/client');
  assert.equal(pendingCount(), '1');
  assert.equal(cards().length, 1);
  assert.match(cards()[0], /South task/);
  add();
  assert.match(textOfNode(find('aria-label', '任务所属项目'), runtime.run), /south/);
  assert.ok(view().texts.includes('south-feature'));
  assert.ok(!view().texts.includes('north-feature'));
  view().nodes.find(node => node[0] === 'select' && walkTree(node, runtime.run).texts.includes('south-feature'))[1]
    .onChange({ target: { value: 'south-tree' } });
  find('placeholder', '让智能体做什么？')[1].onChange({ target: { value: 'New scoped task' } });
  view().nodes.find(node => node[0] === 'form' && node[1]?.['aria-label'] === '添加任务')[1].onSubmit({ preventDefault() {} });
  await flushAsync();
  const post = calls.find(call => call.init.method === 'POST' && String(call.url).endsWith('/tasks'));
  assert.equal(JSON.parse(post.init.body).cwd, south);
  assert.equal(JSON.parse(post.init.body).worktreeId, 'south-tree');
  openFilter();
  find('title', empty)[1].onClick();
  assert.equal(pendingCount(), '0');
  openFilter();
  view().nodes.find(node => node[0] === 'button' && textOfNode(node, runtime.run) === '全部项目')[1].onClick();
  assert.equal(pendingCount(), '2');
});

test('p6/p8 parity: composer controls use the official input-right slot', () => {
  const start = source.indexOf('function ComposerControls(');
  const end = source.indexOf('/* --------------------------------------------------------------- plugin */');
  assert.ok(start > 0 && end > start, 'ComposerControls slice');
  const controls = source.slice(start, end);
  assert.ok(controls.includes('useOverview({ sessionId })'), 'scopes the shared overview hook to the composer session');
  assert.ok(!controls.includes('setInterval('), 'no second poll timer');
  assert.ok(controls.includes('ah-composer-controls'), 'one compact group');
  assert.ok(controls.includes("className: 'ah-root ah-composer-controls'"), 'ah-root token scope');
  // The CLI/model button is the fallback: it yields to ComposerModelSeat.
  assert.ok(controls.includes('seatOwned ? null : h(\'button\''), 'CLI/model control yields to the model seat');
  assert.ok(controls.includes('useExternalStore(seatStore.subscribe, seatStore.getSnapshot)'), 'follows the seat owner');
  assert.ok(controls.includes("className: 'ah-cli-btn'"), 'CLI/model control');
  assert.ok(controls.includes('agentAvatar(currentHarness'), 'agent avatar');
  assert.ok(controls.includes("title: '选择 CLI 和模型'"), 'Chinese tooltip');
  assert.ok(controls.includes("'aria-label': '选择 CLI 和模型'"), 'Chinese aria label');
  assert.ok(controls.includes('effortLabelOf(effort)'), 'effort label when set');
  assert.ok(controls.includes("className: 'ah-team-btn'"), 'team button');
  assert.ok(controls.includes('icons.team'), 'people icon');
  assert.ok(controls.includes('TeamModal'), 'opens the team popover');
  assert.ok(controls.includes('ModelPicker'), 'opens the shared model picker');
  assert.ok(controls.includes('runnableOnly: true'), 'only runnable harnesses');
  assert.ok(controls.includes('postDefaults(defaults, catalog, selection)'), 'posts the selection');
  assert.ok(controls.includes('overview.reload()'), 'reloads after saving');
  assert.ok(controls.includes('teamCounts(data, sessionId)'), 'the badge uses the shared count rule');
  assert.ok(controls.includes("teamCountNode(counts, 'ah-team-count')"), 'the badge is the shared count node');
  // One save for the fallback button and the seat's picker: the whole default
  // triple on top of the saved defaults.
  const save = source.slice(source.indexOf('async function postDefaults('), source.indexOf('const seatStore = '));
  assert.ok(save.includes("api('/defaults'"), 'posts to /defaults');
  assert.ok(save.includes('...defaults'), 'preserves the other defaults fields');
  assert.ok(save.includes('providerIdForSend(catalog, selection.agent, selection.providerId)'), 'drops a mismatched provider');
  assert.ok(save.includes('effort: selection.effort ?? null'), 'sends the effort');
  const countRule = source.slice(source.indexOf('function teamCounts('), source.indexOf('function teamCountNode('));
  assert.ok(countRule.includes("worker.status === 'running'"), 'counts running workers');
  assert.ok(countRule.includes("task.stage === 'in_progress'"), 'counts active tasks');

  const apply = source.slice(source.indexOf('function apply(ctx)'));
  assert.ok(apply.includes("ctx.slots.inject('conversation.input.right'"), 'official slot injection');
  assert.ok(apply.includes("name: 'conversation.input.right'"), 'slot registration name');
  assert.ok(apply.includes("id: 'agent-hub-composer'"), 'slot registration id');
  assert.ok(apply.includes('order: 100'), 'slot order');
  assert.ok(apply.includes('}, ComposerControls)'), 'composer component registered');
  // Every slot injection is guarded so a missing slot cannot break the plugin.
  assert.equal(apply.split('ctx.slots.inject(').length - 1, 18, 'slot registrations through the official slots');
  const slotSetup = apply.slice(apply.indexOf("ctx.inject?.(['shortcuts'"));
  assert.equal(slotSetup.split('try {').length - 1, 12, 'slot and draft operations have cleanup guards');
});

/* ---------------------------------------------------- stage 3B: board panels */

function loadClientProbe() {
  const marker = "return { name: 'dsh-command-deck', inject, apply };";
  assert.ok(source.includes(marker), 'factory return');
  const probe = source.replace(marker, 'window.__probe = { ProjectBoard, BoardDrawer, WorkersPanel, teamCounts, teamCountNode }; ' + marker);
  const modules = [];
  const calls = [];
  const document = {
    head: { appendChild: () => {} },
    body: { appendChild: () => {} },
    querySelector: () => null,
    createElement: () => ({ dataset: {}, style: {}, textContent: '', appendChild: () => {} }),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const context = {
    window: { __ModuleLoader__: { load: (config) => modules.push(config) }, addEventListener: () => {}, removeEventListener: () => {} },
    document,
    navigator: { clipboard: { writeText: async () => {} } },
    fetch: async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 200, text: async () => '{"ok":true}' };
    },
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    console,
  };
  vm.createContext(context);
  vm.runInContext(probe, context, { filename: 'client/client.js' });
  modules[0].factory(() => fakeReact());
  return { probe: context.window.__probe, calls, context };
}

function treeWalker() {
  const nodes = [];
  const texts = [];
  const walk = (node) => {
    if (node === null || node === undefined || node === false || node === true) return;
    if (Array.isArray(node)) {
      if (typeof node[0] === 'function') {
        walk(node[0](node[1]));
        return;
      }
      if (typeof node[0] === 'string') {
        nodes.push(node);
        for (const child of node.slice(2)) walk(child);
        return;
      }
      for (const child of node) walk(child);
      return;
    }
    if (typeof node === 'string' || typeof node === 'number') texts.push(String(node));
  };
  const hasClass = (value) => nodes.some((node) => String(node[1]?.className ?? '').split(' ').includes(value));
  const countClass = (value) => nodes.filter((node) => String(node[1]?.className ?? '').split(' ').includes(value)).length;
  const reset = () => { nodes.length = 0; texts.length = 0; };
  return { nodes, texts, walk, hasClass, countClass, reset };
}

test('p6 parity: board header opens Approvals, Worktrees, Workers, Messages and Architect in one drawer', () => {
  const css = cssSource();
  const panelCssStart = css.indexOf('.ah-board-panel-btn{');
  const panelCssEnd = css.indexOf('@media (max-width:1100px){', panelCssStart);
  assert.ok(panelCssStart > 0 && panelCssEnd > panelCssStart, 'panel css slice');
  const panelCss = css.slice(panelCssStart, panelCssEnd);
  const start = source.indexOf('function BoardDrawer(');
  const end = source.indexOf('function ApprovalsSection(');
  assert.ok(start > 0 && end > start, 'drawer/workers slice');
  const board = source.slice(source.indexOf('function ProjectBoard('), end);
  const drawerSource = source.slice(start, source.indexOf('function WorkersPanel('));

  // Every panel is an enabled header button with its live count.
  for (const label of ['审批', '工作树', '工作智能体', '消息', '架构师']) {
    assert.ok(board.includes("}, '" + label + "'"), 'panel button ' + label);
  }
  assert.ok(!board.includes('disabled: true'), 'no disabled header panel buttons');
  for (const key of ['approvals', 'worktrees', 'workers', 'messages', 'architect']) {
    assert.ok(board.includes("openPanel('" + key + "')"), 'panel trigger ' + key);
  }
  assert.ok(board.includes('pendingApprovals') && board.includes('activeWorktrees.length') && board.includes('messages.length'), 'panel counts');
  // One drawer at a time and no detail panel beside it.
  assert.ok(board.includes('setPanel((current) => (current === next ? '), 'panel toggles');
  assert.ok(board.includes("setPanel('');"), 'selecting a task closes the drawer');
  assert.ok(board.includes('panel\n          ? h(BoardDrawer'), 'drawer is exclusive with the detail panel');

  // The drawer mounts the existing sections with the shared overview, not copies.
  for (const name of ['ApprovalsSection', 'WorktreeSection', 'WorkersPanel', 'ArchitectPanel']) {
    assert.ok(board.includes('h(' + name + ', { overview: panelOverview })'), name + ' mounted in the drawer');
  }
  assert.ok(board.includes('h(TeamMessagesSection, { overview: sessionId ? coordinationOverview : panelOverview })'));
  assert.ok(board.includes(": '架构师',"), 'drawer title list');

  // Drawer chrome: header title + close, card surface, 420px.
  assert.ok(drawerSource.includes("className: 'ah-board-drawer'"), 'drawer surface');
  assert.ok(drawerSource.includes("className: 'ah-board-drawer-head'"), 'drawer head');
  assert.ok(drawerSource.includes("className: 'ah-board-drawer-body'"), 'drawer body');
  assert.ok(drawerSource.includes('`关闭 ${title}`'), 'drawer close button');
  assert.match(css, /\.ah-board-drawer\{[^}]*flex:0 0 420px;width:420px[^}]*border-radius:16px[^}]*background:var\(--ah-card\)/);
  assert.match(css, /\.ah-board-drawer-head\{[^}]*min-height:48px/);
  assert.match(css, /\.ah-board-drawer-body\{[^}]*overflow:auto/);
  assert.match(css, /\.ah-board-panel-btn\{[^}]*border-radius:8px/);
  assert.match(css, /\.ah-board-panel-btn\.is-active\{[^}]*background:var\(--ah-raised\)/);
  for (const className of ['ah-board-drawer', 'ah-board-drawer-head', 'ah-board-drawer-body', 'ah-board-panel-btn']) {
    assert.match(css, new RegExp('\\.' + className + '[{,.: >]'), 'missing css .' + className);
    assert.match(source, new RegExp("className: [(`'\"][^`'\"\\n]*\\b" + className + '\\b'), 'missing class usage ' + className);
  }
  // No colour gradients and no animated layout in the drawer.
  assert.doesNotMatch(withoutMasks(panelCss), /gradient|animation/);
});

test('p6 parity: board renders its five panel buttons and the drawer chrome', () => {
  const { probe } = loadClientProbe();
  const { ProjectBoard, BoardDrawer } = probe;
  assert.equal(typeof BoardDrawer, 'function');
  const overview = {
    data: {
      host: { cwd: 'C:\\work\\orbit' },
      pendingApprovals: 2,
      tasks: [{ id: 'task-1', title: 'Refine the navigation', stage: 'pending', agent: 'codex', worktreeId: null, runs: [], updatedAt: 1 }],
      agents: [{ id: 'codex', name: 'Codex', team: true, installed: true, color: '#333333', letter: 'C', models: ['gpt-5'] }],
      workers: [{ id: 'worker-1', name: 'Worker 1', model: 'gpt-5', status: 'idle', turns: 1 }],
      worktrees: [{ id: 'wt-1', branch: 'task/offline-sync', status: 'active' }],
      coordination: { messages: [{ id: 'm1', from: 'a', to: 'b', text: 'hi', at: 1 }] },
    },
    reload: async () => {},
  };
  const tree = treeWalker();
  tree.walk(ProjectBoard({ overview, onClose: () => {} }));
  const panelButtons = tree.nodes.filter((node) => String(node[1]?.className ?? '').includes('ah-board-panel-btn'));
  assert.equal(panelButtons.length, 5, 'five panel buttons');
  assert.ok(panelButtons.every((node) => node[1].disabled !== true), 'all enabled');
  const labels = tree.texts.join(' | ');
  for (const label of ['审批', '工作树', '工作智能体', '消息', '架构师']) {
    assert.ok(labels.includes(label), 'rendered ' + label);
  }
  // The 架构师 button carries no count; the others do.
  const architect = panelButtons.find((node) => node[2] === '架构师');
  assert.ok(architect, 'architect button found');
  assert.equal(architect.length, 3, 'architect button has a label only');
  const workers = panelButtons.find((node) => node[2] === '工作智能体');
  assert.ok(workers.length > 3, 'counted panel buttons carry a count element');

  tree.reset();
  let closed = 0;
  tree.walk(BoardDrawer({ title: '工作智能体', onClose: () => { closed += 1; }, children: 'body' }));
  assert.ok(tree.hasClass('ah-board-drawer'), 'drawer surface');
  assert.ok(tree.hasClass('ah-board-drawer-head'), 'drawer head');
  assert.ok(tree.hasClass('ah-board-drawer-body'), 'drawer body');
  assert.ok(tree.texts.includes('工作智能体'), 'drawer title');
  assert.ok(tree.texts.includes('body'), 'drawer body content');
  const close = tree.nodes.find((node) => node[1]?.className === 'ah-icon-btn');
  close[1].onClick();
  assert.equal(closed, 1, 'drawer closes');
});

test('p6 parity: WorkersPanel lists persistent workers and wires follow-up and cancel', () => {
  const css = cssSource();
  const start = source.indexOf('function WorkersPanel(');
  const end = source.indexOf('function ProjectBoard(');
  assert.ok(start > 0 && end > start, 'WorkersPanel slice');
  const panel = source.slice(start, end);

  assert.ok(panel.includes("api('/workers/followup'"), 'follow-up endpoint');
  assert.ok(panel.includes("api('/workers/cancel'"), 'cancel endpoint');
  assert.ok(panel.includes('wait: false'), 'follow-up does not block');
  assert.ok(panel.includes('await reload()'), 'reloads through the shared overview');
  assert.ok(!panel.includes('setInterval('), 'no second poll timer');
  assert.ok(panel.includes('slice(-10)'), 'last ten transcript turns');
  assert.ok(panel.includes('liveOutput'), 'live output');
  assert.ok(panel.includes('worker.sessionId'), 'session short id');
  assert.ok(panel.includes('worker.turns'), 'turn count');
  assert.ok(panel.includes('checkpoint'), 'checkpoint line');
  assert.ok(panel.includes('还没有工作智能体'), 'empty state');
  for (const label of ['工作智能体', '回合', '会话', '发送', '取消工作智能体', '还没有回合', '下一步', '受阻']) {
    assert.ok(panel.includes(label), 'label ' + label);
  }
  for (const className of ['ah-workers-list', 'ah-workers-row', 'ah-workers-head', 'ah-workers-body', 'ah-workers-transcript', 'ah-workers-followup']) {
    assert.match(css, new RegExp('\\.' + className + '[{,.: >]'), 'missing css .' + className);
    assert.match(panel, new RegExp("className: [(`'\"][^`'\"\\n]*\\b" + className + '\\b'), 'missing class usage ' + className);
  }

  // Empty roster: only the empty state.
  const { probe } = loadClientProbe();
  const { WorkersPanel } = probe;
  const tree = treeWalker();
  tree.walk(WorkersPanel({ overview: { data: { workers: [], agents: [] }, reload: async () => {} } }));
  assert.ok(tree.hasClass('ah-workers-panel'), 'panel surface');
  assert.ok(tree.texts.join(' | ').includes('还没有工作智能体'), 'empty state rendered');
  assert.equal(tree.countClass('ah-workers-row'), 0, 'no rows without workers');

  // One worker: name, model · harness, state, turns, session and the controls.
  tree.reset();
  const overview = {
    data: {
      agents: [{ id: 'codex', name: 'Codex', color: '#333333', letter: 'C' }],
      workers: [{
        id: 'worker-1',
        name: 'Worker 1',
        agent: 'codex',
        model: 'gpt-5',
        status: 'idle',
        turns: 3,
        sessionId: 'sess-abcdef123456',
        transcript: [{ role: 'user', text: 'go', at: 1 }, { role: 'assistant', text: 'done', at: 2 }],
        liveOutput: 'streaming…',
        checkpoint: { summary: 'tests green', next: 'ship it' },
        updatedAt: Date.now() - 1000,
      }],
    },
    reload: async () => {},
  };
  tree.walk(WorkersPanel({ overview }));
  assert.equal(tree.countClass('ah-workers-row'), 1, 'one worker row');
  const text = tree.texts.join(' | ');
  for (const label of ['Worker 1', 'Codex · gpt-5', '完成', '3 回合', 'sess-abcde']) {
    assert.ok(text.includes(label), 'row shows ' + label);
  }
  // The head is a button that toggles the body; the body markup (checkpoint,
  // transcript, live output, follow-up) is asserted from the source above.
  const head = tree.nodes.find((node) => String(node[1]?.className ?? '') === 'ah-workers-head');
  assert.ok(head, 'row head');
  assert.equal(head[1]['aria-expanded'], false, 'row starts collapsed');
  assert.ok(tree.hasClass('ah-workers-list'), 'list');
  // Rows start collapsed; the transcript appears after the head is expanded.
  assert.equal(tree.countClass('ah-workers-body'), 0, 'rows start collapsed');
});

test('p1 workers density: 64px row heads, the 14/12 type scale and 12px mono output', () => {
  const css = cssSource();
  const rule = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return css.match(new RegExp(`(?:^|\\n)${escaped}\\{([^}]+)\\}`))?.[1] ?? '';
  };

  const head = rule('.ah-workers-head');
  assert.match(head, /height:64px/, 'the worker row head is a fixed 64px line');
  assert.match(head, /padding:0 8px/, 'the head uses the PandaCode row inset');
  assert.match(head, /gap:12px/, 'the head uses the PandaCode row gap');

  const row = rule('.ah-workers-row');
  assert.match(row, /border:1px solid var\(--ah-ds-border\)/, 'the row keeps one hairline');
  assert.match(row, /border-radius:var\(--ah-ds-radius-inner\)/, 'the row keeps the inner-card radius');
  assert.match(row, /background:var\(--ah-ds-inner\)/, 'the row keeps the shared inner surface');

  assert.match(rule('.ah-workers-main strong'), /font-size:14px/, 'row title stays readable at 14px');
  assert.match(rule('.ah-workers-main small'), /font-size:12px/, 'row subtitle is 12px');
  assert.match(rule('.ah-workers-state'), /font-size:12px/, 'state text is 12px');
  assert.match(rule('.ah-workers-meta'), /font-size:12px/, 'meta text is 12px');
  assert.match(rule('.ah-workers-live'), /font:12px\/1\.5 [^;]*monospace/, 'live output keeps 12px mono');
  assert.doesNotMatch(rule('.ah-workers-live'), /font:(?:10|11)px/, 'live output never drops to 10/11px');
  assert.match(rule('.ah-workers-body'), /padding:6px 8px 10px/, 'the expanded body aligns with the head gutter');

  // Only the pure row head is fixed; the turn and follow-up keep content height.
  assert.doesNotMatch(rule('.ah-workers-turn'), /(?:^|;)height:/, 'turns stay content-sized');
  assert.doesNotMatch(rule('.ah-workers-followup'), /(?:^|;)height:/, 'the follow-up input stays content-sized');
});

test('p6 parity: Chinese labels replace the English settings chrome', () => {
  const tabs = source.match(/label: '(智能体框架|提供方|智能体团队|模型路由)' \}/g) ?? [];
  assert.equal(tabs.length, 4, '四个中文 tab');
  for (const gone of ['Agents', 'Providers', 'Agent teams', 'Routing']) {
    assert.ok(!source.includes("label: '" + gone + "'"), 'old English tab removed: ' + gone);
  }

  // The settings page header and the plugin settings-section label are Chinese.
  const settingsStart = source.indexOf('function SettingsPage()');
  const settingsEnd = source.indexOf('function AccountPanel(');
  const settings = source.slice(settingsStart, settingsEnd);
  assert.ok(settings.includes("h('h2', null, '智能体')"), 'settings h2');
  assert.ok(!settings.includes("h('h2', null, 'Agents')"), 'no English settings header');
  const apply = source.slice(source.indexOf('function apply(ctx)'));
  assert.ok(apply.includes("label: '智能体'"), 'plugin settings section label');

  // The team list marks the active profile with the Chinese chip.
  const teamsStart = source.indexOf('function TeamsTab(');
  const teamsEnd = source.indexOf('const ROUTING_MODE_OPTIONS', teamsStart);
  const teams = source.slice(teamsStart, teamsEnd);
  assert.ok(teams.includes("className: 'ah-chip is-ok' }, '使用中')"), '使用中 chip');
  assert.ok(!teams.includes("'Active'"), 'no English active chip');

  // Structural labels inside the settings panels are Chinese; descriptions too.
  for (const label of ['账号', '导入当前账号', '添加账号', '账号池', '已登录', '未登录', '使用中', '限额中']) {
    assert.ok(source.includes(label), 'missing label ' + label);
  }
  assert.ok(!source.includes("'Add account'") && !source.includes("'Import current account'"), 'old account buttons removed');
  assert.ok(source.includes("'复制安装命令'"), 'install-command button');
  assert.ok(source.includes("'未安装'"), 'installed state word');
  assert.ok(source.includes("'从目录导入'") && source.includes("'提交代码'"), 'import folder + submit code');
  assert.ok(source.includes("'登录与密钥'") && source.includes("'已保存密钥'"), 'provider key state');
  assert.ok(source.includes("'保存团队'") && source.includes("'筛选模型…'"), 'team editor labels');
  assert.ok(source.includes("'试一试'") && source.includes("'分析器'"), 'routing labels');
  for (const label of ['审批', '工作树', '工作智能体', '消息', '架构师', '还没有工作智能体', '外部架构师', '团队消息']) {
    assert.ok(source.includes("'" + label + "'"), 'drawer label ' + label);
  }
});

test('p6 parity: provider rows use the harness mark and a lettered tile fallback', () => {
  const start = source.indexOf('function ProvidersTab({ overview })');
  const end = source.indexOf('function ArchitectPanel(');
  assert.ok(start > 0 && end > start, 'ProvidersTab slice');
  const providers = source.slice(start, end);
  assert.ok(providers.includes('data?.agents'), 'reads the agent catalog');
  assert.ok(providers.includes('item.id === (provider.agent ?? provider.id)'), 'maps provider to harness');
  // p13: the row fronts the real mark (its own id first, then the harness it signs into).
  assert.ok(providers.includes("rowMark(agentOf(provider), 'ah-provider-icon', '', provider.id)"), 'provider mark row');
  const mark = source.slice(source.indexOf('function rowMark('), source.indexOf('function installStyle('));
  assert.ok(mark.includes("style: markId ? null : { background: agent?.color || 'var(--ah-raised)' }"), 'colour only on the lettered tile');
  assert.ok(mark.includes("agent?.letter || (agent?.name ?? providerId ?? '?').slice(0, 1) || '?'"), 'letter fallback');
  assert.ok(!providers.includes("background: provider.installed ? 'var(--ah-accent)'"), 'old accent tile removed');
});

test('p6 parity: SettingsPage no longer mounts the dormant TeamModal', () => {
  const start = source.indexOf('function SettingsPage()');
  const end = source.indexOf('function AccountPanel(');
  const settings = source.slice(start, end);
  assert.ok(!settings.includes('TeamModal'), 'no TeamModal branch in settings');
  assert.ok(!settings.includes('teamOpen'), 'no teamOpen state in settings');

  // The popover still owns it, from both official surfaces.
  const card = source.slice(source.indexOf('function TeamAction('), source.indexOf('function ComposerControls('));
  assert.ok(card.includes('TeamModal'), 'status card mounts TeamModal');
  assert.ok(card.includes('const [teamOpen, setTeamOpen] = useState(false)'), 'status card team state');
  const button = source.slice(source.indexOf('function ComposerControls('), source.indexOf('/* --------------------------------------------------------------- plugin */'));
  assert.ok(button.includes('TeamModal'), 'composer button mounts TeamModal');
  // Token scopes resolve inside both host slots.
  assert.ok(card.includes('className: `ah-root ah-trigger'), 'header trigger ah-root');
  assert.ok(button.includes("className: 'ah-root ah-composer-controls'"), 'composer controls ah-root');
  assert.ok(button.includes("className: 'ah-team-btn'"), 'composer team button');
});

/* ------------------------------------------------- p7: searchable model picker */

function pickerFixture() {
  const effort = (id) => ({ id, name: id });
  // The capability matrix rows detect.js attaches to every agent (p11): the
  // client gates effort/plan/full access on these, never on a hardcoded list.
  const caps = (row) => ({
    headless: true,
    resume: true,
    planMode: true,
    planModeNative: true,
    effort: true,
    effortLevels: null,
    images: true,
    mcp: true,
    fullAccess: true,
    review: false,
    systemInstructions: false,
    ...row,
  });
  return {
    agents: [
      { id: 'claude', name: 'Claude Code', color: '#D97757', letter: 'C', installed: true, team: true, adapter: 'claude', models: ['default'], capabilities: caps({ effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], review: true, systemInstructions: true }) },
      { id: 'codex', name: 'Codex', color: '#10A37F', letter: 'X', installed: true, team: true, adapter: 'codex', models: ['default'], capabilities: caps({ effortLevels: null }) },
      { id: 'glm', name: 'GLM Coding Plan', color: '#2563EB', letter: 'G', installed: false, aliasOf: 'claude', adapter: null, models: ['default'], capabilities: caps({ effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], review: true, systemInstructions: true }) },
      { id: 'kimi', name: 'Kimi Code', color: '#7C5CFF', letter: 'K', installed: false, adapter: null, models: ['default'], capabilities: caps({ resume: null, fullAccess: null }) },
    ],
    providers: [{ id: 'glm', agent: 'claude', name: 'GLM Coding Plan', models: ['glm-4.7'] }],
    // The live catalog: exactly what /models/discover stores. No static ids.
    models: {
      updatedAt: 1_700_000_500_000,
      agents: {
        claude: {
          ok: true,
          fetchedAt: 1_700_000_500_000,
          source: 'claude',
          error: null,
          models: [
            { id: 'default', name: 'Default (recommended)', source: 'claude', reasoningEfforts: [effort('low'), effort('high')] },
            { id: 'opus', name: 'Claude Opus 5', description: 'Most capable', source: 'claude',
              reasoningEfforts: [effort('low'), effort('medium'), effort('high'), effort('xhigh'), effort('max')], contextWindow: 200000 },
            { id: 'sonnet', name: 'Claude Sonnet 5', source: 'claude',
              reasoningEfforts: [effort('low'), effort('medium'), effort('high')] },
            { id: 'haiku', name: 'Claude Haiku 5.5', source: 'claude', reasoningEfforts: [] },
          ],
        },
        codex: {
          ok: true,
          fetchedAt: 1_700_000_500_000,
          source: 'codex',
          error: null,
          models: [
            { id: 'default', name: 'Default', source: 'codex', reasoningEfforts: [] },
            { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', source: 'codex',
              reasoningEfforts: [effort('low'), effort('medium'), effort('high')] },
            { id: 'gpt-6.2-astra', name: 'GPT-6.2-Astra', source: 'codex',
              reasoningEfforts: [effort('low'), effort('high'), effort('max')] },
          ],
        },
      },
      providers: {},
    },
    profiles: [
      { id: 'team-1', name: 'Ship it', architect: { mode: 'cli', agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' } },
    ],
    defaults: { agent: 'claude', model: 'opus', effort: null },
  };
}

test('Codex goal summaries show native status, optional budget and elapsed time', () => {
  const { probe } = probeClient(fakeReact());
  const number = new Intl.NumberFormat();
  for (const [status, label, seconds, duration] of [
    ['active', '正在执行目标', 0, ''], ['paused', '已暂停', 59, ' · 59 秒'],
    ['blocked', '需要处理', 60, ' · 1 分钟 0 秒'], ['usageLimited', '已达用量上限', 3599, ' · 59 分钟 59 秒'],
    ['budgetLimited', '已达 Token 预算上限', 3600, ' · 1 小时 0 分钟'], ['complete', '目标已完成', 7325, ' · 2 小时 2 分钟'],
  ]) {
    for (const tokenBudget of [null, 5000]) {
      const text = probe.goalSummary({ status, tokensUsed: 1234, tokenBudget, timeUsedSeconds: seconds });
      const usage = number.format(1234) + (tokenBudget == null ? '' : ' / ' + number.format(tokenBudget));
      assert.equal(text, `${label} · ${usage} tokens${duration}`);
    }
  }
});

function probeClient(react, { respond, revision, onPoll } = {}) {
  const marker = "return { name: 'dsh-command-deck', inject, apply };";
  assert.ok(source.includes(marker), 'factory return marker');
  const probeSource = source
    .replace(
      `function ComposerControls({ sessionId = null }) {
      const overview = useOverview({ sessionId });`,
      `function ComposerControls({ sessionId = null }) {
      const overview = window.__composerOverview ?? useOverview({ sessionId });`,
    )
    .replace(
      marker,
      'window.__probe = { TeamAction, TeamMessagesSection, api, routeDiagnosticOf, teamRoutingRecoveryAvailable, boardTeamSettingsTarget, AccountPanel, SessionExportAction, SessionImportAction, VisualProgressAction, AntigravityReadiness, HarnessSettingsPanel, UsageActivity, usageCalendarDays, activityCostTrend, ThreadFindAction, MoodboardsAction, CodexAccountQuota, ProviderQuota, CodexGlobalPreferences, TokenSaverAction, TurnChangesAction, parseTurnChangePatch, groupTurnChangesByFile, ModelPicker, FrameworkTab, TeamModal, ProjectBoard, BoardCard, BoardDetail, taskWorkStatus, teamQueueCounts, pendingApprovalsByWorker, TeamWorkSummary, BoardDialog, BoardTerminalPane, WorkerChildQueue, ComposerControls, ComposerModelSeat, TaskLimitBanner, TaskLimitDock, SessionGoalPanel, CodexTaskActivity, NativeConsole, NativeConsoleMenu, CodexJobsPanel, codexJobsActions, goalSummary, AgentRow, ProvidersTab, RoutingTab, TeamsTab, buildModelCatalog, approvalOptionsFor, approvalNoteFor, capabilityRows, subagentStatusWord, providerLogo, agentAvatar, rowMark, logoIdOf, conversationCatalog, conversationLabel, conversationFace, seatStore, pickerPlacement, composerSettingsMaxHeight, hostServices, createComparisonSelection, comparisonMessages }; ' + marker,
    )
    .replace(marker, 'window.__probe.useOverview = useOverview; ' + marker);
  const modules = [];
  const storage = new Map();
  const calls = [];
  const revisionCalls = [];
  const document = {
    head: { appendChild: () => {} },
    body: { appendChild: () => {} },
    querySelector: () => null,
    createElement: () => ({ dataset: {}, style: {}, textContent: '', appendChild: () => {} }),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const window = {
    __ModuleLoader__: { load: (config) => modules.push(config) },
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => { storage.set(key, String(value)); },
      removeItem: (key) => { storage.delete(key); },
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    innerWidth: 1280,
    innerHeight: 800,
  };
  const context = {
    window,
    document,
    AbortController,
    TextEncoder,
    URL,
    URLSearchParams,
    navigator: { clipboard: { writeText: async () => {} } },
    fetch: (url, init) => {
      const isRevision = new URL(url, 'http://localhost').pathname.endsWith('/overview/revision');
      (isRevision ? revisionCalls : calls).push({ url, init });
      // `respond(url, init)` lets a test answer one route (the subagent roster);
      // every other call keeps the empty success every test already expects.
      const body = isRevision
        ? (revision?.(String(url), init) ?? { ok: false, status: 404, text: async () => 'Unknown route' })
        : (respond?.(String(url), init) ?? '{"ok":true}');
      if (typeof body === 'object' && body !== null && Object.hasOwn(body, 'status')) return body;
      return { ok: true, status: 200, text: async () => body };
    },
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: (callback, delay) => { if (delay === 4000) onPoll?.(callback, delay); return 0; },
    clearTimeout: () => {},
    console,
  };
  vm.createContext(context);
  vm.runInContext(probeSource, context, { filename: 'client/client.js' });
  const api = modules[0].factory(() => react);
  return { probe: context.window.__probe, calls, revisionCalls, storage, window: context.window, document: context.document, api };
}

/** Walk a fake-React tree, expanding function components through `run`. */
function walkTree(root, run) {
  const nodes = [];
  const texts = [];
  const walk = (node) => {
    if (node === null || node === undefined || node === false || node === true || node === '') return;
    if (Array.isArray(node)) {
      if (typeof node[0] === 'function') {
        const props = node.length <= 2 ? node[1] : {
          ...node[1], children: node.length === 3 ? node[2] : node.slice(2),
        };
        walk(run(node[0], props));
        return;
      }
      if (typeof node[0] === 'string') {
        nodes.push(node);
        for (const child of node.slice(2)) walk(child);
        return;
      }
      for (const child of node) walk(child);
      return;
    }
    if (typeof node === 'string' || typeof node === 'number') texts.push(String(node));
  };
  walk(root);
  return { nodes, texts };
}

const classesOfNode = (node) => String(node?.[1]?.className ?? '').split(' ');
const textOfNode = (node, run) => walkTree(node, run).texts.join(' ');
// Values built inside the vm realm have that realm's prototypes, so compare plain copies.
const plain = (value) => JSON.parse(JSON.stringify(value));

/** Minimal hook runtime with per-component state so a click can re-render the tree. */
function hookRuntime({ reactiveEffects = false } = {}) {
  const slots = new Map();
  let current = null;
  let cursor = 0;
  let rootComponent = null;
  let rootProps = null;
  let tree = null;
  const run = (component, props) => {
    const previous = current;
    current = component;
    cursor = 0;
    try {
      return component(props);
    } finally {
      current = previous;
    }
  };
  const render = () => {
    tree = run(rootComponent, rootProps);
    return tree;
  };
  // Mount effects run once after the first render, in call order; later renders
  // do not re-run them (enough for the picker's discovery effect).
  let mountEffects = null;
  // Effects of components reached later through the tree are kept for
  // `flushEffects()`; nothing runs them until a test asks.
  let childEffects = [];
  const unmountEffects = [];
  // One hook slot list per component, so `useRef` keeps the same object across renders.
  const slotAt = (owner, index, make) => {
    if (!slots.has(owner)) slots.set(owner, []);
    const list = slots.get(owner);
    if (!(index in list)) list[index] = { value: make() };
    return list[index].value;
  };
  const hooks = {
    Fragment: 'fragment',
    createElement: (...args) => args,
    useState(initial) {
      const owner = current;
      const index = cursor++;
      const slot = slotAt(owner, index, () => ({ value: typeof initial === 'function' ? initial() : initial }));
      return [slot.value, (next) => {
        slot.value = typeof next === 'function' ? next(slot.value) : next;
        if (rootComponent) render();
      }];
    },
    useEffect(fn, deps) {
      if (reactiveEffects) {
        const effect = slotAt(current, cursor++, () => ({ deps: undefined, cleanup: null, mounted: false }));
        if (deps && effect.deps?.length === deps.length && deps.every((dep, index) => Object.is(dep, effect.deps[index]))) return;
        effect.deps = deps;
        const runEffect = () => {
          effect.cleanup?.();
          effect.cleanup = fn();
          if (!effect.mounted) {
            effect.mounted = true;
            unmountEffects.push(() => effect.cleanup?.());
          }
        };
        (mountEffects ?? childEffects).push(runEffect);
        return;
      }
      if (mountEffects) mountEffects.push(fn);
      else childEffects.push(fn);
    },
    useMemo: (factory) => factory(),
    useCallback: (factory) => factory,
    useRef: (value) => slotAt(current, cursor++, () => ({ current: value })),
    useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
  };
  return {
    hooks,
    run,
    mount(component, props) {
      rootComponent = component;
      rootProps = props;
      mountEffects = [];
      const tree = render();
      const pending = mountEffects;
      mountEffects = null;
      for (const effect of pending) {
        try {
          const cleanup = effect();
          if (typeof cleanup === 'function') unmountEffects.push(cleanup);
        } catch { /* a failed effect must not break the mount */ }
      }
      return tree;
    },
    unmount() {
      rootComponent = null;
      for (const cleanup of unmountEffects.splice(0)) cleanup();
      slots.clear();
      childEffects = [];
      tree = null;
    },
    /** Run the root again, as a store notification would make React do. */
    rerender: render,
    /** Run the effects collected from the components walked since the last flush. */
    flushEffects() {
      const pending = childEffects;
      childEffects = [];
      for (const effect of pending) {
        try { effect(); } catch { /* same rule as the mount effects */ }
      }
      return tree;
    },
    get tree() {
      return tree;
    },
  };
}

async function flushAsync() {
  for (let index = 0; index < 4; index += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
}

function pendingJson() {
  let release;
  const text = new Promise(resolve => { release = value => resolve(JSON.stringify(value)); });
  return { response: { ok: true, status: 200, text: () => text }, release };
}

test('TeamAction and Composer share one scoped revision watcher and snapshot', async () => {
  const runtime = hookRuntime({ reactiveEffects: true });
  const waits = [];
  const projections = [];
  let working = 1;
  const { probe, calls, revisionCalls } = probeClient(runtime.hooks, {
    revision(url, { signal }) {
      if (!new URL(url, 'http://localhost').searchParams.has('since')) return '{"ok":true,"revision":"before"}';
      const pending = pendingJson();
      waits.push({ ...pending, signal });
      return pending.response;
    },
    respond: () => JSON.stringify({ ok: true,
      workers: Array.from({ length: working }, (_, index) => ({ id: `worker-${index}`, status: 'running' })),
      nativeTeam: { changedParents: ['session-a'] },
    }),
  });
  probe.hostServices.refreshSessionProjections = id => projections.push(id);
  const readBadges = () => walkTree(runtime.tree, runtime.run).nodes
    .map(node => node[1]?.['data-team-count']).filter(count => count !== undefined);
  runtime.mount(() => [
    [probe.TeamAction, { sessionId: 'session-a' }],
    [probe.ComposerControls, { sessionId: 'session-a' }],
  ], {});
  readBadges();
  runtime.flushEffects();
  await flushAsync();
  const snapshots = () => calls.filter(({ url }) => url.includes('/overview?'));
  assert.deepEqual(readBadges(), ['1', '1']);
  assert.equal(snapshots().length, 1);
  assert.deepEqual(projections, ['session-a']);
  const queries = () => revisionCalls.map(({ url }) => Object.fromEntries(new URL(url, 'http://localhost').searchParams));
  assert.deepEqual(queries(), [{ teamSessionId: 'session-a' }, { teamSessionId: 'session-a', since: 'before' }]);

  waits[0].release({ ok: true, revision: 'before' });
  await flushAsync();
  assert.equal(snapshots().length, 1, 'an unchanged timeout does not fetch the overview');

  working = 2;
  waits[1].release({ ok: true, revision: 'after' });
  await flushAsync();
  assert.deepEqual(readBadges(), ['2', '2']);
  assert.equal(snapshots().length, 2);
  assert.equal(queries().at(-1).since, 'after');
  assert.equal(waits[2].signal.aborted, false);
  runtime.unmount();
  assert.equal(waits[2].signal.aborted, true, 'last subscriber cancels the wait');
});

test('superseded overview reads never publish across reloads and session switches', async () => {
  const runtime = hookRuntime({ reactiveEffects: true });
  const reads = [];
  let sessionId = 'session-a';
  const { probe } = probeClient(runtime.hooks, {
    respond(url, { signal }) {
      const pending = pendingJson();
      reads.push({ ...pending, signal, sessionId: new URL(url, 'http://localhost').searchParams.get('teamSessionId') });
      return pending.response;
    },
  });
  runtime.mount(() => probe.useOverview({ sessionId }), {});
  await flushAsync();
  const reload = runtime.tree.reload();
  assert.equal(reads.length, 1, 'invalidation queues behind the current snapshot read');
  reads[0].release({ ok: true, label: 'stale A' });
  await flushAsync();
  assert.equal(runtime.tree.data, null);
  assert.equal(reads.length, 2);
  reads[1].release({ ok: true, label: 'current A' });
  await reload;
  assert.equal(runtime.tree.data.label, 'current A');

  const previousSessionReload = runtime.tree.reload();
  await flushAsync();
  sessionId = 'session-b';
  runtime.rerender();
  assert.equal(runtime.tree.data, null, 'rendering the new session immediately drops A');
  runtime.flushEffects();
  await flushAsync();
  assert.deepEqual(reads.map(read => read.sessionId), ['session-a', 'session-a', 'session-a', 'session-b']);
  assert.equal(reads[2].signal.aborted, true);
  reads[3].release({ ok: true, label: 'current B' });
  await flushAsync();
  reads[2].release({ ok: true, label: 'late A' });
  await previousSessionReload;
  assert.equal(runtime.tree.data.label, 'current B');
  runtime.unmount();
});

test('a revision 404 falls back to one 4-second overview loop and stops on unmount', async () => {
  const runtime = hookRuntime();
  const timers = [];
  let label = 'initial';
  const { probe, calls, revisionCalls } = probeClient(runtime.hooks, {
    respond: () => JSON.stringify({ ok: true, label }),
    onPoll: (tick, delay) => timers.push({ tick, delay }),
  });
  runtime.mount(() => probe.useOverview({ sessionId: 'older-host' }), {});
  await flushAsync();
  assert.equal(runtime.tree.data.label, 'initial');
  assert.equal(revisionCalls.length, 1);
  assert.equal(calls.length, 1);
  assert.deepEqual(timers.map(timer => timer.delay), [4000]);
  label = 'next';
  await timers[0].tick();
  assert.equal(runtime.tree.data.label, 'next');
  assert.equal(calls.length, 2);
  assert.equal(revisionCalls.length, 1);
  assert.deepEqual(timers.map(timer => timer.delay), [4000, 4000]);
  runtime.unmount();
  await timers[1].tick();
  assert.equal(calls.length, 2);
});

test('the session board keeps global tasks and shows its session coordination payload', async () => {
  const runtime = hookRuntime({ reactiveEffects: true });
  const { probe, calls } = probeClient(runtime.hooks, {
    respond(url) {
      const session = new URL(url, 'http://localhost').searchParams.get('teamSessionId');
      return JSON.stringify({ ok: true,
        tasks: [{ id: session ? 'scoped' : 'global', title: session ? 'Scoped task' : 'Global task', stage: 'pending' }],
        ...(session ? { teamScope: 'team:alpha' } : {}),
        coordination: {
          unread: session ? 2 : 8,
          notes: [{ key: 'note', value: session ? 'Session note' : 'Global note' }],
          messages: Array.from({ length: session ? 1 : 3 }, (_, index) => ({ id: `m${index}`, text: session ? 'Session message' : 'Global message' })),
        },
      });
    },
  });
  runtime.mount(probe.ProjectBoard, { sessionId: 'session-a' });
  await flushAsync();
  const view = () => walkTree(runtime.tree, runtime.run);
  const messageButton = view().nodes.find(node => node[0] === 'button' && node[2] === '消息');
  assert.equal(textOfNode(messageButton, runtime.run), '消息 1');
  messageButton[1].onClick();
  const text = view().texts.join(' ');
  assert.match(text, /Global task/);
  assert.match(text, /Session note/);
  assert.match(text, /Session message/);
  assert.match(text, /2 条未读/);
  assert.doesNotMatch(text, /Scoped task|Global note|Global message/);
  assert.equal(calls.filter(({ url }) => url.includes('/coordination/')).length, 0);
  runtime.unmount();
});

test('the team card requests its own session and opens the native child address', async () => {
  const runtime = hookRuntime();
  const address = { parentSessionId: 'conversation-a', childSessionId: 'native-child-a', mode: 'one-shot' };
  const { probe, calls } = probeClient(runtime.hooks, { respond(url) {
    if (!url.endsWith('?teamSessionId=conversation-a')) return JSON.stringify({ ok: true, workers: [] });
    return JSON.stringify({ ok: true, workers: [{ id: 'worker-a', name: 'Worker A', status: 'running' }],
      nativeTeam: { addresses: { 'worker-a': address }, changedParents: ['conversation-a'] } });
  } });
  const opened = [];
  const refreshed = [];
  probe.hostServices.openSession = value => opened.push(value);
  probe.hostServices.refreshSessionProjections = id => refreshed.push(id);
  const get = name => walkTree(runtime.tree, runtime.run).nodes.find(node => classesOfNode(node).includes(name));
  runtime.mount(probe.TeamAction, { sessionId: 'conversation-a' });
  await flushAsync();
  get('ah-trigger')[1].onClick();
  get('ah-team-row')[1].onClick();
  walkTree(runtime.tree, runtime.run).nodes
    .find(node => node[1]?.['data-team-detail-action'] === 'open')[1].onClick();
  assert.deepEqual(JSON.parse(JSON.stringify(opened)), [address]);
  assert.deepEqual(refreshed, ['conversation-a']);
  runtime.unmount();
  runtime.mount(probe.TeamAction, { sessionId: 'conversation-b' });
  await flushAsync();
  get('ah-trigger')[1].onClick();
  assert.equal(get('ah-team-row'), undefined);
  assert.ok(get('ah-team-empty'));
  assert.deepEqual(calls.map(({ url }) => new URL(url, 'http://localhost').searchParams.get('teamSessionId')),
    ['conversation-a', 'conversation-b']);
});

test('the team card renders current-session worker returns without changing task or message counts', async () => {
  const runtime = hookRuntime();
  const hostAddress = { parentSessionId: 'session-current', childSessionId: 'child-return', mode: 'one-shot' };
  const longSummary = 'Settled parent-session work with a readable result. '.repeat(6);
  const overview = {
    ok: true,
    agents: [{ id: 'codex', name: 'Codex' }],
    tasks: [
      { id: 'task-current-a', title: 'Review latest return', stage: 'review', summary: 'Task summary for the current session.' },
      { id: 'task-current-b', title: 'Prepare follow-up', stage: 'pending' },
    ],
    workers: [{ id: 'worker-shared', name: 'Persistent worker row', agent: 'codex', model: 'persistent-model', status: 'running' }],
    sessionWorkers: [
      { id: 'worker-shared', name: 'Duplicate report', source: 'host', status: 'completed', summary: 'Unique backend summary from the matching projection.' },
      { id: 'host-return', name: 'Host return', source: 'host', status: 'completed', summary: longSummary, address: hostAddress },
      { id: 'codex-return', name: 'Codex report', source: 'codex', status: 'running', summary: 'Codex is still working.', address: 'not-a-host-address' },
      { id: 'subagent-return', name: 'Subagent report', source: 'subagent', status: 'waiting', summary: 'Waiting for a child result.', address: 'also-not-host-openable' },
      { id: 'invalid-host-address', name: 'Unopenable host report', source: 'host', status: 'failed', summary: 'The report stays readable.', address: { path: 'not a session address' } },
      { id: 'settled-return-five', name: 'Settled return five', source: 'host', status: 'completed', summary: 'Another settled result.' },
      { id: 'settled-return-six', name: 'Settled return six', source: 'host', status: 'completed', summary: 'One more settled result.' },
      { id: 'settled-return-seven', name: 'Settled return seven', source: 'subagent', status: 'completed', summary: 'A further settled result.' },
    ],
    coordination: { messages: Array.from({ length: 10 }, (_, index) => ({ id: `message-${index + 1}`, from: 'worker', to: 'architect', text: `Coordination update ${index + 1}` })), unread: 2 },
    nativeTeam: { addresses: {} },
  };
  const { probe } = probeClient(runtime.hooks, { respond: () => JSON.stringify(overview) });
  const opened = [];
  probe.hostServices.openSession = address => opened.push(address);
  const nodes = () => walkTree(runtime.tree, runtime.run).nodes;
  const rows = () => nodes().filter(node => node[1]?.['data-team-row'] === 'true');
  const row = id => rows().find(node => node[1]['data-worker-id'] === id);
  const detailAction = () => nodes().find(node => node[1]?.['data-team-detail-action'] === 'open');
  const back = () => nodes().find(node => classesOfNode(node).includes('ah-team-detail-back'))[1].onClick();
  const text = () => textOfNode(runtime.tree, runtime.run);

  runtime.mount(probe.TeamAction, { sessionId: 'session-current' });
  await flushAsync();
  nodes().find(node => classesOfNode(node).includes('ah-trigger'))[1].onClick();

  assert.equal(textOfNode(nodes().find(node => classesOfNode(node).includes('ah-team-head-text')), runtime.run),
    '有工作智能体失败', 'the header summarizes the failed return');
  assert.equal(textOfNode(nodes().find(node => classesOfNode(node).includes('ah-team-header-count')), runtime.run),
    '8 个任务');
  assert.equal(nodes().some(node => node[1]?.['data-task-state']), false,
    'tasks stay on the project board, not in the list');
  assert.equal(rows().length, 8, 'every current-session return is browsable beyond the former six-row limit');
  assert.equal(rows().filter(node => node[1]['data-worker-id'] === 'worker-shared').length, 1,
    'existing worker id is not duplicated');
  assert.equal(row('worker-shared')[0], 'button', 'the merged row is one clickable button');
  assert.match(textOfNode(row('worker-shared'), runtime.run), /Persistent worker row/);
  assert.match(textOfNode(row('worker-shared'), runtime.run), /Codex/);
  assert.doesNotMatch(textOfNode(row('worker-shared'), runtime.run), /persistent-model/,
    'the two-line row names the agent, not the model');
  assert.match(textOfNode(row('worker-shared'), runtime.run), /运行中/);
  const sharedStatus = walkTree(row('worker-shared'), runtime.run).nodes
    .find(node => classesOfNode(node).includes('ah-team-row-status'));
  assert.ok(classesOfNode(sharedStatus).includes('is-running'), 'the original worker status is preserved');
  assert.equal(textOfNode(row('worker-shared'), runtime.run).includes('Duplicate report'), false);
  assert.equal(textOfNode(row('worker-shared'), runtime.run).includes('Unique backend summary'), false,
    'the list keeps two lines; the summary lives in the detail view');

  row('worker-shared')[1].onClick();
  assert.match(text(), /Unique backend summary from the matching projection\./);
  assert.match(text(), /#worker-shared/);
  assert.match(text(), /persistent-model/);
  back();

  assert.ok(row('settled-return-five'));
  assert.ok(row('settled-return-six'));
  assert.ok(row('settled-return-seven'));
  assert.match(textOfNode(row('host-return'), runtime.run), /完成/);
  assert.match(textOfNode(row('host-return'), runtime.run), /Host/);
  assert.match(textOfNode(row('codex-return'), runtime.run), /运行中/);
  assert.match(textOfNode(row('codex-return'), runtime.run), /Codex/);
  assert.match(textOfNode(row('subagent-return'), runtime.run), /等待中/);

  row('codex-return')[1].onClick();
  assert.equal(detailAction(), undefined, 'non-host addresses are readable but not navigable');
  back();
  row('subagent-return')[1].onClick();
  assert.equal(detailAction(), undefined, 'a subagent return is not opened as a host session');
  back();
  row('invalid-host-address')[1].onClick();
  assert.equal(detailAction(), undefined, 'malformed host addresses are not opened');
  assert.match(text(), /The report stays readable\./);
  back();

  row('host-return')[1].onClick();
  assert.match(text(), /Settled parent-session work with a readable result\./);
  const hostSummary = nodes().find(node => classesOfNode(node).includes('ah-team-detail-text'));
  assert.ok(textOfNode(hostSummary, runtime.run).length > 181, 'the detail keeps the full summary');
  detailAction()[1].onClick();
  assert.deepEqual(JSON.parse(JSON.stringify(opened)), [hostAddress]);
  nodes().find(node => classesOfNode(node).includes('ah-trigger'))[1].onClick();
  row('worker-shared')[1].onClick();
  assert.ok(detailAction(), 'the persistent worker keeps a detail action');
  detailAction()[1].onClick();
  assert.ok(nodes().some(node => node?.[1]?.role === 'dialog'),
    'the persistent worker still opens its worker details');
  runtime.unmount();

  runtime.mount(probe.TeamAction, {});
  await flushAsync();
  nodes().find(node => classesOfNode(node).includes('ah-trigger'))[1].onClick();
  assert.equal(row('host-return'), undefined, 'session-only returns stay out of the global panel');
  assert.equal(row('worker-shared')[0], 'button', 'the global persistent worker row is unchanged');
  runtime.unmount();

  runtime.mount(probe.TeamAction, { sessionId: 'session-current' });
  await flushAsync();
  nodes().find(node => classesOfNode(node).includes('ah-trigger'))[1].onClick();
  assert.equal(nodes().some(node => node[1]?.['data-team-message-unread']), false,
    'the removed link row takes its unread badge with it');
  runtime.unmount();
});

test('the merged list sorts live status first and its detail renders files, queues and blockers', async () => {
  const runtime = hookRuntime();
  const overview = {
    ok: true,
    agents: [{ id: 'codex', name: 'Codex' }, { id: 'glm', name: 'GLM' }],
    workers: [
      { id: 'member-completed', name: 'Completed member', agent: 'codex', model: 'gpt-5', status: 'completed',
        files: ['src/done.js'] },
      { id: 'member-queued-files', name: 'Queued files', agent: 'glm', model: 'glm-4.6', status: 'queued',
        files: ['src/shared.js'], queueReason: { kind: 'files', name: 'Running member' } },
      { id: 'member-running', name: 'Running member', agent: 'codex', model: 'gpt-5', status: 'running',
        files: ['src/a.js', 'src/b.js', 'src/c.js', 'src/d.js'],
        summary: 'Persisted summary', checkpoint: { summary: 'Checkpoint summary', next: 'Ship it', blocker: 'Missing credential' } },
      { id: 'member-waiting', name: 'Parked member', agent: 'codex', model: 'gpt-5', status: 'parked' },
      { id: 'member-failed', name: 'Failed member', agent: 'glm', model: 'glm-4.6', status: 'failed' },
      { id: 'member-queued-slot', name: 'Slot queued', agent: 'codex', model: 'gpt-5', status: 'queued',
        queueReason: { kind: 'slot' } },
      { id: 'member-queued-scope', name: 'Scope queued', agent: 'codex', model: 'gpt-5', status: 'queued',
        queueReason: { kind: 'scope', name: 'Other team' } },
      { id: 'member-queued-dependency', name: 'Dependency queued', agent: 'codex', model: 'gpt-5', status: 'queued',
        queueReason: { kind: 'dependency', name: 'Task A' } },
    ],
    sessionWorkers: [
      { id: 'member-running', name: 'Running projection', source: 'worker', status: 'completed',
        summary: 'Projection summary for the running member.' },
      { id: 'session-waiting', name: 'Session waiting', source: 'host', status: 'waiting', summary: 'Host child still waiting.' },
      { id: 'session-completed', name: 'Session completed', source: 'subagent', status: 'completed' },
    ],
    tasks: [{ id: 'task-member-view', title: 'Task stays in its own tab', stage: 'review' }],
    coordination: { messages: [{ id: 'message-member-view', from: 'architect', to: 'worker', text: 'Message stays.', at: 1 }], unread: 0 },
    nativeTeam: { addresses: {} },
  };
  const { probe, calls } = probeClient(runtime.hooks, { respond: () => JSON.stringify(overview) });
  const nodes = () => walkTree(runtime.tree, runtime.run).nodes;
  const text = () => textOfNode(runtime.tree, runtime.run);
  const row = (id) => nodes().find((node) => node[1]?.['data-team-member-id'] === id);
  const detailNodes = (id) => walkTree(nodes().find((node) => node[1]?.['data-team-detail'] === id), runtime.run).nodes;
  const open = (id) => { row(id)[1].onClick(); return detailNodes(id); };
  const back = () => nodes().find((node) => classesOfNode(node).includes('ah-team-detail-back'))[1].onClick();

  runtime.mount(probe.TeamAction, { sessionId: 'session-members' });
  await flushAsync();
  const reads = calls.length;
  nodes().find((node) => classesOfNode(node).includes('ah-trigger'))[1].onClick();
  assert.equal(nodes().filter((node) => classesOfNode(node).includes('ah-team-tab')).length, 0,
    'the four tabs are gone');
  assert.equal(textOfNode(nodes().find((node) => classesOfNode(node).includes('ah-team-header-count')), runtime.run),
    '10 个任务', 'the header count uses the deduplicated directory');
  assert.deepEqual(nodes().filter((node) => node[1]?.['data-team-member-id']).map((node) => node[1]['data-team-member-id']), [
    'member-running', 'member-waiting', 'session-waiting',
    'member-queued-files', 'member-queued-slot', 'member-queued-scope', 'member-queued-dependency',
    'member-failed', 'member-completed', 'session-completed',
  ], 'running > waiting/parked > queued > failed > completed, stable inside each rank');

  assert.equal(nodes().filter((node) => node[1]?.['data-team-member-id'] === 'member-running').length, 1,
    'a session projection does not duplicate its persisted worker');
  assert.match(textOfNode(row('member-running'), runtime.run), /Running member/);
  assert.doesNotMatch(textOfNode(row('member-running'), runtime.run), /已完成/,
    'the persisted running status is preserved');
  assert.match(textOfNode(row('member-running'), runtime.run), /运行中/);

  let running = open('member-running');
  assert.match(textOfNode(running.find((node) => classesOfNode(node).includes('ah-team-detail-meta')), runtime.run),
    /#member-running · Codex · gpt-5/);
  assert.match(textOfNode(running.find((node) => classesOfNode(node).includes('ah-team-detail-text')), runtime.run),
    /Projection summary for the running member\./, 'the session summary wins on the shared row');
  const fileChips = running.filter((node) => classesOfNode(node).includes('ah-team-member-file'));
  assert.equal(fileChips.length, 3, 'files are capped at three');
  assert.deepEqual(fileChips.map((node) => node[1]['data-team-member-file']), ['src/a.js', 'src/b.js', 'src/c.js']);
  const more = running.find((node) => classesOfNode(node).includes('ah-team-member-more'));
  assert.equal(textOfNode(more, runtime.run), '+1');
  assert.equal(more[1].title, 'src/d.js');
  assert.equal(textOfNode(row('member-running'), runtime.run).includes('src/d.js'), false);
  const blocker = running.find((node) => classesOfNode(node).includes('ah-team-detail-text')
    && classesOfNode(node).includes('is-error'));
  assert.equal(textOfNode(blocker, runtime.run), 'Missing credential');
  back();

  let queued = open('member-queued-files');
  assert.match(textOfNode(queued.find((node) => classesOfNode(node).includes('ah-team-member-queue')), runtime.run),
    /等待 Running member 释放共享文件/);
  assert.match(textOfNode(queued.find((node) => classesOfNode(node).includes('ah-team-member-queue')), runtime.run), /files/);
  back();
  queued = open('member-queued-slot');
  assert.match(textOfNode(queued.find((node) => classesOfNode(node).includes('ah-team-member-queue')), runtime.run),
    /等待可用的并发名额/);
  assert.match(textOfNode(queued.find((node) => classesOfNode(node).includes('ah-team-member-queue')), runtime.run), /slot/);
  back();
  queued = open('member-queued-scope');
  assert.match(textOfNode(queued.find((node) => classesOfNode(node).includes('ah-team-member-queue')), runtime.run),
    /等待 Other team 释放跨团队文件范围/);
  assert.match(textOfNode(queued.find((node) => classesOfNode(node).includes('ah-team-member-queue')), runtime.run), /scope/);
  back();
  queued = open('member-queued-dependency');
  assert.match(textOfNode(queued.find((node) => classesOfNode(node).includes('ah-team-member-queue')), runtime.run),
    /等待依赖 Task A/);
  assert.match(textOfNode(queued.find((node) => classesOfNode(node).includes('ah-team-member-queue')), runtime.run), /dependency/);
  back();

  assert.match(textOfNode(row('member-completed'), runtime.run), /完成/);
  const completed = open('member-completed');
  assert.equal(completed.some((node) => classesOfNode(node).includes('ah-team-member-blocker')), false);
  back();
  const sessionWaiting = open('session-waiting');
  assert.match(textOfNode(sessionWaiting.find((node) => classesOfNode(node).includes('ah-team-detail-meta')), runtime.run),
    /Host/);
  assert.match(textOfNode(sessionWaiting.find((node) => classesOfNode(node).includes('ah-team-detail-text')), runtime.run),
    /Host child still waiting\./);
  back();
  assert.equal(calls.length, reads, 'the merged list adds no network request');

  running = open('member-running');
  running.find((node) => node[1]?.['data-team-detail-action'] === 'open')[1].onClick();
  assert.ok(nodes().some((node) => node[1]?.role === 'dialog'),
    'the persistent member detail still opens its worker details');
  runtime.unmount();
});

test('the list keeps an empty session state and opens team settings from the header', async () => {
  const runtime = hookRuntime();
  const overview = {
    ok: true,
    agents: [],
    workers: [],
    sessionWorkers: [],
    tasks: [{ id: 'task-empty-view', title: 'Task stays', stage: 'pending' }],
    coordination: { messages: [{ id: 'message-empty-view', from: 'architect', to: 'worker', text: 'Message stays.', at: 1 }], unread: 0 },
  };
  const { probe } = probeClient(runtime.hooks, { respond: () => JSON.stringify(overview) });
  const nodes = () => walkTree(runtime.tree, runtime.run).nodes;
  const text = () => textOfNode(runtime.tree, runtime.run);

  runtime.mount(probe.TeamAction, { sessionId: 'session-empty-members' });
  await flushAsync();
  nodes().find((node) => classesOfNode(node).includes('ah-trigger'))[1].onClick();
  assert.equal(nodes().filter((node) => classesOfNode(node).includes('ah-team-tab')).length, 0,
    'the tab bar stays hidden');
  assert.equal(textOfNode(nodes().find((node) => classesOfNode(node).includes('ah-team-header-count')), runtime.run),
    '0 个任务');
  assert.match(text(), /暂无工作智能体/);
  assert.equal(nodes().some((node) => node[1]?.['data-team-member-id']), false);
  assert.equal(nodes().some((node) => node[1]?.['data-task-state']), false,
    'tasks are not duplicated into the list');
  assert.equal(nodes().some((node) => node[1]?.['data-team-panel']), false,
    'the board and messages link row is gone');

  const gear = nodes().find((node) => node[1]?.['data-team-settings'] === 'true');
  assert.ok(gear, 'the gear stays the one settings entry');
  assert.equal(gear[1]['aria-label'], '团队设置');
  assert.equal(gear[1].title, '团队设置（含任务看板与消息）');
  gear[1].onClick();
  assert.ok(nodes().some((node) => node[1]?.role === 'dialog' && node[1]?.['aria-label'] === '架构师与工作智能体'),
    'the gear opens the existing team settings dialog');
  runtime.unmount();
});

test('the empty list names the dispatch tools and counts workers left in other sessions', async () => {
  const emptyOverview = (workerSessions) => JSON.stringify({
    ok: true, agents: [], workers: [], sessionWorkers: [], tasks: [], profiles: [],
    activeProfileId: null, teamEnabled: false,
    coordination: { messages: [], unread: 0 },
    ...(workerSessions === undefined ? {} : { stats: { workerSessions } }),
  });
  const mountEmpty = async (overview, sessionId = 'session-empty-work') => {
    const runtime = hookRuntime();
    const { probe } = probeClient(runtime.hooks, { respond: (url) => (
      String(url).includes('/overview') ? overview : JSON.stringify({ ok: true })
    ) });
    runtime.mount(probe.TeamAction, { sessionId });
    await flushAsync();
    const nodes = () => walkTree(runtime.tree, runtime.run).nodes;
    nodes().find((node) => classesOfNode(node).includes('ah-trigger'))[1].onClick();
    return { runtime, nodes };
  };

  // No hub dispatch ever happened here (zero rows, no other session): the two
  // empty cards explain the zeros without inventing a count.
  const empty = await mountEmpty(emptyOverview());
  const text = textOfNode(empty.runtime.tree, empty.runtime.run);
  assert.match(text, /本会话还没有通过 Agent Hub 派发的工作。/);
  assert.match(text, /只有 agent_hub_run \/ agent_hub_worker_start \/ agent_hub_run_parallel \/ agent_hub_worker_dispatch 发起的工作会出现在这里；自己 shell 起的 CLI 子进程不会被记录。CLI 自己起的后台子代理（例如 Claude Code 的 Agent\/Task 工具）也不会出现在这里，它们只在该 CLI 自己的会话里。/);
  assert.doesNotMatch(text, /其他会话还有/);
  assert.doesNotMatch(text, /当前没有进行中的工作。/);
  assert.doesNotMatch(text, /还没有结算回传。/);
  const notes = empty.nodes().filter((node) => classesOfNode(node).includes('ah-team-empty-note'));
  assert.equal(notes.length, 1, 'one dispatch explanation under the lead line');
  assert.equal(notes[0][1].className, 'ah-team-empty ah-team-empty-note');
  assert.equal(textOfNode(notes[0], empty.runtime.run).startsWith('本会话还没有通过 Agent Hub 派发的工作。 只有 agent_hub_run'), true);
  assert.equal(empty.nodes().filter((node) => classesOfNode(node).includes('ah-team-empty')).length, 2,
    'the lead line and the dispatch note share the same empty block');
  const dispatchLine = textOfNode(notes[0], empty.runtime.run);
  assert.match(dispatchLine, /^本会话还没有通过 Agent Hub 派发的工作。 只有 agent_hub_run .*自己 shell 起的 CLI 子进程不会被记录。CLI 自己起的后台子代理（例如 Claude Code 的 Agent\/Task 工具）也不会出现在这里，它们只在该 CLI 自己的会话里。$/);
  assert.doesNotMatch(dispatchLine, /其他会话还有/);
  empty.runtime.unmount();

  // The persisted store still holds old-session workers, so the reason line
  // says so and names the global panel that can show them.
  const other = await mountEmpty(emptyOverview(31));
  const otherText = textOfNode(other.runtime.tree, other.runtime.run);
  assert.match(otherText, /其他会话还有 31 个工作智能体，可在全局面板查看。/);
  assert.doesNotMatch(otherText, /其他会话还有 99\+/);
  const otherNotes = other.nodes().filter((node) => classesOfNode(node).includes('ah-team-empty-note'));
  assert.match(textOfNode(otherNotes[0], other.runtime.run),
    /只在该 CLI 自己的会话里。 其他会话还有 31 个工作智能体，可在全局面板查看。$/);
  other.runtime.unmount();

  // The sentence lands at the end of the second line, and a large store is
  // clipped to 99+ rather than spilling a huge number into 390px.
  const many = await mountEmpty(emptyOverview(130));
  assert.match(textOfNode(many.runtime.tree, many.runtime.run),
    /其他会话还有 99\+ 个工作智能体，可在全局面板查看。/);
  many.runtime.unmount();

  // The global view has no current session to explain and shows every worker
  // it holds, so an empty global page keeps the plain short line.
  const global = await mountEmpty(emptyOverview(31), null);
  const globalText = textOfNode(global.runtime.tree, global.runtime.run);
  assert.match(globalText, /暂无工作智能体/);
  assert.doesNotMatch(globalText, /本会话还没有通过 Agent Hub 派发的工作。/);
  assert.equal(global.nodes().some((node) => classesOfNode(node).includes('ah-team-empty-note')), false);
  global.runtime.unmount();
});

test('the empty list explains CLI-native background subagents and reads the host diagnostic defensively', async () => {
  const overviewFor = (extra = {}) => JSON.stringify({
    ok: true, agents: [], workers: [], sessionWorkers: [], tasks: [], profiles: [],
    activeProfileId: null, teamEnabled: false,
    coordination: { messages: [], unread: 0 }, stats: { workerSessions: 0 },
    ...extra,
  });
  const mountEmpty = async (overview, sessionId = 'session-host-diagnostic') => {
    const runtime = hookRuntime();
    const { probe } = probeClient(runtime.hooks, { respond: (url) => (
      String(url).includes('/overview') ? overview : JSON.stringify({ ok: true })
    ) });
    runtime.mount(probe.TeamAction, { sessionId });
    await flushAsync();
    const nodes = () => walkTree(runtime.tree, runtime.run).nodes;
    nodes().find((node) => classesOfNode(node).includes('ah-trigger'))[1].onClick();
    return { runtime, nodes };
  };
  const notesOf = (view) => view.nodes().filter((node) => classesOfNode(node).includes('ah-team-empty-note'));

  // The settled explanation now covers both invisible children and stays short.
  const plain = await mountEmpty(overviewFor());
  const plainNotes = notesOf(plain);
  assert.equal(plainNotes.length, 1, 'one dispatch note');
  const dispatchLine = textOfNode(plainNotes[0], plain.runtime.run);
  assert.match(dispatchLine, /CLI 自己起的后台子代理（例如 Claude Code 的 Agent\/Task 工具）也不会出现在这里，它们只在该 CLI 自己的会话里。/);
  assert.ok(dispatchLine.length <= 260, `the dispatch explanation stays within 260 characters (was ${dispatchLine.length})`);
  assert.doesNotMatch(dispatchLine, /本次没读到原生子会话目录/);
  assert.equal(walkTree(plainNotes[0], plain.runtime.run).nodes.filter((node) => node[0] === 'br').length, 0,
    'a missing diagnostic adds no line');
  plain.runtime.unmount();

  // A diagnostic that exists but is not `unavailable` is ignored as well.
  for (const extra of [
    { sessionHostSource: 'native' },
    { sessionHostDiagnostic: { source: 'native', message: 'ENOENT native directory' } },
    { nativeTeam: { sessionHostSource: 'catalog' } },
  ]) {
    const view = await mountEmpty(overviewFor(extra));
    assert.doesNotMatch(textOfNode(view.runtime.tree, view.runtime.run), /本次没读到原生子会话目录/);
    view.runtime.unmount();
  }

  // `unavailable`, by contrast, earns exactly one quiet line after the
  // explanation; an internal error string never reaches the card.
  const unavailable = await mountEmpty(overviewFor({
    sessionHostDiagnostic: { source: 'unavailable', message: 'ENOENT /home/u/.claude/projects' },
  }));
  const unavailableText = textOfNode(unavailable.runtime.tree, unavailable.runtime.run);
  assert.match(unavailableText, /本次没读到原生子会话目录。/);
  assert.doesNotMatch(unavailableText, /ENOENT|\/home\/u/);
  const unavailableNote = notesOf(unavailable)[0];
  assert.match(textOfNode(unavailableNote, unavailable.runtime.run),
    /只在该 CLI 自己的会话里。 本次没读到原生子会话目录。$/);
  assert.equal(walkTree(unavailableNote, unavailable.runtime.run).nodes.filter((node) => node[0] === 'br').length, 1,
    'the hint is one additional line inside the same note');
  assert.ok(textOfNode(unavailableNote, unavailable.runtime.run).length <= 260,
    'the note with the host hint stays within 260 characters');
  assert.equal(notesOf(unavailable).length, 1, 'the hint does not add a second empty note');
  unavailable.runtime.unmount();

  // The named field works directly too, and a global view has no session scope
  // for the hint.
  const direct = await mountEmpty(overviewFor({ sessionHostSource: 'unavailable' }));
  assert.match(textOfNode(direct.runtime.tree, direct.runtime.run), /本次没读到原生子会话目录。/);
  direct.runtime.unmount();
  const nested = await mountEmpty(overviewFor({ nativeTeam: { sessionHostSource: 'unavailable', addresses: {} } }));
  assert.match(textOfNode(nested.runtime.tree, nested.runtime.run), /本次没读到原生子会话目录。/);
  nested.runtime.unmount();
  const global = await mountEmpty(overviewFor({ sessionHostSource: 'unavailable' }), null);
  assert.doesNotMatch(textOfNode(global.runtime.tree, global.runtime.run), /本次没读到原生子会话目录/);
  global.runtime.unmount();
});

test('a failed overview keeps its error and falls back to the short empty line', async () => {
  const runtime = hookRuntime();
  const { probe, calls } = probeClient(runtime.hooks, { respond: (url) => {
    if (!String(url).includes('/overview')) return JSON.stringify({ ok: true });
    return { ok: false, status: 503, text: async () => JSON.stringify({
      ok: false, error: { message: '读取团队概览失败' },
    }) };
  } });
  const nodes = () => walkTree(runtime.tree, runtime.run).nodes;
  runtime.mount(probe.TeamAction, { sessionId: 'session-empty-error' });
  await flushAsync();
  nodes().find((node) => classesOfNode(node).includes('ah-trigger'))[1].onClick();
  assert.equal(calls.filter(({ url }) => String(url).includes('/overview')).length, 1);
  const text = textOfNode(runtime.tree, runtime.run);
  assert.match(text, /读取团队概览失败/, 'the failure stays visible');
  assert.doesNotMatch(text, /本会话还没有通过 Agent Hub 派发的工作。/, 'the explanation never covers the error');
  assert.doesNotMatch(text, /只有 agent_hub_run/);
  assert.match(text, /暂无工作智能体/);
  const errorLine = nodes().find((node) => classesOfNode(node).includes('ah-team-overview-error'));
  assert.equal(textOfNode(errorLine, runtime.run), '读取团队概览失败');
  runtime.unmount();
});

test('the explanation cards wrap inside 390px instead of widening the panel', () => {
  const css = cssSource();
  const emptyRule = css.match(/\.ah-team-orchestrator \.ah-team-empty\{([^}]+)\}/)?.[1] ?? '';
  const noteRule = css.match(/\.ah-team-orchestrator \.ah-team-empty\.ah-team-empty-note\{([^}]+)\}/)?.[1] ?? '';
  assert.match(emptyRule, /min-height:48px/, 'the empty card keeps its existing geometry');
  assert.match(noteRule, /overflow-wrap:anywhere/, 'a long tool id can break inside a 390px card');
  assert.match(noteRule, /padding:8px 12px/);
  assert.doesNotMatch(noteRule, /white-space:nowrap/);
  const media = css.slice(css.indexOf('@media(max-width:560px)'), css.indexOf('@media(max-width:400px)'));
  assert.match(media, /\.ah-team-orchestrator\.ah-pop\{[^}]*width:min\(480px,calc\(100vw - 24px\)\)/);
  assert.match(media, /max-height:calc\(100dvh - 24px\)/);
});

test('member rows surface only their own pending approvals, preferring meta.workerId over the task link', async () => {
  const runtime = hookRuntime();
  const sessionId = 'session-inline-approvals';
  const overview = {
    ok: true,
    agents: [{ id: 'codex', name: 'Codex' }],
    workers: [
      { id: 'worker-inline-a', name: 'Inline A', agent: 'codex', model: 'gpt-5', status: 'running' },
      { id: 'worker-inline-b', name: 'Inline B', agent: 'codex', model: 'gpt-5', status: 'idle' },
      { id: 'worker-inline-c', name: 'Inline C', agent: 'codex', model: 'gpt-5', status: 'idle' },
      { id: 'worker-inline-none', name: 'Inline none', agent: 'codex', model: 'gpt-5', status: 'idle' },
    ].map((worker) => ({ ...worker, leadSessionId: sessionId })),
    tasks: [
      { id: 'task-inline-a', workerId: 'worker-inline-a', stage: 'in_progress' },
      { id: 'task-inline-b', workerId: 'worker-inline-b', stage: 'in_progress' },
      { id: 'task-inline-c', workerId: 'worker-inline-b', stage: 'in_progress' },
    ],
    approvals: [
      { id: 'approval-inline-a', status: 'pending', kind: 'task.full', summary: 'A', meta: { taskId: 'task-inline-a' } },
      { id: 'approval-inline-a2', status: 'pending', kind: 'task.full', summary: 'A2', meta: { taskId: 'task-inline-a' } },
      { id: 'approval-inline-b', status: 'pending', kind: 'task.full', summary: 'B', meta: { taskId: 'task-inline-b' } },
      { id: 'approval-inline-c', status: 'pending', kind: 'task.full', summary: 'C', meta: { taskId: 'task-inline-c', workerId: 'worker-inline-c' } },
      { id: 'approval-inline-done', status: 'approved', kind: 'task.full', meta: { taskId: 'task-inline-a' } },
      { id: 'approval-inline-orphan', status: 'pending', kind: 'task.full', meta: { taskId: 'task-unknown' } },
    ],
    coordination: { messages: [], unread: 0 }, nativeTeam: { addresses: {} },
  };
  const { probe, calls } = probeClient(runtime.hooks, { respond: () => JSON.stringify(overview) });

  const mapped = probe.pendingApprovalsByWorker(overview.approvals, overview.tasks);
  assert.deepEqual([...mapped.keys()].sort(), ['worker-inline-a', 'worker-inline-b', 'worker-inline-c']);
  assert.deepEqual(plain([...mapped.get('worker-inline-a')].map((approval) => approval.id)), ['approval-inline-a', 'approval-inline-a2']);
  assert.deepEqual(plain([...mapped.get('worker-inline-b')].map((approval) => approval.id)), ['approval-inline-b'],
    'an approval whose task belongs to another worker does not follow the task link');
  assert.deepEqual(plain([...mapped.get('worker-inline-c')].map((approval) => approval.id)), ['approval-inline-c'],
    'meta.workerId wins over the task-linked worker');
  assert.equal(mapped.has('worker-inline-none'), false);
  assert.equal([...mapped.values()].flat().some((approval) => approval.id === 'approval-inline-done'), false,
    'decided approvals never reach a member row');
  assert.equal([...mapped.values()].flat().some((approval) => approval.id === 'approval-inline-orphan'), false,
    'an approval with neither link has no member row');

  const nodes = () => walkTree(runtime.tree, runtime.run).nodes;
  const text = () => textOfNode(runtime.tree, runtime.run);
  const row = (id) => nodes().find((node) => node[1]?.['data-team-member-id'] === id);
  const detailNodes = (id) => walkTree(nodes().find((node) => node[1]?.['data-team-detail'] === id), runtime.run).nodes;
  const open = (id) => { row(id)[1].onClick(); return detailNodes(id); };
  const back = () => nodes().find((node) => classesOfNode(node).includes('ah-team-detail-back'))[1].onClick();
  const action = (id, name) => detailNodes(id).find((node) => node[1]?.['data-team-member-approval-action'] === name);

  runtime.mount(probe.TeamAction, { sessionId });
  await flushAsync();
  const reads = calls.length;
  nodes().find((node) => classesOfNode(node).includes('ah-trigger'))[1].onClick();
  assert.equal(nodes().filter((node) => classesOfNode(node).includes('ah-team-tab')).length, 0);

  for (const [id, count] of [['worker-inline-a', 2], ['worker-inline-b', 1], ['worker-inline-c', 1]]) {
    const group = open(id).find((node) => classesOfNode(node).includes('ah-team-member-approvals'));
    assert.ok(group, `${id} shows its approval strip in detail`);
    assert.equal(group[1]['data-team-member-approvals'], String(count));
    const chip = detailNodes(id).find((node) => classesOfNode(node).includes('ah-team-member-approval-chip'));
    assert.equal(textOfNode(chip, runtime.run), `待审批 ${count}`);
    assert.equal(textOfNode(action(id, 'allow'), runtime.run), '允许');
    assert.equal(textOfNode(action(id, 'deny'), runtime.run), '拒绝');
    back();
  }
  open('worker-inline-a');
  assert.equal(detailNodes('worker-inline-a').filter((node) => node[1]?.['data-team-member-approval-action']).length, 2,
    'the detail exposes exactly one allow/deny pair');
  back();
  open('worker-inline-none');
  assert.equal(detailNodes('worker-inline-none').some((node) => classesOfNode(node).includes('ah-team-member-approvals')), false,
    'a member without a pending approval gets no actions');
  assert.equal(action('worker-inline-none', 'allow'), undefined);
  back();
  assert.equal(calls.length, reads, 'rendering the approvals adds no request');
  assert.match(text(), /4 个任务/);
  runtime.unmount();
});

test('inline member approval decisions post per worker, disable while busy, reload on success and keep failures on their row', async () => {
  const runtime = hookRuntime();
  const sessionId = 'session-inline-decisions';
  const overview = {
    ok: true,
    agents: [{ id: 'codex', name: 'Codex' }],
    workers: [
      { id: 'worker-inline-a', name: 'Approval A', agent: 'codex', model: 'gpt-5', status: 'running' },
      { id: 'worker-inline-b', name: 'Approval B', agent: 'codex', model: 'gpt-5', status: 'idle' },
    ].map((worker) => ({ ...worker, leadSessionId: sessionId })),
    tasks: [
      { id: 'task-inline-a', workerId: 'worker-inline-a', stage: 'in_progress' },
      { id: 'task-inline-b', workerId: 'worker-inline-b', stage: 'in_progress' },
    ],
    approvals: [
      { id: 'approval-inline-a', status: 'pending', kind: 'task.full', summary: 'A', meta: { taskId: 'task-inline-a' } },
      { id: 'approval-inline-a2', status: 'pending', kind: 'task.full', summary: 'A2', meta: { taskId: 'task-inline-a' } },
      { id: 'approval-inline-b', status: 'pending', kind: 'task.full', summary: 'B', meta: { taskId: 'task-inline-b' } },
    ],
    coordination: { messages: [], unread: 0 }, nativeTeam: { addresses: {} },
  };
  let overviewReads = 0;
  let refusal = '';
  const respond = (url, init) => {
    const target = String(url);
    if (target.includes('/approvals/decide')) {
      if (refusal) return { ok: false, status: 409, text: async () => JSON.stringify({ ok: false, error: { message: refusal } }) };
      const body = JSON.parse(init.body);
      overview.approvals = overview.approvals.filter((approval) => approval.id !== body.id);
      return JSON.stringify({ ok: true, approval: { ...body, status: body.decision } });
    }
    if (target.includes('/overview')) {
      overviewReads += 1;
      return JSON.stringify(overview);
    }
    return JSON.stringify({ ok: true });
  };
  const { probe, calls } = probeClient(runtime.hooks, { respond });
  const nodes = () => walkTree(runtime.tree, runtime.run).nodes;
  const text = () => textOfNode(runtime.tree, runtime.run);
  const row = (id) => nodes().find((node) => node[1]?.['data-team-member-id'] === id);
  const detailNodes = (id) => walkTree(nodes().find((node) => node[1]?.['data-team-detail'] === id), runtime.run).nodes;
  const open = (id) => { row(id)[1].onClick(); return detailNodes(id); };
  const back = () => nodes().find((node) => classesOfNode(node).includes('ah-team-detail-back'))[1].onClick();
  const action = (id, name) => detailNodes(id).find((node) => node[1]?.['data-team-member-approval-action'] === name);
  const errors = (id) => detailNodes(id).filter((node) => classesOfNode(node).includes('ah-team-member-approval-error'));
  const decideCalls = () => calls.filter((call) => String(call.url).includes('/approvals/decide'));
  const decideBodies = () => plain(decideCalls().map((call) => JSON.parse(call.init.body)));

  runtime.mount(probe.TeamAction, { sessionId });
  await flushAsync();
  assert.equal(overviewReads, 1);
  nodes().find((node) => classesOfNode(node).includes('ah-trigger'))[1].onClick();
  open('worker-inline-a');

  action('worker-inline-a', 'allow')[1].onClick();
  assert.equal(action('worker-inline-a', 'allow')[1].disabled, true, 'the clicked member is busy');
  assert.equal(action('worker-inline-a', 'deny')[1].disabled, true, 'both decisions pause while the post is in flight');
  await flushAsync();
  assert.deepEqual(decideBodies(), [
    { id: 'approval-inline-a', decision: 'approved', by: 'user' },
    { id: 'approval-inline-a2', decision: 'approved', by: 'user' },
  ], 'one member decision settles every pending approval owned by that member');
  assert.equal(overviewReads, 2, 'a successful decision reloads the overview');
  assert.equal(action('worker-inline-a', 'allow'), undefined, 'the settled detail loses its buttons');
  assert.equal(errors('worker-inline-a').length, 0);
  back();
  assert.ok(open('worker-inline-b'), 'the other member keeps its own pending approval');

  refusal = '审批已被另一个入口处理。';
  action('worker-inline-b', 'allow')[1].onClick();
  assert.equal(action('worker-inline-b', 'deny')[1].disabled, true, 'a refused post also holds the row busy');
  await flushAsync();
  assert.equal(overviewReads, 2, 'a refused decision does not reload the overview');
  assert.equal(errors('worker-inline-b').length, 1, 'the refusal stays on the member that posted');
  assert.equal(textOfNode(errors('worker-inline-b')[0], runtime.run), refusal);
  assert.equal(action('worker-inline-b', 'allow')[1].disabled, false, 'the refused row can try again');
  assert.deepEqual(decideBodies().at(-1), { id: 'approval-inline-b', decision: 'approved', by: 'user' });

  refusal = '';
  action('worker-inline-b', 'deny')[1].onClick();
  await flushAsync();
  assert.deepEqual(decideBodies(), [
    { id: 'approval-inline-a', decision: 'approved', by: 'user' },
    { id: 'approval-inline-a2', decision: 'approved', by: 'user' },
    { id: 'approval-inline-b', decision: 'approved', by: 'user' },
    { id: 'approval-inline-b', decision: 'denied', by: 'user' },
  ], 'a member only ever submits its own approval ids');
  assert.equal(overviewReads, 3);
  assert.equal(action('worker-inline-b', 'deny'), undefined);
  assert.equal(errors('worker-inline-b').length, 0, 'a retried decision clears the row error');
  back();
  assert.match(text(), /2 个任务/);
  runtime.unmount();
});

test('an open worker detail follows live output and tool transitions from the shared overview', async () => {
  const runtime = hookRuntime({ reactiveEffects: true });
  const sessionId = 'session-live-detail';
  const worker = { id: 'live-worker', name: 'Live worker', leadSessionId: sessionId, sessionId: 'cli-a',
    status: 'running', liveOutput: 'Checking the fixture', checkpoint: { summary: 'Files read', next: 'Run the tests' },
    liveTools: [{ id: 'tool-1', name: 'Read fixture', status: 'running' }],
  };
  const waits = [];
  const { probe, calls } = probeClient(runtime.hooks, {
    revision(url) {
      if (!new URL(url, 'http://localhost').searchParams.has('since')) return '{"ok":true,"revision":"1"}';
      const pending = pendingJson();
      waits.push(pending);
      return pending.response;
    },
    respond: () => JSON.stringify({ workers: [worker], approvals: [
      { id: 'live-approval', status: 'pending', meta: { workerId: worker.id } },
    ] }),
  });
  const nodes = () => walkTree(runtime.tree, runtime.run).nodes;
  const findClass = (name) => nodes().find((node) => classesOfNode(node).includes(name));
  const tools = () => nodes().filter((node) => node[1]?.['data-team-live-tool'])
    .map((node) => [node[1]['data-team-live-tool'], node[1]['data-tool-status'], textOfNode(node, runtime.run)]);
  const detail = () => nodes().find((node) => node[1]?.['data-team-detail'] === worker.id);
  runtime.mount(probe.TeamAction, { sessionId });
  await flushAsync();
  findClass('ah-trigger')[1].onClick();
  findClass('ah-team-row')[1].onClick();
  assert.equal(textOfNode(findClass('ah-workers-live'), runtime.run), 'Checking the fixture');
  assert.deepEqual(tools(), [['tool-1', 'running', 'Read fixture 运行中']]);
  assert.match(textOfNode(detail(), runtime.run), /Run the tests/);
  assert.equal(nodes().filter((node) => node[1]?.['data-team-member-approval-action']).length, 2);

  worker.liveOutput = 'Fixture read. Tests failed.';
  worker.liveTools = [{ id: 'tool-1', name: 'Read fixture', status: 'done' },
    { id: 'tool-2', name: 'Run tests', status: 'failed' }];
  worker.status = 'idle';
  waits[0].release({ revision: '2' });
  await flushAsync();
  assert.ok(detail(), 'the same detail remains open after the revision changes');
  assert.equal(textOfNode(findClass('ah-workers-live'), runtime.run), 'Fixture read. Tests failed.');
  assert.deepEqual(tools(), [['tool-1', 'done', 'Read fixture 完成'], ['tool-2', 'failed', 'Run tests 失败']]);
  assert.equal(calls.length, 2, 'the open detail reads from the existing watcher');
  runtime.unmount();
});

test('the scoped team list and open detail follow only the managed worker waiting for input', async () => {
  const runtime = hookRuntime({ reactiveEffects: true });
  const sessionId = 'session-input-detail';
  const worker = { id: 'asking-worker', name: 'Asking worker', leadSessionId: sessionId, status: 'running' };
  const sibling = { id: 'sibling-worker', leadSessionId: sessionId, status: 'running' };
  const foreign = { id: 'foreign-worker', leadSessionId: 'other-session', status: 'running', waitingForInput: true };
  const mirror = { id: 'host-mirror', source: 'host', status: 'running', waitingForInput: true };
  const waits = [];
  const { probe, calls } = probeClient(runtime.hooks, {
    revision(url) {
      if (!new URL(url, 'http://localhost').searchParams.has('since')) return '{"revision":"1"}';
      const pending = pendingJson();
      waits.push(pending);
      return pending.response;
    },
    respond: () => JSON.stringify({ workers: [worker, sibling, foreign], sessionWorkers: [
      mirror, { ...sibling, source: 'worker', waitingForInput: true },
    ] }),
  });
  const nodes = () => walkTree(runtime.tree, runtime.run).nodes;
  const row = (id) => nodes().find((node) => node[1]?.['data-team-member-id'] === id);
  const detail = () => nodes().find((node) => node[1]?.['data-team-detail'] === worker.id);
  const waitingRows = () => nodes().filter((node) => node[1]?.['data-team-row-status'] === 'waiting-for-input')
    .map((node) => node[1]['data-team-member-id']);
  runtime.mount(probe.TeamAction, { sessionId });
  await flushAsync();
  nodes().find((node) => classesOfNode(node).includes('ah-trigger'))[1].onClick();
  for (const member of [worker, sibling, foreign, mirror]) assert.ok(row(member.id));
  assert.deepEqual(waitingRows(), []);

  worker.waitingForInput = true;
  waits[0].release({ revision: '2' });
  await flushAsync();
  assert.deepEqual(waitingRows(), [worker.id]);
  assert.match(textOfNode(row(worker.id), runtime.run), /等待输入/);
  row(worker.id)[1].onClick();
  assert.match(textOfNode(detail(), runtime.run), /等待输入.*原 DSH 会话的提问卡/);
  assert.equal(walkTree(detail(), runtime.run).nodes.some((node) => node[0] === 'input' || node[0] === 'textarea'), false);

  delete worker.waitingForInput;
  waits[1].release({ revision: '3' });
  await flushAsync();
  assert.match(textOfNode(detail(), runtime.run), /运行中/);
  assert.doesNotMatch(textOfNode(detail(), runtime.run), /提问卡/);

  worker.waitingForInput = true;
  waits[2].release({ revision: '4' });
  await flushAsync();
  assert.match(textOfNode(detail(), runtime.run), /等待输入/);
  worker.status = 'cancelled';
  waits[3].release({ revision: '5' });
  await flushAsync();
  assert.match(textOfNode(detail(), runtime.run), /已取消/);
  assert.doesNotMatch(textOfNode(detail(), runtime.run), /等待输入|提问卡/);
  nodes().find((node) => node[1]?.['aria-label'] === '返回列表')[1].onClick();
  assert.deepEqual(waitingRows(), []);
  assert.equal(calls.length, 5, 'only the existing overview watcher reads worker state');
  runtime.unmount();
});

test('worker detail writes stay bound to the selected managed worker and its current capability', async () => {
  const runtime = hookRuntime({ reactiveEffects: true });
  const sessionId = 'session-detail-actions';
  const a = { id: 'worker-a', name: 'Worker A', leadSessionId: sessionId, sessionId: 'cli-a', status: 'idle' };
  const b = { id: 'worker-b', name: 'Worker B', leadSessionId: sessionId, sessionId: 'cli-b', status: 'running' };
  const first = pendingJson();
  const { probe, calls } = probeClient(runtime.hooks, { respond(url, init) {
    if (url.includes('/overview')) return JSON.stringify({ workers: [a, b] });
    const body = JSON.parse(init.body);
    if (body.id === a.id) return first.response;
    b.status = url.endsWith('/cancel') ? 'cancelled' : 'running';
    return JSON.stringify({ ok: true, worker: b });
  } });
  const nodes = () => walkTree(runtime.tree, runtime.run).nodes;
  const button = (label) => nodes().find((node) => node[0] === 'button' && textOfNode(node, runtime.run) === label);
  const input = () => nodes().find((node) => node[0] === 'input');
  const open = (id) => nodes().find((node) => node[1]?.['data-worker-id'] === id)[1].onClick();
  const back = () => nodes().find((node) => node[1]?.['aria-label'] === '返回列表')[1].onClick();
  const writes = () => calls.filter((call) => call.init.method === 'POST')
    .map((call) => [call.url.split('/').at(-1), JSON.parse(call.init.body)]);
  runtime.mount(probe.TeamAction, { sessionId });
  await flushAsync();
  nodes().find((node) => classesOfNode(node).includes('ah-trigger'))[1].onClick();
  open(a.id);
  assert.equal(button('取消工作智能体'), undefined);
  input()[1].onChange({ target: { value: '  Check A only  ' } });
  const sendA = button('发送')[1].onClick;
  sendA();
  sendA();
  assert.equal(button('发送')[1].disabled, true);
  back();
  open(b.id);
  assert.equal(input(), undefined, 'the running worker can be cancelled');
  sendA();
  button('取消工作智能体')[1].onClick();
  await flushAsync();
  assert.equal(input()[1].value, '', 'the new worker has its own draft');
  input()[1].onChange({ target: { value: 'Continue B' } });
  first.release({ ok: false, error: 'A was refused' });
  await flushAsync();
  assert.equal(input()[1].value, 'Continue B');
  assert.doesNotMatch(textOfNode(runtime.tree, runtime.run), /A was refused/);
  button('发送')[1].onClick();
  await flushAsync();
  assert.ok(nodes().find((node) => node[1]?.['data-team-detail'] === b.id));
  assert.ok(button('取消工作智能体'), 'the shared snapshot refreshes the detail after the follow-up');
  assert.deepEqual(writes(), [
    ['followup', { id: a.id, prompt: 'Check A only', wait: false }],
    ['cancel', { id: b.id }],
    ['followup', { id: b.id, prompt: 'Continue B', wait: false }],
  ]);
  runtime.unmount();
});

test('switching sessions rejects stale detail writes and a host mirror offers no mutation', async () => {
  const runtime = hookRuntime({ reactiveEffects: true });
  let sessionId = 'writer';
  const worker = { id: 'shared-id', name: 'Managed worker', leadSessionId: 'writer', sessionId: 'cli-a', status: 'idle' };
  const mirror = { ...worker, name: 'Host mirror', source: 'host' };
  const approvals = [{ id: 'shared-approval', status: 'pending', meta: { workerId: worker.id } }];
  const { probe, calls } = probeClient(runtime.hooks, { respond(url) {
    const current = new URL(url, 'http://localhost').searchParams.get('teamSessionId');
    if (current === 'writer') return JSON.stringify({ workers: [worker], approvals });
    return JSON.stringify({ sessionWorkers: [mirror], approvals });
  } });
  const nodes = () => walkTree(runtime.tree, runtime.run).nodes;
  const open = () => nodes().find((node) => node[1]?.['data-worker-id'] === worker.id)[1].onClick();
  const approval = () => nodes().find((node) => node[1]?.['data-team-member-approval-action'] === 'allow');
  const button = (label) => nodes().find((node) => node[0] === 'button' && textOfNode(node, runtime.run) === label);
  runtime.mount(() => probe.TeamAction({ sessionId }), {});
  await flushAsync();
  nodes().find((node) => classesOfNode(node).includes('ah-trigger'))[1].onClick();
  open();
  nodes().find((node) => node[0] === 'input')[1].onChange({ target: { value: 'Only the managed worker' } });
  const staleSend = button('发送')[1].onClick;
  const staleApprove = approval()[1].onClick;
  sessionId = 'reader';
  runtime.rerender();
  runtime.flushEffects();
  await flushAsync();
  assert.equal(nodes().some((node) => node[1]?.['data-team-detail']), false);
  open();
  staleSend();
  staleApprove();
  assert.match(textOfNode(runtime.tree, runtime.run), /Host mirror.*待审批 1/);
  assert.doesNotMatch(textOfNode(runtime.tree, runtime.run), /实时输出|工具状态/);
  assert.equal(button('发送'), undefined);
  assert.equal(button('取消工作智能体'), undefined);
  assert.equal(approval(), undefined);
  sessionId = 'writer';
  runtime.rerender();
  runtime.flushEffects();
  await flushAsync();
  open();
  staleSend();
  staleApprove();
  assert.equal(nodes().find((node) => node[0] === 'input')[1].value, '');
  assert.equal(calls.some((call) => call.init.method === 'POST'), false);
  runtime.unmount();
});

test('inline member approvals wrap inside 390px and keep the panel token colours', () => {
  const css = cssSource();
  const rule = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return css.match(new RegExp(escaped + '\\{([^}]+)\\}'))?.[1] ?? '';
  };
  const strip = rule('.ah-team-member-approvals');
  assert.match(strip, /display:flex/);
  assert.match(strip, /flex-wrap:wrap/, 'chip and buttons can stack on a narrow member row');
  assert.match(strip, /min-width:0/);
  assert.match(strip, /padding:2px 0 5px 34px/);
  assert.match(rule('.ah-team-member-approval-chip'), /background:var\(--ah-ds-fill\)/);
  assert.match(rule('.ah-team-member-approval-chip'), /color:var\(--ah-warn-ink\)/);
  assert.match(rule('.ah-team-member-approvals .ah-btn'), /min-height:28px/);
  assert.match(rule('.ah-team-member-approvals .ah-btn'), /padding:0 12px/);
  assert.match(rule('.ah-team-member-approvals .ah-btn'), /border-radius:var\(--ah-ds-radius-control\)/);
  assert.match(rule('.ah-team-member-approval-error'), /color:var\(--ah-danger-ink\)/);
  assert.match(rule('.ah-team-member-approval-error'), /overflow-wrap:anywhere/);
  const mediaStart = css.indexOf('@media(max-width:560px)');
  const media = css.slice(mediaStart, css.indexOf('@media(max-width:400px)', mediaStart));
  assert.match(media, /\.ah-team-member-approvals\{padding-left:18px\}/, 'the 390px breakpoint keeps the strip aligned');
});

test('p1 approvals share the member hairline, ink and 28px action pair', () => {
  const css = cssSource();
  const rule = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return css.match(new RegExp(`(?:^|\\n)${escaped}\\{([^}]+)\\}`))?.[1] ?? '';
  };

  // The approval card is the same inset hairline surface as the member strip.
  const card = rule('.ah-approval');
  assert.match(card, /border:1px solid var\(--ah-ds-border\)/, 'one shared hairline');
  assert.match(card, /border-radius:var\(--ah-ds-radius-inner\)/, 'the 10px inner-card radius');
  assert.match(card, /background:var\(--ah-ds-inner\)/, 'the shared inner surface');
  assert.doesNotMatch(card, /--ah-line-2|border-radius:18px/, 'no 16% edge or 18px radius survives');
  assert.doesNotMatch(rule('.ah-approval.is-pending'), /--ah-line-2/, 'pending keeps the same hairline');

  // Allow/deny are the same 28px pair as the inline member approvals.
  const action = rule('.ah-approval-actions .ah-btn');
  const member = rule('.ah-team-member-approvals .ah-btn');
  for (const [body, label] of [[action, 'approval'], [member, 'member']]) {
    assert.match(body, /min-height:28px/, `${label} action height`);
    assert.match(body, /height:28px/, `${label} action fixed height`);
    assert.match(body, /padding:0 12px/, `${label} action inset`);
    assert.match(body, /border-radius:var\(--ah-ds-radius-control\)/, `${label} action radius`);
    assert.match(body, /font-size:var\(--ah-ds-text-meta\)/, `${label} action label size`);
    assert.match(body, /font-weight:500/, `${label} action weight`);
    assert.match(body, /line-height:1/, `${label} action line box`);
  }
  assert.match(rule('.ah-approval-meta'), /color:var\(--ah-ds-faint\)/, 'meta uses the shared faint ink');

  for (const selector of ['.ah-approval-actions .ah-btn-ghost', '.ah-team-member-approvals .ah-btn-ghost']) {
    const deny = rule(selector);
    assert.match(deny, /background:var\(--ah-ds-raised\)/, `${selector} is a raised deny`);
    assert.match(deny, /border-color:var\(--ah-ds-border\)/, `${selector} keeps the shared hairline`);
    assert.match(deny, /box-shadow:var\(--ah-ds-shadow-raised\)/, `${selector} keeps the raised shadow`);
    assert.match(deny, /color:var\(--ah-text\)/, `${selector} keeps the ink colour`);
  }
});

test('team list, detail and messages own the only scrolling inside a fixed header', () => {
  const css = cssSource();
  const rule = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return css.match(new RegExp('(?:^|\\n)' + escaped + '\\{([^}]+)\\}'))?.[1] ?? '';
  };

  const overlay = rule('.ah-team-orchestrator.ah-pop');
  assert.match(overlay, /display:flex/);
  assert.match(overlay, /flex-direction:column/);
  assert.match(overlay, /width:min\(480px,calc\(100vw - 24px\)\)/);
  // A tall sheet like the reference: the list gets the height, the shell does not.
  assert.match(overlay, /max-height:min\(760px,calc\(100dvh - 96px\)\)/);
  assert.match(overlay, /padding:0/);
  assert.match(overlay, /overflow:hidden/, 'the shell itself never scrolls');
  assert.doesNotMatch(overlay, /gradient/, 'the panel keeps a flat PandaCode surface');
  // Only the list scrolls, and its last band fades so a clipped row reads as "more".
  assert.match(css, /.ah-team-orchestrator .ah-team-list-view::after{[^}]*linear-gradient/);
  assert.match(css, /.ah-team-orchestrator .ah-team-list{[^}]*padding:8px 8px 14px/);

  const head = rule('.ah-team-orchestrator>.ah-pop-head');
  assert.match(head, /flex:0 0 auto/);
  assert.match(head, /min-height:56px/);
  assert.match(head, /border-bottom:1px solid var\(--ah-ds-border\)/);

  for (const [selector, label] of [
    ['.ah-team-orchestrator .ah-team-list', 'list'],
    ['.ah-team-detail-body', 'detail'],
    ['.ah-team-messages-body', 'messages'],
  ]) {
    const body = rule(selector);
    assert.match(body, /flex:1 1 auto/, `${label} fills the shell`);
    assert.match(body, /min-height:0/, `${label} can shrink inside the shell`);
    assert.match(body, /overflow:auto/, `${label} owns scrolling`);
  }
  assert.match(rule('.ah-team-orchestrator .ah-team-list'), /overscroll-behavior:contain/);
  assert.match(rule('.ah-team-detail-body'), /overscroll-behavior:contain/);
});

test('team overlay uses one list, a 56px header and a detail view in place of the tabs', async () => {
  const css = cssSource();
  const card = source.slice(source.indexOf('function TeamAction('), source.indexOf('function ComposerControls('));
  const rule = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return css.match(new RegExp(escaped + '\\{([^}]+)\\}'))?.[1] ?? '';
  };

  // The row is the whole target: 64px, 12px side padding, no rules between rows.
  const rowRule = rule('.ah-team-orchestrator .ah-team-row');
  assert.match(rowRule, /height:64px/);
  assert.match(rowRule, /min-height:64px/);
  assert.match(rowRule, /padding:0 12px/);
  assert.match(rowRule, /border:0/);
  assert.match(rowRule, /background:transparent/);
  assert.match(rowRule, /text-align:start/);
  assert.match(rule('.ah-team-orchestrator .ah-team-row:hover'), /background:var\(--ah-ds-row-hover\)/);
  assert.match(rule('.ah-team-orchestrator .ah-team-row-mark'), /width:40px/);
  assert.match(rule('.ah-team-orchestrator .ah-team-row-mark'), /height:40px/);
  assert.match(rule('.ah-team-orchestrator .ah-team-row-mark'), /position:relative/);
  assert.match(rule('.ah-team-orchestrator .ah-team-row-mark>svg'), /width:40px/);
  assert.match(rule('.ah-team-orchestrator .ah-team-row-logo'), /width:18px/);
  assert.match(rule('.ah-team-orchestrator .ah-team-row-logo'), /height:18px/);
  assert.match(rule('.ah-team-orchestrator .ah-team-row-logo'), /box-shadow:0 0 0 2\.5px var\(--ah-page\)/);
  assert.match(rule('.ah-team-orchestrator .ah-team-row-title'), /font-size:15px/);
  assert.match(rule('.ah-team-orchestrator .ah-team-row-title'), /font-weight:500/);
  assert.match(rule('.ah-team-orchestrator .ah-team-row-sub'), /font-size:12px/);
  assert.match(rule('.ah-team-orchestrator .ah-team-row-sub'), /color:var\(--ah-ds-muted\)/);
  assert.match(rule('.ah-team-orchestrator .ah-team-row-chevron'), /width:11px/);
  assert.match(rule('.ah-team-orchestrator>.ah-pop-head .ah-team-head-text'), /font-size:15px/);
  assert.match(rule('.ah-team-orchestrator>.ah-pop-head .ah-team-head-text'), /font-weight:600/);
  assert.match(rule('.ah-team-header-count'), /font-size:11\.5px/);
  assert.match(rule('.ah-team-detail-back'), /width:32px/);
  assert.match(rule('.ah-team-detail-back'), /height:32px/);
  assert.match(rule('.ah-team-detail-back'), /border-radius:50%/);
  assert.match(rule('.ah-team-detail-text'), /white-space:pre-wrap/);
  assert.match(rule('.ah-team-detail-text'), /overflow-wrap:anywhere/);
  assert.match(rule('.ah-team-detail-text'), /font-size:12px/);
  assert.match(rule('.ah-team-detail-text'), /line-height:1\.65/);
  assert.match(rule('.ah-team-orchestrator .ah-team-detail-status .ah-team-row-mark'), /width:16px/);
  assert.match(rule('.ah-team-orchestrator .ah-team-detail-status .ah-team-row-mark>svg'), /width:16px/);
  assert.match(rule('.ah-team-detail-section>h4'), /font-size:11px/);
  assert.match(rule('.ah-team-detail-section>h4'), /text-transform:uppercase/);
  assert.match(rule('.ah-team-detail-text pre'), /overflow:auto/);
  assert.match(rule('.ah-team-detail-text pre'), /font:11px\/1\.55/);

  for (const className of [
    'ah-team-head-state', 'ah-team-head-text', 'ah-team-header-count',
    'ah-team-row', 'ah-team-row-mark', 'ah-team-row-logo', 'ah-team-row-title', 'ah-team-row-sub',
    'ah-team-row-agent', 'ah-team-row-status', 'ah-team-row-chevron',
    'ah-team-detail-back', 'ah-team-detail-body', 'ah-team-detail-status',
  ]) {
    assert.ok(card.includes(className), `TeamAction uses ${className}`);
  }
  for (const className of ['ah-team-head-dot', 'ah-team-links', 'ah-team-link', 'ah-team-msg-badge']) {
    assert.equal(card.includes(className), false, `TeamAction no longer renders ${className}`);
    assert.equal(css.includes(`.${className}`), false, `the stylesheet no longer carries .${className}`);
  }
  assert.ok(card.includes("'data-team-item-count': String(agentRows.length)"), 'the header states the item count');
  assert.ok(card.includes("'data-team-state': headStatus.className"), 'the header exposes its state tone');
  assert.ok(card.includes("'data-team-row': 'true'"), 'the row is an inspectable target');
  assert.ok(card.includes("'data-team-detail-action': 'copy'") && card.includes("'data-team-detail-action': 'open'"),
    'the detail footer has copy and open actions');
  assert.equal(card.includes("'data-team-panel'"), false, 'board and messages no longer take a header link row');
  assert.ok(card.includes('onMessages: openMessages'), 'team settings carries both board and message entries');
  assert.ok(card.includes("title: '团队设置（含任务看板与消息）'"), 'the gear title names both destinations');
  assert.ok(card.includes("'data-team-action': action"), 'pause/stop/resume controls stay intact');
  assert.equal(card.includes('activeTab'), false, 'the tab state is gone');
  assert.equal(card.includes('ah-team-tabs'), false, 'the segmented control is gone');
  assert.equal(css.includes('.ah-team-tabs'), false);
  assert.equal(card.includes('ah-team-config-section'), false, 'the config card is gone');
  assert.equal(card.includes('ah-team-session-card'), false, 'the session/action card is gone');
  assert.equal(card.includes('ah-team-status-card'), false, 'the status card is gone');

  const runtime = hookRuntime();
  const overview = {
    ok: true,
    profiles: [{
      id: 'team-ui', name: 'UI team', architect: { agent: 'codex', model: 'gpt-5' },
      workers: [{ id: 'member-a', name: 'Member', provider: 'codex', model: 'gpt-5' }],
    }],
    activeProfileId: 'team-ui', sessionTeamProfileId: 'team-ui', teamEnabled: true,
    agents: [{ id: 'codex', name: 'Codex' }],
    workers: [
      { id: 'worker-running', name: 'Running worker', agent: 'codex', model: 'gpt-5', status: 'running',
        summary: 'Working on the release.' },
      { id: 'worker-done', name: 'Settled worker', agent: 'codex', model: 'gpt-5', status: 'completed',
        summary: 'Finished the release.', checkpoint: { next: 'Ship it' } },
    ],
    tasks: [{ id: 'task-1', title: 'Check the card', stage: 'review' }],
    coordination: { messages: [{ id: 'message-1', from: 'worker', to: 'architect', text: 'Ready.', at: 1 }], unread: 1 },
    team: { scope: 'team:ui', status: 'running', round: 2, dispatchRevision: 5, summary: 'All good', error: null },
    teamScope: 'team:ui', nativeTeam: { addresses: {} },
  };
  const { probe } = probeClient(runtime.hooks, { respond: () => JSON.stringify(overview) });
  runtime.mount(probe.TeamAction, { sessionId: 'session-ui' });
  await flushAsync();
  const nodes = () => walkTree(runtime.tree, runtime.run).nodes;
  const find = (className) => nodes().find((node) => classesOfNode(node).includes(className));
  nodes().find((node) => classesOfNode(node).includes('ah-trigger'))[1].onClick();

  assert.equal(textOfNode(find('ah-team-head-text'), runtime.run), '架构师正在工作…');
  assert.equal(find('ah-team-head-state')[1]['data-team-state'], 'is-running');
  assert.equal(find('ah-team-head-dot'), undefined, 'the status sentence is the only header state');
  assert.equal(textOfNode(find('ah-team-header-count'), runtime.run), '2 个任务');
  const headerButtons = walkTree(find('ah-team-head-actions'), runtime.run).nodes
    .filter(([tag]) => tag === 'button');
  assert.equal(headerButtons.length, 4, 'the header holds exactly four icon buttons');
  assert.deepEqual(headerButtons.map(([, props]) => props['aria-label']), ['暂停', '停止', '团队设置', '关闭']);
  assert.equal(find('ah-team-links'), undefined, 'the board and messages link row is gone');
  const linkPanels = nodes().filter(([tag, props]) => tag === 'button' && props?.['data-team-panel']);
  assert.deepEqual(linkPanels, [], 'board and messages are no longer a row under the header');
  assert.equal(headerButtons.find(([, props]) => props['data-team-settings'] === 'true')[1].title,
    '团队设置（含任务看板与消息）', 'the gear title names both destinations');
  assert.equal(nodes().some((node) => classesOfNode(node).includes('ah-team-tab')), false);
  assert.equal(nodes().some((node) => classesOfNode(node).includes('ah-team-config-section')), false);

  const rows = () => nodes().filter((node) => node[1]?.['data-team-row'] === 'true');
  const row = (id) => rows().find((node) => node[1]['data-worker-id'] === id);
  assert.equal(rows().length, 2);
  assert.match(textOfNode(row('worker-running'), runtime.run), /Running worker/);
  assert.match(textOfNode(row('worker-running'), runtime.run), /运行中/);
  assert.match(textOfNode(row('worker-running'), runtime.run), /Codex/);
  assert.doesNotMatch(textOfNode(row('worker-running'), runtime.run), /gpt-5/,
    'the subtitle is status + agent, not the model');
  assert.ok(classesOfNode(row('worker-running')).includes('is-active'));
  const runningMark = walkTree(row('worker-running'), runtime.run).nodes
    .find((node) => classesOfNode(node).includes('ah-team-row-mark'));
  assert.ok(classesOfNode(runningMark).includes('is-running'));
  assert.equal(runningMark[1]['data-glyph'], 'running', 'the row states its glyph for the five-state CSS');
  assert.ok(walkTree(runningMark, runtime.run).nodes.some(([tag]) => tag === 'svg'), 'the glyph is real SVG');
  const runningBadge = walkTree(runningMark, runtime.run).nodes
    .find((node) => classesOfNode(node).includes('ah-team-row-logo'));
  assert.ok(runningBadge, 'the 18px agent badge sits on the mark');
  assert.ok(walkTree(runningBadge, runtime.run).nodes.some(([tag]) => tag === 'span' || tag === 'img'));
  assert.ok(classesOfNode(walkTree(row('worker-running'), runtime.run).nodes
    .find((node) => classesOfNode(node).includes('ah-team-row-status'))).includes('is-running'));
  assert.ok(classesOfNode(walkTree(row('worker-done'), runtime.run).nodes
    .find((node) => classesOfNode(node).includes('ah-team-row-mark'))).includes('is-done'));
  assert.equal(textOfNode(walkTree(row('worker-done'), runtime.run).nodes
    .find((node) => classesOfNode(node).includes('ah-team-row-status')), runtime.run), '完成');

  row('worker-running')[1].onClick();
  assert.equal(find('ah-team-detail-body')[1]['data-team-detail'], 'worker-running');
  assert.equal(textOfNode(find('ah-team-detail-title'), runtime.run), '架构师正在工作…',
    'the detail keeps the team title');
  assert.ok(find('ah-team-detail-back'), 'the detail starts with the round back button');
  assert.match(textOfNode(find('ah-team-detail-body'), runtime.run), /Running worker/,
    'the worker name moves into the detail body');
  assert.match(textOfNode(find('ah-team-detail-body'), runtime.run), /Working on the release\./);
  assert.match(textOfNode(find('ah-team-detail-body'), runtime.run), /运行中/);
  find('ah-team-detail-back')[1].onClick();
  assert.ok(find('ah-team-row'), 'back returns to the list');

  row('worker-done')[1].onClick();
  assert.match(textOfNode(find('ah-team-detail-body'), runtime.run), /Finished the release\./);
  assert.match(textOfNode(find('ah-team-detail-body'), runtime.run), /下一步：Ship it/);
  assert.ok(nodes().find((node) => node[1]?.['data-team-detail-action'] === 'open'),
    'a persistent worker can still open its conversation');
  find('ah-team-detail-back')[1].onClick();

  assert.equal(nodes().some((node) => node[1]?.['data-team-message-unread']), false,
    'the removed link row takes its unread badge with it');
  nodes().find((node) => node[1]?.['data-team-settings'] === 'true')[1].onClick();
  const messagesButton = nodes().find((node) => node[0] === 'button'
    && textOfNode(node, runtime.run) === '团队消息');
  assert.ok(messagesButton, 'the settings dialog reaches the existing message section');
  messagesButton[1].onClick();
  assert.ok(find('ah-team-messages-body'), 'the settings shortcut opens the message view');
  find('ah-team-detail-back')[1].onClick();
  assert.ok(find('ah-team-row'), 'the message view returns to the list');

  nodes().find((node) => node[1]?.['data-team-settings'] === 'true')[1].onClick();
  assert.ok(nodes().some((node) => node[1]?.role === 'dialog' && node[1]?.['aria-label'] === '架构师与工作智能体'),
    'the gear opens the existing team settings');
  runtime.unmount();
});

test('row click enters detail and the back button restores the list scroll position', async () => {
  const runtime = hookRuntime();
  const overview = {
    ok: true,
    agents: [{ id: 'codex', name: 'Codex' }],
    workers: [
      { id: 'row-running', name: 'Running row', agent: 'codex', model: 'gpt-5', status: 'running',
        summary: 'Live detail summary.' },
      { id: 'row-done', name: 'Done row', agent: 'codex', model: 'gpt-5', status: 'completed' },
      { id: 'row-failed', name: 'Failed row', agent: 'codex', model: 'gpt-5', status: 'failed', error: 'Worker failed.' },
      { id: 'row-idle', name: 'Idle row', agent: 'codex', model: 'gpt-5', status: 'idle' },
    ],
    tasks: [], coordination: { messages: [], unread: 0 }, nativeTeam: { addresses: {} },
  };
  const { probe } = probeClient(runtime.hooks, { respond: () => JSON.stringify(overview) });
  runtime.mount(probe.TeamAction, { sessionId: 'session-statuses' });
  await flushAsync();
  const nodes = () => walkTree(runtime.tree, runtime.run).nodes;
  const row = (id) => nodes().find((node) => node[1]?.['data-team-member-id'] === id);
  const rowNodes = (id) => walkTree(row(id), runtime.run).nodes;
  const marker = (id) => rowNodes(id).find((node) => classesOfNode(node).includes('ah-team-row-mark'));
  const statusWord = (id) => rowNodes(id).find((node) => classesOfNode(node).includes('ah-team-row-status'));
  nodes().find((node) => classesOfNode(node).includes('ah-trigger'))[1].onClick();

  for (const [id, markerClass, statusClass, word] of [
    ['row-running', 'is-running', 'is-running', '运行中'],
    ['row-done', 'is-done', 'is-done', '完成'],
    ['row-failed', 'is-danger', 'is-danger', '失败'],
    ['row-idle', 'is-idle', 'is-idle', '空闲'],
  ]) {
    assert.ok(classesOfNode(marker(id)).includes(markerClass), `${id} marker ${markerClass}`);
    assert.ok(classesOfNode(statusWord(id)).includes(statusClass), `${id} status ${statusClass}`);
    assert.equal(textOfNode(statusWord(id), runtime.run), word);
  }

  const list = nodes().find((node) => classesOfNode(node).includes('ah-team-list'));
  const scroll = { scrollTop: 180 };
  list[1].ref.current = scroll;
  row('row-done')[1].onClick();
  assert.equal(nodes().some((node) => classesOfNode(node).includes('ah-team-list')), false,
    'the detail replaces the list');
  assert.equal(nodes().find((node) => node[1]?.['data-team-detail'] === 'row-done')[1]['data-team-detail'], 'row-done');
  nodes().find((node) => classesOfNode(node).includes('ah-team-detail-back'))[1].onClick();
  runtime.flushEffects();
  assert.equal(scroll.scrollTop, 180, 'the list returns to the scroll offset it left');
  assert.ok(nodes().some((node) => classesOfNode(node).includes('ah-team-list')));
  runtime.unmount();
});

test('the team overlay and its rows stay inside 390px without horizontal overflow', () => {
  const css = cssSource();
  const rule = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return css.match(new RegExp('(?:^|\\n)' + escaped + '\\{([^}]+)\\}'))?.[1] ?? '';
  };
  const mediaStart = css.indexOf('@media(max-width:560px)');
  const mediaEnd = css.indexOf('@media(prefers-reduced-transparency', mediaStart);
  const media = css.slice(mediaStart, mediaEnd);
  assert.ok(mediaStart > 0 && mediaEnd > mediaStart, 'the 390px breakpoint exists');
  assert.match(media, /\.ah-team-orchestrator\.ah-pop\{[^}]*width:min\(480px,calc\(100vw - 24px\)\)/);
  assert.match(media, /max-height:calc\(100dvh - 24px\)/);
  assert.match(media, /\.ah-team-orchestrator \.ah-team-row\{padding-inline:12px/);
  assert.doesNotMatch(css, /@media\(max-width:400px\)\{\.ah-team-header-count\{display:none/,
    'the item count stays visible at 390px');

  assert.match(rule('.ah-team-orchestrator.ah-pop'), /width:min\(480px,calc\(100vw - 24px\)\)/);
  assert.match(rule('.ah-team-orchestrator>.ah-pop-head .ah-team-head-text'), /min-width:0/);
  assert.match(rule('.ah-team-orchestrator>.ah-pop-head .ah-team-head-text'), /text-overflow:ellipsis/);
  assert.match(rule('.ah-team-header-count'), /white-space:nowrap/);
  assert.match(rule('.ah-team-orchestrator .ah-team-row'), /width:100%/);
  assert.match(rule('.ah-team-orchestrator .ah-team-row-main'), /min-width:0/);
  assert.match(rule('.ah-team-orchestrator .ah-team-row-title'), /text-overflow:ellipsis/);
  assert.match(rule('.ah-team-orchestrator .ah-team-row-sub'), /text-overflow:ellipsis/);
  assert.match(rule('.ah-team-detail-body'), /overflow:auto/);
  assert.match(rule('.ah-team-detail-text'), /overflow-wrap:anywhere/);
  assert.match(rule('.ah-team-member-files'), /flex-wrap:wrap/);
  assert.match(rule('.ah-team-member-approvals'), /flex-wrap:wrap/);
  assert.equal(css.includes('min-width:480px'), false, 'nothing pins a fixed 480px width');
});

test('team row state markers and status words render with the shared scale', () => {
  const css = cssSource();
  const rule = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return css.match(new RegExp('(?:^|\\n)' + escaped + '\\{([^}]+)\\}'))?.[1] ?? '';
  };

  // One 15/500 title, one 12 muted subtitle and a 15/600 header on an 11.5 count.
  assert.match(rule('.ah-team-orchestrator .ah-team-row-title'), /font-size:15px/);
  assert.match(rule('.ah-team-orchestrator .ah-team-row-title'), /font-weight:500/);
  assert.match(rule('.ah-team-orchestrator .ah-team-row-title'), /line-height:1\.3/);
  assert.match(rule('.ah-team-orchestrator .ah-team-row-sub'), /font-size:12px/);
  assert.match(rule('.ah-team-orchestrator .ah-team-row-sub'), /line-height:1\.35/);
  assert.match(rule('.ah-team-orchestrator .ah-team-row-sub'), /color:var\(--ah-ds-muted\)/);
  assert.match(rule('.ah-team-orchestrator>.ah-pop-head .ah-team-head-text'), /font-size:15px/);
  assert.match(rule('.ah-team-orchestrator>.ah-pop-head .ah-team-head-text'), /font-weight:600/);
  assert.match(rule('.ah-team-header-count'), /font-size:11\.5px/);
  assert.match(rule('.ah-team-header-count'), /color:var\(--ah-ds-muted\)/);
  assert.match(rule('.ah-team-header-count'), /font-variant-numeric:tabular-nums/);
  assert.match(rule('.ah-team-member-more'), /font-size:var\(--ah-ds-text-meta\)/);
  assert.match(rule('.ah-team-member-more'), /font-variant-numeric:tabular-nums/);

  // Five reference glyphs, each painted by its data-glyph tone.
  for (const [selector, expected] of [
    ['.ah-team-orchestrator .ah-team-row-mark[data-glyph=running]', /color:var\(--ah-team-run-ink\)/],
    ['.ah-team-orchestrator .ah-team-row-mark[data-glyph=pending]', /color:var\(--ah-warn-ink\)/],
    ['.ah-team-orchestrator .ah-team-row-mark[data-glyph=completed]', /color:var\(--ah-ok-ink\)/],
    ['.ah-team-orchestrator .ah-team-row-mark[data-glyph=failed]', /color:var\(--ah-danger-ink\)/],
    ['.ah-team-orchestrator .ah-team-row-mark[data-glyph=idle]', /color:var\(--ah-ds-faint\)/],
  ]) {
    assert.match(rule(selector), expected, `${selector} paints its state`);
  }
  assert.match(rule('.ah-team-orchestrator .ah-team-row-mark'), /width:40px/);
  assert.match(rule('.ah-team-orchestrator .ah-team-row-mark'), /height:40px/);
  assert.match(rule('.ah-team-orchestrator .ah-team-row-mark>svg'), /width:40px/);
  assert.match(rule('.ah-team-orchestrator .ah-team-row-mark>svg'), /transform:translate\(-1px,-1px\)/);
  assert.match(rule('.ah-team-orchestrator .ah-team-row-logo'), /width:18px/);
  assert.match(rule('.ah-team-orchestrator .ah-team-row-logo'), /height:18px/);
  assert.match(rule('.ah-team-orchestrator .ah-team-row-logo'), /box-shadow:0 0 0 2\.5px var\(--ah-page\)/);
  assert.match(rule('.ah-team-orchestrator .ah-team-detail-status .ah-team-row-mark'), /width:16px/);
  assert.match(rule('.ah-team-orchestrator .ah-team-detail-status .ah-team-row-mark'), /height:16px/);
  assert.match(rule('.ah-team-orchestrator .ah-team-detail-status .ah-team-row-mark>svg'), /width:16px/);
  assert.match(css, /@media\(prefers-reduced-motion:no-preference\)\{\.ah-team-glyph-spin\{animation:ah-team-spin 2\.4s linear infinite\}/);

  // Status words use ink, never raw hues; the running word is team-tinted.
  for (const [selector, ink] of [
    ['.ah-team-orchestrator .ah-team-row-status.is-done', '--ah-ok-ink'],
    ['.ah-team-orchestrator .ah-team-row-status.is-running', '--ah-team-run-ink'],
    ['.ah-team-orchestrator .ah-team-row-status.is-danger', '--ah-danger-ink'],
    ['.ah-team-orchestrator .ah-team-row-status.is-warn', '--ah-warn-ink'],
  ]) {
    assert.match(rule(selector), new RegExp(`color:var\\(${ink.replace(/-/g, '\\-')}\\)`), `${selector} keeps its ink`);
  }

  // Approval pairs: 28px tall, 12px inset, 8px radius; deny is raised rather than a bare ghost.
  for (const selector of ['.ah-approval-actions .ah-btn', '.ah-team-member-approvals .ah-btn']) {
    const buttons = rule(selector);
    assert.match(buttons, /min-height:28px/, `${selector} uses the 28px approval height`);
    assert.match(buttons, /padding:0 12px/, `${selector} uses the 12px inset`);
    assert.match(buttons, /border-radius:var\(--ah-ds-radius-control\)/, `${selector} uses the 8px compact radius`);
    assert.match(buttons, /font-size:var\(--ah-ds-text-meta\)/, `${selector} uses the 13px approval label`);
  }
  assert.match(rule('.ah-team-member-approvals .ah-btn'), /height:28px/);
  for (const selector of ['.ah-approval-actions .ah-btn-ghost', '.ah-team-member-approvals .ah-btn-ghost']) {
    const deny = rule(selector);
    assert.match(deny, /background:var\(--ah-ds-raised\)/, `${selector} gets a raised fill`);
    assert.match(deny, /border-color:var\(--ah-ds-border\)/, `${selector} gets a hairline`);
    assert.match(deny, /box-shadow:var\(--ah-ds-shadow-raised\)/, `${selector} gets the raised shadow`);
  }

  // The effort track never renders a thumb node, so its rules and the :has()
  // gate are gone; the chosen level keeps its own raised fill.
  assert.equal(css.includes('.ah-seg-thumb'), false, 'the unused effort thumb CSS is gone');
  assert.doesNotMatch(css, /:has\(> \.ah-seg-thumb\)/);
  assert.doesNotMatch(css, /data-segmented-motion/);

  // The shared button radius stays 10px; intentionally pill-shaped buttons stay pills.
  assert.match(rule('.ah-btn'), /border-radius:var\(--ah-ds-radius-inner\)/);
  assert.match(rule('.ah-recipes.ah-pop .ah-btn'), /border-radius:999px/);
  assert.match(rule('.ah-btn.ah-skill-compare-btn'), /border-radius:999px/);
});

test('team orchestrator Escape closes and restores keyboard focus to its header trigger', async () => {
  const runtime = hookRuntime();
  const { probe, document } = probeClient(runtime.hooks, { respond: () => JSON.stringify({ ok: true }) });
  const listeners = new Map();
  document.addEventListener = (type, handler) => listeners.set(type, handler);
  document.removeEventListener = (type, handler) => {
    if (listeners.get(type) === handler) listeners.delete(type);
  };
  const nodes = () => walkTree(runtime.tree, runtime.run).nodes;
  const trigger = () => nodes().find(node => classesOfNode(node).includes('ah-trigger'));
  const focusOptions = [];

  runtime.mount(probe.TeamAction, {});
  await flushAsync();
  trigger()[1].ref.current = { focus: options => focusOptions.push(options) };
  trigger()[1].onClick();
  runtime.flushEffects();

  const onKey = listeners.get('keydown');
  assert.equal(typeof onKey, 'function', 'the open orchestrator listens for Escape');
  onKey({ key: 'Escape' });
  assert.equal(trigger()[1]['aria-expanded'], false, 'Escape closes the orchestrator');
  assert.equal(focusOptions.length, 1);
  assert.equal(focusOptions[0].preventScroll, true, 'focus returns without scrolling the page');
  runtime.unmount();
});

test('team status uses task and approval fields, shows the configured team and preserves long runtime details per session', async () => {
  const runtime = hookRuntime();
  const longModel = 'model-with-a-long-provider-specific-name-and-revision-2026';
  const team = {
    id: 'team-a', name: 'Review team', architect: { agent: 'codex', model: 'gpt-6.2-astra' },
    workers: [{ id: 'member-a', name: 'Review specialist', provider: 'claude', model: 'sonnet' }],
  };
  const first = {
    ok: true, profiles: [team], activeProfileId: team.id, teamEnabled: true, sessionTeamProfileId: team.id,
    agents: [{ id: 'codex', name: 'Codex' }, { id: 'claude', name: 'Claude Code' }],
    tasks: [
      { id: 'task-approval', title: 'Needs approval', stage: 'pending', workerId: 'worker-approval' },
      { id: 'task-dispatch', title: 'Waiting dispatch', stage: 'in_progress', workerId: 'worker-dispatch' },
      { id: 'task-running', title: 'Running task', stage: 'in_progress', workerId: 'worker-running' },
      { id: 'task-failed', title: 'Failed task', stage: 'in_progress', workerId: 'worker-failed', error: 'Full task failure explanation' },
      { id: 'task-review', title: 'Review task', stage: 'review' },
    ],
    workers: [
      { id: 'worker-approval', name: 'Approval worker', agent: 'codex', model: 'gpt-6.2-sol', status: 'queued', taskId: 'task-approval' },
      { id: 'worker-dispatch', name: 'Dispatch worker', agent: 'claude', model: 'sonnet', status: 'queued', taskId: 'task-dispatch' },
      { id: 'worker-running', name: 'Running worker', agent: 'codex', model: longModel, status: 'running', taskId: 'task-running',
        failovers: 1, failover: 'Failover: previous model failed; retried on Codex with the current model.' },
      { id: 'worker-failed', name: 'Failed worker', agent: 'claude', model: 'sonnet', status: 'failed', taskId: 'task-failed', error: 'Full worker failure explanation' },
    ],
    approvals: [
      { id: 'approval-a', kind: 'task.full', status: 'pending', summary: 'Needs approval', meta: { taskId: 'task-approval' } },
      { id: 'approval-private', kind: 'worktree.remove', status: 'pending', summary: 'Unrelated approval', meta: { taskId: 'another-session-task' } },
    ],
    pendingApprovals: 0, coordination: { messages: [], unread: 0 }, nativeTeam: { addresses: {} },
  };
  const second = {
    ok: true, profiles: [{ id: 'team-b', name: 'Second team', architect: { agent: 'claude', model: 'sonnet' }, workers: [] }],
    activeProfileId: 'team-b', teamEnabled: true, sessionTeamProfileId: null, agents: [{ id: 'claude', name: 'Claude Code' }],
    tasks: [{ id: 'task-b', title: 'Second session review', stage: 'review' }], workers: [], approvals: [], pendingApprovals: 0,
    coordination: { messages: [], unread: 0 }, nativeTeam: { addresses: {} },
  };
  const { probe, calls } = probeClient(runtime.hooks, { respond(url) {
    return JSON.stringify(url.endsWith('session-a') ? first : second);
  } });
  const nodes = () => walkTree(runtime.tree, runtime.run).nodes;
  const text = () => textOfNode(runtime.tree, runtime.run);
  const row = (id) => nodes().find((node) => node[1]?.['data-team-member-id'] === id);
  const headText = () => textOfNode(nodes().find((node) => classesOfNode(node).includes('ah-team-head-text')), runtime.run);
  runtime.mount(probe.TeamAction, { sessionId: 'session-a' });
  await flushAsync();
  nodes().find(node => classesOfNode(node).includes('ah-trigger'))[1].onClick();
  assert.equal(headText(), '有工作智能体失败');
  assert.match(text(), /Running worker/);
  assert.match(text(), /Running worker[\s\S]*运行中[\s\S]*Codex/);
  assert.match(text(), /4 个任务/);
  assert.match(text(), /Failed worker/);
  assert.doesNotMatch(text(), /model-with-a-long-provider-specific-name-and-revision-2026/,
    'the model stays out of the two-line row');
  assert.doesNotMatch(text(), /Unrelated approval/, 'the list never leaks another worker approval');
  assert.doesNotMatch(text(), /Failover: previous model failed/, 'runtime details stay in the detail view');

  row('worker-running')[1].onClick();
  assert.match(text(), /Failover: previous model failed; retried on Codex with the current model\./,
    'the detail keeps the full failover sentence');
  assert.match(text(), new RegExp(longModel));
  nodes().find(node => classesOfNode(node).includes('ah-team-detail-back'))[1].onClick();

  nodes().find(node => node[1]?.['data-team-settings'] === 'true')[1].onClick();
  const boardEntry = nodes().find(node => node[0] === 'button'
    && textOfNode(node, runtime.run) === '任务看板');
  assert.ok(boardEntry, 'team settings reaches the board');
  boardEntry[1].onClick();
  assert.ok(nodes().some(node => node[1]?.role === 'region' && node[1]?.['aria-label'] === '任务看板'),
    'tasks moved to the project board');
  nodes().find(node => node[1]?.['aria-label'] === '关闭任务看板')[1].onClick();

  nodes().find(node => classesOfNode(node).includes('ah-trigger'))[1].onClick();
  nodes().find(node => node[1]?.['data-team-settings'] === 'true')[1].onClick();
  assert.ok(nodes().some(node => node[1]?.role === 'dialog' && node[1]?.['aria-label'] === '架构师与工作智能体'),
    'the configured team stays reachable through the existing settings dialog');

  runtime.unmount();
  runtime.mount(probe.TeamAction, { sessionId: 'session-b' });
  await flushAsync();
  nodes().find(node => classesOfNode(node).includes('ah-trigger'))[1].onClick();
  assert.equal(headText(), '等待审查', 'a review task states the waiting state');
  assert.match(text(), /0 个任务/);
  assert.doesNotMatch(text(), /Review team|Review specialist|model-with-a-long-provider-specific-name/);
  assert.doesNotMatch(text(), /Needs approval|Full task failure explanation/);
  assert.deepEqual(calls.map(({ url }) => new URL(url, 'http://localhost').searchParams.get('teamSessionId')), ['session-a', 'session-b']);
});

test('the team header states every persisted snapshot and drops it without a team', async () => {
  const statuses = [
    ['running', '架构师正在工作…', 'is-running'], ['waiting', '等待审查', 'is-warn'],
    ['paused', '已暂停', 'is-warn'], ['completed', '已完成', 'is-ok'],
    ['failed', '失败', 'is-danger'], ['interrupted', '已中断', 'is-warn'],
  ];
  for (const [status, label, tone] of statuses) {
    const runtime = hookRuntime();
    const { probe } = probeClient(runtime.hooks, { respond: () => JSON.stringify({
      ok: true, agents: [], workers: [], tasks: [], profiles: [], activeProfileId: null, teamEnabled: false,
      coordination: { messages: [], unread: 0 },
      team: {
        scope: 'team:alpha/lead:session-a', status, round: 2, generation: 1,
        dispatchRevision: 5, reviewedRevision: 4, updatedAt: 7,
        summary: `summary for ${status} `.repeat(30), error: `error for ${status} `.repeat(30),
      },
      teamScope: 'team:alpha/lead:session-a',
    }) });
    runtime.mount(probe.TeamAction, { sessionId: 'session-a' });
    await flushAsync();
    const nodes = () => walkTree(runtime.tree, runtime.run).nodes;
    nodes().find(node => classesOfNode(node).includes('ah-trigger'))[1].onClick();
    const state = nodes().find(node => classesOfNode(node).includes('ah-team-head-state'));
    assert.ok(state, `header state for ${status}`);
    assert.equal(state[1]['data-team-state'], tone);
    assert.equal(textOfNode(nodes().find(node => classesOfNode(node).includes('ah-team-head-text')), runtime.run), label);
    assert.equal(nodes().some(node => classesOfNode(node).includes('ah-team-head-dot')), false,
      'the status sentence is the only header state');
    assert.equal(textOfNode(nodes().find(node => classesOfNode(node).includes('ah-team-header-count')), runtime.run), '0 个任务');
    assert.match(state[1].title, /第 2 轮/);
    assert.match(state[1].title, /派发 5/);
    assert.match(state[1].title, /summary for/);
    const controls = nodes()
      .filter(node => node[0] === 'button' && node[1]?.['data-team-action'] != null)
      .map(node => [node[1]['data-team-action'], node[1]['aria-label']]);
    const expected = status === 'running' || status === 'waiting'
      ? [['pause', '暂停'], ['stop', '停止']]
      : status === 'paused' ? [['resume', '继续'], ['stop', '停止']]
        : status === 'failed' || status === 'interrupted' ? [['resume', '继续']] : [];
    assert.deepEqual(controls, expected, `team controls for ${status}`);
    const reason = nodes().find(node => classesOfNode(node).includes('ah-team-control-reason'));
    assert.ok(reason, `${status} keeps its persisted error`);
    assert.match(textOfNode(reason, runtime.run), new RegExp(`^错误：error for ${status}`));
    assert.match(reason[1].title, new RegExp(`error for ${status}`));
    assert.equal(nodes().some(node => classesOfNode(node).includes('ah-team-snapshot')), false);
    runtime.unmount();
  }

  // No snapshot: no control strip, just the short empty line.
  const runtime = hookRuntime();
  const { probe } = probeClient(runtime.hooks, { respond: () => JSON.stringify({
    ok: true, agents: [], workers: [], tasks: [], profiles: [], activeProfileId: null, teamEnabled: false,
    coordination: { messages: [], unread: 0 },
  }) });
  runtime.mount(probe.TeamAction, { sessionId: 'session-without-team' });
  await flushAsync();
  const nodes = () => walkTree(runtime.tree, runtime.run).nodes;
  nodes().find(node => classesOfNode(node).includes('ah-trigger'))[1].onClick();
  assert.equal(textOfNode(nodes().find(node => classesOfNode(node).includes('ah-team-head-text')), runtime.run),
    '暂无工作智能体');
  assert.equal(nodes().some(node => node[1]?.['data-team-action'] != null), false);
  assert.equal(nodes().some(node => classesOfNode(node).includes('ah-team-control-reason')), false);
  assert.ok(nodes().some(node => classesOfNode(node).includes('ah-team-empty')));
  assert.equal(nodes().some(node => classesOfNode(node).includes('ah-team-session')), false);
  runtime.unmount();
});

test('the waiting team header follows five live workers through settlement', async () => {
  const runtime = hookRuntime();
  const workers = Array.from({ length: 5 }, (_, index) => ({
    id: `worker-${index}`, name: `Worker ${index}`, status: 'running',
  }));
  const overview = {
    ok: true, workers,
    team: { scope: 'team:alpha/lead:session-a', status: 'waiting', dispatchRevision: 5, reviewedRevision: 0 },
  };
  let poll;
  const { probe } = probeClient(runtime.hooks, {
    respond: () => JSON.stringify(overview),
    onPoll: (callback) => { poll = callback; },
  });
  const nodes = () => walkTree(runtime.tree, runtime.run).nodes;
  const find = (name) => nodes().find((node) => classesOfNode(node).includes(name));
  const assertHeader = (label, tone) => {
    const state = find('ah-team-head-state');
    assert.equal(textOfNode(find('ah-team-head-text'), runtime.run), label);
    assert.equal(state[1]['data-team-state'], tone);
    assert.ok(state[1].title.startsWith(`团队状态：${label} · `));
  };
  const refresh = async () => {
    poll();
    await flushAsync();
  };

  runtime.mount(probe.TeamAction, { sessionId: 'session-a' });
  await flushAsync();
  find('ah-trigger')[1].onClick();
  assert.equal(nodes().filter((node) => node[1]?.['data-team-row-status'] === 'running').length, 5);
  assertHeader('工作智能体正在运行…', 'is-running');

  overview.team.status = 'paused';
  await refresh();
  assertHeader('已暂停', 'is-warn');
  overview.team.status = 'failed';
  await refresh();
  assertHeader('失败', 'is-danger');
  overview.team.status = 'waiting';

  overview.workers = workers.map((worker) => ({ ...worker, status: 'queued' }));
  await refresh();
  assertHeader('排队中', 'is-warn');

  overview.workers[0].status = 'parked';
  await refresh();
  assertHeader('等待子任务', 'is-warn');

  overview.workers = workers.map((worker) => ({ ...worker, status: 'completed' }));
  overview.team.dispatchRevision = 10;
  await refresh();
  assert.equal(nodes().filter((node) => node[1]?.['data-team-row-status'] === 'completed').length, 5);
  assertHeader('等待审查', 'is-warn');

  overview.team.reviewedRevision = overview.team.dispatchRevision;
  await refresh();
  assertHeader('等待中', 'is-warn');
  runtime.unmount();
});

test('the team card sends pause, stop and resume for the overview team and shows a refusal', async () => {
  const scope = 'team:alpha/lead:session-a';
  const runtime = hookRuntime();
  let status = 'running';
  let failure = null;
  let overviewReads = 0;
  const respond = (url) => {
    const target = String(url);
    if (target.includes('/team/control')) {
      if (failure) return failure;
      return JSON.stringify({ ok: true, team: { scope, status, generation: 1 } });
    }
    if (target.includes('/overview')) {
      overviewReads += 1;
      return JSON.stringify({
        ok: true, agents: [], workers: [], tasks: [], profiles: [], activeProfileId: null, teamEnabled: false,
        coordination: { messages: [], unread: 0 },
        team: {
          scope, status, round: 2, generation: status === 'running' ? 0 : 1,
          dispatchRevision: 3, reviewedRevision: 2, updatedAt: 7, summary: null, error: null,
        },
        teamScope: scope,
      });
    }
    return JSON.stringify({ ok: true });
  };
  const { probe, calls } = probeClient(runtime.hooks, { respond });
  const nodes = () => walkTree(runtime.tree, runtime.run).nodes;
  const controls = () => nodes()
    .filter(node => node[0] === 'button' && node[1]?.['data-team-action'] != null)
    .map(node => [node[1]['data-team-action'], node[1]['aria-label']]);
  const post = () => calls.filter(call => String(call.url).includes('/team/control')).at(-1);

  runtime.mount(probe.TeamAction, { sessionId: 'session-a' });
  await flushAsync();
  nodes().find(node => classesOfNode(node).includes('ah-trigger'))[1].onClick();
  assert.deepEqual(controls(), [['pause', '暂停'], ['stop', '停止']]);

  nodes().find(node => node[1]?.['data-team-action'] === 'pause')[1].onClick();
  status = 'paused';
  await flushAsync();
  assert.equal(post().init.method, 'POST');
  assert.deepEqual(JSON.parse(post().init.body), { action: 'pause', teamSessionId: 'session-a' });
  assert.equal(overviewReads, 2, 'a successful control reloads the overview');
  assert.deepEqual(controls(), [['resume', '继续'], ['stop', '停止']], 'the paused snapshot offers resume');

  nodes().find(node => node[1]?.['data-team-action'] === 'resume')[1].onClick();
  status = 'running';
  await flushAsync();
  assert.deepEqual(JSON.parse(post().init.body), { action: 'resume', teamSessionId: 'session-a' });
  assert.equal(overviewReads, 3);
  assert.deepEqual(controls(), [['pause', '暂停'], ['stop', '停止']]);

  // A refused control keeps the panel usable and reports the server's sentence.
  failure = { ok: false, status: 409, text: async () => JSON.stringify({ ok: false, error: { message: '团队正在完成结算。' } }) };
  nodes().find(node => node[1]?.['data-team-action'] === 'stop')[1].onClick();
  await flushAsync();
  const errorLine = nodes().find(node => classesOfNode(node).includes('ah-team-control-error'));
  assert.ok(errorLine, 'a refusal is visible in the header');
  assert.equal(textOfNode(errorLine, runtime.run), '团队正在完成结算。');
  assert.deepEqual(controls(), [['pause', '暂停'], ['stop', '停止']], 'buttons stay available after a refusal');

  failure = null;
  runtime.unmount();
});

test('failed and interrupted team snapshots offer resume while completed keeps no controls', async () => {
  const scope = 'team:alpha/lead:session-a';
  const failure = `模型调用失败：${'连接被拒绝，请检查网络与凭据。'.repeat(12)}`;
  const overviewFor = (status) => ({
    ok: true, agents: [], workers: [], tasks: [], profiles: [], activeProfileId: null, teamEnabled: false,
    coordination: { messages: [], unread: 0 },
    team: {
      scope, status, round: 2, generation: 1, dispatchRevision: 5, reviewedRevision: 4, updatedAt: 7,
      summary: null, error: status === 'failed' ? failure : null,
    },
    teamScope: scope,
  });
  for (const status of ['failed', 'interrupted', 'completed']) {
    const runtime = hookRuntime();
    const { probe } = probeClient(runtime.hooks, { respond: () => JSON.stringify(overviewFor(status)) });
    const nodes = () => walkTree(runtime.tree, runtime.run).nodes;
    runtime.mount(probe.TeamAction, { sessionId: 'session-a' });
    await flushAsync();
    nodes().find(node => classesOfNode(node).includes('ah-trigger'))[1].onClick();
    const headActions = nodes().find(node => classesOfNode(node).includes('ah-team-head-actions'));
    const controls = nodes()
      .filter(node => node[0] === 'button' && node[1]?.['data-team-action'] != null)
      .map(node => [node[1]['data-team-action'], node[1]['aria-label']]);
    assert.ok(headActions, `${status} keeps the header action group`);
    if (status === 'completed') {
      assert.deepEqual(controls, [], 'a completed team has no control');
    } else {
      assert.deepEqual(controls, [['resume', '继续']], `${status} offers resume only`);
      assert.ok(controls.every(([action]) => action !== 'pause' && action !== 'stop'),
        `${status} offers no pause or stop`);
    }
    if (status === 'failed') {
      const reason = nodes().find(node => classesOfNode(node).includes('ah-team-control-reason'));
      assert.ok(reason, 'the persisted failure reason sits under the header');
      assert.equal(textOfNode(reason, runtime.run), `错误：${failure}`);
      assert.equal(reason[1].title, failure, 'the full server sentence stays in the tooltip');
      assert.equal(nodes().some(node => classesOfNode(node).includes('ah-team-control-error')), false,
        'the reason is not printed twice');
    }
    runtime.unmount();
  }
  // A long failure sentence wraps and clamps under the header instead of stretching it.
  const css = cssSource();
  const reasonRule = css.match(/\.ah-team-control-error,\.ah-team-control-reason\{([^}]+)\}/)?.[1] ?? '';
  assert.match(reasonRule, /max-width:100%/);
  assert.match(reasonRule, /overflow-wrap:anywhere/);
  assert.match(css, /\.ah-team-control-reason\{display:-webkit-box;[^}]*-webkit-line-clamp:2/);
  assert.doesNotMatch(css, /ah-team-snapshot-control/);
});

test('a failed or interrupted team resumes through the scoped team control and reloads', async () => {
  const scope = 'team:alpha/lead:session-a';
  const failure = '上游连接中断。';
  for (const initial of ['failed', 'interrupted']) {
    const runtime = hookRuntime();
    let status = initial;
    let overviewReads = 0;
    const bodies = [];
    const { probe } = probeClient(runtime.hooks, { respond(url, init) {
      const target = String(url);
      if (target.includes('/team/control')) {
        bodies.push({ method: init.method, body: JSON.parse(init.body) });
        return JSON.stringify({ ok: true, team: { scope, status: 'running' } });
      }
      if (target.includes('/overview')) {
        overviewReads += 1;
        return JSON.stringify({
          ok: true, agents: [], workers: [], tasks: [], profiles: [], activeProfileId: null, teamEnabled: false,
          coordination: { messages: [], unread: 0 },
          team: {
            scope, status, round: 2, generation: status === 'running' ? 1 : 0,
            dispatchRevision: 3, reviewedRevision: 2, updatedAt: 7, summary: null,
            error: status === 'failed' ? failure : null,
          },
          teamScope: scope,
        });
      }
      return JSON.stringify({ ok: true });
    } });
    const nodes = () => walkTree(runtime.tree, runtime.run).nodes;
    const resume = () => nodes().find(node => node[1]?.['data-team-action'] === 'resume');
    const controls = () => nodes()
      .filter(node => node[0] === 'button' && node[1]?.['data-team-action'] != null)
      .map(node => [node[1]['data-team-action'], node[1]['aria-label']]);

    runtime.mount(probe.TeamAction, { sessionId: 'session-a' });
    await flushAsync();
    nodes().find(node => classesOfNode(node).includes('ah-trigger'))[1].onClick();
    assert.deepEqual(controls(), [['resume', '继续']]);
    const readsBefore = overviewReads;
    resume()[1].onClick();
    status = 'running';
    assert.equal(resume()[1].disabled, true, 'the in-flight resume disables the control');
    assert.equal(resume()[1]['aria-label'], '继续…');
    await flushAsync();
    assert.deepEqual(bodies, [{ method: 'POST', body: { action: 'resume', teamSessionId: 'session-a' } }]);
    assert.equal(overviewReads, readsBefore + 1, 'the accepted resume reloads the overview');
    assert.deepEqual(controls(), [['pause', '暂停'], ['stop', '停止']],
      'the reloaded running snapshot offers pause and stop');
    runtime.unmount();
  }
});

test('a failed team keeps busy and refusal feedback under its header', async () => {
  const scope = 'team:alpha/lead:session-a';
  const failure = '模型连接中断，团队无法继续。';
  const refusal = '继续失败：团队已结束。';
  const runtime = hookRuntime();
  const pending = Promise.withResolvers();
  let overviewReads = 0;
  const { probe } = probeClient(runtime.hooks, { respond(url) {
    const target = String(url);
    if (target.includes('/team/control')) return { ok: true, status: 200, text: () => pending.promise };
    if (target.includes('/overview')) {
      overviewReads += 1;
      return JSON.stringify({
        ok: true, agents: [], workers: [], tasks: [], profiles: [], activeProfileId: null, teamEnabled: false,
        coordination: { messages: [], unread: 0 },
        team: {
          scope, status: 'failed', round: 2, generation: 1, dispatchRevision: 3, reviewedRevision: 2,
          updatedAt: 7, summary: null, error: failure,
        },
        teamScope: scope,
      });
    }
    return JSON.stringify({ ok: true });
  } });
  const nodes = () => walkTree(runtime.tree, runtime.run).nodes;
  const resume = () => nodes().find(node => node[1]?.['data-team-action'] === 'resume');
  const reason = () => nodes().find(node => classesOfNode(node).includes('ah-team-control-reason'));

  runtime.mount(probe.TeamAction, { sessionId: 'session-a' });
  await flushAsync();
  nodes().find(node => classesOfNode(node).includes('ah-trigger'))[1].onClick();
  assert.equal(textOfNode(reason(), runtime.run), `错误：${failure}`);

  resume()[1].onClick();
  assert.equal(resume()[1].disabled, true, 'the resume waits on the server');
  assert.equal(resume()[1]['aria-label'], '继续…');
  const gearButton = nodes().find(node => node[1]?.['data-team-settings'] === 'true');
  assert.notEqual(gearButton[1].disabled, true, 'busy stays scoped to the team control buttons');
  assert.equal(nodes().some(node => classesOfNode(node).includes('ah-team-control-error')), false,
    'no refusal before the server answers');

  pending.resolve(JSON.stringify({ ok: false, error: { message: refusal } }));
  await flushAsync();
  assert.equal(resume()[1].disabled, false, 'the control returns after a refusal');
  assert.equal(resume()[1]['aria-label'], '继续');
  const errorLine = nodes().find(node => classesOfNode(node).includes('ah-team-control-error'));
  assert.ok(errorLine, 'the refusal lives under the header');
  assert.equal(textOfNode(errorLine, runtime.run), refusal);
  assert.equal(nodes().filter(node => classesOfNode(node).includes('ah-team-control-error')).length, 1,
    'one header owns the refusal');
  assert.equal(nodes().some(node => classesOfNode(node).includes('ah-team-overview-error')), false,
    'the refusal does not overwrite the overview error');
  assert.equal(overviewReads, 1, 'a refused control does not reload the overview');
  assert.equal(textOfNode(reason(), runtime.run), `错误：${failure}`, 'the persisted failure reason survives the refusal');
  assert.equal(textOfNode(runtime.tree, runtime.run).split(refusal).length - 1, 1,
    'the refusal sentence appears once on the panel');
  runtime.unmount();
});

test('team messages start with snapshot notes and write to the team or global blackboard', async () => {
  const scope = 'team:alpha/lead:session-a';
  const respond = (url, init) => {
    const target = String(url);
    if (target.includes('/coordination/notes')) {
      if (init?.method === 'POST') {
        const body = JSON.parse(init.body);
        return JSON.stringify({ ok: true, scope: body.scope, notes: [{ scope: body.scope, key: body.key, value: body.value, updatedAt: 2 }] });
      }
      if (init?.method === 'DELETE') {
        const body = JSON.parse(init.body);
        return JSON.stringify({ ok: true, scope: body.scope, notes: [] });
      }
      return JSON.stringify({ ok: true, scope, notes: [{ scope, key: 'remote', value: 'remote note', updatedAt: 1 }] });
    }
    return JSON.stringify({ ok: true });
  };

  const runtime = hookRuntime();
  const { probe, calls } = probeClient(runtime.hooks, { respond });
  const reloads = [];
  runtime.mount(probe.TeamMessagesSection, { overview: {
    sessionId: 'session-a',
    data: { teamScope: scope, coordination: { notes: [{ key: 'remote', value: 'snapshot note', updatedAt: 1 }], messages: [], unread: 0 } },
    reload: async () => { reloads.push(1); }, loading: false,
  } });
  await flushAsync();
  const nodes = () => walkTree(runtime.tree, runtime.run).nodes;
  assert.equal(calls.length, 0, 'the compact page uses the shared overview');
  assert.match(textOfNode(runtime.tree, runtime.run), /snapshot note/);

  nodes().find(node => node[0] === 'input' && node[1]['aria-label'] === '笔记键')[1].onChange({ target: { value: 'goal' } });
  nodes().find(node => node[0] === 'input' && node[1]['aria-label'] === '笔记内容')[1].onChange({ target: { value: 'land P5' } });
  nodes().find(node => node[0] === 'button' && textOfNode(node, runtime.run) === '保存笔记')[1].onClick();
  await flushAsync();
  const post = calls.find(call => call.init.method === 'POST' && String(call.url).endsWith('/coordination/notes'));
  assert.deepEqual(JSON.parse(post.init.body), { key: 'goal', value: 'land P5', scope });
  assert.match(textOfNode(runtime.tree, runtime.run), /land P5/);
  assert.equal(reloads.length, 1);

  nodes().find(node => node[0] === 'button' && node[1]['aria-label'] === '删除笔记 goal')[1].onClick();
  await flushAsync();
  const removed = calls.find(call => call.init.method === 'DELETE' && String(call.url).endsWith('/coordination/notes'));
  assert.deepEqual(JSON.parse(removed.init.body), { key: 'goal', scope });
  assert.equal(reloads.length, 2);
  runtime.unmount();

  // Without a team scope the same panel sends its legacy global requests.
  const plainRuntime = hookRuntime();
  const plain = probeClient(plainRuntime.hooks, { respond });
  const plainReloads = [];
  plainRuntime.mount(plain.probe.TeamMessagesSection, { overview: {
    data: { coordination: { notes: [{ key: 'legacy', value: 'legacy note', updatedAt: 1 }], messages: [], unread: 0 } },
    reload: async () => { plainReloads.push(1); }, loading: false,
  } });
  await flushAsync();
  const plainNodes = () => walkTree(plainRuntime.tree, plainRuntime.run).nodes;
  assert.equal(plain.calls.some(call => String(call.url).includes('/coordination/notes')), false,
    'no team scope sends no extra notes read');
  assert.match(textOfNode(plainRuntime.tree, plainRuntime.run), /legacy note/);
  plainNodes().find(node => node[0] === 'input' && node[1]['aria-label'] === '笔记键')[1].onChange({ target: { value: 'goal' } });
  plainNodes().find(node => node[0] === 'input' && node[1]['aria-label'] === '笔记内容')[1].onChange({ target: { value: 'global' } });
  plainNodes().find(node => node[0] === 'button' && textOfNode(node, plainRuntime.run) === '保存笔记')[1].onClick();
  await flushAsync();
  const plainPost = plain.calls.find(call => call.init.method === 'POST' && String(call.url).endsWith('/coordination/notes'));
  assert.deepEqual(JSON.parse(plainPost.init.body), { key: 'goal', value: 'global' });
  assert.equal(plainReloads.length, 1);
  plainRuntime.unmount();

  const unboundRuntime = hookRuntime();
  const unbound = probeClient(unboundRuntime.hooks, { respond });
  unboundRuntime.mount(unbound.probe.TeamMessagesSection, { overview: {
    sessionId: 'unbound-session', data: { coordination: { notes: [], messages: [], unread: 0 } },
  } });
  const unboundNodes = () => walkTree(unboundRuntime.tree, unboundRuntime.run).nodes;
  for (const label of ['笔记键', '笔记内容']) {
    unboundNodes().find(node => node[0] === 'input' && node[1]['aria-label'] === label)[1].onChange({ target: { value: 'private' } });
  }
  const unboundSave = unboundNodes().find(node => node[0] === 'button' && node[2] === '保存笔记');
  assert.equal(unboundSave[1].disabled, true);
  unboundSave[1].onClick();
  assert.equal(unbound.calls.length, 0, 'an unbound session cannot write to global notes');
  unboundRuntime.unmount();
});

test('team messages and notes load more inside the current team scope', async () => {
  const scope = 'team:alpha/lead:session-a';
  const overviewMessages = Array.from({ length: 20 }, (_, index) => ({
    id: `overview-message-${index}`, from: 'user', to: 'architect', text: `overview message ${index}`, at: 20 - index,
  }));
  const allMessages = Array.from({ length: 25 }, (_, index) => ({
    id: `message-${index}`, from: 'worker-a', to: 'architect', text: `loaded message ${index}`, at: 100 - index,
  }));
  const overviewNotes = Array.from({ length: 20 }, (_, index) => ({
    scope, key: `overview-note-${index}`, value: `overview note ${index}`, updatedAt: 1,
  }));
  const allNotes = Array.from({ length: 25 }, (_, index) => ({
    scope, key: `note-${index}`, value: `loaded note ${index}`, updatedAt: 1,
  }));
  let releaseMessages;
  const messagesGate = new Promise((resolve) => {
    releaseMessages = () => resolve(JSON.stringify({ ok: true, messages: allMessages }));
  });
  let releaseNotes;
  const notesGate = new Promise((resolve) => {
    releaseNotes = () => resolve(JSON.stringify({ ok: true, scope, notes: allNotes }));
  });
  const respond = (url) => {
    const target = String(url);
    if (target.includes('/coordination/messages')) return { ok: true, status: 200, text: () => messagesGate };
    if (target.includes('/coordination/notes')) {
      return { ok: true, status: 200, text: () => notesGate };
    }
    return JSON.stringify({ ok: true });
  };
  const runtime = hookRuntime();
  const { probe, calls } = probeClient(runtime.hooks, { respond });
  runtime.mount(probe.TeamMessagesSection, { overview: {
    sessionId: 'session-a',
    data: { teamScope: scope, coordination: { notes: overviewNotes, messages: overviewMessages, unread: 0 } },
    reload: async () => {}, loading: false,
  } });
  await flushAsync();
  const nodes = () => walkTree(runtime.tree, runtime.run).nodes;
  const rows = (className) => nodes().filter(node => classesOfNode(node).includes(className));
  const button = (label) => nodes().find(node => node[0] === 'button' && textOfNode(node, runtime.run) === label);

  assert.equal(rows('ah-note-row').length, 20, 'the initial notes page is still 20');
  assert.equal(rows('ah-msg-line').length, 20, 'the initial message page is still 20');
  assert.ok(button('加载更多便笺'));
  assert.ok(button('加载更多消息'));

  const beforeNotes = calls.length;
  button('加载更多便笺')[1].onClick();
  const loadingNotes = button('加载更多便笺');
  assert.ok(loadingNotes, 'the notes button stays in place while loading');
  assert.equal(loadingNotes[1].disabled, true, 'the notes button is disabled while loading');
  releaseNotes();
  await flushAsync();
  const noteCalls = calls.slice(beforeNotes);
  assert.equal(noteCalls.length, 1);
  assert.ok(String(noteCalls[0].url).endsWith(`/coordination/notes?scope=${encodeURIComponent(scope)}`),
    'the notes read asks only for the current team scope');
  assert.equal(rows('ah-note-row').length, 25, 'every scoped note is shown');
  assert.ok(nodes().some(node => textOfNode(node, runtime.run) === '已全部加载'));
  assert.equal(button('加载更多便笺'), undefined, 'a loaded notes list replaces its button');
  assert.ok(button('加载更多消息'), 'the message list keeps its own button');

  const beforeMessages = calls.length;
  button('加载更多消息')[1].onClick();
  const loading = button('加载更多消息');
  assert.ok(loading, 'the message button stays in place while loading');
  assert.equal(loading[1].disabled, true, 'the message button is disabled while loading');
  releaseMessages();
  await flushAsync();
  const messageCalls = calls.slice(beforeMessages);
  assert.equal(messageCalls.length, 1);
  assert.ok(String(messageCalls[0].url).endsWith(`/coordination/messages?limit=200&scope=${encodeURIComponent('session:session-a')}`),
    'the message read asks for one 200-entry page of the host session');
  assert.equal(rows('ah-msg-line').length, 25, 'every returned message is shown');
  assert.equal(nodes().filter(node => textOfNode(node, runtime.run) === '已全部加载').length, 2,
    'both lists say they are complete');
  assert.equal(button('加载更多消息'), undefined);
  assert.equal(button('加载更多便笺'), undefined);
  runtime.unmount();
});

test('team messages load more without a team scope sends no scope parameter', async () => {
  const overviewMessages = Array.from({ length: 20 }, (_, index) => ({
    id: `plain-overview-${index}`, from: 'user', to: 'architect', text: `plain overview ${index}`, at: 20 - index,
  }));
  const overviewNotes = Array.from({ length: 20 }, (_, index) => ({
    key: `plain-overview-note-${index}`, value: `plain overview note ${index}`, updatedAt: 1,
  }));
  const allMessages = Array.from({ length: 22 }, (_, index) => ({
    id: `plain-message-${index}`, from: 'worker-a', to: 'architect', text: `plain message ${index}`, at: 40 - index,
  }));
  const allNotes = Array.from({ length: 22 }, (_, index) => ({
    key: `plain-note-${index}`, value: `plain note ${index}`, updatedAt: 1,
  }));
  const respond = (url) => {
    const target = String(url);
    if (target.includes('/coordination/messages')) return JSON.stringify({ ok: true, messages: allMessages });
    if (target.includes('/coordination/notes')) return JSON.stringify({ ok: true, notes: allNotes });
    return JSON.stringify({ ok: true });
  };
  const runtime = hookRuntime();
  const { probe, calls } = probeClient(runtime.hooks, { respond });
  runtime.mount(probe.TeamMessagesSection, { overview: {
    data: { coordination: { notes: overviewNotes, messages: overviewMessages, unread: 0 } },
    reload: async () => {}, loading: false,
  } });
  await flushAsync();
  const nodes = () => walkTree(runtime.tree, runtime.run).nodes;
  const rows = (className) => nodes().filter(node => classesOfNode(node).includes(className));
  const button = (label) => nodes().find(node => node[0] === 'button' && textOfNode(node, runtime.run) === label);

  assert.equal(calls.length, 0, 'no team scope keeps the former panel reads');
  assert.equal(rows('ah-note-row').length, 20);
  assert.equal(rows('ah-msg-line').length, 20);
  assert.ok(button('加载更多便笺'));
  assert.ok(button('加载更多消息'));

  button('加载更多便笺')[1].onClick();
  await flushAsync();
  assert.equal(calls.length, 1);
  assert.ok(String(calls[0].url).endsWith('/coordination/notes'), 'the notes read has no query at all');
  assert.equal(String(calls[0].url).includes('scope='), false, 'no team means no scope parameter');
  assert.equal(rows('ah-note-row').length, 22);

  button('加载更多消息')[1].onClick();
  await flushAsync();
  assert.equal(calls.length, 2);
  assert.ok(String(calls[1].url).endsWith('/coordination/messages?limit=200'));
  assert.equal(String(calls[1].url).includes('scope='), false, 'no team means no scope parameter');
  assert.equal(rows('ah-msg-line').length, 22);
  assert.equal(nodes().filter(node => textOfNode(node, runtime.run) === '已全部加载').length, 2);
  runtime.unmount();
});

test('expanded scoped lists keep their full page while a newer overview refreshes them', async () => {
  const runtime = hookRuntime({ reactiveEffects: true });
  const pending = [];
  const sessionId = 'session-a';
  const teamScope = 'team:alpha/lead:session-a';
  const noteRows = (stamp, count) => Array.from({ length: count }, (_, index) => ({ key: `k${index}`, value: `${stamp} note ${index}` }));
  const messageRows = (stamp, count) => Array.from({ length: count }, (_, index) => ({ id: `id${index}`, text: `${stamp} message ${index}` }));
  const snapshot = stamp => ({ teamScope, coordination: {
    notes: noteRows(stamp, 20), messages: messageRows(stamp, 20),
  } });
  let data = snapshot('initial');
  const { probe } = probeClient(runtime.hooks, {
    respond(url, { signal }) {
      const response = pendingJson();
      const target = new URL(url, 'http://localhost');
      pending.push({ ...response, signal, kind: target.pathname.split('/').at(-1), scope: target.searchParams.get('scope') });
      return response.response;
    },
  });
  runtime.mount(() => probe.TeamMessagesSection({ overview: { sessionId, data } }), {});
  const view = () => walkTree(runtime.tree, runtime.run);
  const open = label => view().nodes.find(node => node[0] === 'button' && node[2] === label)[1].onClick();
  open('加载更多便笺');
  open('加载更多消息');
  assert.deepEqual(pending.map(page => page.scope), [teamScope, `session:${sessionId}`]);
  pending[0].release({ ok: true, notes: noteRows('expanded', 26) });
  pending[1].release({ ok: true, messages: messageRows('expanded', 26) });
  await flushAsync();

  const assertFull = stamp => {
    const full = view();
    assert.equal(full.nodes.filter(node => classesOfNode(node).includes('ah-note-row')).length, 26);
    assert.equal(full.nodes.filter(node => classesOfNode(node).includes('ah-msg-line')).length, 26);
    assert.ok(full.texts.includes(`${stamp} note 25`));
    assert.ok(full.texts.includes(`${stamp} message 25`));
  };
  assertFull('expanded');
  data = snapshot('intermediate');
  runtime.rerender();
  runtime.flushEffects();
  assertFull('expanded');
  assert.equal(pending.length, 4);

  data = snapshot('current');
  runtime.rerender();
  runtime.flushEffects();
  assert.equal(pending.length, 6);
  assert.ok(pending.slice(2, 4).every(page => page.signal.aborted));
  pending[4].release({ ok: true, notes: noteRows('current', 26) });
  pending[5].release({ ok: true, messages: messageRows('current', 26) });
  await flushAsync();
  pending[2].release({ ok: true, notes: noteRows('stale', 27) });
  pending[3].release({ ok: true, messages: messageRows('stale', 27) });
  await flushAsync();
  assertFull('current');
  runtime.unmount();
});

test('a failed team message load keeps the previous page and shows the error', async () => {
  const scope = 'team:alpha/lead:session-a';
  const overviewMessages = Array.from({ length: 20 }, (_, index) => ({
    id: `kept-${index}`, from: 'user', to: 'architect', text: `kept message ${index}`, at: 20 - index,
  }));
  const respond = (url) => {
    const target = String(url);
    if (target.includes('/coordination/messages')) {
      return { ok: false, status: 503, text: async () => JSON.stringify({ ok: false, error: { message: '消息列表暂时不可用。' } }) };
    }
    if (target.includes('/coordination/notes')) return JSON.stringify({ ok: true, scope, notes: [] });
    return JSON.stringify({ ok: true });
  };
  const runtime = hookRuntime();
  const { probe, calls } = probeClient(runtime.hooks, { respond });
  runtime.mount(probe.TeamMessagesSection, { overview: {
    data: { teamScope: scope, coordination: { notes: [], messages: overviewMessages, unread: 0 } },
    reload: async () => {}, loading: false,
  } });
  await flushAsync();
  const nodes = () => walkTree(runtime.tree, runtime.run).nodes;
  const rows = (className) => nodes().filter(node => classesOfNode(node).includes(className));
  const button = (label) => nodes().find(node => node[0] === 'button' && textOfNode(node, runtime.run) === label);

  const before = calls.length;
  button('加载更多消息')[1].onClick();
  await flushAsync();
  assert.equal(calls.length, before + 1);
  assert.equal(rows('ah-msg-line').length, 20, 'a refusal does not replace the old page');
  assert.ok(textOfNode(runtime.tree, runtime.run).includes('消息列表暂时不可用。'), 'the server error is shown');
  assert.ok(textOfNode(runtime.tree, runtime.run).includes('kept message 19'), 'the old messages stay on screen');
  assert.equal(nodes().some(node => textOfNode(node, runtime.run) === '已全部加载'), false);
  const retry = button('加载更多消息');
  assert.ok(retry, 'the failed list keeps its retry');
  assert.equal(retry[1].disabled, false);
  runtime.unmount();
});

test('a late team message load never lands in another team', async () => {
  const scopeA = 'team:alpha/lead:session-a';
  const scopeB = 'team:beta/lead:session-b';
  const aOverview = Array.from({ length: 20 }, (_, index) => ({
    id: `alpha-kept-${index}`, from: 'user', to: 'architect', text: `alpha kept ${index}`, at: 20 - index,
  }));
  const aLoaded = Array.from({ length: 25 }, (_, index) => ({
    id: `alpha-loaded-${index}`, from: 'worker-a', to: 'architect', text: `alpha loaded ${index}`, at: 100 - index,
  }));
  const bOverview = Array.from({ length: 20 }, (_, index) => ({
    id: `beta-kept-${index}`, from: 'user', to: 'architect', text: `beta kept ${index}`, at: 20 - index,
  }));
  let releaseMessages;
  const messagesGate = new Promise((resolve) => {
    releaseMessages = () => resolve(JSON.stringify({ ok: true, messages: aLoaded }));
  });
  const respond = (url) => {
    const target = String(url);
    if (target.includes('/coordination/messages')) return { ok: true, status: 200, text: () => messagesGate };
    if (target.includes('/coordination/notes')) return JSON.stringify({ ok: true, notes: [] });
    return JSON.stringify({ ok: true });
  };
  const runtime = hookRuntime();
  const { probe, calls } = probeClient(runtime.hooks, { respond });
  let current = {
    data: { teamScope: scopeA, coordination: { notes: [], messages: aOverview, unread: 0 } },
    reload: async () => {}, loading: false,
  };
  runtime.mount(() => probe.TeamMessagesSection({ overview: current }), {});
  await flushAsync();
  const nodes = () => walkTree(runtime.tree, runtime.run).nodes;
  const rows = () => nodes().filter(node => classesOfNode(node).includes('ah-msg-line'));
  const button = () => nodes().find(node => node[0] === 'button' && textOfNode(node, runtime.run) === '加载更多消息');

  assert.equal(rows().length, 20);
  assert.ok(button());
  button()[1].onClick();
  assert.equal(button()[1].disabled, true);

  // The panel is reused for team B while team A's page is still in flight.
  current = {
    data: { teamScope: scopeB, coordination: { notes: [], messages: bOverview, unread: 0 } },
    reload: async () => {}, loading: false,
  };
  runtime.rerender();
  releaseMessages();
  await flushAsync();

  assert.equal(String(calls.find(call => String(call.url).includes('/coordination/messages')).url)
    .includes(`scope=${encodeURIComponent(scopeA)}`), true, 'the pending read asked for team A');
  assert.equal(rows().length, 20, 'team B keeps its own initial page');
  assert.ok(textOfNode(runtime.tree, runtime.run).includes('beta kept 19'), 'team B messages are shown');
  assert.equal(textOfNode(runtime.tree, runtime.run).includes('alpha loaded'), false,
    'the late team A page is discarded');
  assert.equal(textOfNode(runtime.tree, runtime.run).includes('alpha kept'), false);
  assert.equal(button()[1].disabled, false, 'the new team can load its own page');
  runtime.unmount();
});

test('session team selection binds and unbinds the current DSH session without writing global profiles', async () => {
  const runtime = hookRuntime();
  const longTeamName = `Incident review and recovery team ${'for extended operations '.repeat(5)}`;
  const team = {
    id: 'team-session', name: longTeamName,
    architect: { mode: 'session', agent: 'codex', providerId: 'codex', model: 'default', effort: null },
    workers: [{ id: 'member-session', name: 'Long-running review specialist', provider: 'claude', model: 'sonnet-5' }],
    maxParallel: 0,
  };
  let serverProfileId = null;
  const { probe, calls } = probeClient(runtime.hooks, { respond(url, init) {
    if (url.endsWith('/session-team')) {
      const body = JSON.parse(init.body);
      serverProfileId = body.profileId;
      return JSON.stringify({ ok: true, sessionTeamProfileId: body.profileId });
    }
    return JSON.stringify({ ok: true });
  } });
  let saved = 0;
  const otherTeam = { ...team, id: 'other-team', name: 'Other team' };
  let data = { ...pickerFixture(), profiles: [team, otherTeam], activeProfileId: team.id, teamEnabled: true, sessionTeamProfileId: null };
  const refresh = () => {
    data = { ...data, sessionTeamProfileId: serverProfileId };
    runtime.rerender();
  };
  runtime.mount(() => probe.TeamModal({ overview: data, sessionId: 'session-choice', onSaved: () => { saved++; refresh(); } }), {});
  const view = () => walkTree(runtime.tree, runtime.run);
  const teamSelect = () => view().nodes.find(node => node[0] === 'select' && node[1]?.['aria-label'] === '\u5f53\u524d\u4f1a\u8bdd\u56e2\u961f');
  assert.equal(teamSelect()[1].value, '');
  assert.ok(view().nodes.some(node => node[0] === 'option' && textOfNode(node, runtime.run) === longTeamName), 'long profile names stay available in the picker');

  teamSelect()[1].onChange({ target: { value: team.id } });
  await flushAsync();
  assert.equal(teamSelect()[1].value, team.id);
  assert.deepEqual(calls.filter(call => String(call.url).endsWith('/session-team')).map(call => ({
    method: call.init.method,
    body: JSON.parse(call.init.body),
  })), [{ method: 'PUT', body: { sessionId: 'session-choice', profileId: team.id } }]);
  assert.equal(saved, 1);
  assert.equal(calls.filter(call => String(call.url).endsWith('/profiles')).length, 0, 'selection leaves global settings alone');

  serverProfileId = otherTeam.id;
  refresh();
  assert.equal(teamSelect()[1].value, otherTeam.id, 'the shared snapshot takes precedence over a previous successful write');

  teamSelect()[1].onChange({ target: { value: '' } });
  await flushAsync();
  assert.equal(teamSelect()[1].value, '');
  assert.deepEqual(calls.filter(call => String(call.url).endsWith('/session-team')).map(call => JSON.parse(call.init.body)), [
    { sessionId: 'session-choice', profileId: team.id },
    { sessionId: 'session-choice', profileId: null },
  ]);
  assert.equal(saved, 2);
  assert.equal(calls.filter(call => String(call.url).endsWith('/profiles')).length, 0);
});

test('a late session team response does not refresh or select a team in the next session', async () => {
  const runtime = hookRuntime();
  const team = {
    id: 'team-a', name: 'Session A team',
    architect: { mode: 'session', agent: 'codex', providerId: 'codex', model: 'default', effort: null },
    workers: [], maxParallel: 0,
  };
  let releaseBinding;
  const bindingResponse = new Promise(resolve => { releaseBinding = resolve; });
  const data = { ...pickerFixture(), profiles: [team], activeProfileId: team.id, teamEnabled: true, sessionTeamProfileId: null };
  const { probe, calls } = probeClient(runtime.hooks, { respond(url) {
    if (url.endsWith('/session-team')) {
      return { ok: true, status: 200, text: () => bindingResponse };
    }
    return JSON.stringify({ ok: true });
  } });
  let activeSession = 'session-a';
  let saved = 0;
  runtime.mount(() => probe.TeamModal({
    overview: data, sessionId: activeSession, onClose: () => {}, onSaved: () => { saved++; },
  }), {});
  const nodes = () => walkTree(runtime.tree, runtime.run).nodes;
  const teamSelect = () => nodes().find(node => node[0] === 'select' && node[1]?.['aria-label'] === '\u5f53\u524d\u4f1a\u8bdd\u56e2\u961f');
  teamSelect()[1].onChange({ target: { value: team.id } });
  await flushAsync();
  assert.deepEqual(JSON.parse(calls.find(call => String(call.url).endsWith('/session-team')).init.body), {
    sessionId: 'session-a', profileId: team.id,
  });

  activeSession = 'session-b';
  runtime.rerender();
  assert.equal(teamSelect()[1].value, '', 'the new session starts unbound');
  releaseBinding(JSON.stringify({ ok: true, sessionTeamProfileId: team.id }));
  await flushAsync();
  assert.equal(saved, 0, 'the old response does not trigger an overview refresh');
  assert.equal(teamSelect()[1].value, '', 'the old response does not select a team in session B');
  assert.equal(calls.filter(call => String(call.url).endsWith('/session-team')).length, 1);
});

test('task cards map approval, dispatch, running, failure and review from their real fields', () => {
  const runtime = hookRuntime();
  const { probe } = probeClient(runtime.hooks);
  const approval = [{ status: 'pending', meta: { taskId: 'approval-task' } }];
  const rosterRefusal = 'This team can only orchestrate its own models: Reviewer (claude/sonnet-5). Pick one by naming its agent and model.';
  const rows = [
    { task: { id: 'approval-task', stage: 'pending' }, worker: { status: 'queued' }, approvals: approval, expected: 'approval' },
    { task: { id: 'dispatch-task', stage: 'pending' }, worker: { status: 'queued' }, approvals: [], expected: 'dispatch' },
    { task: { id: 'running-task', stage: 'in_progress', runs: [{ status: 'running' }] }, worker: { status: 'running' }, approvals: [], expected: 'running' },
    { task: { id: 'failed-task', stage: 'in_progress', runs: [{ status: 'failed' }], error: rosterRefusal }, worker: { status: 'failed' }, approvals: [], expected: 'failed' },
    { task: { id: 'review-task', stage: 'review' }, worker: { status: 'idle' }, approvals: [], expected: 'review' },
  ];
  const cards = rows.map((row) => probe.BoardCard({
    task: row.task, worker: row.worker, workStatus: probe.taskWorkStatus(row.task, row.worker, row.approvals),
    agent: null, worktree: null, workspace: '', selected: false, busy: false,
    onSelect() {}, onStart() {},
  }));
  runtime.mount(() => runtime.hooks.createElement('div', null, cards), {});
  const chips = walkTree(runtime.tree, runtime.run).nodes.filter(node => classesOfNode(node).includes('ah-board-task-state'));
  assert.deepEqual(chips.map(node => node[1]['data-task-state']), rows.map(row => row.expected));
  assert.ok(textOfNode(runtime.tree, runtime.run).includes(rosterRefusal), 'the full named-team roster refusal stays visible');
  const cardNodes = walkTree(runtime.tree, runtime.run).nodes;
  assert.ok(cardNodes.some(node => classesOfNode(node).includes('ah-board-card-error')
    && textOfNode(node, runtime.run) === rosterRefusal), 'the complete card error stays visible');
  assert.ok(cardNodes.some(node => node[1]?.['aria-label'] === '重试任务：failed-task'),
    'the failed card keeps its retry action');
  const failedCardStartCss = source.match(/\.ah-board-card:has\(>\.ah-board-card-error\)>\.ah-board-card-start\{([^}]+)\}/)?.[1] ?? '';
  assert.match(failedCardStartCss, /position:static/,
    'the retry button flows after the error so it cannot cover the last line');
  assert.match(failedCardStartCss, /align-self:flex-end/,
    'the retry button remains aligned on the right');
});

test('Board status trusts linked worker activity, separates child waits and attention, and keeps runtime identity', () => {
  const runtime = hookRuntime();
  const { probe } = probeClient(runtime.hooks);
  const approval = [{ status: 'pending', meta: { taskId: 'running-task' } }];
  const rows = [
    { task: { id: 'running-task', workerId: 'running-worker', stage: 'in_progress', queueHold: 'approval', runs: [{ status: 'running' }] },
      worker: { id: 'running-worker', status: 'running' }, approvals: approval, expected: 'running' },
    { task: { id: 'parked-task', workerId: 'parked-worker', stage: 'in_progress', runs: [{ status: 'running' }] },
      worker: { id: 'parked-worker', status: 'parked' }, approvals: [], expected: 'waiting' },
    { task: { id: 'idle-task', workerId: 'idle-worker', stage: 'in_progress', runs: [{ status: 'running' }] },
      worker: { id: 'idle-worker', status: 'idle' }, approvals: [], expected: 'attention' },
    { task: { id: 'interrupted-task', workerId: 'interrupted-worker', stage: 'in_progress', runs: [{ status: 'running' }] },
      worker: { id: 'interrupted-worker', status: 'interrupted' }, approvals: [], expected: 'attention' },
    { task: { id: 'cancelled-task', workerId: 'cancelled-worker', stage: 'in_progress', runs: [{ status: 'running' }] },
      worker: { id: 'cancelled-worker', status: 'cancelled' }, approvals: [], expected: 'attention' },
    { task: { id: 'cold-run-task', stage: 'in_progress', runs: [{ status: 'running' }] },
      worker: null, approvals: [], expected: 'running' },
  ];
  for (const row of rows) {
    assert.equal(probe.taskWorkStatus(row.task, row.worker, row.approvals)?.id, row.expected, row.task.id);
  }
  assert.equal(probe.taskWorkStatus({ id: 'completed-task', stage: 'completed', runs: [{ status: 'running' }] }, null), null,
    'run history alone cannot reopen a terminal task state');

  const staleTask = { id: 'retry-task', title: 'Retry after an interrupted turn', stage: 'in_progress',
    agent: 'claude', model: 'sonnet-configured', workerId: 'runtime-worker', error: 'stopped',
    runs: [{ status: 'running' }] };
  const runtimeWorker = { id: 'runtime-worker', agent: 'codex', model: 'gpt-6.2-sol', status: 'idle' };
  const staleCard = probe.BoardCard({ task: staleTask, worker: runtimeWorker,
    workStatus: probe.taskWorkStatus(staleTask, runtimeWorker), agent: { id: 'codex', name: 'Codex CLI' },
    worktree: null, workspace: '', selected: false, busy: false, onSelect() {}, onStart() {} });
  runtime.mount(() => runtime.hooks.createElement('div', null, staleCard), {});
  let nodes = walkTree(runtime.tree, runtime.run).nodes;
  assert.equal(nodes.some(node => classesOfNode(node).includes('ah-board-running')), false,
    'an idle linked worker overrides the stale in-progress run');
  assert.ok(nodes.some(node => node[0] === 'button' && textOfNode(node, runtime.run).includes('重试')),
    'an idle linked worker restores retry affordance');
  assert.match(textOfNode(runtime.tree, runtime.run), /Codex CLI · gpt-6\.2-sol/,
    'the card uses the runtime CLI and model after failover');
  assert.ok(nodes.some(node => node[1]?.['data-task-state'] === 'attention'));
  assert.match(textOfNode(runtime.tree, runtime.run), /stopped/, 'the original task error remains visible');

  const detailTask = { ...staleTask, id: 'parked-detail', workerId: 'parked-detail-worker', queueHold: null };
  const parkedWorker = { id: 'parked-detail-worker', agent: 'codex', model: 'gpt-6.2-sol', status: 'parked',
    transcript: [], liveOutput: '' };
  runtime.mount(() => runtime.hooks.createElement(probe.BoardDetail, {
    task: detailTask, agent: { id: 'claude', name: 'Claude Code' },
    agents: [{ id: 'claude', name: 'Claude Code' }, { id: 'codex', name: 'Codex CLI' }],
    worker: parkedWorker, worktree: null, workspace: '', busy: false, onClose() {}, onStart() {},
    onStop() {}, onSettle() {}, onReopen() {}, onDelete() {},
  }), {});
  nodes = walkTree(runtime.tree, runtime.run).nodes;
  const text = textOfNode(runtime.tree, runtime.run);
  assert.match(text, /等待子任务/);
  assert.match(text, /Codex CLI/);
  assert.match(text, /gpt-6\.2-sol/);
  assert.ok(nodes.some(node => node[0] === 'button' && textOfNode(node, runtime.run) === '停止'),
    'parked work remains cancellable');
  assert.equal(nodes.some(node => node[0] === 'button' && textOfNode(node, runtime.run).includes('插话')), false,
    'a waiting parent is not shown as a steerable active turn');
});

test('team routing refusals keep their diagnostic and expose only the matching team settings', async () => {
  const runtime = hookRuntime();
  const routeMessage = 'No eligible team worker for routing. Check CLI installation, provider availability and routing exclusions in team settings.';
  const diagnostic = { code: 'TEAM_ROUTE_NO_CANDIDATE', evidence: { eligibleCandidates: 0 } };
  const { probe, document } = probeClient(runtime.hooks, { respond: () => ({
    ok: false, status: 400, text: async () => JSON.stringify({ ok: false, error: routeMessage, diagnostic }),
  }) });

  await assert.rejects(probe.api('/tasks/start', { method: 'POST', body: { id: 'route-task' } }), failure => {
    assert.equal(failure.message, routeMessage);
    assert.deepEqual(plain(failure.routeDiagnostic), diagnostic);
    return true;
  });
  assert.equal(probe.routeDiagnosticOf({ code: 'TEAM_ROUTE_NO_CANDIDATE', evidence: {} }).code, 'TEAM_ROUTE_NO_CANDIDATE');
  assert.equal(probe.teamRoutingRecoveryAvailable('Request failed', diagnostic), true,
    'structured diagnostics can identify a refusal even if its user-facing text changes');
  assert.equal(probe.teamRoutingRecoveryAvailable('Request failed', { code: 'UNRELATED', evidence: {} }), false);
  assert.equal(probe.teamRoutingRecoveryAvailable('No eligible team worker for routing (provider-filter). Check the roster and routing settings, or choose an enabled member explicitly.'), true,
    'older persisted errors match only the known router message pattern');
  assert.equal(probe.teamRoutingRecoveryAvailable('A connection to the provider failed'), false,
    'generic connection failures do not imply roster settings can fix them');

  const profiles = [
    { id: 'bound-team', name: 'Bound team' },
    { id: 'current-team', name: 'Current team' },
  ];
  const scopedTask = { id: 'route-task', sessionId: 'conversation-current', teamProfileId: 'bound-team' };
  const mismatchedSession = { profiles, sessionTeamProfileId: 'current-team' };
  const target = probe.boardTeamSettingsTarget(scopedTask, mismatchedSession, 'conversation-current');
  assert.deepEqual(plain(target), {
    profileId: 'bound-team', sessionId: null, label: '打开任务绑定团队配置',
  }, 'a historical task opens its own bound profile without suggesting the current session will change');
  assert.equal(probe.boardTeamSettingsTarget({ id: 'unbound-task' }, mismatchedSession, 'conversation-current'), null,
    'an unbound global board task has no safe team target');
  assert.equal(probe.boardTeamSettingsTarget({ id: 'explicitly-unbound', sessionId: 'conversation-current', teamProfileId: null },
    mismatchedSession, 'conversation-current'), null,
  'an explicit standalone binding does not inherit the current session team');
  assert.equal(probe.boardTeamSettingsTarget({ id: scopedTask.id, sessionId: scopedTask.sessionId },
    { profiles, sessionTeamProfileId: 'current-team' }, 'conversation-current')?.profileId, 'current-team',
  'a task without an explicit profile can use the saved team for its matching current session');
  assert.equal(probe.boardTeamSettingsTarget(scopedTask, { profiles: [profiles[1]], sessionTeamProfileId: 'current-team' }, 'conversation-current'), null,
    'a missing saved task profile does not fall back to an unrelated active profile');

  const data = {
    ...pickerFixture(),
    host: { cwd: 'D:\\routing-project', platform: 'win32' },
    tasks: [{ ...scopedTask, title: 'Recover the routed task', cwd: 'D:\\routing-project', stage: 'pending',
      agent: 'codex', model: 'default', error: routeMessage }],
    workers: [], worktrees: [], profiles: [
      { id: 'bound-team', name: 'Bound team', architect: { agent: 'codex', model: 'default' }, workers: [] },
      { id: 'current-team', name: 'Current team', architect: { agent: 'claude', model: 'sonnet' }, workers: [] },
    ],
    activeProfileId: 'current-team', teamEnabled: true, sessionTeamProfileId: 'current-team',
  };
  const boardRuntime = hookRuntime();
  const board = probeClient(boardRuntime.hooks);
  boardRuntime.mount(board.probe.ProjectBoard, { overview: { data, reload: async () => {} }, sessionId: 'conversation-current' });
  const snapshot = () => walkTree(boardRuntime.tree, boardRuntime.run);
  let view = snapshot();
  view.nodes.find(node => classesOfNode(node).includes('ah-board-card-open'))[1].onClick();
  view = snapshot();
  const errorNode = view.nodes.find(node => classesOfNode(node).includes('ah-board-detail-error'));
  assert.equal(textOfNode(errorNode, boardRuntime.run), routeMessage, 'the full persisted error remains visible');
  assert.equal(errorNode[1]['aria-label'], '失败原因');
  const retry = view.nodes.find(node => node[0] === 'button' && textOfNode(node, boardRuntime.run) === '启动任务');
  assert.ok(retry, 'the retry/start control remains available beside the recovery action');
  const recovery = view.nodes.find(node => node[0] === 'button' && textOfNode(node, boardRuntime.run) === '打开任务绑定团队配置');
  assert.ok(recovery);
  assert.equal(view.nodes.some(node => node[0] === 'button' && textOfNode(node, boardRuntime.run) === '打开当前会话团队配置'), false);
  const triggerRef = recovery[1].ref;
  let focused = 0;
  triggerRef.current = { focus: () => { focused++; } };
  recovery[1].onClick();
  view = snapshot();
  assert.equal(view.nodes.some(node => node[0] === 'form' && node[1].role === 'dialog'), true,
    'the action opens the existing TeamModal');
  const profileSelect = view.nodes.find(node => node[0] === 'select' && node[1]['aria-label'] === '团队配置');
  assert.equal(profileSelect[1].value, 'bound-team', 'TeamModal opens on the task-bound profile');
  assert.equal(view.nodes.some(node => node[0] === 'select' && node[1]['aria-label'] === '当前会话团队'), false,
    'a different current-session binding is not presented as the task recovery target');
  boardRuntime.flushEffects();
  const closeModal = snapshot().nodes.find(node => node[0] === 'button' && node[1]['aria-label'] === '关闭');
  closeModal[1].onClick();
  boardRuntime.flushEffects();
  view = snapshot();
  assert.equal(focused, 1, 'closing the drawer restores focus to the recovery button');
  assert.equal(view.nodes.some(node => node[0] === 'form' && node[1].role === 'dialog'), false);
  assert.equal(view.nodes.some(node => node[0] === 'button' && textOfNode(node, boardRuntime.run) === '打开任务绑定团队配置'), true,
    'closing settings leaves the selected task detail open');

  const transientRuntime = hookRuntime();
  const transient = probeClient(transientRuntime.hooks, { respond(url, init) {
    if (String(url).endsWith('/tasks/start') && init?.method === 'POST') return {
      ok: false, status: 400, text: async () => JSON.stringify({ ok: false, error: routeMessage, diagnostic }),
    };
    return '{"ok":true}';
  } });
  const transientData = { ...data, tasks: [{ ...data.tasks[0], error: undefined }] };
  transientRuntime.mount(transient.probe.ProjectBoard, {
    overview: { data: transientData, reload: async () => {} }, sessionId: 'conversation-current',
  });
  let transientView = walkTree(transientRuntime.tree, transientRuntime.run);
  transientView.nodes.find(node => classesOfNode(node).includes('ah-board-card-open'))[1].onClick();
  transientView = walkTree(transientRuntime.tree, transientRuntime.run);
  transientView.nodes.find(node => node[0] === 'button' && textOfNode(node, transientRuntime.run) === '启动任务')[1].onClick();
  await flushAsync();
  transientView = walkTree(transientRuntime.tree, transientRuntime.run);
  assert.equal(textOfNode(transientView.nodes.find(node => classesOfNode(node).includes('ah-board-detail-error')), transientRuntime.run), routeMessage,
    'the current retry refusal replaces any stale task error');
  assert.ok(transientView.nodes.some(node => node[0] === 'button'
    && textOfNode(node, transientRuntime.run) === '打开任务绑定团队配置'),
  'the allowlisted API diagnostic creates the same recovery action for the current failure');

  const boardSource = source.slice(source.indexOf('function ProjectBoard('), source.indexOf('function ApprovalsSection('));
  const modalSource = source.slice(source.indexOf('function TeamModal('), source.indexOf('function TeamAction('));
  assert.match(boardSource, /if \(teamSettingsOpen\) return/, 'the board leaves Escape to TeamModal');
  assert.match(modalSource, /if \(event\.key === 'Escape' && !picker\) onClose\?\.\(\)/,
    'TeamModal retains its existing Escape handling');
  const errorCss = source.match(/\.ah-board-detail-error\{([^}]+)\}/)?.[1] ?? '';
  assert.match(errorCss, /white-space:pre-wrap/);
  assert.match(errorCss, /overflow-wrap:anywhere/);
  assert.match(errorCss, /user-select:text/);
});

test('Board work summary counts waiting and approvals per scoped overview without hiding a running turn', () => {
  const runtime = hookRuntime();
  const { probe } = probeClient(runtime.hooks);
  const approvals = [
    { status: 'pending', meta: { taskId: 'session-a-running' } },
    { status: 'pending', meta: { taskId: 'session-b-private' } },
  ];
  const sessionA = {
    pendingApprovals: 9,
    tasks: [
      { id: 'session-a-running', workerId: 'a-running', stage: 'in_progress', queueHold: 'approval' },
      { id: 'session-a-parked', workerId: 'a-parked', stage: 'in_progress' },
      { id: 'session-a-idle', workerId: 'a-idle', stage: 'in_progress', runs: [{ status: 'running' }] },
    ],
    workers: [
      { id: 'a-running', status: 'running' },
      { id: 'a-parked', status: 'parked' },
      { id: 'a-idle', status: 'idle' },
      { id: 'a-interrupted', status: 'interrupted' },
    ],
    approvals,
  };
  const counts = probe.teamQueueCounts(sessionA, 'session-a');
  assert.deepEqual(JSON.parse(JSON.stringify(counts)), {
    approval: 1, dispatch: 0, running: 1, waiting: 1, attention: 2, failed: 0, review: 0,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(probe.teamQueueCounts({
    tasks: [{ id: 'session-b-private', stage: 'pending' }], workers: [], approvals, pendingApprovals: 9,
  }, 'session-b'))), {
    approval: 1, dispatch: 0, running: 0, waiting: 0, attention: 0, failed: 0, review: 0,
  });
  runtime.mount(() => runtime.hooks.createElement(probe.TeamWorkSummary, { data: sessionA, sessionId: 'session-a' }), {});
  const summaryNodes = walkTree(runtime.tree, runtime.run).nodes.filter(node => classesOfNode(node).includes('ah-work-summary-item'));
  assert.deepEqual(Object.fromEntries(summaryNodes.map(node => [node[1]['data-task-state'], node[1]['aria-label']])), {
    approval: '等待审批 1', dispatch: '等待派工 0', running: '运行中 1', waiting: '等待子任务 1',
    attention: '需要关注 2', failed: '失败 0', review: '等待复核 0',
  });
});

test('session goal panel scopes the selected CLI and keeps an unsupported CLI legacy target readable', async () => {
  const runtime = hookRuntime();
  const longLegacyObjective = `Review the migration plan and retain its decision log.\n${'Detailed follow-up requirements. '.repeat(24)}`;
  const legacyEvent = { id: 'legacy-event-a', goalId: 'goal-a', revision: 4, round: 2, objective: longLegacyObjective };
  const calls = [];
  const { probe } = probeClient(runtime.hooks, { respond(url, init) {
    calls.push({ url, init });
    const sessionId = new URL(url, 'http://localhost').searchParams.get('sessionId');
    return JSON.stringify({ ok: true, supported: false, harness: 'claude', agentId: 'provider:claude',
      nativeSessionBound: false, goal: null,
      legacyGoal: sessionId === 'session-old' ? legacyEvent : null,
      legacyEvents: sessionId === 'session-old' ? [legacyEvent] : [],
      migration: { status: 'none', legacyAvailable: false, requiresConfirmation: false },
      capability: { protocol: null, version: null,
        actions: { read: false, create: false, pause: false, resume: false, clear: false, events: false, budget: false },
        events: { source: 'dsh-session-history', completeHistory: true } },
    });
  } });
  const text = () => textOfNode(runtime.tree, runtime.run);
  const nodes = () => walkTree(runtime.tree, runtime.run).nodes;

  runtime.mount(probe.SessionGoalPanel, {
    sessionId: 'session-old', harness: 'claude', cliName: 'Claude Code', model: 'sonnet-5',
  });
  await flushAsync();
  assert.match(text(), /Claude Code/);
  assert.match(text(), /sonnet-5/);
  assert.match(text(), /provider:claude/);
  assert.match(text(), /未绑定原生会话/);
  assert.match(text(), /旧目标仅可读/);
  assert.match(text(), new RegExp(longLegacyObjective.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(text(), /legacy-event-a/);
  const objectiveBodyRegion = nodes().find(node => classesOfNode(node).includes('ah-session-goal-body-bounded'));
  assert.ok(objectiveBodyRegion);
  assert.equal(objectiveBodyRegion[1].role, 'region');
  assert.equal(objectiveBodyRegion[1]['aria-label'], '目标详情');
  assert.equal(objectiveBodyRegion[1].tabIndex, 0);
  const scrollFixture = { clientHeight: 144, scrollHeight: 575, scrollTop: 0 };
  let pageDownPrevented = false;
  objectiveBodyRegion[1].onKeyDown({ key: 'PageDown', target: scrollFixture, currentTarget: scrollFixture,
    preventDefault: () => { pageDownPrevented = true; } });
  assert.equal(scrollFixture.scrollTop, 112);
  assert.equal(pageDownPrevented, true);
  let childKeyPrevented = false;
  objectiveBodyRegion[1].onKeyDown({ key: 'PageDown', target: {}, currentTarget: scrollFixture,
    preventDefault: () => { childKeyPrevented = true; } });
  assert.equal(childKeyPrevented, false, 'keys from controls inside the region keep their own behavior');
  const boundedBodyCss = source.match(/\.ah-session-goal-body-bounded\{([^}]+)\}/)?.[1] ?? '';
  assert.match(boundedBodyCss, /max-block-size:min\(18vh,144px\)/);
  assert.match(boundedBodyCss, /overflow-y:auto/);
  assert.match(boundedBodyCss, /overscroll-behavior:contain/);
  const objectiveCopyCss = source.match(/\.ah-session-goal-copy\{([^}]+)\}/)?.[1] ?? '';
  assert.match(objectiveCopyCss, /white-space:pre-wrap/);
  assert.match(objectiveCopyCss, /overflow-wrap:anywhere/);
  assert.ok(nodes().some(node => classesOfNode(node).includes('ah-session-goal-actions')
    && textOfNode(node, runtime.run).includes('刷新目标')));
  assert.equal(nodes().some(node => node[0] === 'textarea' && node[1]['aria-label'] === '新目标正文'), false);
  assert.equal(nodes().some(node => node[0] === 'button' && textOfNode(node, runtime.run).includes('迁移旧目标')), false);
  assert.equal(new URL(calls[0].url, 'http://localhost').searchParams.get('sessionId'), 'session-old');

  runtime.unmount();
  runtime.mount(probe.SessionGoalPanel, {
    sessionId: 'session-clean', harness: 'claude', cliName: 'Claude Code', model: 'haiku',
  });
  await flushAsync();
  assert.match(text(), /haiku/);
  assert.doesNotMatch(text(), /Review the migration plan|legacy-event-a|sonnet-5/);
  assert.equal(new URL(calls.at(-1).url, 'http://localhost').searchParams.get('sessionId'), 'session-clean');
});

test('session goal migration requires explicit confirmation and preserves the saved objective', async () => {
  const runtime = hookRuntime();
  const objective = `Keep the saved review objective intact.\n${'Long-form requirement. '.repeat(20)}`;
  const legacyGoal = { id: 'legacy-a', goalId: 'legacy-goal-a', revision: 7, round: 3, objective };
  let migrationToken = 'a'.repeat(64);
  const writes = [];
  const { probe, calls } = probeClient(runtime.hooks, { respond(url, init) {
    if (String(url).includes('/session-goal') && init?.method === 'POST') {
      const body = JSON.parse(init.body);
      writes.push(body);
      return JSON.stringify({ ok: true, supported: true, harness: 'codex', agentId: 'provider:codex',
        nativeSessionBound: true, goal: { threadId: 'thread-a', objective: body.objective, status: 'active',
          tokensUsed: 23, timeUsedSeconds: 61, tokenBudget: null },
        legacyGoal, legacyEvents: [legacyGoal], migration: { status: 'migrated', legacyAvailable: true, requiresConfirmation: true },
        capability: { protocol: 'codex-app-server/thread-goal', version: 1,
          actions: { read: true, create: true, pause: true, resume: true, clear: true, events: true, budget: true },
          events: { source: 'engine-sidecar-observed-updates', completeHistory: false } },
      });
    }
    return JSON.stringify({ ok: true, supported: true, harness: 'codex', agentId: 'provider:codex',
      nativeSessionBound: true, goal: null, legacyGoal, legacyEvents: [legacyGoal],
      migration: { status: 'available', legacyAvailable: true, requiresConfirmation: true, token: migrationToken },
      capability: { protocol: 'codex-app-server/thread-goal', version: 1,
        actions: { read: true, create: true, pause: true, resume: true, clear: true, events: true, budget: true },
        events: { source: 'engine-sidecar-observed-updates', completeHistory: false } },
    });
  } });
  const text = () => textOfNode(runtime.tree, runtime.run);
  const nodes = () => walkTree(runtime.tree, runtime.run).nodes;
  runtime.mount(probe.SessionGoalPanel, {
    sessionId: 'session-codex', harness: 'codex', cliName: 'Codex CLI', model: 'gpt-6.2-sol',
  });
  await flushAsync();
  const byText = label => nodes().find(node => node[0] === 'button' && textOfNode(node, runtime.run).includes(label));
  const migration = byText('确认迁移旧目标');
  assert.ok(migration);
  assert.equal(migration[1].disabled, true, 'confirmation is required before migration');
  assert.match(text(), /Codex CLI/);
  assert.match(text(), /gpt-6.2-sol/);
  assert.match(text(), /codex-app-server\/thread-goal/);
  assert.match(text(), new RegExp(objective.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const confirm = () => nodes().find(node => node[0] === 'input' && node[1]['aria-label'] === '确认迁移旧目标');
  confirm()[1].onChange({ target: { checked: true } });
  assert.equal(byText('确认迁移旧目标')[1].disabled, false);
  migrationToken = 'b'.repeat(64);
  byText('刷新目标')[1].onClick();
  await flushAsync();
  assert.equal(confirm()[1].checked, false);
  assert.equal(byText('确认迁移旧目标')[1].disabled, true);
  assert.equal(writes.length, 0);
  confirm()[1].onChange({ target: { checked: true } });
  byText('确认迁移旧目标')[1].onClick();
  await flushAsync();

  assert.equal(writes.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(writes[0])), {
    sessionId: 'session-codex', action: 'create', objective, confirmMigration: true, migrationToken,
  });
  assert.equal(calls.some(({ url }) => String(url).includes('/codex-goal')), false);
  assert.match(text(), /正在执行目标/);
  assert.match(text(), new RegExp(objective.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('a legacy goal stays readable without a migration action when a native Codex goal exists', async () => {
  const runtime = hookRuntime();
  const legacyGoal = { id: 'legacy-readonly', goalId: 'old-goal', revision: 2, round: 1, objective: 'Old objective remains readable' };
  const nativeGoal = { threadId: 'thread-current', objective: 'Current native objective', status: 'active',
    tokensUsed: 12, timeUsedSeconds: 30, tokenBudget: null };
  const { probe } = probeClient(runtime.hooks, { respond: () => JSON.stringify({
    ok: true, supported: true, harness: 'codex', agentId: 'provider:codex', nativeSessionBound: true,
    goal: nativeGoal, legacyGoal, legacyEvents: [legacyGoal],
    migration: { status: 'native-exists', legacyAvailable: true, requiresConfirmation: true },
    capability: { protocol: 'codex-app-server/thread-goal', version: 1,
      actions: { read: true, create: true, pause: true, resume: true, clear: true, events: true, budget: true },
      events: { source: 'engine-sidecar-observed-updates', completeHistory: false } },
  }) });
  runtime.mount(probe.SessionGoalPanel, {
    sessionId: 'session-current', harness: 'codex', cliName: 'Codex CLI', model: 'gpt-6.2-sol',
  });
  await flushAsync();
  const text = textOfNode(runtime.tree, runtime.run);
  const nodes = walkTree(runtime.tree, runtime.run).nodes;
  assert.match(text, /Current native objective/);
  assert.match(text, /Old objective remains readable/);
  assert.match(text, /旧目标仅可读/);
  const objectiveRegions = nodes.filter(node => classesOfNode(node).includes('ah-session-goal-copy'));
  assert.equal(objectiveRegions.length, 2);
  assert.ok(objectiveRegions.every(node => node[0] === 'p'), 'current and legacy objectives remain selectable paragraph text');
  const detailRegion = nodes.find(node => classesOfNode(node).includes('ah-session-goal-body-bounded'));
  assert.equal(detailRegion?.[1].role, 'region');
  assert.equal(detailRegion?.[1]['aria-label'], '目标详情');
  assert.equal(detailRegion?.[1].tabIndex, 0);
  assert.equal(nodes.some(node => node[0] === 'input' && node[1]['aria-label'] === '确认迁移旧目标'), false);
  assert.equal(nodes.some(node => node[0] === 'button' && textOfNode(node, runtime.run).includes('迁移旧目标')), false);
});

test('Codex target editor is unified in the selected-session CLI panel', () => {
  const start = source.indexOf('function ModelPicker(');
  const end = source.indexOf('function ComposerControls(', start);
  const composer = source.slice(start, end);
  const activityStart = source.indexOf('function CodexTaskActivity(');
  const activityEnd = source.indexOf('function EnvVars(', activityStart);
  const activity = source.slice(activityStart, activityEnd);
  assert.ok(composer.includes('h(SessionGoalPanel'), 'target panel is mounted with the selected CLI and session');
  assert.doesNotMatch(activity, /\/codex-goal|ah-codex-goal-form/, 'Codex target editing has one unified surface');
});

test('the Codex model controls offer a native terminal only for a resumable session', async () => {
  for (const [consoleAvailable, consoleActive] of [[false, false], [true, false], [true, true]]) {
    const runtime = hookRuntime();
    const { probe } = probeClient(runtime.hooks, { respond: () => JSON.stringify({ ok: true, consoleAvailable, consoleActive }) });
    let opened = 0;
    runtime.mount(probe.CodexTaskActivity, { sessionId: 'bound', onOpenConsole: () => { opened++; } });
    await flushAsync();
    const entry = walkTree(runtime.tree, runtime.run).nodes.find(node =>
      node[0] === 'button' && node[1]['aria-label'] === 'Codex 原生终端');
    assert.equal(Boolean(entry), consoleAvailable);
    if (entry) {
      assert.equal(entry[1]['aria-haspopup'], 'dialog');
      assert.equal(textOfNode(entry, runtime.run).includes('运行中'), consoleActive);
      entry[1].onClick();
      assert.equal(opened, 1);
    }
  }
});

test('non-Codex native terminal menu follows the current harness binding', async () => {
  for (const [answer, visible] of [
    [{ harness: 'claude', available: true, active: false }, true],
    [{ harness: 'claude', available: true, active: false, fresh: true }, true],
    [{ harness: 'claude', available: true, active: false, fresh: false }, true],
    [{ harness: 'claude', available: false, active: true }, true],
    [{ harness: 'claude', available: false, active: false }, false],
    [{ harness: 'codex', available: true, active: false }, false],
  ]) {
    const runtime = hookRuntime();
    const { probe } = probeClient(runtime.hooks, { respond(url) {
      assert.equal(url, '/plugin/dsh-agent-deck/sessions/terminal-state?sessionId=bound%20%2F%201');
      return JSON.stringify({ ok: true, ...answer });
    } });
    const opened = [];
    runtime.mount(probe.NativeConsoleMenu, { sessionId: 'bound / 1', harness: 'claude', name: 'Claude Code', onOpen: fresh => { opened.push(fresh); } });
    await flushAsync();
    const entry = walkTree(runtime.tree, runtime.run).nodes.find(node =>
      node[0] === 'button' && node[1]['aria-label'] === 'Claude Code 原生终端');
    assert.equal(Boolean(entry), visible);
    if (entry) {
      assert.equal(entry[1]['aria-haspopup'], 'dialog');
      assert.equal(textOfNode(entry, runtime.run).includes('运行中'), answer.active);
      entry[1].onClick();
      assert.deepEqual(opened, [answer.fresh]);
    }
    runtime.unmount();
  }
});

test('only Windows native terminals suppress duplicate color and focus reports without altering input or other modes', async () => {
  const history = 'welcome\x1b[?1004';
  const live = ';1000;2004h\x1b[?1004h\x1b[?1004l\u009b?1006;1004h\x1b[1004h\n';
  const output = history + live;
  for (const platform of ['win32', 'linux', undefined]) {
    const runtime = hookRuntime();
    const handlers = new Map();
    const rendered = [];
    let input;
    const commandInput = { current: null };
    const readiness = [];
    let focused = 0;
    const { probe, document, window, calls } = probeClient(runtime.hooks, { respond(_url, init) {
      return init.method === 'POST' ? '{"ok":true}' : JSON.stringify({
        terminal: { id: 'cli', status: 'running' }, cursor: output.length, output,
      });
    } });
    document.head.append = element => queueMicrotask(element.onload);
    window.getComputedStyle = () => ({ getPropertyValue: () => '' });
    window.FitAddon = { FitAddon: class {} };
    window.Terminal = class {
      constructor(options) {
        this.parser = { registerOscHandler: (code, handler) => handlers.set(code, handler) };
        this.options = options;
        this.rows = 1;
        this.buffer = { active: { viewportY: 0, getLine: () => ({ translateToString: () => rendered[0] }) } };
      }
      loadAddon() {}
      open() {}
      focus() { focused++; }
      write(data, done) { rendered.push(data); done(); }
      onData(send) { input = send; }
      onResize() {}
      dispose() {}
    };
    const view = runtime.run(probe.BoardTerminalPane, {
      route: '/sessions/terminals', scope: { sessionId: 'main' },
      terminal: { id: 'cli', platform, replayUntil: history.length }, active: true,
      focusOnActivate: false, onUpdate() {}, commandInput, onInputReady: (...args) => readiness.push(args),
    });
    view[2][1].ref.current = { clientWidth: 0, clientHeight: 0 };
    runtime.flushEffects();
    await flushAsync();
    assert.deepEqual([...handlers.keys()], platform === 'win32' ? [10, 11, 12] : []);
    for (const handler of handlers.values()) {
      assert.equal(handler('?'), true);
      assert.equal(handler('rgb:abba/3223/deed'), false);
    }
    assert.deepEqual(rendered, platform === 'win32'
      ? ['welcome', '\x1b[?1000;2004h\x1b[?1004l\u009b?1006h\x1b[1004h\n']
      : [history, live]);
    assert.deepEqual(readiness, [['cli', true]]);
    assert.equal(calls.filter(({ url }) => url.endsWith('/input')).length, 0);
    const command = '/status ' + '状'.repeat(1500);
    await commandInput.current(command);
    assert.deepEqual(JSON.parse(calls.at(-1).init.body), { sessionId: 'main', terminalId: 'cli', data: `\x1b[200~${command}\x1b[201~` });
    assert.equal(calls.filter(({ url }) => url.endsWith('/input')).length, 1);
    assert.equal(focused, 1);
    const literal = ']10;rgb:abba/3223/deed\\\x1b[I';
    input(literal);
    await flushAsync();
    assert.deepEqual(JSON.parse(calls.at(-1).init.body), { sessionId: 'main', terminalId: 'cli', data: literal });
  }
});

async function exerciseNativeConsole(harness, name, fresh, notice) {
  const runtime = hookRuntime();
  const route = '/plugin/dsh-agent-deck/sessions/terminals';
  const sessionId = 'desktop / 1';
  const snapshotNotice = notice && `${notice} 已启动。`;
  let terminal = null;
  let closes = 0;
  const { probe, calls, document, window } = probeClient(runtime.hooks, { respond(url, init) {
    if (init.method === 'POST') {
      assert.equal(url, route);
      assert.deepEqual(JSON.parse(init.body), { sessionId, harness, cols: 80, rows: 24,
        ...(typeof fresh === 'boolean' ? { fresh } : {}),
      });
      terminal = { id: 'native/1', harness, status: 'running', ...(fresh ? { fresh } : {}), notice: snapshotNotice };
      return JSON.stringify({ ok: true, terminal });
    }
    if (init.method === 'DELETE') {
      assert.equal(url, route);
      assert.deepEqual(JSON.parse(init.body), { sessionId, terminalId: terminal.id });
      terminal = null;
      return JSON.stringify({ ok: true });
    }
    assert.equal(url, route + '?sessionId=desktop+%2F+1');
    const former = { id: 'former', harness: harness === 'claude' ? 'codex' : 'claude', status: 'running' };
    return JSON.stringify({ ok: true, terminals: [...(terminal ? [{ ...terminal, replayUntil: 32 }] : []), former] });
  } });
  document.head.append = element => queueMicrotask(element.onload);
  window.Terminal = class {};
  window.FitAddon = { FitAddon: class {} };
  const mount = () => runtime.mount(probe.NativeConsole, { sessionId, harness, name, fresh, notice, onClose: () => { closes++; } });
  const snapshot = () => walkTree(runtime.tree, runtime.run);
  const button = label => snapshot().nodes.find(node => node[0] === 'button'
    && (node[1]['aria-label'] || textOfNode(node, runtime.run)) === label)?.[1];
  mount();
  const startLabel = fresh ? '打开终端' : '续接会话';
  assert.equal(button(startLabel), undefined, 'wait for the list so opening cannot spawn a second process');
  await flushAsync();
  if (notice) assert.ok(snapshot().texts.includes(notice));
  if (fresh) {
    assert.ok(snapshot().texts.includes(`终端中的消息保存在独立的 ${name} 会话中。`));
    assert.equal(button('续接会话'), undefined);
  }
  const start = button(startLabel).onClick;
  start();
  start();
  await flushAsync();
  assert.equal(calls.filter(({ init }) => init.method === 'POST').length, 1);
  assert.ok(snapshot().nodes.some(([tag, props]) => tag === 'div' && props.role === 'region' && props['aria-label'] === `${name} 终端输出`));
  if (snapshotNotice) {
    assert.ok(snapshot().texts.includes(snapshotNotice));
    assert.equal(snapshot().texts.includes(notice), false);
  }
  button('收起终端').onClick();
  assert.equal(closes, 1);
  assert.equal(calls.some(({ init }) => init.method === 'DELETE'), false);
  runtime.unmount();

  mount();
  await flushAsync();
  assert.equal(button(startLabel), undefined);
  if (snapshotNotice) assert.ok(snapshot().texts.includes(snapshotNotice));
  if (fresh) assert.ok(snapshot().texts.some(text => text.includes(`独立的 ${name} 会话`)));
  button('结束终端').onClick();
  assert.ok(button('确认结束'));
  assert.equal(calls.some(({ init }) => init.method === 'DELETE'), false);
  button('继续使用').onClick();
  assert.equal(button('确认结束'), undefined);
  button('结束终端').onClick();
  const end = button('确认结束').onClick;
  end();
  end();
  await flushAsync();
  assert.equal(calls.filter(({ init }) => init.method === 'DELETE').length, 1);
  assert.equal(closes, 2);
  runtime.unmount();

  terminal = { id: 'native/exited', harness, status: 'exited', exitCode: 0, notice: snapshotNotice };
  mount();
  await flushAsync();
  assert.ok(snapshot().texts.includes('终端已退出，退出码 0。'));
  if (snapshotNotice) {
    assert.ok(snapshot().texts.includes(snapshotNotice));
    assert.ok(snapshot().texts.includes(`再次启动时，${notice}`));
  }
  button(fresh ? '重新打开终端' : '重新续接').onClick();
  await flushAsync();
  assert.deepEqual(calls.slice(-2).map(({ init }) => init.method), ['DELETE', 'POST']);
  assert.ok(button('结束终端'));
  runtime.unmount();
}

for (const [harness, name] of [['codex', 'Codex'], ['claude', 'Claude Code']]) {
  test(`the ${name} native terminal resumes once, reattaches after minimizing, and only closes on confirmation`,
    () => exerciseNativeConsole(harness, name));
}

for (const [harness, name] of [['codex', 'Codex'], ['claude', 'Claude Code']]) {
  test(`a blank ${name} terminal opens independently and asserts its launch identity on restart`,
    () => exerciseNativeConsole(harness, name, true));
}

for (const [mode, fresh] of [['Standard', true], ['Plan', true], ['Plan', false]]) {
  test(`the ${fresh ? 'fresh' : 'resumed'} Copilot native terminal displays its ${mode} approval notice before launch and during replay`,
    () => exerciseNativeConsole('github-copilot', 'GitHub Copilot CLI', fresh, `${mode} 模式需要手动审批。`));
}

test('the Codex activity forks an idle native conversation once and opens the new host session', async () => {
  const runtime = hookRuntime();
  const firstFork = Promise.withResolvers();
  const opened = [];
  let attempts = 0;
  const { probe, calls } = probeClient(runtime.hooks, { respond(url, init) {
    if (url.endsWith('/codex-fork')) {
      assert.equal(init.method, 'POST');
      assert.deepEqual(JSON.parse(init.body), { sessionId: 'source / 1' });
      if (++attempts === 1) return firstFork.promise;
      return JSON.stringify({ ok: true, sessionId: 'new-codex-session' });
    }
    assert.match(url, /\/codex-task-state\?sessionId=source%20%2F%201$/);
    return JSON.stringify({ ok: true, running: false, forkAvailable: true });
  } });
  probe.hostServices.openSession = async (id) => { opened.push(id); };
  runtime.mount(probe.CodexTaskActivity, { sessionId: 'source / 1', sessionRunning: false });
  const snapshot = () => walkTree(runtime.tree, runtime.run);
  const button = (label) => snapshot().nodes.find((node) => node[0] === 'button' && textOfNode(node, runtime.run) === label);
  assert.equal(button('派生 Codex 会话')[1].disabled, true);
  await flushAsync();
  const ready = button('派生 Codex 会话');
  assert.equal(ready[1].disabled, false);
  assert.ok(walkTree(ready, runtime.run).nodes.some(([tag, props]) => tag === 'svg' && props['aria-hidden'] === 'true'));
  ready[1].onClick();
  ready[1].onClick();
  assert.equal(attempts, 1);
  assert.equal(button('正在派生…')[1].disabled, true);
  assert.equal(button('正在派生…')[1]['aria-busy'], true);
  firstFork.resolve(JSON.stringify({ ok: false, error: { message: '请等当前会话结束后再派生。' } }));
  await flushAsync();
  assert.match(snapshot().texts.join(' '), /请等当前会话结束后再派生/);
  assert.deepEqual(opened, []);
  button('派生 Codex 会话')[1].onClick();
  await flushAsync();
  assert.deepEqual(opened, ['new-codex-session']);
  assert.equal(calls.filter(({ init }) => init.method === 'POST').length, 2);
});

test('Codex native fork checks current readiness and ignores a response after leaving the panel', async () => {
  for (const { forkAvailable, sessionRunning } of [
    { forkAvailable: false, sessionRunning: false }, { forkAvailable: true, sessionRunning: true },
    { forkAvailable: true, sessionRunning: false },
  ]) {
    const runtime = hookRuntime();
    const response = Promise.withResolvers();
    const { probe, calls } = probeClient(runtime.hooks, { respond(url) {
      return url.endsWith('/codex-fork') ? response.promise : JSON.stringify({ ok: true, forkAvailable });
    } });
    const opened = [];
    probe.hostServices.openSession = async (id) => { opened.push(id); };
    runtime.mount(probe.CodexTaskActivity, { sessionId: 'main', sessionRunning });
    await flushAsync();
    const button = walkTree(runtime.tree, runtime.run).nodes.find((node) => node[0] === 'button'
      && textOfNode(node, runtime.run) === '派生 Codex 会话')[1];
    assert.equal(button.disabled, !forkAvailable || sessionRunning);
    button.onClick();
    const post = calls.find(({ init }) => init.method === 'POST');
    if (button.disabled) {
      assert.equal(post, undefined);
      continue;
    }
    assert.ok(post);
    runtime.unmount();
    assert.equal(post.init.signal.aborted, true);
    response.resolve(JSON.stringify({ ok: true, sessionId: 'background-child' }));
    await flushAsync();
    assert.deepEqual(opened, []);
  }
});

test('the legacy account pool explains ordinary session workspace credit recovery for Codex', () => {
  const runtime = hookRuntime();
  const { probe } = probeClient(runtime.hooks);
  const description = (provider, enabled) => {
    runtime.mount(probe.AccountPanel, { provider, accounts: { pools: { [provider]: enabled } } });
    const view = walkTree(runtime.tree, runtime.run);
    return view.texts.find(text => text.startsWith(enabled ? '在多个账号间轮换' : '始终使用当前账号'));
  };
  assert.match(description('codex', true), /普通会话遇到工作区额度耗尽时，可切换到池中其他已登录的独立工作区/);
  assert.match(description('codex', false), /开启后，普通会话遇到工作区额度耗尽时，可切换到池中其他已登录的独立工作区/);
  assert.equal(description('claude', true), '在多个账号间轮换');
  assert.equal(description('claude', false), '始终使用当前账号');
});

test('the session limit dock reflects reset, team, and session state and submits one recovery action', async () => {
  const base = { id: 'fault-1', harness: 'codex', limitedAt: Date.now(), limitedUntil: Date.now() + 60000,
    alternatives: [{ id: 'alt', name: '工作账号' }], busy: false, held: false, resumeAtReset: false };
  async function mount(changes = {}, running = false) {
    const runtime = hookRuntime();
    const posts = [];
    const { probe, calls } = probeClient(runtime.hooks, { respond(_url, init) {
      if (init.method === 'POST') {
        const body = JSON.parse(init.body);
        posts.push(body);
        return JSON.stringify({ ok: true, limit: body.action === 'schedule' ? { ...base, resumeAtReset: body.enabled } : null });
      }
      return JSON.stringify({ ok: true, limit: { ...base, ...changes } });
    } });
    const sessionId = 'session/a';
    assert.equal(probe.TaskLimitDock({ sessionId, session: { removed: true } }), null);
    assert.equal(probe.TaskLimitDock({ sessionId, session: { sessionId: 'previous' } }), null);
    const [component, props] = probe.TaskLimitDock({ sessionId, session: { sessionId, running } });
    assert.equal(props.key, sessionId, 'stale reads and writes belong to the previous keyed component');
    runtime.mount(component, props);
    await flushAsync();
    assert.equal(calls[0].url, '/plugin/dsh-agent-deck/task-limit?sessionId=session%2Fa');
    return { runtime, posts, view: () => walkTree(runtime.tree, runtime.run) };
  }
  const first = await mount();
  assert.match(first.view().texts.join(' '), /将于 .+ 重置/);
  first.view().nodes.find(([tag]) => tag === 'input')[1].onChange({ target: { checked: true } });
  await flushAsync();
  assert.deepEqual(first.posts, [{ id: 'fault-1', action: 'schedule', enabled: true }]);
  assert.equal(first.view().nodes.find(([tag]) => tag === 'input')[1].checked, true);
  const switchAccount = first.view().nodes.find(([tag, , label]) => tag === 'button' && label === '使用「工作账号」继续')[1].onClick;
  switchAccount();
  switchAccount();
  await flushAsync();
  assert.deepEqual(first.posts.slice(1), [{ id: 'fault-1', action: 'switch', connectionId: 'alt' }]);
  assert.equal(first.runtime.tree, null);

  const unknown = await mount({ limitedUntil: null });
  assert.ok(unknown.view().texts.includes('已达到用量上限，重置时间未知'));
  assert.equal(unknown.view().nodes.some(([tag]) => tag === 'input'), false);
  unknown.view().nodes.find(([tag, props]) => tag === 'button' && props['aria-label'] === '关闭用量上限提示')[1].onClick();
  await flushAsync();
  assert.deepEqual(unknown.posts, [{ id: 'fault-1', action: 'dismiss' }]);

  const expired = await mount({ limitedUntil: Date.now() - 10 });
  assert.ok(expired.view().texts.includes('用量上限已重置'));
  assert.equal(expired.view().texts.some(text => text.includes('工作账号') || text === '重置后继续'), false);
  expired.view().nodes.find(([tag, , label]) => tag === 'button' && label === '立即继续')[1].onClick();
  await flushAsync();
  assert.deepEqual(expired.posts, [{ id: 'fault-1', action: 'continue' }]);
  assert.equal((await mount({}, true)).runtime.tree, null);
  assert.equal((await mount({ busy: true })).runtime.tree, null);
  const held = await mount({ held: true, busy: true }, true);
  assert.ok(held.view().texts.includes('立即继续'));
  assert.equal(held.view().nodes.some(([tag]) => tag === 'input'), false);

  const workspace = await mount({ limitKind: 'workspace-credits', limitedUntil: Date.now() - 10 });
  assert.match(workspace.view().texts.join(' '), /工作区额度已耗尽。可尝试切换工作区/);
  assert.doesNotMatch(workspace.view().texts.join(' '), /重置/);
  workspace.view().nodes.find(([tag, , label]) => tag === 'button' && label === '使用「工作账号」继续')[1].onClick();
  await flushAsync();
  assert.deepEqual(workspace.posts, [{ id: 'fault-1', action: 'switch', connectionId: 'alt' }]);

  const noBackup = await mount({ limitKind: 'workspace-credits', limitedUntil: null, alternatives: [] });
  assert.match(noBackup.view().texts.join(' '), /当前没有备用工作区，请登录其他独立工作区，或补充额度后手动继续/);
  assert.doesNotMatch(noBackup.view().texts.join(' '), /重置|使用「/);
  assert.equal(noBackup.view().nodes.some(([tag]) => tag === 'input'), false);
  noBackup.view().nodes.find(([tag, , label]) => tag === 'button' && label === '补充额度后继续')[1].onClick();
  await flushAsync();
  assert.deepEqual(noBackup.posts, [{ id: 'fault-1', action: 'continue' }]);
});

test('p7 live: the catalog is the discovered list, never the static one', () => {
  const { probe } = probeClient(fakeReact());
  const catalog = probe.buildModelCatalog(pickerFixture());

  // Every overview.agents row is a framework except the alias rows (GLM is a
  // Claude Code 提供方 row, never a framework of its own).
  assert.deepEqual(plain(catalog.harnesses.map((item) => item.id)), ['claude', 'codex', 'kimi']);
  assert.equal(catalog.harnessCount, 3);
  assert.deepEqual(plain(catalog.providers.map((item) => item.id)), ['glm'], 'the alias provider stays a 提供方 row');
  assert.equal(catalog.frameworkCount, 4, '3 harnesses + 1 distinct 提供方 row');
  assert.equal(catalog.harnesses.some((item) => item.aliasOf), false, 'no alias is a harness');
  assert.equal(catalog.updatedAt, 1_700_000_500_000, 'catalog timestamp comes from the discovery section');

  // Claude: live rows only — the old static ids are gone for good.
  const claude = catalog.harnesses[0];
  assert.equal(claude.live, true);
  assert.equal(claude.fetchedAt, 1_700_000_500_000);
  assert.deepEqual(plain(claude.models.map((item) => item.id)), ['default', 'opus', 'sonnet', 'haiku']);
  assert.equal(claude.models.some((item) => item.id === 'claude-opus-4-5' || item.id === 'claude-sonnet-4-5'), false);
  const opus = claude.models.find((item) => item.id === 'opus');
  assert.equal(opus.name, 'Claude Opus 5');
  assert.deepEqual(plain(opus.reasoningEfforts.map((item) => item.id)), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(opus.contextWindow, 200000);
  assert.equal(opus.effortKnown, true);
  // A live model that advertises no levels keeps an empty, *known* list.
  assert.deepEqual(plain(claude.models.find((item) => item.id === 'haiku').reasoningEfforts), []);
  assert.equal(claude.models.find((item) => item.id === 'haiku').effortKnown, true);

  // Codex: same contract, ids are the ones the CLI reported.
  assert.deepEqual(plain(catalog.harnesses[1].models.map((item) => item.id)), ['default', 'gpt-6.2-sol', 'gpt-6.2-astra']);
  assert.equal(catalog.harnesses[1].models.find((item) => item.id === 'gpt-6.2-sol').name, 'GPT-6.2-Sol');

  // A harness without a live entry falls back to the catalog default only and
  // says so; a static release list is never invented.
  const kimi = catalog.harnesses[2];
  assert.equal(kimi.live, false);
  assert.deepEqual(plain(kimi.models.map((item) => item.id)), ['default']);

  // Counts: every harness model row plus every 提供方 model row, and every
  // harness plus every distinct 提供方 row.
  assert.equal(catalog.modelCount, 4 + 3 + 1 + 1, 'harness models plus the GLM fallback row');
  assert.equal(catalog.providerCount, 1);

  // Teams come from overview.profiles and resolve names through the live rows.
  assert.deepEqual(plain(catalog.teams[0]), {
    id: 'team-1',
    name: 'Ship it',
    agent: 'codex',
    model: 'gpt-6.2-sol',
    effort: 'high',
    leadName: 'Codex',
    modelName: 'GPT-6.2-Sol',
  });
});

test('p7 live: a failed discovery keeps the default row and reports the error', () => {
  const { probe } = probeClient(fakeReact());
  const fixture = pickerFixture();
  fixture.models.agents.claude = { ok: false, fetchedAt: 1_700_000_600_000, error: 'Claude model discovery timed out', models: [] };
  const catalog = probe.buildModelCatalog(fixture);
  const claude = catalog.harnesses[0];
  assert.equal(claude.live, false);
  assert.equal(claude.error, 'Claude model discovery timed out');
  assert.deepEqual(plain(claude.models.map((item) => item.id)), ['default']);
});

test('p7 live: the picker renders the live rows and asks for them on open', async () => {
  const runtime = hookRuntime();
  const { probe, calls, storage } = probeClient(runtime.hooks);
  storage.set('ah:recent-models', JSON.stringify([{ agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' }]));
  let refreshes = 0;
  const data = pickerFixture();
  // Claude is still undiscovered: the picker must ask the host.
  data.models.agents.claude = undefined;
  const selected = [];
  const runPlain = runtime.run;
  const tree = runtime.mount((props) => probe.ModelPicker(props), {
    data,
    initial: { agent: 'claude', model: 'opus', effort: null },
    onSelect: (value) => selected.push(value),
    onClose: () => selected.push('close'),
    onRefresh: async () => { refreshes += 1; },
  });
  await flushAsync();

  const discover = calls.filter((call) => String(call.url).endsWith('/models/discover'));
  // One request for the seeded harness and one for the 提供方 row of the fixture
  // (GLM has no live entry yet): the group reads itself, bounded to two lanes.
  assert.equal(discover.length, 2, 'harness and provider discovery');
  const bodyOf = (call) => plain(JSON.parse(call.init.body));
  const harnessCall = discover.find((call) => bodyOf(call).agent_id === 'claude');
  assert.ok(harnessCall, 'the seeded harness is asked for');
  assert.equal(harnessCall.init.method, 'POST');
  assert.deepEqual(bodyOf(harnessCall), { agent_id: 'claude', force: false });
  assert.deepEqual(bodyOf(discover.find((call) => bodyOf(call).provider_id === 'glm')),
    { provider_id: 'glm', force: false }, 'the provider row is asked for by provider_id');
  assert.equal(refreshes, 2, 'the overview reloads after each discovery');

  // Without live data the pane states it and offers a refresh instead of a fake list.
  const { nodes, texts } = walkTree(tree, runPlain);
  assert.ok(texts.join(' ').includes('还没有读取到实时模型'));
  const reload = nodes.find((node) => classesOfNode(node).includes('ah-link-btn'));
  assert.ok(reload, 'refresh/retry control');
  reload[1].onClick();
  await flushAsync();
  const forced = calls.filter((call) => String(call.url).endsWith('/models/discover')).at(-1);
  assert.deepEqual(plain(JSON.parse(forced.init.body)), { agent_id: 'claude', force: true });
});

test('p7 live: labels, live counts, model rows and effort follow the model', async () => {
  const { probe, storage } = probeClient(fakeReact());
  storage.set('ah:recent-models', JSON.stringify([{ agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' }]));
  const selected = [];
  const runPlain = (component, props) => component(props);
  const tree = probe.ModelPicker({
    data: pickerFixture(),
    initial: { agent: 'claude', model: 'opus', effort: null },
    onSelect: (value) => selected.push(value),
    onClose: () => selected.push('close'),
    onRefresh: async () => {},
  });
  const { nodes, texts } = walkTree(tree, runPlain);
  const text = texts.join(' | ');

  // '需配置' belongs to the settings rows, not to the rail: an uninstalled
  // harness has no rail row at all (model-picker.ts groups()).
  for (const label of ['最近使用', '团队', '智能体框架', '推理强度', '已安装']) {
    assert.ok(source.includes(label), `missing picker label ${label}`);
    assert.ok(text.includes(label), `rendered ${label}`);
  }
  assert.ok(source.includes('需配置'), 'the label stays on the settings surfaces');

  // Counts follow the rail: 4 Claude + 3 Codex + the GLM 提供方 row, over the
  // two installed harnesses and that row. Kimi is not installed, so it is not counted.
  const input = nodes.find((node) => node[0] === 'input' && classesOfNode(node).includes('ah-picker-search-input'));
  assert.match(input[1].placeholder, /^搜索 8 个模型、3 个框架…$/);
  const counters = nodes.filter((node) => classesOfNode(node).includes('ah-picker-side-count'));
  assert.deepEqual(counters.map((node) => node[2]), ['1', '1'], 'recent count and Teams count');

  const harnessText = nodes
    .filter((node) => classesOfNode(node).includes('ah-picker-harness'))
    .map((node) => textOfNode(node, runPlain));
  assert.equal(harnessText.length, 2, 'the two installed frameworks: the GLM alias is a 提供方 row, Kimi is not installed');
  assert.equal(harnessText.some((value) => value.includes('GLM Coding Plan')), false, 'no alias framework row');
  assert.ok(harnessText.some((value) => value.includes('Claude Code') && value.includes('已安装')));
  assert.equal(harnessText.some((value) => value.includes('Kimi Code')), false, 'an uninstalled harness stays out of the rail');

  // Right column: live rows, a plain 默认, the reported context window and a live timestamp.
  assert.equal(text.includes('默认 · '), false, 'no listed model is claimed to be the CLI default');
  const defaultRow = nodes.find((node) => classesOfNode(node).includes('ah-picker-model') && node[1].key === 'default');
  assert.ok(defaultRow, 'the default row');
  assert.ok(textOfNode(defaultRow, runPlain).includes('默认'));
  assert.match(defaultRow[1].title, /使用 CLI 自己选定的模型/);
  assert.ok(text.includes('Claude Opus 5') && text.includes('Claude Sonnet 5'));
  assert.ok(text.includes('200K'), 'the context window the CLI reported is the Opus row meta');
  assert.ok(text.includes('实时模型'), 'live state is stated');
  const current = nodes.find((node) => classesOfNode(node).includes('ah-picker-model') && classesOfNode(node).includes('is-active'));
  assert.ok(current, 'current model row');
  assert.ok(textOfNode(current, runPlain).includes('Claude Opus 5'));

  // The rail marks the harness the saved selection uses, whoever is being viewed.
  const railRows = nodes.filter((node) => classesOfNode(node).includes('ah-picker-harness'));
  assert.deepEqual(railRows.map((node) => node[1].className), ['ah-picker-harness is-active has-current', 'ah-picker-harness']);
  assert.deepEqual(railRows.map((node) => node[1]['aria-selected']), [true, false]);

  // Effort row = exactly the levels the selected model reported.
  const effortOptions = () => nodes.filter((node) => classesOfNode(node).includes('ah-picker-effort-option'));
  assert.equal(effortOptions().length, 6, 'default/低/中/高/极高/最高 for Opus');
  assert.ok(effortOptions().every((node) => node[1].disabled === false));

  // Selecting a model reports {agent, providerId, model, effort} and persists it.
  const pick = nodes.find((node) => classesOfNode(node).includes('ah-picker-model') && textOfNode(node, runPlain).includes('Claude Sonnet 5'));
  assert.ok(pick, 'model row to select');
  pick[1].onClick();
  assert.deepEqual(plain(selected[0]), { agent: 'claude', providerId: null, model: 'sonnet', effort: null });
  assert.equal(selected[1], 'close', 'selection closes the picker');
  assert.deepEqual(JSON.parse(storage.get('ah:recent-models'))[0], { agent: 'claude', providerId: null, model: 'sonnet', effort: null });

  // A model that reports no levels only offers 默认 and never fakes a flag.
  const haikuSelected = [];
  const haikuTree = probe.ModelPicker({
    data: pickerFixture(),
    initial: { agent: 'claude', model: 'haiku', effort: 'high' },
    onSelect: (value) => haikuSelected.push(value),
    onClose: () => {},
    onRefresh: async () => {},
  });
  const haikuView = walkTree(haikuTree, runPlain);
  const haikuOptions = haikuView.nodes.filter((node) => classesOfNode(node).includes('ah-picker-effort-option'));
  assert.equal(haikuOptions.length, 1, 'only 默认 remains');
  assert.ok(haikuView.texts.join(' ').includes('当前模型不提供推理强度'));
  const haikuRow = haikuView.nodes.find((node) => classesOfNode(node).includes('ah-picker-model')
    && textOfNode(node, runPlain).includes('Claude Haiku 5.5')
    && !textOfNode(node, runPlain).includes('默认 · '));
  haikuRow[1].onClick();
  assert.deepEqual(plain(haikuSelected[0]), { agent: 'claude', providerId: null, model: 'haiku', effort: null }, 'an unsupported level is dropped');

  // A harness with no live metadata and no effort adapter stays disabled.
  const kimi = [];
  const kimiTree = probe.ModelPicker({
    data: pickerFixture(),
    initial: { agent: 'kimi', model: 'default', effort: null },
    onSelect: (value) => kimi.push(value),
    onClose: () => {},
    onRefresh: async () => {},
  });
  const kimiView = walkTree(kimiTree, runPlain);
  const kimiOptions = kimiView.nodes.filter((node) => classesOfNode(node).includes('ah-picker-effort-option'));
  assert.ok(kimiOptions.every((node) => node[1].disabled === true), 'effort disabled for detect-only adapters');
  assert.ok(kimiView.texts.join(' ').includes('当前模型不提供推理强度'));

  // Styling invariants are unchanged.
  const css = cssSource();
  for (const className of ['ah-picker', 'ah-picker-search', 'ah-picker-search-input', 'ah-picker-body', 'ah-picker-side', 'ah-picker-live', 'ah-picker-harness', 'ah-picker-main', 'ah-picker-model', 'ah-picker-effort', 'ah-picker-effort-option', 'ah-picker-live-error']) {
    assert.match(css, new RegExp(`\\.${className}[{,.: >]`), `missing css .${className}`);
  }
  const pickerCss = css.slice(css.indexOf('.ah-picker-overlay{'), css.indexOf('@media (max-width:640px){'));
  assert.doesNotMatch(withoutMasks(pickerCss), /gradient/, 'no colour gradients in the picker');
});

test('p7 picker P1: flat glass, one inset list and 28px rows', () => {
  const css = cssSource();
  const rule = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return css.match(new RegExp(`(?:^|\\n)${escaped}\\{([^}]+)\\}`))?.[1] ?? '';
  };

  // The shell is PandaCode's flat glass: card radius, hairline, one .72 fill,
  // 26/1.45 blur and two soft shadows. No inset top/left highlight survives.
  const picker = rule('.ah-picker');
  assert.match(picker, /border-radius:var\(--ah-ds-radius-card\)/, 'the picker uses the card radius');
  assert.match(picker, /border:1px solid var\(--ah-ds-border\)/, 'the 16% edge becomes a hairline');
  assert.match(picker, /background:var\(--ah-picker-glass\)/, 'one translucent fill');
  assert.match(picker, /backdrop-filter:blur\(26px\) saturate\(1\.45\)/, 'the reference blur');
  assert.match(picker, /box-shadow:0 18px 48px -12px var\(--ah-picker-shadow-deep\),0 4px 12px -5px var\(--ah-picker-shadow-near\)/);
  assert.doesNotMatch(picker, /inset 0|inset 1px|glint/, 'no glint on the shell');
  assert.match(css, /--ah-picker-glass:rgb\(255 254 250 \/ \.72\)/);
  assert.match(css, /body\[data-ds-dark-theme\] \.ah-picker\{[^}]*--ah-picker-glass:rgb\(34 34 34 \/ \.72\)/);

  // Anchored only repositions the shared material: its inline width and height
  // stay with pickerPlacement, and its inner controls take neutral steps.
  const anchored = rule('.ah-picker.is-anchored');
  assert.match(anchored, /position:fixed/);
  assert.match(anchored, /--ah-picker-edge:var\(--ah-ds-border\)/);
  assert.match(anchored, /--ah-picker-well:var\(--ah-ds-fill\)/);
  assert.doesNotMatch(anchored, /(?:background|border-radius|border-color|backdrop-filter|box-shadow|glint)/,
    'the anchored panel does not restate the material');
  assert.doesNotMatch(css, /--ah-picker-glint|rgb\(237 243 250|rgb\(66 94 129|rgb\(23 35 50|rgb\(192 215 244/,
    'the old blue-grey glass and glints are gone');

  // One bare 38px search line; the 30px input keeps its click target.
  const search = rule('.ah-picker-search');
  assert.match(search, /height:38px/);
  assert.match(search, /padding:0 14px/);
  assert.doesNotMatch(search, /border-bottom/, 'the search line has no hard divider');
  assert.match(rule('.ah-picker-search-input'), /height:30px/);
  assert.match(rule('.ah-picker.is-anchored .ah-picker-search-input'), /height:30px/);

  // A 160px bare rail and a 6px gutter: the list is the only inset panel.
  const body = rule('.ah-picker-body');
  assert.match(body, /grid-template-columns:160px minmax\(0,1fr\)/);
  assert.match(body, /gap:6px/);
  assert.match(body, /padding:0 6px 6px/);
  assert.doesNotMatch(rule('.ah-picker-side'), /border-right|background/, 'the rail is bare glass');

  const list = rule('.ah-picker-main');
  assert.match(list, /border:1px solid var\(--ah-ds-border\)/);
  assert.match(list, /border-radius:var\(--ah-ds-radius-inner\)/);
  assert.match(list, /background:var\(--ah-ds-card-inner\)/);
  assert.match(list, /box-shadow:var\(--ah-ds-shadow-card\)/);
  assert.doesNotMatch(css, /\.ah-picker\.is-anchored \.ah-picker-main\{[^}]*(?:background:transparent|border:0|border-radius:0|box-shadow:none)/,
    'the anchored list keeps its inset panel');

  // Every picker row is one 28px line (the reference row); the anchored panel no
  // longer opts back up to 32/34/37px.
  for (const selector of ['.ah-picker-side-item', '.ah-picker-harness', '.ah-picker-model']) {
    assert.match(rule(selector), /min-height:28px/, `${selector} is one 28px line`);
  }
  assert.match(rule('.ah-picker-harness'), /gap:8px/);
  assert.match(rule('.ah-picker-model'), /gap:8px/);
  assert.doesNotMatch(css, /\.ah-picker\.is-anchored \.ah-picker-(?:side-item|harness|model)\{[^}]*min-height:(?:3[0-9]|2[0-7])px/,
    'no anchored row override below or above 28px');
  assert.doesNotMatch(css, /\.ah-picker-scopes \.ah-picker-side-item\{min-height:26px\}/);

  // The active model is the reference's quiet fill-hover + medium weight, and
  // the id subline steps up to the 12.5px chip size in muted ink.
  const active = rule('.ah-picker-model.is-active');
  assert.match(active, /background:var\(--ah-ds-fill-hover\)/);
  assert.match(active, /font-weight:500/);
  assert.doesNotMatch(css, /\.ah-picker\.is-anchored \.ah-picker-model\.is-active\{/, 'anchored inherits the quiet active fill');
  assert.match(rule('.ah-picker-model-id'), /color:var\(--ah-muted\)/);
  assert.match(rule('.ah-picker-model-id'), /font-size:var\(--ah-ds-text-chip\)/);
  assert.match(rule('.ah-picker-effort-option'), /min-height:24px/);
  assert.match(rule('.ah-picker-effort-option'), /font-size:var\(--ah-ds-text-chip\)/);
  assert.match(rule('.ah-picker-empty'), /color:var\(--ah-muted\)/);
  assert.match(rule('.ah-picker-empty'), /font-size:var\(--ah-ds-text-chip\)/);
  assert.match(rule('.ah-picker-error'), /color:var\(--ah-danger-ink\)/);
  assert.match(rule('.ah-picker-error'), /font-size:var\(--ah-ds-text-chip\)/);
});

test('p1 flat glass: .ah-pop uses the picker material without moving any box', () => {
  const css = cssSource();
  const rule = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return css.match(new RegExp(`(?:^|\\n)${escaped}\\{([^}]+)\\}`))?.[1] ?? '';
  };
  const light = rule('.ah-root');
  const dark = rule('body[data-ds-dark-theme] .ah-root');
  assert.match(light, /--ah-ds-glass:rgb\(255 254 250 \/ \.72\)/, 'light .72 fill');
  assert.match(dark, /--ah-ds-glass:rgb\(34 34 34 \/ \.72\)/, 'dark .72 fill');
  assert.match(light, /--ah-ds-shadow-deep:rgb\(24 21 10 \/ \.3\)/);
  assert.match(light, /--ah-ds-shadow-near:rgb\(24 21 10 \/ \.1\)/);
  assert.match(dark, /--ah-ds-shadow-deep:rgb\(0 0 0 \/ \.6\)/);
  assert.match(dark, /--ah-ds-shadow-near:rgb\(0 0 0 \/ \.32\)/);

  const pop = rule('.ah-pop');
  assert.match(pop, /background:var\(--ah-ds-glass\)/, 'one .72 fill');
  assert.match(pop, /border:1px solid var\(--ah-ds-border\)/, 'a 8%/hairline border token');
  assert.match(pop, /border-radius:var\(--ah-ds-radius-card\)/, 'the 16px card radius');
  assert.match(pop, /backdrop-filter:blur\(26px\) saturate\(1\.45\)/, 'the reference blur');
  assert.match(pop, /box-shadow:0 18px 48px -12px var\(--ah-ds-shadow-deep\),0 4px 12px -5px var\(--ah-ds-shadow-near\)/,
    'the deep/near shadow pair');
  assert.doesNotMatch(pop, /inset|glint/, 'no inset top/left highlight');
  // Geometry is the old contract, not part of this material pass.
  assert.match(pop, /position:fixed/);
  assert.match(pop, /width:min\(460px,calc\(100vw - 24px\)\)/);
  assert.match(pop, /max-height:calc\(100vh - 32px\)/);
  assert.match(pop, /padding:14px 16px 12px/);

  // The scoped popovers only add structure/placement now; they no longer
  // restate the bright glass, its gradients, its rounded shells or its glints.
  const scoped = [
    '.ah-team-orchestrator.ah-pop', '.ah-progress.ah-pop', '.ah-mood.ah-pop', '.ah-changes.ah-pop',
    '.ah-recipes.ah-pop', '.ah-thread-find.ah-pop', '.ah-project-search.ah-pop', '.ah-skill-inventory.ah-pop',
    '.ah-local-services.ah-pop', '.ah-active-sessions-panel.ah-pop', '.ah-export.ah-pop', '.ah-import.ah-pop',
    '.ah-token-saver.ah-pop',
  ];
  for (const selector of scoped) {
    const body = rule(selector);
    assert.doesNotMatch(body, /inset 0|inset 1px|gradient|--ah-glass\b|--ah-line-2|border-radius:(?:18|20|22)px/,
      `${selector} inherits the shared flat material`);
  }
  const popRules = css.match(/\.ah-[\w-]+\.ah-pop\{[^}]*\}/g) ?? [];
  assert.ok(popRules.length >= scoped.length, 'found the scoped popover rules');
  for (const body of popRules) assert.doesNotMatch(body, /inset (?:0|1px)|gradient|glint/, 'no .ah-pop restates a glint or gradient');
});

test('p7 picker P2: hairline focus on the search, one quiet active fill', () => {
  const css = cssSource();
  const rule = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return css.match(new RegExp(`(?:^|\\n)${escaped}\\{([^}]+)\\}`))?.[1] ?? '';
  };

  // The picker autofocuses its search, so :focus-visible matches on the first
  // frame. Both layouts answer with one 1px hairline at the field edge (WCAG
  // 2.4.7), never the 2px accent outline of a form control.
  assert.match(rule('.ah-picker-search-input'), /outline:none/);
  const searchFocus = rule('.ah-picker-search-input:focus-visible');
  assert.match(searchFocus, /outline:none/, 'the browser ring is off');
  assert.match(searchFocus, /box-shadow:inset 0 0 0 1px var\(--ah-ds-border-strong\)/, 'one 1px inset hairline remains');
  assert.match(searchFocus, /border-radius:7px/);
  assert.doesNotMatch(searchFocus, /outline:2px|--ah-accent/, 'no accent box around the bare search line');
  const anchoredFocus = rule('.ah-picker.is-anchored .ah-picker-search-input:focus-visible');
  assert.match(anchoredFocus, /box-shadow:inset 0 0 0 1px var\(--ah-ds-border-strong\)/, 'the anchored well uses the same mark');
  assert.doesNotMatch(anchoredFocus, /outline:2px|--ah-accent/);
  assert.doesNotMatch(css, /\.ah-picker\.is-anchored \.ah-picker-query:focus-within\{/, 'the well draws no focus ring of its own');
  assert.doesNotMatch(css, /\.ah-picker\.is-anchored \.ah-picker-search-input:focus\{/, 'no second focus rule dims the hairline');

  // 38px line, 30px field, both centred: 4px above and below.
  assert.match(rule('.ah-picker-search'), /height:38px/);
  assert.match(rule('.ah-picker-search'), /align-items:center/);
  assert.match(rule('.ah-picker-search-input'), /height:30px/);
  assert.match(rule('.ah-picker.is-anchored .ah-picker-search-input'), /height:30px/);

  // The rail's selected row speaks the model row's language: fill-hover, 500,
  // text ink. Counts and installed/state colours stay as they were.
  for (const selector of ['.ah-picker-side-item.is-active', '.ah-picker-harness.is-active']) {
    const active = rule(selector);
    assert.match(active, /background:var\(--ah-ds-fill-hover\)/, `${selector} uses the quiet fill`);
    assert.match(active, /color:var\(--ah-text\)/, `${selector} keeps the text ink`);
    assert.match(active, /font-weight:500/, `${selector} is medium like the model row`);
    assert.doesNotMatch(active, /--ah-accent|--ah-accent-soft/, `${selector} is not an accent chip`);
  }
  assert.match(rule('.ah-picker-model.is-active'), /background:var\(--ah-ds-fill-hover\)/);
  assert.match(rule('.ah-picker-model.is-active'), /font-weight:500/);
  assert.doesNotMatch(css, /\.ah-picker\.is-anchored \.ah-picker-(?:side-item|harness)\.is-active\{/, 'anchored inherits the quiet active fill');
  assert.match(rule('.ah-picker-side-count'), /color:var\(--ah-faint\)/, 'the count chip keeps its own tone');
  assert.match(css, /\.ah-picker-harness-state\{/, 'the installed state stays');

  // The effort thumb carries its raised fill; keyboard focus on it is a 1px
  // insidering, not the 2px accent ring the rows use.
  const effortFocus = rule('.ah-picker-effort-option:focus-visible');
  assert.match(effortFocus, /outline:1px solid var\(--ah-ds-border-strong\)/);
  assert.match(effortFocus, /outline-offset:-1px/);
  assert.doesNotMatch(effortFocus, /outline:2px|--ah-accent/);
  assert.match(css, /\.ah-picker\.is-anchored \.ah-picker-model:focus-visible,\.ah-picker\.is-anchored \.ah-picker-side button:focus-visible\{outline:2px solid var\(--ah-accent\)/,
    'rows keep their 2px keyboard ring');
  assert.doesNotMatch(css, /\.ah-picker\.is-anchored[^{]*\.ah-picker-effort-option:focus-visible[^{]*\{[^}]*outline:2px/,
    'the effort thumb is not ringed at 2px');

  // Anchored footer: no stray divider and no 8px of padding between the inset
  // list's bottom and the effort strip; the track sits 6px under the card.
  const effortFooter = rule('.ah-picker.is-anchored .ah-picker-effort');
  assert.match(effortFooter, /border-top:0/, 'the footer does not draw a divider under the list');
  assert.match(effortFooter, /padding:0 12px 8px/, 'the track starts at the footer edge');
  assert.match(effortFooter, /min-height:38px/);
  assert.match(rule('.ah-picker-effort'), /border-top:1px solid var\(--ah-line\)/, 'the centred picker keeps its footer line');
});

test('p7 picker: FrameworkTab opens it, searches and posts defaults with the effort', async () => {
  const runtime = hookRuntime();
  const { probe, calls, storage } = probeClient(runtime.hooks);
  storage.set('ah:recent-models', JSON.stringify([{ agent: 'claude', model: 'sonnet', effort: 'low' }]));
  const overview = {
    data: pickerFixture(),
    reload: async () => { calls.push({ url: 'reload' }); },
  };
  runtime.mount(probe.FrameworkTab, { overview });
  const snapshot = () => walkTree(runtime.tree, runtime.run);
  const byClass = (nodes, name) => nodes.filter((node) => classesOfNode(node).includes(name));
  const posts = () => calls.filter((call) => call && String(call.url).endsWith('/defaults'));

  let view = snapshot();
  let buttons = byClass(view.nodes, 'ah-pick-button');
  assert.equal(buttons.length, 2, 'Default agent and Default model are buttons now');
  assert.ok(textOfNode(buttons[0], runtime.run).includes('Claude Code'));
  assert.ok(textOfNode(buttons[1], runtime.run).includes('Claude Opus 5'));

  buttons[0][1].onClick();
  view = snapshot();
  assert.equal(byClass(view.nodes, 'ah-picker').length, 1, 'picker opened');
  const search = view.nodes.find((node) => node[0] === 'input' && classesOfNode(node).includes('ah-picker-search-input'));
  assert.match(search[1].placeholder, /^搜索 8 个模型、3 个框架…$/);

  // A recent row applies the stored selection and its effort.
  const recentItem = byClass(view.nodes, 'ah-picker-side-item').find((node) => textOfNode(node, runtime.run).includes('最近使用'));
  recentItem[1].onClick();
  view = snapshot();
  const recentRow = byClass(view.nodes, 'ah-picker-model').find((node) => textOfNode(node, runtime.run).includes('Claude Sonnet 5'));
  assert.ok(recentRow, 'recent selection rendered');
  assert.ok(textOfNode(recentRow, runtime.run).includes('低'), 'recent keeps the effort label');
  recentRow[1].onClick();
  await flushAsync();

  assert.equal(posts().length, 1, 'recent selection posts defaults');
  assert.equal(posts()[0].init.method, 'POST');
  assert.deepEqual(plain(JSON.parse(posts()[0].init.body)), {
    agent: 'claude',
    providerId: null,
    model: 'sonnet',
    effort: 'low',
  });
  assert.ok(calls.some((call) => call.url === 'reload'), 'defaults reload the overview');
  assert.equal(byClass(snapshot().nodes, 'ah-picker').length, 0, 'picker closed after select');

  // Reopen and search: harness names and live model ids both filter.
  calls.length = 0;
  buttons = byClass(snapshot().nodes, 'ah-pick-button');
  buttons[0][1].onClick();
  view = snapshot();
  const input = view.nodes.find((node) => node[0] === 'input' && classesOfNode(node).includes('ah-picker-search-input'));
  input[1].onChange({ target: { value: 'gpt-6.2-astra' } });
  view = snapshot();
  let main = byClass(view.nodes, 'ah-picker-main')[0];
  let mainText = textOfNode(main, runtime.run);
  assert.ok(mainText.includes('Codex') && mainText.includes('GPT-6.2-Astra'), 'live model-id search');
  assert.ok(!mainText.includes('Claude Opus'), 'other harnesses are filtered out');
  // An uninstalled harness is not searched (it is not listed either): a listed
  // harness's name keeps that harness.
  input[1].onChange({ target: { value: 'codex' } });
  view = snapshot();
  main = byClass(view.nodes, 'ah-picker-main')[0];
  mainText = textOfNode(main, runtime.run);
  assert.ok(mainText.includes('GPT-6.2-Sol'), 'harness-name search keeps that harness');

  // Clear the query, pick Codex, raise effort to 高 and select a live model.
  input[1].onChange({ target: { value: '' } });
  view = snapshot();
  const codexHarness = byClass(view.nodes, 'ah-picker-harness').find((node) => textOfNode(node, runtime.run).includes('Codex'));
  codexHarness[1].onClick();
  view = snapshot();
  let effortButtons = byClass(view.nodes, 'ah-picker-effort-option');
  assert.ok(effortButtons.every((node) => node[1].disabled === false), 'Codex reports effort levels');
  const high = effortButtons.find((node) => textOfNode(node, runtime.run) === '高');
  assert.ok(high, '高 effort option');
  high[1].onClick();
  view = snapshot();
  const latest = byClass(view.nodes, 'ah-picker-model')
    .find((node) => textOfNode(node, runtime.run).includes('GPT-6.2-Astra'));
  assert.ok(latest, 'live model row');
  latest[1].onClick();
  await flushAsync();
  assert.equal(posts().length, 1, 'selection posts the new defaults');
  assert.deepEqual(plain(JSON.parse(posts()[0].init.body)), {
    agent: 'codex',
    providerId: null,
    model: 'gpt-6.2-astra',
    effort: 'high',
  });
  assert.ok(calls.some((call) => call.url === 'reload'));
  assert.deepEqual(JSON.parse(storage.get('ah:recent-models'))[0], { agent: 'codex', providerId: null, model: 'gpt-6.2-astra', effort: 'high' });

  // Outside click closes the modal.
  buttons = byClass(snapshot().nodes, 'ah-pick-button');
  buttons[1][1].onClick();
  view = snapshot();
  const overlay = byClass(view.nodes, 'ah-picker-overlay')[0];
  overlay[1].onClick({ target: overlay, currentTarget: overlay });
  assert.equal(byClass(snapshot().nodes, 'ah-picker').length, 0, 'outside click closes');

  // The Teams panel lists profiles; selecting one applies the lead triple.
  buttons = byClass(snapshot().nodes, 'ah-pick-button');
  buttons[0][1].onClick();
  view = snapshot();
  const teamsItem = byClass(view.nodes, 'ah-picker-side-item').find((node) => textOfNode(node, runtime.run).includes('团队'));
  teamsItem[1].onClick();
  view = snapshot();
  const teamRow = byClass(view.nodes, 'ah-picker-model').find((node) => textOfNode(node, runtime.run).includes('Ship it'));
  assert.ok(teamRow, 'team row rendered');
  assert.ok(textOfNode(teamRow, runtime.run).includes('Codex'), 'team shows the lead harness');
  assert.ok(textOfNode(teamRow, runtime.run).includes('GPT-6.2-Sol'), 'and the live lead model name');
  teamRow[1].onClick();
  await flushAsync();
  assert.deepEqual(plain(JSON.parse(posts().at(-1).init.body)), {
    agent: 'codex',
    providerId: null,
    model: 'gpt-6.2-sol',
    effort: 'high',
  });
  assert.equal(byClass(snapshot().nodes, 'ah-picker').length, 0, 'team selection closes the picker');

  assert.equal(source.match(/setInterval\(/g)?.length, 1);
});


test('p7 picker: Architect & workers picks lead and worker models with effort', async () => {
  const runtime = hookRuntime();
  const { probe, calls, storage } = probeClient(runtime.hooks);
  storage.set('ah:recent-models', JSON.stringify([{ agent: 'kimi', model: 'default', effort: null }]));
  const fixture = pickerFixture();
  const data = {
    ...fixture,
    activeProfileId: 'team-1',
    profiles: [{
      ...fixture.profiles[0],
      workers: [{ id: 'worker-1', name: 'Worker One', provider: 'claude', model: 'opus', effort: null, enabled: true }],
    }],
  };
  runtime.mount(probe.TeamModal, { overview: data, onClose: () => {}, onSaved: () => {} });
  const snapshot = () => walkTree(runtime.tree, runtime.run);
  const byClass = (nodes, name) => nodes.filter((node) => classesOfNode(node).includes(name));
  const puts = () => calls.filter((call) => String(call?.url).endsWith('/profiles'));
  const architectRow = () => byClass(snapshot().nodes, 'ah-architect')[0];

  let view = snapshot();
  assert.ok(textOfNode(architectRow(), runtime.run).includes('Codex'));
  assert.ok(textOfNode(architectRow(), runtime.run).includes('GPT-6.2-Sol'));
  assert.ok(textOfNode(byClass(view.nodes, 'ah-mode-line')[0], runtime.run).includes('外部 CLI 规划'));

  architectRow()[1].onClick();
  view = snapshot();
  assert.equal(byClass(view.nodes, 'ah-picker').length, 1, 'lead picker opened');
  const search = view.nodes.find((node) => node[0] === 'input' && classesOfNode(node).includes('ah-picker-search-input'));
  assert.match(search[1].placeholder, /^搜索 8 个模型、3 个框架…$/, 'the lead picker counts the listed harnesses and 提供方 rows');
  // Switch the lead to Claude, then raise effort and pick a live Claude model.
  byClass(view.nodes, 'ah-picker-harness').find((node) => textOfNode(node, runtime.run).includes('Claude Code'))[1].onClick();
  view = snapshot();
  byClass(view.nodes, 'ah-picker-effort-option').find((node) => textOfNode(node, runtime.run) === '高')[1].onClick();
  view = snapshot();
  const leadPick = byClass(view.nodes, 'ah-picker-model').find((node) => textOfNode(node, runtime.run).includes('Claude Sonnet 5'));
  leadPick[1].onClick();
  await flushAsync();
  // The popover saves the whole setup: selecting only edits the draft.
  byClass(snapshot().nodes, 'ah-modal')[0][1].onSubmit({ preventDefault: () => {} });
  await flushAsync();
  assert.ok(puts().length >= 1, 'saving PUTs the profile');
  const savedLead = JSON.parse(puts()[0].init.body);
  const savedProfile = savedLead.profiles.find((profile) => profile.id === 'team-1');
  assert.deepEqual(plain(savedProfile.architect), { mode: 'cli', agent: 'claude', providerId: null, model: 'sonnet', effort: 'high' });

  // A worker row opens the picker over runnable team agents and stores effort.
  view = snapshot();
  const workerButton = byClass(view.nodes, 'ah-worker-model-btn')[0];
  assert.ok(textOfNode(workerButton, runtime.run).includes('Claude Code'), 'worker row shows the harness');
  workerButton[1].onClick();
  view = snapshot();
  assert.equal(byClass(view.nodes, 'ah-picker').length, 1, 'worker picker opened');
  const harnessNames = byClass(view.nodes, 'ah-picker-harness').map((node) => textOfNode(node, runtime.run));
  assert.ok(harnessNames.some((value) => value.includes('Codex')), 'Codex is a runnable team agent');
  assert.equal(harnessNames.some((value) => value.includes('Kimi Code')), false, 'detect-only harnesses are filtered out');
  const medium = byClass(view.nodes, 'ah-picker-effort-option').find((node) => textOfNode(node, runtime.run) === '中');
  medium[1].onClick();
  view = snapshot();
  const workerPick = byClass(view.nodes, 'ah-picker-model')
    .find((node) => textOfNode(node, runtime.run).includes('Claude Opus 5')
      && !textOfNode(node, runtime.run).includes('默认 · '));
  workerPick[1].onClick();
  await flushAsync();
  byClass(snapshot().nodes, 'ah-modal')[0][1].onSubmit({ preventDefault: () => {} });
  await flushAsync();
  const savedWorkers = JSON.parse(puts().at(-1).init.body).profiles.find((profile) => profile.id === 'team-1').workers;
  assert.deepEqual(plain(savedWorkers.find((worker) => worker.id === 'worker-1')), {
    id: 'worker-1',
    name: 'Worker One',
    provider: 'claude',
    providerId: null,
    model: 'opus',
    effort: 'medium',
    enabled: true,
  });

  // A detect-only recent entry can never be saved into a worker row.
  storage.set('ah:recent-models', JSON.stringify([{ agent: 'kimi', model: 'default', effort: null }]));
  view = snapshot();
  byClass(view.nodes, 'ah-worker-model-btn')[0][1].onClick();
  view = snapshot();
  byClass(view.nodes, 'ah-picker-side-item')
    .find((node) => textOfNode(node, runtime.run).includes('最近使用'))[1].onClick();
  view = snapshot();
  const blocked = byClass(view.nodes, 'ah-picker-model')
    .find((node) => textOfNode(node, runtime.run).includes('Kimi Code'));
  if (blocked) {
    assert.equal(blocked[1].disabled, true, 'detect-only recent row is disabled');
  }
  const overlay = byClass(view.nodes, 'ah-picker-overlay')[0];
  overlay[1].onClick({ target: overlay, currentTarget: overlay });
  assert.equal(byClass(snapshot().nodes, 'ah-picker').length, 0, 'the picker closes before the modal');
});

test('p7 picker: board Add task picks the model and posts agent/model/effort', async () => {
  const runtime = hookRuntime();
  const { probe, calls } = probeClient(runtime.hooks);
  const data = {
    ...pickerFixture(),
    host: { cwd: '' },
    tasks: [],
    workers: [],
    worktrees: [],
    pendingApprovals: 0,
  };
  runtime.mount(probe.ProjectBoard, { overview: { data, reload: async () => {} }, onClose: () => {} });
  const snapshot = () => walkTree(runtime.tree, runtime.run);
  const byClass = (nodes, name) => nodes.filter((node) => classesOfNode(node).includes(name));

  let view = snapshot();
  const add = byClass(view.nodes, 'ah-btn-primary').find((node) => textOfNode(node, runtime.run).includes('添加任务'));
  add[1].onClick();
  view = snapshot();
  assert.equal(byClass(view.nodes, 'ah-board-dialog').length, 1, 'add dialog opened');

  const title = view.nodes.find((node) => node[0] === 'input' && node[1]?.className === 'ah-input');
  title[1].onChange({ target: { value: 'Ship the picker' } });
  view = snapshot();

  const agentPick = byClass(view.nodes, 'ah-board-agent-pick')[0];
  assert.ok(agentPick, 'agent/model button replaces the select');
  assert.equal(byClass(view.nodes, 'ah-select').length, 2, 'approval and worktree selects stay');
  const agentTextDefault = textOfNode(agentPick, runtime.run);
  assert.ok(agentTextDefault.includes('Claude Code') && agentTextDefault.includes('Claude Opus 5'));

  agentPick[1].onClick();
  view = snapshot();
  assert.equal(byClass(view.nodes, 'ah-picker').length, 1, 'board picker opened');
  const codexHarness = byClass(view.nodes, 'ah-picker-harness').find((node) => textOfNode(node, runtime.run).includes('Codex'));
  codexHarness[1].onClick();
  view = snapshot();
  const highEffort = byClass(view.nodes, 'ah-picker-effort-option').find((node) => textOfNode(node, runtime.run) === '高');
  highEffort[1].onClick();
  view = snapshot();
  const codexAstra = byClass(view.nodes, 'ah-picker-model').find((node) => textOfNode(node, runtime.run).includes('GPT-6.2-Astra'));
  codexAstra[1].onClick();
  view = snapshot();
  assert.equal(byClass(view.nodes, 'ah-picker').length, 0, 'selection closes the picker');
  const agentText = textOfNode(byClass(view.nodes, 'ah-board-agent-pick')[0], runtime.run);
  assert.ok(agentText.includes('Codex') && agentText.includes('GPT-6.2-Astra'), 'row shows agent · model');

  byClass(view.nodes, 'ah-board-dialog')[0][1].onSubmit({ preventDefault: () => {} });
  await flushAsync();
  const post = calls.find((call) => String(call.url).endsWith('/tasks') && call.init?.method === 'POST');
  assert.ok(post, 'create posts to /tasks');
  assert.deepEqual(plain(JSON.parse(post.init.body)), {
    title: 'Ship the picker',
    approval: 'ask',
    agent: 'codex',
    providerId: null,
    model: 'gpt-6.2-astra',
    effort: 'high',
  });
});

/* ------------------------------------- p10: provider rows (GLM / MiMo aliases) */

/**
 * The live catalog plus provider rows: GLM and MiMo sign into Claude Code, while
 * Kimi Plan hangs off a harness that cannot run (no adapter).
 */
function providerFixture() {
  const fixture = pickerFixture();
  fixture.providers = [
    { id: 'claude', agent: 'claude', name: 'Claude Code', models: [], installed: true, alias: false },
    { id: 'glm', agent: 'claude', name: 'GLM Coding Plan', models: ['glm-5.3', 'glm-4.7'], installed: true, alias: false },
    { id: 'mimo', agent: 'claude', name: 'MiMo Token Plan', models: ['mimo-v2-flash'], installed: true, alias: false },
    { id: 'kimi-plan', agent: 'kimi', name: 'Kimi Plan', models: ['kimi-k3'], installed: false, alias: false },
  ];
  fixture.models.providers = {
    glm: {
      ok: true,
      fetchedAt: 1_700_000_500_000,
      source: 'provider',
      error: null,
      models: [{ id: 'glm-5.3', name: 'GLM-5.3', source: 'provider', reasoningEfforts: [], contextWindow: 200000 }],
    },
  };
  return fixture;
}

test('p10 providers: the catalog carries provider rows with their own model list', () => {
  const { probe } = probeClient(fakeReact());
  const catalog = probe.buildModelCatalog(providerFixture());
  const providers = catalog.providers;

  // Provider rows keep the harness agent; alias agents are not frameworks.
  assert.deepEqual(plain(providers.map((item) => item.id)), ['claude', 'glm', 'mimo', 'kimi-plan']);
  assert.deepEqual(plain(catalog.harnesses.map((item) => item.id)), ['claude', 'codex', 'kimi']);
  const glm = providers.find((item) => item.id === 'glm');
  assert.equal(glm.agent, 'claude');
  assert.equal(glm.name, 'GLM Coding Plan');
  assert.equal(glm.adapter, 'claude', 'a provider runs through its harness adapter');
  assert.equal(glm.installed, true);
  assert.equal(glm.live, true);
  assert.deepEqual(plain(glm.models.map((item) => item.id)), ['glm-5.3'], 'the live provider catalog wins');
  assert.equal(glm.models[0].name, 'GLM-5.3');

  // No live entry: the provider's saved model list is the fallback.
  const mimo = providers.find((item) => item.id === 'mimo');
  assert.equal(mimo.live, false);
  assert.deepEqual(plain(mimo.models.map((item) => item.id)), ['mimo-v2-flash']);
  assert.deepEqual(plain(mimo.models.map((item) => item.name)), ['mimo-v2-flash'], 'raw ids render, never blank');

  // A provider on a harness without an adapter has no adapter of its own.
  const kimiPlan = providers.find((item) => item.id === 'kimi-plan');
  assert.equal(kimiPlan.adapter, null);

  // Search counts span both kinds of row: 3 harnesses + 4 提供方 rows, and every
  // model row of both (8 harness rows + 1 GLM live + 1 MiMo + 1 Kimi Plan).
  assert.equal(catalog.harnessCount, 3);
  assert.equal(catalog.providerCount, 4);
  assert.equal(catalog.frameworkCount, 7);
  assert.equal(catalog.modelCount, 11);
});

test('p10 providers: GLM renders as an enabled 提供方 row under Claude, not 需配置', () => {
  const { probe } = probeClient(fakeReact());
  const runPlain = (component, props) => component(props);
  const view = walkTree(probe.ModelPicker({
    data: providerFixture(),
    initial: { agent: 'claude', model: 'opus', effort: null },
    onSelect: () => {},
    onClose: () => {},
    onRefresh: async () => {},
  }), runPlain);

  // Only the alias providers of the selected harness are listed; the provider
  // that owns the harness id is the harness row itself.
  const rows = view.nodes.filter((node) => classesOfNode(node).includes('ah-picker-provider'));
  assert.equal(rows.length, 2, 'GLM and MiMo under Claude Code');
  const glm = rows.find((node) => textOfNode(node, runPlain).includes('GLM Coding Plan'));
  assert.ok(glm, 'GLM row');
  const glmText = textOfNode(glm, runPlain);
  assert.equal(glm[1].disabled, false, 'a provider of a runnable harness is selectable');
  assert.equal(glmText.includes('需配置'), false, 'GLM is no longer 需配置');
  assert.ok(glmText.includes('GLM-5.3'), 'the row names its first live model');
  assert.ok(view.texts.join(' ').includes('提供方 · 2'), 'the provider group is labelled 提供方');
  assert.ok(source.includes('提供方 · '), 'the group label is in the source');

  // Kimi has no adapter, so its provider row stays disabled even when every
  // other row is pickable: a provider runs through its harness, not instead of it.
  const kimiView = walkTree(probe.ModelPicker({
    data: providerFixture(),
    initial: { agent: 'kimi', model: 'default', effort: null },
    onSelect: () => {},
    onClose: () => {},
    onRefresh: async () => {},
    runnableOnly: true,
  }), runPlain);
  const kimiPlan = kimiView.nodes
    .filter((node) => classesOfNode(node).includes('ah-picker-provider'))
    .find((node) => textOfNode(node, runPlain).includes('Kimi Plan'));
  assert.ok(kimiPlan, 'the provider row of a detect-only harness is still listed');
  assert.equal(kimiPlan[1].disabled, true, 'but it cannot be selected');
});

test('p10 providers: picking GLM posts the Claude agent with providerId glm', async () => {
  const runtime = hookRuntime();
  const { probe, calls, storage } = probeClient(runtime.hooks);
  const overview = {
    data: providerFixture(),
    reload: async () => { calls.push({ url: 'reload' }); },
  };
  runtime.mount(probe.FrameworkTab, { overview });
  const snapshot = () => walkTree(runtime.tree, runtime.run);
  const byClass = (nodes, name) => nodes.filter((node) => classesOfNode(node).includes(name));
  const posts = () => calls.filter((call) => call && String(call.url).endsWith('/defaults'));

  byClass(snapshot().nodes, 'ah-pick-button')[0][1].onClick();
  let view = snapshot();
  const glm = byClass(view.nodes, 'ah-picker-provider')
    .find((node) => textOfNode(node, runtime.run).includes('GLM Coding Plan'));
  assert.ok(glm, 'GLM row in the default picker');
  assert.equal(glm[1].disabled, false);
  glm[1].onClick();
  await flushAsync();

  assert.equal(posts().length, 1, 'the selection posts the defaults');
  assert.deepEqual(plain(JSON.parse(posts()[0].init.body)), {
    agent: 'claude',
    providerId: 'glm',
    model: 'glm-5.3',
    effort: null,
  });
  assert.ok(calls.some((call) => call.url === 'reload'), 'defaults reload the overview');
  assert.deepEqual(JSON.parse(storage.get('ah:recent-models'))[0], {
    agent: 'claude',
    providerId: 'glm',
    model: 'glm-5.3',
    effort: null,
  });

  // The saved row reads `Harness · Provider · model` on the default model button.
  view = snapshot();
  const buttons = byClass(view.nodes, 'ah-pick-button');
  assert.ok(textOfNode(buttons[1], runtime.run).includes('Claude Code · GLM Coding Plan · GLM-5.3'),
    'the model button names the saved provider');

  // Reopening seeds the provider, so its row is the active one.
  buttons[0][1].onClick();
  view = snapshot();
  const active = byClass(view.nodes, 'ah-picker-provider')
    .find((node) => classesOfNode(node).includes('is-active'));
  assert.ok(active, 'the saved provider is the active row');
  assert.ok(textOfNode(active, runtime.run).includes('GLM Coding Plan'));

  // Picking a plain Claude model clears the provider explicitly.
  calls.length = 0;
  byClass(view.nodes, 'ah-picker-model')
    .find((node) => textOfNode(node, runtime.run).includes('Claude Sonnet 5'))[1].onClick();
  await flushAsync();
  assert.deepEqual(plain(JSON.parse(posts().at(-1).init.body)), {
    agent: 'claude',
    providerId: null,
    model: 'sonnet',
    effort: null,
  });
});

test('p10 providers: a saved providerId names the provider in the composer control', async () => {
  const runtime = hookRuntime();
  const { probe, calls, window: win } = probeClient(runtime.hooks);
  const data = providerFixture();
  data.defaults = { agent: 'claude', providerId: 'glm', model: 'glm-5.3', effort: null };
  win.__composerOverview = { data, reload: async () => {} };
  runtime.mount((props) => probe.ComposerControls(props), {});
  const snapshot = () => walkTree(runtime.tree, runtime.run);
  const byClass = (nodes, name) => nodes.filter((node) => classesOfNode(node).includes(name));

  let view = snapshot();
  const label = byClass(view.nodes, 'ah-cli-label')[0];
  assert.ok(textOfNode(label, runtime.run).includes('Claude Code · GLM Coding Plan · GLM-5.3'),
    'the composer button shows harness · provider · model');

  byClass(view.nodes, 'ah-cli-btn')[0][1].onClick();
  view = snapshot();
  const row = byClass(view.nodes, 'ah-picker-provider')
    .find((node) => textOfNode(node, runtime.run).includes('MiMo Token Plan'));
  assert.ok(row, 'MiMo row in the composer picker');
  row[1].onClick();
  await flushAsync();
  const post = calls.find((call) => String(call.url).endsWith('/defaults'));
  assert.ok(post, 'the composer posts the defaults');
  const body = plain(JSON.parse(post.init.body));
  assert.equal(body.agent, 'claude');
  assert.equal(body.providerId, 'mimo');
  assert.equal(body.model, 'mimo-v2-flash', 'a provider without live models uses its saved list');
  assert.equal(body.effort, null);
});

test('p10 providers: TeamModal keeps providerId on the architect and every worker', async () => {
  const runtime = hookRuntime();
  const { probe, calls } = probeClient(runtime.hooks);
  const fixture = providerFixture();
  const data = {
    ...fixture,
    activeProfileId: 'team-1',
    profiles: [{
      ...fixture.profiles[0],
      architect: { mode: 'cli', agent: 'claude', providerId: 'glm', model: 'glm-5.3', effort: null },
      workers: [
        { id: 'worker-1', name: 'Worker One', provider: 'claude', providerId: 'mimo', model: 'mimo-v2-flash', effort: null, enabled: true },
      ],
    }],
  };
  runtime.mount(probe.TeamModal, { overview: data, onClose: () => {}, onSaved: () => {} });
  const snapshot = () => walkTree(runtime.tree, runtime.run);
  const byClass = (nodes, name) => nodes.filter((node) => classesOfNode(node).includes(name));
  const puts = () => calls.filter((call) => String(call?.url).endsWith('/profiles'));

  let view = snapshot();
  assert.ok(textOfNode(byClass(view.nodes, 'ah-architect')[0], runtime.run).includes('GLM Coding Plan'),
    'the lead row names its provider');
  const workerRow = byClass(view.nodes, 'ah-worker-model-btn')[0];
  assert.ok(textOfNode(workerRow, runtime.run).includes('MiMo Token Plan'), 'the worker row names its provider');
  assert.ok(textOfNode(workerRow, runtime.run).includes('mimo-v2-flash'), 'a model the catalog lost still renders its id');

  // Saving an untouched draft keeps both providers.
  byClass(view.nodes, 'ah-modal')[0][1].onSubmit({ preventDefault: () => {} });
  await flushAsync();
  const saved = JSON.parse(puts().at(-1).init.body).profiles.find((profile) => profile.id === 'team-1');
  assert.equal(saved.architect.providerId, 'glm');
  assert.equal(saved.workers[0].providerId, 'mimo');

  // Picking a plain Codex model for the lead clears its provider.
  view = snapshot();
  byClass(view.nodes, 'ah-architect')[0][1].onClick();
  view = snapshot();
  byClass(view.nodes, 'ah-picker-harness').find((node) => textOfNode(node, runtime.run).includes('Codex'))[1].onClick();
  view = snapshot();
  byClass(view.nodes, 'ah-picker-model')
    .find((node) => textOfNode(node, runtime.run).includes('GPT-6.2-Sol'))[1].onClick();
  await flushAsync();
  byClass(snapshot().nodes, 'ah-modal')[0][1].onSubmit({ preventDefault: () => {} });
  await flushAsync();
  const cleared = JSON.parse(puts().at(-1).init.body).profiles.find((profile) => profile.id === 'team-1');
  assert.equal(cleared.architect.providerId, null, 'a harness without the provider clears it');
  assert.equal(cleared.workers[0].providerId, 'mimo', 'other rows keep their provider');
});

test('p10 providers: the board Add task sends providerId and null when cleared', async () => {
  const runtime = hookRuntime();
  const { probe, calls } = probeClient(runtime.hooks);
  const data = {
    ...providerFixture(),
    host: { cwd: '' },
    tasks: [],
    workers: [],
    worktrees: [],
    pendingApprovals: 0,
  };
  data.defaults = { agent: 'claude', providerId: 'glm', model: 'glm-5.3', effort: null };
  runtime.mount(probe.ProjectBoard, { overview: { data, reload: async () => {} }, onClose: () => {} });
  const snapshot = () => walkTree(runtime.tree, runtime.run);
  const byClass = (nodes, name) => nodes.filter((node) => classesOfNode(node).includes(name));
  const created = () => calls.filter((call) => String(call.url).endsWith('/tasks') && call.init?.method === 'POST');
  const openAdd = () => byClass(snapshot().nodes, 'ah-btn-primary')
    .find((node) => textOfNode(node, runtime.run).includes('添加任务'))[1].onClick();

  let view = snapshot();
  openAdd();
  view = snapshot();
  const agentPick = byClass(view.nodes, 'ah-board-agent-pick')[0];
  assert.ok(textOfNode(agentPick, runtime.run).includes('Claude Code · GLM Coding Plan · GLM-5.3'),
    'the dialog row shows harness · provider · model');
  view.nodes.find((node) => node[0] === 'input' && node[1]?.className === 'ah-input')[1]
    .onChange({ target: { value: 'Ship GLM' } });
  view = snapshot();
  byClass(view.nodes, 'ah-board-dialog')[0][1].onSubmit({ preventDefault: () => {} });
  await flushAsync();

  assert.equal(created().length, 1, 'create posts to /tasks');
  const body = plain(JSON.parse(created()[0].init.body));
  assert.equal(body.agent, 'claude');
  assert.equal(body.providerId, 'glm');
  assert.equal(body.model, 'glm-5.3');

  // A picked Codex model has no provider: the payload says so explicitly.
  view = snapshot();
  openAdd();
  view = snapshot();
  byClass(view.nodes, 'ah-board-agent-pick')[0][1].onClick();
  view = snapshot();
  byClass(view.nodes, 'ah-picker-harness').find((node) => textOfNode(node, runtime.run).includes('Codex'))[1].onClick();
  view = snapshot();
  byClass(view.nodes, 'ah-picker-model')
    .find((node) => textOfNode(node, runtime.run).includes('GPT-6.2-Sol'))[1].onClick();
  view = snapshot();
  view.nodes.find((node) => node[0] === 'input' && node[1]?.className === 'ah-input')[1]
    .onChange({ target: { value: 'Ship Codex' } });
  view = snapshot();
  byClass(view.nodes, 'ah-board-dialog')[0][1].onSubmit({ preventDefault: () => {} });
  await flushAsync();
  const second = plain(JSON.parse(created().at(-1).init.body));
  assert.equal(second.agent, 'codex');
  assert.equal(second.providerId, null, 'a cleared provider is sent as null');
});

/* ------------------- p10: 提供方 rows read, search and count on their own */

/**
 * Claude Code live plus two 提供方 rows that already answered, so a mount asks
 * for nothing. Derived from the shared picker fixture on purpose: the live
 * harness catalog stays the same.
 */
function providerCatalogFixture() {
  const fixture = pickerFixture();
  fixture.providers = [
    { id: 'glm', agent: 'claude', name: 'GLM Coding Plan', models: ['glm-5.3', 'glm-4.7'] },
    { id: 'mimo', agent: 'claude', name: 'MiMo Token Plan', models: ['mimo-v2-flash'] },
  ];
  const row = (id, name) => ({ ok: true, fetchedAt: 1_700_000_700_000, source: 'provider', error: null,
    models: [{ id, name, source: 'provider', reasoningEfforts: [], contextWindow: null }] });
  fixture.models.providers = {
    glm: row('glm-5.3', 'GLM-5.3'),
    mimo: row('mimo-v2-flash', 'MiMo V2 Flash'),
  };
  return fixture;
}

test('p10 providers: opening the picker reads every 提供方 row that has no live catalog', async () => {
  const runtime = hookRuntime();
  const { probe, calls } = probeClient(runtime.hooks);
  let refreshes = 0;
  // Both providers are unknown to the host: each row is asked for on its own.
  const data = providerCatalogFixture();
  data.models.providers = {};
  runtime.mount((props) => probe.ModelPicker(props), {
    data,
    initial: { agent: 'claude', model: 'opus', effort: null },
    onSelect: () => {},
    onClose: () => {},
    onRefresh: async () => { refreshes += 1; },
  });
  await flushAsync();

  const discover = calls.filter((call) => String(call.url).endsWith('/models/discover'));
  const bodies = discover.map((call) => plain(JSON.parse(call.init.body)));
  const providerBodies = bodies.filter((body) => body.provider_id);
  assert.equal(providerBodies.length, 2, 'one read per 提供方 row');
  assert.deepEqual(providerBodies.filter((body) => body.provider_id === 'glm'), [{ provider_id: 'glm', force: false }]);
  assert.deepEqual(providerBodies.filter((body) => body.provider_id === 'mimo'), [{ provider_id: 'mimo', force: false }]);
  assert.deepEqual(bodies.filter((body) => body.agent_id), [{ agent_id: 'claude', force: false }],
    'the live harness is only asked once (cache-fresh), never once per provider');
  assert.equal(refreshes, 3, 'the overview reloads after each read');

  // The rows still render while the read is in flight and after it.
  const { nodes } = walkTree(runtime.tree, runtime.run);
  assert.equal(nodes.filter((node) => classesOfNode(node).includes('ah-picker-provider')).length, 2);
});

test('p10 providers: the 刷新 of a 提供方 row forces the read for that provider', async () => {
  const runtime = hookRuntime();
  const { probe, calls } = probeClient(runtime.hooks);
  const data = providerCatalogFixture();
  data.models.providers = {};
  runtime.mount((props) => probe.ModelPicker(props), {
    data,
    initial: { agent: 'claude', model: 'opus', effort: null },
    onSelect: () => {},
    onClose: () => {},
    onRefresh: async () => {},
  });
  await flushAsync();
  calls.length = 0;

  const view = walkTree(runtime.tree, runtime.run);
  // Each 提供方 row is wrapped with its own live line, so the slot names it.
  const slot = view.nodes
    .filter((node) => classesOfNode(node).includes('ah-picker-provider-slot'))
    .find((node) => textOfNode(node, runtime.run).includes('GLM Coding Plan'));
  assert.ok(slot, 'the GLM row owns a live line');
  const link = walkTree(slot, runtime.run).nodes.find((node) => classesOfNode(node).includes('ah-link-btn'));
  assert.equal(textOfNode(link, runtime.run), '刷新', 'a provider without a live catalog offers 刷新');
  link[1].onClick();
  await flushAsync();

  const discover = calls.filter((call) => String(call.url).endsWith('/models/discover'));
  assert.equal(discover.length, 1, 'only the clicked provider is re-read');
  assert.deepEqual(plain(JSON.parse(discover[0].init.body)), { provider_id: 'glm', force: true });
});

test('p10 providers: a failed provider read shows 读取失败 + 重试 and keeps its models', async () => {
  const { probe, calls } = probeClient(fakeReact());
  const data = providerCatalogFixture();
  // The host answered, the answer was a failure, and the models it already had
  // are still in the payload: the picker must show both.
  data.models.providers.glm = {
    ok: false,
    fetchedAt: 1_700_000_800_000,
    source: 'provider',
    error: 'GLM provider read timed out',
    models: [{ id: 'glm-5.3', name: 'GLM-5.3', source: 'provider', reasoningEfforts: [] }],
  };
  const catalog = probe.buildModelCatalog(data);
  const glm = catalog.providers.find((item) => item.id === 'glm');
  assert.equal(glm.ok, false);
  assert.equal(glm.error, 'GLM provider read timed out');
  assert.deepEqual(plain(glm.models.map((item) => item.id)), ['glm-5.3'], 'cached models survive the error');

  const runPlain = (component, props) => component(props);
  const view = walkTree(probe.ModelPicker({
    data,
    initial: { agent: 'claude', model: 'opus', effort: null },
    onSelect: () => {},
    onClose: () => {},
    onRefresh: async () => {},
  }), runPlain);
  const text = view.texts.join(' ');
  assert.ok(text.includes('读取失败：GLM provider read timed out'), 'the row states the failure');
  assert.ok(text.includes('GLM-5.3'), 'the provider row still shows its model');

  const line = view.nodes
    .filter((node) => classesOfNode(node).includes('ah-picker-live-provider'))
    .find((node) => textOfNode(node, runPlain).includes('读取失败'));
  const retry = walkTree(line, runPlain).nodes.find((node) => classesOfNode(node).includes('ah-link-btn'));
  assert.equal(textOfNode(retry, runPlain), '重试', 'a failed read offers 重试, not 刷新');
  retry[1].onClick();
  await flushAsync();
  const discover = calls.filter((call) => String(call.url).endsWith('/models/discover'));
  assert.deepEqual(plain(JSON.parse(discover.at(-1).init.body)), { provider_id: 'glm', force: true });
  assert.equal(view.nodes.filter((node) => classesOfNode(node).includes('ah-picker-provider')).length, 2,
    'a provider error never blanks the group');
});

test('p10 providers: search finds a 提供方 row by its name and by its model id', async () => {
  const runtime = hookRuntime();
  const { probe } = probeClient(runtime.hooks);
  const selected = [];
  runtime.mount((props) => probe.ModelPicker(props), {
    data: providerCatalogFixture(),
    initial: { agent: 'claude', model: 'opus', effort: null },
    onSelect: (value) => selected.push(value),
    onClose: () => {},
    onRefresh: async () => {},
  });
  const snapshot = () => walkTree(runtime.tree, runtime.run);
  const search = (value) => {
    const input = snapshot().nodes.find((node) => node[0] === 'input'
      && classesOfNode(node).includes('ah-picker-search-input'));
    input[1].onChange({ target: { value } });
  };
  const groups = () => snapshot().nodes
    .filter((node) => classesOfNode(node).includes('ah-picker-group'))
    .map((node) => node[2]);

  // By model id: only the provider group matches, and it carries its own row.
  search('glm-5.3');
  let view = snapshot();
  assert.deepEqual(groups(), ['GLM Coding Plan · Claude Code']);
  const providerRow = view.nodes.find((node) => classesOfNode(node).includes('ah-picker-provider'));
  assert.ok(providerRow, 'the provider row itself is part of the result');
  const glmModel = view.nodes
    .filter((node) => classesOfNode(node).includes('ah-picker-provider-model'))
    .find((node) => textOfNode(node, runtime.run).includes('GLM-5.3'));
  assert.ok(glmModel, 'the provider model row is searchable');
  glmModel[1].onClick();
  assert.deepEqual(plain(selected[0]),
    { agent: 'claude', providerId: 'glm', model: 'glm-5.3', effort: null },
    'a provider model row emits the providerId payload');

  // By provider id/name: the same group, and the row selects its first model.
  selected.length = 0;
  search('glm');
  view = snapshot();
  assert.deepEqual(groups(), ['GLM Coding Plan · Claude Code']);
  view.nodes.find((node) => classesOfNode(node).includes('ah-picker-provider'))[1].onClick();
  assert.deepEqual(plain(selected[0]),
    { agent: 'claude', providerId: 'glm', model: 'glm-5.3', effort: null });

  // An alias agent is never a searchable framework group of its own.
  search('GLM Coding Plan');
  assert.deepEqual(groups(), ['GLM Coding Plan · Claude Code']);
  search('claude');
  assert.deepEqual(groups(), ['Claude Code'], 'the harness group, not its providers');
});

test('p10 providers: the search placeholder counts 提供方 rows and their models', () => {
  const { probe } = probeClient(fakeReact());
  const catalog = probe.buildModelCatalog(providerCatalogFixture());
  // 3 real harnesses (the GLM alias excluded), 2 提供方 rows.
  assert.equal(catalog.harnessCount, 3);
  assert.equal(catalog.providerCount, 2);
  assert.equal(catalog.frameworkCount, 5);
  // 8 harness model rows (4 + 3 + 1) + 2 provider model rows (GLM, MiMo).
  assert.equal(catalog.modelCount, 10);

  const runPlain = (component, props) => component(props);
  const view = walkTree(probe.ModelPicker({
    data: providerCatalogFixture(),
    initial: { agent: 'claude', model: 'opus', effort: null },
    onSelect: () => {},
    onClose: () => {},
    onRefresh: async () => {},
  }), runPlain);
  const input = view.nodes.find((node) => node[0] === 'input'
    && classesOfNode(node).includes('ah-picker-search-input'));
  // The search counts what the rail lists: 4 Claude + 3 Codex + the two 提供方
  // rows, over those two installed harnesses and the two rows. Kimi (1 row, not
  // installed) is in the catalog counts above and out of the picker.
  assert.equal(input[1].placeholder, '搜索 9 个模型、4 个框架…');
  assert.equal(view.nodes.filter((node) => classesOfNode(node).includes('ah-picker-harness')).length, 2,
    'the two installed harnesses: no alias framework row, no uninstalled one');
});

test('p10 providers: provider discovery is capped at two lanes and never loops', () => {
  // Bounded: at most two provider reads in flight, and every id is asked once.
  assert.match(source, /const PROVIDER_DISCOVERY_LIMIT = 2;/);
  assert.match(source, /providerInflight\.current\.size >= PROVIDER_DISCOVERY_LIMIT/);
  assert.match(source, /providerAsked\.current\.has\(item\.id\)/);
  assert.match(source, /Math\.min\(PROVIDER_DISCOVERY_LIMIT, todo\.length\)/);
  // The provider read carries exactly `provider_id` and `force`.
  assert.match(source, /body: \{ provider_id: id, force \}/);
  // Aliases are filtered out of the harness list, not merely hidden in the UI.
  assert.match(source, /const harnesses = agents\.filter\(\(agent\) => !agent\.aliasOf\)\.map\(\(agent\) => \{/);
});

/* ------------------------------------- p11: capability matrix + 子智能体 */

const capsRow = (row = {}) => ({
  headless: true,
  resume: true,
  planMode: true,
  planModeNative: true,
  effort: true,
  effortLevels: null,
  images: true,
  mcp: true,
  fullAccess: true,
  review: false,
  systemInstructions: false,
  ...row,
});

const effortButtonsOf = (view) => view.nodes.filter((node) => classesOfNode(node).includes('ah-picker-effort-option'));

test('p11 capabilities: effort is gated by the matrix, never by an adapter list', () => {
  const { probe } = probeClient(fakeReact());
  // The hardcoded list is gone; the matrix is the only source.
  assert.equal(source.includes('EFFORT_ADAPTERS'), false, 'no hardcoded effort adapter list');
  assert.match(source, /capabilities\?\.effort === false\) return \[\]/);

  const runPlain = (component, props) => component(props);
  const render = (data, initial) => walkTree(probe.ModelPicker({
    data,
    initial,
    onSelect: () => {},
    onClose: () => {},
    onRefresh: async () => {},
  }), runPlain);

  // Claude states a live palette, but the matrix refuses effort: closed anyway.
  const refused = plain(pickerFixture());
  refused.agents[0].capabilities = capsRow({ effort: false, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] });
  const closed = render(refused, { agent: 'claude', model: 'opus', effort: null });
  assert.equal(effortButtonsOf(closed).length, 1, 'only 默认 remains for a refused harness');
  assert.ok(effortButtonsOf(closed).every((node) => node[1].disabled === true), 'the row is disabled');
  assert.ok(closed.texts.join(' ').includes('当前模型不提供推理强度'), 'the Chinese hint stays');

  // A CLI palette still wins when the matrix allows effort.
  const live = render(plain(pickerFixture()), { agent: 'claude', model: 'opus', effort: null });
  assert.equal(effortButtonsOf(live).length, 6);
  assert.ok(effortButtonsOf(live).every((node) => node[1].disabled === false));

  // No live per-model palette: `capabilities.effortLevels` is the fallback, in
  // the CLI's own order (高 before 低 for this stand-in).
  const fallbackData = plain(pickerFixture());
  fallbackData.models = { updatedAt: 0, agents: {}, providers: {} };
  fallbackData.agents[0].capabilities = capsRow({ effortLevels: ['high', 'low'] });
  const fallback = render(fallbackData, { agent: 'claude', model: 'default', effort: 'low' });
  assert.deepEqual(
    plain(effortButtonsOf(fallback).map((node) => textOfNode(node, runPlain))),
    ['默认', '高', '低'],
    'the matrix supplies the fallback order and levels',
  );

  // A matrix that says nothing about effort stays disabled, and a detect-only
  // harness never offers a level either.
  const unknown = plain(pickerFixture());
  delete unknown.agents[0].capabilities;
  const unknownView = render(unknown, { agent: 'claude', model: 'haiku', effort: null });
  assert.ok(effortButtonsOf(unknownView).every((node) => node[1].disabled === true), 'unknown effort stays disabled');

  // The composer chip follows the same gate.
  assert.match(source, /const effortSupported = capabilityAllows\(currentHarness, 'effort'\);/);
});

test('p11 capabilities: the settings line states 支持 / 不支持 / 未知 from the matrix', () => {
  const { probe } = probeClient(fakeReact());
  const runPlain = (component, props) => component(props);
  const agent = {
    id: 'mixed',
    name: 'Mixed CLI',
    models: ['default'],
    installed: true,
    capabilities: capsRow({ resume: true, planMode: false, effort: null, images: true, mcp: false, fullAccess: null }),
  };
  const view = walkTree(probe.AgentRow({
    agent, expanded: false, onToggle: () => {}, onDefault: () => {}, onCopy: () => {}, defaultsAgent: '',
  }), runPlain);
  const strip = view.nodes.find((node) => classesOfNode(node).includes('ah-caps'));
  assert.ok(strip, 'the agent row carries a capability strip');
  assert.ok(classesOfNode(strip).includes('ah-agent-caps'), 'one compact line');
  const caps = view.nodes.filter((node) => classesOfNode(node).includes('ah-cap'));
  assert.deepEqual(
    plain(caps.map((node) => classesOfNode(node).filter((name) => name.startsWith('is-'))[0])),
    ['is-yes', 'is-no', 'is-unknown', 'is-yes', 'is-no', 'is-unknown'],
  );
  assert.deepEqual(
    plain(caps.map((node) => textOfNode(node, runPlain).replace(/\s+/g, ''))),
    ['续聊支持', '计划不支持', '推理强度未知', '图片支持', 'MCP不支持', '完全访问未知'],
  );

  // No matrix row at all: every feature reads 未知, nothing is invented.
  const bare = walkTree(probe.AgentRow({
    agent: { id: 'harbor', name: 'Harbor', models: [], capabilities: null },
    expanded: false, onToggle: () => {}, onDefault: () => {}, onCopy: () => {}, defaultsAgent: '',
  }), runPlain);
  assert.deepEqual(
    plain(probe.capabilityRows({ capabilities: null }).map((item) => item.word)),
    ['未知', '未知', '未知', '未知', '未知', '未知'],
  );
  assert.ok(textOfNode(bare.nodes.find((node) => classesOfNode(node).includes('ah-caps')), runPlain).includes('未知'));

  // Provider rows read the provider's own matrix row (GLM), inline on the small
  // line so the settings page does not reflow.
  const providerRow = { id: 'glm', agent: 'claude', name: 'GLM Coding Plan', protocol: 'anthropic', baseUrl: '', keyEnv: 'GLM_API_KEY', keyState: 'none', models: ['glm-4.7'], enabled: true, installed: true };
  const providers = walkTree(probe.ProvidersTab({
    overview: {
      data: {
        providers: [providerRow],
        agents: [{ id: 'glm', name: 'GLM Coding Plan', aliasOf: 'claude', capabilities: capsRow({ planModeNative: true }) }],
        models: { providers: {} },
      },
      reload: async () => {},
    },
  }), runPlain);
  const providerStrip = providers.nodes.find((node) => classesOfNode(node).includes('ah-caps'));
  assert.ok(providerStrip, 'the provider row carries the strip');
  assert.ok(classesOfNode(providerStrip).includes('ah-provider-caps'), 'it rides the existing small line');
  assert.ok(textOfNode(providerStrip, runPlain).includes('支持'));
});

test('p11 capabilities: 计划模式 / 完全访问 are disabled with a Chinese note, never faked', () => {
  const { probe } = probeClient(fakeReact());
  const runPlain = (component, props) => component(props);
  const refused = { id: 'codex', name: 'Codex', models: ['default'], capabilities: capsRow({ planMode: false, fullAccess: false }) };
  assert.deepEqual(
    plain(probe.approvalOptionsFor(refused).map((item) => [item.id, item.enabled])),
    [['ask', true], ['auto', true], ['review', true], ['plan', false], ['full', false]],
  );
  assert.equal(
    probe.approvalNoteFor(refused),
    '这个 CLI 不支持计划模式，已禁用。 这个 CLI 不支持完全访问，已禁用。',
  );
  // `null` is unknown, not a refusal: the mode stays selectable.
  assert.deepEqual(
    plain(probe.approvalOptionsFor({ capabilities: capsRow({ planMode: null, fullAccess: null }) }).map((item) => item.enabled)),
    [true, true, true, true, true],
  );
  assert.equal(probe.approvalNoteFor({ capabilities: null }), '');

  const dialog = walkTree(probe.BoardDialog({
    draft: { title: 'T', description: 'D', agent: 'codex', approval: 'ask', worktreeId: '' },
    busy: false,
    error: '',
    selectable: [refused],
    activeWorktrees: [],
    workspace: 'orbit',
    onChange: () => {},
    onCreate: () => {},
    onClose: () => {},
    onPicker: () => {},
    onRefresh: async () => {},
  }), runPlain);
  const options = dialog.nodes.filter((node) => node[0] === 'option');
  assert.equal(options.find((node) => node[2] === '计划模式')?.[1].disabled, true);
  assert.equal(options.find((node) => node[2] === '完全访问')?.[1].disabled, true);
  assert.equal(options.find((node) => node[2] === '标准')?.[1].disabled, false, 'supported modes stay enabled');
  assert.ok(dialog.texts.join(' ').includes('这个 CLI 不支持计划模式，已禁用。'), 'the dialog shows the note');
  // TeamModal explains the same refusal where the lead is picked.
  assert.match(source, /leadAgent && approvalNoteFor\(leadAgent\)/);
});

function subagentFixture() {
  const fixture = pickerFixture();
  return {
    ...fixture,
    activeProfileId: 'team-1',
    profiles: [{
      ...fixture.profiles[0],
      maxParallel: 3,
      leadGuidance: '',
      workers: [{ id: 'worker-1', name: 'Worker One', provider: 'claude', providerId: null, model: 'opus', effort: null, enabled: true }],
    }],
    // The polled overview also carries a digest; the roster read wins.
    subagents: { total: 9, running: 9, ready: 9, blocked: 9, done: 9, failed: 9 },
  };
}

const subagentRoster = {
  ok: true,
  subagents: [
    { id: 'sub-a1', parentId: 'team-1', name: '写测试', provider: 'codex', providerId: null, model: 'gpt-6.2-sol', effort: null, status: 'idle', dependsOn: [], task: '补测试', reason: null, checkpoint: null, updatedAt: 1 },
    { id: 'sub-a2', parentId: 'team-1', name: '实现界面', provider: 'claude', providerId: null, model: 'opus', effort: 'high', status: 'blocked', dependsOn: ['sub-a1'], task: '实现界面', reason: 'waiting for dependency sub-a1', checkpoint: { summary: '骨架已完成', nextSteps: '继续实现', blocker: null }, updatedAt: 2 },
    { id: 'sub-a3', parentId: 'team-1', name: '跑构建', provider: 'codex', providerId: null, model: 'gpt-6.2-astra', effort: 'high', status: 'running', dependsOn: [], task: '跑构建', reason: null, checkpoint: null, updatedAt: 3 },
    { id: 'sub-a4', parentId: 'team-1', name: '写文档', provider: 'claude', providerId: null, model: 'sonnet', effort: null, status: 'done', dependsOn: ['sub-a1', 'sub-a2'], task: '写文档', reason: null, checkpoint: { summary: '文档已提交', nextSteps: '无', blocker: null }, updatedAt: 4 },
  ],
  digest: { total: 4, running: 1, ready: 1, blocked: 1, done: 1, failed: 0 },
};

test('an open team settings roster follows the shared overview and discards late parent reads', async () => {
  const runtime = hookRuntime({ reactiveEffects: true });
  const sessionId = 'settings-roster';
  const parentA = `session:${sessionId}`;
  const parentB = 'worker-1';
  const data = { ...subagentFixture(), workers: [{ id: parentB, name: 'Worker One' }] };
  const requests = [];
  const waits = [];
  const { probe, calls } = probeClient(runtime.hooks, {
    revision(url) {
      if (!new URL(url, 'http://localhost').searchParams.has('since')) return '{"revision":"1"}';
      const pending = pendingJson();
      waits.push(pending);
      return pending.response;
    },
    respond(url, init) {
      const parent = new URL(url, 'http://localhost').searchParams.get('parent_id');
      if (!parent) return JSON.stringify(data);
      const pending = pendingJson();
      requests.push({ parent, signal: init.signal, ...pending });
      return pending.response;
    },
  });
  const roster = (parent, name) => ({ subagents: [{ ...subagentRoster.subagents[0], parentId: parent, name }] });
  const nodes = () => walkTree(runtime.tree, runtime.run).nodes;
  const parentSelect = () => nodes().find((node) => node[1]?.['aria-label'] === '子智能体归属');
  const draftWorker = () => nodes().find((node) => classesOfNode(node).includes('ah-worker-name'));
  const text = () => textOfNode(runtime.tree, runtime.run);
  const flush = async () => { runtime.flushEffects(); await flushAsync(); };
  runtime.mount(() => {
    const overview = probe.useOverview({ sessionId });
    return probe.TeamModal({ overview: overview.data, sessionId, onSaved: overview.reload });
  }, {});
  await flushAsync();
  await flush();
  assert.deepEqual(requests.map(({ parent }) => parent), [parentA]);
  draftWorker()[1].onChange({ target: { value: 'Unsaved worker name' } });
  parentSelect()[1].onChange({ target: { value: parentB } });
  await flush();
  assert.deepEqual(requests.map(({ parent }) => parent), [parentA, parentB]);
  assert.equal(requests[0].signal.aborted, true);
  requests[1].release(roster(parentB, 'Initial B roster'));
  await flushAsync();
  requests[0].release(roster(parentA, 'Late A roster'));
  await flushAsync();
  assert.match(text(), /Initial B roster/);
  assert.doesNotMatch(text(), /Late A roster/);

  waits[0].release({ revision: '2' });
  await flushAsync();
  await flush();
  assert.deepEqual(requests.map(({ parent }) => parent), [parentA, parentB, parentB]);
  requests[2].release(roster(parentB, 'Updated B roster'));
  await flushAsync();
  assert.match(text(), /Updated B roster/);
  assert.doesNotMatch(text(), /Initial B roster|Late A roster/);
  assert.equal(parentSelect()[1].value, parentB);
  assert.equal(draftWorker()[1].value, 'Unsaved worker name');
  assert.deepEqual(calls.filter(({ url }) => url.includes('/overview?')).map(({ url }) => url),
    Array(2).fill(`/plugin/dsh-agent-deck/overview?teamSessionId=${sessionId}`));
  runtime.unmount();
});

test('p11 子智能体: the popover renders the roster, digest and its actions', async () => {
  const runtime = hookRuntime();
  const { probe, calls } = probeClient(runtime.hooks, {
    respond: (url) => (url.includes('/subagents?') ? JSON.stringify(subagentRoster) : null),
  });
  runtime.mount(probe.TeamModal, { overview: subagentFixture(), onClose: () => {}, onSaved: () => {} });
  await flushAsync();
  const snapshot = () => walkTree(runtime.tree, runtime.run);
  const byClass = (nodes, name) => nodes.filter((node) => classesOfNode(node).includes(name));

  // GET /subagents?parent_id=<the current profile>
  const read = calls.find((call) => String(call?.url).includes('/subagents?'));
  assert.equal(read.url, '/plugin/dsh-agent-deck/subagents?parent_id=team-1');
  assert.equal(read.init?.method, undefined, 'a read stays a GET');

  const view = snapshot();
  const section = byClass(view.nodes, 'ah-subagents-section')[0];
  assert.ok(section, 'the 子智能体 section renders');
  assert.ok(textOfNode(section, runtime.run).includes('子智能体'));
  const digest = byClass(view.nodes, 'ah-subagent-digest')[0];
  assert.ok(digest, 'digest chips render');
  const digestText = textOfNode(digest, runtime.run).replace(/\s+/g, ' ');
  for (const part of ['总计 4', '运行中 1', '就绪 1', '受阻 1', '已完成 1', '失败 0']) {
    assert.ok(digestText.includes(part), `digest shows ${part}`);
  }
  const rows = byClass(view.nodes, 'ah-subagent');
  assert.equal(rows.length, 4, 'one row per sub-worker');
  const rowText = rows.map((node) => textOfNode(node, runtime.run).replace(/\s+/g, ' '));
  assert.ok(rowText[0].includes('写测试') && rowText[0].includes('Codex') && rowText[0].includes('gpt-6.2-sol'), 'name + agent · model');
  assert.ok(rowText[0].includes('空闲'), '状态 空闲');
  assert.ok(rowText[1].includes('受阻') && rowText[1].includes('依赖') && rowText[1].includes('sub-a1'), 'blocked row shows its deps');
  assert.ok(rowText[1].includes('骨架已完成'), 'checkpoint summary');
  assert.ok(rowText[2].includes('运行中'), '状态 运行中');
  assert.ok(rowText[3].includes('已完成'), '状态 已完成');
  assert.equal(probe.subagentStatusWord('failed'), '失败');

  // 启动 on the section posts /subagents/next with the parent.
  const nextButton = byClass(view.nodes, 'ah-subagent-actions')[0].slice(2)
    .find((node) => node[0] === 'button');
  assert.ok(textOfNode(nextButton, runtime.run).includes('启动'), 'section start button');
  nextButton[1].onClick();
  await flushAsync();
  const next = calls.find((call) => String(call?.url).endsWith('/subagents/next'));
  assert.ok(next, 'POST /subagents/next');
  assert.equal(next.init.method, 'POST');
  assert.deepEqual(plain(JSON.parse(next.init.body)), { parent_id: 'team-1' });

  // A row's own 启动 assigns its recorded task to that row.
  let current = snapshot();
  const blockedRow = byClass(current.nodes, 'ah-subagent').find((node) => textOfNode(node, runtime.run).includes('实现界面'));
  const blockedStart = walkTree(blockedRow, runtime.run).nodes
    .find((node) => node[0] === 'button' && textOfNode(node, runtime.run).includes('启动'));
  blockedStart[1].onClick();
  await flushAsync();
  const assign = calls.find((call) => String(call?.url).endsWith('/subagents/sub-a2/assign'));
  assert.ok(assign, 'POST /subagents/:id/assign');
  assert.equal(assign.init.method, 'POST');
  assert.deepEqual(plain(JSON.parse(assign.init.body)), { task: '实现界面' });

  // 取消 posts the cancel endpoint with a reason.
  current = snapshot();
  const runningRow = byClass(current.nodes, 'ah-subagent').find((node) => textOfNode(node, runtime.run).includes('跑构建'));
  const cancelButton = walkTree(runningRow, runtime.run).nodes
    .find((node) => node[0] === 'button' && textOfNode(node, runtime.run).includes('取消'));
  cancelButton[1].onClick();
  await flushAsync();
  const cancel = calls.find((call) => String(call?.url).endsWith('/subagents/sub-a3/cancel'));
  assert.ok(cancel, 'POST /subagents/:id/cancel');
  assert.deepEqual(plain(JSON.parse(cancel.init.body)), { reason: 'cancelled from the architect panel' });
});

test('p11 子智能体: 添加子智能体 posts name + harness/model + dependsOn', async () => {
  const runtime = hookRuntime();
  const { probe, calls } = probeClient(runtime.hooks, {
    respond: (url) => (url.includes('/subagents?') ? JSON.stringify(subagentRoster) : null),
  });
  runtime.mount(probe.TeamModal, { overview: subagentFixture(), onClose: () => {}, onSaved: () => {} });
  await flushAsync();
  const snapshot = () => walkTree(runtime.tree, runtime.run);
  const byClass = (nodes, name) => nodes.filter((node) => classesOfNode(node).includes(name));

  let view = snapshot();
  const addButton = byClass(view.nodes, 'ah-subagent-actions')[0].slice(2)
    .find((node) => node[0] === 'button' && textOfNode(node, runtime.run).includes('添加子智能体'));
  assert.ok(addButton, '添加子智能体 button');
  addButton[1].onClick();
  view = snapshot();
  const form = byClass(view.nodes, 'ah-subagent-form')[0];
  assert.ok(form, 'the inline form opens');
  const nameInput = walkTree(form, runtime.run).nodes.find((node) => node[0] === 'input' && node[1]?.className === 'ah-input');
  nameInput[1].onChange({ target: { value: '补集成测试' } });
  view = snapshot();

  // Harness + model come from the shared ModelPicker (a sub-worker needs an adapter).
  const pickButton = byClass(view.nodes, 'ah-subagent-model-pick')[0];
  assert.ok(pickButton, 'model picker button');
  pickButton[1].onClick();
  view = snapshot();
  assert.equal(byClass(view.nodes, 'ah-picker').length, 1, 'the picker opens inside the modal');
  byClass(view.nodes, 'ah-picker-harness').find((node) => textOfNode(node, runtime.run).includes('Codex'))[1].onClick();
  view = snapshot();
  byClass(view.nodes, 'ah-picker-model').find((node) => textOfNode(node, runtime.run).includes('GPT-6.2-Astra'))[1].onClick();
  await flushAsync();
  view = snapshot();
  assert.equal(byClass(view.nodes, 'ah-picker').length, 0, 'selection closes the picker and keeps the modal');
  assert.ok(textOfNode(byClass(view.nodes, 'ah-subagent-model-pick')[0], runtime.run).includes('GPT-6.2-Astra'));

  // dependsOn is a multi-select over the sibling rows.
  const picks = byClass(view.nodes, 'ah-subagent-picks')[0];
  assert.equal(picks[1]['aria-label'], '依赖（可多选）');
  const first = walkTree(picks, runtime.run).nodes.find((node) => node[0] === 'input');
  first[1].onChange({ target: { checked: true } });
  view = snapshot();
  const create = walkTree(byClass(view.nodes, 'ah-subagent-form')[0], runtime.run).nodes
    .find((node) => node[0] === 'button' && textOfNode(node, runtime.run).includes('创建'));
  create[1].onClick();
  await flushAsync();
  const post = calls.find((call) => String(call?.url).endsWith('/subagents'));
  assert.ok(post, 'POST /subagents');
  assert.equal(post.init.method, 'POST');
  assert.deepEqual(plain(JSON.parse(post.init.body)), {
    parent_id: 'team-1',
    name: '补集成测试',
    agent: 'codex',
    providerId: null,
    model: 'gpt-6.2-astra',
    effort: null,
    dependsOn: ['sub-a1'],
  });
});

test('p11 子智能体: an empty roster says 还没有子智能体', async () => {
  const runtime = hookRuntime();
  const empty = { ok: true, subagents: [], digest: { total: 0, running: 0, ready: 0, blocked: 0, done: 0, failed: 0 } };
  const { probe, calls } = probeClient(runtime.hooks, {
    respond: (url) => (url.includes('/subagents?') ? JSON.stringify(empty) : null),
  });
  runtime.mount(probe.TeamModal, { overview: subagentFixture(), onClose: () => {}, onSaved: () => {} });
  await flushAsync();
  const view = walkTree(runtime.tree, runtime.run);
  const section = view.nodes.find((node) => classesOfNode(node).includes('ah-subagents-section'));
  assert.ok(section, 'the 子智能体 section always renders');
  assert.ok(textOfNode(section, runtime.run).includes('还没有子智能体'));
  assert.equal(view.nodes.filter((node) => classesOfNode(node).includes('ah-subagent')).length, 0);
  const digest = view.nodes.filter((node) => classesOfNode(node).includes('ah-subagent-digest'))[0];
  assert.ok(textOfNode(digest, runtime.run).replace(/\s+/g, ' ').includes('总计 0'));
  assert.ok(calls.some((call) => String(call?.url).includes('/subagents?parent_id=team-1')));
  // The picker-inside-modal rule is unchanged: Escape is ignored while it is open.
  assert.match(source, /if \(event\.key === 'Escape' && !picker\) onClose\?\.\(\);/);
});

/* ---------------------------------------------- p12: real agent updates surface */

/** One overview payload with the cached `/updates` snapshot the backend stores. */
function updateFixture(updates) {
  const data = pickerFixture();
  const at = new Date(2024, 4, 6, 9, 7, 0).getTime();
  data.updates = updates ?? {
    checkedAt: at,
    agents: {
      claude: { id: 'claude', current: '2.1.4', latest: '2.3.0', updateAvailable: true, kind: 'native', checkedAt: at, error: null },
      codex: { id: 'codex', current: '0.154.0', latest: '0.154.0', updateAvailable: false, kind: 'native', checkedAt: at, error: null },
      kimi: { id: 'kimi', current: '1.2.0', latest: null, updateAvailable: false, kind: 'manual', checkedAt: at, error: null },
    },
  };
  return data;
}

/** Expand one harness row and read its detail text (one row is open at a time). */
function detailReader(runtime) {
  return (name) => {
    const header = walkTree(runtime.tree, runtime.run).nodes
      .find((node) => classesOfNode(node).includes('ah-agent') && textOfNode(node, runtime.run).includes(name));
    assert.ok(header, `agent row ${name}`);
    header[1].onClick();
    const detail = walkTree(runtime.tree, runtime.run).nodes.find((node) => classesOfNode(node).includes('ah-detail'));
    assert.ok(detail, `detail for ${name}`);
    return textOfNode(detail, runtime.run).replace(/\s+/g, ' ');
  };
}

const flatText = (runtime, node) => textOfNode(node, runtime.run).replace(/\s+/g, ' ').trim();
const buttonWith = (runtime, label) => walkTree(runtime.tree, runtime.run).nodes
  .find((node) => node[0] === 'button' && flatText(runtime, node) === label);

test('p12 updates: the 智能体更新 row shows the cached check time and posts force:true', async () => {
  const runtime = hookRuntime();
  const { probe, calls } = probeClient(runtime.hooks);
  const reloads = [];
  runtime.mount(probe.FrameworkTab, { overview: { data: updateFixture(), reload: async () => { reloads.push(1); } } });
  const nodes = () => walkTree(runtime.tree, runtime.run).nodes;
  const stamp = () => nodes().find((node) => classesOfNode(node).includes('ah-update-stamp'));

  assert.equal(flatText(runtime, stamp()), '更新于 09:07', 'the cached checkedAt is the stamp');

  const check = buttonWith(runtime, '检查更新');
  assert.ok(check, '检查更新 button');
  check[1].onClick();
  // Busy before the request settles, and the rest of the page still renders.
  assert.ok(buttonWith(runtime, '检查中…'), '检查中… while the check runs');
  assert.ok(nodes().some((node) => classesOfNode(node).includes('ah-agent')), 'agent rows are never blocked');
  await flushAsync();

  const posts = calls.filter((call) => String(call.url).endsWith('/updates/check'));
  assert.equal(posts.length, 1, 'one POST /updates/check');
  assert.equal(posts[0].init.method, 'POST');
  assert.deepEqual(plain(JSON.parse(posts[0].init.body)), { force: true });
  assert.equal(reloads.length, 1, 'a check reloads the shared overview');
  assert.ok(!calls.some((call) => String(call.url).includes('/check-updates')), 'the obsolete endpoint is never called');
  assert.equal(source.match(/setInterval\(/g)?.length, 1, 'the update surface adds no second poll timer');

  // No snapshot at all: the row says so instead of claiming a check.
  const fresh = hookRuntime();
  fresh.mount(probeClient(fresh.hooks).probe.FrameworkTab, {
    overview: { data: updateFixture({ checkedAt: null, agents: {} }), reload: async () => {} },
  });
  const freshStamp = walkTree(fresh.tree, fresh.run).nodes.find((node) => classesOfNode(node).includes('ah-update-stamp'));
  assert.equal(flatText(fresh, freshStamp), '还没有检查过');
});

test('p12 updates: a failed check is one short red line that never blocks the page', async () => {
  const runtime = hookRuntime();
  const { probe, calls } = probeClient(runtime.hooks, {
    respond: (url) => (String(url).endsWith('/updates/check') ? '{"ok":false,"error":"npm registry unreachable"}' : null),
  });
  const reloads = [];
  runtime.mount(probe.FrameworkTab, { overview: { data: updateFixture(), reload: async () => { reloads.push(1); } } });
  const nodes = () => walkTree(runtime.tree, runtime.run).nodes;

  buttonWith(runtime, '检查更新')[1].onClick();
  await flushAsync();

  const error = nodes().find((node) => classesOfNode(node).includes('ah-update-error'));
  assert.ok(error, 'the check failure line');
  assert.ok(classesOfNode(error).includes('ah-error'), 'it uses the red error style');
  assert.equal(flatText(runtime, error), 'npm registry unreachable');
  assert.equal(reloads.length, 0, 'a failed check does not reload');
  assert.ok(nodes().some((node) => classesOfNode(node).includes('ah-agent')), 'the settings page still renders');
  assert.ok(!calls.some((call) => String(call.url).includes('/check-updates')));
});

test('p12 updates: AgentRow reads 已是最新 / 可更新到 Y / 需手动更新 / 检查失败 from the snapshot', () => {
  const runtime = hookRuntime();
  const { probe } = probeClient(runtime.hooks);
  runtime.mount(probe.FrameworkTab, { overview: { data: updateFixture(), reload: async () => {} } });
  const detail = detailReader(runtime);

  const claude = detail('Claude Code');
  assert.ok(claude.includes('当前 2.1.4'), 'current release');
  assert.ok(claude.includes('可更新到 2.3.0'), 'target release');
  assert.ok(buttonWith(runtime, '安装'), '安装 button');

  const codex = detail('Codex');
  assert.ok(codex.includes('当前 0.154.0') && codex.includes('已是最新'), 'up-to-date row');
  assert.equal(buttonWith(runtime, '安装'), undefined, 'no install when current');

  const kimi = detail('Kimi Code');
  assert.ok(kimi.includes('需手动更新'), 'manual kind');
  assert.ok(!kimi.includes('可更新到'), 'manual never offers a version');
  assert.equal(buttonWith(runtime, '安装'), undefined, 'manual never offers 安装');

  // An agent missing from the snapshot claims nothing at all.
  const partial = updateFixture();
  delete partial.updates.agents.kimi;
  const sparse = hookRuntime();
  sparse.mount(probeClient(sparse.hooks).probe.FrameworkTab, { overview: { data: partial, reload: async () => {} } });
  const sparseKimi = detailReader(sparse)('Kimi Code');
  assert.ok(!sparseKimi.includes('更新'), 'no 更新 line without a snapshot row');
  for (const word of ['已是最新', '可更新到', '需手动更新', '检查失败']) {
    assert.ok(!sparseKimi.includes(word), `nothing invented: ${word}`);
  }

  // A probe error collapses to one line and keeps its message.
  const broken = updateFixture();
  broken.updates.agents.codex = {
    id: 'codex', current: '0.154.0', latest: null, updateAvailable: false, kind: 'native',
    checkedAt: broken.updates.checkedAt, error: 'npm view timed out\nretrying later',
  };
  const errored = hookRuntime();
  errored.mount(probeClient(errored.hooks).probe.FrameworkTab, { overview: { data: broken, reload: async () => {} } });
  const failed = detailReader(errored)('Codex');
  assert.ok(failed.includes('检查失败'), '检查失败 word');
  assert.ok(failed.includes('npm view timed out retrying later'), 'the message is kept on one line');
  assert.ok(!failed.includes('\n'), 'a row is never multi-line');
});

test('p12 updates: 安装 posts agent_id, shows 安装中… and reloads', async () => {
  const runtime = hookRuntime();
  const { probe, calls } = probeClient(runtime.hooks, {
    respond: (url) => (String(url).endsWith('/updates/install')
      ? '{"ok":true,"result":{"ok":true,"from":"2.1.4","to":"2.3.0","commands":[["npm","install","-g","@anthropic-ai/claude-code"]],"error":null}}'
      : null),
  });
  const reloads = [];
  runtime.mount(probe.FrameworkTab, { overview: { data: updateFixture(), reload: async () => { reloads.push(1); } } });

  detailReader(runtime)('Claude Code');
  const install = buttonWith(runtime, '安装');
  assert.ok(install, '安装 button on the expandable row');
  install[1].onClick();
  const busy = buttonWith(runtime, '安装中…');
  assert.ok(busy, '安装中… while the install runs');
  assert.equal(busy[1].disabled, true, 'the button is disabled while installing');
  await flushAsync();

  const posts = calls.filter((call) => String(call.url).endsWith('/updates/install'));
  assert.equal(posts.length, 1, 'one POST /updates/install');
  assert.equal(posts[0].init.method, 'POST');
  assert.deepEqual(plain(JSON.parse(posts[0].init.body)), { agent_id: 'claude' });
  assert.equal(reloads.length, 1, 'a successful install reloads the overview');
  assert.equal(buttonWith(runtime, '安装中…'), undefined, 'busy state cleared');
  assert.equal(source.match(/setInterval\(/g)?.length, 1, 'installing adds no timer');
});

test('p12 updates: a refused install renders the backend error verbatim', async () => {
  const runtime = hookRuntime();
  const { probe, calls } = probeClient(runtime.hooks, {
    respond: (url) => (String(url).endsWith('/updates/install')
      ? '{"ok":true,"result":{"ok":false,"from":"2.1.4","to":"2.3.0","commands":[],"error":"npm exited with code 1"}}'
      : null),
  });
  const reloads = [];
  runtime.mount(probe.FrameworkTab, { overview: { data: updateFixture(), reload: async () => { reloads.push(1); } } });

  detailReader(runtime)('Claude Code');
  buttonWith(runtime, '安装')[1].onClick();
  await flushAsync();

  const failure = walkTree(runtime.tree, runtime.run).nodes
    .find((node) => classesOfNode(node).includes('ah-update-error'));
  assert.ok(failure, 'the exact failure is rendered');
  assert.equal(flatText(runtime, failure), 'npm exited with code 1');
  assert.equal(reloads.length, 0, 'a refused install keeps the snapshot');
  assert.ok(calls.some((call) => String(call.url).endsWith('/updates/install')), 'the install was attempted');
});

/* ------------------------------------------------------ stage p13: brand marks */

const LOGO_IDS = [
  'antigravity', 'claude', 'cline', 'codex', 'commandcode', 'deepseek', 'devin', 'github-copilot',
  'glm', 'grok', 'hermes', 'kilo', 'kimi', 'mimo', 'minimax', 'muse', 'omp', 'opencode', 'pi', 'zcode',
];

test('p13 parity: the generated brand marks are complete, parseable and bounded', () => {
  const logos = providerLogos();
  const ids = Object.keys(logos).sort();
  assert.deepEqual(ids, [...LOGO_IDS].sort(), 'every upstream asset has one entry');
  const bytes = Buffer.byteLength(logoBlock(), 'utf8');
  assert.ok(bytes < 400_000, `embedded marks stay small enough (${bytes} bytes)`);
  for (const id of ids) {
    const mark = logos[id];
    assert.ok(['svg-inline', 'svg-data', 'png-data'].includes(mark.kind), `${id} kind`);
    assert.equal(typeof mark.value, 'string', `${id} value`);
    assert.ok(mark.value.length > 0 && mark.value.length < 200_000, `${id} value size`);
    if (mark.kind === 'svg-inline') {
      // Monochrome marks are inline markup drawn in the theme text colour.
      assert.ok(mark.value.startsWith('<svg class="ah-logo" aria-hidden="true" focusable="false"'), `${id} inline root`);
      assert.ok(mark.value.includes('currentColor'), `${id} follows the theme`);
      assert.ok(!mark.value.includes('fill="black"'), `${id} has no baked-in black`);
      assert.ok(!mark.value.includes('#1C1C24'), `${id} has no baked-in ink`);
    } else if (mark.kind === 'svg-data') {
      assert.ok(mark.value.startsWith('data:image/svg+xml;utf8,'), `${id} svg data URI`);
      const svg = decodeURIComponent(mark.value.slice('data:image/svg+xml;utf8,'.length));
      assert.match(svg, /<svg[\s>]/, `${id} decodes to markup`);
    } else {
      assert.ok(mark.value.startsWith('data:image/png;base64,'), `${id} png data URI`);
      const png = Buffer.from(mark.value.slice('data:image/png;base64,'.length), 'base64');
      assert.deepEqual([...png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], `${id} decodes to PNG bytes`);
    }
  }
  // The ids follow src/provider-logos.ts upstream: codex signs into openai.svg,
  // whose bare black knot has to be inlined to stay readable on the dark theme.
  assert.equal(logos.codex.kind, 'svg-inline', 'codex is a monochrome mark');
  assert.ok(logos.codex.value.includes('viewBox="0 0 721 721"'), 'codex uses the OpenAI mark');
  assert.ok(decodeURIComponent(logos.claude.value.slice('data:image/svg+xml;utf8,'.length)).includes('fill="#D97757"'), 'claude keeps its colour');
  // The host asked for `@lobehub/icons`' `DeepSeek.Color`; it is embedded as a
  // colour data URI because the bundle has no build step.
  assert.equal(logos.deepseek.kind, 'svg-data');
  const deepseek = decodeURIComponent(logos.deepseek.value.slice('data:image/svg+xml;utf8,'.length));
  assert.ok(deepseek.includes('viewBox="0 0 24 24"'), 'deepseek uses the LobeHub viewBox');
  assert.ok(deepseek.includes('fill="#4D6BFE"'), 'deepseek keeps the LobeHub blue');
  assert.equal(logos.minimax.kind, 'svg-data');
  const minimax = decodeURIComponent(logos.minimax.value.slice('data:image/svg+xml;utf8,'.length));
  assert.match(minimax, /<linearGradient id="minimax-gradient"[^>]*>.*#E2167E.*#FE603C.*<\/linearGradient>/);
  assert.match(minimax, /fill="url\(#minimax-gradient\)"/);
  for (const id of ['codex', 'github-copilot', 'cline', 'devin', 'kilo', 'zcode']) {
    assert.equal(logos[id].kind, 'svg-inline', `${id} is a monochrome inline mark`);
  }
  // The block is data: no request, no script and no remote URL is introduced.
  const block = logoBlock();
  assert.doesNotMatch(block, /fetch\(|XMLHttpRequest|<script/);
  assert.match(source, /function logoIdOf\(/, 'one resolver for every row');
  assert.equal(source.match(/setInterval\(/g)?.length, 1, 'no timer added');
  assert.ok((source.match(/agentAvatar\(/g) ?? []).length >= 12, 'the mark fronts every row');
  const css = cssSource();
  assert.ok(css.includes('.ah-logo{display:block;width:100%;height:100%;object-fit:contain}'), 'logo sizing');
  assert.ok(css.includes('svg.ah-logo{fill:currentColor}'), 'inline marks take the theme ink');
  assert.ok(css.includes('.ah-avatar.has-logo,.ah-provider-icon.has-logo,.ah-picker-mark.has-logo{background:transparent;color:var(--ah-text)}'), 'no brand plate behind a real mark');
  assert.equal(source.includes('\r'), false, 'client.js stays LF');
});

test('p13 parity: agentAvatar draws the real mark and falls back to the letter tile', () => {
  const { probe } = probeClient(fakeReact());

  // A colour mark is an <img> data URI; the surrounding control keeps the name.
  const claude = probe.agentAvatar({ id: 'claude', name: 'Claude Code', color: '#D97757', letter: 'C' });
  assert.equal(claude[0], 'span');
  assert.match(claude[1].className, /\bah-avatar\b/);
  assert.match(claude[1].className, /\bhas-logo\b/);
  assert.equal(claude[1].style, null, 'no brand plate behind a real mark');
  assert.equal(claude[1]['aria-hidden'], 'true');
  const claudeMark = claude[2];
  assert.equal(claudeMark[0], 'img');
  assert.ok(claudeMark[1].src.startsWith('data:image/svg+xml;utf8,'), 'claude is a data URI');
  assert.equal(claudeMark[1]['data-provider'], 'claude');
  assert.equal(claudeMark[1].alt, '', 'decorative mark');
  assert.equal(claudeMark[1]['aria-hidden'], 'true');

  // A monochrome mark is inlined so it can follow the theme text colour.
  const copilot = probe.agentAvatar({ id: 'github-copilot', name: 'GitHub Copilot' });
  const inline = copilot[2];
  assert.equal(inline[0], 'span');
  assert.match(inline[1].className, /\bah-logo-inline\b/);
  assert.equal(inline[1]['data-provider'], 'github-copilot');
  assert.ok(inline[1].dangerouslySetInnerHTML.__html.startsWith('<svg class="ah-logo"'), 'inline svg markup');
  assert.ok(inline[1].dangerouslySetInnerHTML.__html.includes('fill="currentColor"'), 'currentColor ink');

  // A PNG asset, a worker row that only carries its harness, and the size variants.
  const kimi = probe.agentAvatar({ id: 'kimi', name: 'Kimi Code' }, 'is-sm');
  assert.ok(kimi[2][1].src.startsWith('data:image/png;base64,'), 'kimi is a PNG');
  assert.match(kimi[1].className, /\bis-sm\b/, 'size variant preserved');
  const worker = probe.agentAvatar({ id: 'worker-1', name: 'Worker 1', agent: 'codex' });
  assert.equal(worker[2][1]['data-provider'], 'codex', 'a worker row shows its harness mark');

  // An id without an asset keeps the neutral lettered tile at the logo size.
  const harbor = probe.agentAvatar({ id: 'harbor', name: 'Harbor', color: '#8B93A7', letter: 'H' });
  assert.match(harbor[1].className, /\bah-avatar\b/);
  assert.doesNotMatch(harbor[1].className, /has-logo/);
  assert.equal(harbor[1].style.background, '#8B93A7', 'lettered tiles keep the brand colour');
  assert.equal(harbor[2], 'H');

  // providerLogo itself: data URI on a sized class, lettered tile, unknown id.
  assert.equal(probe.providerLogo('kimi', 'is-sm')[1].className, 'ah-logo is-sm');
  const tile = probe.providerLogo('harbor');
  assert.equal(tile[0], 'span');
  assert.equal(tile[1].className, 'ah-logo ah-logo-tile');
  assert.equal(tile[2], 'H');
  assert.equal(probe.providerLogo('no-such-provider')[2], 'N');
  assert.equal(probe.providerLogo(null)[2], '?');
  // A provider row without a harness still resolves through the provider id.
  const row = probe.rowMark(null, 'ah-provider-icon', '', 'glm');
  assert.match(row[1].className, /has-logo/);
  assert.equal(row[2][1]['data-provider'], 'glm');
  // The resolver prefers an explicit provider id, then the harness fields.
  assert.equal(probe.logoIdOf({ id: 'claude' }, 'glm'), 'glm');
  assert.equal(probe.logoIdOf({ id: 'worker-1', agent: 'claude' }), 'claude');
  assert.equal(probe.logoIdOf({ id: 'harbor' }), null);
});

test('p13 parity: the logo generator is idempotent and inert without upstream assets', () => {
  const script = fileURLToPath(new URL('../scripts/build-provider-logos.mjs', import.meta.url));
  assert.ok(fs.existsSync(script), 'generator script');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-provider-logos-'));
  const run = (args) => execFileSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  try {
    // A synthetic asset tree proves the emitter is deterministic without the
    // upstream checkout: only the files that exist are embedded, the rest warned.
    const assets = path.join(directory, 'assets');
    fs.mkdirSync(assets);
    const mark = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4" fill="none">\n  <path d="M0 0h4v4H0z" fill="black"/>\n</svg>\n';
    fs.writeFileSync(path.join(assets, 'devin.svg'), mark);
    const target = path.join(directory, 'client.js');
    fs.writeFileSync(target, source);

    const first = run(['--assets', assets, '--target', target]);
    assert.match(first, /3\/20 marks/, 'the literal marks and one asset');
    assert.match(first, /skipped \(no upstream file\): .*claude\.svg/, 'the missing files are reported');
    const once = fs.readFileSync(target, 'utf8');
    assert.notEqual(once, source, 'the block is rewritten');
    const emitted = once.slice(once.indexOf(LOGO_OPEN) + LOGO_OPEN.length, once.indexOf(LOGO_CLOSE));
    const entry = vm.runInNewContext(`${emitted}\nPROVIDER_LOGOS`, {});
    assert.deepEqual(Object.keys(entry), ['deepseek', 'devin', 'minimax'], 'the literal marks and the present asset');
    assert.equal(entry.deepseek.kind, 'svg-data');
    assert.ok(decodeURIComponent(entry.deepseek.value.slice('data:image/svg+xml;utf8,'.length)).includes('fill="#4D6BFE"'));
    assert.equal(entry.devin.kind, 'svg-inline');
    assert.ok(entry.devin.value.includes('fill="currentColor"'), 'black ink follows the theme');
    assert.equal(once.includes('\r'), false, 'the emitted file stays LF');

    const second = run(['--assets', assets, '--target', target]);
    assert.match(second, /up to date/, 'a second run changes nothing');
    assert.equal(fs.readFileSync(target, 'utf8'), once, 'generation is idempotent');

    // A missing upstream folder is a no-op with exit code 0.
    const untouched = path.join(directory, 'client-2.js');
    fs.writeFileSync(untouched, source);
    const absent = run(['--assets', path.join(directory, 'missing'), '--target', untouched]);
    assert.match(absent, /upstream assets not found/);
    assert.match(absent, /left untouched/);
    assert.equal(fs.readFileSync(untouched, 'utf8'), source, 'no write without assets');

    // With the real upstream tree present the committed block is already current;
    // without it the generator still leaves that copy untouched.
    const fresh = path.join(directory, 'client-3.js');
    fs.writeFileSync(fresh, source);
    run(['--target', fresh]);
    assert.equal(fs.readFileSync(fresh, 'utf8'), source, 'client.js matches its generator output');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

/* --------------------------------------------------- p14: counts + worktrees */

test('p14 counts: the team badge counts running workers + in_progress tasks once', () => {
  const { probe } = loadClientProbe();
  const fixture = {
    pendingApprovals: 3,
    workers: [
      { id: 'worker-1', status: 'running' },
      { id: 'worker-2', status: 'running' },
      { id: 'worker-3', status: 'idle' },
      { id: 'worker-4', status: 'interrupted' },
    ],
    tasks: [
      // worker-1 is already counted by this task, so it is not counted twice.
      { id: 'task-1', stage: 'in_progress', workerId: 'worker-1' },
      // An in-progress task whose worker is not running still adds one unit.
      { id: 'task-2', stage: 'in_progress', workerId: 'worker-3' },
      { id: 'task-3', stage: 'review', workerId: 'worker-2' },
      { id: 'task-4', stage: 'pending', workerId: null },
      { id: 'task-5', stage: 'done', workerId: null },
    ],
  };

  const counts = probe.teamCounts(fixture);
  assert.equal(counts.inProgressTasks, 2, 'two 进行中 tasks');
  assert.equal(counts.runningWorkers, 2, 'two 运行中 workers');
  assert.equal(counts.sharedWorkers, 1, 'worker-1 already owns an in-progress task');
  assert.equal(counts.working, 3, '2 in_progress tasks + the one running worker without a task');
  assert.equal(counts.reviewTasks, 1);
  assert.equal(counts.pendingApprovals, 3);
  assert.equal(counts.workers, 4, 'idle/interrupted workers are listed but not counted as working');
  assert.equal(counts.tasks, 5);
  // The tooltip states the same numbers, so the badge can be added up by hand.
  assert.equal(
    counts.breakdown,
    '团队工作中 3 · 进行中任务 2 · 运行中工作智能体 2 · 已在执行进行中任务的 1 · 待审查 1 · 待审批 3',
  );

  // The badge renders exactly that number and carries the breakdown as its title.
  const badge = probe.teamCountNode(counts, 'ah-team-count');
  assert.equal(badge[0], 'span');
  assert.equal(badge[1].className, 'ah-team-count');
  assert.equal(badge[1]['data-team-count'], '3');
  assert.equal(badge[1].title, counts.breakdown);
  assert.equal(badge[1]['aria-label'], counts.breakdown);
  assert.equal(badge[2], '3', 'the badge text is the count, not the team size');

  // The status card's header badge is the same node: no second rule, no second number.
  assert.equal(probe.teamCountNode(counts, 'ah-trigger-count')[2], badge[2]);

  // Nothing running reads 0, never the size of the whole team (the old fallback).
  const idle = probe.teamCounts({
    workers: [{ id: 'worker-1', status: 'idle' }, { id: 'worker-2', status: 'done' }],
    tasks: [{ id: 'task-1', stage: 'pending' }, { id: 'task-2', stage: 'review' }],
  });
  assert.equal(idle.working, 0, 'an idle team counts as 0');
  assert.equal(probe.teamCountNode(idle, 'ah-team-count')[2], '0');
  assert.match(idle.breakdown, /^团队工作中 0 · 进行中任务 0 · 运行中工作智能体 0 · 待审查 1 · 待审批 0$/);
  assert.equal(probe.teamCounts(null).working, 0, 'no overview yet is 0, not a throw');
  assert.equal(probe.teamCounts({}).runningWorkers, 0);

  // One count rule, two mounts (status card header + composer), plus its styles.
  assert.ok(cssSource().includes('.ah-team-count{'), 'composer badge has a class');
  for (const mount of ["teamCountNode(counts, 'ah-trigger-count')", "teamCountNode(counts, 'ah-team-count')"]) {
    assert.ok(source.includes(mount), `badge mount ${mount}`);
  }
  const rule = source.slice(source.indexOf('function teamCounts('), source.indexOf('function teamCountNode('));
  assert.ok(rule.includes("worker.status === 'running'") && rule.includes("task.stage === 'in_progress'"), 'the counted sets');
  assert.ok(rule.includes('task.workerId'), 'the overlap is read from task.workerId');
});

test('p14 worktrees: 忘记 stays off the UI while the API cannot forget a record', () => {
  const routes = fs.readFileSync(new URL('../src/routes.js', import.meta.url), 'utf8');
  const manager = fs.readFileSync(new URL('../src/worktrees.js', import.meta.url), 'utf8');
  // The shipped surface is create / remove / prune: `remove()` flips a record to
  // `status: 'removed'` (it never drops it) and `prune()` only rewrites `missing`,
  // so neither can forget a record. No route answers DELETE /worktrees, and
  // src/routes.js is out of this task's write scope — the section therefore
  // renders no 忘记 button. This assertion is the tripwire: when the endpoint
  // lands, replace it with the two-step button test described in the task.
  assert.ok(!routes.includes("'/worktrees/forget'"), 'no /worktrees/forget route');
  // The write half of the block: POST /worktrees, /worktrees/remove, /worktrees/prune.
  const blockStart = routes.lastIndexOf("if (pathname === '/worktrees') {");
  const blockEnd = routes.indexOf("if (pathname === '/approvals') {", blockStart);
  assert.ok(blockStart > 0 && blockEnd > blockStart, 'worktree route block');
  const worktreeRoutes = routes.slice(blockStart, blockEnd);
  assert.ok(!worktreeRoutes.includes('DELETE'), 'no DELETE route for worktrees');
  assert.equal(worktreeRoutes.split("pathname === '/worktrees/").length - 1, 2, 'remove + prune only');
  assert.ok(!manager.includes('forget'), 'src/worktrees.js cannot forget a record either');
  assert.ok(!source.includes('忘记'), 'client/client.js renders no 忘记 control');

  const start = source.indexOf('function WorktreeSection(');
  const end = source.indexOf('function TeamMessagesSection(');
  assert.ok(start > 0 && end > start, 'WorktreeSection slice');
  const section = source.slice(start, end);
  // The three states the audit rows show, and the two-step removal that is wired
  // to the shipped endpoint, stay exactly as they are.
  assert.ok(section.includes("tree.status === 'removed' ? '已移除' : tree.status === 'missing' ? '缺失' : '使用中'"), '使用中/已移除/缺失 rows');
  for (const label of ['移除', '强制移除（需审批）', '取消', '创建工作树', '刷新']) {
    assert.ok(section.includes(label), `worktree control ${label}`);
  }
  // Both removal clicks post the shipped body ({ id }) and, only when armed, force.
  assert.equal(section.split("api('/worktrees/remove'").length - 1, 2, 'both removal paths post the shipped endpoint');
  assert.ok(section.includes('const body = { id: tree.id };'), 'the shipped body shape');
  assert.ok(section.includes('if (force) body.force = true;'), 'force is opt-in on the second click');
  assert.ok(section.includes('setConfirmForce(tree.id)'), 'a refused remove arms the second step');
  assert.ok(section.includes('pendingApproval'), 'the approval queue answer is surfaced, not swallowed');
  assert.ok(section.includes("h('p', { className: 'ah-note' }"), 'the Chinese hint under the list stays');
});

test('p7 live: a catalog whose latest read failed keeps its rows on screen, out of reach, with the reason', () => {
  const { probe } = probeClient(fakeReact());
  const READ = 1_700_000_500_000;
  const data = pickerFixture();
  const good = data.models.agents.codex;
  data.models.agents.codex = { ok: false, fetchedAt: READ + 5 * 60_000, lastOkAt: READ, error: 'Codex model discovery timed out', models: good.models };
  const catalog = probe.buildModelCatalog(data);
  const codex = catalog.harnesses.find((item) => item.id === 'codex');
  assert.equal(codex.live, false, 'the latest read was not a success');
  assert.equal(codex.stale, true, 'but an earlier list is kept');
  assert.equal(codex.error, 'Codex model discovery timed out');
  assert.equal(codex.lastOkAt, READ);
  assert.deepEqual(plain(codex.models.map((item) => item.id)), ['default', 'gpt-6.2-sol', 'gpt-6.2-astra'], 'the kept rows');
  // A fresh read and no read at all are neither.
  assert.equal(catalog.harnesses.find((item) => item.id === 'claude').stale, false);
  const kimi = catalog.harnesses.find((item) => item.id === 'kimi');
  assert.equal(kimi.stale, false);
  assert.equal(kimi.live, false);

  const selected = [];
  const view = walkTree(probe.ModelPicker({
    data,
    initial: { agent: 'codex', model: 'default', effort: null },
    onSelect: (value) => selected.push(value),
    onClose: () => {},
    onRefresh: async () => {},
    runnableOnly: true,
  }), (component, props) => component(props));
  const text = view.texts.join(' | ');
  assert.ok(text.includes('读取失败：Codex model discovery timed out'), 'the cached reason is shown');
  assert.match(text, /以下为 \d\d:\d\d 的结果/, 'and when the kept list was read');
  assert.ok(view.nodes.some((node) => classesOfNode(node).includes('ah-link-btn') && node.includes('重试')), 'the button is 重试');
  const rows = view.nodes.filter((node) => classesOfNode(node).includes('ah-picker-model'));
  assert.equal(rows.length, 3);
  assert.ok(rows.every((node) => node[1].disabled === true), 'a failed catalog is out of reach (model-picker.ts: unavailable)');
  rows[1][1].onClick();
  assert.deepEqual(plain(selected), [], 'nothing is committed from a stale catalog');
  const rail = view.nodes.find((node) => classesOfNode(node).includes('ah-picker-harness') && textOfNode(node, (c, p) => c(p)).includes('Codex'));
  assert.ok(textOfNode(rail, (component, props) => component(props)).includes('读取失败'), 'the rail names the state');

  // A cached failure with nothing to keep shows the reason instead of a blank "not read yet".
  const bare = pickerFixture();
  bare.models.agents.codex = { ok: false, fetchedAt: READ, error: 'no verified model source', models: [] };
  const bareView = walkTree(probe.ModelPicker({
    data: bare,
    initial: { agent: 'codex', model: 'default', effort: null },
    onSelect: () => {},
    onClose: () => {},
  }), (component, props) => component(props));
  assert.ok(bareView.texts.join(' ').includes('读取失败：no verified model source'));
  assert.equal(bareView.texts.join(' ').includes('还没有读取到实时模型'), false);
});

test('p16 architect row: in session mode the architect is the conversation, and its pick switches the session model', async () => {
  // Reference: architect.rs `ModelSelection::from_session` / `apply_selection`.
  // The lead of a session-led team is the conversation, so the row shows the
  // model the session answers with, and choosing another applies it to the
  // session through the host's own verb.
  const runtime = hookRuntime();
  const { probe } = probeClient(runtime.hooks);
  const face = sessionFace(directorySnapshot());
  probe.hostServices.conversationFor = (id) => (id === 'sess-1' ? face : null);
  const data = pickerFixture();
  data.profiles = [{
    ...data.profiles[0],
    // A CLI stored under a session-led setup is not a lead: nothing would run it.
    architect: { mode: 'session', agent: 'claude', providerId: null, model: 'opus', effort: null },
    workers: [],
  }];
  runtime.mount(probe.TeamModal, { overview: data, sessionId: 'sess-1', onClose: () => {}, onSaved: () => {} });
  const view = () => walkTree(runtime.tree, runtime.run);
  const byClass = (name) => view().nodes.filter((node) => classesOfNode(node).includes(name));

  const row = byClass('ah-architect')[0];
  assert.equal(row[1]['aria-label'], '当前对话的模型');
  assert.equal(row[1].disabled, false);
  const rowText = textOfNode(row, runtime.run);
  assert.ok(rowText.includes('当前会话'));
  assert.ok(rowText.includes('9op-DeepSeek V4.1 Flash'), "the session's own model");
  assert.ok(rowText.includes('高'), "and its reasoning effort");
  assert.equal(rowText.includes('Claude Code'), false, 'no CLI is named as the lead');
  assert.ok(view().texts.join(' ').includes('架构师就是当前对话'), 'the dialog says what the architect is in DSH');

  // Its picker lists the conversation's models, and nothing else.
  row[1].onClick();
  let panels = byClass('ah-picker'); // walk the newly mounted child before flushing its effects
  runtime.flushEffects();
  panels = byClass('ah-picker');
  assert.equal(panels[0][1]['aria-label'], '选择当前对话的模型');
  assert.equal(byClass('ah-picker-harness').length, 0, 'no CLI harness rows');
  assert.equal(
    byClass('ah-picker-side-item').filter((node) => !classesOfNode(node).includes('ah-picker-conversation')).length,
    0,
    'no recent or teams entries beside 当前对话',
  );
  const rows = byClass('ah-picker-conversation-model');
  assert.equal(rows.length, 2, 'the current provider branch starts expanded');
  const search = view().nodes.find((node) => node[0] === 'input' && classesOfNode(node).includes('ah-picker-search-input'));
  assert.equal(search[1].placeholder, '搜索 3 个模型…');
  // Its search covers those models only: no CLI model, and no custom CLI id either.
  search[1].onChange({ target: { value: 'claude' } });
  assert.equal(byClass('ah-picker-conversation-model').length, 0);
  assert.equal(byClass('ah-picker-custom').length, 0);
  assert.ok(view().texts.join(' ').includes('没有匹配“claude”的模型。'));
  search[1].onChange({ target: { value: '' } });
  byClass('ah-architect-tree-toggle').find((node) => node[1]['data-architect-tree-provider'] === 'deepseek-account')[1].onClick();
  assert.equal(byClass('ah-picker-conversation-model').length, 3);

  // Choosing one applies it to the session at once, through the host's verb.
  byClass('ah-picker-conversation-model')
    .find((node) => textOfNode(node, runtime.run).includes('DeepSeek V4.1 Pro'))[1].onClick();
  await flushAsync();
  assert.deepEqual(plain(face.selections), [{ provider: 'deepseek-account', model: 'deepseek-v4.1-pro' }]);
  assert.equal(byClass('ah-picker').length, 0, 'the picker closes on an accepted pick');
  // The row follows the session, as the composer seat does.
  assert.ok(textOfNode(byClass('ah-architect')[0], runtime.run).includes('DeepSeek V4.1 Pro'));

  // The reasoning effort is the session's too: a click is saved at once.
  byClass('ah-architect')[0][1].onClick();
  const low = byClass('ah-picker-effort-option')[0];
  assert.equal(textOfNode(low, runtime.run), '低');
  low[1].onClick();
  await flushAsync();
  assert.deepEqual(plain(face.selections[1]), { provider: 'deepseek-account', model: 'deepseek-v4.1-pro', reasoningEffort: 'low' });
});

test('p16 architect row: without a session the row only says who leads', () => {
  const runtime = hookRuntime();
  const { probe } = probeClient(runtime.hooks);
  probe.hostServices.conversationFor = () => null;
  const data = pickerFixture();
  data.profiles = [{ ...data.profiles[0], architect: { mode: 'session', agent: null, providerId: null, model: null, effort: null }, workers: [] }];
  // Opened where no session is known (or on a host without the model service).
  for (const props of [{}, { sessionId: 'sess-x' }]) {
    runtime.mount(probe.TeamModal, { overview: data, onClose: () => {}, onSaved: () => {}, ...props });
    const nodes = walkTree(runtime.tree, runtime.run).nodes;
    const row = nodes.find((node) => classesOfNode(node).includes('ah-architect'));
    assert.equal(row[1].disabled, true, 'nothing to pick');
    assert.equal(row[1]['aria-haspopup'], undefined);
    assert.ok(textOfNode(row, runtime.run).includes('DSH 会话 agent 规划与审查'));
    row[1].onClick();
    assert.equal(walkTree(runtime.tree, runtime.run).nodes.some((node) => classesOfNode(node).includes('ah-picker')), false);
  }
});

/* -------------------------------------- p15: the composer owns one model seat */

/** A directory snapshot the way ui-model-selection's store answers for one session. */
function directorySnapshot(overrides = {}) {
  const effort = (id, name) => ({ id, name, description: `${name} reasoning` });
  return {
    current: { provider: 'relay', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' },
    routable: true,
    groups: [
      {
        id: 'relay',
        name: '9op',
        models: [
          { id: 'deepseek-v4.1-flash', name: '9op-DeepSeek V4.1 Flash', reasoning: { efforts: [effort('low', 'Low'), effort('high', 'High')], defaultEffort: 'high' } },
          { id: 'kimi-k2', name: '9op-Kimi K2', reasoning: { efforts: [] } },
        ],
      },
      {
        id: 'deepseek-account',
        name: 'deepseek-account',
        models: [
          { id: 'deepseek-v4.1-pro', name: 'DeepSeek V4.1 Pro', description: '旗舰', reasoning: { efforts: [effort('low', 'Low'), effort('high', 'High'), effort('max', 'Max')], defaultEffort: 'high' } },
        ],
      },
    ],
    failures: [],
    status: 'ready',
    pending: null,
    error: null,
    ...overrides,
  };
}

/** A store with the host's SnapshotStore face: `set` publishes to every subscriber. */
function directoryStore(initial) {
  let snapshot = initial;
  const listeners = new Set();
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(next) {
      snapshot = next;
      for (const listener of [...listeners]) listener();
    },
  };
}

/**
 * The face a session-scoped surface gets for the conversation's models: the
 * session's directory, and a `select` that records the selection and publishes
 * it the way the host does once a selection is saved.
 */
function sessionFace(snapshot) {
  const store = directoryStore(snapshot);
  const selections = [];
  return {
    available: true,
    directory: store,
    load: () => {},
    select: async (selection) => {
      selections.push(selection);
      store.set({ ...snapshot, current: selection, status: 'ready', pending: null, error: null });
      return { ok: true };
    },
    selections,
  };
}

/** One mounted ComposerModelSeat over a session directory, with the picker fixture as its overview. */
function seatClient(runtime, { snapshot, select, answer, face = {} } = {}) {
  const { probe, calls, storage, api, document } = probeClient(runtime.hooks, {
    respond: (url) => {
      const own = answer?.(String(url));
      if (own !== undefined) return own;
      return String(url).endsWith('/overview') ? JSON.stringify(pickerFixture()) : '{"ok":true}';
    },
  });
  const store = directoryStore(snapshot ?? directorySnapshot());
  const selections = [];
  const counters = { loads: 0 };
  runtime.mount(probe.ComposerModelSeat, {
    available: true,
    locked: false,
    ...face,
    directory: store,
    load: () => { counters.loads += 1; },
    select: async (selection) => {
      selections.push(selection);
      return select ? select(selection) : { ok: true };
    },
  });
  const snapshotOf = () => walkTree(runtime.tree, runtime.run);
  const byClass = (view, name) => view.nodes.filter((node) => classesOfNode(node).includes(name));
  return {
    runtime, probe, calls, storage, api, store, selections, document,
    loads: () => counters.loads,
    snapshotOf,
    byClass,
    picker: (view) => byClass(view, 'ah-picker')[0] ?? null,
    trigger: (view) => byClass(view, 'ah-model-trigger')[0] ?? null,
    open: async () => {
      byClass(snapshotOf(), 'ah-model-trigger')[0][1].onClick();
      await flushAsync();
      return snapshotOf();
    },
  };
}

test('the model seat uses the GLM route identity for its Claude-backed native terminal', async () => {
  const runtime = hookRuntime();
  const seat = seatClient(runtime, {
    snapshot: directorySnapshot({ current: { provider: 'agent-hub:glm', model: 'glm-4.7' } }),
    face: { sessionId: 'bound' },
    answer(url) {
      if (url.endsWith('/connections')) return JSON.stringify({ ok: true, tasks: {}, connections: [] });
      if (url.endsWith('/sessions/terminal-state?sessionId=bound')) {
        return JSON.stringify({ ok: true, harness: 'glm', available: true, active: false });
      }
    },
  });
  await seat.open();
  runtime.flushEffects();
  await flushAsync();
  const entry = seat.snapshotOf().nodes.find(([tag, props]) =>
    tag === 'button' && props['aria-label'] === 'GLM Coding Plan 原生终端');
  assert.ok(entry);
  entry[1].onClick();
  assert.ok(seat.snapshotOf().nodes.some(([tag, props]) =>
    tag === 'dialog' && props['aria-label'] === 'GLM Coding Plan 原生终端'));
  runtime.unmount();
});

test('the Codex model seat passes the fresh session identity from the menu to the terminal', async () => {
  const runtime = hookRuntime();
  const seat = seatClient(runtime, {
    snapshot: directorySnapshot({ current: { provider: 'agent-hub:codex', model: 'default' } }),
    face: { sessionId: 'blank' },
    answer(url) {
      if (url.endsWith('/connections')) return JSON.stringify({ ok: true, tasks: {}, connections: [] });
      if (url.endsWith('/codex-task-state?sessionId=blank')) {
        return JSON.stringify({ ok: true, consoleAvailable: true, consoleFresh: true });
      }
    },
  });
  await seat.open();
  runtime.flushEffects();
  await flushAsync();
  const entry = seat.snapshotOf().nodes.find(([tag, props]) =>
    tag === 'button' && props['aria-label'] === 'Codex 原生终端');
  assert.ok(entry);
  entry[1].onClick();
  let consoleProps;
  const opened = walkTree(runtime.tree, (component, props) => {
    if (component === seat.probe.NativeConsole) consoleProps = props;
    return runtime.run(component, props);
  });
  assert.ok(opened.nodes.some(([tag, props]) => tag === 'dialog' && props['aria-label'] === 'Codex 原生终端'));
  assert.equal(consoleProps?.fresh, true);
  runtime.unmount();
});

test('the host console command opens the matching visible session and passes the newest offer', async () => {
  const runtime = hookRuntime();
  const seat = seatClient(runtime, {
    snapshot: directorySnapshot({ current: { provider: 'agent-hub:codex', model: 'default' } }),
    face: { sessionId: 'blank' },
    answer(url) {
      if (url.endsWith('/sessions/terminal-state?sessionId=blank')) {
        return JSON.stringify({ ok: true, harness: 'codex', available: true, fresh: true });
      }
    },
  });
  const trigger = seat.trigger(seat.snapshotOf());
  trigger[1].ref.current = { getClientRects: () => [{}] };
  let executed;
  seat.api.apply({ slots: { inject() {} }, on(event, listener) { if (event === 'command/executed') executed = listener; } });
  executed('background', 'console', { kind: 'success', text: '/status' });
  executed('blank', 'console', { kind: 'error', text: '/status' });
  executed('blank', 'console', { kind: 'success', text: '/status\r/exit' });
  assert.equal(seat.calls.filter(({ url }) => url.includes('/terminal-state')).length, 0);
  executed('blank', 'console', { kind: 'success', text: '/status' });
  executed('blank', 'console', { kind: 'success', text: '/help' });
  await flushAsync();
  let consoleProps;
  walkTree(runtime.tree, (component, props) => {
    if (component === seat.probe.NativeConsole) consoleProps = props;
    return runtime.run(component, props);
  });
  assert.equal(consoleProps?.fresh, true);
  assert.equal(consoleProps?.offer.text, '/help');
  assert.equal(seat.calls.filter(({ url }) => url.endsWith('/input')).length, 0);
  runtime.unmount();
});

test('the model seat passes the Copilot route identity and approval notice to the native terminal', async () => {
  const runtime = hookRuntime();
  const catalog = pickerFixture();
  const harness = 'github-copilot';
  const name = 'GitHub Copilot CLI';
  const notice = 'Plan 模式需要手动审批。';
  catalog.agents.push({ id: harness, name, installed: true, adapter: harness });
  const seat = seatClient(runtime, {
    snapshot: directorySnapshot({ current: { provider: `agent-hub:${harness}`, model: 'probe' } }),
    face: { sessionId: 'bound' },
    answer(url) {
      if (url.endsWith('/overview')) return JSON.stringify(catalog);
      if (url.endsWith('/connections')) return JSON.stringify({ ok: true, tasks: {}, connections: [] });
      if (url.endsWith('/sessions/terminal-state?sessionId=bound')) {
        return JSON.stringify({ ok: true, harness, available: true, active: false, fresh: false, notice });
      }
    },
  });
  await seat.open();
  runtime.flushEffects();
  await flushAsync();
  const label = `${name} 原生终端`;
  const entry = seat.snapshotOf().nodes.find(([tag, props]) => tag === 'button' && props['aria-label'] === label);
  assert.ok(entry);
  entry[1].onClick();
  let consoleProps;
  const opened = walkTree(runtime.tree, (component, props) => {
    if (component === seat.probe.NativeConsole) consoleProps = props;
    return runtime.run(component, props);
  });
  assert.ok(opened.nodes.some(([tag, props]) => tag === 'dialog' && props['aria-label'] === label));
  assert.equal(consoleProps?.harness, harness);
  assert.equal(consoleProps?.fresh, false);
  assert.ok(opened.texts.includes(notice));
  runtime.unmount();
});

test('p15 model seat: the directory snapshot normalizes into the host order, names and saved effort', () => {
  const { probe } = probeClient(fakeReact());
  const view = probe.conversationCatalog(directorySnapshot());

  // DeepSeek 账号 first, then the catalog order; the account route is named by the host's own word.
  assert.deepEqual(plain(view.providers.map((item) => item.id)), ['deepseek-account', 'relay']);
  assert.equal(view.providers[0].name, 'DeepSeek 账号');
  assert.equal(view.providers[1].name, '9op');
  // A known level reads in the plugin's vocabulary; a name the plugin has no word for stays the host's.
  assert.deepEqual(plain(view.providers[0].models[0].efforts), [
    { id: 'low', name: '低' }, { id: 'high', name: '高' }, { id: 'max', name: '最高' },
  ]);
  assert.deepEqual(plain(probe.conversationCatalog(directorySnapshot({
    groups: [{ id: 'x', name: 'X', models: [{ id: 'm', name: 'M', reasoning: { efforts: [{ id: 'turbo', name: 'Turbo' }] } }] }],
  })).providers[0].models[0].efforts), [{ id: 'turbo', name: 'Turbo' }]);

  // The saved selection, its row, and the effort the next request uses.
  assert.deepEqual(plain(view.current), { provider: 'relay', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' });
  assert.equal(view.chosen.model.name, '9op-DeepSeek V4.1 Flash');
  assert.equal(view.effort, 'high');
  assert.equal(view.effortLabel, '高');
  assert.equal(view.models.length, 3, 'every provider model is one row');
  assert.equal(view.status, 'ready');

  // Without an explicit effort the model's reported default is what applies.
  const implicit = probe.conversationCatalog(directorySnapshot({ current: { provider: 'relay', model: 'kimi-k2' } }));
  assert.equal(implicit.effort, null);
  assert.equal(implicit.effortLabel, null);
  assert.deepEqual(plain(implicit.chosen.model.efforts), []);

  // A selection that left the catalog keeps its ids and the last caption the host showed.
  const lost = probe.conversationCatalog(directorySnapshot({
    current: { provider: 'gone', model: 'old-model', reasoningEffort: 'high' },
    routable: false,
    retainedEffort: 'High',
  }));
  assert.equal(lost.chosen, null);
  assert.deepEqual(plain(probe.conversationLabel(lost)), { model: 'gone/old-model', effort: 'High', waiting: false });
  // A selection that left the catalog and published nothing keeps no effort pill.
  assert.equal(probe.conversationLabel(probe.conversationCatalog(directorySnapshot({
    current: { provider: 'gone', model: 'old-model' },
  }))).effort, null);

  // Loading, unset, and a missing snapshot.
  assert.deepEqual(
    plain(probe.conversationLabel(probe.conversationCatalog({ current: null, status: 'loading', groups: [] }))),
    { model: '正在加载模型…', effort: null, waiting: true },
  );
  assert.equal(probe.conversationLabel(probe.conversationCatalog({ current: null, status: 'idle', groups: [] })).model, '请选择模型');
  const empty = probe.conversationCatalog(null);
  assert.equal(empty.status, 'idle');
  assert.deepEqual(plain(empty.providers), []);
  assert.equal(empty.current, null);

  // A failed provider is listed by name with the host's message, and a failed read keeps its text.
  const failed = probe.conversationCatalog(directorySnapshot({
    failures: [{ id: 'relay', name: '9op', message: '401 unauthorized' }, { id: 'deepseek-account', name: 'x', message: 'signed out' }],
  }));
  assert.deepEqual(plain(failed.failures), [
    { id: 'relay', name: '9op', message: '401 unauthorized' },
    { id: 'deepseek-account', name: 'DeepSeek 账号', message: 'signed out' },
  ]);
  assert.equal(probe.conversationCatalog(directorySnapshot({ status: 'error', error: 'host reset' })).error, 'host reset');
});

test('p15 model seat: the anchored panel takes the room above its trigger (model-picker.ts position)', () => {
  const { probe } = probeClient(fakeReact());
  assert.deepEqual(plain(probe.pickerPlacement({ left: 900, top: 700 }, 1280, 800, 350)),
    { width: 592, height: 350, left: 676, top: 342 }, 'a short CLI catalog remains attached to the trigger');
  // A trigger low in a wide window: 592x500, its bottom one gap above the trigger, its left edge clamped.
  assert.deepEqual(plain(probe.pickerPlacement({ left: 900, top: 700 }, 1280, 800)), { width: 592, height: 500, left: 676, top: 192 });
  // A trigger near the top-left corner: clamped to the 12px viewport padding.
  assert.deepEqual(plain(probe.pickerPlacement({ left: 0, top: 60 }, 1280, 800)), { width: 592, height: 500, left: 12, top: 12 });
  // A narrow window shrinks the panel with it.
  assert.deepEqual(plain(probe.pickerPlacement({ left: 100, top: 300 }, 400, 300)), { width: 376, height: 276, left: 12, top: 12 });
  // A very short window never goes under 120px: the panel overlaps the composer instead of leaving it.
  assert.deepEqual(plain(probe.pickerPlacement({ left: 20, top: 150 }, 360, 140)), { width: 336, height: 120, left: 12, top: 12 });
});

test('p15 model seat: composer tools open in an accessible overlay without taking space from models', async () => {
  const runtime = hookRuntime();
  const sessionId = 'composer-settings';
  const snapshot = directorySnapshot({
    current: { provider: 'agent-hub:codex', model: 'gpt-6.2-sol', reasoningEffort: 'high' },
    groups: [...directorySnapshot().groups, {
      id: 'agent-hub:codex', name: 'Codex',
      models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', reasoning: { efforts: [{ id: 'high', name: 'High' }] } }],
    }],
  });
  const seat = seatClient(runtime, {
    snapshot,
    face: { sessionId },
    answer(url) {
      if (url.endsWith('/connections')) return JSON.stringify({
        ok: true, tasks: { [sessionId]: 'codex-named' },
        connections: [
          { id: 'codex-named', name: '工作连接', provider: 'codex' },
          { id: 'codex-alt', name: '备用连接', provider: 'codex' },
        ],
      });
      if (url.endsWith('/connections/assignment')) return JSON.stringify({
        ok: true, tasks: { [sessionId]: 'codex-alt' },
        connections: [
          { id: 'codex-named', name: '工作连接', provider: 'codex' },
          { id: 'codex-alt', name: '备用连接', provider: 'codex' },
        ],
      });
      if (url.startsWith('/codex-settings?')) return JSON.stringify({ settings: { plan: false, fast: false } });
      if (url.startsWith('/codex-task-state?')) return JSON.stringify({ ok: true, running: false, consoleAvailable: false });
      if (url.startsWith('/session-goal?')) return JSON.stringify({ supported: false, nativeSessionBound: false, actions: {} });
      if (url.startsWith('/codex-jobs?')) return JSON.stringify({ supported: true, active: false, jobs: [] });
    },
  });

  let view = await seat.open();
  runtime.flushEffects();
  await flushAsync();
  view = seat.snapshotOf();
  const toggle = () => seat.snapshotOf().nodes.find((node) => node[1]?.className === 'ah-picker-composer-settings-toggle');
  const settings = () => seat.snapshotOf().nodes.find((node) => node[1]?.role === 'region' && node[1]?.['aria-label'] === '会话设置');
  const settingsAnchor = () => seat.snapshotOf().nodes.find((node) => node[1]?.className === 'ah-picker-composer-tools');
  const models = () => seat.byClass(seat.snapshotOf(), 'ah-picker-conversation-model');
  const search = () => seat.snapshotOf().nodes.find((node) => node[0] === 'input' && classesOfNode(node).includes('ah-picker-search-input'));
  const connection = view.nodes.find((node) => node[0] === 'select' && node[1]?.['aria-label'] === '当前对话的连接');
  assert.ok(connection, 'the compact connection selector stays beside 会话设置');
  assert.equal(connection[1].value, 'codex-named');
  connection[1].onChange({ target: { value: 'codex-alt' } });
  await flushAsync();
  const assignment = seat.calls.find((call) => String(call.url).endsWith('/connections/assignment'));
  assert.ok(assignment, 'the existing connection assignment route stays wired');
  assert.equal(assignment.init.method, 'PUT');
  assert.deepEqual(JSON.parse(assignment.init.body), { sessionId, connectionId: 'codex-alt' });
  assert.equal(toggle()[1]['aria-expanded'], false, 'secondary controls start collapsed');
  assert.equal(settings()[1].hidden, true);
  assert.equal(settingsAnchor()[3]?.[1]?.className, 'ah-picker-composer-settings-panel', 'the panel is positioned from the toolbar wrapper');
  assert.equal(models().length, 4, 'all current model rows remain mounted');

  const focusCalls = [];
  toggle()[1].ref.current = { focus: (options) => focusCalls.push(plain(options)) };
  search()[1].onChange({ target: { value: 'GPT' } });
  view = seat.snapshotOf();
  const rowsBeforeDisclosure = models().length;
  toggle()[1].onClick();
  view = seat.snapshotOf();
  assert.equal(toggle()[1]['aria-expanded'], true);
  assert.equal(toggle()[1]['aria-controls'], settings()[1].id);
  assert.equal(settings()[1].hidden, false);
  assert.equal(models().length, rowsBeforeDisclosure, 'opening tools does not unmount or shrink the model list');

  const escape = {
    key: 'Escape',
    preventDefault() {},
    stopPropagation() {},
  };
  seat.picker(view)[1].onKeyDown(escape);
  view = seat.snapshotOf();
  assert.equal(toggle()[1]['aria-expanded'], false, 'Escape closes settings first');
  assert.equal(settings()[1].hidden, true);
  assert.equal(search()[1].value, 'GPT', 'the search remains intact when settings close');
  assert.deepEqual(focusCalls, [{ preventScroll: true }], 'focus returns to the disclosure');

  const css = cssSource();
  assert.match(css, /\.ah-picker\.is-anchored \.ah-picker-composer-tools\{[^}]*position:relative;z-index:13/);
  assert.match(css, /\.ah-picker\.is-anchored \.ah-picker-composer-settings-panel\{[^}]*position:absolute;z-index:12;inset-block-start:calc\(100% \+ 4px\)/);
  assert.match(css, /\.ah-picker-composer-settings-scroll\{[^}]*overflow:auto/);
  assert.match(source, /window\.addEventListener\('resize', updateSettingsBounds\)/);
  assert.match(source, /window\.addEventListener\('scroll', updateSettingsBounds, true\)/);
});

test('p15 model seat: session settings height stays within the picker and a short viewport', () => {
  const { probe } = probeClient(fakeReact());
  const maxHeight = probe.composerSettingsMaxHeight;
  assert.equal(maxHeight(420, 747, 820), 323, 'the toolbar anchors the panel within the picker');
  assert.equal(maxHeight(100, 388, 400), 284, 'short viewport space is available below the toolbar');
  assert.equal(maxHeight(320, 388, 400), 64, 'the shorter picker edge is respected');
  assert.equal(maxHeight(390, 388, 400), 0, 'the panel never extends past the picker or viewport');
});

test('p15 model seat: a programmatic Codex jobs open reveals the collapsed session settings', async () => {
  const runtime = hookRuntime();
  const sessionId = 'composer-jobs';
  const seat = seatClient(runtime, {
    snapshot: directorySnapshot({
      current: { provider: 'agent-hub:codex', model: 'gpt-6.2-sol' },
      groups: [...directorySnapshot().groups, {
        id: 'agent-hub:codex', name: 'Codex',
        models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', reasoning: { efforts: [] } }],
      }],
    }),
    face: { sessionId },
    answer(url) {
      if (url.endsWith('/connections')) return JSON.stringify({ ok: true, tasks: {}, connections: [] });
      if (url.startsWith('/codex-settings?')) return JSON.stringify({ settings: { plan: false, fast: false } });
      if (url.startsWith('/codex-task-state?')) return JSON.stringify({ ok: true, running: false, consoleAvailable: false });
      if (url.startsWith('/session-goal?')) return JSON.stringify({ supported: false, nativeSessionBound: false, actions: {} });
      if (url.startsWith('/codex-jobs?')) return JSON.stringify({ supported: true, active: false, jobs: [] });
    },
  });
  await seat.open();
  runtime.flushEffects();
  await flushAsync();
  const toggle = () => seat.snapshotOf().nodes.find((node) => node[1]?.className === 'ah-picker-composer-settings-toggle');
  assert.equal(toggle()[1]['aria-expanded'], false);
  const action = [...seat.probe.codexJobsActions].find((item) => item.sessionId === sessionId);
  assert.ok(action, 'the session job command retains its programmatic opener');
  action.open();
  await flushAsync();
  seat.snapshotOf();
  runtime.flushEffects();
  await flushAsync();
  const view = seat.snapshotOf();
  assert.equal(toggle()[1]['aria-expanded'], true, 'programmatic job opening reveals the settings overlay');
  const jobsButton = seat.byClass(view, 'ah-codex-jobs-trigger')
    .find((node) => textOfNode(node, runtime.run).includes('后台任务'));
  assert.ok(jobsButton);
});

test('p15 model seat: the injected face mirrors ui-model-selection for one session', async () => {
  const { probe } = probeClient(fakeReact());
  const store = directoryStore(directorySnapshot());
  const log = { loads: 0, selections: [] };
  const models = {
    directoryFor: (id) => {
      if (id === 'missing') throw new Error('ui-model-selection: session "missing" resolved no scope');
      return {
        store,
        load: async () => { log.loads += 1; },
        select: async (selection) => { log.selections.push(selection); return { ok: true }; },
      };
    },
  };
  const sessions = { subagentAddress: (id) => (String(id).startsWith('sub/') ? 'lead' : undefined) };

  const face = probe.conversationFace(models, sessions, 's1');
  assert.equal(face.available, true);
  assert.equal(face.directory, store);
  face.load();
  await flushAsync();
  assert.equal(log.loads, 1);
  await face.select({ provider: 'relay', model: 'kimi-k2' });
  assert.deepEqual(plain(log.selections), [{ provider: 'relay', model: 'kimi-k2' }]);

  // An addressed subagent session has no entry: neither verb reaches the host.
  const sub = probe.conversationFace(models, sessions, 'sub/1');
  assert.equal(sub.available, false);
  sub.load();
  assert.equal(await sub.select({ provider: 'relay', model: 'kimi-k2' }), undefined);
  assert.equal(log.loads, 1);
  assert.equal(log.selections.length, 1);
  const runtime = hookRuntime();
  const { probe: live } = probeClient(runtime.hooks);
  runtime.mount(live.ComposerModelSeat, { ...sub, locked: false });
  assert.equal(runtime.tree, null, 'the seat renders nothing for a subagent session');

  // A session that resolves no directory fails soft the same way.
  const missing = probe.conversationFace(models, sessions, 'missing');
  assert.equal(missing.available, false);
  assert.equal(missing.directory.getSnapshot(), null);
  assert.equal(await missing.select({ provider: 'relay', model: 'kimi-k2' }), undefined);
});

test('p15 model seat: the trigger shows what answers the composer, and the panel opens on 当前对话 above it', async () => {
  const seat = seatClient(hookRuntime());
  const { runtime } = seat;

  // One read of the CLI catalog when the seat mounts, and no poll.
  await flushAsync();
  assert.deepEqual(seat.calls.map((call) => String(call.url)), ['/plugin/dsh-agent-deck/overview']);
  assert.equal(seat.calls.length, 1, 'no polling');
  let view = seat.snapshotOf();
  const first = seat.trigger(view);
  assert.ok(first, 'the seat renders its trigger');
  assert.equal(seat.byClass(view, 'ah-cli-btn').length, 1, 'one control, no second button');
  assert.equal(seat.picker(view), null, 'closed');
  assert.equal(first[1]['aria-haspopup'], 'dialog');
  assert.equal(first[1]['aria-expanded'], false);
  assert.equal(first[1]['aria-busy'], false);
  assert.equal(first[1].disabled, false);
  // The host seat's accessible name and the reference's `Model: …` tooltip.
  assert.equal(first[1]['aria-label'], '选择模型，当前 9op-DeepSeek V4.1 Flash，推理等级 高');
  assert.equal(first[1].title, '9op-DeepSeek V4.1 Flash · 推理强度 高');
  const triggerText = textOfNode(first, runtime.run);
  assert.ok(triggerText.includes('9op-DeepSeek V4.1 Flash'), 'the session model, not a CLI default');
  assert.ok(triggerText.includes('高'), 'the reasoning effort pill');
  // The mark is the harness that answers (DeepSeek), never the team's default CLI.
  assert.equal(seat.byClass(view, 'ah-logo')[0][1]['data-provider'], 'deepseek');

  view = await seat.open();
  assert.equal(seat.loads(), 1, 'opening loads the directory');
  assert.equal(seat.trigger(view)[1]['aria-expanded'], true);
  // Opening re-reads the catalog the harness rows seed from, and probes no CLI:
  // the panel opens on 当前对话.
  const requests = seat.calls.map((call) => String(call.url));
  assert.equal(requests.filter((url) => url.endsWith('/overview')).length, 2, 're-read on open');
  assert.equal(requests.filter((url) => url.endsWith('/models/discover')).length, 0);

  // Anchored, and hidden until its trigger is measured: never shown at 0,0.
  const panel = seat.picker(view);
  assert.ok(panel, 'the panel is open');
  assert.ok(seat.byClass(view, 'ah-picker-overlay')[0][1].className.includes('is-anchor'), 'no scrim');
  assert.ok(panel[1].className.includes('is-anchored'));
  assert.equal(panel[1].style.visibility, 'hidden');
  first[1].ref.current = { getBoundingClientRect: () => ({ left: 900, top: 700, right: 1100, bottom: 728 }) };
  runtime.flushEffects();
  view = seat.snapshotOf();
  assert.deepEqual(plain(seat.picker(view)[1].style), { left: '676px', top: '192px', width: '592px', height: '500px' });

  // The first view is the conversation, grouped the way the host groups it.
  const text = view.texts.join(' | ');
  assert.ok(seat.byClass(view, 'ah-picker-conversation')[0][1].className.includes('is-active'), '当前对话 is the first view');
  assert.ok(text.includes('下一条消息起生效'), 'the panel says when a pick applies');
  assert.ok(text.includes('可用模型 · 3 个'), 'the read state names the model count');
  assert.ok(text.includes('DeepSeek 账号'), 'provider groups are headed');
  assert.ok(text.includes('当前对话 · CLI 智能体'), 'harnesses sit under their own heading');
  const rows = seat.byClass(view, 'ah-picker-conversation-model');
  assert.equal(rows.length, 3);
  const active = rows.filter((node) => classesOfNode(node).includes('is-active'));
  assert.equal(active.length, 1, 'one row is in use');
  assert.equal(active[0][1]['aria-current'], 'true');
  assert.ok(textOfNode(active[0], runtime.run).includes('9op-DeepSeek V4.1 Flash'));
  const search = view.nodes.find((node) => node[0] === 'input' && classesOfNode(node).includes('ah-picker-search-input'));
  assert.equal(search[1].placeholder, '搜索 11 个模型、3 个框架…', 'the search counts the conversation models too');

  // The model in use only closes the panel.
  active[0][1].onClick();
  assert.equal(seat.selections.length, 0, 'nothing is submitted for the model in use');
  assert.equal(seat.picker(seat.snapshotOf()), null, 'closed');

  // Another model is submitted on its own: the host applies that model's default effort.
  view = await seat.open();
  seat.byClass(view, 'ah-picker-conversation-model')
    .find((node) => textOfNode(node, runtime.run).includes('DeepSeek V4.1 Pro'))[1].onClick();
  view = seat.snapshotOf();
  assert.ok(seat.byClass(view, 'ah-picker-conversation-model').every((node) => node[1].disabled === true), 'rows wait for the host');
  await flushAsync();
  assert.deepEqual(plain(seat.selections), [{ provider: 'deepseek-account', model: 'deepseek-v4.1-pro' }]);
  assert.equal(seat.picker(seat.snapshotOf()), null, 'an accepted selection closes the panel');
  assert.deepEqual(JSON.parse(seat.storage.get('ah:recent-models'))[0],
    { conversation: true, provider: 'deepseek-account', model: 'deepseek-v4.1-pro', effort: null });

  // The directory answers: the trigger follows it, as it does after a `/model` pick.
  seat.store.set(directorySnapshot({ current: { provider: 'deepseek-account', model: 'deepseek-v4.1-pro', reasoningEffort: 'high' } }));
  runtime.rerender();
  view = seat.snapshotOf();
  const triggerText2 = textOfNode(seat.trigger(view), runtime.run);
  assert.ok(triggerText2.includes('DeepSeek V4.1 Pro'), 'the trigger follows the directory');
  assert.ok(triggerText2.includes('高'));
});

test('p15 model seat: locked, busy, loading, unavailable and failed states', async () => {
  const mount = (overrides) => seatClient(hookRuntime(), { ...overrides, snapshot: directorySnapshot(overrides.snapshot) });
  const textOf = (seat, name) => textOfNode(seat.byClass(seat.snapshotOf(), name)[0], seat.runtime.run);
  // Opening the panel: the click, then the catalog read it waits for.
  const open = async (seat) => {
    seat.trigger(seat.snapshotOf())[1].onClick();
    await flushAsync();
    return seat.snapshotOf();
  };

  // Not locked by default, and disabled while the composer refuses interaction
  // (the host seat's own `locked`).
  const ready = mount({ snapshot: {} });
  assert.equal(ready.trigger(ready.snapshotOf())[1].disabled, false);
  const locked = mount({ snapshot: {}, face: { locked: true } });
  assert.equal(locked.trigger(locked.snapshotOf())[1].disabled, true, 'locked');

  // A selection in flight: the trigger is busy and its chevron gives way to a spinner.
  const busy = mount({ snapshot: { status: 'selecting', pending: { provider: 'relay', model: 'kimi-k2' } } });
  let view = busy.snapshotOf();
  assert.equal(busy.trigger(view)[1]['aria-busy'], true);
  assert.ok(textOf(busy, 'ah-model-trigger').includes('9op-DeepSeek V4.1 Flash'), 'the saved model stays while the next one is in flight');
  assert.equal(busy.byClass(view, 'ah-spinner').length, 1, 'spinner in place of the chevron');
  assert.equal(busy.byClass(view, 'ah-chevron').length, 0);

  // The first load: a prompt, never a blank control.
  const loading = mount({ snapshot: { current: null, status: 'loading', groups: [] } });
  assert.equal(textOf(loading, 'ah-model-trigger'), '正在加载模型…');
  assert.equal(loading.trigger(loading.snapshotOf())[1]['aria-label'], '正在加载模型…');
  // No model saved and nothing loading: the host seat's own prompt.
  const unset = mount({ snapshot: { current: null, routable: null } });
  assert.equal(textOf(unset, 'ah-model-trigger'), '请选择模型');

  // A stored selection that left the catalog keeps its ids on the trigger and a disabled row in the panel.
  const lost = mount({ snapshot: { current: { provider: 'gone', model: 'old-model', reasoningEffort: 'high' }, routable: false, retainedEffort: 'High' } });
  assert.equal(textOf(lost, 'ah-model-trigger'), 'gone/old-model High');
  // The panel waits for the catalog read its harness rows seed from, instead of
  // mounting on an empty default.
  lost.trigger(lost.snapshotOf())[1].onClick();
  assert.equal(lost.picker(lost.snapshotOf()), null, 'not mounted on an empty seed');
  await flushAsync();
  view = lost.snapshotOf();
  const kept = view.nodes.filter((node) => classesOfNode(node).includes('ah-picker-model') && classesOfNode(node).includes('is-active'));
  assert.equal(kept.length, 1, 'the stored selection keeps one row');
  assert.equal(kept[0][1].disabled, true, 'and it cannot be picked');
  assert.equal(textOfNode(kept[0], lost.runtime.run), 'gone/old-model 当前 · 已不可用');
  assert.equal(lost.byClass(view, 'ah-picker-conversation-model').filter((node) => classesOfNode(node).includes('is-active')).length, 0,
    'no catalog row claims a lost selection');
  // An empty catalog says so instead of showing a blank panel.
  const none = mount({ snapshot: { groups: [], current: null, routable: null } });
  assert.ok((await open(none)).texts.join(' ').includes('没有可用的模型。'));
  // A failed read offers 重试 and calls the host's load again.
  const failed = mount({ snapshot: { status: 'error', error: 'host reset', failures: [{ id: 'relay', name: '9op', message: '401 unauthorized' }] } });
  view = await open(failed);
  assert.ok(view.texts.join(' ').includes('读取失败：host reset'), 'the read failure is stated');
  assert.ok(view.texts.join(' ').includes('9op 加载失败：401 unauthorized'), 'a failed provider is named');
  const retry = view.nodes.find((node) => classesOfNode(node).includes('ah-link-btn'));
  assert.equal(textOfNode(retry, failed.runtime.run), '重试');
  const before = failed.loads();
  retry[1].onClick();
  assert.equal(failed.loads(), before + 1, '重试 asks the host again');
});

test('p15 model seat: a refused selection is reported in the panel, which stays open', async () => {
  let answer = { ok: false, error: { code: 'session/writer-held', message: 'Session is held by another writer.' } };
  // An `Error` answer is thrown by the host verb, every other value is its result.
  const seat = seatClient(hookRuntime(), { select: () => { if (answer instanceof Error) throw answer; return answer; } });
  const { runtime } = seat;
  // The first pick opens the panel; a refused one leaves it open, so the next pick reuses it.
  const pick = async () => {
    let view = seat.snapshotOf();
    if (!seat.picker(view)) view = await seat.open();
    seat.byClass(view, 'ah-picker-conversation-model')
      .find((node) => textOfNode(node, runtime.run).includes('9op-Kimi K2'))[1].onClick();
    await flushAsync();
    return seat.snapshotOf();
  };
  const alertOf = (view) => seat.byClass(view, 'ah-picker-error')[0] ?? null;

  // A held session reads in the host's own words.
  let view = await pick();
  assert.ok(seat.picker(view), 'the panel stays open');
  assert.equal(
    textOfNode(alertOf(view), runtime.run),
    '当前会话已被占用，可能是其他正在运行的 DSH 导致的（如其他 dsh web、桌面端），请退出其他正在运行的 DSH 后重试。',
  );
  assert.ok(seat.byClass(view, 'ah-picker-conversation-model').every((node) => node[1].disabled === false), 'rows are back');
  assert.equal(seat.storage.has('ah:recent-models'), false, 'a refused pick is not remembered');

  // Any other refusal keeps the host's code and message.
  answer = { ok: false, error: { code: 'model/unavailable', message: 'No such model.' } };
  view = await pick();
  assert.ok(seat.picker(view));
  assert.equal(textOfNode(alertOf(view), runtime.run), 'model/unavailable: No such model.');

  // A transport failure is reported the same way instead of breaking the composer.
  answer = new Error('connection reset');
  view = await pick();
  assert.ok(seat.picker(view));
  assert.equal(textOfNode(alertOf(view), runtime.run), 'connection reset');
});

test('p15 model seat: the effort row is the host contract for the session model and saves at once', async () => {
  const seat = seatClient(hookRuntime());
  const { runtime } = seat;
  await seat.open();
  const options = () => seat.byClass(seat.snapshotOf(), 'ah-picker-effort-option');
  const labels = () => options().map((node) => textOfNode(node, runtime.run));

  // The model reports a default (high) and two levels: exactly those two, no 默认.
  assert.deepEqual(labels(), ['低', '高']);
  assert.equal(options()[0][1]['aria-checked'], false);
  assert.equal(options()[1][1]['aria-checked'], true);
  assert.ok(options().every((node) => node[1].disabled === false));
  assert.ok(!seat.snapshotOf().texts.join(' ').includes('调整后立即保存，下一条消息起使用。'));

  // The level in use submits nothing.
  options()[1][1].onClick();
  assert.equal(seat.selections.length, 0);
  // Another level is saved for the current model at once (model-picker.ts saveEffort), and the panel stays.
  options()[0][1].onClick();
  await flushAsync();
  assert.deepEqual(plain(seat.selections), [{ provider: 'relay', model: 'deepseek-v4.1-flash', reasoningEffort: 'low' }]);
  assert.ok(seat.picker(seat.snapshotOf()), 'an effort change keeps the panel open');
  assert.deepEqual(JSON.parse(seat.storage.get('ah:recent-models'))[0],
    { conversation: true, provider: 'relay', model: 'deepseek-v4.1-flash', effort: 'low' });

  // The directory answers: the pressed level and the trigger pill follow.
  seat.store.set(directorySnapshot({ current: { provider: 'relay', model: 'deepseek-v4.1-flash', reasoningEffort: 'low' } }));
  runtime.rerender();
  assert.deepEqual(options().map((node) => node[1]['aria-checked']), [true, false]);
  assert.ok(textOfNode(seat.trigger(seat.snapshotOf()), runtime.run).includes('低'));

  // A model that publishes no level: the row says so and offers nothing to press.
  seat.store.set(directorySnapshot({ current: { provider: 'relay', model: 'kimi-k2' } }));
  runtime.rerender();
  assert.ok(options().every((node) => node[1].disabled === true));
  assert.ok(seat.snapshotOf().texts.join(' ').includes('当前模型不提供推理强度。'));
  options().length === 0 || options()[0][1].onClick();
  assert.equal(seat.selections.length, 1, 'nothing to submit');

  // No default of its own: 默认 stands for the host's own choice, beside the published levels.
  const ownGroups = [{ id: 'relay', name: '9op', models: [{ id: 'm', name: 'M', reasoning: { efforts: [{ id: 'low', name: 'Low' }] } }] }];
  seat.store.set(directorySnapshot({ current: { provider: 'relay', model: 'm' }, groups: ownGroups }));
  runtime.rerender();
  assert.deepEqual(labels(), ['默认', '低']);
  assert.equal(options()[0][1]['aria-checked'], true, 'no explicit effort reads as 默认');
  options()[1][1].onClick();
  await flushAsync();
  assert.deepEqual(plain(seat.selections[1]), { provider: 'relay', model: 'm', reasoningEffort: 'low' });
  // The host writes the level back; back to 默认 then submits the model without one.
  seat.store.set(directorySnapshot({ current: { provider: 'relay', model: 'm', reasoningEffort: 'low' }, groups: ownGroups }));
  runtime.rerender();
  assert.deepEqual(options().map((node) => node[1]['aria-checked']), [false, true]);
  options()[0][1].onClick();
  await flushAsync();
  assert.deepEqual(plain(seat.selections[2]), { provider: 'relay', model: 'm' });
});

test('p15 model seat: a CLI row selects the session provider and model once, even with an old directory', async () => {
  let finish;
  const seat = seatClient(hookRuntime(), { select: () => new Promise((resolve) => { finish = resolve; }) });
  const openCodex = async () => {
    const view = await seat.open();
    seat.byClass(view, 'ah-picker-harness').find((node) => textOfNode(node, seat.runtime.run).includes('Codex'))[1].onClick();
    return seat.snapshotOf();
  };
  const modelRow = (view) => seat.byClass(view, 'ah-picker-model')
    .find((node) => node[1]['data-option-key'] === 'codex:gpt-6.2-sol');
  let view = await openCodex();
  const row = modelRow(view);
  assert.equal(row[1]['aria-current'], undefined, 'a team default cannot mark the current session model');
  row[1].onClick();
  row[1].onClick();
  assert.deepEqual(plain(seat.selections), [{ provider: 'agent-hub:codex', model: 'gpt-6.2-sol' }]);
  assert.ok(seat.byClass(seat.snapshotOf(), 'ah-picker-model').every((node) => node[1].disabled));
  finish({ ok: false, error: { message: 'selection refused' } });
  await flushAsync();
  view = seat.snapshotOf();
  assert.ok(seat.picker(view));
  assert.equal(modelRow(view)[1]['aria-current'], undefined, 'a rejected pick never looks active');
  assert.equal(textOfNode(seat.byClass(view, 'ah-picker-error')[0], seat.runtime.run), 'selection refused');
  modelRow(view)[1].onClick();
  const current = seat.selections[1];
  seat.store.set(directorySnapshot({ current }));
  finish({ ok: true });
  await flushAsync();
  assert.equal(seat.picker(seat.snapshotOf()), null);
  assert.ok(!seat.calls.some((call) => String(call.url).endsWith('/defaults')));
  view = await openCodex();
  assert.equal(modelRow(view)[1]['aria-current'], 'true');
});

test('p15 model seat: choosing a cold Codex default does not copy the current Pi effort', async () => {
  const data = pickerFixture();
  data.agents.push({ ...data.agents[0], id: 'pi', name: 'Pi', adapter: 'pi' });
  delete data.models.agents.codex;
  const snapshot = directorySnapshot({
    current: { provider: 'agent-hub:pi', model: 'local', reasoningEffort: 'high' },
    groups: [{ id: 'agent-hub:pi', name: 'Pi', models: [{
      id: 'local', name: 'Local Pi model', reasoning: { efforts: [{ id: 'high', name: 'High' }] },
    }] }],
  });
  const seat = seatClient(hookRuntime(), { snapshot, answer: url => {
    if (url.endsWith('/overview')) return JSON.stringify(data);
  } });
  const view = await seat.open();
  seat.byClass(view, 'ah-picker-harness').find(node => node[1]['data-stop'] === 'codex')[1].onClick();
  const browsing = seat.snapshotOf();
  assert.ok(browsing.texts.includes('当前对话 · Local Pi model'));
  const option = seat.byClass(browsing, 'ah-picker-model').find(node => node[1]['data-option-key'] === 'default');
  assert.equal(option[1].disabled, false);
  option[1].onClick();
  await flushAsync();
  assert.deepEqual(plain(seat.selections), [{ provider: 'agent-hub:codex', model: 'default' }]);
});

test('a bare CLI pick clears its named assignment before the connection inventory arrives', async () => {
  const id = '5adf3788-7b53-48fc-a7b2-d9f6a3f63cfb';
  const stale = Promise.withResolvers();
  const after = Promise.withResolvers();
  let reads = 0;
  const inventory = tasks => JSON.stringify({ ok: true, tasks, connections: [{ id, provider: 'codex', name: 'Named Codex' }] });
  const snapshot = directorySnapshot({
    current: { provider: 'agent-hub:codex', model: 'default' },
    groups: [{ id: 'agent-hub:codex', name: 'Codex', models: [{ id: 'default', name: 'Default' }] }],
  });
  const seat = seatClient(hookRuntime(), { snapshot, face: { sessionId: 'session' }, answer: url => {
    if (url.endsWith('/models/session/selection')) return '{"ok":true,"connectionId":null}';
    if (url.endsWith('/models/session?sessionId=session')) return '{"ok":true,"pi":null,"connectionSelection":true}';
    if (url.endsWith('/connections')) {
      reads++;
      if (reads === 2) return inventory({});
      const response = reads === 1 ? stale.promise : after.promise;
      return { ok: true, status: 200, text: () => response };
    }
  } });
  const browseCodex = view => seat.byClass(view, 'ah-picker-harness').find(node => node[1]['data-stop'] === 'codex')[1].onClick();
  browseCodex(await seat.open());
  assert.equal(reads, 1);
  assert.ok(!seat.snapshotOf().texts.includes('Named Codex'));
  seat.byClass(seat.snapshotOf(), 'ah-picker-model').find(node => node[1]['data-option-key'] === 'default')[1].onClick();
  await flushAsync();
  const write = seat.calls.find(call => call.url.endsWith('/models/session/selection'));
  assert.deepEqual(JSON.parse(write.init.body), { sessionId: 'session', provider: 'agent-hub:codex', model: 'default', connectionId: null });
  assert.deepEqual(plain(seat.selections), []);
  assert.equal(JSON.parse(seat.storage.get('ah:recent-models'))[0].connectionId, null);
  assert.equal(seat.picker(seat.snapshotOf()), null);

  stale.resolve(inventory({ session: id }));
  await flushAsync();
  browseCodex(await seat.open());
  const defaultRow = seat.byClass(seat.snapshotOf(), 'ah-picker-model')
    .find(node => node[1]['data-option-key'] === 'codex:default:default');
  assert.equal(defaultRow[1]['aria-current'], 'true', 'a late read cannot restore the previous named selection');
  after.resolve(inventory({}));
});

test('older model routes cannot turn a bare Codex choice into a Pi choice', async () => {
  for (const mode of ['unassigned', 'assigned', 'combined', 'host-denied']) {
    const failure = (status, message) => ({
      ok: false, status, text: async () => JSON.stringify({ ok: false, error: { message } }),
    });
    const seat = seatClient(hookRuntime(), { face: { sessionId: 'session' }, answer: url => {
      if (url.endsWith('/models/session/selection')) {
        return mode === 'host-denied' ? failure(404, 'Unknown conversation.')
          : failure(404, 'unknown route /models/session/selection');
      }
      if (url.endsWith('/models/session?sessionId=session')) {
        return JSON.stringify({ ok: true, pi: null, ...(mode === 'combined' ? { connectionSelection: true } : {}) });
      }
      if (url.endsWith('/connections')) {
        return JSON.stringify({ ok: true, tasks: mode === 'assigned' ? { session: 'existing' } : {}, connections: [] });
      }
      if (url.endsWith('/models/session')) return '{"ok":true,"connectionId":null}';
    } });
    const view = await seat.open();
    seat.byClass(view, 'ah-picker-harness').find(node => node[1]['data-stop'] === 'codex')[1].onClick();
    seat.byClass(seat.snapshotOf(), 'ah-picker-model').find(node => node[1]['data-option-key'] === 'default')[1].onClick();
    await flushAsync();
    const oldWrites = seat.calls.filter(call => call.url.endsWith('/models/session') && call.init.method === 'PUT');
    assert.equal(oldWrites.length, Number(mode === 'combined'), mode);
    if (oldWrites.length) assert.equal(JSON.parse(oldWrites[0].init.body).provider, 'agent-hub:codex');
    assert.deepEqual(plain(seat.selections), mode === 'unassigned' ? [{ provider: 'agent-hub:codex', model: 'default' }] : [], mode);
    if (mode === 'assigned' || mode === 'host-denied') {
      assert.ok(seat.snapshotOf().texts.some(text => text.includes(mode === 'assigned' ? '再切换连接' : 'Unknown conversation.')));
    }
  }
});

test('the session picker uses named Pi models on both tabs and keeps global models out on discovery failure', async () => {
  const data = pickerFixture();
  const pi = { ...data.agents[0], id: 'pi', name: 'Pi', adapter: 'pi' };
  data.agents.push(pi);
  data.models.agents.pi = { ok: true, models: [{ id: 'global', name: 'Global model' }] };
  const snapshot = directorySnapshot({ current: { provider: 'agent-hub:pi', model: 'default' } });
  snapshot.groups.push({ id: 'agent-hub:pi', models: [{ id: 'global', name: 'Global model' }] });
  for (const result of [
    { ok: true, models: [{ id: 'default' }, { id: 'private', name: 'Named model' }] },
    { ok: false, models: [], error: 'Named connection unavailable' },
  ]) {
    const seat = seatClient(hookRuntime(), { snapshot, face: { sessionId: 'session' }, answer: (url) => {
      if (url.endsWith('/overview')) return JSON.stringify(data);
      if (url.endsWith('/models/session?sessionId=session')) return JSON.stringify({ ok: true, pi: result });
    } });
    let view = await seat.open();
    assert.equal(view.texts.includes('Global model'), false);
    assert.equal(view.texts.includes('Named model'), result.ok);
    seat.byClass(view, 'ah-picker-harness').find((node) => node[1]['data-stop'] === 'pi')[1].onClick();
    view = seat.snapshotOf();
    assert.equal(view.texts.includes('Global model'), false);
    assert.equal(view.texts.includes('Named model'), result.ok);
    if (result.ok) {
      const row = seat.byClass(view, 'ah-picker-model').find((node) => node[1]['data-option-key'] === 'pi:private');
      row[1].onClick();
      await flushAsync();
      const saved = seat.calls.find((call) => String(call.url).endsWith('/models/session') && call.init.method === 'PUT');
      assert.deepEqual(JSON.parse(saved.init.body), { sessionId: 'session', provider: 'agent-hub:pi', model: 'private' });
      assert.equal(seat.selections.length, 0);
    }
  }
});

test('named Pi previews stay read-only and select the model together with the explicit connection', async () => {
  const runtime = hookRuntime();
  const { probe, window } = probeClient(runtime.hooks);
  const data = pickerFixture();
  data.agents.push({ ...data.agents[0], id: 'pi', name: 'Pi', adapter: 'pi' });
  const previews = [], selected = [];
  const render = props => probe.ModelPicker(props);
  runtime.mount(render, {
    data,
    conversation: {
      snapshot: directorySnapshot(), connectionSelection: true,
      namedConnections: [{ id: 'north', name: 'North link', provider: 'pi' }],
      previewPi: async key => {
        previews.push(key);
        return { ok: true, models: [{ id: key + '-model', name: key + ' display' }] };
      },
      select: async selection => { selected.push(plain(selection)); return true; },
    },
  });
  const nodeWith = (attribute, value) => walkTree(runtime.tree, runtime.run).nodes.find(node => node[1]?.[attribute] === value);
  const browse = async stop => {
    runtime.flushEffects();
    nodeWith('data-stop', stop)[1].onClick();
    runtime.flushEffects();
    await flushAsync();
  };
  await browse('connection:north');
  assert.deepEqual(selected, []);
  assert.equal(nodeWith('data-option-key', 'pi:default:default-model'), undefined);
  nodeWith('data-option-key', 'north:north-model')[1].onClick();
  await flushAsync();
  await browse('pi');
  assert.equal(nodeWith('data-option-key', 'north:north-model'), undefined);
  nodeWith('data-option-key', 'pi:default:default-model')[1].onClick();
  await flushAsync();
  assert.ok(previews.includes('north') && previews.at(-1) === 'default');
  assert.deepEqual(selected, [
    { provider: 'agent-hub:pi', model: 'north-model', connectionId: 'north' },
    { provider: 'agent-hub:pi', model: 'default-model', connectionId: null },
  ]);
  const recent = JSON.parse(window.localStorage.getItem('ah:recent-models'));
  assert.deepEqual(recent.map(entry => [entry.modelName, entry.connectionId]), [['default display', null], ['north display', 'north']]);
});

test('picker search uses each named connection catalog and shares the bounded Pi reads with browsing', async () => {
  const runtime = hookRuntime();
  const { probe } = probeClient(runtime.hooks);
  const data = pickerFixture();
  data.agents.push({ ...data.agents[0], id: 'pi', name: 'Pi', adapter: 'pi' });
  data.models.agents.pi = { ok: true, models: [{ id: 'ghost', name: 'Shared widget from stale global Pi' }] };
  const choices = [], reads = [], pending = new Map();
  const connections = [
    { id: 'north', provider: 'pi', name: 'North link', revision: 1 },
    { id: 'south', provider: 'pi', name: 'South link', revision: 1 },
    { id: 'offline', provider: 'pi', name: 'Offline link', revision: 1 },
    { id: 'codex-work', provider: 'codex', name: 'Work Codex', revision: 1 },
  ];
  runtime.mount(props => probe.ModelPicker(props), {
    data,
    conversation: {
      snapshot: directorySnapshot({
        current: { provider: 'agent-hub:pi', model: 'shared' },
        groups: [{ id: 'agent-hub:pi', name: 'Pi', models: [{ id: 'shared', name: 'Shared widget' }] }],
      }),
      namedConnections: connections, currentConnectionId: 'north', connectionSelection: true,
      previewPi: key => {
        reads.push(key);
        const deferred = Promise.withResolvers();
        pending.set(key, deferred.resolve);
        return deferred.promise;
      },
      select: async selection => { choices.push(plain(selection)); return true; },
    },
  });
  const view = () => walkTree(runtime.tree, runtime.run);
  const find = (prop, value) => view().nodes.find(node => node[1]?.[prop] === value);
  const search = value => {
    find('type', 'search')[1].onChange({ target: { value } });
    runtime.flushEffects();
  };
  const finish = async (key, entry) => {
    pending.get(key)(entry);
    await flushAsync();
    runtime.flushEffects();
  };
  const models = (...rows) => ({ ok: true, models: rows.map(([id, name]) => ({ id, name })) });
  assert.deepEqual(reads, []);
  assert.equal(find('data-stop', 'connection:north')[1].hidden, true, 'a saved connection keeps its tab out of the rail');
  assert.equal(find('data-stop', 'connection:south')[1].hidden, true);
  const currentRow = () => find('data-option-key', 'conversation:agent-hub:pi:shared');
  const showsCheck = row => walkTree(row, runtime.run).nodes.some(node => classesOfNode(node).includes('ah-picker-model-check'));
  search('shared');
  assert.deepEqual(reads, ['default', 'north']);
  assert.ok(view().texts.includes('正在读取 Pi 连接的模型…'));
  assert.equal(showsCheck(currentRow()), true, 'the conversation row carries the check while the connection is loading');
  search('shared widget');
  assert.deepEqual(reads, ['default', 'north']);
  await finish('north', models(['shared', 'Shared widget'], ['private', 'North-only model']));
  assert.deepEqual(reads, ['default', 'north', 'south']);
  assert.equal(find('data-option-key', 'north:shared')[1]['aria-current'], 'true');
  assert.equal(currentRow()[1]['aria-current'], 'true');
  assert.ok(classesOfNode(currentRow()).includes('is-current-summary'));
  assert.equal(showsCheck(currentRow()), false, 'the conversation row keeps its semantics without a duplicate check');
  assert.equal(showsCheck(find('data-option-key', 'north:shared')), true);
  await finish('default', models(['home', 'Default-only model']));
  assert.deepEqual(reads, ['default', 'north', 'south', 'offline']);
  await finish('south', models(['shared', 'Shared widget']));
  await finish('offline', { ok: false, error: 'Authorization required' });
  assert.ok(view().texts.includes('Pi · North link') && view().texts.includes('Pi · South link'));
  assert.equal(find('data-option-key', 'south:shared')[1]['aria-current'], undefined);
  assert.ok(!view().texts.includes('Shared widget from stale global Pi'));
  assert.ok(view().texts.includes('部分 Pi 连接的目录读取失败，可从左栏打开对应连接重试。'));
  assert.deepEqual(choices, []);
  find('data-option-key', 'south:shared')[1].onClick();
  await flushAsync();
  search('Offline link');
  assert.ok(view().texts.includes('读取失败 · Authorization required'));
  find('data-option-key', 'open-connection:connection:offline')[1].onClick();
  runtime.flushEffects();
  assert.ok(view().texts.includes('重试'));
  search('Default-only');
  assert.ok(find('data-option-key', 'pi:default:home'));
  search('North-only');
  assert.ok(find('data-option-key', 'north:private'));
  assert.equal(find('data-option-key', 'south:shared'), undefined);
  find('data-stop', 'connection:north')[1].onClick();
  runtime.flushEffects();
  assert.ok(find('data-option-key', 'north:private'));
  search('GPT-6.2-Sol');
  assert.ok(find('data-option-key', 'codex-work:gpt-6.2-sol'));
  find('data-option-key', 'codex:default:gpt-6.2-sol')[1].onClick();
  await flushAsync();
  find('data-stop', 'connection:codex-work')[1].onClick();
  search('custom-codex-id');
  find('data-option-key', 'custom:codex')[1].onClick();
  await flushAsync();
  assert.deepEqual(choices, [
    { provider: 'agent-hub:pi', model: 'shared', connectionId: 'south' },
    { provider: 'agent-hub:codex', model: 'gpt-6.2-sol', connectionId: null },
    { provider: 'agent-hub:codex', model: 'custom-codex-id', connectionId: 'codex-work' },
  ]);
  assert.deepEqual(reads, ['default', 'north', 'south', 'offline']);
});

test('Pi picker on older hosts refreshes the default CLI and verifies the connection again on selection', async () => {
  const data = pickerFixture();
  data.agents.push({ ...data.agents[0], id: 'pi', name: 'Pi', adapter: 'pi' });
  data.models.agents.pi = { ok: true, models: [{ id: 'stale', name: 'Old global entry' }] };
  const missing = (status, path = '/models/session') => ({
    ok: false, status, text: async () => JSON.stringify({ ok: false, error: { message: 'unknown route ' + path } }),
  });
  for (const mode of ['default', 'named', 'unknown', 'reassigned', 'server-error', 'other-404']) {
    let connections = 0;
    const seat = seatClient(hookRuntime(), { face: { sessionId: 'session' }, answer: url => {
      if (url.endsWith('/overview')) return JSON.stringify(data);
      if (url.endsWith('/models/session/selection')) return missing(404, '/models/session/selection');
      if (url.includes('/models/session?')) return mode === 'other-404'
        ? { ok: false, status: 404, text: async () => '{"ok":false,"error":{"message":"unknown session"}}' }
        : missing(mode === 'server-error' ? 500 : 404);
      if (url.endsWith('/connections')) {
        ++connections;
        if (mode === 'unknown') return '{"ok":true}';
        const assigned = mode === 'named' || (mode === 'reassigned' && connections > 2);
        return JSON.stringify({ ok: true, tasks: assigned ? { session: 'c' } : {}, connections: [{ id: 'c', provider: 'pi' }] });
      }
      if (url.endsWith('/models/discover')) return JSON.stringify({ ok: true, result: { ok: true, models: [{ id: 'local', name: 'Fresh local Pi' }, { id: 'anthropic/relay', name: 'Unverified Anthropic' }, { id: 'proxy/claude', name: 'Configured proxy Claude' }] } });
    } });
    let view = await seat.open();
    seat.byClass(view, 'ah-picker-harness').find(node => node[1]['data-stop'] === 'pi')[1].onClick();
    view = seat.snapshotOf();
    const useLocal = ['default', 'reassigned'].includes(mode);
    const discovered = seat.calls.filter(call => call.url.endsWith('/models/discover'));
    assert.equal(discovered.length, Number(useLocal), mode);
    assert.equal(view.texts.includes('Old global entry'), false, mode);
    assert.equal(view.texts.includes('Fresh local Pi'), useLocal, mode);
    assert.equal(view.texts.includes('Unverified Anthropic'), false, mode);
    assert.equal(view.texts.includes('Configured proxy Claude'), useLocal, mode);
    if (useLocal) {
      assert.ok(view.texts.some(line => line.includes('旧版宿主无法核验 Anthropic')));
      assert.deepEqual(JSON.parse(discovered[0].init.body), { agent_id: 'pi', force: true });
      seat.byClass(view, 'ah-picker-model').find(node => node[1]['data-option-key'] === 'pi:local')[1].onClick();
      await flushAsync();
      assert.equal(seat.selections.length, mode === 'default' ? 1 : 0, mode);
      assert.equal(seat.calls.some(call => call.url.endsWith('/models/session') && call.init.method === 'PUT'), false);
    }
  }
});

test('p7 picker: a query that is no listed model becomes a custom id row, except for a harness that takes only advertised ids', async () => {
  const runtime = hookRuntime();
  const { probe, window: pickerWindow } = probeClient(runtime.hooks);
  const data = pickerFixture();
  data.agents.push({
    id: 'github-copilot', name: 'GitHub Copilot CLI', color: '#000', letter: 'G', installed: false, adapter: 'github-copilot',
    models: ['default'], capabilities: data.agents[0].capabilities,
  });
  const chosen = [];
  const mount = (agent) => runtime.mount((props) => probe.ModelPicker(props), {
    data,
    initial: { agent, model: 'default', effort: null },
    onSelect: (value) => chosen.push(value),
    onClose: () => {},
    onRefresh: async () => {},
  });
  const searchBox = () => walkTree(runtime.tree, runtime.run).nodes
    .find((node) => node[0] === 'input' && classesOfNode(node).includes('ah-picker-search-input'));
  const type = (value) => { searchBox()[1].onChange({ target: { value } }); };
  const customRows = () => walkTree(runtime.tree, runtime.run).nodes
    .filter((node) => classesOfNode(node).includes('ah-picker-custom'));

  // A release the CLI did not list: the typed id is offered with the viewed harness.
  mount('claude');
  type('claude-opus-9');
  let rows = customRows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0][1]['aria-label'], '使用“claude-opus-9” · Claude Code');
  assert.ok(textOfNode(rows[0], runtime.run).includes('使用“claude-opus-9”'));
  assert.ok(textOfNode(rows[0], runtime.run).includes('Claude Code'), 'the harness is the meta');
  rows[0][1].onClick();
  assert.deepEqual(plain(chosen), [{ agent: 'claude', providerId: null, model: 'claude-opus-9', effort: null }]);
  assert.deepEqual(JSON.parse(pickerWindow.localStorage.getItem('ah:recent-models'))[0],
    { agent: 'claude', providerId: null, model: 'claude-opus-9', effort: null }, 'remembered like any pick');
  // A search that found something is not followed by a suggestion.
  mount('claude');
  type('sonnet');
  assert.equal(customRows().length, 0);

  // github-copilot and devin take only the ids they advertise (model-catalog.ts
  // advertisedModelsOnly): no custom row, just the empty message.
  mount('github-copilot');
  type('gpt-9-custom');
  assert.equal(customRows().length, 0);
  assert.ok(walkTree(runtime.tree, runtime.run).texts.join(' ').includes('没有匹配“gpt-9-custom”的模型。'));
});

test('p7 picker: the panel says why it closed, so a caller can return focus to its trigger', async () => {
  const runtime = hookRuntime();
  const { probe } = probeClient(runtime.hooks);
  const reasons = [];
  runtime.mount((props) => probe.ModelPicker(props), {
    data: pickerFixture(),
    initial: { agent: 'claude', model: 'opus', effort: null },
    onSelect: () => {},
    onClose: (reason) => reasons.push(reason),
    onRefresh: async () => {},
  });
  const overlay = walkTree(runtime.tree, runtime.run).nodes.find((node) => classesOfNode(node).includes('ah-picker-overlay'));
  // A click outside chose somewhere else to be: the caller must not pull focus back.
  overlay[1].onClick({ target: overlay, currentTarget: overlay });
  assert.deepEqual(reasons, ['backdrop']);
  const closeButton = walkTree(runtime.tree, runtime.run).nodes.find((node) => classesOfNode(node).includes('ah-icon-btn'));
  closeButton[1].onClick();
  assert.deepEqual(reasons, ['backdrop', 'button']);
  const sonnet = walkTree(runtime.tree, runtime.run).nodes
    .find((node) => classesOfNode(node).includes('ah-picker-model') && textOfNode(node, runtime.run).includes('Claude Sonnet 5'));
  sonnet[1].onClick();
  assert.deepEqual(reasons, ['backdrop', 'button', 'save']);
});

test('p15 model seat: search covers the conversation models, and 最近使用 replays its picks', async () => {
  const seat = seatClient(hookRuntime());
  const { runtime } = seat;
  const storage = seat.storage;
  storage.set('ah:recent-models', JSON.stringify([
    { conversation: true, provider: 'relay', model: 'kimi-k2', effort: null },
    { agent: 'codex', providerId: null, model: 'gpt-6.2-sol', effort: 'high' },
  ]));
  let view = await seat.open();
  const search = () => view.nodes.find((node) => node[0] === 'input' && classesOfNode(node).includes('ah-picker-search-input'));
  const text = () => view.texts.join(' | ');

  // A model id finds its conversation row, with the provider named under it.
  search()[1].onChange({ target: { value: 'kimi-k2' } });
  view = seat.snapshotOf();
  assert.ok(text().includes('当前对话'), 'the conversation is a search group');
  const hit = seat.byClass(view, 'ah-picker-conversation-model');
  assert.equal(hit.length, 1);
  assert.ok(textOfNode(hit[0], runtime.run).includes('9op-Kimi K2'));
  assert.ok(textOfNode(hit[0], runtime.run).includes('9op'), 'the provider is named');
  // A provider name lists that whole group; the conversation's name finds it too.
  search()[1].onChange({ target: { value: '9op' } });
  assert.equal(seat.byClass(seat.snapshotOf(), 'ah-picker-conversation-model').length, 3);
  search()[1].onChange({ target: { value: '对话' } });
  assert.equal(seat.byClass(seat.snapshotOf(), 'ah-picker-conversation-model').length, 3);
  // Nothing matches "zzz", and it is neither a listed model nor a harness
  // name: the one row is the custom id with the saved default's harness
  // (model-picker.ts `custom` row), so there is no empty message.
  search()[1].onChange({ target: { value: 'zzz' } });
  view = seat.snapshotOf();
  assert.equal(text().includes('没有匹配“zzz”的模型。'), false);
  const custom = seat.byClass(view, 'ah-picker-custom');
  assert.equal(custom.length, 1);
  assert.equal(custom[0][1]['aria-label'], '使用“zzz” · Claude Code');
  // A query that names a harness, one of its models, or a model a 提供方 of it
  // lists offers no custom id.
  search()[1].onChange({ target: { value: 'Claude Code' } });
  assert.equal(seat.byClass(seat.snapshotOf(), 'ah-picker-custom').length, 0);
  search()[1].onChange({ target: { value: 'gpt-6.2-sol' } });
  assert.equal(seat.byClass(seat.snapshotOf(), 'ah-picker-custom').length, 0);
  search()[1].onChange({ target: { value: 'glm-4.7' } });
  assert.equal(seat.byClass(seat.snapshotOf(), 'ah-picker-custom').length, 0);

  // 最近使用 mixes the conversation's picks with the harness ones.
  seat.byClass(view, 'ah-picker-side-item').find((node) => textOfNode(node, runtime.run).includes('最近使用'))[1].onClick();
  view = seat.snapshotOf();
  const recentRows = seat.byClass(view, 'ah-picker-model');
  assert.equal(recentRows.length, 2);
  assert.ok(textOfNode(recentRows[0], runtime.run).includes('当前对话 · kimi-k2'));
  assert.ok(textOfNode(recentRows[1], runtime.run).includes('Codex · gpt-6.2-sol · 高'));
  recentRows[0][1].onClick();
  await flushAsync();
  assert.deepEqual(plain(seat.selections), [{ provider: 'relay', model: 'kimi-k2' }], 'a conversation pick replays through the host');
  assert.equal(seat.picker(seat.snapshotOf()), null);

  // A remembered level travels with the pick (a fresh seat: the panel re-reads the list on open).
  const leveled = seatClient(hookRuntime());
  leveled.storage.set('ah:recent-models', JSON.stringify([{ conversation: true, provider: 'relay', model: 'deepseek-v4.1-flash', effort: 'low' }]));
  view = await leveled.open();
  leveled.byClass(view, 'ah-picker-side-item').find((node) => textOfNode(node, leveled.runtime.run).includes('最近使用'))[1].onClick();
  leveled.byClass(leveled.snapshotOf(), 'ah-picker-model')[0][1].onClick();
  await flushAsync();
  assert.deepEqual(plain(leveled.selections), [{ provider: 'relay', model: 'deepseek-v4.1-flash', reasoningEffort: 'low' }]);

  // Where no directory was passed (the settings, team and board pickers) the conversation's rows never show.
  const { probe, storage: plainStorage } = probeClient(fakeReact());
  plainStorage.set('ah:recent-models', JSON.stringify([
    { conversation: true, provider: 'relay', model: 'kimi-k2', effort: null },
    { agent: 'claude', providerId: null, model: 'sonnet', effort: null },
  ]));
  const plainView = walkTree(probe.ModelPicker({
    data: pickerFixture(),
    initial: { agent: 'claude', model: 'opus', effort: null },
    onSelect: () => {},
    onClose: () => {},
  }), (component, props) => component(props));
  assert.deepEqual(
    plainView.nodes.filter((node) => classesOfNode(node).includes('ah-picker-side-count')).map((node) => node[2]),
    ['1', '1'],
    'only the harness pick is recent there',
  );
  assert.equal(plainView.nodes.some((node) => classesOfNode(node).includes('ah-picker-conversation')), false, 'no 当前对话 entry');
});

test('p15 model seat: apply shadows the host model seat at a lower priority, only where the session model service exists', () => {
  const run = (services) => {
    const { probe, api } = probeClient(hookRuntime().hooks);
    const registered = [];
    const scopes = [];
    const ctx = {
      slots: {
        inject(name, register) { return register(); },
        register(options, component) { registered.push({ options, component }); return () => {}; },
      },
      effect(callback) { const dispose = callback(); assert.equal(typeof dispose, 'function'); },
    };
    // `services === false`: a shell without ctx.inject at all.
    if (services !== false) {
      ctx.inject = (deps, setup) => {
        scopes.push(deps);
        // The scope activates only once every service it names exists.
        if (deps.every((dep) => services.includes(dep))) setup({ slots: ctx.slots, modelDirectories: {}, sessions: {} });
      };
    }
    assert.doesNotThrow(() => api.apply(ctx));
    return { probe, registered, scopes };
  };

  // The service is there: the seat is taken at priority -10 (the lowest renders).
  const taken = run(['slots', 'modelDirectories', 'sessions', 'remote.session']);
  const seat = taken.registered.find((entry) => entry.options.name === 'conversation.input.model');
  assert.ok(seat, 'the model seat is registered');
  assert.equal(seat.options.priority, -10);
  assert.equal(seat.component, taken.probe.ComposerModelSeat);
  assert.deepEqual(plain(taken.scopes), [
    ['remote', 'remote.commands'], ['inputTriggers'], ['shortcuts', 'sessions', 'layout'], ['sidebarRight'],
    ['sidebarRight', 'sidebarRightTabs', 'uiWorkspace', 'uiConversation', 'sessions', 'workspaces'],
    ['sidebarRight', 'sidebarRightTabs'],
    ['sessions'],
    ['uiWorkspace'], ['workspaces'], ['uiWorkspace', 'sessions', 'conversation'], ['sessions', 'conversation'],
    ['slots', 'modelDirectories', 'sessions', 'remote.session'],
  ]);
  assert.equal(taken.probe.seatStore.getSnapshot(), true, 'the team control yields');
  // Its injected face fails soft for a session that resolves nothing.
  assert.equal(seat.options.inject('s1').available, false);
  // The other registrations are untouched, and the session-scoped ones are
  // told their session: the team dialog shows and changes that conversation.
  assert.deepEqual(
    taken.registered.map((entry) => entry.options.name).filter((name) => name !== 'conversation.input.model'),
    ['sidebar.right.tab.files.actions', 'settings.section', ...Array(11).fill('conversation.session.header.utilities'),
      'conversation.input.right', 'conversation.input.dock'],
  );
  for (const name of ['conversation.session.header.utilities', 'conversation.input.right']) {
    const entry = taken.registered.find((item) => item.options.name === name);
    assert.deepEqual(plain(entry.options.inject('sess-9')), { sessionId: 'sess-9', key: 'sess-9' }, `${name} is keyed to its session`);
  }
  const search = taken.registered.find((item) => item.options.id === 'agent-hub-thread-find');
  assert.equal(search.component, taken.probe.ThreadFindAction);
  assert.deepEqual(plain(search.options.inject('sess-9')), { sessionId: 'sess-9', key: 'sess-9' });
  const importer = taken.registered.find((item) => item.options.id === 'agent-hub-session-import');
  assert.equal(importer.component, taken.probe.SessionImportAction);
  assert.deepEqual(plain(importer.options.inject('sess-9')), { sessionId: 'sess-9', key: 'sess-9' });
  const progress = taken.registered.find(item => item.options.id === 'agent-hub-visual-progress');
  assert.equal(progress.component, taken.probe.VisualProgressAction);
  assert.deepEqual(plain(progress.options.inject('sess-9')), { sessionId: 'sess-9', key: 'sess-9' });
  // The session model directory is resolvable for any surface opened in a session.
  assert.equal(typeof taken.probe.hostServices.conversationFor, 'function');
  assert.equal(taken.probe.hostServices.conversationFor('s1').available, false, 'it fails soft too');

  // No session model service: nothing is taken and the composer keeps both of its own controls.
  const kept = run(['slots']);
  assert.equal(kept.registered.some((entry) => entry.options.name === 'conversation.input.model'), false);
  assert.equal(kept.probe.seatStore.getSnapshot(), false);
  assert.equal(kept.probe.hostServices.conversationFor, null, 'no service, nothing to resolve');
  assert.equal(kept.registered.length, 15);
  const noRemoteSession = run(['slots', 'modelDirectories', 'sessions']);
  assert.equal(noRemoteSession.probe.seatStore.getSnapshot(), false);
  const older = run(false);
  assert.equal(older.registered.length, 15);
  assert.equal(older.probe.seatStore.getSnapshot(), false);

  // An occupant already shadowing at the same priority makes the host throw: the plugin absorbs it.
  const { probe, api } = probeClient(hookRuntime().hooks);
  const ctx = {
    slots: {
      inject(name, register) { return register(); },
      register() { throw new Error('slot conversation.input.model: priority -10 is held by another plugin'); },
    },
  };
  ctx.inject = (deps, setup) => setup({ slots: ctx.slots, modelDirectories: {}, sessions: {} });
  assert.doesNotThrow(() => api.apply(ctx));
  assert.equal(probe.seatStore.getSnapshot(), false);
});

test('p15 model seat: the team control keeps its CLI button until the seat is owned', () => {
  const runtime = hookRuntime();
  const { probe, window: win } = probeClient(runtime.hooks);
  win.__composerOverview = { data: pickerFixture(), reload: async () => {} };
  const count = (name) => walkTree(runtime.tree, runtime.run).nodes.filter((node) => classesOfNode(node).includes(name)).length;
  runtime.mount((props) => probe.ComposerControls(props), {});
  assert.equal(count('ah-cli-btn'), 1, 'fallback: the CLI button carries the default selection');
  assert.equal(count('ah-team-btn'), 1);
  probe.seatStore.set(true);
  runtime.rerender();
  assert.equal(count('ah-cli-btn'), 0, 'owned: the seat is the composer\'s one model control');
  assert.equal(count('ah-team-btn'), 1, 'the team button stays');
  probe.seatStore.set(false);
  runtime.rerender();
  assert.equal(count('ah-cli-btn'), 1, 'released: the button is back');
});

test('the blank composer opens the project board through the team dialog', () => {
  const runtime = hookRuntime();
  const { probe, window: win } = probeClient(runtime.hooks);
  win.__composerOverview = { data: pickerFixture(), reload: async () => {} };
  runtime.mount(probe.ComposerControls, {});
  const nodes = () => walkTree(runtime.tree, runtime.run).nodes;
  nodes().find((node) => classesOfNode(node).includes('ah-team-btn'))[1].onClick();
  const boardButton = nodes().find((node) => node[0] === 'button' && textOfNode(node, runtime.run) === '任务看板');
  assert.ok(boardButton, 'the board can be reached before a conversation has been created');
  boardButton[1].onClick();
  const board = nodes().find((node) => node[1]?.role === 'region' && node[1]['aria-label'] === '任务看板');
  assert.ok(board);
  nodes().find((node) => node[1]?.['aria-label'] === '关闭任务看板')[1].onClick();
  assert.equal(nodes().some((node) => node[1]?.role === 'region' && node[1]['aria-label'] === '任务看板'), false);
});

test('p15 model seat: the seat follows the host compact contract and the anchored panel has no scrim', () => {
  const css = cssSource();
  assert.match(css, /\.ah-model-trigger \.ah-cli-avatar\{display:var\(--dsh-composer-model-icon-display,block\)\}/);
  assert.match(css, /\.ah-model-trigger \.ah-model-label,\.ah-model-trigger \.ah-model-effort\{display:var\(--dsh-composer-model-text-display,inline\)\}/);
  assert.match(css, /\.ah-picker-overlay\.is-anchor\{[^}]*background:transparent/);
  assert.match(css, /\.ah-picker\.is-anchored\{[^}]*position:fixed/);
  assert.match(css, /\.ah-picker-error\{/);
  const picker = source.slice(source.indexOf('function ModelPicker('), source.indexOf('function effortLabelOf('));
  // The first Esc clears the query, the next closes (model-picker.ts onEscape).
  assert.ok(picker.includes("if (query) { setQuery(''); return; }"));
  // Opening on 当前对话 probes no CLI; a conversation-only picker never does.
  assert.ok(picker.includes("const browsingHarnesses = directory === null || (side !== 'conversation' && !conversationOnly);"));
});

/* ------------------------------------ p17: harness routes of the session engine */

/** A harness route group the way the session engine registers one (src/engine.js `ENGINE_PROVIDER_PREFIX`). */
const CLAUDE_ROUTE = {
  id: 'agent-hub:claude',
  name: 'Claude Code',
  models: [
    { id: 'opus', name: 'Claude Opus 5', description: 'Most capable', reasoning: { efforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }] } },
    { id: 'sonnet', name: 'Claude Sonnet 5', reasoning: { efforts: [] } },
  ],
};
/** A route of a harness that has no brand mark: its tile is the letter on its catalog colour. */
const HARBOR_ROUTE = { id: 'agent-hub:harbor', name: 'Harbor', models: [{ id: 'h1', name: 'Harbor One', reasoning: { efforts: [] } }] };

/** The mark a row wears in front of its name, null when it has none. */
const leadingMark = (row) => row.slice(2).find((child) => classesOfNode(child).includes('ah-picker-mark')) ?? null;

test('p17 engine routes: a harness route is headed by its CLI and its rows wear that CLI mark', async () => {
  // A CLI the session engine registered is a provider group of the session
  // directory. Its rows answer as that CLI, so they show its mark where the
  // DSH agent's tile stood for the conversation.
  const data = pickerFixture();
  data.agents.push({
    id: 'harbor', name: 'Harbor', color: '#8B93A7', letter: 'H', installed: true, team: true, adapter: 'harbor',
    models: ['default'], capabilities: data.agents[1].capabilities,
  });
  const groups = [...directorySnapshot().groups, CLAUDE_ROUTE, HARBOR_ROUTE];
  const overview = (url) => (url.endsWith('/overview') ? JSON.stringify(data) : undefined);
  const seat = seatClient(hookRuntime(), { snapshot: directorySnapshot({ groups }), answer: overview });
  const { runtime } = seat;
  let view = await seat.open();
  const rowOf = (name) => seat.byClass(view, 'ah-picker-conversation-model').find((node) => textOfNode(node, runtime.run).includes(name));
  const withMark = (provider) => seat.byClass(view, 'ah-picker-conversation-model')
    .filter((node) => leadingMark(node)?.[2]?.[1]?.['data-provider'] === provider);

  assert.ok(view.texts.join(' | ').includes('可用模型 · 6 个'), 'the route models are conversation models');
  assert.deepEqual(
    seat.byClass(view, 'ah-picker-group').map((node) => textOfNode(node, runtime.run)),
    ['DeepSeek 账号', '9op', 'Claude Code', 'Harbor'],
    'every group is headed by the name the backend gave it',
  );
  // The real mark of a harness that has one; the lettered tile of one that has none.
  const opus = leadingMark(rowOf('Claude Opus 5'));
  assert.match(opus[1].className, /\bah-picker-mark\b/);
  assert.match(opus[1].className, /has-logo/);
  assert.equal(opus[1].style, null, 'no brand plate behind a real mark');
  assert.equal(opus[2][1]['data-provider'], 'claude');
  const harbor = leadingMark(rowOf('Harbor One'));
  assert.equal(harbor[1].className, 'ah-picker-mark');
  assert.equal(harbor[1].style.background, '#8B93A7', 'the letter on the catalog colour');
  assert.equal(harbor[2], 'H');
  assert.ok(textOfNode(rowOf('Harbor One'), runtime.run).includes('Harbor'), 'the provider is named in a mixed list');
  // A host provider's row is as bare as before.
  assert.equal(leadingMark(rowOf('9op-Kimi K2')), null);
  assert.equal(leadingMark(rowOf('DeepSeek V4.1 Pro')), null);

  // The search results are the same rows, mark included.
  view.nodes.find((node) => node[0] === 'input' && classesOfNode(node).includes('ah-picker-search-input'))[1]
    .onChange({ target: { value: 'claude' } });
  view = seat.snapshotOf();
  assert.equal(seat.byClass(view, 'ah-picker-conversation-model').length, 6, 'a provider name lists the conversation');
  assert.equal(withMark('claude').length, 2);
  assert.equal(seat.byClass(view, 'ah-picker-custom').length, 0, 'a CLI name is never a custom id');

  // Selecting one is the host's own verb, on the route's provider, with no
  // effort the user did not pick.
  seat.byClass(view, 'ah-picker-conversation-model')
    .find((node) => textOfNode(node, runtime.run).includes('Claude Sonnet 5'))[1].onClick();
  view = seat.snapshotOf();
  assert.ok(seat.byClass(view, 'ah-picker-conversation-model').every((node) => node[1].disabled === true), 'rows wait for the host');
  await flushAsync();
  assert.deepEqual(plain(seat.selections), [{ provider: 'agent-hub:claude', model: 'sonnet' }]);
  assert.equal(seat.picker(seat.snapshotOf()), null, 'an accepted selection closes the panel');
  assert.deepEqual(JSON.parse(seat.storage.get('ah:recent-models'))[0],
    { conversation: true, provider: 'agent-hub:claude', model: 'sonnet', effort: null }, 'remembered like any pick');

  // The trigger's mark is the CLI that answers the composer now.
  seat.store.set(directorySnapshot({ groups, current: { provider: 'agent-hub:claude', model: 'opus' } }));
  runtime.rerender();
  view = seat.snapshotOf();
  assert.equal(seat.byClass(view, 'ah-logo')[0][1]['data-provider'], 'claude');
  assert.ok(textOfNode(seat.trigger(view), runtime.run).includes('Claude Opus 5'));
  assert.equal(seat.trigger(view)[1]['aria-label'], '选择模型，当前 Claude Opus 5');
  seat.store.set(directorySnapshot({ groups, current: { provider: 'agent-hub:harbor', model: 'h1' } }));
  runtime.rerender();
  const tile = seat.byClass(seat.snapshotOf(), 'ah-cli-avatar')[0];
  assert.doesNotMatch(tile[1].className, /has-logo/);
  assert.equal(tile[1].style.background, '#8B93A7');
  assert.equal(tile[2], 'H');
  // A model that is on no route keeps the agent's mark.
  seat.store.set(directorySnapshot({ groups }));
  runtime.rerender();
  assert.equal(seat.byClass(seat.snapshotOf(), 'ah-logo')[0][1]['data-provider'], 'deepseek');

  // A route that is the only group is still headed: nothing else would say which CLI answers.
  const lone = seatClient(hookRuntime(), {
    snapshot: directorySnapshot({ groups: [CLAUDE_ROUTE], current: { provider: 'agent-hub:claude', model: 'opus' } }),
    answer: overview,
  });
  const loneView = await lone.open();
  assert.deepEqual(lone.byClass(loneView, 'ah-picker-group').map((node) => textOfNode(node, lone.runtime.run)), ['Claude Code']);
  assert.equal(
    lone.byClass(loneView, 'ah-picker-conversation-model').some((node) => textOfNode(node, lone.runtime.run).includes('Claude Code')),
    false,
    'a single group is not repeated on every row',
  );

  // A remembered conversation pick of a route wears the same mark when it is replayed.
  const recent = seatClient(hookRuntime(), { snapshot: directorySnapshot({ groups }), answer: overview });
  recent.storage.set('ah:recent-models', JSON.stringify([
    { conversation: true, provider: 'agent-hub:claude', model: 'opus', effort: null },
    { conversation: true, provider: 'relay', model: 'kimi-k2', effort: null },
  ]));
  await recent.open();
  recent.byClass(recent.snapshotOf(), 'ah-picker-side-item').find((node) => textOfNode(node, recent.runtime.run).includes('最近使用'))[1].onClick();
  const remembered = recent.byClass(recent.snapshotOf(), 'ah-picker-model');
  assert.equal(remembered.length, 2);
  assert.equal(leadingMark(remembered[0])[2][1]['data-provider'], 'claude');
  assert.equal(leadingMark(remembered[1]), null);
});

test('p17 engine routes: a CLI picked as architect takes the conversation over when its route is in the directory', async () => {
  // A harness the session engine registered answers the conversation from its
  // route, so choosing it as architect switches the session to it. A harness
  // with no route here only leads dispatched work, exactly as before.
  const runtime = hookRuntime();
  const { probe } = probeClient(runtime.hooks);
  const groups = [...directorySnapshot().groups, CLAUDE_ROUTE];
  const face = sessionFace(directorySnapshot({ groups }));
  probe.hostServices.conversationFor = (id) => (id === 'sess-1' ? face : null);
  // The fixture's saved lead is Codex, which is no engine route in this directory.
  runtime.mount(probe.TeamModal, { overview: pickerFixture(), sessionId: 'sess-1', onClose: () => {}, onSaved: () => {} });
  const view = () => walkTree(runtime.tree, runtime.run);
  const byClass = (name) => view().nodes.filter((node) => classesOfNode(node).includes(name));
  const note = () => textOfNode(byClass('ah-field-note')[0], runtime.run);
  /** Open the lead picker, browse to a harness and pick one of its rows (`bare`: its 默认 row). */
  const pickLead = async (harnessName, rowText, bare = false) => {
    byClass('ah-architect')[0][1].onClick();
    byClass('ah-picker-harness').find((node) => textOfNode(node, runtime.run).includes(harnessName))[1].onClick();
    const row = byClass('ah-picker-model').find((node) => {
      const text = textOfNode(node, runtime.run);
      return text.includes(rowText) && text.includes('默认') === bare;
    });
    assert.ok(row, `the lead picker offers ${rowText}`);
    row[1].onClick();
    await flushAsync();
    // The host publishes the saved selection; the dialog is told, as React would.
    runtime.rerender();
  };

  assert.ok(note().includes('Codex 负责派发出去的工作的规划和审查，但还不能回答当前对话。'), 'a harness with no route cannot answer yet');
  assert.ok(textOfNode(byClass('ah-architect')[0], runtime.run).includes('Codex'));

  // Claude Code's route is in the directory and offers the picked model: the
  // conversation is switched to it through the host's verb.
  await pickLead('Claude Code', 'Claude Opus 5');
  assert.deepEqual(plain(face.selections), [{ provider: 'agent-hub:claude', model: 'opus' }], 'the route provider, and no effort the user did not pick');
  assert.deepEqual(plain(face.directory.getSnapshot().current), { provider: 'agent-hub:claude', model: 'opus' });
  assert.equal(note(), 'Claude Code 从下一条消息起回答当前对话，并为派发出去的工作做规划和审查。');
  // The architect setup itself is recorded exactly as before.
  const leadRow = textOfNode(byClass('ah-architect')[0], runtime.run);
  assert.ok(leadRow.includes('Claude Code') && leadRow.includes('Claude Opus 5') && leadRow.includes('Claude Code CLI'));
  assert.equal(byClass('ah-picker').length, 0, 'the picker closed on the pick');

  // Switched away later (the composer seat does that): the directory is read live, so the note follows.
  face.directory.set(directorySnapshot({
    groups,
    current: { provider: 'deepseek-account', model: 'deepseek-v4.1-pro', reasoningEffort: 'high' },
  }));
  runtime.rerender();
  assert.equal(note(), 'Claude Code 负责派发出去的工作的规划和审查，也能回答当前对话；再选一次它的模型，当前对话就会切到它。');
  // A switch in flight already counts: the host reports it as the pending selection.
  face.directory.set(directorySnapshot({
    groups,
    current: { provider: 'deepseek-account', model: 'deepseek-v4.1-pro' },
    status: 'selecting',
    pending: { provider: 'agent-hub:claude', model: 'opus' },
  }));
  runtime.rerender();
  assert.ok(note().includes('从下一条消息起回答当前对话'), 'while the host is switching, the CLI is the one answering');
  face.directory.set(directorySnapshot({ groups, current: { provider: 'deepseek-account', model: 'deepseek-v4.1-pro' } }));
  runtime.rerender();
  assert.ok(note().includes('也能回答当前对话'), 'and back once the switch did not happen');

  // A model the route does not offer, then a harness with no route: both are
  // stored as the lead and neither is sent to the host.
  await pickLead('Claude Code', '默认', true);
  await pickLead('Codex', 'GPT-6.2-Sol');
  assert.equal(face.selections.length, 1, 'nothing was sent for a pick the directory cannot answer');
  assert.ok(note().includes('Codex 负责派发出去的工作的规划和审查，但还不能回答当前对话。'));

  // A refused switch is reported on the dialog, and the note does not claim it happened.
  face.select = async () => ({ ok: false, error: { code: 'model/unavailable', message: 'no such model' } });
  await pickLead('Claude Code', 'Claude Opus 5');
  assert.equal(
    textOfNode(byClass('ah-error')[0], runtime.run),
    '切换当前对话的模型失败：model/unavailable: no such model',
    'the refusal is stated with the host\'s own reason',
  );
  assert.ok(textOfNode(byClass('ah-architect')[0], runtime.run).includes('Claude Opus 5'), 'the architect pick itself is kept');
  assert.ok(note().includes('也能回答当前对话'), 'the CLI can answer; the conversation is just not on it');

  // Where no session is known there is no conversation to switch, and the note says so.
  const bareRuntime = hookRuntime();
  const { probe: bareProbe } = probeClient(bareRuntime.hooks);
  bareProbe.hostServices.conversationFor = () => null;
  bareRuntime.mount(bareProbe.TeamModal, { overview: pickerFixture(), sessionId: 'sess-x', onClose: () => {}, onSaved: () => {} });
  const bareNodes = () => walkTree(bareRuntime.tree, bareRuntime.run).nodes;
  const bareClick = (name, text) => bareNodes()
    .find((node) => classesOfNode(node).includes(name) && textOfNode(node, bareRuntime.run).includes(text))[1].onClick();
  bareClick('ah-architect', 'Codex');
  bareClick('ah-picker-harness', 'Claude Code');
  bareClick('ah-picker-model', 'Claude Opus 5');
  await flushAsync();
  bareRuntime.rerender();
  assert.equal(
    textOfNode(bareNodes().find((node) => classesOfNode(node).includes('ah-field-note')), bareRuntime.run),
    'Claude Code 负责派发出去的工作的规划和审查，但还不能回答当前对话。',
  );
});

test('p17 engine routes: turning to the CLI mode with a lead the row already names puts the conversation on it', async () => {
  // The architect is whoever answers. A lead saved earlier (Claude Code, Opus)
  // needs no second pick: choosing the CLI mode is choosing it for the conversation.
  const mount = (architect) => {
    const runtime = hookRuntime();
    const { probe } = probeClient(runtime.hooks);
    const groups = [...directorySnapshot().groups, CLAUDE_ROUTE];
    const face = sessionFace(directorySnapshot({ groups }));
    probe.hostServices.conversationFor = (id) => (id === 'sess-1' ? face : null);
    const overview = pickerFixture();
    overview.profiles = [{ ...overview.profiles[0], architect }];
    runtime.mount(probe.TeamModal, { overview, sessionId: 'sess-1', onClose: () => {}, onSaved: () => {} });
    const nodes = () => walkTree(runtime.tree, runtime.run).nodes;
    const text = (className) => textOfNode(nodes().find((item) => classesOfNode(item).includes(className)), runtime.run);
    return {
      face,
      runtime,
      // The mode line's link is the toggle.
      toCli: () => {
        const link = nodes().find((item) => classesOfNode(item).includes('ah-link') && textOfNode(item, runtime.run) === '使用外部 CLI');
        assert.ok(link, 'the link that turns to the CLI mode is on screen');
        link[1].onClick();
      },
      note: () => text('ah-field-note'),
    };
  };

  const saved = mount({ mode: 'session', agent: 'claude', model: 'opus', effort: null });
  assert.deepEqual(plain(saved.face.selections), [], 'opening the dialog switches nothing');
  saved.toCli();
  await flushAsync();
  saved.runtime.rerender();
  assert.deepEqual(plain(saved.face.selections), [{ provider: 'agent-hub:claude', model: 'opus' }], 'the CLI mode puts the conversation on the saved lead');
  assert.equal(saved.note(), 'Claude Code 从下一条消息起回答当前对话，并为派发出去的工作做规划和审查。');

  // A saved lead with no engine route here only leads: nothing is sent for it.
  const other = mount({ mode: 'session', agent: 'codex', model: 'gpt-6.2-sol', effort: null });
  other.toCli();
  await flushAsync();
  other.runtime.rerender();
  assert.deepEqual(plain(other.face.selections), []);
  assert.ok(other.note().includes('Codex 负责派发出去的工作的规划和审查，但还不能回答当前对话。'));
});

test('p17 engine routes: in session mode the 架构师 row picks a harness route like any other conversation model', async () => {
  // The routes sit in the session directory beside the host's providers, so the
  // session-mode picker lists them, and a pick goes through the same verb.
  const runtime = hookRuntime();
  const { probe } = probeClient(runtime.hooks);
  const groups = [...directorySnapshot().groups, CLAUDE_ROUTE];
  const face = sessionFace(directorySnapshot({ groups }));
  probe.hostServices.conversationFor = (id) => (id === 'sess-1' ? face : null);
  const data = pickerFixture();
  data.profiles = [{
    ...data.profiles[0],
    architect: { mode: 'session', agent: null, providerId: null, model: null, effort: null },
    workers: [],
  }];
  runtime.mount(probe.TeamModal, { overview: data, sessionId: 'sess-1', onClose: () => {}, onSaved: () => {} });
  const view = () => walkTree(runtime.tree, runtime.run);
  const byClass = (name) => view().nodes.filter((node) => classesOfNode(node).includes(name));
  const architectTile = () => byClass('ah-architect')[0].slice(2).find((child) => classesOfNode(child).includes('ah-avatar'));
  const opusRow = () => byClass('ah-picker-conversation-model').find((node) => textOfNode(node, runtime.run).includes('Claude Opus 5'));
  const treeBranch = (id) => byClass('ah-architect-tree-toggle')
    .find((node) => node[1]['data-architect-tree-provider'] === id);

  // The row wears the mark of what answers now: the agent's while the relay model is in use.
  assert.equal(architectTile()[2][1]['data-provider'], 'deepseek');
  byClass('ah-architect')[0][1].onClick();
  view(); // walk the newly mounted child before flushing its effects
  runtime.flushEffects();
  assert.equal(byClass('ah-picker-side').length, 0, 'the architect picker keeps its conversation-only surface');
  assert.equal(treeBranch('relay')[1]['aria-expanded'], true, 'the active host route starts expanded');
  assert.equal(treeBranch('deepseek-account')[1]['aria-expanded'], false);
  assert.equal(treeBranch('agent-hub:claude')[1]['aria-expanded'], false);
  assert.equal(byClass('ah-picker-conversation-model').length, 2, 'only the active directory branch is open');
  assert.equal(byClass('ah-picker-harness').length, 0, 'still no CLI harness rows: the route is a conversation model');
  treeBranch('deepseek-account')[1].onClick();
  treeBranch('agent-hub:claude')[1].onClick();
  assert.equal(byClass('ah-picker-conversation-model').length, 5, 'branches expand to their host-listed models');
  treeBranch('deepseek-account')[1].onClick();
  assert.equal(treeBranch('deepseek-account')[1]['aria-expanded'], false);
  assert.equal(byClass('ah-picker-conversation-model').some((node) => textOfNode(node, runtime.run).includes('DeepSeek V4.1 Pro')), false,
    'collapsed models leave the visible option list');
  treeBranch('deepseek-account')[1].onClick();
  const search = view().nodes.find((node) => node[0] === 'input' && classesOfNode(node).includes('ah-picker-search-input'));
  assert.equal(search[1].placeholder, '搜索 5 个模型…');
  assert.equal(leadingMark(opusRow())[2][1]['data-provider'], 'claude', 'the route row wears its CLI mark');
  // Search finds the route branch by its CLI name without including unrelated providers.
  search[1].onChange({ target: { value: 'Claude Code' } });
  assert.equal(byClass('ah-architect-tree-search-group').length, 1);
  assert.equal(textOfNode(byClass('ah-architect-tree-search-group')[0], runtime.run), 'Claude Code 2 个');
  assert.equal(byClass('ah-picker-conversation-model').length, 2);
  search[1].onChange({ target: { value: 'sonnet' } });
  assert.equal(byClass('ah-picker-conversation-model').length, 1);
  // ...and a query that matches nothing is still never a custom CLI id, though
  // the picker now holds the catalog that names the CLI behind a route.
  search[1].onChange({ target: { value: 'zzz' } });
  assert.equal(byClass('ah-picker-custom').length, 0);
  assert.ok(view().texts.join(' ').includes('没有匹配“zzz”的模型。'));
  search[1].onChange({ target: { value: '' } });

  // The pick is the host's verb on the route, and nothing else changes.
  opusRow()[1].onClick();
  assert.ok(byClass('ah-picker-conversation-model').every((node) => node[1].disabled === true), 'rows wait for the host');
  await flushAsync();
  assert.deepEqual(plain(face.selections), [{ provider: 'agent-hub:claude', model: 'opus' }]);
  assert.equal(byClass('ah-picker').length, 0, 'closed on the accepted pick');
  // The row follows the session: the route's model, under its CLI's mark.
  const row = byClass('ah-architect')[0];
  assert.equal(row[1]['aria-label'], '当前对话的模型');
  assert.ok(textOfNode(row, runtime.run).includes('当前会话'));
  assert.ok(textOfNode(row, runtime.run).includes('Claude Opus 5'));
  assert.match(architectTile()[1].className, /has-logo/);
  assert.equal(architectTile()[2][1]['data-provider'], 'claude');

  // The effort row is the host contract for that model — the route states no
  // default of its own, so a 默认 level leads — and a click is saved at once.
  byClass('ah-architect')[0][1].onClick();
  assert.deepEqual(byClass('ah-picker-effort-option').map((node) => textOfNode(node, runtime.run)), ['默认', '低', '高']);
  byClass('ah-picker-effort-option').find((node) => textOfNode(node, runtime.run) === '低')[1].onClick();
  await flushAsync();
  assert.deepEqual(plain(face.selections[1]), { provider: 'agent-hub:claude', model: 'opus', reasoningEffort: 'low' });
});


/* ------------------------------------------------------ Settings → 模型路由 (model-routing.ts) */

/** The path of an API call: what follows the plugin's route prefix. */
const apiPath = (url) => url.replace(/^.*?\/plugin\/[^/]+/, '');
const nodesOf = (page) => walkTree(page.runtime.tree, page.runtime.run).nodes;
const textOf = (page) => walkTree(page.runtime.tree, page.runtime.run).texts.join(' | ');
const withClass = (cls) => (node) => classesOfNode(node).includes(cls);
const withAria = (label) => (node) => node[1]?.['aria-label'] === label;
const buttonNamed = (page, label) => nodesOf(page).find((node) => node[0] === 'button' && walkTree(node, page.runtime.run).texts.join('') === label);
/** A click on a node: what the DOM hands a handler, as far as the handlers read it. */
const click = (node) => node[1].onClick?.({ stopPropagation() {}, preventDefault() {}, currentTarget: node[1], target: {} });

/**
 * The routing page over a fake backend (`probeClient`'s `respond`): what the
 * page was asked (`puts`) and what it answered. `extra(url, init)` answers a
 * route of a test's own ahead of the defaults.
 */
function routingHarness({ data, extra = null } = {}) {
  const runtime = hookRuntime();
  const puts = [];
  const gets = [];
  const answers = {
    '/routing/exclusions': { ok: true, providers: [], models: [] },
    '/routing/tiers': {
      ok: true,
      tiers: { 'claude-opus': 'S' },
      models: [
        { key: 'claude-opus', name: 'Claude Opus 5', cardId: 'claude-opus', providers: ['claude'], rated: true },
        { key: 'haiku', name: 'Claude Haiku 5.5', cardId: null, providers: ['claude'], rated: false },
      ],
    },
    '/routing/health': { ok: true, unhealthy: [] },
  };
  const { probe } = probeClient(runtime.hooks, {
    respond(url, init = {}) {
      const path = apiPath(url);
      const method = String(init.method ?? 'GET').toUpperCase();
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
      if (method === 'GET') {
        gets.push(path);
        return JSON.stringify(extra?.(url, init) ?? answers[path] ?? { ok: true });
      }
      puts.push({ path, method, body });
      const own = extra?.(url, init);
      if (own !== undefined) return JSON.stringify(own);
      if (path === '/routing') return JSON.stringify({ ok: true, routing: body.routing });
      if (path === '/routing/exclusions') return JSON.stringify({ ok: true, ...body });
      if (path === '/routing/tiers') return JSON.stringify({ ok: true, tiers: body.tiers });
      if (path === '/routing/health/clear') return JSON.stringify({ ok: true, unhealthy: [] });
      return '{"ok":true}';
    },
  });
  let reloads = 0;
  const overview = { data, reload: async () => { reloads += 1; } };
  runtime.mount((props) => probe.RoutingTab(props), { overview });
  return { runtime, puts, gets, overview, get reloads() { return reloads; } };
}

const ROUTING_FIXTURE = () => ({ ...pickerFixture(), routing: { enabled: true, mode: 'balanced', minP: 0.5 } });

test('p18 routing: the switch, the modes with the arrow keys, the minimum for 最便宜 only, and the profiler line', async () => {
  const page = routingHarness({ data: ROUTING_FIXTURE() });
  await flushAsync();
  for (const label of ['模型路由', '本地选择 Worker 模型', '模式', '分析器', '用于团队的模型', '模型分级', '试一试', '路由']) {
    assert.ok(textOf(page).includes(label), `missing label ${label}`);
  }
  // Nothing is paused: no "不可用的模型" card at all (a test below covers it).
  assert.equal(nodesOf(page).some(withClass('ah-routing-health')), false, 'no paused models, no card');
  assert.ok(textOf(page).includes('关键词启发式：'), 'the profiler line says what stands in');
  // model-routing.ts `MODES`: Cheap, Balanced, Best; the selected one is the tab stop.
  let radios = nodesOf(page).filter((node) => node[1]?.['data-mode'] !== undefined);
  assert.deepEqual(radios.map((node) => [node[1]['data-mode'], node[1]['aria-checked'], node[1].tabIndex, walkTree(node, page.runtime.run).texts.join('')]), [
    ['cheapest', false, -1, '最便宜'], ['balanced', true, 0, '均衡'], ['quality', false, -1, '最佳'],
  ]);
  assert.equal(nodesOf(page).some(withAria('最低成功率（百分比）')), false, 'the minimum is asked for 最便宜 only');
  // The segment's keys: the arrow moves, and moving is choosing (`trackSegment`).
  const group = nodesOf(page).find(withAria('路由模式'));
  const focused = [];
  group[1].onKeyDown({
    key: 'ArrowRight',
    preventDefault() {},
    // A DOM button of the segment: `data-mode` is read back as `dataset.mode`.
    currentTarget: { querySelectorAll: () => radios.map((node) => ({ dataset: { mode: node[1]['data-mode'] }, focus: () => focused.push(node[1]['data-mode']) })) },
  });
  assert.deepEqual(focused, ['quality']);
  assert.deepEqual(page.puts, [{ path: '/routing', method: 'PUT', body: { routing: { mode: 'quality' } } }]);
  await flushAsync();
  assert.equal(page.reloads, 1, 'the hub state is read again after a save');
  // A mode chosen by click; then the minimum shows, 30–90 with 50 as the fallback.
  click(radios[0]);
  assert.equal(page.puts.at(-1).body.routing.mode, 'cheapest');
  const minimum = nodesOf(page).find(withAria('最低成功率（百分比）'));
  assert.equal(minimum[1].value, 50);
  minimum[1].onBlur({ target: { value: '95' } });
  assert.deepEqual(page.puts.at(-1).body, { routing: { minP: 0.9 } });
  minimum[1].onKeyDown({ key: 'Enter', currentTarget: { value: 'abc' } });
  assert.deepEqual(page.puts.at(-1).body, { routing: { minP: 0.5 } });
  minimum[1].onKeyDown({ key: 'Enter', currentTarget: { value: '10' } });
  assert.deepEqual(page.puts.at(-1).body, { routing: { minP: 0.3 } });
  // Off: nothing is routed, and the page says so instead of failing on request.
  click(nodesOf(page).find(withAria('本地选择 Worker 模型')));
  assert.deepEqual(page.puts.at(-1).body, { routing: { enabled: false } });
  assert.ok(textOf(page).includes('路由已关闭'));
  assert.equal(buttonNamed(page, '路由')[1].disabled, true, 'and there is nothing to try');
});

test('p18 routing: 试一试 shows the pick, four alternatives and the estimate in dollars; with nothing rated the lead chooses', async () => {
  const pick = { provider: 'agent-hub:claude', agent: 'claude', agentName: 'Claude Code', model: 'opus', name: 'Claude Opus 5', pSuccess: 0.6234, pSuccessLower: 0.41, estCostUsd: 0.0039, cardId: 'claude-opus' };
  const also = (agent, model, name, cardId, pSuccess, estCostUsd) => ({ ...pick, agent, model, name, cardId, pSuccess, estCostUsd });
  let answer = {
    ok: true, mode: 'balanced', difficulty: 4, category: 'refactor', profiler: 'heuristic', latencyMs: 3, decidedBy: 'policy:max_utility',
    pick,
    ranking: [pick,
also('codex', 'gpt-6.2-sol', 'GPT-6.2-Sol', 'gpt', 0.51, 0.0139),
      also('claude', 'sonnet', 'Claude Sonnet 5', 'sonnet', 0.48, 0.0091),
      also('claude', 'haiku', 'Claude Haiku 5.5', 'haiku', 0.4, 0.0004),
      also('codex', 'gpt-6.2-astra', 'GPT-6.2-Astra', 'astra', 0.39, 0.002),
      also('codex', 'far', 'A sixth', 'sixth', 0.3, 0.001)],
  };
  const page = routingHarness({ data: ROUTING_FIXTURE(), extra: (url) => (url.endsWith('/route') ? answer : undefined) });
  await flushAsync();
  const textarea = nodesOf(page).find(withAria('要路由的任务'));
  textarea[1].onChange({ target: { value: '重构结账模块，补测试并检查并发写入。' } });
  click(buttonNamed(page, '路由'));
  assert.deepEqual(page.puts, [{ path: '/route', method: 'POST', body: { text: '重构结账模块，补测试并检查并发写入。', mode: 'balanced' } }]);
  await flushAsync();
  assert.ok(textOf(page).includes('难度 4/10 · refactor · 关键词启发式 · 3 ms'), textOf(page).slice(0, 400));
  const rows = nodesOf(page).filter(withClass('ah-route-row'));
  assert.deepEqual(rows.map((node) => walkTree(node, page.runtime.run).texts[0]), ['选中', '备选', '备选', '备选', '备选'], 'the pick and up to four others');
  const first = walkTree(rows[0], page.runtime.run).texts;
  // model-routing.ts `money`: under a cent keeps four decimals, else two.
  assert.ok(first.includes('Claude Opus 5') && first.includes('62%') && first.includes('$0.0039'), first.join(' / '));
  assert.ok(walkTree(rows[1], page.runtime.run).texts.includes('$0.01'), 'above a cent, two decimals');
  // "No rated model fits. The lead will choose."
  answer = { ok: true, mode: 'balanced', difficulty: 2, category: 'bugfix', profiler: 'heuristic', latencyMs: 1, decidedBy: 'none:all_filtered', pick: null, ranking: [], ladder: [], unrated: [] };
  click(buttonNamed(page, '路由'));
  await flushAsync();
  assert.ok(textOf(page).includes('没有评级合适的模型。由主导来选择。'));
  assert.equal(nodesOf(page).some(withClass('ah-route-row')), false);
});

test('p18 routing: 不可用的模型 lists the paused models with their countdown, and allows one or all now', async () => {
  const until = Date.now() + 5 * 60_000;
  const unhealthy = [
    { provider: 'codex', model: 'gpt-6.2-sol', reason: 'harness exploded', until, failures: 2, providerDown: false },
    { provider: 'claude', model: 'opus', reason: 'rate limited', until, failures: 1, providerDown: true },
  ];
  const cleared = [];
  const page = routingHarness({
    data: ROUTING_FIXTURE(),
    extra: (url, init) => {
      if (url.endsWith('/routing/health')) return { ok: true, unhealthy };
      if (url.endsWith('/routing/health/clear')) { cleared.push(JSON.parse(init.body)); return { ok: true, unhealthy: [] }; }
      return undefined;
    },
  });
  await flushAsync();
  // The group is rendered only while something is paused (a hidden card would still show).
  const section = () => nodesOf(page).find(withClass('ah-routing-health'));
  assert.ok(section(), 'the group is there while something is paused');
  const text = textOf(page);
  assert.ok(text.includes('GPT-6.2-Sol · Codex') && text.includes('暂停 5 分钟'), text.slice(0, 600));
  assert.equal(nodesOf(page).find(withClass('ah-routing-health-main')).find((node) => walkTree(node, page.runtime.run).texts.join('') === 'GPT-6.2-Sol · Codex')[1].title, 'harness exploded', 'the reason is in the tooltip');
  assert.ok(text.includes('Claude Opus 5 · Claude Code') && text.includes('Claude Code 的全部模型暂停 5 分钟'), 'an outage pauses the whole harness');
  // A new failure (new count) gets its own row: the reason is never stale.
  assert.deepEqual(nodesOf(page).filter(withClass('ah-routing-health-row')).map((node) => node[1].key), ['codex\ngpt-6.2-sol\n2', 'claude\nopus\n1']);
  click(nodesOf(page).find(withAria('现在允许 GPT-6.2-Sol · Codex')));
  await flushAsync();
  assert.deepEqual(cleared, [{ provider: 'codex', model: 'gpt-6.2-sol' }]);
  assert.equal(section(), undefined, 'the list the server answered is shown: nothing paused, no group');

  const all = routingHarness({
    data: ROUTING_FIXTURE(),
    extra: (url, init) => (url.endsWith('/routing/health') ? { ok: true, unhealthy } : undefined),
  });
  await flushAsync();
  click(nodesOf(all).find(withAria('现在允许全部不可用的模型')));
  assert.deepEqual(all.puts, [{ path: '/routing/health/clear', method: 'POST', body: {} }]);

  // Nothing paused: the group is not shown at all.
  const quiet = routingHarness({ data: ROUTING_FIXTURE() });
  await flushAsync();
  assert.equal(nodesOf(quiet).some(withClass('ah-routing-health')), false, 'nothing paused: the group is not rendered at all');
});

test('p18 routing: 用于团队的模型 switches a harness and single models off, counts what is on, and warns when nothing is', async () => {
  let refused = false;
  const page = routingHarness({
    data: ROUTING_FIXTURE(),
    extra: (url, init) => (refused && init.method === 'PUT' && url.endsWith('/routing/exclusions') ? { ok: false, error: { code: 'INVALID_BODY', message: 'Unknown harness "x".' } } : undefined),
  });
  await flushAsync();
  assert.ok(textOf(page).includes('7 个模型开启'), 'four Claude models and three Codex ones');
  assert.equal(nodesOf(page).some(withClass('ah-routing-pool-warning')), false);
  // A harness off: its models go with it.
  click(nodesOf(page).find(withAria('将 Codex 用于团队')));
  await flushAsync();
  assert.deepEqual(page.puts.at(-1), { path: '/routing/exclusions', method: 'PUT', body: { providers: ['codex'], models: [] } });
  assert.ok(textOf(page).includes('4 个模型开启'));
  // One model of a harness, behind the harness's disclosure.
  assert.equal(nodesOf(page).some((node) => withAria('将 Claude Opus 5（Claude Code）用于团队')(node)), false, 'hidden until the harness is expanded');
  click(nodesOf(page).find(withAria('Claude Code 的模型')));
  const haiku = nodesOf(page).find(withAria('将 Claude Haiku 5.5（Claude Code）用于团队'));
  assert.equal(haiku[1]['aria-checked'], true);
  click(nodesOf(page).find(withAria('将 Claude Opus 5（Claude Code）用于团队')));
  await flushAsync();
  assert.deepEqual(page.puts.at(-1).body, { providers: ['codex'], models: [{ provider: 'claude', model: 'opus' }] });
  assert.ok(textOf(page).includes('3 个模型开启'));
  // A refused save reverts to the last set the server confirmed.
  refused = true;
  click(nodesOf(page).find(withAria('将 Claude Haiku 5.5（Claude Code）用于团队')));
  await flushAsync();
  assert.deepEqual(page.puts.at(-1).body, { providers: ['codex'], models: [{ provider: 'claude', model: 'opus' }, { provider: 'claude', model: 'haiku' }] });
  assert.ok(textOf(page).includes('Unknown harness "x".'), 'the refusal is shown');
  assert.equal(nodesOf(page).find(withAria('将 Claude Haiku 5.5（Claude Code）用于团队'))[1]['aria-checked'], true, 'and the switch is back where it was');
  // Nothing on: workers use the lead's model.
  refused = false;
  click(nodesOf(page).find(withAria('将 Claude Code 用于团队')));
  await flushAsync();
  assert.deepEqual(page.puts.at(-1).body, { providers: ['codex', 'claude'], models: [{ provider: 'claude', model: 'opus' }] });
  assert.ok(textOf(page).includes('0 个模型开启') && textOf(page).includes('没有开启任何团队模型。工作者将使用主导的模型。'));
  // With the harness off its models are switched off and out of reach.
  assert.equal(nodesOf(page).find(withAria('将 Claude Sonnet 5（Claude Code）用于团队'))[1].disabled, true);
});

test('p18 routing: 模型分级 moves a model between S–D and 未分级 from its menu, and clears with a confirm', async () => {
  const page = routingHarness({ data: ROUTING_FIXTURE() });
  await flushAsync();
  assert.deepEqual(nodesOf(page).filter(withClass('ah-tier-row')).map((node) => node[1]['data-tier']), ['S', 'A', 'B', 'C', 'D', '']);
  const rowText = (tier) => walkTree(nodesOf(page).filter(withClass('ah-tier-row')).find((node) => node[1]['data-tier'] === tier), page.runtime.run).texts.join(' ');
  assert.ok(rowText('S').includes('Claude Opus 5'));
  assert.ok(rowText('').includes('Claude Haiku 5.5'), 'an unrated model waits in 未分级');
  assert.equal(nodesOf(page).filter(withClass('ah-tier-chip')).find((node) => walkTree(node, page.runtime.run).texts.join('').includes('Claude Haiku 5.5'))[1].title, 'Panda Router 没有这个模型的评分。给它分级后路由器才会用它。', 'an unrated model says what ranking it does');
  assert.equal(nodesOf(page).some((node) => node[1]?.role === 'menuitemradio'), false, 'no menu is open until asked');

  // The menu of one model: the five tiers and 未分级, the current one checked.
  click(nodesOf(page).find(withAria('调整 Claude Haiku 5.5 的分级')));
  let items = nodesOf(page).filter((node) => node[1]?.role === 'menuitemradio');
  assert.deepEqual(items.map((node) => [walkTree(node, page.runtime.run).texts.join(''), node[1]['aria-checked']]), [['S', false], ['A', false], ['B', false], ['C', false], ['D', false], ['未分级', true]]);
  click(items[1]);
  await flushAsync();
  assert.deepEqual(page.puts.at(-1), { path: '/routing/tiers', method: 'PUT', body: { tiers: { 'claude-opus': 'S', haiku: 'A' } } });
  assert.ok(rowText('A').includes('Claude Haiku 5.5') && !rowText('').includes('Claude Haiku 5.5'));
  assert.equal(nodesOf(page).some((node) => node[1]?.role === 'menuitemradio'), false, 'choosing closes the menu');

  // Back to 未分级: its key leaves the saved tiers.
  click(nodesOf(page).find(withAria('调整 Claude Opus 5 的分级')));
  click(nodesOf(page).filter((node) => node[1]?.role === 'menuitemradio').find((node) => walkTree(node, page.runtime.run).texts.join('') === '未分级'));
  await flushAsync();
  assert.deepEqual(page.puts.at(-1).body, { tiers: { haiku: 'A' } });
  assert.ok(rowText('').includes('Claude Opus 5'));

  // Reset asks first, then clears everything; with nothing ranked it has nothing to do.
  click(buttonNamed(page, '重置'));
  assert.ok(textOf(page).includes('清空全部分级？'));
  click(buttonNamed(page, '清空分级'));
  await flushAsync();
  assert.deepEqual(page.puts.at(-1).body, { tiers: {} });
  assert.equal(buttonNamed(page, '重置')[1].disabled, true);
});

test('p18 picker: the list is a listbox the keyboard walks, typing goes to the search, and the levels are radios', () => {
  // model-picker.ts `setActive` / `moveActive` / `panel.addEventListener('keydown')`, ported.
  const runtime = hookRuntime();
  const { probe } = probeClient(runtime.hooks);
  const tree = runtime.mount((props) => probe.ModelPicker(props), {
    data: pickerFixture(), initial: { agent: 'claude', model: 'opus', effort: null }, onSelect: () => {}, onClose: () => {},
  });
  const nodes = walkTree(tree, runtime.run).nodes;
  const panel = nodes.find((node) => node[1]?.role === 'dialog');
  assert.equal(typeof panel[1].onKeyDown, 'function', 'the panel takes the keys');
  const search = nodes.find((node) => node[1]?.role === 'combobox');
assert.equal(search[1]['aria-expanded'], 'true');
  assert.equal(search[1]['aria-autocomplete'], 'list');
  assert.equal(search[1]['aria-controls'], nodes.find((node) => node[1]?.role === 'listbox')[1].id, 'the search names its list');
  // Every row is an option the keyboard knows, never a tab stop.
  const options = nodes.filter((node) => node[1]?.['data-option-key'] !== undefined);
  // The panel opens on one harness: its models, its default row and its 提供方 rows.
  assert.ok(options.length >= 3, String(options.length));
  for (const node of options) {
    assert.equal(node[1].role, 'option', node[1]['data-option-key']);
    assert.equal(node[1].tabIndex, -1);
    assert.equal(typeof node[1].id, 'string');
  }
  // The row in use is marked for the keyboard to start on; the rail names its stops.
  assert.ok(options.some((node) => node[1]['aria-current'] === 'true'));
  assert.ok(nodes.some((node) => node[1]?.role === 'tab' && node[1]['data-stop'] === 'recent'));
  // The levels are a radio group: the one in use is the tab stop.
  const radios = nodes.filter((node) => node[1]?.role === 'radio' && node[1]?.['data-effort'] !== undefined);
  assert.ok(radios.length > 0);
  assert.deepEqual(radios.filter((node) => node[1]['aria-checked'] === true).map((node) => node[1].tabIndex), [0]);
  assert.ok(radios.filter((node) => node[1]['aria-checked'] !== true).every((node) => node[1].tabIndex === -1));
  assert.ok(source.includes("moveActive(key === 'ArrowDown' ? 1 : -1)") && source.includes("moveActive(key === 'Home' ? 'first' : 'last')"), 'the arrows and Home / End walk the list');
  assert.ok(source.includes("enabledOptions().find((node) => optionKeyOf(node) === activeKey)?.click?.()"), 'Enter picks the active row');
  assert.ok(source.includes('cycleFocus(event.shiftKey)') && source.includes('isImeKey(event)'), 'Tab cycles the stops; an IME key is no command');
  // Typing anywhere else in the panel goes to the search.
  const keys = [];
  panel[1].onKeyDown({ key: 'a', target: {}, preventDefault: () => keys.push('a'), metaKey: false, ctrlKey: false, altKey: false });
  assert.deepEqual(keys, [], 'the character is left for the search to receive');
});


/* --------------------------------------------------- teams (agent-teams.ts, team-profiles.ts, profiles.rs) */

/** A named agent team and a plain saved setup, as the hub stores them. */
const namedTeam = () => ({
  id: 'team-2', name: 'Reviewers', rosterOnly: true,
  architect: { mode: 'session', agent: 'claude', providerId: 'claude', model: 'opus', effort: 'high' },
  workers: [
    { id: 'w1', name: 'Claude Opus 5 · Claude Code', provider: 'claude', providerId: 'claude', model: 'opus', effort: 'high', enabled: true },
    { id: 'w2', name: 'GPT-6.2-Sol · Codex', provider: 'codex', providerId: 'codex', model: 'gpt-6.2-sol', effort: null, enabled: true },
  ],
  maxParallel: 0,
});
const classicTeam = () => ({
  id: 'team-1', name: 'Ship it',
  architect: { mode: 'cli', agent: 'codex', providerId: 'codex', model: 'gpt-6.2-sol', effort: 'high' },
  workers: [{ id: 'worker-1', name: 'Worker One', provider: 'codex', providerId: 'codex', model: 'gpt-6.2-sol', effort: 'high', enabled: true }],
  maxParallel: 2,
});
const TEAM_OFF_NOTE = '新任务将使用单智能体。已保存的团队配置会保留。';
const textsOf = (node, run) => walkTree(node, run).texts.join('');

test('p19 team dialog: 使用单智能体 turns the team off and keeps every setup; applying a setup turns the team on', async () => {
  const runtime = hookRuntime();
  const { probe, calls } = probeClient(runtime.hooks);
  const view = () => walkTree(runtime.tree, runtime.run);
  const find = (label) => view().nodes.find((node) => node[0] === 'button' && textsOf(node, runtime.run) === label);
  const withAriaLabel = (label) => view().nodes.filter((node) => node[1]?.['aria-label'] === label);
  const writes = () => calls.filter((call) => String(call.url).endsWith('/profiles')).map((call) => JSON.parse(call.init.body));
  const classic = classicTeam();
  const named = namedTeam();
  let closed = 0;
  runtime.mount(probe.TeamModal, {
    overview: { ...pickerFixture(), activeProfileId: 'team-1', teamEnabled: true, profiles: [classic, named] },
    onClose: () => { closed += 1; },
    onSaved: () => {},
  });

  // "Use a single agent": the switch alone; the setups go back as they are, workers included.
  click(find('使用单智能体'));
  await flushAsync();
  assert.deepEqual(writes(), [{ profiles: [classic, named], activeProfileId: 'team-1', teamEnabled: false }]);
  assert.equal(closed, 1, 'the dialog closes on it');

  // With the team off the dialog says so, and applying a setup turns the team on.
  runtime.mount(probe.TeamModal, {
    overview: { ...pickerFixture(), activeProfileId: 'team-1', teamEnabled: false, profiles: [classic, named] },
    onClose: () => {}, onSaved: () => {}, embedded: true,
  });
  assert.ok(view().texts.includes(TEAM_OFF_NOTE), 'the off state is shown, not a cleared roster');
  // The dialog's own guidance box is named by its <label for>.
  const guidance = view().nodes.find((node) => node[1]?.id === 'ah-lead-guidance');
  guidance[1].onChange({ target: { value: '  Review everything twice.  ' } });
  view().nodes.find((node) => node[1]?.role === 'region' && node[1]?.onSubmit)[1].onSubmit({ preventDefault() {} });
  await flushAsync();
  const applied = writes().at(-1);
  assert.equal(applied.teamEnabled, true);
  assert.equal(applied.activeProfileId, 'team-1');
  assert.equal(applied.profiles[0].leadGuidance, 'Review everything twice.', 'the guidance is trimmed; the team is the one in use');
  assert.equal(applied.profiles[1].rosterOnly, true, 'the other setup is kept as it is');
});

test('p19 team dialog: rename, 保存为… and 更新为当前配置 store a setup without applying it; an empty or taken name is refused', async () => {
  const runtime = hookRuntime();
  const { probe, calls } = probeClient(runtime.hooks);
  const view = () => walkTree(runtime.tree, runtime.run);
  const find = (label) => view().nodes.find((node) => node[0] === 'button' && textsOf(node, runtime.run) === label);
  const field = (label) => view().nodes.find((node) => node[1]?.['aria-label'] === label);
  const stateText = () => textsOf(view().nodes.find((node) => classesOfNode(node).includes('ah-profile-state')), runtime.run);
  const writes = () => calls.filter((call) => String(call.url).endsWith('/profiles')).map((call) => JSON.parse(call.init.body));
  const classic = classicTeam();
  const named = namedTeam();
  runtime.mount(probe.TeamModal, {
    overview: { ...pickerFixture(), activeProfileId: 'team-1', teamEnabled: true, profiles: [classic, named] },
    onClose: () => {}, onSaved: () => {},
  });
  assert.equal(stateText(), '已保存');
  assert.equal(Boolean(find('更新为当前配置')), false, 'nothing to update yet');

  // Rename: an empty name, then a name another setup has, then a free one (Enter saves).
  click(find('重命名'));
  field('新的团队配置名称')[1].onChange({ target: { value: '   ' } });
  click(find('重命名配置'));
  assert.ok(view().texts.includes('给这份团队配置起个名字。'), 'an empty name is said, not ignored');
  assert.equal(writes().length, 0);
  field('新的团队配置名称')[1].onChange({ target: { value: 'reviewers' } });
  click(find('重命名配置'));
  assert.ok(view().texts.includes('已经有同名的团队配置。'), 'names are unique, case-insensitively');
  assert.equal(writes().length, 0);
  field('新的团队配置名称')[1].onChange({ target: { value: 'Renamed' } });
  field('新的团队配置名称')[1].onKeyDown({ key: 'Enter', preventDefault() {}, stopPropagation() {} });
  await flushAsync();
  assert.deepEqual(writes().at(-1), { profiles: [{ ...classic, name: 'Renamed', updatedAt: writes().at(-1).profiles[0].updatedAt }, named], activeProfileId: 'team-1', teamEnabled: true }, 'the name alone changes, and nothing is applied');
  assert.equal(field('新的团队配置名称'), undefined, 'the rename editor closes');

  // 更新为当前配置: the changed form is stored in the profile it is on, under that profile's name.
  view().nodes.find((node) => node[1]?.id === 'ah-lead-guidance')[1].onChange({ target: { value: 'Prefer small diffs.' } });
  assert.equal(stateText(), '已修改');
  const update = find('更新为当前配置');
  assert.ok(update, 'offered once the form differs');
  click(update);
  await flushAsync();
  const updated = writes().at(-1).profiles[0];
  assert.equal(updated.name, 'Renamed', 'its own name');
  assert.equal(updated.leadGuidance, 'Prefer small diffs.');
  assert.equal(writes().at(-1).activeProfileId, 'team-1');

  // 保存为…: the form under a new name; the setup it came from is not in the write at all, and nothing is applied.
  field('保存为')[1].onChange({ target: { value: '' } });
  click(find('保存为…'));
  assert.ok(view().texts.includes('给这份团队配置起个名字。'));
  field('保存为')[1].onChange({ target: { value: 'Reviewers' } });
  click(find('保存为…'));
  assert.ok(view().texts.includes('已经有同名的团队配置。'), 'a name in use is refused for a copy too');
  assert.equal(writes().length, 2);
  field('保存为')[1].onChange({ target: { value: 'Copy' } });
  click(find('保存为…'));
  await flushAsync();
  const copied = writes().at(-1);
  assert.equal(copied.profiles.length, 3);
  const copy = copied.profiles[2];
  assert.equal(copy.name, 'Copy');
  assert.ok(copy.id.startsWith('profile-'), 'a copy is its own profile');
  const { id, name, updatedAt, ...rest } = copy;
  // The form as 更新为当前配置 stored it: the setup with its changed guidance.
  const { id: sourceId, name: sourceName, updatedAt: sourceAt, ...sourceRest } = { ...classic, leadGuidance: 'Prefer small diffs.' };
  assert.deepEqual(rest, sourceRest, 'the copy holds the setup the form showed');
  // (The library this test mounts is static: in the app it has reloaded the update by now, so the
  // profile the copy came from carries the same guidance there.)
  assert.equal(copied.activeProfileId, 'team-1', 'nothing is applied by a copy');
  assert.equal(copied.teamEnabled, true, 'the switch is sent as it is');

});

test('p19 teams page: the app-wide guidance saves on its own, and a named team lists its models and lead', async () => {
  const runtime = hookRuntime();
  const { probe, calls } = probeClient(runtime.hooks);
  const view = () => walkTree(runtime.tree, runtime.run);
  const field = (label) => view().nodes.find((node) => node[1]?.['aria-label'] === label);
  const find = (label) => view().nodes.find((node) => node[0] === 'button' && textsOf(node, runtime.run) === label);
  const send = (path) => calls.filter((call) => String(call.url).endsWith(path)).map((call) => JSON.parse(call.init.body));
  const classic = classicTeam();
  const named = namedTeam();
  const data = {
    ...pickerFixture(), activeProfileId: 'team-1', teamEnabled: true, profiles: [classic, named],
    defaults: { agent: 'claude', model: 'opus', effort: null, leadGuidance: '全局指导' },
  };
  let reloads = 0;
  runtime.mount(probe.TeamsTab, { overview: { data, reload: async () => { reloads += 1; } } });

  // The box shows what Settings saved; a draft wins over it until saved.
  assert.equal(field('主导指导')[1].value, '全局指导');
  // Named agent teams are the list (team-mode.ts `namedTeams`); the other setups belong to the dialog.
  const rows = view().nodes.filter((node) => node[1]?.role === 'listitem');
  assert.equal(rows.length, 1);
  assert.equal(textsOf(rows[0], runtime.run), 'Reviewers2 个模型 · 由 Claude Opus 5 · Claude Code 主控编辑', 'its name, its line and its 编辑 button');
  assert.equal(textsOf(rows[0], runtime.run).includes('使用中'), false, 'not the setup in use');

  field('主导指导')[1].onChange({ target: { value: '  新的指导  ' } });
  click(find('保存'));
  await flushAsync();
  assert.deepEqual(send('/lead-guidance'), [{ guidance: '新的指导' }]);
  assert.ok(view().texts.includes('主导指导已保存。每个团队从下一轮开始遵循。'), 'the line agent-teams.ts shows');
  assert.equal(reloads, 1);

  // Blank clears it.
  field('主导指导')[1].onChange({ target: { value: '   ' } });
  click(find('保存'));
  await flushAsync();
  assert.deepEqual(send('/lead-guidance').at(-1), { guidance: null });
  assert.ok(view().texts.includes('主导指导已清空。团队使用内置规则。'));

  // "Use a single agent" turned the team off: nothing is in use, and the page says what that means.
  runtime.mount(probe.TeamsTab, { overview: { data: { ...data, teamEnabled: false, defaults: { ...data.defaults, leadGuidance: '' } }, reload: async () => {} } });
  assert.ok(view().texts.includes(TEAM_OFF_NOTE));
  assert.equal(field('主导指导')[1].value, '');
});

test('p19 teams page: the editor saves a named team with its lead among its models and an effort per model', async () => {
  const runtime = hookRuntime();
  const { probe, calls } = probeClient(runtime.hooks);
  const view = () => walkTree(runtime.tree, runtime.run);
  const field = (label) => view().nodes.find((node) => node[1]?.['aria-label'] === label);
  const find = (label) => view().nodes.find((node) => node[0] === 'button' && textsOf(node, runtime.run) === label);
  const writes = () => calls.filter((call) => String(call.url).endsWith('/profiles')).map((call) => JSON.parse(call.init.body));
  const classic = classicTeam();
  const data = { ...pickerFixture(), activeProfileId: 'team-1', teamEnabled: true, profiles: [classic], defaults: { agent: 'claude', model: 'opus', effort: null } };
  runtime.mount(probe.TeamsTab, { overview: { data, reload: async () => {} } });

  click(find('新建团队'));
  const submit = () => view().nodes.find((node) => node[1]?.['aria-label'] === '智能体团队' && node[1]?.onSubmit)[1].onSubmit({ preventDefault() {} });
  submit();
  assert.ok(view().texts.includes('给这个团队起个名字。'), 'a team needs a name');
  assert.equal(writes().length, 0);
  field('团队名称')[1].onChange({ target: { value: 'Frontend' } });
  submit();
  assert.ok(view().texts.includes('至少选择一个模型。'));
  assert.equal(writes().length, 0);

  // Two models; the first included leads until another is chosen.
  field('包含 Claude Opus 5 · Claude Code')[1].onChange();
  field('包含 GPT-6.2-Sol · Codex')[1].onChange();
  assert.equal(field('Claude Opus 5 · Claude Code 主控')[1].checked, true);
  field('GPT-6.2-Sol · Codex 主控')[1].onChange();
  field('主控强度')[1].onChange({ target: { value: 'high' } });
  field('Claude Opus 5 · Claude Code 的工作强度')[1].onChange({ target: { value: 'medium' } });
  assert.equal(textsOf(view().nodes.find((node) => classesOfNode(node).includes('ah-team-model-count')), runtime.run), '2 个模型');

  submit();
  await flushAsync();
  const saved = writes().at(-1);
  assert.equal(saved.activeProfileId, 'team-1', 'a save never moves the setup in use');
  assert.equal(saved.teamEnabled, true, 'and sends the switch as it is');
  assert.equal(saved.profiles.length, 2);
  const team = saved.profiles[1];
  const { id, updatedAt, ...rest } = team;
  assert.ok(id.startsWith('team-'));
  assert.deepEqual(rest, {
    name: 'Frontend',
    rosterOnly: true,
    architect: { mode: 'session', agent: 'codex', providerId: null, model: 'gpt-6.2-sol', effort: 'high' },
    leadGuidance: '',
    workers: [
      // Roster ids follow the catalog's scheme (team-catalog.ts `buildTeamCatalog`).
      { id: 'claude-opus', name: 'Claude Opus 5 · Claude Code', provider: 'claude', providerId: null, model: 'opus', effort: 'medium', enabled: true },
      { id: 'codex-gpt-6-2-sol', name: 'GPT-6.2-Sol · Codex', provider: 'codex', providerId: null, model: 'gpt-6.2-sol', effort: null, enabled: true },
    ],
    maxParallel: 2,
    workspace: 'shared',
  });
  assert.equal(field('团队名称'), undefined, 'the editor closed on the save');
  assert.ok(view().texts.includes('团队“Frontend”已保存。在模型选择器里选它即可使用。'));
});

test('a named Pi team checks the scoped catalog and only activates after the lead selection succeeds', async () => {
  const data = pickerFixture();
  data.agents.push({ ...data.agents[0], id: 'pi', name: 'Pi', adapter: 'pi' });
  const snapshot = directorySnapshot();
  snapshot.groups.push({ id: 'agent-hub:pi', models: [{ id: 'global', name: 'Global model' }] });
  const classic = classicTeam();
  const named = { ...namedTeam(), architect: { ...namedTeam().architect, agent: 'pi', model: 'pi-only' }, workers: [] };
  const scoped = { ok: true, pi: { ok: true, models: [{ id: 'pi-only', name: 'Only in the connection' }] } };
  const reply = value => JSON.stringify(value);
  const failure = message => ({ ok: false, status: 409, text: async () => reply({ ok: false, error: { message } }) });

  for (const mode of ['success', 'select-refused', 'loading', 'catalog-refused', 'activation-refused']) {
    const catalog = Promise.withResolvers();
    const runtime = hookRuntime();
    const seat = seatClient(runtime, {
      snapshot, face: { sessionId: 'named-pi' },
      answer(url) {
        if (url.endsWith('/overview')) return reply({ ...data, activeProfileId: 'team-1', teamEnabled: true, profiles: [classic, named] });
        if (url.endsWith('/models/session?sessionId=named-pi')) {
          if (mode === 'loading') return catalog.promise;
          if (mode === 'catalog-refused') return reply({ ok: true, pi: { ok: false, models: [], error: 'named catalog unavailable' } });
          return reply(scoped);
        }
        if (url.endsWith('/models/session') && mode === 'select-refused') return failure('scoped model selection refused');
        if (url.endsWith('/profiles/activate') && mode === 'activation-refused') return failure('team activation refused');
        if (url.endsWith('/profiles')) return reply({ activeProfileId: 'team-1', teamEnabled: true });
      },
    });
    await seat.open();
    seat.snapshotOf().nodes.find(node => node[1]?.['data-stop'] === 'teams')[1].onClick();
    seat.snapshotOf().nodes.find(node => node[1]?.['data-option-key'] === 'team:team-2')[1].onClick();
    await flushAsync();

    const errors = seat.snapshotOf().texts.join(' ');
    const selection = seat.calls.findIndex(call => call.url.endsWith('/models/session') && call.init.method === 'PUT');
    const activation = seat.calls.findIndex(call => call.url.endsWith('/profiles/activate'));
    if (mode === 'loading' || mode === 'catalog-refused') {
      assert.equal(selection, -1);
      assert.equal(activation, -1);
      assert.match(errors, mode === 'loading' ? /请等候 Pi 模型目录加载/ : /named catalog unavailable/);
      catalog.resolve(reply(scoped));
      await flushAsync();
    } else {
      assert.notEqual(selection, -1, mode);
      assert.deepEqual(JSON.parse(seat.calls[selection].init.body),
        { sessionId: 'named-pi', provider: 'agent-hub:pi', model: 'pi-only' });
      if (mode === 'select-refused') {
        assert.equal(activation, -1);
        assert.match(errors, /scoped model selection refused/);
      } else {
        assert.ok(activation > selection);
        assert.deepEqual(JSON.parse(seat.calls[activation].init.body), { id: 'team-2' });
        if (mode === 'activation-refused') assert.match(errors, /team activation refused/);
      }
    }
    assert.deepEqual(plain(seat.selections), mode === 'activation-refused' ? [plain(snapshot.current)] : []);
    assert.equal(Boolean(seat.picker(seat.snapshotOf())), mode !== 'success');
  }
});

test('p19 model seat: a named team picked in the picker is applied and the conversation takes its lead; a plain model leaves the team', async () => {
  const runtime = hookRuntime();
  const classic = classicTeam();
  const named = namedTeam();
  const groups = [...directorySnapshot().groups, CLAUDE_ROUTE];
  const seat = seatClient(runtime, {
    snapshot: directorySnapshot({ groups }),
    answer: (url) => (url.endsWith('/overview')
      ? JSON.stringify({ ...pickerFixture(), activeProfileId: 'team-1', teamEnabled: true, profiles: [classic, named] })
      : undefined),
  });
  await flushAsync();
  const sends = (path) => seat.calls.filter((call) => String(call.url).endsWith(path)).map((call) => ({ method: String(call.init?.method ?? 'GET').toUpperCase(), body: call.init?.body ? JSON.parse(call.init.body) : undefined }));
  const view = () => walkTree(runtime.tree, runtime.run);

  await seat.open();
  // The 团队 view of the rail: a named team is a row of stacked marks and "lead · N models".
  view().nodes.find((node) => node[1]?.['data-stop'] === 'teams')[1].onClick();
  const row = view().nodes.find((node) => node[1]?.['data-option-key'] === 'team:team-2');
  assert.ok(row, 'the named team is a row the keyboard can reach');
  assert.equal(row[1].role, 'option');
  // The stacked marks are these harnesses' logos, which carry no text.
  assert.equal(textsOf(row, runtime.run), 'ReviewersClaude Opus 5 · 2 个模型');
  assert.equal(walkTree(row, runtime.run).nodes.filter((node) => classesOfNode(node).includes('ah-picker-stack-mark')).length, 2, 'a mark per harness of the roster');
  assert.equal(view().nodes.some((node) => node[1]?.['data-option-key'] === 'team:team-1'), true, 'the other setup is listed too');
  row[1].onClick();
  await flushAsync();
  // main.ts `onTeamSelect` → `architect_configure`: the team becomes the setup in use and turns on…
  assert.deepEqual(sends('/profiles/activate'), [{ method: 'POST', body: { id: 'team-2' } }]);
  // …and the conversation is put on the team's lead where that lead can answer it.
  assert.deepEqual(plain(seat.selections), [{ provider: 'agent-hub:claude', model: 'opus' }]);
  assert.equal(seat.picker(view()), null, 'the panel closed on the pick');

  // With the team in use, a plain conversation model leaves it first (main.ts ~5155-5159).
  const leaving = seatClient(runtime, {
    snapshot: directorySnapshot({ groups }),
    answer: (url) => (url.endsWith('/overview')
      ? JSON.stringify({ ...pickerFixture(), activeProfileId: 'team-2', teamEnabled: true, profiles: [classic, named] })
      : undefined),
  });
  await flushAsync();
  await leaving.open();
  const puts = () => leaving.calls.filter((call) => String(call.url).endsWith('/profiles')).map((call) => JSON.parse(call.init.body));
  // The trigger names the team in place of a model and hides the effort pill (main.ts ~1150-1158).
  const trigger = walkTree(leaving.trigger(leaving.snapshotOf()), runtime.run).texts.join('');
  assert.ok(trigger.includes('Reviewers') && !trigger.includes('推理强度'), trigger);
  // The picker opens on 团队 while a named team is in use (model-picker.ts `teamSelected`).
  assert.ok(leaving.snapshotOf().nodes.some((node) => node[1]?.['data-option-key'] === 'team:team-2' && node[1]['aria-current'] === 'true'), 'the team in use is the row the keyboard starts on');
  assert.ok(leaving.snapshotOf().texts.includes('推理强度按工作智能体设置。'));
  assert.deepEqual(leaving.byClass(leaving.snapshotOf(), 'ah-picker-effort-option'), []);
  leaving.snapshotOf().nodes.find((node) => node[1]?.['data-stop'] === 'conversation')[1].onClick();
  const opus = leaving.snapshotOf().nodes.find((node) => classesOfNode(node).includes('ah-picker-conversation-model') && textsOf(node, runtime.run).includes('Claude Opus 5'));
  opus[1].onClick();
  await flushAsync();
  assert.deepEqual(puts(), [{ profiles: [classic, named], activeProfileId: 'team-2', teamEnabled: false }], 'picking a plain model turns the team off and keeps the setups');
  assert.deepEqual(plain(leaving.selections), [{ provider: 'agent-hub:claude', model: 'opus' }]);
});

test('p19 seat: a save takes the focus off its disabled control, and gives it back once it is over (model-picker.ts saveEffort, select)', async () => {
  const runtime = hookRuntime();
  let answer = { ok: true };
  const seat = seatClient(runtime, { select: () => { if (answer instanceof Error) throw answer; return answer; } });
  await seat.open();
  const view = () => seat.snapshotOf();
  const options = () => seat.byClass(view(), 'ah-picker-effort-option');
  // What React holds in the two refs after a commit, and where `focus` lands.
  const focused = [];
  const control = (name) => {
    const node = {
      name,
      disabled: false,
      effort: null,
      checked: false,
      getAttribute: (attribute) => (attribute === 'data-effort' ? node.effort : null),
      closest: (selector) => (selector === '[role="radio"]' && radios.includes(node) ? node : null),
      focus: (init) => { focused.push([name, plain(init)]); seat.document.activeElement = node; },
    };
    return node;
  };
  const low = control('低');
  const high = control('高');
  low.effort = 'low';
  high.effort = 'high';
  const radios = [low, high];
  // A programmatic click on a radio is its own onClick: the key handler clicks the level it moved to.
  low.click = () => options()[0][1].onClick();
  high.click = () => options()[1][1].onClick();
  const group = {
    contains: (node) => radios.includes(node),
    querySelectorAll: (selector) => (selector === '[role="radio"]' ? [...radios] : []),
    querySelector: () => radios.find((node) => node.checked && !node.disabled) ?? null,
  };
  const search = control('search');
  seat.byClass(view(), 'ah-picker-effort-options')[0][1].ref.current = group;
  seat.byClass(view(), 'ah-picker-search-input')[0][1].ref.current = search;
  // A control disabled for the save loses the focus: the browser leaves it on the body.
  const blur = () => { seat.document.activeElement = seat.document.body; };
  const saved = (reasoningEffort) => {
    seat.store.set(directorySnapshot({ current: { provider: 'relay', model: 'deepseek-v4.1-flash', reasoningEffort } }));
    runtime.rerender();
    high.checked = reasoningEffort === 'high';
    low.checked = reasoningEffort === 'low';
  };
  saved('high');

  // ← on 高 moves to 低 and saves it at once. The level has the focus when the save starts…
  seat.document.activeElement = high;
  seat.picker(view())[1].onKeyDown({ key: 'ArrowLeft', target: high, preventDefault() {} });
  assert.ok(options().every((node) => node[1].disabled === true), 'the levels wait for the host');
  assert.deepEqual(plain(seat.selections), [{ provider: 'relay', model: 'deepseek-v4.1-flash', reasoningEffort: 'low' }]);
  blur();
  await flushAsync();
  runtime.flushEffects();
  // …and has it again when the save is over: moved there by the key, given back after it. It is the
  // level just saved, before the directory has heard of it (高 still reads as the one in use).
  assert.deepEqual(focused, [['低', { preventScroll: true }], ['低', { preventScroll: true }]]);
  assert.equal(seat.document.activeElement, low);
  assert.equal(seat.picker(view()) !== null, true, 'the panel stays open');

  // 高 pressed once the directory agrees, and no level can take the focus meanwhile: the search.
  saved('low');
  seat.document.activeElement = low;
  focused.length = 0;
  group.querySelectorAll = () => [];
  group.querySelector = () => null;
  high.click();
  blur();
  await flushAsync();
  runtime.flushEffects();
  assert.deepEqual(focused, [['search', { preventScroll: true }]]);

  // A refused pick leaves the panel open as well: the search has the focus back (model-picker.ts `select`).
  group.querySelectorAll = (selector) => (selector === '[role="radio"]' ? [...radios] : []);
  group.querySelector = () => low;
  saved('low');
  answer = { ok: false, error: { code: 'model/unavailable', message: 'No such model.' } };
  focused.length = 0;
  seat.document.activeElement = { name: 'the pressed row' };
  seat.byClass(view(), 'ah-picker-conversation-model').find((node) => textOfNode(node, runtime.run).includes('9op-Kimi K2'))[1].onClick();
  blur();
  await flushAsync();
  runtime.flushEffects();
  assert.deepEqual(focused, [['search', { preventScroll: true }]]);
  assert.equal(seat.picker(view()) !== null, true, 'the refused pick keeps the panel open');

  // The focus that went somewhere else on purpose during the save is left alone.
  saved('high');
  answer = { ok: true };
  seat.document.activeElement = low;
  focused.length = 0;
  low.click();
  seat.document.activeElement = { name: 'a rail tab' };
  await flushAsync();
  runtime.flushEffects();
  assert.deepEqual(focused, [], 'nothing is pulled back');
});

test('picker follows a late current model until the user moves the keyboard cursor', async () => {
  for (const manual of [false, true]) {
    const runtime = hookRuntime();
    const seat = seatClient(runtime);
    await seat.open();
    const view = () => seat.snapshotOf();
    const input = () => seat.byClass(view(), 'ah-picker-search-input')[0][1];
    const keys = ['conversation:relay:kimi-k2', 'conversation:relay:deepseek-v4.1-flash'];
    let lateCurrent = false;
    const rows = keys.map((key, index) => ({
      dataset: { optionKey: key },
      getAttribute: (name) => name === 'aria-current' && index === 1 && lateCurrent ? 'true' : null,
    }));
    seat.byClass(view(), 'ah-picker-main')[0][1].ref.current = { querySelectorAll: () => rows };
    input().ref.current = {};
    runtime.flushEffects();
    assert.equal(view().nodes.find(node => node[1]?.id === input()['aria-activedescendant'])[1]['data-option-key'], keys[0]);
    if (manual) seat.picker(view())[1].onKeyDown({ key: 'Home', target: input().ref.current, preventDefault() {} });
    lateCurrent = true;
    runtime.flushEffects();
    assert.equal(view().nodes.find(node => node[1]?.id === input()['aria-activedescendant'])[1]['data-option-key'], keys[manual ? 0 : 1]);
  }
});

test('p19 picker: scope buttons stay outside the scrolling harness rail and its overflow cue', async () => {
  // model-picker.ts `syncRailFade`: `has-more` while `scrollTop + clientHeight < scrollHeight - 1`; `renderChoices` and
  // the rail's own scroll event are what call it.
  const seat = seatClient(hookRuntime());
  await seat.open();
  const css = cssSource();
  assert.match(css, /\.ah-picker-rail\.has-more\{[^}]*mask-image:linear-gradient\(to bottom,#000 calc\(100% - 34px\),transparent\)/);
  assert.match(css, /\.ah-picker\.is-anchored \.ah-picker-rail\.has-more\{mask-image:none\}/);
  const picker = seat.snapshotOf();
  const scopes = seat.byClass(picker, 'ah-picker-scopes')[0];
  const view = seat.byClass(picker, 'ah-picker-rail')[0];
  assert.equal(seat.byClass(picker, 'ah-picker-rail-cue')[0][1]['aria-hidden'], true);
  assert.equal(scopes[1].onScroll, undefined);
  assert.deepEqual(walkTree(scopes, seat.runtime.run).nodes
    .filter(([tag, props]) => tag === 'button' && props.role === 'tab').map(([, props]) => props['data-stop']),
  ['conversation', 'recent', 'teams']);
  assert.equal(walkTree(scopes, seat.runtime.run).nodes.filter(([, props]) => props?.tabIndex === 0).length +
    walkTree(view, seat.runtime.run).nodes.filter(([, props]) => props?.tabIndex === 0).length, 1);
  // The rail as the DOM has it once a layout effect could measure it.
  const classes = new Set();
  const element = { scrollTop: 0, clientHeight: 200, scrollHeight: 480, classList: { toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)) } };
  view[1].ref.current = element;
  assert.equal(typeof view[1].onScroll, 'function', 'the rail reports its own scrolling');
  view[1].onScroll();
  assert.deepEqual([...classes], ['has-more'], 'more below the fold');
  element.scrollTop = 280;
  view[1].onScroll();
  assert.deepEqual([...classes], [], 'scrolled to the end: nothing is hidden any more');
  // One pixel short of the end is the end (the `- 1`).
  element.scrollTop = 279;
  view[1].onScroll();
  assert.deepEqual([...classes], [], 'a rounding pixel is not more');
  element.scrollTop = 278;
  view[1].onScroll();
  assert.deepEqual([...classes], ['has-more']);
  // Everything fits: nothing below the fold.
  Object.assign(element, { scrollTop: 0, scrollHeight: 150 });
  view[1].onScroll();
  assert.deepEqual([...classes], []);
});


test('file history traces renames, keeps original patch IDs, and separates a recreated path', () => {
  const { probe } = probeClient(hookRuntime().hooks);
  const file = (id, path, status, details = {}) => ({ id, path, status, additions: 2, deletions: 1, ...details });
  const snapshot = (turn, ...files) => ({ turn, files });
  const { files, omitted } = probe.groupTurnChangesByFile([
    // A revised snapshot for an older numbered turn can be listed first.
    snapshot(1, file('first-patch', 'a.js', 'modified'), file('old', 'reused.js', 'modified'),
      file('transient-first', 'temporary.js', 'added')),
    snapshot(3, file('third-patch', 'c.js', 'renamed', { oldPath: 'b.js', additions: null, binary: true }),
      file('new', 'reused.js', 'added')),
    snapshot(2, file('second-patch', 'b.js', 'renamed', { oldPath: 'a.js', truncated: true }),
      file('removed', 'reused.js', 'deleted'), file('transient-last', 'temporary.js', 'deleted')),
  ]);
  const [chain] = files;
  assert.equal(chain.path, 'c.js');
  assert.equal(chain.oldPath, 'a.js');
  assert.equal(chain.status, 'renamed');
  assert.equal(chain.additions, null);
  assert.equal(chain.deletions, 3);
  assert.equal(chain.binary && chain.truncated, true);
  assert.deepEqual(Array.from(chain.entries, row => [row.turn.turn, row.file.path, row.file.id]), [
    [1, 'a.js', 'first-patch'], [2, 'b.js', 'second-patch'], [3, 'c.js', 'third-patch'],
  ]);
  assert.deepEqual(Array.from(files.slice(1), row => [row.id, row.status]), [['old', 'deleted'], ['new', 'added']]);
  assert.equal(omitted, 1);

  const renamedAndReplaced = probe.groupTurnChangesByFile([
    snapshot(2, file('replacement', 'old.js', 'added'), file('renamed', 'new.js', 'renamed', { oldPath: 'old.js' })),
    snapshot(1, file('original', 'old.js', 'modified')),
  ]).files;
  assert.deepEqual(Array.from(renamedAndReplaced, row => Array.from(row.entries, entry => entry.file.id)), [
    ['original', 'renamed'], ['replacement'],
  ]);
});

test('turn changes loads attributed files on open and ignores late patch responses', async () => {
  const runtime = hookRuntime();
  const first = Promise.withResolvers();
  const file = (id, name) => ({ id, path: 'src/' + name, status: 'modified', authors: [{ workerId: 'worker-1', name: 'Alice' }, { sessionId: 'worker-2' }] });
  const { probe, calls } = probeClient(runtime.hooks, { respond(url) {
    if (!url.includes('/patch?')) return JSON.stringify({ turns: [{ id: 'turn/key', turn: 3,
      files: [file('a/b', 'old.js'), file('b+c', 'new.js')] }, { id: 'omitted', turn: 2, files: [], concurrent: true }] });
    if (url.includes('id=a%2Fb')) return first.promise;
    return JSON.stringify({ patch: '@@ -1 +1 @@\n-previous\n+next', truncated: true });
  } });
  runtime.mount(probe.TurnChangesAction, { sessionId: 'session/a' });
  const view = () => walkTree(runtime.tree, runtime.run);
  const button = label => view().nodes.find(([tag, props, text]) =>
    tag === 'button' && (props['aria-label'] === label || text === label));
  assert.equal(calls.length, 0);
  button('团队改动')[1].onClick();
  await flushAsync();
  assert.equal(calls.length, 1);
  assert.ok(view().texts.includes('回合 3'));
  assert.ok(view().texts.includes('并行修改存在冲突，已略过归属不明的文件。'));
  button('查看改动 src/old.js')[1].onClick();
  button('查看改动 src/new.js')[1].onClick();
  await flushAsync();
  first.resolve(JSON.stringify({ patch: 'STALE PATCH' }));
  await flushAsync();
  assert.match(calls.at(-1).url, /patch\?sessionId=session%2Fa&id=b%2Bc$/);
  assert.ok(view().texts.includes('仅显示已保存的部分补丁。'));
  assert.ok(view().texts.includes('Alice、worker-2'));
  assert.ok(view().nodes.some(node => node[1]?.className === 'ah-change-add' && node[2] === '+next'));
  assert.ok(!view().texts.includes('STALE PATCH'));
  button('关闭团队改动')[1].onClick();
  assert.equal(button('团队改动')[1]['aria-expanded'], false);
});


test('Token Saver keeps unsaved edits local and writes the session or defaults explicitly', async () => {
  const runtime = hookRuntime();
  let settings = { packs: ['lean-code'], level: 'full' };
  let defaults = null;
  const { probe, calls } = probeClient(runtime.hooks, { respond(url, init) {
    if (init.method === 'PUT') {
      const data = JSON.parse(init.body);
      if (url.includes('/token-saver/defaults?')) {
        defaults = data.clear ? null : { packs: data.packs, level: data.level };
      } else {
        settings = { packs: data.packs, level: data.level };
      }
    }
    return JSON.stringify({ ok: true, settings, defaults });
  } });
  runtime.mount(probe.TokenSaverAction, { sessionId: 'thread/a' });
  const view = () => walkTree(runtime.tree, runtime.run);
  const button = label => view().nodes.find(([tag, props, text]) =>
    tag === 'button' && (props['aria-label'] === label || text === label))?.[1];
  const writes = () => calls.filter(call => call.init.method === 'PUT');
  button('Token Saver').onClick();
  await flushAsync();
  assert.ok(calls[0].url.endsWith('/token-saver?sessionId=thread%2Fa'));
  const choices = view().nodes.filter(([tag, props]) => tag === 'input' && props.type === 'checkbox');
  assert.deepEqual(choices.map(([, props]) => props.checked), [false, true, false]);
  assert.equal(button('保存到当前会话').disabled, true);
  choices[0][1].onChange({ target: { checked: true } });
  view().nodes.find(([tag]) => tag === 'select')[1].onChange({ target: { value: 'ultra' } });
  assert.equal(writes().length, 0);

  button('保存到当前会话').onClick();
  await flushAsync();
  assert.deepEqual(JSON.parse(writes()[0].init.body), { sessionId: 'thread/a', packs: ['caveman', 'lean-code'], level: 'ultra' });
  assert.equal(button('保存到当前会话').disabled, true);

  button('设为默认').onClick();
  await flushAsync();
  assert.ok(writes()[1].url.endsWith('/token-saver/defaults?sessionId=thread%2Fa'));
  assert.deepEqual(JSON.parse(writes()[1].init.body), { packs: ['caveman', 'lean-code'], level: 'ultra' });

  button('清除默认').onClick();
  await flushAsync();
  assert.deepEqual(JSON.parse(writes()[2].init.body), { clear: true });
  assert.equal(button('清除默认'), undefined);
  assert.deepEqual(settings, { packs: ['caveman', 'lean-code'], level: 'ultra' });
});

test('Token Saver recommends tightening at 75% and saves draft choices only to the current session', async () => {
  const runtime = hookRuntime();
  const pending = Promise.withResolvers();
  let usage = null;
  const settings = { packs: [], level: 'full' };
  const defaults = { packs: ['rtk'], level: 'lite' };
  const { probe, calls } = probeClient(runtime.hooks, { respond(url, init) {
    if (init.method === 'PUT') return pending.promise;
    return JSON.stringify({ ok: true, settings, defaults, usage });
  } });
  runtime.mount(probe.TokenSaverAction, { sessionId: 'tighten/a' });
  const view = () => walkTree(runtime.tree, runtime.run);
  const button = label => view().nodes.find(([tag, props, text]) =>
    tag === 'button' && (props['aria-label'] === label || text === label))?.[1];
  const writes = () => calls.filter(call => call.init.method === 'PUT');
  const open = () => button('Token Saver').onClick();
  open();
  await flushAsync();
  assert.equal(button('应用精简建议'), undefined);
  for (const measured of [{ usedTokens: 1499, contextWindow: 2000 }, { usedTokens: 1500, contextWindow: 0 }]) {
    button('关闭 Token Saver').onClick();
    usage = measured;
    open();
    await flushAsync();
    assert.equal(button('应用精简建议'), undefined);
  }
  button('关闭 Token Saver').onClick();
  usage = { usedTokens: 1500, contextWindow: 2000 };
  open();
  await flushAsync();
  assert.ok(button('应用精简建议'));
  const choices = view().nodes.filter(([tag, props]) => tag === 'input' && props.type === 'checkbox');
  choices[1][1].onChange({ target: { checked: true } });
  assert.equal(writes().length, 0);
  usage = { usedTokens: 12, contextWindow: 2000 };
  button('应用精简建议').onClick();
  await flushAsync();
  assert.equal(button('应用精简建议'), undefined);
  assert.equal(writes().length, 0);
  button('关闭 Token Saver').onClick();
  usage = { usedTokens: 1500, contextWindow: 2000 };
  open();
  await flushAsync();
  view().nodes.filter(([tag, props]) => tag === 'input' && props.type === 'checkbox')[1][1]
    .onChange({ target: { checked: true } });
  button('应用精简建议').onClick();
  assert.equal(button('应用精简建议').disabled, true);
  button('应用精简建议').onClick();
  await flushAsync();
  assert.equal(writes().length, 1);
  const choice = { packs: ['caveman', 'lean-code', 'quiet-tools'], level: 'ultra' };
  assert.ok(writes()[0].url.endsWith('/token-saver'));
  assert.deepEqual(JSON.parse(writes()[0].init.body), { sessionId: 'tighten/a', ...choice });
  pending.resolve(JSON.stringify({ ok: true, settings: choice, defaults }));
  await flushAsync();
  assert.equal(button('应用精简建议'), undefined);
  assert.equal(button('保存到当前会话').disabled, true);
  assert.match(view().nodes.map(([, , text]) => text).join(' '), /默认 · RTK/);
});

test('Token Saver reopening waits for a pending write and reads the committed settings', async () => {
  const runtime = hookRuntime();
  const write = Promise.withResolvers();
  let settings = { packs: [], level: 'full' };
  const { probe, calls } = probeClient(runtime.hooks, { respond(_url, init) {
    if (init.method === 'PUT') return write.promise.then(() => {
      const body = JSON.parse(init.body);
      settings = { packs: body.packs, level: body.level };
      return JSON.stringify({ settings, defaults: null });
    });
    return JSON.stringify({ settings, defaults: null });
  } });
  runtime.mount(probe.TokenSaverAction, { sessionId: 'session' });
  const view = () => walkTree(runtime.tree, runtime.run);
  const button = label => view().nodes.find(([tag, props, text]) =>
    tag === 'button' && (props['aria-label'] === label || text === label))?.[1];
  const open = () => button('Token Saver').onClick();
  open();
  await flushAsync();
  view().nodes.find(([tag]) => tag === 'input')[1].onChange({ target: { checked: true } });
  const save = button('保存到当前会话').onClick;
  save();
  save();
  button('关闭 Token Saver').onClick();
  open();
  await flushAsync();
  assert.deepEqual(calls.map(call => call.init.method ?? 'GET'), ['GET', 'PUT']);
  write.resolve();
  await flushAsync();
  assert.deepEqual(calls.map(call => call.init.method ?? 'GET'), ['GET', 'PUT', 'GET']);
  assert.equal(view().nodes.find(([tag]) => tag === 'input')[1].checked, true);
  assert.equal(button('保存到当前会话').disabled, true);
});

test('Token Saver detects and installs RTK explicitly without discarding session edits', async () => {
  const runtime = hookRuntime();
  const detected = Promise.withResolvers();
  const { probe, calls } = probeClient(runtime.hooks, { respond(url, init) {
    if (url.endsWith('/token-saver/tools?refresh=1')) return detected.promise;
    if (url.endsWith('/token-saver/tools') && init.method === 'POST') {
      return JSON.stringify({ rtk: { available: true, canInstall: true, version: '1.2.3' } });
    }
    const settings = init.method === 'PUT' ? JSON.parse(init.body) : { packs: [], level: 'full' };
    return JSON.stringify({ settings, defaults: null, rtk: { available: false, canInstall: false } });
  } });
  runtime.mount(probe.TokenSaverAction, { sessionId: 'session' });
  const view = () => walkTree(runtime.tree, runtime.run);
  const button = label => view().nodes.find(([tag, props, text]) =>
    tag === 'button' && (props['aria-label'] === label || text === label))?.[1];
  const choices = () => view().nodes.filter(([tag, props]) => tag === 'input' && props.type === 'checkbox').map(([, props]) => props);
  button('Token Saver').onClick();
  await flushAsync();
  assert.equal(choices().length, 4);
  assert.equal(choices().at(-1).disabled, true);
  assert.equal(button('通过 Homebrew 安装 RTK'), undefined);
  choices()[0].onChange({ target: { checked: true } });

  const refresh = button('重新检测 RTK').onClick;
  refresh();
  refresh();
  assert.equal(choices().every(props => props.disabled), true);
  assert.equal(button('保存到当前会话').disabled, true);
  assert.equal(calls.filter(call => call.url.endsWith('/token-saver/tools?refresh=1')).length, 1);
  detected.resolve(JSON.stringify({ rtk: { available: false, canInstall: true } }));
  await flushAsync();
  assert.equal(choices()[0].checked, true);
  assert.equal(choices().at(-1).disabled, true);

  button('通过 Homebrew 安装 RTK').onClick();
  await flushAsync();
  assert.equal(calls.filter(call => call.init.method === 'POST').length, 1);
  assert.equal(choices().at(-1).disabled, false);
  choices().at(-1).onChange({ target: { checked: true } });
  button('保存到当前会话').onClick();
  await flushAsync();
  assert.deepEqual(JSON.parse(calls.find(call => call.init.method === 'PUT').init.body).packs, ['caveman', 'rtk']);
});

test('saved patch comparison aligns source lines and rejects incomplete hunks', () => {
  const { probe } = probeClient(hookRuntime().hooks);
  const marker = '\\ No newline at end of file';
  const patch = [
    'diff --git a/a.txt b/a.txt', '--- a/a.txt', '+++ b/a.txt',
    '@@ -10,3 +20,4 @@ heading', '  common', '-old', '+new', '+extra', ' tail',
    '@@ -36 +47 @@', '-last old', marker, '+last new', marker, '',
    'diff --git a/b.txt b/b.txt', 'new file mode 100644', '--- /dev/null', '+++ b/b.txt',
    '@@ -0,0 +1,2 @@', '+line one', '+line two',
    'diff --git a/c.txt b/c.txt', 'deleted file mode 100644', '--- a/c.txt', '+++ /dev/null',
    '@@ -1 +0,0 @@', '-gone', '',
  ].join('\r\n');
  const line = (number, text, changed = false) => ({ number, text, changed });
  const rows = JSON.parse(JSON.stringify(probe.parseTurnChangePatch(patch)));
  assert.deepEqual(rows.filter(row => row.kind === 'lines').map(row => [row.old, row.new]), [
    [line(10, ' common'), line(20, ' common')],
    [line(11, 'old', true), line(21, 'new', true)],
    [null, line(22, 'extra', true)],
    [line(12, 'tail'), line(23, 'tail')],
    [line(36, 'last old', true), line(47, 'last new', true)],
    [null, line(1, 'line one', true)], [null, line(2, 'line two', true)],
    [line(1, 'gone', true), null],
  ]);
  assert.deepEqual(rows.filter(row => row.kind === 'hunk').map(row => row.text), [
    '@@ -10,3 +20,4 @@ heading', '@@ -36 +47 @@', '@@ -0,0 +1,2 @@', '@@ -1 +0,0 @@',
  ]);
  assert.equal(rows.filter(row => row.kind === 'meta' && row.text === marker).length, 2);
  assert.equal(rows.filter(row => row.kind === 'meta' && row.text?.startsWith('diff --git')).length, 3);
  assert.equal(probe.parseTurnChangePatch('diff --git a/a b/a\n@@ -1,2 +1 @@\n-old\n+new\n'), null);
  assert.equal(probe.parseTurnChangePatch('@@ -1 +1 @@\n-old\n-new\n'), null);
  assert.equal(probe.parseTurnChangePatch('@@ -oops +1 @@\n+x\n'), null);
  assert.equal(probe.parseTurnChangePatch('@@ -0 +1 @@\n-x\n+y\n'), null);
  assert.equal(probe.parseTurnChangePatch('unavailable'), null);
  assert.equal(probe.parseTurnChangePatch('diff --git a/a b/b\nrename from a\nrename to b\n').length, 3);
});

test('file view selects the matching original patch across a rename', async () => {
  const runtime = hookRuntime();
  const oldPatch = Promise.withResolvers();
  const { probe, calls } = probeClient(runtime.hooks, { respond(url) {
    if (url.includes('id=old%2Fpatch')) return oldPatch.promise;
    if (url.includes('id=new%2Bpatch')) return JSON.stringify({ patch: '+new file' });
    return JSON.stringify({ turns: [
      { id: 'two', turn: 2, files: [{ id: 'new+patch', path: 'after.txt', oldPath: 'before.txt', status: 'renamed' }] },
      { id: 'one', turn: 1, files: [{ id: 'old/patch', path: 'before.txt', status: 'modified' }] },
    ] });
  } });
  runtime.mount(probe.TurnChangesAction, { sessionId: 'same' });
  const view = () => walkTree(runtime.tree, runtime.run);
  const click = label => view().nodes.find(node =>
    node[0] === 'button' && (node[1]['aria-label'] === label || textOfNode(node, runtime.run) === label))[1].onClick();
  click('团队改动');
  await flushAsync();
  click('按文件');
  click('查看文件历史 after.txt');
  await flushAsync();
  assert.ok(calls.some(call => String(call.url).includes('id=new%2Bpatch')));
  click('第 1 轮');
  click('第 2 轮');
  oldPatch.resolve(JSON.stringify({ patch: '+stale' }));
  await flushAsync();
  assert.ok(calls.some(call => String(call.url).includes('id=old%2Fpatch')));
  const text = view().nodes.map(([, , value]) => value).join(' ');
  assert.match(text, /\+new file/);
  assert.doesNotMatch(text, /\+stale/);
  const patchRegion = () => view().nodes.find(([, props]) => props?.['aria-label'] === '补丁内容')[1];
  assert.equal(patchRegion().tabIndex, 0);
  assert.equal(patchRegion().className, 'ah-change-diff-scroll');
  click('自动换行');
  assert.equal(patchRegion().className, 'ah-change-diff-scroll ah-change-diff-wrap');
  click('并排');
  assert.equal(patchRegion().className, 'ah-change-diff-scroll ah-change-diff-wrap');
  assert.ok(view().texts.includes('这份补丁无法按行对齐，以下显示原始差异。'));
  assert.ok(view().nodes.some(([tag, props]) => tag === 'pre' && props['aria-label'] === '统一差异'));
  click('统一');
  assert.ok(!view().texts.includes('这份补丁无法按行对齐，以下显示原始差异。'));
  click('自动换行');
  assert.equal(patchRegion().className, 'ah-change-diff-scroll');
});

test('Antigravity only checks its connection on request and exposes the provider result', async () => {
  const runtime = hookRuntime();
  const response = Promise.withResolvers();
  const { probe, calls } = probeClient(runtime.hooks, { respond(url, init) {
    assert.ok(url.endsWith('/providers/check-connection'));
    assert.deepEqual(JSON.parse(init.body), { provider: 'antigravity' });
    if (calls.length === 1) return response.promise;
    return JSON.stringify({ connection: { state: 'ready', message: 'ACP 已建立会话。' } });
  } });
  runtime.mount(probe.AntigravityReadiness, {});
  const view = () => walkTree(runtime.tree, runtime.run);
  const button = () => view().nodes.find(node => node[0] === 'button')[1];
  assert.equal(calls.length, 0);
  assert.ok(view().texts.includes('尚未检查'));
  const click = button().onClick;
  click();
  click();
  assert.equal(calls.length, 1);
  assert.equal(button().disabled, true);
  assert.ok(view().texts.includes('正在检查…'));
  response.resolve(JSON.stringify({ connection: { state: 'authenticationRequired', message: '请在官方入口登录。' } }));
  await flushAsync();
  assert.ok(view().texts.includes('需要登录'));
  assert.ok(view().texts.includes('重新检查'));
  button().onClick();
  await flushAsync();
  assert.ok(view().texts.includes('连接就绪'));
  assert.ok(view().texts.includes('ACP 已建立会话。'));
});

test('Antigravity readiness appears under the saved CLI executable settings', async () => {
  const runtime = hookRuntime();
  const { probe, calls } = probeClient(runtime.hooks, { respond(url) {
    if (url.endsWith('/harness-settings')) return JSON.stringify({ configuration: {
      executablePaths: {}, globalEnvironment: {}, globalEnvironmentDisabled: [], environment: {},
    } });
  } });
  runtime.mount(probe.HarnessSettingsPanel, { overview: { data: { agents: [
    { id: 'antigravity', name: 'Antigravity', installed: true },
    { id: 'codex', name: 'Codex', installed: true },
  ] } } });
  await flushAsync();
  const view = () => walkTree(runtime.tree, runtime.run);
  const hasReadiness = () => view().nodes.some(([, props]) => props?.['aria-label'] === 'Antigravity 连接检查');
  const open = name => view().nodes.find(node => node[0] === 'button' && classesOfNode(node).includes('ah-provider-head') &&
    textOfNode(node, runtime.run).startsWith(name))[1].onClick();
  assert.equal(hasReadiness(), false);
  open('Codex');
  assert.equal(hasReadiness(), false);
  open('Antigravity');
  assert.equal(hasReadiness(), true);
  assert.equal(calls.length, 1);
});

test('local usage calendar keeps civil dates, falls back to actual prompts and supports keyboard days', async () => {
  const runtime = hookRuntime();
  const today = '2026-11-27';
  const days = [
    { date: today, provider: 'codex', reportedTurns: 1, inputTokens: 700, outputTokens: 20, totalTokens: 720, turns: 1 },
    { date: '2026-11-25', provider: 'codex', reportedTurns: 2, inputTokens: 100, outputTokens: 80, totalTokens: 180, turns: 2 },
    { date: '2026-11-26', provider: 'pi', turns: 4 },
    { date: today, provider: 'pi', turns: 2 },
  ];
  const { probe, calls } = probeClient(runtime.hooks, { respond(url) {
    if (url.endsWith('/usage/activity')) return JSON.stringify({ activity: { available: true, today, days } });
  } });
  const calendar = probe.usageCalendarDays(today, days);
  assert.equal(calendar.weeks, 20);
  assert.equal(calendar.days.length, 139);
  assert.equal(calendar.days[0].date.getUTCDay(), 0);
  assert.equal(calendar.total, 900);
  assert.equal(calendar.active, 3);
  assert.equal(calendar.days.at(-1).level, 4);
  assert.equal(calendar.days.at(-3).level, 2);
  const older = probe.usageCalendarDays(today, [{ date: '2024-01-01', turns: 9 }, { date: '2026-11-31', turns: 5 }]);
  assert.equal(older.weeks, 53);
  assert.equal(older.active, 0, 'out-of-window and invalid civil dates do not contribute');
  runtime.mount(probe.UsageActivity, { agents: [{ id: 'pi', name: 'Pi' }, { id: 'codex', name: 'Codex' }] });
  await flushAsync();
  const view = () => walkTree(runtime.tree, runtime.run);
  const locate = predicate => view().nodes.find(predicate);
  const grid = () => locate(([, props]) => props?.role === 'listbox')[1];
  const day = date => locate(([, props]) => props?.['data-date'] === date)[1];
  const readout = () => textOfNode(locate(node => classesOfNode(node).includes('ah-activity-readout')), runtime.run);
  const hit = key => grid().onKeyDown({ key, preventDefault() {}, stopPropagation() {} });
  assert.equal(grid().tabIndex, 0);
  assert.equal(grid()['aria-activedescendant'], day(today).id);
  assert.equal(day('2026-11-26')['data-missing'], 'true');
  assert.ok(readout().includes('720 Token'));
  hit('ArrowUp');
  assert.match(readout(), /4 条已发送提示，无 Token 记录/);
  assert.equal(grid()['aria-activedescendant'], day('2026-11-26').id);
  hit('ArrowLeft');
  assert.equal(grid()['aria-activedescendant'], day('2026-11-19').id);
  hit('ArrowRight');
  hit('ArrowDown');
  assert.equal(grid()['aria-activedescendant'], day(today).id);
  const filter = locate(([tag, props]) => tag === 'select' && props['aria-label'] === '智能体框架');
  filter[1].onChange({ target: { value: 'pi' } });
  assert.ok(readout().includes('2 条已发送提示'));
  assert.equal(day('2026-11-26')['data-level'], 4);
  assert.ok(view().texts.includes('DSH 已发送提示'));
  assert.equal(calls.length, 1, 'framework and keyboard selection reuse the loaded local totals');

  const settings = hookRuntime();
  const host = probeClient(settings.hooks);
  settings.mount(host.probe.ProvidersTab, { overview: { data: { agents: [], providers: [] } } });
  const toggle = () => walkTree(settings.tree, settings.run).nodes.find(node =>
    node[0] === 'button' && textOfNode(node, settings.run) === '用量活动')[1];
  assert.equal(toggle()['aria-expanded'], false);
  toggle().onClick();
  assert.equal(toggle()['aria-expanded'], true);
  assert.ok(walkTree(settings.tree, settings.run).nodes.some(([, props]) => props?.['aria-label'] === '本机用量活动'));
});

test('usage breakdown respects local date ranges and keeps model totals separated by harness', async () => {
  const runtime = hookRuntime();
  const amount = (inputTokens, outputTokens) => ({ inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, reportedTurns: 1 });
  const native = (date, provider, model, input, output) => ({
    date, provider, ...amount(input, output), models: [{ model, ...amount(input, output) }],
  });
  const days = [
    { ...native('2026-11-27', 'codex', 'shared-model', 500, 40), estimatedUsd: 0.015665, pricedRequests: 1,
      models: [{ model: 'shared-model', ...amount(500, 40), estimatedUsd: 0.015665, pricedRequests: 1 }] },
    native('2026-11-17', 'codex', 'archived-model', 80, 20),
    native('2026-11-27', 'claude', 'shared-model', 100, 10),
    native('2026-11-21', 'claude', null, 70, 30),
  ];
  const { probe, calls } = probeClient(runtime.hooks, { respond() {
    return JSON.stringify({ activity: { available: true, today: '2026-11-27', days, pricing: { source: 'saved', fetchedAt: 1795700000000 } } });
  } });
  runtime.mount(probe.UsageActivity, { agents: [{ id: 'claude', name: 'Claude Code' }, { id: 'codex', name: 'Codex' }] });
  await flushAsync();
  const find = (predicate) => walkTree(runtime.tree, runtime.run).nodes.find(predicate);
  const table = label => find(([tag, props]) => tag === 'table' && props?.['aria-label'] === label);
  const tableText = label => textOfNode(table(label), runtime.run);
  const set = (label, value) => find(([tag, props]) => tag === 'select' && props['aria-label'] === label)[1].onChange({ target: { value } });
  const modelLabel = '按模型的 Token 用量';
  const dateLabel = '按日期的 Token 用量';
  assert.match(tableText(modelLabel), /shared-model Codex 500 40 540.*shared-model Claude Code 100 10 110/);
  assert.match(tableText(modelLabel), /archived-model/);
  assert.match(tableText(modelLabel), /估算费用/);
  assert.match(tableText(modelLabel), /US\$0\.015665/);
  assert.match(tableText(modelLabel), /未定价/);
  assert.match(textOfNode(runtime.tree, runtime.run), /已保存的 LiteLLM 价目表/);
  const chart = () => find(([tag, props]) => tag === 'svg' && props?.['aria-label'] === '费用趋势')[1];
  const mark = date => find(([tag, props]) => tag === 'g' && props?.['data-end'] === date)[1];
  assert.equal(chart().tabIndex, 0);
  assert.equal(chart()['aria-activedescendant'], mark('2026-11-27').id);
  assert.equal(mark('2026-11-27')['data-coverage'], 'partial');
  assert.equal(mark('2026-11-21')['data-coverage'], 'unpriced');
  assert.match(textOfNode(runtime.tree, runtime.run), /含未定价请求/);
  chart().onKeyDown({ key: 'ArrowLeft', preventDefault() {}, stopPropagation() {} });
  assert.equal(chart()['aria-activedescendant'], mark('2026-11-26').id);
  assert.equal(mark('2026-11-26')['data-coverage'], 'none');
  set('明细时间范围', '7');
  assert.doesNotMatch(tableText(modelLabel), /archived-model/);
  assert.match(tableText(modelLabel), /未知模型/);
  find(node => node[0] === 'button' && textOfNode(node, runtime.run) === '按日期')[1].onClick();
  assert.match(tableText(dateLabel), /2026-11-27 600 50 650 2 US\$0\.015665 1 \/ 2 次已定价/);
  assert.match(tableText(dateLabel), /2026-11-21 70 30 100/);
  assert.doesNotMatch(tableText(dateLabel), /2026-11-17/);
  set('智能体框架', 'claude');
  assert.match(tableText(dateLabel), /2026-11-27 100 10 110/);
  assert.equal(calls.length, 1);
});

test('only a successful export command opens the preview for its own conversation', () => {
  const runtime = hookRuntime();
  const { probe, api, calls } = probeClient(runtime.hooks);
  const events = new Map();
  api.apply({ on: (name, listener) => events.set(name, listener) });
  runtime.mount(probe.SessionExportAction, { sessionId: 'main' });
  const read = () => walkTree(runtime.tree, runtime.run).nodes.find(([tag, props]) =>
    tag === 'button' && props?.['aria-label'] === '导出会话')[1]['aria-expanded'];
  const command = events.get('command/executed');
  const success = { kind: 'success', text: '导出预览已准备。建议文件名：项目摘要.md' };
  assert.equal(read(), false);
  command('other', 'export-md', success);
  command('main', 'search', success);
  command('main', 'export', success);
  command('main', 'export-md', { kind: 'error', text: success.text });
  command('main', 'export-md', { kind: 'success', text: '无关结果' });
  assert.equal(read(), false);
  command('main', 'export-md', success);
  assert.equal(read(), true);
  assert.equal(calls.length, 0, 'the event only schedules the scoped preview');
});

test('conversation import aborts stale source searches and returns keyboard focus on close', async () => {
  const runtime = hookRuntime();
  const stale = Promise.withResolvers();
  const { probe, calls } = probeClient(runtime.hooks, { respond(url) {
    const params = new URL(url, 'http://fixture').searchParams;
    if (params.get('provider') === 'codex') return stale.promise;
    assert.equal(params.get('provider'), 'claude');
    return JSON.stringify({ items: [], cursor: null, note: params.has('search') ? null : '找不到 Claude Code 会话目录。' });
  } });
  runtime.mount(probe.SessionImportAction, { sessionId: 'main' });
  const snapshot = () => walkTree(runtime.tree, runtime.run);
  const button = name => snapshot().nodes.find(node => node[0] === 'button'
    && (node[1]['aria-label'] === name || textOfNode(node, runtime.run) === name))[1];
  let focused = false;
  button('导入会话').ref.current = { focus: () => { focused = true; } };
  button('导入会话').onClick();
  assert.match(calls[0].url, /\/conversation-import\?provider=codex$/);
  const searchField = () => snapshot().nodes.find(([tag, props]) => tag === 'input' && props['aria-label'] === '搜索本机会话')[1];
  assert.equal(searchField().placeholder, '搜索会话标题');
  button('Claude Code').onClick();
  assert.equal(calls[0].init.signal.aborted, true);
  await flushAsync();
  stale.resolve(JSON.stringify({ items: [{ id: 'wrong', title: '不应显示的来源' }] }));
  await flushAsync();
  assert.match(snapshot().texts.join(' '), /找不到 Claude Code 会话目录/);
  assert.doesNotMatch(snapshot().texts.join(' '), /不应显示的来源/);

  const field = searchField();
  assert.equal(field.placeholder, '搜索标题或项目路径');
  assert.equal(field.autoFocus, true);
  assert.equal(field.maxLength, 200);
  field.onChange({ target: { value: '  项目 A  ' } });
  snapshot().nodes.find(([tag]) => tag === 'form')[1].onSubmit({ preventDefault() {} });
  assert.match(calls[2].url, /\?provider=claude&search=%E9%A1%B9%E7%9B%AE%20A$/);
  const dialog = snapshot().nodes.find(([, props]) => props?.role === 'dialog');
  dialog[1].onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(calls[2].init.signal.aborted, true);
  assert.equal(focused, true);
  assert.equal(button('导入会话')['aria-expanded'], false);
});

test('conversation import limits a multi-page batch and opens the existing native session', async () => {
  const runtime = hookRuntime();
  const first = Array.from({ length: 49 }, (_, index) => ({ id: `row-${index}`, title: `项目 ${index}` }));
  const { probe, calls } = probeClient(runtime.hooks, { respond(url, init) {
    if (init.method === 'POST') return JSON.stringify({
      existing: [{ id: 'row-0', title: '项目 0', sessionId: 'native-session-0' }],
      imported: [{ id: 'b', title: '追加', sessionId: 'new-session-b' }],
      failed: [{ id: 'row-1', message: '无法读取该会话。' }],
    });
    if (url.includes('cursor=')) return JSON.stringify({ items: [{ id: 'b', title: '追加' }, { id: 'c', title: '超出上限' }], cursor: null });
    return JSON.stringify({ items: [...first, { id: 'skip', title: '不可导入', unavailable: '缺少消息记录。' }], cursor: 'page/2', note: null });
  } });
  const opened = [];
  probe.hostServices.openSession = async sessionId => { opened.push(sessionId); };
  runtime.mount(probe.SessionImportAction, { sessionId: 'main' });
  const snapshot = () => walkTree(runtime.tree, runtime.run);
  const button = name => snapshot().nodes.find(node => node[0] === 'button'
    && (node[1]['aria-label'] === name || textOfNode(node, runtime.run) === name))[1];
  const checkbox = title => snapshot().nodes.find(([tag, props]) => tag === 'input' && props['aria-label'] === `选择 ${title}`)?.[1];
  const choose = title => checkbox(title).onChange({ target: { checked: true } });
  button('导入会话').onClick();
  await flushAsync();
  assert.equal(checkbox('不可导入'), undefined);
  assert.match(snapshot().texts.join(' '), /缺少消息记录/);
  for (const item of first) choose(item.title);
  button('更多会话').onClick();
  assert.match(calls[1].url, /provider=codex&cursor=page%2F2$/);
  await flushAsync();
  assert.equal(checkbox('项目 0').checked, true);
  choose('追加');
  assert.equal(checkbox('超出上限').disabled, true);
  assert.match(snapshot().texts.join(' '), /已选择 50 个会话/);
  button('导入所选').onClick();
  assert.equal(calls[2].init.method, 'POST');
  assert.deepEqual(JSON.parse(calls[2].init.body), { provider: 'codex', ids: [...first.map(item => item.id), 'b'] });
  await flushAsync();
  assert.match(snapshot().texts.join(' '), /已导入 1 个会话，1 个已导入，1 个未导入/);
  assert.match(snapshot().texts.join(' '), /项目 1 ， 无法读取该会话/);
  assert.equal(checkbox('项目 1').checked, true);
  assert.equal(checkbox('追加'), undefined);
  button('打开 项目 0').onClick();
  await flushAsync();
  assert.deepEqual(opened, ['native-session-0']);
  assert.equal(button('导入会话')['aria-expanded'], false);
});

test('progress shows the latest session snapshot, compares the previous revision and clears only on confirmation', async () => {
  const runtime = hookRuntime();
  const snapshots = [
    { id: 'first', iteration: 1, title: '早期草图', kind: 'idea', width: 1280, height: 820 },
    { id: 'second', iteration: 2, title: '关键布局', note: '改善底部工具条', kind: 'image', width: 1280, height: 820,
      annotations: [{ type: 'highlight', x: .15, y: .8, w: .7, h: .12, label: '新版工具条', tone: 'info' }],
    },
  ];
  let cleared = false;
  const { probe, calls } = probeClient(runtime.hooks, { respond(url, init) {
    const params = new URL(url, 'http://fixture').searchParams;
    if (init.method === 'DELETE') {
      assert.deepEqual(JSON.parse(init.body), { sessionId: 'my progress' });
      cleared = true;
      return JSON.stringify({ cleared });
    }
    assert.equal(params.get('sessionId'), 'my progress');
    if (params.has('id')) return JSON.stringify({ dataUrl: 'data:image/png;base64,' + params.get('id') });
    return JSON.stringify({ snapshots: cleared ? [] : snapshots });
  } });
  runtime.mount(probe.VisualProgressAction, { sessionId: 'my progress' });
  const panel = () => walkTree(runtime.tree, runtime.run);
  const button = name => panel().nodes.find(([tag, props]) => tag === 'button' && props['aria-label'] === name)?.[1];
  assert.equal(calls.length, 0, 'closed panels do not query or poll');
  button('进度快照').onClick();
  await flushAsync();
  assert.equal(button('版本 2 · 关键布局')['aria-current'], true);
  assert.equal(button('版本 1 · 早期草图')['aria-current'], false);
  assert.ok(panel().nodes.some(([tag]) => tag === 'mask'));
  assert.ok(panel().texts.includes('新版工具条'));
  button('显示标注').onClick();
  assert.equal(panel().texts.includes('新版工具条'), false);

  button('对比上一版').onClick();
  await flushAsync();
  const range = panel().nodes.find(([tag, props]) => tag === 'input' && props.type === 'range')[1];
  assert.equal(range['aria-label'], '前后版本对比');
  assert.equal(range.disabled, false);
  range.onChange({ target: { value: '29' } });
  assert.equal(panel().nodes.find(([tag, props]) => tag === 'img' && props.alt === '关键布局')[1].style.clipPath, 'inset(0 0 0 29%)');
  button('放大查看').onClick();
  assert.ok(panel().nodes.some(([tag, props]) => tag === 'section' && props.className.includes('is-large')));
  button('退出放大').onClick();
  button('版本 1 · 早期草图').onClick();
  await flushAsync();
  assert.equal(button('对比上一版').disabled, true);
  assert.equal(button('版本 1 · 早期草图')['aria-current'], true);

  button('清空快照').onClick();
  assert.equal(calls.some(({ init }) => init.method === 'DELETE'), false);
  button('取消清空').onClick();
  assert.equal(button('确认清空'), undefined);
  button('清空快照').onClick();
  button('确认清空').onClick();
  await flushAsync();
  assert.equal(calls.filter(({ init }) => init.method === 'DELETE').length, 1);
  assert.ok(panel().texts.includes('当前会话还没有进度快照。'));
});

test('closing progress aborts its media requests and ignores their late results', async () => {
  const runtime = hookRuntime();
  const delayed = Promise.withResolvers();
  const { probe, calls } = probeClient(runtime.hooks, { respond(url) {
    if (url.includes('action=')) return delayed.promise;
    return JSON.stringify({ snapshots: [{ id: 'late', iteration: 1, title: '暂存画面' }] });
  } });
  runtime.mount(probe.VisualProgressAction, { sessionId: 'test session' });
  const panel = () => walkTree(runtime.tree, runtime.run);
  const button = name => panel().nodes.find(([tag, props]) => tag === 'button' && props['aria-label'] === name)[1];
  let focused = false;
  button('进度快照').ref.current = { focus: () => { focused = true; } };
  button('进度快照').onClick();
  await flushAsync();
  assert.ok(calls.some(({ url }) => url.includes('action=media')));
  button('关闭进度快照').onClick();
  for (const call of calls.filter(({ url }) => url.includes('action='))) assert.equal(call.init.signal.aborted, true);
  delayed.resolve(JSON.stringify({ dataUrl: 'data:image/png;base64,late' }));
  await flushAsync();
  assert.equal(focused, true);
  assert.equal(button('进度快照')['aria-expanded'], false);
  assert.equal(panel().texts.includes('暂存画面'), false);
});

function projectSearchToolbar(respond) {
  const runtime = hookRuntime();
  const { api, calls } = probeClient(runtime.hooks, { respond });
  let slot;
  let mounted = 'search:one';
  const opened = [];
  api.apply({
    inject(services, setup) {
      if (services[0] !== 'sidebarRight') return;
      setup({
        sidebarRight: { mounted: { getSnapshot: () => mounted }, openResource: (...args) => opened.push(args) },
        effect: callback => callback(),
      });
    },
    slots: {
      inject(_name, register) { return register(); },
      register(definition, component) {
        if (definition.id === 'agent-hub-project-content-search') slot = { definition, component };
        return () => {};
      },
    },
  });
  assert.ok(slot, 'the search action uses the native Files toolbar');
  runtime.mount(slot.component, slot.definition.inject(mounted));
  const panel = (tree = runtime.tree) => walkTree(tree, runtime.run);
  const node = (tag, label) => panel().nodes.find(([name, props]) => name === tag && (!label || props['aria-label'] === label))?.[1];
  node('button', '项目内搜索').onClick();
  const input = () => node('input', '搜索文件名和内容');
  const submit = () => node('form').onSubmit({ preventDefault() {} });
  return { runtime, calls, opened, panel, node, input, submit, switchSession: id => { mounted = id; } };
}

test('files toolbar searches names and content in its own session and opens a highlighted line', async () => {
  const stale = Promise.withResolvers();
  const path = '中文目录/a #.ts';
  const namePath = '文档/🐈 #?%.ts';
  const { runtime, calls, opened, panel, node, input, submit, switchSession } = projectSearchToolbar((_url, init) => {
    const { query } = JSON.parse(init.body);
    if (query === 'old') return stale.promise;
    return JSON.stringify({
      nameMatches: [namePath],
      files: [{ path, matches: [{ line: 89, text: '🐈 TOKEN', ranges: [[3, 8]] }] }],
      truncated: true,
    });
  });
  input().onChange({ target: { value: 'old' } });
  submit();
  input().onChange({ target: { value: 'TOKEN' } });
  node('button', '区分大小写').onClick();
  node('button', '全字匹配').onClick();
  node('button', '使用正则表达式').onClick();
  assert.equal(calls[0].init.signal.aborted, true);
  assert.match(calls.at(-1).url, /\/project-content-search$/);
  assert.equal(calls.at(-1).init.method, 'POST');
  assert.deepEqual(JSON.parse(calls.at(-1).init.body), {
    sessionId: 'search:one', query: 'TOKEN', matchCase: true, wholeWord: true, regex: true, includeNames: true,
  });
  stale.resolve(JSON.stringify({ nameMatches: ['old.ts'], files: [{ path: 'stale.ts', matches: [] }] }));
  await flushAsync();
  assert.equal(node('button', 'old.ts'), undefined);
  assert.equal(panel().nodes.some(([tag, props]) => tag === 'summary' && props.title === 'stale.ts'), false);
  assert.ok(node('section', '文件名匹配'));
  assert.ok(node('section', '文件内容匹配'));
  assert.ok(node('button', namePath));
  assert.ok(panel().texts.includes('1 个文件，1 处匹配，搜索已达到上限。'));
  assert.ok(panel().nodes.some(row => row[0] === 'mark' && textOfNode(row, runtime.run) === 'TOKEN'));
  const focusOrder = [];
  input().ref.current = { focus: () => focusOrder.push('input') };
  const nameRow = { focus: () => focusOrder.push('name') };
  const matchRow = { focus: () => focusOrder.push('match') };
  const keyEvent = (key, target) => ({ key, target, currentTarget: { querySelectorAll(selector) {
    assert.equal(selector, '.ah-project-search-name, .ah-project-search-group[open] .ah-project-search-line');
    return [nameRow, matchRow];
  } },
    preventDefault() {}, stopPropagation() {} });
  const dialog = node('section', '项目内搜索');
  dialog.onKeyDown(keyEvent('ArrowDown', input().ref.current));
  dialog.onKeyDown(keyEvent('ArrowDown', nameRow));
  dialog.onKeyDown(keyEvent('ArrowUp', matchRow));
  dialog.onKeyDown(keyEvent('ArrowUp', nameRow));
  assert.deepEqual(focusOrder, ['name', 'match', 'name', 'input']);
  const match = () => node('button', `${path} 第 89 行`);
  switchSession('other-session');
  match().onClick();
  assert.equal(opened.length, 0);
  assert.ok(panel().texts.includes('会话已切换，请重新打开项目搜索。'));
  switchSession('search:one');
  match().onClick();
  assert.deepEqual(plain(opened), [[
    'dsh-resource://file/session/search%3Aone/%E4%B8%AD%E6%96%87%E7%9B%AE%E5%BD%95/a%20%23.ts',
    { params: { line: 89 } },
  ]]);
  assert.equal(node('button', '项目内搜索')['aria-expanded'], false);
});

test('files toolbar opens a name-only match without line parameters and restores focus on Escape', async () => {
  const path = '文档/🐈 #?%.ts';
  const { opened, panel, node, input, submit } = projectSearchToolbar(() =>
    JSON.stringify({ nameMatches: [path], files: [], truncated: false }));
  input().onChange({ target: { value: '🐈' } });
  submit();
  await flushAsync();
  assert.ok(panel().texts.includes('未找到内容匹配。'));
  const trigger = () => node('button', '项目内搜索');
  let restored = false;
  trigger().ref.current = { focus() { restored = true; } };
  node('section', '项目内搜索').onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(trigger()['aria-expanded'], false);
  assert.equal(restored, true);
  trigger().onClick();
  await flushAsync();
  const name = node('button', path);
  // A native button handles Enter by dispatching click.
  assert.equal(name.type, 'button');
  name.onClick();
  assert.deepEqual(plain(opened), [['dsh-resource://file/session/search%3Aone/%E6%96%87%E6%A1%A3/%F0%9F%90%88%20%23%3F%25.ts']]);
  assert.equal(trigger()['aria-expanded'], false);
  assert.match(cssSource(), /prefers-reduced-transparency:reduce\)\{\.ah-project-search\.ah-pop\{[^}]*backdrop-filter:none/);
});

test('files toolbar scopes partial search errors and keeps matches from the other section', async () => {
  const path = 'notes.md';
  const { runtime, panel, input, submit } = projectSearchToolbar((_url, init) => {
    const { query } = JSON.parse(init.body);
    if (query === 'bad regex') return JSON.stringify({ nameMatches: [path], files: [], contentSearchError: '无效的正则表达式' });
    const files = [{ path, matches: [{ line: 3, text: 'word', ranges: [[0, 4]] }] }];
    return JSON.stringify(query === 'word' ? { nameMatches: [], files, nameSearchError: '文件名搜索失败' } : { files });
  });
  const section = label => panel().nodes.find(([tag, props]) => tag === 'section' && props['aria-label'] === label);
  const alerts = label => panel(section(label)).nodes.filter(([, props]) => props?.role === 'alert')
    .map(row => textOfNode(row, runtime.run));
  input().onChange({ target: { value: 'bad regex' } });
  submit();
  await flushAsync();
  assert.deepEqual(alerts('文件内容匹配'), ['无效的正则表达式']);
  assert.deepEqual(alerts('文件名匹配'), []);
  assert.ok(panel(section('文件名匹配')).nodes.some(([tag, props]) => tag === 'button' && props['aria-label'] === path));
  input().onChange({ target: { value: 'word' } });
  submit();
  await flushAsync();
  assert.deepEqual(alerts('文件名匹配'), ['文件名搜索失败']);
  assert.deepEqual(alerts('文件内容匹配'), []);
  assert.ok(panel(section('文件内容匹配')).nodes.some(([tag, props]) => tag === 'button' && props['aria-label'] === `${path} 第 3 行`));
  input().onChange({ target: { value: 'legacy' } });
  submit();
  await flushAsync();
  assert.equal(section('文件名匹配'), undefined);
  assert.ok(panel(section('文件内容匹配')).texts.includes('1 个文件，1 处匹配。'));
});

test('conversation search scopes requests, ignores stale results and appends more matches', async () => {
  const runtime = hookRuntime();
  const stale = Promise.withResolvers();
  const item = (seq, match) => ({ seq, offset: 3, turn: 2, role: 'assistant', before: '前文 ', match, after: ' 后文' });
  const { probe, calls, api } = probeClient(runtime.hooks, { respond(url, init) {
    assert.ok(url.endsWith('/thread-find'));
    const payload = JSON.parse(init.body);
    if (payload.query === '旧词') return stale.promise;
    if (payload.cursor) return JSON.stringify({ items: [item(5, '新词二')], cursor: null });
    return JSON.stringify({ items: [item(6, '新词一')], cursor: '5:3' });
  } });
  let shortcut;
  let activePanelId = null;
  let currentId = 'other-conversation';
  api.apply({
    inject(dependencies, install) {
      if (!dependencies.includes('shortcuts')) return;
      install({
        shortcuts: { register(command) { shortcut = command; return () => {}; } },
        sessions: { list: { getSnapshot: () => ({ byId: { [currentId]: { id: currentId, retainedBy: { mainView: 1 } } } }) } },
        layout: { panelInfo: { getSnapshot: () => ({ activePanelId }) } },
      });
    },
  });
  runtime.mount(probe.ThreadFindAction, { sessionId: 'this-conversation' });
  const view = () => walkTree(runtime.tree, runtime.run);
  const node = tag => view().nodes.find(row => row[0] === tag);
  const button = label => view().nodes.find(row => row[0] === 'button' &&
    (row[1]['aria-label'] === label || textOfNode(row, runtime.run) === label));
  const change = value => node('input')[1].onChange({ target: { value } });
  const submit = () => node('form')[1].onSubmit({ preventDefault() {} });
  assert.equal(shortcut.defaults['desktop:windows'].code, 'KeyF');
  assert.equal(shortcut.resolve({}).status, 'pass');
  currentId = 'this-conversation';
  activePanelId = 'settings';
  assert.equal(shortcut.resolve({}).status, 'pass');
  activePanelId = null;
  assert.equal(shortcut.resolve({ source: 'webview' }).status, 'pass');
  const command = shortcut.resolve({});
  assert.equal(command.status, 'handled');
  command.run();
  assert.equal(node('input')[1].autoFocus, true);
  change('旧词');
  const enter = (isComposing = false) => node('input')[1].onKeyDown({
    key: 'Enter', isComposing, preventDefault() {}, stopPropagation() {},
  });
  enter(true);
  assert.equal(calls.length, 0);
  enter();
  change(' 新词 ');
  submit();
  await flushAsync();
  stale.resolve(JSON.stringify({ items: [item(10, '旧词')] }));
  await flushAsync();
  assert.ok(view().texts.includes('新词一'));
  assert.ok(!view().texts.includes('旧词'));
  assert.ok(view().texts.includes(' 轮'));
  button('更多匹配')[1].onClick();
  await flushAsync();
  assert.deepEqual(view().nodes.filter(row => row[0] === 'mark').map(row => row[2]), ['新词一', '新词二']);
  assert.deepEqual(calls.map(({ init }) => [init.method, JSON.parse(init.body)]), [
    ['POST', { sessionId: 'this-conversation', query: '旧词' }],
    ['POST', { sessionId: 'this-conversation', query: '新词' }],
    ['POST', { sessionId: 'this-conversation', query: '新词', cursor: '5:3' }],
  ]);
  assert.equal(calls[0].init.signal.aborted, true);
  node('section')[1].onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(button('在当前会话中查找')[1]['aria-expanded'], false);
});

test('change review previews a scoped draft and inserts it only on confirmation', async () => {
  const runtime = hookRuntime();
  const oldReview = Promise.withResolvers();
  const prepared = { path: 'new.txt', characters: 42, truncated: true, snapshotConcurrent: true, snapshotIncomplete: true, draft: '审查摘录\n+keep' };
  const insertions = [];
  const { probe, calls } = probeClient(runtime.hooks, { respond(url, init) {
    if (url.endsWith('/turn-changes/review')) {
      if (JSON.parse(init.body).id === 'old/patch') return oldReview.promise;
      return JSON.stringify({ ok: true, review: prepared });
    }
    if (url.includes('/turn-changes/patch')) return JSON.stringify({ patch: '+change' });
    return JSON.stringify({ turns: [{ id: 'one', turn: 1, files: [
      { id: 'old/patch', path: 'old.txt', status: 'modified' },
      { id: 'new+patch', path: 'new.txt', status: 'modified' },
    ] }] });
  } });
  runtime.mount(probe.TurnChangesAction, { sessionId: 'session/a', inputActions: {
    captureInsertion: () => ({ start: 2, end: 7, draftRev: 4 }),
    insertText(text, span) {
      return insertions.push([text, plain(span)]) > 1;
    },
  } });
  const view = () => walkTree(runtime.tree, runtime.run);
  const button = label => view().nodes.find(node =>
    node[0] === 'button' && (node[1]['aria-label'] === label || textOfNode(node, runtime.run) === label));
  const click = label => button(label)[1].onClick();
  const reviewRequests = () => calls.filter(call => call.url.endsWith('/turn-changes/review'));
  click('团队改动');
  await flushAsync();
  click('查看改动 old.txt');
  await flushAsync();
  const prepare = button('准备审查')[1].onClick;
  prepare();
  prepare();
  assert.equal(reviewRequests().length, 1);
  assert.equal(button('加入输入框'), undefined);
  click('查看改动 new.txt');
  await flushAsync();
  click('准备审查');
  await flushAsync();
  oldReview.resolve(JSON.stringify({ review: { draft: 'stale' } }));
  await flushAsync();
  assert.deepEqual(reviewRequests().map(call => [call.init.method, JSON.parse(call.init.body)]), [
    ['POST', { sessionId: 'session/a', id: 'old/patch' }],
    ['POST', { sessionId: 'session/a', id: 'new+patch' }],
  ]);
  assert.equal(insertions.length, 0);
  const preview = view().nodes.find(([tag, props]) => tag === 'textarea' && props['aria-label'] === '审查草稿正文');
  assert.equal(preview[1].value, prepared.draft);
  assert.equal(preview[1].readOnly, true);
  assert.ok(view().texts.includes('42 字符'));
  assert.ok(view().texts.includes(' · 补丁不完整'));
  assert.ok(view().texts.includes('回合涉及并发修改，部分改动归属不确定。'));
  assert.ok(view().texts.includes('回合记录不完整，可能还有未记录的改动。'));
  click('加入输入框');
  assert.ok(view().texts.includes('输入框当前无法插入，请稍后重试。'));
  click('加入输入框');
  assert.equal(button('团队改动')[1]['aria-expanded'], false);
  assert.deepEqual(insertions, Array(2).fill(['\n\n' + prepared.draft + '\n\n', { start: 7, end: 7, draftRev: 4 }]));
  assert.equal(calls.filter(call => call.init.method === 'POST').length, 2);
});

test('change review selects up to eight text patches in a saved turn and previews its scope', async () => {
  const runtime = hookRuntime();
  const files = Array.from({ length: 9 }, (_, index) => ({ id: 'text-' + index, path: 'text-' + index + '.js', status: 'modified' }));
  const pending = Promise.withResolvers();
  const insertions = [];
  const { probe, calls } = probeClient(runtime.hooks, { respond(url) {
    if (url.endsWith('/turn-changes/review')) return pending.promise;
    if (url.includes('/turn-changes/patch')) return JSON.stringify({ patch: '+change' });
    return JSON.stringify({ turns: [
      { id: 'one', turn: 1, files: [...files, { id: 'bin', path: 'asset.bin', binary: true, status: 'modified' }] },
      { id: 'two', turn: 2, files: [{ id: 'other', path: 'other.js', status: 'modified' }] },
    ] });
  } });
  runtime.mount(probe.TurnChangesAction, { sessionId: 'session/a', inputActions: {
    captureInsertion: () => ({ start: 1, end: 1, draftRev: 1 }),
    insertText: text => { insertions.push(text); return true; },
  } });
  const view = () => walkTree(runtime.tree, runtime.run);
  const button = label => view().nodes.find(node =>
    node[0] === 'button' && (node[1]['aria-label'] === label || textOfNode(node, runtime.run) === label));
  const click = label => button(label)[1].onClick();
  const checkboxes = () => view().nodes.filter(([tag, props]) => tag === 'input' && props.type === 'checkbox');
  const check = (index, checked) => checkboxes()[index][1].onChange({ target: { checked } });
  click('团队改动');
  await flushAsync();
  click('查看改动 text-0.js');
  await flushAsync();
  assert.ok(view().texts.includes('选择审查文件'));
  assert.equal(checkboxes().length, 9);
  assert.equal(checkboxes()[0][1].checked, true);
  check(0, false);
  assert.equal(button('准备审查')[1].disabled, true);
  for (let index = 0; index < 8; index++) check(index, true);
  assert.equal(checkboxes()[8][1].disabled, true);
  assert.ok(checkboxes().slice(0, 8).every(([, props]) => props.checked && !props.disabled));
  assert.equal(calls.some(call => call.init.method === 'POST'), false);
  click('准备审查');
  assert.ok(checkboxes().every(([, props]) => props.disabled));
  assert.deepEqual(JSON.parse(calls.find(call => call.url.endsWith('/turn-changes/review')).init.body),
    { sessionId: 'session/a', ids: files.slice(0, 8).map(file => file.id) });
  pending.resolve(JSON.stringify({ review: {
    paths: ['text-0.js', 'text-1.js'], draft: 'scoped draft', characters: 12, truncated: true,
    omitted: files.slice(2, 8).map(file => ({ path: file.path, reason: 'unavailable' })),
  } }));
  await flushAsync();
  const paths = view().nodes.find(([tag, props]) => tag === 'ul' && props['aria-label'] === '审查范围');
  assert.equal(textOfNode(paths, runtime.run), 'text-0.js text-1.js');
  assert.ok(view().texts.includes(' · 已略过 6 个文件'));
  const omitted = view().nodes.find(([tag, props]) => tag === 'ul' && props['aria-label'] === '已略过的文件');
  assert.match(textOfNode(omitted, runtime.run), /text-2\.js （补丁不可用）/);
  assert.ok(view().texts.includes(' · 补丁不完整'));
  assert.deepEqual(insertions, []);
  click('查看改动 other.js');
  await flushAsync();
  assert.equal(checkboxes().length, 0);
  assert.equal(button('加入输入框'), undefined);
  click('查看改动 text-5.js');
  await flushAsync();
  assert.deepEqual(checkboxes().map(([, props]) => props.checked), files.map((_, index) => index === 5));
});

test('Codex global preferences load on demand and bind edits to a named configuration revision', async () => {
  const runtime = hookRuntime();
  let reads = 0;
  let writes = 0;
  const { probe, calls } = probeClient(runtime.hooks, {
    respond(url, init) {
      if (init.method === 'PUT') {
        writes++;
        if (writes > 1) return {
          ok: false, status: 409, text: async () => JSON.stringify({ error: { message: '偏好已变化，请刷新。' } }),
        };
        return JSON.stringify({ ok: true, status: 'okOverridden' });
      }
      reads++;
      return JSON.stringify({ ok: true, revision: `revision-${reads}`, notes: ['Codex 原生说明'], fields: [
        { id: 'personality', label: 'Personality', description: 'Style', type: 'select', value: 'none',
          options: [{ value: 'none', label: 'Default' }, { value: 'friendly', label: 'Friendly' }] },
        { id: 'feature:example', label: '示例功能', description: '功能说明', type: 'toggle', value: false },
      ] });
    },
  });
  runtime.mount(probe.CodexGlobalPreferences, { connection: { id: 'named/a', name: '实验室' } });
  const view = () => walkTree(runtime.tree, runtime.run);
  const control = (tag, label) => view().nodes.find(([kind, props]) => kind === tag && props['aria-label'] === label)?.[1];
  assert.equal(calls.length, 0);
  const opener = () => control('button', 'Codex 全局偏好：实验室');
  opener().onClick();
  assert.equal(opener()['aria-expanded'], true);
  assert.ok(view().texts.includes('正在读取 Codex 偏好…'));
  await flushAsync();
  assert.match(calls[0].url, /\/codex\/preferences\?connectionId=named%2Fa$/);
  assert.ok(view().texts.includes('命名连接 · 实验室'));
  assert.ok(view().texts.includes('友好'));
  assert.ok(view().texts.includes('Codex 原生说明'));
  control('input', '筛选 Codex 功能').onChange({ target: { value: 'missing' } });
  assert.equal(control('input', '示例功能'), undefined);
  assert.ok(view().texts.includes('没有匹配的功能。'));
  assert.equal(control('select', '回复风格').value, 'none');
  control('input', '筛选 Codex 功能').onChange({ target: { value: 'EXAMPLE' } });
  assert.equal(control('input', '示例功能').checked, false);
  assert.equal(calls.length, 1);
  assert.equal(control('button', '保存回复风格').disabled, true);
  control('select', '回复风格').onChange({ target: { value: 'friendly' } });
  assert.equal(control('button', '保存回复风格').disabled, false);
  control('button', '保存回复风格').onClick();
  await flushAsync();
  assert.deepEqual(JSON.parse(calls[1].init.body), {
    id: 'personality', value: 'friendly', revision: 'revision-1', connectionId: 'named/a',
  });
  assert.equal(calls[2].url, calls[0].url);
  assert.equal(control('select', '回复风格').value, 'none');
  assert.ok(view().texts.includes('已保存为用户默认值。当前配置层覆盖了此值。'));
  control('input', '示例功能').onChange({ target: { checked: true } });
  control('button', '保存示例功能').onClick();
  await flushAsync();
  assert.deepEqual(JSON.parse(calls[3].init.body), {
    id: 'feature:example', value: true, revision: 'revision-2', connectionId: 'named/a',
  });
  assert.ok(view().texts.includes('偏好已变化，请刷新。'));
  assert.equal(control('input', '示例功能').disabled, true);
  view().nodes.find(([tag, , ...children]) => tag === 'button' && children.includes('刷新偏好'))[1].onClick();
  await flushAsync();
  assert.equal(control('input', '示例功能').disabled, false);
  assert.equal(control('input', '示例功能').checked, false);
});

test('provider settings attach default quota only to supported expanded rows', () => {
  const runtime = hookRuntime();
  const { probe, calls } = probeClient(runtime.hooks);
  const providers = ['claude', 'glm', 'deepseek', 'opencode', 'codex', 'pi'].map(id => ({ id, name: id, agent: id, models: [] }));
  runtime.mount(probe.ProvidersTab, { overview: { data: { providers, agents: [] } } });
  function expandedQuota() {
    const slots = [];
    let preferences = 0;
    const run = (component, props) => {
      if (component === probe.ProviderQuota) slots.push(props.provider.id);
      if (component === probe.CodexGlobalPreferences) preferences++;
      return null;
    };
    const buttons = walkTree(runtime.tree, run).nodes.filter(node => classesOfNode(node).includes('ah-provider-head'));
    return { slots, buttons, preferences };
  }
  assert.deepEqual(expandedQuota().slots, []);
  for (const [index, row] of providers.entries()) {
    expandedQuota().buttons[index][1].onClick();
    assert.deepEqual(expandedQuota().slots, index < 4 ? [row.id] : []);
    assert.equal(expandedQuota().preferences, row.id === 'codex' ? 1 : 0);
  }
  assert.deepEqual(calls, []);
});

test('provider quota reads a default snapshot and refreshes only that provider', async () => {
  const runtime = hookRuntime();
  const pending = Promise.withResolvers();
  const resetsAt = 1990000000000;
  const checkedAt = 1980000000000;
  const { probe, calls } = probeClient(runtime.hooks, { respond(url) {
    if (url.endsWith('/usage/refresh')) return pending.promise;
    const claude = { provider: 'claude', status: 'ready', checkedAt, stale: true, message: 'Service temporarily unavailable.',
      windows: [{ label: '5 hours', usedPercent: 24.44, resetsAt }, { label: 'Unreported', usedPercent: null }] };
    return JSON.stringify({ usage: { providers: { claude, deepseek: { provider: 'deepseek', status: 'ready', message: 'Balance 5.00 CNY.' } } } });
  } });
  runtime.mount(probe.ProviderQuota, { provider: { id: 'claude', name: 'Claude Code' } });
  await flushAsync();
  const view = () => walkTree(runtime.tree, runtime.run);
  assert.match(calls[0].url, /\/usage$/);
  assert.equal(calls[0].init.method, undefined);
  const rendered = view();
  assert.ok(rendered.texts.includes('默认订阅额度'));
  assert.ok(rendered.texts.includes('上次查询的额度'));
  assert.ok(rendered.texts.includes('Service temporarily unavailable.'));
  assert.equal(rendered.texts.includes('Balance 5.00 CNY.'), false);
  const meters = rendered.nodes.filter(([tag, props]) => tag === 'svg' && props.role === 'meter');
  assert.equal(meters.length, 1);
  assert.equal(meters[0][1]['aria-valuenow'], 75.6);
  assert.deepEqual(rendered.nodes.filter(([tag]) => tag === 'time').map(([, props]) => props.dateTime),
    [new Date(resetsAt).toISOString(), new Date(checkedAt).toISOString()]);

  const refresh = rendered.nodes.find(([tag, props]) => tag === 'button' && props['aria-label'].startsWith('刷新'))[1];
  refresh.onClick();
  refresh.onClick();
  assert.equal(calls.length, 2);
  assert.match(calls[1].url, /\/usage\/refresh$/);
  assert.equal(calls[1].init.method, 'POST');
  assert.deepEqual(JSON.parse(calls[1].init.body), { providers: ['claude'], force: true });
  pending.resolve(JSON.stringify({ usage: { providers: { claude: { provider: 'claude', status: 'unavailable', checkedAt,
    windows: [], message: 'This account has no subscription.' } } } }));
  await flushAsync();
  assert.ok(view().texts.includes('This account has no subscription.'));
  assert.equal(view().nodes.some(([, props]) => props?.role === 'meter'), false);
});

test('DeepSeek shows the default API balance without an invented quota window', async () => {
  const runtime = hookRuntime();
  const { probe } = probeClient(runtime.hooks, { respond: () => JSON.stringify({ usage: { providers: { deepseek: {
    provider: 'deepseek', status: 'ready', windows: [], message: 'Balance 37.42 CNY.', checkedAt: 1980000000000,
  } } } }) });
  runtime.mount(probe.ProviderQuota, { provider: { id: 'deepseek', name: 'DeepSeek' } });
  await flushAsync();
  const view = walkTree(runtime.tree, runtime.run);
  assert.ok(view.texts.includes('默认 API 余额'));
  assert.ok(view.texts.includes('37.42 CNY'));
  assert.equal(view.nodes.some(([, props]) => props?.role === 'meter'), false);
});

test('MiniMax shows its Token Plan windows and reset times', async () => {
  const runtime = hookRuntime();
  const resetsAt = 1990000000000;
  const checkedAt = 1980000000000;
  const { probe } = probeClient(runtime.hooks, { respond: () => JSON.stringify({ usage: { providers: { minimax: {
    provider: 'minimax', status: 'ready', source: 'MiniMax Coding Plan usage API', checkedAt,
    windows: [{ key: 'fiveHour', label: '5 hours', usedPercent: 25, resetsAt }],
  } } } }) });
  runtime.mount(probe.ProviderQuota, { provider: { id: 'minimax', name: 'MiniMax Code' } });
  await flushAsync();
  const view = walkTree(runtime.tree, runtime.run);
  assert.ok(view.texts.includes('默认 MiniMax Code 额度'));
  assert.ok(view.texts.includes('5 hours'));
  assert.ok(view.texts.includes('剩余 75%'));
  assert.match(textOfNode(runtime.tree, runtime.run), /重置/);
  const meter = view.nodes.find(([tag, props]) => tag === 'svg' && props.role === 'meter');
  assert.equal(meter[1]['aria-valuenow'], 75);
  assert.deepEqual(view.nodes.filter(([tag]) => tag === 'time').map(([, props]) => props.dateTime),
    [new Date(resetsAt).toISOString(), new Date(checkedAt).toISOString()]);
});

test('Claude named quota reads and refreshes only the displayed connection revision', async () => {
  const runtime = hookRuntime();
  const connection = { id: '47c77ef7-4c43-4bb8-974b-41024130b940', name: '北区 Claude', revision: 2 };
  const { probe, calls } = probeClient(runtime.hooks, { respond(url, init) {
    if (init.method === 'POST') {
      return { ok: false, status: 409, text: async () => JSON.stringify({ error: 'The connection changed.' }) };
    }
    const revision = connection.revision;
    return JSON.stringify({ connectionId: connection.id, revision, usage: {
      provider: 'claude', status: 'ready', windows: [{ label: '5 hours', usedPercent: 15 }],
    } });
  } });
  runtime.mount(probe.ProviderQuota, { provider: { id: 'claude', name: 'Claude Code' }, connection });
  await flushAsync();
  const view = () => walkTree(runtime.tree, runtime.run).nodes;
  assert.ok(calls[0].url.endsWith(`/usage/connection?connectionId=${connection.id}&revision=2`));
  assert.equal(view().find(([, props]) => props?.role === 'meter')[1]['aria-valuenow'], 85);
  const refresh = view().find(([tag, props]) => tag === 'button' && props['aria-label'] === '刷新 北区 Claude 的额度');
  refresh[1].onClick();
  await flushAsync();
  assert.ok(calls[1].url.endsWith('/usage/connection/refresh'));
  assert.equal(calls[1].init.method, 'POST');
  assert.deepEqual(JSON.parse(calls[1].init.body), { connectionId: connection.id, revision: 2 });
  assert.equal(view().some(([, props]) => props?.role === 'meter'), false);
});

test('Codex account quota confirms the specific account, prevents duplicate use and renders returned windows', async () => {
  const pending = Promise.withResolvers();
  const quota = (remainingPercent, resetCredits, canReset) => ({ quota: { resetCredits, canReset, confirmation: 'confirm-' + resetCredits, windows: [
    { label: '5 小时', remainingPercent, resetsAt: 1987654321000 }, { label: '每周', remainingPercent: null, resetsAt: null },
  ] } });
  function mount(id, label, balance) {
    const runtime = hookRuntime();
    const { calls, probe } = probeClient(runtime.hooks, { respond(url, init) {
      if (init.method === 'POST') return pending.promise;
      return JSON.stringify(quota(12, balance, true));
    } });
    runtime.mount(probe.CodexAccountQuota, { account: { id, label, signedIn: true } });
    const view = () => walkTree(runtime.tree, runtime.run);
    return { calls, view, button: label => view().nodes.find(([tag, , text]) => tag === 'button' && text === label) };
  }
  const a = mount('first/a', '甲账号', 2), b = mount('second+b', '乙账号', 0);
  await flushAsync();
  assert.match(a.calls[0].url, /quota\?id=first%2Fa$/);
  assert.match(b.calls[0].url, /quota\?id=second%2Bb$/);
  assert.equal(b.button('使用重置卡'), undefined);
  assert.ok(a.view().texts.includes('剩余 12%'));
  const meters = () => a.view().nodes.filter(([tag, props]) => tag === 'svg' && props.role === 'meter');
  const fills = () => a.view().nodes.filter(([tag, props]) => tag === 'rect' && props.className === 'ah-quota-meter-fill');
  assert.equal(meters().length, 1, 'the unknown weekly allowance has no numeric meter');
  assert.equal(meters()[0][1]['aria-valuenow'], 12);
  assert.equal(fills()[0][1].width, 12);
  assert.equal(a.view().nodes.filter(node => classesOfNode(node).includes('ah-quota-unknown')).length, 1);
  assert.equal(a.view().nodes.find(([tag]) => tag === 'time')[1].dateTime, new Date(1987654321000).toISOString());
  assert.ok(a.view().texts.includes('重置时间未知'));
  a.button('使用重置卡')[1].onClick();
  assert.ok(a.view().texts.includes('为「甲账号」使用 1 张重置卡？'));
  a.button('取消')[1].onClick();
  assert.equal(a.calls.length, 1);
  a.button('使用重置卡')[1].onClick();
  const confirm = a.button('确认使用')[1].onClick;
  confirm(); confirm();
  assert.equal(a.calls.length, 2);
  assert.equal(b.calls.length, 1);
  assert.deepEqual(JSON.parse(a.calls[1].init.body), { id: 'first/a', confirmation: 'confirm-2' });
  assert.match(a.calls[1].url, /reset-card$/);
  pending.resolve(JSON.stringify(quota(100, 1, false)));
  await flushAsync();
  assert.ok(a.view().texts.includes('重置卡 1 张'));
  assert.ok(a.view().texts.includes('剩余 100%'));
  assert.equal(fills()[0][1].width, 100);
  assert.equal(a.button('使用重置卡'), undefined);
  assert.ok(b.view().texts.includes('重置卡 0 张'));
});

test('a failed Codex card use permits a read-only quota refresh before another confirmation', async () => {
  const runtime = hookRuntime();
  let reads = 0;
  const { calls, probe } = probeClient(runtime.hooks, { respond(url, init) {
    if (init.method === 'POST') return JSON.stringify({ ok: false, error: 'quota unavailable' });
    reads++;
    return JSON.stringify({ quota: { windows: [], resetCredits: reads === 1 ? 1 : null,
      canReset: reads === 1, confirmation: reads === 1 ? 'fresh' : null, message: reads === 1 ? undefined : '服务未返回卡数' } });
  } });
  runtime.mount(probe.CodexAccountQuota, { account: { id: 'named', label: '乙', signedIn: true } });
  const view = () => walkTree(runtime.tree, runtime.run);
  const button = label => view().nodes.find(([tag, , text]) => tag === 'button' && text === label);
  await flushAsync();
  button('使用重置卡')[1].onClick();
  button('确认使用')[1].onClick();
  await flushAsync();
  assert.ok(view().texts.includes('quota unavailable'));
  assert.equal(button('使用重置卡'), undefined);
  button('刷新额度')[1].onClick();
  await flushAsync();
  assert.equal(calls.filter(c => c.init.method === 'POST').length, 1);
  assert.ok(view().texts.includes('重置卡数量未知'));
  assert.ok(view().texts.includes('服务未返回卡数'));
});


test('Codex reset outcomes retain the authoritative message when the post-reset quota is unavailable', async () => {
  for (const [outcome, message] of [['reset', '已使用一张重置卡。'], ['nothingToReset', '当前无需重置。'],
    ['noCredit', '没有重置卡。'], ['alreadyRedeemed', '此请求先前已完成。']]) {
    const runtime = hookRuntime();
    const result = { outcome, message, quota: { windows: [], resetCredits: null, canReset: false,
      message: message + ' 最新额度暂时无法读取，请刷新。' } };
    const { probe } = probeClient(runtime.hooks, { respond(url, init) {
      return JSON.stringify(init.method === 'POST' ? result
        : { quota: { windows: [], resetCredits: 1, canReset: true, confirmation: 'selected-account-ticket' } });
    } });
    runtime.mount(probe.CodexAccountQuota, { account: { id: 'isolated', signedIn: true } });
    await flushAsync();
    const view = () => walkTree(runtime.tree, runtime.run);
    const button = label => view().nodes.find(([tag, , text]) => tag === 'button' && text === label);
    button('使用重置卡')[1].onClick();
    button('确认使用')[1].onClick();
    await flushAsync();
    assert.ok(view().texts.includes(result.quota.message));
    assert.equal(view().texts.join(' ').split(message).length, 2);
    assert.equal(button('使用重置卡'), undefined);
    assert.equal(button('刷新额度')[1].disabled, false);
  }
});


test('project moodboards scopes requests to the session, keeps newer selections and confirms deletion', async () => {
  const runtime = hookRuntime(), late = Promise.withResolvers();
  const one = { id: 'first', name: 'A', imageCount: 0, images: [] };
  const two = { id: 'second', name: 'B', imageCount: 1, images: [{ id: 'img', name: 'shot.png', caption: '' }] };
  let delay = false, removed = false;
  const { calls, probe } = probeClient(runtime.hooks, { respond(url, init) {
    const query = new URL(url, 'https://local.invalid').searchParams;
    if (init.method === 'POST') {
      const body = JSON.parse(init.body);
      if (body.action === 'delete') removed = true;
      return JSON.stringify({ boards: body.action === 'attach' ? [two] : [] });
    }
    if (query.get('action') === 'attachments') return '{"boards":[]}';
    if (query.get('action') === 'list') return JSON.stringify({ boards: removed ? [one] : [one, two] });
    if (query.get('action') === 'image') return '{"dataUrl":"data:image/png;base64,eA=="}';
    if (delay && query.get('boardId') === 'first') return late.promise;
    return JSON.stringify({ board: query.get('boardId') === 'first' ? one : two });
  } });
  runtime.mount(probe.MoodboardsAction, { sessionId: 'project/chat' });
  const view = () => walkTree(runtime.tree, runtime.run);
  const button = label => view().nodes.find(([tag, props, text]) => tag === 'button' && (text === label || props['aria-label'] === label));
  button('参考图板')[1].onClick();
  await flushAsync();
  delay = true;
  button('A')[1].onClick();
  button('B')[1].onClick();
  await flushAsync();
  late.resolve(JSON.stringify({ board: one }));
  await flushAsync();
  assert.ok(button('预览 shot.png'));
  const canvas = view().nodes.find(node => node[1]?.['aria-label'] === '参考图片');
  canvas[1].onDrop({ preventDefault() {}, stopPropagation() {}, dataTransfer: { files: [{ name: 'x.gif', type: 'image/gif', size: 3 }] } });
  assert.ok(view().texts.some(text => text.includes('每次最多添加 8 张')));
  button('附加到下一条消息')[1].onClick();
  await flushAsync();
  assert.ok(button('取消附加 B'));
  button('取消附加 B')[1].onClick();
  await flushAsync();
  button('删除图板')[1].onClick();
  button('保留图板')[1].onClick();
  assert.equal(removed, false);
  button('删除图板')[1].onClick();
  button('确认删除')[1].onClick();
  await flushAsync();
  assert.equal(removed, true);
  const mutations = calls.filter(call => call.init.method === 'POST').map(call => JSON.parse(call.init.body));
  assert.deepEqual(mutations.map(m => m.action), ['attach', 'detach', 'delete']);
  assert.ok(mutations.every(m => m.sessionId === 'project/chat' && m.boardId === 'second'));
});

test('usage cost trend preserves price coverage and stacks frameworks in day and week buckets', () => {
  const { probe } = probeClient(hookRuntime().hooks);
  const today = '2026-11-27';
  const row = (date, provider, estimatedUsd, pricedRequests, reportedTurns) => ({
    date, provider, estimatedUsd, pricedRequests, reportedTurns,
  });
  const rows = [
    row('2025-11-27', 'codex', 20, 1, 1),
    row('2025-11-28', 'codex', 5, 1, 1),
    row('2026-11-20', 'codex', 1, 1, 1),
    row('2026-11-21', 'claude', 0, 1, 1),
    row('2026-11-23', 'codex', null, 0, 2),
    { date: '2026-11-24', provider: 'pi', turns: 3 },
    row(today, 'codex', 0.75, 1, 2),
    row(today, 'claude', 0.25, 1, 1),
    row(today, 'codex', 0.5, 1, 1),
    row('2026-11-28', 'codex', 20, 1, 1),
    row('2026-11-31', 'codex', 20, 1, 1),
  ];
  const weekly = plain(probe.activityCostTrend(rows, today, 7));
  assert.equal(weekly.length, 7);
  assert.deepEqual(weekly[0], {
    start: '2026-11-21', end: '2026-11-21', estimatedUsd: 0, pricedRequests: 1, reportedTurns: 1,
    segments: [{ provider: 'claude', estimatedUsd: 0 }],
  });
  assert.equal(weekly[2].estimatedUsd, null);
  assert.equal(weekly[2].reportedTurns, 2);
  assert.equal(weekly[3].estimatedUsd, null);
  assert.equal(weekly[3].reportedTurns, 0);
  assert.deepEqual(weekly.at(-1), {
    start: today, end: today, estimatedUsd: 1.5, pricedRequests: 3, reportedTurns: 4,
    segments: [{ provider: 'claude', estimatedUsd: 0.25 }, { provider: 'codex', estimatedUsd: 1.25 }],
  });
  const monthly = probe.activityCostTrend(rows, today, 30);
  assert.equal(monthly.length, 30);
  assert.equal(monthly[0].start, '2026-10-29');
  assert.equal(monthly.find(bucket => bucket.start === '2026-11-20').estimatedUsd, 1);
  const yearly = probe.activityCostTrend(rows, today, 365);
  assert.equal(yearly.length, 53);
  assert.equal(yearly[0].start, '2025-11-28');
  assert.equal(yearly[0].end, '2025-11-28');
  assert.equal(yearly[0].estimatedUsd, 5);
  assert.equal(yearly.at(-1).start, '2026-11-21');
  assert.equal(yearly.at(-1).end, today);
  assert.deepEqual([yearly.at(-1).estimatedUsd, yearly.at(-1).pricedRequests, yearly.at(-1).reportedTurns], [1.5, 4, 7]);
  assert.equal(probe.activityCostTrend(rows, '2026-11-31', 7).length, 0);
});

test('session comparison restores a bounded selection and mirrors only visible message text', () => {
  const { probe, storage } = probeClient(fakeReact());
  const storageKey = 'agent-hub.session-comparison.v1';
  storage.set(storageKey, JSON.stringify(['first', {}, 'second', 'first', 'third', 'fourth', 'fifth', 'sixth', 'seventh']));
  const selection = probe.createComparisonSelection();
  assert.deepEqual(plain(selection.getSnapshot()), ['first', 'second', 'third', 'fourth', 'fifth', 'sixth']);
  const order = ['system', 'hidden', 'user', 'approval', 'steering', 'assistant'];
  const input = text => ({ content: [{ type: 'text', text }] });
  const byKey = {
    system: { kind: 'system-prompt', visibility: 'visible', data: input('system content') },
    hidden: { kind: 'user', visibility: 'hidden', data: input('hidden content') },
    user: { kind: 'user', visibility: 'visible', data: input('shown input') },
    approval: { kind: 'tool', visibility: 'visible', data: input('tool arguments') },
    steering: { kind: 'steering', visibility: 'visible', data: input('shown follow-up') },
    assistant: { kind: 'assistant-step', visibility: 'visible', data: { blocks: [
      { kind: 'reasoning', text: 'private reasoning' }, { kind: 'text', text: 'shown reply' },
      { kind: 'tool-call', name: 'tool', argsRaw: 'private tool input' },
    ] } },
  };
  assert.deepEqual(plain(probe.comparisonMessages({ order, nodes: { get: key => byKey[key] } })), [
    { key: 'user', human: true, text: 'shown input' },
    { key: 'steering', human: true, text: 'shown follow-up' },
    { key: 'assistant', human: false, text: 'shown reply' },
  ]);
});

test('active sessions group native interactions and navigate without querying the plugin', () => {
  const runtime = hookRuntime();
  const { api, calls } = probeClient(runtime.hooks);
  const registrations = [];
  const opened = [];
  api.apply({
    slots: {
      inject: (_name, register) => register(),
      register(options, component) {
        registrations.push({ options, component });
        return () => {};
      },
    },
    inject(names, setup) {
      if (names.length === 1 && names[0] === 'uiWorkspace') {
        setup({ uiWorkspace: { openSession: id => opened.push(id) }, effect: mount => mount() });
      }
    },
  });
  const { options, component } = registrations.find(({ options }) => options.id === 'agent-hub-active-sessions');
  assert.equal(options.name, 'shell.overlay');
  const sessions = {
    ids: ['running', 'review', 'approval', 'question', 'idle', 'archived'],
    byId: {
      running: { id: 'running', title: '处理文件', cwd: 'C:\\work\\示例', running: true, retainedBy: { mainView: 1 } },
      review: { id: 'review', title: '检查方案' },
      approval: { id: 'approval', title: '执行命令', running: true },
      question: { id: 'question', displayTitle: '确认选项' },
      idle: { id: 'idle', title: '已结束' },
      archived: { id: 'archived', title: '已归档', running: true },
      'archived-child': { id: 'archived-child', parentId: 'archived', running: true },
    },
    projectionsBySession: {
      running: { values: { modelSelection: { lastUsed: { model: 'gpt-5.4' }, next: { model: 'not-running-model' } } } },
    },
  };
  const statuses = new Map([
    ['approval', { running: true, pendingInteraction: { kind: 'approval' } }],
    ['review', { pendingInteraction: { kind: 'plan-review' } }],
    ['question', { pendingInteraction: { kind: 'question' } }],
  ]);
  const workspaces = { items: [{ title: '桌面项目', sessionIds: ['question'] }], archivedSessionIds: ['archived'] };
  runtime.mount(component, {
    ...options.inject(),
    useSessions: select => select(sessions),
    useSessionStatus: select => select(statuses),
    useWorkspaces: select => select(workspaces),
  });
  const view = () => walkTree(runtime.tree, runtime.run);
  const button = label => view().nodes.find(([tag, props]) => tag === 'button' && props['aria-label'] === label)[1];
  assert.equal(button('智能体活动')['data-attention'], true);
  let restored = 0;
  button('智能体活动').ref.current = { focus() { restored++; } };
  button('智能体活动').onClick();
  const dialog = () => view().nodes.find(node => node[1]?.id === 'ah-active-sessions-panel');
  const rows = () => view().nodes.map(node => node[1]).filter(props => props?.['data-session-id']);
  assert.deepEqual(rows().map(props => props['data-session-id']), ['approval', 'review', 'question', 'running']);
  assert.equal(rows()[3]['aria-current'], true);
  assert.ok(view().texts.includes('示例 · gpt-5.4'));
  assert.ok(view().texts.includes('桌面项目'));
  assert.ok(!view().texts.includes('not-running-model'));
  let focused = '';
  const first = { matches: () => true, focus() { focused = 'first'; } };
  const last = { focus() { focused = 'last'; } };
  dialog()[1].onKeyDown({ key: 'End', target: first, currentTarget: { querySelectorAll: () => [first, last] },
    preventDefault() {}, stopPropagation() {} });
  assert.equal(focused, 'last');
  dialog()[1].onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(restored, 1);
  assert.equal(dialog(), undefined);
  button('智能体活动').onClick();
  rows()[2].onClick();
  assert.deepEqual(opened, ['question']);
  assert.equal(dialog(), undefined);
  statuses.clear();
  sessions.byId.running.running = false;
  sessions.byId.approval.running = false;
  button('智能体活动').onClick();
  assert.ok(view().texts.includes('当前没有运行中或等待处理的会话。'));
  assert.equal(button('智能体活动')['data-busy'], false);
  assert.equal(calls.length, 0);
});

test('CLI skill inventory groups sources, filters locally and follows the Files toolbar session', async () => {
  const runtime = hookRuntime();
  const stale = Promise.withResolvers();
  let retryAttempts = 0;
  const result = JSON.stringify({
    harnesses: [{ id: 'codex', name: 'Codex' }, { id: 'pi', name: 'Pi' }],
    skills: [
      { name: 'review', sources: [
        { harness: 'codex', scope: 'project', location: '.agents/skills/review' },
        { harness: 'pi', scope: 'user', location: '~/.pi/agent/skills/review', connection: 'Pi 团队连接' },
      ] },
      { name: 'tidy', sources: [{ harness: 'codex', scope: 'project', location: '.agents/skills/tidy' }] },
    ],
    truncated: true,
    integrations: {
      harnesses: [{ id: 'codex', name: 'Codex' }, { id: 'claude', name: 'Claude Code' }],
      entries: [
        { name: 'search', kind: 'mcp', sources: [{ harness: 'codex', scope: 'user', location: 'CODEX_HOME/config.toml', connection: 'Codex 私有配置' }] },
        { name: 'PreToolUse', kind: 'hook', sources: [{ harness: 'claude', scope: 'project', location: '.claude/settings.json' }] },
      ],
    },
  });
  const { api, calls } = probeClient(runtime.hooks, { respond(url) {
    const sessionId = new URL(url, 'http://fixture').searchParams.get('sessionId');
    if (url.includes('/skill-inventory/commands?')) return JSON.stringify({
      harnesses: [
        { id: 'codex', name: 'Codex', status: 'ready', connection: 'Codex 私有配置' },
        { id: 'pi', name: 'Pi', status: 'ready' },
        { id: 'claude', name: 'Claude Code', status: 'pending' },
      ],
      rows: [
        { name: '/review', states: { codex: 'native' } },
        { name: '/tidy', states: { pi: 'discovered' } },
      ],
    });
    if (sessionId === 'project:old') return stale.promise;
    if (sessionId === 'project:retry' && ++retryAttempts === 1) {
      return JSON.stringify({ ok: false, error: { message: '无法读取技能目录。' } });
    }
    return result;
  } });
  let slot;
  api.apply({ slots: {
    inject(_name, register) { return register(); },
    register(definition, component) {
      if (definition.id === 'agent-hub-skill-inventory') slot = { definition, component };
      return () => {};
    },
  } });
  assert.equal(slot.definition.name, 'sidebar.right.tab.files.actions');
  const view = () => walkTree(runtime.tree, runtime.run);
  const node = (tag, label) => view().nodes.find(([name, props]) => name === tag && props['aria-label'] === label)?.[1];
  const trigger = () => node('button', 'CLI 技能总览');
  runtime.mount(slot.component, slot.definition.inject('project:old'));
  assert.equal(calls.length, 0);
  trigger().onClick();
  assert.ok(view().texts.includes('正在读取 CLI 技能…'));
  runtime.unmount();
  assert.equal(calls[0].init.signal.aborted, true);

  const props = slot.definition.inject('project:current');
  assert.equal(props.key, 'project:current');
  runtime.mount(slot.component, props);
  trigger().onClick();
  assert.match(calls[1].url, /\/skill-inventory\?sessionId=project%3Acurrent$/);
  assert.equal(calls[1].init.method, 'GET');
  await flushAsync();
  stale.resolve(JSON.stringify({
    harnesses: [{ id: 'codex', name: 'Codex' }],
    skills: [{ name: 'stale', sources: [{ harness: 'codex', scope: 'project', location: '.agents/skills/stale' }] }],
  }));
  await flushAsync();
  assert.equal(view().texts.includes('stale'), false);
  assert.equal(view().texts.filter(text => text === 'review').length, 1);
  assert.ok(view().texts.includes('.agents/skills/review'));
  assert.ok(view().texts.includes('~/.pi/agent/skills/review'));
  assert.ok(view().texts.includes('Pi 团队连接'));
  assert.ok(view().texts.includes('项目'));
  assert.ok(view().texts.includes('用户'));
  assert.ok(view().texts.includes('2 项技能 扫描已达到上限，结果可能不完整。'));
  node('select', '按 CLI 筛选').onChange({ target: { value: 'pi' } });
  assert.ok(view().texts.includes('review'));
  assert.equal(view().texts.includes('.agents/skills/review'), false);
  assert.equal(view().texts.includes('tidy'), false);
  node('input', '筛选技能').onChange({ target: { value: 'tidy' } });
  assert.match(view().texts.join(' '), /没有符合筛选条件的技能/);
  node('input', '筛选技能').onChange({ target: { value: '' } });
  node('select', '查看内容').onChange({ target: { value: 'integrations' } });
  assert.ok(node('table', 'CLI 配置及其来源'));
  assert.ok(view().texts.includes('Codex 私有配置'));
  assert.ok(view().texts.includes('PreToolUse'));
  assert.equal(view().texts.includes('review'), false);
  node('select', '按 CLI 筛选').onChange({ target: { value: 'codex' } });
  assert.ok(view().texts.includes('search'));
  assert.equal(view().texts.includes('PreToolUse'), false);
  assert.equal(calls.length, 2);

  node('select', '查看内容').onChange({ target: { value: 'commands' } });
  assert.ok(view().texts.includes('正在读取 CLI 命令目录…'));
  assert.match(calls[2].url, /\/skill-inventory\/commands\?sessionId=project%3Acurrent$/);
  await flushAsync();
  assert.ok(node('table', 'CLI 命令矩阵'));
  const states = view().nodes.filter(([name]) => name === 'td').map(([, props]) => props['data-state']);
  assert.deepEqual(states, ['native', 'missing', 'pending', 'missing', 'discovered', 'pending']);
  assert.ok(view().texts.includes('Codex 私有配置'));
  node('input', '筛选命令').onChange({ target: { value: 'tidy' } });
  assert.ok(view().texts.includes('/tidy'));
  assert.equal(view().texts.includes('/review'), false);
  assert.equal(calls.length, 3);

  let restored = false;
  trigger().ref.current = { focus() { restored = true; } };
  node('section', 'CLI 技能总览').onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(restored, true);
  assert.equal(node('section', 'CLI 技能总览'), undefined);

  runtime.unmount();
  runtime.mount(slot.component, slot.definition.inject('project:retry'));
  trigger().onClick();
  await flushAsync();
  assert.ok(view().texts.includes('无法读取技能目录。'));
  let filterFocused = false;
  node('input', '筛选技能').ref.current = { focus() { filterFocused = true; } };
  const retry = view().nodes.find(item => item[0] === 'button' && textOfNode(item, runtime.run) === '重试');
  retry[1].onClick();
  await flushAsync();
  assert.equal(filterFocused, true);
  assert.equal(retryAttempts, 2);
  assert.ok(view().texts.includes('review'));
});

test('CLI skill comparison reads all sources on demand and cancels stale comparisons', async () => {
  const runtime = hookRuntime();
  const sources = [
    { harness: 'codex', scope: 'project', location: '.agents/skills/review/SKILL.md' },
    { harness: 'codex', scope: 'user', location: 'CODEX_HOME/skills/review/SKILL.md', connection: 'Codex 备用' },
    { harness: 'pi', scope: 'user', location: '~/.pi/agent/skills/review/SKILL.md' },
  ];
  const harnesses = [{ id: 'codex', name: 'Codex' }, { id: 'pi', name: 'Pi' }];
  const pending = Promise.withResolvers();
  let comparisons = 0;
  const { api, calls } = probeClient(runtime.hooks, { respond(url) {
    if (!url.includes('/skill-inventory/compare?')) return JSON.stringify({
      harnesses, integrations: { harnesses: [], entries: [] }, skills: [{ name: 'review', sources }],
    });
    switch (++comparisons) {
      case 1:
        return JSON.stringify({ name: 'review', sources: sources.map((source, index) => ({ ...source, group: index + 1 })) });
      case 2:
        return JSON.stringify({ name: 'review', truncated: true, sources: [
          { ...sources[0], group: 1 }, { ...sources[1], group: null }, { ...sources[2], group: 1 },
        ] });
      case 3:
        return JSON.stringify({ name: 'review', sources: sources.map(source => ({ ...source, group: 1 })) });
      case 4:
        return JSON.stringify({ ok: false, error: { message: '比对失败，请重试。' } });
      default:
        return pending.promise;
    }
  } });
  let slot;
  api.apply({ slots: {
    inject(_name, register) { return register(); },
    register(definition, component) {
      if (definition.id === 'agent-hub-skill-inventory') slot = { definition, component };
      return () => {};
    },
  } });
  const view = () => walkTree(runtime.tree, runtime.run);
  const node = (tag, label) => view().nodes.find(([name, props]) => name === tag && props['aria-label'] === label)?.[1];
  const compare = () => node('button', '比对 review 内容');
  runtime.mount(slot.component, slot.definition.inject('project:current'));
  node('button', 'CLI 技能总览').onClick();
  await flushAsync();
  assert.equal(comparisons, 0);
  node('select', '按 CLI 筛选').onChange({ target: { value: 'pi' } });
  let combinationHandled = false;
  compare().onKeyDown({ key: 'Enter', preventDefault() { combinationHandled = true; }, stopPropagation() {} });
  assert.equal(combinationHandled, true);
  assert.equal(compare()['aria-disabled'], true);
  assert.ok(view().texts.includes('正在读取技能文件…'));
  assert.match(calls[1].url, /\/skill-inventory\/compare\?sessionId=project%3Acurrent&name=review$/);
  await flushAsync();
  assert.ok(view().texts.includes('内容不同'));
  assert.ok(view().texts.includes('内容组 3'));
  assert.equal(view().texts.includes('内容组 1'), false);
  node('select', '按 CLI 筛选').onChange({ target: { value: '' } });
  compare().onClick();
  await flushAsync();
  assert.ok(view().texts.includes('比对结果不完整'));
  assert.ok(view().texts.includes('无法比对'));
  assert.equal(view().texts.includes('内容组 1'), false);
  compare().onClick();
  await flushAsync();
  assert.ok(view().texts.includes('内容一致'));
  assert.equal(view().texts.includes('内容组 1'), false);
  compare().onClick();
  await flushAsync();
  assert.ok(view().texts.includes('比对失败，请重试。'));
  compare().onClick();
  compare().onClick();
  assert.equal(comparisons, 5);
  const pendingCall = calls.at(-1);
  node('select', '查看内容').onChange({ target: { value: 'integrations' } });
  assert.equal(pendingCall.init.signal.aborted, true);
  node('select', '查看内容').onChange({ target: { value: 'skills' } });
  pending.resolve(JSON.stringify({ name: 'review', sources: [] }));
  await flushAsync();
  assert.equal(view().texts.includes('当前未找到技能来源'), false);
  assert.equal(compare()['aria-disabled'], false);
  runtime.unmount();
});

test('CLI rules preview the exact draft and require separate confirmation for writes and deactivation', async () => {
  const runtime = hookRuntime();
  const target = { id: 'codex-project', harness: 'codex', scope: 'project', location: 'AGENTS.md' };
  const blocked = Promise.withResolvers();
  const writes = [];
  const { api, calls } = probeClient(runtime.hooks, { respond(url, init) {
    if (!url.endsWith('/skills/rules')) return JSON.stringify({ harnesses: [], skills: [] });
    const input = JSON.parse(init.body);
    if (!input.name) return JSON.stringify({ rules: ['existing'], targets: [] });
    if (input.markdown === 'delayed') return blocked.promise;
    if (input.action) writes.push(input);
    const existing = input.name === 'existing' || writes.some(row => row.action === 'deploy');
    const active = existing && !writes.some(row => row.action === 'deactivate');
    const action = input.markdown && !active ? { action: 'deploy', token: 'deploy-plan' } : {};
    const removal = active ? { deactivation: { token: 'remove-plan' } } : {};
    return JSON.stringify({ name: input.name, rules: active ? ['existing', 'review'] : ['existing'],
      findings: input.markdown ? [{ rule: 'approvals', file: 'RULE.md', line: 1 }] : [],
      targets: [{ ...target, status: active ? 'active' : 'off', ...action, ...removal }],
    });
  } });
  let slot;
  api.apply({ slots: {
    inject(_name, register) { return register(); },
    register(definition, component) {
      if (definition.id === 'agent-hub-skill-inventory') slot = { definition, component };
      return () => {};
    },
  } });
  const view = () => walkTree(runtime.tree, runtime.run);
  const node = (tag, label) => view().nodes.find(([name, props]) => name === tag && props['aria-label'] === label)?.[1];
  const button = text => view().nodes.find(item => item[0] === 'button' && textOfNode(item, runtime.run) === text)?.[1];
  const press = (handler, key, currentTarget) => handler({ key, currentTarget, preventDefault() {}, stopPropagation() {} });
  const set = (tag, label, value) => node(tag, label).onChange({ target: { value } });
  const preview = () => view().nodes.find(([tag]) => tag === 'form')[1].onSubmit({ preventDefault() {} });
  const write = () => node('button', '预览部署规则到 Codex / 项目');
  const deactivate = () => node('button', '预览停用规则到 Codex / 项目');

  runtime.mount(slot.component, slot.definition.inject('project:rules'));
  node('button', 'CLI 技能总览').onClick();
  await flushAsync();
  assert.equal(calls.filter(call => call.url.endsWith('/skills/rules')).length, 0);
  set('select', '查看内容', 'rules');
  await flushAsync();
  assert.deepEqual(JSON.parse(calls.at(-1).init.body), { sessionId: 'project:rules' });
  assert.ok(view().texts.includes('existing'));
  set('input', '规则名称', 'review');
  set('textarea', '规则 Markdown', 'delayed');
  preview();
  const previous = calls.at(-1);
  const markdown = 'Keep exactly `<script>not markup</script>`.\n';
  set('textarea', '规则 Markdown', markdown);
  assert.equal(previous.init.signal.aborted, true);
  blocked.resolve(JSON.stringify({ rules: [], targets: [{ ...target, status: 'off', action: 'deploy', token: 'stale' }] }));
  await flushAsync();
  assert.equal(write(), undefined);
  preview();
  await flushAsync();
  assert.deepEqual(JSON.parse(calls.at(-1).init.body), { sessionId: 'project:rules', name: 'review', markdown });
  let focusRestored = false;
  const opener = { focus() { focusRestored = true; } };
  press(write().onKeyDown, 'Enter', opener);
  assert.equal(writes.length, 0);
  assert.ok(node('section', '确认部署规则'));
  assert.ok(view().texts.includes(markdown));
  assert.ok(view().texts.includes('RULE.md:1'));
  assert.equal(button('确认部署规则').disabled, true);
  const panel = view().nodes.find(item => classesOfNode(item).includes('ah-skill-deployment') && item[1].onKeyDown);
  press(panel[1].onKeyDown, 'Escape');
  assert.equal(focusRestored, true);
  assert.equal(node('section', '确认部署规则'), undefined);
  press(write().onKeyDown, ' ', opener);
  view().nodes.find(([tag, props]) => tag === 'input' && props.type === 'checkbox')[1]
    .onChange({ target: { checked: true } });
  button('确认部署规则').onClick();
  await flushAsync();
  assert.deepEqual(writes, [{ sessionId: 'project:rules', name: 'review', markdown, target: target.id,
    action: 'deploy', token: 'deploy-plan', acknowledge: true }]);
  assert.ok(view().texts.includes('已部署 review'));

  set('select', '已有规则', 'review');
  assert.equal(node('textarea', '规则 Markdown').value, '');
  preview();
  await flushAsync();
  press(deactivate().onKeyDown, 'Enter', opener);
  assert.equal(writes.length, 1);
  button('确认停用规则').onClick();
  await flushAsync();
  assert.deepEqual(writes.at(-1), { sessionId: 'project:rules', name: 'review', target: target.id,
    action: 'deactivate', token: 'remove-plan' });
  assert.ok(view().texts.includes('已停用 review'));
  runtime.unmount();
});

test('CLI skill deployment previews one selected source and refreshes after a changed target', async () => {
  const runtime = hookRuntime();
  const source = { id: 'src', harness: 'pi', scope: 'user', location: '~/.pi/agent/skills/review', connection: '团队 Pi' };
  const target = { id: 'target', harness: 'codex', scope: 'project', location: '.agents/skills/review', status: 'off', action: 'deploy' };
  const delayed = Promise.withResolvers();
  let writes = 0;
  const { api, calls } = probeClient(runtime.hooks, { respond(url, init) {
    if (!url.includes('/skill-inventory/deployment')) return JSON.stringify({
      harnesses: [{ id: 'pi', name: 'Pi' }, { id: 'codex', name: 'Codex' }],
      integrations: { harnesses: [], entries: [] },
      skills: [{ name: 'review', sources: [source] }, { name: 'slow', sources: [source] }],
    });
    const query = new URL(url, 'http://fixture').searchParams;
    const plan = {
      name: 'review', sources: [source], source: source.id, fileCount: 2,
      findings: [{ rule: 'secret', file: 'resources/notes.md', line: 4 }],
      targets: [{ ...target, token: writes ? 'fresh' : 'old' }],
    };
    if (init.method === 'POST') {
      writes += 1;
      if (writes === 1) return JSON.stringify({ ok: false, error: { message: '部署状态已变更，请重新预览。' } });
      return JSON.stringify({ ...plan, targets: [{ ...target, status: 'active', action: null, token: null }] });
    }
    if (query.get('name') === 'slow') return delayed.promise;
    if (query.get('name') === 'missing-skill') return JSON.stringify({
      name: 'missing-skill', sources: [], source: null, fileCount: null,
      targets: [{ ...target, location: '.agents/skills/missing-skill', status: 'missing', action: null }],
    });
    return JSON.stringify(plan);
  } });
  let slot;
  api.apply({ slots: {
    inject(_name, register) { return register(); },
    register(definition, component) {
      if (definition.id === 'agent-hub-skill-inventory') slot = { definition, component };
      return () => {};
    },
  } });
  const view = () => walkTree(runtime.tree, runtime.run);
  const node = (tag, label) => view().nodes.find(([name, props]) => name === tag && props['aria-label'] === label)?.[1];
  const button = text => view().nodes.find(item => item[0] === 'button' && textOfNode(item, runtime.run) === text)?.[1];
  const press = (handler, key, currentTarget) => handler({ key, currentTarget, preventDefault() {}, stopPropagation() {} });
  const choose = (label, value) => node('select', label).onChange({ target: { value } });
  const preview = () => node('button', '预览部署到 Codex / 项目');
  const acknowledge = () => view().nodes.find(([name, props]) => name === 'input' && props.type === 'checkbox')?.[1];
  runtime.mount(slot.component, slot.definition.inject('project:current'));
  node('button', 'CLI 技能总览').onClick();
  await flushAsync();
  choose('查看内容', 'deployment');
  assert.equal(calls.length, 1);
  choose('部署技能', 'review');
  await flushAsync();
  assert.equal(node('select', '部署来源').value, '');
  assert.equal(preview(), undefined);
  choose('部署来源', source.id);
  await flushAsync();
  assert.match(calls.at(-1).url, /\/skill-inventory\/deployment\?sessionId=project%3Acurrent&name=review&source=src$/);
  let previewFocused = false;
  const previewTarget = { focus() { previewFocused = true; } };
  press(preview().onKeyDown, 'Enter', previewTarget);
  assert.equal(writes, 0);
  assert.ok(view().texts.includes('Pi / 团队 Pi'));
  assert.ok(view().texts.includes('.agents/skills/review'));
  assert.ok(view().texts.includes('，2 个文件'));
  assert.ok(view().texts.includes('resources/notes.md:4'));
  assert.equal(button('确认部署').disabled, true);
  acknowledge().onChange({ target: { checked: true } });
  press(node('section', 'CLI 技能总览').onKeyDown, 'Escape');
  assert.equal(previewFocused, true);
  assert.equal(node('section', '确认部署'), undefined);
  press(preview().onKeyDown, ' ', previewTarget);
  assert.equal(acknowledge().checked, false);
  acknowledge().onChange({ target: { checked: true } });
  button('确认部署').onClick();
  button('正在写入…').onClick();
  await flushAsync();
  assert.equal(writes, 1);
  assert.equal(node('section', '确认部署'), undefined);
  assert.ok(view().texts.includes('部署状态已变更，请重新预览。'));
  press(preview().onKeyDown, 'Enter', previewTarget);
  assert.equal(acknowledge().checked, false);
  acknowledge().onChange({ target: { checked: true } });
  press(button('确认部署').onKeyDown, 'Enter');
  await flushAsync();
  const posts = calls.filter(call => call.init.method === 'POST').map(call => JSON.parse(call.init.body));
  assert.deepEqual(posts, ['old', 'fresh'].map(token => ({
    sessionId: 'project:current', name: 'review', source: source.id, target: target.id, token, acknowledge: true,
  })));
  assert.ok(view().texts.includes('已部署 review'));
  assert.ok(view().nodes.some(([, props]) => props?.['data-state'] === 'active'));
  assert.equal(preview(), undefined);

  choose('部署技能', 'slow');
  const staleRead = calls.at(-1);
  const search = () => node('input', '筛选技能');
  search().onChange({ target: { value: 'missing-skill' } });
  press(search().onKeyDown, 'Enter');
  await flushAsync();
  assert.equal(staleRead.init.signal.aborted, true);
  assert.equal(node('select', '部署技能').value, 'missing-skill');
  assert.ok(view().texts.includes('文件缺失'));
  assert.ok(view().texts.includes('当前没有可部署的来源。'));
  delayed.resolve(JSON.stringify({ name: 'slow', sources: [source], targets: [] }));
  await flushAsync();
  assert.equal(node('select', '部署技能').value, 'missing-skill');
  choose('查看内容', 'skills');
  assert.match(calls.at(-1).url, /\/skill-inventory\?sessionId=project%3Acurrent$/);
  runtime.unmount();
});

test('CLI skill deactivation confirms without a source and reports preserved files', async () => {
  const runtime = hookRuntime();
  const pending = Promise.withResolvers();
  const target = { id: 'managed-target', harness: 'claude', scope: 'project', location: '.claude/skills/review', status: 'drifted' };
  const { api, calls } = probeClient(runtime.hooks, { respond(url, init) {
    if (init.method === 'POST') return pending.promise;
    if (url.includes('/skill-inventory/deployment?')) return JSON.stringify({
      name: 'review', sources: [], source: null, fileCount: null,
      targets: [{ ...target, deactivation: { token: 'plan-token', removeCount: 1, keepCount: 1 } }],
    });
    return JSON.stringify({ harnesses: [{ id: 'claude', name: 'Claude Code' }], skills: [{ name: 'review', sources: [] }] });
  } });
  let slot;
  api.apply({ slots: {
    inject(_name, register) { return register(); },
    register(definition, component) {
      if (definition.id === 'agent-hub-skill-inventory') slot = { definition, component };
      return () => {};
    },
  } });
  const view = () => walkTree(runtime.tree, runtime.run);
  const node = (tag, label) => view().nodes.find(([name, props]) => name === tag && props['aria-label'] === label)?.[1];
  const button = label => view().nodes.find(item => item[0] === 'button' && textOfNode(item, runtime.run) === label)?.[1];
  const press = (handler, key, currentTarget) => handler({ key, currentTarget, preventDefault() {}, stopPropagation() {} });
  const preview = () => node('button', '预览停用到 Claude Code / 项目');
  const posts = () => calls.filter(call => call.init.method === 'POST');
  runtime.mount(slot.component, slot.definition.inject('project:current'));
  node('button', 'CLI 技能总览').onClick();
  await flushAsync();
  node('select', '查看内容').onChange({ target: { value: 'deployment' } });
  node('select', '部署技能').onChange({ target: { value: 'review' } });
  await flushAsync();
  assert.equal(node('select', '部署来源').disabled, true);
  assert.ok(button('刷新部署状态'));
  let focused = false;
  const previewTarget = { focus() { focused = true; } };
  press(preview().onKeyDown, 'Enter', previewTarget);
  assert.equal(preview()['aria-expanded'], true);
  assert.ok(node('section', '确认停用'));
  assert.ok(view().texts.includes('移除 1 个文件，保留 1 个文件。'));
  assert.equal(posts().length, 0);
  press(node('section', 'CLI 技能总览').onKeyDown, 'Escape');
  assert.equal(focused, true);
  assert.equal(preview()['aria-expanded'], false);
  assert.equal(node('section', '确认停用'), undefined);
  press(preview().onKeyDown, ' ', previewTarget);
  press(button('确认停用').onKeyDown, 'Enter');
  assert.equal(button('正在停用…').disabled, true);
  button('正在停用…').onClick();
  assert.deepEqual(posts().map(call => JSON.parse(call.init.body)), [{
    sessionId: 'project:current', name: 'review', target: target.id, token: 'plan-token', action: 'deactivate',
  }]);
  pending.resolve(JSON.stringify({ name: 'review', sources: [], source: null, fileCount: null, gitExclude: 'unavailable',
    targets: [{ ...target, status: 'unmanaged' }], deactivated: { removed: 1, kept: ['notes.md'] } }));
  await flushAsync();
  const message = '已停用 review，已移除 1 个文件，保留 1 个文件。Git 排除规则未能更新';
  const status = view().nodes.find(item => item[0] === 'p' && item[1].role === 'status' && textOfNode(item, runtime.run) === message);
  const focusedStatus = { didFocus: false, focus() { this.didFocus = true; } };
  status[1].ref(focusedStatus);
  assert.equal(focusedStatus.didFocus, true);
  assert.ok(node('ul', '保留的文件'));
  assert.ok(view().texts.includes('notes.md'));
  assert.equal(preview(), undefined);
  runtime.unmount();
});

test('CLI skill library confirms save and removal and keeps saved skills selectable without their source', async () => {
  const runtime = hookRuntime();
  const source={ id: 'source', harness: 'codex', scope: 'project', location: '.agents/skills/review/SKILL.md' };
  const saved={ id: 'saved', name: 'review', fileCount: 2, savedAt: 1 };
  const savedSource={ id: saved.id, harness: 'library', scope: 'user', location: '本机技能库' };
  const target={ id: 'target', harness: 'claude', scope: 'project', status: 'outdated', location: '.claude/skills/review',
    action: 'update', token: 'deploy-token' };
  let library = null;
  let originalExists = true;
  let removalBlocked = true;
  const { api, calls } = probeClient(runtime.hooks, { respond(url, init) {
    if (init.method === 'POST') {
      if (JSON.parse(init.body).action === 'remove-library') {
        library = null;
        return JSON.stringify({ name: 'review', library, sources: [], source: null, fileCount: null, targets: [] });
      }
      library = saved;
      return JSON.stringify({ name: 'review', library, sources: [source, savedSource], source: saved.id,
        fileCount: 2, libraryImport: null, targets: [target] });
    }
    if (url.includes('/skill-inventory/deployment?')) {
      const selected = new URL(url, 'https://local.test').searchParams.get('source');
      return JSON.stringify({ name: 'review', library, sources: [...(originalExists ? [source] : []), ...(library ? [savedSource] : [])],
        source: selected, fileCount: selected ? 2 : null, libraryImport: selected === source.id ? { token: 'save-token', fileCount: 2 } : null,
        libraryRemoval: library ? { token: 'remove-token', blocked: removalBlocked } : null, targets: [target] });
    }
    return JSON.stringify({ harnesses: [{ id: 'codex', name: 'Codex' }, { id: 'claude', name: 'Claude Code' }],
      skills: originalExists ? [{ name: 'review', sources: [source] }] : [], library: library ? [library] : [] });
  } });
  let slot;
  api.apply({ slots: {
    inject(_name, register) { return register(); },
    register(definition, component) {
      if (definition.id === 'agent-hub-skill-inventory') slot = { definition, component };
      return () => {};
    },
  } });
  const view = () => walkTree(runtime.tree, runtime.run);
  const node = (tag, label) => view().nodes.find(([name, props]) => name === tag && props['aria-label'] === label)?.[1];
  const button = label => view().nodes.find(item => item[0] === 'button' && textOfNode(item, runtime.run) === label)?.[1];
  const select = (label, value) => node('select', label).onChange({ target: { value } });
  const posts = () => calls.filter(call => call.init.method === 'POST').map(call => JSON.parse(call.init.body));
  runtime.mount(slot.component, slot.definition.inject('project:current'));
  node('button', 'CLI 技能总览').onClick();
  await flushAsync();
  select('查看内容', 'deployment');
  select('部署技能', 'review');
  await flushAsync();
  select('部署来源', source.id);
  await flushAsync();
  let focused = false;
  node('button', '保存到技能库').onClick({ currentTarget: { focus() { focused = true; } } });
  assert.ok(node('section', '确认保存到技能库'));
  assert.ok(view().texts.includes('保存 2 个文件。已部署的副本需要单独更新。'));
  assert.ok(view().texts.includes(source.location));
  assert.equal(posts().length, 0);
  button('取消').onClick();
  assert.equal(focused, true);
  node('button', '保存到技能库').onClick({ currentTarget: {} });
  button('确认保存到技能库').onClick();
  await flushAsync();
  assert.deepEqual(posts(), [{ sessionId: 'project:current', name: 'review', source: source.id, token: 'save-token', action: 'save-library' }]);
  assert.equal(node('select', '部署来源').value, saved.id);
  assert.ok(view().texts.includes('已将 review 保存到技能库'));
  assert.ok(node('button', '预览更新到 Claude Code / 项目'));
  assert.equal(node('button', '保存到技能库'), undefined);
  select('部署来源', source.id);
  await flushAsync();
  assert.ok(node('button', '更新技能库'));
  originalExists = false;
  node('button', 'CLI 技能总览').onClick();
  node('button', 'CLI 技能总览').onClick();
  await flushAsync();
  select('查看内容', 'deployment');
  assert.ok(view().nodes.some(([type, props]) => type === 'option' && props.value === 'review'));
  select('部署技能', 'review');
  await flushAsync();
  assert.ok(view().texts.includes('本机技能库'));
  const removal = () => node('button', '预览移出技能库');
  assert.equal(removal().disabled, true);
  assert.ok(view().texts.includes('请先停用此技能的所有托管部署。'));
  removalBlocked = false;
  button('刷新部署状态').onClick();
  await flushAsync();
  assert.equal(removal().disabled, false);
  focused = false;
  removal().onClick({ currentTarget: { focus() { focused = true; } } });
  assert.ok(node('section', '确认移出技能库'));
  assert.equal(posts().length, 1);
  button('取消').onClick();
  assert.equal(focused, true);
  removal().onClick({ currentTarget: {} });
  button('确认移出技能库').onClick();
  await flushAsync();
  assert.deepEqual(posts().at(-1), { sessionId: 'project:current', name: 'review', token: 'remove-token', action: 'remove-library' });
  assert.ok(view().texts.includes('已将 review 移出技能库'));
  assert.equal(node('select', '部署技能').value, '');
  assert.ok(!view().nodes.some(([type, props]) => type === 'option' && props.value === 'review'));
  runtime.unmount();
});

test('design review reuses the native resource preview and appends comment text without submitting', async () => {
  const runtime = hookRuntime();
  const board = { name: 'release.html', path: '.pandacode/design/release.html', size: 48 };
  const comment = { id: 'comment-1', artboard: board.name, selector: '#intro', text: '补上标题',
    line: 18, createdAt: 1, status: 'open' };
  const { api, calls } = probeClient(runtime.hooks, { respond(_url, init) {
    if (init.method === 'POST') return JSON.stringify({ comment });
    if (init.method === 'PUT') return JSON.stringify({ comment: { ...comment, status: 'resolved' } });
    if (init.method === 'DELETE') return JSON.stringify({ removed: true });
    return JSON.stringify({ artboards: [board], comments: [] });
  } });
  const slots = [];
  const openedTabs = [];
  const previews = [];
  const draft = [];
  const sessionId = 'design:current';
  api.apply({
    inject(services, setup) {
      if (services.join(',') !== 'sidebarRight,sidebarRightTabs') return;
      setup({
        sidebarRight: { openTab: kind => openedTabs.push(kind), mounted: { getSnapshot: () => sessionId } },
        sidebarRightTabs: { register: () => () => {} },
        effect: callback => callback(),
      });
    },
    slots: {
      inject(_name, register) { return register(); },
      register(definition, component) { slots.push({ definition, component }); return () => {}; },
    },
  });
  const toolbar = slots.find(({ definition }) => definition.id === 'agent-hub-design-review');
  assert.equal(toolbar.definition.name, 'sidebar.right.tab.files.actions');
  toolbar.definition.inject('previous-session').open();
  toolbar.definition.inject(sessionId).open();
  assert.deepEqual(openedTabs, ['agent-hub-design-review']);
  const tab = slots.find(({ definition }) => definition.key === openedTabs[0]);
  runtime.mount(tab.component, {
    ...tab.definition.inject(sessionId),
    useTabInfo: () => ({ tab: { visible: true, actions: { openResource: (...args) => previews.push(args) } } }),
    inputActions: { captureInsertion: () => ({ start: 1, end: 3, revision: 4 }),
      insertText: (...args) => { draft.push(args); return true; } },
  });
  await flushAsync();
  assert.match(calls[0].url, /\/design-review\?sessionId=design%3Acurrent$/);
  const view = () => walkTree(runtime.tree, runtime.run);
  const node = (tag, label) => view().nodes.find(row => row[0] === tag
    && (row[1]['aria-label'] === label || textOfNode(row, runtime.run) === label))?.[1];
  node('button', '预览画板').onClick();
  assert.deepEqual(plain(previews[0]), [
    `dsh-resource://file/session/design%3Acurrent/${board.path}`, { preferNewPane: true },
  ]);
  node('input', 'CSS 选择器').onChange({ target: { value: '#intro' } });
  node('input', '源码行号（选填）').onChange({ target: { value: '18' } });
  node('textarea', '批注内容').onChange({ target: { value: '补上标题' } });
  node('form', '新增批注').onSubmit({ preventDefault() {} });
  assert.deepEqual(JSON.parse(calls[1].init.body), {
    sessionId, artboard: board.name, selector: '#intro', text: '补上标题', line: 18,
  });
  await flushAsync();
  assert.ok(view().texts.includes('补上标题'));
  node('button', '打开画板').onClick();
  assert.deepEqual(plain(previews[1][1]), { preferNewPane: true, params: { line: 18 } });
  node('button', '加入会话草稿').onClick();
  assert.match(draft[0][0], /release\.html.*#intro.*源码第 18 行/);
  assert.deepEqual(plain(draft[0][1]), { start: 3, end: 3, revision: 4 });
  assert.equal(calls.length, 2);
  node('button', '标记为解决').onClick();
  await flushAsync();
  assert.equal(calls[2].init.method, 'PUT');
  assert.equal(node('button', '加入会话草稿'), undefined);
  node('button', '删除批注').onClick();
  assert.equal(calls.length, 3);
  node('button', '确认删除').onClick();
  await flushAsync();
  assert.equal(calls[3].init.method, 'DELETE');
  assert.equal(view().texts.includes('补上标题'), false);
});

test('local services lists without navigation and opens only the chosen loopback URL in the native browser', async () => {
  const runtime = hookRuntime();
  const services = [
    { port: 4087, process: 'node', url: 'http://127.0.0.1:4087/' },
    { port: 4088, process: 'vite', url: 'http://[::1]:4088/' },
  ];
  const { api, calls } = probeClient(runtime.hooks, { respond: () => JSON.stringify({ services }) });
  const slots = [];
  const tabs = [];
  const sessionId = 'local:project';
  let mounted = sessionId;
  api.apply({
    inject(services, setup) {
      if (services.join(',') !== 'sidebarRight,sidebarRightTabs') return;
      setup({
        sidebarRight: { openTab: (...args) => tabs.push(args), mounted: { getSnapshot: () => mounted } },
        sidebarRightTabs: { get: kind => kind === 'browser' ? {} : undefined },
        effect: callback => callback(),
      });
    },
    slots: {
      inject(_name, register) { return register(); },
      register(definition, component) { slots.push({ definition, component }); return () => {}; },
    },
  });
  const toolbar = slots.find(({ definition }) => definition.id === 'agent-hub-local-services');
  runtime.mount(toolbar.component, toolbar.definition.inject(sessionId));
  const button = label => walkTree(runtime.tree, runtime.run).nodes
    .find(([tag, props]) => tag === 'button' && props['aria-label'] === label)?.[1];
  assert.equal(calls.length, 0);
  button('本地服务').onClick();
  await flushAsync();
  assert.match(calls[0].url, /\/local-services\?sessionId=local%3Aproject$/);
  assert.deepEqual(tabs, []);
  mounted = 'different';
  button('在浏览器打开 127.0.0.1:4087').onClick();
  assert.deepEqual(tabs, []);
  mounted = sessionId;
  button('刷新本地服务').onClick();
  await flushAsync();
  assert.deepEqual(tabs, []);
  button('在浏览器打开 [::1]:4088').onClick();
  assert.deepEqual(plain(tabs), [['browser', { params: { url: services[1].url }, revealIfOpened: false }]]);
  assert.equal(button('本地服务')['aria-expanded'], false);
  assert.throws(() => toolbar.definition.inject(sessionId).openBrowser(sessionId, 'https://example.invalid:4088/'), /无效/);
});


test('picking a team in the model picker also binds it to this session', () => {
  // The picker's profile switch is store-wide; without the session binding the
  // panel (and the team rules) would keep reading "single agent".
  const start = source.indexOf('const activateTeam = async');
  const end = source.indexOf("return h('div', { className: 'ah-root ah-seat' }");
  assert.ok(start > 0 && end > start, 'activateTeam is in the seat');
  const activate = source.slice(start, end);
  assert.match(activate, /api\('\/session-team', \{ method: 'PUT', body: \{ sessionId, profileId: team\.id \} \}\)/);
  assert.match(activate, /Picking a team in this picker is picking it for \*this\* conversation/);
  // Activation still happens first: a refused model must not bind the session.
  assert.ok(activate.indexOf('/profiles/activate') < activate.indexOf('/session-team'));
});

test('an unbound session names the global team it is not linked to', () => {
  assert.match(source, /const unboundGlobalTeam = sessionId && !configuredProfile && data/);
  assert.match(source, /全局团队「\$\{unboundGlobalTeam\.name \|\| unboundGlobalTeam\.id\}」有 \$\{unboundGlobalMembers\.length\} 位成员，但未绑定到本会话；在会话设置里选中它即可启用。/);
});
