/**
 * `src/plan-reads.js`: the reference's `providers/plan_reads.rs` tests, on a
 * home and a project folder that need not exist.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { planReadOnly } from '../src/plan-reads.js';

const HOME = '/Users/Me';
const CWD = '/Users/Me/project';
/** Nothing resolves to a symlink unless a test says so (`canonicalize` fails on paths that do not exist). */
const none = () => null;
const runs = (tool, input, options = {}) => planReadOnly(tool, input, CWD, { env: { HOME }, realPath: none, ...options });

test('ordinary reads and searches outside the project run', () => {
  // `ordinary_reads_and_searches_outside_the_project_run`
  for (const [tool, input] of [
    ['Read', { file_path: '/Users/Me/other-repo/README.md' }],
    ['Read', { file_path: 'src/main.rs' }],
    ['Read', { file_path: '/Users/Me/other-repo/.github/workflows/ci.yml' }],
    ['LS', { path: '/Users/Me/other-repo' }],
    ['Grep', { pattern: 'token', path: '/opt/lib' }],
    ['Grep', { pattern: 'token' }],
    ['Glob', { pattern: '**/*.md', path: '/Users/Me/docs' }],
    ['Glob', { pattern: 'src/**/*.ts' }],
    ['WebFetch', { url: 'https://docs.example.com' }],
    ['WebSearch', { query: 'anything' }],
    ['NotebookRead', { notebook_path: 'notes.ipynb' }],
  ]) {
    assert.equal(runs(tool, input), true, `${tool} ${JSON.stringify(input)}`);
  }
});

test('credential files ask, however the path is written', () => {
  // `credential_files_ask_however_the_path_is_written`
  for (const file of [
    '~/.codex/auth.json',
    '~/.config/opencode/opencode.json',
    '~/.local/share/opencode/auth.json',
    '~/.claude/.credentials.json',
    '~/.config/gh/hosts.yml',
    '~/.netrc',
    '~/.npmrc',
    '~/.docker/config.json',
    '~/.kube/config',
    '~/.gnupg/private-keys-v1.d/a.key',
    '~/.ssh/id_ed25519',
    '/Users/Me/Library/Keychains/login.keychain-db',
    '/users/me/library/application support/google/chrome/default/cookies',
    '~/.mozilla/firefox/x.default/logins.json',
    '/Users/Me/Library/Application Support/ai.pandacode.app/secrets.json',
    '~/.local/share/ai.pandacode.app/secrets.json',
    '/Users/Me/PROJECT/../.SSH/ID_RSA',
    '../.aws/credentials',
    './../../Me/.netrc',
    'sub/../../.codex/auth.json',
    'C:\\Users\\Me\\AppData\\Roaming\\gh\\hosts.yml',
    'C:\\Users\\Me\\.aws\\config',
    '/Users/Me/project/.env',
    '/Users/Me/project/prod.env',
    '/proc/self/environ',
    '/var/run/secrets/kubernetes.io/serviceaccount/token',
    '~other/.ssh/id_rsa',
    '$HOME/.ssh/id_rsa',
  ]) {
    assert.equal(runs('Read', { file_path: file }), false, file);
    assert.equal(runs('LS', { path: file }), false, file);
    assert.equal(runs('Glob', { pattern: file }), false, file);
    assert.equal(runs('Grep', { pattern: 'x', path: file }), false, file);
  }
});

test('searches that could cover credentials ask', () => {
  // `searches_that_could_cover_credentials_ask`
  for (const [tool, input] of [
    ['Glob', { pattern: '**/*', path: '/Users/Me' }],
    ['Glob', { pattern: '**/auth.json', path: '/Users/Me/project' }],
    ['Glob', { pattern: '../**/*.json' }],
    ['Glob', { pattern: '/**/*.json' }],
    ['Glob', { pattern: '~/*/config' }],
    ['Glob', { pattern: '~/.*/*' }],
    ['Glob', { pattern: '*.pem', path: '/opt' }],
    ['Glob', { pattern: '/Users/*/.ssh/*' }],
    ['Grep', { pattern: 'token', path: '~' }],
    ['Grep', { pattern: 'token', path: '/' }],
    ['Grep', { pattern: 'token', path: '/Users' }],
    ['Grep', { pattern: 'token', path: '..' }],
    ['Grep', { pattern: 'token', path: '/opt', glob: '*.pem' }],
    ['Grep', { pattern: 'token', glob: '**/.env*' }],
    ['Read', {}],
    ['Read', { file_path: 7 }],
  ]) {
    assert.equal(runs(tool, input), false, `${tool} ${JSON.stringify(input)}`);
  }
  // No home to compare with: ask. The profile folder stands in for it on Windows.
  assert.equal(planReadOnly('Read', { file_path: '/opt/a' }, CWD, { env: {}, realPath: none }), false, 'no home: ask');
  assert.equal(planReadOnly('Read', { file_path: '/opt/a' }, CWD, { env: { USERPROFILE: HOME }, realPath: none }), true);
});

test('other tools never run here', () => {
  // `other_tools_never_run_here`
  for (const tool of ['Write', 'Edit', 'Bash', 'NotebookEdit', 'mcp__agent-hub__agent_hub_worker_start', '']) {
    assert.equal(runs(tool, { file_path: '/tmp/a' }), false, tool);
  }
  assert.equal(runs('Read', null), false, 'no input at all');
});

test('a symlink inside an ordinary folder that leads to a key asks', () => {
  // `safe_path`: where the link points decides, once it can be read.
  const links = new Map([['/Users/Me/project/notes', '/Users/Me/.ssh/id_rsa']]);
  const realPath = (file) => links.get(file) ?? null;
  assert.equal(runs('Read', { file_path: 'notes' }, { realPath }), false, 'the link leads to a key');
  links.set('/Users/Me/project/notes', '/opt/share/README.md');
  assert.equal(runs('Read', { file_path: 'notes' }, { realPath }), true, 'the link leads somewhere ordinary');
  // macOS keeps /tmp under /private.
  links.set('/tmp/scratch', '/private/tmp/scratch');
  assert.equal(runs('Read', { file_path: '/tmp/scratch' }, { realPath }), true);
  // A target that cannot be resolved is not trusted.
  links.set('/Users/Me/project/odd', '/$HOME/x');
  assert.equal(runs('Read', { file_path: 'odd' }, { realPath }), false);
});
