import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { childEnvValue, mergeChildEnv } from './child-env.js';
import { CONNECTION_CONFIG_DIR } from './connections.js';
import { readDeepseekSkillMetadata } from './deepseek-skills.js';
import { scanIntegrationInventory } from './cli-inventory.js';

// The file surfaces in PandaCode's capabilities.rs and skills/adapter.rs.
const HARNESSES = [
  { id: 'codex', name: 'Codex', project: ['.agents/skills'], user: [['CODEX_HOME', '.codex/skills']] },
  { id: 'claude', name: 'Claude Code', project: ['.claude/skills'], user: [['CLAUDE_CONFIG_DIR', '.claude/skills']] },
  { id: 'pi', name: 'Pi', project: ['.pi/skills'], user: [['PI_CODING_AGENT_DIR', '.pi/agent/skills']] },
  { id: 'deepseek', name: 'DeepSeek', project: ['.dsh/skills', '.agents/skills'],
    user: [['DSH_HOME', '.dsh/skills'], ['DSH_AGENTS_HOME', '.agents/skills']] },
  { id: 'opencode', name: 'OpenCode', project: ['.opencode/skills'],
    user: [[null, '.config/opencode/skills'], ['OPENCODE_CONFIG_DIR']] },
  { id: 'kimi', name: 'Kimi Code', project: ['.kimi/skills'],
    user: [[null, '.kimi-code/skills'], [null, '.kimi/skills']] },
  { id: 'cline', name: 'Cline', project: ['.cline/skills', '.clinerules/skills', '.claude/skills'],
    user: [[null, '.cline/skills']] },
];
const MAX_PROJECT_DEPTH = 32;
const MAX_SKILL_DEPTH = 8;
const MAX_ENTRIES_PER_HARNESS = 1200;
const MAX_SOURCES_PER_HARNESS = 300;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function localAbsolute(file) {
  return typeof file === 'string' && path.isAbsolute(file) && !file.includes('\0')
    && (process.platform !== 'win32' || /^[a-z]:[/\\]/i.test(file));
}

