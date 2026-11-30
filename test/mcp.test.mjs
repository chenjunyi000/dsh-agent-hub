import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMcp, mcpToolName, workerMcpConfig, WORKER_ALLOWED_TOOLS } from '../src/mcp.js';
import { createArchitect } from '../src/architect.js';
import { createStore } from '../src/store.js';

function fakeTools() {
  return new Map([
    ['agent_hub_agents', {
      name: 'agent_hub_agents',
      description: 'list agents',
      parameters: { type: 'object', properties: {} },
      async execute(args, exec) {
        return JSON.stringify({ ok: true, args, cwd: exec?.agent?.session?.header?.cwd });
      },
    }],
    ['agent_hub_fail', {
      name: 'agent_hub_fail',
      description: 'fails',
      parameters: { type: 'object', properties: {} },
      async execute() { return JSON.stringify({ ok: false, error: 'nope' }); },
    }],
    ['agent_hub_architect_start', {
      name: 'agent_hub_architect_start',
      description: 'excluded',
      parameters: { type: 'object', properties: {} },
      async execute() { return '{}'; },
    }],
  ]);
}

function rpc(url, token, body) {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agent-hub-token': token },
    body: JSON.stringify(body),
  });
}

test('MCP server authenticates, lists tools and calls them', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-mcp-'));
  const file = path.join(dir, 'mcp.json');
  const mcp = createMcp({ tools: fakeTools(), file });
  const info = await mcp.ready;
  assert.match(info.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  assert.equal(fs.existsSync(file), true);
  const auth = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(auth.token, info.token);

  const unauthorized = await fetch(info.url, { method: 'POST', body: '{}' });
  assert.equal(unauthorized.status, 401);

  const init = await rpc(info.url, info.token, {
    jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' },
  });
  const initialized = await init.json();
  assert.equal(initialized.result.serverInfo.name, 'dsh-agent-deck');

  const listed = await (await rpc(info.url, info.token, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
  assert.deepEqual(listed.result.tools.map((tool) => tool.name), ['agent_hub_agents', 'agent_hub_fail']);
  assert.equal(listed.result.tools[0].inputSchema.type, 'object');

  const called = await (await rpc(info.url, info.token, {
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'agent_hub_agents', arguments: { refresh: true } },
  })).json();
  assert.equal(called.result.isError, false);
  assert.match(called.result.content[0].text, /"ok":true/);

  const failed = await (await rpc(info.url, info.token, {
    jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'agent_hub_fail', arguments: {} },
  })).json();
  assert.equal(failed.result.isError, true);
  assert.equal(mcp.calls.length, 2);
  assert.equal(mcp.calls[0].tool, 'agent_hub_agents');
  assert.equal(mcp.calls[0].ok, true);
  assert.equal(mcp.calls[1].ok, false);

  const notification = await rpc(info.url, info.token, {
    jsonrpc: '2.0', method: 'notifications/initialized',
  });
  assert.equal(notification.status, 204);
  assert.equal((await rpc(info.url, info.token, { jsonrpc: '2.0', id: 5, method: 'unknown' })).status, 200);

  mcp.close();
  assert.equal(fs.existsSync(file), false);
});

