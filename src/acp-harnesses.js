/**
 * Launch table of the ACP harnesses: through which executable each one is
 * started, with which arguments and environment. Ported from PandaCode's
 * `providers.rs` (`configure_command`, `executable_name`, `run_inner`) and the
 * per-harness modules they call (`providers/acp.rs`, `commandcode.rs`,
 * `cline.rs`, `kilo.rs`, `devin.rs`, `hermes.rs`, `deepseek.rs`).
 *
 * A launch, in the reference's order (`run_inner`, providers.rs:3350-3382):
 *
 *  1. the executable: the task's own, else the provider's saved one, else the
 *     first of its names that is installed (`executable`, providers.rs:602);
 *  2. the provider's saved environment (`provider_command`, providers.rs:613),
 *     then the harness's own arguments and environment (`configure_command`,
 *     providers.rs:3229);
 *  3. a named connection's arguments and environment, which win over both;
 *  4. what must come last: OpenCode and Kilo's task permissions and the
 *     DeepSeek / Command Code keys.
 *
 * Steps 1-3 need host state this plugin does not keep yet (saved provider
 * settings, named connections, the secure key store), so `acpLaunch` takes it
 * as options: `path`, `savedEnv`, `connection`, `keys`.
 *
 * Nothing here starts a process: the result goes to `openJsonRpcProcess`. The
 * model and the effort reach the harness through argv only where the reference
 * does it (Grok, Cline, Kimi); the others take them as session settings after
 * `initialize`, which is the turn driver's half. Resuming is the same: no
 * harness gets its session id on the command line.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { childEnvValue, mergeChildEnv, removeChildEnv } from './child-env.js';

const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
/** A string with something other than whitespace in it. */
const nonBlank = (value) => typeof value === 'string' && value.trim() !== '';
const normalizeId = (value) => (typeof value === 'string' ? value.trim().toLowerCase() : '');

function isControl(char) {
  const point = char.codePointAt(0);
  return point <= 0x1f || (point >= 0x7f && point <= 0x9f);
}

/** A JSON text read as an object; anything else (missing, invalid, not an object) is `{}`. */
function parseObject(text) {
  if (typeof text !== 'string') return {};
  try {
    const value = JSON.parse(text);
    return isRecord(value) ? value : {};
  } catch {
    return {};
  }
}

/** Takes a variable off the command and records it (`Command::env_remove`). */
function removeEnv(launch, name) {
  delete launch.env[name];
  if (!launch.envRemove.includes(name)) launch.envRemove.push(name);
}

/** The file name without its last extension (`Path::file_stem`), for either separator. */
function fileStem(program) {
  const name = String(program).split(/[\\/]/).pop();
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

/* ------------------------------------------------------------------- the mode */

/** PandaCode's approval modes for an ACP harness (`storage.rs` `valid_permission_mode`, without the Claude-only `review`). */
export const ACP_MODES = Object.freeze(['ask', 'auto', 'plan', 'full']);

/**
 * acpMode(sandbox, mode) -> 'ask' | 'auto' | 'plan' | 'full'
 *
 * The PandaCode approval mode an ACP harness runs in. An explicit `mode` wins;
 * otherwise it is the mode for the DSH session's sandbox, the way
 * `src/engine.js`'s `turnPermissions` maps it:
 *
 *   DSH sandbox         turnPermissions      here
 *   read-only           plan                 plan
 *   workspace-write     auto                 auto (accept edits)
 *   danger-full-access  full                 full
 *
 * An unknown or unreadable sandbox counts as read-only, as everywhere in the
 * plugin. (`turnPermissions` refuses grok under read-only because its stdout
 * form has no read-only mode; over ACP the plan rules are enforced by
 * `src/acp-client.js`, so the ACP table does not refuse it.)
 */
export function acpMode(sandbox, mode) {
  if (ACP_MODES.includes(mode)) return mode;
  if (sandbox === 'danger-full-access') return 'full';
  if (sandbox === 'workspace-write') return 'auto';
  return 'plan';
}

/** `acp.rs::grok_permission_mode`: the `--permission-mode` flag of Grok Build for an approval mode. */
export function grokPermissionMode(mode) {
  if (mode === 'full') return 'bypassPermissions';
  if (mode === 'auto') return 'acceptEdits';
  return 'default';
}

/* --------------------------------------------------------------- Windows paths */

/**
 * externalPath(path, windows) -> string
 *
 * `launch.rs` `external_path`: a canonical Windows path (`\\?\C:\project`) is
 * useful to native file operations, but Node and ACP servers may read the
 * extended namespace as part of the drive name. Only a path with ordinary Win32
 * semantics is simplified; device, long and special paths keep their prefix
 * rather than silently refer to a different file.
 */
export function externalPath(value, windows = process.platform === 'win32') {
  if (windows && typeof value === 'string') {
    const ordinary = ordinaryWindowsPath(value);
    if (ordinary !== undefined) return ordinary;
  }
  return value;
}

/** `launch.rs` `ordinary_windows_path`: the path without `\\?\`, or `undefined` when it must keep it. */
function ordinaryWindowsPath(text) {
  if (!text.startsWith('\\\\?\\')) return undefined;
  const extended = text.slice(4);
  let ordinary;
  if (extended.startsWith('UNC\\')) {
    const unc = extended.slice(4);
    if (unc.split('\\').filter((part) => part !== '').length < 2) return undefined;
    ordinary = `\\\\${unc}`;
  } else if (/^[A-Za-z]:\\/.test(extended)) {
    ordinary = extended;
  } else {
    return undefined;
  }
  // MAX_PATH: a longer path needs the prefix it has.
  if (ordinary.length >= 260) return undefined;
  for (const part of ordinary.split('\\').filter((piece) => piece !== '')) {
    const name = part.split('.')[0].toUpperCase();
    if (/[ .]$/.test(part) || part.includes('/') || part.includes('*') || part.includes('?')) return undefined;
    if (['CON', 'PRN', 'AUX', 'NUL', 'CONIN$', 'CONOUT$'].includes(name)) return undefined;
    if (/^(COM|LPT)[1-9]$/.test(name)) return undefined;
    if (['COM¹', 'COM²', 'COM³', 'LPT¹', 'LPT²', 'LPT³'].includes(name)) return undefined;
  }
  return ordinary;
}

/* ---------------------------------------------------------- private folders */

/** `providers.rs` `AGENT_TEMP_DIR` and `AGENT_TEMP_MAX_AGE`. */
const AGENT_TEMP_DIR = 'agent-temp';
const AGENT_TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
let agentTempSwept = false;

/** `AgentTemp::create_in`: a new folder under `root`, private to this user; `undefined` when it cannot be made. */
function createAgentTemp(root, fsImpl) {
  const dir = path.join(root, randomUUID());
  try {
    fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    return undefined;
  }
  return dir;
}

/**
 * sweepAgentTemp(root, fsImpl, now) (`AgentTemp::sweep`): the folders a crash
 * or a quit left behind, but only old ones: another process's agent may still
 * be using a recent one.
 */
export function sweepAgentTemp(root, fsImpl = fs, now = Date.now()) {
  let names;
  try {
    names = fsImpl.readdirSync(root);
  } catch {
    return;
  }
  for (const name of names) {
    const entry = path.join(root, name);
    let age;
    try {
      age = now - fsImpl.statSync(entry).mtimeMs;
    } catch {
      continue;
    }
    if (!(age > AGENT_TEMP_MAX_AGE_MS)) continue;
    try {
      fsImpl.rmSync(entry, { recursive: true, force: true });
    } catch {
      // It waits for the next sweep.
    }
  }
}

/**
 * removeAgentTemp(dir, options) -> Promise<boolean> (`Drop for AgentTemp`):
 * Windows holds a killed process's files for a moment, so removal is retried,
 * a second apart, up to five times. Resolves with whether the folder is gone.
 */
export async function removeAgentTemp(dir, { fsImpl = fs, attempts = 5, delayMs = 1_000, sleep } = {}) {
  const pause = sleep ?? ((ms) => new Promise((resolve) => { setTimeout(resolve, ms); }));
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    let gone = false;
    try {
      fsImpl.rmSync(dir, { recursive: true, force: true });
      gone = true;
    } catch {
      // Tried again below.
    }
    if (!gone) {
      try {
        gone = !fsImpl.existsSync(dir);
      } catch {
        // Tried again below.
      }
    }
    if (gone) return true;
    await pause(delayMs);
  }
  return false;
}

