/**
 * Ask Hiku documents: the check on the page Hiku wrote, done on the TREE a real HTML parser builds (parse5, the
 * WHATWG tokenizer and tree builder), not on the text.
 *
 * Why a parser. A page is read by a browser's tokenizer, which has states a text scan cannot follow: comments that end at
 * "<!-->", raw text in style, RCDATA in title and textarea, CDATA in svg, foreign content that breaks out on a meta tag.
 * A scan of its own disagrees with the browser in those places, and one open quote in a comment can hide a forbidden tag
 * after it. So the page is assembled EXACTLY as the browser will receive it (assemble.ts, the server's head first), parsed
 * once, and every rule below walks the resulting tree. What is stored is the parser's own serialisation of the body, parsed
 * and serialised a second time to prove it is stable (a page that does not read the same way twice is turned away), so the
 * check, the numbers guard and the browser all see one structure.
 *
 * SAFETY IS STILL NOT THE CHECK: the policy first in the head and the frame's empty sandbox hold if every rule here is
 * wrong. The rules tell the model what not to write and turn away the obvious.
 *
 * Nothing in this file runs a regular expression on model text: HTML goes through the parser, CSS through the linear
 * scanner `scanCss`, and the few string tests are plain loops, indexOf and Set lookups.
 */

import { parse, serialize, type DefaultTreeAdapterTypes as Tree } from 'parse5';
import { assembleDocument, type DocumentForAssembly } from './assemble.js';
import { DOCUMENT_LIMITS, findBadCharacter, normalizeNewlines, type DocumentRefusal } from './source.js';

type TreeNode = Tree.Node;
type TreeElement = Tree.Element;

const REFUSAL_LIMIT = 12;

const SCRIPT: DocumentRefusal = { code: 'script_element', message: 'A script or noscript element: pages run without scripts, so draw with HTML, CSS and SVG only.' };
const EMBED: DocumentRefusal = { code: 'embed_element', message: 'An iframe, object, embed or similar element: a page cannot embed another page or plug-in.' };
const HEAD: DocumentRefusal = { code: 'head_element', message: 'A link, meta or base element: send only the markup that goes inside the body; styles go in the css argument or a style element.' };
const LEGACY: DocumentRefusal = { code: 'legacy_element', message: 'A noembed, noframes, plaintext, xmp or template element: write ordinary markup on the page itself.' };

/** Elements that are never written (they load, embed, redirect, submit or hide content), by local name in any namespace. */
const FORBIDDEN: ReadonlyMap<string, DocumentRefusal> = new Map<string, DocumentRefusal>([
  ['script', SCRIPT], ['noscript', SCRIPT],
  ['iframe', EMBED], ['frame', EMBED], ['frameset', EMBED], ['object', EMBED], ['embed', EMBED], ['applet', EMBED], ['portal', EMBED],
  ['link', HEAD], ['meta', HEAD], ['base', HEAD],
  ['form', { code: 'form_element', message: 'A form element: a page is a document, not a form.' }],
  ['noembed', LEGACY], ['noframes', LEGACY], ['plaintext', LEGACY], ['xmp', LEGACY], ['template', LEGACY],
  // Form pickers. Current browsers let a select's options hold ordinary markup, which a parser built on the older rules (parse5 at
  // this version) drops; a real-browser comparison caught a meta element hidden inside one, so the whole family is refused.
  ['select', { code: 'form_element', message: 'A select, option, optgroup or datalist element: a page is a document, not a form.' }],
  ['option', { code: 'form_element', message: 'A select, option, optgroup or datalist element: a page is a document, not a form.' }],
  ['optgroup', { code: 'form_element', message: 'A select, option, optgroup or datalist element: a page is a document, not a form.' }],
  ['datalist', { code: 'form_element', message: 'A select, option, optgroup or datalist element: a page is a document, not a form.' }],
  ['selectedcontent', { code: 'form_element', message: 'A select, option, optgroup or datalist element: a page is a document, not a form.' }],
  ['bdo', { code: 'bidi_override', message: 'A bdo element or a CSS unicode-bidi override: text must read in the order it is written.' }],
]);

