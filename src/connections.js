import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { childEnvValue, mergeChildEnv } from './child-env.js';
import { CATALOG } from './catalog.js';
import { POOLED_PROVIDERS } from './accounts.js';
import { MAX_ENV, MAX_ENV_VALUE, validEnvName, validatedExecutablePath, validVars } from './harness-settings.js';

export const CONNECTION_CONFIG_DIR = Object.freeze({
  claude: 'CLAUDE_CONFIG_DIR', glm: 'CLAUDE_CONFIG_DIR', mimo: 'CLAUDE_CONFIG_DIR',
  codex: 'CODEX_HOME', pi: 'PI_CODING_AGENT_DIR', opencode: 'OPENCODE_CONFIG_DIR', kilo: 'KILO_CONFIG_DIR',
});

const providers = new Set(CATALOG.filter(({ id }) => id !== 'harbor').map(({ id }) => id));
const controls = /[\u0000-\u001f\u007f-\u009f]/;
const connectionId = (value) => typeof value === 'string' && /^[a-f0-9-]{36}$/i.test(value);
const taskId = (value) => typeof value === 'string' && value.length > 0 && value.length <= 128 && !controls.test(value);
const secretKey = (id, name) => `connection/${id}/${name}`;
const validArgs = (args) => Array.isArray(args) && args.length <= 32
  && args.every((arg) => typeof arg === 'string' && arg.length > 0 && arg.length <= 1024 && !arg.includes('\0'));
const invalid = (message) => Object.assign(new Error(message), { code: 'AGENT_HUB_INVALID' });
const legacyCodexPrefix = 'legacy-codex/';
const maxConnections = 50;

function configDirKey(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) return null;
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function configDirOf(provider, value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  if (!Object.hasOwn(CONNECTION_CONFIG_DIR, provider)) {
    throw invalid("Set this harness's config folder variable under Environment instead.");
  }
  if (value.length > 4096 || controls.test(value) || !path.isAbsolute(value)) {
    throw invalid('Choose an absolute config folder path.');
  }
  return value;
}

