import assert from 'node:assert/strict';
import test from 'node:test';
import extension from '../bin/agent-hub-pi-bridge.mjs';
import { createMcp } from '../src/mcp.js';
import { openTurnMcp } from '../src/turn-mcp.js';
import { progressSnapshotTool, registerVisualProgressTool } from '../src/visual-progress-tool.js';
import { designReviewReadTools, designReviewToolNames, registerDesignReviewTools } from '../src/design-review-tools.js';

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

test('static and dynamic turn MCP calls use the host-bound team profile, including standalone null', async (t) => {
  const contextTool = {
    name: 'agent_hub_team_context',
    description: 'return trusted turn context',
    parameters: { type: 'object', properties: { teamProfileId: { type: 'string' } } },
    async execute(args, exec) {
      return {
        teamProfileId: exec.teamProfileId,
        hasTeamProfileId: Object.hasOwn(exec, 'teamProfileId'),
        suppliedProfileId: args.teamProfileId,
      };
    },
  };
  const mcp = { tools: new Map([[contextTool.name, contextTool]]), calls: [] };
  const options = {
    mcp, cwd: 'D:/src', sandbox: 'workspace-write', allowedTools: [contextTool.name],
  };
  const staticSelected = await openTurnMcp({ ...options, teamProfileId: 'default' });
  t.after(staticSelected.close);
  const staticReply = await post(staticSelected, 'tools/call', {
    name: contextTool.name, arguments: { teamProfileId: 'model-supplied' },
  });
  assert.deepEqual(JSON.parse(staticReply.body.result.content[0].text), {
    teamProfileId: 'default', hasTeamProfileId: true, suppliedProfileId: 'model-supplied',
  });

  const dynamicSelected = await openTurnMcp({ ...options, dynamic: true, teamProfileId: 'selected-team' });
  t.after(dynamicSelected.close);
  const selectedReply = await dynamicSelected.call({
    namespace: null, tool: contextTool.name,
    arguments: { teamProfileId: 'model-supplied' }, callId: 'team-context-selected',
  });
  assert.deepEqual(selectedReply, {
    teamProfileId: 'selected-team', hasTeamProfileId: true, suppliedProfileId: 'model-supplied',
  });

  const dynamicStandalone = await openTurnMcp({ ...options, dynamic: true, teamProfileId: null });
  t.after(dynamicStandalone.close);
  const dynamicReply = await dynamicStandalone.call({
    namespace: null, tool: contextTool.name,
    arguments: { teamProfileId: 'model-supplied' }, callId: 'team-context-1',
  });
  assert.deepEqual(dynamicReply, {
    teamProfileId: null, hasTeamProfileId: true, suppliedProfileId: 'model-supplied',
  });

  const legacy = await openTurnMcp(options);
  t.after(legacy.close);
  const legacyReply = await post(legacy, 'tools/call', {
    name: contextTool.name, arguments: { teamProfileId: 'model-supplied' },
  });
  assert.deepEqual(JSON.parse(legacyReply.body.result.content[0].text), {
    hasTeamProfileId: false, suppliedProfileId: 'model-supplied',
  });
});

