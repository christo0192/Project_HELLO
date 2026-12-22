/**
 * Ask Hiku: pasted pictures (M047). A staff member pastes a screenshot, a photo or a chart into the chat and the
 * model SEES it, as a native image block, next to its tools.
 *
 * This file is the upload pipeline, the same gates as the job-description upload (lib/hiku/attachments.ts), in
 * the same order, for one picture:
 *
 *   1. size (5 MiB; the page downscales and re-encodes first, so a real picture is far below it);
 *   2. the REAL type from the first bytes: PNG, JPEG or WebP, nothing else. The declared type and the file name
 *      are never read (a name is not stored at all). The container must also END where its type ends (PNG's IEND,
 *      JPEG's end marker, WebP's RIFF length), so nothing rides behind the picture;
 *   3. sane pixel size, read from the header (never decoded here): at most 4096 on a side and 16 million pixels;
 *   4. the malware scanner (lib/malware-scanner.ts, production: clamscan through the process-wide gate of 2, the
 *      same one the job-description upload and the résumé upload use); anything but `clean` is refused and nothing
 *      is stored.
 *
 * Pure apart from the injected scanner: the route (routes/hiku-pictures.ts) does the ownership and count checks
 * before and the insert after. The bytes are never logged and never written to disk by this file.
 */

import { createHash } from 'node:crypto';
import type { Scanner } from '../malware-scanner.js';
import { HIKU_PICTURE_TEXT } from './picture-messages.js';

export const HIKU_PICTURE_MAX_BYTES = 5 * 1024 * 1024;
/** At most this many pictures travel with one message. */
export const HIKU_PICTURES_PER_MESSAGE = 4;
/** The pictures of one message together (the model's request must stay under its 32 MiB cap with the session). */
export const HIKU_PICTURES_MESSAGE_MAX_BYTES = 16 * 1024 * 1024;
/** Pictures waiting for their message (uploaded, not yet sent) in one chat, so an upload loop cannot fill the table. */
export const HIKU_PICTURES_PENDING_PER_CONVERSATION = 8;
/** What the model is shown again when its session is rebuilt from the stored messages (the newest first). */
export const HIKU_PICTURES_REBUILD_MAX = 4;
export const HIKU_PICTURE_MAX_EDGE = 4096;
export const HIKU_PICTURE_MAX_PIXELS = 16_777_216;

export const HIKU_PICTURE_MIMES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export type HikuPictureMime = (typeof HIKU_PICTURE_MIMES)[number];

export function isHikuPictureMime(value: unknown): value is HikuPictureMime {
  return typeof value === 'string' && (HIKU_PICTURE_MIMES as readonly string[]).includes(value);
}

export interface HikuPictureInfo {
  mime: HikuPictureMime;
  width: number;
  height: number;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IEND = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);

