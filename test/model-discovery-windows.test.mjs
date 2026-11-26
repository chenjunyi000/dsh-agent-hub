/**
 * Windows-only regression for the default model-discovery command runner.
 *
 * `opencode` is installed as an npm `.cmd` shim; `execFile('opencode', …)`
 * cannot start it directly. The module runs the package's declared entry.
 * This test uses a throwaway package on PATH to isolate the real installation.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createModelDiscovery } from '../src/model-discovery.js';

function makeStore() {
  const sections = new Map();
  return {
    get() { return { providers: [] }; },
    getSection(name) { return name === 'modelCatalog' ? sections.get(name) : undefined; },
    setSection(name, value) {
      if (name !== 'modelCatalog') throw new Error(`unexpected section ${name}`);
      sections.set(name, value);
    },
  };
}

test('the default runner starts an npm .cmd shim on Windows', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-md-cmd-'));
  const shim = path.join(dir, 'opencode.cmd');
  const pkg = path.join(dir, 'node_modules', 'opencode-ai');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(shim, '@echo off\r\nexit /b 99\r\n');
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ bin: { opencode: 'entry.js' } }));
  fs.writeFileSync(path.join(pkg, 'entry.js'), 'console.log("opencode-go/deepseek-v4.1-flash\\nopencode-go/kimi-k3");\n');
  const previous = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${previous ?? ''}`;
  t.after(() => {
    process.env.PATH = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const models = createModelDiscovery({ store: makeStore(), secrets: { get: () => '' }, configDir: dir });
  const entry = await models.discoverAgent('opencode', { force: true });
  assert.equal(entry.ok, true, entry.error ?? 'discovery failed');
  assert.deepEqual(entry.models.map((model) => model.id), [
    'opencode-go/deepseek-v4.1-flash',
    'opencode-go/kimi-k3',
  ]);
  assert.ok(entry.models.every((model) => model.source === 'opencode'));
});
