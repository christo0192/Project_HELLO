/**
 * source-extract.mjs: text with its structure from a company web page, Word file or PDF ("Sources" in Bot
 * knowledge). Imported by resume-parser-child.mjs, in the child process, only for the three type names in
 * SOURCE_TYPES; a résumé never loads this file.
 *
 * The answer is plain text, one line per block, so the parent can cut it anywhere without breaking it:
 *
 *   <kind>[-]<TAB><text>
 *
 *   P       the page's own title
 *   H1..H6  a heading
 *   T       a paragraph, a list item or one table row (cells joined by " | ")
 *   -       the block is hidden on the page (hidden, aria-hidden, display:none, a closed <details>)
 *
 * Every line has a kind and no text ever holds a tab or a line break, so page text cannot pose as a heading or
 * hide the "hidden" mark. Links, pictures, scripts, styles, menus, footers and forms are never read.
 */

export const SOURCE_TYPES = Object.freeze({
  html: 'application/x-source-html',
  word: 'application/x-source-word',
  pdf: 'application/x-source-pdf',
});

/** One block of text on one line. */
const flat = (text) => text.replace(/\s+/g, ' ').trim();
const hasWord = (text) => /[\p{L}\p{N}]/u.test(text);

export async function extractSource(buf, type) {
  if (type === SOURCE_TYPES.html) return extractHtml(buf.toString('utf-8'));
  if (type === SOURCE_TYPES.word) {
    const mammoth = (await import('mammoth')).default;
    // A picture becomes nothing: it is never decoded, embedded or kept.
    const out = await mammoth.convertToHtml({ buffer: buf }, {
      convertImage: () => [],
      styleMap: ["p[style-name='Title'] => h1:fresh", "p[style-name='Subtitle'] => p:fresh"],
    });
    return extractHtml(out.value);
  }
  if (type === SOURCE_TYPES.pdf) return extractPdf(buf);
  return null;
}

// ---------------------------------------------------------------------------------------------
// HTML (web pages, and Word after mammoth)
// ---------------------------------------------------------------------------------------------

const SKIP = new Set([
  'script', 'style', 'template', 'noscript', 'nav', 'footer', 'form', 'head', 'svg', 'math', 'canvas', 'iframe',
  'object', 'embed', 'video', 'audio', 'picture', 'img', 'map', 'input', 'select', 'textarea', 'datalist', 'option',
  'del', 's', 'strike', 'noembed', 'noframes', 'title',
]);
const SKIP_ROLES = new Set(['navigation', 'contentinfo', 'search', 'menu', 'menubar']);
const INLINE = new Set([
  'a', 'abbr', 'b', 'bdi', 'bdo', 'big', 'cite', 'code', 'data', 'dfn', 'em', 'font', 'i', 'ins', 'kbd', 'label',
  'mark', 'q', 'samp', 'small', 'span', 'strong', 'sub', 'sup', 'time', 'tt', 'u', 'var', 'wbr', 'button',
]);
const HEADING = /^h[1-6]$/;
/** A paragraph that is only bold and this short is a heading written by hand. */
const BOLD_HEADING_MAX = 80;

const attr = (el, name) => el.attrs?.find((a) => a.name === name)?.value;
const isElement = (n) => typeof n.tagName === 'string';

function isHidden(el) {
  if (attr(el, 'hidden') !== undefined || attr(el, 'aria-hidden') === 'true') return true;
  if (el.tagName === 'dialog' && attr(el, 'open') === undefined) return true;
  const style = attr(el, 'style');
  if (style === undefined) return false;
  const css = style.slice(0, STYLE_MAX);
  return UNSEEN.some((re) => re.test(css)) || (SEE_THROUGH.test(css) && !FADES_IN.test(css));
}

/** An inline style longer than this is not read further. */
const STYLE_MAX = 4_000;
const NIL = String.raw`0*(?:\.0*)?(?:%|[a-z]{1,4})?\s*(?:!important\s*)?(?:;|$)`;
/**
 * Inline styles that keep a text from being seen (S35): not drawn, see-through, without a size, moved off the screen
 * or cut to nothing. Classes of a style sheet are not read, so staff review stays the guard for those.
 */
