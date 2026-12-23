/**
 * Ask Hiku documents (`type: 'document'`, API documents/card.ts): the card the chat draws, and everything the page
 * does with a document Hiku wrote. The document is a page of HTML, CSS and SVG that Hiku designed, and it can carry
 * text other people wrote, so the rules here are the ones that keep it harmless without trusting any check:
 *
 *   - The page is only ever shown inside an iframe built with `srcdoc` and a `sandbox` attribute from DOCUMENT_SANDBOX
 *     below. None of them contains allow-scripts, allow-forms, allow-popups or allow-top-navigation (a test pins it).
 *     The source is never put into the page outside such a frame, never into innerHTML, never into a URL.
 *   - What the API sends is the page the SERVER assembled, with a Content-Security-Policy first (no scripts, no
 *     network). It travels as a string inside JSON; the app's own origin never serves it as a page.
 *
 * The three downloads:
 *   - PDF: a hidden print frame and the browser's own print window (destination "Save as PDF"), so the file is a real
 *     vector PDF with selectable text and the page breaks the base stylesheet sets.
 *   - PNG: no dependency. A page made of one svg (kind `image`) is serialised and drawn on a canvas at 2x; any other
 *     page is drawn through an svg foreignObject at 2x. A browser that cannot do it (a tainted canvas, an image that
 *     will not load) makes no file: the caller says so in plain words and turns the button off.
 *   - HTML: the assembled page as a file, the policy inside it, so it stays safe wherever it is opened.
 *
 * Checked in full before it is drawn, like every other card (cards.ts): anything that is not exactly this card is
 * `null` and the page shows a neutral notice. Nothing here throws on a bad card. Every string is cleaned (text.ts).
 */

import { cleanLine } from './text';

export const DOCUMENT_PAGES = ['a4-portrait', 'a4-landscape', 'letter-portrait', 'letter-landscape', 'image'] as const;
export type DocumentPage = (typeof DOCUMENT_PAGES)[number];

