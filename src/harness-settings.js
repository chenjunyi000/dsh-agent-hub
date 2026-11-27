/**
 * Per-harness settings that are not model-provider rows (`src/providers.js`):
 * the program a harness is taken from when the user chose one, and the
 * environment every process started for that harness carries — its runs, model
 * discovery, the `--version` probe. The port of the reference's
 * `provider_settings.rs` (`executable_paths`, `global_environment`,
 * `environment`, `global_environment_disabled`).
 *
 * createHarnessSettings({ store, detector, realPath, modeOf, platform })
 *   -> { configuration, setExecutable, setEnvironmentVariable,
 *        removeEnvironmentVariable, setGlobalEnvironmentVariable,
 *        removeGlobalEnvironmentVariable, setUseGlobalEnvironment,
 *        executableOverride, environment }
 *
 *  - `environment(harness)` is the global list unless the harness opted out,
 *    with the harness's own variables overriding shared names, in name order.
 *    It is applied first; what a launch adds for itself (a sign-in, an
 *    endpoint) is applied after it and wins.
 *  - Plain values only, at most 64 variables of 4096 UTF-8 bytes each: a variable
 *    that needs a secret does not belong here (the reference keeps those in
 *    its named connections).
 *  - Claude's location is GLM's and MiMo's too (`saved_executable`): they run
 *    the Claude Code binary.
 *
 * The settings live in the store's `harnessSettings` section, and are read
 * with care each time (`setup`): junk a hand-edited state file may carry is
 * dropped, never launched.
 */
import fs from 'node:fs';
import path from 'node:path';
import { CATALOG } from './catalog.js';
import { childEnvValue, mergeChildEnv, removeChildEnv } from './child-env.js';

export const MAX_ENV = 64;
export const MAX_ENV_VALUE = 4096;
const MAX_PATH = 4096;
const MAX_SETTINGS_BYTES = 56 * 1024;
const MAX_OPENCODE_SELECTION = 100;
const MAX_OPENCODE_MODEL_ID_BYTES = 200;
export const SECTION = 'harnessSettings';

const PROVIDERS = new Set(CATALOG.map((row) => row.id));

