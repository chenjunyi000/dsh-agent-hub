import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createSkillRules } from '../src/skill-rules.js';

const name = 'review-policy';
const markdown = 'Keep reviews concise.\nThen report the result.';
const updated = 'Keep reviews concise.\nList the checked files.';
const conflict = { code: 'AGENT_HUB_CONFLICT' };
const digest = text => createHash('sha256').update(text).digest('hex');

function fixture(t) {
  const temp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temp, 'agent-hub-skill-rules-'));
  t.after(() => {
    const checked = fs.realpathSync(root);
    assert.match(path.relative(temp, checked), /^agent-hub-skill-rules-[^/\\]+$/);
    fs.rmSync(checked, { recursive: true, force: true });
  });
  const directory = path.join(root, 'state');
  const target = { id: 'project-a', harness: 'codex', scope: 'project', base: path.join(root, 'project'), relative: 'AGENTS.md' };
  const other = { id: 'project-b', harness: 'codex', scope: 'project', base: path.join(root, 'other'), relative: 'AGENTS.md' };
  fs.mkdirSync(target.base);
  const file = path.join(target.base, target.relative);
  const open = () => createSkillRules({ directory });
  const preview = async (store, input = {}) => (await store.inspect({ name, markdown, targets: [target], ...input })).targets[0];
  const apply = (store, plan, input = {}) => store.apply({ name, markdown, target, action: plan.action, token: plan.token, ...input });
  const stop = (store, plan, input = {}) => apply(store, plan, { action: 'deactivate', token: plan.deactivation.token, ...input });
  return { root, directory, target, other, file, open, preview, apply, stop };
}

function interruptUpdate({ directory, file }, claimStage = true) {
  const original = fs.readFileSync(file, 'utf8');
  const next = original.replace(markdown, updated);
  const before = fs.lstatSync(file, { bigint: true });
  const id = randomUUID();
  const base = path.join(path.dirname(file), '.agent-hub-rule-' + id);
  const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8', windowsHide: true });
  assert.equal(child.status, 0);
  const journal = { id, pid: Number(child.stdout), name, created: true, from: digest(original),
    previousIdentity: `${before.dev}:${before.ino}`, to: digest(next), record: { digest: digest(next), source: digest(updated), prefix: '' } };
  const stage = base + '.tmp';
  const backup = base + '.bak';
  fs.writeFileSync(stage, next);
  if (claimStage) {
    const staged = fs.lstatSync(stage, { bigint: true });
    journal.stage = { identity: `${staged.dev}:${staged.ino}`, birthtime: String(staged.birthtimeNs), size: Number(staged.size), ready: true };
  }
  const db = new DatabaseSync(path.join(directory, 'skill-rules.sqlite'));
  db.prepare('UPDATE rule_files SET pending=?').run(JSON.stringify(journal));
  db.close();
  fs.renameSync(file, backup);
  return { original, stage, backup };
}

test('rule deployment previews without writing and restores unrelated CRLF, BOM, and trailing bytes', async t => {
  const { directory, file, target, other, open, preview, apply, stop } = fixture(t);
  const original = Buffer.from('\uFEFF# 已有说明\r\n\r\nPreserve these spaces  ');
  fs.writeFileSync(file, original);
  const store = open();
  const plan = await preview(store);
  assert.equal(plan.action, 'deploy');
  assert.equal(fs.existsSync(directory), false);
  assert.deepEqual(fs.readFileSync(file), original);
  assert.deepEqual(await apply(store, plan), { status: 'active', fileCreated: false, fileRemoved: false });
  const first = fs.readFileSync(file, 'utf8');
  assert.equal(first, original.toString() + '\r\n<!-- pandacode:rule:review-policy -->\r\n' + markdown.replaceAll('\n', '\r\n')
    + '\r\n<!-- /pandacode:rule:review-policy -->\r\n');
  const reopened = open();
  assert.deepEqual((await reopened.inspect({ targets: [other] })).rules, []);
  assert.deepEqual((await reopened.inspect({ targets: [target] })).rules, [name]);
  const changed = await preview(reopened, { markdown: updated });
  assert.equal(changed.action, 'update');
  await apply(reopened, changed, { markdown: updated });
  assert.match(fs.readFileSync(file, 'utf8'), /List the checked files\.\r\n/);
  const active = await preview(reopened, { markdown: undefined });
  assert.equal(active.status, 'active');
  await stop(reopened, active, { markdown: undefined });
  assert.deepEqual(fs.readFileSync(file), original);
  assert.deepEqual((await reopened.inspect({ targets: [target] })).rules, []);
});