export interface DocumentCardData {
  documentId: string;
  version: number;
  title: string;
  summary: string;
  page: DocumentPage;
  widthPx: number | null;
  heightPx: number | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isPage = (v: unknown): v is DocumentPage => typeof v === 'string' && (DOCUMENT_PAGES as readonly string[]).includes(v);
const dimension = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 200 && v <= 4_000;

/** Is this a card of the document kind (whether or not it is a good one: the mount then shows it or the neutral notice)? */
export function isDocumentCard(raw: unknown): boolean {
  return isObj(raw) && raw.type === 'document';
}

export function parseDocumentCard(raw: unknown): DocumentCardData | null {
  try {
    if (!isObj(raw) || raw.type !== 'document' || raw.v !== 1) return null;
    if (typeof raw.document_id !== 'string' || !UUID_RE.test(raw.document_id)) return null;
    if (typeof raw.version !== 'number' || !Number.isInteger(raw.version) || raw.version < 1 || raw.version > 1_000) return null;
    if (typeof raw.title !== 'string' || typeof raw.summary !== 'string' || !isPage(raw.page)) return null;
    const title = cleanLine(raw.title);
    const summary = cleanLine(raw.summary);
    if (title === '' || summary === '' || title.length > 200 || summary.length > 300) return null;
    let widthPx: number | null = null;
    let heightPx: number | null = null;
    if (raw.page === 'image') {
      if (!dimension(raw.width_px) || !dimension(raw.height_px)) return null;
      widthPx = raw.width_px;
      heightPx = raw.height_px;
    }
    return { documentId: raw.document_id.toLowerCase(), version: raw.version, title, summary, page: raw.page, widthPx, heightPx };
  } catch {
    return null;
  }
}

/** The document as the API answers (`GET /api/hiku/documents/:id?version=N`), checked. */
export interface DocumentPayload {
  id: string;
  version: number;
  title: string;
  page: DocumentPage;
  widthPx: number;
  heightPx: number;
  /** The assembled page: only ever given to a sandboxed frame or saved as a file. */
  html: string;
}

export const DOCUMENT_HTML_MAX_CHARS = 1_000_000;

export function parseDocumentPayload(raw: unknown): DocumentPayload | null {
  try {
    const d = isObj(raw) && isObj(raw.document) ? raw.document : null;
    if (!d) return null;
    if (typeof d.id !== 'string' || !UUID_RE.test(d.id)) return null;
    if (typeof d.version !== 'number' || !Number.isInteger(d.version) || d.version < 1) return null;
    if (typeof d.title !== 'string' || !isPage(d.page)) return null;
    if (typeof d.width_px !== 'number' || typeof d.height_px !== 'number' || !Number.isInteger(d.width_px) || !Number.isInteger(d.height_px)) return null;
    if (d.width_px < 100 || d.width_px > 4_000 || d.height_px < 100 || d.height_px > 4_000) return null;
    if (typeof d.html !== 'string' || d.html === '' || d.html.length > DOCUMENT_HTML_MAX_CHARS) return null;
    return { id: d.id, version: d.version, title: cleanLine(d.title), page: d.page, widthPx: d.width_px, heightPx: d.height_px, html: d.html };
  } catch {
    return null;
  }
}

// ── the frames ───────────────────────────────────────────────────────────

/**
 * The sandbox attribute of every frame a document is put in. NONE of them may contain allow-scripts, allow-forms,
 * allow-popups or allow-top-navigation: document-sandbox.test.ts pins that, and what each one is for.
 *
 *   preview   the empty sandbox: nothing is allowed (no scripts, no forms, no popups, no same-origin access, no
 *             modals). The on-screen frame is this.
 *   print     allow-same-origin so the app can call contentWindow.print() on it, and allow-modals because the browser
 *             will not open the print window from a sandboxed frame without it. This is safe BECAUSE there is no
 *             allow-scripts: a same-origin frame is dangerous only when its own scripts can run (they could reach the
 *             app, or take the sandbox off themselves), and nothing in this frame can run a script (the sandbox bars
 *             them, and the page's own Content-Security-Policy has no script source at all). Same-origin here only lets
 *             the PARENT reach in. Never add allow-scripts to this one.
 *   measure   allow-same-origin only: the PNG export reads the frame's layout (and nothing runs in it, for the same reason).
 */
export const DOCUMENT_SANDBOX = Object.freeze({
  preview: '',
  print: 'allow-same-origin allow-modals',
  measure: 'allow-same-origin',
} as const);

/** Every frame a document is put in sends no referrer (the page cannot load anything, but nothing about the app should leave with a request either). */
export const DOCUMENT_REFERRER_POLICY = 'no-referrer';

export const DOCUMENT_FORBIDDEN_SANDBOX_TOKENS = Object.freeze(['allow-scripts', 'allow-forms', 'allow-popups', 'allow-top-navigation'] as const);

/** The page's box on screen for a kind (CSS pixels; the API sends the same numbers). */
export function pageBoxOf(page: DocumentPage, widthPx: number | null, heightPx: number | null): { width: number; height: number } {
  switch (page) {
    case 'a4-portrait': return { width: 794, height: 1123 };
    case 'a4-landscape': return { width: 1123, height: 794 };
    case 'letter-portrait': return { width: 816, height: 1056 };
    case 'letter-landscape': return { width: 1056, height: 816 };
    default: return { width: widthPx ?? 1200, height: heightPx ?? 800 };
  }
}

/** A file name for a download: the title as lower-case words, the version and the extension. */
export function documentFileName(title: string, version: number, extension: 'pdf' | 'png' | 'html'): string {
  const slug = title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
  return `${slug === '' ? 'document' : slug}-v${version}.${extension}`;
}

/** Save a Blob under a file name (the browser's download). The URL lives a minute: some browsers read it late. */
export function saveFile(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// ── PDF: the browser's print window on a hidden, script-less frame ───────

/** The print frame is kept at most this long if the browser never says the print window closed (afterprint). */
export const PRINT_FRAME_MAX_MS = 60_000;
/** The work is reported done this long after print() returns (the busy state must not wait for an event some browsers never send). */
export const PRINT_DONE_AFTER_MS = 1_500;

/**
 * Opens the browser's print window on the document (the person chooses "Save as PDF"). Resolves a short while after the print
 * call returns, or when the browser says the print window closed (afterprint), whichever is first; rejects when the frame
 * cannot be printed. Focus goes back to where it was. The frame is hidden, takes no focus, has no scripts (see
 * DOCUMENT_SANDBOX.print) and is removed at afterprint, or at the latest after PRINT_FRAME_MAX_MS (a browser that prints
 * asynchronously may still need it for a moment after print() returns).
 */
export function printDocument(html: string, title: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', DOCUMENT_SANDBOX.print);
    frame.setAttribute('referrerpolicy', DOCUMENT_REFERRER_POLICY);
    frame.setAttribute('title', title);
    frame.setAttribute('aria-hidden', 'true');
    frame.tabIndex = -1;
    frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;opacity:0;pointer-events:none';
    let reported = false;
    let removed = false;
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const report = (error?: unknown) => {
      if (reported) return;
      reported = true;
      // The print frame took focus to print; the person goes back to the button they pressed.
      if (previous && document.contains(previous)) previous.focus();
      if (error === undefined) resolve();
      else reject(error);
    };
    const remove = () => {
      if (removed) return;
      removed = true;
      for (const t of timers) clearTimeout(t);
      frame.remove();
      report();
    };
    timers.push(setTimeout(remove, PRINT_FRAME_MAX_MS));
    frame.addEventListener(
      'load',
      () => {
        try {
          const w = frame.contentWindow;
          if (!w) throw new Error('no_print_window');
          w.addEventListener('afterprint', remove);
          w.focus();
          w.print();
          timers.push(setTimeout(() => report(), PRINT_DONE_AFTER_MS));
        } catch (error) {
          removed = true;
          for (const t of timers) clearTimeout(t);
          frame.remove();
          report(error);
        }
      },
      { once: true },
    );
    frame.srcdoc = html;
    document.body.append(frame);
  });
}

