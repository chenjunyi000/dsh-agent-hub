import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openLineProcess } from '../src/line-process.js';
import { createDiagnosticReader, openJsonRpcProcess, RpcError } from '../src/jsonrpc-stdio.js';

// CP936/GBK bytes of “系统找不到指定的路径。” — what Pi, Muse or ZCode writes
// to stderr on a Chinese Windows when the path it was given is missing.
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

/** A program over a fake stdio: nothing is answered unless the test says so. */
function fakeProgram() {
  const fake = { child: null, spawnOptions: null };
  fake.spawnImpl = (command, args, options) => {
    fake.spawnOptions = { command, args, options };
    const child = new EventEmitter();
    fake.child = child;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = Object.assign(new EventEmitter(), {
      writable: true,
      write: () => true,
      end() { child.stdin.writable = false; },
    });
    return child;
  };
  return fake;
}

test('A write that meets a program already gone is not an uncaught exception', async () => {
  // The program's stdin reports a failed write as an `error` event,
  // asynchronously. Without a listener that would crash the host process;
  // here it only means nothing more can be sent. Both transports.
  const epipe = () => Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });

  const lines = fakeProgram();
  const lineProgram = openLineProcess({ command: 'agent', spawnImpl: lines.spawnImpl, platform: 'linux' });
  lineProgram.close();
  assert.doesNotThrow(() => lines.child.stdin.emit('error', epipe()));
  assert.equal(lineProgram.send({ type: 'x' }), false, 'and a send is refused, not thrown');

  const rpc = fakeProgram();
  const rpcProgram = openJsonRpcProcess({ command: 'agent', spawnImpl: rpc.spawnImpl, platform: 'linux' });
  // A request that was waiting when the program went rejects, and a later one is refused.
  const waiting = rpcProgram.request('waiting');
  rpcProgram.close();
  await assert.rejects(waiting, (error) => error instanceof RpcError && error.code === 'CLOSED');
  await assert.rejects(rpcProgram.request('x'), (error) => error instanceof RpcError && error.code === 'CLOSED');
  assert.doesNotThrow(() => {
    rpc.child.stdin.emit('error', epipe());
    rpcProgram.notify('x');
  });
});

test('A frame the handler fails on is counted and reported, never mistaken for silence', () => {
  const fake = fakeProgram();
  const seen = [];
  const program = openLineProcess({
    command: 'agent',
    spawnImpl: fake.spawnImpl,
    platform: 'linux',
    onFrame() { throw new Error('a driver bug'); },
    onFrameError: (error) => seen.push(error.message),
  });
  assert.doesNotThrow(() => fake.child.stdout.emit('data', '{"type":"frame"}\nnot json\n{"type":"frame-2"}\n'));
  assert.equal(program.frameErrors(), 2, 'both frames reached the handler');
  assert.deepEqual(seen, ['a driver bug', 'a driver bug']);
  // Without `onFrameError` the failure is still contained and still counted.
  const quiet = fakeProgram();
  const quietProgram = openLineProcess({ command: 'agent', spawnImpl: quiet.spawnImpl, platform: 'linux', onFrame() { throw new Error('bug'); } });
  assert.doesNotThrow(() => quiet.child.stdout.emit('data', '{"type":"frame"}\n'));
  assert.equal(quietProgram.frameErrors(), 1);
});

test('endInput closes the program\'s input without ending the program', async () => {
  const fake = fakeProgram();
  const program = openLineProcess({ command: 'agent', spawnImpl: fake.spawnImpl, platform: 'linux' });
  assert.equal(program.endInput(), true);
  assert.equal(fake.child.stdin.writable, false);
  assert.equal(program.send({ type: 'x' }), false);
  assert.equal(program.alive, true, 'the program itself is still running until it exits on EOF');
  assert.equal(program.endInput(), false, 'once only');
  fake.child.emit('close', 0);
  assert.deepEqual(await program.closed, { code: 0, error: null });
});

