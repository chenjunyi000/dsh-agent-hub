import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionExport } from '../src/session-export.js';

const event = (type, data) => ({ type, data });
const text = text => ({ type: 'text', text });
const user = (content, kind = 'user') => event('user/message', { role: 'user', source: { kind }, content });
const assistant = (content, kind = 'model') => event('assistant/message', { message: { role: 'assistant', source: { kind }, content } });

function fixture(events, { meta = { id: 'one' }, allow = true, error } = {}) {
  const requests = [];
  const services = {
    remoteAccess: { allows: scope => allow && scope.kind === 'session' && scope.id === 'one' },
    sessionController: { async inspect(id, signal) {
      requests.push({ id, signal });
      if (error) throw error;
      return { meta, events };
    } },
  };
  return { ...createSessionExport({ ctx: { get: service => services[service] } }), requests };
}

test('an export reads the latest title and only saved user-facing text in journal order', async () => {
  const { exportSession, requests } = fixture([
    event('session/title', { title: '旧标题' }),
    user([text('保留段落\n\n下一段。\n\nFile context: hidden-file-contents')]),
    event('session/title-llm-request', { messages: ['hidden-title-prompt'] }),
    user([text('hidden-runtime')], 'runtime-context'),
    event('tool/result', { output: 'hidden-tool-result' }),
    assistant([{ type: 'reasoning', text: 'hidden-thinking' }, text('**结果**'), text('已完成。'),
      { type: 'tool-call', arguments: 'hidden-tool-call' }]),
    event('session/title', { title: '项目 / Notes\n二：记录' }),
    assistant([{ type: 'text', text: 'hidden-coordination-text' }], 'coordination'),
    event('assistant/delta', { content: 'unfinished reply' }),
    user([{ type: 'image', attachment: { ref: 'hidden-image-id', data: 'hidden-image-payload' } }]),
    user([{ type: 'file', path: 'unproven-file-reference' }]),
  ]);
  const signal = new AbortController().signal;
  assert.deepEqual(await exportSession('one', signal), {
    filename: '项目 Notes 二：记录.md', messages: 3,
    markdown: '# 项目 / Notes 二：记录\n\n## user\n\n保留段落\n\n下一段。\n\n' +
      '## assistant\n\n**结果**已完成。\n\n## user\n\n[附件未包含在导出中]\n\n',
  });
  assert.deepEqual(requests, [{ id: 'one', signal }]);
});

test('export rejects foreign, missing and invalid sessions before returning any text', async () => {
  const { exportSession, requests } = fixture([user([text('private')])]);
  await assert.rejects(exportSession('../one'), { code: 'AGENT_HUB_INVALID' });
  await assert.rejects(exportSession('other'), { code: 'AGENT_HUB_NOT_FOUND' });
  assert.deepEqual(requests, []);
  const denied = fixture([], { allow: false });
  await assert.rejects(denied.exportSession('one'), { code: 'AGENT_HUB_NOT_FOUND' });
  const ApiSessionNotFound = class extends Error {};
  const absent = fixture([], { error: new ApiSessionNotFound('private path') });
  await assert.rejects(absent.exportSession('one'), { code: 'AGENT_HUB_NOT_FOUND', message: '找不到该会话。' });
  const mismatched = fixture([], { meta: { id: 'other' } });
  await assert.rejects(mismatched.exportSession('one'), { code: 'AGENT_HUB_NOT_FOUND' });
});

test('filenames remain safe and the byte cap includes Markdown separators and multibyte characters', async () => {
  const empty = fixture([event('session/title', { title: 'CON.md' })]);
  assert.deepEqual(await empty.exportSession('one'), { filename: '会话-CON.md', markdown: '# CON.md\n\n', messages: 0 });
  const fallback = fixture([]);
  assert.deepEqual(await fallback.exportSession('one'), { filename: '会话.md', markdown: '# 会话\n\n', messages: 0 });

  const cap = 8 * 1024 * 1024;
  const overhead = Buffer.byteLength('# 会话\n\n## user\n\n\n\n');
  const chars = Math.floor((cap - overhead) / 4);
  const payload = '😀'.repeat(chars) + 'x'.repeat(cap - overhead - chars * 4);
  const exact = fixture([user([text(payload)])]);
  assert.equal(Buffer.byteLength((await exact.exportSession('one')).markdown), cap);
  const oversized = fixture([user([text(payload + 'x')])]);
  await assert.rejects(oversized.exportSession('one'), { code: 'AGENT_HUB_INVALID', message: /8 MiB/ });
});

test('export command only proposes a safe filename and leaves the document unopened until requested', async () => {
  const { command, exportSession, requests } = fixture([user([text('my message')])]);
  const run = (rawInput, id = 'one') => command.handler({ agent: { id }, rawInput });
  assert.equal(command.name, 'export-md');
  assert.equal(command.recordInput, false);
  assert.deepEqual(run(''), { kind: 'success', text: '导出预览已准备。' });
  assert.deepEqual(run('"项目 摘要"'), { kind: 'success', text: '导出预览已准备。建议文件名：项目 摘要.md' });
  assert.deepEqual(run('记录.txt'), { kind: 'success', text: '导出预览已准备。建议文件名：记录.txt' });
  for (const name of ['../escape.md', 'C:\\root\\escape.md', 'CON.txt', '.secret', 'report.html', '行\n末.md', '"   "']) {
    assert.equal(run(name).kind, 'error', name);
  }
  assert.equal(run('ok.md', 'other').kind, 'error');
  assert.equal(requests.length, 0);
  await assert.rejects(exportSession('one', undefined, '../escape.md'), { code: 'AGENT_HUB_INVALID' });
  assert.equal(requests.length, 0);
  assert.deepEqual(await exportSession('one', undefined, '记录.txt'), {
    filename: '记录.txt', markdown: '# 会话\n\n## user\n\nmy message\n\n', messages: 1,
  });
});
