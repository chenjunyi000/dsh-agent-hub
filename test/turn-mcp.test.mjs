import assert from 'node:assert/strict';
import test from 'node:test';
import extension from '../bin/agent-hub-pi-bridge.mjs';
import { openTurnMcp } from '../src/turn-mcp.js';

function fixture() {
  const tool = (name) => ({
    name,
    description: name,
    execute: async (args, exec) => ({ args, cwd: exec.agent.session.header.cwd }),
  });
  const tools = ['agent_hub_worker_read', 'agent_hub_worker_start', 'agent_hub_architect_start'].map(tool);
  return { tools: new Map(tools.map((definition) => [definition.name, definition])) };
}

async function post(server, method, params = {}, authorization = server.headers[0].value) {
  const response = await fetch(server.url, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify({ id: 1, method, params }),
  });
  return { status: response.status, body: await response.json() };
}

test('a turn bridge pins the workspace, authorizes both list and call, and expires', async (t) => {
  const server = await openTurnMcp({ mcp: fixture(), cwd: 'D:/src', sandbox: 'read-only' });
  t.after(server.close);
  assert.equal((await post(server, 'tools/list', {}, 'Bearer invalid')).status, 401);
  const { body: list } = await post(server, 'tools/list');
  assert.deepEqual(list.result.tools.map(({ name }) => name), ['agent_hub_worker_read']);
  const { body: read } = await post(server, 'tools/call', {
    name: 'agent_hub_worker_read', arguments: { job: '1' }, cwd: 'D:/foreign',
  });
  assert.deepEqual(JSON.parse(read.result.content[0].text), { args: { job: '1' }, cwd: 'D:/src' });
  const { body: blocked } = await post(server, 'tools/call', { name: 'agent_hub_worker_start', arguments: {} });
  assert.match(blocked.error.message, /not allowed/);
  server.close();
  await assert.rejects(post(server, 'tools/list'));
});

test('Pi registers the scoped tool, calls the host, and keeps its normal Plan gate', async (t) => {
  const server = await openTurnMcp({ mcp: fixture(), cwd: 'D:/src', sandbox: 'read-only' });
  t.after(server.close);
  const tools = new Map();
  const events = new Map();
  process.env.DSH_AGENT_HUB_PI_BRIDGE = JSON.stringify({
    mode: 'plan', url: server.url, authorization: server.headers[0].value,
  });
  await extension({
    on: (name, callback) => events.set(name, callback),
    registerTool: (tool) => tools.set(tool.name, tool),
  });
  assert.equal(process.env.DSH_AGENT_HUB_PI_BRIDGE, undefined);
  assert.deepEqual([...tools.keys()], ['agent_hub_worker_read']);
  const result = await tools.get('agent_hub_worker_read').execute('call', { job: '1' });
  assert.deepEqual(JSON.parse(result.content[0].text), { args: { job: '1' }, cwd: 'D:/src' });
  assert.equal(await events.get('tool_call')({ toolName: 'agent_hub_worker_read' }), undefined);
  assert.equal((await events.get('tool_call')({ toolName: 'write' })).block, true);
});
