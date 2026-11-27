import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDesignReview, DESIGN_DIRECTORY } from '../src/design-review.js';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-hub-design-review-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const checkout = path.join(root, 'project');
  const other = path.join(root, 'other-project');
  await Promise.all([fs.mkdir(checkout), fs.mkdir(other)]);
  return { checkout, other, folder: path.join(checkout, DESIGN_DIRECTORY), review: createDesignReview() };
}

const caption = text => ({
  artboard: 'release.html',
  selector: '#release-notes',
  bbox: { x: 40, y: 24.5, width: 100, height: 40 },
  text,
});

test('design review preserves project and worktree boundaries and atomic comment updates', async t => {
  const { checkout, other, folder, review } = await fixture(t);
  const html = '<main><h1 id="release-notes">发布说明</h1></main>';
  assert.deepEqual(await review.list(checkout), { artboards: [], comments: [] });
  const saved = await review.write(checkout, 'release', html);
  assert.equal(saved.name, 'release.html');
  assert.equal(saved.path, `${DESIGN_DIRECTORY}/release.html`);
  assert.equal(saved.size, Buffer.byteLength(html));
  assert.equal(await review.read(checkout, 'release.html'), html);

  const [first, second] = await Promise.all([
    review.comment(checkout, { ...caption('补充版本号'), line: 11 }),
    review.comment(checkout, caption('调整标题布局')),
  ]);
  assert.notEqual(first.id, second.id);
  assert.equal(first.line, 11);
  await Promise.all([
    review.resolve(checkout, first.id, '已添加版本号'),
    review.remove(checkout, second.id),
    review.write(checkout, 'release', html.replace('发布说明', 'v2.0 发布说明')),
  ]);
  const disk = JSON.parse(await fs.readFile(path.join(folder, 'comments.json'), 'utf8'));
  assert.equal(disk.length, 1);
  assert.deepEqual(disk[0], { ...first, status: 'resolved', note: '已添加版本号' });
  assert.deepEqual((await createDesignReview().list(checkout)).comments, disk);
  assert.deepEqual(await fs.readdir(folder), ['comments.json', 'release.html']);
  assert.deepEqual(await review.list(other), { artboards: [], comments: [] });
  assert.equal(await review.remove(other, first.id), false);
  await assert.rejects(review.resolve(other, first.id), { code: 'AGENT_HUB_DESIGN_NOT_FOUND' });
});

test('design review validates PandaCode filenames, byte limits, UTF-8 and existing comment records', async t => {
  const { checkout, folder, review } = await fixture(t);
  for (const name of ['../outside', '.hidden', 'name..html', 'CON', 'aux.example', 'bad\\path']) {
    await assert.rejects(review.write(checkout, name, '<html></html>'), { code: 'AGENT_HUB_INVALID_DESIGN' });
  }
  await assert.rejects(review.write(checkout, 'large', '字'.repeat(45000)), { code: 'AGENT_HUB_INVALID_DESIGN' });
  await assert.rejects(review.write(checkout, 'invalid', 'x\0y'), { code: 'AGENT_HUB_INVALID_DESIGN' });
  await assert.rejects(review.comment(checkout, caption('未创建画板')), { code: 'AGENT_HUB_DESIGN_NOT_FOUND' });
  await review.write(checkout, 'release', '<h1>发布说明</h1>');
  await assert.rejects(review.comment(checkout, { ...caption('无效边界'), bbox: { x: 0, y: 0, width: 0, height: -1 } }),
    { code: 'AGENT_HUB_INVALID_DESIGN' });
  await fs.writeFile(path.join(folder, 'large.html'), 'a'.repeat(512 * 1024 + 1));
  await fs.writeFile(path.join(folder, 'invalid.html'), Buffer.from([0xFF, 0xFF]));
  await assert.rejects(review.read(checkout, 'large'), /512 KiB/);
  await assert.rejects(review.read(checkout, 'invalid'), /UTF-8/);
  const existing = [{ id: 'original-rust-record', ...caption('旧版批注'), status: 'open', createdAt: 1700000000000 }];
  await fs.writeFile(path.join(folder, 'comments.json'), JSON.stringify(existing));
  assert.deepEqual((await review.list(checkout)).comments, existing);
  await fs.writeFile(path.join(folder, 'comments.json'), JSON.stringify([...existing, ...existing]));
  await assert.rejects(review.comment(checkout, caption('保护现有文件')), /无效记录/);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(folder, 'comments.json'), 'utf8')), [...existing, ...existing]);
});

