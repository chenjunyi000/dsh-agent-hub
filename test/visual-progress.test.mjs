import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import sharp from 'sharp';
import { createVisualProgress } from '../src/visual-progress.js';

const sketch = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 135"><rect width="240" height="135" fill="#2475d7"/></svg>';

async function fixture(t) {
  const temp = await realpath(os.tmpdir());
  const root = await mkdtemp(path.join(temp, 'agent-hub-progress-'));
  const project = path.join(root, 'project');
  await mkdir(project);
  const stores = [];
  t.after(async () => {
    const resolved = await realpath(root);
    assert.match(path.relative(temp, resolved), /^agent-hub-progress-[^/\\]+$/);
    // Windows requires SQLite handles to be closed before removing the fixture.
    for (const store of stores) await store.close();
    await rm(resolved, { recursive: true, force: true });
  });
  return { project, open() {
    const store = createVisualProgress({ directory: path.join(root, 'data'), now: () => 1234 });
    stores.push(store);
    return store;
  } };
}

test('visual progress persists copied screenshots and ordered sketches across store lifetimes', async t => {
  const { project, open } = await fixture(t);
  const store = open();
  const filename = path.join(project, '屏幕 #.png');
  const bytes = await sharp({ create: { width: 820, height: 460, channels: 3, background: '#d7ecff' } }).png().toBuffer();
  await writeFile(filename, bytes);
  const first = await store.publish('session-1', project, { title: '截图', image: path.basename(filename),
    annotations: [{ type: 'pin', x: 0.2, y: 0.5, label: '标注' }] });
  const second = await store.publish('session-1', project, { title: '草图', svg: sketch });
  assert.deepEqual([first.iteration, second.iteration], [1, 2]);
  await unlink(filename);
  await store.close();

  const reopened = open();
  assert.deepEqual(await reopened.list('session-1'), [first, second]);
  const media = await reopened.media('session-1', first.id);
  assert.equal(media.dataUrl, `data:image/png;base64,${bytes.toString('base64')}`);
  const thumbnail = await reopened.media('session-1', first.id, true);
  assert.ok((await sharp(Buffer.from(thumbnail.dataUrl.split(',')[1], 'base64')).metadata()).width < first.width);
  assert.deepEqual(await reopened.list('session-2'), []);
  await assert.rejects(reopened.media('session-2', first.id), { code: 'AGENT_HUB_NOT_FOUND' });
  await reopened.clear('session-1');
  assert.deepEqual(await reopened.list('session-1'), []);
});

test('rejected or cancelled visual progress publications leave no stored entry', async t => {
  const { project, open } = await fixture(t);
  const store = open();
  for (const svg of [
    sketch.replace('<rect', '<rect onclick="alert(1)"'),
    sketch.replace('<rect', '<image href="outside.png"/><rect'),
    sketch.replace('<rect', '<rect fill="url(https://example.com/gradient)"'),
    sketch.replace('<svg', '<!DOCTYPE svg [<!ENTITY text SYSTEM "file:///secret">]><svg'),
  ]) {
    await assert.rejects(store.publish('session-1', project, { title: '草图', svg }), { code: 'AGENT_HUB_INVALID' });
  }
  await assert.rejects(store.publish('session-1', project, { title: '截图', image: '../outside.png' }), { code: 'AGENT_HUB_INVALID' });
  const controller = new AbortController();
  const pending = store.publish('session-1', project, { title: '取消', svg: sketch }, { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.deepEqual(await store.list('session-1'), []);
  assert.equal((await store.publish('session-1', project, { title: '首版', svg: sketch })).iteration, 1);
});
