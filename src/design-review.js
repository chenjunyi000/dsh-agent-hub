import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

export const DESIGN_DIRECTORY = '.pandacode/design';
const COMMENTS_FILE = 'comments.json';
const MAX_ARTBOARDS = 100;
const MAX_ARTBOARD_BYTES = 512 * 1024;
const MAX_TOOL_ARTBOARD_BYTES = 128 * 1024;
const MAX_COMMENTS = 500;
const MAX_COMMENTS_BYTES = 512 * 1024;
const MAX_COMMENT_BYTES = 4000;
const MAX_SELECTOR_BYTES = 1024;
const ARTBOARD_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}\.html$/;
const DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const COMMENT_ID = /^[A-Za-z0-9-]{1,64}$/;
const UTF8 = new TextDecoder('utf-8', { fatal: true });

function failure(message, code = 'AGENT_HUB_INVALID_DESIGN') {
  return Object.assign(new Error(message), { code });
}

function notFound(message) {
  return failure(message, 'AGENT_HUB_DESIGN_NOT_FOUND');
}

function validArtboardName(name) {
  return ARTBOARD_NAME.test(name) && !name.slice(0, -5).endsWith('.') && !name.includes('..') && !DEVICE_NAME.test(name);
}

function artboardName(value) {
  if (typeof value !== 'string') throw failure('请选择一张画板。');
  const trimmed = value.trim();
  const name = trimmed.endsWith('.html') ? trimmed : `${trimmed}.html`;
  if (!validArtboardName(name)) throw failure('画板名称需以 .html 结尾，文件名限 64 个英文字母、数字、点、连字符或下划线。');
  return name;
}

function validComment(comment) {
  const { id, artboard, selector, bbox, line, text, status, createdAt, note } = comment ?? {};
  return typeof id === 'string' && COMMENT_ID.test(id) && typeof artboard === 'string' && validArtboardName(artboard)
    && typeof selector === 'string' && Boolean(selector.trim()) && Buffer.byteLength(selector) <= MAX_SELECTOR_BYTES
    && typeof text === 'string' && Boolean(text.trim()) && Buffer.byteLength(text) <= MAX_COMMENT_BYTES
    && (bbox === undefined || [bbox?.x, bbox?.y, bbox?.width, bbox?.height].every(Number.isFinite)
      && bbox.width >= 0 && bbox.height >= 0)
    && (line === undefined || Number.isSafeInteger(line) && line > 0)
    && (status === 'open' || status === 'resolved') && Number.isSafeInteger(createdAt)
    && (note === undefined || typeof note === 'string' && Buffer.byteLength(note) <= MAX_COMMENT_BYTES);
}

