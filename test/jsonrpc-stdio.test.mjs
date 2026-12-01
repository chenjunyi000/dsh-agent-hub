import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openJsonRpcProcess, RpcError } from '../src/jsonrpc-stdio.js';

// CP936/GBK bytes of “系统找不到指定的路径。” — what a Chinese Windows program
// writes to stderr when the path it was given is missing.
const GBK_PATH_ERROR = Buffer.from('cfb5cdb3d5d2b2bbb5bdd6b8b6a8b5c4c2b7beb6a1a3', 'hex');
const GBK_SUPPORTED = (() => {
  try {
    new TextDecoder('gbk');
    return true;
  } catch {
    return false;
  }
})();
const unlessNoGbk = GBK_SUPPORTED ? {} : { skip: 'this Node has no GBK TextDecoder' };

/** A program that speaks JSON-RPC over stdio: an echo of requests plus a scripted side. */
function fakeSpawn(script) {
  const calls = [];
  const children = [];
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    children.push(child);
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    const written = [];
    child.stdin = {
      writable: true,
      write(line) {
        written.push(line);
        queueMicrotask(() => script(child, JSON.parse(line), written.length));
      },
      end() { child.stdin.writable = false; },
    };
    child.written = written;
    child.exit = (code) => child.emit('close', code);
    child.say = (frame) => child.stdout.emit('data', `${JSON.stringify(frame)}\n`);
    // The script runs once at start (with no frame) and again for every line written.
    queueMicrotask(() => script(child, null, 0));
    return child;
  };
  spawnImpl.calls = calls;
  spawnImpl.children = children;
  return spawnImpl;
}

const tick = () => new Promise((resolve) => { setTimeout(resolve, 10); });

test('a request is answered, a notification is read, and the other side can ask', async () => {
  const spawnImpl = fakeSpawn((process, frame) => {
    if (frame?.method === 'initialize') process.say({ jsonrpc: '2.0', id: frame.id, result: { protocolVersion: 1 } });
    if (frame?.method === 'go') {
      process.say({ jsonrpc: '2.0', method: 'update', params: { text: 'hi' } });
      process.say({ jsonrpc: '2.0', id: 500, method: 'fs/read', params: { path: 'a' } });
      process.say({ jsonrpc: '2.0', id: frame.id, result: {} });
    }
  });
  const client = openJsonRpcProcess({ command: 'agent', args: ['acp'], cwd: 'D:/w', env: { X: '1' }, spawnImpl, platform: 'linux' });
  const updates = [];
  client.onNotification((method, params) => updates.push([method, params]));
  client.onRequest((method) => (method === 'fs/read' ? { text: 'contents' } : undefined));
  client.onRequest(() => { throw new RpcError(-32601, 'unknown'); });

  assert.deepEqual(await client.request('initialize', { a: 1 }), { protocolVersion: 1 });
  await client.request('go');
  await tick();
  assert.deepEqual(updates, [['update', { text: 'hi' }]]);
  // The answer to the other side's request went out as one line.
  assert.equal(spawnImpl.children[0].written.at(-1), '{"jsonrpc":"2.0","id":500,"result":{"text":"contents"}}\n');
  assert.equal(spawnImpl.calls[0].command, 'agent');
  assert.deepEqual(spawnImpl.calls[0].args, ['acp']);
  assert.equal(spawnImpl.calls[0].options.cwd, 'D:/w');
  client.close();
});

test('an error answer rejects the request with its code and data', async () => {
  const spawnImpl = fakeSpawn((process, frame) => {
    if (frame?.method === 'nope') process.say({ jsonrpc: '2.0', id: frame.id, error: { code: -32000, message: 'Auth required', data: { reason: 'login' } } });
  });
  const client = openJsonRpcProcess({ command: 'agent', spawnImpl, platform: 'linux' });
  await assert.rejects(client.request('nope'), (error) => error instanceof RpcError && error.code === -32000 && error.message === 'Auth required' && error.data.reason === 'login');
  client.close();
});

test('a process that exits rejects what is pending, and lines that are not frames are skipped', async () => {
  const spawnImpl = fakeSpawn(() => {});
  const client = openJsonRpcProcess({ command: 'agent', spawnImpl, platform: 'linux' });
  const pending = client.request('slow');
  const child = spawnImpl.children[0];
  child.stdout.emit('data', 'Starting agent v1.2\nnot json\n');
  child.exit(3);
  await assert.rejects(pending, (error) => error instanceof RpcError && error.code === 'CLOSED');
  assert.deepEqual(await client.closed, { code: 3, error: null });
  await assert.rejects(client.request('after'), (error) => error.code === 'CLOSED');
  assert.equal(client.stderrText(), '');
});