test('two rules restore the original BOM and CRLF bytes in either deactivation order', async t => {
  const second = 'testing-policy';
  for (const order of [[name, second], [second, name]]) {
    await t.test(order.join(' then '), async t => {
      const f = fixture(t);
      const original = Buffer.from('\uFEFF# 项目说明\r\n\r\nRetain these spaces  ');
      fs.writeFileSync(f.file, original);
      const store = f.open();
      for (const rule of [name, second]) {
        await f.apply(store, await f.preview(store, { name: rule }), { name: rule });
      }
      const reopened = f.open();
      for (const rule of order) {
        await f.stop(reopened, await f.preview(reopened, { name: rule }), { name: rule });
      }
      assert.deepEqual(fs.readFileSync(f.file), original);
    });
  }
});

test('deactivation preserves manual bytes around and between rule blocks', async t => {
  const f = fixture(t);
  const original = '\uFEFF# Project\r\nOriginal text';
  const second = 'testing-policy';
  fs.writeFileSync(f.file, original);
  const store = f.open();
  for (const rule of [name, second]) {
    await f.apply(store, await f.preview(store, { name: rule }), { name: rule });
  }
  const unmanaged = '<!-- pandacode:rule:manual -->\r\nHandwritten\r\n<!-- /pandacode:rule:manual -->\r\n';
  fs.writeFileSync(f.file, fs.readFileSync(f.file, 'utf8').replace(
    '<!-- pandacode:rule:' + second + ' -->', unmanaged + '<!-- pandacode:rule:' + second + ' -->',
  ) + 'Manual tail');
  for (const rule of [name, second]) {
    await f.stop(store, await f.preview(store, { name: rule }), { name: rule });
  }
  assert.equal(fs.readFileSync(f.file, 'utf8'), original + '\r\n' + unmanaged + 'Manual tail');
  assert.equal((await f.preview(store, { name: 'manual' })).status, 'unmanaged');
});

test('deactivation preserves the newline after a manually edited prefix', async t => {
  const f = fixture(t);
  fs.writeFileSync(f.file, 'Original text');
  const store = f.open();
  await f.apply(store, await f.preview(store));
  fs.writeFileSync(f.file, fs.readFileSync(f.file, 'utf8').replace('Original text', 'Manual edit'));
  await f.stop(store, await f.preview(store));
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'Manual edit\n');
});

test('rule confirmation binds the exact draft, target, action and observed file version', async t => {
  const { file, target, other, open, preview, apply } = fixture(t);
  fs.writeFileSync(file, 'Existing instruction\n');
  const store = open();
  const plan = await preview(store);
  await assert.rejects(apply(store, plan, { markdown: markdown.replaceAll('\n', '\r\n') }), conflict);
  await assert.rejects(apply(store, plan, { target: { ...target, id: 'changed-connection' } }), conflict);
  await assert.rejects(apply(store, plan, { target: other }), conflict);
  await assert.rejects(apply(store, plan, { action: 'restore' }), conflict);
  fs.appendFileSync(file, 'External edit\n');
  await assert.rejects(apply(store, plan), conflict);
  assert.equal(fs.readFileSync(file, 'utf8'), 'Existing instruction\nExternal edit\n');
  const fresh = await preview(store);
  await apply(store, fresh);
  await assert.rejects(apply(store, fresh), conflict);
});

