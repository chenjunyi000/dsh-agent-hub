/**
 * Local preview of dsh-agent-deck outside DSH.
 *
 * Serves the real client (client/client.js), the real backend (src/index.js on
 * a private copy of the hub state), the host's real theme tokens and a browser
 * React, so every surface can be looked at and clicked in a plain browser tab
 * while no DSH is running.
 *
 *   node tools/preview/serve.mjs [port]          default port 4173, 127.0.0.1 only
 *   http://127.0.0.1:4173/                        conversation with the composer
 *   …/?scene=settings&tab=providers               one settings tab
 *   …/?scene=team | board | card | architect      the other surfaces
 *   …/?scene=project-search                        isolated project search
 *   …/&theme=light                                 the host's light palette
 *
 * Project search uses the plugin route with one synthetic session and a
 * temporary fixture. It does not start the general preview backend.
 * The general preview backend runs on a COPY of the hub state in a private temp
 * directory, with every worker / run / subagent record removed, and secrets.json
 * is never copied. Nothing here writes the real state or reaches a real CLI
 * session. Do not click anything that starts a worker or an architect in the
 * preview: that would run a real CLI turn.
 *
 * The preview-only React lives in tools/preview/vendor-deps, which has its own
 * package.json and is NOT a dependency of the plugin. Install it from inside
 * that directory (never from the repository root):
 *   cd tools/preview/vendor-deps && npm install
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { searchProjectContent } from '../../src/project-content-search.js';
import { createRouteHandler, ROUTE_PREFIX, serveHttp } from '../../src/routes.js';
import { hostThemeCss } from './theme.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');
const deps = path.join(here, 'vendor-deps', 'node_modules');
const port = Number(process.argv[2] ?? process.env.DSH_AGENT_HUB_PREVIEW_PORT ?? 4173);

const PROBE_NAMES = [
  'SettingsPage', 'FrameworkTab', 'ProvidersTab', 'TeamsTab', 'RoutingTab', 'AccountPanel', 'ArchitectPanel',
  'TeamModal', 'ProjectBoard', 'TaskBoard', 'WorkersPanel', 'ComposerControls', 'ComposerModelSeat',
  'TeamAction', 'ModelPicker', 'TeamMessagesSection', 'ApprovalsSection', 'WorktreeSection', 'useOverview', 'seatStore', 'hostServices',
  'ProjectContentSearchAction',
];
const FACTORY_RETURN = /return \{ name: (?:PLUGIN_ID|'[^']*'), inject, apply \};/;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

function send(res, status, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(body);
}

const read = (file) => fs.readFileSync(file, 'utf8');

/** The client exactly as DSH loads it, plus one line that exposes its components to the stage. */
function clientSource() {
  const source = read(path.join(repo, 'client', 'client.js'));
  const marker = source.match(FACTORY_RETURN);
  if (!marker) throw new Error('client/client.js: factory return marker not found');
  // A component is declared with `function Name(`, the seat store with `const Name =`.
  const names = PROBE_NAMES.filter((name) => new RegExp(`(?:function ${name}\\(|const ${name} =)`).test(source));
  const probe = `window.__probe = { ${names.join(', ')} }; `;
  return source.replace(marker[0], probe + marker[0]);
}

function startProjectSearch() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-project-search-preview-'));
  const fixtures = {
    'release-checklist.md': '# Checklist\n\n- [ ] Verify the build\n',
    'notes.txt': 'Project notes\nThe release is ready for review.\n',
  };
  process.once('exit', () => {
    for (const name of Object.keys(fixtures)) {
      try { fs.unlinkSync(path.join(root, name)); } catch { /* best effort */ }
    }
    try { fs.rmdirSync(root); } catch { /* best effort */ }
  });
  for (const [name, text] of Object.entries(fixtures)) fs.writeFileSync(path.join(root, name), text);
  const handler = createRouteHandler({
    // The route factory requires these services, but project search uses only its root and scanner.
    store: {}, detector: {}, runner: {},
    contentSearchRoot: (id) => id === 'sess-preview-project-search' ? root : null,
    searchProjectContent,
  });
  return (req, res) => serveHttp(req, res, handler);
}

/**
 * The hub state with every record of live work removed. A copied "running"
 * worker would make the preview's backend reason about a process it never
 * started, and an in-progress task would point at it.
 */
function sanitize(state) {
  const blank = { workers: [], architectRuns: [], runs: [], subagents: [], dispatches: [] };
  const tasks = (Array.isArray(state.tasks) ? state.tasks : []).map((task) => (
    task && typeof task === 'object' && task.stage === 'in_progress'
      ? { ...task, stage: 'pending', workerId: null }
      : task
  ));
  return { ...state, ...blank, tasks, approvals: [] };
}

