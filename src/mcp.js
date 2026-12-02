/**
 * A small local MCP server exposing the same tools to external CLI
 * architects. The server binds 127.0.0.1 on a random port, requires a random
 * bearer token, and writes a 0600 discovery file for bin/agent-hub-mcp.mjs.
 *
 * MCP is JSON-RPC over HTTP here (one request per message); the stdio bridge
 * turns Claude/Codex's line-delimited stdio protocol into these POSTs.
 *
 * The host runs two instances over the same tool map: the architect's (every
 * tool except `agent_hub_architect_start`) and the workers' (only
 * `WORKER_ALLOWED_TOOLS`, `workerMcpConfig()` is its client config). One instance
 * per caller scope keeps the refusals honest: a worker's bridge cannot even list
 * the architect/routing/update tools it must not call.
 */
import { moodboardImage, moodboardToolNames } from './moodboard-tools.js';
import { progressSnapshotTool } from './visual-progress-tool.js';
import { designReviewToolNames } from './design-review-tools.js';
import { VERSION } from './version.js';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const PROTOCOL_VERSION = '2024-11-05';
const MAX_BODY = 2 * 1024 * 1024;

/**
 * The discovery catalog for legacy worker-manager overrides. The built-in
 * manager selects its catalog and binds the active worker identity per run.
 */
export const WORKER_ALLOWED_TOOLS = Object.freeze([
  'agent_hub_run',
  'agent_hub_run_parallel',
  'agent_hub_subagents',
  'agent_hub_worker_start',
  'agent_hub_worker_list',
  'agent_hub_worker_read',
  'agent_hub_worker_cancel',
  'agent_hub_checkpoint_worker',
  'agent_hub_team_notes',
  'agent_hub_team_messages',
  'agent_hub_team_directory',
  'agent_hub_tasks',
]);

/** The `--allowedTools` spelling of one tool on the given MCP server. */
export function mcpToolName(name, server = 'agent-hub') {
  return `mcp__${server}__${name}`;
}

/**
 * workerMcpConfig({ file, bridgePath }) → the Claude-shaped MCP config a worker
 * gets, matching the one architect.js writes for itself:
 * `command: process.execPath`, `args: [bin/agent-hub-mcp.mjs]`, and
 * `DSH_AGENT_HUB_MCP_FILE` pointing at the bridge's discovery file. The
 * top-level `allowedTools` list is the scoped subset above.
 *
 * `file` must be the *worker* server's discovery file: that server serves only
 * `allowedTools`, so the list and the server agree. Throws on a missing input
 * (the caller degrades to "no mcp" itself).
 */
export function workerMcpConfig({ file, bridgePath, execPath = process.execPath, server = 'agent-hub', allowedTools = WORKER_ALLOWED_TOOLS } = {}) {
  if (typeof file !== 'string' || file.trim().length === 0) throw new Error('workerMcpConfig requires the MCP discovery file');
  if (typeof bridgePath !== 'string' || bridgePath.trim().length === 0) throw new Error('workerMcpConfig requires the bridge path');
  const toolNames = [...allowedTools].map((name) => mcpToolName(name, server));
  return {
    mcpServers: {
      [server]: {
        command: execPath,
        args: [bridgePath],
        env: { DSH_AGENT_HUB_MCP_FILE: file },
      },
    },
    allowedTools: toolNames,
  };
}

function send(res, status, value) {
  const text = value === undefined ? '' : JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  res.end(text);
}

