/**
 * Ask Hiku documents: the card the APP draws in the chat (`type: 'document'`).
 *
 * The card is small on purpose: the database caps a chat message's card at 65,536 bytes and the page Hiku wrote is
 * far larger, so the source lives in the documents table (store.ts) and is read through an owner-only route. The card
 * names the document and which version this card is; the app's buttons fetch that version from the route.
 *
 * Built and CHECKED by the server before it is posted (`buildDocumentCard` returns null for anything that is not
 * exactly this shape, never throws); the web parses it again defensively (web lib/hiku/document.ts). Rebuilt field by
 * field, so nothing the caller attached survives. The title and the one-line summary are Hiku's own words (they may
 * name a job): one line each, no control characters, no at sign.
 */

import { DOCUMENT_LIMITS, DOCUMENT_PAGES, findBadCharacter, type DocumentPage } from './source.js';

export const DOCUMENT_CARD_TYPE = 'document';
export const DOCUMENT_CARD_VERSION = 1;

export interface DocumentCard {
  type: typeof DOCUMENT_CARD_TYPE;
  v: typeof DOCUMENT_CARD_VERSION;
  document_id: string;
  /** Which version of the document this card shows (a revision posts a new card with the next number). */
  version: number;
  title: string;
  summary: string;
  page: DocumentPage;
  /** A picture's own size in pixels (page kind `image` only). */
  width_px?: number;
  height_px?: number;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A line break of any kind (LF, CR, the Unicode line and paragraph separators). */
function hasLineBreak(text: string): boolean {
  return text.includes('\n') || text.includes('\r') || text.includes('\u2028') || text.includes('\u2029');
}

/**
 * A title or summary: one line of text, no control characters and no bidirectional override (it would reorder what the reader
 * sees), no at sign (in any width), within its limit. The length is checked first, so nothing here reads a long text.
 */
export function okLine(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= max && findBadCharacter(value) === null && !hasLineBreak(value) && !value.includes('\t') && !value.normalize('NFKC').includes('@');
}

export function buildDocumentCard(input: unknown): DocumentCard | null {
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    const i = input as Record<string, unknown>;
    if (typeof i.document_id !== 'string' || !UUID_RE.test(i.document_id)) return null;
    if (typeof i.version !== 'number' || !Number.isInteger(i.version) || i.version < 1 || i.version > 1000) return null;
    if (!okLine(i.title, DOCUMENT_LIMITS.title) || !okLine(i.summary, DOCUMENT_LIMITS.summary)) return null;
    if (typeof i.page !== 'string' || !(DOCUMENT_PAGES as readonly string[]).includes(i.page)) return null;
    const page = i.page as DocumentPage;
    const card: DocumentCard = {
      type: DOCUMENT_CARD_TYPE,
      v: DOCUMENT_CARD_VERSION,
      document_id: i.document_id.toLowerCase(),
      version: i.version,
      title: i.title.trim(),
      summary: i.summary.trim(),
      page,
    };
    if (page === 'image') {
      const dim = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= DOCUMENT_LIMITS.imageMin && v <= DOCUMENT_LIMITS.imageMax;
      if (!dim(i.width_px) || !dim(i.height_px)) return null;
      card.width_px = i.width_px;
      card.height_px = i.height_px;
    } else if (i.width_px !== undefined && i.width_px !== null) {
      return null;
    }
    return JSON.stringify(card).length <= 2_000 ? card : null;
  } catch {
    return null;
  }
}

export function isDocumentCard(card: unknown): card is Record<string, unknown> {
  return !!card && typeof card === 'object' && !Array.isArray(card) && (card as Record<string, unknown>).type === DOCUMENT_CARD_TYPE;
}

const PAGE_WORDS: Readonly<Record<DocumentPage, string>> = Object.freeze({
  'a4-portrait': 'A4 portrait',
  'a4-landscape': 'A4 landscape',
  'letter-portrait': 'Letter portrait',
  'letter-landscape': 'Letter landscape',
  image: 'picture',
});

/**
 * What the model reads of this card on LATER turns (render.ts): one compact line (title, page kind, version and the document id
 * it needs for doc.update and doc.get), never the page's source and never the summary (both are text Hiku wrote that may carry
 * other people's words; the title has its quotes taken out so it cannot close the quotation it sits in). Built from the stored
 * card only.
 */
export function documentTranscript(card: unknown): string {
  const built = buildDocumentCard(card);
  if (!built) return 'document card';
  const size = built.page === 'image' ? ` ${built.width_px} by ${built.height_px} pixels` : '';
  return `document shown to the user, drawn by the app with buttons to open it and download it as PDF, PNG or HTML (do not retype it): "${built.title.split('"').join("'")}"; ${PAGE_WORDS[built.page]}${size}; version ${built.version}; document_id ${built.document_id}. The source is not in this transcript: doc.get reads it, doc.update revises it.`;
}
