/**
 * Where a harness's program is found, and how it is started.
 *
 * The port of the reference's `providers/launch.rs` and of the copies a desktop
 * app ships inside its own bundle (`providers.rs` `executable`: `zcode::bundled`,
 * `devin::bundled`). `detect.js` uses it in `resolveCommandPath` and
 * `toSpawnTarget`, so every path that starts a CLI (the runner, the drivers,
 * model discovery, sign-in) finds and starts a program the same way.
 *
 * Finding a program (`findInDirectories`): the directories `searchDirectories`
 * lists, in order, and in each the first `name.exe`, `name.com`, `name.cmd`,
 * `name.bat`, `name` that is a file (on Unix one that carries an exec bit). An
 * app opened from the Dock or the Start menu inherits a PATH that may lack the
 * places the user's shell finds a CLI, so after PATH come the ones installers
 * use (`search_directories`):
 *
 *  - the user's home: `.local/bin`, `.kimi-code/bin`, `.kimi-code/Scripts`,
 *    `.opencode/bin`, `.kilo/bin`, `.cargo/bin`, `.bun/bin`, `.grok/bin`,
 *    `.volta/bin`, `.npm-global/bin`;
 *  - the Node a version manager installed (fnm, nvm, mise, asdf, nvm-windows):
 *    its default version, else its newest;
 *  - Windows: `%APPDATA%\npm`, `%LOCALAPPDATA%\Microsoft\WinGet\Links`, the
 *    Node the pi.dev installer adds, `%ProgramFiles%\nodejs` and PowerShell;
 *    elsewhere Homebrew and the system folders;
 *  - where `npm i -g` puts CLIs (a configured `prefix`, else the real `node`'s
 *    own) and pnpm's global folder.
 *
 * Starting one (`resolveLaunch`): a native program directly. ZCode's bundled
 * CLI (`glm/zcode.cjs`) on the Electron runtime its desktop app ships beside
 * it, with `ELECTRON_RUN_AS_NODE=1`. Another Node script under `node` (the
 * `node.exe` beside it, else the one found as above).
 *
 * An npm `.cmd` shim forwards its arguments through cmd.exe, where a line break
 * ends the command and `%name%` is expanded: a prompt would not survive it. So
 * what the shim starts is read and started directly instead: the entry its
 * package declares in `package.json` `bin`, a pnpm shim's `%~dp0` target only
 * when it is exactly that entry, and pi.dev's `pi-launcher.js` only beside its
 * own shim.
 *
 * ZCode's installer writes a shim of its own rather than an npm layout:
 * `@echo off`, then one `node "<absolute zcode.cjs>" %*` line. That literal
 * shape is read too, and its target started under node. Nothing else about the
 * shim is used: no variable is expanded and the line never reaches cmd.exe, so
 * `%name%`, `&` and line breaks are still just text.
 *
 * Refuse unrecognized batch launchers, missing runtimes, and npm entries
 * that point to a shell or leave their package, as in `launch.rs`.
 *
 * Lookups read the file system through a small object (`diskIo`); a test stands
 * one up from a map of files (`test/launch.test.mjs`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { childEnvValue } from './child-env.js';

/** `package.json` and a shim are read no further than this (`launch.rs`). */
const METADATA_LIMIT = 64 * 1024;
const SHIM_LIMIT = 64 * 1024;

const HOME_TOOL_DIRS = Object.freeze([
  '.local/bin', '.kimi-code/bin', '.kimi-code/Scripts', '.opencode/bin', '.kilo/bin',
  '.cargo/bin', '.bun/bin', '.grok/bin', '.volta/bin', '.npm-global/bin',
]);

/** The npm package behind a launcher's name (`launch.rs` `resolve`). */
const NPM_PACKAGES = Object.freeze({
  codex: '@openai/codex',
  claude: '@anthropic-ai/claude-code',
  opencode: 'opencode-ai',
  pi: '@earendil-works/pi-coding-agent',
  dsh: '@deepseek-ai/dsh',
  'command-code': 'command-code',
  cmdc: 'command-code',
  commandcode: 'command-code',
  copilot: '@github/copilot',
  cline: 'cline',
  kilo: '@kilocode/cli',
  kilocode: '@kilocode/cli',
  kimi: '@moonshot-ai/kimi-code',
  mcode: '@minimax-ai/code',
  netlify: 'netlify-cli',
  npx: 'npm',
});

