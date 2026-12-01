/**
 * `src/child-env.js`: how a child environment is composed.
 *
 * Windows treats environment names case-insensitively: a variable one layer
 * writes `Path` and the next `PATH` is one variable, and the last layer wins.
 * Unix keeps them apart. The regression these tests pin is the Windows shell
 * facts (`SystemRoot`, `WINDIR`, `ComSpec`, `PATHEXT`) surviving a launch
 * merge unchanged: a harness that starts PowerShell reads them, and a
 * launcher that dropped or rewrote one would fail before it printed anything.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { childEnvValue, mergeChildEnv, removeChildEnv } from '../src/child-env.js';

const ROOT = 'D:\\WinNT';
const SYSTEM32 = `${ROOT}\\System32`;

test('a Windows merge treats differently spelled names as one variable', () => {
  const merged = mergeChildEnv('win32',
    { Path: `${SYSTEM32};D:\\tools`, SystemRoot: ROOT, windir: ROOT },
    { PATH: 'D:\\custom\\bin' },
    { ComSpec: `${SYSTEM32}\\cmd.exe` });
  assert.deepEqual(merged, {
    PATH: 'D:\\custom\\bin',
    SystemRoot: ROOT,
    windir: ROOT,
    ComSpec: `${SYSTEM32}\\cmd.exe`,
  });
});

test('the Windows shell facts survive a launch merge with their values intact', () => {
  const ambient = {
    SystemRoot: ROOT,
    WINDIR: ROOT,
    ComSpec: `${SYSTEM32}\\cmd.exe`,
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    Path: `${SYSTEM32};D:\\tools`,
  };
  const merged = mergeChildEnv('win32', ambient, { DSH_PERMISSION_MODE: 'workspace-write' });
  assert.equal(merged.SystemRoot, ROOT, 'the real root, not a placeholder');
  assert.equal(merged.WINDIR, ROOT);
  assert.equal(merged.ComSpec, ambient.ComSpec);
  assert.equal(merged.PATHEXT, ambient.PATHEXT);
  assert.equal(merged.Path, ambient.Path);
  assert.equal(merged.DSH_PERMISSION_MODE, 'workspace-write', 'the layer that was added lands');
  assert.ok(!Object.values(merged).some((value) => typeof value === 'string' && value.includes('%SystemRoot%')),
    'no layer turns the root into an unexpanded variable');
});

test('a later layer wins regardless of the spelling it uses', () => {
  const merged = mergeChildEnv('win32', { SystemRoot: 'C:\\Windows', KEEP: 'yes' }, { SYSTEMROOT: ROOT });
  assert.equal(childEnvValue(merged, 'SystemRoot', 'win32'), ROOT);
  assert.equal(merged.KEEP, 'yes');
  assert.equal(Object.keys(merged).filter((name) => name.toUpperCase() === 'SYSTEMROOT').length, 1,
    'one environment entry, not both spellings');
});

test('outside Windows names are case-sensitive', () => {
  const merged = mergeChildEnv('linux', { Path: '/one', HOME: '/home/person' }, { PATH: '/two' });
  assert.deepEqual(merged, { Path: '/one', HOME: '/home/person', PATH: '/two' });
});

test('a merge skips empty, missing and non-object layers', () => {
  assert.deepEqual(mergeChildEnv('win32', null, undefined, [], 'not a layer', 42, { ONLY: 'kept' }), { ONLY: 'kept' });
  assert.deepEqual(mergeChildEnv('win32'), {});
});

test('a Windows lookup finds any spelling, while an exact match comes first', () => {
  assert.equal(childEnvValue({ SYSTEMROOT: ROOT }, 'SystemRoot', 'win32'), ROOT);
  assert.equal(childEnvValue({ SYSTEMROOT: ROOT }, 'SystemRoot', 'linux'), undefined);
  const both = { Path: 'exact', PATH: 'other' };
  assert.equal(childEnvValue(both, 'Path', 'win32'), 'exact');
  assert.equal(childEnvValue(both, 'PATH', 'win32'), 'other');
  assert.equal(childEnvValue(null, 'SystemRoot', 'win32'), undefined);
});

test('a Windows removal takes every spelling, and Unix only the one named', () => {
  const windows = { SystemRoot: ROOT, SYSTEMROOT: 'C:\\Windows', Path: SYSTEM32 };
  removeChildEnv(windows, 'systemroot', 'win32');
  assert.deepEqual(windows, { Path: SYSTEM32 });

  const unix = { Path: '/one', PATH: '/two' };
  removeChildEnv(unix, 'PATH', 'linux');
  assert.deepEqual(unix, { Path: '/one' });
});

test('the module never invents a Windows root that the parent did not have', () => {
  const merged = mergeChildEnv('win32', { Path: SYSTEM32, OTHER: 'kept' });
  assert.equal(Object.hasOwn(merged, 'SystemRoot'), false);
  assert.equal(Object.hasOwn(merged, 'WINDIR'), false);
  assert.equal(merged.Path, SYSTEM32);
});