test('architect starts Claude with MCP config and allowed tools', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-architect-'));
  const store = createStore({ file: path.join(dir, 'state.json'), now: () => 1000 });
  const calls = [];
  const runner = {
    async run(input) {
      calls.push(input);
      return { ok: true, output: 'architect done', sessionId: 'arch-sess', durationMs: 12 };
    },
  };
  const detector = { get() { return { installed: true, path: 'C:\\bin\\claude.cmd' }; } };
  const tools = fakeTools();
  const mcp = {
    ready: Promise.resolve({ url: 'http://127.0.0.1:1/mcp' }),
    file: path.join(dir, 'mcp.json'),
    tools,
    info: { url: 'http://127.0.0.1:1/mcp' },
  };
  const architect = createArchitect({ store, runner, detector, mcp, now: () => 2000 });
  const result = await architect.start({ goal: 'Ship the feature', cwd: dir, timeout_seconds: 30 });
  assert.equal(result.ok, true);
  assert.equal(result.output, 'architect done');
  assert.equal(result.sessionId, 'arch-sess');
  assert.ok(result.mcpTools.includes('agent_hub_agents'));
  assert.equal(result.mcpTools.includes('agent_hub_architect_start'), false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].entry.command, 'C:\\bin\\claude.cmd');
  assert.ok(calls[0].extraArgs.includes('--mcp-config'));
  assert.ok(calls[0].extraArgs.includes('--strict-mcp-config'));
  assert.ok(calls[0].extraArgs.includes('mcp__agent-hub__agent_hub_agents'));
  assert.ok(calls[0].prompt.includes('Ship the feature'));
  assert.ok(calls[0].prompt.includes('external architect'));
  assert.equal(calls[0].timeoutMs, 30_000);

  const configPath = result.configFile;
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const server = config.mcpServers['agent-hub'];
  assert.equal(server.command, process.execPath);
  assert.ok(server.args[0].endsWith(path.join('bin', 'agent-hub-mcp.mjs')));
  assert.equal(server.env.DSH_AGENT_HUB_MCP_FILE, mcp.file);
});

test('architect binds selected non-active team and standalone mode into real MCP calls', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-architect-team-context-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore({ file: path.join(dir, 'state.json') });
  const base = store.get().profiles[0];
  const defaultTeam = { ...base, id: 'default', name: 'Default Team', rosterOnly: true };
  const activeTeam = { ...base, id: 'team-b', name: 'Team B', rosterOnly: true };
  store.saveProfiles([defaultTeam, activeTeam], 'team-b', true);

  const contextTool = {
    name: 'agent_hub_team_context',
    description: 'report the trusted team context',
    parameters: { type: 'object', properties: { teamProfileId: { type: 'string' } } },
    async execute(args, exec) {
      return JSON.stringify({ teamProfileId: exec.teamProfileId, suppliedProfileId: args.teamProfileId });
    },
  };
  const workerStart = {
    name: 'agent_hub_worker_start',
    description: 'enable the per-turn Claude MCP bridge',
    parameters: { type: 'object', properties: {} },
    async execute() { return '{}'; },
  };
  const tools = new Map([[workerStart.name, workerStart], [contextTool.name, contextTool]]);
  const calls = [];
  const runner = {
    async run(input) {
      calls.push(input);
      const response = await fetch(input.mcpServer.url, {
        method: 'POST',
        headers: { ...Object.fromEntries(input.mcpServer.headers.map(({ name, value }) => [name, value])), 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
          name: contextTool.name, arguments: { teamProfileId: 'model-supplied' },
        } }),
      });
      const reply = await response.json();
      return {
        ok: true,
        output: reply.result.content[0].text,
        sessionId: null,
      };
    },
  };
  const architect = createArchitect({
    store,
    runner,
    detector: { get() { return { installed: true, path: 'C:\\bin\\claude.cmd' }; } },
    mcp: { ready: Promise.resolve({ url: 'http://127.0.0.1:1/mcp' }), tools, calls: [] },
  });

  const selected = await architect.start({ goal: 'use default team', profileId: 'default', agent: 'claude', cwd: dir });
  assert.equal(selected.profileId, 'default');
  assert.deepEqual(JSON.parse(selected.output), { teamProfileId: 'default', suppliedProfileId: 'model-supplied' });

  store.saveProfiles([defaultTeam, activeTeam], 'team-b', false);
  const standalone = await architect.start({ goal: 'work independently', agent: 'claude', cwd: dir });
  assert.equal(standalone.profileId, 'team-b');
  assert.deepEqual(JSON.parse(standalone.output), { teamProfileId: null, suppliedProfileId: 'model-supplied' });
  assert.equal(calls.length, 2);
});

