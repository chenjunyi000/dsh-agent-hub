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
 * DeepSeek's Color mark from `@lobehub/icons` 6.20.0 (MIT), the component the
 * host asked for. This bundle has no build step, so the SVG is embedded as a
 * literal instead of importing the React package at run time.
 */
const DEEPSEEK_LOGO = "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 24 24\"><path fill=\"#4D6BFE\" d=\"M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 01-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 00-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 01-.465.137 9.597 9.597 0 00-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 001.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588zM11.581 18c-2.089-1.642-3.102-2.183-3.52-2.16-.392.024-.321.471-.235.763.09.288.207.486.371.739.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.167-1.361-.802-2.5-1.86-3.301-3.307-.774-1.393-1.224-2.887-1.298-4.482-.02-.386.093-.522.477-.592a4.696 4.696 0 011.529-.039c2.132.312 3.946 1.265 5.468 2.774.868.86 1.525 1.887 2.202 2.891.72 1.066 1.494 2.082 2.48 2.914.348.292.625.514.891.677-.802.09-2.14.11-3.054-.614zm1-6.44a.306.306 0 01.415-.287.302.302 0 01.2.288.306.306 0 01-.31.307.303.303 0 01-.304-.308zm3.11 1.596c-.2.081-.399.151-.59.16a1.245 1.245 0 01-.798-.254c-.274-.23-.47-.358-.552-.758a1.73 1.73 0 01.016-.588c.07-.327-.008-.537-.239-.727-.187-.156-.426-.199-.688-.199a.559.559 0 01-.254-.078c-.11-.054-.2-.19-.114-.358.028-.054.16-.186.192-.21.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.391.451.462.576.685.914.176.265.336.537.445.848.067.195-.019.354-.25.452z\"/></svg>";

/** MiniMax Color mark from the supplied SVG. */
const MINIMAX_LOGO = "<svg viewBox=\"0 0 24 24\" xmlns=\"http://www.w3.org/2000/svg\"><defs><linearGradient id=\"minimax-gradient\" x1=\"0%\" x2=\"100.182%\" y1=\"50.057%\" y2=\"50.057%\"><stop offset=\"0%\" stop-color=\"#E2167E\"></stop><stop offset=\"100%\" stop-color=\"#FE603C\"></stop></linearGradient></defs><path d=\"M16.278 2c1.156 0 2.093.927 2.093 2.07v12.501a.74.74 0 00.744.709.74.74 0 00.743-.709V9.099a2.06 2.06 0 012.071-2.049A2.06 2.06 0 0124 9.1v6.561a.649.649 0 01-.652.645.649.649 0 01-.653-.645V9.1a.762.762 0 00-.766-.758.762.762 0 00-.766.758v7.472a2.037 2.037 0 01-2.048 2.026 2.037 2.037 0 01-2.048-2.026v-12.5a.785.785 0 00-.788-.753.785.785 0 00-.789.752l-.001 15.904A2.037 2.037 0 0113.441 22a2.037 2.037 0 01-2.048-2.026V18.04c0-.356.292-.645.652-.645.36 0 .652.289.652.645v1.934c0 .263.142.506.372.638.23.131.514.131.744 0a.734.734 0 00.372-.638V4.07c0-1.143.937-2.07 2.093-2.07zm-5.674 0c1.156 0 2.093.927 2.093 2.07v11.523a.648.648 0 01-.652.645.648.648 0 01-.652-.645V4.07a.785.785 0 00-.789-.78.785.785 0 00-.789.78v14.013a2.06 2.06 0 01-2.07 2.048 2.06 2.06 0 01-2.071-2.048V9.1a.762.762 0 00-.766-.758.762.762 0 00-.766.758v3.8a2.06 2.06 0 01-2.071 2.049A2.06 2.06 0 010 12.9v-1.378c0-.357.292-.646.652-.646.36 0 .653.29.653.646V12.9c0 .418.343.757.766.757s.766-.339.766-.757V9.099a2.06 2.06 0 012.07-2.048 2.06 2.06 0 012.071 2.048v8.984c0 .419.343.758.767.758.423 0 .766-.339.766-.758V4.07c0-1.143.937-2.07 2.093-2.07z\" fill=\"url(#minimax-gradient)\" fill-rule=\"nonzero\"></path></svg>";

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
  { id: 'deepseek', kind: 'svg-data', literal: DEEPSEEK_LOGO },
  { id: 'minimax', kind: 'svg-data', literal: MINIMAX_LOGO },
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
  // A mark that is not in the upstream tree is
  // written out in this file; it still goes through the same data-URI form.
  if (typeof asset.literal === 'string') {
    if (asset.kind !== 'svg-data') throw new Error(`${asset.id}: a literal asset must be svg-data`);
    const svg = asset.literal.replace(/\r\n?/g, '\n').trim();
    return { entry: { kind: 'svg-data', value: `data:image/svg+xml;utf8,${encodeURIComponent(svg)}` } };
  }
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