// ── PNG: an svg drawn on a canvas at 2x, no dependency ───────────────────

/** This browser cannot make the picture (the image will not load, the canvas is tainted, nothing came out). */
export class PngUnsupportedError extends Error {
  constructor() {
    super('png_unsupported');
    this.name = 'PngUnsupportedError';
  }
}

/** The page is too tall or wide for one picture (the canvas limit): a different thing from a browser that cannot. */
export class PngTooLongError extends Error {
  constructor() {
    super('png_too_long');
    this.name = 'PngTooLongError';
  }
}

export const PNG_SCALE = 2;
/** The largest canvas side the export tries (browsers refuse far less than this to draw, and a huge file helps no one). */
export const PNG_MAX_SIDE = 8_192;
/** How long the measuring frame may take to load before the export gives up. */
export const PNG_FRAME_TIMEOUT_MS = 10_000;

/** The browser pieces the export draws with (replaced in tests). */
export interface PngEnv {
  loadImage(url: string): Promise<CanvasImageSource & { width: number; height: number }>;
  createCanvas(width: number, height: number): HTMLCanvasElement;
}

const defaultEnv: PngEnv = {
  loadImage: (url) => new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('image_failed'));
    img.src = url;
  }),
  createCanvas: (width, height) => {
    const c = document.createElement('canvas');
    c.width = width;
    c.height = height;
    return c;
  },
};

/** Is the body one svg and nothing else (a picture)? */
export function isSingleSvgBody(body: Element): boolean {
  const elements = Array.from(body.children);
  if (elements.length !== 1 || elements[0].localName.toLowerCase() !== 'svg') return false;
  return Array.from(body.childNodes).every((n) => n === elements[0] || (n.nodeType === 8) || (n.nodeType === 3 && (n.textContent ?? '').trim() === ''));
}

