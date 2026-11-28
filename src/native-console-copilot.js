import os from 'node:os';
import path from 'node:path';
import { acpMode } from './acp-harnesses.js';
import { childEnvValue, mergeChildEnv } from './child-env.js';
import { compareVersions, createRunCommand } from './detect.js';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const MIN_VERSION = '1.0.116';
const METADATA_LIMIT = 64 * 1024;
const SETTINGS_LIMIT = 256 * 1024;

function conflict(message) {
  return Object.assign(new Error(message), { code: 'AGENT_HUB_CONFLICT' });
}

function modeConflict({ fresh, sandbox, threadId, effort }) {
  const mode = acpMode(sandbox);
  if (mode === 'full') return 'GitHub Copilot 原生终端支持只读计划和新建标准会话。';
  if (!fresh && (mode !== 'plan' || typeof threadId !== 'string' || !UUID.test(threadId))) {
    return 'GitHub Copilot 原生续接需要只读计划模式和完整会话 UUID。';
  }
  if (effort != null && effort !== 'default') return 'GitHub Copilot 原生终端使用 CLI 的默认推理强度。';
  return null;
}

export function copilotNativeConsoleScopeAllowed(options) {
  return modeConflict(options) === null;
}

export function copilotNativeConsoleArgs({ model, ...options }) {
  const error = modeConflict(options);
  if (error) throw conflict(error);
  const args = ['--no-auto-update'];
  if (acpMode(options.sandbox) === 'plan') args.push('--plan');
  if (model && model !== 'default') args.push(`--model=${model}`);
  if (!options.fresh) args.push(`--resume=${options.threadId}`);
  return args;
}

function absolutePath(value, paths) {
  return typeof value === 'string' && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value) && paths.isAbsolute(value)
    && (paths !== path.win32 || /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/?\.])/i.test(value));
}

function copilotHome({ cwd, env, platform, paths }) {
  const configured = childEnvValue(env, 'COPILOT_HOME', platform);
  if (typeof configured === 'string' && configured.length > 0) {
    if (paths.isAbsolute(configured) || (platform === 'win32' && /^[a-z]:/i.test(configured))) return configured;
    return paths.resolve(cwd, configured);
  }
  // The CLI's native pathOsHomeDir follows the platform home, not XDG settings.
  const userHome = childEnvValue(env, platform === 'win32' ? 'USERPROFILE' : 'HOME', platform);
  if (userHome) return paths.join(userHome, '.copilot');
  if (platform !== process.platform) return null;
  try { return paths.join(os.userInfo().homedir, '.copilot'); } catch { return null; }
}

function readBounded(io, file, limit) {
  if (!io.isFile(file)) return null;
  const text = io.readText(file, limit + 1);
  return typeof text === 'string' && Buffer.byteLength(text) <= limit ? text : null;
}

function yamlPath(scalar) {
  if (scalar.startsWith('"')) {
    // A double-quoted path emitted by the CLI uses ordinary JSON escaping.
    try { return JSON.parse(scalar); } catch { return null; }
  }
  if (scalar.startsWith("'")) {
    return /^'(?:[^']|'')*'$/.test(scalar) ? scalar.slice(1, -1).replaceAll("''", "'") : null;
  }
  // A plain scalar cannot contain YAML's comment or block mapping separators.
  return /[ \t]#|:(?:[ \t]|$)/.test(scalar) ? null : scalar;
}

function workspaceCwd(text, threadId) {
  if (!text) return null;
  const fields = new Map();
  let key;
  // Copilot writes a flat mapping with plain keys. Unsupported YAML (aliases,
  // merges, directives or multiline identity/cwd) cannot choose the workspace.
  for (const line of text.split(/\r?\n/)) {
    if (/^[ \t]*$/.test(line)) continue;
    if (line.startsWith(' ') && key && key !== 'id' && key !== 'cwd') continue;
    const match = /^([a-zA-Z_][a-zA-Z_0-9]*):(?:[ \t]+(.*))?$/.exec(line);
    if (!match || fields.has(match[1])) return null;
    [, key] = match;
    fields.set(key, match[2]?.replace(/[ \t]+$/, ''));
  }
  return fields.get('id') === threadId && fields.get('cwd') ? yamlPath(fields.get('cwd')) : null;
}

