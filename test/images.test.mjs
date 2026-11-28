/**
 * The images of a prompt as each CLI takes them (`src/images.js`): the port of
 * PandaCode's `providers/attachments.rs`, with its three tests. The source of
 * an image differs from the reference's: DSH's attachment store
 * (`@deepseek-ai/dsh-attachment`), not a screenshot the window captured.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { ACP_HARNESSES } from '../src/harness-drivers.js';
import { MAX_IMAGES, MAX_IMAGE_BYTES, MAX_TOTAL_BYTES, imageExtension, loadImages, takesImages } from '../src/images.js';

// A valid one-pixel PNG (`attachments.rs` tests `PNG`); no UI or model inference required.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
const png = Buffer.from(PNG, 'base64');
const STORED = 'C:/Users/someone/.dsh/attachments/9f/9f0c.png';
/** An image as the engine hands it over: the bytes DSH stored, their kind, and where the host keeps the file. */
const stored = (data = png, mediaType = 'image/png', path = STORED) => ({ data, mediaType, path });
/** The first bytes of each kind the host stores (`ImageMediaType`); nothing decodes them here. */
const headers = {
  'image/jpeg': Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]),
  'image/gif': Buffer.from('GIF89a\x10\x00\x10\x00', 'latin1'),
  'image/webp': Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WEBP'), Buffer.from('VP8 ')]),
};

test('stored images are real image blocks for every harness that takes them', async () => {
  // `screenshots_are_real_image_blocks_for_every_harness`.
  assert.equal(MAX_IMAGES, 4);
  assert.equal(MAX_IMAGE_BYTES, 5 * 1024 * 1024);
  assert.equal(MAX_TOTAL_BYTES, 12 * 1024 * 1024);
  // Codex's installed app-server schema: v2 `TurnStartParams`, `LocalImageUserInput`.
  assert.deepEqual(await loadImages('codex', [stored()]), [{ type: 'localImage', path: STORED }]);
  // Cline's ACP prompt keeps only text blocks; its read_files tool opens images (`cline.rs` `image_reference`).
  assert.deepEqual(await loadImages('cline', [stored()]), [{ type: 'text', text: `Attached image: ${STORED} (open it with read_files to see it).\n\n` }]);
  // MSP `TurnInputPart`: an inline base64 image part.
  assert.deepEqual(await loadImages('muse', [stored()]), [{ type: 'image', mediaType: 'image/png', base64Data: PNG }]);
  // `mcode acp` advertises `promptCapabilities.image: false`; the turn fails
  // rather than dropping the attachment.
  assert.equal(takesImages('minimax'), false);
  await assert.rejects(loadImages('minimax', [stored()]), /does not support image attachments/);
  // ACP `ContentBlock::Image`, which Pi's RPC prompt takes as well.
  for (const harness of [...ACP_HARNESSES.filter((id) => id !== 'cline' && id !== 'grok' && id !== 'minimax'), 'pi', 'omp']) {
    const blocks = await loadImages(harness, [stored()]);
    assert.deepEqual(blocks, [{ type: 'image', mimeType: 'image/png', data: PNG }], harness);
    assert.ok(takesImages(harness), `${harness} is given images`);
  }
  assert.deepEqual(Buffer.from((await loadImages('kimi', [stored()]))[0].data, 'base64'), png);
  // The host's store answers a plain `Uint8Array` (`StoredImageAttachment`), which has none of a Buffer's own methods.
  const bytes = new Uint8Array(png.buffer, png.byteOffset, png.byteLength);
  assert.equal(Buffer.isBuffer(bytes), false);
  for (const harness of ['codex', 'cline', 'muse', 'kimi', 'pi']) {
    assert.deepEqual(await loadImages(harness, [{ data: bytes, mediaType: 'image/png', path: STORED }]), (await loadImages(harness, [stored()])), harness);
  }
  // Every message's images, in their order.
  const jpeg = Buffer.concat([headers['image/jpeg'], Buffer.alloc(16)]);
  const two = await loadImages('opencode', [stored(), stored(jpeg, 'image/jpeg', 'D:/other.jpg')]);
  assert.deepEqual(two.map((block) => [block.type, block.mimeType]), [['image', 'image/png'], ['image', 'image/jpeg']]);
  // The host stores four kinds (`ImageMediaType`); each keeps its own kind where the reference takes PNG only.
  for (const [mediaType, header] of Object.entries(headers)) {
    const data = Buffer.concat([header, Buffer.alloc(16)]);
    assert.deepEqual(await loadImages('codex', [stored(data, mediaType)]), [{ type: 'localImage', path: STORED }], mediaType);
    assert.equal((await loadImages('muse', [stored(data, mediaType)]))[0].mediaType, mediaType);
    assert.equal((await loadImages('kilo', [stored(data, mediaType)]))[0].mimeType, mediaType);
    assert.equal(imageExtension(mediaType), { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }[mediaType]);
  }

  // The Claude family: the SDK's block, on the stream input a conversation turn runs on (`claude-driver.js`).
  for (const harness of ['claude', 'glm', 'mimo']) {
    const blocks = await loadImages(harness, [stored()]);
    assert.deepEqual(blocks.map((block) => [block.type, block.source.type, block.source.media_type]), [['image', 'base64', 'image/png']], harness);
    assert.ok(takesImages(harness), `${harness} is given images`);
  }
  assert.deepEqual(Buffer.from((await loadImages('claude', [stored()]))[0].source.data, 'base64'), png);

  // A harness with no form of image input here: ZCode, Harbor.
  for (const harness of ['zcode', 'harbor', 'nope']) {
    assert.equal(takesImages(harness), false, harness);
    await assert.rejects(loadImages(harness, [stored()]), /This provider does not support image attachments/, harness);
  }
});