/** A package's entry that is one of these never runs (`launch.rs`). */
const SHELL_HOSTS = Object.freeze(['cmd.exe', 'powershell.exe', 'pwsh.exe', 'wscript.exe', 'cscript.exe', 'mshta.exe']);
const UNSUPPORTED_BATCH = 'This batch launcher is unsupported. Select the native harness executable instead.';
const NODE_REQUIRED = 'Node.js is required by this harness. Install Node.js or use the native harness installer.';

const isWindows = (platform) => platform === 'win32';
/** Path operations for the platform asked about, which need not be this one. */
const pathsOf = (platform) => (isWindows(platform) ? path.win32 : path.posix);
const valueOf = (env, name, platform) => {
  const value = childEnvValue(env, name, platform);
  return typeof value === 'string' && value.length > 0 ? value : null;
};

/* ------------------------------------------------------------------- the disk */

function readHead(file, limit) {
  let handle = null;
  try {
    handle = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(limit);
    return buffer.subarray(0, fs.readSync(handle, buffer, 0, limit, 0)).toString('utf8');
  } catch {
    return null;
  } finally {
    if (handle !== null) {
      try { fs.closeSync(handle); } catch { /* nothing more to do */ }
    }
  }
}

/** The file system as a lookup reads it. */
export const diskIo = Object.freeze({
  isFile: (file) => {
    try { return fs.statSync(file).isFile(); } catch { return false; }
  },
  exists: (file) => {
    try { fs.statSync(file); return true; } catch { return false; }
  },
  mode: (file) => {
    try { return fs.statSync(file).mode; } catch { return null; }
  },
  readDir: (dir) => {
    try { return fs.readdirSync(dir); } catch { return null; }
  },
  /** The first `limit` bytes as text, or null when the file cannot be read. */
  readText: (file, limit = METADATA_LIMIT) => readHead(file, limit),
  realPath: (file) => {
    try { return fs.realpathSync.native(file); } catch { return null; }
  },
});

const ioOf = (io) => (io && typeof io === 'object' ? { ...diskIo, ...io } : diskIo);

/* ------------------------------------------------------------------ the path */

/** PATH entries from an environment object, in order, without empty slots. */
function pathEntries(env, platform) {
  const raw = childEnvValue(env, 'PATH', platform) ?? env?.Path ?? env?.path ?? '';
  if (typeof raw !== 'string' || raw.length === 0) return [];
  return raw
    .split(isWindows(platform) ? ';' : ':')
    .map((item) => item.trim().replace(/^"(.*)"$/, '$1'))
    .filter((item) => item.length > 0);
}

/** `home_directory`: the user's home as the platform names it. */
export function homeDirectory({ platform = process.platform, env = process.env } = {}) {
  const windows = isWindows(platform);
  const first = valueOf(env, windows ? 'USERPROFILE' : 'HOME', platform) ?? valueOf(env, windows ? 'HOME' : 'USERPROFILE', platform);
  if (first) return first;
  const drive = windows ? valueOf(env, 'HOMEDRIVE', platform) : null;
  const rest = windows ? valueOf(env, 'HOMEPATH', platform) : null;
  return drive && rest ? `${drive}${rest}` : null;
}

/**
 * The newest `v1.2.3` / `1.2.3` folder in `dir`, compared as numbers; only the
 * ones equal to `prefix` or under it when there is one (`v22` matches
 * `v22.1.0`, not `v220.0.0`). Null when there is none.
 */
function newestVersion(dir, prefix, { platform, io }) {
  const names = io.readDir(dir);
  if (!Array.isArray(names)) return null;
  let newest = null;
  for (const name of names) {
    if (typeof name !== 'string') continue;
    if (prefix && name !== prefix && !name.startsWith(`${prefix}.`)) continue;
    const parts = name.replace(/^v/, '').split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : null));
    if (parts.some((part) => part === null)) continue;
    if (newest === null || newer(parts, newest.parts)) newest = { parts, name };
  }
  return newest === null ? null : pathsOf(platform).join(dir, newest.name);
}

