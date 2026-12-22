/**
 * whatsapp/staff-reply.ts: the text rule of a TA's WhatsApp reply from HIKU (M054, migration 0231).
 *
 * `staffReplyProblem` mirrors 0231's `whatsapp_staff_text_problem` rule for rule, so the API can refuse
 * with a reason before the database is called; the database checks again (the backstop). The signature
 * is never computed here: SQL adds it from the acting login's Google name.
 *
 * The text is trimmed as JavaScript's `trim()` does (SQL trims the same characters), counted in code
 * points (SQL `length()`), then folded (NFKC, lower case, zero-width marks removed) for the link and
 * contact checks, so full-width digits or a link split by a zero-width space are still seen. The exact
 * public booking URL, when /book is open, is removed before those checks. This is an accident guard
 * for signed-in, audited staff, not a security boundary.
 */

export const STAFF_REPLY_MAX = 1000;

export type StaffReplyTextProblem = 'empty' | 'too_long' | 'bad_characters' | 'link_not_allowed' | 'contact_in_text';

/** Every refusal code 0231's whatsapp_staff_reply can answer (besides ok). */
export const STAFF_REPLY_CODES = [
  'invalid_request', 'not_found', 'bot_replying', 'off', 'paused', 'dsar_hold', 'opted_out', 'number_changed',
  'window_closed', 'stale_view', 'empty', 'too_long', 'bad_characters', 'contact_in_text', 'link_not_allowed',
  'rate_limited_thread', 'rate_limited_you',
] as const;
export type StaffReplyCode = (typeof STAFF_REPLY_CODES)[number];

// NUL too: Postgres text cannot hold it (0231 starts at U+0001 for that reason).
// eslint-disable-next-line no-control-regex
const BAD_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/;
const ZERO_WIDTH = /[\u00ad\u061c\u200b-\u200f\u2060\ufeff]/g;
const EMAIL = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/;
// Ten digits with at most two of space, dot, dash or brackets between them ("98765  43210", "98765.43210",
// "(987) 654-3210"); "10000 - 20000" and "2024-2025" are not phone numbers.
const PHONE = /[0-9]([ .()-]{0,2}[0-9]){9}/;
// Dates (23.12.2026, 23/12/26, 2026-12-23) and clock times (10.30, 4:30) are taken out before the phone
// check, so "23.12.2026 10.30" is not ten digits; a real number next to them still is.
const DATE = /(?<![0-9])(?:(?:0?[1-9]|[12][0-9]|3[01])[./-](?:0?[1-9]|1[0-2])[./-](?:19|20)?[0-9]{2}|(?:19|20)[0-9]{2}[./-](?:0?[1-9]|1[0-2])[./-](?:0?[1-9]|[12][0-9]|3[01]))(?![0-9])/g;
const TIME = /(?<![0-9])(?:[01]?[0-9]|2[0-3])[.:][0-5][0-9](?![0-9])/g;
const LINK = /(https?:\/\/|www\.)/;
// A bare web address; at least three characters before the dot, so "B.Com" and "M.Com" pass.
const BARE_DOMAIN = /(^|[^a-z0-9_])[a-z0-9-]{3,}\.(com|in|org|net|io|co|ai|ly|me|app|link)($|[^a-z0-9_])/;

/**
 * Only the exact URL: not when a path, query or domain continues it ("/booking", "/book?x",
 * "/book.evil.com"); a full stop that ends the sentence is fine. 0231 builds the same pattern.
 */
function exactUrl(url: string): RegExp {
  const escaped = url.toLowerCase().replace(/[^a-z0-9]/g, '\\$&');
  return new RegExp(`${escaped}(?![a-z0-9/_~%?#&=+-]|\\.[a-z0-9])`, 'g');
}

/** The trimmed text the database stores (before the signature). */
export function staffReplyTrim(text: string): string {
  return text.trim();
}

/** Code points, as SQL `length()` counts them. */
export function staffReplyLength(text: string): number {
  return [...staffReplyTrim(text)].length;
}

/**
 * What is wrong with a TA's text, or null. `bookUrl`: the public booking page URL while /book is open,
 * else null; only its exact occurrences are allowed.
 */
export function staffReplyProblem(text: string, bookUrl: string | null): StaffReplyTextProblem | null {
  const v = staffReplyTrim(typeof text === 'string' ? text : '');
  if (v === '') return 'empty';
  if ([...v].length > STAFF_REPLY_MAX) return 'too_long';
  if (BAD_CHARACTERS.test(v)) return 'bad_characters';
  // U+0130 (capital I with a dot) folds to a plain "i" as Postgres lower() does; JavaScript's
  // toLowerCase gives "i" + U+0307, whose dot would split "wİki.com" out of the link rule.
  let n = v.normalize('NFKC').replace(/\u0130/g, 'i').toLowerCase().replace(ZERO_WIDTH, '');
  if (bookUrl !== null && bookUrl !== '') n = n.replace(exactUrl(bookUrl), ' ');
  if (EMAIL.test(n) || PHONE.test(n.replace(DATE, ' ').replace(TIME, ' '))) return 'contact_in_text';
  if (LINK.test(n) || BARE_DOMAIN.test(n)) return 'link_not_allowed';
  return null;
}
