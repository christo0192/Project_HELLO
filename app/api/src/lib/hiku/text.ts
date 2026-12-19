/**
 * Ask Hiku: server-side normalisation of model prose before it is stored (design 5.3).
 *
 * The web renders `say` and `ask` with `HikuText`, which shows everything but paragraphs, **bold**
 * and lists as literal text and never makes anything clickable. This is the server's half: what is
 * stored is already plain text with bold and lists only.
 *
 *  - control characters (except newline), invisible / direction-override characters (U+061C too)
 *    and Unicode tag characters removed; lone surrogates replaced (Postgres refuses them);
 *    CRLF to LF; tabs to spaces;
 *  - <script>/<style> blocks dropped with their content, every other HTML tag dropped (its text
 *    kept), HTML comments dropped;
 *  - markdown images dropped (alt text kept), markdown links reduced to their text, angle-bracket
 *    autolinks unwrapped; `javascript:` / `vbscript:` neutralised;
 *  - headings, block quotes and horizontal rules reduced to plain lines, code fences removed (their
 *    lines kept), inline code ticks removed;
 *  - runs of blank lines collapsed; length capped with an ellipsis.
 *
 * Linear-time regexes only (no nested quantifiers over the same characters).
 */

import { cleanText } from './pg-limits.js';

export const SAY_MAX_CHARS = 4_000;

const INVISIBLE_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u00AD\u061C]/g;
// Unicode tag characters (invisible ASCII look-alikes that can hide instructions).
const TAG_CHARS_RE = /[\u{E0000}-\u{E007F}]/gu;
// C0 controls except \n (and \t, handled first), DEL, C1 controls.
const CONTROL_RE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;
/**
 * R68: the brain turns every `@` into the fullwidth sign before the model reads anything (R23), so the
 * model writes e-mail addresses with U+FF20 (or the small U+FE6B). The reply a person sees and the chat
 * stores gets the plain `@` back. This is safe because the brain neutralises again, unconditionally,
 * everything it sends to the model, earlier replies replayed in the transcript included.
 */
const AT_STAND_INS_RE = /[＠﹫]/g;

/** Calibration slice 2: the safety cap of one continuous run's reply (design 3: no 4,000 cap). */
export const CONTINUOUS_REPLY_MAX_CHARS = 64_000;

/**
 * Calibration slice 2: a continuous run's final reply. The same cleaning, but headings (`#` to `###` kept as
 * markdown, deeper ones as `###`) and tables stay: the web renders both. Links, images, HTML and controls go
 * as before; capped at 64,000 characters.
 */
export function normalizeContinuousText(input: string, maxChars: number = CONTINUOUS_REPLY_MAX_CHARS): string {
  return normalizeModelText(input, maxChars, { keepHeadings: true });
}

export function normalizeModelText(input: string, maxChars: number = SAY_MAX_CHARS, options: { keepHeadings?: boolean } = {}): string {
  if (typeof input !== 'string' || input === '') return '';
  let text = input.length > maxChars * 4 ? input.slice(0, maxChars * 4) : input;
  text = text.replace(/\r\n?/g, '\n').replace(/\t/g, ' ');
  text = cleanText(text).replace(CONTROL_RE, '').replace(INVISIBLE_RE, '').replace(TAG_CHARS_RE, '').replace(AT_STAND_INS_RE, '@');

  // HTML.
  text = text.replace(/<!--[\s\S]*?-->/g, '');
  text = text.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
  text = text.replace(/<\/?(script|style)\b[^>]*>/gi, '');
  text = text.replace(/<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>/g, '');

  // Markdown images, links, autolinks.
  text = text.replace(/!\[([^\]\n]{0,500})\]\([^)\n]{0,2000}\)/g, '$1');
  text = text.replace(/\[([^\]\n]{0,500})\]\([^)\n]{0,2000}\)/g, '$1');
  text = text.replace(/\[([^\]\n]{0,500})\]\[[^\]\n]{0,200}\]/g, '$1');
  text = text.replace(/^\s{0,3}\[[^\]\n]{1,200}\]:\s*\S+.*$/gm, '');
  text = text.replace(/<((?:https?|mailto|ftp):[^>\s]{1,2000})>/gi, '$1');
  text = text.replace(/\b(javascript|vbscript)\s*:/gi, '$1 :');

  // Block structure.
  text = text.replace(/^\s{0,3}(`{3,}|~{3,}).*$/gm, '');
  if (options.keepHeadings) {
    text = text.replace(/^\s{0,3}(#{1,6})\s+/gm, (_m, hashes: string) => `${'#'.repeat(Math.min(3, hashes.length))} `);
  } else {
    text = text.replace(/^\s{0,3}#{1,6}\s+/gm, '');
  }
  text = text.replace(/^\s{0,3}>\s?/gm, '');
  text = text.replace(/^\s{0,3}([-*_])(\s*\1){2,}\s*$/gm, '');
  text = text.replace(/`([^`\n]{1,500})`/g, '$1');

  // Whitespace.
  text = text.replace(/[ \u00A0]+$/gm, '');
  text = text.replace(/\n{3,}/g, '\n\n');
  text = text.trim();

  if (text.length > maxChars) text = `${text.slice(0, maxChars - 1).trimEnd()}…`;
  return text;
}