/** Whether version `a` is later than `b`, folder by folder (`Vec`'s order). */
function newer(a, b) {
  const shared = Math.min(a.length, b.length);
  for (let index = 0; index < shared; index += 1) {
    if (a[index] !== b[index]) return a[index] > b[index];
  }
  return a.length > b.length;
}

/** `node_manager_dirs`: where fnm, nvm, mise, asdf and nvm-windows keep their Node. */
function nodeManagerDirs({ platform, env, home, io }) {
  const windows = isWindows(platform);
  const join = (base, ...rest) => (base ? pathsOf(platform).join(base, ...rest) : null);
  const underHome = (dir) => (home ? join(home, dir) : null);
  /** On Windows the folder itself holds `node.exe`; elsewhere its `bin` does. */
  const bin = (dir) => (windows ? dir : join(dir, 'bin'));
  const dirs = [];
  const appData = windows ? valueOf(env, 'APPDATA', platform) : null;
  for (const root of [valueOf(env, 'FNM_DIR', platform), underHome('.local/share/fnm'), underHome('Library/Application Support/fnm'), appData ? join(appData, 'fnm') : null]) {
    if (!root) continue;
    // Its default alias when there is one, else its newest version.
    const alias = join(root, 'aliases/default');
    const version = io.exists(alias) ? alias : join(newestVersion(join(root, 'node-versions'), '', { platform, io }) ?? '', 'installation');
    if (version) dirs.push(bin(version));
  }
  const nvm = valueOf(env, 'NVM_DIR', platform) ?? underHome('.nvm');
  if (nvm) {
    const versions = join(nvm, 'versions/node');
    // `nvm alias default` names a version, a major one included (`22`).
    const number = (io.readText(join(nvm, 'alias/default')) ?? '').trim().replace(/^v/, '');
    const prefix = /^[0-9]/.test(number) ? `v${number}` : '';
    const version = newestVersion(versions, prefix, { platform, io }) ?? newestVersion(versions, '', { platform, io });
    if (version) dirs.push(join(version, 'bin'));
  }
  for (const [root, installs] of [
    [valueOf(env, 'MISE_DATA_DIR', platform) ?? underHome('.local/share/mise'), 'installs/node'],
    [valueOf(env, 'ASDF_DATA_DIR', platform) ?? underHome('.asdf'), 'installs/nodejs'],
  ]) {
    const version = root ? newestVersion(join(root, installs), '', { platform, io }) : null;
    if (version) dirs.push(bin(version));
  }
  if (windows) {
    const link = valueOf(env, 'NVM_SYMLINK', platform);
    if (link) dirs.push(link);
    const managed = valueOf(env, 'NVM_HOME', platform);
    const version = managed ? newestVersion(managed, '', { platform, io }) : null;
    if (version) dirs.push(version);
  }
  return dirs;
}

/**
 * `npm_global_bin`: where `npm i -g` puts CLIs, located the way npm does
 * without running it. A configured `prefix` (the environment, then `~/.npmrc`)
 * that is absolute; else, off Windows, the prefix of the real `node` binary, so
 * a node reached through a symlink still counts. Windows' default prefix
 * (`%APPDATA%\npm`) is already searched.
 */
function npmGlobalBin({ platform, env, home, dirs, io }) {
  const paths = pathsOf(platform);
  const absolute = (value) => (value ? paths.isAbsolute(value) : false);
  const configured = ['NPM_CONFIG_PREFIX', 'npm_config_prefix'].map((key) => valueOf(env, key, platform)).find(Boolean) ?? npmrcPrefix(home, { platform, io });
  if (isWindows(platform)) return absolute(configured) ? configured : null;
  if (absolute(configured)) return paths.join(configured, 'bin');
  const node = findInDirectories('node', dirs, { platform, io });
  const real = node === null ? null : io.realPath(node);
  if (real === null) return null;
  return paths.join(paths.dirname(paths.dirname(real)), 'bin');
}

