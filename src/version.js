/**
 * The plugin's own version, taken from this package's `package.json`.
 *
 * The host loads `src/index.js` during plugin startup, so this module must
 * never throw: a manifest that cannot be read, parsed or understood falls back
 * to `DEVELOPMENT_VERSION` rather than taking the plugin down. The manifest is
 * read once when the module loads, not per request; a version bump therefore
 * takes effect on the next host start with no source change.
 *
 * `package.json` is always part of the npm tarball (npm includes it even
 * though `files` does not list it), and `exports` exposes it as
 * `dsh-command-deck/package.json`, so it sits next to `src/` in an install.
 */
import { readFileSync } from 'node:fs';
import { PLUGIN_ID } from './constants.js';

/** The name every handshake reports; one source of truth with the route prefix. */
export const PLUGIN_NAME = PLUGIN_ID;

/** Reported when the manifest is missing, unreadable or carries no version. */
export const DEVELOPMENT_VERSION = '0.0.0-dev';

/**
 * The `version` field of the package manifest at `file` (a path or a file
 * URL). `undefined` when the file cannot be read, is not JSON, or holds no
 * non-empty string version; this function never throws.
 */
export function manifestVersion(file) {
  try {
    const manifest = JSON.parse(readFileSync(file, 'utf8'));
    const version = manifest?.version;
    return typeof version === 'string' && version.trim() !== '' ? version.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** `manifestVersion(file)` with the development fallback; never throws. */
export function versionFrom(file) {
  return manifestVersion(file) ?? DEVELOPMENT_VERSION;
}

/** Read once, at module load: the version every handshake and usage row reports. */
export const VERSION = versionFrom(new URL('../package.json', import.meta.url));
