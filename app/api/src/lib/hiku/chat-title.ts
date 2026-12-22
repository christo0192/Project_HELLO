/**
 * Ask Hiku: chat names. A chat is made with the default title; the first message the person sends names it
 * (deterministic, no model call), and the person can rename it (1 to 80 characters).
 *
 * The auto name is only ever written over the default title (the store's conditional update), so a title the
 * person typed is never overwritten.
 */
import { INVISIBLE_RE } from './tools/person-text.js';

export const HIKU_DEFAULT_TITLE = 'New chat';
/** About how long an automatic name is, before its ellipsis. */
export const HIKU_AUTO_TITLE_MAX = 60;
/** The longest a person may make a title. */
export const HIKU_RENAME_MAX = 80;

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001F\u007F]/g;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
/**
 * Characters that draw nothing: the invisible set the Hiku text tools already strip (zero-width, bidi
 * controls, BOM, soft hyphen), plus the blank fillers a title could be made of (Hangul fillers, braille
 * blank, Mongolian vowel separator, combining grapheme joiner) and tag characters.
 */
const HIDDEN_RE = new RegExp(`(?![\\u200C\\u200D])${INVISIBLE_RE.source}|[\\u3164\\u2800\\u115F\\u1160\\uFFA0\\u180E\\u034F]|[\\u{E0000}-\\u{E007F}]`, 'gu');
/**
 * The zero-width joiner and non-joiner join emoji and shape Persian and Indic words, so inside a title they stay;
 * they are only ever dropped from its ends, and a title made of nothing else is blank.
 */
const JOINERS_AT_ENDS_RE = /^[\u200C\u200D\s]+|[\u200C\u200D\s]+$/g;
const JOINERS_RE = /[\u200C\u200D]/g;
/** An agent mention the composer may leave at the start of the text: "@Name" (no spaces). */
const LEADING_MENTION_RE = /^(?:@\S{1,40}\s+)+/;
/** A title never holds more than this many code points, whatever its graphemes are (the column holds 120). */
const TITLE_CODE_POINTS_MAX = 100;

const segmenter: { segment(text: string): Iterable<{ segment: string }> } | null =
  typeof Intl !== 'undefined' && 'Segmenter' in Intl
    ? new (Intl as unknown as { Segmenter: new (l?: string, o?: { granularity: string }) => { segment(text: string): Iterable<{ segment: string }> } }).Segmenter(undefined, { granularity: 'grapheme' })
    : null;

/** The text as whole characters as a person sees them (emoji, accents and joined sequences kept whole). */
export function graphemes(text: string): string[] {
  return segmenter ? Array.from(segmenter.segment(text), (part) => part.segment) : Array.from(text);
}

/** One line: control characters, lone surrogates and invisible characters out, whitespace collapsed, trimmed. */
export function oneLine(raw: string): string {
  const text = raw.replace(CONTROL_RE, ' ').replace(LONE_SURROGATE_RE, '').replace(HIDDEN_RE, '').replace(/\s+/g, ' ').replace(JOINERS_AT_ENDS_RE, '');
  return text.replace(JOINERS_RE, '').trim() === '' ? '' : text;
}

/**
 * The automatic name for a chat from its first message: invisible characters out, whitespace collapsed, a
 * leading agent mention dropped, cut to about 60 characters (whole graphemes) at a word boundary with an
 * ellipsis. Never empty: falls back to the default title.
 */
export function autoTitleFromMessage(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return HIKU_DEFAULT_TITLE;
  const collapsed = oneLine(raw);
  const withoutMention = collapsed.replace(LEADING_MENTION_RE, '').trim();
  // A message that was only a mention keeps its words rather than going nameless.
  const text = withoutMention === '' ? collapsed : withoutMention;
  if (text === '') return HIKU_DEFAULT_TITLE;
  const parts = graphemes(text);
  const codePoints = Array.from(text).length;
  if (parts.length <= HIKU_AUTO_TITLE_MAX && codePoints <= TITLE_CODE_POINTS_MAX) return text;
  let cut: string[] = [];
  let used = 0;
  for (const part of parts) {
    const size = Array.from(part).length;
    if (cut.length >= HIKU_AUTO_TITLE_MAX || used + size > TITLE_CODE_POINTS_MAX) break;
    cut.push(part);
    used += size;
  }
  // Back to the last space, unless that would leave almost nothing (one very long word is cut hard).
  const space = cut.lastIndexOf(' ');
  if (space >= 20) cut = cut.slice(0, space);
  const head = cut.join('').replace(/[\s,;:.\-–—]+$/u, '');
  return head === '' ? HIKU_DEFAULT_TITLE : `${head}…`;
}

/**
 * A title the person typed: one line, 1 to 80 characters after trimming; null when it is empty (or only
 * invisible characters) or too long (the route answers 400).
 */
export function cleanRename(raw: string): string | null {
  const title = oneLine(raw);
  if (title === '') return null;
  return Array.from(title).length > HIKU_RENAME_MAX ? null : title;
}

/** True while the chat still has the title it was made with. */
export function isDefaultTitle(title: string): boolean {
  return title.trim() === HIKU_DEFAULT_TITLE;
}
