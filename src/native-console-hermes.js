import { closeSync, openSync, readSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { childEnvValue } from './child-env.js';

const RECEIPT_PREFIX = 'gateway.local_policy.v1:';
const MAX_RECEIPT_BYTES = 4 * 1024 * 1024;
const MAX_ROUTING_BYTES = 64 * 1024;
const THREAD_ID = /^local-[a-f0-9]{64}$/;
const PROFILE_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const conflict = message => Object.assign(new Error(message), { code: 'AGENT_HUB_CONFLICT' });
const sha256 = value => createHash('sha256').update(value).digest('hex');

/** `session_local_mcp.py::fingerprint` of the exact ACP HTTP server descriptor. */
export function hermesEditorBridgeFingerprint(server) {
  if (server?.name !== 'agent-hub' || server.type !== 'http' || typeof server.url !== 'string'
    || !/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(server.url) || !Array.isArray(server.headers)
    || server.headers.length !== 1 || !isRecord(server.headers[0])) return null;
  const [{ name, value }] = server.headers;
  if (name !== 'Authorization' || typeof value !== 'string' || !/^Bearer [A-Za-z0-9_-]+$/.test(value)) return null;
  // ACP's HttpMcpServer model_dump(by_alias=True) adds its optional metadata fields.
  // These ASCII keys are ordered as Python json.dumps(sort_keys=True, separators=(',', ':')).
  return sha256(JSON.stringify([{ _meta: null, headers: [{ _meta: null, name, value }],
    name: 'agent-hub', type: 'http', url: server.url }]));
}

function absolute(value, paths) {
  return typeof value === 'string' && value.length <= 4096 && !/\p{Cc}/u.test(value)
    && paths.isAbsolute(value) && (paths !== path.win32 || paths.parse(value).root.length > 1);
}

function pathKey(value, paths) {
  let resolved;
  try { resolved = realpathSync.native(value); } catch { resolved = value; }
  const normalized = paths.normalize(resolved).replace(/[/\\]+$/, '');
  return paths === path.win32 ? normalized.toLowerCase() : normalized;
}

function activeProfile(root, paths) {
  try {
    const descriptor = openSync(paths.join(root, 'active_profile'), 'r');
    try {
      const bytes = Buffer.alloc(1024);
      const count = readSync(descriptor, bytes);
      if (count === bytes.length) return null;
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, count)).trim().toLowerCase() || 'default';
    } finally {
      closeSync(descriptor);
    }
  } catch (error) {
    return error?.code === 'ENOENT' ? 'default' : null;
  }
}

/** Hermes constants and CLI `_preparse_profile_flag`, without starting the gateway. */
export function resolveHermesConsoleHome({ env = process.env, platform = process.platform } = {}) {
  const windows = platform === 'win32';
  const paths = windows ? path.win32 : path.posix;
  const get = key => {
    const value = childEnvValue(env, key, platform);
    return typeof value === 'string' ? value : '';
  };
  const read = key => get(key).trim();
  const userHome = windows ? read('USERPROFILE') || (read('HOMEDRIVE') && read('HOMEPATH') ? read('HOMEDRIVE') + read('HOMEPATH') : '')
    : read('HOME');
  const localAppData = windows ? read('LOCALAPPDATA') || (userHome && paths.join(userHome, 'AppData', 'Local')) : userHome;
  const suffix = get('HERMES_DATA_DIR_SUFFIX');
  const nativeHome = absolute(localAppData, paths) ? paths.join(localAppData, (windows ? 'hermes' : '.hermes') + suffix) : null;
  const raw = read('HERMES_HOME');
  let configured = raw.replace(windows ? /%([^%]+)%|\$\{([^}]+)\}|\$([\w-]+)/g : /\$\{([^}]+)\}|\$([\w-]+)/g,
    (...args) => get(args.slice(1, -2).find(Boolean)) || args[0]);
  if (configured === '~' || /^~[/\\]/.test(configured)) {
    if (!absolute(userHome, paths)) return null;
    configured = userHome + configured.slice(1);
  }
  if (raw && (!absolute(configured, paths) || /\$\{|\$[\w-]/.test(configured)
    || (windows && /%[^%]+%/.test(configured)))) return null;
  const home = raw ? paths.normalize(configured) : nativeHome;
  if (!home) return null;
  if (raw && paths.basename(paths.dirname(raw)) === 'profiles') return home;
  const defaultKey = nativeHome && pathKey(nativeHome, paths);
  const key = pathKey(home, paths);
  const underDefault = defaultKey && (key === defaultKey || key.startsWith(defaultKey + paths.sep));
  const root = underDefault ? nativeHome : paths.basename(paths.dirname(home)) === 'profiles' ? paths.dirname(paths.dirname(home)) : home;
  const profile = activeProfile(root, paths);
  if (profile === 'default') return home;
  if (!profile || !PROFILE_NAME.test(profile)) return null;
  return paths.join(raw ? home : root, 'profiles', profile);
}

