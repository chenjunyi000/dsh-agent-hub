import { moodboardToolNames } from './moodboard-tools.js';
import { designReviewReadTools, designReviewToolNames } from './design-review-tools.js';
import { trackFiles, trackingTool } from './turn-file-tools.js';
import { createMcp } from './mcp.js';
import { ACP_LAUNCH } from './acp-harnesses.js';
import { progressMcpServer, progressSnapshotTool } from './visual-progress-tool.js';

const SERVER_NAME = 'agent-hub';
const READ_TOOLS = new Set([
  ...moodboardToolNames,
  ...designReviewReadTools,
  'agent_hub_agents',
  'agent_hub_models',
  'agent_hub_worker_list',
  'agent_hub_worker_read',
]);

export function supportsTurnMcp(harness) {
  return harness === 'codex' || harness === 'muse' || harness === 'pi' || harness === 'omp'
    || Object.hasOwn(ACP_LAUNCH, harness);
}

/**
 * Each CLI invocation gets its own loopback connection. Its workspace and
 * catalog are fixed by the host, and the bearer expires when the turn ends.
 */
export async function openTurnMcp({ mcp, cwd, sandbox, allowedTools, readTools = READ_TOOLS, dynamic = false, turnAgent = null, tracking = null, beginWorkerReview = null, architectScope = null, teamProfileId }) {
  if (!(mcp?.tools instanceof Map)) return null;
  const writable = ['workspace-write', 'danger-full-access'].includes(sandbox);
  const allowed = allowedTools ? new Set(allowedTools) : null;
  const registry = new Map(mcp.tools);
  if (writable && tracking) {
    registry.set(trackFiles, trackingTool(tracking.report));
    allowed?.add(trackFiles);
  }
  const catalog = [...registry.keys()].filter((name) => name !== 'agent_hub_architect_start'
    && (cwd || !moodboardToolNames.includes(name))
    && (name !== progressSnapshotTool || Boolean(writable && cwd && turnAgent?.session?.id))
    && (!designReviewToolNames.includes(name) || Boolean(cwd && turnAgent?.session?.id))
    && (!allowed || allowed.has(name)));
  const readable = new Set(readTools);
  const tools = writable ? catalog : catalog.filter((name) => readable.has(name));
  if (tools.length === 0) return null;
  const sessionTools = tools.filter(name => name === progressSnapshotTool || designReviewToolNames.includes(name));
  const progress = dynamic && sessionTools.length
    ? await openTurnMcp({ mcp, cwd, sandbox, turnAgent, readTools, allowedTools: sessionTools, teamProfileId })
    : null;
  const bridge = createMcp({
    tools: registry,
    allowedTools: tools,
    turnCwd: cwd || process.cwd(),
    turnAgent,
    beginWorkerReview,
    architectScope,
    teamProfileId,
    calls: mcp.calls,
  });
  if (dynamic) {
    const inFlight = new Set();
    return {
      required: writable,
      tools,
      ...(progress ? { ...progress, name: progressMcpServer, required: writable, tools } : {}),
      dynamicTools: catalog.filter(name => name !== progressSnapshotTool && !designReviewToolNames.includes(name)).map((name) => {
        const definition = registry.get(name);
        return {
          type: 'function', name, description: (definition.description ?? '') + (name === 'pandacode_read_moodboard_image'
            ? ' In Codex code mode, pass the final data:image/jpeg URL line of the returned value to image() for visual inspection.' : ''),
          inputSchema: definition.parameters ?? { type: 'object', properties: {} },
        };
      }),
      async call({ namespace, tool, arguments: args, callId }) {
        if (tool === progressSnapshotTool || designReviewToolNames.includes(tool)) throw new Error('Use the session MCP tool for this turn.');
        if (namespace != null) throw new Error('Invalid host tool namespace');
        if (typeof callId !== 'string' || !callId || callId.length > 256 || inFlight.has(callId)) {
          throw new Error('Invalid or repeated host tool call ID');
        }
        if (inFlight.size >= 64) throw new Error('Too many pending host tool calls');
        inFlight.add(callId);
        try {
          const reply = await bridge.serveMessage({
            id: 1, method: 'tools/call', params: { name: tool, arguments: args },
          });
          if (reply.error) throw new Error(reply.error.message);
          const output = reply.result.content[0].text;
          if (reply.result.isError) throw new Error(output);
          const photo = reply.result.content.find(item => item.type === 'image');
          if (photo) return { _pandacodeImage: { text: output, mimeType: photo.mimeType, data: photo.data } };
          try {
            return JSON.parse(output);
          } catch {
            return output;
          }
        } finally {
          inFlight.delete(callId);
        }
      },
      close() { progress?.close(); bridge.close(); },
    };
  }
  try {
    const { url, token } = await bridge.ready;
    return {
      name: SERVER_NAME,
      type: 'http',
      url,
      headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
      required: writable,
      tools,
      close: bridge.close,
    };
  } catch (error) {
    bridge.close();
    throw error;
  }
}