function pngInfo(b: Buffer): HikuPictureInfo | null {
  if (b.length < 33 || !b.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  // The first chunk is IHDR, 13 bytes long.
  if (b.readUInt32BE(8) !== 13 || b.toString('latin1', 12, 16) !== 'IHDR') return null;
  // It ends with the IEND chunk, nothing after it.
  if (!b.subarray(b.length - 12).equals(PNG_IEND)) return null;
  return { mime: 'image/png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

function jpegInfo(b: Buffer): HikuPictureInfo | null {
  if (b[0] !== 0xff || b[1] !== 0xd8 || b[2] !== 0xff) return null;
  if (b[b.length - 2] !== 0xff || b[b.length - 1] !== 0xd9) return null;
  let i = 2;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1];
    if (marker === 0xff) {
      i += 1;
      continue;
    }
    // Markers without a length, and the start of the compressed data (no size found before it).
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null;
    const length = b.readUInt16BE(i + 2);
    if (length < 2 || i + 2 + length > b.length) return null;
    const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame) {
      if (length < 8) return null;
      return { mime: 'image/jpeg', height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
    }
    i += 2 + length;
  }
  return null;
}

function webpInfo(b: Buffer): HikuPictureInfo | null {
  if (b.length < 30 || b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WEBP') return null;
  // The RIFF length names the end of the file exactly: nothing rides behind it.
  if (b.readUInt32LE(4) + 8 !== b.length) return null;
  const kind = b.toString('latin1', 12, 16);
  const data = 20;
  if (kind === 'VP8 ') {
    if (b[data + 3] !== 0x9d || b[data + 4] !== 0x01 || b[data + 5] !== 0x2a) return null;
    return { mime: 'image/webp', width: b.readUInt16LE(data + 6) & 0x3fff, height: b.readUInt16LE(data + 8) & 0x3fff };
  }
  if (kind === 'VP8L') {
    if (b[data] !== 0x2f) return null;
    const bits = b.readUInt32LE(data + 1);
    return { mime: 'image/webp', width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (kind === 'VP8X') {
    return { mime: 'image/webp', width: (b[data + 4] | (b[data + 5] << 8) | (b[data + 6] << 16)) + 1, height: (b[data + 7] | (b[data + 8] << 8) | (b[data + 9] << 16)) + 1 };
  }
  return null;
}

/**
 * The picture's real type and size from its bytes, or null when it is not a whole PNG, JPEG or WebP. Reads headers
 * only: nothing is decoded here.
 */
export function readPictureInfo(buffer: Buffer): HikuPictureInfo | null {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  try {
    return pngInfo(buffer) ?? jpegInfo(buffer) ?? webpInfo(buffer);
  } catch {
    return null;
  }
}

export interface HikuPictureUploadDeps {
  scanner: Scanner;
}

export type HikuPictureResult =
  | { ok: true; mime: HikuPictureMime; bytes: number; width: number; height: number; sha256: string }
  | { ok: false; status: number; code: string; reason?: string; message: string };

/** The declared type and the file name are accepted as arguments only so a caller cannot pass them by mistake: they are ignored. */
export async function processPictureUpload(buffer: Buffer, deps: HikuPictureUploadDeps): Promise<HikuPictureResult> {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { ok: false, status: 422, code: 'unsupported_picture', reason: 'FILE_TOO_SMALL', message: HIKU_PICTURE_TEXT.unsupported };
  }
  if (buffer.length > HIKU_PICTURE_MAX_BYTES) {
    return { ok: false, status: 413, code: 'picture_too_large', message: HIKU_PICTURE_TEXT.tooLarge };
  }
  const info = readPictureInfo(buffer);
  if (!info) return { ok: false, status: 422, code: 'unsupported_picture', reason: 'NOT_A_PICTURE', message: HIKU_PICTURE_TEXT.unsupported };
  if (info.width < 1 || info.height < 1 || info.width > HIKU_PICTURE_MAX_EDGE || info.height > HIKU_PICTURE_MAX_EDGE || info.width * info.height > HIKU_PICTURE_MAX_PIXELS) {
    return { ok: false, status: 422, code: 'picture_dimensions', reason: 'DIMENSIONS', message: HIKU_PICTURE_TEXT.dimensions };
  }

  let scan: Awaited<ReturnType<Scanner['scan']>>;
  try {
    scan = await deps.scanner.scan(buffer);
  } catch {
    scan = { safe: false, status: 'scanner_error', detail: '' };
  }
  if (!scan.safe || scan.status !== 'clean') {
    const reason = typeof scan.status === 'string' && /^[a-z_]{1,40}$/.test(scan.status) ? scan.status : 'scanner_error';
    return { ok: false, status: 422, code: 'not_clean', reason, message: reason === 'infected' ? HIKU_PICTURE_TEXT.infected : HIKU_PICTURE_TEXT.notScanned };
  }
  return { ok: true, mime: info.mime, bytes: buffer.length, width: info.width, height: info.height, sha256: createHash('sha256').update(buffer).digest('hex') };
}

// ── what a message records ──

/** One picture as a message's card records it (never the bytes). */
export interface HikuPictureRef {
  id: string;
  mime: HikuPictureMime;
  width: number;
  height: number;
  bytes: number;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The pictures a user message's card records, checked field by field; anything odd reads as none. */
export function picturesOfCard(card: Record<string, unknown> | null | undefined): HikuPictureRef[] {
  if (!card || card.type !== 'pictures' || !Array.isArray(card.pictures)) return [];
  const out: HikuPictureRef[] = [];
  for (const p of card.pictures) {
    if (!p || typeof p !== 'object') continue;
    const r = p as Record<string, unknown>;
    if (typeof r.id !== 'string' || !UUID_RE.test(r.id) || !isHikuPictureMime(r.mime)) continue;
    const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
    out.push({ id: r.id.toLowerCase(), mime: r.mime, width: n(r.width), height: n(r.height), bytes: n(r.bytes) });
    if (out.length >= HIKU_PICTURES_PER_MESSAGE) break;
  }
  return out;
}

export function picturesCard(pictures: readonly HikuPictureRef[]): Record<string, unknown> {
  return { type: 'pictures', pictures: pictures.map((p) => ({ id: p.id, mime: p.mime, width: p.width, height: p.height, bytes: p.bytes })) };
}
