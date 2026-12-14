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
const TYPES: ReadonlySet<string> = new Set(['application/pdf', DOCX, 'text/plain']);
const EXTENSIONS = /\.(pdf|docx|txt)$/i;

/** For the file input's `accept`. */
export const UPLOAD_ACCEPT = '.pdf,.docx,.txt,application/pdf,' + DOCX + ',text/plain';

/** The sentence that refuses `file` before any request, or null when it may be sent. */
export function precheckUpload(file: Pick<File, 'name' | 'size' | 'type'>): string | null {
  // The name must say PDF, Word or text; a browser-reported type, when there is one, must agree (some
  // systems report a .docx as a generic binary: the server checks the bytes either way).
  if (!EXTENSIONS.test(file.name)) return HIKU_UPLOAD_TEXT.unsupported;
  if (file.type && !TYPES.has(file.type) && file.type !== 'application/octet-stream') return HIKU_UPLOAD_TEXT.unsupported;
  if (file.size > UPLOAD_MAX_BYTES) return HIKU_UPLOAD_TEXT.tooLarge;
  if (file.size === 0) return HIKU_UPLOAD_TEXT.unsupported;
  return null;
}

/** The sentence for a refused or failed upload (the route's codes, setup slice). */
export function uploadErrorText(error: unknown): string {
  if (!(error instanceof ApiError)) return HIKU_UPLOAD_TEXT.failed;
  if (error.status === 429) return HIKU_UPLOAD_TEXT.rateLimited;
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
