import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const NATIVE_SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Keep quoted skill names inert while DeepSeek scans the next user message. */
export function quoteDeepseekSkillTokens(text) {
  return text.replace(/(^|\s)\/(?=[a-z0-9]+(?:-[a-z0-9]+)*(?:\s|$))/g, '$1\\/');
}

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

function skillMetadata(header) {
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
  const invocation = fields.get('user-invocable') ?? 'true';
  const userInvocable = /^(true|yes|on|1)$/i.test(invocation);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(name) || !description
    || (!userInvocable && !/^(false|no|off|0)$/i.test(invocation))) return null;
  return { name, description, userInvocable };
}

export async function readDeepseekSkillMetadata(file, expectedFile) {
  let handle;
  try {
    const flags = expectedFile && process.platform !== 'win32'
      ? constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK : 'r';
    handle = await fs.open(file, flags);
    if (expectedFile) {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || opened.dev !== expectedFile.dev || opened.ino !== expectedFile.ino) return null;
    }
    const buffer = Buffer.alloc(8192);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return skillMetadata(buffer.toString('utf8', 0, bytesRead));
  } catch { return null; }
  finally { await handle?.close(); }
}

async function readSkill(dir, entry) {
  if (entry.name.startsWith('.')) return null;
  let file = path.join(dir, entry.name);
  try {
    const info = entry.isSymbolicLink() ? await fs.stat(file) : entry;
    if (info.isDirectory()) file = path.join(file, 'SKILL.md');
    else if (!info.isFile() || !/\.md$/i.test(entry.name)) return null;
    if (!(await fs.stat(file)).isFile()) return null;
    return await readDeepseekSkillMetadata(file);
  } catch { return null; }
}

async function scanSkills(cwd, env = process.env) {
  if (!cwd) return null;
  const directory = path.resolve(cwd);
  const project = await projectRoot(directory);
  // Node sorts and deduplicates case-insensitive environment names on Windows.
  const keys = process.platform === 'win32' ? Object.keys(env).sort() : null;
  const value = name => env[keys?.find(key => key.toUpperCase() === name) ?? name];
  const home = value(keys ? 'USERPROFILE' : 'HOME') || os.homedir();
  const explicitHome = value('DSH_HOME')?.trim();
  const dshHome = explicitHome?.replace(/^~(?=$|[/\\])/, () => home) || path.join(home, '.dsh');
  const roots = [path.join(project, '.dsh'), path.join(project, '.agents'),
    dshHome, value('DSH_AGENTS_HOME') ?? path.join(home, '.agents')];
  const rows = new Map();
  let scanned = 0;
  let visible = 0;
  const sorted = () => [...rows.keys()].sort().map(name => rows.get(name)).filter(row => row.userInvocable);
  for (const root of roots) {
    const dir = path.resolve(directory, root, 'skills');
    try {
      for await (const entry of await fs.opendir(dir)) {
        if (++scanned > 1200 || visible >= 300) return sorted();
        const skill = await readSkill(dir, entry);
        if (skill && !rows.has(skill.name)) {
          rows.set(skill.name, skill);
          if (skill.userInvocable) visible++;
        }
      }
    } catch { /* A missing or unreadable root does not hide later roots. */ }
  }
  return sorted();
}

export async function deepseekCommands(cwd, env) {
  const rows = await scanSkills(cwd, env);
  return rows?.map(({ name }) => '/' + name) ?? null;
}

export async function deepseekSkillCompletions(cwd, env) {
  const rows = await scanSkills(cwd, env);
  return rows?.filter(row => NATIVE_SKILL_NAME.test(row.name)).map(({ name, description }) => ({ name, description, skill: true })) ?? null;
}