async function optionalStat(file) {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function checkoutPath(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw notFound('找不到项目目录。');
  const resolved = await fs.realpath(root).catch(error => {
    if (error.code === 'ENOENT') throw notFound('找不到项目目录。');
    throw error;
  });
  if (!(await fs.stat(resolved)).isDirectory()) throw notFound('找不到项目目录。');
  return resolved;
}

async function designFolder(checkout, create = false) {
  let directory = checkout;
  for (const segment of DESIGN_DIRECTORY.split('/')) {
    directory = path.join(directory, segment);
    let entry = await optionalStat(directory);
    if (!entry && create) {
      await fs.mkdir(directory).catch(error => {
        if (error.code !== 'EEXIST') throw error;
      });
      entry = await optionalStat(directory);
    }
    if (!entry) return null;
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw failure('画板目录必须是项目内的普通文件夹。');
  }
  if (path.relative(checkout, await fs.realpath(directory)) !== path.join(...DESIGN_DIRECTORY.split('/'))) {
    throw failure('画板目录必须是项目内的普通文件夹。');
  }
  return directory;
}

async function requireRegularFile(file) {
  const entry = await optionalStat(file);
  if (entry && (!entry.isFile() || entry.isSymbolicLink())) throw failure('画板及批注必须是普通文件。');
  return entry;
}

async function existingArtboard(directory, name) {
  const file = path.join(directory, name);
  if (!await requireRegularFile(file)) return null;
  const resolved = await fs.realpath(file);
  const actualName = path.basename(resolved);
  if (path.relative(directory, path.dirname(resolved)) !== ''
    || actualName.toLowerCase() !== name.toLowerCase() || !validArtboardName(actualName)) {
    throw failure('画板必须是项目内的普通文件。');
  }
  return { file: resolved, name: actualName };
}

async function commentArtboardName(directory, name) {
  const board = await existingArtboard(directory, name).catch(error => {
    if (error.code === 'ENOENT' || error.code === 'AGENT_HUB_INVALID_DESIGN') return null;
    throw error;
  });
  return board?.name ?? name;
}

async function readBounded(file, limit) {
  const before = await requireRegularFile(file);
  if (!before) return null;
  if (before.size > limit) throw failure(`文件超过 ${limit / 1024} KiB。`);
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const entry = await handle.stat();
    const after = await requireRegularFile(file);
    if (!entry.isFile() || !after || entry.ino !== before.ino || entry.dev !== before.dev
      || entry.ino !== after.ino || entry.dev !== after.dev) {
      throw failure('文件在读取时发生了替换，请重试。');
    }
    const bytes = Buffer.allocUnsafe(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > limit) throw failure(`文件超过 ${limit / 1024} KiB。`);
    try {
      return UTF8.decode(bytes.subarray(0, length));
    } catch {
      throw failure('画板及批注需要使用 UTF-8 保存。');
    }
  } finally {
    await handle.close();
  }
}