function readReceipt(home, threadId, paths) {
  let db;
  try {
    db = new DatabaseSync(paths.join(home, 'state.db'), { readOnly: true });
    db.exec('BEGIN');
    // Read only the exact owner binding. The sessions row is display metadata and can lag the policy.
    const row = db.prepare('SELECT value FROM state_meta WHERE key = ? AND length(CAST(value AS BLOB)) <= ?')
      .get(RECEIPT_PREFIX + threadId, MAX_RECEIPT_BYTES);
    const receipt = row && JSON.parse(row.value);
    if (!isRecord(receipt) || receipt.session_id !== threadId || !isRecord(receipt.policy)
      || typeof receipt.route !== 'string' || !receipt.route.startsWith('agent:')) return null;
    const route = db.prepare("SELECT entry_json FROM gateway_routing WHERE scope = '' AND session_key = ? AND length(CAST(entry_json AS BLOB)) <= ?")
      .get(receipt.route, MAX_ROUTING_BYTES);
    const entry = route && JSON.parse(route.entry_json);
    if (!isRecord(entry) || entry.session_key !== receipt.route || entry.origin?.platform !== 'local'
      || entry.origin?.chat_type !== 'dm' || entry.origin?.chat_id !== threadId) return null;
    return { receipt, request: JSON.parse(receipt.policy.request_json), config: JSON.parse(receipt.policy.config_json),
      terminal: JSON.parse(receipt.policy.terminal_json) };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

function sameEffort(agent, pins, selected) {
  if (!selected || selected === 'default') return true;
  if (pins?.reasoning === false || Object.keys(agent?.reasoning_overrides ?? {}).length > 0) return false;
  const saved = agent?.reasoning_effort;
  if (saved === false || ['false', 'disabled', 'none'].includes(saved) || saved?.enabled === false) return selected === 'none';
  return selected === (typeof saved === 'string' ? saved.toLowerCase() : saved?.effort);
}

function editorMcpOwner(receipt, threadId, editorMcpFingerprint) {
  const raw = receipt.policy.editor_mcp_json;
  if (raw == null) return false;
  let manifest;
  try { manifest = JSON.parse(raw); } catch { return null; }
  const scope = `editor-session:${sha256(`${receipt.profile_id}:${threadId}`)}`;
  const name = `editor_agent_hub_${sha256(`${scope}:0`).slice(0, 8)}`;
  if (!isRecord(manifest) || manifest.scope !== scope || !/^[a-f0-9]{64}$/.test(manifest.fingerprint)
    || !isRecord(manifest.names) || !isRecord(manifest.schemas)
    || !Array.isArray(receipt.policy.toolsets)) return null;
  const names = Object.keys(manifest.names);
  if (manifest.fingerprint !== editorMcpFingerprint || names.length !== 1 || manifest.names['0'] !== name
    || !receipt.policy.toolsets.includes(`mcp-${name}`) || !Object.keys(manifest.schemas).length
    || Object.keys(manifest.schemas).some(tool => !tool.startsWith(`mcp__${name}__`))) return null;
  return true;
}

/** Validate a local PTY launch without requiring an existing Hermes session or database. */
export function verifyFreshHermesConsole({ sandbox, cwd, env, platform = process.platform } = {}) {
  if (sandbox !== 'danger-full-access') throw conflict('Hermes 原生终端仅支持完全访问。请在主对话中使用其他权限模式。');
  const paths = platform === 'win32' ? path.win32 : path.posix;
  if (!absolute(cwd, paths)) throw conflict('Hermes 原生终端需要本机工作区的绝对路径。');
  for (const name of ['HERMES_TUI_GATEWAY_URL', 'HERMES_TUI_SIDECAR_URL']) {
    const value = childEnvValue(env ?? process.env, name, platform);
    if (typeof value === 'string' && value.trim()) {
      throw conflict('此 Hermes 连接指定了外部终端网关，无法核对本机会话策略。请在主对话中继续。');
    }
  }
  const home = resolveHermesConsoleHome({ env, platform });
  if (!absolute(home, paths)) throw conflict('无法确认当前 Hermes 配置目录。请核对连接后重试。');
  return { home: paths.normalize(home) };
}

/** Check the binding stored by `commit_local_session` and projected by `local_session_info`. */
export async function verifyHermesConsolePolicy({ threadId, cwd, model, effort, sandbox, env, platform = process.platform,
  editorMcpFingerprint } = {}) {
  const { home } = verifyFreshHermesConsole({ sandbox, cwd, env, platform });
  if (typeof threadId !== 'string' || !THREAD_ID.test(threadId)) {
    throw conflict('此 Hermes 会话没有可验证的本机网关记录。请在主对话中继续。');
  }
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const saved = readReceipt(home, threadId, paths);
  if (!saved || !absolute(saved.receipt.profile_id, paths) || pathKey(saved.receipt.profile_id, paths) !== pathKey(home, paths)
    || !isRecord(saved.request) || !isRecord(saved.config) || !isRecord(saved.terminal)) {
    throw conflict('无法读取当前 Hermes 配置中的原生会话策略。请核对连接后，在主对话中继续。');
  }
  const { receipt: { policy }, request, config, terminal } = saved;
  if (policy.platform !== 'acp' || !['acp', 'local'].includes(policy.source) || request.source !== 'acp'
    || request.yolo !== true) {
    throw conflict('Hermes 原生会话未保存完全访问对应的审批设置。请使用完全访问在主对话中完成一轮再重试。');
  }
  if (!absolute(policy.cwd, paths) || !absolute(terminal.TERMINAL_CWD, paths)
    || terminal.TERMINAL_ENV !== 'local' || pathKey(policy.cwd, paths) !== pathKey(cwd, paths)
    || pathKey(terminal.TERMINAL_CWD, paths) !== pathKey(cwd, paths)) {
    throw conflict('当前工作区与 Hermes 原生会话的本机工作区不一致。请回到原工作区或在主对话中继续。');
  }
  if (request.follow_profile_config === true || config.follow_adopted === true) {
    throw conflict('此 Hermes 会话的模型随配置变化，无法核对固定策略。请在主对话中继续。');
  }
  const provider = typeof config.model?.provider === 'string' ? config.model.provider.trim().toLowerCase() : '';
  if (typeof policy.model !== 'string' || !policy.model.trim()
    || (model && model !== 'default' && model !== policy.model && (!provider || model !== `${provider}:${policy.model}`))) {
    throw conflict('当前模型与 Hermes 原生会话保存的模型不一致。请选择原模型，或先在主对话中完成一轮。');
  }
  if (!sameEffort(config.agent, config.session_pins, effort)) {
    throw conflict('当前推理强度与 Hermes 原生会话保存的配置不一致。请在主对话中确认设置后再试。');
  }
  const hasEditorMcp = editorMcpOwner(saved.receipt, threadId, editorMcpFingerprint);
  if (hasEditorMcp === null) throw conflict('Hermes 原生会话使用了无法核对归属的编辑器工具。请在主对话中继续。');
  return { home, hasEditorMcp };
}
