/**
 * Ask Hiku documents: what a document is, and the cheap check on the markup Hiku wrote.
 *
 * A document is a page Hiku designs itself (HTML, CSS and inline SVG). Nothing here makes it safe. SAFETY IS NOT
 * THE CHECK: the server puts its own Content-Security-Policy first in the assembled page (assemble.ts) and the web
 * app draws the page only inside a sandboxed frame without scripts (web lib/hiku/document.ts), so a page that slips
 * past every rule below still cannot run a script or reach the network. The check exists for two other reasons:
 * to tell the model plainly what it must not write (so the page works as a file the person downloads and opens
 * anywhere), and to turn away the obvious attempts early, e.g. markup that came from a candidate's name.
 *
 * It is a cheap check, not a parser and not a sanitiser: a linear scan over tags and attributes (no regex that can
 * backtrack over the whole text) and a few patterns for CSS. It never rewrites the page: it refuses, and says what.
 *
 * Also here: the text of a page as a person reads it (for the numbers check, `figureText`), and the small
 * find-and-replace edit the model may use to revise a page without sending it all again (`applyEdits`).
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
});

export interface DocumentRefusal {
  code: string;
  /** One plain sentence for the model: what was refused and what to do instead. */
  message: string;
}

const REFUSAL_LIMIT = 12;

/** Elements that are never written (they load, embed, redirect or submit). */
const FORBIDDEN_TAGS: Readonly<Record<string, DocumentRefusal>> = Object.freeze({
  script: { code: 'script_element', message: 'A script element: pages run without scripts, so draw with HTML, CSS and SVG only.' },
  noscript: { code: 'script_element', message: 'A script element: pages run without scripts, so draw with HTML, CSS and SVG only.' },
  iframe: { code: 'embed_element', message: 'An iframe, object, embed or similar element: a page cannot embed another page or plug-in.' },
  frame: { code: 'embed_element', message: 'An iframe, object, embed or similar element: a page cannot embed another page or plug-in.' },
  frameset: { code: 'embed_element', message: 'An iframe, object, embed or similar element: a page cannot embed another page or plug-in.' },
  object: { code: 'embed_element', message: 'An iframe, object, embed or similar element: a page cannot embed another page or plug-in.' },
  embed: { code: 'embed_element', message: 'An iframe, object, embed or similar element: a page cannot embed another page or plug-in.' },
  applet: { code: 'embed_element', message: 'An iframe, object, embed or similar element: a page cannot embed another page or plug-in.' },
  portal: { code: 'embed_element', message: 'An iframe, object, embed or similar element: a page cannot embed another page or plug-in.' },
  link: { code: 'head_element', message: 'A link, meta or base element: send only the markup that goes inside the body; styles go in the css argument or a style element.' },
  meta: { code: 'head_element', message: 'A link, meta or base element: send only the markup that goes inside the body; styles go in the css argument or a style element.' },
  base: { code: 'head_element', message: 'A link, meta or base element: send only the markup that goes inside the body; styles go in the css argument or a style element.' },
  form: { code: 'form_element', message: 'A form element: a page is a document, not a form.' },
  html: { code: 'wrapper_element', message: 'An html, head or body tag: send only the markup that goes inside the body, the app adds the rest.' },
  head: { code: 'wrapper_element', message: 'An html, head or body tag: send only the markup that goes inside the body, the app adds the rest.' },
  body: { code: 'wrapper_element', message: 'An html, head or body tag: send only the markup that goes inside the body, the app adds the rest.' },
});

const URL_ATTRIBUTES: ReadonlySet<string> = new Set([
  'href', 'xlink:href', 'src', 'poster', 'action', 'formaction', 'background', 'data', 'cite', 'ping', 'longdesc', 'manifest',
  'codebase', 'profile', 'usemap', 'lowsrc', 'dynsrc', 'icon',
]);

const EXTERNAL_MESSAGE = 'A link or file from outside the page (an href or src that is not a #anchor or a data: image): the page must be complete in itself, so draw it in SVG or embed an image as a data: URL.';
const CSS_URL_MESSAGE = 'CSS url() or @import pointing anywhere but a data: URL or a #reference: no external files, fonts or images; use a data: URL or system fonts.';

/** A data: URL a page may carry (an image or a font); never text/html or anything that is a document. */
const DATA_OK = /^data:(?:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon|svg\+xml)|font\/[a-z0-9.+-]+|application\/(?:font-[a-z0-9]+|x-font-[a-z0-9]+|vnd\.ms-fontobject|octet-stream))[;,]/;

