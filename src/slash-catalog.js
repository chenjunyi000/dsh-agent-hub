function validSlashName(value) {
  return typeof value === 'string' && Buffer.byteLength(value.replace(/^\//, '')) <= 160
    && /^\/?[\p{L}\p{N}_.:?-]+$/u.test(value);
}

/**
 * The command a prompt opens with: `/name` plus its arguments, or null.
 *
 * A slash path (`/Users/me/src`) and ordinary prose are not commands. The
 * separator between the name and the arguments is normalized to one space
 * (Kimi Code's ACP dispatcher needs a literal space), while the name and every
 * argument character stay as typed. Callers that dispatch through a CLI's own
 * slash channel use `line` verbatim instead of rebuilding the text.
 */
export function parseSlashCommand(value) {
  if (typeof value !== 'string') return null;
  const match = /^\s*\/([\p{L}\p{N}_.:?-]+)(?:\s+([\s\S]*))?$/u.exec(value);
  if (match === null) return null;
  const name = match[1];
  const args = match[2] ?? '';
  return { name, args, line: `/${name}${args ? ' ' + args : ''}` };
}

/** Names and user-invocable aliases from an installed CLI catalog. */
export function slashCommandNames(entries, hidden = []) {
  const names = new Set();
  for (const entry of entries.slice(0, 512)) {
    if (entry?.userInvocable === false) continue;
    const name = typeof entry === 'string' ? entry : entry?.name;
    if (!validSlashName(name) || hidden.includes(name)) continue;
    const aliases = Array.isArray(entry?.aliases) ? entry.aliases.slice(0, 16).filter(validSlashName) : [];
    for (const value of [name, ...aliases]) {
      if (names.size < 512) names.add('/' + value.replace(/^\//, ''));
    }
  }
  return [...names];
}

/**
 * The RPC prompt can run templates, skills, and extension commands; omp also
 * runs the builtin commands its own menu offers (`/model`), the files, custom
 * commands and MCP prompts it publishes, and every user-invocable alias as a
 * spelling of its own. Pi publishes builtins too, but its completion menu
 * stays on its prompt/skill/extension entries and primary spellings.
 *
 * Each source entry is read once and each resulting name once: the first row
 * wins, aliases of a later duplicate do not replace it, and the menu holds at
 * most 512 rows however many aliases the catalogue carries.
 */
export function piPromptCommands(entries, harness) {
  const commands = new Map();
  const omp = harness === 'omp';
  const sources = new Set(['prompt', 'skill', 'extension', ...(omp ? ['builtin', 'file', 'custom', 'mcp_prompt'] : [])]);
  for (const entry of entries.slice(0, 512)) {
    if (!sources.has(entry?.source) || entry.userInvocable === false
      || !validSlashName(entry.name)) continue;
    const primary = entry.name.replace(/^\//, '');
    const description = typeof entry.description === 'string'
      ? entry.description.replace(/\s+/gu, ' ').replace(/\p{Cc}/gu, '').trim().slice(0, 1024) : '';
    const skill = entry.source === 'skill';
    const aliases = omp && Array.isArray(entry.aliases)
      ? entry.aliases.slice(0, 16).filter(validSlashName).map(alias => alias.replace(/^\//, '')) : [];
    for (const name of [primary, ...aliases]) {
      if (commands.size >= 512) break;
      if (!commands.has(name)) commands.set(name, { name, description, skill });
    }
  }
  return [...commands.values()];
}

const CLAUDE_LOCAL_COMMANDS = new Set([
  'help', 'exit', 'quit', 'color', 'focus', 'statusline', 'reload-plugins', 'doctor', 'checkup',
  'clear', 'reset', 'new', 'model', 'permissions', 'config', 'settings', 'theme', 'resume', 'rename',
  'btw', 'copy', 'pwd', 'diff', 'console', '__remote-workflow', 'workflow-launch-exec',
]);
// Claude's initialize metadata may omit terminal orientation for these builtins.
const CLAUDE_TERMINAL_BUILTINS = ['help', 'exit', 'quit', 'color', 'statusline', 'reload-plugins', 'doctor', 'checkup'];

export const claudeMaintenanceCommands = new Set(['compact', 'status', 'context', 'usage', 'cost', 'stats', 'mcp', 'tasks']);

export function isClaudeLocalSlash(name) {
  return CLAUDE_LOCAL_COMMANDS.has(name);
}

function validConsoleName(name) {
  return /^(?:[\p{L}\p{N}_:.-]+|\?)$/u.test(name);
}

export function claudeTerminalSlashNames(data) {
  if (!Array.isArray(data?.terminal_slash_commands)) return undefined;
  return data.terminal_slash_commands.slice(0, 512).filter(validSlashName).map(name => name.replace(/^\//, ''));
}

function claudeTerminalSpellings(entries, data, harness) {
  const primaryTerminals = new Set(harness === 'claude' ? CLAUDE_TERMINAL_BUILTINS : []);
  for (const name of claudeTerminalSlashNames(data) ?? []) primaryTerminals.add(name);
  const terminals = new Set(primaryTerminals);
  for (const entry of entries.slice(0, 512)) {
    const primary = typeof entry === 'string' ? entry : entry?.name;
    if (!validSlashName(primary) || !primaryTerminals.has(primary.replace(/^\//, ''))) continue;
    for (const spelling of slashCommandNames([entry])) terminals.add(spelling.slice(1));
  }
  return terminals;
}

/** Recipe preflight uses the CLI's names, excluding entries that require a TUI. */
export function claudeRecipeCommandNames(data, { harness = 'claude' } = {}) {
  const entries = data?.commands ?? data?.slash_commands;
  if (!Array.isArray(entries)) return null;
  const terminals = claudeTerminalSpellings(entries, data, harness);
  const filtered = entries.slice(0, 512).map(entry => {
    const primary = typeof entry === 'string' ? entry : entry?.name;
    if (typeof primary === 'string' && terminals.has(primary.replace(/^\//, ''))) return null;
    if (!Array.isArray(entry?.aliases)) return entry;
    const aliases = entry.aliases.slice(0, 16).filter(alias => validSlashName(alias) && !terminals.has(alias.replace(/^\//, '')));
    return { ...entry, aliases };
  });
  return slashCommandNames(filtered);
}

/** Claude's stream-invocable commands, with optional entries for its interactive terminal. */
export function claudePromptCommands(data, { includeMcp = false, includeTerminal = false, harness = 'claude' } = {}) {
  const entries = data?.commands ?? data?.slash_commands;
  if (!Array.isArray(entries)) return null;
  const terminals = claudeTerminalSpellings(entries, data, harness);
  const commands = new Map();
  const mcpOrigins = new Map();
  const ambiguous = new Set();
  for (const entry of entries.slice(0, 512)) {
    const primary = typeof entry === 'string' ? entry : entry?.name;
    if (typeof primary !== 'string' || entry?.userInvocable === false) continue;
    const description = typeof entry.description === 'string'
      ? entry.description.replace(/\s+/gu, ' ').replace(/\p{Cc}/gu, '').trim().slice(0, 600) : '';
    const decorated = /^\/?([A-Za-z0-9_.-]+):([A-Za-z0-9_.-]+) \(MCP\)$/u.exec(primary);
    const canonical = /^\/?mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_.-]+$/u.test(primary);
    if (decorated || canonical) {
      if (!includeMcp) continue;
      const name = decorated ? `mcp__${decorated[1].replaceAll('.', '_')}__${decorated[2]}` : primary.replace(/^\//, '');
      if (!validSlashName(name) || terminals.has(name) || ambiguous.has(name)) continue;
      const origin = decorated?.[0].replace(/^\//, '');
      if (origin && mcpOrigins.has(name) && mcpOrigins.get(name) !== origin) {
        ambiguous.add(name);
        commands.delete(name);
        continue;
      }
      if (origin) mcpOrigins.set(name, origin);
      if (commands.size < 512 && (origin || !commands.has(name))) commands.set(name, { name, description, skill: false, mcpPrompt: true });
      continue;
    }
    if (!validSlashName(primary)) continue;
    const primaryName = primary.replace(/^\//, '');
    const localPrimary = CLAUDE_LOCAL_COMMANDS.has(primaryName);
    const skill = entry.source === 'skill' || /\((?:user|project)\)$/u.test(description);
    for (const spelling of slashCommandNames([entry])) {
      const name = spelling.slice(1);
      if (name.startsWith('mcp__') || commands.has(name) || commands.size >= 512) continue;
      if (terminals.has(name)) {
        if (includeTerminal && validConsoleName(name)) commands.set(name, { name, description, terminalOnly: true });
      } else if (!localPrimary && !CLAUDE_LOCAL_COMMANDS.has(name)) {
        commands.set(name, { name, description, skill, maintenance: claudeMaintenanceCommands.has(name) || claudeMaintenanceCommands.has(primaryName) });
      }
    }
  }
  return [...commands.values()];
}

// PandaCode slash_commands/kimi.rs::terminal_commands, the interactive registry.
const KIMI_CONSOLE_COMMANDS = [
  ['yolo', '切换 YOLO 权限模式'], ['yes', '切换 YOLO 权限模式'], ['auto', '切换自动批准模式'],
  ['permission', '选择权限模式'], ['settings', '打开终端设置'], ['config', '打开终端设置'],
  ['plan', '切换计划模式'], ['swarm', '切换群组模式或派发任务'], ['model', '选择模型'],
  ['effort', '选择推理强度'], ['thinking', '选择推理强度'], ['provider', '管理提供方'], ['providers', '管理提供方'],
  ['btw', '向分支智能体提问'], ['help', '查看命令与快捷键'], ['h', '查看命令与快捷键'], ['?', '查看命令与快捷键'],
  ['new', '创建新会话'], ['clear', '创建新会话'], ['sessions', '浏览和恢复会话'], ['resume', '浏览和恢复会话'],
  ['tasks', '浏览后台任务'], ['task', '浏览后台任务'], ['mcp', '查看 MCP 服务器状态'], ['plugins', '管理插件'],
  ['add-dir', '添加或查看工作目录'], ['experiments', '管理实验性功能'], ['experimental', '管理实验性功能'],
  ['reload', '重新加载会话与配置'], ['reload-tui', '重新加载终端设置'], ['compact', '压缩对话上下文'],
  ['goal', '管理会话目标'], ['init', '分析项目并生成 AGENTS.md'], ['fork', '派生当前会话'],
  ['title', '查看或修改会话标题'], ['rename', '查看或修改会话标题'], ['usage', '查看上下文、用量和额度'],
  ['status', '查看会话与运行状态'], ['feedback', '发送使用反馈'], ['undo', '撤回最后一条提示'],
  ['editor', '设置外部编辑器'], ['theme', '设置终端主题'], ['logout', '退出已配置的提供方'],
  ['disconnect', '退出已配置的提供方'], ['login', '登录提供方'], ['export-md', '导出会话 Markdown'],
  ['export', '导出会话 Markdown'], ['export-debug-zip', '导出调试 ZIP'], ['web', '在网页打开会话并退出终端'],
  ['exit', '退出终端'], ['quit', '退出终端'], ['q', '退出终端'], ['version', '查看版本信息'],
];

/** Terminal-only fallbacks. The authoritative ACP names and aliases take priority. */
export function kimiConsoleCommands(promptCatalog) {
  const native = new Set((promptCatalog ?? []).map(row => row.name.toLowerCase()));
  return KIMI_CONSOLE_COMMANDS.filter(([name]) => !native.has(name))
    .map(([name, description]) => ({ name, description, terminalOnly: true }));
}

const ACP_DESKTOP_COMMANDS = new Set([
  'new', 'model', 'permissions', 'settings', 'theme', 'resume', 'rename', 'btw', 'copy', 'pwd', 'diff', 'console', 'resume-claude', 'resume-codex',
]);
const COPILOT_ACP_COMMANDS = new Set(['compact', 'context', 'usage']);
const COPILOT_PERMISSION_COMMANDS = new Set(['allow-all', 'permissions', 'autopilot', 'add-dir', 'sandbox', 'reset-allowed-tools']);
const GROK_ACP_COMMANDS = new Set(['compact', 'context', 'session-info']);
const HERMES_LOCAL_COMMANDS = new Set(['help', 'tools', 'context', 'usage', 'status', 'version']);
const ACP_MAINTENANCE = new Set(['compact', 'status', 'context', 'usage', 'cost', 'mcp', 'tasks', 'help']);

export function isAcpPermissionCommand(harness, text) {
  if (harness !== 'github-copilot' && harness !== 'grok') return false;
  const command = /^\s*\/([^\s]+)(?=\s|$)/u.exec(text)?.[1];
  return harness === 'grok' ? command?.toLowerCase() === 'always-approve' : COPILOT_PERMISSION_COMMANDS.has(command?.toLowerCase());
}

export function isAcpReadOnlyDiagnostic(harness, name) {
  if (harness === 'hermes') return HERMES_LOCAL_COMMANDS.has(name);
  return harness === 'grok' && (name === 'context' || name === 'session-info');
}

/** Commands that can be dispatched from a conversation through the ACP prompt. */
export function acpPromptCommands(entries, hidden, harness) {
  const commands = new Map();
  for (const entry of entries.slice(0, 512)) {
    const primary = typeof entry === 'string' ? entry : entry?.name;
    if (!validSlashName(primary)) continue;
    const primaryName = primary.replace(/^\//, '');
    if (ACP_DESKTOP_COMMANDS.has(primaryName) || hidden?.includes(primaryName)) continue;
    // Copilot's catalogue also lists desktop/terminal actions with side effects.
    const copilotSkill = harness === 'github-copilot' && entry?.input?.hint === 'instructions for the skill';
    if (harness === 'github-copilot' && !copilotSkill && !COPILOT_ACP_COMMANDS.has(primaryName)) continue;
    const grokSkill = harness === 'grok' && validSlashName(entry?._meta?.bareName) && validSlashName(entry?._meta?.qualifiedName);
    if (harness === 'grok' && !grokSkill && !GROK_ACP_COMMANDS.has(primaryName)) continue;
    if (harness === 'hermes' && !HERMES_LOCAL_COMMANDS.has(primaryName) && primaryName !== 'compress') continue;
    const description = typeof entry.description === 'string'
      ? entry.description.replace(/\s+/gu, ' ').replace(/\p{Cc}/gu, '').trim().slice(0, 600) : '';
    for (const spelling of slashCommandNames([entry], hidden)) {
      const name = spelling.slice(1);
      if (!ACP_DESKTOP_COMMANDS.has(name) && !hidden?.includes(name) && !commands.has(name) && commands.size < 512
        && !isAcpPermissionCommand(harness, spelling)) {
        commands.set(name, { name, description, skill: copilotSkill || grokSkill || name.startsWith('skill:'),
          ...(harness === 'antigravity' && (ACP_MAINTENANCE.has(primaryName) || ACP_MAINTENANCE.has(name)) ? { maintenance: true } : {}) });
      }
    }
  }
  return [...commands.values()];
}

/** Muse calls the skill by selector, which also names its slash suggestion. */
export function museSkillCommands(skills) {
  const commands = new Map();
  for (const item of skills.slice(0, 512)) {
    if (item?.userInvocable === false || !validSlashName(item?.selector)) continue;
    const name = item.selector.replace(/^\//, '');
    if (commands.has(name)) continue;
    const description = typeof item.description === 'string'
      ? item.description.replace(/\s+/gu, ' ').replace(/\p{Cc}/gu, '').trim().slice(0, 600) : '';
    commands.set(name, { name, description, skill: true });
  }
  return [...commands.values()];
}