test('rule confirmation rejects an edit after reading the confirmed version', async t => {
  const { file, open, preview, apply } = fixture(t);
  const original = 'Existing instruction\n';
  const edit = 'Concurrent edit\n';
  fs.writeFileSync(file, original);
  const store = open();
  const plan = await preview(store);
  const openSync = fs.openSync;
  const closeSync = fs.closeSync;
  let observedFd;
  let edited = false;
  t.mock.method(fs, 'openSync', (filename, ...args) => {
    const fd = openSync(filename, ...args);
    if (filename === file && !edited) observedFd = fd;
    return fd;
  });
  t.mock.method(fs, 'closeSync', fd => {
    closeSync(fd);
    if (fd === observedFd && !edited) {
      edited = true;
      fs.appendFileSync(file, edit);
    }
  });
  await assert.rejects(apply(store, plan), conflict);
  assert.equal(edited, true);
  assert.equal(fs.readFileSync(file, 'utf8'), original + edit);
  await apply(store, await preview(store));
  assert.match(fs.readFileSync(file, 'utf8'), /^Existing instruction\nConcurrent edit\n<!-- pandacode:rule:/);
});

test('rule writes protect changed, duplicate and unmanaged blocks', async t => {
  const { file, open, preview, apply, stop } = fixture(t);
  const store = open();
  await apply(store, await preview(store));
  const original = fs.readFileSync(file, 'utf8');
  const validStop = await preview(store);
  const manual = original.replace('Keep reviews concise.', 'Hand-edited review policy.');
  fs.writeFileSync(file, manual);
  const drifted = await preview(store, { markdown: updated });
  assert.equal(drifted.status, 'drifted');
  assert.equal(drifted.deactivation, undefined);
  await assert.rejects(stop(store, validStop), conflict);
  assert.equal(fs.readFileSync(file, 'utf8'), manual);
  fs.writeFileSync(file, original + original);
  assert.equal((await preview(store)).status, 'unavailable');
  fs.writeFileSync(file, original);
  await stop(store, await preview(store));
  assert.equal(fs.existsSync(file), false);
  fs.writeFileSync(file, original);
  const unmanaged = await preview(store);
  assert.equal(unmanaged.status, 'unmanaged');
  assert.equal(unmanaged.token, undefined);
  assert.equal(unmanaged.deactivation, undefined);
});

test('competing rule confirmations preserve both rule blocks after a new preview', async t => {
  const { file, open, preview, apply, stop } = fixture(t);
  const store = open();
  const second = 'testing-policy';
  const [firstPlan, secondPlan] = await Promise.all([preview(store), preview(store, { name: second })]);
  const results = await Promise.allSettled([
    apply(store, firstPlan),
    apply(store, secondPlan, { name: second }),
  ]);
  assert.deepEqual(results.map(result => result.status), ['fulfilled', 'rejected']);
  assert.equal(results[1].reason.code, conflict.code);
  const plan = await preview(store, { name: second });
  await apply(store, plan, { name: second });
  assert.match(fs.readFileSync(file, 'utf8'), /rule:review-policy[\s\S]+rule:testing-policy/);
  await stop(store, await preview(store));
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /rule:review-policy/);
  const other = await preview(store, { name: second });
  await stop(store, other, { name: second });
  assert.equal(fs.existsSync(file), false);
});

test('rule journal resumes a crashed publication before and after publishing the staged file', async t => {
  for (const published of [false, true]) {
    await t.test(published ? 'after publishing' : 'before publishing', async t => {
      const { directory, file, target, open, preview, apply } = fixture(t);
      const store = open();
      await apply(store, await preview(store));
      const { original, stage, backup } = interruptUpdate({ directory, file });
      if (published) fs.linkSync(stage, file);

      const reopened = open();
      const readOnly = await preview(reopened, { markdown: updated });
      assert.equal(readOnly.status, published ? 'active' : 'outdated');
      assert.deepEqual((await reopened.inspect({ targets: [target] })).rules, [name]);
      assert.equal(fs.existsSync(file), published);
      assert.equal(fs.readFileSync(backup, 'utf8'), original);
      const recovered = await preview(reopened, { markdown: `${updated}\nFinal review.` });
      await apply(reopened, recovered, { markdown: `${updated}\nFinal review.` });
      assert.match(fs.readFileSync(file, 'utf8'), /Final review\./);
      assert.deepEqual(fs.readdirSync(path.dirname(file)), ['AGENTS.md']);
    });
  }
});

