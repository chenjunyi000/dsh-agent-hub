/**
 * The hub's MCP server as a Claude Code argv.
 *
 * Team turns use the per-turn HTTP config from PandaCode's
 * `providers/mcp_host.rs::claude_config`. The shared stdio configuration is
 * kept for standalone compatibility callers.
 */
import fs from 'node:fs';
import path from 'node:path';

/** The tool an external lead must never call: it would start another lead. */
const EXCLUDED_TOOLS = Object.freeze(['agent_hub_architect_start']);

/**
 * hubMcpAttach({ mcp, bridgePath, configFile }) -> { configFile, extraArgs, tools }
 *
 * `mcp` is the running server (`{ file, tools }`), `bridgePath` the stdio
 * bridge and `configFile` where the Claude-shaped config is written (0600,
 * beside `state.json`). `extraArgs` is appended to the CLI's argv and names
 * every hub tool as allowed, so a lead dispatches without a permission prompt.
 * Throws when the config cannot be written; the caller decides what that means.
 */
export function hubMcpAttach({ mcp, bridgePath, configFile }) {
  if (!mcp || typeof mcp.file !== 'string' || mcp.file.length === 0) {
    throw new Error('the agent-hub MCP server is not ready');
  }
  const tools = [...mcp.tools.values()]
    .filter((tool) => !EXCLUDED_TOOLS.includes(tool.name))
    .map((tool) => tool.name);
  const config = {
    mcpServers: {
      'agent-hub': {
        command: process.execPath,
        args: [bridgePath],
        env: { DSH_AGENT_HUB_MCP_FILE: mcp.file },
      },
    },
  };
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify(config, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(configFile, 0o600);
  } catch {
    // Windows keeps the file inheritable; the directory is the user's own.
  }
  return claudeMcpArgs(configFile, 'agent-hub', tools);
}

function claudeMcpArgs(configFile, serverName, names) {
  const tools = names.map((name) => `mcp__${serverName}__${name}`);
  const extraArgs = ['--mcp-config', configFile, '--strict-mcp-config'];
  if (tools.length > 0) extraArgs.push('--allowedTools', ...tools);
  return { configFile, extraArgs, tools };
}

export async function attachClaudeTurnMcp(server, configFile) {
  const headers = Object.fromEntries(server.headers.map(({ name, value }) => [name, value]));
  const config = { mcpServers: { [server.name]: { type: 'http', url: server.url, headers } } };
  await fs.promises.writeFile(configFile, JSON.stringify(config), { mode: 0o600, flag: 'wx' });
  return claudeMcpArgs(configFile, server.name, server.tools);
}

export default hubMcpAttach;