test('an abort signal closes the process, and a failing spawn is reported', async () => {
  const spawnImpl = fakeSpawn(() => {});
  const controller = new AbortController();
  const client = openJsonRpcProcess({ command: 'agent', spawnImpl, platform: 'linux', signal: controller.signal });
  const pending = client.request('x');
  controller.abort();
  // What was pending rejects with the cause, and so does `closed`.
  await assert.rejects(pending, (error) => error.code === 'ABORTED');
  assert.equal((await client.closed).error.code, 'ABORTED');
  assert.equal(spawnImpl.children[0].stdin.writable, false, 'stdin is closed for the program');

  const failing = (command) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { writable: true, write() {}, end() {} };
    queueMicrotask(() => child.emit('error', new Error('spawn agent ENOENT')));
    return child;
  };
  const lost = openJsonRpcProcess({ command: 'agent', spawnImpl: failing, platform: 'linux' });
  // A program that cannot start fails what was asked of it with the spawn error.
  await assert.rejects(lost.request('y'), (error) => error.code === 'SPAWN');
  assert.equal((await lost.closed).error.message, 'spawn agent ENOENT');
});

test('a silent process is closed by the idle watch', async () => {
  const spawnImpl = fakeSpawn(() => {});
  const client = openJsonRpcProcess({ command: 'agent', spawnImpl, platform: 'linux', timeoutMs: 30 });
  await assert.rejects(client.request('waiting'), (error) => error.code === 'IDLE');
});

test('A partial environment is added on top of the inherited one, and PATH carries the installed-tool folders', () => {
  const spawnImpl = fakeSpawn(() => {});
  openJsonRpcProcess({ command: 'agent', env: { OWN: '1' }, spawnImpl, platform: 'linux' });
  const env = spawnImpl.calls[0].options.env;
  assert.equal(env.OWN, '1');
  for (const key of Object.keys(process.env).filter((name) => /^(SystemRoot|HOME|USERPROFILE)$/i.test(name))) {
    assert.equal(env[key], process.env[key], `${key} is inherited`);
  }
  // `launch.js` `widenPath`: what PATH lists first, then every folder a CLI may live in.
  const pathKey = Object.keys(process.env).find((key) => /^path$/i.test(key));
  assert.ok(env[pathKey].includes('/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin'), 'the system folders of the platform asked for');
});

