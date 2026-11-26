function validSlashName(value) {
  return typeof value === 'string' && Buffer.byteLength(value.replace(/^\//, '')) <= 160
    && /^\/?[\p{L}\p{N}_.:?-]+$/u.test(value);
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

/** The RPC prompt can run templates, skills, and extension commands. */
export function piPromptCommands(entries, harness) {
  const commands = new Map();
  const sources = new Set(['prompt', 'skill', 'extension', ...(harness === 'omp' ? ['file', 'custom', 'mcp_prompt'] : [])]);
  for (const entry of entries.slice(0, 512)) {
    if (!sources.has(entry?.source) || entry.userInvocable === false
      || !validSlashName(entry.name)) continue;
    const name = entry.name.replace(/^\//, '');
    if (commands.has(name)) continue;
    const description = typeof entry.description === 'string'
      ? entry.description.replace(/\s+/gu, ' ').replace(/\p{Cc}/gu, '').trim().slice(0, 1024) : '';
    commands.set(name, { name, description, skill: entry.source === 'skill' });
  }
  return [...commands.values()];
}

const CLAUDE_LOCAL_COMMANDS = new Set([
  'help', 'exit', 'quit', 'color', 'focus', 'statusline', 'reload-plugins', 'doctor', 'checkup',
  'clear', 'reset', 'new', 'model', 'permissions', 'config', 'settings', 'theme', 'resume', 'rename',
  'btw', 'copy', 'pwd', 'diff', 'console', '__remote-workflow', 'workflow-launch-exec',
]);

export const claudeMaintenanceCommands = new Set(['compact', 'status', 'context', 'usage', 'cost', 'stats', 'mcp', 'tasks']);

export function isClaudeLocalSlash(name) {
  return CLAUDE_LOCAL_COMMANDS.has(name);
}

/** The stream-invocable part of Claude's initialize or commands_changed metadata. */
export function claudePromptCommands(data, { includeMcp = false } = {}) {
  const entries = data?.commands ?? data?.slash_commands;
  if (!Array.isArray(entries)) return null;
  const terminals = new Set(CLAUDE_LOCAL_COMMANDS);
  for (const name of Array.isArray(data.terminal_slash_commands) ? data.terminal_slash_commands.slice(0, 512) : []) {
    if (validSlashName(name)) terminals.add(name.replace(/^\//, ''));
  }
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
    if (!validSlashName(primary) || terminals.has(primary.replace(/^\//, ''))) continue;
    const skill = entry.source === 'skill' || /\((?:user|project)\)$/u.test(description);
    for (const spelling of slashCommandNames([entry])) {
      const name = spelling.slice(1);
      if (!name.startsWith('mcp__') && !terminals.has(name) && !commands.has(name) && commands.size < 512) {
        commands.set(name, { name, description, skill, maintenance: claudeMaintenanceCommands.has(name) || claudeMaintenanceCommands.has(primary.replace(/^\//, '')) });
      }
    }
  }
  return [...commands.values()];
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
