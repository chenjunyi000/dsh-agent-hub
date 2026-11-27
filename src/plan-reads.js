/**
 * Which read-only Claude tools Plan mode runs without asking, even outside the
 * project: the port of the reference's `providers/plan_reads.rs`.
 *
 * Paths are resolved (`~`, relative, `..`, symlinks when they exist) and
 * compared by component, case-insensitively; anything that could reach
 * credentials, keys, browser profiles or app data goes to the user. When
 * unsure, ask.
 *
 * planReadOnly(tool, input, cwd, { env, realPath }) -> boolean
 *
 * `env` supplies the home folder (`HOME`, then `USERPROFILE`); `realPath` is
 * what a symlink is followed with (the real one unless a test says otherwise).
 */
import fs from 'node:fs';
import { childEnvValue } from './child-env.js';

const READ_ONLY = Object.freeze(['Read', 'Grep', 'Glob', 'LS', 'NotebookRead', 'WebFetch', 'WebSearch']);
/** Hidden names that are ordinary project files; every other dot-name may hold secrets. */
const PLAIN_DOT_NAMES = Object.freeze(['.github', '.gitignore', '.gitattributes', '.editorconfig']);
/** Top-level system folders with process environments, devices, service tokens or keychains. */
const SYSTEM_ROOTS = Object.freeze(['proc', 'sys', 'dev', 'root', 'etc', 'var', 'library', 'private']);
/** Folders directly in the home directory that hold keychains, browser profiles and app data. */
const HOME_PRIVATE = Object.freeze(['library', 'appdata']);
const NAMES = Object.freeze(['auth.json', 'hosts.yml', 'hosts.yaml', 'kubeconfig', 'login data', 'cookies', 'cookies.sqlite', 'key4.db', 'logins.json']);
const PREFIXES = Object.freeze(['id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'ai.pandacode']);
const CONTAINS = Object.freeze(['credential', 'secret', 'keychain', 'password']);
const EXTENSIONS = Object.freeze(['.pem', '.key', '.p12', '.pfx', '.keystore', '.jks', '.kdbx', '.gpg', '.asc', '.env', '.ovpn']);
const WILDCARD = /[*?[{]/;

const lower = (parts) => parts.map((part) => part.toLowerCase());
const join = (parts) => `/${parts.join('/')}`;

/** Components of an absolute path (drive letter dropped), or null when it cannot be resolved safely. */
function resolvePath(raw, cwd, home) {
  const text = String(raw).replace(/\\/g, '/');
  if (/[$%\0]/.test(text) || text.startsWith('//')) return null;
  let full;
  if (text === '~' || text.startsWith('~/')) {
    if (home === null) return null;
    full = `${join(home)}/${text.slice(1)}`;
  } else if (text.startsWith('~')) {
    return null;
  } else if (text.startsWith('/') || text[1] === ':') {
    full = text;
  } else {
    full = `${String(cwd).replace(/\\/g, '/')}/${text}`;
  }
  const parts = [];
  for (const part of full.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  if (parts.length > 0 && parts[0].length === 2 && parts[0].endsWith(':')) parts.shift();
  return parts;
}

function sensitive(name) {
  return (name.startsWith('.') && !PLAIN_DOT_NAMES.includes(name))
    || NAMES.includes(name)
    || PREFIXES.some((prefix) => name.startsWith(prefix))
    || CONTAINS.some((needle) => name.includes(needle))
    || EXTENSIONS.some((extension) => name.endsWith(extension));
}

function safeParts(parts, home) {
  if (SYSTEM_ROOTS.includes(parts[0])) return false;
  if (home.every((part, index) => parts[index] === part) && HOME_PRIVATE.includes(parts[home.length])) return false;
  return !parts.some(sensitive);
}

/** A path is safe by its parts, and by where a symlink inside it leads when there is one. */
function safePath(parts, home, realPath) {
  const loweredHome = lower(home);
  if (!safeParts(lower(parts), loweredHome)) return false;
  const real = realPath(join(parts));
  if (real === null) return true;
  const resolved = resolvePath(real, '/', null);
  if (resolved === null) return false;
  let lowered = lower(resolved);
  // macOS keeps /tmp under /private.
  if (lowered[0] === 'private' && lowered[1] === 'tmp') lowered = lowered.slice(1);
  return safeParts(lowered, loweredHome);
}

/** The value of a field when it is text, `null` when the field is there but is not, `undefined` when absent. */
function field(input, key) {
  if (!Object.hasOwn(input, key)) return undefined;
  const value = input[key];
  return typeof value === 'string' ? value : null;
}

function allowed(tool, input, cwd, home, realPath) {
  const homeParts = home === null ? null : resolvePath(home, '/', null);
  if (homeParts === null) return false;
  const path = (raw) => resolvePath(raw, cwd, homeParts);
  if (tool === 'WebFetch' || tool === 'WebSearch') return true;
  if (tool === 'Read' || tool === 'LS' || tool === 'NotebookRead') {
    const key = tool === 'Read' ? 'file_path' : tool === 'LS' ? 'path' : 'notebook_path';
    const raw = field(input, key);
    const parts = typeof raw === 'string' ? path(raw) : null;
    return parts !== null && safePath(parts, homeParts, realPath);
  }
  // Grep's `pattern` is a regex over contents; its `glob` filters file names.
  // Glob's `pattern` is a path relative to `path`.
  const named = field(input, 'path');
  const rootRaw = named === undefined ? String(cwd) : named;
  if (rootRaw === null) return false;
  const root = path(rootRaw);
  if (root === null) return false;
  const key = tool === 'Glob' ? 'pattern' : 'glob';
  const raw = field(input, key);
  let parts = root;
  if (raw === null) return false;
  // The pattern is a path under the root it names (an absolute one of its own).
  if (raw !== undefined) {
    parts = resolvePath(raw, join(root), homeParts);
    if (parts === null) return false;
  }
  const wildcardAt = parts.findIndex((part) => WILDCARD.test(part));
  const searchRoot = wildcardAt === -1 ? parts : parts.slice(0, wildcardAt);
  const loweredHome = lower(homeParts);
  const loweredRoot = lower(searchRoot);
  // A search from home or above could walk into any credential folder.
  return safePath(parts, homeParts, realPath)
    && safePath(searchRoot, homeParts, realPath)
    && !loweredRoot.every((part, index) => loweredHome[index] === part);
}

/** planReadOnly(tool, input, cwd, { env, realPath }) -> whether Plan mode runs this read-only tool without asking. */
export function planReadOnly(tool, input, cwd, { env = process.env, realPath = defaultRealPath } = {}) {
  if (!READ_ONLY.includes(tool)) return false;
  const home = ['HOME', 'USERPROFILE'].map((key) => childEnvValue(env, key))
    .find((value) => typeof value === 'string' && value.length > 0) ?? null;
  return allowed(tool, input && typeof input === 'object' ? input : {}, String(cwd), home, realPath);
}

function defaultRealPath(file) {
  try {
    return fs.realpathSync.native(file);
  } catch {
    return null;
  }
}

export default planReadOnly;