test('A launch that is refused ends the exchange as a program that failed to start', async () => {
  // `src/detect.js` `toSpawnTarget` with `src/launch.js`: a real shim in a private folder whose
  // package declares a shell as its entry. Nothing is started.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-rpc-launch-'));
  try {
    const write = (file, text) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    };
    write(path.join(root, 'node_modules', 'cline', 'package.json'), JSON.stringify({ bin: { cline: 'CMD.exe' } }));
    write(path.join(root, 'node_modules', 'cline', 'CMD.exe'), '');
    write(path.join(root, 'cline.cmd'), '');
    const spawnImpl = fakeSpawn(() => {});
    const client = openJsonRpcProcess({ command: path.join(root, 'cline.cmd'), spawnImpl, platform: 'win32' });
    assert.equal(spawnImpl.calls.length, 0, 'nothing was started');
    const closed = await client.closed;
    assert.deepEqual([closed.code, closed.error?.code, closed.error?.message], [null, 'SPAWN', 'The npm harness executable must not be a shell.']);
    await assert.rejects(client.request('initialize'), (error) => error.code === 'CLOSED');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('UTF-8 stderr, Chinese included, is kept byte for byte', () => {
  const chunks = [];
  const spawnImpl = fakeSpawn(() => {});
  const client = openJsonRpcProcess({ command: 'agent', spawnImpl, platform: 'win32', onStderr: (text) => chunks.push(text) });
  const child = spawnImpl.children[0];
  const bytes = Buffer.from('错误：找不到配置文件\n第二行没有换行', 'utf8');
  // Split inside the three bytes of “错”: a chunk boundary is not a character boundary.
  child.stderr.emit('data', bytes.subarray(0, 2));
  child.stderr.emit('data', bytes.subarray(2));
  assert.equal(chunks.join(''), '错误：找不到配置文件\n');
  // `stderrText` sees the line that has no newline yet, without consuming it.
  assert.equal(client.stderrText(), '错误：找不到配置文件\n第二行没有换行');
  // The last line has no newline and is flushed when the process goes away.
  client.close();
  assert.equal(client.stderrText(), '错误：找不到配置文件\n第二行没有换行');
  assert.equal(chunks.join(''), '错误：找不到配置文件\n第二行没有换行');
});

test('GBK stderr from a Windows program is decoded to readable Chinese', unlessNoGbk, () => {
  const chunks = [];
  const spawnImpl = fakeSpawn(() => {});
  const client = openJsonRpcProcess({ command: 'agent', spawnImpl, platform: 'win32', onStderr: (text) => chunks.push(text) });
  const child = spawnImpl.children[0];
  const line = Buffer.concat([GBK_PATH_ERROR, Buffer.from('\r\n', 'latin1')]);
  // The GBK pair is split over two chunks; the line is decoded as a whole.
  child.stderr.emit('data', line.subarray(0, 5));
  child.stderr.emit('data', line.subarray(5));
  assert.equal(client.stderrText(), '系统找不到指定的路径。\r\n');
  assert.equal(chunks.join(''), '系统找不到指定的路径。\r\n');
  client.close();
});

test('valid UTF-8 that is really the start of GBK text is re-decoded', unlessNoGbk, () => {
  const spawnImpl = fakeSpawn(() => {});
  const client = openJsonRpcProcess({ command: 'agent', spawnImpl, platform: 'win32' });
  // “系统” in GBK is `CF B5 CD B3`, which is also two valid UTF-8 sequences: “ϵͳ”.
  spawnImpl.children[0].stderr.emit('data', Buffer.concat([GBK_PATH_ERROR.subarray(0, 4), Buffer.from('\n')]));
  assert.equal(client.stderrText(), '系统\n');
  client.close();
});

test('a normal UTF-8 message with accented letters is not re-decoded', () => {
  const spawnImpl = fakeSpawn(() => {});
  const client = openJsonRpcProcess({ command: 'agent', spawnImpl, platform: 'win32' });
  const text = 'Größe: Prüfung fehlgeschlagen\n';
  spawnImpl.children[0].stderr.emit('data', Buffer.from(text, 'utf8'));
  assert.equal(client.stderrText(), text);
  client.close();
});

test('stderr bytes that are not text do not throw and do not stop the exchange', async () => {
  const spawnImpl = fakeSpawn((process, frame) => {
    if (frame?.method === 'ping') process.say({ jsonrpc: '2.0', id: frame.id, result: 'pong' });
  });
  const client = openJsonRpcProcess({ command: 'agent', spawnImpl, platform: 'win32' });
  assert.doesNotThrow(() => spawnImpl.children[0].stderr.emit('data', Buffer.from([0x81, 0x40, 0xff, 0xfe, 0x0a])));
  assert.match(client.stderrText(), /\n$/);
  assert.equal(await client.request('ping'), 'pong');
  client.close();
});

test('a JSON-RPC frame is not touched by the stderr decoding', async () => {
  const stderrChunks = [];
  const spawnImpl = fakeSpawn(() => {});
  const client = openJsonRpcProcess({
    command: 'agent', spawnImpl, platform: 'win32', onStderr: (text) => stderrChunks.push(text),
  });
  const child = spawnImpl.children[0];
  child.stderr.emit('data', Buffer.concat([GBK_PATH_ERROR, Buffer.from('\n')]));
  const pending = client.request('read');
  // The frame is UTF-8 and carries non-ASCII text: it must arrive exactly as sent.
  child.stdout.emit('data', Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { text: '中文答案 ✓' } })}\n`, 'utf8'));
  assert.deepEqual(await pending, { text: '中文答案 ✓' });
  assert.equal(stderrChunks.join(''), '系统找不到指定的路径。\n');
  client.close();
});

test('the code page fallback is only used on Windows', unlessNoGbk, () => {
  const spawnImpl = fakeSpawn(() => {});
  const client = openJsonRpcProcess({ command: 'agent', spawnImpl, platform: 'linux' });
  spawnImpl.children[0].stderr.emit('data', Buffer.concat([GBK_PATH_ERROR, Buffer.from('\n')]));
  assert.match(client.stderrText(), /\uFFFD/);
  assert.notEqual(client.stderrText(), '系统找不到指定的路径。\n');
  client.close();
});
