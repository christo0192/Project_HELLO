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

interface CssRule {
  selectors: string[];
  body: string;
  /** The at-rules around it, outermost first (e.g. `@supports selector(:has(*))`). */
  at: string[];
}

/** Every style rule with its declarations and the at-rules it sits in (keyframes left out). */
function rulesOf(css: string): CssRule[] {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules: CssRule[] = [];
  const stack: string[] = [];
  let buffer = '';
  let index = 0;
  while (index < plain.length) {
    const char = plain[index];
    if (char === '{') {
      const head = buffer.trim();
      buffer = '';
      if (head.startsWith('@')) {
        stack.push(head);
        index += 1;
        continue;
      }
      const end = plain.indexOf('}', index);
      if (!stack.some((at) => at.startsWith('@keyframes'))) {
        rules.push({ selectors: splitTopLevel(head), body: plain.slice(index + 1, end), at: [...stack] });
      }
      index = end + 1;
      continue;
    }
    if (char === '}') {
      stack.pop();
      buffer = '';
    } else {
      buffer += char;
    }
    index += 1;
  }
  return rules;
}

const HAS_GUARD = '@supports selector(:has(*))';

describe('the booking theme holds without :has()', () => {
  // Every :has() rule only adds polish: a browser without it (older WebViews, in-app browsers)
  // still shows focus on every control, marks every chosen and every wrong control, lays out the
  // result cards and paints the page's ground.
  const rules = rulesOf(read(STYLESHEET));
  const guarded = (rule: CssRule): boolean => rule.at.includes(HAS_GUARD);
  const removesOutline = (rule: CssRule): boolean => /(?:^|;)\s*outline:\s*(?:none|0)\s*(?:;|$)/.test(rule.body);
  const drawsOutline = (rule: CssRule): boolean => /outline:\s*2px solid/.test(rule.body);

  it('reads the stylesheet', () => {
    expect(rules.length).toBeGreaterThan(150);
    expect(rules.filter(guarded).length).toBeGreaterThanOrEqual(4);
  });

  it('takes no focus ring away outside the :has() guard unless the same control keeps one', () => {
    const offenders: string[] = [];
    for (const rule of rules.filter((r) => !guarded(r) && removesOutline(r))) {
      for (const selector of rule.selectors) {
        // A heading the page focuses itself (tabindex -1) after a change, never reached by Tab.
        if (/^\.r1-lexy h[12]:focus$/.test(selector)) continue;
        // A field whose ring is drawn by the same rule (outline: none, then its own outline).
        if (drawsOutline(rule)) continue;
        // A control inside a label whose :focus-within ring needs no :has().
        const label = /^(\.r1-lexy \.[\w-]+) input(?:\[[^\]]+\])?:focus-visible$/.exec(selector)?.[1];
        if (label && rules.some((r) => !guarded(r) && r.selectors.includes(`${label}:focus-within`) && drawsOutline(r))) continue;
        offenders.push(selector);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('draws every focus ring that uses :has() only inside the guard, over a ring that needs none', () => {
    const hasFocus = rules.filter((r) => r.selectors.some((s) => s.includes(':has(') && /focus/.test(s)));
    expect(hasFocus.length).toBeGreaterThan(0);
    for (const rule of hasFocus) expect(guarded(rule), rule.selectors.join(', ')).toBe(true);
    // The base rings: chips, consent boxes and application choices.
    const base = (selector: string) =>
      rules.some((r) => !guarded(r) && r.selectors.includes(selector) && drawsOutline(r));
    expect(base('.r1-lexy .r1-book__chip:focus-within')).toBe(true);
    expect(base('.r1-lexy .candidate-consent__item input[type="checkbox"]:focus-visible')).toBe(true);
    expect(base('.r1-lexy .r1-book__choice:focus-within')).toBe(true);
  });

  it('marks chosen and wrong controls on the control itself, without :has()', () => {
    const plain = (selector: string, pattern: RegExp) =>
      rules.some((r) => !guarded(r) && r.selectors.includes(selector) && !selector.includes(':has(') && pattern.test(r.body));
    expect(plain('.r1-lexy .r1-book__chips--days .r1-book__chip[data-checked="true"]::after', /background: var\(--lx-accent\)/)).toBe(true);
    expect(plain('.r1-lexy .r1-book__chips--times .r1-book__chip[data-checked="true"]::after', /border: solid/)).toBe(true);
    expect(plain('.r1-lexy .candidate-consent__item input[type="checkbox"]:checked', /background-image: url/)).toBe(true);
    expect(plain('.r1-lexy .r1-book__choice input:checked', /border: 7px solid/)).toBe(true);
    expect(plain('.r1-lexy .r1-book__input[aria-invalid="true"]', /border-color: var\(--lx-error\)/)).toBe(true);
    expect(plain('.r1-lexy .candidate-consent__item input[type="checkbox"][aria-invalid="true"]', /border-color: var\(--lx-error\)/)).toBe(true);
  });

  it('never puts :has() in a selector list with other selectors (one invalid selector drops the whole rule)', () => {
    const mixed = rules.filter((r) => r.selectors.length > 1 && r.selectors.some((s) => s.includes(':has(')));
    expect(mixed.map((r) => r.selectors.join(', ')).filter((list) => !/^html:has\(\.r1-lexy\), body:has\(\.r1-lexy\)$/.test(list))).toEqual([]);
    // The result cards and the manage page's booking are laid out by the shell's layout, not :has().
    expect(read(STYLESHEET)).not.toContain(':not(:has(form))');
    expect(rules.some((r) => r.selectors.includes('.r1-lexy[data-layout="card"] .r1-book'))).toBe(true);
  });

  it('paints the paper around and below the shell without :has()', () => {
    const backdrop = rules.find((r) => r.selectors.includes('.r1-lexy::after'));
    expect(backdrop?.body).toMatch(/position: fixed/);
    expect(backdrop?.body).toMatch(/inset: -50vh 0/);
    expect(backdrop?.body).toMatch(/background: var\(--lx-bg\)/);
    // And with :has(), html and body take the same token (Option B: --lx-bg is the paper).
    const page = rules.find((r) => r.selectors.includes('html:has(.r1-lexy)'));
    expect(page?.body).toMatch(/background: var\(--paper\)/);
  });
});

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
    // Outside the token block: no colour at all (the tick's data URI spells its white as %23ffffff).
    const raw = [...outside.matchAll(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)/g)].map((match) => match[0]);
    // (#000 is the orb's mask: alpha, not a colour on screen.)
    expect(raw.filter((value) => value !== '#000')).toEqual([]);
    expect(outside).toContain("stroke='%23ffffff'");
  });

  it('takes every colour from the Option B palette: a token of index.css, or a tint of one', () => {
    // Theme Option B (owner 2026-12-13, "Every page, candidates too"): the booking pages left the
    // dark tile look; no hex of their own remains.
    const plain = read(STYLESHEET).replace(/\/\*[\s\S]*?\*\//g, '');
    const block = /\.r1-lexy \{([^}]*)\}/.exec(plain)?.[1] ?? '';
    const tokens = [...block.matchAll(/(--lx-[\w-]+):\s*([^;]+);/g)].filter(([, name]) => !/^--lx-(?:r-|ease)/.test(name));
    expect(tokens.length).toBeGreaterThanOrEqual(35);
    const index = read('src/index.css');
    const declared = (name: string) => new RegExp(`\\s${name}:`).test(index);
    for (const [, name, value] of tokens) {
      const alias = /^var\((--[\w-]+)\)$/.exec(value) ?? /^rgb\(var\((--[\w-]+-rgb)\) \/ (?:0|0?\.\d+)\)$/.exec(value);
      expect(alias, `${name}: ${value} is not a palette token or a tint of one`).not.toBeNull();
      expect(declared(alias![1]), `${alias![1]} (for ${name}) is not declared in index.css`).toBe(true);
    }
    const of = (name: string) => tokens.find(([, n]) => n === name)?.[2];
    // The page, the panel and the controls' grounds.
    expect(of('--lx-bg')).toBe('var(--paper)');
    expect(of('--lx-panel')).toBe('var(--desk)');
    expect(of('--lx-surface')).toBe('var(--field)');
    // The one accent: the terracotta fill with white words (the recorded 3.12:1 exception), its
    // deep shade for words and under the pointer, never the cyan.
    expect(of('--lx-accent')).toBe('var(--info)');
    expect(of('--lx-accent-ink')).toBe('var(--paper)');
    expect(of('--lx-accent-text')).toBe('var(--info-text)');
    expect(of('--lx-accent-hover')).toBe('var(--info-text)');
    expect(of('--lx-ring')).toBe('var(--info)');
    expect(of('--lx-error')).toBe('var(--danger)');
    expect(block).toContain('color-scheme: light;');
  });

  it('prints words in the accent in its text shade, never the 3.12:1 fill', () => {
    const rules = rulesOf(read(STYLESHEET));
    const wordsIn = (selector: string) => rules.find((r) => r.selectors.includes(selector))?.body ?? '';
    for (const selector of ['.r1-lexy a', '.r1-lexy .candidate-eyebrow']) {
      expect(wordsIn(selector), selector).toMatch(/(?:^|;)\s*color: var\(--lx-accent-text\)/);
    }
    // No rule sets a text colour to the fill, except on the fill itself (the accent ink).
    const fillAsText = rules.filter((r) => /(?:^|[;\s])color: var\(--lx-accent\)/.test(r.body));
    expect(fillAsText.map((r) => r.selectors.join(', '))).toEqual([]);
    // Inside the error summary's wash the ring is ink: the terracotta on the tint is 2.77:1.
    expect(wordsIn('.r1-lexy .r1-book__summary button:focus-visible')).toMatch(/outline: 2px solid var\(--lx-text\)/);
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
