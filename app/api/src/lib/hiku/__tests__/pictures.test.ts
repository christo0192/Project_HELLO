/**
 * M047 pasted pictures: the upload pipeline's checks (lib/hiku/pictures.ts) and the store's owner scoping. Real PNGs
 * from the evaluation's own generator; JPEG and WebP built by hand (headers only: nothing is decoded here).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Scanner } from '../../malware-scanner.js';
import { MemoryHikuPictureStore } from '../picture-store.js';
import { HIKU_PICTURE_TEXT } from '../picture-messages.js';
import { HIKU_PICTURE_MAX_BYTES, picturesCard, picturesOfCard, processPictureUpload, readPictureInfo } from '../pictures.js';
import { FIXTURE_PICTURES, noteWithOrder, tableThreeRows } from '../../../../scripts/hiku-eval/fixture-pictures.js';

const clean: Scanner = { name: 'test', async scan() { return { safe: true, status: 'clean', detail: '' }; } };
const infected: Scanner = { name: 'test', async scan() { return { safe: false, status: 'infected', detail: '' }; } };
const broken: Scanner = { name: 'test', async scan() { throw new Error('boom'); } };
const stale: Scanner = { name: 'test', async scan() { return { safe: false, status: 'scanner_signatures_stale', detail: '' }; } };

/** A minimal JPEG: SOI, one APP0, a baseline frame header of the given size, SOS, a few bytes, EOI. */
function jpeg(width: number, height: number): Buffer {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x01, 0x01, 0x11, 0x00]);
  const sos = Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, sos, Buffer.alloc(8, 0x11), Buffer.from([0xff, 0xd9])]);
}

function riff(kind: string, body: Buffer): Buffer {
  const chunk = Buffer.concat([Buffer.from(kind, 'latin1'), (() => { const l = Buffer.alloc(4); l.writeUInt32LE(body.length, 0); return l; })(), body]);
  const head = Buffer.alloc(12);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(4 + chunk.length, 4);
  head.write('WEBP', 8, 'latin1');
  return Buffer.concat([head, chunk]);
}

function webpLossy(width: number, height: number): Buffer {
  const body = Buffer.alloc(20);
  body.set([0x10, 0x02, 0x00, 0x9d, 0x01, 0x2a], 0);
  body.writeUInt16LE(width, 6);
  body.writeUInt16LE(height, 8);
  return riff('VP8 ', body);
}

function webpLossless(width: number, height: number): Buffer {
  const body = Buffer.alloc(12);
  body[0] = 0x2f;
  body.writeUInt32LE((width - 1) | ((height - 1) << 14), 1);
  return riff('VP8L', body);
}

function webpExtended(width: number, height: number): Buffer {
  const body = Buffer.alloc(18);
  body.writeUIntLE(width - 1, 4, 3);
  body.writeUIntLE(height - 1, 7, 3);
  return riff('VP8X', body);
}

describe('readPictureInfo: the real type and size from the bytes', () => {
  it('reads a PNG, a JPEG and the three WebP kinds', () => {
    expect(readPictureInfo(tableThreeRows())).toEqual({ mime: 'image/png', width: 640, height: 280 });
    expect(readPictureInfo(noteWithOrder())).toEqual({ mime: 'image/png', width: 760, height: 240 });
    expect(readPictureInfo(jpeg(1200, 800))).toEqual({ mime: 'image/jpeg', width: 1200, height: 800 });
    expect(readPictureInfo(webpLossy(300, 200))).toEqual({ mime: 'image/webp', width: 300, height: 200 });
    expect(readPictureInfo(webpLossless(301, 201))).toEqual({ mime: 'image/webp', width: 301, height: 201 });
    expect(readPictureInfo(webpExtended(1568, 900))).toEqual({ mime: 'image/webp', width: 1568, height: 900 });
  });

  it('refuses everything that is not a whole picture of those three types', () => {
    const png = tableThreeRows();
    const cases: Record<string, Buffer> = {
      text: Buffer.from('plain words, not a picture at all'),
      pdf: Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n'),
      gif: Buffer.from('GIF89a\x01\x00\x01\x00\x80\x00\x00\xff\xff\xff\x00\x00\x00;'),
      svg: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script></svg>'),
      pngWithTrailingData: Buffer.concat([png, Buffer.from('<script>alert(1)</script>')]),
      pngTruncated: png.subarray(0, png.length - 20),
      pngBadHeader: Buffer.concat([png.subarray(0, 12), Buffer.from('XXXX'), png.subarray(16)]),
      jpegTrailingData: Buffer.concat([jpeg(100, 100), Buffer.from('PK\x03\x04')]),
      jpegNoFrame: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xd9, 0, 0, 0, 0]),
      webpTrailingData: Buffer.concat([webpLossy(10, 10), Buffer.from('extra')]),
      webpShort: Buffer.from('RIFF\x04\x00\x00\x00WEBP'),
      empty: Buffer.alloc(0),
    };
    for (const [name, bytes] of Object.entries(cases)) expect(readPictureInfo(bytes), name).toBeNull();
  });
});

describe('the evaluation fixture pictures', () => {
  it('the committed files are exactly what the generator writes (no real person, no drift)', () => {
    for (const [name, make] of Object.entries(FIXTURE_PICTURES)) {
      const committed = readFileSync(new URL(`../../../../scripts/hiku-eval/fixtures/pictures/${name}.png`, import.meta.url));
      expect(committed.equals(make()), name).toBe(true);
      expect(readPictureInfo(committed)?.mime).toBe('image/png');
    }
  });
});

