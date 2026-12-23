/**
 * Ask Hiku documents: what a document is, the small checks on the text Hiku sends, and the edits it may use to revise a
 * page without sending it all again. The check on the page's MARKUP is inspect.ts (a real HTML parser; nothing here reads
 * markup).
 *
 * A document is a page Hiku designs itself (HTML, CSS and inline SVG). SAFETY IS NOT THE CHECK: the server puts its own
 * Content-Security-Policy first in the assembled page (assemble.ts) and the web app draws it only inside a sandboxed frame
 * without scripts. The checks exist to tell the model what it must not write and to turn away the obvious.
 */

export const DOCUMENT_PAGES = ['a4-portrait', 'a4-landscape', 'letter-portrait', 'letter-landscape', 'image'] as const;
export type DocumentPage = (typeof DOCUMENT_PAGES)[number];

export const DOCUMENT_LIMITS = Object.freeze({
  /** html and css together, in UTF-8 bytes (the table's CHECK is 420,000 for each). */
  sourceBytes: 400_000,
  title: 200,
  summary: 300,
  /** A picture's own size, in pixels. */
  imageMin: 200,
  imageMax: 4_000,
  imageDefaultWidth: 1_200,
  imageDefaultHeight: 800,
  /** Versions of one document. */
  versions: 20,
  /** One find-and-replace edit's text. */
  editText: 20_000,
  edits: 20,
  /** How deep the markup may nest (a browser stops at 512 too). */
  depth: 512,
});

export interface DocumentRefusal {
  code: string;
  /** One plain sentence for the model: what was refused and what to do instead. */
  message: string;
}

/** Unicode controls that reorder what a reader sees (embeddings, overrides, isolates): never allowed in a title, summary or page. */
function isBidiControl(code: number): boolean {
  return (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
}

/**
 * The first character in `text` that a page, title or summary may not carry: a C0 control other than tab, line feed and
 * carriage return, DEL, or a bidirectional override. A plain loop (nothing here is a regular expression on model text).
 */
export function findBadCharacter(text: string): 'control' | 'bidi' | null {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) return 'control';
    if (code === 0x7f) return 'control';
    if (isBidiControl(code)) return 'bidi';
  }
  return null;
}

/** Line breaks as the parser reads them: CRLF and CR become LF (so what is stored is what the browser reads). */
export function normalizeNewlines(text: string): string {
  return text.includes('\r') ? text.split('\r\n').join('\n').split('\r').join('\n') : text;
}

// ── revising without resending ───────────────────────────────────────────

export interface DocumentEdit {
  in: 'html' | 'css';
  find: string;
  replace: string;
}

export type EditResult = { ok: true; html: string; css: string } | { ok: false; code: 'edit_not_found' | 'edit_ambiguous'; edit: number };

/** The text the way the untrusted fence shows it: & < > written as &amp; &lt; &gt; (what doc.get hands the model). */
export function fenceUnescape(text: string): string {
  if (!text.includes('&')) return text;
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] === '&') {
      if (text.startsWith('&lt;', i)) { out += '<'; i += 4; continue; }
      if (text.startsWith('&gt;', i)) { out += '>'; i += 4; continue; }
      if (text.startsWith('&amp;', i)) { out += '&'; i += 5; continue; }
    }
    out += text[i];
    i += 1;
  }
  return out;
}

function occurrences(text: string, find: string): number {
  let count = 0;
  let at = text.indexOf(find);
  while (at >= 0 && count < 2) {
    count += 1;
    at = text.indexOf(find, at + Math.max(1, find.length));
  }
  return count;
}

/**
 * Each edit replaces exactly one occurrence of `find`, in order. The model reads the stored source through the untrusted
 * fence, which writes & < > as &amp; &lt; &gt;; it may send `find` either as the stored text or as the fence showed it. The
 * stored form is tried first; only when it is not there at all is the fence's form read back (and `replace` read back with
 * it), so an edit on text that contains `&amp;` works whichever way the model copied it.
 */
export function applyEdits(base: { html: string; css: string }, edits: readonly DocumentEdit[]): EditResult {
  let { html, css } = base;
  for (let k = 0; k < edits.length; k += 1) {
    const e = edits[k];
    const text = e.in === 'css' ? css : html;
    let find = e.find;
    let replace = e.replace;
    let n = occurrences(text, find);
    if (n === 0) {
      const alt = fenceUnescape(find);
      if (alt !== find && occurrences(text, alt) > 0) {
        find = alt;
        replace = fenceUnescape(replace);
        n = occurrences(text, find);
      }
    }
    if (n === 0) return { ok: false, code: 'edit_not_found', edit: k + 1 };
    if (n > 1) return { ok: false, code: 'edit_ambiguous', edit: k + 1 };
    const at = text.indexOf(find);
    const next = `${text.slice(0, at)}${replace}${text.slice(at + find.length)}`;
    if (e.in === 'css') css = next;
    else html = next;
  }
  return { ok: true, html, css };
}

/** UTF-8 bytes of the page's source. */
export function sourceBytes(input: { html: string; css: string }): number {
  return Buffer.byteLength(input.html, 'utf8') + Buffer.byteLength(input.css, 'utf8');
}
