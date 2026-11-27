import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { searchProjectContent } from '../src/project-content-search.js';

const native = process.platform === 'win32' ? 'rg.exe' : 'rg';
const rgPath = (process.env.PATH ?? '').split(path.delimiter)
  .map(entry => path.resolve(entry.replace(/^"(.*)"$/, '$1'), native))
  .find(file => {
    try {
      execFileSync(file, ['--version'], { stdio: 'ignore', windowsHide: true, timeout: 1000 });
      return true;
    } catch {
      return false;
    }
  });
const options = { skip: rgPath ? false : 'ripgrep is unavailable' };
const resolver = { resolveRgPath: () => rgPath };

async function fixture(t) {
  const temp = await realpath(os.tmpdir());
  const base = await mkdtemp(path.join(temp, 'agent-hub-text-search-'));
  const root = path.join(base, 'project');
  await mkdir(root);
  t.after(async () => {
    const resolved = await realpath(base);
    assert.match(path.relative(temp, resolved), /^agent-hub-text-search-[^/\\]+$/);
    await rm(resolved, { recursive: true, force: true });
  });
  return {
    root, base,
    async write(file, contents) {
      const destination = path.join(root, file);
      await mkdir(path.dirname(destination), { recursive: true });
      await writeFile(destination, contents);
    },
    search(query, options = {}) { return searchProjectContent(root, query, { ...resolver, ...options }); },
  };
}

test('project search groups matches by source path and reports line numbers and UTF-16 ranges', options, async t => {
  const { write, search } = await fixture(t);
  await write('中文 dir/a #.ts', 'before\r\n    // héllo 🐈 useState then USESTATE\r\n');
  await write('base.txt', '\nuseState(useState)');
  await write('last.txt', '💡'.repeat(180) + 'useState' + '💡'.repeat(320));
  assert.deepEqual(await search('usestate'), {
    files: [
      { path: 'base.txt', matches: [{ line: 2, text: 'useState(useState)', ranges: [[0, 8], [9, 17]] }] },
      { path: 'last.txt', matches: [{ line: 1, text: '💡'.repeat(40) + 'useState' + '💡'.repeat(252), ranges: [[80, 88]] }] },
      { path: '中文 dir/a #.ts', matches: [{ line: 2, text: '// héllo 🐈 useState then USESTATE', ranges: [[12, 20], [26, 34]] }] },
    ],
    truncated: false,
  });
});

test('project search applies case, literal and whole-word options without losing zero-width alternatives', options, async t => {
  const { write, search } = await fixture(t);
  await write('check.txt', 'Token\ntoken\ntokens\n@foo foo() groceries\nbeta');
  const lines = async (query, options) => (await search(query, options)).files.flatMap(file => file.matches.map(match => match.line));
  assert.deepEqual(await lines('token', { matchCase: true }), [2, 3]);
  assert.deepEqual(await lines('token', { wholeWord: true }), [1, 2]);
  assert.deepEqual(await lines('@foo', { wholeWord: true }), [4]);
  assert.deepEqual(await lines('foo()', { wholeWord: true }), [4]);
  assert.deepEqual(await lines('tok.ns?$', { regex: true }), [1, 2, 3]);
  assert.deepEqual(await lines('tok.ns?$'), []);
  assert.deepEqual(await lines('beta|$', { regex: true }), [5]);
  await assert.rejects(search('(', { regex: true }), { code: 'AGENT_HUB_INVALID' });
});

test('project search evaluates absolute anchors per source line', options, async t => {
  const { write, search } = await fixture(t);
  await write('anchors.txt', 'prefix match\nmatch\r\nmatched\nMATCH\n\\Amatch\\z');
  const answer = await search('\\Amatch\\z', { regex: true });
  assert.deepEqual(answer.files[0].matches.map(({ line, text, ranges }) => [line, text, ranges]), [
    [2, 'match', [[0, 5]]],
    [4, 'MATCH', [[0, 5]]],
  ]);
  const literal = await search('\\\\Amatch\\\\z', { regex: true });
  assert.deepEqual(literal.files[0].matches.map(({ line }) => line), [5]);
  await assert.rejects(search('[\\A]', { regex: true }), { code: 'AGENT_HUB_INVALID' });
});

test('project search skips ignored, binary, non-UTF-8, oversized and externally linked content', options, async t => {
  const { root, base, write, search } = await fixture(t);
  await write('.gitignore', 'hidden.txt\n');
  await write('hidden.txt', 'needle');
  await write('node_modules/hidden.js', 'needle');
  await write('.git/hidden', 'needle');
  await write('invalid.bin', Buffer.concat([Buffer.from([255]), Buffer.from('needle')]));
  await write('binary.bin', 'needle\0');
  await write('oversized.txt', 'needle'.padEnd(1024 * 1024 + 1, 'X'));
  await write('.env.example', 'needle');
  await write('build', 'needle');
  await write('present.txt', 'needle');
  const outside = path.join(base, 'outside');
  await mkdir(outside);
  await writeFile(path.join(outside, 'outside.txt'), 'needle');
  await symlink(outside, path.join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const result = await search('needle');
  assert.deepEqual(result.files.map(file => file.path), ['.env.example', 'build', 'present.txt']);
  assert.equal(result.truncated, false);
});

test('project search caps matches and honors a cancelled call', options, async t => {
  const { write, search } = await fixture(t);
  await write('large.txt', 'item\n'.repeat(2050));
  const result = await search('item');
  assert.equal(result.truncated, true);
  assert.equal(result.files[0].matches.length, 2_000);
  assert.equal(result.files[0].matches.at(-1).line, 2_000);
  const controller = new AbortController();
  await assert.rejects(search('item', { signal: controller.signal, resolveRgPath() {
    controller.abort();
    return rgPath;
  } }), { name: 'AbortError' });
});