/** The `prefix` a user's `~/.npmrc` sets, with its `~/` read as the home folder. */
function npmrcPrefix(home, { platform, io }) {
  const text = home ? io.readText(pathsOf(platform).join(home, '.npmrc')) : null;
  if (typeof text !== 'string') return null;
  for (const line of text.split(/\r?\n/)) {
    const at = line.indexOf('=');
    if (at === -1 || line.slice(0, at).trim() !== 'prefix') continue;
    const value = line.slice(at + 1).trim().replace(/^"+|"+$/g, '');
    return value.startsWith('~/') && home ? pathsOf(platform).join(home, value.slice(2)) : value;
  }
  return null;
}

/** `pnpm_global_dir`: `PNPM_HOME` when `pnpm setup` configured the shell, else pnpm's own default. */
function pnpmGlobalDir({ platform, env, home }) {
  const join = (base, ...rest) => (base ? pathsOf(platform).join(base, ...rest) : null);
  const configured = valueOf(env, 'PNPM_HOME', platform);
  if (configured && pathsOf(platform).isAbsolute(configured)) return configured;
  if (isWindows(platform)) return join(valueOf(env, 'LOCALAPPDATA', platform) ?? join(home, 'AppData/Local'), 'pnpm');
  return join(home, platform === 'darwin' ? 'Library/pnpm' : '.local/share/pnpm');
}

/** `search_directories`: every folder a harness's program is looked for in, in order. */
export function searchDirectories({ platform = process.platform, env = process.env, io } = {}) {
  const disk = ioOf(io);
  const join = (base, ...rest) => (base ? pathsOf(platform).join(base, ...rest) : null);
  const dirs = pathEntries(env, platform);
  const home = homeDirectory({ platform, env });
  if (home) for (const dir of HOME_TOOL_DIRS) dirs.push(join(home, dir));
  dirs.push(...nodeManagerDirs({ platform, env, home, io: disk }));
  if (isWindows(platform)) {
    // Where `npm i -g` writes its shims, the WinGet links, the Node the pi.dev
    // installer adds, Node's own folder and PowerShell.
    const roaming = valueOf(env, 'APPDATA', platform) ?? join(home, 'AppData/Roaming');
    if (roaming) dirs.push(join(roaming, 'npm'));
    const local = valueOf(env, 'LOCALAPPDATA', platform) ?? join(home, 'AppData/Local');
    if (local) {
      dirs.push(join(local, 'Microsoft/WinGet/Links'));
      dirs.push(join(local, 'pi-node/current'));
    }
    const programs = valueOf(env, 'ProgramFiles', platform);
    if (programs) dirs.push(join(programs, 'nodejs'));
    const systemRoot = valueOf(env, 'SystemRoot', platform);
    if (systemRoot) dirs.push(join(systemRoot, 'System32/WindowsPowerShell/v1.0'));
  } else {
    dirs.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin');
  }
  const npm = npmGlobalBin({ platform, env, home, dirs: [...dirs], io: disk });
  if (npm) dirs.push(npm);
  const pnpm = pnpmGlobalDir({ platform, env, home });
  if (pnpm) dirs.push(pnpm);
  return [...new Set(dirs)];
}

/**
 * findInDirectories(name, dirs, { platform, io }) -> the program's path, or null
 *
 * `find_in_directories`: the first of `name.exe`, `name.com`, `name.cmd`,
 * `name.bat`, `name` that is a file in the first folder that has one; on Unix
 * it must carry an exec bit.
 */
export function findInDirectories(name, dirs, { platform = process.platform, io } = {}) {
  const disk = ioOf(io);
  const paths = pathsOf(platform);
  for (const dir of Array.isArray(dirs) ? dirs : []) {
    if (typeof dir !== 'string' || dir.length === 0) continue;
    for (const extension of isWindows(platform) ? ['.exe', '.com', '.cmd', '.bat', ''] : ['']) {
      const file = paths.join(dir, `${name}${extension}`);
      if (!disk.isFile(file)) continue;
      if (!isWindows(platform) && ((disk.mode(file) ?? 0) & 0o111) === 0) continue;
      return file;
    }
  }
  return null;
}

