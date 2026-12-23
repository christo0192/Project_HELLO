/**
 * Ask Hiku documents (documents/): the assembled page, the check on what Hiku writes (done on the tree a real HTML parser
 * builds, never on the text), the page as a person reads it, the revision edits, the card and the stores. Invented data only.
 * The point of these tests: the safety of a page does not depend on the check (the policy comes first and nothing Hiku writes
 * can precede it), and the check agrees with the browser's own parser about what is an element, an attribute and text.
 */

import { describe, expect, it } from 'vitest';
import { assembleDocument, baseStylesheet, DOCUMENT_CSP, escapeHtml, pageBox } from '../documents/assemble.js';
import { buildDocumentCard, documentTranscript, isDocumentCard } from '../documents/card.js';
import { inspectDocument, scanCss } from '../documents/inspect.js';
import { applyEdits, DOCUMENT_LIMITS, DOCUMENT_PAGES, fenceUnescape, findBadCharacter, sourceBytes } from '../documents/source.js';
import { MemoryHikuDocumentStore } from '../documents/store.js';

const doc = (html: string, css = '', page: 'a4-portrait' | 'image' = 'a4-portrait') => ({ title: 'T', page, widthPx: page === 'image' ? 900 : null, heightPx: page === 'image' ? 500 : null, html, css });
const inspect = (html: string, css = '') => inspectDocument(doc(html, css));
const codes = (html: string, css = ''): string[] => {
  const r = inspect(html, css);
  return r.ok ? [] : r.refusals.map((x) => x.code);
};
const textOf = (html: string, css = ''): string => {
  const r = inspect(html, css);
  if (!r.ok) throw new Error(`refused: ${r.refusals.map((x) => x.code).join(',')}`);
  return r.text;
};