test('architect accepts any headless harness, refuses ZCode/detect-only agents and empty goals', async (t) => {
  // A private directory: the architect keeps its resume/stall sidecar next to
  // state.json, so a shared tmp dir would leak another store's stall chain.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-arch-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = createStore({ file: path.join(home, 'state.json') });
  const architect = createArchitect({
    store,
    runner: { async run() { return { ok: true, output: '' }; } },
    detector: { get() { return { installed: true, path: 'C:\\claude.cmd' }; } },
    mcp: { ready: Promise.resolve({ url: 'http://x' }), file: 'x', tools: new Map() },
  });
  // Source parity: every catalog row with a verified headless adapter may lead,
  // except ZCode (architect.rs excludes it) — Codex is no longer Claude-only.
  const codex = await architect.start({ goal: 'x', agent: 'codex' });
  assert.equal(codex.ok, true);
  assert.equal(codex.agent, 'codex');
  await assert.rejects(architect.start({ goal: 'x', agent: 'zcode' }), /zcode/i);
  await assert.rejects(architect.start({ goal: 'x', agent: 'harbor' }), /harbor/i);
  // A harness whose turn runs through a protocol driver may lead as well: the
  // reference lists Kimi among its harnesses (`architect.rs:99-118`).
  const kimi = await architect.start({ goal: 'x', agent: 'kimi' });
  assert.equal(kimi.ok, true);
  assert.equal(kimi.agent, 'kimi');
  await assert.rejects(architect.start({ goal: '  ' }), /must not be empty/);
});

/* ------------------------------------------------ worker-scoped bridge ---- */

function surfaceTools() {
  const names = ['agent_hub_run', 'agent_hub_subagents', 'agent_hub_architect_start', 'agent_hub_updates', 'agent_hub_worktrees'];
  return new Map(names.map((name) => [name, {
    name,
    description: name,
    parameters: { type: 'object', properties: {} },
    async execute() { return JSON.stringify({ ok: true, tool: name }); },
  }]));
}

test('the worker MCP config matches the architect config shape and scopes the tools', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-worker-mcp-'));
  const store = createStore({ file: path.join(dir, 'state.json'), now: () => 1000 });
  const architect = createArchitect({
    store,
    runner: { async run() { return { ok: true, output: '' }; } },
    detector: { get() { return { installed: true, path: 'C:\bin\claude.cmd' }; } },
    mcp: { ready: Promise.resolve({ url: 'http://127.0.0.1:1/mcp' }), file: path.join(dir, 'mcp.json'), tools: new Map() },
  });
  const started = await architect.start({ goal: 'plan', cwd: dir });
  const architectConfig = JSON.parse(fs.readFileSync(started.configFile, 'utf8'));
  const architectServer = architectConfig.mcpServers['agent-hub'];
  assert.ok(architectServer.args[0].endsWith(path.join('bin', 'agent-hub-mcp.mjs')));

  // Same command, same bridge argv, same env key — only the discovery file (the
  // worker-scoped server) and the allowlist differ.
  const workerFile = path.join(dir, 'mcp-worker.json');
  const config = workerMcpConfig({ file: workerFile, bridgePath: architectServer.args[0] });
  assert.deepEqual(config.mcpServers, {
    'agent-hub': {
      command: architectServer.command,
      args: architectServer.args,
      env: { DSH_AGENT_HUB_MCP_FILE: workerFile },
    },
  });
  assert.equal(config.mcpServers['agent-hub'].command, process.execPath);
  assert.equal('env' in architectServer, true, 'both configs carry the discovery file in env');
  // Both live beside state.json (the architect uses mcp.json, the workers mcp-worker.json).
  assert.equal(path.dirname(workerFile), path.dirname(architectServer.env.DSH_AGENT_HUB_MCP_FILE));

  // `--allowedTools` spelling: exactly the dispatch surface, prefixed per server.
  assert.deepEqual(config.allowedTools, WORKER_ALLOWED_TOOLS.map((name) => mcpToolName(name)));
  assert.deepEqual(config.allowedTools, WORKER_ALLOWED_TOOLS.map((name) => `mcp__agent-hub__${name}`));
  for (const name of WORKER_ALLOWED_TOOLS) assert.match(name, /^agent_hub_/);
  for (const forbidden of [
    'agent_hub_architect_start',
    'agent_hub_plan',
    'agent_hub_route_models',
    'agent_hub_updates',
    'agent_hub_worktrees',
    'agent_hub_approvals',
    'agent_hub_worker_followup',
    'agent_hub_models',
    'agent_hub_profile',
  ]) {
    assert.equal(config.allowedTools.includes(mcpToolName(forbidden)), false, `${forbidden} must stay out of a worker's list`);
  }
  assert.equal(WORKER_ALLOWED_TOOLS.length, 12);
  assert.equal(WORKER_ALLOWED_TOOLS.includes('agent_hub_team_directory'), true, 'the worker bridge may read the team directory');

  assert.equal(Object.isFrozen(WORKER_ALLOWED_TOOLS), true, 'the list is a constant');
  assert.throws(() => workerMcpConfig({ bridgePath: architectServer.args[0] }), /discovery file/);
  assert.throws(() => workerMcpConfig({ file: workerFile }), /bridge path/);
});