function error(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

function toolList(tools, exclude = [], allowed = null) {
  const skip = new Set(exclude);
  return [...tools.values()]
    .filter((tool) => !skip.has(tool.name) && (!allowed || allowed.has(tool.name)))
    .map((tool) => ({
      name: tool.name,
      description: tool.description ?? '',
      inputSchema: tool.parameters ?? { type: 'object', properties: {} },
      ...(tool.annotations ? { annotations: tool.annotations } : {}),
    }));
}

async function callTool(tools, name, args, cwd, context) {
  const tool = tools.get(name);
  if (!tool) return { isError: true, text: `unknown tool ${name}` };
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { isError: true, text: 'arguments must be an object' };
  }
  try {
    const exec = {
      agent: { session: { header: { cwd: typeof cwd === 'string' && cwd.length > 0 ? cwd : process.cwd() } } },
      ...(context?.agent ? { reviewAgent: context.agent } : {}),
      ...(context?.signal ? { signal: context.signal } : {}),
      ...(context?.beginWorkerReview ? { beginWorkerReview: context.beginWorkerReview } : {}),
      ...(context?.architectScope ? { architectScope: context.architectScope } : {}),
      ...(context?.teamProfileId !== undefined ? { teamProfileId: context.teamProfileId } : {}),
    };
    const value = await tool.execute(args, exec);
    const photo = name === 'pandacode_read_moodboard_image' ? moodboardImage(value) : null;
    if (photo) return { isError: false, text: photo.text, content: [{ type: 'text', text: photo.text },
      { type: 'image', mimeType: photo.mimeType, data: photo.data }] };
    const text = typeof value === 'string' ? value : JSON.stringify(value ?? null);
    let isError = false;
    try {
      const parsed = JSON.parse(text);
      isError = parsed?.ok === false;
    } catch {
      // Text is still valid MCP content.
    }
    return { isError, text };
  } catch (failure) {
    return { isError: true, text: failure?.message ?? String(failure) };
  }
}

function summarize(value, limit) {
  try {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    return text.length > limit ? `${text.slice(0, limit)}…` : text;
  } catch {
    return '';
  }
}

async function dispatch(message, tools, exclude, calls, allowed = null, context = null) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return error(null, -32600, 'invalid request');
  }
  const { id, method, params } = message;
  const notification = id === undefined || id === null;
  if (notification && (!method || String(method).startsWith('notifications/'))) return null;
  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'dsh-agent-deck', version: VERSION },
      },
    };
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  const hidden = context?.cwd ? [...exclude] : [...exclude, ...moodboardToolNames];
  const sessionTools = [progressSnapshotTool, ...designReviewToolNames];
  if (!context?.agent?.session?.id) hidden.push(...sessionTools);
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: toolList(tools, hidden, allowed) } };
  if (method === 'tools/call') {
    if (typeof params?.name !== 'string') return error(id, -32602, 'tool name is required');
    // A scoped caller asking for a tool outside its list gets a short JSON-RPC
    // error; the server keeps serving the tools it does expose.
    if ((allowed && !allowed.has(params.name))
      || (sessionTools.includes(params.name) && !context?.agent?.session?.id)
      || (!context?.cwd && moodboardToolNames.includes(params.name))) {
      return error(id, -32602, `tool not allowed: ${params.name}`);
    }
    if (context?.signal.aborted) return error(id, -32603, 'The tool connection has closed');
    const startedAt = Date.now();
    const result = await callTool(tools, params.name, params.arguments, context ? context.cwd : params.cwd, context);
    if (Array.isArray(calls)) {
      calls.push({
        tool: params.name,
        args: summarize(params.arguments ?? {}, 600),
        ok: !result.isError,
        durationMs: Date.now() - startedAt,
        at: startedAt,
        result: summarize(result.text, 1200),
      });
      if (calls.length > 100) calls.splice(0, calls.length - 100);
    }
    return {
      jsonrpc: '2.0',
      id,
      result: { content: result.content ?? [{ type: 'text', text: result.text }], isError: result.isError },
    };
  }
  if (method === 'resources/list') return { jsonrpc: '2.0', id, result: { resources: [] } };
  if (method === 'prompts/list') return { jsonrpc: '2.0', id, result: { prompts: [] } };
  if (method === 'shutdown') return { jsonrpc: '2.0', id, result: null };
  return error(id, -32601, `method not found: ${method}`);
}

/**
 * createMcp({ tools: Map, file, exclude?, token?, allowedTools? }) → { ready,
 * info, tools, scopedTools, allowedTools, serveMessage, close }.
 *
 * `allowedTools` scopes the server to a subset of the registered map: an empty
 * or absent list serves everything (minus `exclude`), a non-empty list serves
 * exactly those names. One server instance = one caller scope, so the worker
 * bridge is a second instance with its own discovery file and token.
 */
