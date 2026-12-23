/**
 * Ask Hiku pasted pictures (M047), the page's side of it: what may be added, how a picture is made ready in the
 * browser, and what a stored message says about its pictures.
 *
 * Before any upload a picture is decoded and drawn again on a canvas, long edge at most 1568 px (what the model
 * uses anyway), and written out as a new file. That drops everything in the original that is not pixels (camera
 * make, GPS position, time, a thumbnail inside the file) and keeps the phone's rotation right (the orientation is
 * applied while decoding). A PNG or WebP stays a PNG (screenshots); a JPEG stays a JPEG; a PNG that is still over
 * 3.5 MB is written once more as a JPEG on white. Over 3.5 MB after that: refused with a plain sentence (the model API's own
 * limit is 5 MB and may be counted on the base64 text). The server
 * checks all of it again (real type from the bytes, pixel size, the virus scan), so nothing here is trusted.
 *
 * Decoding and encoding are injected (`PictureCodec`) so the rules run in a test without a browser canvas.
 */
import { HIKU_PICTURE_TEXT } from './copy';
import type { HikuPictureRef } from './types';

export const PICTURE_MAX_COUNT = 4;
export const PICTURE_MAX_EDGE = 1568;
/** The server's cap (lib/hiku/pictures.ts HIKU_PICTURE_MAX_BYTES). The JPEG fallback below uses the same number. */
export const PICTURE_MAX_BYTES = 3.5 * 1024 * 1024;
/** The pictures of one message together (the server's HIKU_PICTURES_MESSAGE_MAX_BYTES): checked before anything is uploaded. */
export const PICTURES_MESSAGE_MAX_BYTES = 12 * 1024 * 1024;
/** A picture whose decoded size is beyond this many pixels is refused before anything is drawn. */
export const PICTURE_MAX_DECODED_PIXELS = 100_000_000;
/** A file bigger than this is not even decoded (a raw photo or a screenshot of a huge display). */
export const PICTURE_MAX_INPUT_BYTES = 40 * 1024 * 1024;
export const PICTURE_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export type PictureType = (typeof PICTURE_TYPES)[number];
export const PICTURE_ACCEPT = PICTURE_TYPES.join(',');

export function isPictureType(type: string): type is PictureType {
  return (PICTURE_TYPES as readonly string[]).includes(type);
}

export interface DecodedPicture {
  width: number;
  height: number;
  source: unknown;
  close?: () => void;
}

export interface PictureCodec {
  decode(file: Blob): Promise<DecodedPicture>;
  /** Draw `source` at width x height (on `background` first when given) and write it as `type`. Null: could not. */
  encode(source: unknown, width: number, height: number, type: PictureType, quality: number, background: string | null): Promise<Blob | null>;
}

export type PreparedPicture =
  | { ok: true; file: File; width: number; height: number }
  | { ok: false; reason: 'unsupported' | 'tooLarge' | 'unreadable'; text: string };

const fail = (reason: 'unsupported' | 'tooLarge' | 'unreadable'): PreparedPicture => ({ ok: false, reason, text: HIKU_PICTURE_TEXT[reason] });

/** The sentence that refuses a file before it is read, or null. */
export function precheckPicture(file: Pick<File, 'type' | 'size'>): string | null {
  if (!isPictureType(file.type) || file.size === 0) return HIKU_PICTURE_TEXT.unsupported;
  if (file.size > PICTURE_MAX_INPUT_BYTES) return HIKU_PICTURE_TEXT.tooLarge;
  return null;
}

export const browserCodec: PictureCodec = {
  async decode(file) {
    // The orientation is applied while decoding, so a phone photo stays upright when the metadata is dropped.
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    return { width: bitmap.width, height: bitmap.height, source: bitmap, close: () => bitmap.close() };
  },
  encode(source, width, height, type, quality, background) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) return Promise.resolve(null);
    if (background) {
      context.fillStyle = background;
      context.fillRect(0, 0, width, height);
    }
    context.drawImage(source as CanvasImageSource, 0, 0, width, height);
    return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob), type, quality));
  },
};