test('a scoped MCP server serves only its subset and refuses the rest with a JSON-RPC error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-scoped-mcp-'));
  const file = path.join(dir, 'mcp-worker.json');
  const tools = surfaceTools();
  const mcp = createMcp({ tools, file, allowedTools: ['agent_hub_run', 'agent_hub_subagents'] });
  const info = await mcp.ready;

  const listed = await (await rpc(info.url, info.token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).json();
  assert.deepEqual(listed.result.tools.map((tool) => tool.name), ['agent_hub_run', 'agent_hub_subagents']);
  assert.deepEqual([...mcp.scopedTools.keys()], ['agent_hub_run', 'agent_hub_subagents']);
  assert.deepEqual(mcp.allowedTools, ['agent_hub_run', 'agent_hub_subagents']);

  const refused = await (await rpc(info.url, info.token, {
    jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'agent_hub_architect_start', arguments: {} },
  })).json();
  assert.equal(refused.result, undefined, 'no tool result is fabricated');
  assert.equal(refused.error.code, -32602);
  assert.match(refused.error.message, /tool not allowed: agent_hub_architect_start/);
  assert.equal(mcp.calls.length, 0, 'a refused call is not recorded as MCP activity');

  // The server keeps serving what it does expose.
  const allowed = await (await rpc(info.url, info.token, {
    jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'agent_hub_run', arguments: {} },
  })).json();
  assert.equal(allowed.result.isError, false);
  assert.match(allowed.result.content[0].text, /"tool":"agent_hub_run"/);
  assert.equal(mcp.calls.length, 1);
  // serveMessage() is the in-process doorway and obeys the same scope.
  const viaMessage = await mcp.serveMessage({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'agent_hub_updates', arguments: {} } });
  assert.equal(viaMessage.error.code, -32602);
  mcp.close();
  assert.equal(fs.existsSync(file), false);

  // No allowlist: every registered tool is served and nothing is filtered.
  const unscopedFile = path.join(dir, 'mcp.json');
  const unscoped = createMcp({ tools, file: unscopedFile });
  assert.equal(unscoped.allowedTools, null);
  assert.equal(unscoped.scopedTools, tools);
  const everything = await unscoped.serveMessage({ jsonrpc: '2.0', id: 5, method: 'tools/list' });
  // The default `exclude` still hides agent_hub_architect_start from an architect.
  assert.deepEqual(everything.result.tools.map((tool) => tool.name), [...tools.keys()].filter((name) => name !== 'agent_hub_architect_start'));
  unscoped.close();
});
