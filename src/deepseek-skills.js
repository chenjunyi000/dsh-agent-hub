import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// PandaCode slash_commands/deepseek.rs mirrors the host's fixed skill roots.
async function projectRoot(cwd) {
  let current = cwd;
  for (let depth = 0; depth < 32; depth++) {
    try { await fs.access(path.join(current, '.git')); return current; } catch { /* Check the parent. */ }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return cwd;
}

function skillName(header) {
  const lines = header.split(/\r?\n/);
  if (lines[0] !== '---') return null;
  const end = lines.indexOf('---', 1);
  if (end < 0) return null;
  const fields = new Map();
  for (let i = 1; i < end; i++) {
    const match = /^(name|description|user-invocable):(.*)$/.exec(lines[i]);
    if (!match) continue;
    const [, key, raw] = match;
    if (fields.has(key)) return null;
    let value = raw.trim();
    if (key === 'description' && /^[|>][+-]?$/.test(value)) {
      const parts = [];
      while (i + 1 < end && (/^[ \t]/.test(lines[i + 1]) || !lines[i + 1].trim())) parts.push(lines[++i].trim());
      value = parts.join(' ');
    } else if (key !== 'user-invocable') value = value.replace(/^["']+|["']+$/g, '');
    fields.set(key, value);
  }
  const name = fields.get('name') ?? '';
  const description = [...(fields.get('description') ?? '')].slice(0, 500).join('').replace(/\p{Cc}/gu, ' ').trim();
  return /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(name) && description
    && /^(true|yes|on|1)$/i.test(fields.get('user-invocable') ?? 'true') ? name : null;
}

async function readSkill(dir, entry) {
  if (entry.name.startsWith('.')) return null;
  let file = path.join(dir, entry.name);
  let handle;
  try {
    const info = entry.isSymbolicLink() ? await fs.stat(file) : entry;
    if (info.isDirectory()) file = path.join(file, 'SKILL.md');
    else if (!info.isFile() || !/\.md$/i.test(entry.name)) return null;
    if (!(await fs.stat(file)).isFile()) return null;
    handle = await fs.open(file, 'r');
    const buffer = Buffer.alloc(8192);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return skillName(buffer.toString('utf8', 0, bytesRead));
  } catch { return null; }
  finally { await handle?.close(); }
}

export async function deepseekCommands(cwd, env) {
  if (!cwd) return null;
  const project = await projectRoot(cwd);
  const roots = [path.join(project, '.dsh'), path.join(project, '.agents'),
    env.DSH_HOME || path.join(os.homedir(), '.dsh'), env.DSH_AGENTS_HOME || path.join(os.homedir(), '.agents')];
  const names = new Set();
  let scanned = 0;
  for (const root of roots) {
    const dir = path.join(root, 'skills');
    try {
      for await (const entry of await fs.opendir(dir)) {
        if (++scanned > 1200 || names.size >= 300) return [...names].sort();
        const name = await readSkill(dir, entry);
        if (name) names.add('/' + name);
      }
    } catch { /* A missing or unreadable root does not hide later roots. */ }
  }
  return [...names].sort();
}