/**
 * `AgentTemp::redirect` (providers.rs:3010-3025): Antigravity's Windows build
 * unpacks 150-250 MB into `%TEMP%\_MEI*` and removes it only on a clean exit,
 * which a forced kill skips. So it gets a `TEMP` of its own, returned here so
 * the caller can remove it once the process is gone. Off Windows, or without a
 * data folder to keep it in, the agent uses the system `TEMP`.
 */
function redirectAgentTemp(env, dataDir, fsImpl, platform) {
  if (platform !== 'win32' || !nonBlank(dataDir)) return undefined;
  const root = path.join(dataDir, AGENT_TEMP_DIR);
  // Once per process, as the reference's `SWEPT`.
  if (!agentTempSwept) {
    agentTempSwept = true;
    sweepAgentTemp(root, fsImpl);
  }
  const dir = createAgentTemp(root, fsImpl);
  if (dir === undefined) return undefined;
  removeChildEnv(env, 'TEMP', platform);
  removeChildEnv(env, 'TMP', platform);
  env.TEMP = dir;
  env.TMP = dir;
  return dir;
}

/* --------------------------------------------------------------------- Cline */

/** `cline.rs`: where its MCP settings live and what a failure to prepare them says. */
export const CLINE = Object.freeze({
  MCP_SETTINGS_ENV: 'CLINE_MCP_SETTINGS_PATH',
  MCP_SETTINGS_DIR: 'cline-mcp',
  MCP_SETTINGS_FILE: 'cline_mcp_settings.json',
  MCP_SETTINGS_FAILED: 'Could not prepare the PandaCode tools connection for Cline.',
});

/** `agent_usage_providers.rs` `home`: the user's home folder, from the variable the platform looks at first. */
export function homeDirectory(env = process.env, platform = process.platform) {
  const names = platform === 'win32' ? ['USERPROFILE', 'HOME'] : ['HOME', 'USERPROFILE'];
  return names
    .map((name) => childEnvValue(env, name, platform))
    .find((value) => typeof value === 'string' && value !== '' && path.isAbsolute(value));
}

function clineDataDirectory(variable, home) {
  const dir = variable('CLINE_DIR');
  return variable('CLINE_DATA_DIR')
    ?? (dir === undefined ? undefined : path.join(dir, 'data'))
    ?? (home === undefined ? undefined : path.join(home, '.cline', 'data'));
}

/** `cline.rs::user_mcp_settings_path`, using the environment the run will see. */
export function clineUserMcpSettingsPath(env = process.env, home, removed = [], platform = process.platform) {
  const variable = (name) => {
    const value = removed.includes(name) ? undefined : childEnvValue(env, name, platform);
    return nonBlank(value) ? value : undefined;
  };
  const named = variable(CLINE.MCP_SETTINGS_ENV);
  if (named !== undefined) return named;
  const data = clineDataDirectory(variable, home);
  return data === undefined ? undefined : path.join(data, 'settings', CLINE.MCP_SETTINGS_FILE);
}

/**
 * clineLoopbackEntry(server) -> { name, entry } | undefined
 *
 * `cline.rs` `loopback_entry`: Cline's entry for the host's tools server, only
 * for the loopback host it always binds (`http://127.0.0.1:<port>/mcp`).
 */