function within(root, file) {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

async function canonicalDirectory(base, relative = '', alreadyCanonical = false) {
  if (!localAbsolute(base)) return null;
  try {
    const boundary = await fs.realpath(base);
    if (!localAbsolute(boundary) || (alreadyCanonical && path.relative(base, boundary) !== '')) return null;
    const directory = relative ? await fs.realpath(path.join(boundary, relative)) : boundary;
    return within(boundary, directory) && (await fs.lstat(directory)).isDirectory() ? directory : null;
  } catch {
    return null;
  }
}

async function projectAncestors(cwd, signal) {
  const dirs = [];
  let directory = cwd;
  for (let depth = 0; depth < MAX_PROJECT_DEPTH; depth++) {
    signal?.throwIfAborted();
    dirs.push(directory);
    const git = await fs.lstat(path.join(directory, '.git')).catch(() => null);
    if (git?.isDirectory() || git?.isFile()) return dirs;
    const parent = path.dirname(directory);
    if (directory === parent) break;
    directory = parent;
  }
  return [cwd];
}

function configurationRoot(env, key, fallback, home, cwd) {
  const value = key && childEnvValue(env, key);
  const configured = typeof value === 'string' ? value.trim() : '';
  if (!configured) return fallback ? { base: home, relative: fallback, location: `~/${fallback}` } : null;
  if (configured.includes('\0')) return null;
  const expanded = configured.replace(/^~(?=$|[/\\])/, () => home);
  if (path.isAbsolute(expanded) && !localAbsolute(expanded)) return null;
  return { base: path.resolve(cwd, expanded), relative: 'skills', location: `${key}/skills` };
}

async function rootsFor(harness, ancestors, env, connection, cwd, home) {
  const project = ancestors.at(-1);
  const directories = ['codex', 'claude'].includes(harness.id) ? ancestors : [harness.id === 'pi' ? cwd : project];
  const roots = directories.flatMap(directory => harness.project.map(folder => {
    const relative = path.join(path.relative(project, directory), folder);
    return { base: project, relative, location: relative.split(path.sep).join('/'), scope: 'project' };
  }));
  const configKey = CONNECTION_CONFIG_DIR[harness.id];
  const connectionEnv = connection && mergeChildEnv(process.platform, env, connection.env,
    connection.configDir && configKey ? { [configKey]: connection.configDir } : null);
  for (const [key, fallback] of harness.user) {
    const user = configurationRoot(env, key, fallback, home, cwd);
    if (user) roots.push({ ...user, scope: 'user' });
    if (!connectionEnv || !key) continue;
    const active = configurationRoot(connectionEnv, key, fallback, home, cwd);
    if (!active) continue;
    const activeDir = await canonicalDirectory(active.base, active.relative);
    const userDir = user && await canonicalDirectory(user.base, user.relative);
    if (activeDir && (!userDir || path.relative(userDir, activeDir) !== '')) {
      roots.push({ ...active, scope: 'user', connection: connection.name });
    }
  }
  return roots;
}

async function skillFile(file, boundary) {
  try {
    const stat = await fs.lstat(file, { bigint: true });
    if (!stat.isFile()) return null;
    const real = await fs.realpath(file);
    return within(boundary, real) && path.relative(file, real) === '' ? stat : null;
  } catch {
    return null;
  }
}

async function* filesInRoot(root, harness, budget, signal) {
  signal?.throwIfAborted();
  const directory = await canonicalDirectory(root.base, root.relative, root.scope === 'project');
  if (!directory) return;
  const directories = [{ directory, relative: '', depth: 0 }];
  const recursive = harness === 'codex' || harness === 'pi';
  const flatFiles = harness === 'deepseek' || harness === 'pi';
  while (directories.length) {
    signal?.throwIfAborted();
    const current = directories.pop();
    const verified = await canonicalDirectory(current.directory, '', true);
    if (!verified) continue;
    const dir = await fs.opendir(verified).catch(() => null);
    if (!dir) continue;
    try {
      for (;;) {
        signal?.throwIfAborted();
        const entry = await dir.read().catch(() => null);
        if (!entry) break;
        if (budget.entries++ >= MAX_ENTRIES_PER_HARNESS) {
          budget.truncated = true;
          return;
        }
        if (entry.name.startsWith('.') || /\p{Cc}/u.test(entry.name)) continue;
        const file = path.join(current.directory, entry.name);
        const relative = [current.relative, entry.name].filter(Boolean).join('/');
        if (entry.isDirectory()) {
          const skill = path.join(file, 'SKILL.md');
          const stat = await skillFile(skill, directory);
          if (stat) yield { name: entry.name, file: skill, stat, relative: `${relative}/SKILL.md` };
          if (recursive && current.depth < MAX_SKILL_DEPTH) directories.push({ directory: file, relative, depth: current.depth + 1 });
        } else if (flatFiles && (harness !== 'pi' || current.depth === 0) && entry.isFile() && /\.md$/i.test(entry.name)) {
          const stat = await skillFile(file, directory);
          if (stat) yield { name: entry.name.slice(0, -3), file, stat, relative };
        }
      }
    } finally {
      await dir.close().catch(() => {});
    }
  }
}

/** Inventory local file surfaces without running a harness or opening its credentials. */
export async function scanSkillInventory(cwd, {
  baseEnv = process.env, environmentFor, connectionFor, home = os.homedir(), signal,
} = {}) {
  signal?.throwIfAborted();
  const project = await canonicalDirectory(cwd);
  const ancestors = project ? await projectAncestors(project, signal) : [];
  const skills = new Map();
  let truncated = false;
  for (const harness of ancestors.length ? HARNESSES : []) {
    signal?.throwIfAborted();
    const env = mergeChildEnv(process.platform, baseEnv, environmentFor?.(harness.id));
    const roots = await rootsFor(harness, ancestors, env, connectionFor?.(harness.id), project, home);
    const budget = { entries: 0, sources: 0, truncated: false };
    for (const root of roots) {
      if (budget.truncated) break;
      for await (const entry of filesInRoot(root, harness.id, budget, signal)) {
        const name = harness.id === 'deepseek' ? (await readDeepseekSkillMetadata(entry.file, entry.stat))?.name : entry.name;
        if (!name || Buffer.byteLength(name) > 160) continue;
        const location = `${root.location}/${entry.relative}`;
        if (/\p{Cc}/u.test(location) || Buffer.byteLength(location) > 1536) continue;
        const { scope, connection } = root;
        const source = { harness: harness.id, scope, location, ...(connection ? { connection } : {}) };
        const row = skills.get(name) ?? new Map();
        const key = JSON.stringify(source);
        if (row.has(key)) continue;
        if (budget.sources++ >= MAX_SOURCES_PER_HARNESS) {
          budget.truncated = true;
          break;
        }
        row.set(key, source);
        skills.set(name, row);
      }
    }
    truncated ||= budget.truncated;
  }
  const integrations = await scanIntegrationInventory(ancestors.at(-1), { baseEnv, environmentFor, connectionFor, home, signal });
  return {
    integrations,
    harnesses: HARNESSES.map(({ id, name }) => ({ id, name })),
    skills: [...skills].sort(([a], [b]) => compare(a, b)).map(([name, sources]) => ({
      name, sources: [...sources].sort(([a], [b]) => compare(a, b)).map(([, source]) => source),
    })),
    truncated,
  };
}