/** The plugin's own backend on the sanitized copy, wired to this server instead of a DSH web server. */
async function startBackend(log) {
  const source = process.env.DSH_AGENT_HUB_PREVIEW_STATE
    || path.join(os.homedir(), '.dsh', 'agent-hub', 'state.json');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agent-deck-preview-'));
  const stateFile = path.join(dir, 'state.json');
  if (fs.existsSync(source)) {
    fs.writeFileSync(stateFile, JSON.stringify(sanitize(JSON.parse(read(source)))));
    log(`state: sanitized copy of ${source}`);
  } else {
    log(`state: no hub state at ${source}; the backend starts from its defaults`);
  }
  process.env.DSH_AGENT_HUB_STATE = stateFile;

  const plugin = await import(pathToFileURL(path.join(repo, 'src', 'index.js')).href);
  let handler = null;
  const disposers = [];
  /** The provider routes the session engine registered on the stand-in `llm` service. */
  const engineRoutes = [];
  const ctx = {
    logger: { info: log, warn: log, error: log, debug() {} },
    tools: { register() {} },
    inject(dependencies, setup) {
      if (!Array.isArray(dependencies)) return;
      try {
        if (dependencies.includes('webServer')) {
          setup({
            webServer: {
              register: (entry) => { if (entry?.kind === 'prefix' && typeof entry.handler === 'function') handler = entry.handler; },
            },
            // The host's `effect` runs its callback at once and keeps what it
            // returns as the disposer; the plugin registers its route inside one.
            effect: (callback) => {
              const dispose = callback();
              if (typeof dispose === 'function') disposers.push(dispose);
            },
          });
          return;
        }
        if (dependencies.includes('llm')) {
          // A stand-in for the host's LLM service: the session engine registers
          // its provider routes here and hooks a stream nothing drives, so
          // `/engine` reports the truth while no CLI can be started from here.
          setup({
            llm: {
              registerAdapter: (providers) => {
                engineRoutes.push(...providers);
                const dispose = () => {};
                dispose.replace = () => {};
                return dispose;
              },
            },
            effect: (callback) => { callback(); },
            on: () => () => {},
            get: () => undefined,
          });
        }
      } catch (error) {
        log(`${dependencies.join('+')} scope failed: ${error?.stack ?? error}`);
      }
    },
    on(event, listener) { if (event === 'dispose') disposers.push(listener); },
  };
  // `warm: false`: the engine must not list the installed CLIs' models from the
  // preview (that starts real programs), exactly as nothing else here does.
  plugin.apply(ctx, {}, { warm: false });
  // `ctx.inject` may activate its scope on a later tick, as it does in the host.
  for (let attempt = 0; attempt < 100 && !handler; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (!handler) throw new Error('the plugin did not register its HTTP routes');
  if (engineRoutes.length > 0) log(`engine: ${engineRoutes.length} provider routes registered on the stand-in llm service`);
  return {
    handle: (req, res) => handler(req, res),
    dispose: () => { for (const dispose of disposers) { try { dispose(); } catch { /* best effort */ } } },
  };
}

function vendorFile(name) {
  const file = path.join(deps, name);
  if (!fs.existsSync(file)) {
    throw new Error(`missing ${file}: run "npm install" inside ${path.join(here, 'vendor-deps')}`);
  }
  return read(file);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = decodeURIComponent(url.pathname);
    if (pathname.startsWith(ROUTE_PREFIX)) {
      const route = pathname.slice(ROUTE_PREFIX.length).replace(/^\/+|\/+$/g, '');
      if (route === 'project-content-search') return await projectSearch(req, res);
      // The existing scenes load their state on demand. Search never needs it.
      const backend = await (backendPromise ??= startBackend(log).catch(error => {
        log(`backend unavailable (${error?.message ?? error}); the UI will show its empty states`);
        return null;
      }));
      if (backend) return await backend.handle(req, res);
    }
    if (req.method !== 'GET') {
      return send(res, 405, 'read-only in the preview');
    }
    if (pathname === '/' || pathname === '/index.html') return send(res, 200, read(path.join(here, 'index.html')), MIME['.html']);
    if (pathname === '/stage.js') return send(res, 200, read(path.join(here, 'stage.js')), MIME['.js']);
    if (pathname === '/host-theme.css') return send(res, 200, themeCss, MIME['.css']);
    if (pathname === '/vendor/react.js') return send(res, 200, vendorFile(path.join('react', 'cjs', 'react.production.js')), MIME['.js']);
    if (pathname === '/vendor/react-dom.js') return send(res, 200, vendorFile(path.join('react-dom', 'cjs', 'react-dom.production.js')), MIME['.js']);
    if (pathname === '/vendor/react-dom-client.js') return send(res, 200, vendorFile(path.join('react-dom', 'cjs', 'react-dom-client.production.js')), MIME['.js']);
    if (pathname === '/vendor/scheduler.js') return send(res, 200, vendorFile(path.join('scheduler', 'cjs', 'scheduler.production.js')), MIME['.js']);
    if (pathname === '/client/client.js') return send(res, 200, clientSource(), MIME['.js']);
    return send(res, 404, `not found: ${pathname}`);
  } catch (error) {
    send(res, 500, `preview error: ${error?.stack ?? error}`);
  }
});

const log = (message) => console.log(`[preview] ${message}`);
const themeCss = hostThemeCss();
log(themeCss ? `theme: ${themeCss.length} characters of the host stylesheet` : 'theme: no DSH theme bundle found; the plugin falls back to its literal colours');
const projectSearch = startProjectSearch();
let backendPromise;

server.listen(port, '127.0.0.1', () => {
  const base = `http://127.0.0.1:${server.address().port}/`;
  log(`open ${base}`);
  for (const scene of ['settings&tab=framework', 'settings&tab=providers', 'settings&tab=teams', 'settings&tab=routing', 'team', 'architect', 'board', 'card', 'project-search']) {
    log(`     ${base}?scene=${scene}`);
  }
});

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  setTimeout(() => process.exit(0), 1500).unref();
  const backend = await backendPromise;
  backend?.dispose();
  server.close(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
