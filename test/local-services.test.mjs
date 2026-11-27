import assert from 'node:assert/strict';
import test from 'node:test';
import { listLocalServices } from '../src/local-services.js';

test('Windows services have deterministic numeric loopback URLs and display-only process names', async () => {
  const rows = [
    { address: '::', port: 3100, process: 'IPv6 fallback' },
    { address: '0.0.0.0', port: 3100, process: 'zeta' },
    { address: '127.0.0.1', port: 3100, process: 'C:\\private\\中国\u202e\u0000' },
    { address: '0:0:0:0:0:0:0:1', port: 3200, process: 'node' },
    { address: '::ffff:127.0.0.2', port: 3300, process: 'node' },
    { address: '127.0.0.2', port: 3400 },
    { address: '::ffff:192.0.2.1', port: 3500, process: 'not loopback' },
    { address: '192.0.2.1', port: 3600, process: 'not loopback' },
    { address: 'fe80::1%12', port: 3700, process: 'not loopback' },
    { address: '127.0.0.1@fake.example', port: 3800 },
    { address: '127.0.0.1', port: 65536 },
    null,
  ];
  const execute = async (executable, args, options) => {
    assert.equal(executable, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    assert.match(args.at(-1), /Get-NetTCPConnection -State Listen/);
    assert.equal(options.windowsHide, true);
    assert.deepEqual(options.env, { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows' });
    return { stdout: '\ufeff' + JSON.stringify(rows) };
  };
  const options = { platform: 'win32', env: { SYSTEMROOT: 'C:\\Windows', OTHER: 'exclude' }, execute };
  assert.deepEqual(await listLocalServices(options), { services: [
    { port: 3100, process: '中国', url: 'http://127.0.0.1:3100' },
    { port: 3200, process: 'node', url: 'http://[::1]:3200' },
    { port: 3300, process: 'node', url: 'http://[::ffff:7f00:2]:3300' },
    { port: 3400, process: '本地进程', url: 'http://127.0.0.2:3400' },
  ], truncated: false });
  const ordered = await listLocalServices(options);
  rows.reverse();
  assert.deepEqual(await listLocalServices(options), ordered);
});

test('Windows service inventory reports bounded results and rejects unreadable output', async () => {
  const rows = Array.from({ length: 513 }, (_, index) => ({ address: '127.0.0.1', port: 3000 + index, process: 'node' }));
  const options = { platform: 'win32', execute: async () => ({ stdout: JSON.stringify(rows) }) };
  const { services, truncated } = await listLocalServices(options);
  assert.equal(truncated, true);
  assert.equal(services.length, 512);
  assert.equal(services.at(-1).port, 3511);
  for (const stdout of ['not json', '{}']) {
    await assert.rejects(listLocalServices({ ...options, execute: async () => ({ stdout }) }),
      { code: 'LOCAL_SERVICES_UNAVAILABLE' });
  }
});

test('lsof NUL records keep only listening TCP sockets and support an empty snapshot', async () => {
  const records = [
    'p42', 'cnode development', '\nf9', 'tIPv6', 'PTCP', 'TST=LISTEN', 'n*:3000',
    '\nf11', 'tIPv4', 'PTCP', 'TST=ESTABLISHED', 'n127.0.0.1:4000',
    '\nf12', 'tIPv4', 'PUDP', 'TST=LISTEN', 'n127.0.0.1:5000',
    '\np43', 'cpython', '\nf10', 'tIPv4', 'PTCP', 'TST=LISTEN', 'n*:6000',
    '\n',
  ].join('\0');
  const options = { platform: 'darwin', find: async name => `/usr/bin/${name}`, execute: async (command, args) => {
    assert.equal(command, '/usr/bin/lsof');
    assert.ok(args.includes('-F0pcfPtTn'));
    return { stdout: records };
  } };
  assert.deepEqual(await listLocalServices(options), { services: [
    { port: 3000, process: 'node development', url: 'http://[::1]:3000' },
    { port: 6000, process: 'python', url: 'http://127.0.0.1:6000' },
  ], truncated: false });
  const noListeners = { ...options, execute: async () => { throw Object.assign(new Error('No listeners'), { code: 1 }); } };
  assert.deepEqual(await listLocalServices(noListeners), { services: [], truncated: false });
});

test('Linux ss discovery distinguishes IPv4 and IPv6 wildcard listeners and handles unreported process names', async () => {
  const fixtures = {
    '-4': 'LISTEN 0 64 127.0.0.1:3100 0.0.0.0:* users:(("node",pid=1,fd=1))\nLISTEN 0 64 192.0.2.1:9000 0.0.0.0:*\n',
    '-6': 'LISTEN 0 64 *:3100 *:*\nLISTEN 0 64 *:3200 *:*\n',
  };
  assert.deepEqual(await listLocalServices({ platform: 'linux',
    find: async name => name === 'ss' ? '/usr/bin/ss' : null,
    execute: async (command, args) => {
      assert.equal(command, '/usr/bin/ss');
      return { stdout: fixtures[args[0]] };
    },
  }), { services: [
    { port: 3100, process: 'node', url: 'http://127.0.0.1:3100' },
    { port: 3200, process: '本地进程', url: 'http://[::1]:3200' },
  ], truncated: false });
});

test('unsupported systems and canceled requests avoid starting an inspection', async () => {
  const execute = async () => assert.fail('Unexpected system command');
  await assert.rejects(listLocalServices({ platform: 'unsupported', execute }), { code: 'LOCAL_SERVICES_UNSUPPORTED' });
  await assert.rejects(listLocalServices({ platform: 'linux', find: async () => null, execute }),
    { code: 'LOCAL_SERVICES_UNSUPPORTED' });
  await assert.rejects(listLocalServices({ signal: AbortSignal.abort(), execute }), { name: 'AbortError' });
});