export function createMcp({
  tools,
  file,
  exclude = ['agent_hub_architect_start'],
  token = randomBytes(24).toString('hex'),
  allowedTools = null,
  turnCwd = null,
  turnAgent = null,
  beginWorkerReview = null,
  architectScope = null,
  teamProfileId,
  calls = [],
} = {}) {
  if (!(tools instanceof Map)) throw new Error('createMcp requires a tool Map');
  const allowed = Array.isArray(allowedTools) && allowedTools.length > 0
    ? new Set(allowedTools.filter((name) => typeof name === 'string' && name.length > 0))
    : null;
  const scopedTools = () => (allowed
    ? new Map([...tools].filter(([name]) => allowed.has(name)))
    : tools);
  const infoFile = file ? path.resolve(file) : null;
  const lifetime = new AbortController();
  const context = turnCwd === null ? null : { cwd: turnCwd, agent: turnAgent, beginWorkerReview, architectScope, teamProfileId, signal: lifetime.signal };
  let server = null;
  let info = null;
  let closed = false;
  const respond = (message) => dispatch(message, tools, exclude, calls, allowed, context);

  async function handle(req, res) {
    if ((!context && req.method !== 'POST') || !req.url?.split('?')[0].endsWith('/mcp')) {
      send(res, 404, { error: 'not found' });
      return;
    }
    const auth = context
      ? req.headers.authorization === `Bearer ${token}` ? token : null
      : req.headers['x-agent-hub-token'];
    if (auth !== token) {
      send(res, 401, { error: 'invalid token' });
      return;
    }
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST');
      send(res, context ? 405 : 404, { error: 'method not allowed' });
      return;
    }
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > MAX_BODY) {
        send(res, 413, { error: 'request too large' });
        return;
      }
    }
    let message;
    try {
      message = JSON.parse(body);
    } catch {
      send(res, 400, error(null, -32700, 'parse error'));
      return;
    }
    if (Array.isArray(message)) {
      const responses = (await Promise.all(message.map(respond))).filter(Boolean);
      if (responses.length === 0) {
        res.writeHead(context ? 202 : 204);
        res.end();
      } else {
        send(res, 200, responses);
      }
      return;
    }
    try {
      const response = await respond(message);
      if (!response) {
        res.writeHead(context ? 202 : 204);
        res.end();
      } else {
        send(res, 200, response);
      }
    } catch (failure) {
      send(res, 500, error(message?.id, -32603, failure?.message ?? String(failure)));
    }
  }

  let readyPromise = null;
  function ensureStarted() {
    if (readyPromise) return readyPromise;
    readyPromise = new Promise((resolve, reject) => {
      server = http.createServer((req, res) => {
        handle(req, res).catch((failure) => {
          if (!res.headersSent) send(res, 500, error(null, -32603, failure?.message ?? String(failure)));
        });
      });
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        info = {
          url: `http://127.0.0.1:${address.port}/mcp`,
          token,
          pid: process.pid,
          startedAt: Date.now(),
        };
        if (infoFile) {
          try {
            fs.mkdirSync(path.dirname(infoFile), { recursive: true });
            fs.writeFileSync(infoFile, JSON.stringify(info, null, 2), { mode: 0o600 });
            try { fs.chmodSync(infoFile, 0o600); } catch { /* Windows */ }
          } catch (failure) {
            reject(failure);
            return;
          }
        }
        resolve(info);
      });
    });
    return readyPromise;
  }

  async function serveMessage(message) {
    return respond(message);
  }

  function close() {
    if (closed) return;
    closed = true;
    lifetime.abort();
    try { server?.close(); } catch { /* ignore */ }
    if (context) server?.closeAllConnections();
    if (infoFile) {
      try { fs.rmSync(infoFile, { force: true }); } catch { /* ignore */ }
    }
  }

  return {
    ensureStarted,
    get ready() { return ensureStarted(); },
    file: infoFile,
    tools,
    /** The subset this instance serves; the full map when unscoped. */
    get scopedTools() { return scopedTools(); },
    get allowedTools() { return allowed ? [...allowed] : null; },
    calls,
    token,
    get info() { return info; },
    serveMessage,
    close,
  };
}