const M = {
  event: { code: 'event_attribute', message: 'An event attribute (onclick, onload, onerror and the like): a page has no scripts.' },
  scriptUrl: { code: 'script_url', message: 'A javascript: URL: pages run without scripts.' },
  external: { code: 'external_url', message: 'A link or file from outside the page (an href or src that is not a #anchor or a small data: image): the page must be complete in itself, so draw it in inline SVG or embed an image as a data: URL.' },
  link: { code: 'link_href', message: 'A link (a or area) to anything but a #anchor on the same page: a page is read or printed, so it carries no links out.' },
  data: { code: 'data_url', message: 'A data: URL of a type a page does not need (only png, jpeg, gif, webp, avif, bmp and icon images, and woff, woff2, ttf and otf fonts in CSS, are allowed): draw an svg as inline svg elements, not as a data: image.' },
  interactive: { code: 'interactive_attribute', message: 'A contenteditable, autofocus, tabindex, download, accesskey or srcdoc attribute: a page is read, not operated.' },
  cssExternal: { code: 'css_external', message: 'CSS url() or @import pointing anywhere but a #reference or a small data: image or font, or an image-set(): no external files, fonts or images; use system fonts and inline SVG.' },
  cssEscape: { code: 'css_escape', message: 'A backslash escape in CSS outside a string: write the property and function names plainly.' },
  counter: { code: 'counter_function', message: 'A CSS counter() or counters(): numbers on a page are written out, so every figure can be checked.' },
  wrapper: { code: 'wrapper_element', message: 'Attributes on an html, head or body tag: send only the markup that goes inside the body, the app adds the page around it.' },
  breakout: { code: 'css_breakout', message: 'The css argument closes its style element early (a closing style tag): write plain CSS only.' },
  unstable: { code: 'unstable_markup', message: 'The markup does not read the same way twice (it is built to confuse a parser): write plain, well-formed markup.' },
  deep: { code: 'too_deep', message: 'The markup nests more than 512 levels deep: flatten it.' },
  bidi: { code: 'bidi_text', message: 'A bidirectional embedding, override or isolate control character: text must read in the order it is written.' },
  control: { code: 'control_character', message: 'A control character other than tab, line feed and carriage return: remove it.' },
} satisfies Record<string, DocumentRefusal>;

const URL_ATTRIBUTES: ReadonlySet<string> = new Set([
  'href', 'src', 'poster', 'action', 'formaction', 'background', 'data', 'cite', 'ping', 'longdesc', 'manifest',
  'codebase', 'profile', 'usemap', 'lowsrc', 'dynsrc', 'icon',
]);
const INTERACTIVE_ATTRIBUTES: ReadonlySet<string> = new Set(['contenteditable', 'autofocus', 'tabindex', 'download', 'accesskey', 'srcdoc']);

/** Images a page may carry as a data: URL (never svg: inline svg is the way, and the numbers check can read it). */
const DATA_IMAGES: ReadonlySet<string> = new Set([
  'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp', 'image/x-icon', 'image/vnd.microsoft.icon',
]);
const DATA_FONTS: ReadonlySet<string> = new Set([
  'font/woff', 'font/woff2', 'font/ttf', 'font/otf', 'application/font-woff', 'application/font-woff2', 'application/x-font-ttf', 'application/x-font-otf',
]);

// ── small string helpers (loops, no regular expressions) ─────────────────

/** A URL the way a URL parser reads it: spaces, controls and zero-width characters removed, lower case. */
function urlForm(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if (c <= 0x20 || (c >= 0x7f && c <= 0x9f) || (c >= 0x200b && c <= 0x200f) || c === 0x2028 || c === 0x2029 || c === 0xfeff) continue;
    out += value[i];
  }
  return out.toLowerCase();
}

function isScriptScheme(nv: string): boolean {
  return nv.startsWith('javascript:') || nv.startsWith('vbscript:') || nv.startsWith('livescript:') || nv.startsWith('mocha:');
}

/** The media type of a data: URL (up to the first ; or ,), or null when it is not one. */
function dataType(nv: string): string | null {
  if (!nv.startsWith('data:')) return null;
  let end = 5;
  while (end < nv.length && end < 120 && nv[end] !== ';' && nv[end] !== ',') end += 1;
  return nv.slice(5, end);
}

function isLetter(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90);
}

// ── CSS: a linear scanner ────────────────────────────────────────────────