const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function fail(message, code = 'AGENT_HUB_INVALID') {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** A POSIX-style environment variable name, shared with the named-connection editor. */
export function validEnvName(name) {
  return typeof name === 'string'
    && name.length > 0
    && name.length <= 128
    && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

function validEnvValue(value) {
  return typeof value === 'string' && Buffer.byteLength(value, 'utf8') <= MAX_ENV_VALUE && !value.includes('\0');
}

function validOpenCodeModelId(value) {
  if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > MAX_OPENCODE_MODEL_ID_BYTES
    || /[\p{White_Space}\p{Cc}]/u.test(value)) return false;
  const separator = value.indexOf('/');
  return separator > 0 && separator < value.length - 1;
}

function normalizeOpenCodeModelIds(value) {
  return Array.isArray(value) ? [...new Set(value.slice(0, MAX_OPENCODE_SELECTION).filter(validOpenCodeModelId))] : [];
}

export function savedOpenCodeModelIds(store) {
  return normalizeOpenCodeModelIds(store.getSection?.(SECTION)?.opencodeModelIds);
}

/** Project a saved picker list without narrowing the CLI's catalog or an existing session's model. */
export function openCodePickerModels(catalog, selected) {
  const available = new Map(catalog.map((model) => [model.id, model]));
  const fallback = (id, name, description) => ({
    id, name, description, source: 'opencode', reasoningEfforts: [], defaultReasoningEffort: null, contextWindow: null,
  });
  return [
    available.get('default') ?? fallback('default', 'Default', 'Use the model configured in the CLI'),
    ...(selected.length > 0
      ? selected.map((id) => available.get(id) ?? fallback(id, id, 'Saved OpenCode model'))
      : catalog.filter((model) => model.id !== 'default')),
  ];
}

/** Keeps only variables with valid names and values, in name order, so a hand-edited settings file cannot inject junk into a launch. */
export function validVars(vars) {
  const kept = [];
  for (const name of Object.keys(isRecord(vars) ? vars : {}).sort()) {
    const value = vars[name];
    if (!validEnvName(name) || !validEnvValue(value)) continue;
    kept.push([name, value]);
  }
  return Object.fromEntries(kept);
}

/** The global set from a hand-edited file: junk is dropped, and an over-cap set is dropped entirely. */
function validGlobalEnvironment(vars) {
  const kept = validVars(vars);
  return Object.keys(kept).length > MAX_ENV ? {} : kept;
}

/** Only harnesses the catalog knows, each with variables that are valid and not too many. */
function validEnvironment(environment) {
  const kept = {};
  for (const provider of Object.keys(isRecord(environment) ? environment : {}).sort()) {
    const vars = environment[provider];
    if (!PROVIDERS.has(provider) || !isRecord(vars) || Object.keys(vars).length > MAX_ENV) continue;
    const valid = validVars(vars);
    if (Object.keys(valid).length > 0) kept[provider] = valid;
  }
  return kept;
}

/** What a stored section comes to once read with the reference's care (`setup`). */
export function normalizeHarnessSettings(value) {
  const source = isRecord(value) ? value : {};
  const opencodeModelIds = normalizeOpenCodeModelIds(source.opencodeModelIds);
  const executablePaths = {};
  for (const [provider, file] of Object.entries(isRecord(source.executablePaths) ? source.executablePaths : {})) {
    if (PROVIDERS.has(provider) && typeof file === 'string' && file.length > 0) executablePaths[provider] = file;
  }
  return {
    executablePaths,
    globalEnvironment: validGlobalEnvironment(source.globalEnvironment),
    environment: validEnvironment(source.environment),
    globalEnvironmentDisabled: (Array.isArray(source.globalEnvironmentDisabled) ? source.globalEnvironmentDisabled : []).filter((provider) => PROVIDERS.has(provider)),
    ...(opencodeModelIds.length > 0 ? { opencodeModelIds } : {}),
    ...(source.telemetryOff === true ? { telemetryOff: true } : {}),
  };
}

function defaultRealPath(file) {
  try {
    return fs.realpathSync.native(file);
  } catch {
    return null;
  }
}

function defaultModeOf(file) {
  try {
    return fs.statSync(file).mode;
  } catch {
    return null;
  }
}

/**
 * An absolute path to an existing executable file, canonicalized (`validated_executable_path`);
 * null when the path is blank, which takes the choice away.
 */
export function validatedExecutablePath(executable, { realPath = defaultRealPath, modeOf = defaultModeOf, platform = process.platform } = {}) {
  const chosen = typeof executable === 'string' ? executable : '';
  // Only a blank path is taken for "none": anything else is used as written, and checked.
  if (chosen.trim().length === 0) return null;
  // eslint-disable-next-line no-control-regex
  if (chosen.length > MAX_PATH || /[\u0000-\u001f\u007f-\u009f]/.test(chosen) || !path.isAbsolute(chosen)) {
    throw fail('Choose an absolute path to the installed executable.');
  }
  const real = realPath(chosen);
  if (real === null) throw fail('The executable could not be found.');
  const mode = modeOf(real);
  if (mode === null) throw fail('The executable could not be found.');
  // The file type is in the mode's high bits: a folder is `0o040000`.
  if ((mode & 0o170000) === 0o040000) throw fail('Choose an executable file, not a folder.');
  if (platform !== 'win32' && (mode & 0o111) === 0) throw fail('This file is not executable.');
  return real;
}

/**
 * createHarnessSettings({ store, detector, realPath, modeOf, platform }) -> the manager (see the module comment).
 * `detector.invalidate(harnesses)` is told when a program's location changes.
 */
export function createHarnessSettings({ store, detector = null, realPath = defaultRealPath, modeOf = defaultModeOf, platform = process.platform } = {}) {
  if (!store) throw new Error('createHarnessSettings requires a store');
  const read = () => normalizeHarnessSettings(store.getSection?.(SECTION));
  const storedBytes = ({ opencodeModelIds, ...launchSettings }) => Buffer.byteLength(JSON.stringify(launchSettings, null, 2), 'utf8');
  const save = (settings) => {
    const bytes = storedBytes(settings);
    // Existing oversized DSH sections can shrink over multiple edits.
    if (bytes > MAX_SETTINGS_BYTES && bytes >= storedBytes(read())) {
      throw fail('Provider settings would grow past their storage budget. Remove some environment variables and try again.');
    }
    store.setSection(SECTION, settings);
    return settings;
  };
  /** What changes with a program's location: what the detector found for it. */
  const moved = (harnesses) => {
    try {
      detector?.invalidate?.(harnesses);
    } catch {
      // The next probe answers all the same.
    }
  };

  function configuration() {
    const settings = read();
    return {
      executablePaths: { ...settings.executablePaths },
      globalEnvironment: { ...settings.globalEnvironment },
      environment: Object.fromEntries(Object.entries(settings.environment).map(([provider, vars]) => [provider, { ...vars }])),
      globalEnvironmentDisabled: [...settings.globalEnvironmentDisabled],
      ...(settings.telemetryOff ? { telemetryOff: true } : {}),
    };
  }

  /** The program the user chose for a harness (`executable_override`); null when it is looked for. */
  function executableOverride(provider) {
    const paths = read().executablePaths;
    // GLM and MiMo run the Claude executable, so they follow Claude Code's saved location.
    const own = paths[provider] ?? ((provider === 'glm' || provider === 'mimo') ? paths.claude : undefined);
    return typeof own === 'string' && own.length > 0 ? own : null;
  }

  /** The harness's effective environment (`effective_environment`): the global list unless it opted out, its own overriding shared names, in name order. */
  function environment(provider) {
    const settings = read();
    const global = settings.globalEnvironmentDisabled.includes(provider) ? null : settings.globalEnvironment;
    const merged = mergeChildEnv(platform, global, settings.environment[provider]);
    return Object.fromEntries(Object.keys(merged).sort().map((name) => [name, merged[name]]));
  }

  /** `insert_var`: a valid name and value, and room for one more. */
  function insertVar(vars, name, value) {
    if (!validEnvName(name)) throw fail('Environment variable names use letters, digits and underscores, and do not start with a digit.');
    if (!validEnvValue(value)) {
      throw fail(`The value of ${name} is too long or contains NUL.`);
    }
    if (Object.keys(vars).length >= MAX_ENV && childEnvValue(vars, name, platform) === undefined) {
      throw fail(`Use up to ${MAX_ENV} environment variables.`);
    }
    removeChildEnv(vars, name, platform);
    Object.defineProperty(vars, name, { value, enumerable: true, configurable: true, writable: true });
  }

  /** `drop_var`: whether the variable existed. */
  function dropVar(vars, name) {
    if (!validEnvName(name) || childEnvValue(vars, name, platform) === undefined) return false;
    removeChildEnv(vars, name, platform);
    return true;
  }

  function setExecutable(provider, chosen) {
    if (!PROVIDERS.has(provider)) throw fail('This provider does not support an executable override.');
    const file = validatedExecutablePath(chosen, { realPath, modeOf, platform });
    const settings = read();
    if (file === null) delete settings.executablePaths[provider];
    else settings.executablePaths[provider] = file;
    save(settings);
    // Claude's location is GLM's and MiMo's too.
    moved(provider === 'claude' ? ['claude', 'glm', 'mimo'] : [provider]);
    return configuration();
  }

  function setEnvironmentVariable(provider, name, value) {
    if (!PROVIDERS.has(provider)) throw fail('This provider does not support environment variables.');
    const settings = read();
    settings.environment[provider] = settings.environment[provider] ?? {};
    insertVar(settings.environment[provider], name, value);
    save(settings);
    return configuration();
  }

  function removeEnvironmentVariable(provider, name) {
    if (!PROVIDERS.has(provider)) throw fail('This provider does not support environment variables.');
    const settings = read();
    if (settings.environment[provider] !== undefined && dropVar(settings.environment[provider], name)) {
      if (Object.keys(settings.environment[provider]).length === 0) delete settings.environment[provider];
      save(settings);
    }
    return configuration();
  }

  function setGlobalEnvironmentVariable(name, value) {
    const settings = read();
    insertVar(settings.globalEnvironment, name, value);
    save(settings);
    return configuration();
  }

  function removeGlobalEnvironmentVariable(name) {
    const settings = read();
    if (dropVar(settings.globalEnvironment, name)) save(settings);
    return configuration();
  }

  /** Turns the global environment on or off for one harness. */
  function setUseGlobalEnvironment(provider, useGlobal) {
    if (!PROVIDERS.has(provider)) throw fail('This provider does not support environment variables.');
    const settings = read();
    settings.globalEnvironmentDisabled = settings.globalEnvironmentDisabled.filter((id) => id !== provider);
    if (!useGlobal) settings.globalEnvironmentDisabled.push(provider);
    save(settings);
    return configuration();
  }

  function setTelemetryOff(off) {
    if (typeof off !== 'boolean') throw fail('off must be a boolean.');
    const settings = read();
    if (off === Boolean(settings.telemetryOff)) return configuration();
    if (off) settings.telemetryOff = true;
    else delete settings.telemetryOff;
    save(settings);
    return configuration();
  }

  function setOpenCodeModelIds(value) {
    if (!Array.isArray(value)) throw fail('请选择有效的 OpenCode 模型。');
    if (value.length > MAX_OPENCODE_SELECTION) throw fail('最多可选择 100 个 OpenCode 模型。');
    for (const id of value) {
      if (!validOpenCodeModelId(id)) throw fail('请选择有效的 OpenCode 模型。');
    }
    const selected = [...new Set(value)];
    const settings = read();
    if (selected.length > 0) settings.opencodeModelIds = selected;
    else delete settings.opencodeModelIds;
    store.setSection(SECTION, settings);
    return selected;
  }

  return {
    configuration,
    setExecutable,
    setEnvironmentVariable,
    removeEnvironmentVariable,
    setGlobalEnvironmentVariable,
    removeGlobalEnvironmentVariable,
    setUseGlobalEnvironment,
    setTelemetryOff,
    setOpenCodeModelIds,
    telemetryOff: () => read().telemetryOff === true,
    executableOverride,
    environment,
  };
}

export default createHarnessSettings;
