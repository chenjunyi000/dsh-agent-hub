/**
 * `src/launch.js`: where a harness's program is found and how it is started. The
 * tests are the reference's own (`providers/launch.rs`, `providers/zcode.rs`,
 * `providers/devin.rs`), on a disk stood up from a map of files, so a platform
 * that is not this one is covered here too. No program is ever started.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  bundledCandidates,
  bundledCommand,
  diskIo,
  electronRuntime,
  findInDirectories,
  homeDirectory,
  resolveLaunch,
  searchDirectories,
  widenPath,
} from '../src/launch.js';
import { launchEnv, launchFailure, toSpawnTarget } from '../src/detect.js';

const win = (...parts) => path.win32.join(...parts);
const posix = (...parts) => path.posix.join(...parts);
const F = 'f:\\fixture';
const U = '/fixture';
const NO_NODE = 'Node.js is required by this harness. Install Node.js or use the native harness installer.';

/**
 * A disk out of a map: a string is a file's text, `null` a folder that holds
 * nothing. `executable` are the files that carry an exec bit (Unix) and `links`
 * the symbolic links, by the path they are reached through.
 */
function fakeDisk({ files = {}, executable = [], links = {}, sep = path.sep } = {}) {
  /** The file a path really names, past its symbolic links. */
  const real = (file) => {
    const seen = new Set();
    let current = file;
    while (Object.hasOwn(links, current) && !seen.has(current)) {
      seen.add(current);
      current = links[current];
    }
    return current;
  };
  const exists = (name) => {
    const file = real(name);
    return Object.hasOwn(files, file) || Object.keys(files).some((entry) => entry.startsWith(`${file}${sep}`));
  };
  const isFile = (file) => typeof files[real(file)] === 'string';
  return {
    isFile,
    exists,
    mode: (file) => (isFile(file) ? (executable.includes(real(file)) ? 0o100755 : 0o100644) : null),
    readDir: (dir) => {
      if (!exists(dir)) return null;
      const prefix = `${real(dir)}${sep}`;
      const names = new Set();
      for (const name of Object.keys(files)) {
        if (name.startsWith(prefix) && name.length > prefix.length) names.add(name.slice(prefix.length).split(sep)[0]);
      }
      return [...names];
    },
    readText: (file, limit) => (isFile(file) ? files[real(file)].slice(0, limit) : null),
    realPath: (file) => (exists(file) ? real(file) : null),
  };
}

const windowsDisk = (files) => fakeDisk({ files, sep: '\\' });
const unixDisk = (files, executable = [], links = {}) => fakeDisk({ files, executable, links, sep: '/' });

/* --------------------------------------------------------------- the search */

test('the search covers the Windows places installers use, and the home is the profile', () => {
  // `platform_search_uses_real_windows_profile_and_appdata_locations`
  const env = {
    PATH: 'C:\\custom\\bin', USERPROFILE: 'C:/Users/Person', HOME: '/git/home/person',
    APPDATA: 'D:/Roaming Data', LOCALAPPDATA: 'D:/Local Data', ProgramFiles: 'C:/Program Files', SystemRoot: 'C:/Windows',
  };
  const dirs = searchDirectories({ platform: 'win32', env, io: windowsDisk({}) });
  for (const expected of [
    'C:/Users/Person/.local/bin', 'C:/Users/Person/.kilo/bin', 'C:/Users/Person/.kimi-code/Scripts',
    'D:/Roaming Data/npm', 'D:/Local Data/pnpm', 'D:/Local Data/Microsoft/WinGet/Links',
    'C:/Program Files/nodejs', 'C:/Windows/System32/WindowsPowerShell/v1.0',
  ]) assert.ok(dirs.includes(win(expected)), `missing ${expected}`);
  assert.ok(!dirs.includes('/git/home/person/.local/bin'), 'the Windows profile, not the shell home');
  // PATH keeps the lead, the per-user folders follow it, and npm's shims come after them.
  assert.equal(dirs[0], 'C:\\custom\\bin');
  const at = (dir) => dirs.indexOf(dir);
  assert.ok(at(win('C:/Users/Person/.npm-global/bin')) < at(win('D:/Roaming Data/npm')));
  assert.ok(at(win('D:/Local Data/Microsoft/WinGet/Links')) < at(win('C:/Program Files/nodejs')));
  // Elsewhere the home is `HOME`, and a Windows profile can come in two parts.
  assert.equal(homeDirectory({ platform: 'linux', env }), '/git/home/person');
  assert.equal(homeDirectory({ platform: 'win32', env: { HOMEDRIVE: 'C:', HOMEPATH: '/Users/Person' } }), 'C:/Users/Person');
  assert.equal(homeDirectory({ platform: 'darwin', env: {} }), null);
});

test('the search keeps the inherited order and adds the installed-tool locations', () => {
  // `script_path_preserves_existing_order_and_adds_installed_tool_locations`
  const inherited = ['/custom/bin', '/usr/bin', '/custom/bin'].join(':');
  const dirs = searchDirectories({ platform: 'linux', env: { PATH: inherited, HOME: '/Users/Person' }, io: unixDisk({}) });
  assert.deepEqual(dirs.slice(0, 2), ['/custom/bin', '/usr/bin']);
  for (const expected of [
    '/Users/Person/.local/bin', '/Users/Person/.volta/bin', '/Users/Person/.bun/bin',
    '/opt/homebrew/bin', '/usr/local/bin', '/bin',
  ]) assert.ok(dirs.includes(expected), `missing ${expected}`);
  assert.equal(dirs.filter((dir) => dir === '/custom/bin').length, 1, 'a repeated folder is listed once');
  // The per-user tool folders, in the reference's order.
  assert.deepEqual(dirs.slice(2, 12), [
    '.local/bin', '.kimi-code/bin', '.kimi-code/Scripts', '.opencode/bin', '.kilo/bin',
    '.cargo/bin', '.bun/bin', '.grok/bin', '.volta/bin', '.npm-global/bin',
  ].map((dir) => `/Users/Person/${dir}`));
});

