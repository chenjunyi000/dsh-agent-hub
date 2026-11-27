import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { childEnvValue, mergeChildEnv } from './child-env.js';
import { CONNECTION_CONFIG_DIR } from './connections.js';
import { visitTomlKeys } from './toml-config.js';

const PROVIDERS = [
  ['claude', 'Claude Code'], ['glm', 'GLM Coding Plan'], ['mimo', 'MiMo Token Plan'],
  ['codex', 'Codex'], ['opencode', 'OpenCode'], ['kimi', 'Kimi Code'], ['cline', 'Cline'],
];
const MAX_BYTES = 2 * 1024 * 1024;
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const MAX_RESULTS = 300;
const PRIVATE_LABEL = /ghp_|github_pat_|sk-|xox[bp]-|bearer |secret|token|api[_-]key/i;
const decoder = new TextDecoder('utf-8', { fatal: true });
const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};

function readJson(text) {
  const withoutComments = text.replace(/"(?:[^"\\\r\n]|\\.)*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    match => match[0] === '"' ? match : ' ');
  const withoutTrailingCommas = withoutComments.replace(/"(?:[^"\\\r\n]|\\.)*"|,(?=\s*[}\]])/g,
    match => match === ',' ? '' : match);
  try { return object(JSON.parse(withoutTrailingCommas)); } catch { return null; }
}

function mcpNames(text, { key, name, harness }) {
  const isToml = name.endsWith('.toml');
  if (!isToml || harness === 'kimi') {
    const parsed = readJson(text);
    if (parsed || !isToml) return Object.keys(object(parsed?.[key]));
  }
  const names = new Set();
  try {
    visitTomlKeys(text, (keys, kind, tableValue) => {
      if (keys[0] === 'mcp_servers' && keys.length >= 2 && (keys.length > 2 || kind !== 'value' || tableValue)) {
        names.add(keys[1]);
      }
    });
  } catch {
    return [];
  }
  return [...names];
}

function installedPlugins(settings) {
  const enabled = value => value !== false && value?.enabled !== false;
  return ['enabledPlugins', 'plugins'].flatMap(key => {
    const item = settings[key];
    return Array.isArray(item)
      ? item.filter(enabled).map(value => typeof value === 'string' ? value : value?.name)
      : Object.entries(object(item)).filter(([, value]) => enabled(value)).map(([name]) => name);
  });
}

