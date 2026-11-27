import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createBoardRunPreview } from '../src/board-run-preview.js';

async function listen(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return new URL('http://127.0.0.1:' + server.address().port);
}

function get(url, options = {}) {
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: url.hostname, port: url.port, path: url.pathname + url.search, method: 'GET',
      agent: false, signal: AbortSignal.timeout(2000), ...options,
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('project preview probes declared loopback readiness without following redirects', async t => {
  const preview = createBoardRunPreview();
  t.after(() => preview.dispose());
  let downstreamCalls = 0;
  const target = await listen(t, (_req, res) => {
    downstreamCalls += 1;
    res.end('not the declared preview');
  });
  const requests = [];
  const origin = await listen(t, (req, res) => {
    requests.push(req.url);
    if (req.url === '/not-yet') res.writeHead(503).end();
    else res.writeHead(302, { Location: target.href }).end();
  });
  const prepare = (url, current = () => true) => preview.prepare('', { previewUrl: String(url) }, current, 'scope');
  assert.equal(await prepare(new URL('/not-yet', origin)), null);
  const redirect = new URL('/startup?q=1#page', origin);
  assert.equal(await prepare(redirect), redirect.href);
  assert.deepEqual(requests, ['/not-yet', '/startup?q=1']);
  assert.equal(downstreamCalls, 0);
  assert.equal(await prepare('https://preview.example.invalid/ready'), 'https://preview.example.invalid/ready');
  assert.equal(await prepare(new URL('/revoked', origin), () => false), null);
  assert.deepEqual(requests, ['/not-yet', '/startup?q=1']);
});

test('static preview serves relative assets on scoped origins and revokes its listener on disposal', async t => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'dsh-run-preview-'));
  const root = path.join(base, 'workspace');
  const outside = path.join(base, 'outside');
  const dist = path.join(root, 'dist');
  const preview = createBoardRunPreview();
  t.after(async () => {
    preview.dispose();
    await rm(base, { recursive: true, force: true });
  });
  await Promise.all([mkdir(dist, { recursive: true }), mkdir(outside)]);
  const html = '<!doctype html><link rel="stylesheet" href="./site.css"><title>Workspace Preview</title>';
  await Promise.all([
    writeFile(path.join(dist, 'index.html'), html),
    writeFile(path.join(dist, 'site.css'), 'body { color: rgb(17, 23, 30) }'),
    writeFile(path.join(outside, 'private.html'), '<title>outside checkout</title>'),
    symlink(outside, path.join(root, 'external'), 'junction'),
  ]);
  let current = true;
  const canPreview = () => current;
  const script = { previewPath: 'dist/index.html' };
  assert.equal(await preview.prepare(root, { previewPath: 'external/private.html' }, canPreview, 'outside'), null);
  assert.equal(await preview.prepare(root, { previewPath: '../outside/private.html' }, canPreview, 'outside'), null);
  assert.equal(await preview.prepare(root, { previewPath: 'dist/future.html' }, canPreview, 'future'), null);
  const first = new URL(await preview.prepare(root, script, canPreview, 'scope-a'));
  const second = new URL(await preview.prepare(root, script, () => true, 'scope-b'));
  assert.equal(await preview.prepare(root, script, canPreview, 'scope-a'), first.href);
  assert.notEqual(first.origin, second.origin);
  const page = new URL('/dist/index.html', first);
  assert.equal((await get(page)).status, 403);
  assert.equal((await get(first, { headers: { Host: 'invalid.example.invalid' } })).status, 403);
  assert.equal((await get(first, { headers: { 'Sec-Fetch-Mode': 'cors' } })).status, 403);
  assert.equal((await get(first, { headers: {
    'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document',
  } })).status, 200);
  const bootstrap = await get(first);
  assert.equal(bootstrap.status, 200);
  assert.match(bootstrap.body, /location\.replace\("\/dist\/index\.html"/);
  assert.equal(bootstrap.headers['x-frame-options'], 'DENY');
  const [cookieHeader] = bootstrap.headers['set-cookie'];
  assert.match(cookieHeader, /; Path=\/; HttpOnly; SameSite=Strict$/);
  const cookie = cookieHeader.split(';', 1)[0];
  const headers = { Cookie: cookie };
  assert.equal((await get(page, { headers })).body, html);
  assert.equal((await get(page, { headers: { ...headers, Origin: second.origin } })).status, 403);
  assert.equal((await get(page, { headers: { ...headers, Referer: second.href } })).status, 403);
  assert.equal((await get(page, { headers: { ...headers, 'Sec-Fetch-Site': 'same-site' } })).status, 403);
  const style = await get(new URL('./site.css', page), { headers });
  assert.equal(style.status, 200);
  assert.match(style.headers['content-type'], /^text\/css/);
  assert.match(style.body, /rgb\(17, 23, 30\)/);
  assert.equal((await get(page, { method: 'HEAD', headers })).body, '');
  assert.equal((await get(new URL('/dist/index.html', second), { headers })).status, 403);
  assert.equal((await get(first, { path: '/dist/%2e%2e/external/private.html', headers })).status, 404);
  assert.equal((await get(first, { path: '/dist/%2Findex.html', headers })).status, 404);
  assert.equal((await get(first, { path: '/external/private.html', headers })).status, 404);
  current = false;
  assert.equal((await get(first)).status, 403);
  assert.equal((await get(page, { headers })).status, 403);
  assert.equal(await preview.prepare(root, script, canPreview, 'scope-a'), null);
  preview.dispose();
  assert.equal(await preview.prepare(root, script, () => true, 'scope-b'), null);
  await assert.rejects(get(second), { code: /^(ECONNREFUSED|ECONNRESET)$/ });
});