export interface CssFacts {
  /** The argument of every url(). */
  urls: string[];
  imports: boolean;
  imageFunctions: boolean;
  escape: boolean;
  counter: boolean;
  attr: boolean;
  bidiOverride: boolean;
  /** What each `content:` declaration draws: its strings joined as they are drawn (adjacent strings run together). */
  contents: string[];
}

const IMAGE_FUNCTIONS: ReadonlySet<string> = new Set(['image-set', '-webkit-image-set', 'cross-fade', '-webkit-cross-fade', 'image', 'src', 'element', 'paint']);

function isIdentStart(code: number): boolean {
  return isLetter(code) || code === 0x5f || code === 0x2d || code > 127;
}
function isIdentChar(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}
function isCssSpace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

/** A CSS string's text with its escapes read (\2022, \" and a line continuation). */
function decodeCssString(raw: string): string {
  if (!raw.includes('\\')) return raw;
  let out = '';
  let i = 0;
  while (i < raw.length) {
    const c = raw[i];
    if (c !== '\\') { out += c; i += 1; continue; }
    i += 1;
    if (i >= raw.length) break;
    let hex = '';
    while (i < raw.length && hex.length < 6 && ((raw.charCodeAt(i) >= 48 && raw.charCodeAt(i) <= 57) || (raw.charCodeAt(i) >= 97 && raw.charCodeAt(i) <= 102) || (raw.charCodeAt(i) >= 65 && raw.charCodeAt(i) <= 70))) {
      hex += raw[i];
      i += 1;
    }
    if (hex !== '') {
      const cp = parseInt(hex, 16);
      out += cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : '\ufffd';
      if (i < raw.length && isCssSpace(raw.charCodeAt(i))) i += 1;
    } else if (raw[i] === '\n') {
      i += 1;
    } else {
      out += raw[i];
      i += 1;
    }
  }
  return out;
}

/** Reads a quoted string starting at `start` (the quote). Returns its raw inside and the index after it. */
function readCssString(css: string, start: number): { raw: string; next: number } {
  const quote = css[start];
  let j = start + 1;
  while (j < css.length && css[j] !== quote) {
    if (css[j] === '\\') j += 2;
    else if (css[j] === '\n') break;
    else j += 1;
  }
  const end = Math.min(j, css.length);
  return { raw: css.slice(start + 1, end), next: j < css.length && css[j] === quote ? j + 1 : end };
}

/**
 * One pass over CSS: comments and strings are skipped as the tokenizer skips them; it records every url() argument, @import,
 * the functions that load images, a backslash outside a string, counter functions, attr(), a unicode-bidi override and what
 * each `content` declaration draws. Linear: every branch advances.
 */
export function scanCss(css: string): CssFacts {
  const f: CssFacts = { urls: [], imports: false, imageFunctions: false, escape: false, counter: false, attr: false, bidiOverride: false, contents: [] };
  const n = css.length;
  let i = 0;
  let content: string | null = null;
  const endContent = () => {
    if (content !== null) {
      f.contents.push(content);
      content = null;
    }
  };
  while (i < n) {
    const c = css[i];
    const code = css.charCodeAt(i);
    if (c === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
    } else if (c === '"' || c === "'") {
      const s = readCssString(css, i);
      if (content !== null) content += decodeCssString(s.raw);
      i = s.next;
    } else if (c === '\\') {
      f.escape = true;
      i += 2;
    } else if (c === ';' || c === '}') {
      endContent();
      i += 1;
    } else if (c === '@') {
      let j = i + 1;
      while (j < n && isIdentChar(css.charCodeAt(j))) j += 1;
      if (css.slice(i + 1, j).toLowerCase() === 'import') f.imports = true;
      i = Math.max(j, i + 1);
    } else if (isIdentStart(code)) {
      let j = i + 1;
      while (j < n && isIdentChar(css.charCodeAt(j))) j += 1;
      const name = css.slice(i, j).toLowerCase();
      i = j;
      if (css[i] === '(') {
        if (name === 'url') {
          let k = i + 1;
          while (k < n && isCssSpace(css.charCodeAt(k))) k += 1;
          let arg: string;
          if (css[k] === '"' || css[k] === "'") {
            const s = readCssString(css, k);
            arg = decodeCssString(s.raw);
            k = s.next;
            while (k < n && css[k] !== ')') k += 1;
          } else {
            const from = k;
            while (k < n && css[k] !== ')') k += 1;
            arg = css.slice(from, k);
          }
          f.urls.push(arg);
          i = Math.min(n, k + 1);
          continue;
        }
        if (IMAGE_FUNCTIONS.has(name)) f.imageFunctions = true;
        else if (name === 'counter' || name === 'counters') f.counter = true;
        else if (name === 'attr') f.attr = true;
        i += 1;
      } else if (name === 'content' || name === 'unicode-bidi') {
        let k = i;
        while (k < n && isCssSpace(css.charCodeAt(k))) k += 1;
        if (css[k] === ':') {
          if (name === 'content') {
            endContent();
            content = '';
            i = k + 1;
          } else {
            let e = k + 1;
            while (e < n && css[e] !== ';' && css[e] !== '}') e += 1;
            if (css.slice(k + 1, e).toLowerCase().includes('override')) f.bidiOverride = true;
            i = e;
          }
        }
      }
    } else {
      i += 1;
    }
  }
  endContent();
  return f;
}