describe('processPictureUpload', () => {
  it('stores nothing for a refused picture and says why in the server\'s own words', async () => {
    expect(await processPictureUpload(Buffer.from('not a picture'), { scanner: clean })).toMatchObject({ ok: false, status: 422, code: 'unsupported_picture', message: HIKU_PICTURE_TEXT.unsupported });
    expect(await processPictureUpload(Buffer.alloc(0), { scanner: clean })).toMatchObject({ ok: false, status: 422, code: 'unsupported_picture' });
    const big = Buffer.concat([tableThreeRows().subarray(0, 33), Buffer.alloc(HIKU_PICTURE_MAX_BYTES + 1)]);
    expect(await processPictureUpload(big, { scanner: clean })).toMatchObject({ ok: false, status: 413, code: 'picture_too_large', message: HIKU_PICTURE_TEXT.tooLarge });
    // Sizes: 4097 on a side, and 4096 x 4096 + 1 pixel over 16 million.
    expect(await processPictureUpload(jpeg(4097, 100), { scanner: clean })).toMatchObject({ ok: false, status: 422, code: 'picture_dimensions' });
    expect(await processPictureUpload(webpLossless(4096, 4096), { scanner: clean })).toMatchObject({ ok: true });
    expect(await processPictureUpload(jpeg(0, 100), { scanner: clean })).toMatchObject({ ok: false, code: 'picture_dimensions' });
    expect(await processPictureUpload(tableThreeRows(), { scanner: infected })).toEqual({ ok: false, status: 422, code: 'not_clean', reason: 'infected', message: HIKU_PICTURE_TEXT.infected });
    expect(await processPictureUpload(tableThreeRows(), { scanner: stale })).toMatchObject({ ok: false, code: 'not_clean', reason: 'scanner_signatures_stale', message: HIKU_PICTURE_TEXT.notScanned });
    expect(await processPictureUpload(tableThreeRows(), { scanner: broken })).toMatchObject({ ok: false, code: 'not_clean', reason: 'scanner_error' });
  });

  it('keeps the real type, size and a hash for a clean picture', async () => {
    const png = tableThreeRows();
    const result = await processPictureUpload(png, { scanner: clean });
    expect(result).toMatchObject({ ok: true, mime: 'image/png', width: 640, height: 280, bytes: png.length });
    expect(result.ok && result.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('what a message records', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  it('reads a pictures card field by field, and anything odd as none', () => {
    const card = picturesCard([{ id, mime: 'image/png', width: 1, height: 2, bytes: 3 }]);
    expect(picturesOfCard(card)).toEqual([{ id, mime: 'image/png', width: 1, height: 2, bytes: 3 }]);
    expect(picturesOfCard(null)).toEqual([]);
    expect(picturesOfCard({ type: 'confirm', pictures: [{ id, mime: 'image/png' }] })).toEqual([]);
    expect(picturesOfCard({ type: 'pictures', pictures: [{ id: 'nope', mime: 'image/png' }, { id, mime: 'image/gif' }, 7, null] })).toEqual([]);
    expect(picturesOfCard({ type: 'pictures', pictures: Array.from({ length: 9 }, () => ({ id, mime: 'image/png', width: 1, height: 1, bytes: 1 })) })).toHaveLength(4);
  });
});

describe('the picture store reads only for the owner and the chat', () => {
  it('another owner, another chat and a missing id all read as nothing; a claim takes only the owner\'s pictures of that chat', async () => {
    const store = new MemoryHikuPictureStore();
    const png = tableThreeRows();
    const mine = await store.insert({ conversationId: 'chat-a', ownerId: 'user-1', mime: 'image/png', bytes: png.length, width: 640, height: 280, sha256: 'a'.repeat(64), data: png });
    expect(await store.read(mine.id, 'user-1', 'chat-a')).not.toBeNull();
    expect(await store.read(mine.id, 'user-2', 'chat-a')).toBeNull();
    expect(await store.read(mine.id, 'user-1', 'chat-b')).toBeNull();
    expect(await store.read('00000000-0000-4000-8000-000000000000', 'user-1', 'chat-a')).toBeNull();
    expect((await store.readMany([mine.id], 'user-2', 'chat-a')).size).toBe(0);
    expect(await store.claim([mine.id], 'user-2', 'chat-a', 'm1')).toBeNull();
    expect(await store.claim([mine.id], 'user-1', 'chat-b', 'm1')).toBeNull();
    expect(await store.countPending('chat-a', 'user-1')).toBe(1);
    expect(await store.claim([mine.id], 'user-1', 'chat-a', 'm1')).toEqual([{ id: mine.id, mime: 'image/png', bytes: png.length, width: 640, height: 280 }]);
    expect(await store.countPending('chat-a', 'user-1')).toBe(0);
    // A later message of the same chat may take it again (Retry); releasing lets go of this message's hold only.
    expect(await store.claim([mine.id], 'user-1', 'chat-a', 'm2')).not.toBeNull();
    await store.release([mine.id], 'user-1', 'chat-a', 'm1');
    expect(await store.countPending('chat-a', 'user-1')).toBe(0);
    await store.release([mine.id], 'user-1', 'chat-a', 'm2');
    expect(await store.countPending('chat-a', 'user-1')).toBe(1);
  });
});