export function clineLoopbackEntry(server) {
  if (!isRecord(server) || typeof server.url !== 'string' || typeof server.name !== 'string' || !Array.isArray(server.headers)) {
    return undefined;
  }
  const rest = /^http:\/\/127\.0\.0\.1:(.*)$/.exec(server.url)?.[1];
  const port = rest !== undefined && rest.endsWith('/mcp') ? rest.slice(0, -4) : '';
  // A `u16`: digits only (a leading `+` is accepted), at most 65535.
  if (!/^\+?[0-9]+$/.test(port) || Number(port) > 65535) return undefined;
  const headers = Object.fromEntries(
    server.headers
      .filter((header) => isRecord(header) && typeof header.name === 'string')
      .map((header) => [header.name, header.value]),
  );
  return { name: server.name, entry: { transport: { type: 'streamableHttp', url: server.url, headers } } };
}

/**
 * clineMergedSettings(user, name, entry) -> object (`cline.rs`
 * `merged_mcp_settings`): the user's settings with the host's server over
 * them. A file that cannot be read as settings counts as empty: their mistake
 * must not stop the run or reach its errors.
 */
export function clineMergedSettings(user, name, entry) {
  const settings = parseObject(user);
  if (!isRecord(settings.mcpServers)) settings.mcpServers = {};
  Object.defineProperty(settings.mcpServers, name, { value: entry, enumerable: true, writable: true, configurable: true });
  return settings;
}

/** `cline.rs` `write_mcp_settings`: a private folder under `root` holding the settings file (0600). */
export function writeClineMcpSettings(root, settings, fsImpl = fs) {
  const folder = createAgentTemp(root, fsImpl);
  if (folder === undefined) return undefined;
  try {
    fsImpl.writeFileSync(path.join(folder, CLINE.MCP_SETTINGS_FILE), JSON.stringify(settings), { flag: 'wx', mode: 0o600 });
  } catch {
    return undefined;
  }
  return folder;
}

/**
 * clineMcpSettings(options) -> { folder, file } (`cline.rs` `mcp_settings`)
 *
 * Cline's ACP server ignores `mcpServers` and advertises no HTTP MCP (3.0.74),
 * but it reads its servers from the file `CLINE_MCP_SETTINGS_PATH` names. A
 * run's tools go in a private copy of the user's settings, so their own file
 * is never touched; `folder` is removed when the run is over. Throws the
 * reference's message when the copy cannot be made. `file` is the value for
 * the variable.
 */
export function clineMcpSettings({
  server, dataDir, env = process.env, home, removed = [], fsImpl = fs, platform = process.platform,
} = {}) {
  const failed = () => new Error(CLINE.MCP_SETTINGS_FAILED);
  const entry = clineLoopbackEntry(server);
  if (!nonBlank(dataDir) || entry === undefined) throw failed();
  const userPath = clineUserMcpSettingsPath(env, home, removed, platform);
  let user;
  if (userPath !== undefined) {
    try {
      user = fsImpl.readFileSync(userPath, 'utf8');
    } catch {
      // Unreadable counts as absent.
    }
  }
  const folder = writeClineMcpSettings(path.join(dataDir, CLINE.MCP_SETTINGS_DIR), clineMergedSettings(user, entry.name, entry.entry), fsImpl);
  if (folder === undefined) throw failed();
  return { folder, file: externalPath(path.join(folder, CLINE.MCP_SETTINGS_FILE), platform) };
}

/** `cline.rs` `sweep_mcp_settings`: what a crash left under the data folder. */
export function sweepClineMcpSettings(dataDir, fsImpl = fs, now = Date.now()) {
  sweepAgentTemp(path.join(dataDir, CLINE.MCP_SETTINGS_DIR), fsImpl, now);
}

/** `cline.rs` `provider_from_secret_key`: the provider a secret's name suggests. */
function providerFromSecretKey(key) {
  const normalized = key.replace(/[-_]/g, '').toLowerCase();
  return ['openrouter', 'anthropic', 'openai', 'gemini', 'deepseek', 'groq', 'mistral', 'together', 'qwen', 'cline']
    .find((word) => normalized.includes(word));
}

/** `cline.rs` `env_key_for_provider`, and the providers it guesses by in order. */
const PROVIDER_KEYS = Object.freeze({
  openrouter: 'OPENROUTER_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  gemini: 'GEMINI_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
  groq: 'GROQ_API_KEY',
  mistral: 'MISTRAL_API_KEY',
});
const PROVIDER_GUESSES = Object.freeze(['openrouter', 'anthropic', 'openai', 'gemini', 'deepseek']);

function envKeyForProvider(provider, env, platform) {
  if (!Object.hasOwn(PROVIDER_KEYS, provider)) return undefined;
  const value = childEnvValue(env, PROVIDER_KEYS[provider], platform);
  return nonBlank(value) ? value : undefined;
}

