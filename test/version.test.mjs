import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEVELOPMENT_VERSION, PLUGIN_NAME, VERSION, manifestVersion, versionFrom } from '../src/version.js';

/**
 * `src/version.js` reads the manifest once, so the module's own `VERSION` is
 * checked against the real `package.json`, and the helpers are exercised on
 * temporary manifests for the missing / broken fallback. A version bump only
 * touches `package.json`: nothing here hard-codes a release number.
 */

const PACKAGE_JSON = new URL('../package.json', import.meta.url);

/** A scratch directory, optionally holding one `package.json`; removed after the test. */
function scratch(t, contents) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-version-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  if (contents !== undefined) fs.writeFileSync(path.join(directory, 'package.json'), contents);
  return directory;
}

test('VERSION is the package.json version', () => {
  const manifest = JSON.parse(fs.readFileSync(PACKAGE_JSON, 'utf8'));
  assert.equal(VERSION, manifest.version);
  assert.match(VERSION, /^\d+\.\d+\.\d+/);
  assert.notEqual(VERSION, DEVELOPMENT_VERSION);
});

test('PLUGIN_NAME is the installed plugin id', () => {
  assert.equal(PLUGIN_NAME, 'dsh-agent-deck');
});

test('manifestVersion reads the version field of a manifest', (t) => {
  const directory = scratch(t, JSON.stringify({ name: 'fixture', version: '9.8.7' }));
  const file = path.join(directory, 'package.json');
  assert.equal(manifestVersion(file), '9.8.7');
  assert.equal(manifestVersion(pathToFileURL(file)), '9.8.7', 'a file URL works like the module URL');
});

test('a missing manifest falls back to the development version', (t) => {
  const missing = path.join(scratch(t), 'package.json');
  assert.equal(manifestVersion(missing), undefined);
  assert.equal(versionFrom(missing), DEVELOPMENT_VERSION);
});

test('a broken manifest falls back to the development version', (t) => {
  const broken = path.join(scratch(t, '{"version": "9.8.7"'), 'package.json');
  assert.equal(manifestVersion(broken), undefined);
  assert.equal(versionFrom(broken), DEVELOPMENT_VERSION);
});

test('a manifest without a usable version falls back to the development version', (t) => {
  const manifests = [{}, { version: '' }, { version: '   ' }, { version: 42 }, { version: null }, null, 'not an object'];
  for (const manifest of manifests) {
    const file = path.join(scratch(t, JSON.stringify(manifest)), 'package.json');
    assert.equal(manifestVersion(file), undefined, JSON.stringify(manifest));
    assert.equal(versionFrom(file), DEVELOPMENT_VERSION, JSON.stringify(manifest));
  }
});