test('The program gets the caller\'s variables on top of the inherited environment, and a refused launch never starts', async () => {
  // PATH carries the installed-tool folders of the platform asked for (`launch.js` `widenPath`).
  const plain = fakeProgram();
  openLineProcess({ command: 'agent', args: ['rpc'], env: { OWN: '1' }, envRemove: ['GONE'], spawnImpl: plain.spawnImpl, platform: 'linux' });
  assert.deepEqual([plain.spawnOptions.command, plain.spawnOptions.args], ['agent', ['rpc']]);
  const env = plain.spawnOptions.options.env;
  assert.equal(env.OWN, '1');
  assert.equal(env.GONE, undefined);
  const pathKey = Object.keys(process.env).find((key) => /^path$/i.test(key));
  assert.ok(env[pathKey].includes('/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin'), 'the system folders of the platform asked for');

  // A real shim in a private folder whose package declares a shell as its entry: refused, as a
  // program that failed to start. Nothing is started.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-line-launch-'));
  try {
    const write = (file, text) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    };
    write(path.join(root, 'node_modules', 'cline', 'package.json'), JSON.stringify({ bin: { cline: 'CMD.exe' } }));
    write(path.join(root, 'node_modules', 'cline', 'CMD.exe'), '');
    write(path.join(root, 'cline.cmd'), '');
    const refused = fakeProgram();
    const program = openLineProcess({ command: path.join(root, 'cline.cmd'), spawnImpl: refused.spawnImpl, platform: 'win32' });
    assert.equal(refused.spawnOptions, null, 'nothing was started');
    assert.equal(program.send({ type: 'x' }), false);
    const closed = await program.closed;
    assert.equal(closed.error?.message, 'The npm harness executable must not be a shell.');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('The diagnostic reader is exported for the line protocol and settles a last partial line', () => {
  assert.equal(typeof createDiagnosticReader, 'function');
  const chunks = [];
  const reader = createDiagnosticReader('win32', (text) => chunks.push(text));
  reader.push(Buffer.from('ok\n'));
  reader.push(Buffer.from('tail'));
  assert.deepEqual(chunks, ['ok\n'], 'only a complete line is emitted');
  assert.equal(reader.peek(), 'tail', 'the partial line is visible without being consumed');
  reader.end();
  assert.deepEqual(chunks, ['ok\n', 'tail'], 'end() flushes the partial line once');
  assert.equal(reader.peek(), '');
  reader.end();
  assert.deepEqual(chunks, ['ok\n', 'tail'], 'ending twice emits nothing again');
});

test('GBK stderr from a line-protocol program is decoded to readable Chinese', unlessNoGbk, () => {
  const fake = fakeProgram();
  const chunks = [];
  const program = openLineProcess({
    command: 'pi', spawnImpl: fake.spawnImpl, platform: 'win32', onStderr: (text) => chunks.push(text),
  });
  const line = Buffer.concat([GBK_PATH_ERROR, Buffer.from('\r\n', 'latin1')]);
  // Split inside a GBK pair: the line is decoded as a whole, not per chunk.
  fake.child.stderr.emit('data', line.subarray(0, 5));
  fake.child.stderr.emit('data', line.subarray(5));
  assert.equal(program.stderrText(), '系统找不到指定的路径。\r\n');
  assert.deepEqual(chunks, ['系统找不到指定的路径。\r\n'], 'onStderr already has readable text, one complete line');
  assert.doesNotMatch(chunks.join(''), /\uFFFD/);
  program.close();
});

test('UTF-8 stderr, Chinese included, is kept byte for byte and flushed on close', () => {
  const fake = fakeProgram();
  const chunks = [];
  const program = openLineProcess({
    command: 'pi', spawnImpl: fake.spawnImpl, platform: 'win32', onStderr: (text) => chunks.push(text),
  });
  const text = '错误：找不到配置文件\n第二行没有换行';
  const bytes = Buffer.from(text, 'utf8');
  // Split inside the three bytes of “错”: a chunk boundary is not a character boundary.
  fake.child.stderr.emit('data', bytes.subarray(0, 2));
  fake.child.stderr.emit('data', bytes.subarray(2));
  assert.deepEqual(chunks, ['错误：找不到配置文件\n'], 'a complete line arrives synchronously');
  assert.equal(program.stderrText(), text, 'the line with no newline is visible before close');
  program.close();
  assert.equal(program.stderrText(), text);
  assert.deepEqual(chunks, ['错误：找不到配置文件\n', '第二行没有换行'], 'close flushes the last partial line once');
});

test('A stdout frame is not touched by the stderr decoding', () => {
  const fake = fakeProgram();
  const frames = [];
  const program = openLineProcess({
    command: 'pi', spawnImpl: fake.spawnImpl, platform: 'win32', onFrame: (frame) => frames.push(frame),
  });
  fake.child.stderr.emit('data', Buffer.concat([GBK_PATH_ERROR, Buffer.from('\n')]));
  const frame = { type: 'message', text: '中文答案 ✓' };
  fake.child.stdout.emit('data', Buffer.from(`${JSON.stringify(frame)}\n`, 'utf8'));
  assert.deepEqual(frames, [frame], 'the JSON line is parsed as UTF-8, exactly as sent');
  program.close();
});

test('The code page fallback is only used on Windows', unlessNoGbk, () => {
  const fake = fakeProgram();
  const program = openLineProcess({ command: 'pi', spawnImpl: fake.spawnImpl, platform: 'linux' });
  fake.child.stderr.emit('data', Buffer.concat([GBK_PATH_ERROR, Buffer.from('\n')]));
  assert.match(program.stderrText(), /\uFFFD/);
  assert.notEqual(program.stderrText(), '系统找不到指定的路径。\n');
  program.close();
});

test('stderrText keeps the last 256 KiB', () => {
  const fake = fakeProgram();
  const program = openLineProcess({ command: 'pi', spawnImpl: fake.spawnImpl, platform: 'linux' });
  const line = Buffer.from(`${'x'.repeat(64 * 1024)}\n`, 'latin1');
  for (let index = 0; index < 5; index += 1) fake.child.stderr.emit('data', line);
  assert.equal(program.stderrText().length, 256 * 1024);
  program.close();
});
