#!/usr/bin/env node
/**
 * Embed the provider brand marks into `client/client.js`.
 *
 * The browser half of this plugin is one zero-build ModuleLoader closure with no
 * file imports and no relative URLs (the DSH webview cannot resolve them), so the
 * upstream assets from Pandacode are embedded as source: either as raw inline
 * markup (monochrome marks, drawn in the theme's text colour) or as `data:` URIs
 * (colour marks and PNGs).
 *
 * The generated block lives between two markers in `client/client.js` and is
 * replaced wholesale; the script is idempotent, so re-running it without a new
 * asset produces a byte-identical file.
 *
 * Usage:
 *   node scripts/build-provider-logos.mjs [--assets <dir>] [--target <file>]
 *   (a bare first argument is taken as the assets directory)
 *
 * The default assets directory is Pandacode's own `src/assets/providers`, which is
 * a read-only source tree: when it is absent the script exits 0, prints why and
 * leaves the block untouched.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');

/**
 * Pandacode 0.3.100, `src/assets/providers` (see docs/brand-assets.md upstream).
 * Defaults to a sibling `pandacode-src/pandacode-0.3.100` checkout; override with
 * `PANDACODE_ASSETS` or `--assets`.
 */
const DEFAULT_ASSETS = process.env.PANDACODE_ASSETS ?? path.resolve(REPO, '..', 'pandacode-src', 'pandacode-0.3.100', 'src', 'assets', 'providers');

export const OPEN_MARKER = '/* >>> provider logos (generated) */';
export const CLOSE_MARKER = '/* <<< provider logos */';

/**
 * harness/provider id -> upstream file and how it is drawn. Mirrors
 * `src/provider-logos.ts` upstream: the monochrome marks are inlined, everything
 * else stays an image. `substitutions` only touches ink that is painted in a
 * fixed colour so the mark can follow the theme instead.
 */
export const ASSETS = [
  { id: 'claude', file: 'claude.svg', kind: 'svg-data' },
  // openai.svg is a bare black knot on transparent (its two white rects are clip
  // paths, not a plate), so it is a monochrome mark: as an image it would vanish
  // on the dark theme, inlined it follows the text colour like the others.
  { id: 'codex', file: 'openai.svg', kind: 'svg-inline', substitutions: [['fill="black"', 'fill="currentColor"']] },
  { id: 'kimi', file: 'kimi.png', kind: 'png-data' },
  { id: 'opencode', file: 'opencode.png', kind: 'png-data' },
  { id: 'glm', file: 'glm.svg', kind: 'svg-data' },
  { id: 'antigravity', file: 'antigravity.png', kind: 'png-data' },
  { id: 'grok', file: 'grok.png', kind: 'png-data' },
  { id: 'mimo', file: 'mimo.png', kind: 'png-data' },
  { id: 'pi', file: 'pi.png', kind: 'png-data' },
  { id: 'deepseek', file: 'deepseek.png', kind: 'png-data' },
  { id: 'commandcode', file: 'commandcode.png', kind: 'png-data' },
  { id: 'muse', file: 'muse.svg', kind: 'svg-data' },
  { id: 'omp', file: 'omp.svg', kind: 'svg-data' },
  { id: 'hermes', file: 'hermes.svg', kind: 'svg-data' },
  { id: 'github-copilot', file: 'github-copilot.svg', kind: 'svg-inline' },
  { id: 'cline', file: 'cline.svg', kind: 'svg-inline', substitutions: [['#1C1C24', 'currentColor']] },
  { id: 'devin', file: 'devin.svg', kind: 'svg-inline', substitutions: [['fill="black"', 'fill="currentColor"']] },
  { id: 'kilo', file: 'kilo.svg', kind: 'svg-inline' },
  { id: 'zcode', file: 'zcode.svg', kind: 'svg-inline', substitutions: [['fill="black"', 'fill="currentColor"']] },
];