const NAMED_ENTITIES: Readonly<Record<string, string>> = Object.freeze({
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', tab: '\t', newline: '\n', colon: ':', sol: '/', lpar: '(', rpar: ')',
  semi: ';', comma: ',', period: '.', percnt: '%', excl: '!', num: '#', plus: '+', equals: '=', quest: '?', commat: '@',
});

/** Character references decoded the way a browser does for an attribute (numeric ones without their ; too). */
export function decodeEntities(text: string): string {
  return text.replace(/&(?:#x([0-9a-f]{1,6})|#([0-9]{1,7})|([a-z]{2,8}));?/gi, (whole, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
    if (hex !== undefined || dec !== undefined) {
      const cp = hex !== undefined ? parseInt(hex, 16) : parseInt(dec as string, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : '';
    }
    const named = NAMED_ENTITIES[(name as string).toLowerCase()];
    return named === undefined ? whole : named;
  });
}

/** An attribute value as a URL parser would see it: entities decoded, control characters and spaces removed, lower case. */
function urlForm(value: string): string {
  // eslint-disable-next-line no-control-regex
  return decodeEntities(value).replace(/[\u0000-\u0020\u007f-\u009f\u200b-\u200f\u2028\u2029\ufeff]/g, '').toLowerCase();
}

export interface Attr { name: string; value: string }
export interface Tag { name: string; closing: boolean; attrs: Attr[] }

const isSpace = (c: string): boolean => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f';

/**
 * Every tag in the text, in one linear pass. Quotes are respected, a missing `>` at the end of the text is read as
 * a tag that ends there. Nothing is skipped (not even a comment: see below). It reads what a browser could read as a
 * tag (including `<svg/onload=...>` and an attribute with no quotes), and a little more.
 */
export function scanTags(html: string): Tag[] {
  const tags: Tag[] = [];
  const n = html.length;
  let i = 0;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;
    let p = lt + 1;
    // Comments are NOT skipped: a browser ends "<!-->" and "<!--->" at once, so a tag after them is a real tag, and a scan
    // that skipped to the next "-->" would walk past it. Reading the inside of a comment as markup refuses a little more, never less.
    let closing = false;
    if (html[p] === '/') {
      closing = true;
      p += 1;
    }
    // A tag name starts right after "<" or "</" (a "<" followed by a space is only text, to a browser as to this scan).
    const start = p;
    while (p < n && /[a-zA-Z0-9:_-]/.test(html[p])) p += 1;
    if (p === start || !/[a-zA-Z]/.test(html[start])) {
      i = lt + 1;
      continue;
    }
    const name = html.slice(start, p).toLowerCase();
    const attrs: Attr[] = [];
    while (p < n && html[p] !== '>') {
      while (p < n && (isSpace(html[p]) || html[p] === '/')) p += 1;
      if (p >= n || html[p] === '>') break;
      const aStart = p;
      // The first character of a name may be anything (an "=" starts a name in a browser too).
      p += 1;
      while (p < n && !isSpace(html[p]) && html[p] !== '=' && html[p] !== '>' && html[p] !== '/') p += 1;
      const aName = html.slice(aStart, p).toLowerCase();
      while (p < n && isSpace(html[p])) p += 1;
      let value = '';
      if (html[p] === '=') {
        p += 1;
        while (p < n && isSpace(html[p])) p += 1;
        const q = html[p];
        if (q === '"' || q === "'") {
          const close = html.indexOf(q, p + 1);
          value = html.slice(p + 1, close < 0 ? n : close);
          p = close < 0 ? n : close + 1;
        } else {
          const vStart = p;
          while (p < n && !isSpace(html[p]) && html[p] !== '>') p += 1;
          value = html.slice(vStart, p);
        }
      }
      attrs.push({ name: aName, value });
    }
    tags.push({ name, closing, attrs });
    i = p < n ? p + 1 : n;
  }
  return tags;
}

/** The text of every style element in the markup. */
function styleElements(html: string): string[] {
  const out: string[] = [];
  const re = /<style\b[^>]*>([\s\S]*?)(?:<\/style\s*>|$)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    out.push(m[1]);
    if (m[0].length === 0) re.lastIndex += 1;
  }
  return out;
}

