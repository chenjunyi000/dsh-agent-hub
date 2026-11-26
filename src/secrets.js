/**
 * Local provider secrets.
 *
 * Saved API keys never enter the browser or session log. The file is separate
 * from `state.json` so the settings document can be shown/serialized without
 * redaction mistakes, and it is chmod 0600 where the platform supports it.
 */
import fs from 'node:fs';
import path from 'node:path';

function read(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const values = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof key === 'string' && key.length > 0 && typeof value === 'string') values[key] = value;
    }
    return values;
  } catch {
    return {};
  }
}

export function createSecrets({ file, env = process.env } = {}) {
  if (typeof file !== 'string' || file.length === 0) throw new Error('createSecrets requires a file');
  let values = read(file);

  function persist() {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(values, null, 2), { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch { /* Windows */ }
    try {
      fs.renameSync(tmp, file);
    } catch {
      try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
      fs.renameSync(tmp, file);
    }
    try { fs.chmodSync(file, 0o600); } catch { /* Windows */ }
  }

  return {
    file,
    /** Saved value, else the process environment, else empty. */
    get(name) {
      if (typeof name !== 'string' || name.length === 0) return '';
      if (Object.prototype.hasOwnProperty.call(values, name)) return values[name];
      return typeof env?.[name] === 'string' ? env[name] : '';
    },
    /** 'saved' | 'env' | 'none' — never the value. */
    source(name) {
      if (typeof name !== 'string' || name.length === 0) return 'none';
      if (Object.prototype.hasOwnProperty.call(values, name)) return 'saved';
      return typeof env?.[name] === 'string' && env[name].length > 0 ? 'env' : 'none';
    },
    has(name) {
      return this.get(name).length > 0;
    },
    set(name, value) {
      if (typeof name !== 'string' || name.length === 0) throw new Error('secret name is required');
      if (typeof value !== 'string' || value.length === 0) throw new Error('secret value is required');
      if (value.length > 16_384) throw new Error('secret value is too long');
      values[name] = value;
      persist();
    },
    remove(name) {
      if (typeof name !== 'string') return false;
      if (!Object.prototype.hasOwnProperty.call(values, name)) return false;
      delete values[name];
      persist();
      return true;
    },
    /** Names only, for redacted diagnostics. */
    names() {
      return Object.keys(values);
    },
    dispose() {
      values = {};
    },
  };
}
