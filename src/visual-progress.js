import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { imageCodec } from './image-codec.js';

const require = createRequire(import.meta.url);
const MiB = 1024 * 1024;
const MAX_IMAGE = 8 * MiB;
const MAX_SVG = 64 * 1024;
const MAX_SNAPSHOTS = 200;
const MAX_SESSION_BYTES = 256 * MiB;
const MAX_PIXELS = 32_000_000;
const MAX_SIDE = 16_384;
const SVG_NS = 'http://www.w3.org/2000/svg';
const SHAPES = new Set(['box', 'circle', 'arrow', 'pin', 'highlight']);
const TONES = new Set(['accent', 'info', 'success', 'warning', 'danger']);
const FORMATS = { png: 'png', jpg: 'jpeg', jpeg: 'jpeg', webp: 'webp', gif: 'gif' };
const mimeOf = format => `image/${format}`;
const invalid = message => Object.assign(new Error(message), { code: 'AGENT_HUB_INVALID' });
const missing = () => Object.assign(new Error('此会话中没有这张进度快照。'), { code: 'AGENT_HUB_NOT_FOUND' });

function sessionOf(value) {
  if (typeof value !== 'string' || !/^[a-z0-9_:-]{1,160}$/i.test(value)) throw invalid('请选择有效会话。');
  return value;
}

function hasOnly(record, fields) {
  return record && typeof record === 'object' && !Array.isArray(record) && Object.keys(record).every(key => fields.includes(key));
}

function textOf(value, max, name, required = false, multiline = false) {
  if (value == null && !required) return undefined;
  if (typeof value !== 'string') throw invalid(`${name}必须是文字。`);
  const text = value.trim();
  if (required && !text) throw invalid(`请输入${name}。`);
  if (Array.from(text).length > max || /\p{Cc}/u.test(multiline ? text.replace(/[\t\r\n]/g, '') : text)) {
    throw invalid(`${name}最多允许 ${max} 个字符。`);
  }
  return text || undefined;
}

function annotationsOf(value) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > 24) throw invalid('每张快照最多可添加 24 个标记。');
  const coordinates = ['x', 'y', 'w', 'h', 'x2', 'y2'];
  return value.map((mark, index) => {
    const fail = () => invalid(`标记 ${index + 1} 的形状、坐标或颜色无效。`);
    if (!hasOnly(mark, ['type', 'tone', 'label', ...coordinates]) || !SHAPES.has(mark.type)
      || (mark.tone != null && !TONES.has(mark.tone))) throw fail();
    const required = mark.type === 'arrow' ? ['x', 'y', 'x2', 'y2']
      : mark.type === 'pin' ? ['x', 'y'] : ['x', 'y', 'w', 'h'];
    if (required.some(key => mark[key] == null)) throw fail();
    const label = textOf(mark.label, 160, '标记文字');
    const result = { type: mark.type, tone: mark.tone ?? 'accent', ...(label ? { label } : {}) };
    for (const key of coordinates) {
      const position = mark[key];
      if (position == null) continue;
      if (!Number.isFinite(position) || position < 0 || position > 1) throw fail();
      result[key] = position;
    }
    return result;
  });
}

function draftOf(args) {
  if (!hasOnly(args, ['title', 'note', 'annotations', 'image', 'svg'])) throw invalid('快照参数无效。');
  const title = textOf(args.title, 120, '标题', true);
  const note = textOf(args.note, 1000, '说明', false, true);
  const image = textOf(args.image, 4096, '截图路径');
  if (args.svg != null && (typeof args.svg !== 'string' || Buffer.byteLength(args.svg) > MAX_SVG)) {
    throw invalid('SVG 草图最多 64 KiB。');
  }
  const svg = args.svg?.trim();
  if (Boolean(image) === Boolean(svg)) throw invalid('请提供截图路径或 SVG 草图中的一项。');
  return { title, note, annotations: annotationsOf(args.annotations), image, svg };
}

