/** Compose child environments in launch order. Windows treats names case-insensitively. */
export function mergeChildEnv(platform, ...sources) {
  const variables = new Map();
  for (const source of sources) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) continue;
    for (const [name, value] of Object.entries(source)) {
      variables.set(platform === 'win32' ? name.toUpperCase() : name, [name, value]);
    }
  }
  return Object.fromEntries(variables.values());
}

/** Read a variable from a child environment, including Windows spelling variants. */
export function childEnvValue(env, name, platform = process.platform) {
  if (!env) return undefined;
  if (Object.hasOwn(env, name)) return env[name];
  if (platform !== 'win32') return undefined;
  const upper = name.toUpperCase();
  const key = Object.keys(env).find(candidate => candidate.toUpperCase() === upper);
  return key === undefined ? undefined : env[key];
}

/** Remove a variable using the same name matching as the child process. */
export function removeChildEnv(env, name, platform) {
  if (typeof name !== 'string' || name.length === 0) return;
  if (platform === 'win32') {
    const upper = name.toUpperCase();
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === upper) delete env[key];
    }
  } else {
    delete env[name];
  }
}