test('design review refuses a redirected design directory and linked artboards', async t => {
  const { checkout, other, folder, review } = await fixture(t);
  await review.write(other, 'release', '<h1>另一项目</h1>');
  try {
    await fs.symlink(path.join(other, '.pandacode'), path.join(checkout, '.pandacode'), 'junction');
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES') {
      t.skip('Host cannot create directory links.');
      return;
    }
    throw error;
  }
  await assert.rejects(review.list(checkout), /画板目录/);
  await assert.rejects(review.write(checkout, 'release', '意外覆盖'), /画板目录/);
  assert.equal(await review.read(other, 'release'), '<h1>另一项目</h1>');
  await fs.unlink(path.join(checkout, '.pandacode'));
  await fs.mkdir(folder, { recursive: true });
  try {
    await fs.symlink(path.join(other, DESIGN_DIRECTORY, 'release.html'), path.join(folder, 'release.html'), 'file');
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES') return;
    throw error;
  }
  assert.deepEqual((await review.list(checkout)).artboards, []);
  await assert.rejects(review.read(checkout, 'release'), /普通文件/);
  await assert.rejects(review.write(checkout, 'release', '意外覆盖'), /普通文件/);
  assert.equal(await review.read(other, 'release'), '<h1>另一项目</h1>');
});

test('design review preserves existing artboard spelling and recovers old case aliases', async t => {
  const { checkout, folder, review } = await fixture(t);
  await review.write(checkout, 'release.html', '<h1>发布说明</h1>');
  try {
    await fs.access(path.join(folder, 'Release.html'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    t.skip('Checkout uses case-sensitive filenames.');
    return;
  }
  const original = await review.comment(checkout, caption('初次评审'));
  const alias = { ...original, id: 'prior-case-alias', artboard: 'Release.html' };
  await fs.writeFile(path.join(folder, 'comments.json'), JSON.stringify([original, alias]));
  const newComment = await review.comment(checkout, { ...caption('更新后的评审'), artboard: 'RELEASE.html' });
  assert.equal(newComment.artboard, 'release.html');
  const board = await review.write(checkout, 'RELEASE.html', '<h1>更新后</h1>');
  assert.equal(board.name, 'release.html');
  assert.equal(await review.read(checkout, 'release.html'), '<h1>更新后</h1>');
  const { artboards, comments } = await review.list(checkout);
  assert.deepEqual(artboards.map(item => item.name), ['release.html']);
  assert.deepEqual(comments.map(item => item.artboard), ['release.html', 'release.html', 'release.html']);
  assert.equal((await review.resolve(checkout, alias.id)).artboard, 'release.html');
});

test('design review accepts selector notes without a rectangle and validates optional anchors', async t => {
  const { checkout, folder, review } = await fixture(t);
  await review.write(checkout, 'release', '<h1>发布说明</h1>');
  const { bbox, ...selectorNote } = caption('源码批注');
  const saved = await review.comment(checkout, { ...selectorNote, line: 42 });
  assert.equal(saved.line, 42);
  assert.deepEqual(saved.bbox, { x: 0, y: 0, width: 0, height: 0 });
  for (const line of [0, -1, 1.5, '42', NaN, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(review.comment(checkout, { ...selectorNote, line }), { code: 'AGENT_HUB_INVALID_DESIGN' });
  }
  await assert.rejects(review.comment(checkout, { ...selectorNote, bbox: null }), { code: 'AGENT_HUB_INVALID_DESIGN' });
  const withBox = await review.comment(checkout, { ...selectorNote, bbox });
  assert.deepEqual(withBox.bbox, bbox);
  assert.ok(!Object.hasOwn(withBox, 'line'));
  const withoutBox = { ...selectorNote, id: 'selector-only', status: 'open', createdAt: 1700000000000 };
  await fs.writeFile(path.join(folder, 'comments.json'), JSON.stringify([saved, withBox, withoutBox]));
  assert.deepEqual((await createDesignReview().list(checkout)).comments, [saved, withBox, withoutBox]);
});