function parseArgs(argv) {
  const options = { assets: DEFAULT_ASSETS, target: path.join(REPO, 'client', 'client.js') };
  const rest = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--assets' || arg === '--target') {
      const value = argv[index + 1];
      if (typeof value !== 'string' || value.length === 0) throw new Error(`${arg} needs a path`);
      options[arg.slice(2)] = path.resolve(value);
      index += 1;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown option ${arg}`);
    } else {
      rest.push(arg);
    }
  }
  // A bare argument is the assets directory, so `node … <dir>` works too.
  if (rest.length > 0) options.assets = path.resolve(rest[0]);
  return options;
}

/** One upstream file -> `{ kind, value }`. `null` when the file is absent. */
function readAsset(assetsDir, asset) {
  const file = path.join(assetsDir, asset.file);
  if (!fs.existsSync(file)) return { missing: file };
  const raw = fs.readFileSync(file);
  if (asset.kind === 'png-data') {
    return { entry: { kind: 'png-data', value: `data:image/png;base64,${raw.toString('base64')}` } };
  }
  // CRLF never reaches client.js: the bundle is LF everywhere.
  let svg = raw.toString('utf8').replace(/\r\n?/g, '\n').trim();
  if (asset.kind === 'svg-inline') {
    for (const [from, to] of asset.substitutions ?? []) svg = svg.split(from).join(to);
    // The mark is drawn by the page, so it carries the shared class and stays out
    // of the accessibility tree (the surrounding control supplies the name).
    if (!svg.startsWith('<svg')) throw new Error(`${asset.file}: not an <svg> root`);
    svg = `<svg class="ah-logo" aria-hidden="true" focusable="false"${svg.slice(4)}`;
    return { entry: { kind: 'svg-inline', value: svg } };
  }
  return { entry: { kind: 'svg-data', value: `data:image/svg+xml;utf8,${encodeURIComponent(svg)}` } };
}

/** The deterministic object literal that replaces the marked block. */
export function providerLogoBlock(entries) {
  const sorted = [...entries].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  const lines = sorted.map(({ id, entry }) => `      '${id}': { kind: '${entry.kind}', value: ${JSON.stringify(entry.value)} },`);
  return ['    const PROVIDER_LOGOS = {', ...lines, '    };'].join('\n');
}

function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log('usage: node scripts/build-provider-logos.mjs [--assets <dir>] [--target <client.js>]');
    return 0;
  }
  if (!fs.existsSync(options.assets)) {
    console.log(`[provider-logos] upstream assets not found: ${options.assets}`);
    console.log('[provider-logos] nothing written; the generated block is left untouched.');
    return 0;
  }
  const source = fs.readFileSync(options.target, 'utf8');
  const openAt = source.indexOf(OPEN_MARKER);
  const closeAt = source.indexOf(CLOSE_MARKER);
  if (openAt < 0 || closeAt < openAt) {
    console.error(`[provider-logos] markers not found in ${options.target}: ${OPEN_MARKER} … ${CLOSE_MARKER}`);
    return 1;
  }
  const entries = [];
  const missing = [];
  for (const asset of ASSETS) {
    const { entry, missing: absent } = readAsset(options.assets, asset);
    if (absent) missing.push(path.basename(absent));
    else entries.push({ id: asset.id, entry });
  }
  if (entries.length === 0) {
    console.error(`[provider-logos] no known asset in ${options.assets}; nothing written.`);
    return 1;
  }
  const block = providerLogoBlock(entries);
  const next = `${source.slice(0, openAt + OPEN_MARKER.length)}\n${block}\n    ${source.slice(closeAt)}`;
  const bytes = Buffer.byteLength(block, 'utf8');
  if (next === source) {
    console.log(`[provider-logos] up to date: ${entries.length}/${ASSETS.length} marks, ${bytes} bytes`);
  } else {
    fs.writeFileSync(options.target, next, 'utf8');
    console.log(`[provider-logos] wrote ${entries.length}/${ASSETS.length} marks, ${bytes} bytes into ${options.target}`);
  }
  if (missing.length > 0) console.log(`[provider-logos] skipped (no upstream file): ${missing.join(', ')}`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`[provider-logos] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
