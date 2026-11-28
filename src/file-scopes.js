import { realpathSync } from 'node:fs';
import { taskProjectPathKey } from './tasks.js';

/** Match workers by their physical checkout when the directory is available. */
export function workerCheckoutKey(directory) {
  const key = taskProjectPathKey(directory);
  if (!key) return directory;
  try {
    return taskProjectPathKey(realpathSync.native(directory)) || key;
  } catch {
    return key;
  }
}

/** Path validation and reservation rules from PandaCode architect.rs. */
export function filesOf(value = []) {
  if (!Array.isArray(value)) throw new Error('files must be an array of relative paths.');
  return value.map((entry) => {
    if (typeof entry !== 'string') throw new Error('files must contain only relative paths.');
    const file = entry.endsWith('/') ? entry.slice(0, -1) : entry;
    if (/[*?]/.test(file)) throw new Error('Use relative file or directory scopes, not glob patterns.');
    if (/^[a-z]:/i.test(file) || /[\\\0]/.test(file) || file.split('/').some((part) => ['', '.', '..'].includes(part))) {
      throw new Error('File scopes must be normalized relative paths.');
    }
    return file;
  });
}

export function validateChildScope(parent, files, readOnly) {
  if (!parent || readOnly) return;
  if (parent.readOnly || parent.approval === 'plan') throw new Error('A read-only worker can only start read-only sub-workers.');
  if (!parent.files?.length) return;
  if (files.length && files.every((file) => parent.files.some((scope) => file === scope || file.startsWith(`${scope}/`)))) return;
  throw new Error(`A sub-worker's files must lie inside your own scope: ${parent.files.join(', ')}.`);
}

export function scopesOverlap(left, right) {
  if (!left.length || !right.length) return true;
  const paths = right.map((file) => file.toLowerCase());
  return left.some((file) => {
    const key = file.toLowerCase();
    return paths.some((other) => key === other || key.startsWith(`${other}/`) || other.startsWith(`${key}/`));
  });
}

export function scopeInstruction(files, readOnly) {
  const scope = files.length ? JSON.stringify(files) : 'the whole checkout';
  return readOnly
    ? `Read-only assignment. Inspect ${scope}. Do not edit, create, or delete files or run commands that change the checkout.`
    : `Your advisory file ownership scope is ${scope}. If work needs files outside it, save a checkpoint with the blocker and end the turn.`;
}