/** Whether a CSS url() argument may stay: a #reference, empty, or a small data: image or font. */
function cssUrlVerdict(arg: string): 'ok' | 'data' | 'external' {
  const nv = urlForm(arg);
  if (nv === '' || nv.startsWith('#')) return 'ok';
  const type = dataType(nv);
  if (type === null) return 'external';
  return DATA_IMAGES.has(type) || DATA_FONTS.has(type) ? 'ok' : 'data';
}

// ── the tree ─────────────────────────────────────────────────────────────

const isElement = (n: TreeNode): n is TreeElement => 'tagName' in n;
const isText = (n: TreeNode): n is Tree.TextNode => n.nodeName === '#text';

function childrenOf(n: TreeNode): TreeNode[] {
  if (isElement(n) && n.tagName === 'template' && 'content' in n) return [...(n as Tree.Template).content.childNodes];
  return 'childNodes' in n ? (n.childNodes as TreeNode[]) : [];
}

/** Elements whose text runs on into the text next to them (a figure split across tspans stays one figure). */
const INLINE: ReadonlySet<string> = new Set([
  'span', 'b', 'i', 'u', 'em', 'strong', 'small', 'sup', 'sub', 'mark', 'a', 'abbr', 'code', 'kbd', 'samp', 'var', 'cite', 'q', 's',
  'del', 'ins', 'tspan', 'textpath', 'bdi', 'font', 'time', 'data', 'label',
]);
/** Attributes whose text a person (or a screen reader) is shown. */
const TEXT_ATTRIBUTES: ReadonlySet<string> = new Set(['title', 'alt', 'aria-label', 'aria-description', 'aria-valuetext', 'placeholder', 'label']);
const VALUE_TEXT_TAGS: ReadonlySet<string> = new Set(['input', 'button', 'option', 'data', 'output']);

interface Analysis {
  refusals: DocumentRefusal[];
  /** The parser's serialisation of the body (what is stored). */
  html: string;
  /** What a reader sees or hears, for the numbers check (whitespace runs folded to one space). */
  text: string;
}

function fullName(attr: { name: string; prefix?: string }): string {
  return `${attr.prefix ? `${attr.prefix}:` : ''}${attr.name}`.toLowerCase();
}

/** Folds every run of whitespace to one space; block boundaries were already written as one space each. */
function foldSpace(text: string): string {
  let out = '';
  let pending = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 0xa0) {
      pending = out !== '';
    } else {
      if (pending) out += ' ';
      pending = false;
      out += text[i];
    }
  }
  return out;
}