async function readConfig({ base, name, scope }) {
  if (typeof base !== 'string' || !path.isAbsolute(base)) return null;
  if (process.platform === 'win32' && !/^[a-z]:[/\\]/i.test(base)) return null;
  let handle;
  try {
    const root = await fs.realpath(base);
    if (scope === 'project' && path.relative(base, root) !== '') return null;
    if (process.platform === 'win32' && !/^[a-z]:[/\\]/i.test(root)) return null;
    const file = path.join(root, name);
    const initial = await fs.lstat(file, { bigint: true });
    if (!initial.isFile() || initial.size > MAX_BYTES || (scope === 'project' && initial.nlink !== 1n)) return null;
    if (path.relative(file, await fs.realpath(file)) !== '') return null;
    handle = await fs.open(file, READ_FLAGS);
    const opened = await handle.stat({ bigint: true });
    const target = await fs.realpath(file);
    const current = await fs.lstat(file, { bigint: true });
    const matches = (stat) => stat.isFile() && stat.ino === opened.ino && stat.dev === opened.dev && stat.size === opened.size;
    if (path.relative(file, target) !== '' || !matches(initial) || !matches(current) || opened.size > MAX_BYTES
      || (scope === 'project' && opened.nlink !== 1n)) return null;
    const buffer = Buffer.alloc(Number(opened.size) + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== Number(opened.size)) return null;
    return decoder.decode(buffer.subarray(0, offset));
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function scopedFiles(harness, home, env, cwd) {
  const files = [];
  const cfg = key => childEnvValue(env, key)?.trim();
  const user = (base, names, tag, key = 'mcpServers') => {
    for (const name of names) files.push({ base, name, location: `${tag}/${name}`, scope: 'user', key });
  };
  const project = (names, key = 'mcpServers') => {
    if (cwd) for (const name of names) files.push({ base: cwd, name, location: name, scope: 'project', key });
  };
  switch (harness) {
    case 'claude':
    case 'glm':
    case 'mimo': {
      const directory = cfg('CLAUDE_CONFIG_DIR');
      if (directory) user(directory, ['.claude.json'], 'CLAUDE_CONFIG_DIR');
      else files.push({ base: home, name: '.claude.json', location: '~/.claude.json', scope: 'user', key: 'mcpServers' });
      project(['.mcp.json']);
      if (harness === 'claude') {
        user(directory || path.join(home, '.claude'), ['settings.json'], directory ? 'CLAUDE_CONFIG_DIR' : '~/.claude', 'settings');
        project(['.claude/settings.json', '.claude/settings.local.json'], 'settings');
      }
      break;
    }
    case 'codex': {
      const directory = cfg('CODEX_HOME');
      user(directory || path.join(home, '.codex'), ['config.toml'], directory ? 'CODEX_HOME' : '~/.codex');
      project(['.codex/config.toml']);
      break;
    }
    case 'opencode': {
      const directory = cfg('OPENCODE_CONFIG_DIR');
      const xdg = cfg('XDG_CONFIG_HOME');
      const config = ['config.json', 'opencode.json', 'opencode.jsonc'];
      user(xdg ? path.join(xdg, 'opencode') : path.join(home, '.config', 'opencode'), config,
        xdg ? 'XDG_CONFIG_HOME/opencode' : '~/.config/opencode', 'mcp');
      user(home, ['.opencode/opencode.json'], '~', 'mcp');
      if (directory) user(directory, config, 'OPENCODE_CONFIG_DIR', 'mcp');
      project(['opencode.json', 'opencode.jsonc'], 'mcp');
      break;
    }
    case 'kimi':
      user(home, ['.kimi-code/config.toml', '.kimi/config.toml'], '~');
      project(['.kimi/config.toml', '.kimi-code/config.toml']);
      break;
    case 'cline': {
      user(home, ['.cline/data/settings/cline_mcp_settings.json', '.cline/cline_mcp_settings.json', '.cline/mcp_settings.json'], '~');
      const directory = cfg('CLINE_DATA_DIR') || cfg('CLINE_DIR');
      if (directory) user(directory, ['settings/cline_mcp_settings.json', 'data/settings/cline_mcp_settings.json'], 'Cline 配置目录');
      project(['.cline/cline_mcp_settings.json', '.cline/mcp_settings.json']);
      break;
    }
  }
  return files;
}

function descriptors(text, file) {
  if (file.key === 'settings') {
    const parsed = readJson(text);
    return [
      ...Object.keys(object(parsed?.hooks)).map(name => ['hook', name]),
      ...installedPlugins(parsed ?? {}).map(name => ['plugin', name]),
    ];
  }
  return mcpNames(text, file).map(name => ['mcp', name]);
}

/** Inventory local CLI integrations from known config filenames. */
export async function scanIntegrationInventory(cwd, { baseEnv, environmentFor, connectionFor, home, signal }) {
  const results = new Map();
  let truncated = false;
  for (const [harness] of PROVIDERS) {
    signal?.throwIfAborted();
    const env = mergeChildEnv(process.platform, baseEnv, environmentFor?.(harness));
    const configKey = CONNECTION_CONFIG_DIR[harness];
    const active = connectionFor?.(harness);
    const files = scopedFiles(harness, home, env, cwd);
    const seen = new Set(files.map(({ base, name }) => path.resolve(base, name)));
    if (active) {
      const activeEnv = mergeChildEnv(process.platform, env, active.env, active.configDir && configKey ? { [configKey]: active.configDir } : null);
      for (const file of scopedFiles(harness, home, activeEnv, null)) {
        if (!seen.has(path.resolve(file.base, file.name))) files.push({ ...file, connection: active.name });
      }
    }
    let count = 0;
    for (const file of files) {
      signal?.throwIfAborted();
      const text = await readConfig(file);
      if (!text) continue;
      for (const [kind, value] of descriptors(text, { ...file, harness })) {
        const name = typeof value === 'string' ? value.trim() : '';
        if (!/^[A-Za-z0-9:_.@ -]{1,100}$/.test(name) || PRIVATE_LABEL.test(name)) continue;
        const { scope, location, connection } = file;
        const source = { harness, scope, location, ...(connection ? { connection } : {}) };
        const row = results.get(`${kind}/${name}`) ?? { kind, name, sources: [] };
        if (row.sources.some(prior => prior.harness === harness && prior.location === location && prior.connection === connection)) continue;
        if (++count > MAX_RESULTS) {
          truncated = true;
          break;
        }
        row.sources.push(source);
        results.set(`${kind}/${name}`, row);
      }
      if (count > MAX_RESULTS) break;
    }
  }
  return {
    harnesses: PROVIDERS.map(([id, name]) => ({ id, name })),
    entries: [...results.values()].sort((a, b) => a.name.localeCompare(b.name) || a.kind.localeCompare(b.kind)),
    truncated,
  };
}
