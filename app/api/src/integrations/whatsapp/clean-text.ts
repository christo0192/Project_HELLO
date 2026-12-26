/**
 * whatsapp/clean-text.ts: the one cleaning of a text staff or a page gives the bots (0238's rule). On its own, with
 * no import, so both the save-time check and the reply check can use it without an import cycle.
 */
/**
 * Removed from every text before it is checked and saved: C0 and C1 control characters (a line break and a
 * tab are kept, a tab as a space), the soft hyphen, the Arabic letter mark, the Mongolian vowel separator,
 * zero-width space, left-to-right and right-to-left marks, bidirectional embeddings, overrides and isolates,
 * word joiner and invisible operators, and the byte-order mark. The same set 0238's
 * `whatsapp_knowledge_text_has_hidden` refuses (plus the soft hyphen). Zero-width non-joiner and joiner
 * (U+200C, U+200D) are KEPT in the saved text, because Indian scripts and emoji use them; the checks read
 * the text without them, as 0238's fold does.
 */
const HIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f­؜᠎​‎‏‪-‮⁠-⁤⁦-⁩﻿]/g;

/** A staff text as it is checked and saved: NFC, CRLF as LF, a tab as a space, no hidden character, trimmed. */
export function cleanKnowledgeText(value: string): string {
  if (typeof value !== 'string') return '';
  return value
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, ' ')
    .replace(HIDDEN, '')
    .trim();
}
