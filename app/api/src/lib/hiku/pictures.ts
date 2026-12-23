/**
 * Ask Hiku: pasted pictures (M047). A staff member pastes a screenshot, a photo or a chart into the chat and the
 * model SEES it, as a native image block, next to its tools.
 *
 * This file is the upload pipeline, the same gates as the job-description upload (lib/hiku/attachments.ts), in
 * the same order, for one picture:
 *
 *   1. size (3.5 MiB: the model API's own per-image limit is 5 MB and may be counted on the base64 text; the page
 *      downscales and re-encodes first, so a real picture is far below it);
 *   2. the REAL type from the first bytes: PNG, JPEG or WebP, nothing else. The declared type and the file name
 *      are never read (a name is not stored at all). The container is then WALKED, not just checked at its ends:
 *      PNG chunk by chunk to IEND (short list of chunk names, CRCs, no animation), JPEG segment by segment through
 *      the scans to an EOI that is the last two bytes, WebP chunk by chunk with the RIFF sizes adding up exactly (no
 *      animation, one image chunk). Anything between the parts, after the end, or in a part this code does not list
 *      is refused. What this does NOT do: decode the pixels or prove the compressed data is a valid image (the model
 *      API does that), nor inspect the contents of the chunks it allows;
 *   3. sane pixel size, read from the image frame (never decoded here): at most 4096 on a side and 16 million pixels;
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

export const HIKU_PICTURE_MAX_BYTES = 3.5 * 1024 * 1024;
/** At most this many pictures travel with one message. */
export const HIKU_PICTURES_PER_MESSAGE = 4;
/** The pictures of one message together (the model's request must stay under its 32 MiB cap with the session). */
export const HIKU_PICTURES_MESSAGE_MAX_BYTES = 12 * 1024 * 1024;
/** What a rebuilt run re-sends of OLDER pictures, newest first: about what a stored session can hold (its gzip cap is 4 MiB). */
export const HIKU_PICTURES_REBUILD_MAX_BYTES = 4 * 1024 * 1024;
/** A picture that was uploaded but never sent is dropped after this long. */
export const HIKU_PICTURES_PENDING_TTL_MS = 60 * 60 * 1000;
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
/** The only PNG chunks accepted: the critical ones and the plain colour and size ones. No text, EXIF or private chunk, no acTL (animation). */
const PNG_CHUNKS = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP', 'sBIT', 'pHYs', 'bKGD', 'hIST', 'tIME']);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(b: Buffer, from: number, to: number): number {
  let c = 0xffffffff;
  for (let i = from; i < to; i += 1) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * PNG: walk every chunk from the signature to IEND. Each chunk has a length that fits, a name from the short list above and
 * a correct CRC; IHDR comes first and is 13 bytes; at least one IDAT; IEND is empty and is the very last 12 bytes, so
 * nothing sits between the chunks or after the end.
 */
