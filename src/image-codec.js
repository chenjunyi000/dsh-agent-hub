import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
let codec;

export function imageCodec() {
  if (!codec) {
    try { codec = require('sharp'); }
    catch (error) {
      // Desktop also ships sharp alongside DSH. Link-installed profiles can
      // use this copy when the plugin's own native dependency is unavailable.
      if (!process.resourcesPath) throw error;
      codec = require(path.join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', 'sharp'));
    }
  }
  return codec;
}