/**
 * The environment a launched program gets (`widen_process_path`): the caller's,
 * with the folders above appended to PATH. What PATH already lists keeps its
 * order, so nothing is shadowed; a PATH that lists them all is left as it is.
 */
export function widenPath(env, { platform = process.platform, io } = {}) {
  const source = env && typeof env === 'object' ? env : {};
  const all = searchDirectories({ platform, env: source, io });
  if (all.length === pathEntries(source, platform).length) return source;
  const widened = { ...source };
  const key = Object.keys(source).find((name) => name.toLowerCase() === 'path') ?? 'PATH';
  widened[key] = all.join(isWindows(platform) ? ';' : ':');
  return widened;
}

/* ---------------------------------------------------- CLIs bundled with apps */

/**
 * `bundled_candidates`: the copy of a CLI that its desktop app ships inside its
 * own bundle, for an install that has none on PATH. electron-builder's default
 * install folders; the inner layout is the same on every platform.
 */
export function bundledCandidates(id, { platform = process.platform, env = process.env } = {}) {
  const join = (base, ...rest) => (base ? pathsOf(platform).join(base, ...rest) : null);
  const home = homeDirectory({ platform, env });
  if (id === 'zcode') {
    // The system-wide bundle, and the one in the user's own Applications folder.
    if (platform === 'darwin') {
      return [['/Applications', 'ZCode.app'], [home, 'Applications/ZCode.app']]
        .filter(([root]) => root)
        .map(([root, bundle]) => join(root, bundle, 'Contents/Resources/glm/zcode.cjs'));
    }
    if (platform === 'win32') {
      // Per-user under %LOCALAPPDATA%\Programs, per-machine under %ProgramFiles%.
      const roots = [join(valueOf(env, 'LOCALAPPDATA', platform), 'Programs'), valueOf(env, 'ProgramFiles', platform)].filter(Boolean);
      return roots.flatMap((root) => ['ZCode', 'zcode'].map((name) => join(root, name, 'resources/glm/zcode.cjs')));
    }
    if (platform === 'linux') return ['/opt/ZCode', '/opt/zcode'].map((root) => join(root, 'resources/glm/zcode.cjs'));
    return [];
  }
  // Devin Desktop ships its CLI inside its app bundle: macOS alone.
  if (id === 'devin' && platform === 'darwin') {
    return [['/Applications', 'Devin.app'], [home, 'Applications/Devin.app']]
      .filter(([root]) => root)
      .map(([root, bundle]) => join(root, bundle, 'Contents/Resources/app/extensions/windsurf/devin/bin/devin'));
  }
  return [];
}

/**
 * `bundled`: the first bundled copy that can be launched. One that carries an
 * exec bit (a direct shebang exec), or that has a desktop app's runtime beside
 * it to launch it; elsewhere any file (`providers/zcode.rs` `runnable`).
 */
export function bundledCommand(id, { platform = process.platform, env = process.env, io } = {}) {
  const disk = ioOf(io);
  return bundledCandidates(id, { platform, env }).find((file) => {
    if (!disk.isFile(file)) return false;
    if (isWindows(platform)) return true;
    return ((disk.mode(file) ?? 0) & 0o111) !== 0 || electronRuntime(file, { platform, io: disk }) !== null;
  }) ?? null;
}

/**
 * `electron_runtime`: the Electron binary a desktop app bundles beside a Node
 * script. Run-as-node is a plain node, and a bundled CLI (ZCode's) is built for
 * exactly that runtime, which is there even where no system node is.
 */
export function electronRuntime(script, { platform = process.platform, io } = {}) {
  const disk = ioOf(io);
  const paths = pathsOf(platform);
  const up = (file, count) => {
    let current = file;
    for (let index = 0; index < count; index += 1) current = paths.dirname(current);
    return current;
  };
  if (platform === 'darwin') {
    // …/ZCode.app/Contents/Resources/<…>/cli.cjs runs on …/Contents/MacOS/ZCode.
    const contents = up(script, 3);
    const bundle = paths.dirname(contents);
    const name = paths.basename(bundle);
    if (paths.basename(contents) !== 'Contents' || !name.endsWith('.app')) return null;
    const binary = paths.join(contents, 'MacOS', name.slice(0, -4));
    return disk.isFile(binary) ? binary : null;
  }
  // <root>/resources/<…>/cli.cjs runs on <root>/<name>[.exe].
  const resources = up(script, 2);
  if (paths.basename(resources).toLowerCase() !== 'resources') return null;
  const root = paths.dirname(resources);
  const name = paths.basename(root);
  const candidates = isWindows(platform) ? [`${name}.exe`, `${name.toLowerCase()}.exe`] : [name, name.toLowerCase()];
  return candidates.map((candidate) => paths.join(root, candidate)).find((binary) => disk.isFile(binary)) ?? null;
}

