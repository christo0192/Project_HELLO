/**
 * Ask Hiku (setup slice): the JD upload's checks before any request, and the sentence for each refusal.
 * The sentences are the server's own (copy.ts HIKU_UPLOAD_TEXT), so the page reads the same whether the
 * browser or the server says no.
 */
import { ApiError } from '../api-client';
import { HIKU_UPLOAD_TEXT } from './copy';

/** The server's cap (lib/hiku/attachments.ts HIKU_UPLOAD_MAX_BYTES). */
export const UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
/** At most this many files per chat (the server's HIKU_ATTACHMENTS_PER_CONVERSATION). */
export const UPLOAD_MAX_PER_CHAT = 3;

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
/** The server's extension → MIME map (lib/upload-guard.ts EXT_MAP): the declared type must equal it. */
const MIME_FOR: Readonly<Record<string, string>> = { '.pdf': 'application/pdf', '.docx': DOCX, '.txt': 'text/plain' };

/** For the file input's `accept`. */
export const UPLOAD_ACCEPT = '.pdf,.docx,.txt,application/pdf,' + DOCX + ',text/plain';

/** The file's extension as the server reads it (from the last dot, lowercased), or null. */
function extensionOf(name: string): string | null {
  const dot = name.lastIndexOf('.');
  return dot < 0 || dot === name.length - 1 ? null : name.slice(dot).toLowerCase();
}

/**
 * The server's name rules this page mirrors (lib/upload-guard.ts, exactly these three): no "..", no
 * leading dot, and no inner extension the guard knows (".pdf", ".docx", ".txt") before the last one
 * ("jd.txt.pdf").
 */
function nameRefused(name: string): boolean {
  if (name.includes('..') || name.startsWith('.')) return true;
  const dot = name.lastIndexOf('.');
  const before = dot < 0 ? '' : name.slice(0, dot);
  const inner = before.lastIndexOf('.');
  return inner >= 0 && before.slice(inner).toLowerCase() in MIME_FOR;
}

/** The sentence that refuses `file` before any request, or null when it may be sent. */
export function precheckUpload(file: Pick<File, 'name' | 'size' | 'type'>): string | null {
  const ext = extensionOf(file.name);
  const expected = ext ? MIME_FOR[ext] : undefined;
  if (!expected || nameRefused(file.name)) return HIKU_UPLOAD_TEXT.unsupported;
  // The server needs the declared type to equal the extension's exactly. An empty or generic type is
  // sent re-labelled (uploadableFile); any other type that disagrees is refused here as there.
  if (file.type && file.type !== 'application/octet-stream' && file.type !== expected) return HIKU_UPLOAD_TEXT.unsupported;
  if (file.size > UPLOAD_MAX_BYTES) return HIKU_UPLOAD_TEXT.tooLarge;
  if (file.size === 0) return HIKU_UPLOAD_TEXT.unsupported;
  return null;
}

/**
 * The file to send: unchanged when its declared type is right; re-labelled with its extension's type
 * when the browser gave none or a generic one (the server still checks the file's first bytes).
 */
export function uploadableFile(file: File): File {
  const expected = MIME_FOR[extensionOf(file.name) ?? ''];
  if (!expected || file.type === expected) return file;
  return new File([file], file.name, { type: expected });
}

/** The sentence for a refused or failed upload (the route's codes, setup slice). */
export function uploadErrorText(error: unknown): string {
  if (!(error instanceof ApiError)) return HIKU_UPLOAD_TEXT.failed;
  // A 429 cannot tell the upload bucket from the general one (the same body; the limit headers are not
  // readable across origins), so the neutral sentence.
  if (error.status === 429) return HIKU_UPLOAD_TEXT.tooManyRequests;
  // 404: the chat is not this person's or Hiku is off. Trying again would not help.
  if (error.status === 404) return HIKU_UPLOAD_TEXT.unavailable;
  switch (error.code) {
    case 'conversation_archived':
      return HIKU_UPLOAD_TEXT.archived;
    case 'attachment_limit':
      return HIKU_UPLOAD_TEXT.tooMany;
    case 'file_too_large':
      return HIKU_UPLOAD_TEXT.tooLarge;
    case 'invalid_request':
    case 'unsupported_file':
      return HIKU_UPLOAD_TEXT.unsupported;
    case 'not_clean':
      return error.reason === 'infected' ? HIKU_UPLOAD_TEXT.infected : HIKU_UPLOAD_TEXT.notScanned;
    case 'unreadable_file':
      return HIKU_UPLOAD_TEXT.unreadable;
    default:
      return error.status === 413 ? HIKU_UPLOAD_TEXT.tooLarge : HIKU_UPLOAD_TEXT.failed;
  }
}