/** The size to draw at: the long edge at most PICTURE_MAX_EDGE, the shape kept, never below 1 px. */
export function fitEdge(width: number, height: number): { width: number; height: number } {
  const longest = Math.max(width, height);
  if (longest <= PICTURE_MAX_EDGE) return { width, height };
  const scale = PICTURE_MAX_EDGE / longest;
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** Make one picture ready to upload (see the file's header). Never throws. */
export async function preparePicture(file: File, codec: PictureCodec = browserCodec): Promise<PreparedPicture> {
  const refused = precheckPicture(file);
  if (refused) return fail(file.size > PICTURE_MAX_INPUT_BYTES && isPictureType(file.type) ? 'tooLarge' : 'unsupported');
  let decoded: DecodedPicture | null = null;
  try {
    decoded = await codec.decode(file);
    if (!(decoded.width >= 1 && decoded.height >= 1)) return fail('unreadable');
    if (decoded.width * decoded.height > PICTURE_MAX_DECODED_PIXELS) return fail('tooLarge');
    const { width, height } = fitEdge(decoded.width, decoded.height);
    const keepJpeg = file.type === 'image/jpeg';
    let blob = await codec.encode(decoded.source, width, height, keepJpeg ? 'image/jpeg' : 'image/png', 0.9, keepJpeg ? 'white' : null);
    if (!blob) return fail('unreadable');
    let type: PictureType = keepJpeg ? 'image/jpeg' : 'image/png';
    if (blob.size > PICTURE_MAX_BYTES && type === 'image/png') {
      blob = await codec.encode(decoded.source, width, height, 'image/jpeg', 0.85, 'white');
      type = 'image/jpeg';
    }
    if (!blob) return fail('unreadable');
    if (blob.size > PICTURE_MAX_BYTES) return fail('tooLarge');
    // The browser may not write a type it does not know (older ones write PNG for anything): say what it wrote.
    if (blob.type && blob.type !== type) {
      if (!isPictureType(blob.type)) return fail('unreadable');
      type = blob.type;
    }
    const name = type === 'image/jpeg' ? 'picture.jpg' : type === 'image/webp' ? 'picture.webp' : 'picture.png';
    return { ok: true, file: new File([blob], name, { type }), width, height };
  } catch {
    return fail('unreadable');
  } finally {
    try {
      decoded?.close?.();
    } catch {
      // already closed
    }
  }
}

/** A blob as a `data:` URL (the page's content policy allows images from `self` and `data:` only). */
export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => (typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('not_text')));
    reader.onerror = () => reject(reader.error ?? new Error('read_failed'));
    reader.readAsDataURL(blob);
  });
}

/** The pictures a user message's card records, checked field by field; anything odd reads as none. */
export function parsePicturesCard(card: unknown): HikuPictureRef[] {
  if (!card || typeof card !== 'object') return [];
  const c = card as { type?: unknown; pictures?: unknown };
  if (c.type !== 'pictures' || !Array.isArray(c.pictures)) return [];
  const out: HikuPictureRef[] = [];
  for (const p of c.pictures) {
    if (!p || typeof p !== 'object') continue;
    const r = p as Record<string, unknown>;
    if (typeof r.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(r.id) || typeof r.mime !== 'string' || !isPictureType(r.mime)) continue;
    const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
    out.push({ id: r.id.toLowerCase(), mime: r.mime, width: n(r.width), height: n(r.height), bytes: n(r.bytes) });
    if (out.length >= PICTURE_MAX_COUNT) break;
  }
  return out;
}

/** The card an optimistic message carries until the server's own replaces it. */
export function picturesCardOf(pictures: readonly HikuPictureRef[]): { type: 'pictures'; pictures: HikuPictureRef[] } {
  return { type: 'pictures', pictures: pictures.map((p) => ({ ...p })) };
}