function readJsonFile(file, fsImpl) {
  try {
    return JSON.parse(fsImpl.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/** The first of a value's keys that is present, when it is a non-blank string. */
function firstSetting(value, names) {
  if (!isRecord(value)) return undefined;
  const name = names.find((key) => Object.hasOwn(value, key));
  const setting = name === undefined ? undefined : value[name];
  return nonBlank(setting) ? setting : undefined;
}

/**
 * detectClineCredentials(home, env, fsImpl, platform) -> [provider, key, model] | undefined
 *
 * `cline.rs` `detect_credentials`: Cline's stored provider and API key, from
 * `settings/providers.json`, `globalState.json` and `secrets.json` in the
 * selected profile, in the reference's order of fallbacks. Any of the three may
 * be missing; the result is `undefined` when nothing is found.
 */
export function detectClineCredentials(home, env = process.env, fsImpl = fs, platform = process.platform) {
  const variable = (name) => {
    const value = childEnvValue(env, name, platform);
    return nonBlank(value) ? value : undefined;
  };
  const data = clineDataDirectory(variable, home);
  const providerSettings = variable('CLINE_PROVIDER_SETTINGS_PATH')
    ?? (data === undefined ? undefined : path.join(data, 'settings', 'providers.json'));
  if (providerSettings === undefined) return undefined;
  const providers = readJsonFile(providerSettings, fsImpl);
  const globalState = data === undefined ? undefined : readJsonFile(path.join(data, 'globalState.json'), fsImpl);
  const secrets = data === undefined ? undefined : readJsonFile(path.join(data, 'secrets.json'), fsImpl);
  const providerMap = isRecord(providers) && isRecord(providers.providers) ? providers.providers : undefined;
  const entry = (name) => (providerMap !== undefined && Object.hasOwn(providerMap, name) ? providerMap[name] : undefined);
  const settings = (value) => (isRecord(value) && isRecord(value.settings) ? value.settings : {});
  const stored = isRecord(secrets) ? secrets : undefined;

  let provider = nonBlank(providers?.lastUsedProvider) ? providers.lastUsedProvider
    : firstSetting(globalState, ['actModeApiProvider', 'planModeApiProvider', 'apiProvider']);
  let key;
  let model;

  if (provider !== undefined) {
    const own = settings(entry(provider));
    if (nonBlank(own.apiKey)) key = own.apiKey;
    if (nonBlank(own.model)) model = own.model;
  }
  // The key under the name Cline's own secrets use (`anthropicApiKey`), compared without `-` and `_`.
  if (key === undefined && stored !== undefined && provider !== undefined) {
    const target = `${provider.replace(/[-_]/g, '').toLowerCase()}apikey`;
    key = Object.entries(stored)
      .find(([name, value]) => name.replace(/[-_]/g, '').toLowerCase() === target && nonBlank(value))?.[1];
  }
  if (key === undefined && provider !== undefined) key = envKeyForProvider(provider, env, platform);
  // Another provider in providers.json that has a key.
  if (key === undefined && providerMap !== undefined) {
    for (const [name, value] of Object.entries(providerMap)) {
      const own = settings(value);
      if (!nonBlank(own.apiKey)) continue;
      provider = name;
      key = own.apiKey;
      if (nonBlank(own.model)) model = own.model;
      break;
    }
  }
  // A secret whose name says which provider it is for.
  if (key === undefined && stored !== undefined) {
    for (const [name, value] of Object.entries(stored)) {
      const inferred = nonBlank(value) ? providerFromSecretKey(name) : undefined;
      if (inferred === undefined) continue;
      provider = inferred;
      key = value;
      const own = settings(entry(inferred));
      if (nonBlank(own.model)) model = own.model;
      break;
    }
  }
  if (key === undefined) {
    const guessed = PROVIDER_GUESSES.find((name) => envKeyForProvider(name, env, platform) !== undefined);
    if (guessed !== undefined) {
      provider = guessed;
      key = envKeyForProvider(guessed, env, platform);
    }
  }
  if (model === undefined) {
    model = firstSetting(globalState, ['actModeOpenRouterModelId', 'planModeOpenRouterModelId', 'actModeModelId', 'planModeModelId']);
  }
  return provider === undefined && key === undefined && model === undefined ? undefined : [provider, key, model];
}

/**
 * clineConfigureEnvironment(processEnv, options) -> variables to set
 *
 * `cline.rs` `configure_environment`: Cline's stored provider and API key from
 * the selected profile, for when the environment has no `CLINE_API_KEY`. Cline's ACP
 * mode expects `CLINE_API_KEY` and `CLINE_PROVIDER` with an API-key provider
 * (OpenRouter, Anthropic, ...) rather than hosted Cline OAuth. A variable the
 * environment already has is left alone.
 */
export function clineConfigureEnvironment(processEnv = process.env, { platform = process.platform, fsImpl = fs } = {}) {
  const found = {};
  if (nonBlank(childEnvValue(processEnv, 'CLINE_API_KEY', platform))) return found;
  const home = homeDirectory(processEnv, platform);
  const detected = detectClineCredentials(home, processEnv, fsImpl, platform);
  if (detected === undefined) return found;
  const [provider, key, model] = detected;
  if (key !== undefined) found.CLINE_API_KEY = key;
  if (provider !== undefined && !nonBlank(childEnvValue(processEnv, 'CLINE_PROVIDER', platform))) found.CLINE_PROVIDER = provider;
  if (model !== undefined && !nonBlank(childEnvValue(processEnv, 'CLINE_MODEL', platform))) found.CLINE_MODEL = model;
  return found;
}

/* ---------------------------------------------------------------------- Kilo */

/**
 * kiloConfiguration(mode, inherited) -> JSON text (`kilo.rs` `configuration`):
 * the inline configuration with every permission following the mode. Kilo
 * requires an object for per-agent permissions: every tool stays on the ACP
 * approval path except in Full access; the client applies the finer modes.
 * Everything else in an inherited configuration is kept.
 */
export function kiloConfiguration(mode, inherited) {
  const inline = parseObject(inherited);
  const policy = { '*': mode === 'full' ? 'allow' : 'ask' };
  inline.permission = { ...policy };
  // Kilo merges legacy modes into agents after loading inline configuration.
  for (const section of ['agent', 'mode']) {
    if (!isRecord(inline[section])) inline[section] = {};
    for (const agent of ['code', 'plan']) {
      if (!isRecord(inline[section][agent])) inline[section][agent] = {};
      inline[section][agent].permission = { ...policy };
    }
  }
  return JSON.stringify(inline);
}

/* ------------------------------------------------------------------ OpenCode */

/**
 * opencodeConfiguration(mode, inherited) -> JSON text (`acp.rs`
 * `configuration`): the value of `OPENCODE_CONFIG_CONTENT` for an approval
 * mode. Inline settings have the highest documented precedence and are private
 * to this process. An inherited object is kept, except the permissions, which
 * follow the explicitly selected mode.
 */
export function opencodeConfiguration(mode, inherited) {
  const permission = mode === 'full'
    ? { '*': 'allow' }
    : mode === 'auto'
      ? { '*': 'ask', read: 'allow', glob: 'allow', grep: 'allow', edit: 'allow' }
      : mode === 'plan'
        // Investigation stays open: web lookups run; reads outside the project ask.
        ? { '*': 'deny', read: 'allow', glob: 'allow', grep: 'allow', list: 'allow', lsp: 'allow', webfetch: 'allow', websearch: 'allow', external_directory: 'ask' }
        : { '*': 'ask', read: 'allow', glob: 'allow', grep: 'allow' };
  const inline = parseObject(inherited);
  inline.permission = { ...permission };
  if (!isRecord(inline.agent)) inline.agent = {};
  for (const agent of ['build', 'plan']) {
    if (!isRecord(inline.agent[agent])) inline.agent[agent] = {};
    inline.agent[agent].permission = { ...permission };
  }
  return JSON.stringify(inline);
}

/* -------------------------------------------------------------- DeepSeek keys */

/**
 * validateKey(key) -> string | undefined (`provider_settings.rs`
 * `validate_key`): the key trimmed, when it has 1..=4096 bytes and no control
 * character.
 */
export function validateKey(key) {
  if (typeof key !== 'string') return undefined;
  const trimmed = key.trim();
  if (trimmed === '' || Buffer.byteLength(trimmed, 'utf8') > 4096 || [...trimmed].some(isControl)) return undefined;
  return trimmed;
}

/** `deepseek.rs` `resolve_key` -> `{ key }` or `{ error }`: a saved key wins, then the environment. A store that cannot be read is fatal unless the environment has a key. */
function deepseekKey(saved, storeError, environment) {
  const inherited = nonBlank(environment) ? environment : undefined;
  if (storeError) return inherited === undefined ? { error: storeError } : {};
  if (saved === undefined || saved === null) return {};
  const key = validateKey(saved);
  return key === undefined ? { error: 'Enter a valid API key.' } : { key };
}

/**
 * `commandcode.rs` `resolve_key`: a saved key wins, then the environment. A
 * locked or unavailable secure store is not fatal here, because the CLI can
 * use the account from `command-code login` instead.
 */
function commandcodeKey(saved, environment) {
  const inherited = nonBlank(environment) ? environment : undefined;
  if (saved === undefined || saved === null) return inherited;
  return validateKey(saved) ?? inherited;
}

/** `deepseek.rs` `sandbox`: the dsh sandbox for an approval mode. dsh cannot ask before each workspace edit, so Standard is the workspace-write sandbox with asks on escalation. */
export function deepseekSandbox(mode) {
  if (mode === 'plan') return 'read-only';
  if (mode === 'full') return 'danger-full-access';
  return 'workspace-write';
}

/**
 * deepseekSavedSession(resumeId, mode) -> string | undefined (`deepseek.rs`
 * `saved_session`). A dsh session pins its sandbox in its own log at creation
 * and `session/resume` replays it, ignoring the new process's environment. So
 * the sandbox is saved with the session id (`<id>#<sandbox>`) and the session
 * is resumed only while it still matches; after a mode change the next turn
 * starts a fresh one. Ids saved before the sandbox was recorded ran under
 * dsh's default.
 */
export function deepseekSavedSession(resumeId, mode) {
  const at = resumeId.lastIndexOf('#');
  const id = at === -1 ? resumeId : resumeId.slice(0, at);
  const saved = at === -1 ? 'workspace-write' : resumeId.slice(at + 1);
  return saved === deepseekSandbox(mode) ? id : undefined;
}

/** `deepseek.rs` `resume_id`: the session id as it is saved, with the sandbox it ran under. */
export function deepseekResumeId(sessionId, mode) {
  return `${sessionId}#${deepseekSandbox(mode)}`;
}

/* --------------------------------------------------------------------- Devin */

/** `devin.rs` `BUNDLED`: Devin Desktop ships the CLI inside its app bundle. */
const DEVIN_BUNDLED = 'Devin.app/Contents/Resources/app/extensions/windsurf/devin/bin/devin';

/**
 * devinBundled(options) -> string | undefined (`devin.rs` `bundled`): the CLI
 * bundled with Devin Desktop, for installs without `devin` on PATH. macOS only.
 */
export function devinBundled({ home, platform = process.platform, fsImpl = fs } = {}) {
  if (platform !== 'darwin') return undefined;
  const candidates = ['/Applications'];
  if (home !== undefined) candidates.push(path.join(home, 'Applications'));
  for (const root of candidates) {
    const file = path.join(root, DEVIN_BUNDLED);
    let installed = false;
    try {
      installed = fsImpl.existsSync(file);
    } catch {
      installed = false;
    }
    if (installed) return file;
  }
  return undefined;
}

/* ------------------------------------------------------ per-harness launches */

/** `acp.rs` `configure`, the grok arm (53-68): global flags precede `agent`; agent flags precede the `stdio` transport. */
function grokConfigure(launch) {
  // The permission mode overrides the user's config.toml so the approval
  // choice, not the TUI's saved yolo setting, decides prompts.
  launch.args.push('--no-auto-update', '--permission-mode', grokPermissionMode(launch.mode), 'agent');
  if (launch.mode === 'full') launch.args.push('--always-approve');
  if (launch.model) launch.args.push('--model', launch.model);
  if (launch.effort !== undefined) launch.args.push('--reasoning-effort', launch.effort);
  launch.args.push('stdio');
}

/** `cline.rs` `configure` (18-30). The reasoning effort is a launch flag because Cline has no ACP option for it. */
function clineConfigure(launch, { platform }) {
  if (launch.model) launch.env = mergeChildEnv(platform, launch.env, { CLINE_MODEL: launch.model });
  launch.args.push('--acp');
  if (launch.effort !== undefined) launch.args.push('--thinking', launch.effort);
  // Full access skips Cline's per-tool prompts; every other mode keeps them so
  // the client decides (and Plan declines edits).
  launch.args.push('--auto-approve', launch.mode === 'full' ? 'true' : 'false');
}

/** `acp.rs` `antigravity_args` (85-92): the standalone server takes no subcommand; the `agy` CLI fallback serves ACP from `acp`. */
function antigravityArgs(program, platform) {
  if (/^agy$/i.test(fileStem(program))) return ['acp'];
  return platform === 'linux' ? ['--uid='] : [];
}

/** `hermes.rs` `configure` (5-11). */
function hermesConfigure(launch, { platform }) {
  if (launch.mode === 'full') launch.env = mergeChildEnv(platform, launch.env, { HERMES_YOLO_MODE: '1' });
  // `configure_command` (13-17): `hermes-acp` takes no subcommand.
  if (fileStem(launch.command) !== 'hermes-acp') launch.args.push('acp');
}

/** `providers.rs` `configure_command`, the kimi arm (3245-3250). */
function kimiConfigure(launch) {
  if (launch.model) launch.args.push('--model', launch.model);
  launch.args.push('acp');
}

/** Apply the task policy to the final inline config supplied by the launch layers. */
function applyInlinePolicy(launch, { baseEnv, platform, options }, prefix, configuration, fixedEnv = {}) {
  const configName = prefix + '_CONFIG_CONTENT';
  const permissionName = prefix + '_PERMISSION';
  let inherited;
  for (const layer of [baseEnv, options.savedEnv, options.connection?.env]) {
    for (const [name, value] of Object.entries(layer ?? {})) {
      const key = platform === 'win32' ? name.toUpperCase() : name;
      if (key === configName) inherited = value;
      // The CLI reads the standalone permission override after the inline config.
      // Remove Windows aliases too: the child environment is merged again at spawn.
      if (key === permissionName || (key !== name && (key === configName || Object.hasOwn(fixedEnv, key)))) {
        removeEnv(launch, name);
      }
    }
  }
  const config = configuration(launch.mode, inherited);
  launch.env = mergeChildEnv(platform, launch.env, { [configName]: config }, fixedEnv);
  if (isRecord(options.connection)) launch.redact.push(config);
}

/** Apply the host sandbox and saved key after merging the named connection. */
function deepseekAfter(launch, { baseEnv, platform, options }) {
  // The host's selected sandbox takes precedence over every launch layer.
  if (platform === 'win32') {
    const sources = { ...baseEnv, ...options.savedEnv, ...options.connection?.env };
    for (const name of Object.keys(sources)) {
      if (name !== 'DSH_PERMISSION_MODE' && name.toUpperCase() === 'DSH_PERMISSION_MODE') removeEnv(launch, name);
    }
  }
  const env = { DSH_PERMISSION_MODE: deepseekSandbox(launch.mode) };
  const keys = isRecord(options.keys) ? options.keys : {};
  const resolved = deepseekKey(keys.deepseek, keys.storeError, childEnvValue(baseEnv, 'DEEPSEEK_API_KEY', platform));
  if (resolved.error !== undefined) throw new Error(resolved.error);
  if (resolved.key !== undefined) {
    env.DEEPSEEK_API_KEY = resolved.key;
    launch.redact.push(resolved.key);
  }
  launch.env = mergeChildEnv(platform, launch.env, env);
}

/** `commandcode.rs` `key_environment` (38-47): the CLI reads the key ahead of its own stored login. */
function commandcodeAfter(launch, { baseEnv, options, platform }) {
  const keys = isRecord(options.keys) ? options.keys : {};
  const key = commandcodeKey(keys.commandcode, childEnvValue(baseEnv, 'COMMAND_CODE_API_KEY', platform));
  if (key === undefined) return;
  launch.env = mergeChildEnv(platform, launch.env, { COMMAND_CODE_API_KEY: key });
  launch.redact.push(key);
}

/**
 * What listing a harness's models gives its server before asking, as the
 * reference's `models()` does: Cline's stored sign-in (`cline.rs:372-374`),
 * and the key saved in the hub for DeepSeek or Command Code (`deepseek.rs:63-66`,
 * `commandcode.rs:55-62`). Nothing for any other harness.
 *
 * acpDiscoveryEnvironment(harness, { baseEnv, keys, platform, fsImpl })
 * -> `{ env, redact }` (the variables to add, and every value an error must
 * not show), or `{ error }` when a saved key is not a key (`deepseek.rs:9-17`).
 * `keys` is what `harness-drivers.js` hands a run: `{ deepseek, commandcode }`
 * as saved values, `storeError` when the store could not be read.
 */
export function acpDiscoveryEnvironment(harness, { baseEnv = process.env, keys = {}, platform = process.platform, fsImpl = fs } = {}) {
  const env = {};
  const redact = [];
  if (harness === 'cline') {
    Object.assign(env, clineConfigureEnvironment(baseEnv, { platform, fsImpl }));
  } else if (harness === 'deepseek') {
    const resolved = deepseekKey(keys?.deepseek, keys?.storeError, childEnvValue(baseEnv, 'DEEPSEEK_API_KEY', platform));
    if (resolved.error !== undefined) return { error: resolved.error };
    if (resolved.key !== undefined) {
      env.DEEPSEEK_API_KEY = resolved.key;
      redact.push(resolved.key);
    }
  } else if (harness === 'commandcode') {
    const key = commandcodeKey(keys?.commandcode, childEnvValue(baseEnv, 'COMMAND_CODE_API_KEY', platform));
    if (key !== undefined) {
      env.COMMAND_CODE_API_KEY = key;
      redact.push(key);
    }
  }
  return { env, redact };
}

/** One row of the table, with every list frozen. */
function entry(spec) {
  return Object.freeze({
    fallbacks: [],
    args: [],
    env: [],
    envRemove: [],
    permissionModes: false,
    modeMatch: 'exact',
    ...spec,
    executable: Object.freeze(isRecord(spec.executable) ? { ...spec.executable } : { default: spec.executable }),
    fallbacks: Object.freeze([...(spec.fallbacks ?? [])]),
    args: Object.freeze([...(spec.args ?? [])]),
    env: Object.freeze([...(spec.env ?? [])]),
    envRemove: Object.freeze([...(spec.envRemove ?? [])]),
    hiddenCommands: spec.hiddenCommands === undefined ? undefined : Object.freeze([...spec.hiddenCommands]),
    efforts: spec.efforts === undefined ? undefined : Object.freeze([...spec.efforts]),
  });
}

/**
 * The launch table, one row per harness. All of PandaCode's ACP harnesses are
 * here (`providers.rs` `configure_command`, 3243-3250).
 *
 *   executable    the name `executable_name` (providers.rs:619-630) looks for,
 *                 `win32` overriding `default`
 *   fallbacks     what `executable` (providers.rs:602-608) looks for next
 *   args          the arguments that never change; `configure` adds the rest
 *   env           the names of the variables the launch may set or change
 *   envRemove     the names of the variables it takes off
 *   configure     arguments and environment that depend on the mode, the model
 *                 or the program
 *   after         what must follow a named connection
 *   sessionModes  the session modes `acp.rs` `Protocol::acp_mode` asks for
 *   permissionModes  on these harnesses the ACP mode is the approval policy,
 *                 so a missing one fails the run instead of widening access
 *   modeMatch     `suffix` when a mode id is recognized by its ending
 */
export const ACP_LAUNCH = Object.freeze({
  opencode: entry({
    executable: 'opencode',
    args: ['acp'],
    env: ['OPENCODE_CONFIG_CONTENT'],
    sessionModes: (mode) => (mode === 'plan' ? ['plan'] : ['build']),
    permissionModes: true,
    after(launch, context) {
      applyInlinePolicy(launch, context, 'OPENCODE', opencodeConfiguration);
    },
  }),
  antigravity: entry({
    executable: { default: 'agy_acp_server.par', win32: 'agy_acp_server' },
    fallbacks: ['agy'],
    env: ['TEMP', 'TMP'],
    sessionModes: (mode) => (mode === 'plan' ? ['plan', 'planning'] : ['default', 'ask', 'code']),
    configure(launch, { platform }) {
      launch.args.push(...antigravityArgs(launch.command, platform));
    },
    after(launch, { options }) {
      // The agy CLI advertises HTTP MCP only when a worker serves each session.
      if (launch.args[0] === 'acp' && isRecord(options.mcpServer)
        && !launch.args.some((arg) => arg === '--process-per-session' || arg.startsWith('--process-per-session='))) {
        launch.args.push('--process-per-session');
      }
    },
  }),
  grok: entry({
    executable: 'grok',
    // No session modes over ACP: plan mode lives in the permission policy.
    sessionModes: () => [],
    configure: grokConfigure,
  }),
  deepseek: entry({
    executable: 'dsh',
    // DeepSeek Harness serves ACP from its `acp` profile (`acp.rs` `DEEPSEEK_ARGS`).
    args: ['--profile', 'acp'],
    env: ['DSH_PERMISSION_MODE', 'DEEPSEEK_API_KEY'],
    sessionModes: () => [],
    after: deepseekAfter,
  }),
  commandcode: entry({
    executable: 'command-code',
    args: ['acp'],
    env: ['COMMAND_CODE_API_KEY'],
    // Command Code's ACP modes are its own permission modes, so each approval
    // mode has exactly one (`commandcode.rs` `mode_id`).
    sessionModes: (mode) => [mode === 'plan' ? 'plan' : mode === 'auto' ? 'auto-accept' : mode === 'full' ? 'bypass' : 'default'],
    permissionModes: true,
    after: commandcodeAfter,
  }),
  cline: entry({
    executable: 'cline',
    env: ['CLINE_API_KEY', 'CLINE_PROVIDER', 'CLINE_MODEL', 'CLINE_MCP_SETTINGS_PATH'],
    // The efforts `cline --thinking` accepts, least to most (`cline.rs` `EFFORTS`).
    efforts: ['none', 'low', 'medium', 'high', 'xhigh'],
    // Cline has Plan and Act; approvals ride on permission requests.
    sessionModes: (mode) => [mode === 'plan' ? 'plan' : 'act'],
    permissionModes: true,
    // Cline's ACP server ignores `mcpServers`: the host's tools reach it through a settings file.
    mcpSettings: true,
    configure: clineConfigure,
    after(launch, { platform, fsImpl }) {
      launch.env = mergeChildEnv(platform, launch.env, clineConfigureEnvironment(launch.env, { platform, fsImpl }));
    },
  }),
  kilo: entry({
    executable: 'kilo',
    args: ['acp'],
    env: ['KILO_CONFIG_CONTENT', 'KILO_DISABLE_AUTOUPDATE'],
    envRemove: ['KILO_PERMISSION'],
    sessionModes: (mode) => [mode === 'plan' ? 'plan' : 'code'],
    permissionModes: true,
    after(launch, context) {
      applyInlinePolicy(launch, context, 'KILO', kiloConfiguration, { KILO_DISABLE_AUTOUPDATE: 'true' });
    },
  }),
  'github-copilot': entry({
    executable: 'copilot',
    args: ['--no-auto-update', '--acp', '--stdio'],
    // Copilot names its modes by URI; the one wanted is known by its fragment.
    sessionModes: (mode) => [mode === 'plan' ? '#plan' : '#agent'],
    modeMatch: 'suffix',
  }),
  devin: entry({
    executable: 'devin',
    args: ['acp'],
    envRemove: ['ACP_BACKEND'],
    fallbacks: [{ platform: 'darwin', roots: ['/Applications', '~/Applications'], bundled: DEVIN_BUNDLED }],
    // Account and mode commands stay with Devin's CLI and the mode picker:
    // `/login` would put a key in the transcript and `/bypass` would widen approvals (`devin.rs` `HIDDEN_COMMANDS`).
    hiddenCommands: ['login', 'logout', 'ask', 'plan', 'code', 'bypass', 'normal'],
    // Devin's Code mode already applies edits inside the project, so Standard
    // and Accept edits share it (`devin.rs` `mode_id`).
    sessionModes: (mode) => [mode === 'plan' ? 'plan' : mode === 'full' ? 'bypass' : 'accept-edits'],
    permissionModes: true,
    after(launch, { baseEnv, platform, options }) {
      // Devin Desktop's own terminals export `ACP_BACKEND`; with it set,
      // `devin acp` ignores the CLI sign-in and waits for a host that is not there.
      removeEnv(launch, 'ACP_BACKEND');
      if (platform !== 'win32') return;
      // The spawn layers merge their environments again. Record each Windows alias.
      const sources = { ...baseEnv, ...options.savedEnv, ...options.connection?.env };
      for (const name of Object.keys(sources)) {
        if (name.toUpperCase() === 'ACP_BACKEND') removeEnv(launch, name);
      }
    },
  }),
  hermes: entry({
    executable: 'hermes',
    fallbacks: ['hermes-acp'],
    env: ['HERMES_YOLO_MODE'],
    sessionModes: (mode) => (mode === 'auto' ? ['accept_edits', 'default'] : mode === 'full' ? ['dont_ask', 'default'] : ['default']),
    configure: hermesConfigure,
  }),
  kimi: entry({
    executable: 'kimi',
    // Kimi's own mode ids (`providers.rs` `Protocol::kimi`, 2414-2419): its
    // descriptions can be stale, so the engine's real modes are asked for.
    sessionModes: (mode) => [mode === 'auto' ? 'yolo' : mode === 'full' ? 'auto' : mode === 'plan' ? 'plan' : 'default'],
    configure: kimiConfigure,
  }),
  minimax: entry({
    executable: 'mcode',
    args: ['acp'],
    // `mcode acp` advertises Default and Plan. Its approval policy lives in the
    // CLI's own config, not in an ACP session mode.
    sessionModes: (mode) => [mode === 'plan' ? 'plan' : 'default'],
  }),
});

/** The name `executable_name` looks for, for the platform. */
export function executableName(harness, platform = process.platform) {
  const spec = ACP_LAUNCH[normalizeId(harness)];
  return spec === undefined ? undefined : spec.executable[platform] ?? spec.executable.default;
}

/**
 * acpSessionModes(harness, mode) -> string[]
 *
 * The session modes `acp.rs` `Protocol::acp_mode` (678-739) asks a harness
 * for, first choice first; empty where the harness has none over ACP. Whether
 * the harness advertises one is only known after `session/new`, so this is
 * data for the turn driver, not a launch decision.
 */
export function acpSessionModes(harness, mode) {
  const spec = ACP_LAUNCH[normalizeId(harness)];
  return spec === undefined ? [] : spec.sessionModes(mode);
}

/* --------------------------------------------------------------- the launch */

/**
 * acpLaunch(harness, options) -> launch
 *
 *   options.path          the executable the host resolved; default: the
 *                         harness's name for the platform
 *   options.platform      default `process.platform`
 *   options.env           the environment the process would inherit
 *                         otherwise (default `process.env`); read for
 *                         inherited settings too, as the reference reads its own
 *   options.sandbox       the DSH session's sandbox, or
 *   options.mode          a PandaCode approval mode (`acpMode`)
 *   options.model         options.effort: the selected model and reasoning
 *                         effort; an empty or `default` model is the
 *                         harness's own choice
 *   options.resumeSessionId
 *                         accepted for the driver's convenience: no harness
 *                         gets it on the command line
 *   options.savedEnv      the provider's saved environment variables
 *                         (`provider_settings.rs` `apply_environment`)
 *   options.connection    a named connection `{ args, env }`, applied after
 *                         the harness's own setup
 *   options.keys          `{ deepseek, commandcode, storeError }`: the saved
 *                         keys (the secure store; `null` for none) and the
 *                         store's error when it could not be read
 *   options.dataDir       the plugin's data folder (`secret_store::dir()`):
 *                         Cline's private settings and Antigravity's private
 *                         `TEMP` live under it
 *   options.mcpServer     the host's MCP server `{ name, url, headers,
 *                         required }`; only Cline reads it, through a file
 *   options.fsImpl        `node:fs` by default
 *
 *   launch.command, launch.args, launch.env
 *                         what to give `openJsonRpcProcess`; `env` is the
 *                         complete environment
 *   launch.envRemove      the variables that were taken out of it
 *   launch.mode           the approval mode the launch was made for
 *   launch.redact         values to replace with `[redacted]` in a failure
 *   launch.tempDirs       private folders to remove with `removeAgentTemp`
 *                         once the process is gone
 */
export function acpLaunch(harness, options = {}) {
  const id = normalizeId(harness);
  const spec = ACP_LAUNCH[id];
  if (spec === undefined) throw new Error(`${harness} is not an ACP harness`);
  const platform = options.platform ?? process.platform;
  const fsImpl = options.fsImpl ?? fs;
  const baseEnv = options.env ?? process.env;
  const connection = isRecord(options.connection) ? options.connection : {};
  const launch = {
    harness: id,
    command: nonBlank(options.path) ? options.path : executableName(id, platform),
    mode: acpMode(options.sandbox, options.mode),
    model: nonBlank(options.model) && options.model !== 'default' ? options.model : '',
    effort: nonBlank(options.effort) ? options.effort : undefined,
    args: [...spec.args],
    // The provider's saved environment goes on first (`provider_command`).
    env: mergeChildEnv(platform, baseEnv, options.savedEnv),
    envRemove: [...spec.envRemove],
    redact: [],
    tempDirs: [],
  };
  const context = { baseEnv, home: homeDirectory(baseEnv, platform), platform, fsImpl, options };
  spec.configure?.(launch, context);
  // A named connection's arguments and environment win over the global setup.
  launch.args.push(...(Array.isArray(connection.args) ? connection.args.filter((arg) => typeof arg === 'string') : []));
  launch.env = mergeChildEnv(platform, launch.env, connection.env);
  spec.after?.(launch, context);
  // Host tools for Cline go through a private copy of its settings (providers.rs:3542-3551).
  if (spec.mcpSettings && isRecord(options.mcpServer)) {
    try {
      const settings = clineMcpSettings({
        server: options.mcpServer,
        dataDir: options.dataDir,
        env: launch.env,
        home: context.home,
        removed: launch.envRemove,
        fsImpl,
        platform,
      });
      launch.env = mergeChildEnv(platform, launch.env, { [CLINE.MCP_SETTINGS_ENV]: settings.file });
      launch.tempDirs.push(settings.folder);
    } catch (error) {
      // Optional host tools are dropped; required ones fail the run.
      if (options.mcpServer.required === true) throw error;
    }
  }
  // Antigravity's private `TEMP`, made when no spare process takes the run (providers.rs:3553-3561).
  if (id === 'antigravity') {
    const dir = redirectAgentTemp(launch.env, options.dataDir, fsImpl, platform);
    if (dir !== undefined) launch.tempDirs.push(dir);
  }
  return launch;
}
