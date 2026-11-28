import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { childEnvValue, mergeChildEnv } from './child-env.js';
import { CONNECTION_CONFIG_DIR } from './connections.js';
import { readDeepseekSkillMetadata } from './deepseek-skills.js';
import { scanIntegrationInventory } from './cli-inventory.js';
import { validateSkillDeploymentSegment } from './skill-deployment.js';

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
const MAX_SKILL_FILES = 64;
const MAX_SKILL_BYTES = 1024 * 1024;
const MAX_COMPARISON_BYTES = 8 * MAX_SKILL_BYTES;
const MAX_COMPARISON_ENTRIES = 4096;
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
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

function configurationRoot(env, key, fallback, home, cwd, relative = 'skills') {
  const value = key && childEnvValue(env, key);
  const configured = typeof value === 'string' ? value.trim() : '';
  if (!configured) return fallback ? { base: home, relative: fallback, location: `~/${fallback}` } : null;
  if (configured.includes('\0')) return null;
  const expanded = configured.replace(/^~(?=$|[/\\])/, () => home);
  if (path.isAbsolute(expanded) && !localAbsolute(expanded)) return null;
  return { base: path.resolve(cwd, expanded), relative, location: `${key}/${relative}` };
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
          if (stat) yield { name: entry.name, file: skill, stat, relative: `${relative}/SKILL.md`, directory: file, rootDirectory: directory };
          if (recursive && current.depth < MAX_SKILL_DEPTH) directories.push({ directory: file, relative, depth: current.depth + 1 });
        } else if (flatFiles && (harness !== 'pi' || current.depth === 0) && entry.isFile() && /\.md$/i.test(entry.name)) {
          const stat = await skillFile(file, directory);
          if (stat) yield { name: entry.name.slice(0, -3), file, stat, relative, rootDirectory: directory };
        }
      }
    } finally {
      await dir.close().catch(() => {});
    }
  }
}

async function localSkillSources(cwd, {
  baseEnv = process.env, environmentFor, connectionFor, home = os.homedir(), signal,
} = {}, targetName) {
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
    const seen = new Set();
    for (const root of roots) {
      if (budget.truncated) break;
      for await (const entry of filesInRoot(root, harness.id, budget, signal)) {
        const name = harness.id === 'deepseek' ? (await readDeepseekSkillMetadata(entry.file, entry.stat))?.name : entry.name;
        if (!name || Buffer.byteLength(name) > 160) continue;
        const location = `${root.location}/${entry.relative}`;
        if (/\p{Cc}/u.test(location) || Buffer.byteLength(location) > 1536) continue;
        const { scope, connection } = root;
        const source = { harness: harness.id, scope, location, ...(connection ? { connection } : {}) };
        const key = JSON.stringify(source);
        const identity = JSON.stringify([name, key]);
        if (seen.has(identity)) continue;
        if (budget.sources++ >= MAX_SOURCES_PER_HARNESS) {
          budget.truncated = true;
          break;
        }
        seen.add(identity);
        if (targetName !== undefined && name !== targetName) continue;
        const row = skills.get(name) ?? new Map();
        if (targetName === undefined) row.set(key, source);
        else row.set(key, { source, entry, expectedRoot: path.join(root.base, root.relative) });
        skills.set(name, row);
      }
    }
    truncated ||= budget.truncated;
  }
  signal?.throwIfAborted();
  return { project: ancestors.at(-1), skills, truncated };
}

/** Inventory local file surfaces without running a harness or opening its credentials. */
export async function scanSkillInventory(cwd, {
  baseEnv = process.env, environmentFor, connectionFor, home = os.homedir(), signal,
} = {}) {
  const options = { baseEnv, environmentFor, connectionFor, home, signal };
  const { project, skills, truncated } = await localSkillSources(cwd, options);
  const integrations = await scanIntegrationInventory(project, options);
  return {
    integrations,
    harnesses: HARNESSES.map(({ id, name }) => ({ id, name })),
    skills: [...skills].sort(([a], [b]) => compare(a, b)).map(([name, sources]) => ({
      name, sources: [...sources].sort(([a], [b]) => compare(a, b)).map(([, source]) => source),
    })),
    truncated,
  };
}

function sameFileVersion(first, second) {
  return first.dev === second.dev && first.ino === second.ino && first.size === second.size
    && first.mtimeNs === second.mtimeNs && first.ctimeNs === second.ctimeNs;
}

