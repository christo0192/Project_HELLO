/**
 * Ask Hiku documents (documents/): the assembled page, the cheap check on what Hiku writes, the page as a person reads
 * it, the find-and-replace edits, the card and the stores. Invented data only. The point of these tests: the safety of a
 * page does not depend on the check (the policy comes first and nothing Hiku writes can precede it), and the check turns
 * away the obvious and says what in plain words.
 */

import { describe, expect, it } from 'vitest';
import { assembleDocument, baseStylesheet, DOCUMENT_CSP, escapeHtml, pageBox } from '../documents/assemble.js';
import { buildDocumentCard, documentTranscript, isDocumentCard } from '../documents/card.js';
import { applyEdits, checkDocumentSource, decodeEntities, DOCUMENT_LIMITS, DOCUMENT_PAGES, figureText, scanTags, sourceBytes } from '../documents/source.js';
import { MemoryHikuDocumentStore } from '../documents/store.js';

const codes = (html: string, css = ''): string[] => checkDocumentSource({ html, css }).map((r) => r.code);

describe('the assembled page', () => {
  const base = { title: 'Funnel', page: 'a4-portrait' as const, widthPx: null, heightPx: null, html: '<h1>Hi</h1>', css: 'h1{color:#222}' };

  it('has exactly the skeleton: the policy first, then the base style, then Hiku\'s CSS, then its markup in the body', () => {
    const page = assembleDocument(base);
    const lines = page.split('\n');
    expect(lines[0]).toBe('<!doctype html>');
    expect(lines[1]).toBe('<html lang="en"><head>');
    expect(lines[2]).toBe(`<meta http-equiv="Content-Security-Policy" content="${DOCUMENT_CSP}">`);
    expect(DOCUMENT_CSP).toBe("default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:");
    expect(lines[3]).toBe('<meta charset="utf-8">');
    expect(lines[4]).toBe('<title>Funnel</title>');
    expect(page.indexOf('id="hiku-base"')).toBeLessThan(page.indexOf('id="hiku-document"'));
    expect(page.indexOf('id="hiku-document"')).toBeLessThan(page.indexOf('<body>'));
    expect(page.indexOf('<body>\n<h1>Hi</h1>\n</body></html>')).toBeGreaterThan(0);
    // The policy is the first element and the only element before it is the head's open tag.
    expect(page.indexOf('<meta')).toBe(page.indexOf('<html lang="en"><head>\n') + '<html lang="en"><head>\n'.length);
  });

  it('puts nothing Hiku wrote before the policy, whatever it wrote', () => {
    const hostile = { ...base, title: '</title><script>1</script>', html: '<script>alert(1)</script>', css: '</style><script>x</script>' };
    const page = assembleDocument(hostile);
    const policyAt = page.indexOf('Content-Security-Policy');
    expect(policyAt).toBeGreaterThan(0);
    expect(page.slice(0, policyAt)).not.toContain('script');
    // The title is text, not markup.
    expect(page).toContain('<title>&lt;/title&gt;&lt;script&gt;1&lt;/script&gt;</title>');
    expect(escapeHtml('a&b<c>"d"')).toBe('a&amp;b&lt;c&gt;&quot;d&quot;');
  });

  it('sizes each page kind: a4 and letter with print margins, a picture with its own pixels', () => {
    expect(baseStylesheet({ page: 'a4-portrait', widthPx: null, heightPx: null })).toContain('@page { size: A4 portrait; margin: 15mm; }');
    expect(baseStylesheet({ page: 'a4-landscape', widthPx: null, heightPx: null })).toContain('size: A4 landscape');
    expect(baseStylesheet({ page: 'letter-portrait', widthPx: null, heightPx: null })).toContain('size: letter portrait; margin: 0.6in');
    expect(baseStylesheet({ page: 'letter-landscape', widthPx: null, heightPx: null })).toContain('size: letter landscape');
    const image = baseStylesheet({ page: 'image', widthPx: 900, heightPx: 600 });
    expect(image).toContain('@page { size: 900px 600px; margin: 0; }');
    expect(image).toContain('width: 900px; height: 600px');
    for (const p of DOCUMENT_PAGES) {
      const css = baseStylesheet({ page: p, widthPx: 900, heightPx: 600 });
      expect(css).toContain('print-color-adjust: exact');
      expect(css).toContain('system-ui');
    }
    expect(pageBox({ page: 'a4-portrait', widthPx: null, heightPx: null })).toEqual({ widthPx: 794, heightPx: 1123 });
    expect(pageBox({ page: 'letter-landscape', widthPx: null, heightPx: null })).toEqual({ widthPx: 1056, heightPx: 816 });
    expect(pageBox({ page: 'image', widthPx: 5000, heightPx: null })).toEqual({ widthPx: 4000, heightPx: 800 });
  });
});