/** Local counterpart of connections.rs. The public snapshot contains secret names only. */
export function createConnections({ store, secrets }) {
  const pendingEpochs = new Map();
  function persist(snapshot, changedTasks = []) {
    const epochs = new Map(Object.entries(store.getSection('connections')?.contextEpochs ?? {}));
    for (const [id, epoch] of pendingEpochs) {
      epochs.delete(id);
      epochs.set(id, epoch);
    }
    for (const id of changedTasks) {
      epochs.delete(id);
      epochs.set(id, randomUUID());
    }
    while (epochs.size > 5000) epochs.delete(epochs.keys().next().value);
    store.setSection('connections', { ...snapshot, contextEpochs: Object.fromEntries(epochs) });
    pendingEpochs.clear();
  }

  function contextEpoch(id) {
    if (pendingEpochs.has(id)) return pendingEpochs.get(id);
    const epochs = store.getSection('connections')?.contextEpochs ?? {};
    return Object.hasOwn(epochs, id) && connectionId(epochs[id]) ? epochs[id] : null;
  }

  function invalidateContext(id) {
    if (!taskId(id)) return;
    // The host has already recorded its model selection. Stop reuse in this
    // process even if storage fails, and retry with the next connection write.
    pendingEpochs.delete(id);
    pendingEpochs.set(id, randomUUID());
    if (pendingEpochs.size > 5000) pendingEpochs.delete(pendingEpochs.keys().next().value);
    persist(list());
  }

  function list() {
    const source = store.getSection('connections') ?? {};
    const rows = Array.isArray(source.connections) ? source.connections : [];
    const connections = [];
    for (const row of rows.slice(0, maxConnections)) {
      if (!connectionId(row?.id) || !providers.has(row.provider) || typeof row.name !== 'string') continue;
      let configDir;
      try {
        configDir = configDirOf(row.provider, row.configDir);
      } catch {
        continue;
      }
      connections.push({
        id: row.id, provider: row.provider, name: row.name,
        executable: typeof row.executable === 'string' ? row.executable : null,
        args: validArgs(row.args) ? row.args : [],
        env: validVars(row.env),
        secretEnv: Array.isArray(row.secretEnv) ? row.secretEnv.filter(validEnvName).slice(0, MAX_ENV) : [],
        configDir,
        revision: Number.isSafeInteger(row.revision) ? row.revision : 1,
      });
    }
    const ids = new Set(connections.map(({ id }) => id));
    const tasks = Object.fromEntries(Object.entries(source.tasks ?? {})
      .filter(([id, connection]) => taskId(id) && ids.has(connection)).slice(0, 5000));
    const members = new Set(POOLED_PROVIDERS.map((provider) => `${provider}/`));
    for (const row of connections) {
      if (POOLED_PROVIDERS.includes(row.provider)) members.add(`${row.provider}/${row.id}`);
    }
    const pools = POOLED_PROVIDERS.filter((provider) => Array.isArray(source.pools) && source.pools.includes(provider));
    const excluded = [...members].filter((key) => Array.isArray(source.poolExcluded) && source.poolExcluded.includes(key));
    const holds = Object.fromEntries([...members].filter((key) => Number.isSafeInteger(source.poolHolds?.[key]))
      .map((key) => [key, source.poolHolds[key]]));
    return {
      connections, tasks,
      ...(pools.length ? { pools } : {}),
      ...(excluded.length ? { poolExcluded: excluded } : {}),
      ...(Object.keys(holds).length ? { poolHolds: holds } : {}),
    };
  }

  function find(id, provider) {
    const { tasks, connections } = list();
    if (!Object.hasOwn(tasks, id)) return null;
    return connections.find((row) => row.id === tasks[id] && row.provider === provider) ?? null;
  }

  function legacyWorkspaceMembers(state, accounts) {
    const at = Date.now();
    const namedByDir = new Map();
    const excludedDirs = new Set();
    for (const row of state.connections) {
      if (row.provider !== 'codex') continue;
      const dir = configDirKey(row.configDir ?? childEnvValue(row.env, CONNECTION_CONFIG_DIR.codex));
      if (!dir) continue;
      if (!namedByDir.has(dir)) namedByDir.set(dir, row);
      if (state.poolExcluded?.includes(`codex/${row.id}`)) excludedDirs.add(dir);
    }
    const seen = new Set();
    const members = [];
    for (const account of accounts) {
      if (account.provider !== 'codex') continue;
      let configDir;
      try {
        configDir = configDirOf('codex', account.home);
      } catch {
        continue;
      }
      const dir = configDirKey(configDir);
      if (!dir || seen.has(dir)) continue;
      seen.add(dir);
      if (!account.signedIn || account.disabled || account.loginState === 'waiting'
        || account.limitedUntil > at || excludedDirs.has(dir)) continue;

      const id = legacyCodexPrefix + account.id;
      const named = namedByDir.get(dir);
      if (named && state.poolHolds?.[`codex/${named.id}`] > at) continue;
      const label = account.label.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim();
      const name = [...label].slice(0, 60).join('').trimEnd() || 'Codex account';
      members.push({
        id, dir,
        candidate: named ?? { id, provider: 'codex', name, configDir, args: [], env: {}, secretEnv: [], executable: null },
      });
    }
    return members;
  }

  function legacyWorkspaceCredits() {
    const { pools, accounts } = store.getAccounts();
    if (pools.codex !== true) return { enabled: false, candidates: [] };
    return { enabled: true, candidates: legacyWorkspaceMembers(list(), accounts).map(({ candidate }) => candidate) };
  }

  function materializeWorkspaceCredit(candidate) {
    if (candidate?.provider !== 'codex' || typeof candidate.id !== 'string') return null;
    const state = list();
    if (connectionId(candidate.id)) {
      return state.connections.find((row) => row.id === candidate.id && row.provider === 'codex') ?? null;
    }
    if (!candidate.id.startsWith(legacyCodexPrefix)) return null;
    const { pools, accounts } = store.getAccounts();
    if (pools.codex !== true) return null;
    const dir = configDirKey(candidate.configDir);
    const member = legacyWorkspaceMembers(state, accounts).find((row) => row.id === candidate.id && row.dir === dir);
    if (!member) return null;
    const row = member.candidate;
    if (row.id !== member.id) return row;
    if (state.connections.length >= maxConnections) return null;
    return save({ provider: row.provider, name: row.name, configDir: row.configDir }).connections.at(-1);
  }

  function launch(row) {
    if (!row) return null;
    const values = [];
    const env = { ...row.env };
    for (const name of row.secretEnv) {
      const key = secretKey(row.id, name);
      const value = secrets.source(key) === 'saved' ? secrets.get(key) : null;
      if (!value) throw invalid(`The saved value of ${name} for the connection “${row.name}” is missing. Enter it again in Settings.`);
      values.push(value);
      Object.defineProperty(env, name, { value, enumerable: true, configurable: true, writable: true });
    }
    const configEnv = row.configDir ? { [CONNECTION_CONFIG_DIR[row.provider]]: row.configDir } : null;
    return { executable: validatedExecutablePath(row.executable), args: row.args, env: mergeChildEnv(process.platform, env, configEnv), secrets: values };
  }

  function save(input) {
    const state = list();
    const old = input.id ? state.connections.find(({ id }) => id === input.id) : null;
    if (input.id && !old) throw invalid('This connection no longer exists.');
    if (!old && state.connections.length >= maxConnections) throw invalid('Use up to 50 connections.');
    const provider = input.provider;
    if (!providers.has(provider)) throw invalid('Choose an available harness.');
    if (old && old.provider !== provider) throw invalid("A connection's harness cannot change. Add a new connection instead.");
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name || [...name].length > 60 || controls.test(name)) throw invalid('Give the connection a name of up to 60 characters.');
    const args = input.args ?? [];
    if (!validArgs(args)) throw invalid('Use up to 32 non-empty launch arguments of up to 1024 characters, without NUL.');
    const executable = validatedExecutablePath(input.executable);
    const configDir = configDirOf(provider, input.configDir);
    const entries = input.env ?? [];
    if (!Array.isArray(entries) || entries.length > MAX_ENV) throw invalid(`Use up to ${MAX_ENV} environment variables.`);
    const id = old?.id ?? randomUUID();
    const env = new Map();
    const selected = new Set();
    const secretEnv = [];
    const changed = new Map();
    for (const entry of entries) {
      const variable = entry?.name;
      if (!validEnvName(variable)) throw invalid('Environment variable names use letters, digits and underscores, and do not start with a digit.');
      const unique = process.platform === 'win32' ? variable.toUpperCase() : variable;
      if (selected.has(unique)) throw invalid(`${variable} is listed twice.`);
      selected.add(unique);
      const value = entry.value ?? '';
      if (typeof value !== 'string' || value.length > MAX_ENV_VALUE || value.includes('\0')) {
        throw invalid(`The value of ${variable} is too long or contains NUL.`);
      }
      if (entry.secret === true) {
        if (CONNECTION_CONFIG_DIR[provider] === unique) throw invalid(`${variable} is a folder, not a secret. Set it as the config folder instead.`);
        if (value) changed.set(variable, value);
        else if (!old?.secretEnv.includes(variable)) throw invalid(`Enter a value for ${variable}.`);
        secretEnv.push(variable);
      } else {
        env.set(variable, value);
      }
    }
    const row = { id, provider, name, executable, args, env: Object.fromEntries(env), secretEnv, configDir, revision: (old?.revision ?? 0) + 1 };
    state.connections = old
      ? state.connections.map((previous) => previous.id === id ? row : previous)
      : [...state.connections, row];
    const rollback = [];
    try {
      for (const [variable, value] of changed) {
        const key = secretKey(id, variable);
        const previous = secrets.source(key) === 'saved' ? secrets.get(key) : null;
        rollback.push([key, previous]);
        secrets.set(key, value);
      }
      persist(state);
    } catch (error) {
      for (const [key, previous] of rollback.reverse()) {
        if (previous === null) secrets.remove(key);
        else secrets.set(key, previous);
      }
      throw error;
    }
    for (const variable of old?.secretEnv ?? []) {
      if (!secretEnv.includes(variable)) secrets.remove(secretKey(id, variable));
    }
    return state;
  }

  function assign(id, connection, isActive, preserveContext = false) {
    if (!taskId(id)) throw invalid('Unknown task.');
    if (isActive?.(id)) throw invalid('Stop the agent before changing its connection.');
    const state = list();
    if (connection !== null && !state.connections.some(({ id }) => id === connection)) {
      throw invalid('This connection no longer exists.');
    }
    const tasks = new Map(Object.entries(state.tasks));
    const changed = preserveContext || (tasks.get(id) ?? null) === connection ? [] : [id];
    tasks.delete(id);
    if (connection !== null) tasks.set(id, connection);
    if (tasks.size > 5000) {
      const evicted = tasks.keys().next().value;
      tasks.delete(evicted);
      changed.push(evicted);
    }
    state.tasks = Object.fromEntries(tasks);
    persist(state, changed);
    return state;
  }

  function remove(id, isActive) {
    const state = list();
    const affected = Object.entries(state.tasks).filter(([, assigned]) => assigned === id);
    if (affected.some(([task]) => isActive?.(task))) throw invalid('Stop the agents using this connection before deleting it.');
    const old = state.connections.find((row) => row.id === id);
    if (!old) return state;
    state.connections = state.connections.filter((row) => row.id !== id);
    for (const [task] of affected) delete state.tasks[task];
    const key = `${old.provider}/${id}`;
    if (state.poolExcluded) state.poolExcluded = state.poolExcluded.filter((member) => member !== key);
    if (state.poolHolds) delete state.poolHolds[key];
    persist(state, affected.map(([task]) => task));
    for (const variable of old.secretEnv) secrets.remove(secretKey(id, variable));
    return state;
  }

  function poolMember(state, provider, id) {
    if (!POOLED_PROVIDERS.includes(provider)) throw invalid('Account pools are available for Claude Code and Codex.');
    if (id !== '' && !state.connections.some((row) => row.provider === provider && row.id === id)) {
      throw invalid('This account is not in the pool.');
    }
    return `${provider}/${id}`;
  }

  function setPool(provider, enabled) {
    const state = list();
    poolMember(state, provider, '');
    const pools = new Set(state.pools);
    if (enabled) pools.add(provider);
    else pools.delete(provider);
    state.pools = [...pools];
    persist(state);
    return list();
  }

  function setPoolMember(provider, id, included) {
    const state = list();
    const key = poolMember(state, provider, id);
    const excluded = new Set(state.poolExcluded);
    if (included) excluded.delete(key);
    else excluded.add(key);
    state.poolExcluded = [...excluded];
    persist(state);
    return list();
  }

  function setPoolHold(provider, id, until, at) {
    const state = list();
    const key = poolMember(state, provider, id);
    const holds = Object.fromEntries(Object.entries(state.poolHolds ?? {}).filter(([, expires]) => expires > at));
    if (until === null) delete holds[key];
    else holds[key] = until;
    state.poolHolds = holds;
    persist(state);
  }

  function addAccount(provider) {
    if (!POOLED_PROVIDERS.includes(provider)) throw invalid('Choose Claude Code or Codex.');
    const label = provider === 'claude' ? 'Claude Code' : 'Codex';
    const names = new Set(list().connections.map(({ name }) => name));
    let number = 1;
    while (names.has(`${label} 账号 ${number}`)) number += 1;
    const configDir = path.resolve(path.dirname(store.file), 'named-accounts', provider, randomUUID());
    return save({ provider, name: `${label} 账号 ${number}`, configDir }).connections.at(-1);
  }

  return {
    list, find, launch, save, assign, remove, addAccount, contextEpoch, invalidateContext, setPool, setPoolMember, setPoolHold,
    legacyWorkspaceCredits, materializeWorkspaceCredit,
    transfer: (id, connection) => assign(id, connection, null, true),
  };
}
