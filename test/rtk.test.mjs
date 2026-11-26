import assert from 'node:assert/strict';
import test from 'node:test';
import { createRtk } from '../src/rtk.js';

test('RTK discovery checks the resolved executable and refreshes its cached version', async () => {
  const calls = [];
  let status = { code: 0, stdout: 'rtk 0.37.1\r\nmore' };
  let at = 0;
  const service = createRtk({
    platform: 'win32',
    env: { PATH: 'C:\\tools' },
    now: () => at,
    resolve: async name => name === 'rtk' ? 'C:\\tools\\rtk.exe' : assert.fail('unexpected installer lookup'),
    run: async (...args) => { calls.push(args); return status; },
  });
  assert.equal(service.cached().available, false);
  const [first, second] = await Promise.all([service.get(), service.get({ refresh: true })]);
  assert.deepEqual(first, { available: true, version: '0.37.1', canInstall: false });
  assert.equal(second, first);
  assert.deepEqual(calls[0], ['C:\\tools\\rtk.exe', ['--version'], { env: { PATH: 'C:\\tools' }, timeoutMs: 5_000 }]);
  assert.equal(calls.length, 1);
  status = { code: null, timedOut: true, stdout: 'rtk 0.37.1' };
  at = 29_999;
  assert.equal(await service.get(), first);
  at++;
  assert.deepEqual(await service.get(), { available: false, version: '', canInstall: false });
  assert.equal(service.cached().available, false);
  await assert.rejects(service.install(), { code: 'AGENT_HUB_INVALID', message: /operating system/ });
  assert.equal(calls.length, 3);
});

test('the explicit installer uses bounded Homebrew argv and verifies RTK afterwards', async () => {
  const launched = Promise.withResolvers();
  const complete = Promise.withResolvers();
  let installed = false;
  const service = createRtk({
    platform: 'darwin',
    env: { PATH: '/caller/bin', HOMEBREW_NO_AUTO_UPDATE: '0' },
    resolve: async name => name === 'brew' || installed ? '/opt/homebrew/bin/' + name : null,
    run: async (file, args, options) => {
      if (file.endsWith('/rtk')) return { code: 0, stdout: 'rtk 0.37.1' };
      assert.equal(file, '/opt/homebrew/bin/brew');
      assert.deepEqual(args, ['install', 'rtk']);
      assert.equal(options.timeoutMs, 600_000);
      assert.equal(options.env.PATH, '/caller/bin');
      assert.equal(options.env.HOMEBREW_NO_AUTO_UPDATE, '1');
      assert.equal(options.env.NONINTERACTIVE, '1');
      launched.resolve();
      await complete.promise;
      installed = true;
      return { code: 0 };
    },
  });
  assert.deepEqual(await service.get(), { available: false, version: '', canInstall: true });
  const install = service.install();
  await launched.promise;
  await assert.rejects(service.install(), { code: 'AGENT_HUB_CONFLICT' });
  complete.resolve();
  assert.deepEqual(await install, { available: true, version: '0.37.1', canInstall: true });
  assert.equal(service.cached().available, true);
});

test('a finished installer must leave a runnable RTK and a timed out installer can be retried', async () => {
  let answer = { timedOut: true, code: null };
  const service = createRtk({
    platform: 'linux',
    resolve: async name => name === 'brew' ? '/home/linuxbrew/bin/brew' : null,
    run: async () => answer,
  });
  await assert.rejects(service.install(), /timed out/);
  answer = { code: 0 };
  await assert.rejects(service.install(), /could not be found/);
});
