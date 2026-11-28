/**
 * The images of a prompt as the CLI answering it takes them: the port of
 * PandaCode's `providers/attachments.rs` `load`.
 *
 * The reference reads PNG screenshots from files its window captured. Here an
 * image is one DSH stored for the message (`ctx.attachments`,
 * `@deepseek-ai/dsh-attachment`): its bytes come from `readImage`, and the path
 * Codex and Cline name is `imageHostPath`'s, or a private copy of the bytes
 * where the host keeps no file of it. So a stored image keeps its own kind
 * (PNG, JPEG, WebP or GIF, `ImageMediaType`), where the reference takes PNG
 * only because a screenshot is one. The bounds are the reference's, being what
 * the CLIs take: at most four images in a message, five megabytes each, twelve
 * in all.
 *
 * What each harness is sent is the reference's table:
 *
 *   claude, glm,   { type: 'image', source: { type: 'base64', media_type, data } }
 *   mimo           (a user message on Claude's stream input, `claude-driver.js`)
 *   codex          { type: 'localImage', path }
 *                  (the app-server's v2 `TurnStartParams`, `LocalImageUserInput`)
 *   cline          { type: 'text', text }
 *                  (its ACP prompt keeps text only; `cline.rs` `image_reference`)
 *   muse           { type: 'image', mediaType, base64Data }
 *                  (MSP `TurnInputPart`, an inline image)
 *   ACP, Pi, omp   { type: 'image', mimeType, data }
 *                  (ACP `ContentBlock::Image`; Pi's RPC prompt takes the same)
 *
 * A harness outside the table is refused, as there. The Claude family takes
 * images only on the stream input a conversation turn runs on; a worker's
 * one-shot argv still has no form of image input (`adapters.js`
 * `buildInvocation` refuses one).
 */

import { imageCodec } from './image-codec.js';
import { ACP_LAUNCH } from './acp-harnesses.js';

export const MAX_IMAGES = 4;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 12 * 1024 * 1024;

/** The harnesses answered through ACP (`harness-drivers.js` `ACP_HARNESSES`). */
const ACP_HARNESSES = new Set(Object.keys(ACP_LAUNCH));
/** Pi and Oh My Pi answer through their RPC, whose prompt takes ACP's image block. */
const RPC_HARNESSES = new Set(['pi', 'omp']);
/** The Claude family (`claude-family.js`): Claude Code's binary, on the stream input of a conversation turn. */
const CLAUDE_HARNESSES = new Set(['claude', 'glm', 'mimo']);
/** The harnesses that name an image by a file of it on this machine. */
const PATH_HARNESSES = new Set(['codex', 'cline']);
/** `ImageMediaType`: what the host stores, and so what may be handed over. */
const MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

const EXTENSIONS = Object.freeze({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' });

/** Whether `data` begins with these bytes. It is the `Uint8Array` the host's store answers, not a Buffer. */
const startsWith = (data, bytes) => bytes.every((byte, index) => data[index] === byte);
/** `PNG_SIGNATURE`, and the name of the chunk a PNG begins with. */
const PNG_SIGNATURE = Object.freeze([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const latin = (data, start, end) => String.fromCharCode(...data.subarray(start, end));

/** Whether the first bytes are the signature of the image's kind. */
function isImage(data, mediaType) {
  if (data.length < 12) return false;
  if (mediaType === 'image/png') {
    return startsWith(data, PNG_SIGNATURE) && latin(data, 12, 16) === 'IHDR';
  }
  if (mediaType === 'image/jpeg') return startsWith(data, [0xff, 0xd8, 0xff]);
  if (mediaType === 'image/gif') return ['GIF87a', 'GIF89a'].includes(latin(data, 0, 6));
  return latin(data, 0, 4) === 'RIFF' && latin(data, 8, 12) === 'WEBP';
}

/** Harnesses that answer over ACP but refuse image prompt blocks. */
const NO_IMAGE_HARNESSES = new Set(['minimax']);

/** takesImages(harness) -> whether images are handed to the CLI that answers. */
export function takesImages(harness) {
  return !NO_IMAGE_HARNESSES.has(harness)
    && (CLAUDE_HARNESSES.has(harness) || harness === 'codex' || harness === 'muse' || ACP_HARNESSES.has(harness) || RPC_HARNESSES.has(harness));
}

/** The extension a private copy of a stored image is written with. */
export function imageExtension(mediaType) {
  return EXTENSIONS[mediaType] ?? 'img';
}

/** Validate the count and provider before reading stored attachments. */
export function validateImageRequest(harness, count) {
  if (count > MAX_IMAGES) throw new Error(`Attach up to ${MAX_IMAGES} images per message`);
  if (count > 0 && !takesImages(harness)) throw new Error('This provider does not support image attachments');
}

/**
 * loadImages(harness, images) -> the blocks the harness is sent
 *
 * `images` are the stored images of the new messages, in their order: `{ data,
 * mediaType, path }` (`path` only where the harness names a file). Empty, or
 * the reference's blocks. Over its bounds, an image the host could not hand
 * over, one that is not what it says it is, or a harness that takes none:
 * throws, and the turn fails instead of the image quietly becoming text
 * (`attachments.rs` `missing_invalid_and_oversized_images_fail_instead_of_becoming_text`).
 */
export async function loadImages(harness, images) {
  const list = Array.isArray(images) ? images : [];
  validateImageRequest(harness, list.length);
  if (list.length === 0) return [];
  const names = PATH_HARNESSES.has(harness);
  let total = 0;
  const blocks = [];
  for (const image of list) {
    const data = image?.data;
    const mediaType = image?.mediaType;
    const available = data instanceof Uint8Array && MEDIA_TYPES.has(mediaType) && (!names || typeof image.path === 'string');
    if (!available) throw new Error('An image is no longer available. Attach it again.');
    if (data.byteLength > MAX_IMAGE_BYTES) throw new Error('Each image must be smaller than 5 MB');
    total += data.byteLength;
    if (total > MAX_TOTAL_BYTES) throw new Error('Images in one message must total less than 12 MB');
    if (!isImage(data, mediaType)) throw new Error('An attached image is not an image file. Attach it again.');
    if (harness === 'grok') {
      // Grok Build drops undersized images before the model request, then completes the
      // text-only turn. Inspect metadata without re-encoding the attachment.
      const sharp = imageCodec();
      const { width, height, pageHeight } = await sharp(data).metadata();
      const frameHeight = pageHeight ?? height;
      if (width < 8 || frameHeight < 8 || width * frameHeight < 512) {
        throw new Error('Grok Build 要求图片宽和高均至少为 8 像素，且总像素至少为 512。请放大图片后重试。');
      }
    }
    if (CLAUDE_HARNESSES.has(harness)) {
      blocks.push({ type: 'image', source: { type: 'base64', media_type: mediaType, data: Buffer.from(data).toString('base64') } });
    } else if (harness === 'codex') blocks.push({ type: 'localImage', path: image.path });
    else if (harness === 'cline') blocks.push({ type: 'text', text: `Attached image: ${image.path} (open it with read_files to see it).\n\n` });
    else if (harness === 'muse') blocks.push({ type: 'image', mediaType, base64Data: Buffer.from(data).toString('base64') });
    else blocks.push({ type: 'image', mimeType: mediaType, data: Buffer.from(data).toString('base64') });
  }
  return blocks;
}

export default { MAX_IMAGES, MAX_IMAGE_BYTES, MAX_TOTAL_BYTES, imageExtension, loadImages, takesImages, validateImageRequest };
