import { savedPrompt } from './rewind.js';

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_TITLE_LENGTH = 200;
const MAX_FILENAME_BYTES = 160;
const FALLBACK_TITLE = '会话';
const OPEN_PREVIEW = '导出预览已准备。';
const SUGGEST_FILENAME = '建议文件名：';
const invalid = message => Object.assign(new Error(message), { code: 'AGENT_HUB_INVALID' });
const missing = () => Object.assign(new Error('找不到该会话。'), { code: 'AGENT_HUB_NOT_FOUND' });

function titleFor(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event.type !== 'session/title' || typeof event.data?.title !== 'string') continue;
    const title = event.data.title.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ').replace(/\s+/g, ' ').trim();
    if (title) return Array.from(title).slice(0, MAX_TITLE_LENGTH).join('');
  }
  return FALLBACK_TITLE;
}

function filenameFor(title) {
  const safe = title.replace(/[<>:"/\\|?*]/g, ' ').replace(/\s+/g, ' ').replace(/^[. ]+|[. ]+$/g, '');
  let basename = '';
  let bytes = 0;
  for (const character of safe) {
    bytes += Buffer.byteLength(character);
    if (bytes > MAX_FILENAME_BYTES) break;
    basename += character;
  }
  basename = basename.replace(/[. ]+$/g, '').replace(/\.md$/i, '') || FALLBACK_TITLE;
  if (/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(basename)) basename = FALLBACK_TITLE + '-' + basename;
  return basename + '.md';
}

function suggestedFilename(value) {
  if (value == null) return null;
  if (typeof value !== 'string') throw invalid('请输入 Markdown 或文本文件名。');
  const input = value.trim();
  if (!input) return null;
  const name = input.startsWith('"') && input.endsWith('"') && input.length > 2 ? input.slice(1, -1).trim() : input;
  const extension = /\.[^. ]+$/.exec(name)?.[0];
  if (!name || /^[.]|[. ]$|[\p{Cc}<>:"/\\|?*\u202a-\u202e\u2066-\u2069]/u.test(name) ||
      /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name) ||
      Buffer.byteLength(name) > MAX_FILENAME_BYTES || extension && !/^\.(?:md|txt)$/i.test(extension)) {
    throw invalid('请输入文件名，扩展名可用 .md 或 .txt。请选择保存文档的位置。');
  }
  return extension ? name : name + '.md';
}

function visibleMessage(event) {
  const message = event.type === 'user/message' ? event.data : event.data?.message;
  if (!Array.isArray(message?.content)) return null;
  let role;
  let text;
  if (event.type === 'user/message') {
    role = 'user';
    text = savedPrompt(event);
    if (text === null) return null;
  } else if (event.type === 'assistant/message' && message.role === 'assistant' &&
      (message.source?.kind === undefined || message.source.kind === 'model')) {
    role = 'assistant';
    text = message.content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('');
  } else {
    return null;
  }
  const hasAttachment = message.content.some(block =>
    (block?.type === 'image' || block?.type === 'file') && block.attachment != null);
  const body = hasAttachment ? [text, '[附件未包含在导出中]'].filter(Boolean).join('\n\n') : text;
  return body.trim() ? { role, body } : null;
}

export function createSessionExport({ ctx }) {
  function checkSessionScope(sessionId) {
    if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_:-]{1,160}$/.test(sessionId)) throw invalid('请选择一个会话。');
    if (ctx.get?.('remoteAccess')?.allows?.({ kind: 'session', id: sessionId }) === false) throw missing();
  }
  async function exportSession(sessionId, signal, name) {
    checkSessionScope(sessionId);
    const suggested = suggestedFilename(name);
    const controller = ctx.get?.('sessionController');
    if (typeof controller?.inspect !== 'function') throw invalid('当前宿主无法读取会话。');

    let inspection;
    try {
      inspection = await controller.inspect(sessionId, signal);
    } catch (error) {
      if (error?.constructor?.name === 'ApiSessionNotFound' || error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') throw missing();
      throw error;
    }
    signal?.throwIfAborted();
    const { events, meta } = inspection ?? {};
    if (!meta || (meta.id !== undefined && meta.id !== sessionId) || !Array.isArray(events)) throw missing();

    const title = titleFor(events);
    const heading = title.replace(/[\\`*_[\]<>#]/g, '\\$&');
    const lines = ['# ' + heading + '\n\n'];
    let size = Buffer.byteLength(lines[0]);
    for (const event of events) {
      const message = visibleMessage(event);
      if (!message) continue;
      const section = '## ' + message.role + '\n\n' + message.body + '\n\n';
      size += Buffer.byteLength(section);
      if (size > MAX_BYTES) throw invalid('会话超过 8 MiB 导出上限。');
      lines.push(section);
    }
    return { filename: suggested ?? filenameFor(title), markdown: lines.join(''), messages: lines.length - 1 };
  }

  const command = {
    name: 'export-md', description: '预览并导出当前会话 Markdown', input: { hint: '可选文件名，如 会话.md' }, recordInput: false,
    handler({ agent, rawInput }) {
      try {
        checkSessionScope(agent?.id);
        const filename = suggestedFilename(rawInput);
        return { kind: 'success', text: OPEN_PREVIEW + (filename ? SUGGEST_FILENAME + filename : '') };
      } catch (error) {
        return { kind: 'error', text: error.message };
      }
    },
  };
  return { exportSession, command };
}