/* -------------------------------------------------------------- what is run */

/** `find_native_node`: the first `node.exe` of the folders. A `node.cmd` never counts. */
function findNativeNode(dirs, paths, io) {
  for (const dir of dirs) {
    const node = paths.join(dir, 'node.exe');
    if (io.isFile(node)) return node;
  }
  return null;
}

/** `node_launch`: a Node script under the `node.exe` beside it, else the first one found on the search path. */
function nodeLaunch(script, directory, { platform, env, io, paths }) {
  const beside = paths.join(directory, 'node.exe');
  const node = io.isFile(beside) ? beside : findNativeNode(searchDirectories({ platform, env, io }), paths, io);
  return node === null ? null : { command: node, args: [script], env: null };
}

/** The first bytes of a shim as its lines; null when it cannot be read. */
function shimLines(shim, io) {
  const text = io.readText(shim, SHIM_LIMIT);
  return typeof text === 'string' ? text.split('\n').map((line) => line.replace(/\r$/, '')) : null;
}

/**
 * `shim_tokens`: the quoted words of a batch shim, each preceded by the line's
 * unquoted word when that is a literal `node` command.
 */
function shimTokens(shim, io) {
  const lines = shimLines(shim, io);
  if (lines === null) return null;
  const tokens = [];
  for (const line of lines) {
    const pieces = line.split('"');
    const head = (pieces[0] ?? '').trim().replace(/^@+/, '');
    const lowered = head.toLowerCase();
    if (lowered === 'node' || lowered === 'node.exe') tokens.push(head);
    for (let at = 1; at < pieces.length; at += 2) tokens.push(pieces[at]);
  }
  return tokens;
}

/** `shim_target`: a `%~dp0`-relative shim word as a real path; any other variable in it refuses it. */
function shimTarget(directory, token, { io, paths }) {
  if (typeof token !== 'string' || token.length < 5) return null;
  const prefix = token.slice(0, 5);
  if (prefix.toLowerCase() !== '%~dp0' && prefix.toLowerCase() !== '%dp0%') return null;
  const relative = token.slice(5).replace(/^[\\/]+/, '').replace(/\\/g, '/');
  if (relative.includes('%') || relative.includes('!')) return null;
  return io.realPath(paths.join(directory, relative));
}

/**
 * `declared_entry`: the executable a package declares in `package.json` `bin`,
 * kept inside the package. `{ script }` on success, `{ error }` on refusal.
 */
function declaredEntry(packageDir, name, { io, paths }) {
  const text = io.readText(paths.join(packageDir, 'package.json'), METADATA_LIMIT + 1);
  if (text === null) return { error: 'Could not read the npm harness package metadata.' };
  if (Buffer.byteLength(text, 'utf8') > METADATA_LIMIT) return { error: 'The npm harness metadata is too large.' };
  let metadata = null;
  try { metadata = JSON.parse(text); } catch { return { error: 'The npm harness metadata is invalid.' }; }
  const declared = metadata?.bin;
  const bin = typeof declared === 'string' ? declared : declared?.[name];
  if (typeof bin !== 'string') return { error: 'The npm harness package has no matching executable entry.' };
  const inside = bin.replace(/\\/g, '/');
  // A plain relative path: no folder above it, no folder of its own, nothing but text.
  if (inside.length === 0 || /[\u0000-\u001f\u007f-\u009f]/.test(inside) || paths.isAbsolute(inside) || /^[A-Za-z]:/.test(inside) || inside.split('/').includes('..')) {
    return { error: 'The npm harness executable must stay inside its package.' };
  }
  const script = io.realPath(paths.join(packageDir, inside));
  if (script === null) return { error: 'The npm harness executable could not be found.' };
  const root = io.realPath(packageDir);
  if (root === null || !(script === root || script.startsWith(`${root}${paths.sep}`)) || !io.isFile(script)) {
    return { error: 'The npm harness executable must stay inside its package.' };
  }
  return { script };
}

