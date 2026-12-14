/**
 * Ask Hiku (M047): the one cleaner for text the chat shows that the model or the server wrote: Hiku's
 * prose (HikuText), conversation titles, card titles, facts and lines, and status labels.
 *
 * It removes characters that are invisible or that change how the text around them is drawn, so a title
 * or a line cannot reorder what the reader sees (a right-to-left override turning "txt.exe" into
 * "exe.txt") or hide characters between the visible ones: bidi embeddings, overrides, isolates and marks,
 * zero-width spaces and joiners, the word joiner and invisible operators, the soft hyphen, the combining
 * grapheme joiner, the Mongolian vowel separator, the Hangul fillers, variation selectors, the BOM, and
 * the tag characters.
 */

const INVISIBLE =
  // The class lists single code points on purpose (combining marks and selectors are what it removes).
  // eslint-disable-next-line no-misleading-character-class
  /[\u00AD\u034F\u061C\u115F\u1160\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\u3164\uFE00-\uFE0F\uFEFF\uFFA0]|[\u{E0000}-\u{E007F}]/gu;

/** The text without the characters above, with line breaks normalised to `\n`. */
export function cleanText(input: string): string {
  return input.replace(/\r\n?/g, '\n').replace(INVISIBLE, '');
}

/** One line for a title, a label or a fact: cleaned, whitespace collapsed. */
export function cleanLine(input: string): string {
  return cleanText(input).replace(/\s+/g, ' ').trim();
}
