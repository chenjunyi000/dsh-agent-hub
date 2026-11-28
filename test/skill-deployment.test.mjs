import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSkillDeployment, validateSkillDeploymentSegment } from '../src/skill-deployment.js';

const interrupted = { code: 'AGENT_HUB_CONFLICT' };

function snapshot(resources = {}, body = 'First version') {
  const files = Object.entries({ 'SKILL.md': Buffer.from(body), ...resources })
    .map(([relative, bytes]) => ({ relative, bytes: Buffer.from(bytes) }))
    .sort((left, right) => Buffer.compare(Buffer.from(left.relative), Buffer.from(right.relative)));
  const digest = createHash('sha256');
  for (const { relative, bytes } of files) {
    const header = Buffer.alloc(9);
    header.writeBigUInt64LE(BigInt(bytes.length), 1);
    digest.update(relative).update(header).update(bytes);
  }
  return { files, digest: digest.digest('hex') };
}

async function fixture(t) {
  const temp = await fs.realpath(os.tmpdir());
  const root = await fs.mkdtemp(path.join(temp, 'dsh-skill-deployment-'));
  t.after(async () => {
    assert.match(path.relative(temp, await fs.realpath(root)), /^dsh-skill-deployment-[^/\\]+$/);
    await fs.rm(root, { recursive: true, force: true });
  });
  const directory = path.join(root, 'plugin');
  const target = {
    id: 'codex-current', harness: 'codex', scope: 'project',
    boundary: path.join(root, 'project'), root: path.join(root, 'project/.agents/skills/sample'),
    location: '.agents/skills/sample',
  };
  const store = () => createSkillDeployment({ directory });
  return { directory, root, target, store };
}

async function inspect(manager, target, snapshot) {
  const { targets: [row] } = await manager.inspect({ targets: [target], snapshot });
  assert.ok(!Object.hasOwn(row, 'root'));
  assert.ok(!Object.hasOwn(row, 'digest'));
  if (row.action) assert.match(row.token, /^[a-f0-9]{64}$/);
  return row;
}

test('skill deployment tracks installed, newer, modified and missing copies across backend restarts', async t => {
  const { store, directory, target } = await fixture(t);
  const source = snapshot({ 'references/a.txt': 'original' });
  const updated = snapshot({ 'references/b.txt': 'new reference' });
  const manager = store();
  const initial = await inspect(manager, target, source);
  assert.equal(initial.status, 'off');
  assert.equal(initial.action, 'deploy');
  await assert.rejects(fs.stat(directory), { code: 'ENOENT' });
  await manager.apply({ target, snapshot: source, token: initial.token });
  assert.equal((await inspect(store(), target, source)).status, 'active');
  assert.equal(await fs.readFile(path.join(target.root, 'references/a.txt'), 'utf8'), 'original');
  await assert.rejects(manager.apply({ target, snapshot: source, token: initial.token }), interrupted);

  const old = await inspect(manager, target, updated);
  assert.equal(old.status, 'outdated');
  assert.equal(old.action, 'update');
  await fs.writeFile(path.join(target.root, 'references/a.txt'), 'edited');
  await assert.rejects(manager.apply({ target, snapshot: updated, token: old.token }), interrupted);
  const changed = await inspect(manager, target, updated);
  assert.equal(changed.status, 'drifted');
  assert.equal(changed.action, undefined);
  assert.equal(await fs.readFile(path.join(target.root, 'references/a.txt'), 'utf8'), 'edited');

  await fs.writeFile(path.join(target.root, 'references/a.txt'), 'original');
  await manager.apply({ target, snapshot: updated, token: old.token });
  assert.equal(await fs.readFile(path.join(target.root, 'references/b.txt'), 'utf8'), 'new reference');
  await assert.rejects(fs.stat(path.join(target.root, 'references/a.txt')), { code: 'ENOENT' });
  assert.deepEqual(await fs.readdir(path.dirname(target.root)), ['sample']);

  await fs.rename(target.root, `${target.root}-saved`);
  const removed = await inspect(manager, target, updated);
  assert.equal(removed.status, 'missing');
  assert.equal(removed.action, 'restore');
  assert.equal((await inspect(manager, target, null)).status, 'missing');
  await manager.apply({ target, snapshot: updated, token: removed.token });
  assert.equal((await inspect(manager, target, updated)).status, 'active');
});

