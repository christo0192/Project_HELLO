/**
 * Ask Hiku documents (lib/hiku/document.ts): the card and the API answer are parsed defensively, the sandbox strings
 * never hold a script permission, the print frame is hidden and script-less and removed afterwards, the PNG export
 * draws at 2x and says "unsupported" instead of producing a broken file, the file names are safe.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DOCUMENT_FORBIDDEN_SANDBOX_TOKENS,
  DOCUMENT_SANDBOX,
  documentFileName,
  documentToPng,
  foreignObjectMarkup,
  isSingleSvgBody,
  pageBoxOf,
  parseDocumentCard,
  parseDocumentPayload,
  PNG_SCALE,
  PngTooLongError,
  PngUnsupportedError,
  PRINT_DONE_AFTER_MS,
  PRINT_FRAME_MAX_MS,
  printDocument,
  svgMarkupToPng,
  type PngEnv,
} from './document';

const ID = '00000000-0000-4000-8000-000000000001';
const GOOD = { type: 'document', v: 1, document_id: ID, version: 2, title: 'Funnel one-pager', summary: 'Today\'s funnel with a chart', page: 'a4-portrait' };

describe('parseDocumentCard', () => {
  it('reads a good card and a picture card', () => {
    expect(parseDocumentCard(GOOD)).toEqual({ documentId: ID, version: 2, title: 'Funnel one-pager', summary: 'Today\'s funnel with a chart', page: 'a4-portrait', widthPx: null, heightPx: null });
    expect(parseDocumentCard({ ...GOOD, page: 'image', width_px: 900, height_px: 500 })).toMatchObject({ page: 'image', widthPx: 900, heightPx: 500 });
  });
  it.each([
    ['another type', { ...GOOD, type: 'table_report' }],
    ['another version of the card', { ...GOOD, v: 2 }],
    ['a bad id', { ...GOOD, document_id: 'x' }],
    ['version 0', { ...GOOD, version: 0 }],
    ['a fractional version', { ...GOOD, version: 1.5 }],
    ['an unknown page kind', { ...GOOD, page: 'a5' }],
    ['a picture with no size', { ...GOOD, page: 'image' }],
    ['a picture too small', { ...GOOD, page: 'image', width_px: 50, height_px: 500 }],
    ['a title that cleans to nothing', { ...GOOD, title: '\u200b' }],
    ['a summary that is not text', { ...GOOD, summary: 4 }],
    ['text', 'document'],
    ['null', null],
  ])('is null for %s', (_n, raw) => {
    expect(parseDocumentCard(raw)).toBeNull();
  });
  it('cleans the title (no invisible characters) and never throws', () => {
    expect(parseDocumentCard({ ...GOOD, title: 'Fun\u202enel' })?.title).toBe('Funnel');
    expect(() => parseDocumentCard({ get type(): never { throw new Error('boom'); } })).not.toThrow();
  });
});

describe('parseDocumentPayload', () => {
  const doc = { id: ID, version: 2, latest_version: 3, title: 'T', summary: 'S', page: 'a4-portrait', width_px: 794, height_px: 1123, created_at: 'x', html: '<!doctype html><p>x</p>' };
  it('reads the API answer and refuses anything off', () => {
    expect(parseDocumentPayload({ document: doc })).toMatchObject({ id: ID, version: 2, page: 'a4-portrait', widthPx: 794, heightPx: 1123, html: '<!doctype html><p>x</p>' });
    expect(parseDocumentPayload({ document: { ...doc, html: '' } })).toBeNull();
    expect(parseDocumentPayload({ document: { ...doc, html: 'x'.repeat(1_000_001) } })).toBeNull();
    expect(parseDocumentPayload({ document: { ...doc, page: 'x' } })).toBeNull();
    expect(parseDocumentPayload({ document: { ...doc, width_px: 10 } })).toBeNull();
    expect(parseDocumentPayload({ document: { ...doc, id: 'x' } })).toBeNull();
    expect(parseDocumentPayload({})).toBeNull();
    expect(parseDocumentPayload(null)).toBeNull();
  });
});

describe('the sandbox strings', () => {
  it('never allow scripts, forms, popups or top navigation, in any frame', () => {
    for (const value of Object.values(DOCUMENT_SANDBOX)) {
      for (const token of DOCUMENT_FORBIDDEN_SANDBOX_TOKENS) expect(value).not.toContain(token);
    }
  });
  it('are exactly: empty for the preview, same-origin and modals for printing, same-origin for measuring', () => {
    expect(DOCUMENT_SANDBOX.preview).toBe('');
    expect(DOCUMENT_SANDBOX.print).toBe('allow-same-origin allow-modals');
    expect(DOCUMENT_SANDBOX.measure).toBe('allow-same-origin');
  });
});

describe('page boxes and file names', () => {
  it('sizes the page kinds', () => {
    expect(pageBoxOf('a4-portrait', null, null)).toEqual({ width: 794, height: 1123 });
    expect(pageBoxOf('a4-landscape', null, null)).toEqual({ width: 1123, height: 794 });
    expect(pageBoxOf('letter-portrait', null, null)).toEqual({ width: 816, height: 1056 });
    expect(pageBoxOf('letter-landscape', null, null)).toEqual({ width: 1056, height: 816 });
    expect(pageBoxOf('image', 900, 500)).toEqual({ width: 900, height: 500 });
  });
  it('names a download from the title: plain lower-case words, the version, the extension, nothing that is a path', () => {
    expect(documentFileName('Daily funnel, Tue 22 Dec 2026', 2, 'pdf')).toBe('daily-funnel-tue-22-dec-2026-v2.pdf');
    expect(documentFileName('../../etc/passwd', 1, 'html')).toBe('etc-passwd-v1.html');
    expect(documentFileName('Résumé: Évaluation', 1, 'png')).toBe('resume-evaluation-v1.png');
    expect(documentFileName('   ', 3, 'pdf')).toBe('document-v3.pdf');
    expect(documentFileName('x'.repeat(200), 1, 'pdf').length).toBeLessThanOrEqual(70);
  });
});

describe('printDocument', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  it('puts the page in a hidden frame with the print sandbox and the page as srcdoc, prints it once loaded, and removes it afterwards', async () => {
    const promise = printDocument('<p>hello</p>', 'Print view of T');
    const frame = document.querySelector('iframe') as HTMLIFrameElement;
    expect(frame.getAttribute('sandbox')).toBe('allow-same-origin allow-modals');
    expect(frame.getAttribute('sandbox')).not.toContain('allow-scripts');
    expect(frame.srcdoc).toBe('<p>hello</p>');
    expect(frame.getAttribute('title')).toBe('Print view of T');
    expect(frame.getAttribute('aria-hidden')).toBe('true');
    expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(frame.tabIndex).toBe(-1);
    expect(frame.style.width).toBe('0px');
    const win = { focus: vi.fn(), print: vi.fn(), addEventListener: vi.fn((_e: string, cb: () => void) => { setTimeout(cb, 0); }) };
    Object.defineProperty(frame, 'contentWindow', { value: win });
    frame.dispatchEvent(new Event('load'));
    await promise;
    expect(win.print).toHaveBeenCalledTimes(1);
    expect(win.focus).toHaveBeenCalled();
    expect(document.querySelector('iframe')).toBeNull();
  });

  it('rejects, and removes the frame, when the frame cannot be printed', async () => {
    const promise = printDocument('<p>x</p>', 'T');
    const frame = document.querySelector('iframe') as HTMLIFrameElement;
    Object.defineProperty(frame, 'contentWindow', { value: { focus: vi.fn(), print: () => { throw new Error('no print'); }, addEventListener: vi.fn() } });
    frame.dispatchEvent(new Event('load'));
    await expect(promise).rejects.toThrow('no print');
    expect(document.querySelector('iframe')).toBeNull();
  });

  it('reports done a short time after print() returns even if afterprint never comes, and removes the frame at the cap', async () => {
    vi.useFakeTimers();
    let done = false;
    const promise = printDocument('<p>x</p>', 'T').then(() => { done = true; });
    const frame = document.querySelector('iframe') as HTMLIFrameElement;
    Object.defineProperty(frame, 'contentWindow', { value: { focus: vi.fn(), print: vi.fn(), addEventListener: vi.fn() } });
    frame.dispatchEvent(new Event('load'));
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(PRINT_DONE_AFTER_MS + 10);
    expect(done).toBe(true);
    // A browser that prints asynchronously may still need the frame: it stays until afterprint or the cap.
    expect(document.querySelector('iframe')).not.toBeNull();
    await vi.advanceTimersByTimeAsync(PRINT_FRAME_MAX_MS);
    await promise;
    expect(document.querySelector('iframe')).toBeNull();
    expect(PRINT_FRAME_MAX_MS).toBeLessThanOrEqual(60_000);
  });

  it('puts focus back on the control that was pressed', async () => {
    const button = document.createElement('button');
    document.body.append(button);
    button.focus();
    const promise = printDocument('<p>x</p>', 'T');
    const frame = document.querySelector('iframe') as HTMLIFrameElement;
    const other = document.createElement('input');
    document.body.append(other);
    const win = { focus: vi.fn(() => other.focus()), print: vi.fn(), addEventListener: vi.fn((_e: string, cb: () => void) => { setTimeout(cb, 0); }) };
    Object.defineProperty(frame, 'contentWindow', { value: win });
    frame.dispatchEvent(new Event('load'));
    await promise;
    expect(document.activeElement).toBe(button);
  });
});

describe('the PNG export', () => {
  function fakeEnv(opts: { blob?: Blob | null; imageFails?: boolean; noContext?: boolean } = {}) {
    const calls: Array<[string, ...unknown[]]> = [];
    const ctx = {
      fillStyle: '',
      fillRect: (...a: unknown[]) => calls.push(['fillRect', ...a]),
      scale: (...a: unknown[]) => calls.push(['scale', ...a]),
      drawImage: (...a: unknown[]) => calls.push(['drawImage', ...a.slice(1)]),
    };
    const sizes: Array<[number, number]> = [];
    const urls: string[] = [];
    const env: PngEnv = {
      loadImage: async (url) => {
        urls.push(url);
        if (opts.imageFails) throw new Error('image_failed');
        return { width: 1, height: 1 } as never;
      },
      createCanvas: (w, h) => {
        sizes.push([w, h]);
        return {
          getContext: () => (opts.noContext ? null : ctx),
          toBlob: (cb: (b: Blob | null) => void) => cb(opts.blob === undefined ? new Blob(['png'], { type: 'image/png' }) : opts.blob),
        } as unknown as HTMLCanvasElement;
      },
    };
    return { env, calls, sizes, urls };
  }

  it('draws at 2x on a white canvas and returns the png', async () => {
    const f = fakeEnv();
    const blob = await svgMarkupToPng('<svg xmlns="http://www.w3.org/2000/svg"/>', 900, 500, f.env);
    expect(blob.type).toBe('image/png');
    expect(PNG_SCALE).toBe(2);
    expect(f.sizes).toEqual([[1800, 1000]]);
    expect(f.calls).toEqual([['fillRect', 0, 0, 1800, 1000], ['scale', 2, 2], ['drawImage', 0, 0, 900, 500]]);
    expect(f.urls[0].startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true);
  });

  it('says unsupported (no file) when the image will not load, the canvas has no context, the canvas is tainted or the file is empty', async () => {
    await expect(svgMarkupToPng('<svg/>', 100, 100, fakeEnv({ imageFails: true }).env)).rejects.toBeInstanceOf(PngUnsupportedError);
    await expect(svgMarkupToPng('<svg/>', 100, 100, fakeEnv({ noContext: true }).env)).rejects.toBeInstanceOf(PngUnsupportedError);
    await expect(svgMarkupToPng('<svg/>', 100, 100, fakeEnv({ blob: null }).env)).rejects.toBeInstanceOf(PngUnsupportedError);
    await expect(svgMarkupToPng('<svg/>', 100, 100, fakeEnv({ blob: new Blob([]) }).env)).rejects.toBeInstanceOf(PngUnsupportedError);
    const tainted = fakeEnv();
    tainted.env.createCanvas = () => ({ getContext: () => ({ fillRect() {}, scale() {}, drawImage() {} }), toBlob: () => { throw new DOMException('tainted', 'SecurityError'); } }) as unknown as HTMLCanvasElement;
    await expect(svgMarkupToPng('<svg/>', 100, 100, tainted.env)).rejects.toBeInstanceOf(PngUnsupportedError);
    // Too long is its own thing: the canvas limit, not a browser that cannot.
    await expect(svgMarkupToPng('<svg/>', 5000, 5000, fakeEnv().env)).rejects.toBeInstanceOf(PngTooLongError);
    await expect(svgMarkupToPng('<svg/>', 100, 4097, fakeEnv().env)).rejects.toBeInstanceOf(PngTooLongError);
  });

  it('knows a body that is one svg and nothing else', () => {
    const body = (html: string) => new DOMParser().parseFromString(`<!doctype html><body>${html}</body>`, 'text/html').body;
    expect(isSingleSvgBody(body('<svg viewBox="0 0 1 1"></svg>'))).toBe(true);
    expect(isSingleSvgBody(body('\n <svg></svg>\n<!-- c -->'))).toBe(true);
    expect(isSingleSvgBody(body('<svg></svg><p>caption</p>'))).toBe(false);
    expect(isSingleSvgBody(body('<svg></svg> text'))).toBe(false);
    expect(isSingleSvgBody(body('<div><svg></svg></div>'))).toBe(false);
    expect(foreignObjectMarkup('<html xmlns="http://www.w3.org/1999/xhtml"/>', 800, 600)).toBe('<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600" viewBox="0 0 800 600"><foreignObject x="0" y="0" width="800" height="600"><html xmlns="http://www.w3.org/1999/xhtml"/></foreignObject></svg>');
  });

  it('measures in a script-less frame (same-origin only) and removes it, whatever happens', async () => {
    const f = fakeEnv({ imageFails: true });
    const html = '<!doctype html><html><head><style id="hiku-document">svg{fill:red}</style></head><body><svg viewBox="0 0 10 10"></svg></body></html>';
    const promise = documentToPng({ html, page: 'image', widthPx: 900, heightPx: 500 }, f.env);
    const frame = document.querySelector('iframe') as HTMLIFrameElement;
    expect(frame.getAttribute('sandbox')).toBe('allow-same-origin');
    expect(frame.srcdoc).toBe(html);
    frame.dispatchEvent(new Event('load'));
    await expect(promise).rejects.toBeInstanceOf(PngUnsupportedError);
    expect(document.querySelector('iframe')).toBeNull();
  });
});