test('legacy rule journal restores the original and leaves an unproven scratch file', async t => {
  const f = fixture(t);
  const instructions = Buffer.from('Existing instructions');
  fs.writeFileSync(f.file, instructions);
  const store = f.open();
  await f.apply(store, await f.preview(store));
  const { original, stage, backup } = interruptUpdate(f, false);
  const staged = fs.readFileSync(stage);
  const reopened = f.open();
  assert.equal((await f.preview(reopened)).status, 'active');
  assert.equal(fs.readFileSync(backup, 'utf8'), original);
  await f.stop(reopened, await f.preview(reopened));
  assert.deepEqual(fs.readFileSync(f.file), instructions);
  assert.equal(fs.existsSync(backup), false);
  assert.deepEqual(fs.readFileSync(stage), staged);
  await f.apply(reopened, await f.preview(reopened));
  assert.equal((await f.preview(reopened)).status, 'active');
});

test('rule journal resumes rollback after relinking the original from its backup', async t => {
  const { directory, file, open, preview, apply } = fixture(t);
  const store = open();
  await apply(store, await preview(store));
  const { original, backup } = interruptUpdate({ directory, file });
  const reopened = open();
  const draft = { markdown: updated };
  const extra = backup + '.extra';

  fs.linkSync(backup, extra);
  assert.equal((await preview(reopened, draft)).status, 'unavailable');
  fs.linkSync(backup, file);
  assert.equal((await preview(reopened, draft)).status, 'unavailable');
  fs.unlinkSync(backup);
  fs.writeFileSync(backup, original);
  assert.equal((await preview(reopened, draft)).status, 'unavailable');
  fs.unlinkSync(backup);
  fs.linkSync(file, backup);
  fs.unlinkSync(extra);

  const recovered = await preview(reopened, draft);
  assert.equal(recovered.action, 'update');
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  await apply(reopened, recovered, draft);
  assert.equal(fs.readFileSync(file, 'utf8'), original.replace(markdown, updated));
  assert.equal(fs.statSync(file).nlink, 1);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['AGENTS.md']);
});

test('partial staging EIO cleans the owned inode and a fresh preview can retry', async t => {
  const f = fixture(t);
  const original = Buffer.from('\uFEFFOriginal\r\nUntouched');
  fs.writeFileSync(f.file, original);
  const store = f.open();
  const plan = await f.preview(store);
  const write = fs.writeFileSync;
  const mock = t.mock.method(fs, 'writeFileSync', (file, data, ...options) => {
    if (typeof file !== 'number') return write(file, data, ...options);
    write(file, Buffer.from(data).subarray(0, 7));
    throw Object.assign(new Error('Partial write'), { code: 'EIO' });
  });
  await assert.rejects(f.apply(store, plan), { code: 'EIO' });
  mock.mock.restore();
  assert.deepEqual(fs.readFileSync(f.file), original);
  assert.deepEqual(fs.readdirSync(f.target.base), ['AGENTS.md']);
  await f.apply(store, await f.preview(store));
  await f.stop(store, await f.preview(store));
  assert.deepEqual(fs.readFileSync(f.file), original);
});