function sameFile(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size
    && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

async function workspaceImage(cwd, name) {
  const relative = name.replaceAll('\\', '/');
  const parts = relative.split('/').filter(part => part !== '.');
  const extension = path.extname(relative).slice(1).toLowerCase();
  if (!Object.hasOwn(FORMATS, extension)) throw invalid('截图必须是 PNG、JPEG、WebP 或 GIF。');
  if (!parts.length || parts.some(part => !part || part === '..' || part.toLowerCase() === '.git'
    || /[:\p{Cc}]/u.test(part) || /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw invalid('截图路径必须相对于项目目录。');
  }
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) throw invalid('当前会话没有项目目录。');
  let file;
  try {
    const root = await realpath(cwd);
    let target = root;
    let initial;
    for (const part of parts) {
      target = path.join(target, part);
      initial = await lstat(target, { bigint: true });
      if (initial.isSymbolicLink()) throw invalid('截图路径不能经过链接。');
    }
    const canonicalRelative = path.normalize(parts.join(path.sep));
    const sameLocation = async () => {
      const observed = path.relative(root, await realpath(target));
      return process.platform === 'win32' ? observed.toLowerCase() === canonicalRelative.toLowerCase() : observed === canonicalRelative;
    };
    if (!initial.isFile() || initial.size > BigInt(MAX_IMAGE) || !(await sameLocation())) {
      throw invalid('请提供项目内不超过 8 MiB 的截图文件。');
    }
    file = await open(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const opened = await file.stat({ bigint: true });
    if (!sameFile(initial, opened)) throw invalid('截图文件在读取时发生了变化。');
    const bytes = Buffer.alloc(Number(opened.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw invalid('截图文件在读取时发生了变化。');
      offset += bytesRead;
    }
    if (!sameFile(opened, await file.stat({ bigint: true })) || !sameFile(opened, await lstat(target, { bigint: true }))
      || !(await sameLocation())) throw invalid('截图文件在读取时发生了变化。');
    return { bytes, format: FORMATS[extension] };
  } catch (error) {
    if (error?.code === 'AGENT_HUB_INVALID') throw error;
    throw invalid('无法读取项目内的截图。');
  } finally {
    await file?.close();
  }
}

const ELEMENTS = new Set(['svg', 'g', 'defs', 'title', 'desc', 'rect', 'circle', 'ellipse', 'line', 'polygon', 'polyline', 'path',
  'text', 'tspan', 'linearGradient', 'radialGradient', 'stop']);
const TEXT_ELEMENTS = new Set(['title', 'desc', 'text', 'tspan']);
const ATTRIBUTES = new Set(`xmlns viewBox width height preserveAspectRatio id x y x1 x2 y1 y2 cx cy r rx ry fx fy fr
  d points fill fill-rule fill-opacity stroke stroke-width stroke-linecap stroke-linejoin stroke-miterlimit stroke-opacity
  stroke-dasharray stroke-dashoffset opacity transform color vector-effect text-anchor dominant-baseline alignment-baseline
  font-family font-size font-style font-weight letter-spacing dx dy gradientUnits gradientTransform spreadMethod offset stop-color
  stop-opacity`.split(/\s+/));
const SAFE_ENTITIES = /&(?!(?:amp|lt|gt|quot|apos|#[0-9]{1,7}|#x[0-9a-fA-F]{1,6});)/;
const NUMBERS = /[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/gi;
const safeNumeric = value => [...value.matchAll(NUMBERS)].every(([number]) => Math.abs(Number(number)) <= 1_000_000);
const passiveSvgError = () => invalid('SVG 草图仅支持静态形状、文字和本地渐变。请移除脚本、外部资源和不支持的标记。');

function safeSvgAttribute(key, value) {
  if (key === 'xmlns') return value === SVG_NS;
  if (key === 'id') return /^[a-z_][\w.-]{0,127}$/i.test(value);
  if (/^url\(#[a-z_][\w.-]{0,127}\)$/i.test(value)) return key === 'fill' || key === 'stroke';
  if (key === 'd') return /^[mzlhtcsqvae\d\s+.,-]*$/i.test(value) && safeNumeric(value);
  // Attribute values cannot carry CSS declarations, resource references or XML entities.
  return /^[\p{L}\p{N}\s#,%.()+-]*$/u.test(value) && !/\b(?:url|var|attr)\s*\(/i.test(value) && safeNumeric(value);
}

function svgDimensions(attributes) {
  const dimension = key => {
    const raw = attributes.get(key);
    if (raw === undefined) return null;
    if (!/^(?:\d+(?:\.\d+)?|\.\d+)(?:px)?$/.test(raw)) throw invalid('SVG 草图尺寸必须使用像素。');
    return Number.parseFloat(raw);
  };
  const viewBox = attributes.get('viewBox')?.trim().split(/[\s,]+/).map(Number);
  if (viewBox && (viewBox.length !== 4 || viewBox.some(n => !Number.isFinite(n)) || viewBox[2] <= 0 || viewBox[3] <= 0)) {
    throw invalid('SVG 草图的 viewBox 无效。');
  }
  let width = dimension('width');
  let height = dimension('height');
  if (width == null && viewBox) width = height == null ? viewBox[2] : height * viewBox[2] / viewBox[3];
  if (height == null && viewBox) height = width * viewBox[3] / viewBox[2];
  if (!(width > 0 && height > 0 && width <= 4096 && height <= 4096 && width * height <= 16_000_000)) {
    throw invalid('SVG 草图需要有效尺寸，每边最多 4096 像素。');
  }
  return { width, height };
}

/** Validate every tag and attribute before giving passive SVG to the rasterizer. */
function passiveSvg(body) {
  const clean = body.replace(/^\uFEFF/, '').replace(/^<\?xml\s+version=["']1\.0["'](?:\s+encoding=["']UTF-8["'])?\s*\?>\s*/i, '');
  const tokens = /<!--[\s\S]*?-->|<[^<>]+>|[^<>]+/gy;
  const stack = [];
  const output = [];
  let end = 0;
  let count = 0;
  let root = false;
  for (const [token] of clean.matchAll(tokens)) {
    end += token.length;
    if (token.startsWith('<!--')) continue;
    if (token[0] !== '<') {
      if (token.trim() && (!TEXT_ELEMENTS.has(stack.at(-1)) || SAFE_ENTITIES.test(token)
        || /\p{Cc}/u.test(token.replace(/[\t\r\n]/g, '')))) throw passiveSvgError();
      output.push(token);
      continue;
    }
    const closing = /^<\/([A-Za-z][A-Za-z0-9]*)\s*>$/.exec(token);
    if (closing) {
      if (stack.pop() !== closing[1]) throw passiveSvgError();
      output.push(`</${closing[1]}>`);
      continue;
    }
    const opening = /^<([A-Za-z][A-Za-z0-9]*)([\s\S]*?)\s*(\/?)>$/.exec(token);
    const name = opening?.[1];
    if (!ELEMENTS.has(name) || stack.length >= 32 || ++count > 2000
      || (name === 'svg' ? root : !stack.length)) throw passiveSvgError();
    const attributes = new Map();
    const source = opening[2].trimEnd();
    const pattern = /\s+([A-Za-z][A-Za-z0-9-]*)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/gy;
    let attrEnd = 0;
    for (const match of source.matchAll(pattern)) {
      attrEnd += match[0].length;
      const key = match[1], value = match[2] ?? match[3];
      if (!ATTRIBUTES.has(key) || attributes.has(key) || !safeSvgAttribute(key, value)
        || (key === 'xmlns' && name !== 'svg')) throw passiveSvgError();
      attributes.set(key, value);
    }
    if (attrEnd !== source.length) throw passiveSvgError();
    if (name === 'svg') {
      const { width, height } = svgDimensions(attributes);
      attributes.set('xmlns', SVG_NS);
      attributes.set('width', width);
      attributes.set('height', height);
      root = true;
    }
    output.push(`<${name}${[...attributes].map(([key, value]) => ` ${key}="${value}"`).join('')}${opening[3]}>`);
    if (!opening[3]) stack.push(name);
  }
  if (end !== clean.length || !root || stack.length) throw passiveSvgError();
  return Buffer.from(output.join(''));
}

function matchesFormat(bytes, format) {
  switch (format) {
    case 'png': return bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
    case 'jpeg': return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
    case 'gif': return ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6));
    case 'webp': return bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
    default: return false;
  }
}

async function prepare(cwd, draft) {
  const source = draft.image ? await workspaceImage(cwd, draft.image) : { bytes: passiveSvg(draft.svg), format: 'svg' };
  const sharp = imageCodec();
  const options = { limitInputPixels: MAX_PIXELS, failOn: 'warning', pages: 1 };
  try {
    let { bytes, format } = source;
    if (format === 'svg') {
      bytes = await sharp(bytes, options).png().toBuffer();
      format = 'png';
      if (bytes.length > MAX_IMAGE) throw invalid('SVG 草图渲染后超过 8 MiB。');
    }
    if (!matchesFormat(bytes, format)) throw invalid('截图内容与文件格式不符。');
    const { width, height, pages = 1, hasAlpha, orientation, format: detected } = await sharp(bytes, options).metadata();
    if (detected !== format || !(width > 0 && height > 0 && width <= MAX_SIDE && height <= MAX_SIDE
      && width * height <= MAX_PIXELS && pages <= 256 && width * height * pages <= 128_000_000)) {
      throw invalid('快照图片超出支持的像素或帧数范围。');
    }
    const image = sharp(bytes, options).autoOrient().resize(320, 320, { fit: 'inside', withoutEnlargement: true });
    const thumbnail = await (hasAlpha ? image.png() : image.jpeg({ quality: 80 })).toBuffer();
    const dimensions = orientation >= 5 && orientation <= 8 ? { width: height, height: width } : { width, height };
    return { ...dimensions, mime: mimeOf(format), bytes, thumbMime: hasAlpha ? 'image/png' : 'image/jpeg', thumbnail };
  } catch (error) {
    if (error?.code === 'AGENT_HUB_INVALID') throw error;
    throw invalid('快照图片无法解码。');
  }
}

/** Store screenshots and rendered sketches with their session metadata in one transaction. */
export function createVisualProgress({ directory, now = Date.now }) {
  const file = path.join(directory, 'visual-progress.sqlite');
  let store;
  let closed = false;
  function database(create = false) {
    if (closed) throw new Error('The progress store is closed.');
    if (store) return store;
    if (!create && !fs.existsSync(file)) return null;
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const existing = fs.lstatSync(file, { throwIfNoEntry: false });
    if (existing && !existing.isFile()) throw invalid('进度快照数据库必须是普通文件。');
    const { DatabaseSync } = require('node:sqlite');
    const next = new DatabaseSync(file);
    try {
      next.exec(`PRAGMA busy_timeout=3000;
        CREATE TABLE IF NOT EXISTS snapshots(
          session TEXT NOT NULL, id TEXT NOT NULL, iteration INTEGER NOT NULL,
          title TEXT NOT NULL, note TEXT, kind TEXT NOT NULL, annotations TEXT NOT NULL, createdAt INTEGER NOT NULL,
          width INTEGER NOT NULL, height INTEGER NOT NULL, mime TEXT NOT NULL, bytes BLOB NOT NULL,
          thumbMime TEXT NOT NULL, thumbnail BLOB NOT NULL,
          PRIMARY KEY(session,id), UNIQUE(session,iteration));`);
      if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
      store = next;
      return store;
    } catch (error) {
      next.close();
      throw error;
    }
  }

  return {
    async list(sessionId) {
      const session = sessionOf(sessionId);
      return (database()?.prepare(`SELECT id,iteration,title,note,kind,annotations,createdAt,width,height
        FROM snapshots WHERE session=? ORDER BY iteration`).all(session) ?? [])
        .map(({ note, annotations, ...row }) => ({ ...row, ...(note ? { note } : {}), annotations: JSON.parse(annotations) }));
    },
    async publish(sessionId, cwd, args, { signal } = {}) {
      signal?.throwIfAborted();
      const session = sessionOf(sessionId);
      const draft = draftOf(args);
      const media = await prepare(cwd, draft);
      signal?.throwIfAborted();
      const target = database(true);
      target.exec('BEGIN IMMEDIATE');
      try {
        const { count, recent, used } = target.prepare(`SELECT COUNT(*) AS count, COALESCE(MAX(iteration),0) AS recent,
          COALESCE(SUM(length(bytes)+length(thumbnail)+length(CAST(annotations AS BLOB))+length(CAST(title AS BLOB))
            +COALESCE(length(CAST(note AS BLOB)),0)),0) AS used
          FROM snapshots WHERE session=?`).get(session);
        if (count >= MAX_SNAPSHOTS) throw invalid('此会话最多可保存 200 张进度快照。');
        const annotations = JSON.stringify(draft.annotations);
        if (used + media.bytes.length + media.thumbnail.length + Buffer.byteLength(annotations + draft.title + (draft.note ?? '')) > MAX_SESSION_BYTES) {
          throw invalid('此会话的进度快照已达到 256 MiB。');
        }
        const snapshot = { id: randomUUID(), iteration: recent + 1, title: draft.title, ...(draft.note ? { note: draft.note } : {}),
          kind: draft.image ? 'image' : 'idea', annotations: draft.annotations, createdAt: now(), width: media.width, height: media.height };
        target.prepare(`INSERT INTO snapshots(session,id,iteration,title,note,kind,annotations,createdAt,width,height,mime,bytes,thumbMime,thumbnail)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(session, snapshot.id, snapshot.iteration, snapshot.title, snapshot.note ?? null,
          snapshot.kind, annotations, snapshot.createdAt, snapshot.width, snapshot.height, media.mime, media.bytes, media.thumbMime, media.thumbnail);
        target.exec('COMMIT');
        return snapshot;
      } catch (error) {
        target.exec('ROLLBACK');
        throw error;
      }
    },
    async media(sessionId, id, thumbnail = false) {
      const session = sessionOf(sessionId);
      if (typeof id !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id)) throw missing();
      const sql = thumbnail ? 'SELECT thumbMime AS mime,thumbnail AS bytes' : 'SELECT mime,bytes';
      const row = database()?.prepare(`${sql} FROM snapshots WHERE session=? AND id=?`).get(session, id.toLowerCase());
      if (!row) throw missing();
      return { dataUrl: `data:${row.mime};base64,${Buffer.from(row.bytes).toString('base64')}` };
    },
    async clear(sessionId) {
      const session = sessionOf(sessionId);
      return (database()?.prepare('DELETE FROM snapshots WHERE session=?').run(session).changes ?? 0) > 0;
    },
    async close() {
      closed = true;
      store?.close();
      store = null;
    },
  };
}
