/**
 * The "Same Lexy" look belongs to the two booking pages alone. These checks pin that: every rule
 * of its stylesheet is scoped to `.r1-lexy`, only the booking shell loads it, and the shared
 * candidate chrome (R1Shell: the join page, the browser interview) renders exactly as before.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { R1BookShell } from './R1BookShell';
import { R1Shell } from './R1Screens';

const WEB = process.cwd();
const read = (rel: string): string => readFileSync(resolve(WEB, rel), 'utf8').replace(/\r\n/g, '\n');
const STYLESHEET = 'src/styles/r1-book-lexy.css';

/** A selector list split at its top-level commas (not those inside `:is(...)` or `:has(...)`). */
function splitTopLevel(list: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of list) {
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (char === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  parts.push(current.trim());
  return parts;
}

/** Every selector of a stylesheet outside @keyframes, comments removed. */
function selectorsOf(css: string): string[] {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const selectors: string[] = [];
  let depth = 0;
  let buffer = '';
  const frames: boolean[] = [];
  for (const char of plain) {
    if (char === '{') {
      const head = buffer.trim();
      buffer = '';
      const inKeyframes = frames.includes(true);
      if (head.startsWith('@')) {
        frames.push(head.startsWith('@keyframes'));
      } else {
        frames.push(false);
        if (!inKeyframes && head) selectors.push(...splitTopLevel(head));
      }
      depth += 1;
    } else if (char === '}') {
      frames.pop();
      depth -= 1;
      buffer = '';
    } else if (char === ';' && depth > 0) {
      buffer = '';
    } else {
      buffer += char;
    }
  }
  return selectors.filter(Boolean);
}

describe('the booking theme is scoped to the booking pages', () => {
  it('every rule of r1-book-lexy.css applies only inside .r1-lexy', () => {
    const selectors = selectorsOf(read(STYLESHEET));
    expect(selectors.length).toBeGreaterThan(100);
    const loose = selectors.filter(
      (selector) =>
        !/^\.r1-lexy(?![\w-])/.test(selector)
        && !/^\.r1-lexy__[\w-]+/.test(selector)
        && !/^\.r1-book__(?:loading|skeleton)/.test(selector)
        && !/^(?:html|body):has\(\.r1-lexy\)$/.test(selector),
    );
    expect(loose).toEqual([]);
    // The few unprefixed classes are the booking pages' own (never used by another page).
    for (const name of ['r1-lexy__', 'r1-book__loading', 'r1-book__skeleton']) {
      const users = readdirSync(resolve(WEB, 'src'), { recursive: true, encoding: 'utf8' })
        .map((file) => `src/${file.replace(/\\/g, '/')}`)
        .filter((file) => /\.tsx$/.test(file) && !/\.test\.tsx$/.test(file))
        .filter((file) => read(file).includes(name));
      for (const file of users) {
        expect(file, name).toMatch(/R1BookPage|R1BookManagePage|R1BookShell|R1BookOrb/);
      }
    }
  });

  it('declares its colours once, as custom properties of .r1-lexy', () => {
    const plain = read(STYLESHEET).replace(/\/\*[\s\S]*?\*\//g, '');
    const block = /\.r1-lexy \{([^}]*)\}/.exec(plain)?.[1] ?? '';
    const outside = plain.replace(block, '');
    // Outside the token block: only the page background under a short page (html and body sit
    // outside .r1-lexy) and the tick's data URI, which spells its colour as %23.
    const raw = [...outside.matchAll(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)/g)].map((match) => match[0]);
    // (#000 is the orb's mask: alpha, not a colour on screen.)
    expect(raw.filter((value) => !['#0d0f14', '#000'].includes(value))).toEqual([]);
    expect(block).toContain('--lx-accent: #8fd0ff;');
    expect(block).toContain('--lx-bg: #0d0f14;');
  });

  it('is loaded by the booking shell alone', () => {
    const importers = readdirSync(resolve(WEB, 'src'), { recursive: true, encoding: 'utf8' })
      .map((file) => `src/${file.replace(/\\/g, '/')}`)
      .filter((file) => /\.(ts|tsx)$/.test(file) && !/\.test\.tsx?$/.test(file))
      .filter((file) => read(file).includes('r1-book-lexy.css'));
    expect(importers).toEqual(['src/components/candidate-r1/R1BookShell.tsx']);
    // The shared candidate files never learn about it.
    for (const file of ['src/components/candidate-r1/R1Screens.tsx', 'src/pages/R1JoinPage.tsx', 'src/styles/candidate-r1.css', 'src/styles/candidate-experience.css']) {
      expect(read(file), file).not.toMatch(/r1-lexy|r1-book-lexy/);
    }
  });

  it('leaves the shared candidate chrome exactly as it was', () => {
    const { container } = render(
      <R1Shell>
        <p>child</p>
      </R1Shell>,
    );
    // The markup R1Shell rendered before the booking pages had their own shell.
    expect(container.innerHTML).toBe(
      '<main class="candidate-experience candidate-shell candidate-scope r1-shell"><div class="candidate-shell__inner">'
        + '<header class="candidate-brand" aria-label="Interview Kickstart"><img alt="Interview Kickstart" src="/ik-logo.png">'
        + '<div><b>Interview Kickstart</b><span>Private candidate interview</span></div></header><p>child</p></div></main>',
    );
  });
});

describe('R1BookShell', () => {
  it('reads in the page order: the brand, the heading and introduction, then the form', () => {
    const { container } = render(
      <R1BookShell layout="form" orb="idle" intro={<h1>Heading</h1>}>
        <form aria-label="the form" />
      </R1BookShell>,
    );
    const main = container.querySelector('main.r1-lexy') as HTMLElement;
    expect(main).toHaveAttribute('data-layout', 'form');
    const order = Array.from(main.querySelectorAll('header, h1, form')).map((node) => node.tagName.toLowerCase());
    expect(order).toEqual(['header', 'h1', 'form']);
    expect(main.querySelector('header.candidate-brand')).toHaveAttribute('aria-label', 'Interview Kickstart');
    expect(main.querySelector('.r1-lexy__orb')).toHaveAttribute('aria-hidden', 'true');
  });

  it('shows the panel heading only beside the form; an outcome card brings its own', () => {
    render(
      <R1BookShell layout="card" orb="confirmed" intro={<h1>Heading</h1>}>
        <p>card</p>
      </R1BookShell>,
    );
    expect(screen.queryByRole('heading', { name: 'Heading' })).toBeNull();
    expect(document.querySelector('.r1-lexy__orb')).toHaveAttribute('data-mode', 'confirmed');
  });
});
