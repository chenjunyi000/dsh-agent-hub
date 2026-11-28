import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createSkillLibrary } from '../src/skill-library.js';

const sourceA = 'a'.repeat(64);
const sourceB = 'b'.repeat(64);

function snapshot(contents) {
  const files = Object.entries(contents).map(([relative, bytes]) => ({ relative, bytes: Buffer.from(bytes) }))
    .sort((a, b) => Buffer.compare(Buffer.from(a.relative), Buffer.from(b.relative)));
  const digest = createHash('sha256');
  for (const { relative, bytes } of files) {
    const header = Buffer.alloc(9);
    header.writeBigUInt64LE(BigInt(bytes.length), 1);
    digest.update(relative).update(header).update(bytes);
  }
  return { digest: digest.digest('hex'), files };
}

async function fixture(t) {
  const parent = await fs.realpath(os.tmpdir());
  const temp = await fs.mkdtemp(path.join(parent, 'dsh-skill-library-'));
  t.after(async () => {
    assert.match(path.relative(parent, await fs.realpath(temp)), /^dsh-skill-library-[^/\\]+$/);
    await fs.rm(temp, { recursive: true, force: true });
  });
  const directory = path.join(temp, 'library');
  return { directory, open: () => createSkillLibrary({ directory }) };
}

test('skill library previews without writes and preserves the confirmed files through restart', async t => {
  const { directory, open } = await fixture(t);
  const library = open();
  const name = '部署说明';
  const input = { name, source: sourceA, snapshot: snapshot({ 'SKILL.md': 'hello\n', 'references/说明.txt': [0, 204, 255] }) };
  assert.deepEqual(library.list(), []);
  assert.equal(library.get(name), null);
  const { token, fileCount } = library.preview(input);
  assert.match(token, /^[a-f0-9]{64}$/);
  assert.equal(fileCount, 2);
  await assert.rejects(fs.stat(directory), { code: 'ENOENT' });

  const saved = library.save({ ...input, token });
  assert.match(saved.id, /^[a-f0-9]{64}$/);
  assert.equal(typeof saved.savedAt, 'number');
  const restarted = open();
  const { snapshot: stored, ...row } = restarted.get(name);
  assert.deepEqual(stored, input.snapshot);
  assert.deepEqual(restarted.list(), [row]);
  assert.equal(restarted.preview(input), null);
});

test('skill library binds confirmation to source, raw bytes and the prior library revision', async t => {
  const { open } = await fixture(t);
  const library = open();
  const anotherWindow = open();
  const name = 'template';
  const original = { name, source: sourceA, snapshot: snapshot({ 'SKILL.md': 'initial', 'references/old.txt': 'removed next version' }) };
  const updated = { ...original, snapshot: snapshot({ 'SKILL.md': 'updated' }) };
  const next = { ...original, snapshot: snapshot({ 'SKILL.md': 'other window' }) };
  const token = library.preview(original).token;
  const staleToken = anotherWindow.preview(next).token;
  assert.throws(() => library.save({ ...original, source: sourceB, token }), { code: 'AGENT_HUB_CONFLICT' });
  assert.throws(() => library.save({ ...updated, token }), { code: 'AGENT_HUB_CONFLICT' });
  const saved = library.save({ ...original, token });
  assert.throws(() => anotherWindow.save({ ...next, token: staleToken }), { code: 'AGENT_HUB_CONFLICT' });
  const fresh = anotherWindow.preview(updated);
  const replaced = anotherWindow.save({ ...updated, token: fresh.token });
  assert.equal(replaced.id, saved.id);
  assert.deepEqual(library.get(name).snapshot, updated.snapshot);
});

test('skill library does not accept forged snapshot digests, missing entrypoints or unsafe paths', async t => {
  const { open } = await fixture(t);
  const library = open();
  const valid = snapshot({ 'SKILL.md': 'local skill' });
  for (const payload of [
    { name: '../escape', snapshot: valid },
    { name: 'safe', snapshot: { ...valid, digest: sourceB } },
    { name: 'safe', snapshot: snapshot({ 'references/start.md': 'no entrypoint' }) },
    { name: 'safe', snapshot: snapshot({ 'SKILL.md': 'local skill', '../secret': '' }) },
  ]) {
    assert.equal(library.preview({ source: sourceA, ...payload }), null);
  }
  assert.deepEqual(library.list(), []);
});

test('skill library removes only the confirmed revision and its owned file rows', async t => {
  const { directory, open } = await fixture(t);
  const library = open();
  const otherWindow = open();
  const name = 'release-notes';
  const first = { name, source: sourceA, snapshot: snapshot({ 'SKILL.md': 'initial', 'references/a.txt': 'resource' }) };
  const save = (manager, input) => manager.save({ ...input, token: manager.preview(input).token });
  const remove = token => library.remove({ name, token });
  const rejected = { code: 'AGENT_HUB_CONFLICT' };
  const checkoutFile = path.join(path.dirname(directory), 'SKILL.md');
  await fs.writeFile(checkoutFile, 'independent working copy');

  assert.equal(library.previewRemoval({ name }), null);
  assert.throws(() => remove(sourceA), rejected);
  await assert.rejects(fs.stat(directory), { code: 'ENOENT' });
  save(library, first);
  save(library, { ...first, name: 'keep-this' });
  const stale = library.previewRemoval({ name }).token;
  const second = { ...first, snapshot: snapshot({ 'SKILL.md': 'updated' }) };
  const saveToken = library.preview(second).token;
  assert.notEqual(stale, saveToken);
  assert.throws(() => remove(saveToken), rejected);
  assert.throws(() => library.save({ ...second, token: stale }), rejected);
  assert.throws(() => library.remove({ name: 'keep-this', token: stale }), rejected);

  save(otherWindow, second);
  assert.throws(() => remove(stale), rejected);
  assert.deepEqual(library.get(name).snapshot, second.snapshot);
  const fresh = library.previewRemoval({ name }).token;
  assert.equal(remove(fresh), true);
  assert.equal(library.previewRemoval({ name }), null);
  assert.equal(otherWindow.get(name), null);
  assert.deepEqual(otherWindow.list().map(row => row.name), ['keep-this']);
  const db = new DatabaseSync(path.join(directory, 'skill-library.sqlite'), { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT count(*) AS count FROM files').get().count, 2);
  } finally {
    db.close();
  }
  assert.equal(await fs.readFile(checkoutFile, 'utf8'), 'independent working copy');
  save(otherWindow, second);
  assert.throws(() => remove(fresh), rejected);
  assert.deepEqual(library.get(name).snapshot, second.snapshot);
});
