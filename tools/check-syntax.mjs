#!/usr/bin/env node
/**
 * `npm run check`, first half: parse every JavaScript file of the plugin with
 * node --check.
 *
 * It walks the directories instead of listing files, so a new module, entry or
 * test can never be left out of the check. Files are checked eight at a time
 * (one short-lived node process each). Exits non-zero after naming every file
 * that does not parse.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIRECTORIES = [['src', '.js'], ['client', '.js'], ['bin', '.mjs'], ['scripts', '.mjs'], ['test', '.mjs']];
const LANE_WIDTH = 8;

const targets = [];
for (const [directory, extension] of DIRECTORIES) {
  const full = path.join(repo, directory);
  if (!fs.existsSync(full)) continue;
  for (const name of fs.readdirSync(full).sort()) {
    if (name.endsWith(extension)) targets.push(`${directory}/${name}`);
  }
}

/** The files that do not parse, in the order they were given. */
async function unparsable(files) {
  const failed = [];
  let index = 0;
  const lane = async () => {
    while (index < files.length) {
      const file = files[index];
      index += 1;
      try {
        await run(process.execPath, ['--check', path.join(repo, file)], { cwd: repo });
      } catch (error) {
        process.stderr.write(String(error?.stderr ?? ''));
        failed.push(file);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(LANE_WIDTH, files.length) }, () => lane()));
  return failed;
}

const failed = await unparsable(targets);
for (const file of failed) console.error(`not parseable: ${file}`);
console.log(failed.length === 0
  ? `checked ${targets.length} files: OK`
  : `checked ${targets.length} files: ${failed.length} failed`);
process.exit(failed.length === 0 ? 0 : 1);