/**
 * `shim_entry`: a pnpm global shim points into a hashed store instead of a
 * `node_modules` beside it. Its `%~dp0`-relative word is taken only when it is
 * exactly the entry the package above it declares: the shim never chooses what runs.
 */
function shimEntry(shim, directory, name, { io, paths }) {
  const tokens = shimTokens(shim, io);
  for (const token of tokens ?? []) {
    const target = shimTarget(directory, token, { io, paths });
    if (target === null) continue;
    // The packages above it, nearest first, at most eight.
    let packageDir = paths.dirname(target);
    for (let depth = 0; depth < 8; depth += 1) {
      const declared = declaredEntry(packageDir, name, { io, paths });
      if (!declared.error && declared.script === target) return target;
      const parent = paths.dirname(packageDir);
      if (parent === packageDir) break;
      packageDir = parent;
    }
  }
  return null;
}

/**
 * `sibling_launcher`: pi.dev's managed install writes `"%node%" "%~dp0pi-launcher.js" %*`.
 * Only a Node script that sits beside the shim itself, started by `node`.
 */
function siblingLauncher(shim, directory, { io, paths }) {
  const root = io.realPath(directory);
  const tokens = root === null ? null : shimTokens(shim, io);
  for (let index = 0; tokens !== null && index + 1 < tokens.length; index += 1) {
    const host = tokens[index].split(/[\\/]/).pop().toLowerCase();
    if (!['%node%', 'node', 'node.exe'].includes(host)) continue;
    const target = shimTarget(root, tokens[index + 1], { io, paths });
    if (target === null) continue;
    if (paths.dirname(target) !== root || !io.isFile(target) || paths.extname(target).toLowerCase() !== '.js') continue;
    return target;
  }
  return null;
}

/**
 * `zcode_shim_launch`: ZCode's installer writes `%USERPROFILE%\.zcode\cli-bin\zcode.cmd`
 * as `@echo off` and `node "<absolute …\zcode.cjs>" %*`, not as an npm package.
 * Only that literal shape is read: a fixed `node` host, a fixed quoted target
 * with the shipped `zcode.cjs` name, and nothing after `%*`. Any variable, other
 * command, extra argument or extra line refuses it, so the widened path is only
 * the target's, never a command line. The target starts under node like any
 * other script, never through cmd.exe.
 */
