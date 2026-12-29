/**
 * Ask Hiku: the JD upload pipeline (design 3.7), the same gates as the résumé upload
 * (routes/resumes.ts), in the same order:
 *
 *   1. `guardUpload` (lib/upload-guard.ts): file name, extension and declared MIME agree, magic bytes
 *      of PDF / DOCX / UTF-8 text, DOCX structure, the 10 MiB cap;
 *   2. the resolved malware scanner (lib/malware-scanner.ts). In production that is clamscan through
 *      the process-wide gate (`sharedClamScanGate`), so a JD waits behind a running scan, is scanned with
 *      the résumés that wait too, and never adds a second concurrent scan; anything but `clean` is refused with the scanner's stable status
 *      and nothing is stored;
 *   3. text extraction in the isolated parser child (lib/resume-parser.ts `parseResume`);
 *   4. NUL and lone surrogates cleaned (R35: Postgres would refuse them), 100,000 characters kept.
 *
 * Pure apart from the injected scanner and parser: the route (routes/hiku-attachments.ts) does the
 * ownership and count checks before and the insert after.
 */

import { createHash } from 'node:crypto';
import type { Scanner } from '../malware-scanner.js';
import { guardUpload, UploadGuardError } from '../upload-guard.js';
import { cleanText } from './pg-limits.js';
import { HIKU_UPLOAD_TEXT } from './setup-messages.js';
import { HIKU_ATTACHMENT_MAX_CHARS } from './setup-store.js';

export const HIKU_UPLOAD_MAX_BYTES = 10 * 1024 * 1024;

export interface HikuUploadDeps {
  scanner: Scanner;
  /** Text extraction (production: the parser child). */
  parse: (buffer: Buffer, mime: string) => Promise<{ text: string; totalLength: number }>;
}

export interface HikuUploadFile {
  buffer: Buffer;
  mimetype: string;
  originalname: string;
}

export type HikuUploadResult =
  | { ok: true; filename: string; mime: string; bytes: number; sha256: string; text: string; textChars: number }
  | { ok: false; status: number; code: string; reason?: string; message: string };

/** A display and storage name: letters, digits, spaces and `._()-` only, at most 120 characters. */
export function safeFilename(name: string): string {
  const cleaned = String(name ?? '')
    .normalize('NFKC')
    .replace(/[^A-Za-z0-9 ._()-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120)
    .trim();
  return cleaned === '' || /^[._ -]+$/.test(cleaned) ? 'job-description' : cleaned;
}

/** At most `max` UTF-16 units, never ending on half a surrogate pair. */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = text.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut;
}

export async function processJdUpload(file: HikuUploadFile, deps: HikuUploadDeps): Promise<HikuUploadResult> {
  if (!Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
    return { ok: false, status: 422, code: 'unsupported_file', reason: 'FILE_TOO_SMALL', message: HIKU_UPLOAD_TEXT.unsupported };
  }
  if (file.buffer.length > HIKU_UPLOAD_MAX_BYTES) {
    return { ok: false, status: 413, code: 'file_too_large', message: HIKU_UPLOAD_TEXT.tooLarge };
  }
  let mime: string;
  try {
    mime = guardUpload(file.buffer, file.mimetype, file.originalname, { maxCompressedBytes: HIKU_UPLOAD_MAX_BYTES }).mime;
  } catch (err) {
    if (err instanceof UploadGuardError) {
      if (err.code === 'EXCEEDS_QUOTA') return { ok: false, status: 413, code: 'file_too_large', message: HIKU_UPLOAD_TEXT.tooLarge };
      return { ok: false, status: 422, code: 'unsupported_file', reason: err.code, message: HIKU_UPLOAD_TEXT.unsupported };
    }
    return { ok: false, status: 422, code: 'unsupported_file', message: HIKU_UPLOAD_TEXT.unsupported };
  }

  let scan: Awaited<ReturnType<Scanner['scan']>>;
  try {
    scan = await deps.scanner.scan(file.buffer);
  } catch {
    scan = { safe: false, status: 'scanner_error', detail: '' };
  }
  if (!scan.safe || scan.status !== 'clean') {
    const reason = typeof scan.status === 'string' && /^[a-z_]{1,40}$/.test(scan.status) ? scan.status : 'scanner_error';
    return {
      ok: false,
      status: 422,
      code: 'not_clean',
      reason,
      message: reason === 'infected' ? HIKU_UPLOAD_TEXT.infected : HIKU_UPLOAD_TEXT.notScanned,
    };
  }

  let parsed: { text: string; totalLength: number };
  try {
    parsed = await deps.parse(file.buffer, mime);
  } catch {
    return { ok: false, status: 422, code: 'unreadable_file', message: HIKU_UPLOAD_TEXT.unreadable };
  }
  // NUL and lone surrogates (R35), then C0 / C1 controls except tab and newline: a JD full of control
  // characters would otherwise JSON-escape past the loopback body cap. One character class, linear.
  // eslint-disable-next-line no-control-regex
  const full = cleanText(typeof parsed?.text === 'string' ? parsed.text : '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, '');
  if (full.trim() === '') return { ok: false, status: 422, code: 'unreadable_file', message: HIKU_UPLOAD_TEXT.unreadable };
  const text = cutText(full, HIKU_ATTACHMENT_MAX_CHARS);
  const total = Math.max(full.length, Number.isFinite(parsed.totalLength) ? Math.floor(parsed.totalLength) : 0);
  return {
    ok: true,
    filename: safeFilename(file.originalname),
    mime,
    bytes: file.buffer.length,
    sha256: createHash('sha256').update(file.buffer).digest('hex'),
    text,
    textChars: total,
  };
}
