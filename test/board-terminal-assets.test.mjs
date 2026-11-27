import assert from 'node:assert/strict';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { serveBoardTerminalAssets } from '../src/board-terminal-assets.js';
import { ROUTE_PREFIX } from '../src/constants.js';

const prefix = ROUTE_PREFIX + '/terminal-assets/';

async function request(url, method = 'GET') {
  const result = {};
  result.handled = await serveBoardTerminalAssets({ url, method }, {
    writeHead(status, headers) { Object.assign(result, { status, headers }); },
    end(body) { result.body = body; },
  });
  return result;
}

test('terminal assets serve browser bundles and CSS only at their fixed same-origin paths', async () => {
  const [core, fit, css, head, denied, escaped, sibling] = await Promise.all([
    request(prefix + 'xterm.js'),
    request(prefix + 'fit.js'),
    request(prefix + 'xterm.css?v=6'),
    request(prefix + 'xterm.js', 'HEAD'),
    request(prefix + 'fit.js', 'POST'),
    request(prefix + '../terminal-assets/fit.js'),
    request(prefix + 'xterm.js.map'),
  ]);

  for (const response of [core, fit, css]) {
    assert.equal(response.handled, true);
    assert.equal(response.status, 200);
    assert.equal(response.headers['Cross-Origin-Resource-Policy'], 'same-origin');
    assert.equal(response.headers['Content-Length'], response.body.length);
    assert.equal(response.headers['X-Content-Type-Options'], 'nosniff');
  }
  assert.match(core.headers['Content-Type'], /^text\/javascript/);
  assert.match(fit.headers['Content-Type'], /^text\/javascript/);
  assert.match(css.headers['Content-Type'], /^text\/css/);
  assert.match(css.body.toString(), /\.xterm-viewport/);
  assert.equal(head.status, 200);
  assert.equal(head.headers['Content-Length'], core.body.length);
  assert.equal(head.body, undefined);
  assert.equal(denied.status, 405);
  assert.equal(denied.headers.Allow, 'GET, HEAD');
  assert.deepEqual(escaped, { handled: false });
  assert.deepEqual(sibling, { handled: false });

  const browser = createContext({ document: {}, navigator: { userAgent: '', platform: '', language: 'en-US' }, queueMicrotask });
  browser.window = browser;
  runInContext(core.body.toString(), browser, { displayErrors: false });
  runInContext(fit.body.toString(), browser, { displayErrors: false });
  assert.equal(typeof browser.Terminal, 'function');
  assert.equal(typeof browser.FitAddon.FitAddon, 'function');
});