const UNSEEN = [
  /display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)/i,
  new RegExp(String.raw`(?:^|;)\s*font-size\s*:\s*(?=[.0])${NIL}`, 'i'),
  /(?:^|;)\s*(?:left|right|top|bottom|text-indent|margin(?:-(?:left|top|right))?)\s*:\s*-(?:\d{4,}(?:\.\d+)?(?:px|pt)|\d{3,}(?:\.\d+)?(?:r?em|vw|vh|%))/i,
  /translate(?:x|y|3d)?\(\s*-?(?:\d{4,}(?:\.\d+)?px|\d{3,}(?:\.\d+)?(?:r?em|vw|vh))/i,
  /(?:^|;)\s*clip\s*:\s*rect\(\s*(?:0|1)(?:px)?[\s,]+(?:0|1)(?:px)?[\s,]+(?:0|1)(?:px)?[\s,]+(?:0|1)(?:px)?\s*\)|clip-path\s*:\s*inset\(\s*(?:50|100)%/i,
];

const SEE_THROUGH = new RegExp(String.raw`(?:^|;)\s*opacity\s*:\s*(?=[.0])${NIL}`, 'i');
/** S53: a block that a script fades in when it is scrolled to. Visitors see it. */
const FADES_IN = /(?:^|;)\s*(?:-webkit-)?(?:transform|transition(?:-[a-z]{1,20})?)\s*:/i;

/** The question of an accordion: a button that opens something, or the summary of a <details>. */
const isOpener = (el) => el.tagName === 'summary'
  || ((el.tagName === 'button' || attr(el, 'role') === 'button') && attr(el, 'aria-expanded') !== undefined);

function skipped(el) {
  const tag = el.tagName;
  if (SKIP.has(tag) || SKIP_ROLES.has(attr(el, 'role') ?? '')) return true;
  // Other buttons ("Apply now", "Read more") are controls, not text.
  return tag === 'button' && !isOpener(el);
}

const lastWord = (s) => /(\S*)$/.exec(s)[1];

async function extractHtml(html) {
  const { parse } = await import('parse5');
  const doc = parse(html);
  /** @type {{ kind: string, hidden: boolean, text: string }[]} */
  const out = [];
  let buf = '';
  /** The level of the last real heading: an accordion question sits one below it. */
  let level = 1;

  const push = (kind, hidden, text) => {
    const t = flat(text);
    // "01", "02" beside a list are decoration; a skip link is for keyboards.
    if (t !== '' && hasWord(t) && !/^(?:0\d|skip to (?:the )?(?:main )?(?:content|navigation))$/i.test(t)) out.push({ kind, hidden, text: t });
  };
  const flush = (ctx) => { push('T', ctx.hidden, buf); buf = ''; };

  /**
   * "27k+</span><span>Engineers" needs a space, "Ig<b>nore</b>" does not: a space goes only between two
   * elements that touch, and not between single letters (a title drawn letter by letter).
   */
  const gap = (el, text) => {
    // "10<sup>5</sup>" is not 105, and "note<sup>1</sup>" is not note1 (S37); "5<sup>th</sup>" stays one word.
    if (el.tagName === 'sup' && buf !== '' && !/\s/.test(buf.at(-1)) && /^[^\s\p{L}]/u.test(text)) { buf += ' '; return; }
    if (buf === '' || /\s$/.test(buf) || /^\s/.test(text) || text === '') return;
    const prev = previous(el);
    if (prev === null || !isElement(prev)) return;
    if (Array.from(lastWord(buf)).length === 1 && Array.from(text).length === 1) return;
    buf += ' ';
  };
  const previous = (el) => {
    const nodes = el.parentNode?.childNodes ?? [];
    for (let i = nodes.indexOf(el) - 1; i >= 0; i -= 1) if (nodes[i].nodeName !== '#comment') return nodes[i];
    return null;
  };

  /** All readable text under one element on one line (a heading, a table cell). */
  const textOf = (el) => {
    const keep = buf;
    buf = '';
    inlineChildren(el);
    const t = flat(buf);
    buf = keep;
    return t;
  };
  const inlineChildren = (el) => {
    for (const n of el.childNodes ?? []) {
      if (n.nodeName === '#text') buf += n.value;
      else if (isElement(n) && !(skipped(n) && n.tagName !== 'button') && !isHidden(n)) {
        if (n.tagName === 'br') { buf += ' '; continue; }
        const inline = INLINE.has(n.tagName);
        if (!inline) buf += ' ';
        else gap(n, textStart(n));
        inlineChildren(n);
        if (!inline) buf += ' ';
      }
    }
  };
  /** The first text an element draws ('' when none): decides about the space in front of it. */
  const textStart = (el) => {
    for (const n of el.childNodes ?? []) {
      if (n.nodeName === '#text' && n.value !== '') return n.value;
      if (isElement(n) && !skipped(n)) { const t = textStart(n); if (t !== '') return t; }
    }
    return '';
  };
  const contains = (el, test) => (el.childNodes ?? []).some((n) => isElement(n) && (test(n) || contains(n, test)));

  /**
   * A card often prints a small label above its heading ("Tata AIA" over "Group Term Life Insurance"). Read in
   * page order the label would end the section before it, so it goes under its own heading.
   */
  const labelLast = (nodes) => {
    const headings = nodes.filter((n) => HEADING.test(n.tagName ?? ''));
    const at = nodes.indexOf(headings[0]);
    if (headings.length !== 1 || at <= 0) return nodes;
    const above = nodes.slice(0, at);
    const openAbove = above.some((n) => isElement(n) && (HEADING.test(n.tagName) || isOpener(n) || isHidden(n)
      || contains(n, (c) => HEADING.test(c.tagName) || isOpener(c) || isHidden(c))));
    if (openAbove || flat(above.map((n) => (isElement(n) ? textOf({ childNodes: [n] }) : n.value ?? '')).join(' ')).length > 60) return nodes;
    return [headings[0], ...above, ...nodes.slice(at + 1)];
  };

  const walk = (node, ctx) => {
    for (const n of labelLast(node.childNodes ?? [])) {
      if (n.nodeName === '#text') { buf += n.value; continue; }
      if (!isElement(n) || skipped(n)) continue;
      const tag = n.tagName;
      const hidden = ctx.hidden || isHidden(n);
      if (hidden !== ctx.hidden) flush(ctx);
      const at = { hidden };

      if (tag === 'br') { flush(at); continue; }
      if (HEADING.test(tag) || isOpener(n)) {
        flush(at);
        if (HEADING.test(tag)) level = Number(tag[1]);
        push(`H${HEADING.test(tag) ? level : Math.min(6, level + 1)}`, hidden, textOf(n));
        continue;
      }
      if (tag === 'details' && attr(n, 'open') === undefined) {
        flush(at);
        const summary = n.childNodes.find((c) => c.tagName === 'summary');
        if (summary) walk({ childNodes: [summary] }, at);
        const inside = { hidden: true };
        walk({ childNodes: n.childNodes.filter((c) => c !== summary) }, inside);
        flush(inside);
        continue;
      }
      if (tag === 'tr' && !contains(n, (c) => c.tagName === 'table' || HEADING.test(c.tagName) || c.tagName === 'ul' || c.tagName === 'ol')) {
        flush(at);
        const cells = n.childNodes.filter((c) => (c.tagName === 'td' || c.tagName === 'th') && !isHidden(c));
        push('T', hidden, cells.map(textOf).filter((t) => t !== '').join(' | '));
        continue;
      }
      if (!INLINE.has(tag)) {
        // "Shift" and "1 PM to 10 PM" of a definition list read as one line.
        if (tag !== 'dd' || !buf.endsWith(': ')) flush(at);
        if (tag === 'p' && onlyBold(n)) {
          const t = textOf(n);
          if (t.length <= BOLD_HEADING_MAX && !/[.,;]$/.test(t)) { push('H6', hidden, t); continue; }
        }
        walk(n, at);
        if (tag === 'dt' && buf.trim() !== '') { buf = `${flat(buf)}: `; continue; }
        flush(at);
        continue;
      }
      gap(n, textStart(n));
      walk(n, at);
      if (hidden !== ctx.hidden) flush(at);
    }
  };
  const onlyBold = (p) => {
    const kids = (p.childNodes ?? []).filter((n) => !(n.nodeName === '#text' && n.value.trim() === ''));
    return kids.length > 0 && kids.every((n) => n.tagName === 'strong' || n.tagName === 'b');
  };

  const root = doc.childNodes.find((n) => n.tagName === 'html');
  const head = root?.childNodes.find((n) => n.tagName === 'head');
  const title = head?.childNodes.find((n) => n.tagName === 'title');
  if (title) push('P', false, (title.childNodes ?? []).map((n) => n.value ?? '').join(''));
  buf = '';
  const ctx = { hidden: false };
  if (root) walk(root, ctx);
  flush(ctx);

  // A slider draws its text again as a hidden copy: a hidden line the page also shows is no second fact.
  const shown = new Set(out.filter((l) => !l.hidden).map((l) => l.text.toLowerCase()));
  return write(out.filter((l) => !l.hidden || !shown.has(l.text.toLowerCase())));
}

const write = (lines) => lines.map((l) => `${l.kind}${l.hidden ? '-' : ''}\t${l.text}`).join('\n');

// ---------------------------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------------------------

const PAGE_NUMBER = /^(?:page\s*)?\d{1,4}(?:\s*(?:\/|of)\s*\d{1,4})?$/i;

async function extractPdf(buf) {
  const pdfParse = (await import('pdf-parse/lib/pdf-parse.js')).default;
  /** @type {{ text: string, size: number, font: string, x: number, right: number, y: number, page: number }[]} */
  const lines = [];
  let page = 0;
  // A copy: this PDF library reads a small Buffer from the start of the memory Node shares between small Buffers.
  await pdfParse(new Uint8Array(buf), {
    pagerender: async (pageData) => {
      page += 1;
      const content = await pageData.getTextContent({ normalizeWhitespace: true, disableCombineTextItems: false });
      const box = Array.isArray(pageData.view) && pageData.view.length === 4 ? pageData.view : null;
      let line = null;
      for (const item of content.items) {
        if (typeof item.str !== 'string' || item.str === '') continue;
        const [, , c, d, x, y] = item.transform;
        const size = Math.hypot(c, d) || item.height || 10;
        // Text outside the page is never seen by a reader (S35).
        if (box !== null && (x >= box[2] || x + Math.max(item.width, 0) < box[0] || y >= box[3] || y + size < box[1])) continue;
        const sameLine = line !== null && Math.abs(line.y - y) < size * 0.4 && x >= line.right - size;
        if (!sameLine) {
          line = { text: '', size, font: item.fontName, x, right: x, y, page };
          lines.push(line);
        }
        const space = x - line.right;
        // A wide gap is the next cell of a table; a small one is a space the PDF does not write.
        if (line.text !== '' && space > size * 1.5) line.text += ' | ';
        else if (space > size * 0.15 && !/\s$/.test(line.text) && !/^\s/.test(item.str)) line.text += ' ';
        line.text += item.str;
        if (item.str.trim() !== '') line.right = x + item.width;
        line.size = Math.max(line.size, size);
      }
      return '';
    },
  });

  let kept = lines.map((l) => ({ ...l, text: flat(l.text).replace(/(?: \| )+$/, '') })).filter((l) => hasWord(l.text) && !PAGE_NUMBER.test(l.text));
  // A header or footer printed on most pages is not text of the document.
  if (page >= 3) {
    const key = (l) => l.text.replace(/\d+/g, '#').toLowerCase();
    const pages = new Map();
    for (const l of kept) pages.set(key(l), (pages.get(key(l)) ?? new Set()).add(l.page));
    kept = kept.filter((l) => (pages.get(key(l))?.size ?? 0) <= page / 2 || l.text.length > 120);
  }
  if (kept.length === 0) return '';

  const most = (value) => {
    const chars = new Map();
    for (const l of kept) chars.set(value(l), (chars.get(value(l)) ?? 0) + l.text.length);
    return [...chars].sort((a, b) => b[1] - a[1])[0][0];
  };
  const bodySize = most((l) => Math.round(l.size * 2) / 2);
  const bodyFont = most((l) => l.font);
  const fullWidth = Math.max(...kept.filter((l) => Math.abs(l.size - bodySize) < 1).map((l) => l.right - l.x), 1);

  const level = (l) => {
    if (l.text.length > 100 || l.text.includes(' | ') || !/\p{L}{2}/u.test(l.text)) return 0;
    const ratio = l.size / bodySize;
    if (ratio >= 1.6) return 1;
    if (ratio >= 1.3) return 2;
    if (ratio >= 1.12) return 3;
    // Same size, another font (bold), short and not a sentence: a small heading.
    return l.font !== bodyFont && l.text.length <= 60 && !/[.,;:।]$/.test(l.text) && /^[\p{Lu}\p{Lo}\p{N}]/u.test(l.text) ? 5 : 0;
  };

  const out = [];
  let prev = null;
  for (const l of kept) {
    const h = level(l);
    const last = out[out.length - 1];
    const near = prev !== null && prev.page === l.page && prev.y - l.y > 0 && prev.y - l.y < l.size * 1.9;
    const bullet = /^(?:[•▪◦●○■*–-]|\(?\d{1,2}[.)]|\(?[a-z][.)])\s/i.test(l.text);
    if (h > 0) {
      // A long heading printed over two lines is one heading.
      if (near && last?.kind === `H${h}` && prev.size === l.size) last.text += ` ${l.text}`;
      else out.push({ kind: `H${h}`, hidden: false, text: l.text });
    } else if (last?.kind === 'T' && near && !bullet && !l.text.includes(' | ') && !prev.text.includes(' | ')
      && prev.right - prev.x >= fullWidth * 0.8) {
      // The printed line was full: the sentence goes on.
      last.text += /\p{L}-$/u.test(last.text) ? l.text : ` ${l.text}`;
    } else {
      out.push({ kind: 'T', hidden: false, text: l.text });
    }
    prev = l;
  }
  return write(out);
}
