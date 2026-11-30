/**
 * The repository's own check tools (tools/*.mjs), so each one is known to pass
 * on the real sources and known to fail on what it is there to catch. A check
 * that cannot fail is worse than none: it says "OK" about nothing.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractThemeCss, findThemeClient } from '../tools/preview/theme.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const run = (script, ...args) => spawnSync(
  process.execPath,
  [path.join(repo, 'tools', script), ...args],
  { encoding: 'utf8', cwd: repo },
);

/** A private temp directory, removed when the body returns. */
function withTempDir(prefix, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return body(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('check tools: check-syntax parses every JavaScript file and passes on the repository', () => {
  const result = run('check-syntax.mjs');
  assert.equal(result.status, 0, result.stderr);
  // src, client, bin, scripts and test are all walked, so nothing can be left out.
  const count = Number(/checked (\d+) files/.exec(result.stdout)?.[1]);
  const expected = ['src', 'client', 'bin', 'scripts', 'test'].reduce(
    (total, directory) => total + fs.readdirSync(path.join(repo, directory))
      .filter((name) => /\.(?:js|mjs)$/.test(name)).length,
    0,
  );
  assert.equal(count, expected);
});

test('check tools: check-syntax reports a file that does not parse', () => {
  withTempDir('dsh-agent-deck-check-', (dir) => {
    fs.mkdirSync(path.join(dir, 'src'));
    fs.mkdirSync(path.join(dir, 'tools'));
    fs.writeFileSync(path.join(dir, 'src', 'broken.js'), 'function broken( {\n');
    // The tool walks its own repository: point one copy at the private directory.
    const own = "path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')";
    const source = fs.readFileSync(path.join(repo, 'tools', 'check-syntax.mjs'), 'utf8');
    assert.ok(source.includes(own), 'the tool names its repository root in one place');
    const copy = path.join(dir, 'tools', 'check-syntax.mjs');
    fs.writeFileSync(copy, source.replace(own, JSON.stringify(dir)));
    const result = spawnSync(process.execPath, [copy], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /not parseable: src[/\\]broken\.js/);
  });
});

test('check tools: check-hooks passes on the client and fails on a hook after an early return', () => {
  assert.equal(run('check-hooks.mjs').status, 0, 'the client has no hook after an early return');

  withTempDir('dsh-agent-deck-hooks-', (dir) => {
    const client = ( componentName, body) => [
      'window.__ModuleLoader__.load({',
      '  factory: () => {',
      `    function ${componentName}({ data }) {`,
      ...body,
      '    }',
      '  },',
      '});',
      '',
    ].join('\n');
    const write = (name, text) => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, text);
      return file;
    };

    // The shape of the bug this tool exists for: a loading return before a hook.
    const real = run('check-hooks.mjs', write('real.js', client('TeamModal', [
      '      const source = useMemo(() => data, [data]);',
      '      const [draft, setDraft] = useState(source);',
      '      if (!draft) {',
      '        return null;',
      '      }',
      '      const catalog = useMemo(() => data, [data]);',
      '      return catalog;',
    ])));
    assert.equal(real.status, 1);
    assert.match(real.stderr, /TeamModal: hook after the return on line 6/);

    // A guarded return on one line counts too.
    const guarded = run('check-hooks.mjs', write('guarded.js', client('Demo', [
      '      const [a, setA] = useState(1);',
      '      if (!data) return null;',
      '      const b = useMemo(() => data, [data]);',
      '      return b;',
    ])));
    assert.equal(guarded.status, 1);
    assert.match(guarded.stderr, /Demo: hook after the return on line 5/);

    // Hooks above every return, and a return inside a callback, are fine.
    const fine = run('check-hooks.mjs', write('fine.js', client('Fine', [
      '      const [a, setA] = useState(1);',
      '      const b = useMemo(() => data, [data]);',
      '      const read = useCallback(() => {',
      '        if (!data) return null;',
      '        return data;',
      '      }, [data]);',
      '      if (!a) {',
      '        return null;',
      '      }',
      '      return b;',
    ])));
    assert.equal(fine.status, 0, fine.stderr);
  });
});

test('check tools: the preview extracts every inline stylesheet of a theme bundle, in order', () => {
  const bundle = [
    'var base_css_default = "body{--a:1}";',
    'var note = "not a stylesheet";',
    'var dark_css_default = "body[data-ds-dark-theme]{--a:2;background:rgb(1 2 3 / .5)}";',
    'var escaped_css_default = "a::after{content:\\"x\\"}";',
  ].join('\n');
  assert.equal(
    extractThemeCss(bundle),
    'body{--a:1}\nbody[data-ds-dark-theme]{--a:2;background:rgb(1 2 3 / .5)}\na::after{content:"x"}',
  );
  assert.equal(extractThemeCss(''), '');
  // Whether an installed DSH is on this machine is not the test's to decide.
  const found = findThemeClient();
  assert.ok(found === null || fs.existsSync(found));
});