test('staging EIO leaves a claimed file whose full contents do not match', async t => {
  const f = fixture(t);
  const original = Buffer.from('Existing instructions');
  fs.writeFileSync(f.file, original);
  const store = f.open();
  const plan = await f.preview(store);
  const write = fs.writeFileSync;
  let mismatched;
  const mock = t.mock.method(fs, 'writeFileSync', (file, data, ...options) => {
    if (typeof file !== 'number') return write(file, data, ...options);
    mismatched = Buffer.alloc(Buffer.byteLength(data), 'x');
    write(file, mismatched);
    throw Object.assign(new Error('Staging write failed'), { code: 'EIO' });
  });
  await assert.rejects(f.apply(store, plan), { code: 'EIO' });
  mock.mock.restore();
  const [scratch] = fs.readdirSync(f.target.base).filter(entry => entry.endsWith('.tmp'));
  const stage = path.join(f.target.base, scratch);
  assert.deepEqual(fs.readFileSync(stage), mismatched);
  assert.deepEqual(fs.readFileSync(f.file), original);
  await f.apply(store, await f.preview(store));
  await f.stop(store, await f.preview(store));
  assert.deepEqual(fs.readFileSync(f.file), original);
  assert.deepEqual(fs.readFileSync(stage), mismatched);
});