describe('the assembled page', () => {
  const base = { title: 'Funnel', page: 'a4-portrait' as const, widthPx: null, heightPx: null, html: '<h1>Hi</h1>', css: 'h1{color:#222}' };

  it('has exactly the skeleton: the policy first, then the referrer and prefetch hints, the base style, Hiku\'s CSS, its markup in the body', () => {
    const page = assembleDocument(base);
    const lines = page.split('\n');
    expect(lines[0]).toBe('<!doctype html>');
    expect(lines[1]).toBe('<html lang="en"><head>');
    expect(lines[2]).toBe(`<meta http-equiv="Content-Security-Policy" content="${DOCUMENT_CSP}">`);
    expect(DOCUMENT_CSP).toBe("default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'");
    expect(lines[3]).toBe('<meta name="referrer" content="no-referrer">');
    expect(lines[4]).toBe('<meta http-equiv="x-dns-prefetch-control" content="off">');
    expect(lines[5]).toBe('<meta charset="utf-8">');
    expect(lines[6]).toBe('<title>Funnel</title>');
    expect(page.indexOf('id="hiku-base"')).toBeLessThan(page.indexOf('id="hiku-document"'));
    expect(page.indexOf('id="hiku-document"')).toBeLessThan(page.indexOf('<body>'));
    expect(page.indexOf('<body>\n<h1>Hi</h1>\n</body></html>')).toBeGreaterThan(0);
    expect(page.indexOf('<meta')).toBe(page.indexOf('<html lang="en"><head>\n') + '<html lang="en"><head>\n'.length);
    expect(page.slice(0, 1024)).toContain('<meta charset="utf-8">');
  });

  it('puts nothing Hiku wrote before the policy, whatever it wrote', () => {
    const hostile = { ...base, title: '</title><script>1</script>', html: '<script>alert(1)</script>', css: '</style><script>x</script>' };
    const page = assembleDocument(hostile);
    const policyAt = page.indexOf('Content-Security-Policy');
    expect(policyAt).toBeGreaterThan(0);
    expect(page.slice(0, policyAt)).not.toContain('script');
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

describe('the check, on the parser\'s tree', () => {
  it('lets a designed page through, and stores the parser\'s own writing of it, which is stable', () => {
    const html = [
      '<div class="page"><h1 style="color:#123">Daily funnel</h1>',
      '<svg viewBox="0 0 200 100" xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="g"><stop offset="0" stop-color="#e8a"/></linearGradient></defs>',
      '<rect x="10" y="10" width="60" height="80" fill="url(#g)"/><text x="12" y="8">61</text><use href="#g"/></svg>',
      '<img alt="logo" src="data:image/png;base64,iVBORw0KGgo=">',
      '<a href="#notes">Notes</a><table><tr><td>Imported</td><td>61</td></tr></table></div>',
    ].join('');
    const css = '.page{font-family:Georgia,serif} @font-face{font-family:X;src:url(data:font/woff2;base64,AAAA)} h1::after{content:"\\2022"}';
    const r = inspect(html, css);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // The table got its tbody (the parser's own writing), and writing it again changes nothing.
    expect(r.html).toContain('<tbody>');
    const again = inspect(r.html, css);
    expect(again.ok && again.html).toBe(r.html);
  });

  // The reviewer's differential table: each input is one a hand-written scanner could misread. The assertion is the parser's
  // own reading: whatever it builds as a forbidden element or attribute is refused, and what it reads as TEXT is not.
  const REFUSED: Array<[string, string, string]> = [
    ['an open quote inside a comment', '<!-- <a x=" --><meta http-equiv=refresh content="0;url=https://evil.example/"><!-- " -->', 'head_element'],
    ['a comment that ends at "<!-->"', '<!--><meta http-equiv=refresh content="0;url=https://x.example/">-->', 'head_element'],
    ['a comment that ends at "<!--->"', '<!---><base href=//e.example>-->', 'head_element'],
    ['an open quote in a title', '<title><a x="</title><meta http-equiv=refresh content=0>"', 'head_element'],
    ['an open quote in a style', '<style>/* <a x=" */</style><meta http-equiv=refresh content=0>', 'head_element'],
    ['a bogus comment (CDATA in html)', '<![CDATA[ x ]]><meta http-equiv=refresh content=0>', 'head_element'],
    ['a meta that breaks out of svg', '<svg><meta http-equiv=refresh content=0></svg>', 'head_element'],
    ['a meta inside mathml', '<math><mi><meta http-equiv=refresh content=0></mi></math>', 'head_element'],
    ['a meta inside a template', '<template><meta http-equiv=refresh content=0></template>', 'legacy_element'],
    ['a noscript that hides a tag in an attribute', '<noscript><p title="</noscript><meta http-equiv=refresh content=0>"></noscript>', 'script_element'],
    ['a script', '<script>alert(1)</script>', 'script_element'],
    ['a script in svg', '<svg><script>alert(1)</script></svg>', 'script_element'],
    ['an iframe with srcdoc', '<iframe srcdoc="<script>x</script>"></iframe>', 'embed_element'],
    ['an object', '<object data="x"></object>', 'embed_element'],
    ['a form', '<form action="x"><button>go</button></form>', 'form_element'],
    ['a select with a meta hidden in an option (a browser keeps it, parse5 drops it)', '<select><option><meta http-equiv=refresh content=0></option></select>', 'form_element'],
    ['a bare option', '<p>x</p><option>a</option>', 'form_element'],
    ['a datalist', '<datalist><meta http-equiv=refresh content=0></datalist>', 'form_element'],
    ['svg slash-separated handler', '<svg/onload=alert(1)>', 'event_attribute'],
    ['an unquoted handler in a tag', '<img src=x onerror=alert(1)>', 'event_attribute'],
    ['a handler with odd case and spaces', '<img src="data:image/png;base64,AA" OnError = "alert(1)">', 'event_attribute'],
    ['a body that carries a handler', '<body onload="x">hi', 'wrapper_element'],
    ['an html tag that adds an attribute', '<html onclick="x">hi', 'wrapper_element'],
    ['a javascript: link with a tab in the scheme', '<a href="java\tscript:alert(1)">x</a>', 'script_url'],
    ['a javascript: link written with entities', '<a href="&#106;avascript&colon;alert(1)">x</a>', 'script_url'],
    ['an external link', '<a href="https://x.example">x</a>', 'link_href'],
    ['a link out in svg', '<svg><a xlink:href="https://x.example/s.svg#a"><text>t</text></a></svg>', 'link_href'],
    ['a use of an external file', '<svg><use href="https://x.example/s.svg#a"/></svg>', 'external_url'],
    ['an external image', '<img src="https://x.example/p.png">', 'external_url'],
    ['a relative image', '<img src="p.png">', 'external_url'],
    ['a protocol-relative image', '<img src="//x.example/p.png">', 'external_url'],
    ['a srcset', '<img srcset="a.png 1x">', 'external_url'],
    ['an svg set that rewrites an href', '<svg><set attributeName="href" to="x"/></svg>', 'external_url'],
    ['a data: html document', '<img src="data:text/html;base64,PHNjcmlwdD4=">', 'data_url'],
    ['a data: svg image', '<img src="data:image/svg+xml;utf8,<svg/>">', 'data_url'],
    ['a data: svg in svg image', '<svg><image href="data:image/svg+xml;base64,AAAA"/></svg>', 'data_url'],
    ['an octet-stream data url in css', '<p style="background:url(data:application/octet-stream;base64,AA)">x</p>', 'data_url'],
    ['a css url written with entities', '<p style="background:u&#114;l(https://e.example/a.png)">x</p>', 'css_external'],
    ['a css property written with entities', '<p style="b&#x61;ckground:url(//e.example/a)">x</p>', 'css_external'],
    ['a url in a presentation attribute', '<svg><rect fill="url(https://e.example/a)"/></svg>', 'css_external'],
    ['contenteditable', '<div contenteditable>x</div>', 'interactive_attribute'],
    ['autofocus', '<input autofocus>', 'interactive_attribute'],
    ['tabindex', '<p tabindex="0">x</p>', 'interactive_attribute'],
    ['a download attribute', '<a href="#x" download>x</a>', 'interactive_attribute'],
    ['a bdo', '<bdo dir="rtl">16</bdo>', 'bidi_override'],
    ['a bidi override typed as an entity', '<p>&#x202e;61</p>', 'bidi_text'],
    ['markup nested past 512 levels', `${'<div>'.repeat(600)}x`, 'too_deep'],
  ];
  it.each(REFUSED)('refuses %s', (_name, html, code) => {
    expect(codes(html)).toContain(code);
  });

  const REFUSED_CSS: Array<[string, string, string]> = [
    ['an @import', '@import url(a.css);', 'css_external'],
    ['an @IMPORT in capitals', '@IMPORT "a.css";', 'css_external'],
    ['an external url', 'body{background:url("https://x.example/a.png")}', 'css_external'],
    ['an image-set', 'p{background:image-set("a.png" 1x)}', 'css_external'],
    ['a url written with an escape', 'p{background:u\\72l(a.png)}', 'css_escape'],
    ['a counter', 'p::before{content:counter(item)}', 'counter_function'],
    ['counters', 'p::before{content:counters(item, ".")}', 'counter_function'],
    ['a bidi override', 'p{unicode-bidi:bidi-override;direction:rtl}', 'bidi_override'],
    ['a style element closed early', 'p{color:red}</style><p>x</p><style>', 'css_breakout'],
    ['a data: svg font', 'p{background:url(data:image/svg+xml;utf8,<svg/>)}', 'data_url'],
  ];
  it.each(REFUSED_CSS)('refuses css with %s', (_name, css, code) => {
    expect(codes('<p>x</p>', css)).toContain(code);
  });

  it('reads raw text as text, as the browser does: a forbidden tag inside a textarea, a style or a CDATA section is not an element', () => {
    for (const html of [
      '<textarea><meta http-equiv=refresh content=0></textarea>',
      '<style>p::after{content:"<meta http-equiv=refresh>"}</style><p>x</p>',
      '<svg><![CDATA[<meta http-equiv=refresh>]]></svg>',
      '<p>a &lt;script&gt;alert(1)&lt;/script&gt; b</p>',
      '<!-- just a note --><p>ok</p>',
      '<a href="#top">up</a><svg><use href="#g"/></svg>',
    ]) expect(codes(html), html).toEqual([]);
    const stored = inspect('<textarea><meta http-equiv=refresh content=0></textarea>');
    expect(stored.ok && stored.html).toContain('&lt;meta');
  });

  it('refuses control characters and overrides in the markup and the css as plain text too', () => {
    expect(findBadCharacter('a\u0001b')).toBe('control');
    expect(findBadCharacter('a\u202eb')).toBe('bidi');
    expect(findBadCharacter('a\tb\nc\rd')).toBeNull();
    expect(findBadCharacter('a\u007fb')).toBe('control');
  });

  it('does not stall on hostile input: 400 KB of each pattern is read in a few seconds, in one pass', () => {
    const size = 400_000;
    const patterns: Record<string, string> = {
      'style blocks': '<style '.repeat(Math.ceil(size / 7)),
      'open quotes': '<a "'.repeat(Math.ceil(size / 4)),
      'comment openers': '<!--'.repeat(Math.ceil(size / 4)),
      'lt then digit': '1 <2 '.repeat(Math.ceil(size / 5)),
      'unclosed tags': '<a <a <a '.repeat(Math.ceil(size / 9)),
      'cdata openers': '<![CDATA['.repeat(Math.ceil(size / 9)),
      'entities': '&#x61;&amp;&lt;'.repeat(Math.ceil(size / 15)),
      'deep nesting': '<div>'.repeat(Math.ceil(size / 5)),
      'paragraphs': '<p>Dialled 48</p>'.repeat(Math.ceil(size / 17)),
    };
    for (const [name, html] of Object.entries(patterns)) {
      const started = Date.now();
      inspectDocument(doc(html.slice(0, size)));
      scanCss(html.slice(0, size));
      expect(Date.now() - started, name).toBeLessThan(10_000);
    }
    // The old scan took about 20 seconds on this very input.
    const started = Date.now();
    inspect('<style '.repeat(57_000));
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 120_000);
});

describe('the css scanner', () => {
  it('reads urls, imports, escapes, counters and generated text, skipping comments and strings', () => {
    const f = scanCss('/* url(x) */ a{background:url( "b.png" ) ; content:"6" "1"; x:"url(c)"} @import "d.css"; p{content:attr(data-v)} q{margin:1px}');
    expect(f.urls).toEqual(['b.png']);
    expect(f.imports).toBe(true);
    expect(f.contents).toEqual(['61', '']);
    expect(f.attr).toBe(true);
    expect(f.escape).toBe(false);
    expect(scanCss('a{content:"\\2022 x"}').contents).toEqual(['•x']);
    expect(scanCss('a\\b{}').escape).toBe(true);
  });
});

describe('the page as a person reads it (the numbers check\'s text)', () => {
  it('has the text between tags, svg text, titles, alt and aria-label, and not the style or the attribute coordinates', () => {
    const html = '<style>.x{width:999px}</style><h1>Funnel</h1><svg viewBox="0 0 640 480"><title>Chart of 12 things</title><text x="500" y="333">61</text></svg><img alt="48 dialled" src="data:image/png;base64,AA"><p aria-label="31 connected">Total</p>';
    const text = textOf(html);
    for (const t of ['Funnel', 'Chart of 12 things', '61', '48 dialled', '31 connected', 'Total']) expect(text).toContain(t);
    for (const n of ['999', '640', '480', '500', '333']) expect(text).not.toContain(n);
  });

  it('joins a figure split across inline elements, and separates blocks and svg text with one space', () => {
    expect(textOf('<svg><text><tspan>6</tspan><tspan>1</tspan>%</text></svg>')).toContain('61%');
    expect(textOf('<table><tr><td>12</td><td>34</td></tr></table>')).toContain('12 34');
    expect(textOf('<div>61</div><div>% pass rate</div>')).toContain('61 % pass rate');
    expect(textOf('<svg><text>61</text><text>% pass rate</text></svg>')).toContain('61 % pass rate');
    expect(textOf('<p>a   \n  b</p>')).toContain('a b');
  });

  it('reads character references, generated text, joined content strings, and attr() values', () => {
    expect(textOf('<p>&#54;&#x31;</p>')).toContain('61');
    expect(textOf('<p class="a"></p>', '.a::after{content:"77 closed"}')).toContain('77 closed');
    expect(textOf('<p class="a"></p>', '.a::after{content:"6" "1" "%"}')).toContain('61%');
    expect(textOf('<p class="a" data-v="88"></p>', '.a::after{content:attr(data-v)}')).toContain('88');
    expect(textOf('<p class="a" data-v="88"></p>', '.a{color:red}')).not.toContain('88');
    expect(textOf('<input value="4242"><meter value="0.62"></meter>')).toContain('4242');
    expect(textOf('<meter value="0.62"></meter>')).not.toContain('0.62');
  });

  it('counts the text of what looks like a comment (a browser may show it), and a "<" that is only text', () => {
    expect(textOf('<p>a < x 12345 > b</p>')).toContain('12345');
    expect(textOf('<p>1 <2 99999 > 3</p>')).toContain('99999');
    expect(codes('<p>1 < base > 2</p>')).toEqual([]);
    expect(codes('<p>1 <base href=x> 2</p>')).toContain('head_element');
  });
});

describe('revising without resending', () => {
  const base = { html: '<h1>Old</h1><p>Old</p>', css: 'h1{color:red}' };
  it('replaces exactly one occurrence, in order, in html or css', () => {
    expect(applyEdits(base, [{ in: 'html', find: '<h1>Old</h1>', replace: '<h1>New</h1>' }, { in: 'css', find: 'red', replace: 'blue' }])).toEqual({ ok: true, html: '<h1>New</h1><p>Old</p>', css: 'h1{color:blue}' });
  });
  it('says which edit failed: not found, or more than one place', () => {
    expect(applyEdits(base, [{ in: 'html', find: 'Missing', replace: 'x' }])).toEqual({ ok: false, code: 'edit_not_found', edit: 1 });
    expect(applyEdits(base, [{ in: 'html', find: 'Old', replace: 'x' }])).toEqual({ ok: false, code: 'edit_ambiguous', edit: 1 });
    expect(sourceBytes({ html: 'é', css: 'ab' })).toBe(4);
  });
  it('finds text that holds & < >, written as stored or as the untrusted fence showed it (an edit on &amp; works either way)', () => {
    const stored = { html: '<p>Q&amp;A &lt;b&gt; 5 &amp; 6</p>', css: '' };
    // As stored.
    expect(applyEdits(stored, [{ in: 'html', find: 'Q&amp;A', replace: 'Questions' }])).toMatchObject({ ok: true, html: '<p>Questions &lt;b&gt; 5 &amp; 6</p>' });
    // As the fence showed it (every & < > written once more), with the replacement read back the same way.
    expect(applyEdits(stored, [{ in: 'html', find: 'Q&amp;amp;A', replace: 'Q&amp;amp;A and B' }])).toMatchObject({ ok: true, html: '<p>Q&amp;A and B &lt;b&gt; 5 &amp; 6</p>' });
    expect(applyEdits(stored, [{ in: 'html', find: '&amp;lt;b&amp;gt;', replace: '&amp;lt;i&amp;gt;' }])).toMatchObject({ ok: true, html: '<p>Q&amp;A &lt;i&gt; 5 &amp; 6</p>' });
    expect(fenceUnescape('&amp;amp; &amp;lt;b&amp;gt; &lt;&gt;')).toBe('&amp; &lt;b&gt; <>');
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
    expect(buildDocumentCard({ ...good, title: 'a\u202eb' })).toBeNull();
    expect(buildDocumentCard({ ...good, summary: 'a\u0001b' })).toBeNull();
    expect(buildDocumentCard({ ...good, summary: 'mail me at x@y.z' })).toBeNull();
    expect(buildDocumentCard({ ...good, summary: 'x'.repeat(DOCUMENT_LIMITS.summary + 1) })).toBeNull();
    expect(buildDocumentCard({ ...good, page: 'a5' })).toBeNull();
    expect(buildDocumentCard(null)).toBeNull();
    expect(isDocumentCard({ type: 'document' })).toBe(true);
    expect(isDocumentCard({ type: 'table_report' })).toBe(false);
  });
  it('is one compact line in the transcript: the title with its quotes taken out, page kind, version and id; no summary, no source', () => {
    const line = documentTranscript(buildDocumentCard({ ...good, title: 'The "best" funnel' }));
    expect(line).toContain('"The \'best\' funnel"');
    expect(line).toContain('A4 portrait');
    expect(line).toContain('version 2');
    expect(line).toContain(`document_id ${id}`);
    expect(line).toContain('doc.get reads it');
    expect(line).not.toContain('Today');
    expect(documentTranscript({ type: 'document' })).toBe('document card');
    expect(line.length).toBeLessThan(450);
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