test('progress publishing uses the bound session and a turn-limited MCP beside Codex dynamic tools', async (t) => {
  const mcp = fixture();
  const session = { id: 'own-session', header: { cwd: process.cwd() } };
  const params = { title: 'Design review', svg: '<svg />' };
  let saved = 0;
  let publishSignal;
  let sandbox = 'workspace-write';
  registerVisualProgressTool({
    tools: { register() {} },
    get: name => name === 'sandboxPolicy' ? { resolve: () => ({ mode: sandbox }) } : null,
  }, mcp.tools, {
    async publish(id, cwd, args, { signal }) {
      assert.equal(id, session.id);
      assert.equal(cwd, session.header.cwd);
      assert.deepEqual(args, params);
      publishSignal = signal;
      return { iteration: ++saved };
    },
  });
  const shared = createMcp(mcp);
  t.after(shared.close);
  const call = { name: progressSnapshotTool, arguments: params, cwd: 'other-directory', sessionId: 'other-session' };
  const sharedReply = await shared.serveMessage({ id: 1, method: 'tools/call', params: call });
  assert.match(sharedReply.error.message, /not allowed/);

  const options = { mcp, cwd: session.header.cwd, turnAgent: { session }, allowedTools: [progressSnapshotTool, 'agent_hub_worker_read'] };
  const readonly = await openTurnMcp({ ...options, sandbox: 'read-only', dynamic: true });
  t.after(readonly.close);
  assert.deepEqual(readonly.tools, ['agent_hub_worker_read']);
  assert.equal(readonly.url, undefined);

  const codex = await openTurnMcp({ ...options, sandbox, dynamic: true });
  t.after(codex.close);
  assert.deepEqual(codex.dynamicTools.map(tool => tool.name), ['agent_hub_worker_read']);
  const { body: list } = await post(codex, 'tools/list');
  assert.deepEqual(list.result.tools.map(tool => tool.name), [progressSnapshotTool]);
  const { body: reply } = await post(codex, 'tools/call', call);
  assert.equal(JSON.parse(reply.result.content[0].text).iteration, 1);
  sandbox = 'read-only';
  const { body: blocked } = await post(codex, 'tools/call', call);
  assert.equal(blocked.result.isError, true);
  assert.equal(saved, 1);
  codex.close();
  assert.equal(publishSignal.aborted, true);
  await assert.rejects(post(codex, 'tools/list'));
});

test('the design tool catalog isolates project feedback and enforces read-only turns', async t => {
  const mcp = fixture();
  const session = { id: 'design', header: { cwd: process.cwd() } };
  const root = session.header.cwd;
  let writes = 0;
  let mode = 'workspace-write';
  const hostTools = new Map();
  registerDesignReviewTools({
    tools: { register: tool => hostTools.set(tool.name, tool) },
    get: name => name === 'sandboxPolicy' && mode ? { resolve: () => ({ mode }) } : null,
  }, mcp.tools, {
    async list(cwd) {
      assert.equal(cwd, root);
      return { artboards: [], comments: [{ id: 'a', status: 'open' }, { id: 'b', status: 'resolved' }] };
    },
    async resolve(cwd, id) { assert.equal(cwd, root); writes++; return { id, status: 'resolved' }; },
  });
  const common = { mcp, cwd: root, turnAgent: { session }, dynamic: true, allowedTools: designReviewToolNames };
  const readOnly = await openTurnMcp({ ...common, sandbox: 'read-only' });
  t.after(readOnly.close);
  const writable = await openTurnMcp({ ...common, sandbox: 'workspace-write' });
  t.after(writable.close);
  const resolve = { name: 'pandacode_design_resolve', arguments: { id: 'a' }, cwd: 'other' };
  const listing = await post(readOnly, 'tools/list');
  assert.deepEqual(listing.body.result.tools.map(({ name }) => name), designReviewReadTools);
  assert.ok(listing.body.result.tools.every(tool => tool.annotations?.readOnlyHint === true));
  const writableTools = (await post(writable, 'tools/list')).body.result.tools;
  assert.ok(writableTools.filter(tool => !designReviewReadTools.includes(tool.name)).every(tool => tool.annotations === undefined));
  assert.match((await post(readOnly, 'tools/call', resolve)).body.error.message, /not allowed/);
  for (const unavailable of [null, 'read-only']) {
    mode = unavailable;
    await assert.rejects(hostTools.get(resolve.name).execute(resolve.arguments, { agent: { session } }), /writable/);
    assert.equal((await post(writable, 'tools/call', resolve)).body.result.isError, true);
  }
  mode = 'workspace-write';
  const response = await post(writable, 'tools/call', resolve);
  assert.deepEqual(JSON.parse(response.body.result.content[0].text), { resolved: { id: 'a', status: 'resolved' } });
  assert.equal(writes, 1);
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
