/**
 * Ask Hiku documents: the page the server builds around what Hiku wrote.
 *
 * The server writes the document itself, in this order and nowhere else:
 *
 *   <!doctype html><html lang="en"><head>
 *   <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'">
 *   <meta name="referrer" content="no-referrer">
 *   <meta http-equiv="x-dns-prefetch-control" content="off">
 *   <meta charset="utf-8"><title>…the title, escaped…</title>
 *   <style id="hiku-base">…the base stylesheet…</style>
 *   <style id="hiku-document">…Hiku's CSS…</style>
 *   </head><body>
 *   …Hiku's markup…
 *   </body></html>
 *
 * Nothing Hiku writes can come before the policy: it is the first thing in the head and the model's text is only
 * ever inside the last two places. A policy given in a meta element governs what is parsed after it, so from the
 * model's CSS onward the page may not run a script (inline or not), load anything from the network, open a
 * connection or use a font or image that is not a data: URL. The same text is what the person downloads as the HTML
 * file, so the policy travels with the file wherever it is opened.
 *
 * The base stylesheet only sets what a printed or exported page needs (the page size and margins, a system font
 * stack, exact colours, sensible page breaks); Hiku's CSS comes after it and may override any of it.
 */

import { DOCUMENT_LIMITS, type DocumentPage } from './source.js';

/** The policy, exactly. (default-src 'none' also closes scripts, frames, forms' targets, media, connections and workers.) */
export const DOCUMENT_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'";

/** The two hints that follow the policy: no referrer on anything the page might ever request, and no DNS prefetching. */
export const DOCUMENT_REFERRER_META = '<meta name="referrer" content="no-referrer">';
export const DOCUMENT_DNS_PREFETCH_META = '<meta http-equiv="x-dns-prefetch-control" content="off">';

export interface DocumentPageBox {
  /** The page's width and height on screen, in CSS pixels at 96 per inch (what the preview frame is sized to). */
  widthPx: number;
  heightPx: number;
}

const SCREEN_BOX: Readonly<Record<Exclude<DocumentPage, 'image'>, DocumentPageBox>> = Object.freeze({
  'a4-portrait': { widthPx: 794, heightPx: 1123 },
  'a4-landscape': { widthPx: 1123, heightPx: 794 },
  'letter-portrait': { widthPx: 816, heightPx: 1056 },
  'letter-landscape': { widthPx: 1056, heightPx: 816 },
});

export interface DocumentForAssembly {
  title: string;
  page: DocumentPage;
  widthPx: number | null;
  heightPx: number | null;
  html: string;
  css: string;
}

/** The page's box; a picture's own size (clamped to the allowed range). */
export function pageBox(doc: Pick<DocumentForAssembly, 'page' | 'widthPx' | 'heightPx'>): DocumentPageBox {
  if (doc.page === 'image') {
    const clamp = (v: number | null, d: number) => Math.max(DOCUMENT_LIMITS.imageMin, Math.min(DOCUMENT_LIMITS.imageMax, Number.isInteger(v) ? (v as number) : d));
    return { widthPx: clamp(doc.widthPx, DOCUMENT_LIMITS.imageDefaultWidth), heightPx: clamp(doc.heightPx, DOCUMENT_LIMITS.imageDefaultHeight) };
  }
  return SCREEN_BOX[doc.page];
}

/** Text for an element's content or a double-quoted attribute. */
export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const FONT_STACK = 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, "Noto Sans", sans-serif';

/** The base stylesheet for a page kind. Fixed text built from the kind and the picture's own pixel size only. */
export function baseStylesheet(doc: Pick<DocumentForAssembly, 'page' | 'widthPx' | 'heightPx'>): string {
  const common = [
    '*, *::before, *::after { box-sizing: border-box; }',
    `html { -webkit-print-color-adjust: exact; print-color-adjust: exact; font-family: ${FONT_STACK}; color: #111; }`,
    'body { margin: 0; font-size: 14px; line-height: 1.45; background: #fff; }',
    'h1, h2, h3, h4, caption { break-after: avoid; }',
    'tr, figure, img, svg, pre, blockquote { break-inside: avoid; }',
  ];
  if (doc.page === 'image') {
    const { widthPx, heightPx } = pageBox(doc);
    return [
      ...common,
      `@page { size: ${widthPx}px ${heightPx}px; margin: 0; }`,
      `html, body { width: ${widthPx}px; height: ${heightPx}px; margin: 0; padding: 0; overflow: hidden; }`,
    ].join('\n');
  }
  const letter = doc.page.startsWith('letter');
  const landscape = doc.page.endsWith('landscape');
  const size = `${letter ? 'letter' : 'A4'} ${landscape ? 'landscape' : 'portrait'}`;
  const margin = letter ? '0.6in' : '15mm';
  const sheet = letter ? (landscape ? ['11in', '8.5in'] : ['8.5in', '11in']) : (landscape ? ['297mm', '210mm'] : ['210mm', '297mm']);
  return [
    ...common,
    `@page { size: ${size}; margin: ${margin}; }`,
    // On screen the body is the sheet of paper; in print the @page margin is the margin, so none is added twice.
    `@media screen { html { background: #eceff3; } body { width: ${sheet[0]}; min-height: ${sheet[1]}; margin: 0 auto; padding: ${margin}; } }`,
    '@media print { html, body { background: #fff; } body { width: auto; min-height: 0; margin: 0; padding: 0; } }',
  ].join('\n');
}

export function assembleDocument(doc: DocumentForAssembly): string {
  return [
    '<!doctype html>',
    '<html lang="en"><head>',
    `<meta http-equiv="Content-Security-Policy" content="${DOCUMENT_CSP}">`,
    DOCUMENT_REFERRER_META,
    DOCUMENT_DNS_PREFETCH_META,
    '<meta charset="utf-8">',
    `<title>${escapeHtml(doc.title)}</title>`,
    `<style id="hiku-base">\n${baseStylesheet(doc)}\n</style>`,
    `<style id="hiku-document">\n${doc.css}\n</style>`,
    '</head><body>',
    doc.html,
    '</body></html>',
    '',
  ].join('\n');
}
