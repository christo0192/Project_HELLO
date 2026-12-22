/**
 * Ask Hiku: chat names. A chat is made with the default title; the first message the person sends names it
 * (deterministic, no model call), and the person can rename it (1 to 80 characters).
 *
 * The auto name is only ever written over the default title (the store's conditional update), so a title the
 * person typed is never overwritten.
 */

export const HIKU_DEFAULT_TITLE = 'New chat';
/** About how long an automatic name is, before its ellipsis. */
export const HIKU_AUTO_TITLE_MAX = 60;
/** The longest a person may make a title. */
export const HIKU_RENAME_MAX = 80;

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001F\u007F]/g;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
/** An agent mention the composer may leave at the start of the text: "@Name" (no spaces). */
const LEADING_MENTION_RE = /^(?:@\S{1,40}\s+)+/;

/** One line: control characters and lone surrogates out, whitespace collapsed, trimmed. */
export function oneLine(raw: string): string {
  return raw.replace(CONTROL_RE, ' ').replace(LONE_SURROGATE_RE, '').replace(/\s+/g, ' ').trim();
}

/**
 * The automatic name for a chat from its first message: whitespace collapsed, a leading agent mention
 * dropped, cut to about 60 characters at a word boundary with an ellipsis. Never empty: falls back to
 * the default title.
 */
export function autoTitleFromMessage(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return HIKU_DEFAULT_TITLE;
  const collapsed = oneLine(raw);
  const withoutMention = collapsed.replace(LEADING_MENTION_RE, '').trim();
  // A message that was only a mention keeps its words rather than going nameless.
  const text = withoutMention === '' ? collapsed : withoutMention;
  if (text === '') return HIKU_DEFAULT_TITLE;
  const chars = Array.from(text);
  if (chars.length <= HIKU_AUTO_TITLE_MAX) return text;
  let cut = chars.slice(0, HIKU_AUTO_TITLE_MAX);
  // Back to the last space, unless that would leave almost nothing (one very long word is cut hard).
  const space = cut.lastIndexOf(' ');
  if (space >= 20) cut = cut.slice(0, space);
  const head = cut.join('').replace(/[\s,;:.\-–—]+$/u, '');
  return head === '' ? HIKU_DEFAULT_TITLE : `${head}…`;
}

/**
 * A title the person typed: one line, 1 to 80 characters after trimming; null when it is empty or too
 * long (the route answers 400).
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