test('skill deployment refuses unmanaged folders, linked parents and invalid file segments', async t => {
  const { store, root, target } = await fixture(t);
  const manager = store();
  const source = snapshot();
  for (const name of ['.git', '..', 'late.', 'NUL.txt', 'LPT²', 'x:y', 'x/y', 'x\\y', 'a\0b']) {
    assert.equal(validateSkillDeploymentSegment(name), false, name);
  }
  await fs.mkdir(target.root, { recursive: true });
  assert.equal((await inspect(manager, target, source)).status, 'unmanaged');
  await fs.rmdir(target.root);
  await fs.rename(target.boundary, path.join(root, 'unrelated'));
  await fs.symlink(path.join(root, 'unrelated'), target.boundary, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await inspect(manager, target, source)).status, 'unavailable');
  const outside = { ...target, root: path.join(root, 'unrelated') };
  assert.equal((await inspect(manager, outside, source)).status, 'unavailable');
  const badSnapshot = snapshot({ '../outside.txt': 'external' });
  await assert.rejects(manager.apply({ target, snapshot: badSnapshot, token: 'a'.repeat(64) }), { code: 'AGENT_HUB_INVALID' });
});

test('skill deployment refuses hidden files, extra empty folders and replaced confirmation tokens', async t => {
  const { store, target } = await fixture(t);
  const manager = store();
  const source = snapshot();
  const updated = snapshot({}, 'Second version');
  const token = (await inspect(manager, target, source)).token;
  await assert.rejects(manager.apply({ target, snapshot: updated, token }), interrupted);
  const alias = { ...target, id: 'renamed-connection' };
  await assert.rejects(manager.apply({ target: alias, snapshot: source, token }), interrupted);
  await manager.apply({ target, snapshot: source, token });
  const update = (await inspect(manager, alias, updated)).token;
  assert.match(update, /^[a-f0-9]{64}$/);
  await fs.writeFile(path.join(target.root, '.local'), 'untouched');
  assert.equal((await inspect(manager, alias, updated)).status, 'drifted');
  await assert.rejects(manager.apply({ target: alias, snapshot: updated, token: update }), interrupted);
  assert.equal(await fs.readFile(path.join(target.root, '.local'), 'utf8'), 'untouched');
  await fs.unlink(path.join(target.root, '.local'));
  await fs.mkdir(path.join(target.root, 'empty'));
  assert.equal((await inspect(manager, alias, updated)).status, 'drifted');
});

test('skill deployment serializes writers and rolls back when the write authorization changes', async t => {
  const { store, target } = await fixture(t);
  const manager = store();
  const other = store();
  const source = snapshot();
  const updated = snapshot({}, 'Second version');
  await manager.apply({ target, snapshot: source, token: (await inspect(manager, target, source)).token });
  const token = (await inspect(manager, target, updated)).token;
  const otherToken = (await inspect(other, target, updated)).token;
  let checks = 0;
  const paused = Promise.withResolvers();
  const release = Promise.withResolvers();
  const applying = manager.apply({ target, snapshot: updated, token, async assertCurrent() {
    if (++checks === 4) {
      paused.resolve();
      await release.promise;
      throw new Error('configuration changed');
    }
  } });
  const rejection = assert.rejects(applying, /configuration changed/);
  await paused.promise;
  try {
    await assert.rejects(other.apply({ target, snapshot: updated, token: otherToken }), interrupted);
  } finally {
    release.resolve();
  }
  await rejection;
  assert.equal((await inspect(manager, target, source)).status, 'active');
  assert.equal(await fs.readFile(path.join(target.root, 'SKILL.md'), 'utf8'), 'First version');
  assert.deepEqual(await fs.readdir(path.dirname(target.root)), ['sample']);
});

test('skill deployment can reauthorize a journaled swap after the writer stopped', async t => {
  const { store, directory, target } = await fixture(t);
  const first = store();
  const source = snapshot();
  const updated = snapshot({}, 'Second version');
  await first.apply({ target, snapshot: source, token: (await inspect(first, target, source)).token });
  const id = randomUUID();
  const parent = path.dirname(target.root);
  const backup = path.join(parent, `.agent-hub-skill-${id}-backup`);
  const staged = path.join(parent, `.agent-hub-skill-${id}-stage`);
  await fs.rename(target.root, backup);
  await fs.mkdir(staged);
  await fs.writeFile(path.join(staged, 'SKILL.md'), updated.files[0].bytes);
  const db = new DatabaseSync(path.join(directory, 'skill-deployments.sqlite'));
  db.prepare('UPDATE deployments SET pending = ?').run(JSON.stringify({
    id, pid: process.pid, next: updated.digest, old: source.digest, oldKind: 'content',
  }));
  db.close();

  const afterRestart = store();
  const plan = await inspect(afterRestart, target, updated);
  assert.equal(plan.status, 'missing');
  assert.equal(plan.action, 'restore');
  assert.equal(await fs.readFile(path.join(backup, 'SKILL.md'), 'utf8'), 'First version');
  await assert.rejects(fs.stat(target.root), { code: 'ENOENT' });
  await afterRestart.apply({ target, snapshot: updated, token: plan.token });
  assert.equal(await fs.readFile(path.join(target.root, 'SKILL.md'), 'utf8'), 'Second version');
  assert.equal((await inspect(afterRestart, target, updated)).status, 'active');
  assert.deepEqual(await fs.readdir(parent), ['sample']);
});