/** Draws svg markup (a complete svg document string) on a canvas `PNG_SCALE` times its size and returns the PNG. */
export async function svgMarkupToPng(svgMarkup: string, width: number, height: number, env: PngEnv = defaultEnv): Promise<Blob> {
  const w = Math.round(width * PNG_SCALE);
  const h = Math.round(height * PNG_SCALE);
  if (!(w >= 1 && h >= 1)) throw new PngUnsupportedError();
  if (w > PNG_MAX_SIDE || h > PNG_MAX_SIDE) throw new PngTooLongError();
  try {
    const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgMarkup)}`;
    const img = await env.loadImage(url);
    const canvas = env.createCanvas(w, h);
    const g = canvas.getContext('2d');
    if (!g) throw new PngUnsupportedError();
    // Paper, not a transparent background: the page is white (keyword, not a colour literal: the design-system check).
    g.fillStyle = 'white';
    g.fillRect(0, 0, w, h);
    g.scale(PNG_SCALE, PNG_SCALE);
    g.drawImage(img, 0, 0, width, height);
    // A canvas that was tainted (a foreign object some browsers refuse to export) throws here.
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob((b) => resolve(b), 'image/png'));
    if (!blob || blob.size === 0) throw new PngUnsupportedError();
    return blob;
  } catch (error) {
    throw error instanceof PngUnsupportedError || error instanceof PngTooLongError ? error : new PngUnsupportedError();
  }
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/** Wraps an XHTML page in an svg foreignObject of the given size. */
export function foreignObjectMarkup(xhtml: string, width: number, height: number): string {
  return `<svg xmlns="${SVG_NS}" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><foreignObject x="0" y="0" width="${width}" height="${height}">${xhtml}</foreignObject></svg>`;
}

/**
 * The page's own document read through the prototype, never through the document's properties: a page can name an element
 * "body", "head" or "querySelector" and, on a document, a named element shadows the property of that name (DOM clobbering).
 */
function readDoc(d: Document) {
  const query = (selector: string): Element | null => Document.prototype.querySelector.call(d, selector) as Element | null;
  return {
    query,
    create: (tag: string): Element => Document.prototype.createElementNS.call(d, SVG_NS, tag) as Element,
    createHtml: (tag: string): Element => Document.prototype.createElement.call(d, tag) as Element,
  };
}

/**
 * The PNG of a document. Reads the page's layout in a hidden frame with no scripts (DOCUMENT_SANDBOX.measure), then draws it.
 * Throws PngTooLongError when the page is too long for one picture, and PngUnsupportedError when this browser cannot (the
 * caller says so and turns the button off). The frame's load is raced against a timer.
 */
export async function documentToPng(doc: Pick<DocumentPayload, 'html' | 'page' | 'widthPx' | 'heightPx'>, env: PngEnv = defaultEnv): Promise<Blob> {
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', DOCUMENT_SANDBOX.measure);
  frame.setAttribute('referrerpolicy', DOCUMENT_REFERRER_POLICY);
  frame.setAttribute('title', 'measure');
  frame.setAttribute('aria-hidden', 'true');
  frame.tabIndex = -1;
  frame.style.cssText = `position:fixed;left:-10000px;top:0;width:${doc.widthPx}px;height:${doc.heightPx}px;border:0;visibility:hidden`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const loaded = new Promise<void>((resolve, reject) => {
      frame.addEventListener('load', () => resolve(), { once: true });
      frame.addEventListener('error', () => reject(new PngUnsupportedError()), { once: true });
      timer = setTimeout(() => reject(new PngUnsupportedError()), PNG_FRAME_TIMEOUT_MS);
    });
    frame.srcdoc = doc.html;
    document.body.append(frame);
    await loaded;
    const d = frame.contentDocument;
    if (!d) throw new PngUnsupportedError();
    const r = readDoc(d);
    const body = r.query('body');
    const root = r.query('html');
    const head = r.query('head');
    if (!body || !root || !head) throw new PngUnsupportedError();
    const serializer = new XMLSerializer();
    if (doc.page === 'image' && isSingleSvgBody(body)) {
      // A picture: the svg itself, with the page's own CSS inside it (a standalone svg does not see the page's styles).
      const svg = body.firstElementChild as Element;
      const copy = svg.cloneNode(true) as Element;
      if (!copy.getAttribute('xmlns')) copy.setAttribute('xmlns', SVG_NS);
      copy.setAttribute('width', String(doc.widthPx));
      copy.setAttribute('height', String(doc.heightPx));
      if (!copy.getAttribute('viewBox')) copy.setAttribute('viewBox', `0 0 ${doc.widthPx} ${doc.heightPx}`);
      const css = r.query('#hiku-document')?.textContent ?? '';
      if (css.trim() !== '') {
        const style = r.create('style');
        style.textContent = css;
        copy.insertBefore(style, copy.firstChild);
      }
      return await svgMarkupToPng(serializer.serializeToString(copy), doc.widthPx, doc.heightPx, env);
    }
    // Any other page: through a foreignObject. On a page the sheet is white (not the screen's grey backdrop).
    const override = r.createHtml('style');
    override.textContent = 'html{background:white !important}';
    head.append(override);
    const width = doc.widthPx;
    const height = doc.page === 'image' ? doc.heightPx : Math.max(doc.heightPx, root.scrollHeight);
    return await svgMarkupToPng(foreignObjectMarkup(serializer.serializeToString(root), width, height), width, height, env);
  } catch (error) {
    throw error instanceof PngUnsupportedError || error instanceof PngTooLongError ? error : new PngUnsupportedError();
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    frame.remove();
  }
}