function pngInfo(b: Buffer): HikuPictureInfo | null {
  if (b.length < 45 || !b.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  let pos = 8;
  let width = 0;
  let height = 0;
  let first = true;
  let idat = false;
  for (;;) {
    if (pos + 12 > b.length) return null;
    const length = b.readUInt32BE(pos);
    const type = b.toString('latin1', pos + 4, pos + 8);
    if (length > 0x7fffffff || pos + 12 + length > b.length || !PNG_CHUNKS.has(type)) return null;
    if (b.readUInt32BE(pos + 8 + length) !== crc32(b, pos + 4, pos + 8 + length)) return null;
    if (first) {
      if (type !== 'IHDR' || length !== 13) return null;
      width = b.readUInt32BE(pos + 8);
      height = b.readUInt32BE(pos + 12);
      first = false;
    } else if (type === 'IHDR') {
      return null;
    }
    if (type === 'IDAT') idat = true;
    if (type === 'IEND') return length === 0 && idat && pos + 12 === b.length ? { mime: 'image/png', width, height } : null;
    pos += 12 + length;
  }
}

/** JPEG segments accepted: frame headers, tables, restart interval, the scan, and the JFIF, ICC and Adobe application segments. No COM, no EXIF, no other APPn. */
function jpegSegmentAllowed(marker: number): boolean {
  return (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc8 && marker !== 0xcc) || marker === 0xdb || marker === 0xdd || marker === 0xda
    || marker === 0xe0 || marker === 0xe2 || marker === 0xee;
}

/**
 * JPEG: walk the segments. SOI first; every segment has a length that fits and is on the list above; the frame header
 * (SOF) comes before the first scan; the entropy-coded data of a scan is read up to the next real marker (a stuffed
 * FF00 and the restart markers stay inside it); the first EOI after the last scan must be the final two bytes of the file.
 * Bytes after an EOI, or a second EOI-shaped payload at the end, are therefore refused.
 */
function jpegInfo(b: Buffer): HikuPictureInfo | null {
  if (b.length < 20 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  let width = 0;
  let height = 0;
  let frame = false;
  let scans = 0;
  while (i + 2 <= b.length) {
    if (b[i] !== 0xff) return null;
    let marker = b[i + 1];
    while (marker === 0xff) {
      i += 1;
      if (i + 1 >= b.length) return null;
      marker = b[i + 1];
    }
    if (marker === 0xd9) return frame && scans > 0 && i + 2 === b.length ? { mime: 'image/jpeg', width, height } : null;
    if (!jpegSegmentAllowed(marker) || i + 4 > b.length) return null;
    const length = b.readUInt16BE(i + 2);
    if (length < 2 || i + 2 + length > b.length) return null;
    const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xdb;
    if (isFrame && marker !== 0xc4) {
      if (frame || length < 8) return null;
      frame = true;
      height = b.readUInt16BE(i + 5);
      width = b.readUInt16BE(i + 7);
    }
    i += 2 + length;
    if (marker === 0xda) {
      if (!frame) return null;
      scans += 1;
      // The scan's data: up to the next marker that is not a stuffed FF00 or a restart.
      for (;;) {
        if (i + 1 >= b.length) return null;
        if (b[i] === 0xff && b[i + 1] !== 0x00 && !(b[i + 1] >= 0xd0 && b[i + 1] <= 0xd7) && b[i + 1] !== 0xff) break;
        i += 1;
      }
    }
  }
  return null;
}

/**
 * WebP: walk the RIFF chunk list. The RIFF size must name the end of the file exactly, every chunk size must fit
 * (odd sizes are followed by one zero pad byte) and the sizes must add up with nothing left over. Allowed chunks: VP8X
 * (first only, animation flag off), ICCP, ALPH, and exactly one image chunk (VP8 or VP8L); ANIM, ANMF, EXIF, XMP and
 * anything else are refused. The size is read from the image frame; with a VP8X canvas the two must agree.
 */
function webpInfo(b: Buffer): HikuPictureInfo | null {
  if (b.length < 30 || b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WEBP') return null;
  if (b.readUInt32LE(4) + 8 !== b.length) return null;
  let pos = 12;
  let canvas: { width: number; height: number } | null = null;
  let frame: { width: number; height: number } | null = null;
  let index = 0;
  let alpha = false;
  while (pos < b.length) {
    if (pos + 8 > b.length) return null;
    const type = b.toString('latin1', pos, pos + 4);
    const size = b.readUInt32LE(pos + 4);
    const data = pos + 8;
    const padded = size + (size & 1);
    if (data + padded > b.length || (size & 1 && b[data + size] !== 0)) return null;
    if (type === 'VP8X') {
      if (index !== 0 || size !== 10) return null;
      if (b[data] & 0x02) return null; // animation flag
      canvas = { width: (b[data + 4] | (b[data + 5] << 8) | (b[data + 6] << 16)) + 1, height: (b[data + 7] | (b[data + 8] << 8) | (b[data + 9] << 16)) + 1 };
    } else if (type === 'ICCP') {
      if (!canvas || frame) return null;
    } else if (type === 'ALPH') {
      if (!canvas || frame) return null;
      alpha = true;
    } else if (type === 'VP8 ') {
      if (frame || size < 10 || b[data + 3] !== 0x9d || b[data + 4] !== 0x01 || b[data + 5] !== 0x2a) return null;
      frame = { width: b.readUInt16LE(data + 6) & 0x3fff, height: b.readUInt16LE(data + 8) & 0x3fff };
    } else if (type === 'VP8L') {
      if (frame || alpha || size < 5 || b[data] !== 0x2f) return null;
      const bits = b.readUInt32LE(data + 1);
      frame = { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    } else {
      return null;
    }
    index += 1;
    pos += 8 + padded;
  }
  if (pos !== b.length || !frame) return null;
  if (canvas && (canvas.width !== frame.width || canvas.height !== frame.height)) return null;
  return { mime: 'image/webp', width: frame.width, height: frame.height };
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
  | { ok: false; status: number; code: string; reason?: string; message: string; /** What the scanner said, for the log only. */ logCode?: string };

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
    // The user is told only "infected" or "could not be checked"; what the scanner said stays in the log (`logCode`).
    const logCode = typeof scan.status === 'string' && /^[a-z_]{1,40}$/.test(scan.status) ? scan.status : 'scanner_error';
    const infected = logCode === 'infected';
    return { ok: false, status: 422, code: 'not_clean', reason: infected ? 'infected' : 'scanner_error', logCode, message: infected ? HIKU_PICTURE_TEXT.infected : HIKU_PICTURE_TEXT.notScanned };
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