describe('the check on what Hiku writes', () => {
  it('lets a designed page through: svg charts, gradients by #id, data: images, anchors, tables, inline styles', () => {
    const html = [
      '<div class="page"><h1 style="color:#123">Daily funnel</h1>',
      '<svg viewBox="0 0 200 100" xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="g"><stop offset="0" stop-color="#e8a"/></linearGradient></defs>',
      '<rect x="10" y="10" width="60" height="80" fill="url(#g)"/><text x="12" y="8">61</text><use href="#g"/></svg>',
      '<img alt="logo" src="data:image/png;base64,iVBORw0KGgo=">',
      '<a href="#notes">Notes</a><table><tr><td>Imported</td><td>61</td></tr></table></div>',
    ].join('');
    const css = '.page{font-family:Georgia,serif} @font-face{font-family:X;src:url(data:font/woff2;base64,AAAA)} h1::after{content:"\\2022"}';
    // The CSS string above holds a backslash escape inside a string: allowed.
    expect(checkDocumentSource({ html, css })).toEqual([]);
  });

  it('refuses the obvious, each with a plain sentence for the model', () => {
    expect(codes('<script>alert(1)</script>')).toContain('script_element');
    expect(codes('<SCRIPT src=x></SCRIPT>')).toContain('script_element');
    expect(codes('<iframe src="x"></iframe>')).toContain('embed_element');
    expect(codes('<object data="x"></object><embed src="x">')).toContain('embed_element');
    expect(codes('<link rel="stylesheet" href="x.css">')).toContain('head_element');
    expect(codes('<meta http-equiv="refresh" content="0;url=x">')).toContain('head_element');
    expect(codes('<base href="https://evil.example/">')).toContain('head_element');
    expect(codes('<form action="x"><input></form>')).toContain('form_element');
    expect(codes('<html><body>hi</body></html>')).toContain('wrapper_element');
    expect(codes('</body><head>')).toContain('wrapper_element');
    const out = checkDocumentSource({ html: '<script>1</script><img src=x onerror=alert(1)>', css: '' });
    expect(out.map((r) => r.code).sort()).toEqual(['event_attribute', 'external_url', 'script_element']);
    for (const r of out) {
      expect(r.message.length).toBeGreaterThan(20);
      expect(r.message).not.toMatch(/admin/i);
    }
  });

  it('reads attributes the way a browser could: no quotes, slashes, odd case, entities and tabs in the scheme', () => {
    expect(codes('<svg/onload=alert(1)>')).toContain('event_attribute');
    expect(codes('<img src=x OnError = "alert(1)">')).toContain('event_attribute');
    expect(codes('<div onclick=x>')).toContain('event_attribute');
    expect(codes('<a href="javascript:alert(1)">x</a>')).toContain('script_url');
    expect(codes('<a href="JaVa\tScRiPt:alert(1)">x</a>')).toContain('script_url');
    expect(codes('<a href="&#106;avascript&colon;alert(1)">x</a>')).toContain('script_url');
    expect(codes('<a href="java&Tab;script:alert(1)">x</a>')).toContain('script_url');
    expect(codes('<a href=" \u0001javascript:1">x</a>')).toContain('script_url');
    expect(codes('<img src="https://x.example/p.png">')).toContain('external_url');
    expect(codes('<img src="//x.example/p.png">')).toContain('external_url');
    expect(codes('<img src="p.png">')).toContain('external_url');
    expect(codes('<a href="https://x.example">x</a>')).toContain('external_url');
    expect(codes('<svg><use xlink:href="https://x.example/s.svg#a"/></svg>')).toContain('external_url');
    expect(codes('<img src="data:text/html;base64,PHNjcmlwdD4=">')).toContain('external_url');
    expect(codes('<img srcset="a.png 1x">')).toContain('external_url');
    expect(codes('<svg><set attributeName="href" to="x"/></svg>')).toContain('external_url');
    // A quoted ">" does not end the tag early; a tag with no end is read to the end of the text.
    expect(codes('<a title=">" onclick="x">')).toContain('event_attribute');
    expect(codes('<img src=x onerror=alert(1)')).toContain('event_attribute');
    // Comments hide nothing: a browser ends "<!-->" at once, so what follows is a real tag.
    expect(codes('<!-- <script> --><p>ok</p>')).toContain('script_element');
    expect(codes('<!--><meta http-equiv=refresh content="0;url=https://x.example/?d=1">-->')).toContain('head_element');
    expect(codes('<!---><base href=x>-->')).toContain('head_element');
    expect(codes('<!-- just a note --><p>ok</p>')).toEqual([]);
  });

  it('refuses CSS that points anywhere but a data: URL or a #reference, and escapes that hide a name', () => {
    expect(codes('<p>x</p>', 'body{background:url(https://x.example/a.png)}')).toContain('css_external');
    expect(codes('<p>x</p>', "body{background:url('a.png')}")).toContain('css_external');
    expect(codes('<p style="background:url(//x.example/a)">x</p>')).toContain('css_external');
    expect(codes('<p>x</p>', '@import "https://x.example/a.css";')).toContain('css_external');
    expect(codes('<p>x</p>', '@IMPORT url(a.css);')).toContain('css_external');
    expect(codes('<p>x</p>', 'p{background:image-set("a.png" 1x)}')).toContain('css_external');
    expect(codes('<p>x</p>', 'p{background:u\\72l(a.png)}')).toContain('css_escape');
    expect(codes('<style>p{background:u\\72l(a.png)}</style>')).toContain('css_escape');
    expect(codes('<p>x</p>', '</style><script>x</script>')).toContain('css_angle_bracket');
    expect(codes('<svg><rect fill="url(#g)" clip-path="url(#c)"/></svg>')).toEqual([]);
    expect(codes('<p>x</p>', 'p{background:url(data:image/svg+xml;utf8,<svg/>)}')).toContain('css_angle_bracket');
    expect(codes('<p>x</p>', 'p{background:url(data:image/png;base64,AAAA)}')).toEqual([]);
  });

  it('does not backtrack on hostile input: a quarter of a megabyte of unclosed tags is read in well under a second', () => {
    const started = Date.now();
    const hostile = '<a "'.repeat(80_000) + '<a <a <a '.repeat(10_000);
    checkDocumentSource({ html: hostile, css: '' });
    figureText({ html: hostile, css: '' });
    const texty = '1 <2 '.repeat(100_000);
    checkDocumentSource({ html: texty, css: '' });
    figureText({ html: texty, css: '' });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('scans tags with attribute values (unquoted, single-quoted, slash-separated)', () => {
    const tags = scanTags('<a href=x data-y=\'1 2\' /title="t">text</a><br/>');
    expect(tags[0]).toMatchObject({ name: 'a', closing: false });
    expect(tags[0].attrs).toEqual([{ name: 'href', value: 'x' }, { name: 'data-y', value: '1 2' }, { name: 'title', value: 't' }]);
    expect(tags[1]).toMatchObject({ name: 'a', closing: true });
    expect(decodeEntities('&#x61;&#98;&c;&amp;&lt;')).toBe('ab&c;&<');
  });
});

describe('the page as a person reads it (the numbers check\'s text)', () => {
  it('has the text between tags, svg text, titles, alt and aria-label, and not the style or the attribute coordinates', () => {
    const html = '<style>.x{width:999px}</style><h1>Funnel</h1><svg viewBox="0 0 640 480"><title>Chart of 12 things</title><text x="500" y="333">61</text></svg><img alt="48 dialled" src="data:image/png;base64,AA"><p aria-label="31 connected">Total</p>';
    const text = figureText({ html, css: '' });
    for (const t of ['Funnel', 'Chart of 12 things', '61', '48 dialled', '31 connected', 'Total']) expect(text).toContain(t);
    for (const n of ['999', '640', '480', '500', '333']) expect(text).not.toContain(n);
  });

  it('joins a figure split across inline elements but never glues two cells', () => {
    expect(figureText({ html: '<svg><text><tspan>6</tspan><tspan>1</tspan>%</text></svg>', css: '' })).toContain('61%');
    const cells = figureText({ html: '<table><tr><td>12</td><td>34</td></tr></table>', css: '' });
    expect(cells).not.toContain('1234');
  });

  it('counts the text of what looks like a comment (a browser may show it), so a figure cannot hide in one', () => {
    expect(figureText({ html: '<!--><p>99999</p>-->', css: '' })).toContain('99999');
  });

  it('treats a "<" followed by a space or a digit as text, as a browser does, so nothing hides in it', () => {
    expect(figureText({ html: '<p>a < x 12345 > b</p>', css: '' })).toContain('12345');
    expect(figureText({ html: '<p>1 <2 99999 > 3</p>', css: '' })).toContain('99999');
    expect(codes('<p>1 < base > 2</p>')).toEqual([]);
    expect(codes('<p>1 <base href=x> 2</p>')).toContain('head_element');
  });

  it('reads character references (a figure hidden as &#54;&#49; is 61) and CSS generated text', () => {
    expect(figureText({ html: '<p>&#54;&#x31;</p>', css: '' })).toContain('61');
    expect(figureText({ html: '<p class="a"></p>', css: '.a::after{content:"77 closed"}' })).toContain('77 closed');
    expect(figureText({ html: '<p class="a" data-v="88"></p>', css: '.a::after{content:attr(data-v)}' })).toContain('88');
    expect(figureText({ html: '<p class="a" data-v="88"></p>', css: '.a{color:red}' })).not.toContain('88');
    expect(figureText({ html: '<input value="4242"><meter value="0.62"></meter>', css: '' })).toContain('4242');
    expect(figureText({ html: '<meter value="0.62"></meter>', css: '' })).not.toContain('0.62');
  });
});

describe('revising without resending', () => {
  const base = { html: '<h1>Old</h1><p>Old</p>', css: 'h1{color:red}' };
  it('replaces exactly one occurrence, in order, in html or css', () => {
    expect(applyEdits(base, [{ in: 'html', find: '<h1>Old</h1>', replace: '<h1>New</h1>' }, { in: 'css', find: 'red', replace: 'blue' }])).toEqual({ ok: true, html: '<h1>New</h1><p>Old</p>', css: 'h1{color:blue}' });
  });
  it('says which edit failed: not found, or more than one place', () => {
    expect(applyEdits(base, [{ in: 'html', find: 'Missing', replace: 'x' }])).toEqual({ ok: false, code: 'edit_not_found', edit: 1 });
    expect(applyEdits(base, [{ in: 'html', find: '<h1>Old</h1>', replace: '<h1>x</h1>' }, { in: 'html', find: 'Old', replace: 'x' }])).toMatchObject({ ok: true });
    expect(applyEdits(base, [{ in: 'html', find: 'Old', replace: 'x' }])).toEqual({ ok: false, code: 'edit_ambiguous', edit: 1 });
    expect(sourceBytes({ html: 'é', css: 'ab' })).toBe(4);
  });
});

describe('the card', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const good = { document_id: id, version: 2, title: 'Funnel one-pager', summary: 'Today\'s funnel with a chart', page: 'a4-portrait' };
  it('is rebuilt field by field and refuses anything off', () => {
    expect(buildDocumentCard({ ...good, extra: 'x' })).toEqual({ type: 'document', v: 1, ...good });
    expect(buildDocumentCard({ ...good, page: 'image', width_px: 900, height_px: 500 })).toMatchObject({ page: 'image', width_px: 900, height_px: 500 });
    expect(buildDocumentCard({ ...good, page: 'image' })).toBeNull();
    expect(buildDocumentCard({ ...good, width_px: 900 })).toBeNull();
    expect(buildDocumentCard({ ...good, document_id: 'nope' })).toBeNull();
    expect(buildDocumentCard({ ...good, version: 0 })).toBeNull();
    expect(buildDocumentCard({ ...good, title: 'a\nb' })).toBeNull();
    expect(buildDocumentCard({ ...good, summary: 'mail me at x@y.z' })).toBeNull();
    expect(buildDocumentCard({ ...good, summary: 'x'.repeat(DOCUMENT_LIMITS.summary + 1) })).toBeNull();
    expect(buildDocumentCard({ ...good, page: 'a5' })).toBeNull();
    expect(buildDocumentCard(null)).toBeNull();
    expect(isDocumentCard({ type: 'document' })).toBe(true);
    expect(isDocumentCard({ type: 'table_report' })).toBe(false);
  });
  it('is one compact line in the transcript: title, summary, page kind, version and id, never any source', () => {
    const line = documentTranscript(buildDocumentCard(good));
    expect(line).toContain('"Funnel one-pager"');
    expect(line).toContain('A4 portrait');
    expect(line).toContain('version 2');
    expect(line).toContain(`document_id ${id}`);
    expect(line).toContain('doc.get reads it');
    expect(documentTranscript({ type: 'document' })).toBe('document card');
    expect(line.length).toBeLessThan(500);
  });
});

describe('the memory store', () => {
  it('keeps every version, numbers them, and counts per owner, day and chat', async () => {
    const t = Date.parse('2026-12-23T10:00:00.000Z');
    const store = new MemoryHikuDocumentStore(() => t);
    const first = await store.insert({ conversationId: 'c1', ownerId: 'u1', title: 'A', summary: 'a', page: 'a4-portrait', widthPx: null, heightPx: null, html: '<p>1</p>', css: '' });
    const second = await store.insert({ documentId: first.documentId, conversationId: 'c1', ownerId: 'u1', title: 'A', summary: 'a', page: 'a4-portrait', widthPx: null, heightPx: null, html: '<p>2</p>', css: '' });
    expect([first.version, second.version]).toEqual([1, 2]);
    expect((await store.latest(first.documentId))?.html).toBe('<p>2</p>');
    expect((await store.get(first.documentId, 1))?.html).toBe('<p>1</p>');
    expect(await store.get(first.documentId, 3)).toBeNull();
    expect(await store.countSince('u1', new Date(t - 1_000).toISOString())).toBe(2);
    expect(await store.countSince('u2', new Date(t - 1_000).toISOString())).toBe(0);
    expect(await store.countInConversation('c1')).toBe(2);
    await expect(store.insert({ documentId: '00000000-0000-4000-8000-0000000000ff', conversationId: 'c1', ownerId: 'u1', title: 'A', summary: 'a', page: 'a4-portrait', widthPx: null, heightPx: null, html: 'x', css: '' })).rejects.toThrow();
  });
});
