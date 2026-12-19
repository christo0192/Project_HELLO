import { describe, expect, it } from 'vitest';
import { CONTINUOUS_REPLY_MAX_CHARS, normalizeContinuousText, normalizeModelText } from '../text.js';

describe('normalizeModelText (design 5.3, server half)', () => {
  it('keeps plain text, bold and lists', () => {
    const input = 'Here it is.\n\n**Questions**\n1. Notice period?\n2. Cold call?\n- one\n- two';
    expect(normalizeModelText(input)).toBe(input);
  });

  const hostile: Array<[string, string, string]> = [
    ['script tag', 'Hi<script>alert(1)</script> there', 'Hi there'],
    ['img onerror', 'See <img src=x onerror=alert(1)> this', 'See  this'],
    ['bold tag', '<b>bold</b> text', 'bold text'],
    ['iframe', 'a<iframe src="https://evil.test"></iframe>b', 'ab'],
    ['markdown image', 'Look ![chart](https://evil.test/x.png) here', 'Look chart here'],
    ['markdown link', 'Click [here](javascript:void0) now', 'Click here now'],
    ['reference link', 'Read [the doc][1]\n[1]: https://evil.test', 'Read the doc'],
    ['autolink', 'Go to <https://evil.test/path>', 'Go to https://evil.test/path'],
    ['bare javascript scheme', 'javascript:alert(1)', 'javascript :alert(1)'],
    ['heading', '# Big heading\ntext', 'Big heading\ntext'],
    ['code fence', '```js\nconsole.log(1)\n```', 'console.log(1)'],
    ['inline code', 'run `rm -rf /` now', 'run rm -rf / now'],
    ['quote', '> quoted', 'quoted'],
    ['rule', 'a\n---\nb', 'a\n\nb'],
    ['html comment', 'a<!-- hidden -->b', 'ab'],
    ['nested bold in link', '[**bold** link](https://x.test)', '**bold** link'],
  ];
  it.each(hostile)('%s', (_name, input, expected) => {
    expect(normalizeModelText(input)).toBe(expected);
  });

  it('removes control, zero-width and direction-override characters; CRLF to LF; tabs to spaces', () => {
    expect(normalizeModelText('a\u0000b\u0007c\u200Bd\u202Ee\uFEFFf\r\ng\th')).toBe('abcdef\ng h');
  });

  it('collapses blank-line runs and trims', () => {
    expect(normalizeModelText('\n\n a\n\n\n\n b \n\n')).toBe('a\n\n b');
  });

  it('caps the length with an ellipsis', () => {
    const out = normalizeModelText('w'.repeat(10_000), 4_000);
    expect(out.length).toBe(4_000);
    expect(out.endsWith('…')).toBe(true);
  });

  it('a 10,000-character line of angle brackets is handled quickly', () => {
    const started = Date.now();
    normalizeModelText(`<${'a '.repeat(5_000)}`);
    normalizeModelText('<'.repeat(10_000));
    normalizeModelText('['.repeat(5_000) + ']('.repeat(2_000));
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('never leaves a tag, image or link markup behind', () => {
    const out = normalizeModelText('<a href="https://x">x</a> ![i](u) [l](u) <script>s</script>');
    expect(out).not.toMatch(/<\/?[a-z]/i);
    expect(out).not.toMatch(/\]\(/);
  });
});

describe('normalizeContinuousText (calibration slice 2)', () => {
  it('keeps headings (deeper ones as ###) and tables; links, images and HTML still go', () => {
    const out = normalizeContinuousText('# Top\n#### Deep\n\n| Job | People |\n|---|---|\n| [Sales](https://x.example) | <b>4</b> |\n\n![img](https://x.example/i.png)');
    expect(out).toBe('# Top\n### Deep\n\n| Job | People |\n|---|---|\n| Sales | 4 |\n\nimg');
    expect(normalizeModelText('# Top')).toBe('Top');
  });

  it('caps at 64,000 characters, not 4,000', () => {
    expect(normalizeContinuousText('a'.repeat(10_000))).toHaveLength(10_000);
    expect(normalizeContinuousText('a'.repeat(70_000))).toHaveLength(CONTINUOUS_REPLY_MAX_CHARS);
  });
});
