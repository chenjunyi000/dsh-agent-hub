import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { createServer, get as httpGet } from 'node:http';
import { get as httpsGet } from 'node:https';
import path from 'node:path';

const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_PREVIEWS = 8;
const IDLE_MS = 30 * 60 * 1000;
const PROBE_MS = 750;
const MIME = {
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', svg: 'image/svg+xml',
  css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
  json: 'application/json', map: 'application/json', wasm: 'application/wasm', pdf: 'application/pdf',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav',
  txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8', csv: 'text/plain; charset=utf-8',
  log: 'text/plain; charset=utf-8', xml: 'text/plain; charset=utf-8',
};
const headers = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "frame-ancestors 'none'",
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  Connection: 'close',
};

function publicParts(parts) {
  return parts.every(part => part && !part.startsWith('.') && !/[\\:\p{Cc}]/u.test(part));
}

async function previewFile(root, parts) {
  if (!publicParts(parts)) return null;
  const file = path.join(root, ...parts);
  const target = await realpath(file).catch(() => null);
  if (!target) return null;
  const relative = path.relative(root, target);
  if (path.isAbsolute(relative) || !publicParts(relative.split(path.sep))) return null;
  const extension = path.extname(target).slice(1).toLowerCase();
  if (!Object.hasOwn(MIME, extension)) return null;
  const info = await stat(target).catch(() => null);
  return info?.isFile() && info.size <= MAX_FILE_BYTES ? { file, target, info, mime: MIME[extension] } : null;
}

function localLookup(_host, options, done) {
  const addresses = [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }];
  if (options.all) done(null, addresses);
  else {
    const selected = addresses.find(item => item.family === options.family) ?? addresses[0];
    done(null, selected.address, selected.family);
  }
}

async function readyUrl(value) {
  const url = URL.parse(value);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
  const host = url.hostname;
  if (host !== 'localhost' && host !== '[::1]' && !/^127\.\d+\.\d+\.\d+$/.test(host)) return url.href;
  const get = url.protocol === 'http:' ? httpGet : httpsGet;
  return new Promise(resolve => {
    const request = get(url, { signal: AbortSignal.timeout(PROBE_MS), agent: false,
      lookup: host === 'localhost' ? localLookup : undefined }, response => {
      resolve(response.statusCode >= 200 && response.statusCode < 400 ? url.href : null);
      response.destroy();
    });
    request.on('error', () => resolve(null));
  });
}

function decodeParts(url) {
  const encoded = url.split('?', 1)[0].slice(1).split('/');
  if (encoded.at(-1) === '') encoded[encoded.length - 1] = 'index.html';
  try {
    const parts = encoded.map(decodeURIComponent);
    return parts.every(part => !part.includes('/')) && publicParts(parts) ? parts : null;
  } catch { return null; }
}

const encodePath = parts => '/' + parts.map(encodeURIComponent).join('/');
const send = (res, status, extra = {}) => res.writeHead(status, { ...headers, ...extra });

async function serveFile(entry, req, res, parts) {
  const file = await previewFile(entry.root, parts);
  if (!file || !entry.isCurrent()) { send(res, 404).end(); return; }
  const opened = await open(file.target, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const info = await opened.stat();
    if (!info.isFile() || info.dev !== file.info.dev || info.ino !== file.info.ino || info.size > MAX_FILE_BYTES
      || await realpath(file.file).catch(() => null) !== file.target || !entry.isCurrent()) {
      send(res, 404).end();
      return;
    }
    send(res, 200, { 'Content-Type': file.mime, 'Content-Length': info.size });
    if (req.method === 'HEAD' || info.size === 0) { res.end(); return; }
    const stream = opened.createReadStream({ end: info.size - 1, autoClose: false });
    res.on('close', () => stream.destroy());
    await new Promise(resolve => {
      stream.on('error', () => res.destroy());
      stream.on('close', resolve);
      stream.on('end', resolve);
      stream.pipe(res);
    });
  } finally {
    await opened.close();
  }
}

