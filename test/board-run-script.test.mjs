import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createBoardRunArgv, inspectBoardRunScript } from '../src/board-run-script.js';

async function fixture(t) {
  const base = await mkdtemp(path.join(os.tmpdir(), 'dsh-run-script-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'checkout');
  await mkdir(root);
  return { base, root, script: text => writeFile(path.join(root, 'pandacode-run.sh'), text) };
}

test('project run scripts expose only bounded UTF-8 metadata', async t => {
  const { root, script } = await fixture(t);
  const path = 'pandacode-run.sh';
  assert.equal(await inspectBoardRunScript(root), null);
  await script('#!/bin/sh\nprintf "does not run during inspection"\n');
  assert.deepEqual(await inspectBoardRunScript(root), { path });
  await script('#!/bin/sh\r\n  # pandacode-preview: http://127.0.0.1:4321\r\nnode app.mjs\r\n');
  assert.deepEqual(await inspectBoardRunScript(root), { path, previewUrl: 'http://127.0.0.1:4321/' });
  await script('#!/bin/sh\n# pandacode-preview: ./generated//index.HTML\n');
  assert.deepEqual(await inspectBoardRunScript(root), { path, previewPath: 'generated/index.HTML' });
  for (const invalid of ['', '\u0000a', Buffer.from([0xff]), 'x'.repeat(65537),
    '# pandacode-preview: index.html\n# pandacode-preview: a.svg',
    '# pandacode-preview: https://me:passwd@example.invalid/', '# pandacode-preview: file:///x.html',
    '# pandacode-preview: ../out.html', '# pandacode-preview: generated/.secret/a.svg',
    '# pandacode-preview: C:/absolute/index.html', '# pandacode-preview: generated\\index.svg',
    '# pandacode-preview: /absolute/index.html', '# pandacode-preview: app.js']) {
    await script(invalid);
    await assert.rejects(inspectBoardRunScript(root), { code: 'AGENT_HUB_INVALID' });
  }
  await script('x'.repeat(65536));
  assert.deepEqual(await inspectBoardRunScript(root), { path });
});

test('run preview rejects an outside junction and a non-file destination', async t => {
  const { base, root, script } = await fixture(t);
  const outside = path.join(base, 'outside');
  await mkdir(outside);
  await symlink(outside, path.join(root, 'redirect'), 'junction');
  await script('# pandacode-preview: redirect/future.svg');
  await assert.rejects(inspectBoardRunScript(root), { code: 'AGENT_HUB_INVALID' });
  await mkdir(path.join(root, 'index.html'));
  await script('# pandacode-preview: index.html');
  await assert.rejects(inspectBoardRunScript(root), { code: 'AGENT_HUB_INVALID' });
  await script('# pandacode-preview: index.html/nested.svg');
  assert.deepEqual(await inspectBoardRunScript(root), { path: 'pandacode-run.sh', previewPath: 'index.html/nested.svg' });
});

test('run launch uses a fixed local shell and rejects Windows WSL launchers', async t => {
  const { root, script } = await fixture(t);
  const unix = { terminalEnvironment: async () => ({ platform: 'linux' }) };
  await assert.rejects(createBoardRunArgv(root, unix), { code: 'AGENT_HUB_INVALID' });
  await script('#!/bin/sh\necho hello\n');
  assert.deepEqual(await createBoardRunArgv(root, unix), ['/bin/sh', './pandacode-run.sh']);
  const bash = 'D:\\Dev Tools\\Git\\bin\\bash.exe';
  const signal = new AbortController().signal;
  const windows = {
    terminalEnvironment: async observed => {
      assert.equal(observed, signal);
      return { platform: 'windows' };
    },
    resolveExecutable: async (name, _env, observed) => {
      assert.equal(name, 'bash.exe');
      assert.equal(observed, signal);
      return bash;
    },
  };
  assert.deepEqual(await createBoardRunArgv(root, windows, signal),
    [bash, '--noprofile', '--norc', '--posix', '--', './pandacode-run.sh']);
  windows.resolveExecutable = async name => name === 'bash.exe' ? 'C:\\Windows\\System32\\bash.exe' : null;
  await assert.rejects(createBoardRunArgv(root, windows, signal), { code: 'AGENT_HUB_INVALID' });
});