test('a version manager contributes its default Node, else its newest', () => {
  // `version_manager_node_folders_prefer_the_default_then_the_newest`
  const files = {};
  for (const dir of [
    'fnm/node-versions/v24.9.0/installation/bin', 'fnm/node-versions/v24.21.0/installation/bin', 'fnm/node-versions/.downloads',
    'home/.nvm/versions/node/v20.1.0/bin', 'home/.nvm/versions/node/v22.3.0/bin', 'home/.nvm/versions/node/v220.0.0/bin',
    'home/.local/share/mise/installs/node/22/bin', 'home/.local/share/mise/installs/node/22.10.1/bin', 'home/.local/share/mise/installs/node/latest/bin',
    'home/.asdf/installs/nodejs/18.20.0/bin',
  ]) files[posix(U, dir)] = null;
  files[posix(U, 'home/.nvm/alias/default')] = '22\n';
  const env = { HOME: posix(U, 'home'), FNM_DIR: posix(U, 'fnm'), PATH: '' };
  const dirs = searchDirectories({ platform: 'linux', env, io: unixDisk(files) });
  const expected = [
    posix(U, 'fnm/node-versions/v24.21.0/installation/bin'), posix(U, 'home/.nvm/versions/node/v22.3.0/bin'),
    posix(U, 'home/.local/share/mise/installs/node/22.10.1/bin'), posix(U, 'home/.asdf/installs/nodejs/18.20.0/bin'),
  ];
  // They follow PATH and the per-user folders, ahead of the system ones.
  const at = (dir) => dirs.indexOf(dir);
  assert.ok(at(posix(U, 'home/.npm-global/bin')) < at(expected[0]), 'after the per-user folders');
  assert.ok(at(expected[3]) < at('/usr/bin'), 'before the system folders');
  assert.deepEqual(dirs.slice(at(expected[0]), at(expected[0]) + 4), expected);
  // An fnm default alias wins over the newest version.
  files[posix(U, 'fnm/aliases/default')] = null;
  const alias = searchDirectories({ platform: 'linux', env: { PATH: '', FNM_DIR: posix(U, 'fnm') }, io: unixDisk(files) });
  assert.deepEqual(alias, [posix(U, 'fnm/aliases/default/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']);

  // `nvm_windows_folders_are_searched`: its symlink, then the newest version under its home.
  const managed = { [win(F, 'nvm/v18.0.0')]: null, [win(F, 'nvm/v22.11.0')]: null, [win(F, 'nvm/settings.txt')]: '' };
  const nvm = searchDirectories({ platform: 'win32', env: { PATH: '', NVM_HOME: win(F, 'nvm'), NVM_SYMLINK: 'C:/nvm4w/nodejs' }, io: windowsDisk(managed) });
  assert.deepEqual(nvm.slice(0, 2), ['C:/nvm4w/nodejs', win(F, 'nvm/v22.11.0')]);
});

test('npm global CLIs are found beside the real node or a configured prefix', () => {
  // `npm_global_clis_are_found_beside_the_real_node_or_a_configured_prefix`
  const cli = 'pandacode-fixture-npm-cli';
  const node = posix(U, 'runtime/bin/node');
  const beside = posix(U, `runtime/bin/${cli}`);
  const configured = posix(U, `home/.npm-packages/bin/${cli}`);
  const files = { [node]: '', [beside]: '', [posix(U, 'links')]: null };
  const links = { [posix(U, 'links/node')]: node };
  const env = { PATH: posix(U, 'links'), HOME: posix(U, 'home') };
  const executable = [node, beside, configured];
  const disk = () => unixDisk(files, executable, links);
  const dirs = searchDirectories({ platform: 'linux', env, io: disk() });
  assert.equal(findInDirectories(cli, dirs, { platform: 'linux', io: disk() }), beside, 'node reached through a symlink still gives its prefix');
  // A prefix set with `npm config set prefix` wins over node's own.
  files[posix(U, 'home/.npmrc')] = 'fund=false\nprefix = ~/.npm-packages\n';
  files[configured] = '';
  const configuredDirs = searchDirectories({ platform: 'linux', env, io: disk() });
  assert.equal(findInDirectories(cli, configuredDirs, { platform: 'linux', io: disk() }), configured);
  assert.ok(!configuredDirs.includes(posix(U, 'runtime/bin')), "node's own prefix is not looked at any more");

  // The Grok installer puts the CLI in ~/.grok/bin only (`grok_installer_directory_is_searched`).
  const grok = posix(U, 'home/.grok/bin/pandacode-fixture-grok');
  files[grok] = '';
  executable.push(grok);
  const grokDirs = searchDirectories({ platform: 'linux', env: { HOME: posix(U, 'home'), PATH: '' }, io: disk() });
  assert.equal(findInDirectories('pandacode-fixture-grok', grokDirs, { platform: 'linux', io: disk() }), grok);
});

test('a program is the first match of a folder, with an exec bit off Windows', () => {
  const cli = 'fixture-cli';
  const files = { [win(F, 'tools/fixture-cli.exe')]: '', [win(F, 'tools/fixture-cli.com')]: '', [win(F, 'tools/fixture-cli.cmd')]: '' };
  // cmd.exe's order: a native exe, then a DOS image, then the shims.
  assert.equal(findInDirectories(cli, [win(F, 'tools')], { platform: 'win32', io: windowsDisk(files) }), win(F, 'tools/fixture-cli.exe'));
  delete files[win(F, 'tools/fixture-cli.exe')];
  assert.equal(findInDirectories(cli, [win(F, 'nowhere'), win(F, 'tools')], { platform: 'win32', io: windowsDisk(files) }), win(F, 'tools/fixture-cli.com'));
  assert.equal(findInDirectories(cli, [], { platform: 'win32', io: windowsDisk(files) }), null);
  assert.equal(findInDirectories(cli, 'nowhere', { platform: 'win32', io: windowsDisk(files) }), null, 'not a list of folders');
  // Unix: a file without an exec bit is not a program.
  const tool = posix(U, 'bin/fixture-tool');
  assert.equal(findInDirectories('fixture-tool', [posix(U, 'bin')], { platform: 'linux', io: unixDisk({ [tool]: '' }) }), null);
  assert.equal(findInDirectories('fixture-tool', [posix(U, 'bin')], { platform: 'linux', io: unixDisk({ [tool]: '' }, [tool]) }), tool);
});

test('the PATH a program gets is the inherited one with the locations appended', () => {
  const env = { Path: 'C:\\Windows\\system32;C:\\Windows', OTHER: 'keep' };
  assert.equal(widenPath(env, { platform: 'win32', io: windowsDisk({}) }), env, 'nothing to add: the very object');
  const widened = widenPath({ ...env, USERPROFILE: 'C:\\Users\\Person' }, { platform: 'win32', io: windowsDisk({}) });
  assert.deepEqual(Object.keys(widened), ['Path', 'OTHER', 'USERPROFILE'], 'the key keeps its name and place');
  assert.equal(widened.OTHER, 'keep');
  assert.ok(widened.Path.startsWith('C:\\Windows\\system32;C:\\Windows;'), 'what PATH lists keeps its order');
  const appended = widened.Path.split(';').slice(2);
  assert.deepEqual(appended.slice(0, 12), [
    ...['.local/bin', '.kimi-code/bin', '.kimi-code/Scripts', '.opencode/bin', '.kilo/bin', '.cargo/bin', '.bun/bin', '.grok/bin', '.volta/bin', '.npm-global/bin'].map((dir) => win('C:\\Users\\Person', dir)),
    win('C:/Users/Person/AppData/Roaming/npm'), win('C:/Users/Person/AppData/Local/Microsoft/WinGet/Links'),
  ], 'and the locations follow');
  assert.equal(env.Path, 'C:\\Windows\\system32;C:\\Windows', 'the caller\'s environment is not touched');
  // Without a PATH of its own the locations become one.
  const fresh = widenPath({ HOME: '/Users/Person' }, { platform: 'linux', io: unixDisk({}) });
  assert.ok(fresh.PATH.startsWith('/Users/Person/.local/bin:'));
});

test('a Windows launch widens PATH from the real SystemRoot and keeps the shell facts', () => {
  // A harness that starts PowerShell reads SystemRoot/WINDIR from its child
  // environment; the PowerShell folder appended to PATH must be the joined
  // real value, never an unexpanded `%SystemRoot%`.
  const env = {
    SystemRoot: 'D:\\WinNT', WINDIR: 'D:\\WinNT',
    Path: 'D:\\WinNT\\system32;D:\\tools', USERPROFILE: 'C:\\Users\\Person',
  };
  const widened = widenPath(env, { platform: 'win32', io: windowsDisk({}) });
  assert.equal(widened.SystemRoot, 'D:\\WinNT');
  assert.equal(widened.WINDIR, 'D:\\WinNT');
  const dirs = widened.Path.split(';');
  assert.ok(dirs.includes(win('D:\\WinNT', 'System32/WindowsPowerShell/v1.0')), 'the real PowerShell folder is on PATH');
  assert.ok(dirs.every((dir) => !dir.includes('%')), 'no unexpanded variable is put on PATH');
  assert.equal(env.Path, 'D:\\WinNT\\system32;D:\\tools', 'the caller\'s environment is not touched');
});

/* ------------------------------------------------- CLIs bundled with apps */

test('the bundled copies are looked for where the desktop apps install', () => {
  // `bundled_candidates_cover_the_desktop_app_bundle`
  assert.deepEqual(bundledCandidates('zcode', { platform: 'darwin', env: { HOME: '/Users/p' } }), [
    '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs',
    '/Users/p/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs',
  ]);
  assert.deepEqual(bundledCandidates('zcode', { platform: 'win32', env: { LOCALAPPDATA: 'C:/Users/p/AppData/Local', ProgramFiles: 'C:/Program Files' } }), [
    win('C:/Users/p/AppData/Local/Programs/ZCode/resources/glm/zcode.cjs'), win('C:/Users/p/AppData/Local/Programs/zcode/resources/glm/zcode.cjs'),
    win('C:/Program Files/ZCode/resources/glm/zcode.cjs'), win('C:/Program Files/zcode/resources/glm/zcode.cjs'),
  ]);
  assert.deepEqual(bundledCandidates('zcode', { platform: 'linux' }), ['/opt/ZCode/resources/glm/zcode.cjs', '/opt/zcode/resources/glm/zcode.cjs']);
  // Devin Desktop ships its CLI inside its app bundle: macOS alone.
  const devin = (home) => `${home}/Devin.app/Contents/Resources/app/extensions/windsurf/devin/bin/devin`;
  assert.deepEqual(bundledCandidates('devin', { platform: 'darwin', env: { HOME: '/Users/p' } }), [devin('/Applications'), devin('/Users/p/Applications')]);
  assert.deepEqual(bundledCandidates('devin', { platform: 'win32' }), []);
  assert.deepEqual(bundledCandidates('codex', { platform: 'win32' }), []);

  // `bundled`: a copy that carries an exec bit, or that has the app's runtime beside it; on Windows any file.
  const script = '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs';
  const binary = '/Applications/ZCode.app/Contents/MacOS/ZCode';
  assert.equal(bundledCommand('zcode', { platform: 'darwin', env: {}, io: unixDisk({ [script]: '' }) }), null, 'no exec bit, no runtime');
  assert.equal(bundledCommand('zcode', { platform: 'darwin', env: {}, io: unixDisk({ [script]: '' }, [script]) }), script);
  assert.equal(bundledCommand('zcode', { platform: 'darwin', env: {}, io: unixDisk({ [script]: '', [binary]: '' }) }), script, 'the app can run it');
  const windowsScript = win('C:/Program Files/ZCode/resources/glm/zcode.cjs');
  assert.equal(bundledCommand('zcode', { platform: 'win32', env: { ProgramFiles: 'C:/Program Files' }, io: windowsDisk({ [windowsScript]: '' }) }), windowsScript);
});

test('the bundled ZCode CLI runs on its app\'s Electron runtime, and nothing else does', () => {
  // `bundled_app_scripts_run_on_the_apps_electron_runtime`, on each platform.
  const apps = {
    darwin: { script: '/Apps/ZCode.app/Contents/Resources/glm/zcode.cjs', binary: '/Apps/ZCode.app/Contents/MacOS/ZCode', resources: '/Apps/ZCode.app/Contents/Resources', other: ['/Apps/zCode.app/Contents/Resources/glm/zcode.cjs', '/Apps/zCode.app/Contents/MacOS/zCode'], join: posix, sep: '/' },
    win32: { script: win('C:/Apps/ZCode/resources/glm/zcode.cjs'), binary: win('C:/Apps/ZCode/ZCode.exe'), resources: win('C:/Apps/ZCode/resources'), other: [win('C:/Apps/zcode/resources/glm/zcode.cjs'), win('C:/Apps/zcode/zcode.exe')], join: win, sep: '\\' },
    linux: { script: '/opt/ZCode/resources/glm/zcode.cjs', binary: '/opt/ZCode/zcode', resources: '/opt/ZCode/resources', other: ['/opt/zcode/resources/glm/zcode.cjs', '/opt/zcode/zcode'], join: posix, sep: '/' },
  };
  for (const [platform, { script, binary, resources, other, join, sep }] of Object.entries(apps)) {
    const disk = (files) => fakeDisk({ files, executable: Object.keys(files), sep });
    assert.equal(electronRuntime(script, { platform, io: disk({ [binary]: '' }) }), binary, platform);
    // The runtime is named after the install folder, spelled either way.
    assert.equal(electronRuntime(other[0], { platform, io: disk({ [other[1]]: '' }) }), other[1], platform);
    assert.deepEqual(resolveLaunch(script, { platform, env: {}, io: disk({ [script]: '', [binary]: '' }) }), { command: binary, args: [script], env: { ELECTRON_RUN_AS_NODE: '1' } }, platform);
    // Any other script at the bundled CLI's depth stays out of the app's runtime, even with one there.
    for (const name of ['glm/other.cjs', 'glm/zcode.js', 'tools/zcode.cjs']) {
      const otherScript = join(resources, name);
      const node = join(path.dirname(otherScript), 'node.exe');
      const launch = resolveLaunch(otherScript, { platform, env: { PATH: '' }, io: disk({ [otherScript]: '', [binary]: '', [node]: '' }) });
      assert.deepEqual(launch, platform === 'win32' ? { command: node, args: [otherScript], env: null } : { command: otherScript, args: [], env: null }, `${platform} ${name}`);
    }
  }
  // No runtime beside it: the bundled CLI starts like any Node script.
  const alone = win('C:/Apps/ZCode/resources/glm/zcode.cjs');
  assert.equal(electronRuntime(alone, { platform: 'win32', io: windowsDisk({}) }), null);
  assert.equal(electronRuntime(win('C:/Apps/ZCode/other/glm/zcode.cjs'), { platform: 'win32', io: windowsDisk({ [win('C:/Apps/ZCode/ZCode.exe')]: '' }) }), null, 'only right under resources');
  assert.deepEqual(resolveLaunch(alone, { platform: 'win32', env: { PATH: '' }, io: windowsDisk({ [alone]: '' }) }), { error: NO_NODE });
});

test('the Windows ZCode bundle finds the shipped provider file without overriding an explicit one', () => {
  const script = win('C:/Apps/ZCode/resources/glm/zcode.cjs');
  const binary = win('C:/Apps/ZCode/ZCode.exe');
  const bundled = win('C:/Apps/ZCode/resources/config/provider/zcode-builtin.json');
  const adjacent = win('C:/Apps/ZCode/resources/glm/provider/zcode-builtin.json');
  const files = { [script]: '', [binary]: '', [bundled]: '' };
  const options = { platform: 'win32', env: {} };
  const target = resolveLaunch(script, { ...options, io: windowsDisk(files) });
  assert.equal(target.command, binary);
  assert.equal(launchEnv(target, {}).ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, bundled);
  const explicit = { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: win('C:/config/custom.json') };
  assert.deepEqual(launchEnv(target, explicit), { ...explicit, ELECTRON_RUN_AS_NODE: '1' });
  assert.deepEqual(launchEnv(target, { zcode_builtin_provider_config_file: '/custom', electron_run_as_node: '0' }, 'win32'),
    { zcode_builtin_provider_config_file: '/custom', ELECTRON_RUN_AS_NODE: '1' });
  const withAdjacent = resolveLaunch(script, { ...options, io: windowsDisk({ ...files, [adjacent]: '' }) });
  assert.deepEqual(launchEnv(withAdjacent, {}), { ELECTRON_RUN_AS_NODE: '1' });
});

test('a launch-specific environment keeps the Windows shell facts it was given', () => {
  // `launchEnv` adds what the launch choice implies (`ELECTRON_RUN_AS_NODE`)
  // without dropping SystemRoot/WINDIR, so a child that later starts
  // PowerShell still reads the real root.
  const env = { SystemRoot: 'D:\\WinNT', WINDIR: 'D:\\WinNT', Path: 'D:\\WinNT\\System32' };
  const launched = launchEnv({ command: 'electron', args: [], env: { ELECTRON_RUN_AS_NODE: '1' } }, env, 'win32');
  assert.equal(launched.SystemRoot, 'D:\\WinNT');
  assert.equal(launched.WINDIR, 'D:\\WinNT');
  assert.equal(launched.Path, 'D:\\WinNT\\System32');
  assert.equal(launched.ELECTRON_RUN_AS_NODE, '1');
  assert.deepEqual(env, { SystemRoot: 'D:\\WinNT', WINDIR: 'D:\\WinNT', Path: 'D:\\WinNT\\System32' }, 'the caller\'s environment is not touched');
});

/* --------------------------------------------------------- what is started */

/** An npm layout under `root`: a shim beside a `node_modules`, or inside its `.bin`. */
function npmLayout(root) {
  const files = {};
  return {
    files,
    /** The shim of `name` and the package it belongs to. */
    shim(name, packageName, { declared, extra = {}, dotBin = false, body = '@echo off\r\n' } = {}) {
      const directory = dotBin ? win(root, 'node_modules/.bin') : root;
      const shim = win(directory, `${name}.cmd`);
      files[shim] = body;
      files[win(root, 'node_modules', packageName, 'package.json')] = JSON.stringify({ bin: { [name]: declared } });
      for (const [file, text] of Object.entries(extra)) files[win(root, 'node_modules', packageName, file)] = text;
      return { shim, directory, packageDir: win(root, 'node_modules', packageName) };
    },
  };
}

test('an npm shim starts the entry its package declares: a native exe directly, a script under node', () => {
  // `modern_native_bins_and_local_npm_shims_are_supported`
  for (const [name, packageName] of [
    ['claude', '@anthropic-ai/claude-code'], ['opencode', 'opencode-ai'], ['pi', '@earendil-works/pi-coding-agent'],
    ['copilot', '@github/copilot'], ['cline', 'cline'], ['kilo', '@kilocode/cli'], ['kilocode', '@kilocode/cli'],
  ]) {
    const root = win(F, `npm-${name}`);
    const layout = npmLayout(root);
    const { shim } = layout.shim(name, packageName, { declared: `bin/${name}.exe`, extra: { [`bin/${name}.exe`]: '' }, dotBin: true });
    assert.deepEqual(resolveLaunch(shim, { platform: 'win32', env: { PATH: '' }, io: windowsDisk(layout.files) }), { command: win(root, `node_modules/${packageName}/bin/${name}.exe`), args: [], env: null }, name);
  }
  // A declared script: the `node.exe` beside the shim, else the first one on the search path.
  const root = win(F, 'npm');
  const layout = npmLayout(root);
  const { shim } = layout.shim('codex', '@openai/codex', { declared: 'bin/codex.js', extra: { 'bin/codex.js': '' } });
  const script = win(root, 'node_modules/@openai/codex/bin/codex.js');
  layout.files[win(root, 'node.exe')] = '';
  const disk = () => windowsDisk(layout.files);
  assert.deepEqual(resolveLaunch(shim, { platform: 'win32', env: { PATH: '' }, io: disk() }), { command: win(root, 'node.exe'), args: [script], env: null });
  const minimax = layout.shim('mcode', '@minimax-ai/code', { declared: './cli.js', extra: { 'cli.js': '' } });
  assert.deepEqual(resolveLaunch(minimax.shim, { platform: 'win32', env: { PATH: '' }, io: disk() }), {
    command: win(root, 'node.exe'), args: [win(minimax.packageDir, 'cli.js')], env: null,
  });
  const kimi = layout.shim('kimi', '@moonshot-ai/kimi-code', { declared: 'dist/main.mjs', extra: { 'dist/main.mjs': '' }, dotBin: true });
  assert.deepEqual(resolveLaunch(kimi.shim, { platform: 'win32', env: { PATH: win(F, 'kimi-bin') }, io: windowsDisk({
    ...layout.files, [win(F, 'kimi-bin/node.exe')]: '',
  }) }), { command: win(F, 'kimi-bin/node.exe'), args: [win(kimi.packageDir, 'dist/main.mjs')], env: null });
  delete layout.files[win(root, 'node.exe')];
  layout.files[win(F, 'elsewhere/node.exe')] = '';
  assert.deepEqual(resolveLaunch(shim, { platform: 'win32', env: { PATH: win(F, 'elsewhere') }, io: disk() }), { command: win(F, 'elsewhere/node.exe'), args: [script], env: null });
  // `node_discovery_never_falls_back_to_a_batch_shell`: a `node.cmd` is no node, so nothing is read off the shim.
  for (const name of ['node.cmd', 'node.bat', 'node']) layout.files[win(F, 'shims', name)] = '';
  assert.match(resolveLaunch(shim, { platform: 'win32', env: { PATH: win(F, 'shims') }, io: disk() }).error, /^Node\.js is required/);
  layout.files[win(F, 'second/node.exe')] = '';
  assert.equal(resolveLaunch(shim, { platform: 'win32', env: { PATH: `${win(F, 'shims')};${win(F, 'second')}` }, io: disk() }).command, win(F, 'second/node.exe'));

  // The package's `bin` may be one string.
  const single = npmLayout(win(F, 'one'));
  single.files[win(F, 'one/node_modules/command-code/package.json')] = JSON.stringify({ bin: 'cli.js' });
  single.files[win(F, 'one/node_modules/command-code/cli.js')] = '';
  single.files[win(F, 'one/node.exe')] = '';
  assert.deepEqual(resolveLaunch(win(F, 'one/cmdc.cmd'), { platform: 'win32', env: { PATH: '' }, io: windowsDisk(single.files) }), { command: win(F, 'one/node.exe'), args: [win(F, 'one/node_modules/command-code/cli.js')], env: null });
});

test('a batch shim is refused when its package or declared executable cannot be verified', () => {
  // `windows_shims_never_launch_a_shell_host`
  const shell = npmLayout(win(F, 'shell'));
  const { shim: shellShim } = shell.shim('opencode', 'opencode-ai', { declared: 'CMD.exe', extra: { 'CMD.exe': '' } });
  assert.deepEqual(resolveLaunch(shellShim, { platform: 'win32', env: {}, io: windowsDisk(shell.files) }), { error: 'The npm harness executable must not be a shell.' });

  // `rejects_unknown_batch_files_and_npm_entries_outside_the_package`
  const outside = { [win(F, 'outside/codex.cmd')]: '', [win(F, 'outside.js')]: '' };
  const metadata = win(F, 'outside/node_modules/@openai/codex/package.json');
  for (const declared of ['../../outside.js', 'C:/Windows/System32/cmd.exe', '/abs/cli.js', 'cli\u0000.js', 'cli\n.js']) {
    assert.deepEqual(resolveLaunch(win(F, 'outside/codex.cmd'), { platform: 'win32', env: {}, io: windowsDisk({ ...outside, [metadata]: JSON.stringify({ bin: { codex: declared } }) }) }), { error: 'The npm harness executable must stay inside its package.' }, declared);
  }
  // A package folder with invalid metadata or an unusable entry fails at that declaration.
  const broken = { [win(F, 'broken/dsh.cmd')]: '', [win(F, 'broken/node_modules/@deepseek-ai/dsh/other.js')]: '' };
  const probe = (packageJson) => resolveLaunch(win(F, 'broken/dsh.cmd'), { platform: 'win32', env: {}, io: windowsDisk({ ...broken, ...(packageJson === undefined ? {} : { [win(F, 'broken/node_modules/@deepseek-ai/dsh/package.json')]: packageJson }) }) });
  for (const packageJson of [undefined, '{not json', JSON.stringify({ bin: { other: 'cli.js' } }), JSON.stringify({ bin: { dsh: 'missing.js' } }), ' '.repeat(64 * 1024 + 1)]) {
    assert.match(probe(packageJson).error, /metadata|matching executable|could not be found/, String(packageJson)?.slice(0, 40));
  }

  for (const name of ['custom.cmd', 'unreadable.cmd']) {
    assert.equal(resolveLaunch(win(F, name), { platform: 'win32', env: {}, io: windowsDisk({}) }).error,
      'This batch launcher is unsupported. Select the native harness executable instead.');
  }
  assert.match(resolveLaunch(win(F, 'lost/claude.cmd'), { platform: 'win32', env: { PATH: '' }, io: windowsDisk({}) }).error,
    /Reinstall it with `npm install -g @anthropic-ai\/claude-code`/);
});

test('ZCode\'s .cmd shim starts the shipped CLI it names, and only in that exact shape', () => {
  // ZCode's installer writes a two-line shim instead of an npm layout:
  //   @echo off
  //   node "C:\Users\<user>\.zcode\cli-bin\zcode.cjs" %*
  // That literal shape is read, and its target started under node, never through
  // cmd.exe; `%name%`, `&` and line breaks are never expanded.
  const root = win(F, 'zcode');
  const shim = win(root, 'zcode.cmd');
  const target = win(root, '.zcode/cli-bin/zcode.cjs');
  const node = win(root, '.zcode/cli-bin/node.exe');
  const body = (targetPath = target, tail = '%*') => `@echo off\r\nnode "${targetPath}" ${tail}\r\n`;
  const resolve = (text, extra = {}, env = { PATH: '' }) => resolveLaunch(shim, {
    platform: 'win32', env, io: windowsDisk({ [target]: '', [node]: '', ...extra, [shim]: text }),
  });
  const refused = 'This batch launcher is unsupported. Select the native harness executable instead.';
  const expected = { command: node, args: [target], env: null };

  // `@echo off` is case-insensitive; CRLF, LF and trailing blanks do not matter.
  for (const text of [
    body(),
    `@ECHO OFF\r\nnode.exe "${target}" %*   \r\n`,
    `@echo off\n  node   "${target}"  %*  `,
  ]) assert.deepEqual(resolve(text), expected, JSON.stringify(text));

  // It runs on the `node.exe` beside the target, else on the node found on PATH.
  const runtime = win(root, 'runtime/node.exe');
  assert.deepEqual(resolve(body(), { [node]: null, [runtime]: '' }, { PATH: win(root, 'runtime') }), { command: runtime, args: [target], env: null });
  assert.match(resolve(body(), { [node]: null }).error, /^Node\.js is required/);

  // An expanded value, another command, an extra argument or an extra line is refused.
  const expanded = '%USERPROFILE%\\.zcode\\cli-bin\\zcode.cjs';
  for (const text of [
    body(expanded),
    body(target, '%* && whoami'),
    body(target, '--inspect %*'),
    body(target, '"%USERPROFILE%"'),
    `@echo off\r\nnode "${target}" %*\r\nnode "${target}" %*\r\n`,
    `@echo off\r\nnode "${target}" %*\r\n\r\n`,
    `@echo off\r\necho node "${target}" %*\r\n`,
    `node "${target}" %*\r\n`,
  ]) assert.deepEqual(resolve(text), { error: refused }, JSON.stringify(text));

  // `&` is a legal file-name character on Windows, and is refused on principle.
  const ampersand = win(root, 'a&b/zcode.cjs');
  assert.deepEqual(resolve(body(ampersand), { [ampersand]: '' }), { error: refused });

  // The target must be the shipped `zcode.cjs`, absolute, and it must be there.
  const renamed = win(root, '.zcode/cli-bin/zcode-renamed.cjs');
  assert.deepEqual(resolve(body(renamed), { [renamed]: '' }), { error: refused });
  assert.deepEqual(resolve(body(), { [target]: null }), { error: refused });
  for (const targetPath of [win(root, '.zcode/cli-bin/zcode.js'), '.zcode\\cli-bin\\zcode.cjs']) {
    assert.deepEqual(resolve(body(targetPath), { [targetPath]: '' }), { error: refused }, targetPath);
  }
  // A `zcode.cmd` that cannot be read is still refused as before.
  assert.deepEqual(resolveLaunch(win(F, 'missing/zcode.cmd'), { platform: 'win32', env: {}, io: windowsDisk({}) }), { error: refused });

  // Only Windows has this branch: elsewhere the path is started as given.
  const unixShim = posix(U, 'zcode.cmd');
  assert.deepEqual(resolveLaunch(unixShim, { platform: 'linux', env: {}, io: unixDisk({ [unixShim]: body() }) }), { command: unixShim, args: [], env: null });
});

test('native and Unix program paths remain direct', () => {
  // `native_and_unix_program_paths_remain_direct`
  for (const [file, platform] of [['C:/tools/codex.exe', 'win32'], ['C:\\tools\\codex.COM', 'win32'], ['/opt/homebrew/bin/codex', 'linux'], ['/home/user/.local/bin/claude', 'darwin']]) {
    assert.deepEqual(resolveLaunch(file, { platform, env: {}, io: fakeDisk() }), { command: file, args: [], env: null }, file);
  }
  // A Node script on Unix runs by its shebang.
  assert.deepEqual(resolveLaunch('/opt/tools/cli.cjs', { platform: 'linux', env: {}, io: fakeDisk() }), { command: '/opt/tools/cli.cjs', args: [], env: null });
  // On Windows it needs node: the one beside it, else one on the search path, else it is refused.
  const script = win('C:/tools/cli.cjs');
  assert.deepEqual(resolveLaunch(script, { platform: 'win32', env: { PATH: '' }, io: windowsDisk({ [script]: '' }) }), { error: NO_NODE });
  const node = win('C:/Program Files/nodejs/node.exe');
  assert.deepEqual(resolveLaunch(script, { platform: 'win32', env: { PATH: 'C:/Program Files/nodejs' }, io: windowsDisk({ [script]: '', [node]: '' }) }), { command: node, args: [script], env: null });
  assert.deepEqual(resolveLaunch(script, { platform: 'win32', env: { PATH: 'C:/Program Files/nodejs' }, io: windowsDisk({ [script]: '', [win('C:/tools/node.exe')]: '' }) }), { command: win('C:/tools/node.exe'), args: [script], env: null }, 'the one beside it first');
  assert.equal(resolveLaunch('', { platform: 'win32', env: {}, io: fakeDisk() }), null);
});

test('a pnpm shim runs only the entry its package declares', () => {
  // `windows_pnpm_shims_run_only_the_entry_their_package_declares`
  const root = win('C:/pnpm');
  const store = win(root, 'global/v11/hash/node_modules');
  const files = {
    [win(store, 'opencode-ai/package.json')]: JSON.stringify({ bin: { opencode: './bin/opencode.exe' } }),
    [win(store, 'opencode-ai/bin/opencode.exe')]: '',
    [win(store, 'opencode-ai/bin/other.exe')]: '',
    [win(root, 'bin/opencode.cmd')]: '@SETLOCAL\r\n@"%~dp0\\..\\global\\v11\\hash\\node_modules\\opencode-ai\\bin\\opencode.exe"  %*\r\n',
  };
  const resolve = (map) => resolveLaunch(win(root, 'bin/opencode.cmd'), { platform: 'win32', env: { PATH: '' }, io: windowsDisk(map) });
  assert.deepEqual(resolve(files), { command: win(store, 'opencode-ai/bin/opencode.exe'), args: [], env: null });
  // Pointing at another executable of the same package is not the declared entry: nothing is read off it.
  assert.match(resolve({ ...files, [win(root, 'bin/opencode.cmd')]: '@"%~dp0\\..\\global\\v11\\hash\\node_modules\\opencode-ai\\bin\\other.exe" %*\r\n' }).error, /^The npm harness package could not be found/);

  // `windows_pnpm_node_shims_run_the_declared_script_with_the_adjacent_node`
  const home = root;
  const script = win(store, '@earendil-works/pi-coding-agent/dist/bundle/cli.js');
  assert.deepEqual(resolveLaunch(win(home, 'bin/pi.cmd'), { platform: 'win32', env: { PATH: '' }, io: windowsDisk({
    [win(home, 'bin/node.exe')]: '',
    [win(store, '@earendil-works/pi-coding-agent/package.json')]: JSON.stringify({ bin: { pi: 'dist/bundle/cli.js' } }),
    [script]: '',
    [win(home, 'bin/pi.cmd')]: '@SETLOCAL\r\n@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\..\\global\\v11\\hash\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js" %*\r\n)\r\n',
  }) }), { command: win(home, 'bin/node.exe'), args: [script], env: null });
});

test('pi.dev\'s managed install runs its sibling launcher with node, and nothing else', () => {
  // `windows_pi_managed_install_runs_its_sibling_launcher_with_node`
  const root = win('C:/pi');
  const node = win(root, 'agent/bin/node.exe');
  const launcher = win(root, 'agent/bin/pi-launcher.js');
  const shim = win(root, 'agent/bin/pi.cmd');
  const files = { [node]: '', [win(root, 'agent/install/managed-install.json')]: '{}', [launcher]: '' };
  const resolve = (body, extra = {}) => resolveLaunch(shim, { platform: 'win32', env: { PATH: '' }, io: windowsDisk({ ...files, ...extra, [shim]: body }) });
  const expected = { command: node, args: [launcher], env: null };
  assert.deepEqual(resolve('@ECHO off\r\nSETLOCAL\r\nSET "node=node"\r\n"%node%" "%~dp0pi-launcher.js" %*\r\n'), expected);
  // Managed launchers may leave the Node command unquoted.
  for (const body of ['@ECHO off\r\nnode "%~dp0pi-launcher.js" %*\r\n', '@node.exe "%~dp0pi-launcher.js" %*\r\n']) assert.deepEqual(resolve(body), expected, body);
  // Not node, not beside the shim, or not a script: the launcher is not taken.
  const decoys = { [win(root, 'agent/elsewhere.js')]: '', [win(root, 'agent/bin/pi-launcher.exe')]: '' };
  for (const body of [
    '"%other%" "%~dp0pi-launcher.js" %*',
    '"%node%" "%~dp0..\\elsewhere.js" %*',
    '"%node%" "%~dp0pi-launcher.exe" %*',
    '"%node%" "%~dp0missing.js" %*',
    'echo node "%~dp0pi-launcher.js" %*',
    'node --require other.js "%~dp0pi-launcher.js" %*',
    'node "%~dp0..\\elsewhere.js" %*',
    'node "%~dp0pi-launcher.exe" %*',
    'node "%~dp0missing.js" %*',
  ]) assert.match(resolve(body, decoys).error, /^The npm harness package could not be found/, body);
});

/* ----------------------------------------------------------- the spawn side */

test('toSpawnTarget starts verified entry points and refuses unknown batch launchers', () => {
  // Real files in a private folder, so `toSpawnTarget` reads the real disk; nothing is started.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-launch-'));
  try {
    const write = (file, text) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    };
    const at = (...parts) => path.join(root, ...parts);
    write(at('npm', 'node_modules', 'opencode-ai', 'package.json'), JSON.stringify({ bin: { opencode: './bin/opencode.exe' } }));
    write(at('npm', 'node_modules', 'opencode-ai', 'bin', 'opencode.exe'), '');
    write(at('npm', 'opencode.cmd'), '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n"%dp0%\\node_modules\\opencode-ai\\bin\\opencode.exe"   %*\r\n');
    write(at('npm', 'node_modules', '@openai', 'codex', 'package.json'), JSON.stringify({ bin: { codex: 'bin/codex.js' } }));
    write(at('npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js'), '');
    write(at('npm', 'codex.cmd'), '@ECHO off\r\n');
    write(at('npm', 'node_modules', 'cline', 'package.json'), JSON.stringify({ bin: { cline: 'CMD.exe' } }));
    write(at('npm', 'node_modules', 'cline', 'CMD.exe'), '');
    write(at('npm', 'cline.cmd'), '');
    write(at('custom.cmd'), '@echo off\r\n');
    write(at('ZCode', 'ZCode.exe'), '');
    write(at('ZCode', 'resources', 'glm', 'zcode.cjs'), '');
    const env = { PATH: '' };
    const real = (...parts) => fs.realpathSync.native(at(...parts));

    // The declared entry, directly: cmd.exe is nowhere in it.
    const exe = toSpawnTarget(at('npm', 'opencode.cmd'), ['models'], 'win32', env);
    assert.deepEqual([exe.command, exe.args, exe.env, exe.windowsVerbatimArguments], [real('npm', 'node_modules', 'opencode-ai', 'bin', 'opencode.exe'), ['models'], undefined, undefined]);
    assert.equal(launchFailure(exe), null);
    assert.equal(launchEnv(exe, env), env, 'no environment of its own: the caller\'s as it is');
    // A declared script runs under the `node.exe` beside its shim.
    write(at('npm', 'node.exe'), '');
    const script = toSpawnTarget(at('npm', 'codex.cmd'), ['app-server'], 'win32', env);
    assert.deepEqual([script.command, script.args], [real('npm', 'node.exe'), [real('npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js'), 'app-server']]);
    // A shim whose entry is a shell is refused, in the reference's words.
    const shell = toSpawnTarget(at('npm', 'cline.cmd'), ['models'], 'win32', env);
    assert.deepEqual([shell.command, shell.error], [at('npm', 'cline.cmd'), 'The npm harness executable must not be a shell.']);
    // The bundled CLI: its app's runtime and the variable it needs.
    const bundled = toSpawnTarget(at('ZCode', 'resources', 'glm', 'zcode.cjs'), ['app-server'], 'win32', env);
    assert.deepEqual([bundled.command, bundled.args, launchEnv(bundled, { A: '1' })], [real('ZCode', 'ZCode.exe'), [real('ZCode', 'resources', 'glm', 'zcode.cjs'), 'app-server'], { A: '1', ELECTRON_RUN_AS_NODE: '1' }]);
    // Unknown launchers are refused before their arguments could reach cmd.exe.
    const custom = toSpawnTarget(at('custom.cmd'), ['a b', 'x&y'], 'win32', env);
    assert.deepEqual(custom.args, ['a b', 'x&y']);
    assert.equal(launchFailure(custom), 'This batch launcher is unsupported. Select the native harness executable instead.');
    assert.equal(launchFailure(toSpawnTarget(at('custom.cmd'), ['line one\nline two'], 'win32', env)), 'This batch launcher is unsupported. Select the native harness executable instead.');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the real disk reads this machine\'s search folders', () => {
  const dirs = searchDirectories();
  // PATH leads, in its order; nothing is listed twice.
  const inherited = [...new Set((process.env.PATH ?? process.env.Path ?? '').split(';').map((item) => item.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean))];
  assert.ok(inherited.length > 0);
  assert.deepEqual(dirs.slice(0, inherited.length), inherited);
  assert.equal(new Set(dirs).size, dirs.length);
  // Windows: npm's shims, and a file read as a file.
  if (process.platform === 'win32') {
    const npm = path.join(process.env.APPDATA ?? '', 'npm');
    if (process.env.APPDATA) assert.ok(dirs.includes(npm), npm);
    const here = fileURLToPath(import.meta.url);
    assert.equal(typeof diskIo.readText(here), 'string');
    assert.equal(diskIo.realPath(here), fs.realpathSync.native(here));
  }
});