function zcodeShimLaunch(shim, lookup) {
  const { io, paths } = lookup;
  const text = io.readText(shim, SHIM_LIMIT);
  if (typeof text !== 'string') return null;
  const lines = text.split('\n');
  if (lines.length < 2 || lines.length > 3) return null;
  if (lines.length === 3 && lines[2] !== '') return null;
  const header = lines[0].replace(/\r$/, '');
  const body = lines[1].replace(/\r$/, '');
  if (header.includes('\r') || body.includes('\r')) return null;
  if (header.trim().toLowerCase() !== '@echo off') return null;
  const match = /^[ \t]*node(?:\.exe)?[ \t]+"([^"]+)"[ \t]+%\*[ \t]*$/i.exec(body);
  if (match === null) return null;
  const target = match[1];
  if (!paths.isAbsolute(target)) return null;
  if (/["%&|<>]/.test(target) || /[\u0000-\u001f\u007f]/.test(target)) return null;
  if (paths.basename(target) !== 'zcode.cjs') return null;
  if (!io.isFile(target)) return null;
  return nodeLaunch(target, paths.dirname(target), lookup) ?? { error: NODE_REQUIRED };
}

/**
 * resolveLaunch(command, { platform, env, io }) -> what starts `command`
 *
 *   { command, args, env }  the program, the arguments that lead, and the
 *                           environment the choice implies (`null` for none)
 *   { error }               refused, in the reference's words
 *   null                    missing or malformed command name
 *
 * `launch.rs` `resolve`.
 */
export function resolveLaunch(command, { platform = process.platform, env = process.env, io } = {}) {
  if (typeof command !== 'string' || command.length === 0) return null;
  const disk = ioOf(io);
  const windows = isWindows(platform);
  const paths = pathsOf(platform);
  const file = paths.basename(command);
  const extension = paths.extname(command).toLowerCase();
  const lookup = { platform, env, io: disk, paths };
  if (extension === '.js' || extension === '.mjs' || extension === '.cjs') {
    // ZCode's bundled CLI (`glm/zcode.cjs`) is built for the app's own Electron
    // runtime, which exists even where no system node does. Nothing else gets it.
    if (file === 'zcode.cjs' && paths.basename(paths.dirname(command)) === 'glm') {
      const runtime = electronRuntime(command, { platform, io: disk });
      if (runtime !== null) {
        const directory = paths.dirname(command);
        const relative = ['provider', 'zcode-builtin.json'];
        const bundled = paths.join(paths.dirname(directory), 'config', ...relative);
        // Some Windows installers put this beside glm under resources/config.
        // Let the CLI use its ordinary adjacent config whenever it ships one.
        const fallback = windows && !disk.isFile(paths.join(directory, ...relative)) && disk.isFile(bundled);
        return {
          command: runtime, args: [command], env: { ELECTRON_RUN_AS_NODE: '1' },
          ...(fallback ? { envDefaults: { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: bundled } } : {}),
        };
      }
    }
    // Unix: an executable shebang script runs directly.
    if (!windows) return { command, args: [], env: null };
    // Windows cannot exec a Node script directly: it starts under node.
    return nodeLaunch(command, paths.dirname(command), lookup)
      ?? { error: NODE_REQUIRED };
  }
  if (!windows || (extension !== '.cmd' && extension !== '.bat')) return { command, args: [], env: null };

  const name = file.slice(0, file.length - extension.length).toLowerCase();
  // ZCode's shim is not an npm layout: only its exact literal shape is read, and
  // a `.cmd`/`.bat` called zcode that is anything else stays unsupported.
  if (name === 'zcode') return zcodeShimLaunch(command, lookup) ?? { error: UNSUPPORTED_BATCH };
  // An npm shim forwards arguments through cmd.exe: its package's declared entry is launched directly instead.
  const packageName = NPM_PACKAGES[name];
  if (!packageName) return { error: UNSUPPORTED_BATCH };
  const directory = paths.dirname(command);
  const modules = paths.basename(directory) === '.bin' ? paths.dirname(directory) : paths.join(directory, 'node_modules');
  const packageDir = paths.join(modules, packageName);
  const packageRoot = disk.realPath(packageDir);
  let script;
  if (packageRoot !== null) {
    const declared = declaredEntry(packageRoot, name, lookup);
    if (declared.error) return declared;
    script = declared.script;
  } else {
    script = shimEntry(command, directory, name, lookup) ?? siblingLauncher(command, directory, lookup);
    if (script === null) return { error: `The npm harness package could not be found. Reinstall it with \`npm install -g ${packageName}\` or select its native executable.` };
  }
  if (SHELL_HOSTS.includes(paths.basename(script).toLowerCase())) return { error: 'The npm harness executable must not be a shell.' };
  if (paths.extname(script).toLowerCase() === '.exe') return { command: script, args: [], env: null };
  return nodeLaunch(script, directory, lookup) ?? { error: NODE_REQUIRED };
}

/**
 * What a spawn site sees when its launch is refused (`toSpawnTarget`'s
 * `error`): a child that reports why it could not start, then that it closed,
 * the way a program that failed to start does.
 */
export function refusedStart(message) {
  const child = new EventEmitter();
  queueMicrotask(() => {
    child.emit('error', new Error(message));
    child.emit('close', null);
  });
  return child;
}

export default {
  bundledCandidates,
  bundledCommand,
  diskIo,
  electronRuntime,
  findInDirectories,
  homeDirectory,
  refusedStart,
  resolveLaunch,
  searchDirectories,
  widenPath,
};
