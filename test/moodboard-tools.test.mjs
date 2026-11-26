import test from 'node:test';
import assert from 'node:assert/strict';
import { createMcp } from '../src/mcp.js';
import { openTurnMcp } from '../src/turn-mcp.js';
import { createCodexProtocol } from '../src/codex-appserver-driver.js';
import { moodboardToolNames, moodboardImage, registerMoodboardTools } from '../src/moodboard-tools.js';

test('project board tools carry a verified image as a native attachment and through MCP and Codex', async t => {
  const [list, read, image] = moodboardToolNames;
  const cwd = process.cwd(), registry = new Map(), native = new Map();
  const data = Buffer.from([255, 216, 255, 217]).toString('base64');
  const text = 'Moodboard image fixture. Caption: sample';
  const attachment = { id: 'from-storage' };
  const ref = { mimeType: 'image/jpeg', text, data };
  const seen = [];
  registerMoodboardTools({ tools: { register: tool => native.set(tool.name, tool) }, get: () => ({
    saveImage({ data: bytes, mediaType }) {
      assert.equal(bytes.toString('base64'), data);
      assert.equal(mediaType, 'image/jpeg');
      return attachment;
    },
  }) }, registry, {
    list(project) { return [{ project }]; },
    agentDetail(project, boardId, offset) { seen.push([project, boardId, offset]); return { images: [] }; },
    imageResult(project, boardId, imageId) {
      assert.deepEqual([project, boardId, imageId], [cwd, 'board', 'photo']);
      return { _pandacodeImage: ref };
    },
  });
  const context = { agent: { session: { header: { cwd } } } };
  const photo = native.get(image);
  const args = { boardId: 'board', imageId: 'photo' };
  assert.deepEqual(photo.output.render(args, await photo.execute(args, context)), [{ type: 'text', text }, { type: 'image', attachment }]);
  const call = (name, args) => ({ id: 1, method: 'tools/call', params: { name, arguments: args, cwd: '/different-project' } });
  const server = createMcp({ tools: registry, turnCwd: cwd });
  t.after(server.close);
  assert.deepEqual(JSON.parse((await server.serveMessage(call(list, {}))).result.content[0].text), [{ project: cwd }]);
  await server.serveMessage(call(read, { boardId: 'board', offset: 800 }));
  assert.deepEqual(seen, [[cwd, 'board', 64]]);
  const { result } = await server.serveMessage(call(image, args));
  assert.deepEqual(result.content, [{ type: 'text', text }, { type: 'image', mimeType: 'image/jpeg', data }]);
  assert.ok(server.calls.every(entry => !entry.result.includes(data)));
  const dynamic = await openTurnMcp({ mcp: { tools: registry }, cwd, sandbox: 'read-only', dynamic: true });
  t.after(dynamic.close);
  const response = await dynamic.call({ callId: 'read', tool: image, arguments: args });
  const rpc = createCodexProtocol().hostReply(1, response, null);
  assert.deepEqual(rpc.result.contentItems, [{ type: 'inputText', text }, { type: 'inputImage', imageUrl: 'data:image/jpeg;base64,' + data }]);
  const global = createMcp({ tools: registry });
  t.after(global.close);
  assert.deepEqual((await global.serveMessage({ id: 1, method: 'tools/list' })).result.tools, []);
  assert.ok((await global.serveMessage(call(image, args))).error);
  for (const invalid of [{ ...ref, mimeType: 'text/plain' }, { ...ref, data: data + '%' }, { ...ref, data: 'AAAA' }]) {
    assert.throws(() => moodboardImage({ _pandacodeImage: invalid }), /Invalid/);
  }
});
