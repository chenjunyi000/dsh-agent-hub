import { createRunCommand, resolveCommandPath } from './detect.js';

const PROBE_TIMEOUT_MS = 5_000;
const INSTALL_TIMEOUT_MS = 600_000;
const CACHE_MS = 30_000;
const ABSENT = Object.freeze({ available: false, version: '', canInstall: false });
const BREW_ENV = Object.freeze({
  HOMEBREW_NO_AUTO_UPDATE: '1',
  HOMEBREW_NO_INSTALL_CLEANUP: '1',
  HOMEBREW_NO_ENV_HINTS: '1',
  NONINTERACTIVE: '1',
});

const invalid = message => Object.assign(new Error(message), { code: 'AGENT_HUB_INVALID' });
const conflict = message => Object.assign(new Error(message), { code: 'AGENT_HUB_CONFLICT' });

function versionFrom(output) {
  const line = String(output ?? '').split(/\r?\n/, 1)[0].trim().slice(0, 256);
  return line.split(/\s+/).at(-1);
}

export function createRtk({
  env = process.env,
  platform = process.platform,
  resolve = resolveCommandPath,
  run = createRunCommand({ platform }),
  now = Date.now,
} = {}) {
  let snapshot = ABSENT;
  let checkedAt = -Infinity;
  let pending;
  let installing = false;

  const find = name => resolve(name, { env, platform });
  const findBrew = () => platform === 'win32' ? null : find('brew');

  async function probe() {
    const [rtk, brew] = await Promise.all([find('rtk'), findBrew()]);
    const version = rtk ? await run(rtk, ['--version'], { env, timeoutMs: PROBE_TIMEOUT_MS }) : null;
    const available = version?.code === 0 && !version.timedOut;
    return Object.freeze({ available, version: available ? versionFrom(version.stdout) : '', canInstall: Boolean(brew) });
  }

  function get({ refresh = false } = {}) {
    if (pending) return pending;
    if (!refresh && now() - checkedAt < CACHE_MS) return Promise.resolve(snapshot);
    pending = probe().then(result => {
      snapshot = result;
      checkedAt = now();
      return result;
    }).finally(() => { pending = undefined; });
    return pending;
  }

  async function install() {
    if (installing) throw conflict('RTK is already being installed.');
    installing = true;
    try {
      const current = await get({ refresh: true });
      if (current.available) return current;
      const brew = current.canInstall ? await findBrew() : null;
      if (!brew) throw invalid('Install RTK for your operating system, then refresh detection.');
      const result = await run(brew, ['install', 'rtk'], { env: { ...env, ...BREW_ENV }, timeoutMs: INSTALL_TIMEOUT_MS });
      if (result.timedOut) throw invalid('The Homebrew RTK install timed out.');
      if (result.code !== 0) throw invalid('Homebrew could not install RTK. Check its installation in your terminal.');
      // A manual refresh may have started while brew was still writing files.
      await pending?.catch(() => {});
      const installed = await get({ refresh: true });
      if (!installed.available) throw invalid('Homebrew finished, but RTK could not be found afterwards.');
      return installed;
    } finally {
      installing = false;
    }
  }

  return { get, install, cached: () => snapshot };
}
