#!/usr/bin/env node
/**
 * `npm run check`, second half: no React hook after an early return.
 *
 * A component that returns before it has called all of its hooks, and calls
 * the rest once its data arrives, breaks the Rules of Hooks: the real React
 * throws error #310 ("Rendered more hooks than during the previous render")
 * and unmounts the whole slot. The client's unit tests run on a fake React
 * that cannot see this, so it is checked on the source instead.
 *
 * The rule is line-based and deliberately simple: inside one component, once a
 * statement at the component's own indentation level can return, any hook
 * call at that same level below it is reported. Hooks inside callbacks,
 * effect bodies and nested functions are indented deeper and are not counted.
 * Exits non-zero listing every offender.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOOK = /^\s*(?:const|let)\s.*\buse(?:State|Effect|LayoutEffect|Memo|Callback|Ref|SyncExternalStore|ExternalStore|Context|Reducer|Id)\(/;
const COMPONENT = /^ {4}(?:function\s+([A-Z]\w*)\(|const\s+([A-Z]\w*)\s*=\s*(?:\(|async\s*\(|React\.memo|\([^)]*\)\s*=>))/;
const CLOSES_COMPONENT = /^ {4}\};?$/;

/** `client/client.js`, or the file named as the first argument. */
const file = process.argv[2] ? path.resolve(process.argv[2]) : path.join(repo, 'client', 'client.js');
const lines = fs.readFileSync(file, 'utf8').split('\n');

const offenders = [];
let component = null;
// The indentation of the component's own statements (its body's first level).
let bodyIndent = null;
let returnedAt = null;

for (let index = 0; index < lines.length; index += 1) {
  const line = lines[index];
  if (CLOSES_COMPONENT.test(line) && component) {
    component = null;
    bodyIndent = null;
    returnedAt = null;
    continue;
  }
  const start = COMPONENT.exec(line);
  if (start) {
    component = start[1] ?? start[2];
    bodyIndent = null;
    returnedAt = null;
    continue;
  }
  if (!component) continue;
  const indent = line.length - line.trimStart().length;
  const text = line.trim();
  if (text.length === 0 || text.startsWith('//') || text.startsWith('/*') || text.startsWith('*')) continue;
  // The first statement of the body fixes the body's indentation.
  if (bodyIndent === null) bodyIndent = indent;

  if (indent === bodyIndent && HOOK.test(line) && returnedAt !== null) {
    offenders.push({ component, line: index + 1, after: returnedAt, text: text.slice(0, 110) });
  }
  // A statement at the body's own level that can return: `return …`, a guarded
  // return on one line, a block (`if (…) {`, `for (…) {`) whose first statement
  // returns, or a `switch`, whose cases are indented deeper than the scan goes.
  const plainReturn = /^return\b/.test(text);
  const guardedReturn = /^(?:if|for|while)\b.*\)\s*return\b/.test(text);
  const switchBlock = /^switch\b.*\{\s*$/.test(text);
  const opensBlock = /^(?:if|for|while|else|try)\b.*\{\s*$/.test(text) || /^else\s*\{\s*$/.test(text);
  const blockReturns = opensBlock && /^\s*return\b/.test(lines[index + 1] ?? '');
  if (indent === bodyIndent && (plainReturn || guardedReturn || switchBlock || blockReturns)) {
    returnedAt = index + 1;
  }
}

const where = path.relative(repo, file).split(path.sep).join('/');
if (offenders.length === 0) {
  console.log(`hooks after an early return in ${where}: none`);
} else {
  for (const offender of offenders) {
    console.error(`${where}:${offender.line} ${offender.component}: hook after the return on line ${offender.after} — ${offender.text}`);
  }
  console.error(`hooks after an early return in ${where}: ${offenders.length} found`);
}
process.exit(offenders.length === 0 ? 0 : 1);