async function writeAtomic(file, text) {
  await requireRegularFile(file);
  const temporary = path.join(path.dirname(file), `.${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temporary, text, { flag: 'wx', mode: 0o600 });
    await requireRegularFile(file);
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

function boardMetadata(name, entry) {
  return { name, path: `${DESIGN_DIRECTORY}/${name}`, size: entry.size, modified: Math.trunc(entry.mtimeMs) };
}

async function listBoards(directory) {
  if (!directory) return [];
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const names = entries.filter(entry => entry.isFile() && validArtboardName(entry.name)).map(entry => entry.name).sort();
  const rows = [];
  for (const name of names) {
    const entry = await optionalStat(path.join(directory, name));
    if (!entry?.isFile()) continue;
    rows.push(boardMetadata(name, entry));
    if (rows.length === MAX_ARTBOARDS) break;
  }
  return rows;
}

async function readComments(directory) {
  if (!directory) return [];
  const raw = await readBounded(path.join(directory, COMMENTS_FILE), MAX_COMMENTS_BYTES);
  if (raw === null) return [];
  let comments;
  try {
    comments = JSON.parse(raw);
  } catch {
    throw failure('无法读取画板批注。请检查 comments.json 的 JSON 格式。');
  }
  if (!Array.isArray(comments) || comments.length > MAX_COMMENTS || !comments.every(validComment)
    || new Set(comments.map(comment => comment.id)).size !== comments.length) {
    throw failure('画板批注文件包含无效记录。');
  }
  return comments;
}

async function writeComments(directory, comments) {
  if (comments.length > MAX_COMMENTS) throw failure(`每个项目最多保存 ${MAX_COMMENTS} 条批注。`);
  const text = `${JSON.stringify(comments, null, 2)}\n`;
  if (Buffer.byteLength(text) > MAX_COMMENTS_BYTES) throw failure('批注文件超过 512 KiB。');
  await writeAtomic(path.join(directory, COMMENTS_FILE), text);
}

export function createDesignReview() {
  const pending = new Map();

  async function edit(root, operation) {
    const checkout = await checkoutPath(root);
    const previous = pending.get(checkout) ?? Promise.resolve();
    const transaction = previous.catch(() => {}).then(() => operation(checkout));
    pending.set(checkout, transaction);
    try {
      return await transaction;
    } finally {
      if (pending.get(checkout) === transaction) pending.delete(checkout);
    }
  }

  return {
    async list(root) {
      const directory = await designFolder(await checkoutPath(root));
      const [artboards, comments] = await Promise.all([listBoards(directory), readComments(directory)]);
      const present = new Set(artboards.map(board => board.name));
      const folded = new Set(artboards.map(board => board.name.toLowerCase()));
      const aliases = [...new Set(comments.map(comment => comment.artboard)
        .filter(name => !present.has(name) && folded.has(name.toLowerCase())))];
      const names = new Map(await Promise.all(aliases.map(async name => [name, await commentArtboardName(directory, name)])));
      return { artboards, comments: comments.map(comment => {
        const name = names.get(comment.artboard);
        return present.has(name) ? { ...comment, artboard: name } : comment;
      }) };
    },
    async read(root, filename) {
      const name = artboardName(filename);
      const directory = await designFolder(await checkoutPath(root));
      const html = directory ? await readBounded(path.join(directory, name), MAX_ARTBOARD_BYTES) : null;
      if (html === null) throw notFound(`找不到画板 ${name}。`);
      return html;
    },
    async write(root, filename, html) {
      const name = artboardName(filename);
      if (typeof html !== 'string' || html.includes('\0') || Buffer.byteLength(html) > MAX_TOOL_ARTBOARD_BYTES) {
        throw failure('画板需要使用 UTF-8 HTML，文件上限为 128 KiB。');
      }
      return edit(root, async checkout => {
        const directory = await designFolder(checkout, true);
        const existing = await existingArtboard(directory, name);
        if (!existing && (await listBoards(directory)).length >= MAX_ARTBOARDS) {
          throw failure(`每个项目最多保存 ${MAX_ARTBOARDS} 张画板。`);
        }
        const file = existing?.file ?? path.join(directory, name);
        await writeAtomic(file, html);
        return boardMetadata(existing?.name ?? name, await fs.lstat(file));
      });
    },
    async comment(root, input) {
      const { artboard, selector, bbox, line, text } = input ?? {};
      const comment = {
        id: randomUUID(), artboard: artboardName(artboard), selector: typeof selector === 'string' ? selector.trim() : '',
        // Keep the on-disk PandaCode rectangle when a note only names a selector or line.
        bbox: bbox === undefined ? { x: 0, y: 0, width: 0, height: 0 }
          : { x: bbox?.x, y: bbox?.y, width: bbox?.width, height: bbox?.height },
        ...(line === undefined ? {} : { line }),
        text: typeof text === 'string' ? text.trim() : '', status: 'open', createdAt: Date.now(),
      };
      if (!validComment(comment)) throw failure('请选择画板上的元素，并填写不超过 4000 字节的批注。');
      return edit(root, async checkout => {
        const directory = await designFolder(checkout);
        const board = directory && await existingArtboard(directory, comment.artboard);
        if (!board) throw notFound(`找不到画板 ${comment.artboard}。`);
        const saved = { ...comment, artboard: board.name };
        await writeComments(directory, [...await readComments(directory), saved]);
        return saved;
      });
    },
    async resolve(root, id, note) {
      if (typeof id !== 'string' || !COMMENT_ID.test(id)
        || (note !== undefined && (typeof note !== 'string' || Buffer.byteLength(note) > MAX_COMMENT_BYTES))) {
        throw failure('批注 ID 或处理说明无效。');
      }
      return edit(root, async checkout => {
        const directory = await designFolder(checkout);
        const comments = await readComments(directory);
        const position = comments.findIndex(comment => comment.id === id);
        if (position < 0) throw notFound('找不到这条批注。');
        const current = comments[position];
        const artboard = await commentArtboardName(directory, current.artboard);
        const resolved = { ...current, artboard, status: 'resolved', ...(note === undefined ? {} : { note }) };
        comments[position] = resolved;
        await writeComments(directory, comments);
        return resolved;
      });
    },
    async remove(root, id) {
      if (typeof id !== 'string' || !COMMENT_ID.test(id)) throw failure('批注 ID 无效。');
      return edit(root, async checkout => {
        const directory = await designFolder(checkout);
        const comments = await readComments(directory);
        const next = comments.filter(comment => comment.id !== id);
        if (next.length === comments.length) return false;
        await writeComments(directory, next);
        return true;
      });
    },
  };
}