async function readSkillBytes(file, expected, rootDirectory, signal) {
  const handle = await fs.open(file, READ_FLAGS);
  try {
    const opened = await handle.stat({ bigint: true });
    const current = await skillFile(file, rootDirectory);
    if (!opened.isFile() || opened.nlink !== 1n || !sameFileVersion(expected, opened)
      || !current || current.nlink !== 1n || !sameFileVersion(expected, current)) return null;
    const size = Number(opened.size);
    const bytes = Buffer.allocUnsafe(size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await skillFile(file, rootDirectory);
    if (offset !== size || !after || after.nlink !== 1n || !sameFileVersion(expected, after)) return null;
    return bytes.subarray(0, size);
  } finally {
    await handle.close();
  }
}

async function comparisonFiles(entry, budget, signal) {
  if (!entry.directory) return [{ file: entry.file, relative: 'SKILL.md' }];
  const directories = [entry.directory];
  const files = [];
  while (directories.length) {
    signal?.throwIfAborted();
    const directory = directories.pop();
    if (!await canonicalDirectory(directory, '', true)) return null;
    for await (const child of await fs.opendir(directory)) {
      signal?.throwIfAborted();
      if (budget.entries-- <= 0) return { limited: true };
      if (child.name.startsWith('.')) continue;
      if (child.name.includes('\\')) return null;
      const file = path.join(directory, child.name);
      if (child.isDirectory()) {
        directories.push(file);
      } else if (child.isFile()) {
        if (files.length === MAX_SKILL_FILES) return { limited: true };
        const relative = path.relative(entry.directory, file).split(path.sep).join('/');
        files.push({ file, relative });
      } else {
        // A visible link or special file prevents a trustworthy comparison.
        return null;
      }
    }
  }
  return files.some(row => row.file === entry.file) ? files : null;
}

async function skillDigest(entry, budget, signal, captureFiles = false) {
  try {
    const files = await comparisonFiles(entry, budget, signal);
    if (!Array.isArray(files)) return files;
    // Rust compares UTF-8 path bytes. A flat skill participates as SKILL.md.
    const ordered = files.map(row => ({ ...row, key: Buffer.from(row.relative) }))
      .sort((a, b) => Buffer.compare(a.key, b.key));
    const digest = createHash('sha256');
    const header = Buffer.alloc(9);
    const captured = captureFiles ? [] : null;
    let size = 0;
    for (const [index, { file, key, relative }] of ordered.entries()) {
      signal?.throwIfAborted();
      if (!entry.directory && budget.entries-- <= 0) return { limited: true };
      if (index > 0 && key.equals(ordered[index - 1].key)) return null;
      const stat = await skillFile(file, entry.rootDirectory);
      if (!stat || stat.nlink !== 1n || (file === entry.file && !sameFileVersion(entry.stat, stat))) return null;
      if (stat.size > BigInt(Math.min(MAX_SKILL_BYTES - size, budget.bytes))) return { limited: true };
      const length = Number(stat.size);
      size += length;
      budget.bytes -= length;
      const bytes = await readSkillBytes(file, stat, entry.rootDirectory, signal);
      if (bytes === null) return null;
      header.writeBigUInt64LE(stat.size, 1);
      digest.update(key).update(header).update(bytes);
      captured?.push({ relative, bytes });
    }
    return { digest: digest.digest('hex'), ...(captured ? { files: captured } : {}) };
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

/** Compare discovered copies without exposing file contents, digests, or absolute paths. */
export async function compareSkillInventory(cwd, name, options = {}) {
  const { signal } = options;
  const { skills, truncated } = await localSkillSources(cwd, options, name);
  const matches = [...(skills.get(name) ?? [])].sort(([a], [b]) => compare(a, b));
  const budget = { entries: MAX_COMPARISON_ENTRIES, bytes: MAX_COMPARISON_BYTES };
  const groups = new Map();
  const cached = new Map();
  const sources = [];
  let limited = truncated;
  for (const [, { source, expectedRoot, entry }] of matches) {
    signal?.throwIfAborted();
    let group = null;
    if (!path.relative(expectedRoot, entry.rootDirectory)) {
      const key = entry.directory ?? entry.file;
      if (!cached.has(key)) cached.set(key, { stat: entry.stat, result: await skillDigest(entry, budget, signal) });
      const saved = cached.get(key);
      const result = sameFileVersion(saved.stat, entry.stat) ? saved.result : null;
      if (result?.digest) {
        if (!groups.has(result.digest)) groups.set(result.digest, groups.size + 1);
        group = groups.get(result.digest);
      }
      limited ||= result?.limited === true;
    }
    sources.push({ ...source, group });
  }
  signal?.throwIfAborted();
  return { name, sources, truncated: limited };
}

const deploymentId = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

const RULE_SURFACES = [
  { harness: 'codex', key: 'CODEX_HOME', fallback: '.codex/AGENTS.md', file: 'AGENTS.md' },
  { harness: 'claude', key: 'CLAUDE_CONFIG_DIR', fallback: '.claude/CLAUDE.md', file: 'CLAUDE.md' },
];

export async function skillRuleTargets(cwd, {
  baseEnv = process.env, environmentFor, connectionFor, home = os.homedir(), signal,
} = {}) {
  signal?.throwIfAborted();
  const canonical = await canonicalDirectory(cwd);
  if (!canonical) return null;
  const project = (await projectAncestors(canonical, signal)).at(-1);
  const targets = [];
  const seen = [];
  function add(harness, scope, config, connection) {
    if (!config || !localAbsolute(config.base)) return;
    const root = path.join(config.base, config.relative);
    if (seen.some(file => path.relative(file, root) === '')) return;
    seen.push(root);
    targets.push({ ...config, harness, scope, id: deploymentId(['rule', harness, scope, connection?.id, connection?.revision, root]),
      ...(connection ? { connection: connection.name } : {}) });
  }
  for (const { harness, key, fallback, file } of RULE_SURFACES) {
    add(harness, 'project', { base: project, relative: file, location: file });
    const env = mergeChildEnv(process.platform, baseEnv, environmentFor?.(harness));
    add(harness, 'user', configurationRoot(env, key, fallback, home, cwd, file));
    const connection = connectionFor?.(harness);
    if (!connection) continue;
    const active = mergeChildEnv(process.platform, env, connection.env, connection.configDir ? { [key]: connection.configDir } : null);
    add(harness, 'user', configurationRoot(active, key, fallback, home, cwd, file), connection);
  }
  return targets;
}

/** Resolve the selected source and the file surfaces supported by PandaCode's adapters. */
export async function skillDeploymentContext(cwd, name, selected, options = {}) {
  const { baseEnv = process.env, environmentFor, connectionFor, home = os.homedir(), signal } = options;
  const { skills, project, truncated } = await localSkillSources(cwd, options, name);
  if (!project) return null;
  const sources = [];
  let snapshot = null;
  for (const [label, { source, entry, expectedRoot }] of [...(skills.get(name) ?? [])].sort(([a], [b]) => compare(a, b))) {
    if (path.relative(expectedRoot, entry.rootDirectory) !== '') continue;
    const id = deploymentId([label, entry.file]);
    sources.push({ ...source, id });
    if (id === selected) {
      const budget = { entries: MAX_COMPARISON_ENTRIES, bytes: MAX_SKILL_BYTES };
      const result = await skillDigest(entry, budget, signal, true);
      if (result?.files?.every(({ relative }) => relative.split('/').every(validateSkillDeploymentSegment))) snapshot = result;
    }
  }
  const targets = [];
  function addTarget(harness, scope, config, connection) {
    if (!config || !localAbsolute(config.base)) return;
    const root = path.join(config.base, config.relative, name);
    const other = targets.find(target => path.relative(target.root, root) === '');
    if (other) return;
    const id = deploymentId([harness, scope, connection?.id, connection?.revision, root]);
    targets.push({
      id, harness, scope, root, boundary: config.base, location: `${config.location}/${name}`,
      ...(connection ? { connection: connection.name } : {}),
    });
  }
  for (const harness of HARNESSES.filter(row => row.id === 'codex' || row.id === 'claude')) {
    const [key, fallback] = harness.user[0];
    const projectDir = harness.project[0];
    addTarget(harness.id, 'project', { base: project, relative: projectDir, location: projectDir });
    const env = mergeChildEnv(process.platform, baseEnv, environmentFor?.(harness.id));
    addTarget(harness.id, 'user', configurationRoot(env, key, fallback, home, cwd));
    const connection = connectionFor?.(harness.id);
    if (connection) {
      const active = mergeChildEnv(process.platform, env, connection.env,
        connection.configDir ? { [key]: connection.configDir } : null);
      addTarget(harness.id, 'user', configurationRoot(active, key, fallback, home, cwd), connection);
    }
  }
  signal?.throwIfAborted();
  return { sources, snapshot, targets, truncated };
}