test('an image the host could not hand over, one that is not an image, and an oversized one fail instead of becoming text', async () => {
  // `missing_invalid_and_oversized_images_fail_instead_of_becoming_text`.
  const gone = /An image is no longer available\. Attach it again\./;
  for (const none of [undefined, null, {}, { data: png, mediaType: 'image/bmp', path: STORED }, { data: 'not bytes', mediaType: 'image/png', path: STORED }]) {
    await assert.rejects(loadImages('kimi', [none]), gone, JSON.stringify(none)?.slice(0, 40));
  }
  // A harness that names an image by a file needs the file (`PATH_HARNESSES`).
  await assert.rejects(loadImages('codex', [{ data: png, mediaType: 'image/png', path: undefined }]), gone);
  await assert.rejects(loadImages('cline', [{ data: png, mediaType: 'image/png' }]), gone);
  assert.equal((await loadImages('kimi', [{ data: png, mediaType: 'image/png' }])).length, 1, 'the others need no file');

  // Not what it says it is: the reference's PNG signature and header chunk, and the other kinds' signatures.
  const notImage = /An attached image is not an image file\. Attach it again\./;
  const text = Buffer.from('This is text, not a PNG image');
  await assert.rejects(loadImages('codex', [stored(text)]), notImage);
  await assert.rejects(loadImages('kimi', [stored(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0, 0]))]), notImage, 'the signature, but no header chunk');
  for (const mediaType of Object.keys(headers)) {
    await assert.rejects(loadImages('muse', [stored(text, mediaType)]), notImage, mediaType);
  }
  await assert.rejects(loadImages('muse', [stored(Buffer.alloc(8))]), notImage, 'nothing in it');

  // Over five megabytes (`MAX_IMAGE_BYTES`), read as the reference bounds its read.
  const large = Buffer.concat([png, Buffer.alloc(MAX_IMAGE_BYTES - png.length + 1)]);
  await assert.rejects(loadImages('kimi', [stored(large)]), /Each image must be smaller than 5 MB/);
  const exact = Buffer.concat([png, Buffer.alloc(MAX_IMAGE_BYTES - png.length)]);
  assert.equal((await loadImages('kimi', [stored(exact)])).length, 1, 'five megabytes to the byte is taken');
});

test('the count of images and their total size are bounded', async () => {
  // `image_count_and_total_bytes_are_bounded`.
  await assert.rejects(loadImages('kimi', new Array(MAX_IMAGES + 1).fill(stored())), /Attach up to 4 images per message/);
  const four = Buffer.concat([png, Buffer.alloc(4 * 1024 * 1024 - png.length + 1)]);
  await assert.rejects(loadImages('codex', [stored(four), stored(four), stored(four, 'image/png', 'D:/third.png')]), /Images in one message must total less than 12 MB/);
  assert.deepEqual(await loadImages('codex', []), []);
  assert.deepEqual(await loadImages('claude', []), [], 'nothing to hand over is nothing to refuse');
  assert.deepEqual(await loadImages('kimi', undefined), []);
  // Twelve megabytes to the byte is taken: four of three.
  const three = Buffer.concat([png, Buffer.alloc(3 * 1024 * 1024 - png.length)]);
  assert.equal((await loadImages('opencode', [stored(three), stored(three), stored(three), stored(three)])).length, 4);
  assert.equal(MAX_TOTAL_BYTES, 12 * 1024 * 1024);
});


test('Grok enforces the native edge and total-pixel minimums without changing valid attachments', async () => {
  const { default: sharp } = await import('sharp');
  for (const [width, height] of [[7, 100], [100, 7], [8, 8], [16, 31], [8, 64], [32, 16]]) {
    const bytes = await sharp({ create: { width, height, channels: 3, background: '#307bad' } }).png().toBuffer();
    const image = { mediaType: 'image/png', data: bytes };
    if (width < 8 || height < 8 || width * height < 512) await assert.rejects(loadImages('grok', [image]), /Grok Build.*8/);
    else assert.deepEqual(Buffer.from((await loadImages('grok', [image]))[0].data, 'base64'), bytes);
    assert.deepEqual(Buffer.from((await loadImages('opencode', [image]))[0].data, 'base64'), bytes);
  }
});