function verifyWorkspace({ cwd, threadId, home, paths, io }) {
  const file = paths.join(home, 'session-state', threadId, 'workspace.yaml');
  const stored = workspaceCwd(readBounded(io, file, METADATA_LIMIT), threadId);
  if (!absolutePath(stored, paths)) throw conflict('无法核对 GitHub Copilot 原生会话保存的工作区。');
  const actual = io.realPath(stored);
  if (!actual || paths.normalize(cwd) !== paths.normalize(actual)) {
    throw conflict('GitHub Copilot 原生会话保存的工作区与当前工作区不同。');
  }
}

function repositoryRoot(cwd, { paths, io }) {
  for (let dir = cwd; ; dir = paths.dirname(dir)) {
    if (io.exists(paths.join(dir, '.git'))) return dir;
    if (paths.dirname(dir) === dir) return cwd;
  }
}

function verifyFreshDefaults({ cwd, home, paths, io, sandbox }) {
  const repository = paths.join(repositoryRoot(cwd, { paths, io }), '.github', 'copilot');
  for (const file of [paths.join(home, 'settings.json'), paths.join(repository, 'settings.json'), paths.join(repository, 'settings.local.json')]) {
    if (!io.exists(file)) continue;
    const text = readBounded(io, file, SETTINGS_LIMIT);
    let settings;
    try { settings = text && JSON.parse(text.replace(/^\uFEFF/, '')); } catch { /* unreadable policy */ }
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      throw conflict('无法读取 GitHub Copilot 的原生终端审批设置。');
    }
    if ((settings.defaultPermissionMode != null && settings.defaultPermissionMode !== 'manual')
      || (acpMode(sandbox) !== 'plan' && settings.defaultMode != null && settings.defaultMode !== 'interactive')) {
      throw conflict('GitHub Copilot 标准终端使用原生手动审批。请在 Copilot 设置中选择手动审批，标准启动还需选择交互模式。');
    }
  }
}

/** Verify the interpreter/shim target and the native CLI's persisted working directory. */
export async function verifyCopilotConsole({ target, cwd, fresh, threadId, sandbox, env, platform, io,
  runCommand = createRunCommand({ platform }),
}) {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  if (!absolutePath(cwd, paths)) throw conflict('GitHub Copilot 需要可核对的本地工作区。');
  // The host PTY starts in the canonical workspace, which also anchors a relative COPILOT_HOME.
  const canonicalCwd = io.realPath(cwd);
  if (!canonicalCwd) throw conflict('GitHub Copilot 需要可核对的本地工作区。');
  const home = copilotHome({ cwd: canonicalCwd, env, platform, paths });
  if (!absolutePath(home, paths)) throw conflict('无法核对 GitHub Copilot 配置目录。');
  if (fresh) verifyFreshDefaults({ cwd: canonicalCwd, home, paths, io, sandbox });
  else verifyWorkspace({ cwd: canonicalCwd, threadId, home, paths, io });
  // The version probe never needs credentials. Keep the same exclusions as the
  // host PTY and omit the custom HTTP headers where providers may place secrets.
  const probeEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
    !/KEY|PASSWORD|SECRET|TOKEN|^DSH_|^COPILOT_PROVIDER_HEADERS$/i.test(key)));
  const result = await runCommand(target.command, [...target.args, '--no-auto-update', '--version'], {
    cwd: canonicalCwd, env: mergeChildEnv(platform, probeEnv, { COPILOT_HOME: home }), timeoutMs: 10_000, maxStdoutBytes: 8192,
  });
  const version = /^GitHub Copilot CLI v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(?:\.)?[ \t]*\r?$/m
    .exec(result.stdout)?.[1];
  if (result.code !== 0 || result.timedOut || result.stdoutTruncated || !version || compareVersions(version, MIN_VERSION) < 0) {
    throw conflict(`GitHub Copilot 原生终端需要 CLI ${MIN_VERSION} 或更新版本。`);
  }
  return { home };
}