async function serve(entry, req, res) {
  if (req.headers.host !== entry.host || !entry.isCurrent()
    || !['GET', 'HEAD'].includes(req.method) || !req.url?.startsWith('/')) { send(res, 403).end(); return; }
  const { origin, referer, 'sec-fetch-site': site, 'sec-fetch-mode': mode, 'sec-fetch-dest': destinationType } = req.headers;
  const address = 'http://' + entry.host;
  if ((origin && origin !== address) || (referer && !referer.startsWith(address + '/'))) { send(res, 403).end(); return; }
  const parts = decodeParts(req.url);
  if (!parts) { send(res, 404).end(); return; }
  const sameOrigin = !site || site === 'none' || site === 'same-origin';
  if (parts[0] === '__dsh_preview') {
    // A capability link from the host is a document navigation with no referrer.
    if ((mode && mode !== 'navigate') || (destinationType && destinationType !== 'document')
      || (!sameOrigin && (mode !== 'navigate' || destinationType !== 'document' || referer))) {
      send(res, 403).end();
      return;
    }
    if (parts[1] !== entry.token || encodePath(parts.slice(2)) !== entry.previewPath
      || !await previewFile(entry.root, parts.slice(2)) || !entry.isCurrent()) { send(res, 404).end(); return; }
    entry.touch();
    const destination = JSON.stringify(entry.previewPath);
    const body = '<!doctype html><meta charset=utf-8><script>location.replace(' + destination + ' + location.search + location.hash)</script>';
    send(res, 200, { 'Content-Type': MIME.html, 'Content-Length': Buffer.byteLength(body),
      'Set-Cookie': entry.cookie + '; Path=/; HttpOnly; SameSite=Strict' });
    res.end(req.method === 'HEAD' ? undefined : body);
    return;
  }
  if (!sameOrigin || req.headers.cookie?.split(';').some(item => item.trim() === entry.cookie) !== true) {
    send(res, 403).end();
    return;
  }
  entry.touch();
  await serveFile(entry, req, res, parts);
}

export function createBoardRunPreview() {
  const entries = new Map();
  let disposed = false;
  function close(id, entry) {
    if (entries.get(id) !== entry) return;
    entries.delete(id);
    clearTimeout(entry.timer);
    entry.server.close();
    entry.server.closeAllConnections();
  }
  return {
    async prepare(cwd, script, isCurrent, id) {
      if (disposed || !isCurrent()) return null;
      if (script.previewUrl) {
        const url = await readyUrl(script.previewUrl);
        return !disposed && isCurrent() ? url : null;
      }
      if (!script.previewPath || !id) return null;
      const root = await realpath(cwd).catch(() => null);
      const parts = script.previewPath.split('/');
      if (!root || !await previewFile(root, parts) || disposed || !isCurrent()) return null;
      const previewPath = encodePath(parts);
      let entry = entries.get(id);
      if (entry && (entry.root !== root || entry.previewPath !== previewPath)) {
        close(id, entry);
        entry = null;
      }
      if (!entry) {
        if (entries.size >= MAX_PREVIEWS) close(...entries.entries().next().value);
        entry = { root, previewPath, isCurrent, token: randomUUID().replaceAll('-', '') };
        const owned = entry;
        entry.server = createServer({ headersTimeout: 5000, requestTimeout: 10000, maxHeaderSize: 16384 }, (req, res) => {
          serve(owned, req, res).catch(() => {
            if (res.headersSent) res.destroy();
            else send(res, 404).end();
          });
        });
        entry.server.maxConnections = 12;
        entry.server.setTimeout(30000, socket => socket.destroy());
        entry.touch = () => {
          clearTimeout(owned.timer);
          owned.timer = setTimeout(() => close(id, owned), IDLE_MS);
          owned.timer.unref();
        };
        entry.ready = new Promise((resolve, reject) => {
          entry.server.once('error', reject);
          entry.server.once('close', () => reject(new Error('Preview listener closed')));
          entry.server.listen(0, '127.0.0.1', () => {
            const port = owned.server.address().port;
            owned.host = '127.0.0.1:' + port;
            owned.cookie = 'dsh_preview_' + port + '=' + owned.token;
            owned.server.unref();
            resolve();
          });
        });
        entries.set(id, entry);
        entry.touch();
      }
      try { await entry.ready; }
      catch { close(id, entry); return null; }
      if (disposed || !isCurrent() || entries.get(id) !== entry) return null;
      entry.touch();
      return 'http://' + entry.host + '/__dsh_preview/' + entry.token + previewPath;
    },
    dispose() {
      disposed = true;
      for (const [id, entry] of entries) close(id, entry);
    },
  };
}
