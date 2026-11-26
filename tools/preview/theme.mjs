/**
 * The DSH host's own stylesheet, for the local preview.
 *
 * The plugin's CSS only uses the host's `--dsw-alias-*` tokens and falls back to
 * literal colours when they are missing. A preview that ran on the fallbacks
 * would look "close enough" and prove nothing about colours, so the preview
 * serves the real thing: `@deepseek-ai/dsh-client-ui-theme` ships every
 * stylesheet of the design platform as inline CSS strings in its client bundle
 * (`\0dsh-inline-css:` blocks), and this module extracts them unchanged.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Every place a `dsh` install is known to keep its client packages. */
function candidateRoots() {
  const home = os.homedir();
  const appData = process.env.APPDATA;
  return [
    process.env.DSH_GLOBAL_ROOT,
    appData && path.join(appData, 'npm', 'node_modules', '@deepseek-ai', 'dsh'),
    path.join(home, '.dsh', 'node_modules', '@deepseek-ai', 'dsh'),
    path.join(home, '.dsh', 'profiles', 'node_modules', '@deepseek-ai', 'dsh'),
  ].filter(Boolean);
}

/** The theme package's browser bundle, or null when no installed DSH has it. */
export function findThemeClient() {
  const explicit = process.env.DSH_THEME_CLIENT;
  if (typeof explicit === 'string' && explicit.length > 0) return fs.existsSync(explicit) ? explicit : null;
  for (const root of candidateRoots()) {
    const file = path.join(root, 'node_modules', '@deepseek-ai', 'dsh-client-ui-theme', 'lib', 'client.js');
    if (fs.existsSync(file)) return file;
  }
  return null;
}

/**
 * Every inline stylesheet of the theme bundle, in bundle order.
 * Each is assigned as `var <name>_css_default = "<css>";`.
 */
export function extractThemeCss(source) {
  const blocks = [];
  const pattern = /var (\w+_css_default) = ("(?:[^"\\]|\\.)*");/g;
  let match;
  while ((match = pattern.exec(source))) blocks.push(JSON.parse(match[2]));
  return blocks.join('\n');
}

/** The host stylesheet, or '' when no DSH install is on this machine. */
export function hostThemeCss() {
  const file = findThemeClient();
  if (!file) return '';
  try {
    return extractThemeCss(fs.readFileSync(file, 'utf8'));
  } catch {
    return '';
  }
}

// `node tools/preview/theme.mjs [out.css]`: write the stylesheet out for inspection.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const css = hostThemeCss();
  const out = process.argv[2];
  if (out) {
    fs.writeFileSync(out, css);
    console.log(`wrote ${css.length} characters from ${findThemeClient() ?? '(no theme bundle found)'} to ${out}`);
  } else {
    process.stdout.write(css);
  }
}