function analyse(doc: DocumentForAssembly): Analysis {
  const found = new Map<string, DocumentRefusal>();
  const refuse = (r: DocumentRefusal): void => {
    if (!found.has(r.code) && found.size < REFUSAL_LIMIT) found.set(r.code, r);
  };
  const none: Analysis = { refusals: [], html: '', text: '' };
  const tree = parse(assembleDocument(doc), { scriptingEnabled: false });

  let htmlEl: TreeElement | null = null;
  for (const n of tree.childNodes) if (isElement(n) && n.tagName === 'html') htmlEl = n;
  let head: TreeElement | null = null;
  let body: TreeElement | null = null;
  if (htmlEl) {
    for (const n of htmlEl.childNodes) {
      if (isElement(n) && n.tagName === 'head') head = n;
      if (isElement(n) && n.tagName === 'body') body = n;
    }
  }
  if (!htmlEl || !head || !body) {
    refuse(M.unstable);
    return { ...none, refusals: [...found.values()] };
  }

  // The structure the server wrote: html has only lang, body and head carry nothing, and the head is exactly the server's
  // head (a css that closes its style element early, or markup that reaches the head, shows here).
  const onlyLang = htmlEl.attrs.length === 1 && htmlEl.attrs[0].name === 'lang' && htmlEl.attrs[0].value === 'en';
  if (!onlyLang || head.attrs.length > 0 || body.attrs.length > 0) refuse(M.wrapper);
  // The expected head is built with an EMPTY css (so a css that closes its style element cannot shape its own yardstick) and
  // the model's css is put back between the style tags as plain text.
  const expected = parse(assembleDocument({ ...doc, html: '', css: '' }), { scriptingEnabled: false });
  let expectedHead: TreeElement | null = null;
  for (const n of expected.childNodes) {
    if (isElement(n) && n.tagName === 'html') for (const m of n.childNodes) if (isElement(m) && m.tagName === 'head') expectedHead = m;
  }
  const empty = '<style id="hiku-document">\n\n</style>';
  const emptyHead = expectedHead ? serialize(expectedHead) : '';
  const at = emptyHead.indexOf(empty);
  const wanted = at < 0 ? '' : `${emptyHead.slice(0, at)}<style id="hiku-document">\n${doc.css}\n</style>${emptyHead.slice(at + empty.length)}`;
  if (at < 0 || wanted !== serialize(head)) refuse(M.breakout);

  const cssSources: string[] = [doc.css];
  const generic: string[] = [];
  const attrText: string[] = [];
  const pieces: string[] = [];
  const checkChars = (text: string): void => {
    const bad = findBadCharacter(text);
    if (bad === 'bidi') refuse(M.bidi);
    else if (bad === 'control') refuse(M.control);
  };
  let tooDeep = false;

  const checkElement = (el: TreeElement, name: string): void => {
    const forbidden = FORBIDDEN.get(name);
    if (forbidden) refuse(forbidden);
    for (const attr of el.attrs) {
      const full = fullName(attr);
      const bare = attr.name.toLowerCase();
      const value = attr.value;
      checkChars(value);
      if (full.length > 2 && full.startsWith('on') && isLetter(full.charCodeAt(2))) refuse(M.event);
      if (INTERACTIVE_ATTRIBUTES.has(bare)) refuse(M.interactive);
      const nv = urlForm(value);
      if (isScriptScheme(nv) || ((bare === 'to' || bare === 'values' || bare === 'from') && (nv.includes('javascript:') || nv.includes('vbscript:')))) refuse(M.scriptUrl);
      if (bare === 'attributename' && nv.includes('href')) refuse(M.external);
      if (bare === 'srcset' || bare === 'imagesrcset') {
        refuse(M.external);
      } else if (URL_ATTRIBUTES.has(bare)) {
        const type = dataType(nv);
        if ((name === 'a' || name === 'area') && bare === 'href') {
          if (!nv.startsWith('#')) refuse(M.link);
        } else if (nv === '' || nv.startsWith('#')) {
          // a reference inside the page
        } else if (type !== null) {
          if (!DATA_IMAGES.has(type)) refuse(M.data);
        } else if (!isScriptScheme(nv)) {
          refuse(M.external);
        }
      } else if (full === 'style') {
        cssSources.push(value);
      } else if (value.length >= 4 && value.toLowerCase().includes('url(')) {
        cssSources.push(value);
      }
      if (TEXT_ATTRIBUTES.has(bare) || (bare === 'value' && VALUE_TEXT_TAGS.has(name))) {
        if (value.trim() !== '') attrText.push(value);
      } else if (!URL_ATTRIBUTES.has(bare) && full !== 'style' && value.length <= 200 && value.trim() !== '') {
        generic.push(value);
      }
    }
  };

  // One walk over everything but the server's head: enter and exit events, in document order.
  interface Frame { node: TreeNode; depth: number; exit: boolean }
  const stack: Frame[] = [];
  const push = (nodes: TreeNode[], depth: number): void => {
    for (let k = nodes.length - 1; k >= 0; k -= 1) stack.push({ node: nodes[k], depth, exit: false });
  };
  push(tree.childNodes as TreeNode[], 0);
  while (stack.length > 0) {
    const { node, depth, exit } = stack.pop() as Frame;
    if (exit) {
      pieces.push(' ');
      continue;
    }
    if (node === head) continue;
    if (depth > DOCUMENT_LIMITS.depth + 3) {
      tooDeep = true;
      continue;
    }
    if (isText(node)) {
      checkChars(node.value);
      const parent = node.parentNode as TreeElement | null;
      const parentName = parent && isElement(parent) ? parent.tagName.toLowerCase() : '';
      if (parentName === 'style') cssSources.push(node.value);
      else if (parentName !== 'script') pieces.push(node.value);
      continue;
    }
    if (!isElement(node)) continue;
    const name = node.tagName.toLowerCase();
    if (node !== htmlEl && node !== body) checkElement(node, name);
    const inline = INLINE.has(name);
    if (!inline) pieces.push(' ');
    if (!inline) stack.push({ node, depth, exit: true });
    push(childrenOf(node), depth + 1);
  }
  if (tooDeep) refuse(M.deep);

  // CSS: the css argument, every style element's text and style attribute, and any value that holds a url().
  let usesAttr = false;
  const contents: string[] = [];
  for (const source of cssSources) {
    const facts = scanCss(source);
    for (const arg of facts.urls) {
      const verdict = cssUrlVerdict(arg);
      if (verdict === 'external') refuse(M.cssExternal);
      else if (verdict === 'data') refuse(M.data);
    }
    if (facts.imports || facts.imageFunctions) refuse(M.cssExternal);
    if (facts.escape) refuse(M.cssEscape);
    if (facts.counter) refuse(M.counter);
    if (facts.bidiOverride) refuse(FORBIDDEN.get('bdo') as DocumentRefusal);
    if (facts.attr) usesAttr = true;
    for (const text of facts.contents) {
      checkChars(text);
      contents.push(text);
    }
  }

  if (found.size > 0 || tooDeep) return { ...none, refusals: [...found.values()] };
  const text = [foldSpace(pieces.join('')), ...attrText.map((t) => foldSpace(t)), ...(usesAttr ? generic.map((t) => foldSpace(t)) : []), ...contents.map((t) => foldSpace(t))].join(' ');
  // The server's own line breaks are not the model's: one after the body tag, and the ones before the closing tag and after the
  // closing html tag (a browser puts that last one inside the body). Trailing line breaks are dropped, so the stored form is stable.
  let stored = serialize(body);
  if (stored.startsWith('\n')) stored = stored.slice(1);
  let end = stored.length;
  while (end > 0 && stored.charCodeAt(end - 1) === 10) end -= 1;
  stored = stored.slice(0, end);
  return { refusals: [], html: stored, text };
}

export type InspectResult =
  | { ok: true; html: string; css: string; text: string }
  | { ok: false; refusals: DocumentRefusal[] };

/**
 * Checks a page and returns what is stored. `html` and `css` are what the model wrote; the result's `html` is the parser's
 * serialisation of it (checked a second time and required to be the same), `css` is the model's CSS with its line breaks
 * as the parser reads them, and `text` is what a reader sees, for the numbers check.
 */
export function inspectDocument(input: DocumentForAssembly): InspectResult {
  const clean: DocumentForAssembly = { ...input, html: normalizeNewlines(input.html), css: normalizeNewlines(input.css) };
  const first = analyse(clean);
  if (first.refusals.length > 0) return { ok: false, refusals: first.refusals };
  // What is stored must read the same way when the browser reads it again, and pass the same rules.
  const stored: DocumentForAssembly = { ...clean, html: first.html };
  const second = analyse(stored);
  if (second.refusals.length > 0) return { ok: false, refusals: second.refusals };
  if (second.html !== first.html) return { ok: false, refusals: [M.unstable] };
  return { ok: true, html: second.html, css: clean.css, text: second.text };
}
