import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { ROUTE_PREFIX } from './constants.js';

const require = createRequire(import.meta.url);
const prefix = ROUTE_PREFIX + '/terminal-assets/';
const javascript = 'text/javascript; charset=utf-8';
const assets = new Map([
  [prefix + 'xterm.js', { entry: '@xterm/xterm', contentType: javascript }],
  [prefix + 'fit.js', { entry: '@xterm/addon-fit', contentType: javascript }],
  [prefix + 'xterm.css', { entry: '@xterm/xterm/css/xterm.css', contentType: 'text/css; charset=utf-8' }],
]);

const protectedHeaders = {
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-cache',
};

/** Serve only the terminal renderer's packaged, same-origin assets. */
export function serveBoardTerminalAssets(req, res) {
  const pathname = (req.url ?? '').split('?', 1)[0];
  const asset = assets.get(pathname);
  if (!asset) return false;
  return serveAsset(asset, req.method ?? 'GET', res);
}

async function serveAsset(asset, method, res) {
  if (method !== 'GET' && method !== 'HEAD') {
    res.writeHead(405, { ...protectedHeaders, Allow: 'GET, HEAD' });
    res.end();
    return true;
  }

  let bytes;
  try {
    asset.pending ??= readFile(require.resolve(asset.entry));
    bytes = await asset.pending;
  } catch {
    asset.pending = null;
    res.writeHead(503, { ...protectedHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(method === 'HEAD' ? undefined : 'Terminal renderer unavailable.');
    return true;
  }
  res.writeHead(200, { ...protectedHeaders, 'Content-Type': asset.contentType, 'Content-Length': bytes.length });
  res.end(method === 'HEAD' ? undefined : bytes);
  return true;
}
