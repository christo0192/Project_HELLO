/**
 * Pasted pictures, the page's rules (M047): which files are taken, how one is made ready (downscaled to a long edge of
 * 1568 px and written out again, so camera metadata does not travel), the 5 MB limit after that, what a stored message
 * says about its pictures, and that the refusal sentences are the server's own.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api-client';
import { HIKU_PICTURE_TEXT } from '../copy';
import { pictureErrorText } from '../picture-drafts';
import {
  fitEdge,
  parsePicturesCard,
  PICTURE_MAX_BYTES,
  PICTURE_MAX_DECODED_PIXELS,
  PICTURE_MAX_EDGE,
  precheckPicture,
  preparePicture,
  type PictureCodec,
} from '../pictures';

const file = (type: string, size = 1000) => {
  const f = new File(['x'], 'IMG_0001 (home address).jpg', { type });
  Object.defineProperty(f, 'size', { value: size });
  return f;
};

function codec(over: { width?: number; height?: number; sizes?: number[]; types?: string[]; decodeThrows?: boolean; encodeNull?: boolean } = {}) {
  const encode = vi.fn(async (_source: unknown, _w: number, _h: number, type: string) => {
    if (over.encodeNull) return null;
    const size = (over.sizes ?? [1000]).shift() ?? 1000;
    const blob = new Blob(['x'], { type: over.types?.shift() ?? type });
    Object.defineProperty(blob, 'size', { value: size });
    return blob;
  });
  const close = vi.fn();
  const impl: PictureCodec = {
    decode: async () => {
      if (over.decodeThrows) throw new Error('not an image');
      return { width: over.width ?? 800, height: over.height ?? 600, source: {}, close };
    },
    encode,
  };
  return { impl, encode, close };
}

describe('fitEdge: the long edge at most 1568, the shape kept', () => {
  it('leaves a small picture alone and scales a big one', () => {
    expect(fitEdge(800, 600)).toEqual({ width: 800, height: 600 });
    expect(fitEdge(1568, 1000)).toEqual({ width: 1568, height: 1000 });
    expect(fitEdge(3136, 2000)).toEqual({ width: 1568, height: 1000 });
    expect(fitEdge(1000, 4000)).toEqual({ width: 392, height: 1568 });
    expect(fitEdge(20000, 3)).toEqual({ width: PICTURE_MAX_EDGE, height: 1 });
  });
});

describe('precheckPicture', () => {
  it('takes png, jpeg and webp and nothing else', () => {
    for (const type of ['image/png', 'image/jpeg', 'image/webp']) expect(precheckPicture(file(type))).toBeNull();
    for (const type of ['image/gif', 'image/svg+xml', 'application/pdf', 'text/plain', '']) expect(precheckPicture(file(type))).toBe(HIKU_PICTURE_TEXT.unsupported);
    expect(precheckPicture(file('image/png', 0))).toBe(HIKU_PICTURE_TEXT.unsupported);
    expect(precheckPicture(file('image/png', 41 * 1024 * 1024))).toBe(HIKU_PICTURE_TEXT.tooLarge);
  });
});

describe('preparePicture: decode, shrink, write out again', () => {
  it('draws a big picture at the fitted size and writes a new file: the original name and bytes are gone', async () => {
    const c = codec({ width: 3136, height: 2000 });
    const result = await preparePicture(file('image/png'), c.impl);
    expect(result).toMatchObject({ ok: true, width: 1568, height: 1000 });
    const out = (result as { file: File }).file;
    expect(out.name).toBe('picture.png');
    expect(out.type).toBe('image/png');
    expect(c.encode).toHaveBeenCalledWith(expect.anything(), 1568, 1000, 'image/png', 0.9, null);
    expect(c.close).toHaveBeenCalled();
  });

  it('a JPEG stays a JPEG (on white); a WebP becomes a PNG', async () => {
    const jpeg = await preparePicture(file('image/jpeg'), codec().impl);
    expect(jpeg).toMatchObject({ ok: true });
    expect((jpeg as { file: File }).file).toMatchObject({ name: 'picture.jpg', type: 'image/jpeg' });
    const webp = codec();
    const result = await preparePicture(file('image/webp'), webp.impl);
    expect((result as { file: File }).file.type).toBe('image/png');
    expect(webp.encode).toHaveBeenCalledWith(expect.anything(), 800, 600, 'image/png', 0.9, null);
  });

  it('a PNG still over 5 MB is written once more as a JPEG; still too big, it is refused with the server sentence', async () => {
    const retry = codec({ sizes: [PICTURE_MAX_BYTES + 1, 900_000] });
    const ok = await preparePicture(file('image/png'), retry.impl);
    expect(ok).toMatchObject({ ok: true });
    expect((ok as { file: File }).file.type).toBe('image/jpeg');
    expect(retry.encode).toHaveBeenLastCalledWith(expect.anything(), 800, 600, 'image/jpeg', 0.85, 'white');
    const tooBig = await preparePicture(file('image/png'), codec({ sizes: [PICTURE_MAX_BYTES + 1, PICTURE_MAX_BYTES + 1] }).impl);
    expect(tooBig).toEqual({ ok: false, reason: 'tooLarge', text: HIKU_PICTURE_TEXT.tooLarge });
    const jpegTooBig = await preparePicture(file('image/jpeg'), codec({ sizes: [PICTURE_MAX_BYTES + 1] }).impl);
    expect(jpegTooBig).toMatchObject({ ok: false, reason: 'tooLarge' });
  });

  it('S2a: the cap is 3.5 MB, and a picture with an absurd decoded size is refused before anything is drawn', async () => {
    expect(PICTURE_MAX_BYTES).toBe(3.5 * 1024 * 1024);
    const c = codec({ width: 20000, height: 20000 });
    expect(20000 * 20000).toBeGreaterThan(PICTURE_MAX_DECODED_PIXELS);
    expect(await preparePicture(file('image/png'), c.impl)).toMatchObject({ ok: false, reason: 'tooLarge' });
    expect(c.encode).not.toHaveBeenCalled();
    expect(c.close).toHaveBeenCalled();
  });

  it('refuses what it cannot read, with plain sentences, and never throws', async () => {
    expect(await preparePicture(file('application/pdf'), codec().impl)).toEqual({ ok: false, reason: 'unsupported', text: HIKU_PICTURE_TEXT.unsupported });
    expect(await preparePicture(file('image/png'), codec({ decodeThrows: true }).impl)).toEqual({ ok: false, reason: 'unreadable', text: HIKU_PICTURE_TEXT.unreadable });
    expect(await preparePicture(file('image/png'), codec({ encodeNull: true }).impl)).toMatchObject({ ok: false, reason: 'unreadable' });
    expect(await preparePicture(file('image/png'), codec({ width: 0 }).impl)).toMatchObject({ ok: false, reason: 'unreadable' });
    expect(await preparePicture(file('image/png'), codec({ types: ['image/gif'] }).impl)).toMatchObject({ ok: false, reason: 'unreadable' });
  });
});

describe('a stored message\'s pictures', () => {
  const id = '11111111-2222-4333-8444-555555555555';
  it('reads the card field by field; anything odd is none', () => {
    expect(parsePicturesCard({ type: 'pictures', pictures: [{ id, mime: 'image/png', width: 10, height: 20, bytes: 30 }] })).toEqual([{ id, mime: 'image/png', width: 10, height: 20, bytes: 30 }]);
    expect(parsePicturesCard(null)).toEqual([]);
    expect(parsePicturesCard({ type: 'confirm' })).toEqual([]);
    expect(parsePicturesCard({ type: 'pictures', pictures: [{ id: 'x', mime: 'image/png' }, { id, mime: 'image/gif' }, null, 3] })).toEqual([]);
    expect(parsePicturesCard({ type: 'pictures', pictures: Array.from({ length: 9 }, () => ({ id, mime: 'image/png' })) })).toHaveLength(4);
  });
});

describe('the refusal sentences', () => {
  it('are the server\'s own (picture-messages.ts), word for word', () => {
    // Tests run from app/web; the server's file sits beside it.
    const server = readFileSync(path.resolve(process.cwd(), '../api/src/lib/hiku/picture-messages.ts'), 'utf8');
    for (const key of ['unsupported', 'tooLarge', 'infected', 'notScanned', 'tooMany', 'tooManyWaiting', 'tooMuch', 'notFound', 'archived', 'unavailable', 'gone'] as const) {
      expect(server, key).toContain(HIKU_PICTURE_TEXT[key]);
    }
  });

  it('a refused upload says why; anything unknown is the plain failure', () => {
    expect(pictureErrorText(new ApiError('x', 413, 'picture_too_large'))).toBe(HIKU_PICTURE_TEXT.tooLarge);
    expect(pictureErrorText(new ApiError('x', 422, 'unsupported_picture'))).toBe(HIKU_PICTURE_TEXT.unsupported);
    expect(pictureErrorText(new ApiError('x', 409, 'picture_limit'))).toBe(HIKU_PICTURE_TEXT.tooManyWaiting);
    expect(pictureErrorText(new ApiError('x', 409, 'conversation_archived'))).toBe(HIKU_PICTURE_TEXT.archived);
    expect(pictureErrorText(new ApiError('x', 503, 'pictures_unavailable'))).toBe(HIKU_PICTURE_TEXT.unavailable);
    expect(pictureErrorText(new ApiError('x', 429))).toBe(HIKU_PICTURE_TEXT.tooManyRequests);
    expect(pictureErrorText(new ApiError('x', 404, 'not_found'))).toBe(HIKU_PICTURE_TEXT.unavailable);
    const infected = new ApiError('x', 422, 'not_clean');
    infected.reason = 'infected';
    expect(pictureErrorText(infected)).toBe(HIKU_PICTURE_TEXT.infected);
    expect(pictureErrorText(new ApiError('x', 422, 'not_clean'))).toBe(HIKU_PICTURE_TEXT.notScanned);
    expect(pictureErrorText(new Error('boom'))).toBe(HIKU_PICTURE_TEXT.failed);
  });
});