/** CSS without comments, and without the insides of its string literals. */
function cssSkeleton(css: string): string {
  return css.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, ' ').replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, '""');
}

function urlAllowed(raw: string): boolean {
  const u = urlForm(raw);
  return u === '' || u.startsWith('#') || DATA_OK.test(u);
}

export function checkDocumentSource(input: { html: string; css: string }): DocumentRefusal[] {
  const found = new Map<string, DocumentRefusal>();
  const add = (r: DocumentRefusal): void => {
    if (!found.has(r.code)) found.set(r.code, r);
  };
  const { html, css } = input;
  if (css.includes('<')) {
    add({ code: 'css_angle_bracket', message: 'A "<" in the css argument: CSS never needs one; write it as \\3c inside a string.' });
  }
  for (const tag of scanTags(html)) {
    const forbidden = FORBIDDEN_TAGS[tag.name];
    if (forbidden) add(forbidden);
    if (tag.closing) continue;
    for (const attr of tag.attrs) {
      const name = attr.name;
      if (/^on[a-z]/.test(name)) {
        const shown = /^[a-z0-9]{3,24}$/.test(name) ? name : 'on...';
        add({ code: 'event_attribute', message: `The attribute ${shown}: event attributes (onclick, onload, onerror and the like) are not allowed; a page has no scripts.` });
      }
      const url = urlForm(attr.value);
      if (/^(?:javascript|vbscript|livescript|mocha):/.test(url) || ((name === 'to' || name === 'values' || name === 'from') && /(?:javascript|vbscript):/.test(url))) {
        add({ code: 'script_url', message: 'A javascript: URL: pages run without scripts.' });
      }
      if (name === 'attributename' && /href/.test(url)) {
        add({ code: 'external_url', message: EXTERNAL_MESSAGE });
      }
      if (name === 'srcset' || name === 'imagesrcset') {
        add({ code: 'external_url', message: EXTERNAL_MESSAGE });
      } else if (URL_ATTRIBUTES.has(name) && !urlAllowed(attr.value)) {
        add({ code: 'external_url', message: EXTERNAL_MESSAGE });
      }
      if (name === 'style' && attr.value.includes('\\') && /\\/.test(cssSkeleton(attr.value))) {
        add({ code: 'css_escape', message: 'A backslash escape in CSS outside a string: write the property and function names plainly.' });
      }
    }
  }
  // url() and @import anywhere in the page's text (style attributes, style elements, the css argument).
  const whole = `${html}\n${css}`;
  const urlRe = /url\s*\(\s*(['"]?)([^'")]*)/gi;
  let u: RegExpExecArray | null;
  while ((u = urlRe.exec(whole)) !== null) {
    if (!urlAllowed(u[2])) {
      add({ code: 'css_external', message: CSS_URL_MESSAGE });
      break;
    }
  }
  if (/@\s*import\b/i.test(whole) || /image-set\s*\(/i.test(whole)) add({ code: 'css_external', message: CSS_URL_MESSAGE });
  for (const sheet of [css, ...styleElements(html)]) {
    if (/\\/.test(cssSkeleton(sheet))) {
      add({ code: 'css_escape', message: 'A backslash escape in CSS outside a string: write the property and function names plainly.' });
      break;
    }
  }
  return [...found.values()].slice(0, REFUSAL_LIMIT);
}

// ── the page as a person reads it ────────────────────────────────────────

/** Elements whose text runs on into the text next to them (a figure split across tspans stays one figure). */
const INLINE_TAGS: ReadonlySet<string> = new Set([
  'span', 'b', 'i', 'u', 'em', 'strong', 'small', 'sup', 'sub', 'mark', 'a', 'abbr', 'code', 'kbd', 'samp', 'var', 'cite', 'q', 's',
  'del', 'ins', 'tspan', 'textpath', 'bdi', 'bdo', 'font', 'time', 'data', 'label',
]);

/** Elements that show their `value` attribute as text. */
const VALUE_TEXT_TAGS: ReadonlySet<string> = new Set(['input', 'button', 'option', 'data', 'output']);

/** Attributes whose text a person (or a screen reader) is shown. */
const TEXT_ATTRIBUTES: ReadonlySet<string> = new Set(['title', 'alt', 'aria-label', 'aria-description', 'aria-valuetext', 'placeholder', 'label']);

/**
 * The text of a page: everything a reader sees or hears: text between tags (a figure split across inline elements
 * stays whole, other elements separate), the SVG text, the words in title, alt and aria-label attributes and the
 * strings CSS draws with `content`. Character references are decoded (a figure written as &#54;&#49; is "61").
 * Style and script bodies are not text. Used by the numbers check only.
 */
export function figureText(input: { html: string; css: string }): string {
  const { html, css } = input;
  const out: string[] = [];
  let attrText = '';
  let usesAttr = /attr\s*\(/i.test(css);
  const sheets = [css, ...styleElements(html)];
  for (const sheet of sheets) {
    if (/attr\s*\(/i.test(sheet)) usesAttr = true;
    const re = /content\s*:\s*([^;}]*)/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(sheet)) !== null) {
      const strings = m[1].match(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g) ?? [];
      for (const s of strings) out.push(s.slice(1, -1).replace(/\\([0-9a-f]{1,6})\s?/gi, (_w, h: string) => String.fromCodePoint(Math.min(parseInt(h, 16), 0x10ffff) || 32)));
    }
  }
  // Text between tags.
  let text = '';
  const n = html.length;
  let i = 0;
  let skipUntil: string | null = null;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) {
      if (!skipUntil) text += html.slice(i);
      break;
    }
    if (!skipUntil) text += html.slice(i, lt);
    // Is it a tag at all? Decided from the first characters, so a "<" that is only text never makes the scan run to the end.
    const m = /^(\/?)([a-zA-Z][a-zA-Z0-9:_-]*)/.exec(html.slice(lt + 1, lt + 80));
    if (!m) {
      if (!skipUntil) text += '<';
      i = lt + 1;
      continue;
    }
    // Find the end of this tag, respecting quotes.
    let p = lt + 1;
    let quote = '';
    while (p < n) {
      const c = html[p];
      if (quote) {
        if (c === quote) quote = '';
      } else if (c === '"' || c === "'") {
        quote = c;
      } else if (c === '>') break;
      p += 1;
    }
    const raw = html.slice(lt + 1, p);
    const name = m[2].toLowerCase();
    const closing = m[1] === '/';
    if (skipUntil) {
      if (closing && name === skipUntil) skipUntil = null;
    } else if (!closing && (name === 'style' || name === 'script')) {
      skipUntil = name;
    } else {
      if (!closing) {
        for (const attr of scanTags(`<${raw}>`)[0]?.attrs ?? []) {
          if ((TEXT_ATTRIBUTES.has(attr.name) || (attr.name === 'value' && VALUE_TEXT_TAGS.has(name))) && attr.value.trim() !== '') attrText += `\n${attr.value}`;
          else if (usesAttr && attr.name !== 'style' && !URL_ATTRIBUTES.has(attr.name) && attr.value.trim() !== '' && attr.value.length <= 200) attrText += `\n${attr.value}`;
        }
      }
      text += INLINE_TAGS.has(name) ? '' : '\n';
    }
    i = p + 1;
  }
  out.push(decodeEntities(text), decodeEntities(attrText));
  return out.join('\n');
}

// ── revising without resending ───────────────────────────────────────────

export interface DocumentEdit {
  in: 'html' | 'css';
  find: string;
  replace: string;
}

export type EditResult = { ok: true; html: string; css: string } | { ok: false; code: 'edit_not_found' | 'edit_ambiguous'; edit: number };

/** Each edit replaces exactly one occurrence of `find`, in order. */
export function applyEdits(base: { html: string; css: string }, edits: readonly DocumentEdit[]): EditResult {
  let { html, css } = base;
  for (let k = 0; k < edits.length; k += 1) {
    const e = edits[k];
    const text = e.in === 'css' ? css : html;
    const at = text.indexOf(e.find);
    if (at < 0) return { ok: false, code: 'edit_not_found', edit: k + 1 };
    if (text.indexOf(e.find, at + Math.max(1, e.find.length)) >= 0) return { ok: false, code: 'edit_ambiguous', edit: k + 1 };
    const next = `${text.slice(0, at)}${e.replace}${text.slice(at + e.find.length)}`;
    if (e.in === 'css') css = next;
    else html = next;
  }
  return { ok: true, html, css };
}

/** UTF-8 bytes of the page's source. */
export function sourceBytes(input: { html: string; css: string }): number {
  return Buffer.byteLength(input.html, 'utf8') + Buffer.byteLength(input.css, 'utf8');
}
