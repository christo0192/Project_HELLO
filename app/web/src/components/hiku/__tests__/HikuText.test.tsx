/**
 * HikuText (design 5.3): model prose renders as plain text with bold and lists only. Every hostile
 * string renders with no link, image, script or frame, no `href`, and its text shown verbatim.
 */
import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { HikuText, cleanHikuText, parseBlocks } from '../HikuText';

vi.mock('../CandidateChip', () => ({
  CandidateChip: ({ candidateId }: { candidateId: string }) => <span data-candidate-chip="">{`chip:${candidateId}`}</span>,
}));

const HOSTILE: Array<[string, string]> = [
  ['script tag', '<script>alert(1)</script>'],
  ['img onerror', '<img src=x onerror=alert(1)>'],
  ['bold tag', '<b>not bold</b>'],
  ['iframe', '<iframe src="https://evil.example"></iframe>'],
  ['markdown link', '[click me](https://evil.example)'],
  ['markdown image', '![x](https://evil.example/x.png)'],
  ['autolinked url', 'see https://evil.example/path?a=1 now'],
  ['angle autolink', '<https://evil.example>'],
  ['javascript url', 'javascript:alert(document.cookie)'],
  ['javascript link', '[ok](javascript:alert(1))'],
  ['code fence', '```js\nalert(1)\n```'],
  ['html entity', '&lt;script&gt;'],
  ['data url', 'data:text/html;base64,PHNjcmlwdD4='],
  ['10,000-character line', 'a'.repeat(10_000)],
];

function noActiveContent(container: HTMLElement) {
  expect(container.querySelectorAll('a, img, script, iframe, object, embed, svg, video, audio, form, input, button')).toHaveLength(0);
  expect(container.querySelectorAll('[href], [src], [onerror], [onclick], [style]')).toHaveLength(0);
}

describe('HikuText: hostile strings', () => {
  for (const [name, input] of HOSTILE) {
    it(`${name}: no active element, text verbatim`, () => {
      const { container } = render(<HikuText text={input} />);
      noActiveContent(container);
      // Newlines become separate paragraphs / line breaks; the characters themselves all survive.
      expect(container.textContent).toBe(input.replace(/\n/g, ''));
    });
  }

  it('a bold run inside a markdown link is bold text, still not a link', () => {
    const { container } = render(<HikuText text="[**bold**](https://evil.example)" />);
    noActiveContent(container);
    expect(container.querySelector('strong')?.textContent).toBe('bold');
    expect(container.textContent).toBe('[bold](https://evil.example)');
  });

  it('removes bidi overrides and zero-width characters, keeps everything else', () => {
    const rlo = 'Open ‮txt.exe‬ now';
    const zw = 'pay​pal‍ ⁦iso⁩ ﻿bom ‏mark';
    const { container } = render(<HikuText text={`${rlo}\n\n${zw}`} />);
    expect(container.textContent).toBe('Open txt.exe nowpaypal iso bom mark');
    expect(container.textContent).not.toMatch(/[​-‏‪-‮⁦-⁩﻿]/);
    expect(cleanHikuText('a‮b')).toBe('ab');
  });

  it('never uses dangerouslySetInnerHTML: a tag stays a text node', () => {
    const { container } = render(<HikuText text="<em>x</em>" />);
    expect(container.querySelector('em')).toBeNull();
    expect(container.textContent).toBe('<em>x</em>');
  });
});

describe('HikuText: what it does support', () => {
  it('paragraphs, line breaks, bold, numbered and bullet lists', () => {
    const text = 'Two things before I draft:\n\n1. Is it a **cold** call?\n2. Which Ashby job?\n\n- one\n- two\n\nLast line\nnext line';
    const { container } = render(<HikuText text={text} />);
    const ol = container.querySelector('ol');
    expect(ol?.getAttribute('start')).toBe('1');
    expect([...(ol?.querySelectorAll('li') ?? [])].map((li) => li.textContent)).toEqual(['Is it a cold call?', 'Which Ashby job?']);
    expect(ol?.querySelector('strong')?.textContent).toBe('cold');
    expect([...container.querySelectorAll('ul li')].map((li) => li.textContent)).toEqual(['one', 'two']);
    const paragraphs = container.querySelectorAll('p');
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs[1].querySelectorAll('br')).toHaveLength(1);
  });

  it('an unmatched **, an empty ****, and markers with spaces inside stay literal', () => {
    const { container } = render(<HikuText text="a ** b **** c ** d ** e **f" />);
    expect(container.querySelector('strong')).toBeNull();
    expect(container.textContent).toBe('a ** b **** c ** d ** e **f');
  });

  it('a numbered list keeps its first number', () => {
    expect(parseBlocks('3. three\n4. four')).toEqual([{ type: 'ol', start: 3, items: ['three', 'four'] }]);
  });

  it('cand:<uuid> becomes a name chip, not a link', () => {
    const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
    const { container } = render(<HikuText text={`Ask cand:${id} about it`} />);
    const chip = container.querySelector('[data-candidate-chip]');
    expect(chip?.textContent).toBe(`chip:${id}`);
    noActiveContent(container);
  });
});