test('skill deactivation removes matching managed files with no selected source', async t => {
  const { store, target } = await fixture(t);
  const source = snapshot({ 'references/a.txt': 'original', 'resources/clean.txt': 'managed' });
  let manager = store();
  await manager.apply({ target, snapshot: source, token: (await inspect(manager, target, source)).token });
  manager = store();
  await fs.writeFile(path.join(target.root, 'references/a.txt'), 'edited');
  const before = (await inspect(manager, target, null)).deactivation;
  assert.equal(before.removeCount, 2);
  assert.equal(before.keepCount, 1);
  await fs.writeFile(path.join(target.root, '.local'), 'local only');
  await assert.rejects(manager.apply({ target, token: before.token, action: 'deactivate' }), interrupted);
  const { token } = (await inspect(manager, target, null)).deactivation;
  const result = await manager.apply({ target, token, action: 'deactivate' });
  assert.equal(result.removed, 2);
  assert.deepEqual(result.kept, ['.local', 'references/a.txt']);
  assert.equal(await fs.readFile(path.join(target.root, 'references/a.txt'), 'utf8'), 'edited');
  assert.equal(await fs.readFile(path.join(target.root, '.local'), 'utf8'), 'local only');
  await assert.rejects(fs.stat(path.join(target.root, 'resources')), { code: 'ENOENT' });
  const stopped = await inspect(store(), target, source);
  assert.equal(stopped.status, 'unmanaged');
  assert.equal(stopped.deactivation, undefined);
});

test('skill deactivation reads a legacy database and keeps changed copies without a manifest', async t => {
  const { store, directory, target } = await fixture(t);
  const baseline = snapshot();
  await fs.mkdir(directory, { recursive: true });
  await fs.mkdir(target.root, { recursive: true });
  const file = path.join(target.root, 'SKILL.md');
  await fs.writeFile(file, 'New text');
  const filename = path.join(directory, 'skill-deployments.sqlite');
  const db = new DatabaseSync(filename);
  db.exec('CREATE TABLE deployments (root TEXT PRIMARY KEY, digest TEXT, pending TEXT)');
  const key = process.platform === 'win32' ? target.root.toLowerCase() : target.root;
  db.prepare('INSERT INTO deployments (root, digest) VALUES (?, ?)').run(key, baseline.digest);
  db.close();
  const manager = store();
  const { deactivation } = await inspect(manager, target, null);
  assert.equal(deactivation.keepCount, 1);
  assert.equal(deactivation.removeCount, 0);
  const stillLegacy = new DatabaseSync(filename, { readOnly: true });
  assert.equal(stillLegacy.prepare("SELECT 1 FROM pragma_table_info('deployments') WHERE name = 'manifest'").get(), undefined);
  stillLegacy.close();
  const stopped = await manager.apply({ target, token: deactivation.token, action: 'deactivate' });
  assert.equal(stopped.removed, 0);
  assert.deepEqual(stopped.kept, ['SKILL.md']);
  assert.equal(await fs.readFile(file, 'utf8'), 'New text');
});

test('skill deactivation resumes a journaled stop after the original writer exited', async t => {
  const { store, directory, target } = await fixture(t);
  const source = snapshot({ 'references/first.txt': 'original', 'resources/second.txt': 'still here' });
  const manager = store();
  await manager.apply({ target, snapshot: source, token: (await inspect(manager, target, source)).token });
  await fs.unlink(path.join(target.root, 'references/first.txt'));
  const db = new DatabaseSync(path.join(directory, 'skill-deployments.sqlite'));
  const candidates = source.files.map(row => row.relative);
  db.prepare('UPDATE deployments SET pending = ?').run(JSON.stringify({ action: 'deactivate', pid: process.pid, candidates }));
  db.close();
  const next = store();
  const partial = await inspect(next, target, source);
  assert.equal(partial.action, undefined);
  assert.equal(partial.status, 'unavailable');
  assert.equal(partial.deactivation.removeCount, 2);
  const result = await next.apply({ target, token: partial.deactivation.token, action: 'deactivate' });
  assert.equal(result.removed, 2);
  assert.deepEqual(result.kept, []);
  assert.equal((await inspect(store(), target, null)).status, 'off');
  await assert.rejects(fs.stat(target.root), { code: 'ENOENT' });
});
