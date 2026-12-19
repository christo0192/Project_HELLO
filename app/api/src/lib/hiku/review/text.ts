/**
 * Ask Hiku's own review (M047 S3): the small text helpers the review code shares. Pure.
 *
 *  - `foldText`: the form two pieces of text are compared in (quote check, criterion labels): NFKC, lower
 *    case, invisible characters removed, curly quotes and dashes made plain, runs of white space one space.
 *  - `isSubstantiveAnswer`: the deliberately simple rule for "the candidate really answered" that the
 *    "cannot judge" floor (fewer than 3 substantive answers) and the confidence rules count with.
 *  - `sliceCodePoints`: a cut that never splits a surrogate pair (the database counts characters, JavaScript
 *    counts UTF-16 units).
 */

const INVISIBLE = /[\u0000-\u0008\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u00AD\u061C]/g;
const TAG_CHARS = /[\u{E0000}-\u{E007F}]/gu;

/** The comparison form of a text (see the file header). Never throws. */
export function foldText(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(INVISIBLE, '')
    .replace(TAG_CHARS, '')
    .replace(/[‘’‚‛ʼ`´]/g, "'")
    .replace(/[“”„‟]/g, '"')
    .replace(/[‐-―−]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The first `max` characters (code points), never half of a surrogate pair. */
export function sliceCodePoints(text: string, max: number): string {
  if (text.length <= max) return text;
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join('');
}

/** Number of characters as the database counts them (code points). */
export function codePointLength(text: string): number {
  let n = 0;
  for (const ch of text) {
    void ch;
    n += 1;
  }
  return n;
}

/** Words that, alone, are not an answer to a screening question (greetings, line checks, "say that again"). */
export const FILLER_WORDS: ReadonlySet<string> = new Set([
  'hello', 'hi', 'hey', 'hmm', 'hm', 'uh', 'um', 'ok', 'okay', 'yes', 'yeah', 'yep', 'no', 'nope', 'sorry', 'pardon',
  'repeat', 'again', 'please', 'thanks', 'thank', 'you', 'can', 'could', 'would', 'what', 'that', 'this', 'the', 'is', 'a',
  'an', 'bye', 'wait', 'hold', 'one', 'moment', 'sure', 'right', 'alright', 'fine', 'good', 'morning', 'afternoon',
  'evening', 'speaking', 'i', 'am', 'are', 'it', 'so', 'and', 'to', 'of', 'me', 'my', 'voice', 'clear',
  'hear', 'hearing', 'audible', 'line', 'there', 'still',
]);

/** Words (letters and digits) of a text, in its folded form. */
export function wordsOf(text: string): string[] {
  return foldText(text).match(/[\p{L}\p{N}]+/gu) ?? [];
}

/**
 * A candidate turn that really answers something: at least two words that are not greetings, line checks or
 * "say that again" (so "fifteen days" and "I can join next month" count; "hello", "yes yes" and "can you
 * repeat that" do not). A rule this simple will be wrong at the edges; it is the floor for "cannot judge"
 * and an input of the confidence rules, nothing more, and both are shown in the stored basis.
 */
export function isSubstantiveAnswer(text: string): boolean {
  let real = 0;
  for (const w of wordsOf(text)) if (!FILLER_WORDS.has(w)) real += 1;
  return real >= 2;
}