test('recovery after a process exits during staging cleans only its claimed file', async t => {
  for (const replace of [false, true]) {
    await t.test(replace ? 'preserves a replacement with identical bytes' : 'removes an owned partial write', async t => {
      const f = fixture(t);
      const original = Buffer.from('\uFEFFOriginal\r\nUntouched');
      fs.writeFileSync(f.file, original);
      const { status, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import fs from 'node:fs';
        import { createSkillRules } from ${JSON.stringify(new URL('../src/skill-rules.js', import.meta.url).href)};
        const { directory, target, name, markdown } = JSON.parse(process.argv[1]);
        const store = createSkillRules({ directory });
        const [plan] = (await store.inspect({ targets: [target], name, markdown })).targets;
        const write = fs.writeFileSync;
        fs.writeFileSync = (file, data, ...options) => {
          if (typeof file !== 'number') return write(file, data, ...options);
          write(file, Buffer.from(data).subarray(0, 7));
          process.exit(68);
        };
        await store.apply({ target, name, markdown, action: plan.action, token: plan.token });
      `, JSON.stringify({ directory: f.directory, target: f.target, name, markdown })], { encoding: 'utf8', windowsHide: true });
      assert.equal(status, 68, stderr);
      const [scratch] = fs.readdirSync(f.target.base).filter(entry => entry.endsWith('.tmp'));
      const stage = path.join(f.target.base, scratch);
      const bytes = fs.readFileSync(stage);
      assert.equal(bytes.length, 7);
      if (replace) {
        fs.renameSync(stage, path.join(f.root, 'displaced-stage'));
        fs.writeFileSync(stage, bytes);
      }
      const reopened = f.open();
      const retry = await f.preview(reopened);
      assert.equal(retry.action, 'deploy');
      assert.deepEqual(fs.readFileSync(f.file), original);
      assert.deepEqual(fs.readFileSync(stage), bytes);
      await f.apply(reopened, retry);
      await f.stop(reopened, await f.preview(reopened));
      assert.deepEqual(fs.readFileSync(f.file), original);
      if (replace) assert.deepEqual(fs.readFileSync(stage), bytes);
      else assert.equal(fs.existsSync(stage), false);
    });
  }
});

const manualExclude = '# handwritten\r\n/build/\r\n';

function gitIgnoreFixture(base) {
  fs.mkdirSync(base, { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const git = (...args) => execFileSync('git', args, { cwd: base, env, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  const exclude = path.resolve(base, git('rev-parse', '--git-path', 'info/exclude').trim());
  fs.writeFileSync(exclude, manualExclude);
  return { exclude, lock: exclude + '.lock', git };
}

function interruptAfterPublish({ directory, target }, action) {
  const { status, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { createSkillRules } from ${JSON.stringify(new URL('../src/skill-rules.js', import.meta.url).href)};
    const { directory, target, action, name, markdown } = JSON.parse(process.argv[1]);
    const store = createSkillRules({ directory });
    const [plan] = (await store.inspect({ targets: [target], name, markdown })).targets;
    const unlink = fs.unlinkSync;
    fs.unlinkSync = file => {
      unlink(file);
      if (file.endsWith(action === 'deactivate' ? '.bak' : '.tmp')) process.exit(67);
    };
    await store.apply({ target, name, markdown, action, token: action === 'deactivate' ? plan.deactivation.token : plan.token });
  `, JSON.stringify({ directory, target, action, name, markdown })], { encoding: 'utf8', windowsHide: true });
  assert.equal(status, 67, stderr);
}

test('recovery transfers the original separator after interrupted deactivation', async t => {
  const f = fixture(t);
  const original = Buffer.from('\uFEFF# Project\r\nNo final newline');
  const second = { name: 'testing-policy' };
  fs.writeFileSync(f.file, original);
  const store = f.open();
  await f.apply(store, await f.preview(store));
  await f.apply(store, await f.preview(store, second), second);
  interruptAfterPublish(f, 'deactivate');
  const reopened = f.open();
  const plan = await f.preview(reopened, second);
  assert.equal(plan.status, 'active');
  await f.stop(reopened, plan, second);
  assert.deepEqual(fs.readFileSync(f.file), original);
});

test('startup restores a user instruction file when a process exits after moving it to backup', async t => {
  const f = fixture(t);
  Object.assign(f.target, { scope: 'user', relative: '.codex/AGENTS.md' });
  const file = path.join(f.target.base, f.target.relative);
  fs.mkdirSync(path.dirname(file));
  const original = Buffer.from('\uFEFF# User notes\r\nNo final newline');
  fs.writeFileSync(file, original);
  const store = f.open();
  await f.apply(store, await f.preview(store));
  const published = fs.readFileSync(file);
  const { status, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { createSkillRules } from ${JSON.stringify(new URL('../src/skill-rules.js', import.meta.url).href)};
    const { directory, target, name, markdown } = JSON.parse(process.argv[1]);
    const store = createSkillRules({ directory });
    const [plan] = (await store.inspect({ targets: [target], name, markdown })).targets;
    const rename = fs.renameSync;
    fs.renameSync = (source, destination) => {
      rename(source, destination);
      if (destination.endsWith('.bak')) process.exit(69);
    };
    await store.apply({ target, name, markdown, action: plan.action, token: plan.token });
  `, JSON.stringify({ directory: f.directory, target: f.target, name, markdown: updated })], { encoding: 'utf8', windowsHide: true });
  assert.equal(status, 69, stderr);
  assert.equal(fs.existsSync(file), false);
  const reopened = f.open();
  const database = path.join(f.directory, 'skill-rules.sqlite');
  const before = fs.readFileSync(database);
  assert.equal((await f.preview(reopened, { markdown: updated })).action, 'update');
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(fs.readFileSync(database), before);

  await reopened.recoverGitExcludes();
  assert.deepEqual(fs.readFileSync(file), published);
  assert.equal((await f.preview(reopened)).status, 'active');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['AGENTS.md']);
  const draft = { markdown: updated };
  await f.apply(reopened, await f.preview(reopened, draft), draft);
  await f.stop(reopened, await f.preview(reopened, draft), draft);
  assert.deepEqual(fs.readFileSync(file), original);
});

test('rule Git excludes recover published creation and deletion without a follow-up rule action', async t => {
  const f = fixture(t);
  const { exclude, git } = gitIgnoreFixture(f.target.base);
  const other = gitIgnoreFixture(f.other.base);
  const database = path.join(f.directory, 'skill-rules.sqlite');
  interruptAfterPublish(f, 'deploy');
  let store = f.open();
  const published = fs.readFileSync(f.file);
  let before = fs.readFileSync(database);
  assert.equal((await f.preview(store)).status, 'active');
  assert.deepEqual(fs.readFileSync(database), before);
  assert.deepEqual(fs.readFileSync(f.file), published);
  assert.equal(fs.readFileSync(exclude, 'utf8'), manualExclude);

  await store.recoverGitExcludes();
  assert.equal(git('check-ignore', '--', 'AGENTS.md').trim(), 'AGENTS.md');
  assert.equal(fs.readFileSync(other.exclude, 'utf8'), manualExclude);
  const installed = fs.readFileSync(exclude, 'utf8');
  interruptAfterPublish(f, 'deactivate');
  store = f.open();
  before = fs.readFileSync(database);
  assert.equal((await f.preview(store, { markdown: undefined })).status, 'off');
  assert.deepEqual(fs.readFileSync(database), before);
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(fs.readFileSync(exclude, 'utf8'), installed);

  await store.recoverGitExcludes();
  assert.equal(fs.readFileSync(exclude, 'utf8'), manualExclude);
  assert.equal(fs.readFileSync(other.exclude, 'utf8'), manualExclude);
});

test('rule Git exclude retry advances across managed edits and serializes with a newer deactivation', async t => {
  const f = fixture(t);
  const { exclude, lock } = gitIgnoreFixture(f.target.base);
  const store = f.open();
  fs.writeFileSync(lock, 'external Git lock');
  assert.equal((await f.apply(store, await f.preview(store))).gitExclude, 'unavailable');
  const draft = { markdown: updated };
  assert.equal((await f.apply(store, await f.preview(store, draft), draft)).gitExclude, 'unavailable');
  assert.equal(fs.readFileSync(lock, 'utf8'), 'external Git lock');
  assert.equal(fs.readFileSync(exclude, 'utf8'), manualExclude);
  fs.unlinkSync(lock);
  const stop = await f.preview(store, draft);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const rename = fsPromises.rename;
  t.mock.method(fsPromises, 'rename', async (source, destination) => {
    if (path.relative(destination, exclude) === '') {
      entered.resolve();
      await release.promise;
    }
    return rename(source, destination);
  });
  const recover = f.open().recoverGitExcludes();
  await Promise.race([entered.promise, recover.then(() => { throw new Error('Git exclude was not retried'); })]);
  const stopped = f.stop(store, stop, draft);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fs.existsSync(f.file), true);
  release.resolve();
  await recover;
  assert.equal((await stopped).gitExclude, 'removed');
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(fs.readFileSync(exclude, 'utf8'), manualExclude);
});

test('rule Git exclude intent completes normally outside a Git repository', async t => {
  const f = fixture(t);
  const store = f.open();
  assert.equal((await f.apply(store, await f.preview(store))).gitExclude, 'unchanged');
  assert.equal((await f.stop(store, await f.preview(store))).gitExclude, 'unchanged');
  const db = new DatabaseSync(path.join(f.directory, 'skill-rules.sqlite'), { readOnly: true });
  try { assert.equal(db.prepare('SELECT count(*) AS count FROM rule_git_excludes').get().count, 0); }
  finally { db.close(); }
});

test('rule Git exclude recovery skips a replacement file and preserves an existing manual Git pattern', async t => {
  const f = fixture(t);
  const { exclude, lock } = gitIgnoreFixture(f.target.base);
  const store = f.open();
  fs.writeFileSync(lock, 'external Git lock');
  assert.equal((await f.apply(store, await f.preview(store))).gitExclude, 'unavailable');
  fs.unlinkSync(lock);
  fs.renameSync(f.file, f.file + '.original');
  fs.copyFileSync(f.file + '.original', f.file);
  await f.open().recoverGitExcludes();
  assert.equal(fs.readFileSync(exclude, 'utf8'), manualExclude);
  assert.deepEqual(fs.readFileSync(f.file), fs.readFileSync(f.file + '.original'));

  const other = gitIgnoreFixture(f.other.base);
  const manualPattern = manualExclude + '/AGENTS.md\r\n';
  fs.writeFileSync(other.exclude, manualPattern);
  const plans = input => f.preview(store, { targets: [f.other], ...input });
  assert.equal((await f.apply(store, await plans(), { target: f.other })).gitExclude, 'existing');
  assert.equal((await f.stop(store, await plans(), { target: f.other })).gitExclude, 'unchanged');
  assert.equal(fs.readFileSync(other.exclude, 'utf8'), manualPattern);
});
